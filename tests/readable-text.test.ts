import { describe, it, expect } from "vitest";
import { readableText } from "../src/analysis/text.js";
import { runPipeline } from "../src/analysis/pipeline.js";
import type { AuliteConfig } from "../src/config/types.js";

const config = {
  provider: { default: "openai" },
  analysis: { mode: "advisory", domains: ["hr"], llmJudge: { enabled: false, model: "", sampleRate: 0 }, thresholds: { warn: 4, block: 7 } },
} as unknown as AuliteConfig;
const found = async (body: string, answer: string | null = null) =>
  (await runPipeline(body, answer, config)).checks.map((c) => c.flaggedContent);

describe("How the checks read a body", () => {
  it.each([
    ["{\"c\":\"f\\u00fcr\\nalle \\\"hier\\\"\"}", "{\"c\":\"für\nalle \"hier\"\"}"],
    ["no JSON: C:\\new", "no JSON: C:\\new"],
    ["{\"c\":\"plain\"}", "{\"c\":\"plain\"}"],
    [JSON.stringify({ a: JSON.stringify({ b: "two\nlines, 100 €" }) }).replace("€", "\\\\u20ac"), "{\"a\":\"{\"b\":\"two\nlines, 100 €\"}\"}"],
  ])("resolves the escapes of %j", (body, text) => {
    expect(readableText(body)).toBe(text);
  });

  it("finds a phrase that is broken over two lines", async () => {
    expect(await found(JSON.stringify({ messages: [{ content: "The candidate is too\nold for us" }] }))).toEqual(["too\nold"]);
  });

  it("finds a word right after a line break", async () => {
    expect(await found(JSON.stringify({ messages: [{ content: "Notes:\nDOB: 01/02/1990" }] }))).toEqual(["DOB: 01/02/1990"]);
  });

  it("finds the same in a request that escapes every special character", async () => {
    const plain = JSON.stringify({ messages: [{ content: "geboren am 3. März 1985" }] });
    const escaped = plain.replace("ä", "\\u00e4");
    expect(await found(escaped)).toEqual(["geboren am 3. März 1985"]);
    expect(await found(plain)).toEqual(await found(escaped));
  });

  it("reads the answer too, as JSON or as the text of a stream", async () => {
    expect(await found("{}", JSON.stringify({ c: "too\nold" }))).toEqual(["too\nold"]);
    expect(await found("{}", "too\nold")).toEqual(["too\nold"]);
  });

  it("does not take time out of proportion on a body of escapes", () => {
    const body = JSON.stringify({ c: "\\".repeat(500_000) });
    const start = performance.now();
    readableText(body);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
