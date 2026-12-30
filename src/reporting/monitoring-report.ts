import type Database from "better-sqlite3";
import { createDoc, header, sectionTitle, paragraph, keyValue, table, footer } from "./pdf.js";
import { getContentPackUsage, getOverviewStats, getTopCategories, getTopArticleViolations, getTimeSeries, getProviderStats, lastDay, type DateRange } from "./stats.js";
import { DETECTION_NOTE, REFERENCE_NOTE, REGULATION } from "./legal.js";
import { remarks } from "./remarks.js";

/**
 * Post-market monitoring data (EU AI Act Art. 72): what the proxy recorded, for
 * the provider's monitoring system, or for the deployer who informs the
 * provider under Art. 26(5). It is a source of data, not the monitoring plan.
 */
export function generateMonitoringReport(db: Database.Database, range: DateRange): PDFKit.PDFDocument {
  const overview = getOverviewStats(db, range);
  const topCategories = getTopCategories(db, range, 20);
  const topArticles = getTopArticleViolations(db, range, 20);
  const timeSeries = getTimeSeries(db, range);
  const providers = getProviderStats(db, range);

  const doc = createDoc();

  header(
    doc,
    "Post-Market Monitoring Report",
    `EU AI Act Art. 72 — Monitoring Data | Period: ${range.from} to ${lastDay(range)}`,
  );

  paragraph(doc,
    "This report summarises what Aulite recorded about the use of an AI system. Under Art. 72 of the EU AI " +
    `Act (${REGULATION}) the provider of a high-risk AI system establishes and documents a post-market ` +
    "monitoring system that collects and analyses data on the system's performance throughout its lifetime. " +
    "The deployer monitors the operation of the system on the basis of the instructions for use and, where " +
    "relevant, informs the provider (Art. 26(5)). The data below can serve either of them.",
  );
  paragraph(doc,
    "This report is not the post-market monitoring plan of Art. 72(3). The provider draws up that plan as part " +
    "of the technical documentation (Annex IV).",
  );

  sectionTitle(doc, "1. Monitoring System Overview");

  paragraph(doc,
    "Aulite is a proxy between the application and the AI provider. It records and screens the requests and " +
    "responses routed through it; it knows nothing of use that does not pass through it.",
  );

  keyValue(doc, "Monitoring Period", `${range.from} — ${lastDay(range)}`);
  keyValue(doc, "Total Interactions Monitored", overview.totalRequests);
  keyValue(doc, "Requests Flagged", overview.flaggedRequests);
  keyValue(doc, "Requests Blocked (Enforcing Mode)", overview.blockedRequests);
  if (overview.withheldAnswers > 0) keyValue(doc, "Answers Withheld (Enforcing Mode)", overview.withheldAnswers);
  keyValue(doc, "Average Risk Score", `${overview.avgRiskScore} / 10`);
  keyValue(doc, "Peak Risk Score", `${overview.maxRiskScore} / 10`);

  sectionTitle(doc, "2. Trends over the Period");
  paragraph(doc,
    "Number of requests and average risk score per interval. The score is Aulite's own, from 0 to 10. It says " +
    "how the content was rated, not how accurate or robust the AI system is.",
  );

  if (timeSeries.length > 0) {
    const tsRows = timeSeries.slice(-30).map((t) => [
      t.period,
      String(t.totalRequests),
      String(t.flaggedRequests),
      String(t.avgRiskScore),
    ]);
    table(doc, ["Period", "Requests", "Flagged", "Avg Risk"], tsRows, [160, 100, 100, 135]);

    if (timeSeries.length > 1) {
      const first = timeSeries[0].avgRiskScore;
      const last = timeSeries[timeSeries.length - 1].avgRiskScore;
      const change = last > first ? "higher" : last < first ? "lower" : "the same";
      doc.moveDown(0.3);
      keyValue(doc, "Average Risk Score, Last Interval against First", `${change} (${first} to ${last})`);
    }
  } else {
    paragraph(doc, "No monitoring data available for this period.");
  }

  sectionTitle(doc, "3. Detections by Category");
  paragraph(doc,
    "Categories of the rules that matched during the period, the most frequent first.",
  );
  paragraph(doc, DETECTION_NOTE);

  if (topCategories.length > 0) {
    const catRows = topCategories.map((c) => [
      c.category,
      String(c.count),
      String(c.avgScore),
      String(c.maxScore),
      c.articleRef ?? "—",
    ]);
    table(doc, ["Category", "Count", "Avg", "Max", "Related provision"], catRows, [155, 45, 40, 40, 215]);
  } else {
    paragraph(doc, "No detections during this period.");
  }
  remarks(doc, db, range);

  sectionTitle(doc, "4. Detections by Related Provision");
  paragraph(doc,
    "The same detections by the provision of the EU AI Act, the GDPR, EU anti-discrimination law or another " +
    `act that the matched rule relates to. ${REFERENCE_NOTE}`,
  );

  if (topArticles.length > 0) {
    const artRows = topArticles.map((a) => [
      a.articleRef,
      String(a.count),
      String(a.avgScore),
    ]);
    table(doc, ["Related provision", "Detections", "Avg Score"], artRows, [300, 100, 95]);
  } else {
    paragraph(doc, "No detections during this period.");
  }

  sectionTitle(doc, "5. AI Providers and Models");

  if (providers.length > 0) {
    const provRows = providers.map((p) => [
      p.provider,
      p.model ?? "—",
      String(p.count),
      String(p.avgRiskScore),
    ]);
    table(doc, ["Provider", "Model", "Requests", "Avg Risk"], provRows, [120, 160, 80, 135]);
  } else {
    paragraph(doc, "No provider data available.");
  }

  sectionTitle(doc, "6. Risk Distribution");
  paragraph(doc, "The levels are Aulite's own scale. They are not the risk categories of the EU AI Act.");

  const riskRows = Object.entries(overview.riskDistribution)
    .sort(([, a], [, b]) => b - a)
    .map(([level, count]) => {
      const pct = overview.totalRequests > 0
        ? Math.round((count / overview.totalRequests) * 100)
        : 0;
      return [level.toUpperCase(), String(count), `${pct}%`];
    });

  if (riskRows.length > 0) {
    table(doc, ["Risk Level", "Count", "Percentage"], riskRows, [160, 160, 175]);
  }

  sectionTitle(doc, "7. How the Data Was Collected");
  paragraph(doc, "  1. Requests and responses are recorded as they pass through the proxy");
  paragraph(doc, "  2. Their text is matched against the keyword rules of the active domains");
  paragraph(doc, "  3. Personal data is detected with patterns for identifiers used in the EU");
  paragraph(doc, "  4. If enabled, a language model rates requests the rules have flagged (LLM judge)");
  paragraph(doc, "  5. Every record is linked to the one before it by a SHA-256 hash chain");

  const packs = getContentPackUsage(db, range).map((p) =>
    p.name ? `${p.name} ${p.version ?? "(no version)"} — ${p.entries} entries` : `not recorded — ${p.entries} entries`,
  );
  keyValue(doc, "Rule Content", packs.length > 0 ? packs.join("; ") : "—");
  keyValue(doc, "Storage", "SQLite, kept by the operator of the proxy");
  keyValue(doc, "Chain Integrity", "Verifiable via /verify endpoint");

  sectionTitle(doc, "8. Corrective Actions and Recommendations");
  paragraph(doc, "[ACTION REQUIRED] Deployer:");
  paragraph(doc, "  1. Review the detections scored high or critical, and decide on corrective action");
  paragraph(doc, "  2. Pass on to the provider what is relevant for its monitoring (Art. 26(5))");
  paragraph(doc, "  3. If one of the events is a serious incident, immediately inform first the provider, then the importer");
  paragraph(doc, "     or distributor and the market surveillance authorities (Art. 26(5))");
  paragraph(doc, "  4. Update the fundamental rights impact assessment, where Art. 27 requires one and an element has changed");
  paragraph(doc, "  5. Check whether the assigned human oversight is sufficient (Art. 26(2))");
  paragraph(doc, "[ACTION REQUIRED] Provider:");
  paragraph(doc, "  1. Assess whether the data requires an update of the risk management system (Art. 9)");
  paragraph(doc, "  2. Report serious incidents to the market surveillance authorities (Art. 73)");

  footer(doc, `Generated by Aulite — EU AI Act Compliance Proxy | ${new Date().toISOString()}`);

  doc.end();
  return doc;
}
