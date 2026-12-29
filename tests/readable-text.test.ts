import { describe, it, expect } from "vitest";
import { readings } from "../src/analysis/text.js";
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
    ["{\"c\":\"f\\u00fcr\\nalle \\\"hier\\\"\"}", ["{\"c\":\"für\nalle \"hier\"\"}"]],
    ["{\"c\":\"plain\"}", ["{\"c\":\"plain\"}"]],
    // A backslash that is left can be meant as one or not.
    ["no JSON: C:\\new", ["no JSON: C:\\new", "no JSON: C:\new"]],
    [JSON.stringify({ a: JSON.stringify({ b: "two\nlines, 100 €" }) }).replace("€", "\\\\u20ac"), [
      "{\"a\":\"{\"b\":\"two\\nlines, 100 \\u20ac\"}\"}",
      "{\"a\":\"{\"b\":\"two\nlines, 100 €\"}\"}",
    ]],
  ])("resolves the escapes of %j", (body, texts) => {
    expect(readings(body)).toEqual(texts);
  });

  const message = (content: string) => JSON.stringify({ messages: [{ content }] });

  it.each([
    ["a label with a backslash before it", "\\bsn 123456782", "bsn 123456782"],
    ["a label on a new line in quoted JSON", 'Data: {"a":"x\\nBSN: 123456782"}', "BSN: 123456782"],
    ["quoted JSON with escaped letters", 'Data: {"a":"geboren am 3. M\\u00e4rz 1985"}', "geboren am 3. März 1985"],
  ])("finds %s, and counts it once", async (_name, content, expected) => {
    const checks = (await runPipeline(message(content), null, config)).checks;
    expect(checks.map((c) => c.flaggedContent)).toEqual([expected]);
    expect(checks[0].details).toContain("Found 1 ");
  });

  it("finds a phrase with a gap that goes over the end of a line", async () => {
    for (const { domain, text } of [
      { domain: "hr", text: "rate the skin\nor the tone of the face" },
      { domain: "biometrics", text: "derive the political\nopinion from the face\nor the iris" },
    ]) {
      const only = { ...config, analysis: { ...config.analysis, domains: [domain] } } as AuliteConfig;
      const inOneLine = (await runPipeline(message(text.replaceAll("\n", " ")), null, only)).checks.map((c) => c.details);
      expect((await runPipeline(message(text), null, only)).checks.map((c) => c.details)).toEqual(inOneLine);
      expect(inOneLine.length).toBeGreaterThan(0);
    }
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
    readings(body);
    readings(`{"c":"\\\\${"u005c".repeat(200_000)}"}`);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
