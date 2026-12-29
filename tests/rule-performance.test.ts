import { describe, it, expect } from "vitest";
import { discoverDomains, loadRulePacks } from "../src/rules/loader.js";

const { rules } = loadRulePacks(discoverDomains().map((d) => d.name));

/**
 * Rules run on text that anyone can write, in the thread that serves every
 * request. A pattern whose time does not grow with the length alone lets one
 * request stop the proxy.
 */
describe("How long a rule can take", () => {
  it("has no pattern with an open-ended repetition of anything or of a group", () => {
    const openEnded = rules.map(({ rule }) => rule.pattern).filter((p) => /(?<!\\)\.[*+]|\)[*+]|\{\d+,\}/.test(p));
    expect(openEnded).toEqual([]);
  });

  it("stays fast on the words of every rule, repeated and almost completed", () => {
    const LENGTH = 40_000;
    const slow: string[] = [];
    for (const { regex, rule } of rules) {
      const words = [...new Set(rule.pattern.replace(/\\[a-z]\*?|\(\?:/g, " ").match(/[a-z]{3,}/gi) ?? [])];
      const texts = words.flatMap((word, i) => {
        const pair = `${word} ${(words[i + 1] ?? word).slice(0, -1)} `;
        return [`${word} `.repeat(LENGTH / (word.length + 1)), word + " ".repeat(LENGTH), pair.repeat(LENGTH / pair.length)];
      });
      const start = performance.now();
      for (const text of texts) text.match(regex);
      const perText = (performance.now() - start) / Math.max(1, texts.length);
      if (perText > 50) slow.push(`${rule.category}: ${perText.toFixed(0)} ms`);
    }
    expect(slow).toEqual([]);
  });

  it("reads an ordinary sentence about predictive policing", () => {
    const text = "Predictive policing raises important questions about civil liberties in neighbourhoods and institutions!";
    const start = performance.now();
    for (const { regex } of rules) text.match(regex);
    expect(performance.now() - start).toBeLessThan(200);
  });
});
