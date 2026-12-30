import type Database from "better-sqlite3";
import { createDoc, header, sectionTitle, paragraph, keyValue, table, footer } from "./pdf.js";
import { getOverviewStats, getTopCategories, getTopArticleViolations, lastDay, type DateRange } from "./stats.js";
import { DETECTION_NOTE, FRIA_TEMPLATE_NOTE, FRIA_WHO, HIGH_RISK_APPLICATION, REFERENCE_NOTE, REGULATION } from "./legal.js";

/**
 * Generate a draft Fundamental Rights Impact Assessment (EU AI Act Art. 27).
 * Follows the six elements of Art. 27(1)(a) to (f) and fills in what the audit
 * log can answer; the rest is marked [ACTION REQUIRED]. Only some deployers
 * have to make this assessment, and the document says which.
 */
export function generateFriaReport(db: Database.Database, range: DateRange, systemDescription?: string): PDFKit.PDFDocument {
  const overview = getOverviewStats(db, range);
  const topCategories = getTopCategories(db, range, 20);
  const topArticles = getTopArticleViolations(db, range);

  const doc = createDoc();

  header(
    doc,
    "Fundamental Rights Impact Assessment",
    `EU AI Act Art. 27 — FRIA Draft | Based on monitoring data: ${range.from} to ${lastDay(range)}`,
  );

  paragraph(doc,
    `This is a draft of the assessment described in Art. 27 of the EU AI Act (${REGULATION}). ` +
    "Aulite fills in what its audit log can answer. Everything marked [ACTION REQUIRED] has to be written " +
    "by the deployer, and the deployer answers for the whole.",
  );

  sectionTitle(doc, "Who Has to Make This Assessment (Art. 27(1))");
  paragraph(doc, "Not every deployer of a high-risk AI system does. The obligation applies to:");
  for (const who of FRIA_WHO) paragraph(doc, `  • ${who}`);
  paragraph(doc,
    "Other deployers may use this document voluntarily. A data protection impact assessment (GDPR Art. 35) " +
    "can be required independently of it.",
  );
  paragraph(doc, "[ACTION REQUIRED] State whether the deployer falls under one of these cases, and which.");
  paragraph(doc, HIGH_RISK_APPLICATION);

  sectionTitle(doc, "When (Art. 27(2) and (4))");
  paragraph(doc,
    "Before the first use of the system. The information has to be updated when the deployer considers that " +
    "any element of the assessment has changed or is no longer up to date. In similar cases the deployer may " +
    "rely on an assessment made earlier, or on one made by the provider. Where a data protection impact " +
    "assessment already meets one of these obligations, the deployer may refer to its relevant sections or " +
    "include them here.",
  );

  sectionTitle(doc, "Section (a) — Deployer's Processes (Art. 27(1)(a))");
  paragraph(doc, "Description of the deployer's processes in which the AI system will be used, in line with its intended purpose.");
  doc.moveDown(0.3);

  if (systemDescription) {
    paragraph(doc, systemDescription);
  } else {
    paragraph(doc, "[ACTION REQUIRED] Describe the specific business processes where this AI system is deployed. Include:");
    paragraph(doc, "  • The intended purpose of the AI system in your organization");
    paragraph(doc, "  • The specific workflows and decision-making processes where AI output is used");
    paragraph(doc, "  • How the system integrates with existing processes");
    paragraph(doc, "  • Whether the system makes, supports, or informs decisions");
  }

  sectionTitle(doc, "Section (b) — Period and Frequency of Use (Art. 27(1)(b))");
  paragraph(doc, "Description of the period of time and frequency with which the AI system is intended to be used.");
  doc.moveDown(0.3);

  keyValue(doc, "Monitoring Period (observed)", `${range.from} — ${lastDay(range)}`);
  keyValue(doc, "Total Interactions Recorded", overview.totalRequests);

  if (overview.totalRequests > 0) {
    const fromDate = new Date(range.from);
    const toDate = new Date(range.to);
    const days = Math.max(1, Math.ceil((toDate.getTime() - fromDate.getTime()) / 86400000));
    keyValue(doc, "Average Interactions per Day", Math.round(overview.totalRequests / days));
  }

  doc.moveDown(0.3);
  paragraph(doc, "[ACTION REQUIRED] Confirm intended deployment period and expected usage frequency.");

  sectionTitle(doc, "Section (c) — Categories of Affected Persons (Art. 27(1)(c))");
  paragraph(doc, "Categories of natural persons and groups likely to be affected by the system's use.");
  doc.moveDown(0.3);

  paragraph(doc, "[ACTION REQUIRED] Identify and list all categories of natural persons affected. Consider:");
  paragraph(doc, "  • Direct subjects of AI decisions (e.g., job applicants, loan applicants, students)");
  paragraph(doc, "  • Vulnerable groups (persons under 18, elderly, disabled, economically disadvantaged)");
  paragraph(doc, "  • Workers interacting with or monitored by the system");
  paragraph(doc, "  • Third parties indirectly affected");

  if (topCategories.length > 0) {
    doc.moveDown(0.3);
    paragraph(doc, "Detected risk categories from monitoring data (may indicate affected groups):");
    const catRows = topCategories
      .filter((c) => c.category.startsWith("discrimination_") || c.category.startsWith("proxy_"))
      .slice(0, 10)
      .map((c) => [
        c.category.replace(/^(discrimination_|proxy_)/, "").replace(/_/g, " ") + (c.category.startsWith("proxy_") ? " (indirect)" : ""),
        String(c.count),
        c.articleRef ?? "—",
      ]);

    if (catRows.length > 0) {
      table(doc, ["Characteristic", "Detections", "Related provision"], catRows, [140, 70, 285]);
    }
  }

  sectionTitle(doc, "Section (d) — Specific Risks of Harm (Art. 27(1)(d))");
  paragraph(doc, "Specific risks of harm likely to impact the identified categories of persons or groups.");
  doc.moveDown(0.3);

  paragraph(doc, "What automated monitoring recorded in the period, as input for this section:");

  keyValue(doc, "Requests Flagged", overview.flaggedRequests);
  keyValue(doc, "Requests Scored Critical (9-10)", overview.riskDistribution["critical"] ?? 0);
  keyValue(doc, "Requests Scored High (7-8)", overview.riskDistribution["high"] ?? 0);
  keyValue(doc, "Requests Blocked", overview.blockedRequests);
  if (overview.withheldAnswers > 0) keyValue(doc, "Answers Withheld", overview.withheldAnswers);

  if (topArticles.length > 0) {
    doc.moveDown(0.5);
    paragraph(doc, "Provisions the matched rules relate to:");
    const artRows = topArticles.slice(0, 10).map((a) => [a.articleRef, String(a.count), String(a.avgScore)]);
    table(doc, ["Related provision", "Detections", "Avg Score"], artRows, [280, 110, 105]);
    paragraph(doc, REFERENCE_NOTE);
  }

  paragraph(doc, DETECTION_NOTE);

  doc.moveDown(0.3);
  paragraph(doc, "[ACTION REQUIRED] Name the specific risks of harm, taking into account the information given by the provider (Art. 13).");
  paragraph(doc, "[ACTION REQUIRED] Assess likelihood, severity, and reversibility of each identified risk.");

  sectionTitle(doc, "Section (e) — Human Oversight Measures (Art. 27(1)(e))");
  paragraph(doc, "Description of the implementation of human oversight measures, according to the instructions for use.");
  doc.moveDown(0.3);

  paragraph(doc,
    "Aulite does not replace human oversight. Art. 26(2) requires the deployer to assign it to natural persons " +
    "who have the necessary competence, training and authority, and the necessary support. Aulite gives these " +
    "persons material to work with:",
  );
  paragraph(doc, "  • Rule-based screening of the requests and responses routed through the proxy");
  paragraph(doc, "  • Flags for wording related to prohibited practices (Art. 5) and to special categories of data (GDPR Art. 9)");
  paragraph(doc, "  • A log of each interaction and its score, in a tamper-evident hash chain");

  const humanOversightChecks = topCategories.filter(
    (c) => c.category.includes("human_oversight") || c.category.includes("no_right_to_contest"),
  );
  if (humanOversightChecks.length > 0) {
    doc.moveDown(0.3);
    paragraph(doc, "Detections related to human oversight in the monitoring data, to be reviewed:");
    for (const c of humanOversightChecks) {
      paragraph(doc, `  • ${c.category}: ${c.count} (${c.articleRef ?? "no reference"})`);
    }
  }

  doc.moveDown(0.3);
  paragraph(doc, "[ACTION REQUIRED] Describe how human oversight is implemented, according to the provider's instructions for use:");
  paragraph(doc, "  • Who reviews AI outputs before they affect natural persons?");
  paragraph(doc, "  • What authority do human reviewers have to override AI decisions?");
  paragraph(doc, "  • What training have oversight staff received (Arts. 4 and 26(2))?");

  sectionTitle(doc, "Section (f) — Mitigation Measures (Art. 27(1)(f))");
  paragraph(doc, "Measures to be taken in case of risk materialisation, including arrangements for internal governance and complaint mechanisms.");
  doc.moveDown(0.3);

  paragraph(doc, "Technical measures available in Aulite:");
  paragraph(doc, "  • Advisory mode: requests above the threshold are logged and flagged for review");
  paragraph(doc, "  • Enforcing mode: requests at the block threshold are stopped before they reach the AI provider");
  paragraph(doc, "  • Enforcing mode with answers withheld, if configured: an answer at the block threshold is not delivered either");
  paragraph(doc, "  • Records that support the deployer's own monitoring of the system (Art. 26(5))");

  doc.moveDown(0.3);
  paragraph(doc, "[ACTION REQUIRED] Describe organizational measures:");
  paragraph(doc, "  • Internal governance structure for AI compliance");
  paragraph(doc, "  • Complaint mechanism for affected persons");
  paragraph(doc, "  • Escalation procedures when risks materialize");
  paragraph(doc, "  • Corrective action protocols");

  sectionTitle(doc, "Notification (Art. 27(3) and (5))");
  paragraph(doc,
    "A deployer that has to make this assessment notifies the market surveillance authority of its results and " +
    "submits the filled-out template of the AI Office as part of the notification. This document is not that " +
    `template. ${FRIA_TEMPLATE_NOTE}`,
  );

  footer(doc, `DRAFT — Generated by Aulite | ${new Date().toISOString()} | Requires deployer review and completion`);

  doc.end();
  return doc;
}
