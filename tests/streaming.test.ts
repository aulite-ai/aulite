import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { createServer } from "../src/proxy/server.js";
import { SseParser, StreamedAnswer } from "../src/proxy/sse.js";
import type { AuliteConfig } from "../src/config/types.js";

const chunk = (choice: unknown) => `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
const text = (content: string, index = 0) => chunk({ index, delta: { content } });

describe("Reading an event stream", () => {
  const parse = (...chunks: string[]) => {
    const parser = new SseParser();
    return [...chunks.flatMap((c) => parser.push(c)), ...parser.end()];
  };

  it.each([
    ["spaces after the colon", ["event: a\ndata: 1\n\ndata: 2\n\n"]],
    ["no spaces", ["event:a\ndata:1\n\ndata:2\n\n"]],
    ["Windows line ends", ["event: a\r\ndata: 1\r\n\r\ndata: 2\r\n\r\n"]],
    ["old Mac line ends", ["event: a\rdata: 1\r\rdata: 2\r\r"]],
    ["comments and other fields", [": ping\nid: 7\nevent: a\ndata: 1\n\n: ping\n\ndata: 2\n\n"]],
    ["no blank line at the end", ["event: a\ndata: 1\n\ndata: 2"]],
    ["pieces of any size", [..."event: a\r\ndata: 1\r\n\r\ndata: 2\r\n\r\n"]],
  ])("understands %s", (_name, chunks) => {
    expect(parse(...chunks)).toEqual([{ event: "a", data: "1" }, { event: "", data: "2" }]);
  });

  it("joins the lines of one event", () => {
    expect(parse("data: {\ndata: }\n\n")).toEqual([{ event: "", data: "{\n}" }]);
  });

  it("takes time in proportion to the length of a line", () => {
    const parser = new SseParser();
    const start = performance.now();
    for (let i = 0; i < 20_000; i++) parser.push("x".repeat(1000));
    expect(parser.push("\n\n")).toMatchObject([{ stray: true }]);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("Putting a streamed answer together", () => {
  const collect = (...choices: unknown[]) => {
    const answer = new StreamedAnswer();
    for (const c of choices) answer.add(JSON.stringify({ choices: [c] }));
    return answer.toString();
  };

  it("is plain text when there is only text", () => {
    expect(collect(
      { index: 0, delta: { role: "assistant", content: "", refusal: null } }, { index: 0, delta: { content: "Hel" } },
      { index: 0, delta: { role: "assistant", content: "lo" } }, { index: 0, delta: {}, finish_reason: "stop" },
    )).toBe("Hello");
    expect(collect({ index: 0, delta: {}, finish_reason: "stop" })).toBe("");
    expect(new StreamedAnswer().toString()).toBe("");
  });

  it("holds calls of tools, refusals and the text of every choice", () => {
    const answer = collect(
      { index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "mail", arguments: "" } }] } },
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"to":"ja' } }] } },
      { index: 0, delta: { tool_calls: [{ index: 1, id: "c2", function: { name: "log", arguments: "{}" } }] } },
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ne"}' } }] } },
      { index: 1, delta: { refusal: "I can" } }, { index: 1, delta: { refusal: "not" } },
      { index: 2, text: "legacy" },
    );
    expect(JSON.parse(answer)).toEqual({ choices: [
      { index: 0, message: { role: "assistant", tool_calls: [
        { index: 0, id: "c1", type: "function", function: { name: "mail", arguments: '{"to":"jane"}' } },
        { index: 1, id: "c2", function: { name: "log", arguments: "{}" } },
      ] } },
      { index: 1, message: { refusal: "I cannot" } },
      { index: 2, message: { content: "legacy" } },
    ] });
  });

  it("holds what is not a chunk of an answer", () => {
    const answer = new StreamedAnswer();
    answer.add(JSON.stringify({ choices: [{ index: 0, delta: { content: "a" } }] }));
    answer.add('{"error":{"message":"overloaded"}}');
    answer.add("cut off {");
    answer.add("[DONE]");
    expect(JSON.parse(answer.toString())).toEqual({
      choices: [{ index: 0, message: { content: "a" } }], other: ['{"error":{"message":"overloaded"}}', "cut off {"],
    });
  });

  it("loses nothing when a field goes on in another form", () => {
    // Reasoning models of Mistral: thinking as a list, then a list with both, then strings.
    const thinking = (text: string) => ({ type: "thinking", thinking: [{ type: "text", text }] });
    expect(JSON.parse(collect(
      { index: 0, delta: { role: "assistant", content: "" } },
      { index: 0, delta: { content: [thinking("She is")] } },
      { index: 0, delta: { content: [thinking(" 58.")] } },
      { index: 0, delta: { content: [thinking(" So:"), { type: "text", text: "Too" }] } },
      { index: 0, delta: { content: " old" } },
      { index: 0, delta: { content: "." } },
    ))).toEqual({ choices: [{ index: 0, message: { role: "assistant", content: [thinking("She is 58. So:"), { type: "text", text: "Too old." }] } }] });

    const parts = (...deltas: object[]) => JSON.parse(collect(...deltas.map((delta) => ({ index: 0, delta })))).choices[0].message;
    expect(parts({ content: "Too" }, { content: [{ type: "text", text: " old" }] })).toEqual({ content: [{ type: "text", text: "Too old" }] });
    expect(parts({ x: { a: "1" } }, { x: "Too old" })).toEqual({ x: [{ a: "1" }, { type: "text", text: "Too old" }] });
    expect(parts({ x: "Too old" }, { x: { a: "1" } })).toEqual({ x: [{ type: "text", text: "Too old" }, { a: "1" }] });
    expect(parts({ x: "Too old" }, { x: 1 }, { x: true })).toEqual({ x: "Too old" });
    expect(parts({ tool_calls: [{ index: 0, function: { name: "too" } }] }, { tool_calls: [{ index: 0, function: { name: "_old" } }] }))
      .toEqual({ tool_calls: [{ index: 0, function: { name: "too_old" } }] });
    expect(parts({ tool_calls: [{ index: 0, function: { name: "mail" } }] }, { tool_calls: [{ index: 0, function: { name: "mail" } }] }))
      .toEqual({ tool_calls: [{ index: 0, function: { name: "mail" } }] });
  });

  it("holds everything one chunk says, wherever it says it", () => {
    expect(collect({ index: 0, delta: {}, text: "Too old" })).toBe("Too old");
    expect(collect({ index: 0, delta: { role: "assistant", content: "" }, message: { content: "Too old" } })).toBe("Too old");
    expect(JSON.parse(collect({ index: 0, delta: { content: "She" }, message: { content: "Too old" } })).choices).toEqual([
      { index: 0, message: { content: "She" }, alsoSent: { content: "Too old" } },
    ]);
    expect(collect({ index: 0, message: { content: "Too" } }, { index: 0, message: { content: " old" } })).toBe("Too old");
    expect(collect({ index: 0, text: "Too", delta: { content: "Too" } }, { index: 0, text: " old", delta: { content: " old" } })).toBe("Too old");
    expect(collect({ index: 0, text: "Too" }, { index: 0, text: " old" })).toBe("Too old");

    const answer = new StreamedAnswer();
    answer.add(JSON.stringify({ choices: [{ index: 0, delta: { content: "She" } }], error: { message: "Too old" } }));
    expect(JSON.parse(answer.toString()).other).toEqual(['{"error":{"message":"Too old"}}']);
  });

  it("holds the text once if each piece comes with all of the text so far", () => {
    const words = Array.from({ length: 2_000 }, (_, i) => `word${i} `);
    let soFar = "";
    const chunks = words.map((word) => ({ index: 0, delta: { role: "assistant", content: word }, message: { role: "assistant", content: soFar += word } }));
    expect(collect(...chunks)).toBe(soFar);
    // The same without the pieces, and with all of the text at the end only.
    expect(collect(...chunks.map(({ index, message }) => ({ index, message })))).toBe(soFar);
    expect(collect({ index: 0, delta: { content: "Too " } }, { index: 0, delta: { content: "old" } }, { index: 0, delta: {}, message: { role: "assistant", content: "Too old" } })).toBe("Too old");

    const list = (text: string) => ({ index: 0, message: { content: [{ type: "text", text }] } });
    expect(JSON.parse(collect(list("Too"), list("Too old"))).choices[0].message).toEqual({ content: [{ type: "text", text: "Too old" }] });
  });

  it("is what was sent, if that was no event stream", () => {
    const read = (text: string) => {
      const parser = new SseParser();
      const answer = new StreamedAnswer();
      for (const e of [...parser.push(text), ...parser.end()]) e.stray ? answer.addStray(e.data) : answer.add(e.data);
      return answer.toString();
    };
    for (const body of ['{"choices":[{"message":{"content":"Too old"}}]}', '{\n  "a": 1\n}', '{"a":1}\n{"b":2}', "<html>Too old</html>"]) {
      expect(read(body)).toBe(body);
    }
    expect(read(": a comment\nid: 1\nretry: 5\n\n")).toBe("");
    expect(JSON.parse(read('data: {"choices":[{"index":0,"delta":{"content":"a"}}]}\n\nToo old\n'))).toMatchObject({ other: ["Too old"] });
  });

  it("is not confused by field names of the language", () => {
    const answer = new StreamedAnswer();
    answer.add('{"choices":[{"index":0,"delta":{"__proto__":{"x":"1"},"constructor":"2"}}]}');
    expect(answer.toString()).toContain('"constructor":"2"');
    expect(({} as Record<string, unknown>).x).toBeUndefined();

    // Wherever such a field is, and whatever was there before.
    const field = '"__proto__":{"polluted":"yes"}';
    const contents = ['"a"', `[{"type":"text","text":"b",${field}}]`, `{${field}}`, `[{"index":0,${field}},{"index":0,${field}}]`, `[{"type":"thinking","thinking":[{"type":"text","text":"c",${field}}]}]`];
    for (const first of contents) for (const second of contents) for (const name of ["delta", "message"]) {
      const answer = new StreamedAnswer();
      for (const content of [first, second, first]) answer.add(`{"choices":[{"index":0,"${name}":{"content":${content},${field}}}]}`);
      answer.toString();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    }
  });
});

describe("A streamed answer through the proxy", () => {
  let db: Database.Database;
  let log: AuditLog;
  let app: ReturnType<typeof createServer>;

  const config: AuliteConfig = {
    server: { port: 0, host: "127.0.0.1" },
    provider: { default: "openai", openai: { baseUrl: "http://upstream.invalid", apiKey: "key" } },
    analysis: { mode: "advisory", domains: ["hr"], llmJudge: { enabled: false, model: "", sampleRate: 0 }, thresholds: { warn: 4, block: 7 } },
    logging: { database: ":memory:" },
  };

  beforeEach(() => {
    db = initDatabase(":memory:");
    log = new AuditLog(db);
    app = createServer(config, log);
  });
  afterEach(() => {
    db.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const answerWith = (...parts: string[]) => vi.stubGlobal("fetch", vi.fn(async () => {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(c) { for (const p of parts) c.enqueue(encoder.encode(p)); c.close(); },
    }));
  }));
  const send = (body: object = {}) => app.request("/v1/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-x", stream: true, messages: [{ role: "user", content: "hi" }], ...body }),
  });
  const rows = () => db.prepare("SELECT * FROM audit_entries ORDER BY sequence").all() as Array<Record<string, unknown>>;
  const recorded = async (n = 1) => { await vi.waitFor(() => expect(rows()).toHaveLength(n)); return rows()[n - 1]; };

  it.each([
    ["with \\n", [text("Hel"), text("lo"), "data: [DONE]\n\n"]],
    ["with \\r\\n", [text("Hel"), text("lo"), "data: [DONE]\n\n"].map((p) => p.replaceAll("\n", "\r\n"))],
    ["without the last blank line", [text("Hel"), text("lo").trimEnd()]],
    ["without spaces", [text("Hello").replace("data: ", "data:")]],
  ])("reaches the client byte for byte and is recorded, %s", async (_name, parts) => {
    answerWith(...parts);
    expect(await (await send()).text()).toBe(parts.join(""));
    expect((await recorded()).response_body).toBe("Hello");
  });

  it("is checked in the second choice and in the arguments of a tool too", async () => {
    answerWith(text("fine"), text("the candidate is too old", 1), chunk({ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "mail", arguments: '{"to":"jane.doe@' } }] } }),
      chunk({ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'applicant.example"}' } }] } }));
    await (await send()).text();
    const checks = JSON.parse((await recorded()).checks_json as string) as Array<{ check: string }>;
    expect(checks.map((c) => c.check).sort()).toEqual(["keywords", "pii"]);
    expect(log.verify().valid).toBe(true);
  });

  it("does not break the chain with half a character", async () => {
    answerWith(`data: {"choices":[{"index":0,"delta":{"content":"ok \\ud83d"}}]}\n\n`);
    await (await send()).text();
    expect((await recorded()).response_body).toBe("ok \ufffd");
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it("records up to the point where the client leaves", async () => {
    let more = true;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
      async pull(c) { await new Promise((r) => setTimeout(r, 5)); c.enqueue(new TextEncoder().encode(text("x"))); },
      cancel() { more = false; },
    }))));
    const reader = (await send()).body!.getReader();
    await reader.read();
    await reader.cancel();
    expect((await recorded()).response_body).toMatch(/^x+$/);
    await vi.waitFor(() => expect(more).toBe(false));
  });

  it("takes no request while the entry of a delivered answer cannot be written, and writes it as soon as it can", async () => {
    const append = log.append.bind(log);
    const full = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    const broken = vi.spyOn(log, "append").mockImplementation(() => { throw full; });
    answerWith(text("the candidate is too old"));
    await (await send()).text();
    const health = async () => (await (await app.request("/health")).json()) as { unwrittenEntries: number };
    await vi.waitFor(async () => expect((await health()).unwrittenEntries).toBe(1));

    const upstream = vi.mocked(fetch);
    upstream.mockClear();
    const refused = await send();
    expect(refused.status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();

    broken.mockImplementation(append);
    answerWith(text("second"));
    await (await send()).text();
    await recorded(2);
    expect(rows().map((r) => r.response_body)).toEqual(["the candidate is too old", "second"]);
    expect(rows()[0]).toMatchObject({ action_taken: "warn", metadata: expect.stringContaining("answeredAt") });
    expect(rows()[1].metadata).toBeNull();
    expect(await health()).toMatchObject({ unwrittenEntries: 0 });
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 2 });
  });

  it("records the facts when it is the text that cannot be written", async () => {
    const append = log.append.bind(log);
    vi.spyOn(log, "append").mockImplementation((e) => {
      if (e.responseBody) throw new RangeError("Invalid string length");
      return append(e);
    });
    answerWith(text("the candidate is too old"));
    await (await send()).text();
    const entry = await recorded();
    expect(entry).toMatchObject({ request_body: "", response_body: null, check_texts: null, action_taken: "warn", risk_score: 8 });
    expect(entry.metadata).toContain("textNotWritten");
    expect(JSON.parse(entry.checks_json as string)).toHaveLength(1);
    expect(log.verify().valid).toBe(true);
  });
});
