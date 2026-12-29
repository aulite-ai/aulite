import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { Anchorer, verifyAnchorsAgainstChain, type SigningKey } from "../src/logging/anchor.js";
import { extractPublicKeyFromBody } from "../src/logging/rekor.js";
import {
  checkCertificate, issueCertificate, signReportStatement, subscriberStamp, type CertificateFile, type ReportStatement,
} from "../src/attestation/certificate.js";
import { generateContentKeyPair } from "../src/rules/content-pack.js";
import { generateAuditReport } from "../src/reporting/audit-report.js";

// The Merkle proof itself is tested against a real log entry in anchor.test.ts.
// Here every proof is taken as good, to test what is checked beside it.
vi.mock("../src/logging/rekor.js", async (original) => ({
  ...(await original<typeof import("../src/logging/rekor.js")>()),
  verifyInclusionProofOffline: () => ({ valid: true }),
}));

function signingKey(pair: { privateKey: KeyObject; publicKey: KeyObject }): SigningKey {
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }) as string,
  };
}
const spki = (key: SigningKey) => (key.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64");

const deployment = signingKey(generateKeyPairSync("ec", { namedCurve: "P-256" }));
const someoneElse = signingKey(generateKeyPairSync("ec", { namedCurve: "P-256" }));

const proof = { logIndex: 0, rootHash: "00".repeat(32), treeSize: 1, hashes: ["11".repeat(32)], checkpoint: "checkpoint" };

/** A log that accepts every entry. `rewrite` changes the entry it says it stored. */
function log(options: { withProof?: boolean; rewrite?: (entry: any) => any } = {}): typeof fetch {
  return (async (_url: string | URL, init?: RequestInit) => {
    const sent = JSON.parse(String(init?.body));
    const stored = options.rewrite ? options.rewrite(sent) : sent;
    return {
      ok: true,
      status: 201,
      json: async () => ({
        uuid1: {
          logIndex: 7,
          integratedTime: 1700000000,
          body: Buffer.from(JSON.stringify(stored), "utf-8").toString("base64"),
          ...(options.withProof ? { verification: { inclusionProof: proof, signedEntryTimestamp: "set" } } : {}),
        },
      }),
      text: async () => "",
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

const unreachable = (async () => ({ ok: false, status: 503, text: async () => "down" })) as unknown as typeof fetch;

describe("Anchors and the deployment key", () => {
  let db: Database.Database;
  let auditLog: AuditLog;

  beforeEach(() => {
    db = initDatabase(":memory:");
    auditLog = new AuditLog(db);
    for (let i = 0; i < 3; i++) {
      auditLog.append({ requestBody: `request-${i}`, responseBody: `response-${i}`, provider: "openai", model: "gpt-4" });
    }
  });
  afterEach(() => { db.close(); });

  it("counts an anchor made with the deployment key", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log({ withProof: true }) }).anchorNow();

    const result = verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) });
    expect(result).toMatchObject({
      valid: true, anchorsChecked: 1, inclusionValid: 1, proven: 1, provenThrough: 3, unproven: 0, otherKeys: 0,
    });
  });

  it("does not count an anchor made with any other key, however well it matches the chain", async () => {
    // What someone who can write to the database can produce: a chain of their
    // own, and an anchor of it signed with a key of their own.
    await new Anchorer(db, auditLog, someoneElse, { fetchImpl: log({ withProof: true }) }).anchorNow();

    const result = verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) });
    expect(result).toMatchObject({ valid: true, anchorsChecked: 1, proven: 0, provenThrough: null, unproven: 0, otherKeys: 1 });
  });

  it("counts nothing as the deployment's own when it is not told the deployment key", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log() }).anchorNow();
    expect(verifyAnchorsAgainstChain(db)).toMatchObject({ valid: true, anchorsChecked: 1, proven: 0, unproven: 0, otherKeys: 0 });
  });

  it("does not count an anchor as proven in the log without an inclusion proof", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log() }).anchorNow();
    expect(verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) })).toMatchObject({
      valid: true, proven: 0, provenThrough: null, unproven: 1,
    });
  });

  it("is not moved by a row that calls itself published", async () => {
    // A checkpoint that never reached the log, relabelled in the database.
    await new Anchorer(db, auditLog, deployment, { fetchImpl: unreachable }).anchorNow();
    db.prepare("UPDATE anchors SET status = 'anchored', rekor_uuid = 'made-up', rekor_log_index = 1").run();

    expect(verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) })).toMatchObject({
      valid: true, proven: 0, provenThrough: null, unproven: 1,
    });
  });

  it("counts an anchored chain head once, however many rows repeat it", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log({ withProof: true }) }).anchorNow();
    const columns = (db.prepare("SELECT name FROM pragma_table_info('anchors')").all() as { name: string }[])
      .map((c) => c.name).filter((name) => name !== "id");
    db.exec(`INSERT INTO anchors (id, ${columns.join(", ")}) SELECT 'copy-' || id, ${columns.join(", ")} FROM anchors`);

    const result = verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) });
    expect(result.anchorsChecked).toBe(2);
    expect(result.proven).toBe(1);
  });

  it("says how far the proven anchors reach", async () => {
    const anchorer = new Anchorer(db, auditLog, deployment, { fetchImpl: log({ withProof: true }) });
    await anchorer.anchorNow();
    auditLog.append({ requestBody: "later", responseBody: "later", provider: "openai", model: "gpt-4" });
    expect(verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) })).toMatchObject({ proven: 1, provenThrough: 3 });

    await anchorer.anchorNow();
    expect(verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) })).toMatchObject({ proven: 2, provenThrough: 4 });
  });

  it("rejects a log entry that was made with another key than the anchor", async () => {
    const swapKey = (entry: any) => {
      entry.spec.signature.publicKey.content = Buffer.from(someoneElse.publicKeyPem, "utf-8").toString("base64");
      return entry;
    };
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log({ withProof: true, rewrite: swapKey }) }).anchorNow();

    const result = verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) });
    expect(result.valid).toBe(false);
    expect(result.problems[0]).toContain("another key");
    expect(result.proven).toBe(0);
  });

  it("checks a checkpoint that never reached the log", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: unreachable }).anchorNow();
    expect(verifyAnchorsAgainstChain(db)).toMatchObject({ valid: true, anchorsChecked: 0, checkpointsChecked: 1 });

    db.prepare("UPDATE audit_entries SET entry_hash = 'REWRITTEN' WHERE sequence = 3").run();
    const result = verifyAnchorsAgainstChain(db);
    expect(result.valid).toBe(false);
    expect(result.problems[0]).toContain("rewritten");
  });

  it("is not fooled by an anchor that was marked as failed", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log() }).anchorNow();
    db.prepare("UPDATE audit_entries SET entry_hash = 'REWRITTEN' WHERE sequence = 3").run();
    db.prepare("UPDATE anchors SET status = 'failed'").run();

    expect(verifyAnchorsAgainstChain(db).valid).toBe(false);
  });
});

describe("What a report states about its anchors", () => {
  let db: Database.Database;
  let auditLog: AuditLog;
  const publisher = generateContentKeyPair();
  const attestation = { trustedKeys: [publisher.publicKeyPem], deploymentKey: spki(deployment) };
  const certificate = checkCertificate(
    issueCertificate(
      {
        serial: "AUL-TEST-1", subscriber: "Example GmbH", subscriberId: null, plan: "team",
        issuedAt: "2020-01-01", validUntil: "2099-12-31", deploymentKey: spki(deployment),
      },
      publisher.privateKeyPem,
    ),
    attestation,
  );
  const range = { from: "2000-01-01", to: "2100-01-01" };
  const entry = { requestBody: "req", responseBody: "res", provider: "openai", model: "gpt-4" };

  beforeEach(() => {
    db = initDatabase(":memory:");
    auditLog = new AuditLog(db);
    auditLog.rememberCertificate(certificate.digest as string, certificate.file as CertificateFile);
    auditLog.setSubscriber(subscriberStamp(certificate));
    auditLog.append(entry);
    auditLog.append(entry);
  });
  afterEach(() => { db.close(); });

  async function statementOf(): Promise<ReportStatement> {
    const statements: ReportStatement[] = [];
    const pdf = generateAuditReport(db, range, {
      ...attestation,
      signStatement: (statement) => {
        statements.push(statement);
        return signReportStatement(statement, deployment.privateKey);
      },
    });
    pdf.on("data", () => {});
    await new Promise((done) => pdf.on("end", done));
    expect(statements).toHaveLength(1);
    return statements[0];
  }

  it("is covered when a proven anchor reaches the last entry of the period", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log({ withProof: true }) }).anchorNow();
    expect((await statementOf()).anchors).toEqual({
      status: "covered", anchoredThrough: 2, periodThrough: 2, proven: 1, unproven: 0, otherKeys: 0,
    });
  });

  it("is partial when entries were written after the latest proven anchor", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log({ withProof: true }) }).anchorNow();
    auditLog.append(entry);
    expect((await statementOf()).anchors).toEqual({
      status: "partial", anchoredThrough: 2, periodThrough: 3, proven: 1, unproven: 0, otherKeys: 0,
    });
  });

  it("is none when the only anchor was made with another key", async () => {
    await new Anchorer(db, auditLog, someoneElse, { fetchImpl: log({ withProof: true }) }).anchorNow();
    expect((await statementOf()).anchors).toEqual({
      status: "none", anchoredThrough: null, periodThrough: 2, proven: 0, unproven: 0, otherKeys: 1,
    });
  });
});

describe("Public key of a log entry", () => {
  it("is read from a real Rekor entry", () => {
    const entry = Object.values(JSON.parse(readFileSync("tests/fixtures/rekor-entry.json", "utf-8")) as Record<string, any>)[0];
    expect(extractPublicKeyFromBody(entry.body)).toMatch(/^-----BEGIN (PUBLIC KEY|CERTIFICATE)-----/);
  });

  it("is null when the entry carries none or cannot be read", () => {
    expect(extractPublicKeyFromBody(Buffer.from("{}").toString("base64"))).toBeNull();
    expect(extractPublicKeyFromBody("not base64 json")).toBeNull();
  });
});
