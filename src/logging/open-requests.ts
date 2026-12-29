import type { CheckResult } from "../analysis/types.js";
import { describeError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import type { AuditEntry, AuditLog } from "./audit-log.js";

/** A request that has no entry yet. Only its first entry counts. */
export interface OpenRequest {
  /** Whether it is still without an entry. */
  pending(): boolean;
  /** Write its entry. Fails if the database does, and if the request has an entry already. */
  write(entry: AuditEntry): void;
  /** Write its entry, or keep it until the database takes it. */
  record(entry: AuditEntry): void;
}

/**
 * The requests that have no entry in the audit log yet. A provider may have
 * their text already, the one of the judge even before the first analysis is
 * done, so each of them gets an entry in any case: one that the database
 * refuses is kept, and no further request is forwarded until it is written.
 * When the server stops, the rest is recorded as far as it is known.
 */
export class OpenRequests {
  private readonly open = new Map<OpenRequest, () => AuditEntry>();
  private readonly unwritten: AuditEntry[] = [];
  private stopping = false;

  constructor(private readonly auditLog: Pick<AuditLog, "append" | "getDatabase">) {}

  /** How many entries wait for the database to take them. */
  get unwrittenEntries(): number {
    return this.unwritten.length;
  }

  /** Why no request may be forwarded now, or null. */
  refusal(): "stopping" | "unwritable" | null {
    if (this.stopping) return "stopping";
    return this.refusedByDatabase() === null ? null : "unwritable";
  }

  /** Register a request before any analysis. `soFar` is its entry if the server stops before it is recorded. */
  start(soFar: () => AuditEntry): OpenRequest {
    const request: OpenRequest = {
      pending: () => this.open.has(request),
      write: (entry) => {
        if (!this.open.has(request)) throw new Error("The request has an entry in the audit log already");
        if (this.stopping && this.unwritten.length > 0) throw new Error("The audit log cannot be written");
        this.auditLog.append(entry);
        this.open.delete(request);
      },
      record: (entry) => {
        if (this.open.delete(request)) this.writeOrKeep(entry);
      },
    };
    this.open.set(request, soFar);
    return request;
  }

  /**
   * Let no further request start, and wait for the entries of those under way,
   * for at most `limitMs`. Then write what is known of the others. `lost` is how
   * many could not be written.
   */
  async finish(limitMs: number): Promise<{ cutShort: number; lost: number }> {
    this.stopping = true;
    // While another program has the database locked, each attempt waits for it: try often, not long.
    this.auditLog.getDatabase().pragma("busy_timeout = 100");
    const deadline = Date.now() + limitMs;
    const done = (): boolean => this.open.size === 0 && this.refusedByDatabase() === null;
    while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));

    const rest = [...this.open];
    for (const [request, soFar] of rest) request.record(soFar());
    this.refusedByDatabase();
    return { cutShort: rest.length, lost: this.unwritten.length };
  }

  /** Try to write what the database has refused. Returns its error if it still does. */
  private refusedByDatabase(): unknown {
    try {
      this.writeUnwritten();
      return null;
    } catch (err) {
      return err;
    }
  }

  private writeOrKeep(entry: AuditEntry): void {
    if (this.unwritten.length === 0) {
      try {
        this.auditLog.append(entry);
        return;
      } catch {
        // Tried again below, and before the next request.
      }
    }
    // The entry will have the time when it is written.
    const time = { [entry.actionTaken === "error" ? "failedAt" : "answeredAt"]: new Date().toISOString() };
    this.unwritten.push({ ...entry, metadata: JSON.stringify({ ...JSON.parse(entry.metadata ?? "{}"), ...time }) });
    if (this.stopping) return; // `finish` tries again
    const err = this.refusedByDatabase();
    if (err !== null) {
      logger.error("The audit log cannot be written. No request is forwarded until it can.", {
        error: describeError(err), unwrittenEntries: this.unwritten.length,
      });
    }
  }

  private writeUnwritten(): void {
    while (this.unwritten.length > 0) {
      const entry = this.unwritten[0];
      try {
        this.auditLog.append(entry);
      } catch (err) {
        const code = String((err as { code?: unknown }).code);
        if (code.startsWith("SQLITE_") && code !== "SQLITE_TOOBIG") throw err;
        // The database is there and it is this entry that cannot be written. Its facts can.
        logger.error("Could not write the text of a request to the audit log", { error: describeError(err) });
        const checks = (JSON.parse(entry.checksJson ?? "[]") as CheckResult[])
          .map(({ flaggedContent: _quote, reasoning: _reasoning, ...facts }) => facts);
        this.auditLog.append({
          ...entry,
          recorded: undefined,
          requestBody: "",
          responseBody: null,
          checksJson: JSON.stringify(checks),
          metadata: JSON.stringify({ ...JSON.parse(entry.metadata ?? "{}"), textNotWritten: true }),
        });
      }
      this.unwritten.shift();
    }
  }
}
