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

/** How much of the interaction the judge is shown, in UTF-16 code units. */
const JUDGED_TEXT_LIMIT = 4000;

/**
 * Error statuses the judged text itself can cause: a malformed or oversized
 * request. They count as an unusable verdict, not as an outage, so that text
 * crafted to make the judge API reject the request does not get the judge
 * out of the way. Everything else (401, 403, 429, 5xx) is an outage.
 */
const CONTENT_DEPENDENT_STATUS: ReadonlySet<number> = new Set([400, 413, 422]);

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * The part of the interaction sent to the judge. Cutting a string can split a
 * surrogate pair, and half a pair is not valid Unicode: an API may reject the
 * whole request for it. Any lone surrogate is replaced, wherever it came from.
 */
export function judgedText(text: string): string {
  return text.slice(0, JUDGED_TEXT_LIMIT).replace(LONE_SURROGATE, "\ufffd");
}

/** The words a reference to a provision is made of: "GDPR Art. 9(2)(a)", "Council Directive 2000/78/EC". */
const PROVISION_WORD =
  /^(?:arts?|articles?|annex|recitals?|points?|para|paragraphs?|council|directives?|dir|regulations?|reg|gdpr|eu|ec|eec|ai|act|charter|of|the|and|no|\d{1,4}[a-z]?|[a-z]|b[ab]|[ivx]+)$/i;

/**
 * The reference at the beginning of `text`, or "" if it does not begin with one.
 * References stay in the audit log for good, while the model can be steered to
 * write anything into them: only words that make up a reference are taken.
 */
function provisionIn(text: string): string {
  let end = 0;
  for (const word of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!PROVISION_WORD.test(word[0]) || word.index > MAX_PROVISION_LENGTH) break;
    end = word.index + word[0].length;
  }
  if (end === 0) return "";
  const closing = /^\)+/.exec(text.slice(end))?.[0] ?? "";
  // "Art. 10 of the", "Art. 5 a": the first words of a sentence, not of the reference.
  const reference = (text.slice(0, end) + closing).replace(/(?:\s+(?:of|the|and|no|[a-z]))+$/i, "").trim();
  return /\d|GDPR|Annex/i.test(reference) ? reference : "";
}

const MAX_PROVISION_LENGTH = 120;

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
    details: `LLM judge was consulted but its verdict could not be used (${reason}).`,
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
    details: `LLM judge was triggered but could not be consulted (${reason}).`,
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
            content: `Analyze this AI interaction for EU AI Act and anti-discrimination compliance risks:\n\n${judgedText(text)}`,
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

  if (CONTENT_DEPENDENT_STATUS.has(response.status)) {
    return unusable(`the judge API rejected the request with HTTP ${response.status}`);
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
    const provisions = articles.map(provisionIn).filter((p) => p !== "");
    const reasoning = [
      typeof judge.reasoning === "string" ? judge.reasoning : "",
      // What was cut from a reference is kept with the judge's own words.
      articles.some((a) => provisionIn(a) !== a.trim()) ? `(Provisions as named by the judge: ${articles.join("; ")})` : "",
    ].filter(Boolean).join(" ");

    return {
      check: "llm-judge",
      riskScore: score,
      riskLevel: scoreToLevel(score),
      details: "The LLM judge reported a risk.",
      ...(reasoning ? { reasoning } : {}),
      articleRef: [...new Set(provisions)].join("; "),
    };
  } catch (err) {
    // Nothing above is expected to throw. If it does, the reply was read and
    // could not be turned into a verdict, which is what "unusable" records.
    logger.error("LLM Judge failed", { error: String(err) });
    return unusable("the reply could not be processed");
  }
}
