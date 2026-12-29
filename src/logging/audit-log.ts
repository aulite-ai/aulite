import type Database from "better-sqlite3";
import { v4 as uuidv4 } from "uuid";
import { hashAuditEntry } from "../utils/hash.js";
import { logger } from "../utils/logger.js";

export interface AuditEntry {
  requestBody: string;
  responseBody: string | null;
  provider: string;
  model: string | null;
  riskScore?: number;
  riskLevel?: string;
  actionTaken?: string;
  checksJson?: string;
  domains?: string[];
  clientId?: string;
  metadata?: string;
  /** Rule content that evaluated this entry; defaults to the pack set via setContentPack(). */
  contentPack?: string;
}

/**
 * Format of the entry hash written by this version. Version 2 also covers
 * `domains`, `client_id` and `metadata`. Entries written before it carry no
 * version and keep the hash input they were written with.
 */
export const ENTRY_HASH_VERSION = 2;

/** A row of `audit_entries`, as stored, in the terms the entry hash is computed over. */
interface HashedEntry {
  id: unknown;
  sequence: unknown;
  timestamp: unknown;
  prevHash: unknown;
  requestBody: unknown;
  responseBody: unknown;
  provider: unknown;
  model: unknown;
  riskScore: unknown;
  riskLevel: unknown;
  actionTaken: unknown;
  checksJson: unknown;
  contentPack: unknown;
  hashVersion: unknown;
  domains: unknown;
  clientId: unknown;
  metadata: unknown;
}

/**
 * The hash of an entry in the format its `hashVersion` names, or null if this
 * version does not know that format. Used for writing and for verifying, so the
 * two cannot drift apart.
 */
function computeEntryHash(e: HashedEntry): string | null {
  const base = {
    // Entries written before content stamping have no pack and no such key.
    ...(e.contentPack !== null ? { contentPack: e.contentPack } : {}),
    id: e.id,
    sequence: e.sequence,
    timestamp: e.timestamp,
    prevHash: e.prevHash,
    requestBody: e.requestBody,
    responseBody: e.responseBody,
    provider: e.provider,
    model: e.model,
    riskScore: e.riskScore,
    riskLevel: e.riskLevel,
    actionTaken: e.actionTaken,
    checksJson: e.checksJson,
  };

  if (e.hashVersion === null) return hashAuditEntry(base);

  if (e.hashVersion === ENTRY_HASH_VERSION) {
    // The version is part of the input: clearing it on a stored entry changes
    // the expected hash, so an entry cannot be moved back to the older format.
    return hashAuditEntry({
      ...base,
      hashVersion: ENTRY_HASH_VERSION,
      domains: e.domains,
      clientId: e.clientId,
      metadata: e.metadata,
    });
  }

  return null;
}

interface ParsedCheck {
  check: string;
  riskScore: number;
  details: string;
  flaggedContent?: string;
  articleRef?: string;
}

export class AuditLog {
  private db: Database.Database;
  private insertStmt: Database.Statement;
  private insertCheckStmt: Database.Statement;
  private lastHash: string;
  private lastSequence: number;
  private contentPack: string | null = null;

  constructor(db: Database.Database) {
    this.db = db;

    this.insertStmt = db.prepare(`
      INSERT INTO audit_entries (
        id, sequence, timestamp, prev_hash, entry_hash,
        request_body, response_body, provider, model,
        risk_score, risk_level, action_taken, checks_json, domains,
        client_id, metadata, content_pack, hash_version
      ) VALUES (
        @id, @sequence, @timestamp, @prevHash, @entryHash,
        @requestBody, @responseBody, @provider, @model,
        @riskScore, @riskLevel, @actionTaken, @checksJson, @domains,
        @clientId, @metadata, @contentPack, @hashVersion
      )
    `);

    this.insertCheckStmt = db.prepare(`
      INSERT INTO check_details (audit_entry_id, check_type, category, risk_score, article_ref, flagged_content)
      VALUES (@auditEntryId, @checkType, @category, @riskScore, @articleRef, @flaggedContent)
    `);

    const last = db
      .prepare("SELECT sequence, entry_hash FROM audit_entries ORDER BY sequence DESC LIMIT 1")
      .get() as { sequence: number; entry_hash: string } | undefined;

    this.lastHash = last?.entry_hash ?? "0";
    this.lastSequence = last?.sequence ?? 0;
  }

  /** Record this content-pack stamp on every entry appended from now on. */
  setContentPack(stamp: string | null): void {
    this.contentPack = stamp;
  }

  append(entry: AuditEntry): string {
    const id = uuidv4();
    const sequence = this.lastSequence + 1;
    const timestamp = new Date().toISOString();
    const prevHash = this.lastHash;
    const domainsJson = JSON.stringify(entry.domains ?? []);
    const contentPack = entry.contentPack ?? this.contentPack;

    // The row exactly as it will be stored: what is hashed is what is written.
    const row = {
      id,
      sequence,
      timestamp,
      prevHash,
      requestBody: entry.requestBody,
      responseBody: entry.responseBody ?? null,
      provider: entry.provider,
      model: entry.model ?? null,
      riskScore: entry.riskScore ?? 0,
      riskLevel: entry.riskLevel ?? "none",
      actionTaken: entry.actionTaken ?? "pass",
      checksJson: entry.checksJson ?? "[]",
      domains: domainsJson,
      clientId: entry.clientId ?? null,
      metadata: entry.metadata ?? null,
      contentPack,
      hashVersion: ENTRY_HASH_VERSION,
    };
    const entryHash = computeEntryHash(row) as string;

    const insertAll = this.db.transaction(() => {
      this.insertStmt.run({ ...row, entryHash });

      if (entry.checksJson && entry.checksJson !== "[]") {
        try {
          const checks: ParsedCheck[] = JSON.parse(entry.checksJson);
          for (const check of checks) {
            const categoryMatch = check.details?.match(/^\[([^\]]+)\]/);
            const category = categoryMatch?.[1] ?? check.check;

            this.insertCheckStmt.run({
              auditEntryId: id,
              checkType: check.check,
              category,
              riskScore: check.riskScore,
              articleRef: check.articleRef ?? null,
              flaggedContent: check.flaggedContent ?? null,
            });
          }
        } catch {
          // Malformed checks_json — skip detail insertion
        }
      }
    });

    insertAll();

    this.lastHash = entryHash;
    this.lastSequence = sequence;

    logger.debug("Audit entry written", { id, sequence });
    return id;
  }

  verify(): { valid: boolean; brokenAt?: number; entriesChecked: number } {
    const iter = this.db
      .prepare(
        `SELECT id, sequence, timestamp, prev_hash, entry_hash,
                request_body, response_body, provider, model,
                risk_score, risk_level, action_taken, checks_json, content_pack,
                hash_version, domains, client_id, metadata
         FROM audit_entries ORDER BY sequence ASC`,
      )
      .iterate() as Iterable<Record<string, unknown>>;

    let expectedPrevHash = "0";
    let count = 0;

    for (const row of iter) {
      count++;

      if (row.prev_hash !== expectedPrevHash) {
        return { valid: false, brokenAt: row.sequence as number, entriesChecked: count };
      }

      // An entry in a hash format this version does not know cannot be verified,
      // and is reported as broken rather than assumed good.
      const computed = computeEntryHash({
        id: row.id,
        sequence: row.sequence,
        timestamp: row.timestamp,
        prevHash: row.prev_hash,
        requestBody: row.request_body,
        responseBody: row.response_body,
        provider: row.provider,
        model: row.model,
        riskScore: row.risk_score,
        riskLevel: row.risk_level,
        actionTaken: row.action_taken,
        checksJson: row.checks_json,
        contentPack: row.content_pack,
        hashVersion: row.hash_version,
        domains: row.domains,
        clientId: row.client_id,
        metadata: row.metadata,
      });

      if (computed === null || computed !== row.entry_hash) {
        return { valid: false, brokenAt: row.sequence as number, entriesChecked: count };
      }

      expectedPrevHash = row.entry_hash as string;
    }

    return { valid: true, entriesChecked: count };
  }

  getStats(): { total: number; lastSequence: number } {
    const row = this.db
      .prepare("SELECT COUNT(*) as total FROM audit_entries")
      .get() as { total: number };
    return { total: row.total, lastSequence: this.lastSequence };
  }

  getChainHead(): { sequence: number; hash: string } {
    return { sequence: this.lastSequence, hash: this.lastHash };
  }

  getDatabase(): Database.Database {
    return this.db;
  }
}
