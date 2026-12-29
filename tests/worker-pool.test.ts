import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkKeywords } from "../src/analysis/checks/keywords.js";
import { checkPii, PII_PATTERN_COUNT } from "../src/analysis/checks/pii.js";
import { runPipeline } from "../src/analysis/pipeline.js";
import { readings } from "../src/analysis/text.js";
import { WorkerPool } from "../src/analysis/worker-pool.js";
import type { AuliteConfig, LogContentMode } from "../src/config/types.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { initDatabase } from "../src/logging/schema.js";
import { createServer } from "../src/proxy/server.js";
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
    expect(outcomes.filter((o) => o.patternsDone === 0).length).toBeGreaterThanOrEqual(3);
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
    expect(await pool.run(check("first"), 200)).toMatchObject({ stopped: "time", patternsDone: 0 });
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
      mode, domains: [], rulesDir: dir, checkTimeoutSeconds: 0.3,
      llmJudge: { enabled: false, model: "", sampleRate: 0 }, thresholds,
    },
    logging: { database: ":memory:", content },
  });
  const answerWith = (content: string) => {
    const upstream = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] })));
    vi.stubGlobal("fetch", upstream);
    return upstream;
  };
  const send = (cfg: AuliteConfig, content: string, fields: object = {}) =>
    createServer(cfg, log).request("/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-x", messages: [{ role: "user", content }], ...fields }),
    });
  const row = () => db.prepare("SELECT * FROM audit_entries ORDER BY sequence DESC LIMIT 1").get() as Record<string, string | number | null>;
  const checks = () => JSON.parse(row().checks_json as string) as Array<{ check: string; details: string; riskScore: number }>;

  it.each([
    ["advisory", { warn: 4, block: 7 }, "warn", 4],
    ["enforcing", { warn: 4, block: 7 }, "block", 7],
    // Nothing is to be blocked with these thresholds, and nothing is.
    ["enforcing", { warn: 4, block: 11 }, "warn", 10],
    ["advisory", { warn: 11, block: 11 }, "pass", 10],
  ] as const)("is never counted as clean: %s, %j", async (mode, thresholds, action, score) => {
    const result = await runPipeline(`first ${SLOW_TEXT}`, null, config(mode, thresholds));
    expect(result).toMatchObject({ action, overallScore: score });
    expect(result.checks.map((c) => c.check)).toEqual(["keywords", "checks-unfinished"]);
    const total = PII_PATTERN_COUNT + RULES.length;
    expect(result.checks[1].details).toContain(`did not finish within 0.3 s: ${total - 2} of ${total} patterns had read the text`);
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
    expect((await send(config("advisory", undefined, "redacted"), "first jane.doe@example.com")).status).toBe(200);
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
    expect(await log.complete(5_000)).toBe(0);
    expect(db.prepare("SELECT action_taken, risk_score FROM audit_entries").all()).toEqual([{ action_taken: "warn", risk_score: 10 }]);
    db.close();
    vi.unstubAllGlobals();
  });
});

describe("Entries that are on their way", () => {
  it("are waited for, but not forever", async () => {
    const db = initDatabase(":memory:");
    const log = new AuditLog(db);
    expect(await log.complete(5_000)).toBe(0);
    log.expect(new Promise((resolve) => setTimeout(resolve, 50)));
    log.expect(new Promise(() => {}));
    expect(await log.complete(150)).toBe(1);
    db.close();
  });
});
