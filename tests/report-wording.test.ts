import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { AuditLog } from "../src/logging/audit-log.js";
import { initDatabase } from "../src/logging/schema.js";
import { createServer } from "../src/proxy/server.js";
import type { AuliteConfig } from "../src/config/types.js";
import { createDoc, sectionTitle, table } from "../src/reporting/pdf.js";
import { pdfText } from "./helpers/pdf-text.js";

const LONG_REFERENCE =
  "Dir. (EU) 2023/2225 Art. 18(3); AI Act Annex III 5(b); GDPR Art. 5(1)(c) — Social networks are not a permitted " +
  "source for assessing the creditworthiness of consumers";

const config: AuliteConfig = {
  server: { port: 3000, host: "0.0.0.0" },
  provider: { default: "anthropic" },
  analysis: {
    mode: "enforcing",
    domains: ["finance"],
    llmJudge: { enabled: false, model: "claude-sonnet-4-6", sampleRate: 0 },
    thresholds: { warn: 4, block: 7 },
  },
  logging: { database: ":memory:", retentionDays: 365 },
};

const reports: Record<string, string> = {};
let db: Database.Database;

beforeAll(async () => {
  db = initDatabase(":memory:");
  const auditLog = new AuditLog(db);
  auditLog.append({
    requestBody: "{}",
    responseBody: null,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    riskScore: 7,
    riskLevel: "high",
    actionTaken: "block",
    checksJson: JSON.stringify([
      { check: "keywords", riskScore: 7, riskLevel: "high", details: "[social_media_credit] Matched pattern", articleRef: LONG_REFERENCE },
    ]),
    domains: ["finance"],
  });
  const app = createServer(config, auditLog, db);
  for (const type of ["audit", "fria", "incidents", "monitoring"]) {
    const res = await app.request(`/api/reports/${type}`);
    expect(res.status).toBe(200);
    reports[type] = pdfText(Buffer.from(await res.arrayBuffer()));
  }
});

afterAll(() => db.close());

describe("What the reports state about the law", () => {
  it.each(["audit", "fria", "monitoring"])("%s: a detection is not called a violation, and the difference is explained", (type) => {
    expect(reports[type]).toContain("It is not a finding that a law was breached");
    expect(reports[type]).not.toMatch(/violat/i);
  });

  it("the FRIA draft says who has to make the assessment, and when the obligation applies", () => {
    expect(reports.fria).toContain("Not every deployer of a high-risk AI system does");
    expect(reports.fria).toContain("bodies governed by public law");
    expect(reports.fria).toContain("point 5(b)");
    expect(reports.fria).toContain("point 5(c)");
    expect(reports.fria).toContain("2 December 2027");
    expect(reports.fria).toContain("This document is not that template");
  });

  it("the FRIA draft does not present screening as human oversight", () => {
    expect(reports.fria).toContain("Aulite does not replace human oversight");
  });

  it("the incident report does not pass for a final official form", () => {
    expect(reports.incidents).toContain("No final template was known");
  });

  it("no report has the deployer report to the authority first", () => {
    for (const text of Object.values(reports)) expect(text).not.toContain("Deployers must report serious incidents");
    expect(reports.monitoring).toContain("immediately inform first the provider");
  });

  it("the monitoring report names the rule content that was used, not a fixed number of rules", () => {
    expect(reports.monitoring).not.toContain("143");
    expect(reports.monitoring).toContain("Rule Content");
    expect(reports.monitoring).toContain("not the post-market monitoring plan of Art. 72(3)");
  });

  it.each(["audit", "fria", "monitoring"])("%s: a long reference is printed in full", (type) => {
    // The columns of a table row are written cell by cell, so the lines of one cell stay together.
    expect(reports[type]).toContain("Social networks are not a permitted source for assessing the creditworthiness of consumers");
  });
});

describe("Report layout", () => {
  it("prints the figures of every category", () => {
    for (const type of ["audit", "fria", "monitoring"]) expect(reports[type]).not.toContain("undefined");
    expect(reports.audit).toContain("social_media_credit 1 7 Dir. (EU) 2023/2225 Art. 18(3)");
  });

  it("keeps text out of the footer", () => {
    const doc = createDoc();
    const footerStart = 780;
    expect(doc.page.height - doc.page.margins.bottom).toBeLessThan(footerStart);
    doc.end();
  });

  it("does not leave a section title at the foot of a page", () => {
    const doc = createDoc();
    doc.y = 740;
    sectionTitle(doc, "Title");
    expect(doc.bufferedPageRange().count).toBe(2);
    doc.end();
  });

  it("start a row below the longest cell of the row before", () => {
    const doc = createDoc();
    const start = doc.y;
    table(doc, ["A", "B"], [[LONG_REFERENCE, "1"], ["next", "2"]], [200, 100]);
    doc.fontSize(9);
    const longCell = doc.heightOfString(LONG_REFERENCE, { width: 194 });
    expect(longCell).toBeGreaterThan(30);
    expect(doc.y).toBeGreaterThan(start + 18 + longCell + 18);
    doc.end();
  });

  it("continue on the next page and leave room for the footer", () => {
    const doc = createDoc();
    table(doc, ["A", "B"], Array.from({ length: 120 }, (_, i) => [`row ${i}`, LONG_REFERENCE]), [200, 200]);
    expect(doc.bufferedPageRange().count).toBeGreaterThan(5);
    expect(doc.y).toBeLessThan(780);
    doc.end();
  });
});
