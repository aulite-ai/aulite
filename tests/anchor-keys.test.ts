import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { Anchorer, verifyAnchorsAgainstChain, type SigningKey } from "../src/logging/anchor.js";
import { extractPublicKeyFromBody } from "../src/logging/rekor.js";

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
      valid: true, anchorsChecked: 1, inclusionValid: 1, byDeploymentKey: 1, byDeploymentKeyProven: 1, otherKeys: 0,
    });
  });

  it("does not count an anchor made with any other key, however well it matches the chain", async () => {
    // What someone who can write to the database can produce: a chain of their
    // own, and an anchor of it signed with a key of their own.
    await new Anchorer(db, auditLog, someoneElse, { fetchImpl: log({ withProof: true }) }).anchorNow();

    const result = verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) });
    expect(result).toMatchObject({ valid: true, anchorsChecked: 1, byDeploymentKey: 0, byDeploymentKeyProven: 0, otherKeys: 1 });
  });

  it("counts nothing as the deployment's own when it is not told the deployment key", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log() }).anchorNow();
    expect(verifyAnchorsAgainstChain(db)).toMatchObject({ valid: true, anchorsChecked: 1, byDeploymentKey: 0, otherKeys: 0 });
  });

  it("does not count an anchor as proven in the log without an inclusion proof", async () => {
    await new Anchorer(db, auditLog, deployment, { fetchImpl: log() }).anchorNow();
    expect(verifyAnchorsAgainstChain(db, { deploymentKey: spki(deployment) })).toMatchObject({
      valid: true, byDeploymentKey: 1, byDeploymentKeyProven: 0,
    });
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
    expect(result.byDeploymentKey).toBe(0);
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
