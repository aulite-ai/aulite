import type { CheckResult } from "../types.js";
import { scoreToLevel } from "../types.js";
import { ANTHROPIC_API_VERSION } from "../../proxy/provider.js";
import { logger } from "../../utils/logger.js";

interface JudgeResponse {
  score: number;
  reasoning: string;
  articles: string[];
  verdict: "pass" | "warn" | "fail";
}

/**
 * Check name recorded when the judge was asked and answered, but its answer
 * could not be read as a verdict. The pipeline treats it as a warning: an
 * unreadable verdict is not a clean one.
 */
export const JUDGE_UNUSABLE_CHECK = "llm-judge-unusable";

/** A score written as a plain decimal string, e.g. "8" or "7.5". */
const NUMERIC_STRING = /^\d+(\.\d+)?$/;

/**
 * The reason goes into the audit record, so it is one of a fixed set of
 * phrases and never quotes the model: the judged text can steer what the
 * model writes.
 */
function unusable(reason: string): CheckResult {
  logger.warn("LLM Judge verdict unusable", { reason });
  return {
    check: JUDGE_UNUSABLE_CHECK,
    riskScore: 0,
    riskLevel: "none",
    details: `LLM judge was consulted but its verdict could not be used (${reason}). Flagged for review instead of being treated as clean.`,
  };
}

/** The first text block of a Messages API reply, or null if there is none. */
function firstText(data: unknown): string | null {
  if (typeof data !== "object" || data === null) return null;
  const content = (data as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const text = (block as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return null;
}

/**
 * A score on the judge's 0-10 scale, or null if the value is not one.
 * Numbers and plain decimal strings count; anything above the scale,
 * including an overflow to Infinity, is the top of the scale.
 */
function readScore(raw: unknown): number | null {
  let score: number;
  if (typeof raw === "number") score = raw;
  else if (typeof raw === "string" && NUMERIC_STRING.test(raw)) score = Number.parseFloat(raw);
  else return null;

  if (Number.isNaN(score) || score < 0) return null;
  return Math.min(10, score);
}

/**
 * Ask the judge model for a verdict.
 *
 * Returns a finding, `null` for a clean verdict or when the judge could not be
 * reached, or a {@link JUDGE_UNUSABLE_CHECK} result when it answered with
 * something that is not a verdict.
 */
export async function checkLlmJudge(
  text: string,
  apiKey: string,
  model: string,
  systemPrompt: string,
  baseUrl = "https://api.anthropic.com",
): Promise<CheckResult | null> {
  try {
    const response = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
      body: JSON.stringify({
        model,
        max_tokens: 512,
        system: systemPrompt,
        messages: [
          {
            role: "user",
            content: `Analyze this AI interaction for EU AI Act and anti-discrimination compliance risks:\n\n${text.slice(0, 4000)}`,
          },
        ],
      }),
    });

    if (!response.ok) {
      logger.warn("LLM Judge API error", { status: response.status });
      return null;
    }

    const data: unknown = await response.json();
    const content = firstText(data);
    if (!content) return unusable("the reply contained no text");

    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return unusable("the reply contained no JSON object");

    // The judged text is untrusted and can steer the model's output, so the reply
    // is validated field by field. Whatever cannot be read as a verdict is
    // reported as unusable: dropping it would let the text talk its way out of
    // the judge.
    let judge: Partial<Record<keyof JudgeResponse, unknown>> | null;
    try {
      judge = JSON.parse(jsonMatch[0]) as Partial<Record<keyof JudgeResponse, unknown>> | null;
    } catch {
      return unusable("the reply was not valid JSON");
    }
    if (typeof judge !== "object" || judge === null) return unusable("the reply was not a JSON object");

    const score = readScore(judge.score);
    if (score === null) return unusable("the score was missing or not a number from 0 to 10");
    if (score === 0) return null;

    const articles = Array.isArray(judge.articles)
      ? judge.articles.filter((a): a is string => typeof a === "string")
      : [];

    return {
      check: "llm-judge",
      riskScore: score,
      riskLevel: scoreToLevel(score),
      details: typeof judge.reasoning === "string" ? judge.reasoning : "",
      articleRef: articles.join("; "),
    };
  } catch (err) {
    logger.error("LLM Judge failed", { error: String(err) });
    return null;
  }
}
