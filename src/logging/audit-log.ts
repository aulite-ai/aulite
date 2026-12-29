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
  /** Subscriber certificate the entry is recorded under; defaults to the one set via setSubscriber(). */
  subscriber?: string | null;
}

/**
 * Format of the entry hash written by this version. Version 2 also covers
 * `domains`, `client_id`, `metadata` and `subscriber`. Entries written before it carry no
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
  subscriber: unknown;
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

  if (e.hashVersion === null) {
    // The older format does not cover the subscriber record, and entries in it
    // were never written with one. A record on such an entry was added later.
    return e.subscriber === null ? hashAuditEntry(base) : null;
  }

  if (e.hashVersion === ENTRY_HASH_VERSION) {
    // The version is part of the input: clearing it on a stored entry changes
    // the expected hash, so an entry cannot be moved back to the older format.
    return hashAuditEntry({
      ...base,
      hashVersion: ENTRY_HASH_VERSION,
      domains: e.domains,
      clientId: e.clientId,
      metadata: e.metadata,
      subscriber: e.subscriber,
    });
  }

  return null;
}

export interface ChainVerification {
  valid: boolean;
  brokenAt?: number;
  entriesChecked: number;
}

/** Recompute every entry hash and check that each entry points at the one before it. */
export function verifyChain(db: Database.Database): ChainVerification {
  const iter = db
    .prepare(
      `SELECT id, sequence, timestamp, prev_hash, entry_hash,
              request_body, response_body, provider, model,
              risk_score, risk_level, action_taken, checks_json, content_pack,
              hash_version, domains, client_id, metadata, subscriber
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
      subscriber: row.subscriber,
    });

    if (computed === null || computed !== row.entry_hash) {
      return { valid: false, brokenAt: row.sequence as number, entriesChecked: count };
    }

    expectedPrevHash = row.entry_hash as string;
  }

  return { valid: true, entriesChecked: count };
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
  private subscriber: string | null | ((at: Date) => string | null) = null;
  private insertCertificateStmt: Database.Statement;

  constructor(db: Database.Database) {
    this.db = db;

    this.insertStmt = db.prepare(`
      INSERT INTO audit_entries (
        id, sequence, timestamp, prev_hash, entry_hash,
        request_body, response_body, provider, model,
        risk_score, risk_level, action_taken, checks_json, domains,
        client_id, metadata, content_pack, subscriber, hash_version
      ) VALUES (
        @id, @sequence, @timestamp, @prevHash, @entryHash,
        @requestBody, @responseBody, @provider, @model,
        @riskScore, @riskLevel, @actionTaken, @checksJson, @domains,
        @clientId, @metadata, @contentPack, @subscriber, @hashVersion
      )
    `);

    this.insertCheckStmt = db.prepare(`
      INSERT INTO check_details (audit_entry_id, check_type, category, risk_score, article_ref, flagged_content)
      VALUES (@auditEntryId, @checkType, @category, @riskScore, @articleRef, @flaggedContent)
    `);

    this.insertCertificateStmt = db.prepare(`
      INSERT OR IGNORE INTO subscriber_certificates (digest, certificate, signature, first_seen)
      VALUES (@digest, @certificate, @signature, @firstSeen)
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

  /**
   * Record this subscriber stamp on every entry appended from now on. A function
   * is asked at each append with the entry's own timestamp, so that a
   * certificate which expires while the server runs is recorded as expired
   * from that moment.
   */
  setSubscriber(stamp: string | null | ((at: Date) => string | null)): void {
    this.subscriber = stamp;
  }

  /**
   * Keep a certificate with the evidence, under the sha256 of its text. Entries
   * name it by that digest, so a report can print and re-check the certificate
   * without the file it came from.
   */
  rememberCertificate(digest: string, file: { certificate: string; signature: string }): void {
    this.insertCertificateStmt.run({
      digest,
      certificate: file.certificate,
      signature: file.signature,
      firstSeen: new Date().toISOString(),
    });
  }

  append(entry: AuditEntry): string {
    const id = uuidv4();
    const sequence = this.lastSequence + 1;
    const now = new Date();
    const timestamp = now.toISOString();
    const prevHash = this.lastHash;
    const domainsJson = JSON.stringify(entry.domains ?? []);
    const contentPack = entry.contentPack ?? this.contentPack;
    const subscriber =
      entry.subscriber !== undefined
        ? entry.subscriber
        : typeof this.subscriber === "function" ? this.subscriber(now) : this.subscriber;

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
      subscriber,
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

  verify(): ChainVerification {
    return verifyChain(this.db);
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
