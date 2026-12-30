import type { CheckResult } from "../types.js";
import { scoreToLevel } from "../types.js";
import { wellFormed } from "../text.js";
import { describeError } from "../../utils/errors.js";
import { ANTHROPIC_API_VERSION, parseRequest } from "../../proxy/provider.js";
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

/** Check name recorded when the judge answered and had not been shown the whole text. */
export const JUDGE_PARTIAL_CHECK = "llm-judge-partial";

/**
 * How long the judge may take. The pipeline waits for the judge before a
 * request is forwarded, so without a limit a hanging judge holds the request.
 */
export const JUDGE_TIMEOUT_MS = 15_000;

/** How much of the interaction the judge is shown unless configured otherwise, in UTF-16 code units. */
export const DEFAULT_JUDGED_CHARACTERS = 20_000;

/**
 * Error statuses the judged text itself can cause: a malformed or oversized
 * request. They count as an unusable verdict, not as an outage, so that text
 * crafted to make the judge API reject the request does not get the judge
 * out of the way. Everything else (401, 403, 429, 5xx) is an outage.
 */
const CONTENT_DEPENDENT_STATUS: ReadonlySet<number> = new Set([400, 413, 422]);

/**
 * Where the parts of a message carry a file, by the type of the part. Some
 * providers also take the file, or its address, in place of the holder.
 */
const FILE_FIELDS: ReadonlyMap<unknown, readonly [holder: string, field: string]> = new Map([
  ["image_url", ["image_url", "url"]],
  ["video_url", ["video_url", "url"]],
  ["audio_url", ["audio_url", "url"]],
  ["document_url", ["document_url", "url"]],
  ["input_image", ["image_url", "url"]],
  ["input_audio", ["input_audio", "data"]],
  ["input_file", ["file_data", "data"]],
  ["file", ["file", "file_data"]],
  ["image", ["source", "data"]],
  ["document", ["source", "data"]],
] as const);
const MIN_FILE_LENGTH = 256;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** A file as it is written into JSON, without its content. Anything else is returned as it is. */
function withoutContent(value: string): string {
  const start = /^data:[\w.+/;=-]{0,200};base64,/.exec(value)?.[0] ?? "";
  const isFile = value.length - start.length >= MIN_FILE_LENGTH && !/[^A-Za-z0-9+/=_-]/.test(value.slice(start.length));
  return isFile ? `${start}[file content left out]` : value;
}

/** Parts inside parts: a result of a tool, with a document in it, with an image in it. */
const MAX_PART_DEPTH = 4;

/**
 * A part of a message without the content of its file, which the judge cannot
 * read and which would take the place of the words. It is a file because of the
 * field it is in: words written without spaces look like base64 as well. A file
 * can also be named by an address or an id. `found` is called for each.
 */
function withoutFile(part: unknown, found: () => void, depth = 0): unknown {
  if (!isObject(part) || depth >= MAX_PART_DEPTH) return part;
  const inside = (parts: unknown[]): unknown[] => parts.map((inner) => withoutFile(inner, found, depth + 1));
  if (part.type === "tool_result" && Array.isArray(part.content)) return { ...part, content: inside(part.content) };

  const [holderName, field] = FILE_FIELDS.get(part.type) ?? [];
  if (holderName === undefined || field === undefined) return part;
  const holder = part[holderName];
  // A document can also be plain text, which the judge reads, or consist of parts.
  if (part.type === "document" && isObject(holder)) {
    if (holder.type === "text") return part;
    if (Array.isArray(holder.content)) return { ...part, source: { ...holder, content: inside(holder.content) } };
  }
  found();
  if (typeof holder === "string") return { ...part, [holderName]: withoutContent(holder) };
  if (!isObject(holder)) return part;
  const value = holder[field];
  return typeof value === "string" ? { ...part, [holderName]: { ...holder, [field]: withoutContent(value) } } : part;
}

/** A message of a request or of an answer. Models that make pictures and sound have fields of their own for them. */
function withoutFiles(message: unknown, found: () => void): unknown {
  if (!isObject(message)) return message;
  const parts = (list: unknown[]): unknown[] => list.map((part) => withoutFile(part, found));
  const result = { ...message };
  if (Array.isArray(message.content)) result.content = parts(message.content);
  if (Array.isArray(message.images)) result.images = parts(message.images);
  if (isObject(message.audio)) {
    found();
    if (typeof message.audio.data === "string") result.audio = { ...message.audio, data: withoutContent(message.audio.data) };
  }
  return result;
}

/** The start and the end of a text that is too long. The end gets more room: it is what is new in a conversation. */
function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const start = Math.floor(limit / 4);
  return `${text.slice(0, start)}\n[… ${text.length - limit} characters left out …]\n${text.slice(text.length - (limit - start))}`;
}

/** The messages of a request without their files, and everything else in it. Null if it cannot be taken apart. */
function takeApart(requestBody: string): { messages: string; rest: string; files: boolean } | null {
  try {
    const { messages, ...rest } = parseRequest(requestBody) ?? {};
    if (!Array.isArray(messages)) return null;
    let files = false;
    const words = messages.map((message) => withoutFiles(message, () => { files = true; }));
    return { messages: JSON.stringify(words), rest: JSON.stringify(rest), files };
  } catch {
    return null; // nested too deeply to be written again
  }
}

/** An answer in JSON without its files. That is one that was not streamed, or that has more in it than text. */
function answerWithoutFiles(answer: string): { answer: string; files: boolean } {
  try {
    const parsed = /^\s*\{/.test(answer) ? parseRequest(answer) : null;
    if (!parsed || !Array.isArray(parsed.choices)) return { answer, files: false };
    let files = false;
    const choices = parsed.choices.map((choice: unknown) =>
      isObject(choice) ? { ...choice, message: withoutFiles(choice.message, () => { files = true; }) } : choice);
    return files ? { answer: JSON.stringify({ ...parsed, choices }), files } : { answer, files };
  } catch {
    return { answer, files: false };
  }
}

/** What the judge is shown of an interaction, and what it is not shown: words, or only files. */
export interface JudgedText {
  text: string;
  leftOut: "words" | "files" | null;
}

/**
 * What the judge is shown of an interaction: all of it but the files, as far as
 * the limit allows. With `answerIsText`, the answer is nothing but words: a
 * model can write what looks like JSON with a file in it.
 *
 * Of a text over the limit it gets the parts that say most. The answer may take
 * half of the room, or what the request leaves. Of the request, the messages
 * come first, and of these the start (the instructions) and the end (what is
 * asked now). Definitions of tools and parameters get what is left.
 */
export function judgedText(requestBody: string, answer: string | null, limit: number, answerIsText = false): JudgedText {
  const join = (request: string): string => (answer === null ? request : `${request}\n---\n${answer}`);
  const { messages, rest, files: filesSent } = takeApart(requestBody) ?? { messages: requestBody, rest: "", files: false };
  let files = filesSent;
  if (answer !== null && !answerIsText) {
    const stripped = answerWithoutFiles(answer);
    answer = stripped.answer;
    files ||= stripped.files;
  }
  if (!files && requestBody.length + (answer?.length ?? 0) <= limit) return { text: join(requestBody), leftOut: null };

  const asked = messages.length + rest.length;
  const forAnswer = Math.min(answer?.length ?? 0, Math.max(Math.floor(limit / 2), limit - asked));
  const forMessages = Math.min(messages.length, limit - forAnswer);
  const forRest = Math.min(rest.length, limit - forAnswer - forMessages);

  const allWords = forMessages + forRest === asked && forAnswer === (answer?.length ?? 0);
  if (answer !== null) answer = shorten(answer, forAnswer);
  const request = forRest > 0 ? `${shorten(messages, forMessages)}\n${shorten(rest, forRest)}` : shorten(messages, forMessages);
  return { text: join(request), leftOut: !allWords ? "words" : files ? "files" : null };
}

/** One part of a reference: an act by name or number, or a provision of one. */
const REFERENCE_PART = new RegExp(
  [
    String.raw`\b(?:EU\s)?AI\sAct\b`,
    String.raw`\bGDPR\b`,
    String.raw`\bECHR\b`,
    String.raw`\b(?:EU\s)?Charter(?:\sof\sFundamental\sRights)?\b`,
    String.raw`\b(?:Council\s)?(?:Directive|Dir\.|Regulation|Reg\.)\s(?:\((?:EU|EC|EEC)\)\s)?(?:No\s)?\d{1,4}/\d{1,4}(?!\d)(?:/(?:EU|EC|EEC)\b)?`,
    String.raw`\b(?:Articles?|Arts?\.?|Recitals?)\s?(?:1[0-7]\d|180|[1-9]\d?)(?![\d/])[a-z]{0,2}\b(?:\((?:\d{1,2}[a-z]?|[a-z]{1,2}|[ivx]{1,5})\)){0,4}`,
    String.raw`\bAnnex\s[IVX]{1,5}\b(?:,?\spoint\s\d{1,2}(?!\d)(?:\([a-z]\))?)?`,
  ].join("|"),
  "gi",
);
const MAX_REFERENCE_PARTS = 8;

/** The directives and regulations the prompts and rules refer to, and those next to them. */
const KNOWN_ACTS: ReadonlySet<string> = new Set([
  "92/85", "95/46", "2000/43", "2000/78", "2002/58", "2004/113", "2006/54", "2008/48", "2010/41", "2011/93",
  "2014/17", "2015/2366", "2016/97", "2016/679", "2016/680", "2016/794", "2017/745", "2017/746", "2018/1725",
  "2019/1152", "2019/1158", "2022/2065", "2022/2554", "2022/2555", "2022/2557", "2023/970", "2023/1230",
  "2023/2225", "2024/1346", "2024/1347", "2024/1348", "2024/1689", "2024/2831", "2026/1744",
]);

/**
 * The reference to a provision in what the judge named, or "" if there is none.
 * References stay in the audit log for good, while the judged text can steer
 * the model to write anything into them: only what has the form of a reference
 * is taken, and an act only if its number is a known one.
 */
function provisionIn(named: string): string {
  const parts = (named.match(REFERENCE_PART) ?? []).slice(0, MAX_REFERENCE_PARTS);
  return parts
    .map((part) => {
      const act = /\d+\/\d+/.exec(part)?.[0];
      return act === undefined || KNOWN_ACTS.has(act) ? part : "another act";
    })
    .join(" ");
}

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
 * Ask the judge model for a verdict on a text from {@link judgedText}.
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
            content: `Analyze this AI interaction for EU AI Act and anti-discrimination compliance risks:\n\n${wellFormed(text)}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (isTimeout(err)) {
      return unavailable(tooSlow);
    }
    return unavailable("the judge API could not be reached", { error: describeError(err) });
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
    logger.error("LLM Judge failed", { error: describeError(err) });
    return unusable("the reply could not be processed");
  }
}
