import type { AuliteConfig } from "../config/types.js";
import type { CheckResult, RiskResult } from "./types.js";
import { scoreToLevel } from "./types.js";
import { PII_PATTERN_COUNT } from "./checks/pii.js";
import {
  checkLlmJudge, judgedText, DEFAULT_JUDGED_CHARACTERS, JUDGE_PARTIAL_CHECK, JUDGE_UNUSABLE_CHECK, JUDGE_UNAVAILABLE_CHECK,
} from "./checks/llm-judge.js";
import { checkLimitMs, poolFor, type Outcome } from "./worker-pool.js";
import { loadRulePacks } from "../rules/loader.js";
import type { CompiledRule } from "../rules/types.js";
import { logger } from "../utils/logger.js";

/**
 * Check name recorded when the patterns were stopped before all of them had
 * read the text. What they had found until then is recorded as usual.
 */
export const CHECKS_UNFINISHED = "checks-unfinished";

export async function runPipeline(
  requestText: string,
  responseText: string | null,
  config: AuliteConfig,
): Promise<RiskResult> {
  const allChecks: CheckResult[] = [];

  const { rules, prompt } = loadRulePacks(config.analysis.domains, config.analysis.rulesDir);

  const outcome = await poolFor(config).run(
    { kind: "check", requestText, responseText: responseText ?? "" },
    checkLimitMs(config),
  );
  allChecks.push(...outcome.found);
  if (outcome.stopped) allChecks.push(unfinished(outcome, rules, config));

  const level1MaxScore = Math.max(0, ...allChecks.map((c) => c.riskScore).filter(Number.isFinite));
  const shouldJudge = shouldTriggerLlmJudge(level1MaxScore, config);

  if (shouldJudge) {
    const anthropicConfig = config.provider.anthropic;
    if (anthropicConfig) {
      logger.debug("Triggering LLM Judge", { reason: level1MaxScore > 0 ? "level1_flag" : "sample" });

      const limit = config.analysis.llmJudge.maxCharacters ?? DEFAULT_JUDGED_CHARACTERS;
      const judged = judgedText(requestText, responseText || null, limit);
      const judgeResult = await checkLlmJudge(
        judged.text,
        anthropicConfig.apiKey,
        config.analysis.llmJudge.model,
        prompt,
        anthropicConfig.baseUrl,
      );

      const noVerdict =
        judgeResult?.check === JUDGE_UNUSABLE_CHECK || judgeResult?.check === JUDGE_UNAVAILABLE_CHECK;

      if (judgeResult && noVerdict) {
        allChecks.push(withFailureScore(judgeResult, config));
      } else if (judgeResult) {
        allChecks.push(judgeResult);
      }
      if (!judged.complete && judgeResult?.check !== JUDGE_UNAVAILABLE_CHECK) allChecks.push(partlyJudged(limit));
    }
  }

  // Math.max returns NaN if any operand is NaN, and NaN fails every threshold
  // comparison. A check with a non-finite score is dropped so that it can never
  // cancel what the other checks found.
  const checks = allChecks.filter((c) => {
    if (Number.isFinite(c.riskScore)) return true;
    logger.warn("Dropping check with a non-finite risk score", { check: c.check });
    return false;
  });

  const overallScore = checks.length > 0 ? Math.max(...checks.map((c) => c.riskScore)) : 0;

  let action: "pass" | "warn" | "block" = "pass";
  if (overallScore >= config.analysis.thresholds.block && config.analysis.mode === "enforcing") {
    action = "block";
  } else if (overallScore >= config.analysis.thresholds.warn) {
    action = "warn";
  }

  return {
    overallScore,
    overallLevel: scoreToLevel(overallScore),
    checks,
    action,
    timestamp: new Date().toISOString(),
  };
}

/**
 * The check that stands for the patterns which did not get to read the text.
 *
 * The text can cause this, so it never counts as clean: otherwise a text that
 * is slow to read would be a way around every rule. In enforcing mode it is
 * scored for blocking, in advisory mode for review.
 */
function unfinished({ patternsDone, stopped }: Outcome, rules: CompiledRule[], config: AuliteConfig): CheckResult {
  const patterns = PII_PATTERN_COUNT + rules.length;
  const done = patternsDone ?? 0;
  const { mode, thresholds } = config.analysis;
  const enforcing = mode === "enforcing";
  // Above the scale, a threshold says that nothing is to be blocked.
  const threshold = Math.min(10, enforcing ? Math.max(thresholds.warn, thresholds.block) : thresholds.warn);
  const riskScore = Number.isFinite(threshold) && threshold > 0 ? threshold : 0;

  const seconds = checkLimitMs(config) / 1000;
  const cause = stopped === "time" ? `did not finish within ${seconds} s` : "stopped with an error";
  // Names the rule to look at, if it is the rule that is slow and not the text that is long.
  const running = done < PII_PATTERN_COUNT ? "pii" : rules[done - PII_PATTERN_COUNT]?.rule.category;
  logger.warn("The pattern checks did not finish", {
    cause, patternsDone: done, patterns, ...(patternsDone === null ? { waited: "no thread was free" } : { running }),
  });
  return {
    check: CHECKS_UNFINISHED,
    riskScore,
    riskLevel: scoreToLevel(riskScore),
    details:
      `The pattern checks ${cause}: ${done} of ${patterns} patterns had read the text. ` +
      (enforcing ? "Scored for blocking, because the text was not checked completely." : "Flagged for review instead of being treated as clean."),
  };
}

/**
 * A remark, not a finding: the verdict stands for less than the whole text. It
 * has no score, because the patterns have read everything, and a request the
 * judge was not asked about at all has none either.
 */
function partlyJudged(limit: number): CheckResult {
  return {
    check: JUDGE_PARTIAL_CHECK,
    riskScore: 0,
    riskLevel: "none",
    details:
      `The LLM judge was not shown the whole text, which is longer than ${limit} characters. ` +
      "It read the start and the end of what was left without files.",
  };
}

/**
 * Score a judge result that carries no verdict.
 *
 * An unreadable verdict is raised to the warn threshold: the judged text can
 * cause it, so it is never counted as clean. An unreachable judge is recorded
 * with no score. With `failClosed`, both are scored at the block threshold.
 */
function withFailureScore(result: CheckResult, config: AuliteConfig): CheckResult {
  const { warn, block } = config.analysis.thresholds;
  const failClosed = config.analysis.llmJudge.failClosed === true;
  const unusable = result.check === JUDGE_UNUSABLE_CHECK;

  const floor = failClosed ? block : unusable ? warn : 0;
  const riskScore = Number.isFinite(floor) && floor > 0 ? floor : 0;

  let consequence = "The request keeps the score of the other checks.";
  if (riskScore > 0) {
    consequence = failClosed
      ? "Scored for blocking: the judge is configured to fail closed."
      : "Flagged for review instead of being treated as clean.";
  }

  return {
    ...result,
    riskScore,
    riskLevel: scoreToLevel(riskScore),
    details: `${result.details} ${consequence}`,
  };
}

function shouldTriggerLlmJudge(level1MaxScore: number, config: AuliteConfig): boolean {
  if (!config.analysis.llmJudge.enabled) return false;

  if (level1MaxScore > 0) return true;

  return Math.random() < config.analysis.llmJudge.sampleRate;
}
