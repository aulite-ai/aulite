import type Database from "better-sqlite3";
import { CHECKS_UNFINISHED } from "../analysis/pipeline.js";
import { JUDGE_PARTIAL_CHECK, JUDGE_UNAVAILABLE_CHECK, JUDGE_UNUSABLE_CHECK } from "../analysis/checks/llm-judge.js";
import { paragraph } from "./pdf.js";
import { getLimits, type DateRange } from "./stats.js";

const REMARKS: Record<string, string> = {
  [JUDGE_PARTIAL_CHECK]: "the LLM judge was shown only part of what was sent",
  [JUDGE_UNAVAILABLE_CHECK]: "the LLM judge was asked and gave no answer",
  [JUDGE_UNUSABLE_CHECK]: "the answer of the LLM judge could not be used",
  [CHECKS_UNFINISHED]: "the pattern checks did not finish",
};

/** Printed below the detections: where a check says that it did not see everything, and not that it found something. */
export function remarks(doc: PDFKit.PDFDocument, db: Database.Database, range: DateRange): void {
  const found = getLimits(db, range);
  if (found.length === 0) return;
  doc.moveDown(0.3);
  paragraph(doc, "Limits of the checks. They are not detections, even where they gave an entry its score:");
  for (const { check, entries } of found) {
    paragraph(doc, `  • ${entries} ${entries === 1 ? "entry" : "entries"}: ${REMARKS[check] ?? check}`);
  }
}
