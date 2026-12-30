import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { isPublisherSignature, signAsPublisher } from "../rules/content-pack.js";
import { TRUSTED_CONTENT_KEYS } from "../rules/trusted-keys.js";

/**
 * A subscriber certificate ties an organisation to the signing key of one
 * deployment. Aulite issues and signs it. The engine records it on every audit
 * entry, and a report is signed with the deployment key: whoever reads the
 * report can check that it comes from the deployment Aulite certified for
 * that organisation.
 *
 * The certificate alone proves nothing about a deployment and is not a
 * secret. It only counts together with the private key it names, which never
 * leaves the deployment.
 *
 * It unlocks nothing. Every feature works the same without one: the reports
 * then say that the evidence carries no subscriber certificate.
 */
export const CERTIFICATE_TYPE = "aulite-subscriber-certificate";

/**
 * Prefix of the signed bytes. A signature over a certificate can never be taken
 * for a signature over a content-pack manifest, or the other way round, even
 * though the same publisher key makes both.
 */
const SIGNING_CONTEXT = "aulite-subscriber-certificate-v1\n";

const MAX_CERTIFICATE_BYTES = 16 * 1024;

export interface SubscriberCertificate {
  type: typeof CERTIFICATE_TYPE;
  format: 1;
  /** Unique number of this certificate, e.g. "AUL-2027-0001". */
  serial: string;
  /** Legal name of the organisation. */
  subscriber: string;
  /** Company registration or VAT number, if the subscriber gave one. */
  subscriberId: string | null;
  plan: string;
  /** YYYY-MM-DD */
  issuedAt: string;
  /** Last day of validity, YYYY-MM-DD. */
  validUntil: string;
  /** Public key of the deployment this certificate is for: SPKI DER, base64. */
  deploymentKey: string;
}

/**
 * verified      — signed by a trusted Aulite key, issued for this deployment's key, within its validity period
 * expired       — as verified, but the validity period is over
 * not-yet-valid — as verified, but the validity period has not started
 * unbound       — signed by a trusted Aulite key, but issued for another deployment key (or there is none here)
 * untrusted     — well formed, but not signed by a trusted Aulite key
 * invalid       — the certificate file cannot be read as a certificate
 * none          — no certificate is installed
 */
export type CertificateStatus =
  | "verified" | "expired" | "not-yet-valid" | "unbound" | "untrusted" | "invalid" | "none";

/** The certificate file: the certificate as text, and the signature over that exact text. */
export interface CertificateFile {
  certificate: string;
  signature: string;
}

export interface CertificateInfo {
  status: CertificateStatus;
  /** The fields, whenever the text could be read. Only "verified" and "expired" make them trustworthy. */
  certificate: SubscriberCertificate | null;
  /** sha256 of the certificate text. */
  digest: string | null;
  /** The file as read, kept so that it can be stored with the evidence. */
  file: CertificateFile | null;
  problem: string | null;
}

export interface SubscriberStamp {
  serial: string;
  subscriber: string;
  /** sha256 of the certificate text; the full certificate is stored once under this digest. */
  digest: string;
  status: "verified" | "expired";
}

const SERIAL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLAN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,31}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
// Names are printed in reports and written to logs: no control characters, no line breaks.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const NONE: CertificateInfo = { status: "none", certificate: null, digest: null, file: null, problem: null };

function invalid(problem: string): CertificateInfo {
  return { status: "invalid", certificate: null, digest: null, file: null, problem };
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isName(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !CONTROL_CHARS.test(value);
}

function today(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** A public key in the form certificates carry it: SPKI DER, base64. */
export function deploymentKeyOf(key: KeyObject): string {
  const publicKey = key.type === "private" ? createPublicKey(key) : key;
  return (publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64");
}

/** sha256 of the SPKI DER, hex: a short name for a deployment key. */
export function deploymentKeyFingerprint(deploymentKey: string): string {
  return createHash("sha256").update(Buffer.from(deploymentKey, "base64")).digest("hex");
}

function readDeploymentKey(deploymentKey: string): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(deploymentKey, "base64"), format: "der", type: "spki" });
    // One spelling per key: the certificate must carry exactly what deploymentKeyOf() produces.
    return key.asymmetricKeyType === "ec" && deploymentKeyOf(key) === deploymentKey ? key : null;
  } catch {
    return null;
  }
}

/** Read the fields of a certificate. Returns the certificate, or a sentence saying what is wrong. */
export function parseCertificate(text: string): SubscriberCertificate | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return "the certificate is not valid JSON";
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "the certificate is not a JSON object";
  const c = raw as Record<string, unknown>;

  if (c.type !== CERTIFICATE_TYPE) return "this is not an Aulite subscriber certificate";
  if (c.format !== 1) return "the certificate format is not supported by this version";
  if (typeof c.serial !== "string" || !SERIAL.test(c.serial)) return "the certificate has no valid serial number";
  if (!isName(c.subscriber, 200)) return "the certificate has no valid subscriber name";
  if (c.subscriberId !== null && c.subscriberId !== undefined && !isName(c.subscriberId, 64)) {
    return "the subscriber identifier is not valid";
  }
  if (typeof c.plan !== "string" || !PLAN.test(c.plan)) return "the certificate has no valid plan";
  if (!isDate(c.issuedAt)) return "the issue date is not a valid date";
  if (!isDate(c.validUntil)) return "the end of validity is not a valid date";
  if (c.validUntil < c.issuedAt) return "the certificate ends before it starts";
  if (typeof c.deploymentKey !== "string" || c.deploymentKey.length > 1024 || !readDeploymentKey(c.deploymentKey)) {
    return "the certificate names no valid deployment key";
  }

  return {
    type: CERTIFICATE_TYPE,
    format: 1,
    serial: c.serial,
    subscriber: c.subscriber,
    subscriberId: (c.subscriberId as string | null | undefined) ?? null,
    plan: c.plan,
    issuedAt: c.issuedAt,
    validUntil: c.validUntil,
    deploymentKey: c.deploymentKey,
  };
}

function signedBytes(certificateText: string): Buffer {
  return Buffer.from(SIGNING_CONTEXT + certificateText, "utf8");
}

export interface CheckOptions {
  now?: Date;
  trustedKeys?: readonly string[];
  /**
   * Public key of the deployment doing the check ({@link deploymentKeyOf}).
   * A certificate issued for any other key is "unbound"; so is every
   * certificate when this is absent.
   */
  deploymentKey?: string | null;
}

/** Where `now` falls in the certificate's validity period. */
function periodStatus(certificate: SubscriberCertificate, now: Date): "verified" | "expired" | "not-yet-valid" {
  const day = today(now);
  if (day > certificate.validUntil) return "expired";
  if (day < certificate.issuedAt) return "not-yet-valid";
  return "verified";
}

function periodProblem(certificate: SubscriberCertificate, status: "verified" | "expired" | "not-yet-valid"): string | null {
  if (status === "expired") return `the certificate expired on ${certificate.validUntil}`;
  if (status === "not-yet-valid") return `the certificate is not valid before ${certificate.issuedAt}`;
  return null;
}

/** Check a certificate file's contents: fields, signature, validity period. Never throws. */
export function checkCertificate(file: unknown, options: CheckOptions = {}): CertificateInfo {
  const now = options.now ?? new Date();
  const trustedKeys = options.trustedKeys ?? TRUSTED_CONTENT_KEYS;

  if (typeof file !== "object" || file === null) return invalid("the certificate file is not a JSON object");
  const { certificate: text, signature } = file as Record<string, unknown>;
  if (typeof text !== "string" || typeof signature !== "string") {
    return invalid('the certificate file must contain "certificate" and "signature"');
  }
  if (text.length > MAX_CERTIFICATE_BYTES || signature.length > 1024) return invalid("the certificate file is too large");

  const parsed = parseCertificate(text);
  if (typeof parsed === "string") return invalid(parsed);

  const info = {
    certificate: parsed,
    digest: createHash("sha256").update(text, "utf8").digest("hex"),
    file: { certificate: text, signature },
  };

  const signed = isPublisherSignature(signedBytes(text), Buffer.from(signature, "base64"), trustedKeys);
  if (!signed) {
    return { ...info, status: "untrusted", problem: "the certificate is not signed by a trusted Aulite key" };
  }
  if (!options.deploymentKey || options.deploymentKey !== parsed.deploymentKey) {
    return {
      ...info,
      status: "unbound",
      problem: options.deploymentKey
        ? "the certificate was issued for another deployment key"
        : "this deployment has no signing key for the certificate to belong to",
    };
  }

  const status = periodStatus(parsed, now);
  return { ...info, status, problem: periodProblem(parsed, status) };
}

/**
 * The same certificate, judged at another moment. A certificate read at startup
 * can expire while the server keeps running; signature and fields do not change.
 */
export function certificateAt(info: CertificateInfo, now: Date): CertificateInfo {
  const dated = info.status === "verified" || info.status === "expired" || info.status === "not-yet-valid";
  if (!info.certificate || !dated) return info;
  const status = periodStatus(info.certificate, now);
  return { ...info, status, problem: periodProblem(info.certificate, status) };
}

/**
 * Read and check the certificate at `path`. Without a path there is no
 * certificate; a path that cannot be read is reported, not ignored.
 */
export function readCertificate(path: string | null | undefined, options: CheckOptions = {}): CertificateInfo {
  if (!path) return NONE;

  const full = resolve(path);
  let text: string;
  try {
    if (statSync(full).size > MAX_CERTIFICATE_BYTES * 2) return invalid("the certificate file is too large");
    text = readFileSync(full, "utf8");
  } catch {
    return invalid(`the certificate file cannot be read: ${full}`);
  }

  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return invalid("the certificate file is not valid JSON");
  }
  return checkCertificate(file, options);
}

export type CertificateFields = Omit<SubscriberCertificate, "type" | "format">;

/** Issue a certificate: validate the fields and sign them with a publisher key. */
export function issueCertificate(fields: CertificateFields, privateKeyPem: string): CertificateFile {
  const certificate: SubscriberCertificate = {
    type: CERTIFICATE_TYPE,
    format: 1,
    serial: fields.serial,
    subscriber: fields.subscriber,
    subscriberId: fields.subscriberId,
    plan: fields.plan,
    issuedAt: fields.issuedAt,
    validUntil: fields.validUntil,
    deploymentKey: fields.deploymentKey,
  };
  const text = JSON.stringify(certificate);

  const problem = parseCertificate(text);
  if (typeof problem === "string") throw new Error(`Cannot issue the certificate: ${problem}`);

  return { certificate: text, signature: signAsPublisher(signedBytes(text), privateKeyPem).toString("base64") };
}

/**
 * The record written into every audit entry, or null when the evidence has no
 * subscriber certificate. A certificate Aulite did not sign leaves no record:
 * the name in it is a claim, not an attestation.
 */
export function subscriberStamp(info: CertificateInfo): string | null {
  if (!info.certificate || !info.digest) return null;
  if (info.status !== "verified" && info.status !== "expired") return null;

  const stamp: SubscriberStamp = {
    serial: info.certificate.serial,
    subscriber: info.certificate.subscriber,
    digest: info.digest,
    status: info.status,
  };
  return JSON.stringify(stamp);
}

export function parseSubscriberStamp(stamp: string | null | undefined): SubscriberStamp | null {
  if (!stamp) return null;
  try {
    const s = JSON.parse(stamp) as Record<string, unknown>;
    if (
      typeof s.serial === "string" &&
      typeof s.subscriber === "string" &&
      typeof s.digest === "string" &&
      SHA256_HEX.test(s.digest) &&
      (s.status === "verified" || s.status === "expired")
    ) {
      return { serial: s.serial, subscriber: s.subscriber, digest: s.digest, status: s.status };
    }
  } catch {
    // fall through
  }
  return null;
}


// --- Report statements --------------------------------------------------------

/**
 * Prefix of the bytes a deployment key signs for a report. The same key signs
 * chain heads for the transparency log; neither signature can stand in for the
 * other.
 */
const STATEMENT_CONTEXT = "aulite-report-statement-v1\n";

export const STATEMENT_TYPE = "aulite-report-statement";

/**
 * How far anchors fix the audit chain of a report. Only an anchor made with
 * the deployment key, matching the chain, whose inclusion in the transparency
 * log was proven when the report was generated counts.
 *
 * covered — such an anchor covers the last entry of the report's period
 * partial — such anchors exist, and entries of the period were written after the latest
 * none    — there is no such anchor
 */
export interface AnchorCoverage {
  status: "none" | "partial" | "covered";
  /** Sequence of the last entry covered by a counted anchor; null if none. */
  anchoredThrough: number | null;
  /** Sequence of the last entry in the period of the report. */
  periodThrough: number;
  /** Counted anchors. */
  proven: number;
  /** Anchors made with the deployment key and recorded as published, with no proof to check. Not counted. */
  unproven: number;
  /** Anchors made with any other key. They match the chain; not counted. */
  otherKeys: number;
}

/** The headline figures of a report: what its overview and risk distribution print. */
export interface ReportFigures {
  totalRequests: number;
  flaggedRequests: number;
  blockedRequests: number;
  /** Not in statements made before 0.9, which withheld no answers. */
  withheldAnswers?: number;
  passedRequests: number;
  errorRequests: number;
  avgRiskScore: number;
  maxRiskScore: number;
  riskDistribution: Record<string, number>;
}

/**
 * What a deployment states about a report it generated. The signature covers
 * this statement and nothing else: a figure of the report is signed only if
 * it is repeated here.
 */
export interface ReportStatement {
  type: typeof STATEMENT_TYPE;
  format: 1;
  report: string;
  from: string;
  to: string;
  generatedAt: string;
  /** The audit chain as verified for this report. */
  chain: { valid: boolean; entries: number; headSequence: number; headHash: string };
  /** How far a public transparency log fixes the chain: see {@link AnchorCoverage}. */
  anchors: AnchorCoverage;
  /** Audit entries in the period of the report. */
  periodEntries: number;
  /** The figures of the period as the report prints them in sections 1 and 2. */
  figures: ReportFigures;
  /**
   * Each certificate the period's entries were recorded under and that was
   * verified for the report: its sha256, and how many entries were recorded
   * while it was valid and after it had expired.
   */
  certificates: Array<{ digest: string; entriesWhileValid: number; entriesAfterExpiry: number }>;
}

/** SHA-2 hash matched to the curve of an EC key. */
function hashFor(key: KeyObject): string {
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (curve === "secp521r1") return "sha512";
  if (curve === "secp384r1") return "sha384";
  return "sha256";
}

/** Sign a report statement with the deployment's private key. */
export function signReportStatement(statement: ReportStatement, privateKey: KeyObject): { statement: string; signature: string } {
  const text = JSON.stringify(statement);
  const signature = sign(hashFor(privateKey), Buffer.from(STATEMENT_CONTEXT + text, "utf8"), privateKey);
  return { statement: text, signature: signature.toString("base64") };
}

/** True if `signature` over the statement text was made by the deployment key. Never throws. */
export function verifyReportStatement(statementText: string, signature: string, deploymentKey: string): boolean {
  const key = readDeploymentKey(deploymentKey);
  if (!key) return false;
  try {
    return verify(hashFor(key), Buffer.from(STATEMENT_CONTEXT + statementText, "utf8"), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}
