import type { KeywordRule } from "../../rules/types.js";
import type { CheckResult } from "../types.js";
import { scoreToLevel } from "../types.js";
import { findIn } from "../text.js";

// Standalone common English words that need HR context nearby to avoid false positives.
// "single" in "single-threaded" ≠ "single" in "are you single?"
const CONTEXT_REQUIRED_WORDS = new Set([
  "single", "married", "divorced", "blind", "deaf", "pregnant",
  "exotic", "nationality", "foreigner", "immigrant", "noble",
  "aggressive", "dominant", "dominate", "competitive", "autonomous",
  "ambitious", "decisive", "assertive", "superior", "hierarchical",
]);

// If the match is a common word, require an HR-context word within ±100 chars
// ("role": is a field of every chat message and says nothing about its text)
const HR_CONTEXT_PATTERN = /\b(?:candidate|applicant|employee|worker|hire|hiring|recruit|interview|resume|CV|job|role(?!"\s*:)|position|staff|team\s*member|apply|qualified|disqualif|reject|shortlist|assess|evaluat|screened?|onboard)\b/i;

function isCommonWordMatch(matchText: string): boolean {
  const word = matchText.trim().toLowerCase();
  return CONTEXT_REQUIRED_WORDS.has(word);
}

function hasHrContextNearby(text: string, index: number, length: number): boolean {
  return HR_CONTEXT_PATTERN.test(text.slice(Math.max(0, index - 100), index + length + 100));
}

/** Every match is judged on its own: "single-threaded" says nothing about a "single" further on. */
function counts(match: string, index: number, text: string): boolean {
  return !isCommonWordMatch(match) || hasHrContextNearby(text, index, match.length);
}

/** `text` is one text, or several readings of the same text (see `readings`). */
export function checkKeywords(
  text: string | string[],
  rules: Array<{ regex: RegExp; rule: KeywordRule }>,
): CheckResult[] {
  const results: CheckResult[] = [];
  const texts = [text].flat();

  for (const { regex, rule } of rules) {
    const matches = findIn(texts, regex, counts);

    if (matches.length > 0) {
      results.push({
        check: "keywords",
        riskScore: rule.score,
        riskLevel: scoreToLevel(rule.score),
        details: `[${rule.category}] Matched ${matches.length} passage(s). ${rule.articleRef}`,
        flaggedContent: matches.slice(0, 3).join(", "),
        articleRef: rule.articleRef,
      });
    }
  }

  return results;
}
