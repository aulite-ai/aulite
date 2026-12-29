import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { checkPii, redactPii } from "../analysis/checks/pii.js";
import { readings, resolveEscapes, wellFormed } from "../analysis/text.js";
import type { CheckResult } from "../analysis/types.js";
import type { LogContentMode } from "../config/types.js";
import { describeError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

/**
 * The text of an interaction as an audit entry stores it. It is kept apart from
 * the facts about the interaction (when, which model, what was found, what was
 * done): the entry hash covers the facts, and the text only through a digest.
 * The text can therefore be erased later and the chain still verifies.
 */
export interface EntryContent {
  /** Empty when no text is stored. The column does not accept NULL. */
  requestBody: string;
  responseBody: string | null;
  /** JSON array with one item per check: the text that check quotes, or null. */
  checkTexts: string | null;
}

export interface StoredContent extends EntryContent {
  /** Random, and erased with the text: without it the digest says nothing about the text. */
  contentSalt: string | null;
  /** Null when no text was recorded. */
  contentDigest: string | null;
}

const NO_TEXT: EntryContent = { requestBody: "", responseBody: null, checkTexts: null };

type CheckText = Pick<CheckResult, "flaggedContent" | "reasoning">;

function contentDigest(salt: string, content: EntryContent): string {
  return createHash("sha256")
    .update(JSON.stringify([salt, content.requestBody, content.responseBody, content.checkTexts]), "utf8")
    .digest("hex");
}

/** Split the checks into what the entry hash covers and the text they quote. */
function splitChecks(checks: CheckResult[], mode: LogContentMode): { facts: string; texts: string | null } {
  const facts = checks.map(({ check, riskScore, riskLevel, details, articleRef }) => ({
    check, riskScore, riskLevel, details, articleRef,
  }));

  const texts = checks.map((c): CheckText | null => {
    const text: CheckText = {};
    if (mode === "full") {
      if (c.flaggedContent) text.flaggedContent = c.flaggedContent;
      if (c.reasoning) text.reasoning = c.reasoning;
    } else if (mode === "redacted") {
      // What the personal-data check quotes is the personal data itself.
      if (c.flaggedContent && c.check !== "pii") text.flaggedContent = redactPassage(c.flaggedContent);
      if (c.reasoning) text.reasoning = redactText(c.reasoning);
    }
    return Object.keys(text).length > 0 ? text : null;
  });

  return { facts: JSON.stringify(facts), texts: texts.some((t) => t !== null) ? JSON.stringify(texts) : null };
}

/** An interaction, with everything an entry can keep of its text. */
export interface Interaction {
  requestBody: string;
  responseBody: string | null;
  checks: CheckResult[];
}

/** What an entry keeps of an interaction, ready to be written. */
export interface RecordedContent extends StoredContent {
  contentMode: LogContentMode;
  checksJson: string;
}

/**
 * What an entry stores of an interaction in the given mode. SQLite stores
 * UTF-8, which has no form for half a surrogate pair. JSON can carry one, and
 * hashing it would hash something other than what is stored.
 */
export function recordContent(mode: LogContentMode, { requestBody, responseBody, checks }: Interaction): RecordedContent {
  const { facts, texts } = splitChecks(checks, mode);
  const body = (text: string): string => (mode === "redacted" ? redactedOrRemoved(wellFormed(text)) : wellFormed(text));
  return sealed(mode, facts, mode === "none" ? NO_TEXT : {
    requestBody: body(requestBody),
    responseBody: responseBody === null ? null : body(responseBody),
    checkTexts: texts,
  });
}

/** What an entry stores when the text could not be redacted in time: that it is missing, and why. */
export function recordWithoutText({ responseBody, checks }: Interaction): RecordedContent {
  const removed = "[removed: could not be redacted in time]";
  return sealed("redacted", splitChecks(checks, "none").facts, {
    requestBody: removed,
    responseBody: responseBody === null ? null : removed,
    checkTexts: null,
  });
}

function sealed(contentMode: LogContentMode, checksJson: string, content: EntryContent): RecordedContent {
  const contentSalt = contentMode === "none" ? null : randomBytes(32).toString("hex");
  return {
    ...content,
    contentMode,
    contentSalt,
    contentDigest: contentSalt === null ? null : contentDigest(contentSalt, content),
    checksJson,
  };
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Whether the stored text is what the entry says it is: the recorded text, none
 * because none was recorded, or none because it was erased. Null if it is
 * neither, which means the entry was altered.
 */
export function contentState(
  mode: unknown,
  erasedAt: unknown,
  stored: StoredContent,
): "recorded" | "not-recorded" | "erased" | null {
  const empty =
    stored.requestBody === "" && stored.responseBody === null && stored.checkTexts === null && stored.contentSalt === null;

  if (mode === "none") return empty && stored.contentDigest === null && erasedAt === null ? "not-recorded" : null;
  if (mode !== "full" && mode !== "redacted") return null;
  if (erasedAt !== null) {
    return empty && stored.contentDigest !== null && ISO_TIME.test(String(erasedAt)) ? "erased" : null;
  }
  if (stored.contentSalt === null) return null;
  return contentDigest(stored.contentSalt, stored) === stored.contentDigest ? "recorded" : null;
}

/** Put the quoted text back into the checks of an entry, as far as it is stored. */
export function withCheckTexts(checksJson: string, checkTexts: string | null): CheckResult[] {
  const checks = JSON.parse(checksJson) as CheckResult[];
  const texts = checkTexts ? (JSON.parse(checkTexts) as Array<CheckText | null>) : [];
  return checks.map((check, i) => ({
    ...check,
    ...(texts[i]?.flaggedContent ? { flaggedContent: texts[i].flaggedContent } : {}),
    ...(texts[i]?.reasoning ? { reasoning: texts[i].reasoning } : {}),
  }));
}

const FILE_CONTENT = "[removed: file content]";
/** Strings longer than this made of base64 characters only are files, not words. */
const MIN_FILE_LENGTH = 256;

/** Images and other files are taken out whole: the patterns cannot look into them. */
function redactText(text: string): string {
  if (text.length >= MIN_FILE_LENGTH && !/[^A-Za-z0-9+/=_\r\n-]/.test(text)) return FILE_CONTENT;
  return redactPii(text.replace(/data:[\w.+/;=-]{0,200};base64,[A-Za-z0-9+/=_%-]+/g, FILE_CONTENT));
}

/**
 * A passage is cut out of the text and can end in the middle of a number or an
 * address, which no pattern recognises then. No digits and no "@" are kept.
 */
function redactPassage(passage: string): string {
  return redactText(passage).split(/(\s+)/).map((word) => (/[\d@]/.test(word) ? "[…]" : word)).join("");
}

/**
 * Redact a value together with the name of its field, which can be the only
 * sign of what it is: `"phone": "030 1234567"`.
 */
function redactLabelled(label: string, value: string, depth: number): string {
  // JSON inside a string, such as the arguments of a tool call, has labels of its own.
  const alone = !isContainer(value) ? redactText(value) : depth < MAX_NESTING ? redactBody(value, depth + 1) : NESTED_CONTENT;
  if (label === "" || !/\d/.test(alone)) return alone;
  const prefix = `${label}: `;
  const both = redactPii(prefix + alone);
  // The label is gone when it was part of what was found.
  return both.startsWith(prefix) ? both.slice(prefix.length) : both;
}

/**
 * How many layers of JSON inside strings are read. Writing a layer back can
 * double its length, while a sender can add layers at almost no cost: without
 * a limit, a request of a few hundred bytes would fill the memory.
 */
const MAX_NESTING = 4;
const NESTED_CONTENT = "[removed: deeply nested content]";

function isContainer(text: string): boolean {
  if (!/^\s*[[{]/.test(text) || !/[\d@]/.test(text)) return false;
  const last = text.trimEnd().at(-1);
  return last === "]" || last === "}";
}

/** Shorter numbers cannot be an account, a telephone or an identity number. */
const NUMBER = /-?\d[\d.eE+-]{5,}/g;

/** An entry is written in any case, and never with text that could not be redacted. */
function redactedOrRemoved(body: string): string {
  try {
    return redactBody(body);
  } catch (err) {
    logger.error("Could not redact a body; its text is not recorded", { error: describeError(err) });
    return "[removed: could not be redacted]";
  }
}

/** Redact a request or response body. JSON is redacted value by value, so that it stays JSON. */
export function redactBody(body: string, depth = 0): string {
  try {
    JSON.parse(body);
  } catch {
    return redactText(body);
  }

  // Every quote in valid JSON belongs to a string, so the strings can be found
  // without building the document. Everything between them stays as it was sent,
  // except numbers that are personal data.
  let out = "";
  let pos = 0;
  let label = "";
  const between = (text: string): string =>
    text.replace(NUMBER, (number) => {
      const redacted = redactLabelled(label, number, depth);
      return redacted === number ? number : JSON.stringify(redacted);
    });

  for (;;) {
    const start = body.indexOf('"', pos);
    if (start === -1) {
      out += between(body.slice(pos));
      break;
    }
    out += between(body.slice(pos, start));

    let end = start + 1;
    while (body[end] !== '"') end += body[end] === "\\" ? 2 : 1;
    end++;
    pos = end;
    const literal = body.slice(start, end);
    const value = JSON.parse(literal) as string;

    let next = end;
    while (/\s/.test(body[next] ?? "")) next++;
    const isKey = body[next] === ":";
    const redacted = isKey ? redactText(value) : redactLabelled(label, value, depth);
    if (isKey) label = redacted.length <= MAX_LABEL_LENGTH ? redacted : "";
    out += redacted === value ? literal : JSON.stringify(redacted);
  }

  // The checks look at the body as one text and can see more in it than in its
  // values. What they would still find must not be stored, even if the result
  // is no longer JSON. They read it with one layer of escapes resolved, and
  // with all of them.
  let safe = redactPii(out);
  for (const text of [() => resolveEscapes(safe, 1), () => resolveEscapes(safe)]) {
    const read = text();
    if (checkPii(read).length > 0) safe = redactPii(read);
  }
  return safe;
}

const MAX_LABEL_LENGTH = 100;

/** Entries written before this format keep their text under the entry hash, where it cannot be erased. */
export const FIRST_ERASABLE_HASH_VERSION = 3;

const ERASABLE = `hash_version >= ${FIRST_ERASABLE_HASH_VERSION} AND content_digest IS NOT NULL AND content_erased_at IS NULL`;
const BATCH = 500;

/** Which entries to erase the text of: one, or all written before a moment (ISO 8601, UTC). */
export type ErasureSelection = { id: string } | { before: string };

function where(selection: ErasureSelection): { sql: string; value: string } {
  return "id" in selection
    ? { sql: "id = @value", value: selection.id }
    : { sql: "timestamp < @value", value: selection.before };
}

export interface ErasureCount {
  /** Entries whose text can be erased. */
  erasable: number;
  /** Entries written by a version before 0.7, whose text is part of the entry hash. */
  fixed: number;
}

export function countErasable(db: Database.Database, selection: ErasureSelection): ErasureCount {
  const { sql, value } = where(selection);
  return db.prepare(`
    SELECT COALESCE(SUM(${ERASABLE}), 0) as erasable,
           COALESCE(SUM(hash_version IS NULL OR hash_version < ${FIRST_ERASABLE_HASH_VERSION}), 0) as fixed
    FROM audit_entries WHERE ${sql}
  `).get({ value }) as ErasureCount;
}

/**
 * Erase the text of the selected entries and return how many there were. The
 * entries stay, with everything that is not text. Works in batches, so that a
 * running proxy keeps answering. The text is off the disk only once
 * `purgeErased` returns true.
 */
export async function eraseContent(db: Database.Database, selection: ErasureSelection): Promise<number> {
  const { sql, value } = where(selection);
  const erase = db.prepare(`
    UPDATE audit_entries
    SET request_body = '', response_body = NULL, check_texts = NULL, content_salt = NULL, content_erased_at = @now
    WHERE sequence IN (SELECT sequence FROM audit_entries WHERE ${sql} AND ${ERASABLE} LIMIT ${BATCH})
  `);

  let erased = 0;
  for (;;) {
    const { changes } = erase.run({ value, now: new Date().toISOString() });
    erased += changes;
    if (changes < BATCH) break;
    await new Promise((resolve) => setImmediate(resolve));
  }

  return erased;
}

/**
 * Take erased text out of the files of the database. Until this is done, the
 * write-ahead log holds the pages as they were, or the database file does. It
 * cannot be done while another connection is reading: then the result is false,
 * and it has to be tried again. Waits for `waitMs`, and nothing else runs
 * meanwhile.
 */
export function purgeErased(db: Database.Database, waitMs = 0): boolean {
  const usual = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma(`busy_timeout = ${waitMs}`);
  try {
    const [{ busy }] = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
    return busy === 0;
  } finally {
    db.pragma(`busy_timeout = ${usual}`);
  }
}

const DAY_MS = 86_400_000;
const CHECK_INTERVAL_MS = 3_600_000;
const PURGE_RETRY_MS = 60_000;

/**
 * Erase the text of entries once they are older than `days`: now, and every
 * hour from now on. Returns a function that ends this.
 */
export function startContentRetention(db: Database.Database, days: number): () => void {
  let onDisk = false;
  const purge = (): void => {
    const done = purgeErased(db);
    if (!done && !onDisk) {
      logger.warn("Erased text is still in the files of the audit database, because another program is reading it. Trying again every minute.");
    }
    if (done && onDisk) logger.info("Erased text is out of the files of the audit database");
    onDisk = !done;
  };
  const guarded = (task: () => void | Promise<void>) => async (): Promise<void> => {
    try {
      await task();
    } catch (err) {
      logger.error("Could not erase the text of old audit entries", { error: describeError(err) });
    }
  };

  const run = guarded(async () => {
    const before = new Date(Date.now() - days * DAY_MS).toISOString();
    const erased = await eraseContent(db, { before });
    if (erased > 0) logger.info("Erased the text of old audit entries", { entries: erased, before });
    // Also when there was nothing to erase: an earlier run can have been cut short.
    purge();
  });
  void run();
  const timers = [
    setInterval(run, CHECK_INTERVAL_MS),
    setInterval(guarded(() => { if (onDisk) purge(); }), PURGE_RETRY_MS),
  ];
  for (const timer of timers) timer.unref();
  return () => timers.forEach(clearInterval);
}

export interface FoundEntry {
  id: string;
  timestamp: string;
}

/**
 * The entries whose recorded text contains `wanted`, in capital or small
 * letters. A search in the database itself would miss text that a client sent
 * with escapes: `Müller` can be stored as `M\u00fcller`.
 */
export function* findText(db: Database.Database, wanted: string): Generator<FoundEntry> {
  const plain = (text: string): string => text.normalize("NFC").toLowerCase();
  const target = plain(wanted);
  const rows = db.prepare(`
    SELECT id, timestamp, model, request_body, response_body, check_texts, checks_json FROM audit_entries ORDER BY sequence
  `).iterate() as Iterable<FoundEntry & Record<string, string | null>>;
  for (const row of rows) {
    const texts = [row.model, row.request_body, row.response_body, row.check_texts, row.checks_json].filter((t) => t !== null);
    if (texts.some((text) => readings(text).some((r) => plain(r).includes(target)))) {
      yield { id: row.id, timestamp: row.timestamp };
    }
  }
}
