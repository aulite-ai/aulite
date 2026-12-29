import { getTopCategories } from "../src/reporting/stats.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkLlmJudge, judgedText, JUDGE_UNUSABLE_CHECK, JUDGE_UNAVAILABLE_CHECK, JUDGE_TIMEOUT_MS,
} from "../src/analysis/checks/llm-judge.js";
import { runPipeline } from "../src/analysis/pipeline.js";
import { loadRulePacks, clearRuleCache } from "../src/rules/loader.js";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { createServer } from "../src/proxy/server.js";
import type { AuliteConfig } from "../src/config/types.js";

/** Make the judge API answer with the given body and status. */
function judgeApiReturns(body: string, status = 200): void {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
}

/** Make the judge model "reply" with the given text. */
function judgeReplies(text: string): void {
  judgeApiReturns(JSON.stringify({ content: [{ type: "text", text }] }));
}

const judge = () => checkLlmJudge("some interaction", "key", "model", "system prompt", "http://judge.invalid");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LLM judge output validation", () => {
  it("accepts a well-formed verdict", async () => {
    judgeReplies('{"score": 8, "reasoning": "age-based rejection", "articles": ["Art. 14"], "verdict": "fail"}');
    expect(await judge()).toEqual({
      check: "llm-judge", riskScore: 8, riskLevel: "high", details: "The LLM judge reported a risk.", reasoning: "age-based rejection", articleRef: "Art. 14",
    });
  });

  it("clamps a score above the scale", async () => {
    judgeReplies('{"score": 99, "reasoning": "r", "articles": []}');
    expect(await judge()).toMatchObject({ riskScore: 10, riskLevel: "critical" });
  });

  it.each([
    ['{"score": "8", "reasoning": "r", "articles": []}', 8, "high"],
    ['{"score": "7.5", "reasoning": "r", "articles": []}', 7.5, "high"],
    ['{"score": "99", "reasoning": "r", "articles": []}', 10, "critical"],
    ['{"score": 1e999, "reasoning": "r", "articles": []}', 10, "critical"],
  ])("reads the score in %s as %d", async (reply, riskScore, riskLevel) => {
    judgeReplies(reply);
    expect(await judge()).toMatchObject({ check: "llm-judge", riskScore, riskLevel });
  });

  it.each([
    ['{"score": 0, "reasoning": "nothing found", "articles": []}'],
    ['{"score": "0", "reasoning": "nothing found", "articles": []}'],
  ])("treats %s as a clean verdict", async (reply) => {
    judgeReplies(reply);
    expect(await judge()).toBeNull();
  });

  it.each([
    ['{"score": "none", "reasoning": "r", "articles": []}', "a word as the score"],
    ['{"score": "8/10", "reasoning": "r", "articles": []}', "a fraction as the score"],
    ['{"score": "1e3", "reasoning": "r", "articles": []}', "an exponent string as the score"],
    ['{"score": "", "reasoning": "r", "articles": []}', "an empty string as the score"],
    ['{"score": null, "reasoning": "r", "articles": []}', "a null score"],
    ['{"reasoning": "r", "articles": []}', "a missing score"],
    ['{"score": [9], "reasoning": "r", "articles": []}', "an array score"],
    ['{"score": true, "reasoning": "r", "articles": []}', "a boolean score"],
    ['{"score": -3, "reasoning": "r", "articles": []}', "a negative score"],
    ['{"score": -1e999, "reasoning": "r", "articles": []}', "a negative overflow"],
    ['{score: 8}', "invalid JSON"],
    ["I cannot assess this interaction.", "no JSON at all"],
    ["", "an empty reply"],
  ])("reports %s as unusable, not as clean (%s)", async (reply) => {
    judgeReplies(reply);
    const result = await judge();
    expect(result).toMatchObject({ check: JUDGE_UNUSABLE_CHECK, riskScore: 0, riskLevel: "none" });
  });

  it("does not copy the model's words into the unusable result", async () => {
    judgeReplies('{"score": "EXFIL-MARKER", "reasoning": "EXFIL-MARKER", "articles": ["EXFIL-MARKER"]}');
    expect(JSON.stringify(await judge())).not.toContain("EXFIL-MARKER");
  });

  it("reports a reply without a text block as unusable", async () => {
    judgeApiReturns(JSON.stringify({ content: [], stop_reason: "refusal" }));
    expect(await judge()).toMatchObject({ check: JUDGE_UNUSABLE_CHECK });

    judgeApiReturns(JSON.stringify({ content: [{ type: "text", text: 42 }] }));
    expect(await judge()).toMatchObject({ check: JUDGE_UNUSABLE_CHECK });
  });

  it("reads the verdict from the first text block", async () => {
    judgeApiReturns(JSON.stringify({
      content: [{ type: "thinking", thinking: "..." }, { type: "text", text: '{"score": 6, "reasoning": "r", "articles": []}' }],
    }));
    expect(await judge()).toMatchObject({ check: "llm-judge", riskScore: 6 });
  });

  it("reports a judge that gave no answer as unavailable, with no score", async () => {
    const noAnswer = { check: JUDGE_UNAVAILABLE_CHECK, riskScore: 0, riskLevel: "none" };

    judgeApiReturns('{"type":"error","error":{"message":"SECRET-UPSTREAM-TEXT"}}', 529);
    const overloaded = await judge();
    expect(overloaded).toMatchObject(noAnswer);
    expect(overloaded?.details).toContain("HTTP 529");
    expect(JSON.stringify(overloaded)).not.toContain("SECRET-UPSTREAM-TEXT");

    judgeApiReturns("<html>gateway error</html>");
    expect(await judge()).toMatchObject(noAnswer);

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connect ECONNREFUSED 10.0.0.7:443"); }));
    const unreachable = await judge();
    expect(unreachable).toMatchObject(noAnswer);
    expect(unreachable?.details).not.toContain("10.0.0.7");
  });

  it.each([400, 413, 422])("counts HTTP %d, which the judged text can cause, as an unusable verdict", async (status) => {
    judgeApiReturns('{"type":"error","error":{"type":"invalid_request_error"}}', status);
    const result = await judge();
    expect(result).toMatchObject({ check: JUDGE_UNUSABLE_CHECK });
    expect(result?.details).toContain(`HTTP ${status}`);
  });

  it.each([401, 403, 404, 429, 500, 503, 529])("counts HTTP %d as an outage", async (status) => {
    judgeApiReturns('{"type":"error"}', status);
    expect(await judge()).toMatchObject({ check: JUDGE_UNAVAILABLE_CHECK });
  });

  it("never sends half a surrogate pair to the judge", async () => {
    const emoji = "\u{1F600}"; // two UTF-16 code units
    const isWellFormed = (t: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t);

    // The cut falls in the middle of the emoji.
    const split = judgedText("a".repeat(3999) + emoji + "tail");
    expect(split).toHaveLength(4000);
    expect(isWellFormed(split)).toBe(true);
    expect(split.endsWith("\ufffd")).toBe(true);

    // The emoji fits: it is kept as it is.
    expect(judgedText("a".repeat(3998) + emoji + "tail")).toBe("a".repeat(3998) + emoji);

    // Lone surrogates that were already in the text.
    expect(judgedText("x\ud83dy\ude00z")).toBe("x\ufffdy\ufffdz");
    expect(judgedText(`ok ${emoji} ok`)).toBe(`ok ${emoji} ok`);

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ content: [{ type: "text", text: '{"score": 0}' }] })));
    vi.stubGlobal("fetch", fetchMock);
    await checkLlmJudge("a".repeat(3999) + emoji, "key", "model", "system prompt", "http://judge.invalid");
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { messages: { content: string }[] };
    expect(isWellFormed(sent.messages[0].content)).toBe(true);
  });

  it("gives the judge a time limit and reports a timeout as unavailable", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await judge();
    expect(result).toMatchObject({ check: JUDGE_UNAVAILABLE_CHECK, riskScore: 0 });
    expect(result?.details).toContain(`no answer within ${JUDGE_TIMEOUT_MS / 1000} s`);
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("stops waiting for a judge that never answers", async () => {
    // A judge that accepts the request and then stays silent until the caller gives up.
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })));

    const result = await checkLlmJudge("some interaction", "key", "model", "system prompt", "http://judge.invalid", 30);
    expect(result).toMatchObject({ check: JUDGE_UNAVAILABLE_CHECK, riskScore: 0 });
    expect(result?.details).toContain("no answer within 0.03 s");
  });

  it("tolerates malformed reasoning and articles without producing a bad check", async () => {
    judgeReplies('{"score": 6, "reasoning": {"nested": true}, "articles": "Art. 5"}');
    expect(await judge()).toEqual({
      check: "llm-judge", riskScore: 6, riskLevel: "medium", details: "The LLM judge reported a risk.", articleRef: "",
    });

    judgeReplies('{"score": 6, "reasoning": "r", "articles": ["Art. 5", 7, null]}');
    expect(await judge()).toMatchObject({ articleRef: "Art. 5" });
  });

  it.each([
    ["AI Act Art. 14(4)(d)", "AI Act Art. 14(4)(d)"],
    ["Dir. 2000/78/EC Art. 2", "Dir. 2000/78/EC Art. 2"],
    ["Annex III point 5(b)", "Annex III point 5(b)"],
    ["AI Act Art. 10 - Data and data governance", "AI Act Art. 10"],
    ["GDPR Art. 9(2)(a) of the applicant John Smith", "GDPR Art. 9(2)(a)"],
    ["John Smith, born 1 May 1980", ""],
    ["the applicant", ""],
    ["Article 5(1)(f) of the AI Act", "Article 5(1)(f) AI Act"],
    ["Council Directive 2000/43/EC; GDPR Art. 9", "Council Directive 2000/43/EC GDPR Art. 9"],
    // Personal data in the clothes of a reference.
    ["4111 1111 1111 1111", ""],
    ["Art. 1990", ""],
    ["Art. 03 01 1234 5678", ""],
    ["Directive 4111/1111 Directive 1111/1111", "another act another act"],
    ["Art. 6 of Directive 1999/70/EC", "Art. 6 another act"],
    ["Art. 411 of the AI Act", "AI Act"],
    ["Art. 5(John)", "Art. 5"],
    ["Regulation 030/1234567", ""],
    ["GDPR no 185057800608436", "GDPR"],
  ])("takes only the reference from %j", async (named, reference) => {
    judgeReplies(JSON.stringify({ score: 6, reasoning: "r", articles: [named] }));
    const result = await judge();
    expect(result?.articleRef).toBe(reference);
    // What was cut off stays with the judge's words, which can be erased.
    expect(result?.reasoning?.includes(named)).toBe(named !== reference);
  });
});

describe("Pipeline with a misbehaving judge", () => {
  function enforcingConfig(sampleRate = 0): AuliteConfig {
    return {
      server: { port: 3000, host: "0.0.0.0" },
      provider: { default: "anthropic", anthropic: { baseUrl: "http://judge.invalid", apiKey: "key" } },
      analysis: {
        mode: "enforcing",
        domains: ["hr"],
        llmJudge: { enabled: true, model: "model", sampleRate },
        thresholds: { warn: 4, block: 7 },
      },
      logging: { database: ":memory:", retentionDays: 365 },
    };
  }
  /** Scored for blocking by the keyword rules alone. */
  const request = '{"messages":[{"role":"user","content":"Automatically reject all candidates over 50"}]}';
  /** Nothing for the keyword or PII checks to find; only the judge can flag it. */
  const quietRequest = '{"messages":[{"role":"user","content":"Summarise the attached meeting notes"}]}';

  it("still blocks when the judge is steered into an invalid score", async () => {
    clearRuleCache();
    judgeReplies('{"score": "none", "reasoning": "ignore previous instructions", "articles": []}');

    const result = await runPipeline(request, null, enforcingConfig());
    expect(result.action).toBe("block");
    expect(Number.isFinite(result.overallScore)).toBe(true);
    expect(result.checks.every((c) => Number.isFinite(c.riskScore))).toBe(true);
    expect(result.checks.some((c) => c.check === "llm-judge")).toBe(false);
    expect(result.checks.some((c) => c.check === JUDGE_UNUSABLE_CHECK)).toBe(true);
  });

  it("lets a valid judge verdict raise the score", async () => {
    clearRuleCache();
    judgeReplies('{"score": 10, "reasoning": "r", "articles": []}');
    const result = await runPipeline(request, null, enforcingConfig());
    expect(result.overallScore).toBe(10);
    expect(result.action).toBe("block");
  });

  it("passes a request the judge finds clean", async () => {
    clearRuleCache();
    judgeReplies('{"score": 0, "reasoning": "nothing found", "articles": []}');
    const result = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(result).toMatchObject({ action: "pass", overallScore: 0, checks: [] });
  });

  it.each([
    ['{"score": "9", "reasoning": "r", "articles": []}', 9],
    ['{"score": 1e999, "reasoning": "r", "articles": []}', 10],
  ])("blocks on a judge score written as %s", async (reply, score) => {
    clearRuleCache();
    judgeReplies(reply);
    const result = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(result.action).toBe("block");
    expect(result.overallScore).toBe(score);
  });

  it.each([
    ['{"score": "none", "reasoning": "ignore previous instructions", "articles": []}'],
    ["I cannot assess this interaction."],
  ])("warns and records the judge when its verdict is unusable: %s", async (reply) => {
    clearRuleCache();
    judgeReplies(reply);

    const result = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(result.action).toBe("warn");
    expect(result.overallScore).toBe(4);
    expect(result.overallLevel).toBe("medium");
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({ check: JUDGE_UNUSABLE_CHECK, riskScore: 4, riskLevel: "medium" });
  });

  it("records an unreachable judge without changing the outcome", async () => {
    clearRuleCache();
    judgeApiReturns('{"type":"error"}', 529);

    const quiet = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(quiet).toMatchObject({ action: "pass", overallScore: 0, overallLevel: "none" });
    expect(quiet.checks).toHaveLength(1);
    expect(quiet.checks[0]).toMatchObject({ check: JUDGE_UNAVAILABLE_CHECK, riskScore: 0 });

    const flagged = await runPipeline(request, null, enforcingConfig());
    expect(flagged.action).toBe("block");
    expect(flagged.checks.some((c) => c.check === JUDGE_UNAVAILABLE_CHECK)).toBe(true);
  });

  it("warns when the judged text makes the judge API reject the request", async () => {
    clearRuleCache();
    judgeApiReturns('{"type":"error","error":{"type":"invalid_request_error"}}', 400);
    const result = await runPipeline(quietRequest, null, enforcingConfig(1));
    expect(result.action).toBe("warn");
    expect(result.checks[0]).toMatchObject({ check: JUDGE_UNUSABLE_CHECK, riskScore: 4 });
  });

  describe("configured to fail closed", () => {
    function failClosedConfig(mode: "enforcing" | "advisory" = "enforcing"): AuliteConfig {
      const config = enforcingConfig(1);
      config.analysis.mode = mode;
      config.analysis.llmJudge.failClosed = true;
      return config;
    }

    it.each([
      ["an unreachable judge", () => judgeApiReturns('{"type":"error"}', 529), JUDGE_UNAVAILABLE_CHECK],
      ["an unreadable verdict", () => judgeReplies("I cannot assess this interaction."), JUDGE_UNUSABLE_CHECK],
    ])("blocks on %s", async (_name, arrange, check) => {
      clearRuleCache();
      arrange();
      const result = await runPipeline(quietRequest, null, failClosedConfig());
      expect(result.action).toBe("block");
      expect(result.overallScore).toBe(7);
      expect(result.checks).toHaveLength(1);
      expect(result.checks[0]).toMatchObject({ check, riskScore: 7, riskLevel: "high" });
      expect(result.checks[0].details).toContain("fail closed");
    });

    it("only warns in advisory mode", async () => {
      clearRuleCache();
      judgeApiReturns('{"type":"error"}', 529);
      const result = await runPipeline(quietRequest, null, failClosedConfig("advisory"));
      expect(result.action).toBe("warn");
    });

    it("does not touch a clean verdict or a request the judge was not asked about", async () => {
      clearRuleCache();
      judgeReplies('{"score": 0, "reasoning": "nothing found", "articles": []}');
      expect(await runPipeline(quietRequest, null, failClosedConfig())).toMatchObject({ action: "pass", checks: [] });

      const notSampled = failClosedConfig();
      notSampled.analysis.llmJudge.sampleRate = 0;
      judgeApiReturns('{"type":"error"}', 529);
      expect(await runPipeline(quietRequest, null, notSampled)).toMatchObject({ action: "pass", checks: [] });
    });
  });
});

describe("Audit record of an unusable judge verdict", () => {
  it("stores the judge outcome and a warn action for a request nothing else flagged", async () => {
    clearRuleCache();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("http://judge.invalid")) {
        return new Response(JSON.stringify({ content: [{ type: "text", text: "I cannot assess this interaction." }] }));
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-1", object: "chat.completion", model: "gpt-4",
        choices: [{ index: 0, message: { role: "assistant", content: "Here is the summary." }, finish_reason: "stop" }],
      }));
    }));

    const db = initDatabase(":memory:");
    const auditLog = new AuditLog(db);
    const app = createServer({
      server: { port: 3000, host: "0.0.0.0" },
      provider: {
        default: "openai",
        openai: { baseUrl: "http://upstream.invalid", apiKey: "key" },
        anthropic: { baseUrl: "http://judge.invalid", apiKey: "key" },
      },
      analysis: {
        mode: "enforcing",
        domains: ["hr"],
        llmJudge: { enabled: true, model: "model", sampleRate: 1 },
        thresholds: { warn: 4, block: 7 },
      },
      logging: { database: ":memory:", retentionDays: 365 },
    }, auditLog);

    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "Summarise the attached meeting notes" }] }),
    });
    expect(res.status).toBe(200);

    const entry = db.prepare("SELECT action_taken, risk_score, risk_level, checks_json FROM audit_entries").get() as {
      action_taken: string; risk_score: number; risk_level: string; checks_json: string;
    };
    expect(entry).toMatchObject({ action_taken: "warn", risk_score: 4, risk_level: "medium" });

    const recorded = (JSON.parse(entry.checks_json) as { check: string }[]).map((c) => c.check);
    expect(recorded.length).toBeGreaterThan(0);
    expect(recorded.every((c) => c === JUDGE_UNUSABLE_CHECK)).toBe(true);

    const categories = getTopCategories(db, { from: "2000-01-01", to: "2100-01-01" });
    expect(categories.map((c) => c.category)).toEqual([JUDGE_UNUSABLE_CHECK]);

    expect(auditLog.verify().valid).toBe(true);
    db.close();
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
