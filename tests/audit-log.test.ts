import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase } from "../src/logging/schema.js";
import { AuditLog, ENTRY_HASH_VERSION } from "../src/logging/audit-log.js";

describe("AuditLog", () => {
  let db: Database.Database;
  let auditLog: AuditLog;

  beforeEach(() => {
    db = initDatabase(":memory:");
    auditLog = new AuditLog(db);
  });

  afterEach(() => {
    db.close();
  });

  it("appends an entry and returns an id", () => {
    const id = auditLog.append({
      requestBody: '{"model":"gpt-4","messages":[]}',
      responseBody: '{"choices":[]}',
      provider: "openai",
      model: "gpt-4",
    });

    expect(id).toBeDefined();
    expect(typeof id).toBe("string");
    expect(id.length).toBe(36); // UUID v4
  });

  it("increments sequence numbers", () => {
    auditLog.append({
      requestBody: "req1",
      responseBody: "res1",
      provider: "openai",
      model: null,
    });
    auditLog.append({
      requestBody: "req2",
      responseBody: "res2",
      provider: "openai",
      model: null,
    });

    const stats = auditLog.getStats();
    expect(stats.total).toBe(2);
    expect(stats.lastSequence).toBe(2);
  });

  it("produces a valid hash chain", () => {
    for (let i = 0; i < 5; i++) {
      auditLog.append({
        requestBody: `request-${i}`,
        responseBody: `response-${i}`,
        provider: "openai",
        model: "gpt-4",
      });
    }

    const result = auditLog.verify();
    expect(result.valid).toBe(true);
    expect(result.brokenAt).toBeUndefined();
  });

  it("detects tampering in the hash chain", () => {
    for (let i = 0; i < 3; i++) {
      auditLog.append({
        requestBody: `request-${i}`,
        responseBody: `response-${i}`,
        provider: "openai",
        model: "gpt-4",
      });
    }

    // Tamper with an entry
    db.prepare("UPDATE audit_entries SET request_body = 'TAMPERED' WHERE sequence = 2").run();

    const result = auditLog.verify();
    expect(result.valid).toBe(false);
    expect(result.brokenAt).toBe(2);
  });

  it("handles null response body", () => {
    const id = auditLog.append({
      requestBody: '{"model":"gpt-4"}',
      responseBody: null,
      provider: "openai",
      model: "gpt-4",
      actionTaken: "error",
    });

    expect(id).toBeDefined();
    const result = auditLog.verify();
    expect(result.valid).toBe(true);
  });

  it("recovers chain state after reopening", () => {
    auditLog.append({
      requestBody: "req1",
      responseBody: "res1",
      provider: "openai",
      model: null,
    });

    // Create a new AuditLog instance (simulates restart)
    const auditLog2 = new AuditLog(db);
    auditLog2.append({
      requestBody: "req2",
      responseBody: "res2",
      provider: "openai",
      model: null,
    });

    const result = auditLog2.verify();
    expect(result.valid).toBe(true);
    expect(auditLog2.getStats().total).toBe(2);
  });
});

describe("Entry hash coverage", () => {
  let db: Database.Database;
  let auditLog: AuditLog;

  const entry = {
    requestBody: "req", responseBody: "res", provider: "openai", model: "gpt-4",
    domains: ["hr", "finance"], clientId: "team-a", metadata: '{"trace":"abc"}',
  };

  /**
   * Two entries exactly as earlier versions wrote them, with the hashes those
   * versions computed: the first in the format used up to 0.4 (no content pack),
   * the second in the 0.5 format (content pack under the hash). Neither format
   * covered `domains`, `client_id` or `metadata`.
   */
  function insertEntriesFromEarlierVersions(target: Database.Database): void {
    const insert = target.prepare(`
      INSERT INTO audit_entries (id, sequence, timestamp, prev_hash, entry_hash, request_body, response_body,
        provider, model, risk_score, risk_level, action_taken, checks_json, domains, content_pack)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const first = "6c0bce00d67e3f6bbd52d904d56d5a3f075dafd64293fd5dedd74f24423b0aa3";
    insert.run("00000000-0000-4000-8000-000000000001", 1, "2026-06-15T10:00:00.000Z", "0", first,
      '{"messages":[]}', null, "openai", "gpt-4", 0, "none", "pass", "[]", '["hr"]', null);
    insert.run("00000000-0000-4000-8000-000000000002", 2, "2026-12-29T10:00:00.000Z", first,
      "33def6131e2e15add3dd098a61af977c2c8683e1adb8fa735604daff2d44a5bb",
      '{"messages":[]}', '{"ok":true}', "openai", "gpt-4", 7, "high", "warn", "[]", '["hr"]', '{"name":"aulite-community"}');
  }

  /** An entry exactly as 0.6.1 wrote it: hash format 2, with the bodies and the matched text under the hash. */
  function insertEntryFrom06(target: Database.Database): void {
    const checks = [{
      check: "keywords", riskScore: 7, riskLevel: "high",
      details: '[proxy_age] Matched pattern: "too old". Dir. 2000/78/EC', flaggedContent: "too old", articleRef: "Dir. 2000/78/EC",
    }];
    target.prepare(`
      INSERT INTO audit_entries (id, sequence, timestamp, prev_hash, entry_hash, request_body, response_body,
        provider, model, risk_score, risk_level, action_taken, checks_json, domains, content_pack, hash_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("82e4452a-8bf8-48d7-875c-59a24f1c987f", 1, "2026-12-29T15:05:22.596Z", "0",
        "3538f5e9167387113f95b0d016e1741c74cd7399d19497ca745e28fba9fe0b5c", '{"messages":[]}', '{"ok":true}',
        "openai", "gpt-4", 7, "high", "warn", JSON.stringify(checks), '["hr"]', '{"name":"aulite-community"}', 2);
  }

  beforeEach(() => {
    db = initDatabase(":memory:");
    auditLog = new AuditLog(db);
  });

  afterEach(() => {
    db.close();
  });

  it("still verifies and continues a chain written by 0.6", () => {
    insertEntryFrom06(db);
    const log = new AuditLog(db);
    log.append(entry);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 2 });
  });

  it.each([
    ["request_body", "rewritten"],
    ["domains", "[]"],
    ["hash_version", null],
    ["hash_version", ENTRY_HASH_VERSION],
    // Columns 0.6 did not have: a value there was added later and would be shown as evidence.
    ["check_texts", '[{"flaggedContent":"planted"}]'],
    ["content_mode", "none"],
    ["content_erased_at", "2026-12-30T00:00:00.000Z"],
  ])("detects a changed %s in an entry written by 0.6", (column, value) => {
    insertEntryFrom06(db);
    db.prepare(`UPDATE audit_entries SET ${column} = ?`).run(value);
    expect(new AuditLog(db).verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("stores the hash format with each new entry", () => {
    auditLog.append(entry);
    const row = db.prepare("SELECT hash_version, domains, client_id, metadata FROM audit_entries").get();
    expect(row).toEqual({
      hash_version: ENTRY_HASH_VERSION, domains: '["hr","finance"]', client_id: "team-a", metadata: '{"trace":"abc"}',
    });
    expect(auditLog.verify()).toEqual({ valid: true, entriesChecked: 1 });
  });

  it.each([
    ["domains", '["hr"]'],
    ["domains", "[]"],
    ["client_id", "team-b"],
    ["client_id", null],
    ["metadata", '{"trace":"xyz"}'],
    ["metadata", null],
  ])("detects a rewritten %s (%s)", (column, value) => {
    auditLog.append(entry);
    auditLog.append(entry);

    db.prepare(`UPDATE audit_entries SET ${column} = ? WHERE sequence = 1`).run(value);
    expect(auditLog.verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("detects a client id or metadata added to an entry written without one", () => {
    auditLog.append({ requestBody: "req", responseBody: "res", provider: "openai", model: null });
    expect(auditLog.verify().valid).toBe(true);

    db.prepare("UPDATE audit_entries SET client_id = 'team-a' WHERE sequence = 1").run();
    expect(auditLog.verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("does not let an entry be moved back to the older hash format", () => {
    auditLog.append(entry);
    db.prepare("UPDATE audit_entries SET hash_version = NULL, domains = '[]' WHERE sequence = 1").run();
    expect(auditLog.verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("reports an entry in an unknown hash format as broken", () => {
    auditLog.append(entry);
    auditLog.append(entry);
    db.prepare("UPDATE audit_entries SET hash_version = ? WHERE sequence = 2").run(ENTRY_HASH_VERSION + 1);
    expect(auditLog.verify()).toEqual({ valid: false, brokenAt: 2, entriesChecked: 2 });
  });

  it("still verifies entries written by earlier versions", () => {
    insertEntriesFromEarlierVersions(db);
    expect(new AuditLog(db).verify()).toEqual({ valid: true, entriesChecked: 2 });
  });

  it("continues a chain started by an earlier version", () => {
    insertEntriesFromEarlierVersions(db);
    const log = new AuditLog(db);
    log.append(entry);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 3 });

    const versions = db.prepare("SELECT hash_version FROM audit_entries ORDER BY sequence").all() as { hash_version: number | null }[];
    expect(versions.map((r) => r.hash_version)).toEqual([null, null, ENTRY_HASH_VERSION]);

    db.prepare("UPDATE audit_entries SET domains = '[]' WHERE sequence = 3").run();
    expect(log.verify()).toMatchObject({ valid: false, brokenAt: 3 });
  });

  it("does not accept an earlier entry relabelled as the new format", () => {
    insertEntriesFromEarlierVersions(db);
    db.prepare("UPDATE audit_entries SET hash_version = ? WHERE sequence = 1").run(ENTRY_HASH_VERSION);
    expect(new AuditLog(db).verify()).toMatchObject({ valid: false, brokenAt: 1 });
  });

  it("adds the column to a database created by an earlier version", () => {
    const dir = mkdtempSync(join(tmpdir(), "aulite-db-"));
    const dbPath = join(dir, "old.db");
    const old = initDatabase(dbPath);
    old.exec("ALTER TABLE audit_entries DROP COLUMN hash_version");
    insertEntriesFromEarlierVersions(old);
    old.close();

    const reopened = initDatabase(dbPath);
    const log = new AuditLog(reopened);
    log.append(entry);
    expect(log.verify()).toEqual({ valid: true, entriesChecked: 3 });
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
