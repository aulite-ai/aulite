import type Database from "better-sqlite3";
import { createDoc, header, sectionTitle, paragraph, keyValue, table, footer } from "./pdf.js";
import { getOverviewStats, getTopCategories, getTopArticleViolations, getTimeSeries, getProviderStats, getContentPackUsage, getContentUsage, getSubscriberUsage, type ContentUsage, lastDay, type DateRange } from "./stats.js";
import { DETECTION_NOTE, REFERENCE_NOTE, REGULATION, RETENTION } from "./legal.js";
import { remarks } from "./remarks.js";
import { listAnchors, verifyAnchorsAgainstChain } from "../logging/anchor.js";
import { verifyChain } from "../logging/audit-log.js";
import {
  STATEMENT_TYPE, deploymentKeyFingerprint, type AnchorCoverage, type CheckOptions, type ReportStatement,
} from "../attestation/certificate.js";

const CONTENT_LABELS: Record<string, string> = {
  full: "in full",
  redacted: "with recognised personal data removed",
  none: "without the text",
};

/** "120 entries in full (30 of them erased since), 4 entries without the text" */
function contentUsageText(usage: ContentUsage[]): string {
  const counts = new Map<string, { entries: number; erased: number }>();
  for (const { mode, entries, erased } of usage) {
    const key = mode ?? "full";
    const sum = counts.get(key) ?? { entries: 0, erased: 0 };
    counts.set(key, { entries: sum.entries + entries, erased: sum.erased + erased });
  }
  if (counts.size === 0) return "no entries";
  return [...counts]
    .map(([mode, { entries, erased }]) =>
      `${entries} entries ${CONTENT_LABELS[mode] ?? mode}${erased > 0 ? ` (text of ${erased} erased since)` : ""}`)
    .join(", ");
}

/** What a report needs to say whose evidence it is, and to have the deployment sign for it. */
export interface ReportAttestation extends CheckOptions {
  /** Signs the report statement with the deployment's private key. Absent: the report is not signed. */
  signStatement?: (statement: ReportStatement) => { statement: string; signature: string };
}

const DATE_LIKE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z?)?$/;

const MAX_PROBLEMS_SHOWN = 5;

/** A line of diagnostics made safe to print: no control characters, bounded length. */
function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").slice(0, 200);
}

/** base64 in lines, for printing: line breaks and spaces in base64 carry no meaning. */
function inGroups(base64: string): string {
  return (base64.match(/.{1,76}/g) ?? []).join("\n");
}

/**
 * Generate an EU AI Act Art. 12 Compliance Audit Report.
 * Provides evidence of continuous monitoring and record-keeping.
 */
export function generateAuditReport(
  db: Database.Database,
  range: DateRange,
  attestation: ReportAttestation = {},
): PDFKit.PDFDocument {
  const overview = getOverviewStats(db, range);
  const topCategories = getTopCategories(db, range, 15);
  const topArticles = getTopArticleViolations(db, range, 15);
  const timeSeries = getTimeSeries(db, range);
  const providers = getProviderStats(db, range);

  const doc = createDoc();

  header(
    doc,
    "EU AI Act Compliance Audit Report",
    `Regulation (EU) 2024/1689 — Art. 12 Record-Keeping | Period: ${range.from} to ${lastDay(range)}`,
  );

  paragraph(doc,
    `Art. 12 of the EU AI Act (${REGULATION}) requires high-risk AI systems to allow for the automatic ` +
    "recording of events over their lifetime. This report summarises the log that Aulite keeps of the AI " +
    "interactions routed through it. The entries are stored in a tamper-evident, hash-chained audit trail " +
    "(SHA-256).",
  );

  sectionTitle(doc, "1. Monitoring Overview");

  keyValue(doc, "Report Period", `${range.from} — ${lastDay(range)}`);
  keyValue(doc, "Total Requests Monitored", overview.totalRequests);
  keyValue(doc, "Requests Flagged", overview.flaggedRequests);
  keyValue(doc, "Requests Blocked (Enforcing Mode)", overview.blockedRequests);
  if (overview.withheldAnswers > 0) keyValue(doc, "Answers Withheld (Enforcing Mode)", overview.withheldAnswers);
  keyValue(doc, "Clean Requests", overview.passedRequests);
  keyValue(doc, "Average Risk Score", `${overview.avgRiskScore} / 10`);
  keyValue(doc, "Maximum Risk Score", `${overview.maxRiskScore} / 10`);
  doc.moveDown(0.5);

  const mitigationRate = overview.totalRequests > 0
    ? Math.round((overview.flaggedRequests / overview.totalRequests) * 100)
    : 0;
  keyValue(doc, "Detection Rate", `${mitigationRate}% of requests flagged for review`);

  sectionTitle(doc, "2. Risk Distribution");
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
    table(doc, ["Risk Level", "Count", "Percentage"], riskRows, [160, 160, 160]);
  } else {
    paragraph(doc, "No requests recorded in this period.");
  }

  sectionTitle(doc, "3. Detections by Category");
  paragraph(doc, DETECTION_NOTE);

  if (topCategories.length > 0) {
    const catRows = topCategories.map((c) => [
      c.category,
      String(c.count),
      String(c.avgScore),
      c.articleRef ?? "—",
    ]);
    table(doc, ["Category", "Detections", "Avg Score", "Related provision"], catRows, [155, 60, 55, 225]);
  } else {
    paragraph(doc, "No detections in this period.");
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
    table(doc, ["Related provision", "Detections", "Avg Score"], artRows, [280, 110, 105]);
  } else {
    paragraph(doc, "No detections in this period.");
  }

  sectionTitle(doc, "5. Monitoring Activity Timeline");

  if (timeSeries.length > 0) {
    const tsRows = timeSeries.slice(-30).map((t) => [
      t.period,
      String(t.totalRequests),
      String(t.flaggedRequests),
      String(t.avgRiskScore),
    ]);
    table(doc, ["Period", "Total", "Flagged", "Avg Score"], tsRows, [160, 100, 100, 135]);
  } else {
    paragraph(doc, "No activity recorded.");
  }

  sectionTitle(doc, "6. AI Provider & Model Usage");

  if (providers.length > 0) {
    const provRows = providers.map((p) => [
      p.provider,
      p.model ?? "—",
      String(p.count),
      String(p.avgRiskScore),
    ]);
    table(doc, ["Provider", "Model", "Requests", "Avg Score"], provRows, [120, 160, 80, 135]);
  } else {
    paragraph(doc, "No provider data recorded.");
  }

  sectionTitle(doc, "7. Audit Trail Integrity");
  paragraph(doc,
    "All audit entries are stored with SHA-256 hash chain verification. Each entry contains " +
    "the hash of the previous entry, creating a tamper-evident chain of custody. The integrity " +
    "of the complete audit trail can be verified at any time via the /verify endpoint.",
  );
  // Checked for this report, not assumed: every entry hash is recomputed, and
  // the chain is compared with every anchor of it. Evidence counts as intact
  // only if both hold: a chain rewritten from end to end still recomputes.
  const chain = verifyChain(db);
  const anchorCheck = verifyAnchorsAgainstChain(db, { deploymentKey: attestation.deploymentKey });
  const intact = chain.valid && anchorCheck.valid;
  keyValue(
    doc,
    "Chain check for this report",
    chain.valid
      ? `VALID — ${chain.entriesChecked} entries recomputed`
      : `BROKEN at entry ${chain.brokenAt} — the audit trail was altered or is damaged`,
  );
  keyValue(doc, "Hash Algorithm", "SHA-256");
  keyValue(doc, "Storage Format", "SQLite, kept by the operator of the proxy");
  keyValue(doc, "Text recorded in this period", contentUsageText(getContentUsage(db, range)));
  keyValue(doc, "Statutory Retention", RETENTION);

  sectionTitle(doc, "8. External Transparency-Log Anchoring");

  const anchors = listAnchors(db).filter((a) => a.status === "anchored");
  if (anchors.length > 0) {
    const latest = anchors[anchors.length - 1];
    paragraph(doc,
      "The audit chain head is periodically anchored to the Sigstore Rekor public transparency log, " +
      "operated by the Linux Foundation. Once published, a Rekor entry is immutable and cannot be " +
      "removed, providing independent third-party evidence that the chain was not rewritten after the " +
      "fact. Anchors are verifiable by any party against public infrastructure, without trusting the " +
      "system operator or Aulite.",
    );
    keyValue(doc, "Transparency Log", "Sigstore Rekor (rekor.sigstore.dev)");
    keyValue(doc, "Anchors Published", anchors.length);
    keyValue(doc, "Latest Anchor — Chain Sequence", latest.anchoredSequence);
    keyValue(doc, "Latest Anchor — Rekor Log Index", latest.rekorLogIndex ?? "—");
    if (latest.rekorLogIndex != null) {
      keyValue(doc, "Independent Verification", `https://search.sigstore.dev/?logIndex=${latest.rekorLogIndex}`);
    }
    const incOk = anchorCheck.inclusionChecked > 0 && anchorCheck.inclusionValid === anchorCheck.inclusionChecked;
    const incLabel = anchorCheck.inclusionChecked === 0
      ? "Pending (anchors created before offline-proof support)"
      : `${incOk ? "Verified" : "FAILED"} (${anchorCheck.inclusionValid}/${anchorCheck.inclusionChecked} offline)`;
    keyValue(doc, "Offline Inclusion Proof", incLabel);
  } else {
    paragraph(doc,
      "External transparency-log anchoring (Sigstore Rekor) is supported but not enabled for this " +
      "deployment. When enabled, chain-head snapshots are published to a public append-only log, " +
      "adding independent tamper-evidence verifiable without trusting the operator.",
    );
  }

  if (anchorCheck.anchorsChecked + anchorCheck.checkpointsChecked > 0) {
    const unpublished = anchorCheck.checkpointsChecked > 0
      ? ` and ${anchorCheck.checkpointsChecked} unpublished checkpoint(s)`
      : "";
    keyValue(
      doc,
      "Anchors against the chain",
      anchorCheck.valid
        ? `CONSISTENT — ${anchorCheck.anchorsChecked} anchor(s)${unpublished} checked`
        : `FAILED — ${anchorCheck.problems.length} problem(s)`,
    );
    if (anchorCheck.valid && attestation.deploymentKey) {
      // An anchor row vouches for itself with the key stored beside it. Only
      // those made with this deployment's key are the deployment's own word.
      const through = anchorCheck.provenThrough !== null ? `, through entry ${anchorCheck.provenThrough}` : "";
      const unproven = anchorCheck.unproven > 0 ? `; ${anchorCheck.unproven} without a proof, not counted` : "";
      const others = anchorCheck.otherKeys > 0 ? `; ${anchorCheck.otherKeys} made with another key, not counted` : "";
      keyValue(
        doc,
        "Made with this deployment's key",
        `${anchorCheck.proven} proven in the log${through}${unproven}${others}`,
      );
    }
  }
  if (!anchorCheck.valid) {
    paragraph(doc,
      "The audit chain does not match what was anchored. Entries were changed, removed or rewritten " +
      "after an anchor was made, or the anchor records themselves were altered:",
    );
    for (const problem of anchorCheck.problems.slice(0, MAX_PROBLEMS_SHOWN)) {
      paragraph(doc, `— ${printable(problem)}`);
    }
    if (anchorCheck.problems.length > MAX_PROBLEMS_SHOWN) {
      paragraph(doc, `— and ${anchorCheck.problems.length - MAX_PROBLEMS_SHOWN} more.`);
    }
  }

  sectionTitle(doc, "9. Rule Content Provenance");
  paragraph(doc,
    "Each audit entry records which rule content evaluated it. The record is part of the entry's " +
    "hash, so it cannot be altered without breaking the chain. Integrity is checked when the proxy " +
    "starts: the rule files are compared with the pack manifest, and the manifest signature is " +
    "verified against the publisher keys built into Aulite. The digest shown is computed over the " +
    "rule files that were actually loaded.",
  );

  const packUsage = getContentPackUsage(db, range);
  if (packUsage.length > 0) {
    const integrity: Record<string, string> = {
      verified: "Signed by Aulite, intact",
      untrusted: "Intact, not signed by Aulite",
      modified: "Differs from its manifest",
      unsigned: "No manifest",
    };
    const packRows = packUsage.map((p) => [
      p.name ?? "Not recorded",
      p.version ?? "—",
      p.status ? integrity[p.status] ?? p.status : "Entries predate content records",
      p.digest ? `${p.digest.slice(0, 16)}…` : "—",
      String(p.entries),
    ]);
    table(doc, ["Pack", "Version", "Integrity", "Content SHA-256", "Entries"], packRows, [115, 75, 150, 105, 50]);
  } else {
    paragraph(doc, "No audit entries in this period.");
  }

  sectionTitle(doc, "10. Evidence Holder");
  paragraph(doc,
    "A subscriber certificate ties an organisation to the signing key of one deployment. Aulite issues " +
    "and signs it. Each audit entry records the certificate it was written under, as part of the " +
    "entry's hash, and the certificate is stored with the audit log. For this report the stored " +
    "certificate was checked again: against the publisher keys built into Aulite, against the key of " +
    "the deployment that generated the report, and against the dates of the entries. Evidence without " +
    "a certificate is complete evidence; it does not carry Aulite's statement of whose it is.",
  );

  const holders = getSubscriberUsage(db, range, attestation);
  const attested = intact ? holders.filter((h) => h.certificate && h.file && h.stamp) : [];

  if (holders.length > 0) {
    const holderRows = holders.map((h) => [
      attested.includes(h) && h.certificate
        ? h.certificate.subscriber
        : h.stamp ? `${h.stamp.subscriber} (not verified)` : "No subscriber certificate",
      h.stamp?.serial ?? "—",
      h.stamp ? (h.stamp.status === "verified" ? "Valid" : "Expired") : "—",
      attested.includes(h)
        ? (h.stamp?.status === "expired" ? "Verified, expired" : "Verified")
        : h.stamp ? "Not verified" : "—",
      String(h.entries),
    ]);
    table(doc, ["Subscriber", "Certificate", "When recorded", "Checked for this report", "Entries"], holderRows, [160, 95, 75, 115, 50]);

    if (!intact && holders.some((h) => h.stamp)) {
      paragraph(doc,
        `The audit trail does not verify (section ${chain.valid ? "8" : "7"}), so nothing recorded in it is ` +
        "attested. The names above are claims.",
      );
    }
    for (const h of holders) {
      if (h.stamp && h.problem) {
        paragraph(doc, `Certificate ${h.stamp.serial} could not be verified: ${h.problem}. The name it carries is a claim, not an attestation.`);
      } else if (!h.stamp && h.problem) {
        paragraph(doc, `${h.entries} entries: ${h.problem}.`);
      }
    }

    // base64 material for checking the report elsewhere. It goes on a page of
    // its own, so that no block is cut in two by a page break and a footer.
    const material: Array<[label: string, base64: string]> = [];

    const shown = new Set<string>();
    for (const h of attested) {
      if (!h.certificate || !h.file || !h.stamp || shown.has(h.stamp.digest)) continue;
      shown.add(h.stamp.digest);
      doc.moveDown(0.5);
      keyValue(doc, "Subscriber", h.certificate.subscriber);
      if (h.certificate.subscriberId) keyValue(doc, "Identifier", h.certificate.subscriberId);
      keyValue(doc, "Certificate", `${h.certificate.serial} (${h.certificate.plan})`);
      keyValue(doc, "Valid", `${h.certificate.issuedAt} to ${h.certificate.validUntil}`);
      keyValue(doc, "Certificate SHA-256", h.stamp.digest);
      keyValue(doc, "Deployment key SHA-256", deploymentKeyFingerprint(h.certificate.deploymentKey));
      material.push(
        [`Certificate ${h.certificate.serial} (base64 of its UTF-8 text)`, Buffer.from(h.file.certificate, "utf8").toString("base64")],
        [`Aulite's signature on certificate ${h.certificate.serial} (ECDSA P-384 with SHA-384, base64)`, h.file.signature],
      );
    }

    // The certificate can be copied; the deployment's private key cannot. The
    // deployment signs what it states about this report, so that the report is
    // tied to the key the certificate names.
    const head = db.prepare("SELECT sequence, entry_hash FROM audit_entries ORDER BY sequence DESC LIMIT 1").get() as
      | { sequence: number; entry_hash: string }
      | undefined;
    const datedPeriod = DATE_LIKE.test(range.from) && DATE_LIKE.test(range.to);

    // Per certificate: entries recorded while it was valid, and after it had expired.
    const certified = new Map<string, { digest: string; entriesWhileValid: number; entriesAfterExpiry: number }>();
    for (const h of attested) {
      if (!h.stamp) continue;
      const count = certified.get(h.stamp.digest) ?? { digest: h.stamp.digest, entriesWhileValid: 0, entriesAfterExpiry: 0 };
      if (h.stamp.status === "verified") count.entriesWhileValid += h.entries;
      else count.entriesAfterExpiry += h.entries;
      certified.set(h.stamp.digest, count);
    }
    // How far the transparency log fixes what this report is generated from.
    const periodLast = db.prepare(
      "SELECT MAX(sequence) as last FROM audit_entries WHERE timestamp >= @from AND timestamp <= @to",
    ).get({ from: range.from, to: range.to }) as { last: number | null };
    const periodThrough = periodLast.last ?? 0;
    const anchoredThrough = anchorCheck.provenThrough;
    const coverage: AnchorCoverage = {
      status: anchoredThrough === null ? "none" : anchoredThrough >= periodThrough ? "covered" : "partial",
      anchoredThrough,
      periodThrough,
      proven: anchorCheck.proven,
      unproven: anchorCheck.unproven,
      otherKeys: anchorCheck.otherKeys,
    };

    if (shown.size > 0 && attestation.signStatement && head && datedPeriod) {
      const signed = attestation.signStatement({
        type: STATEMENT_TYPE,
        format: 1,
        report: "art12-audit",
        from: range.from,
        to: range.to,
        generatedAt: new Date().toISOString(),
        chain: { valid: chain.valid, entries: chain.entriesChecked, headSequence: head.sequence, headHash: head.entry_hash },
        anchors: coverage,
        periodEntries: holders.reduce((sum, h) => sum + h.entries, 0),
        figures: overview,
        certificates: [...certified.values()].sort((a, b) => a.digest.localeCompare(b.digest)),
      });
      doc.moveDown(0.5);
      paragraph(doc,
        "This report carries a statement of the deployment, signed with the deployment key named in the " +
        "certificate: only the deployment Aulite certified for this organisation can have produced it. It " +
        "states the period, the head of the audit chain this report was generated from, the result of " +
        "the chain and anchor checks, and the figures of sections 1 and 2. Certificate, statement and " +
        "both signatures are printed in the appendix.",
      );
      paragraph(doc,
        "The signature covers that statement, not this document. A figure printed in this report and " +
        "not repeated in the statement is not signed; it can be recomputed from the audit log the " +
        "statement points at.",
      );
      if (coverage.status === "none") {
        paragraph(doc,
          "No anchor made with this deployment's key and proven in a transparency log fixes this chain, " +
          "and the statement says so. Without one, whoever can write to the audit database can rewrite " +
          "the chain and leave no trace.",
        );
      } else if (coverage.status === "partial") {
        paragraph(doc,
          `The latest anchor proven in the transparency log covers the chain through entry ${anchoredThrough}. ` +
          `The period of this report runs through entry ${periodThrough}: the entries after the anchor are ` +
          "not yet fixed by the log, and the statement says so.",
        );
      }
      material.push(
        ["Statement of the deployment (base64 of its UTF-8 text)", Buffer.from(signed.statement, "utf8").toString("base64")],
        ["Deployment signature on the statement (ECDSA, base64)", signed.signature],
      );
    } else if (shown.size > 0) {
      paragraph(doc,
        "This report carries no statement signed by the deployment. The certificate above is genuine, " +
        "but nothing in this document proves that the report comes from the deployment it was issued for.",
      );
    }
    if (material.length > 0) {
      doc.addPage();
      sectionTitle(doc, "Appendix — Verification Data");
      paragraph(doc,
        "Everything needed to check section 10 without access to this deployment. Line breaks and spaces " +
        "inside a block carry no meaning. The procedure is described in the Aulite documentation " +
        "(Subscriber Certificate).",
      );
      for (const [label, base64] of material) {
        paragraph(doc, `${label}:\n${inGroups(base64)}`);
      }
    }
  } else {
    paragraph(doc, "No audit entries in this period.");
  }

  footer(doc, `Generated by Aulite — EU AI Act Compliance Proxy | ${new Date().toISOString()}`);

  doc.end();
  return doc;
}
