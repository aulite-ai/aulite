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

    const data = await response.json();
    const content = data.content?.[0]?.text;
    if (!content) return null;

    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      logger.warn("LLM Judge returned non-JSON response");
      return null;
    }

    // The judged text is untrusted and can steer the model's output, so the reply
    // is validated field by field. A score that is not a finite number would turn
    // the overall score into NaN and silently disable blocking.
    const judge = JSON.parse(jsonMatch[0]) as Partial<Record<keyof JudgeResponse, unknown>> | null;

    if (typeof judge !== "object" || judge === null) {
      logger.warn("LLM Judge returned a non-object response");
      return null;
    }
    if (typeof judge.score !== "number" || !Number.isFinite(judge.score)) {
      logger.warn("LLM Judge returned an invalid score");
      return null;
    }
    if (judge.score <= 0) return null;

    const score = Math.min(10, judge.score);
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
