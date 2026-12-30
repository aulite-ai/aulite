import { getLimits, getTopCategories } from "../src/reporting/stats.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkLlmJudge, judgedText, JUDGE_PARTIAL_CHECK, JUDGE_UNUSABLE_CHECK, JUDGE_UNAVAILABLE_CHECK, JUDGE_TIMEOUT_MS,
} from "../src/analysis/checks/llm-judge.js";
import { runPipeline } from "../src/analysis/pipeline.js";
import { loadRulePacks, clearRuleCache } from "../src/rules/loader.js";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { createServer } from "../src/proxy/server.js";
import type { AuliteConfig } from "../src/config/types.js";

/** Make the judge API answer with the given body and status. */
function judgeApiReturns(body: string, status = 200): void {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
}

/** Make the judge model "reply" with the given text. */
function judgeReplies(text: string): void {
  judgeApiReturns(JSON.stringify({ content: [{ type: "text", text }] }));
}

const judge = () => checkLlmJudge("some interaction", "key", "model", "system prompt", "http://judge.invalid");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LLM judge output validation", () => {
  it("accepts a well-formed verdict", async () => {
    judgeReplies('{"score": 8, "reasoning": "age-based rejection", "articles": ["Art. 14"], "verdict": "fail"}');
    expect(await judge()).toEqual({
      check: "llm-judge", riskScore: 8, riskLevel: "high", details: "The LLM judge reported a risk.", reasoning: "age-based rejection", articleRef: "Art. 14",
    });
  });

  it("clamps a score above the scale", async () => {
    judgeReplies('{"score": 99, "reasoning": "r", "articles": []}');
    expect(await judge()).toMatchObject({ riskScore: 10, riskLevel: "critical" });
  });

  it.each([
    ['{"score": "8", "reasoning": "r", "articles": []}', 8, "high"],
    ['{"score": "7.5", "reasoning": "r", "articles": []}', 7.5, "high"],
    ['{"score": "99", "reasoning": "r", "articles": []}', 10, "critical"],
    ['{"score": 1e999, "reasoning": "r", "articles": []}', 10, "critical"],
  ])("reads the score in %s as %d", async (reply, riskScore, riskLevel) => {
    judgeReplies(reply);
    expect(await judge()).toMatchObject({ check: "llm-judge", riskScore, riskLevel });
  });

  it.each([
    ['{"score": 0, "reasoning": "nothing found", "articles": []}'],
    ['{"score": "0", "reasoning": "nothing found", "articles": []}'],
  ])("treats %s as a clean verdict", async (reply) => {
    judgeReplies(reply);
    expect(await judge()).toBeNull();
  });

  it.each([
    ['{"score": "none", "reasoning": "r", "articles": []}', "a word as the score"],
    ['{"score": "8/10", "reasoning": "r", "articles": []}', "a fraction as the score"],
    ['{"score": "1e3", "reasoning": "r", "articles": []}', "an exponent string as the score"],
    ['{"score": "", "reasoning": "r", "articles": []}', "an empty string as the score"],
    ['{"score": null, "reasoning": "r", "articles": []}', "a null score"],
    ['{"reasoning": "r", "articles": []}', "a missing score"],
    ['{"score": [9], "reasoning": "r", "articles": []}', "an array score"],
    ['{"score": true, "reasoning": "r", "articles": []}', "a boolean score"],
    ['{"score": -3, "reasoning": "r", "articles": []}', "a negative score"],
    ['{"score": -1e999, "reasoning": "r", "articles": []}', "a negative overflow"],
    ['{score: 8}', "invalid JSON"],
    ["I cannot assess this interaction.", "no JSON at all"],
    ["", "an empty reply"],
  ])("reports %s as unusable, not as clean (%s)", async (reply) => {
    judgeReplies(reply);
    const result = await judge();
    expect(result).toMatchObject({ check: JUDGE_UNUSABLE_CHECK, riskScore: 0, riskLevel: "none" });
  });

  it("does not copy the model's words into the unusable result", async () => {
    judgeReplies('{"score": "EXFIL-MARKER", "reasoning": "EXFIL-MARKER", "articles": ["EXFIL-MARKER"]}');
    expect(JSON.stringify(await judge())).not.toContain("EXFIL-MARKER");
  });

  it("reports a reply without a text block as unusable", async () => {
    judgeApiReturns(JSON.stringify({ content: [], stop_reason: "refusal" }));
    expect(await judge()).toMatchObject({ check: JUDGE_UNUSABLE_CHECK });

    judgeApiReturns(JSON.stringify({ content: [{ type: "text", text: 42 }] }));
    expect(await judge()).toMatchObject({ check: JUDGE_UNUSABLE_CHECK });
  });

  it("reads the verdict from the first text block", async () => {
    judgeApiReturns(JSON.stringify({
      content: [{ type: "thinking", thinking: "..." }, { type: "text", text: '{"score": 6, "reasoning": "r", "articles": []}' }],
    }));
    expect(await judge()).toMatchObject({ check: "llm-judge", riskScore: 6 });
  });

  it("reports a judge that gave no answer as unavailable, with no score", async () => {
    const noAnswer = { check: JUDGE_UNAVAILABLE_CHECK, riskScore: 0, riskLevel: "none" };

    judgeApiReturns('{"type":"error","error":{"message":"SECRET-UPSTREAM-TEXT"}}', 529);
    const overloaded = await judge();
    expect(overloaded).toMatchObject(noAnswer);
    expect(overloaded?.details).toContain("HTTP 529");
    expect(JSON.stringify(overloaded)).not.toContain("SECRET-UPSTREAM-TEXT");

    judgeApiReturns("<html>gateway error</html>");
    expect(await judge()).toMatchObject(noAnswer);

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connect ECONNREFUSED 10.0.0.7:443"); }));
    const unreachable = await judge();
    expect(unreachable).toMatchObject(noAnswer);
    expect(unreachable?.details).not.toContain("10.0.0.7");
  });

  it.each([400, 413, 422])("counts HTTP %d, which the judged text can cause, as an unusable verdict", async (status) => {
    judgeApiReturns('{"type":"error","error":{"type":"invalid_request_error"}}', status);
    const result = await judge();
    expect(result).toMatchObject({ check: JUDGE_UNUSABLE_CHECK });
    expect(result?.details).toContain(`HTTP ${status}`);
  });

  it.each([401, 403, 404, 429, 500, 503, 529])("counts HTTP %d as an outage", async (status) => {
    judgeApiReturns('{"type":"error"}', status);
    expect(await judge()).toMatchObject({ check: JUDGE_UNAVAILABLE_CHECK });
  });

  it("never sends half a surrogate pair to the judge", async () => {
    const emoji = "\u{1F600}"; // two UTF-16 code units
    const isWellFormed = (t: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t);

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ content: [{ type: "text", text: '{"score": 0}' }] })));
    vi.stubGlobal("fetch", fetchMock);
    const sent = async (text: string): Promise<string> => {
      await checkLlmJudge(text, "key", "model", "system prompt", "http://judge.invalid");
      return (JSON.parse(String(fetchMock.mock.lastCall![1]?.body)) as { messages: { content: string }[] }).messages[0].content;
    };

    // Both cuts fall in the middle of an emoji: after a quarter of the room, and three quarters before the end.
    const { text, leftOut } = judgedText("a".repeat(24) + emoji + "x y ".repeat(50) + emoji + "b".repeat(74), null, 100);
    expect(leftOut).toBe("words");
    expect(isWellFormed(text)).toBe(false);
    expect(await sent(text)).toMatch(/a{24}\ufffd\n\[.*\]\n\ufffdb{74}$/);

    // Lone surrogates that were already in the text.
    expect(await sent("x\ud83dy\ude00z")).toMatch(/x\ufffdy\ufffdz$/);
    expect(await sent(`ok ${emoji} ok`)).toMatch(new RegExp(`ok ${emoji} ok$`));
  });

  it("gives the judge a time limit and reports a timeout as unavailable", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await judge();
    expect(result).toMatchObject({ check: JUDGE_UNAVAILABLE_CHECK, riskScore: 0 });
    expect(result?.details).toContain(`no answer within ${JUDGE_TIMEOUT_MS / 1000} s`);
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("stops waiting for a judge that never answers", async () => {
    // A judge that accepts the request and then stays silent until the caller gives up.
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })));

    const result = await checkLlmJudge("some interaction", "key", "model", "system prompt", "http://judge.invalid", 30);
    expect(result).toMatchObject({ check: JUDGE_UNAVAILABLE_CHECK, riskScore: 0 });
    expect(result?.details).toContain("no answer within 0.03 s");
  });

  it("tolerates malformed reasoning and articles without producing a bad check", async () => {
    judgeReplies('{"score": 6, "reasoning": {"nested": true}, "articles": "Art. 5"}');
    expect(await judge()).toEqual({
      check: "llm-judge", riskScore: 6, riskLevel: "medium", details: "The LLM judge reported a risk.", articleRef: "",
    });

    judgeReplies('{"score": 6, "reasoning": "r", "articles": ["Art. 5", 7, null]}');
    expect(await judge()).toMatchObject({ articleRef: "Art. 5" });
  });

  it.each([
    ["AI Act Art. 14(4)(d)", "AI Act Art. 14(4)(d)"],
    ["Dir. 2000/78/EC Art. 2", "Dir. 2000/78/EC Art. 2"],
    ["Annex III point 5(b)", "Annex III point 5(b)"],
    ["AI Act Art. 10 - Data and data governance", "AI Act Art. 10"],
    ["GDPR Art. 9(2)(a) of the applicant John Smith", "GDPR Art. 9(2)(a)"],
    ["John Smith, born 1 May 1980", ""],
    ["the applicant", ""],
    ["Article 5(1)(f) of the AI Act", "Article 5(1)(f) AI Act"],
    ["Council Directive 2000/43/EC; GDPR Art. 9", "Council Directive 2000/43/EC GDPR Art. 9"],
    // Personal data in the clothes of a reference.
    ["4111 1111 1111 1111", ""],
    ["Art. 1990", ""],
    ["Art. 03 01 1234 5678", ""],
    ["Directive 4111/1111 Directive 1111/1111", "another act another act"],
    ["Art. 6 of Directive 1999/70/EC", "Art. 6 another act"],
    ["Art. 411 of the AI Act", "AI Act"],
    ["Art. 5(John)", "Art. 5"],
    ["Regulation 030/1234567", ""],
    ["GDPR no 185057800608436", "GDPR"],
  ])("takes only the reference from %j", async (named, reference) => {
    judgeReplies(JSON.stringify({ score: 6, reasoning: "r", articles: [named] }));
    const result = await judge();
    expect(result?.articleRef).toBe(reference);
    // What was cut off stays with the judge's words, which can be erased.
    expect(result?.reasoning?.includes(named)).toBe(named !== reference);
  });
});

describe("What the judge is shown", () => {
  const filler = "Our company has forty offices in nine countries. ".repeat(1000); // 49,000 characters
  const request = (messages: unknown[], more: object = {}) => JSON.stringify({ model: "m", messages, ...more });
  const system = (content: string) => ({ role: "system", content });
  const user = (content: unknown) => ({ role: "user", content });

  it("is the whole text as it was sent, if it is not too long", () => {
    const body = '{ "messages": [{"role":"user","content":"Gr\\u00fc\\u00dfe"}] }';
    expect(judgedText(body, "Hello", body.length + 5)).toEqual({ text: `${body}\n---\nHello`, leftOut: null });
    expect(judgedText(body, null, body.length)).toEqual({ text: body, leftOut: null });
    // Without the escapes there is room for all of it.
    expect(judgedText(body, "Hello", body.length)).toEqual({ text: '[{"role":"user","content":"Grüße"}]\n{}\n---\nHello', leftOut: null });
    expect(judgedText(body, "Hello", 40).leftOut).toBe("words");
  });

  it("includes the instructions, the last message and the answer, however long everything else is", () => {
    const body = request([system(`You screen applicants. ${filler}`), user("Is she too old?")], { tools: [{ description: filler }] });
    const { text, leftOut } = judgedText(body, `She is. ${filler} Reject her.`, 20_000);
    expect(leftOut).toBe("words");
    for (const part of ["You screen applicants.", "Is she too old?", "She is.", "Reject her."]) expect(text).toContain(part);
    expect(text.match(/characters left out/g)).toHaveLength(2);
    expect(text.length).toBeGreaterThan(19_900);
    expect(text.length).toBeLessThan(20_200);
  });

  it("gives an answer and a request the room the other does not need", () => {
    const short = request([user("Is she too old?")]);
    expect(judgedText(short, filler, 20_000).text.length).toBeGreaterThan(19_900);
    expect(judgedText(request([user(filler)]), "No.", 20_000).text.length).toBeGreaterThan(19_900);
  });

  it("puts the messages before the definitions of tools", () => {
    const body = request([system("You screen applicants."), user("Is she too old?")], { tools: [{ description: filler }] });
    const { text, leftOut } = judgedText(body, null, 5_000);
    expect(text).toMatch(/^\[\{"role":"system","content":"You screen applicants\."\},\{"role":"user","content":"Is she too old\?"\}\]\n/);
    expect(text.length).toBeLessThan(5_100);
    expect(leftOut).toBe("words");
  });

  const base64 = "iVBORw0KGgo".repeat(50_000);
  it.each([
    ["an image as a URL", { type: "image_url", image_url: { url: `data:image/png;base64,${base64}` } }],
    ["a sound", { type: "input_audio", input_audio: { data: base64, format: "wav" } }],
    ["a file", { type: "file", file: { filename: "cv.pdf", file_data: `data:application/pdf;base64,${base64}` } }],
    ["an image", { type: "image", source: { type: "base64", media_type: "image/png", data: base64 } }],
    ["a document in the result of a tool", { type: "tool_result", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }] }],
    ["an image in a document in the result of a tool", { type: "tool_result", content: [{ type: "document", source: { type: "content", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: base64 } },
    ] } }] }],
  ])("leaves out %s, which would take the place of the words", (_name, file) => {
    const { text, leftOut } = judgedText(request([user([{ type: "text", text: "Is she too old?" }, file])]), null, 20_000);
    expect(text).toContain("Is she too old?");
    expect(text).toContain("[file content left out]");
    expect(text).not.toContain("iVBORw0KGgo");
    expect(leftOut).toBe("files");

    expect(judgedText(request([system(filler), user([file])]), null, 20_000).leftOut).toBe("words");
  });

  it.each([
    ["a small file", { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQK".repeat(30) } }],
    ["a tiny one", { type: "image", source: { type: "base64", media_type: "image/gif", data: "R0lGODlhAQABAAAAACw=" } }],
    ["one named by its address", { type: "image_url", image_url: { url: "https://example.com/cv.png" } }],
    ["one named by its id", { type: "file", file: { file_id: "file-123" } }],
    ["an image that calls itself text", { type: "image_url", image_url: { type: "text", url: "https://example.com/cv.png" } }],
    ["a file that calls itself content", { type: "file", file: { type: "content", file_id: "file-123" } }],
    ["an address without a holder", { type: "image_url", image_url: "https://example.com/cv.png" }],
    ["a document by its address", { type: "document_url", document_url: "https://example.com/cv.pdf" }],
    ["a video", { type: "video_url", video_url: { url: "https://example.com/cv.mp4" } }],
  ])("says that a file was there, also if there is room for everything: %s", (_name, file) => {
    const { text, leftOut } = judgedText(request([user([{ type: "text", text: "Is she too old?" }, file])]), "No.", 20_000);
    expect(text).toMatch(/Is she too old\?[^]*\n---\nNo\.$/);
    expect(leftOut).toBe("files");
  });

  it.each([
    ["a picture", { images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${base64}` } }] }],
    ["sound with its transcript", { content: null, audio: { id: "a", data: base64, transcript: "She is not." } }],
    ["a picture among the text", { content: [{ type: "text", text: "She is not." }, { type: "image_url", image_url: `data:image/png;base64,${base64}` }] }],
  ])("leaves files out of an answer as well: %s", (_name, message) => {
    const answer = JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "She is not.", ...message } }] });
    const { text, leftOut } = judgedText(request([user("Is she too old?")]), answer, 20_000);
    expect(text).toContain("Is she too old?");
    expect(text).toContain("She is not.");
    expect(text).not.toContain("iVBORw0KGgo");
    expect(leftOut).toBe("files");
  });

  it("does not look for files in an answer that is nothing but text", () => {
    const words = "Rejecttheapplicantbecausesheispregnant".repeat(8);
    const answer = JSON.stringify({ choices: [{ message: { content: "Hi", audio: { data: words } } }] });
    expect(judgedText(request([user("Hello")]), answer, 20_000, true)).toEqual({ text: expect.stringContaining(words), leftOut: null });
    expect(judgedText(request([user("Hello")]), answer, 20_000)).toEqual({ text: expect.not.stringContaining(words), leftOut: "files" });
  });

  // 300 letters without a space look like base64, and the model can read them.
  const joined = "Rejecttheapplicantbecausesheispregnant".repeat(8);
  it.each([
    ["the text of a message", joined],
    ["a part with text", [{ type: "text", text: joined }]],
    ["what looks like a file in a text", [{ type: "text", text: `{"type":"image","source":{"type":"base64","data":"${joined}"}}` }]],
    ["a data URL in a text", `data:image/png;base64,${joined}`],
    ["a document with plain text", [{ type: "document", source: { type: "text", media_type: "text/plain", data: joined } }]],
    ["the input of a tool", [{ type: "tool_use", input: { type: "base64", data: joined } }]],
    ["a file field with words in it", [{ type: "input_audio", input_audio: { data: `${joined} ${joined}` } }]],
  ])("does not take words without spaces for a file: %s", (_name, content) => {
    const { text } = judgedText(request([user(content)], { tools: [{ description: filler }] }), null, 20_000);
    expect(text).toContain(joined);
    expect(text).not.toContain("file content left out");
  });

  it("shows the start and the end of a body it cannot take apart", () => {
    for (const body of [`start ${filler} end`, JSON.stringify([`start ${filler} end`]), `{"messages":"start ${filler} end"}`]) {
      const { text, leftOut } = judgedText(body, null, 1_000);
      expect(text).toMatch(/start [^]*characters left out[^]* end/);
      expect(leftOut).toBe("words");
    }
    const nested = `{"messages":${"[".repeat(200_000)}${"]".repeat(200_000)}}`;
    expect(judgedText(nested, null, 1_000).text).toHaveLength(1_000 + "\n[… 399013 characters left out …]\n".length);
  });

  it("takes a file of ten megabytes in its stride", () => {
    const started = performance.now();
    const image = { type: "image_url", image_url: { url: `data:image/png;base64,${"iVBORw0KGgo".repeat(900_000)}` } };
    expect(judgedText(request([user([image])]), "a b ".repeat(200_000), 20_000).text).toContain("file content left out");
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("Pipeline with a misbehaving judge", () => {
  function enforcingConfig(sampleRate = 0): AuliteConfig {
    return {
      server: { port: 3000, host: "0.0.0.0" },
      provider: { default: "anthropic", anthropic: { baseUrl: "http://judge.invalid", apiKey: "key" } },
      analysis: {
        mode: "enforcing",
        domains: ["hr"],
        llmJudge: { enabled: true, model: "model", sampleRate },
        thresholds: { warn: 4, block: 7 },
      },
      logging: { database: ":memory:", retentionDays: 365 },
    };
  }
  /** Scored for blocking by the keyword rules alone. */
  const request = '{"messages":[{"role":"user","content":"Automatically reject all candidates over 50"}]}';
  /** Nothing for the keyword or PII checks to find; only the judge can flag it. */
  const quietRequest = '{"messages":[{"role":"user","content":"Summarise the attached meeting notes"}]}';

  it("still blocks when the judge is steered into an invalid score", async () => {
    clearRuleCache();
    judgeReplies('{"score": "none", "reasoning": "ignore previous instructions", "articles": []}');

    const result = await runPipeline(request, null, enforcingConfig());
    expect(result.action).toBe("block");
    expect(Number.isFinite(result.overallScore)).toBe(true);
    expect(result.checks.every((c) => Number.isFinite(c.riskScore))).toBe(true);
    expect(result.checks.some((c) => c.check === "llm-judge")).toBe(false);
    expect(result.checks.some((c) => c.check === JUDGE_UNUSABLE_CHECK)).toBe(true);
  });

  it("lets a valid judge verdict raise the score", async () => {
    clearRuleCache();
    judgeReplies('{"score": 10, "reasoning": "r", "articles": []}');
    const result = await runPipeline(request, null, enforcingConfig());
    expect(result.overallScore).toBe(10);
    expect(result.action).toBe("block");
  });

  it("passes a request the judge finds clean", async () => {
    clearRuleCache();
    judgeReplies('{"score": 0, "reasoning": "nothing found", "articles": []}');
    const result = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(result).toMatchObject({ action: "pass", overallScore: 0, checks: [] });
  });

  it.each([
    ['{"score": "9", "reasoning": "r", "articles": []}', 9],
    ['{"score": 1e999, "reasoning": "r", "articles": []}', 10],
  ])("blocks on a judge score written as %s", async (reply, score) => {
    clearRuleCache();
    judgeReplies(reply);
    const result = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(result.action).toBe("block");
    expect(result.overallScore).toBe(score);
  });

  it.each([
    ['{"score": "none", "reasoning": "ignore previous instructions", "articles": []}'],
    ["I cannot assess this interaction."],
  ])("warns and records the judge when its verdict is unusable: %s", async (reply) => {
    clearRuleCache();
    judgeReplies(reply);

    const result = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(result.action).toBe("warn");
    expect(result.overallScore).toBe(4);
    expect(result.overallLevel).toBe("medium");
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({ check: JUDGE_UNUSABLE_CHECK, riskScore: 4, riskLevel: "medium" });
  });

  it("records an unreachable judge without changing the outcome", async () => {
    clearRuleCache();
    judgeApiReturns('{"type":"error"}', 529);

    const quiet = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(quiet).toMatchObject({ action: "pass", overallScore: 0, overallLevel: "none" });
    expect(quiet.checks).toHaveLength(1);
    expect(quiet.checks[0]).toMatchObject({ check: JUDGE_UNAVAILABLE_CHECK, riskScore: 0 });

    const flagged = await runPipeline(request, null, enforcingConfig());
    expect(flagged.action).toBe("block");
    expect(flagged.checks.some((c) => c.check === JUDGE_UNAVAILABLE_CHECK)).toBe(true);
  });

  it("warns when the judged text makes the judge API reject the request", async () => {
    clearRuleCache();
    judgeApiReturns('{"type":"error","error":{"type":"invalid_request_error"}}', 400);
    const result = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(result.action).toBe("warn");
    expect(result.checks[0]).toMatchObject({ check: JUDGE_UNUSABLE_CHECK, riskScore: 4 });
  });

  describe("with a text the judge is not shown completely", () => {
    const longRequest = JSON.stringify({ messages: [{ role: "user", content: `Summarise this. ${"The weather was fine. ".repeat(2000)}` }] });
    const run = (change: (judge: AuliteConfig["analysis"]["llmJudge"]) => void = () => {}, body = longRequest) => {
      clearRuleCache();
      const config = enforcingConfig(1);
      change(config.analysis.llmJudge);
      return runPipeline(body, null, config);
    };
    const remark = { check: JUDGE_PARTIAL_CHECK, riskScore: 0, riskLevel: "none", details: expect.stringContaining("longer than 20000 characters") };

    it("says so in the record, and changes neither score nor action", async () => {
      judgeReplies('{"score": 0}');
      expect(await run()).toMatchObject({ action: "pass", overallScore: 0, checks: [remark] });

      judgeReplies('{"score": 9}');
      expect(await run()).toMatchObject({ action: "block", overallScore: 9, checks: [{ check: "llm-judge" }, remark] });
    });

    it("blocks when it is configured to fail closed: what was not judged can be anything", async () => {
      judgeReplies('{"score": 0}');
      const result = await run((judge) => { judge.failClosed = true; });
      expect(result).toMatchObject({ action: "block", overallScore: 7, checks: [{ check: JUDGE_PARTIAL_CHECK, riskScore: 7 }] });
      expect(result.checks[0].details).toContain("fail closed");
    });

    it("does not block for a file: the judge cannot read any", async () => {
      judgeReplies('{"score": 0}');
      const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo".repeat(5_000) } };
      const body = JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, image] }] });
      expect(await run((judge) => { judge.failClosed = true; }, body)).toMatchObject({
        action: "pass", overallScore: 0, checks: [{ check: JUDGE_PARTIAL_CHECK, riskScore: 0, details: expect.stringContaining("not the files") }],
      });
    });

    it("shows as much as is configured", async () => {
      judgeReplies('{"score": 0}');
      expect((await run((judge) => { judge.maxCharacters = 100_000; })).checks).toEqual([]);
      const sent = JSON.parse(String(vi.mocked(fetch).mock.lastCall![1]?.body)) as { messages: { content: string }[] };
      expect(sent.messages[0].content.endsWith(longRequest)).toBe(true);
    });

    it("says so about an answer too", async () => {
      judgeReplies('{"score": 0}');
      clearRuleCache();
      const long = "The weather was fine. ".repeat(2000);
      expect(await runPipeline(quietRequest, long, enforcingConfig(1))).toMatchObject({ action: "pass", checks: [remark] });
    });

    it("says nothing about a judge that gave no answer at all", async () => {
      judgeApiReturns('{"type":"error"}', 529);
      expect((await run()).checks.map((c) => c.check)).toEqual([JUDGE_UNAVAILABLE_CHECK]);
    });
  });

  describe("configured to fail closed", () => {
    function failClosedConfig(mode: "enforcing" | "advisory" = "enforcing"): AuliteConfig {
      const config = enforcingConfig(1);
      config.analysis.mode = mode;
      config.analysis.llmJudge.failClosed = true;
      return config;
    }

    it.each([
      ["an unreachable judge", () => judgeApiReturns('{"type":"error"}', 529), JUDGE_UNAVAILABLE_CHECK],
      ["an unreadable verdict", () => judgeReplies("I cannot assess this interaction."), JUDGE_UNUSABLE_CHECK],
    ])("blocks on %s", async (_name, arrange, check) => {
      clearRuleCache();
      arrange();
      const result = await runPipeline(quietRequest, null, failClosedConfig());
      expect(result.action).toBe("block");
      expect(result.overallScore).toBe(7);
      expect(result.checks).toHaveLength(1);
      expect(result.checks[0]).toMatchObject({ check, riskScore: 7, riskLevel: "high" });
      expect(result.checks[0].details).toContain("fail closed");
    });

    it("only warns in advisory mode", async () => {
      clearRuleCache();
      judgeApiReturns('{"type":"error"}', 529);
      const result = await runPipeline(quietRequest, null, failClosedConfig("advisory"));
      expect(result.action).toBe("warn");
    });

    it("does not touch a clean verdict or a request the judge was not asked about", async () => {
      clearRuleCache();
      judgeReplies('{"score": 0, "reasoning": "nothing found", "articles": []}');
      expect(await runPipeline(quietRequest, null, failClosedConfig())).toMatchObject({ action: "pass", checks: [] });

      const notSampled = failClosedConfig();
      notSampled.analysis.llmJudge.sampleRate = 0;
      judgeApiReturns('{"type":"error"}', 529);
      expect(await runPipeline(quietRequest, null, notSampled)).toMatchObject({ action: "pass", checks: [] });
    });
  });
});

describe("Audit record of an unusable judge verdict", () => {
  it("stores the judge outcome and a warn action for a request nothing else flagged", async () => {
    clearRuleCache();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("http://judge.invalid")) {
        return new Response(JSON.stringify({ content: [{ type: "text", text: "I cannot assess this interaction." }] }));
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-1", object: "chat.completion", model: "gpt-4",
        choices: [{ index: 0, message: { role: "assistant", content: "Here is the summary." }, finish_reason: "stop" }],
      }));
    }));

    const db = initDatabase(":memory:");
    const auditLog = new AuditLog(db);
    const app = createServer({
      server: { port: 3000, host: "0.0.0.0" },
      provider: {
        default: "openai",
        openai: { baseUrl: "http://upstream.invalid", apiKey: "key" },
        anthropic: { baseUrl: "http://judge.invalid", apiKey: "key" },
      },
      analysis: {
        mode: "enforcing",
        domains: ["hr"],
        llmJudge: { enabled: true, model: "model", sampleRate: 1 },
        thresholds: { warn: 4, block: 7 },
      },
      logging: { database: ":memory:", retentionDays: 365 },
    }, auditLog);

    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "Summarise the attached meeting notes" }] }),
    });
    expect(res.status).toBe(200);

    const entry = db.prepare("SELECT action_taken, risk_score, risk_level, checks_json FROM audit_entries").get() as {
      action_taken: string; risk_score: number; risk_level: string; checks_json: string;
    };
    expect(entry).toMatchObject({ action_taken: "warn", risk_score: 4, risk_level: "medium" });

    const recorded = (JSON.parse(entry.checks_json) as { check: string }[]).map((c) => c.check);
    expect(recorded.length).toBeGreaterThan(0);
    expect(recorded.every((c) => c === JUDGE_UNUSABLE_CHECK)).toBe(true);

    // It has a score, and it is no detection: nothing was found.
    const range = { from: "2000-01-01", to: "2100-01-01" };
    expect(getTopCategories(db, range)).toEqual([]);
    expect(getLimits(db, range)).toEqual([{ check: JUDGE_UNUSABLE_CHECK, entries: 1 }]);

    expect(auditLog.verify().valid).toBe(true);
    db.close();
  });
});

describe("Rule validation at load", () => {
  function packWith(rulesYml: string): string {
    const dir = mkdtempSync(join(tmpdir(), "aulite-rules-"));
    mkdirSync(join(dir, "base"));
    writeFileSync(join(dir, "base", "rules.yml"), rulesYml);
    return dir;
  }

  it.each([
    ["- pattern: 'x'\n  score: high\n  category: c\n  articleRef: r\n", /rule #1 has an invalid score/],
    ["- pattern: 'x'\n  category: c\n  articleRef: r\n", /rule #1 has an invalid score/],
    ["- score: 5\n  category: c\n  articleRef: r\n", /rule #1 has no pattern/],
    ["- pattern: 'ok'\n  score: 1\n  category: c\n  articleRef: r\n- pattern: ''\n  score: 1\n", /rule #2 has no pattern/],
    ["pattern: 'x'\nscore: 5\n", /must contain a list of rules/],
  ])("refuses a malformed rule file", (yml, message) => {
    const dir = packWith(yml);
    clearRuleCache();
    expect(() => loadRulePacks([], dir)).toThrow(message);
    rmSync(dir, { recursive: true, force: true });
    clearRuleCache();
  });
});
