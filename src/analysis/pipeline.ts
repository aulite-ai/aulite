import type { AuliteConfig } from "../config/types.js";
import type { CheckResult, RiskResult } from "./types.js";
import { scoreToLevel } from "./types.js";
import { checkPii } from "./checks/pii.js";
import { checkKeywords } from "./checks/keywords.js";
import { checkLlmJudge, JUDGE_UNUSABLE_CHECK } from "./checks/llm-judge.js";
import { loadRulePacks } from "../rules/loader.js";
import { logger } from "../utils/logger.js";

export async function runPipeline(
  requestText: string,
  responseText: string | null,
  config: AuliteConfig,
): Promise<RiskResult> {
  const allChecks: CheckResult[] = [];
  const fullText = responseText ? `${requestText}\n---\n${responseText}` : requestText;

  const { rules, prompt } = loadRulePacks(config.analysis.domains, config.analysis.rulesDir);

  const piiResults = checkPii(fullText);
  const keywordResults = checkKeywords(fullText, rules);
  allChecks.push(...piiResults, ...keywordResults);

  const level1MaxScore = Math.max(0, ...allChecks.map((c) => c.riskScore).filter(Number.isFinite));
  const shouldJudge = shouldTriggerLlmJudge(level1MaxScore, config);

  if (shouldJudge) {
    const anthropicConfig = config.provider.anthropic;
    if (anthropicConfig) {
      logger.debug("Triggering LLM Judge", { reason: level1MaxScore > 0 ? "level1_flag" : "sample" });

      const judgeResult = await checkLlmJudge(
        fullText,
        anthropicConfig.apiKey,
        config.analysis.llmJudge.model,
        prompt,
        anthropicConfig.baseUrl,
      );

      if (judgeResult?.check === JUDGE_UNUSABLE_CHECK) {
        // The judge answered, but not with a verdict. The judged text can cause
        // that, so the outcome is recorded and raised to the warn threshold
        // rather than counted as clean.
        const warn = config.analysis.thresholds.warn;
        const riskScore = Number.isFinite(warn) && warn > 0 ? warn : 0;
        allChecks.push({ ...judgeResult, riskScore, riskLevel: scoreToLevel(riskScore) });
      } else if (judgeResult) {
        allChecks.push(judgeResult);
      }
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

function shouldTriggerLlmJudge(level1MaxScore: number, config: AuliteConfig): boolean {
  if (!config.analysis.llmJudge.enabled) return false;

  if (level1MaxScore > 0) return true;

  return Math.random() < config.analysis.llmJudge.sampleRate;
}
