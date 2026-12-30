import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  CERTIFICATE_TYPE, STATEMENT_TYPE, checkCertificate, certificateAt, deploymentKeyFingerprint, deploymentKeyOf,
  issueCertificate, parseCertificate, parseSubscriberStamp, readCertificate, signReportStatement, subscriberStamp,
  verifyReportStatement, type CertificateFields, type CertificateFile, type ReportStatement,
} from "../src/attestation/certificate.js";
import { generateContentKeyPair, isPublisherSignature, signAsPublisher } from "../src/rules/content-pack.js";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { hashAuditEntry } from "../src/utils/hash.js";
import { Anchorer, type SigningKey } from "../src/logging/anchor.js";
import { getOverviewStats, getSubscriberUsage } from "../src/reporting/stats.js";
import { generateAuditReport } from "../src/reporting/audit-report.js";
import { createServer } from "../src/proxy/server.js";
import type { AuliteConfig } from "../src/config/types.js";

const publisher = generateContentKeyPair();
const stranger = generateContentKeyPair();
const trustedKeys = [publisher.publicKeyPem];
const during = new Date("2027-06-01T12:00:00Z");

/** The signing key of the deployment the certificates below are issued for, and of another one. */
const deployment = generateKeyPairSync("ec", { namedCurve: "P-256" });
const elsewhere = generateKeyPairSync("ec", { namedCurve: "P-256" });
const deploymentKey = deploymentKeyOf(deployment.publicKey);
const options = { trustedKeys, now: during, deploymentKey };

const fields: CertificateFields = {
  serial: "AUL-2027-0001",
  subscriber: "Müller & Söhne GmbH",
  subscriberId: "HRB 123456",
  plan: "team",
  issuedAt: "2027-01-10",
  validUntil: "2028-01-09",
  deploymentKey,
};

const issued = (overrides: Partial<CertificateFields> = {}, key = publisher.privateKeyPem): CertificateFile =>
  issueCertificate({ ...fields, ...overrides }, key);

/** A certificate file whose text is exactly `text`, signed properly by the publisher. */
function signedText(text: string): CertificateFile {
  const bytes = Buffer.from(`aulite-subscriber-certificate-v1\n${text}`, "utf8");
  return { certificate: text, signature: signAsPublisher(bytes, publisher.privateKeyPem).toString("base64") };
}

describe("Subscriber certificate", () => {
  it("is verified when Aulite signed it and it is within its validity period", () => {
    const file = issued();
    const info = checkCertificate(file, options);

    expect(info.status).toBe("verified");
    expect(info.problem).toBeNull();
    expect(info.certificate).toEqual({ type: CERTIFICATE_TYPE, format: 1, ...fields });
    expect(info.digest).toBe(createHash("sha256").update(file.certificate, "utf8").digest("hex"));
    expect(info.file).toEqual(file);
  });

  it("is valid through its last day and expired from the next", () => {
    const file = issued();
    expect(checkCertificate(file, { ...options, now: new Date("2028-01-09T23:59:59Z") }).status).toBe("verified");

    const after = checkCertificate(file, { ...options, now: new Date("2028-01-10T00:00:00Z") });
    expect(after.status).toBe("expired");
    expect(after.problem).toContain("2028-01-09");
    expect(after.certificate?.subscriber).toBe(fields.subscriber);
  });

  it("is not accepted before its first day", () => {
    const file = issued();
    const before = checkCertificate(file, { ...options, now: new Date("2027-01-09T23:59:59Z") });
    expect(before.status).toBe("not-yet-valid");
    expect(before.problem).toContain("2027-01-10");
    expect(subscriberStamp(before)).toBeNull();

    expect(checkCertificate(file, { ...options, now: new Date("2027-01-10T00:00:00Z") }).status).toBe("verified");
    expect(certificateAt(before, during).status).toBe("verified");
    expect(certificateAt(checkCertificate(file, options), new Date("2026-01-01T00:00:00Z")).status).toBe("not-yet-valid");
  });

  it("counts only on the deployment whose key it names", () => {
    const file = issued();

    const otherDeployment = checkCertificate(file, { ...options, deploymentKey: deploymentKeyOf(elsewhere.publicKey) });
    expect(otherDeployment.status).toBe("unbound");
    expect(otherDeployment.problem).toBe("the certificate was issued for another deployment key");
    expect(subscriberStamp(otherDeployment)).toBeNull();

    for (const none of [undefined, null, ""]) {
      const noKey = checkCertificate(file, { trustedKeys, now: during, deploymentKey: none });
      expect(noKey.status).toBe("unbound");
      expect(subscriberStamp(noKey)).toBeNull();
    }

    // A private key gives the same public form as its public half.
    expect(deploymentKeyOf(deployment.privateKey)).toBe(deploymentKey);
    expect(deploymentKeyFingerprint(deploymentKey)).toMatch(/^[0-9a-f]{64}$/);
    // Time does not turn an unbound certificate into an accepted one.
    expect(certificateAt(otherDeployment, during).status).toBe("unbound");
  });

  it("follows the calendar when it is judged again later", () => {
    const info = checkCertificate(issued(), options);
    expect(certificateAt(info, new Date("2029-01-01T00:00:00Z")).status).toBe("expired");
    expect(certificateAt(certificateAt(info, new Date("2029-01-01T00:00:00Z")), during).status).toBe("verified");

    const untrusted = checkCertificate(issued({}, stranger.privateKeyPem), options);
    expect(certificateAt(untrusted, during).status).toBe("untrusted");
  });

  it("is not accepted when someone else signed it", () => {
    const info = checkCertificate(issued({}, stranger.privateKeyPem), options);
    expect(info.status).toBe("untrusted");
    expect(subscriberStamp(info)).toBeNull();
  });

  it("is not accepted when the text or the signature was changed", () => {
    const file = issued();

    const renamed = { ...file, certificate: file.certificate.replace("Müller & Söhne GmbH", "Other AG") };
    expect(parseCertificate(renamed.certificate)).toMatchObject({ subscriber: "Other AG" });
    expect(checkCertificate(renamed, options).status).toBe("untrusted");

    const extended = { ...file, certificate: file.certificate.replace("2028-01-09", "2099-01-09") };
    expect(checkCertificate(extended, options).status).toBe("untrusted");

    const signature = Buffer.from(file.signature, "base64");
    signature[0] ^= 0xff;
    expect(checkCertificate({ ...file, signature: signature.toString("base64") }, options).status).toBe("untrusted");
    expect(checkCertificate({ ...file, signature: "" }, options).status).toBe("untrusted");
    expect(checkCertificate({ ...file, signature: "not base64 !!" }, options).status).toBe("untrusted");
  });

  it("keeps certificate signatures and manifest signatures apart", () => {
    const file = issued();
    const text = Buffer.from(file.certificate, "utf8");

    // A certificate signature does not sign the bare text, which is how manifests are signed.
    expect(isPublisherSignature(text, Buffer.from(file.signature, "base64"), trustedKeys)).toBe(false);

    // A signature made the way manifests are signed does not make a certificate.
    const asManifest = signAsPublisher(text, publisher.privateKeyPem).toString("base64");
    expect(checkCertificate({ certificate: file.certificate, signature: asManifest }, options).status).toBe("untrusted");
  });

  it.each([
    ["not JSON", "{type:"],
    ["an array", "[]"],
    ["another kind of document", JSON.stringify({ schema: 1, name: "aulite-community", version: "2026.12.0", files: {} })],
    ["an unknown format", JSON.stringify({ type: CERTIFICATE_TYPE, format: 2, ...fields })],
    ["no serial", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, serial: undefined })],
    ["a serial with spaces", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, serial: "AUL 1" })],
    ["an empty subscriber", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, subscriber: "   " })],
    ["a subscriber with a line break", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, subscriber: "ACME\nSigned by Aulite" })],
    ["a subscriber with a control character", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, subscriber: "ACME\u0000" })],
    ["a subscriber that is not text", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, subscriber: { name: "ACME" } })],
    ["a subscriber name of 201 characters", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, subscriber: "A".repeat(201) })],
    ["an identifier that is not text", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, subscriberId: 42 })],
    ["no plan", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, plan: "" })],
    ["a date that does not exist", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, validUntil: "2028-02-30" })],
    ["a date in another notation", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, issuedAt: "10.01.2027" })],
    ["an end before the start", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, validUntil: "2026-12-31" })],
    ["no deployment key", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, deploymentKey: undefined })],
    ["a deployment key that is not a key", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, deploymentKey: "bm90IGEga2V5" })],
    ["a deployment key in another spelling", JSON.stringify({ type: CERTIFICATE_TYPE, format: 1, ...fields, deploymentKey: ` ${deploymentKey}` })],
    ["an RSA deployment key", JSON.stringify({
      type: CERTIFICATE_TYPE, format: 1, ...fields,
      deploymentKey: (generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64"),
    })],
  ])("is invalid with %s, even when properly signed", (_name, text) => {
    expect(typeof parseCertificate(text)).toBe("string");

    const info = checkCertificate(signedText(text), options);
    expect(info.status).toBe("invalid");
    expect(info.certificate).toBeNull();
    expect(subscriberStamp(info)).toBeNull();
  });

  it.each([
    ["nothing", null],
    ["a string", "certificate"],
    ["a file without a signature", { certificate: "{}" }],
    ["a file whose certificate is an object", { certificate: { type: CERTIFICATE_TYPE }, signature: "x" }],
    ["an oversized certificate", { certificate: "x".repeat(20_000), signature: "x" }],
  ])("is invalid when the file holds %s", (_name, file) => {
    expect(checkCertificate(file, options).status).toBe("invalid");
  });

  it("accepts a certificate without an identifier", () => {
    const info = checkCertificate(issued({ subscriberId: null }), options);
    expect(info.status).toBe("verified");
    expect(info.certificate?.subscriberId).toBeNull();
  });

  it("refuses to issue a certificate with bad fields or a key of the wrong kind", () => {
    expect(() => issued({ validUntil: "2026-01-01" })).toThrow(/ends before it starts/);
    expect(() => issued({ subscriber: "ACME\nGmbH" })).toThrow(/subscriber name/);
    expect(() => issued({ serial: "" })).toThrow(/serial/);
    expect(() => issued({ deploymentKey: "" })).toThrow(/deployment key/);
    expect(() => issued({}, "not a key")).toThrow();
  });

  describe("read from a file", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aulite-cert-")); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it("is absent when no path is configured", () => {
      expect(readCertificate(undefined, options)).toMatchObject({ status: "none", certificate: null, problem: null });
      expect(readCertificate(null, options).status).toBe("none");
      expect(readCertificate("", options).status).toBe("none");
    });

    it("reports a configured file that cannot be read instead of ignoring it", () => {
      const missing = readCertificate(join(dir, "missing.json"), options);
      expect(missing.status).toBe("invalid");
      expect(missing.problem).toContain("cannot be read");

      writeFileSync(join(dir, "broken.json"), "{ not json");
      expect(readCertificate(join(dir, "broken.json"), options).status).toBe("invalid");

      writeFileSync(join(dir, "huge.json"), "x".repeat(100_000));
      expect(readCertificate(join(dir, "huge.json"), options)).toMatchObject({ status: "invalid", problem: "the certificate file is too large" });

      expect(readCertificate(dir, options).status).toBe("invalid");
    });

    it("reads a certificate as issued", () => {
      const path = join(dir, "aulite-certificate.json");
      writeFileSync(path, `${JSON.stringify(issued(), null, 2)}\n`);
      expect(readCertificate(path, options)).toMatchObject({ status: "verified", certificate: { serial: fields.serial } });
      // With the keys built into Aulite, a certificate from a test key is not accepted.
      expect(readCertificate(path, { deploymentKey }).status).toBe("untrusted");
    });
  });

  it("stamps audit entries only when the signature is Aulite's", () => {
    const info = checkCertificate(issued(), options);
    const stamp = subscriberStamp(info);
    expect(parseSubscriberStamp(stamp)).toEqual({
      serial: fields.serial, subscriber: fields.subscriber, digest: info.digest, status: "verified",
    });
    expect(parseSubscriberStamp(subscriberStamp(certificateAt(info, new Date("2030-01-01T00:00:00Z"))))?.status).toBe("expired");

    expect(subscriberStamp(readCertificate(undefined))).toBeNull();
    expect(parseSubscriberStamp(null)).toBeNull();
    expect(parseSubscriberStamp("garbage")).toBeNull();
    expect(parseSubscriberStamp(JSON.stringify({ serial: "S", subscriber: "X", digest: "short", status: "verified" }))).toBeNull();
    expect(parseSubscriberStamp(JSON.stringify({ serial: "S", subscriber: "X", digest: "a".repeat(64), status: "untrusted" }))).toBeNull();
  });
});

describe("Report statement", () => {
  const statement: ReportStatement = {
    type: STATEMENT_TYPE, format: 1, report: "art12-audit", from: "2027-01-01", to: "2027-06-30",
    generatedAt: "2027-07-01T08:00:00.000Z",
    chain: { valid: true, entries: 1200, headSequence: 1200, headHash: "a".repeat(64) },
    anchors: { status: "covered", anchoredThrough: 1200, periodThrough: 1200, proven: 12, unproven: 0, otherKeys: 0 },
    periodEntries: 800,
    figures: {
      totalRequests: 800, flaggedRequests: 40, blockedRequests: 3, passedRequests: 760, errorRequests: 0,
      avgRiskScore: 0.4, maxRiskScore: 9, riskDistribution: { none: 760, high: 40 },
    },
    certificates: [{ digest: "b".repeat(64), entriesWhileValid: 800, entriesAfterExpiry: 0 }],
  };

  it("is signed by the deployment key and by no other", () => {
    const signed = signReportStatement(statement, deployment.privateKey);
    expect(JSON.parse(signed.statement)).toEqual(statement);
    expect(verifyReportStatement(signed.statement, signed.signature, deploymentKey)).toBe(true);

    expect(verifyReportStatement(signed.statement, signed.signature, deploymentKeyOf(elsewhere.publicKey))).toBe(false);
    expect(verifyReportStatement(signed.statement.replace("800", "900"), signed.signature, deploymentKey)).toBe(false);
    expect(verifyReportStatement(signed.statement, "", deploymentKey)).toBe(false);
    expect(verifyReportStatement(signed.statement, signed.signature, "not a key")).toBe(false);
  });

  it("works with a P-384 deployment key", () => {
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" });
    const signed = signReportStatement(statement, p384.privateKey);
    expect(verifyReportStatement(signed.statement, signed.signature, deploymentKeyOf(p384.publicKey))).toBe(true);
  });

  it("is not a signature over the bare text, which is how chain heads are signed", async () => {
    const { verify } = await import("node:crypto");
    const signed = signReportStatement(statement, deployment.privateKey);
    expect(verify("sha256", Buffer.from(signed.statement, "utf8"), deployment.publicKey, Buffer.from(signed.signature, "base64"))).toBe(false);
  });
});

describe("Subscriber certificate in the audit log", () => {
  let db: Database.Database;
  let auditLog: AuditLog;
  const entry = { requestBody: "req", responseBody: "res", provider: "openai", model: "gpt-4" };
  const range = { from: "2000-01-01", to: "2100-01-01" };

  // Entries are written with the real clock, so this certificate covers the real present.
  const current = { issuedAt: "2020-01-01", validUntil: "2099-12-31" };
  const today = { trustedKeys, deploymentKey };
  const info = checkCertificate(issued(current), today);
  const stamp = subscriberStamp(info) as string;

  beforeEach(() => {
    db = initDatabase(":memory:");
    auditLog = new AuditLog(db);
  });
  afterEach(() => { db.close(); });

  const stored = () => (db.prepare("SELECT subscriber FROM audit_entries ORDER BY sequence").all() as { subscriber: string | null }[])
    .map((r) => r.subscriber);

  it("records the certificate on each entry and keeps the chain valid", () => {
    auditLog.append(entry);
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);
    auditLog.append({ ...entry, subscriber: null });

    expect(stored()).toEqual([null, stamp, null]);
    expect(auditLog.verify()).toEqual({ valid: true, entriesChecked: 3 });
  });

  it("asks for the stamp at every entry, so an expiry shows from the day it happens", () => {
    let now = during;
    auditLog.setSubscriber(() => subscriberStamp(certificateAt(info, now)));
    auditLog.append(entry);
    now = new Date("2100-06-01T00:00:00Z");
    auditLog.append(entry);

    expect(stored().map((s) => parseSubscriberStamp(s)?.status)).toEqual(["verified", "expired"]);
    expect(auditLog.verify().valid).toBe(true);
  });

  it("judges the certificate at the entry's own timestamp", () => {
    const seen: Date[] = [];
    auditLog.setSubscriber((at) => { seen.push(at); return null; });
    auditLog.append(entry);
    const row = db.prepare("SELECT timestamp FROM audit_entries").get() as { timestamp: string };
    expect(seen).toHaveLength(1);
    expect(seen[0].toISOString()).toBe(row.timestamp);
  });

  it("rejects a subscriber record on an entry written before records existed", () => {
    // An entry exactly as 0.5 wrote it: no hash version, hash over the older set of fields.
    const legacy = {
      id: "00000000-0000-4000-8000-000000000009", sequence: 1, timestamp: "2026-12-29T10:00:00.000Z", prevHash: "0",
      requestBody: "req", responseBody: null, provider: "openai", model: "gpt-4",
      riskScore: 0, riskLevel: "none", actionTaken: "pass", checksJson: "[]",
    };
    db.prepare(`INSERT INTO audit_entries (id, sequence, timestamp, prev_hash, entry_hash, request_body, response_body,
        provider, model, risk_score, risk_level, action_taken, checks_json)
      VALUES (@id, @sequence, @timestamp, @prevHash, @entryHash, @requestBody, @responseBody,
        @provider, @model, @riskScore, @riskLevel, @actionTaken, @checksJson)`).run({ ...legacy, entryHash: hashAuditEntry(legacy) });
    expect(new AuditLog(db).verify()).toEqual({ valid: true, entriesChecked: 1 });

    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    db.prepare("UPDATE audit_entries SET subscriber = ? WHERE sequence = 1").run(stamp);

    expect(new AuditLog(db).verify()).toMatchObject({ valid: false, brokenAt: 1 });
    // And the report data does not read a record from such an entry at all.
    expect(getSubscriberUsage(db, range, options)).toEqual([
      expect.objectContaining({ stamp: null, certificate: null, entries: 1 }),
    ]);
  });

  it("detects a subscriber record that was rewritten, removed or added", () => {
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);
    auditLog.setSubscriber(null);
    auditLog.append(entry);

    const forged = JSON.stringify({ ...JSON.parse(stamp), subscriber: "Other AG" });
    db.prepare("UPDATE audit_entries SET subscriber = ? WHERE sequence = 1").run(forged);
    expect(auditLog.verify()).toMatchObject({ valid: false, brokenAt: 1 });

    db.prepare("UPDATE audit_entries SET subscriber = NULL WHERE sequence = 1").run();
    expect(auditLog.verify()).toMatchObject({ valid: false, brokenAt: 1 });

    db.prepare("UPDATE audit_entries SET subscriber = ? WHERE sequence = 1").run(stamp);
    expect(auditLog.verify().valid).toBe(true);
    db.prepare("UPDATE audit_entries SET subscriber = ? WHERE sequence = 2").run(stamp);
    expect(auditLog.verify()).toMatchObject({ valid: false, brokenAt: 2 });
  });

  it("reports whose evidence a period is, from the stored certificate", () => {
    auditLog.append(entry);
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile); // stored once
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);
    auditLog.append(entry);

    expect(db.prepare("SELECT COUNT(*) AS n FROM subscriber_certificates").get()).toEqual({ n: 1 });

    const usage = getSubscriberUsage(db, range, today);
    expect(usage).toHaveLength(2);
    expect(usage.find((u) => u.stamp === null)).toMatchObject({ entries: 1, certificate: null, problem: null });
    expect(usage.find((u) => u.stamp !== null)).toMatchObject({
      entries: 2,
      problem: null,
      certificate: { subscriber: fields.subscriber, serial: fields.serial, validUntil: current.validUntil },
      file: info.file,
    });
  });

  it("still attests entries recorded under a certificate that has since expired", () => {
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);

    const later = getSubscriberUsage(db, range, { ...today, now: new Date("2101-01-01T00:00:00Z") });
    expect(later[0]).toMatchObject({ problem: null, certificate: { subscriber: fields.subscriber } });
  });

  it("does not take a recorded name on trust", () => {
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);

    // The certificate is not with the log.
    expect(getSubscriberUsage(db, range, today)[0]).toMatchObject({
      certificate: null, file: null, problem: "the certificate is not stored with the audit log",
    });

    // The certificate is there, but Aulite's keys did not sign it.
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    expect(getSubscriberUsage(db, range, { deploymentKey })[0]).toMatchObject({
      certificate: null, problem: "the certificate is not signed by a trusted Aulite key",
    });
    expect(getSubscriberUsage(db, range, today)[0].certificate).not.toBeNull();

    // The certificate is genuine, but this deployment does not hold the key it names.
    expect(getSubscriberUsage(db, range, { trustedKeys, deploymentKey: deploymentKeyOf(elsewhere.publicKey) })[0]).toMatchObject({
      certificate: null, file: null, problem: "the certificate was issued for another deployment key",
    });
    expect(getSubscriberUsage(db, range, { trustedKeys })[0].certificate).toBeNull();

    // The stored certificate was swapped for another genuine one.
    const other = checkCertificate(issued({ ...current, serial: "AUL-2027-0002", subscriber: "Other AG" }), today);
    db.prepare("UPDATE subscriber_certificates SET certificate = ?, signature = ?").run(other.file?.certificate, other.file?.signature);
    expect(getSubscriberUsage(db, range, today)[0]).toMatchObject({
      certificate: null, problem: "the stored certificate is not the one these entries name",
    });
  });

  it("does not attest a name written into the log by hand", () => {
    // A stamp that names a genuine certificate's digest but another organisation.
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(JSON.stringify({ ...JSON.parse(stamp), subscriber: "Other AG" }));
    auditLog.append(entry);
    auditLog.setSubscriber("not a stamp");
    auditLog.append(entry);

    const usage = getSubscriberUsage(db, range, today);
    expect(usage.find((u) => u.stamp?.subscriber === "Other AG")).toMatchObject({
      certificate: null, problem: "the stored certificate is not the one these entries name",
    });
    expect(usage.find((u) => u.stamp === null)).toMatchObject({
      certificate: null, problem: "the subscriber record of these entries cannot be read",
    });
  });

  it("does not attest entries recorded as written after expiry that are dated before it", () => {
    // The engine never writes this: "expired" on an entry dated inside the period.
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(JSON.stringify({ ...JSON.parse(stamp), status: "expired" }));
    auditLog.append(entry);

    const usage = getSubscriberUsage(db, range, today);
    expect(usage[0].certificate).toBeNull();
    expect(usage[0].problem).toContain("dated before its end");
  });

  it("does not attest entries dated outside the certificate's period", () => {
    // A genuine certificate for 2027, recorded as valid on entries written today.
    const narrow = checkCertificate(issued(), options);
    auditLog.rememberCertificate(narrow.digest as string, narrow.file as CertificateFile);
    auditLog.setSubscriber(subscriberStamp(narrow));
    auditLog.append(entry);

    expect(getSubscriberUsage(db, range, today)[0]).toMatchObject({
      certificate: null, problem: "entries are dated outside the certificate's validity period",
    });
  });

  async function render(pdf: PDFKit.PDFDocument): Promise<Buffer> {
    const chunks: Buffer[] = [];
    pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
    await new Promise((done) => pdf.on("end", done));
    return Buffer.concat(chunks);
  }

  function signer(key: KeyObject = deployment.privateKey) {
    const statements: ReportStatement[] = [];
    return {
      statements,
      signStatement: (statement: ReportStatement) => {
        statements.push(statement);
        return signReportStatement(statement, key);
      },
    };
  }

  it("has the deployment sign what the Art. 12 report states", async () => {
    auditLog.append(entry);
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);
    auditLog.append(entry);

    const { statements, signStatement } = signer();
    const pdf = await render(generateAuditReport(db, range, { ...today, signStatement }));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");

    const head = auditLog.getChainHead();
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({
      type: STATEMENT_TYPE, format: 1, report: "art12-audit", from: range.from, to: range.to,
      chain: { valid: true, entries: 3, headSequence: head.sequence, headHash: head.hash },
      // Nothing outside the deployment fixes this chain, and the statement says so.
      anchors: { status: "none", anchoredThrough: null, periodThrough: 3, proven: 0, unproven: 0, otherKeys: 0 },
      periodEntries: 3,
      certificates: [{ digest: info.digest, entriesWhileValid: 2, entriesAfterExpiry: 0 }],
    });
  });

  it("signs the figures the report prints, so that they can be compared", async () => {
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(stamp);
    auditLog.append({ ...entry, model: null, responseBody: null, riskScore: 8, riskLevel: "high", actionTaken: "block" });
    auditLog.append({ ...entry, riskScore: 0, riskLevel: "none", actionTaken: "pass" });

    const { statements, signStatement } = signer();
    await render(generateAuditReport(db, range, { ...today, signStatement }));

    const figures = getOverviewStats(db, range);
    expect(figures).toMatchObject({ totalRequests: 2, flaggedRequests: 1, blockedRequests: 1, maxRiskScore: 8 });
    expect(statements[0].figures).toEqual(figures);
  });

  /** A transparency log that accepts every entry. */
  const logAccepts = (async (_url: string | URL, init?: RequestInit) => ({
    ok: true,
    status: 201,
    json: async () => ({ uuid1: { logIndex: 7, integratedTime: 1700000000, body: Buffer.from(String(init?.body), "utf-8").toString("base64") } }),
    text: async () => "",
  })) as unknown as typeof fetch;
  const signingKey: SigningKey = {
    privateKey: deployment.privateKey,
    publicKey: deployment.publicKey,
    publicKeyPem: deployment.publicKey.export({ type: "spki", format: "pem" }) as string,
  };

  it("does not count an anchor it cannot prove to be in the log", async () => {
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);
    auditLog.append(entry);
    await new Anchorer(db, auditLog, signingKey, { fetchImpl: logAccepts }).anchorNow();

    const { statements, signStatement } = signer();
    await render(generateAuditReport(db, range, { ...today, signStatement }));
    expect(statements).toHaveLength(1);
    // The row says it was published. Without an inclusion proof that is a claim.
    expect(statements[0].anchors).toEqual({
      status: "none", anchoredThrough: null, periodThrough: 2, proven: 0, unproven: 1, otherKeys: 0,
    });
  });

  it("does not present an anchor made with another key as the deployment's own", async () => {
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);
    const foreignKey: SigningKey = {
      privateKey: elsewhere.privateKey,
      publicKey: elsewhere.publicKey,
      publicKeyPem: elsewhere.publicKey.export({ type: "spki", format: "pem" }) as string,
    };
    await new Anchorer(db, auditLog, foreignKey, { fetchImpl: logAccepts }).anchorNow();

    const { statements, signStatement } = signer();
    await render(generateAuditReport(db, range, { ...today, signStatement }));
    expect(statements[0].anchors).toEqual({
      status: "none", anchoredThrough: null, periodThrough: 1, proven: 0, unproven: 0, otherKeys: 1,
    });
  });

  it("states how many entries were recorded after the certificate had expired", async () => {
    const lapsed = checkCertificate(issued({ issuedAt: "2020-01-01", validUntil: "2020-12-31" }), today);
    expect(lapsed.status).toBe("expired");
    auditLog.rememberCertificate(lapsed.digest as string, lapsed.file as CertificateFile);
    auditLog.setSubscriber(subscriberStamp(lapsed));
    auditLog.append(entry);

    const { statements, signStatement } = signer();
    await render(generateAuditReport(db, range, { ...today, signStatement }));
    expect(statements[0].certificates).toEqual([{ digest: lapsed.digest, entriesWhileValid: 0, entriesAfterExpiry: 1 }]);
  });

  it.each([
    ["no entry was recorded under a certificate", (log: AuditLog) => { log.append(entry); }],
    ["the certificate belongs to another deployment", (log: AuditLog) => {
      const foreign = checkCertificate(issued({ ...current, deploymentKey: deploymentKeyOf(elsewhere.publicKey) }), { trustedKeys, deploymentKey: deploymentKeyOf(elsewhere.publicKey) });
      log.rememberCertificate(foreign.digest as string, foreign.file as CertificateFile);
      log.setSubscriber(subscriberStamp(foreign));
      log.append(entry);
    }],
    ["the audit chain is broken", (log: AuditLog) => {
      log.rememberCertificate(info.digest as string, info.file as CertificateFile);
      log.setSubscriber(stamp);
      log.append(entry);
      log.append(entry);
      db.prepare("UPDATE audit_entries SET request_body = 'rewritten' WHERE sequence = 1").run();
    }],
    ["the chain verifies but no longer matches an anchor of it", async (log: AuditLog) => {
      log.rememberCertificate(info.digest as string, info.file as CertificateFile);
      log.setSubscriber(stamp);
      log.append(entry);
      log.append(entry);
      await new Anchorer(db, log, signingKey, { fetchImpl: logAccepts }).anchorNow();
      // What a chain rewritten from end to end looks like: every hash recomputes,
      // and the anchor speaks of an entry that is no longer there.
      db.prepare("UPDATE anchors SET anchored_sequence = 1").run();
      expect(log.verify().valid).toBe(true);
    }],
  ])("does not ask for a signature when %s", async (_name, arrange) => {
    await arrange(auditLog);
    const { statements, signStatement } = signer();
    const pdf = await render(generateAuditReport(db, range, { ...today, signStatement }));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(statements).toHaveLength(0);
  });

  it("does not sign a period that is not a date", async () => {
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);

    const { statements, signStatement } = signer();
    await render(generateAuditReport(db, { from: "0", to: 'z"; anything' }, { ...today, signStatement }));
    expect(statements).toHaveLength(0);
  });

  it("generates the report without a signer", async () => {
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);
    expect((await render(generateAuditReport(db, range, today))).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await render(generateAuditReport(db, range))).subarray(0, 5).toString()).toBe("%PDF-");
  });
});

describe("Subscriber certificate in the proxy", () => {
  let dir: string;
  let db: Database.Database;
  let auditLog: AuditLog;

  /** Put the deployment's private key where the config says it is. */
  function installKey(key: KeyObject = deployment.privateKey): void {
    writeFileSync(join(dir, "deployment-key.pem"), key.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  }

  function config(certificate?: string): AuliteConfig {
    return {
      server: { port: 3000, host: "0.0.0.0" },
      provider: { default: "openai", openai: { baseUrl: "http://localhost:9999", apiKey: "test-key" } },
      analysis: {
        mode: "advisory",
        domains: ["hr"],
        llmJudge: { enabled: false, model: "model", sampleRate: 0 },
        thresholds: { warn: 4, block: 7 },
      },
      subscriber: certificate ? { certificate } : undefined,
      anchor: { enabled: false, intervalMinutes: 60, rekorUrl: "http://rekor.invalid", keyPath: join(dir, "deployment-key.pem") },
      logging: { database: ":memory:", retentionDays: 365 },
    };
  }

  /** One request that fails upstream: it still leaves an audit entry. */
  async function oneRequest(app: ReturnType<typeof createServer>): Promise<void> {
    await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hello" }] }),
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aulite-cert-"));
    db = initDatabase(":memory:");
    auditLog = new AuditLog(db);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const recorded = () => db.prepare("SELECT subscriber FROM audit_entries").get() as { subscriber: string | null };

  it("records evidence without a certificate when none is installed", async () => {
    installKey();
    const app = createServer(config(), auditLog, "0.0.0", { trustedKeys });
    expect((await (await app.request("/health")).json()).subscriberCertificate).toBe("none");

    await oneRequest(app);
    expect(recorded().subscriber).toBeNull();
  });

  const present = { issuedAt: "2020-01-01", validUntil: "2099-12-31" };
  const usageNow = () => getSubscriberUsage(db, { from: "2000-01-01", to: "2100-01-01" }, { trustedKeys, deploymentKey });

  it("records a verified certificate on every entry and keeps it with the log", async () => {
    installKey();
    const path = join(dir, "aulite-certificate.json");
    writeFileSync(path, JSON.stringify(issued(present)));
    const app = createServer(config(path), auditLog, "0.0.0", { trustedKeys });

    const health = await (await app.request("/health")).json();
    expect(health.subscriberCertificate).toBe("verified");
    expect(JSON.stringify(health)).not.toContain("Müller");

    await oneRequest(app);
    expect(parseSubscriberStamp(recorded().subscriber)).toMatchObject({ serial: fields.serial, status: "verified" });
    expect(usageNow()[0].certificate?.subscriber).toBe(fields.subscriber);
    expect(auditLog.verify().valid).toBe(true);

    const report = await app.request("/api/reports/audit?from=2000-01-01&to=2100-01-01");
    expect(report.status).toBe(200);
    expect(report.headers.get("content-type")).toBe("application/pdf");
  });

  it("records an expired certificate as expired and does not stop working", async () => {
    installKey();
    const path = join(dir, "aulite-certificate.json");
    writeFileSync(path, JSON.stringify(issued({ issuedAt: "2020-01-01", validUntil: "2020-12-31" })));
    const app = createServer(config(path), auditLog, "0.0.0", { trustedKeys });

    expect((await (await app.request("/health")).json()).subscriberCertificate).toBe("expired");
    await oneRequest(app);
    expect(parseSubscriberStamp(recorded().subscriber)?.status).toBe("expired");
  });

  it.each([
    ["signed by someone else", () => JSON.stringify(issued(present, stranger.privateKeyPem)), () => installKey(), "untrusted"],
    ["unreadable", () => "{ not json", () => installKey(), "invalid"],
    ["not valid yet", () => JSON.stringify(issued({ issuedAt: "2098-01-01", validUntil: "2099-12-31" })), () => installKey(), "not-yet-valid"],
    ["copied from another deployment", () => JSON.stringify(issued(present)), () => installKey(elsewhere.privateKey), "unbound"],
    ["installed where there is no deployment key", () => JSON.stringify(issued(present)), () => undefined, "unbound"],
  ])("leaves no subscriber record for a certificate that is %s", async (_name, content, arrangeKey, status) => {
    arrangeKey();
    const path = join(dir, "aulite-certificate.json");
    writeFileSync(path, content());
    const app = createServer(config(path), auditLog, "0.0.0", { trustedKeys });

    expect((await (await app.request("/health")).json()).subscriberCertificate).toBe(status);
    await oneRequest(app);
    expect(recorded().subscriber).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM subscriber_certificates").get()).toEqual({ n: 0 });

    const report = await app.request("/api/reports/audit?from=2000-01-01&to=2100-01-01");
    expect(report.status).toBe(200);
  });

  it("does not create a deployment key as a side effect", async () => {
    const path = join(dir, "aulite-certificate.json");
    writeFileSync(path, JSON.stringify(issued(present)));
    createServer(config(path), auditLog, "0.0.0", { trustedKeys });
    createServer(config(), auditLog, "0.0.0", { trustedKeys });
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(dir, "deployment-key.pem"))).toBe(false);
  });

  it("ignores a report period that is not a date", async () => {
    const app = createServer(config(), auditLog, "0.0.0", { trustedKeys });
    const report = await app.request(`/api/reports/audit?from=${encodeURIComponent('2027"; filename="x')}&to=never`);
    expect(report.status).toBe(200);
    expect(report.headers.get("content-disposition")).toMatch(/^attachment; filename="aulite-audit-report-\d{4}-\d{2}-\d{2}\.pdf"$/);
  });
});
