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

/**
 * Check name recorded when the judge was triggered but gave no answer at all:
 * it could not be reached, answered with an error, or took too long. The
 * request keeps the score of the other checks; the record shows that the
 * second-level check did not run.
 */
export const JUDGE_UNAVAILABLE_CHECK = "llm-judge-unavailable";

/**
 * How long the judge may take. The pipeline waits for the judge before a
 * request is forwarded, so without a limit a hanging judge holds the request.
 */
export const JUDGE_TIMEOUT_MS = 15_000;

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

/** True for the error `AbortSignal.timeout()` raises, while connecting or while reading the body. */
function isTimeout(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "TimeoutError";
}

function unavailable(reason: string, logFields: Record<string, unknown> = {}): CheckResult {
  logger.warn("LLM Judge unavailable", { reason, ...logFields });
  return {
    check: JUDGE_UNAVAILABLE_CHECK,
    riskScore: 0,
    riskLevel: "none",
    details: `LLM judge was triggered but could not be consulted (${reason}). The request keeps the score of the other checks.`,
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
 * Returns a finding, or `null` for a clean verdict. When there is no verdict,
 * the result says why: {@link JUDGE_UNAVAILABLE_CHECK} if the judge gave no
 * answer, {@link JUDGE_UNUSABLE_CHECK} if it answered with something that is
 * not a verdict.
 */
export async function checkLlmJudge(
  text: string,
  apiKey: string,
  model: string,
  systemPrompt: string,
  baseUrl = "https://api.anthropic.com",
  timeoutMs = JUDGE_TIMEOUT_MS,
): Promise<CheckResult | null> {
  const tooSlow = `no answer within ${timeoutMs / 1000} s`;

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/messages`, {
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
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (isTimeout(err)) {
      return unavailable(tooSlow);
    }
    return unavailable("the judge API could not be reached", { error: String(err) });
  }

  if (!response.ok) return unavailable(`the judge API answered with HTTP ${response.status}`);

  let data: unknown;
  try {
    data = await response.json();
  } catch (err) {
    if (isTimeout(err)) {
      return unavailable(tooSlow);
    }
    return unavailable("the judge API reply was not JSON");
  }

  try {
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
    // Nothing above is expected to throw. If it does, the reply was read and
    // could not be turned into a verdict, which is what "unusable" records.
    logger.error("LLM Judge failed", { error: String(err) });
    return unusable("the reply could not be processed");
  }
}
