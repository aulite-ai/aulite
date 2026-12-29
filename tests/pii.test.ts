import { describe, it, expect } from "vitest";
import { checkPii, redactPii } from "../src/analysis/checks/pii.js";
import samples from "./fixtures/personal-data.json" with { type: "json" };

describe("PII Detector", () => {
  it("detects email addresses", () => {
    const results = checkPii("Contact john.doe@example.com for details");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].check).toBe("pii");
    expect(results[0].flaggedContent).toContain("john.doe@example.com");
  });

  it("detects phone numbers", () => {
    const results = checkPii("Call +49 30 12345678 for info");
    expect(results.length).toBeGreaterThan(0);
  });

  it("detects IBAN numbers", () => {
    const results = checkPii("Pay to DE89 3704 0044 0532 0130 00");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].articleRef).toContain("GDPR");
  });

  it("detects SSN", () => {
    const results = checkPii("SSN: 123-45-6789");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].riskScore).toBe(9);
  });

  it("detects date of birth", () => {
    const results = checkPii("Date of birth: 15/03/1990");
    expect(results.length).toBeGreaterThan(0);
  });

  it("detects passport numbers", () => {
    const results = checkPii("Passport number: AB1234567");
    expect(results.length).toBeGreaterThan(0);
  });

  it("returns empty for clean text", () => {
    const results = checkPii("This is a normal job description with no personal data");
    expect(results.length).toBe(0);
  });

  it("detects multiple PII types", () => {
    const results = checkPii(
      "Candidate: john@test.com, SSN: 123-45-6789, born on 01/01/1985",
    );
    expect(results.length).toBeGreaterThanOrEqual(2);
  });

  it.each(samples.found)("finds and fully removes a $kind: $text", ({ kind, text, value }) => {
    expect(checkPii(text).some((r) => r.details.includes(`potential ${kind}(s)`))).toBe(true);
    // The whole value goes: a pattern that stops short leaves the rest in the log.
    expect(redactPii(text)).not.toContain(value);
  });

  it.each(samples.notPersonalData)("leaves alone: %s", (text) => {
    expect(checkPii(text)).toEqual([]);
    expect(redactPii(text)).toBe(text);
  });

  it("does not call an account or identity number a special category of data", () => {
    for (const { text } of samples.found) {
      expect(checkPii(text).map((r) => r.articleRef).join()).not.toMatch(/Art\. 9\b/);
    }
  });

  it.each([
    ["letters", "a"], ["digits", "1"], ["capitals", "A"], ["dots", "."], ["address starts", "a@"], ["number groups", "12 "],
    ["labels", "tel: "], ["prefixes", "+1 2"], ["card groups", "4111 "], ["quotes", '\\"'], ["spaces", " "], ["street names", "Via Abc "],
  ])("stays fast on a long run of %s", (_name, unit) => {
    // The time must grow with the length, not with its square: at a megabyte
    // the difference is milliseconds against minutes.
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
    const start = performance.now();
    checkPii(text);
    redactPii(text);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it("still finds an address inside a longer text", () => {
    for (const text of ["mail:john@test.com", "<john.doe+x@mail.test.org>", '"to":"john@test.com"', "a@b john@test.com"]) {
      expect(checkPii(text).map((r) => r.details).join()).toContain("email address");
    }
  });

  it("redacts what it detects and says what it was", () => {
    const text = "Candidate: john@test.com, SSN: 123-45-6789, passport number: AB1234567, IBAN DE89 3704 0044 0532 0130 00";
    const redacted = redactPii(text);
    expect(redacted).toBe(
      "Candidate: [redacted: email address], SSN: [redacted: SSN], [redacted: passport number], IBAN [redacted: IBAN]",
    );
    expect(checkPii(redacted)).toEqual([]);
  });

  it("redacts an address uncovered by the removal of the one before it", () => {
    expect(redactPii("a.b@c.de1john@test.com")).not.toMatch(/@/);
  });
});
