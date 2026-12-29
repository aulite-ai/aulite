export type RiskLevel = "none" | "low" | "medium" | "high" | "critical";

export interface CheckResult {
  check: string;
  riskScore: number;
  riskLevel: RiskLevel;
  /**
   * What was found, in the engine's own words. Never quotes the interaction:
   * this is the part of a check that stays in the audit log for good, also when
   * the text is not recorded or has been erased.
   */
  details: string;
  /** The passages that were matched, quoted from the interaction. */
  flaggedContent?: string;
  /** The judge's explanation in its own words. It can quote the interaction. */
  reasoning?: string;
  articleRef?: string;
}

export interface RiskResult {
  overallScore: number;
  overallLevel: RiskLevel;
  checks: CheckResult[];
  action: "pass" | "warn" | "block";
  timestamp: string;
}

/** The details of a check, with the quoted text and the judge's explanation where there are any. */
export function describeCheck(check: Pick<CheckResult, "check" | "details" | "flaggedContent" | "reasoning">): string {
  return [
    check.details,
    // For personal data the kind and the number say enough; the value is not repeated.
    check.flaggedContent && check.check !== "pii" ? `Matched text: "${check.flaggedContent}".` : "",
    check.reasoning ?? "",
  ].filter(Boolean).join(" ");
}

export function scoreToLevel(score: number): RiskLevel {
  if (score <= 0) return "none";
  if (score <= 3) return "low";
  if (score <= 6) return "medium";
  if (score <= 8) return "high";
  return "critical";
}
