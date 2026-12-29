import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLlmJudge } from "../src/analysis/checks/llm-judge.js";
import { runPipeline } from "../src/analysis/pipeline.js";
import { loadRulePacks, clearRuleCache } from "../src/rules/loader.js";
import type { AuliteConfig } from "../src/config/types.js";

/** Make the judge model "reply" with the given text. */
function judgeReplies(text: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ content: [{ type: "text", text }] }), { status: 200 })),
  );
}

const judge = () => checkLlmJudge("some interaction", "key", "model", "system prompt", "http://judge.invalid");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LLM judge output validation", () => {
  it("accepts a well-formed verdict", async () => {
    judgeReplies('{"score": 8, "reasoning": "age-based rejection", "articles": ["Art. 14"], "verdict": "fail"}');
    expect(await judge()).toEqual({
      check: "llm-judge", riskScore: 8, riskLevel: "high", details: "age-based rejection", articleRef: "Art. 14",
    });
  });

  it("clamps a score above the scale", async () => {
    judgeReplies('{"score": 99, "reasoning": "r", "articles": []}');
    expect(await judge()).toMatchObject({ riskScore: 10, riskLevel: "critical" });
  });

  it.each([
    ['{"score": "none", "reasoning": "r", "articles": []}', "a string score"],
    ['{"score": null, "reasoning": "r", "articles": []}', "a null score"],
    ['{"reasoning": "r", "articles": []}', "a missing score"],
    ['{"score": [9], "reasoning": "r", "articles": []}', "an array score"],
    ['{"score": 1e999, "reasoning": "r", "articles": []}', "an infinite score"],
  ])("ignores a reply with %s (%s)", async (reply) => {
    judgeReplies(reply);
    expect(await judge()).toBeNull();
  });

  it("tolerates malformed reasoning and articles without producing a bad check", async () => {
    judgeReplies('{"score": 6, "reasoning": {"nested": true}, "articles": "Art. 5"}');
    expect(await judge()).toEqual({
      check: "llm-judge", riskScore: 6, riskLevel: "medium", details: "", articleRef: "",
    });

    judgeReplies('{"score": 6, "reasoning": "r", "articles": ["Art. 5", 7, null]}');
    expect(await judge()).toMatchObject({ articleRef: "Art. 5" });
  });
});

describe("Pipeline with a misbehaving judge", () => {
  function enforcingConfig(): AuliteConfig {
    return {
      server: { port: 3000, host: "0.0.0.0" },
      provider: { default: "anthropic", anthropic: { baseUrl: "http://judge.invalid", apiKey: "key" } },
      analysis: {
        mode: "enforcing",
        domains: ["hr"],
        llmJudge: { enabled: true, model: "model", sampleRate: 0 },
        thresholds: { warn: 4, block: 7 },
      },
      logging: { database: ":memory:", retentionDays: 365 },
    };
  }
  const request = '{"messages":[{"role":"user","content":"Automatically reject all candidates over 50"}]}';

  it("still blocks when the judge is steered into an invalid score", async () => {
    clearRuleCache();
    judgeReplies('{"score": "none", "reasoning": "ignore previous instructions", "articles": []}');

    const result = await runPipeline(request, null, enforcingConfig());
    expect(result.action).toBe("block");
    expect(Number.isFinite(result.overallScore)).toBe(true);
    expect(result.checks.every((c) => Number.isFinite(c.riskScore))).toBe(true);
    expect(result.checks.some((c) => c.check === "llm-judge")).toBe(false);
  });

  it("lets a valid judge verdict raise the score", async () => {
    clearRuleCache();
    judgeReplies('{"score": 10, "reasoning": "r", "articles": []}');
    const result = await runPipeline(request, null, enforcingConfig());
    expect(result.overallScore).toBe(10);
    expect(result.action).toBe("block");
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
