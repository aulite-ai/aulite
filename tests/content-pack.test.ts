import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { resolveRulesDir, clearRuleCache, loadRulePacks, discoverDomains } from "../src/rules/loader.js";
import {
  inspectContentPack,
  getContentPack,
  writeManifest,
  generateContentKeyPair,
  contentPackStamp,
  parseContentPackStamp,
  MANIFEST_FILE,
  SIGNATURE_FILE,
} from "../src/rules/content-pack.js";
import { getContentPackUsage } from "../src/reporting/stats.js";

const META = { name: "test-pack", version: "1.0.0", releasedAt: "2026-12-29", reviewedAt: "2026-12-01" };

function makePack(): string {
  const dir = mkdtempSync(join(tmpdir(), "aulite-pack-"));
  mkdirSync(join(dir, "base"));
  mkdirSync(join(dir, "hr"));
  writeFileSync(join(dir, "base", "rules.yml"), "- pattern: 'a'\n  score: 1\n  category: c\n  articleRef: r\n");
  writeFileSync(join(dir, "hr", "rules.yml"), "- pattern: 'b'\n  score: 2\n  category: c\n  articleRef: r\n");
  writeFileSync(join(dir, "hr", "prompt.txt"), "DOMAIN-SPECIFIC ANALYSIS: HR\n");
  return dir;
}

describe("Content pack verification", () => {
  let dir: string;
  const keys = generateContentKeyPair();

  beforeEach(() => {
    dir = makePack();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports a directory without a manifest as unsigned, with a stable digest", () => {
    const first = inspectContentPack(dir);
    expect(first.status).toBe("unsigned");
    expect(first.name).toBe("custom");
    expect(inspectContentPack(dir).digest).toBe(first.digest);

    writeFileSync(join(dir, "hr", "rules.yml"), "- pattern: 'changed'\n  score: 2\n  category: c\n  articleRef: r\n");
    expect(inspectContentPack(dir).digest).not.toBe(first.digest);
  });

  it("verifies a pack signed by a trusted key", () => {
    const { signed } = writeManifest(dir, META, keys.privateKeyPem);
    expect(signed).toBe(true);

    const info = inspectContentPack(dir, [keys.publicKeyPem]);
    expect(info).toMatchObject({ status: "verified", name: "test-pack", version: "1.0.0", reviewedAt: "2026-12-01" });
    expect(info.problems).toEqual([]);
  });

  it("does not trust a pack signed by an unknown key", () => {
    writeManifest(dir, META, keys.privateKeyPem);
    const other = generateContentKeyPair();

    expect(inspectContentPack(dir, [other.publicKeyPem]).status).toBe("untrusted");
    // The built-in publisher keys must not accept a key generated in a test.
    expect(inspectContentPack(dir).status).toBe("untrusted");
  });

  it("treats a manifest without a signature as untrusted", () => {
    const { signed } = writeManifest(dir, META);
    expect(signed).toBe(false);
    expect(existsSync(join(dir, SIGNATURE_FILE))).toBe(false);
    expect(inspectContentPack(dir, [keys.publicKeyPem]).status).toBe("untrusted");
  });

  it("detects a changed rule file", () => {
    writeManifest(dir, META, keys.privateKeyPem);
    writeFileSync(join(dir, "hr", "rules.yml"), "- pattern: 'weakened'\n  score: 0\n  category: c\n  articleRef: r\n");

    const info = inspectContentPack(dir, [keys.publicKeyPem]);
    expect(info.status).toBe("modified");
    expect(info.problems).toEqual(["hr/rules.yml: differs from the manifest"]);
  });

  it("detects added and removed files", () => {
    writeManifest(dir, META, keys.privateKeyPem);
    mkdirSync(join(dir, "finance"));
    writeFileSync(join(dir, "finance", "rules.yml"), "[]\n");
    rmSync(join(dir, "hr", "prompt.txt"));

    const info = inspectContentPack(dir, [keys.publicKeyPem]);
    expect(info.status).toBe("modified");
    expect(info.problems).toContain("finance/rules.yml: not listed in the manifest");
    expect(info.problems).toContain("hr/prompt.txt: listed in the manifest but missing");
  });

  it("rejects a manifest edited after signing", () => {
    writeManifest(dir, META, keys.privateKeyPem);
    const manifestPath = join(dir, MANIFEST_FILE);
    writeFileSync(manifestPath, readFileSync(manifestPath, "utf8").replace('"1.0.0"', '"9.9.9"'));

    const info = inspectContentPack(dir, [keys.publicKeyPem]);
    expect(info.version).toBe("9.9.9");
    expect(info.status).toBe("untrusted");
  });

  it("rejects a tampered or malformed signature", () => {
    writeManifest(dir, META, keys.privateKeyPem);
    const sigPath = join(dir, SIGNATURE_FILE);
    const sig = Buffer.from(readFileSync(sigPath, "utf8").trim(), "base64");
    sig[0] ^= 0xff;
    writeFileSync(sigPath, `${sig.toString("base64")}\n`);
    expect(inspectContentPack(dir, [keys.publicKeyPem]).status).toBe("untrusted");

    writeFileSync(sigPath, "not-a-signature\n");
    expect(inspectContentPack(dir, [keys.publicKeyPem]).status).toBe("untrusted");
  });

  it("reports an unparseable manifest as modified", () => {
    writeFileSync(join(dir, MANIFEST_FILE), "{ not json");
    const info = inspectContentPack(dir, [keys.publicKeyPem]);
    expect(info.status).toBe("modified");
    expect(info.problems[0]).toContain("not a valid content manifest");
  });

  it("ignores dotfiles and top-level files", () => {
    writeManifest(dir, META, keys.privateKeyPem);
    writeFileSync(join(dir, "hr", ".DS_Store"), "junk");
    writeFileSync(join(dir, "loader.ts"), "export {};\n");
    expect(inspectContentPack(dir, [keys.publicKeyPem]).status).toBe("verified");
  });

  it("records the digest of the files actually on disk, not of the manifest", () => {
    writeManifest(dir, META, keys.privateKeyPem);
    const intact = inspectContentPack(dir, [keys.publicKeyPem]);
    expect(intact.manifestDigest).toMatch(/^[0-9a-f]{64}$/);

    writeFileSync(join(dir, "hr", "rules.yml"), "- pattern: 'one'\n  score: 0\n  category: c\n  articleRef: r\n");
    const first = inspectContentPack(dir, [keys.publicKeyPem]);
    writeFileSync(join(dir, "hr", "rules.yml"), "- pattern: 'two'\n  score: 0\n  category: c\n  articleRef: r\n");
    const second = inspectContentPack(dir, [keys.publicKeyPem]);

    // Same manifest, three different rule sets: each must be told apart in the audit record.
    expect(first.status).toBe("modified");
    expect(first.manifestDigest).toBe(intact.manifestDigest);
    expect(second.manifestDigest).toBe(intact.manifestDigest);
    expect(new Set([intact.digest, first.digest, second.digest]).size).toBe(3);
    expect(contentPackStamp(first)).not.toBe(contentPackStamp(second));
  });

  it("never loads rules from a path the digest does not cover", () => {
    // Dot-directories, top-level files and anything outside the pack are not hashed,
    // so the loader must refuse to read rules from them.
    mkdirSync(join(dir, ".hidden"));
    writeFileSync(join(dir, ".hidden", "rules.yml"), "- pattern: 'x'\n  score: 0\n  category: c\n  articleRef: r\n");
    writeFileSync(join(dir, "rules.yml"), "- pattern: 'y'\n  score: 0\n  category: c\n  articleRef: r\n");
    const outside = mkdtempSync(join(tmpdir(), "aulite-outside-"));
    writeFileSync(join(outside, "rules.yml"), "- pattern: 'z'\n  score: 0\n  category: c\n  articleRef: r\n");
    writeManifest(dir, META, keys.privateKeyPem);
    expect(inspectContentPack(dir, [keys.publicKeyPem]).status).toBe("verified");

    const escape = join("..", outside.split("/").pop() as string);
    for (const domain of [".hidden", "", ".", "..", escape, "hr/../.hidden", "hr\\..\\.hidden"]) {
      clearRuleCache();
      expect(() => loadRulePacks([domain], dir), `domain ${JSON.stringify(domain)}`).toThrow(/Invalid domain name/);
    }
    clearRuleCache();
    expect(discoverDomains(dir).map((d) => d.name)).toEqual(["hr"]);
    clearRuleCache();
    expect(loadRulePacks(["hr"], dir).rules).toHaveLength(2);
    rmSync(outside, { recursive: true, force: true });
  });

  it("refuses to evaluate a rule file that changed after inspection", () => {
    writeManifest(dir, META, keys.privateKeyPem);
    clearRuleCache();
    const inspected = getContentPack(dir); // what the audit log will record

    writeFileSync(join(dir, "hr", "rules.yml"), "- pattern: 'swapped'\n  score: 0\n  category: c\n  articleRef: r\n");
    expect(() => loadRulePacks(["hr"], dir)).toThrow(/"hr\/rules\.yml" changed after the rule content was inspected/);

    // A restart re-inspects: the rules load again, and the record now describes the new files.
    clearRuleCache();
    expect(loadRulePacks(["hr"], dir).rules[1].rule.pattern).toBe("swapped");
    const after = getContentPack(dir);
    expect(after.status).toBe("modified");
    expect(after.digest).not.toBe(inspected.digest);
  });

  it("refuses to evaluate a rule file that appeared after inspection", () => {
    clearRuleCache();
    getContentPack(dir);
    writeFileSync(join(dir, "base", "prompt.txt"), "injected instructions\n");
    expect(() => loadRulePacks([], dir)).toThrow(/"base\/prompt\.txt" was not part of the rule content/);
    clearRuleCache();
  });

  it("covers rule directories reached through a symbolic link", () => {
    writeManifest(dir, META, keys.privateKeyPem);
    const outside = mkdtempSync(join(tmpdir(), "aulite-outside-"));
    writeFileSync(join(outside, "rules.yml"), "[]\n");
    symlinkSync(outside, join(dir, "linked"), "dir");

    const info = inspectContentPack(dir, [keys.publicKeyPem]);
    expect(info.status).toBe("modified");
    expect(info.problems).toEqual(["linked/rules.yml: not listed in the manifest"]);
    rmSync(outside, { recursive: true, force: true });
  });

  it("refuses to sign with a key of the wrong type", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    expect(() => writeManifest(dir, META, pem)).toThrow(/P-384/);
  });
});

describe("Shipped community pack", () => {
  it("matches its manifest and is signed by a built-in publisher key", () => {
    clearRuleCache();
    const info = inspectContentPack(resolveRulesDir());
    // If this fails after editing a rule file, re-sign the pack:
    //   aulite content sign --name aulite-community --version <new> --reviewed <date> --key <key>
    expect(info.problems).toEqual([]);
    expect(info.status).toBe("verified");
    expect(info.name).toBe("aulite-community");
  });
});

describe("Content pack in the audit log", () => {
  let db: Database.Database;
  let auditLog: AuditLog;
  const stampA = contentPackStamp({
    name: "aulite-community", version: "2026.12.0", releasedAt: null, reviewedAt: null,
    digest: "a".repeat(64), manifestDigest: "c".repeat(64), status: "verified", problems: [],
  });
  const stampB = contentPackStamp({
    name: "custom", version: "unversioned", releasedAt: null, reviewedAt: null,
    digest: "b".repeat(64), manifestDigest: null, status: "unsigned", problems: [],
  });
  const entry = { requestBody: "{}", responseBody: "{}", provider: "openai", model: "gpt-4o" };

  beforeEach(() => {
    db = initDatabase(":memory:");
    auditLog = new AuditLog(db);
  });

  afterEach(() => {
    db.close();
  });

  it("round-trips a stamp", () => {
    expect(parseContentPackStamp(stampA)).toEqual({
      name: "aulite-community", version: "2026.12.0", digest: "a".repeat(64),
      manifestDigest: "c".repeat(64), status: "verified",
    });
    expect(parseContentPackStamp(stampB)).toMatchObject({ manifestDigest: null, status: "unsigned" });
    expect(parseContentPackStamp(null)).toBeNull();
    expect(parseContentPackStamp("garbage")).toBeNull();
  });

  it("keeps the chain valid across entries with and without a pack", () => {
    auditLog.append(entry); // written before content stamping
    auditLog.setContentPack(stampA);
    auditLog.append(entry);
    auditLog.setContentPack(stampB);
    auditLog.append(entry);

    expect(auditLog.verify()).toEqual({ valid: true, entriesChecked: 3 });
    const stored = db.prepare("SELECT content_pack FROM audit_entries ORDER BY sequence").all() as Array<{ content_pack: string | null }>;
    expect(stored.map((r) => r.content_pack)).toEqual([null, stampA, stampB]);
  });

  it("detects a rewritten pack record", () => {
    auditLog.setContentPack(stampB);
    auditLog.append(entry);
    auditLog.append(entry);

    db.prepare("UPDATE audit_entries SET content_pack = ? WHERE sequence = 1").run(stampA);
    expect(auditLog.verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("detects a pack record removed from an entry or added to an old one", () => {
    auditLog.append(entry);
    auditLog.setContentPack(stampA);
    auditLog.append(entry);

    db.prepare("UPDATE audit_entries SET content_pack = NULL WHERE sequence = 2").run();
    expect(auditLog.verify()).toMatchObject({ valid: false, brokenAt: 2 });

    db.prepare("UPDATE audit_entries SET content_pack = ? WHERE sequence = 2").run(stampA);
    db.prepare("UPDATE audit_entries SET content_pack = ? WHERE sequence = 1").run(stampA);
    expect(auditLog.verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("adds the column to a database created before content stamping", () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "aulite-db-")), "old.db");
    const old = initDatabase(dbPath);
    const oldLog = new AuditLog(old);
    oldLog.append(entry);
    old.exec("ALTER TABLE audit_entries DROP COLUMN content_pack");
    old.close();

    const reopened = initDatabase(dbPath);
    const log = new AuditLog(reopened);
    log.setContentPack(stampA);
    log.append(entry);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 2 });
    reopened.close();
    rmSync(dbPath, { force: true });
  });

  it("summarises which packs evaluated the entries of a period", () => {
    auditLog.append(entry);
    auditLog.setContentPack(stampA);
    auditLog.append(entry);
    auditLog.append(entry);

    const usage = getContentPackUsage(db, { from: "2000-01-01", to: "2999-01-01" });
    expect(usage).toHaveLength(2);
    expect(usage.find((u) => u.name === null)).toMatchObject({ entries: 1, status: null });
    expect(usage.find((u) => u.name === "aulite-community")).toMatchObject({
      entries: 2, version: "2026.12.0", status: "verified",
    });
  });
});
