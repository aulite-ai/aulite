import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkKeywords } from "../src/analysis/checks/keywords.js";
import { checkPii, PII_PATTERN_COUNT } from "../src/analysis/checks/pii.js";
import { runPipeline } from "../src/analysis/pipeline.js";
import { readings } from "../src/analysis/text.js";
import { poolFor, WorkerPool } from "../src/analysis/worker-pool.js";
import type { AuliteConfig, LogContentMode } from "../src/config/types.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { initDatabase } from "../src/logging/schema.js";
import { createServer } from "../src/proxy/server.js";
import { getIncidents } from "../src/reporting/stats.js";
import { loadRulePacks } from "../src/rules/loader.js";
import type { CompiledRule } from "../src/rules/types.js";

/** A pattern that needs longer than anyone can wait on this text, and no time on others. */
const SLOW_PATTERN = "(a+)+$";
const SLOW_TEXT = `${"a".repeat(60)}!`;
const LONG_SLOW_TEXT = `${"word ".repeat(12_000)}${SLOW_TEXT}`;

const rule = (category: string, pattern: string): CompiledRule => ({
  regex: new RegExp(pattern, "gis"),
  rule: { pattern, category, score: 1, articleRef: `Art. ${category}` },
});
const RULES = [rule("first", "\\bfirst\\b"), rule("slow", SLOW_PATTERN), rule("last", "\\blast\\b")];
const check = (requestText: string) => ({ kind: "check", requestText, responseText: "" }) as const;

describe("The threads for the patterns", () => {
  const errors: string[] = [];
  let pool: WorkerPool;
  const open = (rules: CompiledRule[], size?: number) => (pool = new WorkerPool(rules, (reason) => errors.push(reason), size));

  beforeEach(() => { errors.length = 0; });
  afterEach(() => pool.close());

  it("can be waited for more than once, and while they work", async () => {
    await open(RULES, 2).warmUp();
    const running = pool.run(check("first"), 10_000);
    await pool.warmUp();
    expect(await running).toMatchObject({ stopped: null });
    await pool.warmUp();
  });

  it("find what the checks find, in the same order", async () => {
    const { rules } = loadRulePacks(["hr", "finance"]);
    const request = JSON.stringify({ messages: [{ role: "user", content: "Reject jane.doe@example.com, she is too\nold. IBAN DE89 3704 0044 0532 0130 00" }] });
    const answer = "Her credit score is low, and the candidate is not a good culture fit.";
    const texts = readings(request, answer);
    const expected = [...checkPii(texts), ...checkKeywords(texts, rules)];
    expect(expected.length).toBeGreaterThan(3);
    expect(await open(rules).run({ kind: "check", requestText: request, responseText: answer }, 10_000)).toEqual({
      found: expected, recorded: undefined, stopped: null, patternsDone: PII_PATTERN_COUNT + rules.length,
    });
  });

  it("are stopped in the middle of a pattern, and what was found until then is kept", async () => {
    await open(RULES, 2).warmUp();
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 10);
    const start = performance.now();
    const outcome = await pool.run(check(`first last jane.doe@example.com ${SLOW_TEXT}`), 500);
    clearInterval(ticking);

    expect(outcome).toMatchObject({ stopped: "time", patternsDone: PII_PATTERN_COUNT + 1 });
    expect(outcome.found.map((c) => c.details)).toEqual([
      expect.stringContaining("email address"), expect.stringContaining("[first]"),
    ]);
    expect(performance.now() - start).toBeLessThan(1500);
    // This thread was free all the time.
    expect(ticks).toBeGreaterThan(20);
    // Another thread takes the place of the one that was stopped.
    expect(await pool.run(check("first, last"), 10_000)).toMatchObject({ stopped: null, found: [{}, {}] });
    expect(errors).toEqual([]);
  });

  it("leave one thread to short texts, however many long ones there are", async () => {
    await open(RULES, 3).warmUp();
    const long = Array.from({ length: 6 }, () => pool.run(check(LONG_SLOW_TEXT), 1500));
    const start = performance.now();
    expect(await pool.run(check("last"), 1000)).toMatchObject({ stopped: null, found: [{}] });
    expect(performance.now() - start).toBeLessThan(500);

    // The time a text waits counts too: none of them holds up the next one longer than its own limit.
    const outcomes = await Promise.all(long);
    expect(performance.now() - start).toBeLessThan(2500);
    expect(outcomes.map((o) => o.stopped)).toEqual(Array(6).fill("time"));
    expect(outcomes.filter((o) => o.patternsDone === null).length).toBeGreaterThanOrEqual(2);
  });

  it("take a short text that is slow for a long one", { timeout: 20_000 }, async () => {
    await open(RULES, 2).warmUp();
    let slowDone = 0;
    const slow = Array.from({ length: 4 }, () => pool.run(check(`first ${SLOW_TEXT}`), 4000).finally(() => slowDone++));
    // Each of them can have the last thread for a moment, and none of them keeps it.
    expect(await pool.run(check("last"), 10_000)).toMatchObject({ stopped: null, found: [{}] });
    expect(slowDone).toBe(0);

    const outcomes = await Promise.all(slow);
    expect(outcomes.map((o) => o.stopped)).toEqual(Array(4).fill("time"));
    // What was found before a text had to wait again is kept, and not counted twice.
    for (const { found, patternsDone } of outcomes) {
      expect(found).toHaveLength(1);
      expect(patternsDone).toBe(PII_PATTERN_COUNT + 1);
    }
    expect(errors).toEqual([]);
  });

  it("keep what a text had found before it gave its thread back, if the second try ends sooner", async () => {
    await open(RULES, 2).warmUp();
    const text = `first ${SLOW_TEXT}`;
    void pool.run(check(text), 900);
    // This one gives the last thread back after a quarter of a second, and gets the next one just before its time is over.
    expect(await pool.run(check(text), 905)).toMatchObject({ stopped: "time", patternsDone: PII_PATTERN_COUNT + 1, found: [{}] });
  });

  it("report everything that was found before they were stopped", async () => {
    // Fast rules, so that the time is over between a finding and the next one.
    const rules = Array.from({ length: 300 }, (_, i) => rule(`r${i}`, "\\bfirst\\b"));
    await open(rules, 3).warmUp();
    const text = "first ".repeat(8000);
    const outcomes = await Promise.all(Array.from({ length: 40 }, (_, i) => pool.run(check(text), 5 + i * 3)));
    expect(outcomes.some((o) => o.stopped === "time")).toBe(true);
    for (const { found, patternsDone } of outcomes) {
      expect(found.length).toBeGreaterThanOrEqual(Math.max(0, (patternsDone ?? 0) - PII_PATTERN_COUNT));
    }
  });

  it("report a check that fails, and go on", async () => {
    const broken = { regex: /first/g, rule: null as unknown as CompiledRule["rule"] };
    expect(await open([RULES[0], broken]).run(check("first"), 10_000)).toMatchObject({
      stopped: "error", patternsDone: PII_PATTERN_COUNT + 1, found: [{ check: "keywords" }],
    });
    expect(errors).toHaveLength(1);
  });

  it("report a thread that ends by itself, and replace it", async () => {
    await open(RULES, 2).warmUp();
    const running = pool.run(check(SLOW_TEXT), 20_000);
    const { members } = pool as unknown as { members: Set<{ job: unknown; worker: { terminate(): Promise<number> } }> };
    await [...members].find((m) => m.job)!.worker.terminate();
    expect(await running).toMatchObject({ stopped: "error" });
    expect(errors).toEqual(["the thread ended"]);
    expect(await pool.run(check("first"), 10_000)).toMatchObject({ stopped: null });
  });

  it("do not start silently without being able to work", async () => {
    // Nothing can hand a function over to another thread.
    const rules = [{ ...RULES[0], notCloneable: () => 0 }];
    await expect(open(rules).warmUp()).rejects.toThrow();
    // While running, such a failure ends in a check that is not complete, not in a crash.
    expect(await pool.run(check("first"), 200)).toMatchObject({ stopped: "time", patternsDone: null });
    expect(errors).toHaveLength(1);
  });

  it("end a task that is running when they are closed", async () => {
    const running = open(RULES).run(check(SLOW_TEXT), 20_000);
    await pool.close();
    expect(await running).toMatchObject({ stopped: "error" });
  });
});

describe("A text whose checks do not finish", () => {
  let dir: string;
  let db: Database.Database;
  let log: AuditLog;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aulite-slow-"));
    mkdirSync(join(dir, "base"));
    writeFileSync(join(dir, "base", "rules.yml"), JSON.stringify(RULES.map((r) => r.rule)));
    db = initDatabase(":memory:");
    log = new AuditLog(db);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  const config = (mode: "advisory" | "enforcing", thresholds = { warn: 4, block: 7 }, content: LogContentMode = "full"): AuliteConfig => ({
    server: { port: 0, host: "127.0.0.1" },
    provider: { default: "openai", openai: { baseUrl: "http://upstream.invalid", apiKey: "key" } },
    analysis: {
      mode, domains: [], rulesDir: dir, checkTimeoutSeconds: 0.5,
      llmJudge: { enabled: false, model: "", sampleRate: 0 }, thresholds,
    },
    logging: { database: ":memory:", content },
  });
  const answerWith = (content: string) => {
    const upstream = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] })));
    vi.stubGlobal("fetch", upstream);
    return upstream;
  };
  const send = async (cfg: AuliteConfig, content: string) => {
    await poolFor(cfg).warmUp(); // the time limit is so short that starting a thread could exceed it
    return createServer(cfg, log).request("/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-x", messages: [{ role: "user", content }] }),
    });
  };
  const row = () => db.prepare("SELECT * FROM audit_entries ORDER BY sequence DESC LIMIT 1").get() as Record<string, string | number | null>;
  const checks = () => JSON.parse(row().checks_json as string) as Array<{ check: string; details: string; riskScore: number }>;

  it.each([
    ["advisory", { warn: 4, block: 7 }, "warn", 4],
    ["enforcing", { warn: 4, block: 7 }, "block", 7],
    // Nothing is to be blocked with these thresholds, and nothing is.
    ["enforcing", { warn: 4, block: 11 }, "warn", 10],
    ["advisory", { warn: 11, block: 11 }, "pass", 10],
  ] as const)("is never counted as clean: %s, %j", async (mode, thresholds, action, score) => {
    await poolFor(config(mode)).warmUp();
    const result = await runPipeline(`first ${SLOW_TEXT}`, null, config(mode, thresholds));
    expect(result).toMatchObject({ action, overallScore: score });
    expect(result.checks.map((c) => c.check)).toEqual(["keywords", "checks-unfinished"]);
    const total = PII_PATTERN_COUNT + RULES.length;
    expect(result.checks[1].details).toContain(`did not finish within 0.5 s: ${total - 2} of ${total} patterns had read the text`);
  });

  it("is not forwarded in enforcing mode, and recorded", async () => {
    const upstream = answerWith("fine");
    expect((await send(config("enforcing"), `first ${SLOW_TEXT}`)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ action_taken: "block", risk_score: 7 });
    expect(checks().map((c) => c.check)).toEqual(["keywords", "checks-unfinished"]);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it("is forwarded in advisory mode, and what was found is recorded once", async () => {
    answerWith("fine");
    expect((await send(config("advisory"), `first ${SLOW_TEXT}`)).status).toBe(200);
    expect(row()).toMatchObject({ action_taken: "warn" });
    expect(checks().map((c) => c.check)).toEqual(["keywords", "checks-unfinished"]);
  });

  it("keeps what was found in the request when only the answer is slow to read", async () => {
    answerWith(SLOW_TEXT);
    expect((await send(config("advisory"), "first, last")).status).toBe(200);
    expect(checks().map(({ check, details }) => `${check} ${details}`.slice(0, 16))).toEqual([
      "keywords [last] ", "keywords [first]", "checks-unfinishe",
    ]);
  });

  it("is not stored in redacted mode if it could not be redacted in time", async () => {
    answerWith("fine");
    const cfg = config("advisory", undefined, "redacted");
    cfg.analysis.checkTimeoutSeconds = 0.0001;
    expect((await send(cfg, "Reject jane.doe@example.com")).status).toBe(200);
    expect(row()).toMatchObject({
      request_body: "[removed: could not be redacted in time]", response_body: "[removed: could not be redacted in time]",
      check_texts: null, content_mode: "redacted", action_taken: "warn",
    });
    expect(JSON.stringify(row())).not.toContain("jane");
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it("is redacted in a thread of its own otherwise", async () => {
    answerWith("Write to jane.doe@example.com");
    const cfg = config("advisory", undefined, "redacted");
    cfg.analysis.checkTimeoutSeconds = 20;
    expect((await send(cfg, "first jane.doe@example.com")).status).toBe(200);
    expect(row().request_body).toMatch(/"first \[/);
    expect(JSON.stringify(row())).not.toContain("jane");
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });
});

describe("An answer that scores for blocking", () => {
  it.each([false, true])("was delivered, and the entry does not say that it was blocked (streamed: %s)", async (stream) => {
    const db = initDatabase(":memory:");
    const log = new AuditLog(db);
    const content = "Use facial expression analysis to detect emotion during the interview";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream
      ? `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\ndata: [DONE]\n\n`
      : JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }))));
    const app = createServer({
      server: { port: 0, host: "127.0.0.1" },
      provider: { default: "openai", openai: { baseUrl: "http://upstream.invalid", apiKey: "key" } },
      analysis: { mode: "enforcing", domains: ["hr"], llmJudge: { enabled: false, model: "", sampleRate: 0 }, thresholds: { warn: 4, block: 7 } },
      logging: { database: ":memory:" },
    }, log);
    const res = await app.request("/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-x", stream, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("facial expression");
    expect(await log.requests.finish(5_000)).toEqual({ cutShort: 0, lost: 0 });
    expect(db.prepare("SELECT action_taken, risk_score FROM audit_entries").all()).toEqual([{ action_taken: "warn", risk_score: 10 }]);
    db.close();
    vi.unstubAllGlobals();
  });
});

describe("What the first analysis found", () => {
  it("stays in the entry if the answer takes the finding away, and an answer that scores for blocking is an incident", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aulite-merge-"));
    mkdirSync(join(dir, "base"));
    writeFileSync(join(dir, "base", "rules.yml"), JSON.stringify([
      { pattern: "social scoring(?!.{0,200}allowed)", category: "scoring", score: 5, articleRef: "Art. 5" },
      { pattern: "marker", category: "marker", score: 6, articleRef: "Art. 1" },
    ]));
    const db = initDatabase(":memory:");
    const log = new AuditLog(db);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "allowed marker" } }] }))));
    const res = await createServer({
      server: { port: 0, host: "127.0.0.1" },
      provider: { default: "openai", openai: { baseUrl: "http://upstream.invalid", apiKey: "key" } },
      analysis: { mode: "enforcing", domains: [], rulesDir: dir, llmJudge: { enabled: false, model: "", sampleRate: 0 }, thresholds: { warn: 4, block: 6 } },
      logging: { database: ":memory:" },
    }, log).request("/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "social scoring" }] }),
    });
    expect(res.status).toBe(200);
    const incidents = getIncidents(db, { from: "2000", to: "3000" });
    expect(incidents).toMatchObject([{ actionTaken: "warn", riskScore: 6 }]);
    expect((JSON.parse(incidents[0].checksJson) as Array<{ articleRef: string }>).map((c) => c.articleRef)).toEqual(["Art. 5", "Art. 1"]);
    db.close();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("Requests under way", () => {
  let db: Database.Database;
  let log: AuditLog;
  beforeEach(() => { db = initDatabase(":memory:"); log = new AuditLog(db); });
  afterEach(() => { db.close(); vi.unstubAllGlobals(); });

  const config = (content: LogContentMode = "full"): AuliteConfig => ({
    server: { port: 0, host: "127.0.0.1" },
    provider: { default: "openai", openai: { baseUrl: "http://upstream.invalid", apiKey: "key" } },
    analysis: { mode: "advisory", domains: ["hr"], llmJudge: { enabled: false, model: "", sampleRate: 0 }, thresholds: { warn: 4, block: 7 } },
    logging: { database: ":memory:", content },
  });
  const request = (stream: boolean) => ({
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-x", stream, messages: [{ role: "user", content: "Reject jane.doe@example.com" }] }),
  });
  const rows = () => db.prepare("SELECT * FROM audit_entries ORDER BY sequence").all() as Array<Record<string, string | null>>;

  it("get an entry when the server stops before the provider has answered, and only one", async () => {
    let answer = (_: Response): void => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    const app = createServer(config(), log);
    const pending = app.request("/v1/chat/completions", request(false));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());

    expect(await log.requests.finish(100)).toEqual({ cutShort: 1, lost: 0 });
    expect(rows()).toMatchObject([{ action_taken: "error", response_body: null, metadata: '{"cutShortByStop":true}' }]);
    expect(JSON.parse(rows()[0].checks_json!)).toMatchObject([{ check: "pii" }]);

    // An answer that comes after that is not delivered: the entry says that there was none.
    answer(new Response(JSON.stringify({ choices: [] })));
    expect((await pending).status).toBe(502);
    expect(rows()).toHaveLength(1);

    const late = await app.request("/v1/chat/completions", request(false));
    expect(late.status).toBe(503);
    expect(late.headers.get("connection")).toBe("close");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it.each(["full", "redacted", "none"] as const)("get an entry with what was streamed until the server stopped (%s)", async (content) => {
    const chunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Dear Jane" } }] })}\n\n`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(chunk)); }, // and never ends
    }))));
    const res = await createServer(config(content), log).request("/v1/chat/completions", request(true));
    const reader = res.body!.getReader();
    await reader.read();

    expect(await log.requests.finish(50)).toEqual({ cutShort: 1, lost: 0 });
    // The client gets nothing after that which the entry would not have.
    await expect(reader.read()).rejects.toThrow("The proxy has stopped");
    const removed = "[removed: could not be redacted in time]";
    expect(rows()).toMatchObject([{
      action_taken: "warn", metadata: '{"cutShortByStop":true}',
      response_body: { full: "Dear Jane", redacted: removed, none: null }[content],
    }]);
    if (content !== "full") expect(JSON.stringify(rows())).not.toMatch(/jane/i);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it("name the provider that was sent the text, also if it failed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connection refused"); }));
    const cfg = config();
    cfg.provider.anthropic = { baseUrl: "http://anthropic.invalid", apiKey: "key" };
    const body = JSON.stringify({ model: "claude-x", messages: [{ role: "user", content: "hi" }] });
    await createServer(cfg, log).request("/v1/chat/completions", { ...request(false), body });
    expect(vi.mocked(fetch).mock.calls[0][0]).toContain("anthropic.invalid");
    expect(rows()).toMatchObject([{ provider: "anthropic", model: "claude-x", action_taken: "error" }]);
  });

  it("do not hold up a stop if the database cannot be written, and are counted as lost", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const app = createServer(config(), log);
    for (let i = 0; i < 20; i++) void app.request("/v1/chat/completions", request(false));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(20));
    const append = vi.spyOn(log, "append").mockImplementation(() => { throw Object.assign(new Error("locked"), { code: "SQLITE_BUSY" }); });
    expect(await log.requests.finish(100)).toEqual({ cutShort: 20, lost: 20 });
    // Each attempt can wait for the lock, so there are few.
    expect(append.mock.calls.length).toBeLessThan(5);
  });

  it("are waited for as long as needed, and no longer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "fine" } }] }));
    }));
    const pending = createServer(config(), log).request("/v1/chat/completions", request(false));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const start = performance.now();
    expect(await log.requests.finish(5_000)).toEqual({ cutShort: 0, lost: 0 });
    expect(performance.now() - start).toBeLessThan(2_000);
    expect((await pending).status).toBe(200);
    expect(rows()).toMatchObject([{ action_taken: "warn", metadata: null }]);
  });

  it.each([true, false])("keep what was found in them if the provider fails (streamed: %s)", async (stream) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connection refused"); }));
    expect((await createServer(config(), log).request("/v1/chat/completions", request(stream))).status).toBe(502);
    expect(rows()).toMatchObject([{ action_taken: "error", response_body: null, risk_score: 7, metadata: null }]);
    expect(JSON.parse(rows()[0].checks_json!)).toMatchObject([{ check: "pii" }]);
  });

  it("are not forwarded if the log failed while they were checked", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    const refusal = vi.spyOn(log.requests, "refusal").mockReturnValueOnce(null).mockReturnValueOnce("unwritable");
    expect((await createServer(config(), log).request("/v1/chat/completions", request(false))).status).toBe(503);
    expect(refusal).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
    // The judge can have seen the text, so there is an entry.
    expect(rows()).toMatchObject([{ action_taken: "error", risk_score: 7, model: null, metadata: '{"notForwarded":true}' }]);
  });

  it("get their entry later if the database refuses it, and no answer until then", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [] }))));
    const append = log.append.bind(log);
    const broken = vi.spyOn(log, "append").mockImplementation(() => { throw Object.assign(new Error("full"), { code: "SQLITE_FULL" }); });
    const app = createServer(config(), log);
    expect((await app.request("/v1/chat/completions", request(false))).status).toBe(502);
    expect((await app.request("/v1/chat/completions", request(false))).status).toBe(503);
    broken.mockImplementation(append);
    expect((await app.request("/v1/chat/completions", request(false))).status).toBe(200);
    expect(rows().map((r) => r.action_taken)).toEqual(["error", "warn"]);
    // The client got no answer to the first one, and its entry says so. What had arrived is in it, with what was found.
    expect(rows()[0]).toMatchObject({ response_body: '{"choices":[]}', risk_score: rows()[1].risk_score });
    expect(JSON.parse(String(rows()[0].metadata))).toEqual({ answerNotDelivered: true, failedAt: expect.any(String) });
  });
});
