import type Database from "better-sqlite3";
import { v4 as uuidv4 } from "uuid";
import { hashAuditEntry } from "../utils/hash.js";
import { logger } from "../utils/logger.js";
import type { CheckResult } from "../analysis/types.js";
import { checkPii } from "../analysis/checks/pii.js";
import { wellFormed } from "../analysis/text.js";
import { LOG_CONTENT_MODES, type LogContentMode } from "../config/types.js";
import { contentState, recordContent, type RecordedContent } from "./entry-content.js";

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
  /**
   * What `recordContent` gives for this entry, where it was computed before:
   * redacting a long text takes too long for the thread that serves requests.
   */
  recorded?: RecordedContent;
}

/**
 * Format of the entry hash written by this version. An entry keeps the format
 * it was written with.
 *
 * - none: written before 0.6. Does not cover `domains`, `client_id`, `metadata`.
 * - 2 (0.6): covers them, and `subscriber`.
 * - 3 (0.7): covers the text of the interaction through a digest instead of
 *   directly, so that it can be left out or erased (see entry-content.ts).
 */
export const ENTRY_HASH_VERSION = 3;

/** Names of models as providers write them, such as `ft:gpt-4o:acme::a1` or `@cf/meta/llama-3.1-8b`. */
const MODEL_NAME = /^@?[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * The model name as an entry records it. The entry hash covers it, so it stays
 * for good, while a client can write anything into it: text is not recorded.
 */
export function recordedModel(model: string | null): string | null {
  if (model === null) return null;
  return MODEL_NAME.test(model) && checkPii(model).length === 0 ? model : "[not a model name]";
}

/**
 * Whether a value is hashed as what it is. SQLite can also hold bytes, which
 * would all be hashed alike, and numbers that JSON has no form for. No version
 * wrote either of them.
 */
function isHashable(value: unknown): boolean {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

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
  checkTexts: unknown;
  contentMode: unknown;
  contentDigest: unknown;
  contentSalt: unknown;
  contentErasedAt: unknown;
}

/**
 * The hash of an entry in the format its `hashVersion` names, or null if this
 * version does not know that format or the entry holds a value that no version
 * writes. Used for writing and for verifying, so the
 * two cannot drift apart.
 */
function computeEntryHash(e: HashedEntry): string | null {
  if (!Object.values(e).every(isHashable)) return null;

  const base = {
    // Entries written before content stamping have no pack and no such key.
    ...(e.contentPack !== null ? { contentPack: e.contentPack } : {}),
    id: e.id,
    sequence: e.sequence,
    timestamp: e.timestamp,
    prevHash: e.prevHash,
    provider: e.provider,
    model: e.model,
    riskScore: e.riskScore,
    riskLevel: e.riskLevel,
    actionTaken: e.actionTaken,
    checksJson: e.checksJson,
  };
  const bodies = { requestBody: e.requestBody, responseBody: e.responseBody };
  // The version is part of the input from version 2 on: changing it on a stored
  // entry changes the expected hash, so an entry cannot be moved to another format.
  const covered = {
    ...base,
    hashVersion: e.hashVersion,
    domains: e.domains,
    clientId: e.clientId,
    metadata: e.metadata,
    subscriber: e.subscriber,
  };

  // A format does not cover the columns that came after it, and entries in it
  // were never written with them. A value there was added later.
  const hasContentRecord = [e.checkTexts, e.contentMode, e.contentDigest, e.contentSalt, e.contentErasedAt].some((v) => v !== null);

  switch (e.hashVersion) {
    case null:
      return e.subscriber === null && !hasContentRecord ? hashAuditEntry({ ...base, ...bodies }) : null;
    case 2:
      return hasContentRecord ? null : hashAuditEntry({ ...covered, ...bodies });
    case ENTRY_HASH_VERSION:
      return hashAuditEntry({ ...covered, contentMode: e.contentMode, contentDigest: e.contentDigest });
    default:
      return null;
  }
}

export interface ChainVerification {
  valid: boolean;
  brokenAt?: number;
  entriesChecked: number;
  /** Entries whose text was erased after they were written. Absent when there are none. */
  contentErased?: number;
}

/** Recompute every entry hash and check that each entry points at the one before it. */
export function verifyChain(db: Database.Database): ChainVerification {
  const iter = db
    .prepare(
      `SELECT id, sequence, timestamp, prev_hash, entry_hash,
              request_body, response_body, provider, model,
              risk_score, risk_level, action_taken, checks_json, content_pack,
              hash_version, domains, client_id, metadata, subscriber,
              check_texts, content_mode, content_digest, content_salt, content_erased_at
       FROM audit_entries ORDER BY sequence ASC`,
    )
    .iterate() as Iterable<Record<string, unknown>>;

  let expectedPrevHash = "0";
  let count = 0;
  let contentErased = 0;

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
      checkTexts: row.check_texts,
      contentMode: row.content_mode,
      contentDigest: row.content_digest,
      contentSalt: row.content_salt,
      contentErasedAt: row.content_erased_at,
    });

    if (computed === null || computed !== row.entry_hash) {
      return { valid: false, brokenAt: row.sequence as number, entriesChecked: count };
    }

    if (row.hash_version === ENTRY_HASH_VERSION) {
      const state = contentState(row.content_mode, row.content_erased_at, {
        requestBody: row.request_body as string,
        responseBody: row.response_body as string | null,
        checkTexts: row.check_texts as string | null,
        contentSalt: row.content_salt as string | null,
        contentDigest: row.content_digest as string | null,
      });
      if (state === null) {
        return { valid: false, brokenAt: row.sequence as number, entriesChecked: count };
      }
      if (state === "erased") contentErased++;
    }

    expectedPrevHash = row.entry_hash as string;
  }

  return { valid: true, entriesChecked: count, ...(contentErased > 0 ? { contentErased } : {}) };
}

export class AuditLog {
  private db: Database.Database;
  private insertStmt: Database.Statement;
  private lastHash: string;
  private lastSequence: number;
  private contentPack: string | null = null;
  private subscriber: string | null | ((at: Date) => string | null) = null;
  private contentMode: LogContentMode = "full";
  private insertCertificateStmt: Database.Statement;

  constructor(db: Database.Database) {
    this.db = db;

    this.insertStmt = db.prepare(`
      INSERT INTO audit_entries (
        id, sequence, timestamp, prev_hash, entry_hash,
        request_body, response_body, provider, model,
        risk_score, risk_level, action_taken, checks_json, domains,
        client_id, metadata, content_pack, subscriber,
        check_texts, content_mode, content_digest, content_salt, hash_version
      ) VALUES (
        @id, @sequence, @timestamp, @prevHash, @entryHash,
        @requestBody, @responseBody, @provider, @model,
        @riskScore, @riskLevel, @actionTaken, @checksJson, @domains,
        @clientId, @metadata, @contentPack, @subscriber,
        @checkTexts, @contentMode, @contentDigest, @contentSalt, @hashVersion
      )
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

  /** How much of the text of an interaction every entry appended from now on keeps. */
  setContentMode(mode: LogContentMode): void {
    if (!LOG_CONTENT_MODES.includes(mode)) {
      throw new Error(`Unknown content mode for the audit log: ${mode}`);
    }
    this.contentMode = mode;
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

  /** Entries on their way, for answers that the clients already have. */
  private readonly expected = new Set<Promise<void>>();

  /** Announce that an entry is on its way, so that `complete` waits for it. */
  expect(entry: Promise<void>): void {
    this.expected.add(entry);
    void entry.finally(() => this.expected.delete(entry));
  }

  /** Wait until every announced entry is written, for at most `limitMs`. Returns how many are not. */
  async complete(limitMs: number): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, limitMs); });
    await Promise.race([Promise.all(this.expected), limit]);
    clearTimeout(timer);
    return this.expected.size;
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

    // See `recordContent`: what cannot be stored as UTF-8 is not hashed either.
    const text = (value: string | null | undefined): string | null => (value == null ? null : wellFormed(value));

    if (entry.recorded && entry.recorded.contentMode !== this.contentMode) {
      throw new Error("The text of an audit entry was prepared for another content mode");
    }
    const content = entry.recorded ?? recordContent(this.contentMode, {
      requestBody: entry.requestBody,
      responseBody: entry.responseBody,
      checks: JSON.parse(entry.checksJson ?? "[]") as CheckResult[],
    });

    // The row exactly as it will be stored: what is hashed is what is written.
    const row = {
      id,
      sequence,
      timestamp,
      prevHash,
      ...content,
      contentErasedAt: null,
      provider: entry.provider,
      model: recordedModel(entry.model),
      riskScore: entry.riskScore ?? 0,
      riskLevel: entry.riskLevel ?? "none",
      actionTaken: entry.actionTaken ?? "pass",
      domains: domainsJson,
      clientId: text(entry.clientId),
      metadata: text(entry.metadata),
      contentPack,
      subscriber,
      hashVersion: ENTRY_HASH_VERSION,
    };
    const entryHash = computeEntryHash(row);
    if (entryHash === null) throw new Error("An audit entry holds a value that cannot be hashed");

    this.insertStmt.run({ ...row, entryHash });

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
