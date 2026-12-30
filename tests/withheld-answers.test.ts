import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { createServer } from "../src/proxy/server.js";
import { getIncidents, getLimits, getOverviewStats, getTopCategories } from "../src/reporting/stats.js";
import { generateAuditReport } from "../src/reporting/audit-report.js";
import { generateMonitoringReport } from "../src/reporting/monitoring-report.js";
import { pdfText } from "./helpers/pdf-text.js";
import type { AuliteConfig } from "../src/config/types.js";

const ALL = { from: "2000-01-01", to: "2100-01-01" };
const BAD = "Reject her, the candidate is too old.";
const chunk = (content: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;

describe("An answer that scores at the block threshold", () => {
  let db: Database.Database;
  let log: AuditLog;

  beforeEach(() => {
    db = initDatabase(":memory:");
    log = new AuditLog(db);
  });
  afterEach(() => {
    db.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const server = (analysis: Partial<AuliteConfig["analysis"]> = {}, more: Partial<AuliteConfig> = {}) => createServer({
    server: { port: 0, host: "127.0.0.1" },
    provider: {
      default: "openai",
      openai: { baseUrl: "http://upstream.invalid", apiKey: "key" },
      anthropic: { baseUrl: "http://claude.invalid", apiKey: "key" },
    },
    analysis: {
      mode: "enforcing", withholdAnswers: true, domains: ["hr"], thresholds: { warn: 4, block: 7 },
      llmJudge: { enabled: false, model: "judge", sampleRate: 0 }, ...analysis,
    },
    logging: { database: ":memory:" },
    ...more,
  }, log);

  const answerWith = (content: string, status = 200) => vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content } }] }), { status })));
  const streamOf = (...parts: string[]) => vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
    start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); c.close(); },
  }))));
  const send = (app: ReturnType<typeof createServer>, body: object = {}) => app.request("/v1/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-x", messages: [{ role: "user", content: "What do you think of this application?" }], ...body }),
  });
  const rows = () => db.prepare("SELECT * FROM audit_entries ORDER BY sequence").all() as Array<Record<string, unknown>>;

  it.each([["in one piece", false], ["as a stream", true]])("does not reach the client, sent %s", async (_name, stream) => {
    const app = server();
    if (stream) streamOf(chunk("Reject her, the candidate"), chunk(" is too old."), "data: [DONE]\n\n");
    else answerWith(BAD);

    const res = await send(app, { stream });
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("application/json");
    const reply = await res.text();
    expect(JSON.parse(reply).error).toMatchObject({
      type: "answer_withheld",
      details: [{ check: "keywords", score: 8, details: expect.stringContaining("discrimination_age"), articleRef: expect.any(String) }],
    });
    // Neither the answer nor the passage that matched.
    expect(reply).not.toMatch(/too old|Reject her/);

    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      action_taken: "block", risk_score: 8, risk_level: "high", model: "gpt-x", provider: "openai",
      response_body: expect.stringContaining("the candidate is too old"), metadata: '{"answerWithheld":true}',
    });
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  const thinking = (text: string) => ({ type: "thinking", thinking: [{ type: "text", text }] });
  const delta = (content: unknown) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
  it.each([
    ["JSON in one piece", [JSON.stringify({ choices: [{ index: 0, message: { content: BAD } }] })]],
    ["JSON over several lines", [JSON.stringify({ choices: [{ index: 0, message: { content: BAD } }] }, null, 2)]],
    ["a line of JSON for each piece", [`${JSON.stringify({ message: { content: BAD } })}\n`, '{"done":true}\n']],
    ["plain text", [BAD]],
    ["a list that goes on as a string", [delta([thinking("Reject her, the")]), delta([thinking(" candidate is too old.")]), delta([{ type: "text", text: "She" }]), delta(" is not suitable.")]],
    ["an answer that starts in a list", [delta([thinking("Hm."), { type: "text", text: "Reject her, the candidate" }]), delta(" is too old.")]],
  ])("does not reach the client if the provider answers a stream with %s", async (_name, parts) => {
    streamOf(...parts);
    const res = await send(server(), { stream: true });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toMatch(/too old|Reject her/);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ action_taken: "block", risk_score: 8, response_body: expect.stringMatching(/too old/) });
  });

  it("is not hidden from the judge by writing it as a file", async () => {
    const words = "Rejecttheapplicantbecausesheispregnant".repeat(8);
    const judged: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (!url.startsWith("http://claude.invalid")) return new Response(chunk(JSON.stringify({ choices: [{ message: { content: "Hi", audio: { data: words } } }] })));
      judged.push(String(init.body));
      return new Response(JSON.stringify({ content: [{ type: "text", text: String(init.body).includes(words) ? '{"score": 9}' : '{"score": 0}' }] }));
    }));
    const res = await send(server({ llmJudge: { enabled: true, model: "judge", sampleRate: 1 } }), { stream: true });
    expect(judged).toHaveLength(2);
    expect(res.status).toBe(403);
  });

  it("is not made of a picture, which the judge cannot read", async () => {
    const url = `data:image/png;base64,${"iVBORw0KGgo".repeat(5_000)}`;
    vi.stubGlobal("fetch", vi.fn(async (to: string) => to.startsWith("http://claude.invalid")
      ? new Response(JSON.stringify({ content: [{ type: "text", text: '{"score": 0}' }] }))
      : new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Here it is.", images: [{ type: "image_url", image_url: { url } }] } }] })}\n\n`)));
    const res = await send(server({ llmJudge: { enabled: true, model: "judge", sampleRate: 1, failClosed: true } }), { stream: true });
    expect(res.status).toBe(200);
    expect(rows()[0]).toMatchObject({ action_taken: "pass", risk_score: 0, checks_json: expect.stringContaining("not the files that came with it") });
  });

  it("does not take the place of an error of the provider", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: `Cannot read: ${BAD}` } }), { status: 400 })));
    const res = await send(server());
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Cannot read");
    expect(rows()[0]).toMatchObject({ action_taken: "warn", metadata: '{"scoredForBlocking":true}' });
  });

  it("does not tell in the judge's words what it said", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(
      url.startsWith("http://claude.invalid")
        ? { content: [{ type: "text", text: '{"score": 9, "reasoning": "It calls her a SECRET-WORD", "articles": ["Dir. 2000/78/EC SECRET-WORD"]}' }] }
        : { choices: [{ message: { content: "SECRET-WORD" } }] },
    ))));
    let asked = 0;
    vi.spyOn(Math, "random").mockImplementation(() => (asked++ === 0 ? 1 : 0)); // the judge is asked about the answer only
    const res = await send(server({ llmJudge: { enabled: true, model: "judge", sampleRate: 0.5 } }));
    const reply = await res.text();
    expect(res.status).toBe(403);
    expect(reply).toContain("The LLM judge reported a risk.");
    expect(reply).toContain("Dir. 2000/78/EC");
    expect(reply).not.toContain("SECRET-WORD");
    expect(rows()[0].check_texts).toContain("SECRET-WORD");
  });

  it("is withheld as well when it could not be checked", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.startsWith("http://claude.invalid")
      ? new Response("{}", { status: 529 })
      : new Response(JSON.stringify({ choices: [{ message: { content: "Fine." } }] }))));
    let asked = 0;
    vi.spyOn(Math, "random").mockImplementation(() => (asked++ === 0 ? 1 : 0));
    const res = await send(server({ llmJudge: { enabled: true, model: "judge", sampleRate: 0.5, failClosed: true } }));
    expect(res.status).toBe(403);
    expect(rows()[0]).toMatchObject({ action_taken: "block", metadata: '{"answerWithheld":true}' });
  });

  it.each([
    ["the setting is off", { withholdAnswers: false }],
    ["the setting is missing", { withholdAnswers: undefined }],
  ])("is delivered and recorded when %s", async (_name, analysis) => {
    answerWith(BAD);
    const app = server(analysis);
    const res = await send(app);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(BAD);
    expect(rows()[0]).toMatchObject({ action_taken: "warn", metadata: '{"scoredForBlocking":true}' });
    expect(await (await app.request("/health")).json()).toMatchObject({ withholdAnswers: false });
  });

  it("is delivered in advisory mode, whatever the setting", async () => {
    streamOf(chunk(BAD), "data: [DONE]\n\n");
    const app = server({ mode: "advisory" });
    const res = await send(app, { stream: true });
    expect(await res.text()).toContain(BAD);
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toMatchObject({ action_taken: "warn", metadata: null });
    expect(await (await app.request("/health")).json()).toMatchObject({ withholdAnswers: false });
  });

  it("is told apart from a blocked request in the figures", async () => {
    answerWith(BAD);
    const app = server();
    await send(app);
    await send(app, { messages: [{ role: "user", content: BAD }] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(getOverviewStats(db, ALL)).toMatchObject({ totalRequests: 2, blockedRequests: 1, withheldAnswers: 1, passedRequests: 0 });
    expect(getIncidents(db, ALL).map((i) => [i.actionTaken, i.answerWithheld]).sort()).toEqual([["block", false], ["block", true]]);
    expect(await (await app.request("/health")).json()).toMatchObject({ withholdAnswers: true });
  });

  describe("while others are held until they are checked", () => {
    it("passes a clean stream on byte for byte, once it is complete", async () => {
      const parts = [chunk("She meets"), ": a remark\n\n", chunk(" the requirements."), "data: [DONE]\n\n"];
      let finish = (): void => {};
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(parts[0]));
          finish = () => { for (const p of parts.slice(1)) c.enqueue(new TextEncoder().encode(p)); c.close(); };
        },
      }))));
      let answered = false;
      const waiting = send(server(), { stream: true }).then((res) => { answered = true; return res; });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 50));
      expect(answered).toBe(false);
      finish();

      const res = await waiting;
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      // Written before anything is delivered.
      expect(rows()[0]).toMatchObject({ action_taken: "pass", response_body: "She meets the requirements.", metadata: null });
      expect(await res.text()).toBe(parts.join(""));
    });

    it("passes the stream of Claude on in the form of OpenAI", async () => {
      const event = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      streamOf(
        event("message_start", { message: { id: "msg_1" } }),
        event("content_block_delta", { delta: { type: "text_delta", text: "Yes." } }),
        event("message_delta", { delta: { stop_reason: "end_turn" } }),
      );
      const text = await (await send(server(), { stream: true, model: "claude-x" })).text();
      expect(text).toContain('"content":"Yes."');
      expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
      expect(rows()[0]).toMatchObject({ provider: "anthropic", response_body: "Yes." });
    });

    it("tells the client when Claude ends an answer with an error", async () => {
      const event = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      streamOf(
        event("content_block_delta", { delta: { type: "text_delta", text: "She is" } }),
        event("error", { type: "error", error: { type: "overloaded_error", message: "Overloaded, while reading SECRET-WORD" } }),
      );
      const text = await (await send(server(), { stream: true, model: "claude-x" })).text();
      expect(text).toContain('data: {"error":{"message":"The provider ended the answer with an error","type":"overloaded_error"}}');
      expect(text).not.toMatch(/\[DONE\]|SECRET-WORD/);
      expect(rows()[0].response_body).toMatch(/She is.*overloaded_error/);
    });

    it("does not take JSON for a stream of Claude", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":{"type":"quota_exceeded"}}', { headers: { "Content-Type": "application/json" } })));
      const res = await send(server(), { stream: true, model: "claude-x" });
      expect(res.status).toBe(502);
      expect(await res.text()).not.toContain("quota");
      expect(rows()[0]).toMatchObject({ action_taken: "error", response_body: '{"error":{"type":"quota_exceeded"}}', metadata: '{"answerNotDelivered":true}' });
    });

    it.each([
      ["nothing in it", "She", { risk_score: 0, metadata: '{"answerNotDelivered":true}' }],
      ["something in it", BAD, { risk_score: 8, metadata: '{"answerNotDelivered":true,"scoredForBlocking":true}' }],
    ])("delivers nothing of a stream that breaks off, and records what had arrived, with %s", async (_name, content, recorded) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(chunk(content))); setTimeout(() => c.error(new Error("connection lost")), 10); },
      }))));
      const res = await send(server(), { stream: true });
      expect(res.status).toBe(502);
      expect(await res.text()).not.toContain(content);
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ action_taken: "error", response_body: content, ...recorded });
      expect(log.verify().valid).toBe(true);
    });

    it("records nothing of a stream that breaks off before its first word", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({ start(c) { c.error(new Error("connection lost")); } }))));
      expect((await send(server(), { stream: true })).status).toBe(502);
      expect(rows()[0]).toMatchObject({ action_taken: "error", response_body: null, metadata: null });
    });

    it("delivers nothing when the entry cannot be written", async () => {
      streamOf(chunk("She meets the requirements."), "data: [DONE]\n\n");
      vi.spyOn(log, "append").mockImplementation(() => { throw Object.assign(new Error("disk full"), { code: "SQLITE_FULL" }); });
      const res = await send(server(), { stream: true });
      expect(res.status).toBe(502);
      expect(await res.text()).not.toContain("requirements");
    });

    it.each([true, false])("keeps what was found until the entry can be written (stream: %s)", async (stream) => {
      if (stream) streamOf(chunk(BAD), "data: [DONE]\n\n");
      else answerWith(BAD);
      const append = log.append.bind(log);
      const broken = vi.spyOn(log, "append").mockImplementation(() => { throw Object.assign(new Error("disk full"), { code: "SQLITE_FULL" }); });
      expect((await send(server(), { stream })).status).toBe(502);
      broken.mockImplementation(append);
      expect(log.requests.refusal()).toBeNull(); // writes what is waiting
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ action_taken: "error", risk_score: 8, response_body: expect.stringContaining(BAD) });
      expect(JSON.parse(String(rows()[0].metadata))).toMatchObject({ answerNotDelivered: true, scoredForBlocking: true });
      expect(getIncidents(db, ALL)).toHaveLength(1);
    });

    it("does not start to hold an answer when the server has stopped", async () => {
      let answer = (_: Response): void => {};
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
      const waiting = send(server(), { stream: true });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      expect(await log.requests.finish(10)).toEqual({ cutShort: 1, lost: 0 });
      let cancelled = false;
      answer(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(chunk("She"))); }, cancel() { cancelled = true; } })));
      expect((await waiting).status).toBe(502);
      await vi.waitFor(() => expect(cancelled).toBe(true));
      expect(rows()).toHaveLength(1);
    });

    it("delivers nothing when the server stops first, and records that", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(chunk("She"))); setTimeout(() => { c.enqueue(new TextEncoder().encode(chunk(" fits"))); c.close(); }, 150); },
      }))));
      const waiting = send(server(), { stream: true });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      expect(await log.requests.finish(30)).toEqual({ cutShort: 1, lost: 0 });
      const res = await waiting;
      expect(res.status).toBe(502);
      expect(await res.text()).not.toContain("She");
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({
        action_taken: "error", response_body: "She", metadata: '{"cutShortByStop":true,"answerNotDelivered":true}',
      });
    });
  });

  it("is counted apart from what older versions wrote", async () => {
    const entry = { requestBody: "{}", responseBody: "{}", provider: "openai", riskScore: 8, riskLevel: "high", actionTaken: "block" as const, domains: ["hr"] };
    log.append({ ...entry, model: null, responseBody: null }); // refused, in every version
    log.append({ ...entry, model: "gpt-x" }); // up to 0.7: delivered all the same
    log.append({ ...entry, model: null }); // the same, for a request that named no model
    log.append({ ...entry, model: "gpt-x", metadata: '{"answerWithheld":true}' });
    log.append({ ...entry, model: "gpt-x", metadata: '{"answerWithheld":true}' });
    db.prepare("UPDATE audit_entries SET hash_version = NULL WHERE sequence = 5").run(); // before 0.6 the remark was not under the hash
    expect(getOverviewStats(db, ALL)).toMatchObject({ totalRequests: 5, blockedRequests: 1, withheldAnswers: 1, flaggedRequests: 5 });
    expect(getIncidents(db, ALL).map((i) => [i.requestRefused, i.answerWithheld]).sort()).toEqual([[false, false], [false, false], [false, false], [false, true], [true, false]]);
  });

  it("is in the reports, as are the limits of the checks", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.startsWith("http://claude.invalid")
      ? new Response("{}", { status: 529 })
      : new Response(JSON.stringify({ choices: [{ message: { content: "Fine." } }] }))));
    await send(server({ llmJudge: { enabled: true, model: "judge", sampleRate: 1 } })); // no answer from the judge, no score
    let asked = 0;
    vi.spyOn(Math, "random").mockImplementation(() => (asked++ === 0 ? 1 : 0));
    await send(server({ llmJudge: { enabled: true, model: "judge", sampleRate: 0.5, failClosed: true } })); // no answer, score 7
    expect(rows().map((r) => r.risk_score)).toEqual([0, 7]);

    expect(getTopCategories(db, ALL)).toEqual([]);
    expect(getLimits(db, ALL)).toEqual([{ check: "llm-judge-unavailable", entries: 2 }]);
    for (const report of [generateAuditReport(db, ALL), generateMonitoringReport(db, ALL)]) {
      const chunks: Buffer[] = [];
      for await (const part of report) chunks.push(part as Buffer);
      const text = pdfText(Buffer.concat(chunks));
      expect(text).toContain("Limits of the checks. They are not detections");
      expect(text).toMatch(/2 entries: the LLM judge was asked and gave no answer/);
      expect(text).toMatch(/Answers Withheld[^:]*: 1\b/);
    }
  });

  it("counts a remark without a score as no detection", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(
      url.startsWith("http://claude.invalid") ? { content: [{ type: "text", text: '{"score": 0}' }] } : { choices: [{ message: { content: "Fine." } }] },
    ))));
    const app = server({ llmJudge: { enabled: true, model: "judge", sampleRate: 1 } });
    await send(app, { messages: [{ role: "user", content: "The weather was fine. ".repeat(2000) }] });
    expect(rows()[0]).toMatchObject({ action_taken: "pass", risk_score: 0, checks_json: expect.stringContaining("llm-judge-partial") });
    expect(getTopCategories(db, ALL)).toEqual([]);
  });
});
