import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  CERTIFICATE_TYPE, checkCertificate, certificateAt, issueCertificate, parseCertificate, parseSubscriberStamp,
  readCertificate, subscriberStamp, type CertificateFields, type CertificateFile,
} from "../src/attestation/certificate.js";
import { generateContentKeyPair, isPublisherSignature, signAsPublisher } from "../src/rules/content-pack.js";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { getSubscriberUsage } from "../src/reporting/stats.js";
import { generateAuditReport } from "../src/reporting/audit-report.js";
import { createServer } from "../src/proxy/server.js";
import type { AuliteConfig } from "../src/config/types.js";

const publisher = generateContentKeyPair();
const stranger = generateContentKeyPair();
const trustedKeys = [publisher.publicKeyPem];
const during = new Date("2027-06-01T12:00:00Z");
const options = { trustedKeys, now: during };

const fields: CertificateFields = {
  serial: "AUL-2027-0001",
  subscriber: "Müller & Söhne GmbH",
  subscriberId: "HRB 123456",
  plan: "team",
  issuedAt: "2027-01-10",
  validUntil: "2028-01-09",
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
    expect(checkCertificate(file, { trustedKeys, now: new Date("2028-01-09T23:59:59Z") }).status).toBe("verified");

    const after = checkCertificate(file, { trustedKeys, now: new Date("2028-01-10T00:00:00Z") });
    expect(after.status).toBe("expired");
    expect(after.problem).toContain("2028-01-09");
    expect(after.certificate?.subscriber).toBe(fields.subscriber);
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
      expect(readCertificate(path).status).toBe("untrusted");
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

describe("Subscriber certificate in the audit log", () => {
  let db: Database.Database;
  let auditLog: AuditLog;
  const entry = { requestBody: "req", responseBody: "res", provider: "openai", model: "gpt-4" };
  const range = { from: "2000-01-01", to: "2100-01-01" };

  const info = checkCertificate(issued(), options);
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
    now = new Date("2028-06-01T00:00:00Z");
    auditLog.append(entry);

    expect(stored().map((s) => parseSubscriberStamp(s)?.status)).toEqual(["verified", "expired"]);
    expect(auditLog.verify().valid).toBe(true);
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

    const usage = getSubscriberUsage(db, range, options);
    expect(usage).toHaveLength(2);
    expect(usage.find((u) => u.stamp === null)).toMatchObject({ entries: 1, certificate: null, problem: null });
    expect(usage.find((u) => u.stamp !== null)).toMatchObject({
      entries: 2,
      problem: null,
      certificate: { subscriber: fields.subscriber, serial: fields.serial, validUntil: fields.validUntil },
      file: info.file,
    });
  });

  it("still attests entries recorded under a certificate that has since expired", () => {
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);

    const later = getSubscriberUsage(db, range, { trustedKeys, now: new Date("2031-01-01T00:00:00Z") });
    expect(later[0]).toMatchObject({ problem: null, certificate: { subscriber: fields.subscriber } });
  });

  it("does not take a recorded name on trust", () => {
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);

    // The certificate is not with the log.
    expect(getSubscriberUsage(db, range, options)[0]).toMatchObject({
      certificate: null, file: null, problem: "the certificate is not stored with the audit log",
    });

    // The certificate is there, but Aulite's keys did not sign it.
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    expect(getSubscriberUsage(db, range, { now: during })[0]).toMatchObject({
      certificate: null, problem: "the certificate is not signed by a trusted Aulite key",
    });
    expect(getSubscriberUsage(db, range, options)[0].certificate).not.toBeNull();

    // The stored certificate was swapped for another genuine one.
    const other = checkCertificate(issued({ serial: "AUL-2027-0002", subscriber: "Other AG" }), options);
    db.prepare("UPDATE subscriber_certificates SET certificate = ?, signature = ?").run(other.file?.certificate, other.file?.signature);
    expect(getSubscriberUsage(db, range, options)[0]).toMatchObject({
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

    const usage = getSubscriberUsage(db, range, options);
    expect(usage.find((u) => u.stamp?.subscriber === "Other AG")).toMatchObject({
      certificate: null, problem: "the stored certificate is not the one these entries name",
    });
    expect(usage.find((u) => u.stamp === null)).toMatchObject({
      certificate: null, problem: "the subscriber record of these entries cannot be read",
    });
  });

  it("puts the holder into the Art. 12 report without failing on any of these cases", async () => {
    auditLog.append(entry);
    auditLog.rememberCertificate(info.digest as string, info.file as CertificateFile);
    auditLog.setSubscriber(stamp);
    auditLog.append(entry);
    auditLog.setSubscriber(JSON.stringify({ ...JSON.parse(stamp), digest: "f".repeat(64) }));
    auditLog.append(entry);

    const pdf = generateAuditReport(db, range, options);
    const chunks: Buffer[] = [];
    pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
    await new Promise((done) => pdf.on("end", done));
    expect(Buffer.concat(chunks).subarray(0, 5).toString()).toBe("%PDF-");
  });
});

describe("Subscriber certificate in the proxy", () => {
  let dir: string;
  let db: Database.Database;
  let auditLog: AuditLog;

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
    const app = createServer(config(), auditLog, "0.0.0", options);
    expect((await (await app.request("/health")).json()).subscriberCertificate).toBe("none");

    await oneRequest(app);
    expect(recorded().subscriber).toBeNull();
  });

  it("records a verified certificate on every entry and keeps it with the log", async () => {
    const path = join(dir, "aulite-certificate.json");
    writeFileSync(path, JSON.stringify(issued()));
    const app = createServer(config(path), auditLog, "0.0.0", options);

    const health = await (await app.request("/health")).json();
    expect(health.subscriberCertificate).toBe("verified");
    expect(JSON.stringify(health)).not.toContain("Müller");

    await oneRequest(app);
    expect(parseSubscriberStamp(recorded().subscriber)).toMatchObject({ serial: fields.serial, status: "verified" });
    expect(getSubscriberUsage(db, { from: "2000-01-01", to: "2100-01-01" }, options)[0].certificate?.subscriber).toBe(fields.subscriber);
    expect(auditLog.verify().valid).toBe(true);
  });

  it("records an expired certificate as expired and does not stop working", async () => {
    const path = join(dir, "aulite-certificate.json");
    writeFileSync(path, JSON.stringify(issued({ issuedAt: "2020-01-01", validUntil: "2020-12-31" })));
    const app = createServer(config(path), auditLog, "0.0.0", { trustedKeys });

    expect((await (await app.request("/health")).json()).subscriberCertificate).toBe("expired");
    await oneRequest(app);
    expect(parseSubscriberStamp(recorded().subscriber)?.status).toBe("expired");
  });

  it.each([
    ["signed by someone else", () => JSON.stringify(issued({}, stranger.privateKeyPem)), "untrusted"],
    ["unreadable", () => "{ not json", "invalid"],
  ])("leaves no subscriber record for a certificate that is %s", async (_name, content, status) => {
    const path = join(dir, "aulite-certificate.json");
    writeFileSync(path, content());
    const app = createServer(config(path), auditLog, "0.0.0", options);

    expect((await (await app.request("/health")).json()).subscriberCertificate).toBe(status);
    await oneRequest(app);
    expect(recorded().subscriber).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM subscriber_certificates").get()).toEqual({ n: 0 });
  });
});
