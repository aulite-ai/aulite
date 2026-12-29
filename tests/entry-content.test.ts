import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { countErasable, eraseContent, redactBody, startContentRetention } from "../src/logging/entry-content.js";
import { getContentUsage, getIncidents, getTopCategories } from "../src/reporting/stats.js";
import { createServer } from "../src/proxy/server.js";
import { checkPii } from "../src/analysis/checks/pii.js";
import { readableText } from "../src/analysis/text.js";
import type { AuliteConfig, LogContentMode } from "../src/config/types.js";
import samples from "./fixtures/personal-data.json" with { type: "json" };

const ALL = { from: "2000-01-01", to: "2100-01-01" };
const EMAIL = "jane.doe@applicant.example";
const PHRASE = "too old for this position";
const VERDICT = "The candidate Jane Doe is judged by age";

let dir: string;
let dbPath: string;
let db: Database.Database;
let log: AuditLog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aulite-content-"));
  dbPath = join(dir, "audit.db");
  db = initDatabase(dbPath);
  log = new AuditLog(db);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

/** Everything SQLite keeps on disk: the database and its write-ahead log, deleted pages included. */
function onDisk(): string {
  return [dbPath, `${dbPath}-wal`].filter(existsSync).map((f) => readFileSync(f, "latin1")).join("");
}

function row(sequence = 1): Record<string, unknown> {
  return db.prepare("SELECT * FROM audit_entries WHERE sequence = ?").get(sequence) as Record<string, unknown>;
}

const checks = [
  { check: "pii", riskScore: 7, riskLevel: "high", details: "Found 1 potential email address(s) in text.", flaggedContent: EMAIL, articleRef: "GDPR Art. 5(1)(c)" },
  { check: "keywords", riskScore: 8, riskLevel: "high", details: "[proxy_age] Matched 1 passage(s). Dir. 2000/78/EC", flaggedContent: PHRASE, articleRef: "Dir. 2000/78/EC" },
  { check: "llm-judge", riskScore: 9, riskLevel: "critical", details: "The LLM judge reported a risk.", reasoning: `${VERDICT}, see ${EMAIL}`, articleRef: "Dir. 2000/78/EC" },
];
const entry = {
  requestBody: JSON.stringify({ messages: [{ role: "user", content: `${EMAIL} is ${PHRASE}` }] }),
  responseBody: JSON.stringify({ answer: `Write to ${EMAIL}` }),
  provider: "anthropic", model: "m", riskScore: 9, riskLevel: "critical", actionTaken: "warn",
  checksJson: JSON.stringify(checks), domains: ["hr"],
};

function appendIn(mode: LogContentMode): void {
  log.setContentMode(mode);
  log.append(entry);
}

describe("How much text the audit log keeps", () => {
  it("keeps the text as it was sent by default", () => {
    log.append(entry);
    expect(row()).toMatchObject({ request_body: entry.requestBody, response_body: entry.responseBody, content_mode: "full" });
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it("removes recognised personal data in redacted mode and keeps the rest", () => {
    appendIn("redacted");
    expect(JSON.parse(row().request_body as string).messages[0].content).toBe(`[redacted: email address] is ${PHRASE}`);
    expect(onDisk()).not.toContain(EMAIL);
    expect(onDisk()).toContain(PHRASE);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it("keeps no text at all in none mode, and still says what was found", () => {
    appendIn("none");
    for (const text of [EMAIL, PHRASE, VERDICT, "messages"]) expect(onDisk()).not.toContain(text);
    expect(row()).toMatchObject({ request_body: "", response_body: null, check_texts: null, content_digest: null, content_salt: null });
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });

    expect(getTopCategories(db, ALL).map((c) => c.category).sort()).toEqual(["llm-judge", "pii", "proxy_age"]);
    const [incident] = getIncidents(db, ALL);
    expect(JSON.parse(incident.checksJson).map((c: { details: string }) => c.details)).toEqual(checks.map((c) => c.details));
  });

  it("shows the quoted text of the checks where it is stored", () => {
    appendIn("full");
    const shown = JSON.parse(getIncidents(db, ALL)[0].checksJson);
    expect(shown[1]).toMatchObject({ flaggedContent: PHRASE, details: `${checks[1].details} Matched text: "${PHRASE}".` });
    expect(shown[2].details).toContain(VERDICT);
    // The value of the personal data is in its own field and not repeated in the sentence.
    expect(shown[0]).toMatchObject({ flaggedContent: EMAIL, details: checks[0].details });
  });

  it("rejects an unknown mode instead of falling back to the full text", () => {
    expect(() => log.setContentMode("metadata" as LogContentMode)).toThrow(/content mode/);
  });

  it.each([
    ["request_body", "rewritten"],
    ["response_body", null],
    ["check_texts", null],
    ["check_texts", "[]"],
    ["content_salt", "00"],
    ["content_salt", null],
    ["content_digest", null],
    ["content_mode", "redacted"],
    ["content_mode", "none"],
    ["content_mode", null],
    ["checks_json", "[]"],
    // Marking an entry as erased does not hide text that is still there.
    ["content_erased_at", "2026-12-30T00:00:00.000Z"],
  ])("detects a changed %s (%s)", (column, value) => {
    appendIn("full");
    appendIn("full");
    db.prepare(`UPDATE audit_entries SET ${column} = ? WHERE sequence = 1`).run(value);
    expect(log.verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it.each([
    ["request_body", "planted"],
    ["response_body", "planted"],
    ["check_texts", '[{"flaggedContent":"planted"}]'],
    ["content_erased_at", "2026-12-30T00:00:00.000Z"],
  ])("detects a %s added to an entry recorded without text", (column, value) => {
    appendIn("none");
    db.prepare(`UPDATE audit_entries SET ${column} = ?`).run(value);
    expect(log.verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("gives equal texts different digests", () => {
    appendIn("full");
    appendIn("full");
    expect(row(1).content_digest).not.toBe(row(2).content_digest);
  });

  it("counts the entries of a period by what they hold", async () => {
    appendIn("full");
    appendIn("full");
    appendIn("none");
    await eraseContent(db, { id: row(1).id as string });
    expect(getContentUsage(db, ALL)).toEqual([
      { mode: "full", entries: 2, erased: 1 },
      { mode: "none", entries: 1, erased: 0 },
    ]);
  });
});

describe("Erasing the text of an entry", () => {
  it("removes it from the disk while the entry and the chain stay", async () => {
    appendIn("full");
    log.append({ ...entry, requestBody: "other", responseBody: null, checksJson: "[]" });
    const before = row();
    expect(onDisk()).toContain(EMAIL);

    expect(await eraseContent(db, { id: before.id as string })).toBe(1);

    for (const text of [EMAIL, PHRASE, VERDICT, before.content_salt as string]) expect(onDisk()).not.toContain(text);
    expect(row()).toMatchObject({
      entry_hash: before.entry_hash, checks_json: before.checks_json, risk_score: 9, content_digest: before.content_digest,
      request_body: "", response_body: null, check_texts: null, content_salt: null,
    });
    expect(row(2).request_body).toBe("other");
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 2, contentErased: 1 });

    log.append(entry);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 3, contentErased: 1 });
  });

  it("does not let an erased entry be given another text", async () => {
    appendIn("full");
    await eraseContent(db, { id: row().id as string });
    db.prepare("UPDATE audit_entries SET request_body = 'planted'").run();
    expect(log.verify()).toMatchObject({ valid: false, brokenAt: 1 });
    db.prepare("UPDATE audit_entries SET content_erased_at = NULL, content_salt = '00'").run();
    expect(log.verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("detects text that is gone without being marked as erased", () => {
    appendIn("full");
    db.prepare("UPDATE audit_entries SET request_body = '', response_body = NULL, check_texts = NULL, content_salt = NULL").run();
    expect(log.verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("leaves entries of earlier versions alone: their text is part of the chain", async () => {
    db.prepare(`
      INSERT INTO audit_entries (id, sequence, timestamp, prev_hash, entry_hash, request_body, provider)
      VALUES ('old', 1, '2026-01-01T00:00:00.000Z', '0', 'x', 'old text', 'openai')`).run();
    expect(countErasable(db, { id: "old" })).toEqual({ erasable: 0, fixed: 1 });
    expect(await eraseContent(db, { before: "2100-01-01" })).toBe(0);
    expect(row().request_body).toBe("old text");
  });

  it("erases everything before a moment, in as many batches as it takes", async () => {
    log.setContentMode("full");
    db.transaction(() => { for (let i = 0; i < 1203; i++) log.append({ ...entry, checksJson: "[]" }); })();
    expect(countErasable(db, { before: "2100-01-01" })).toEqual({ erasable: 1203, fixed: 0 });
    expect(await eraseContent(db, { before: "2100-01-01" })).toBe(1203);
    expect(countErasable(db, { before: "2100-01-01" })).toEqual({ erasable: 0, fixed: 0 });
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1203, contentErased: 1203 });
  });

  it("erases the text of entries older than the configured number of days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
      appendIn("full");
      vi.setSystemTime(new Date("2026-01-20T12:00:00Z"));
      appendIn("full");

      vi.setSystemTime(new Date("2026-01-31T11:59:00Z"));
      clearInterval(startContentRetention(db, 30));
      expect(row(1).content_erased_at).toBeNull();

      vi.setSystemTime(new Date("2026-01-31T12:01:00Z"));
      clearInterval(startContentRetention(db, 30));
      expect(row(1).content_erased_at).toBe("2026-01-31T12:01:00.000Z");
      expect(row(2).content_erased_at).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Redacting a body", () => {
  it("changes nothing but the strings that hold personal data", () => {
    const body = `{ "n": 12345678901234567890, "a": "x\\u00fc\\n",\t"a": "second", "to": "Mail ${EMAIL}\\nnow", "${EMAIL}": null }`;
    expect(redactBody(body)).toBe(
      '{ "n": 12345678901234567890, "a": "x\\u00fc\\n",\t"a": "second", "to": "Mail [redacted: email address]\\nnow", "[redacted: email address]": null }',
    );
  });

  it.each([
    ["an escaped address", '{"c":"jane.doe\\u0040applicant.example"}'],
    ["JSON inside a string", JSON.stringify({ arguments: JSON.stringify({ email: EMAIL }) })],
    ["a date of birth on its own line", JSON.stringify({ c: "Name: Jane\nDOB: 01/02/1990" })],
    ["quotes and backslashes around it", JSON.stringify({ c: `\\"${EMAIL}\\"\\\\` })],
  ])("finds %s", (_name, body) => {
    const redacted = redactBody(body);
    expect(() => JSON.parse(redacted)).not.toThrow();
    expect(redacted).toContain("[redacted: ");
    expect(redacted).not.toMatch(/applicant\.example|1990/);
  });

  it.each([
    ['{"phone":"030 1234567"}', '{"phone":"[redacted: phone number]"}'],
    ['{ "passportNumber" : "AB1234567", "n": 1 }', '{ "passportNumber" : "[redacted: passport number]", "n": 1 }'],
    ['{"date_of_birth":"1990-03-15","created":"1990-03-15"}', '{"date_of_birth":"[redacted: date of birth]","created":"1990-03-15"}'],
    ['{"phone":4930123456789,"tokens":4930123456789}', '{"phone":"[redacted: phone number]","tokens":4930123456789}'],
    ['{"id":185057800608436}', '{"id":"[redacted: French NIR]"}'],
    ['{"mobile":["0170 1234567","0171 7654321"]}', '{"mobile":["[redacted: phone number]","[redacted: phone number]"]}'],
    ['{"phone":"ask at the desk","max_tokens":4096,"seed":123456789}', '{"phone":"ask at the desk","max_tokens":4096,"seed":123456789}'],
  ])("reads a value together with the name of its field: %s", (body, expected) => {
    expect(redactBody(body)).toBe(expected);
  });

  /** Ways a sample can sit in a request. */
  const forms: Array<[string, (text: string) => unknown]> = [
    ["as a value", (text) => ({ content: text })],
    ["as a key", (text) => ({ [text]: 1 })],
    ["in a sentence on its own line", (text) => ({ content: `Notes\n${text}\nend` })],
    ["as JSON inside a string", (text) => ({ arguments: JSON.stringify({ note: text }) })],
    ["as JSON inside JSON inside a string", (text) => ({ a: JSON.stringify({ b: JSON.stringify([text]) }) })],
    ["with its label as the key", (text) => {
      const [, label, value] = /^["{]*([\p{L}_ -]+?)["]*\s*[:=]\s*["]*(.+?)["}]*$/u.exec(text) ?? [];
      return label ? { [label]: value } : { content: text };
    }],
  ];

  it.each(forms)("leaves nothing the checks would find in a body with the sample %s", (_name, wrap) => {
    for (const { text, value } of samples.found) {
      const body = JSON.stringify(wrap(text));
      const redacted = redactBody(body);
      expect(redacted, body).not.toContain(value);
      expect(checkPii(redacted), redacted).toEqual([]);
      expect(checkPii(readableText(redacted)), redacted).toEqual([]);
      expect(() => JSON.parse(redacted), redacted).not.toThrow();
    }
  });

  it.each(forms)("leaves harmless text %s as it is", (_name, wrap) => {
    for (const text of samples.notPersonalData) {
      const body = JSON.stringify(wrap(text));
      expect(redactBody(body)).toBe(body);
    }
  });

  it("does not let layers of JSON inside strings multiply the text", () => {
    // Each layer escapes only the backslash of the layer below, which makes it
    // a little longer. Written back plainly, each layer doubles.
    const layered = (layers: number): string => {
      let body = `["${EMAIL}"]`;
      for (let i = 0; i < layers; i++) {
        body = `["${body.replace(/\\/g, "\\u005c").replace(/"/g, "\\u0022")}"]`;
      }
      return body;
    };
    for (const layers of [1, 3, 5, 40]) {
      const body = layered(layers);
      expect(body.length).toBeLessThan(10_000);
      const redacted = redactBody(body);
      expect(redacted.length).toBeLessThan(2 * body.length + 100);
      expect(redacted).not.toContain(EMAIL);
      expect(redacted).toContain(layers <= 4 ? "[redacted: email address]" : "[removed: deeply nested content]");
      expect(() => JSON.parse(redacted)).not.toThrow();
    }
    log.setContentMode("redacted");
    log.append({ ...entry, requestBody: layered(40) });
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it("takes out files", () => {
    const file = Buffer.from("scan of an identity card ".repeat(40)).toString("base64");
    const body = JSON.stringify({
      messages: [{ content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${file}` } }, { source: { type: "base64", data: file } }] }],
    });
    const redacted = redactBody(body);
    expect(redacted).not.toContain(file.slice(0, 40));
    expect(JSON.parse(redacted).messages[0].content[1].source.data).toBe("[removed: file content]");
  });

  it("redacts a body that is not JSON, or is cut off", () => {
    expect(redactBody(`Reply to ${EMAIL} today`)).toBe("Reply to [redacted: email address] today");
    expect(redactBody(`{"c":"${EMAIL}`)).not.toContain(EMAIL);
  });

  it("handles a body nested too deeply to be rebuilt", () => {
    const depth = 200_000;
    const redacted = redactBody(`${"[".repeat(depth)}"${EMAIL}"${"]".repeat(depth)}`);
    expect(redacted).not.toContain(EMAIL);
    expect(redacted.length).toBeGreaterThan(depth * 2);
  });
});

describe("Through the proxy", () => {
  /** The judge answers with a verdict that quotes the interaction, also where it should name an article. */
  function config(content: LogContentMode, mode: "advisory" | "enforcing"): AuliteConfig {
    return {
      server: { port: 0, host: "127.0.0.1" },
      provider: { default: "anthropic", anthropic: { baseUrl: "http://upstream.invalid", apiKey: "key" } },
      analysis: { mode, domains: ["hr"], llmJudge: { enabled: true, model: "judge", sampleRate: 1 }, thresholds: { warn: 4, block: 7 } },
      logging: { database: dbPath, content },
    };
  }

  function stubUpstream(status = 200): void {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
      const isJudge = JSON.parse(init.body).model === "judge";
      const text = isJudge
        ? JSON.stringify({ score: 9, reasoning: VERDICT, articles: ["Art. 14", `Art. 15 ${VERDICT}`, EMAIL] })
        : `Write to ${EMAIL}: ${PHRASE}`;
      return new Response(JSON.stringify({ id: "x", model: "m", content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: isJudge ? 200 : status });
    }));
  }

  const request = {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: `Reject ${EMAIL}, the candidate is ${PHRASE}` }] }),
  };

  it.each([
    ["an answered request", "advisory", 200, 200],
    ["a blocked request", "enforcing", 200, 403],
    ["an upstream error", "advisory", 500, 500],
  ] as const)("records %s without its text in none mode", async (_name, mode, upstream, expected) => {
    stubUpstream(upstream);
    const res = await createServer(config("none", mode), log).request("/v1/chat/completions", request);
    expect(res.status).toBe(expected);
    // The caller still gets the text: only the log is reduced.
    expect(await res.text()).toContain("too old");

    expect(row()).toMatchObject({ risk_score: 9, content_mode: "none" });
    for (const text of [EMAIL, "applicant", PHRASE, VERDICT, "Jane"]) expect(onDisk()).not.toContain(text);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it("records what the patterns found in the request once, not again with the answer", async () => {
    stubUpstream();
    await createServer(config("full", "advisory"), log).request("/v1/chat/completions", request);
    const recorded = JSON.parse(row().checks_json as string) as Array<{ check: string; details: string }>;
    const byPattern = recorded.filter((c) => c.check !== "llm-judge");
    expect(byPattern.map((c) => c.details)).toEqual([...new Set(byPattern.map((c) => c.details))]);
    expect(byPattern.map((c) => c.check).sort()).toEqual(["keywords", "pii"]);
    // One in the request, one in the answer.
    expect(byPattern.find((c) => c.check === "pii")?.details).toContain("Found 2 potential email address(s)");
    expect(recorded.filter((c) => c.check === "llm-judge")).toHaveLength(2);
    expect(getTopCategories(db, ALL).find((c) => c.category === "pii")?.count).toBe(1);
  });

  it("records a failed request without its text in none mode", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connection refused"); }));
    const res = await createServer(config("none", "advisory"), log).request("/v1/chat/completions", request);
    expect(res.status).toBe(502);
    expect(row()).toMatchObject({ action_taken: "error", request_body: "" });
    expect(onDisk()).not.toContain(EMAIL);
  });

  it("writes no text to the server log when the provider refuses a streaming request", async () => {
    const body = JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: `Reject ${EMAIL}` }] });
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `Cannot process: Reject ${EMAIL}` } }), { status: 400 })));
    const cfg = config("none", "advisory");
    cfg.analysis.llmJudge.enabled = false;
    const written: string[] = [];
    const spies = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; }));
    try {
      const res = await createServer(cfg, log).request("/v1/chat/completions", { ...request, body });
      expect(res.status).toBe(502);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(written.join("")).toContain("Upstream error 400 (invalid_request_error)");
    expect(written.join("")).not.toMatch(/jane|applicant/);
    expect(onDisk()).not.toContain("applicant");
  });

  it("removes the address everywhere in redacted mode", async () => {
    stubUpstream();
    await createServer(config("redacted", "advisory"), log).request("/v1/chat/completions", request);
    expect(onDisk()).not.toContain(EMAIL);
    expect(onDisk()).toContain(VERDICT);
    expect(log.verify().valid).toBe(true);
  });

  it("says in /health what is kept", async () => {
    const withRetention = config("redacted", "advisory");
    withRetention.logging.contentRetentionDays = 90;
    const health = await (await createServer(withRetention, log).request("/health")).json();
    expect(health).toMatchObject({ logContent: "redacted", contentRetentionDays: 90 });
  });
});
