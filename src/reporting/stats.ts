import type Database from "better-sqlite3";
import { parseContentPackStamp } from "../rules/content-pack.js";
import { describeCheck } from "../analysis/types.js";
import { LIMIT_CHECKS } from "../analysis/pipeline.js";
import { withCheckTexts } from "../logging/entry-content.js";
import {
  checkCertificate, parseSubscriberStamp,
  type CheckOptions, type SubscriberCertificate, type SubscriberStamp,
} from "../attestation/certificate.js";

export interface DateRange {
  from: string; // ISO date
  /** Compared as text with the time of an entry: to include all of a day, it has to end with its last millisecond. */
  to: string;
}

/** The end of a period in words: a day that is included completely is named by its date. */
export function lastDay({ to }: DateRange): string {
  return to.replace("T23:59:59.999Z", "");
}

export interface OverviewStats {
  totalRequests: number;
  flaggedRequests: number;
  /** Refused before they reached the AI provider. */
  blockedRequests: number;
  /** Requests that were answered, and whose answer was not delivered. */
  withheldAnswers: number;
  passedRequests: number;
  errorRequests: number;
  avgRiskScore: number;
  maxRiskScore: number;
  riskDistribution: Record<string, number>;
}

export interface CategoryStat {
  category: string;
  count: number;
  avgScore: number;
  maxScore: number;
  articleRef: string | null;
}

export interface TimeSeriesPoint {
  period: string;
  totalRequests: number;
  flaggedRequests: number;
  avgRiskScore: number;
}

export interface ProviderStat {
  provider: string;
  model: string | null;
  count: number;
  avgRiskScore: number;
}

export interface IncidentRecord {
  id: string;
  timestamp: string;
  riskScore: number;
  riskLevel: string;
  actionTaken: string;
  /** With the action "block": it was the answer that was held back, not the request. */
  answerWithheld: boolean;
  /** The request was refused, and no provider got it. */
  requestRefused: boolean;
  provider: string;
  model: string | null;
  domains: string;
  checksJson: string;
}

/**
 * Whether an entry records an answer that was withheld. The entry hash covers
 * the remark only since version 2: in an older entry it was added later.
 */
const WITHHELD = `COALESCE(action_taken = 'block' AND hash_version >= 2 AND metadata LIKE '%"answerWithheld":true%', 0)`;

/**
 * Whether an entry records a request that was refused, so that no provider got
 * it. Versions before 0.8 also wrote "block" for an answer that scored for
 * blocking and was delivered: such an entry names the model that gave it, or
 * at least has the answer.
 */
const REFUSED = `(action_taken = 'block' AND model IS NULL AND response_body IS NULL AND NOT ${WITHHELD})`;

export function getOverviewStats(db: Database.Database, range: DateRange): OverviewStats {
  const row = db.prepare(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN risk_score > 0 THEN 1 ELSE 0 END) as flagged,
      SUM(${REFUSED}) as blocked,
      SUM(${WITHHELD}) as withheld,
      SUM(CASE WHEN action_taken = 'pass' THEN 1 ELSE 0 END) as passed,
      SUM(CASE WHEN action_taken = 'error' THEN 1 ELSE 0 END) as errors,
      COALESCE(AVG(risk_score), 0) as avg_score,
      COALESCE(MAX(risk_score), 0) as max_score
    FROM audit_entries
    WHERE timestamp >= @from AND timestamp <= @to
  `).get({ from: range.from, to: range.to }) as Record<string, number>;

  const levels = db.prepare(`
    SELECT risk_level, COUNT(*) as count
    FROM audit_entries
    WHERE timestamp >= @from AND timestamp <= @to
    GROUP BY risk_level
  `).all({ from: range.from, to: range.to }) as Array<{ risk_level: string; count: number }>;

  const riskDistribution: Record<string, number> = {};
  for (const l of levels) {
    riskDistribution[l.risk_level] = l.count;
  }

  return {
    totalRequests: row.total,
    flaggedRequests: row.flagged,
    blockedRequests: row.blocked,
    withheldAnswers: row.withheld,
    passedRequests: row.passed,
    errorRequests: row.errors,
    avgRiskScore: Math.round(row.avg_score * 100) / 100,
    maxRiskScore: row.max_score,
    riskDistribution,
  };
}

const LIMITS = LIMIT_CHECKS.map((name) => `'${name}'`).join(", ");

/**
 * The findings of the entries of a period, one row each. They are read from the
 * entries, where the hash covers them. Versions before 0.7 also wrote them to a
 * table of their own, `check_details`, which nothing protects. A check without a
 * score found nothing, and one that says what the checks could not do is no
 * finding with any score: see `getLimits`.
 */
const CHECKS = `
  SELECT
    CASE WHEN details LIKE '[_%]%' THEN substr(details, 2, instr(details, ']') - 2) ELSE name END as category,
    score,
    articleRef
  FROM (
    SELECT
      json_extract(item.value, '$.check') as name,
      json_extract(item.value, '$.details') as details,
      json_extract(item.value, '$.riskScore') as score,
      json_extract(item.value, '$.articleRef') as articleRef
    FROM audit_entries, json_each(CASE WHEN json_valid(checks_json) THEN checks_json ELSE '[]' END) as item
    WHERE timestamp >= @from AND timestamp <= @to AND checks_json <> '[]'
  )
  WHERE score > 0 AND name NOT IN (${LIMITS})
`;

/** What the checks of a period could not do, and in how many entries. */
export function getLimits(db: Database.Database, range: DateRange): Array<{ check: string; entries: number }> {
  return db.prepare(`
    SELECT json_extract(item.value, '$.check') as "check", COUNT(DISTINCT sequence) as entries
    FROM audit_entries, json_each(CASE WHEN json_valid(checks_json) THEN checks_json ELSE '[]' END) as item
    WHERE timestamp >= @from AND timestamp <= @to AND checks_json <> '[]' AND json_extract(item.value, '$.check') IN (${LIMITS})
    GROUP BY "check"
    ORDER BY entries DESC, "check"
  `).all({ from: range.from, to: range.to }) as Array<{ check: string; entries: number }>;
}

export function getTopCategories(db: Database.Database, range: DateRange, limit = 20): CategoryStat[] {
  return db.prepare(`
    SELECT
      category,
      COUNT(*) as count,
      ROUND(AVG(score), 2) as avgScore,
      MAX(score) as maxScore,
      articleRef
    FROM (${CHECKS})
    GROUP BY category
    ORDER BY count DESC, category
    LIMIT @limit
  `).all({ from: range.from, to: range.to, limit }) as CategoryStat[];
}

export function getTimeSeries(db: Database.Database, range: DateRange, granularity: "hour" | "day" = "day"): TimeSeriesPoint[] {
  const fmt = granularity === "hour" ? "%Y-%m-%dT%H:00:00" : "%Y-%m-%d";

  return db.prepare(`
    SELECT
      strftime('${fmt}', timestamp) as period,
      COUNT(*) as totalRequests,
      SUM(CASE WHEN risk_score > 0 THEN 1 ELSE 0 END) as flaggedRequests,
      ROUND(AVG(risk_score), 2) as avgRiskScore
    FROM audit_entries
    WHERE timestamp >= @from AND timestamp <= @to
    GROUP BY period
    ORDER BY period ASC
  `).all({ from: range.from, to: range.to }) as TimeSeriesPoint[];
}

export function getProviderStats(db: Database.Database, range: DateRange): ProviderStat[] {
  return db.prepare(`
    SELECT
      provider,
      model,
      COUNT(*) as count,
      ROUND(AVG(risk_score), 2) as avgRiskScore
    FROM audit_entries
    WHERE timestamp >= @from AND timestamp <= @to
    GROUP BY provider, model
    ORDER BY count DESC
  `).all({ from: range.from, to: range.to }) as ProviderStat[];
}

export function getTopArticleViolations(db: Database.Database, range: DateRange, limit = 15): Array<{ articleRef: string; count: number; avgScore: number }> {
  return db.prepare(`
    SELECT
      articleRef,
      COUNT(*) as count,
      ROUND(AVG(score), 2) as avgScore
    FROM (${CHECKS})
    WHERE articleRef <> ''
    GROUP BY articleRef
    ORDER BY count DESC, articleRef
    LIMIT @limit
  `).all({ from: range.from, to: range.to, limit }) as Array<{ articleRef: string; count: number; avgScore: number }>;
}

export function getIncidents(db: Database.Database, range: DateRange): IncidentRecord[] {
  const rows = db.prepare(`
    SELECT id, timestamp, risk_score as riskScore, risk_level as riskLevel,
           action_taken as actionTaken, ${WITHHELD} as answerWithheld, ${REFUSED} as requestRefused, provider, model, domains, checks_json as checksJson,
           check_texts as checkTexts
    FROM audit_entries
    WHERE timestamp >= @from AND timestamp <= @to
      AND (action_taken = 'block' OR risk_score >= 7 OR metadata LIKE '%"scoredForBlocking":true%')
    ORDER BY timestamp DESC
  `).all({ from: range.from, to: range.to }) as Array<
    Omit<IncidentRecord, "answerWithheld" | "requestRefused"> & { answerWithheld: number; requestRefused: number; checkTexts: string | null }
  >;

  // The quoted text is stored apart from the checks. Entries without any, among
  // them all entries written before 0.7, are returned as stored.
  return rows.map(({ checkTexts, ...row }) => ({
    ...row,
    answerWithheld: row.answerWithheld === 1,
    requestRefused: row.requestRefused === 1,
    checksJson: checkTexts === null ? row.checksJson : JSON.stringify(
      withCheckTexts(row.checksJson, checkTexts).map((c) => ({ ...c, details: describeCheck(c) })),
    ),
  }));
}

export interface ContentUsage {
  /** Null for entries written before 0.7, which hold the full text. */
  mode: string | null;
  entries: number;
  /** How many of them had their text erased later. */
  erased: number;
}

/** How much of the text of the interactions the entries of a period hold. */
export function getContentUsage(db: Database.Database, range: DateRange): ContentUsage[] {
  return db.prepare(`
    SELECT content_mode as mode, COUNT(*) as entries, COUNT(content_erased_at) as erased
    FROM audit_entries
    WHERE timestamp >= @from AND timestamp <= @to
    GROUP BY content_mode
    ORDER BY entries DESC
  `).all({ from: range.from, to: range.to }) as ContentUsage[];
}

export interface ContentPackUsage {
  /** Pack name, or null for entries written before content stamping existed. */
  name: string | null;
  version: string | null;
  status: string | null;
  digest: string | null;
  entries: number;
  firstSeen: string;
  lastSeen: string;
}

/** Rule content recorded on the audit entries of a period, read from the hash-chained log itself. */
export function getContentPackUsage(db: Database.Database, range: DateRange): ContentPackUsage[] {
  const rows = db.prepare(`
    SELECT
      content_pack as stamp,
      COUNT(*) as entries,
      MIN(timestamp) as firstSeen,
      MAX(timestamp) as lastSeen
    FROM audit_entries
    WHERE timestamp >= @from AND timestamp <= @to
    GROUP BY content_pack
    ORDER BY firstSeen ASC
  `).all({ from: range.from, to: range.to }) as Array<{
    stamp: string | null;
    entries: number;
    firstSeen: string;
    lastSeen: string;
  }>;

  return rows.map((row) => {
    const stamp = parseContentPackStamp(row.stamp);
    return {
      name: stamp?.name ?? null,
      version: stamp?.version ?? null,
      status: stamp?.status ?? null,
      digest: stamp?.digest ?? null,
      entries: row.entries,
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
    };
  });
}

export function getFullStats(db: Database.Database, range: DateRange) {
  return {
    period: range,
    overview: getOverviewStats(db, range),
    topCategories: getTopCategories(db, range),
    topArticles: getTopArticleViolations(db, range),
    timeSeries: getTimeSeries(db, range),
    providers: getProviderStats(db, range),
    incidents: getIncidents(db, range),
  };
}

export interface SubscriberUsage {
  /** What the entries recorded, or null for entries written without a subscriber certificate. */
  stamp: SubscriberStamp | null;
  /**
   * The certificate, if the one stored with the log under the recorded digest
   * is signed by a trusted Aulite key, was issued for this deployment's key and
   * covers the dates of the entries. Null means the name in the stamp is not
   * attested: `problem` says why.
   */
  certificate: SubscriberCertificate | null;
  /** The stored certificate text and signature, for independent verification. */
  file: { certificate: string; signature: string } | null;
  problem: string | null;
  entries: number;
  firstSeen: string;
  lastSeen: string;
}

/**
 * Whose evidence the audit entries of a period are, read from the hash-chained
 * log. The recorded name is not taken on trust: the certificate stored with
 * the log is checked again against the publisher keys and against the key of
 * the deployment asking (`options.deploymentKey`).
 *
 * The caller must have verified the hash chain: the records read here are only
 * as good as the chain that covers them.
 */
export function getSubscriberUsage(db: Database.Database, range: DateRange, options: CheckOptions = {}): SubscriberUsage[] {
  const rows = db.prepare(`
    SELECT
      -- Entries in the older hash format cannot carry a subscriber record.
      CASE WHEN hash_version IS NULL THEN NULL ELSE subscriber END as stamp,
      COUNT(*) as entries,
      MIN(timestamp) as firstSeen,
      MAX(timestamp) as lastSeen
    FROM audit_entries
    WHERE timestamp >= @from AND timestamp <= @to
    GROUP BY stamp
    ORDER BY firstSeen ASC
  `).all({ from: range.from, to: range.to }) as Array<{
    stamp: string | null;
    entries: number;
    firstSeen: string;
    lastSeen: string;
  }>;

  const findCertificate = db.prepare("SELECT certificate, signature FROM subscriber_certificates WHERE digest = ?");

  return rows.map((row) => {
    const usage = { entries: row.entries, firstSeen: row.firstSeen, lastSeen: row.lastSeen };
    if (row.stamp === null) return { stamp: null, certificate: null, file: null, problem: null, ...usage };

    const stamp = parseSubscriberStamp(row.stamp);
    if (!stamp) {
      return { stamp: null, certificate: null, file: null, problem: "the subscriber record of these entries cannot be read", ...usage };
    }

    const stored = findCertificate.get(stamp.digest) as { certificate: string; signature: string } | undefined;
    if (!stored) {
      return { stamp, certificate: null, file: null, problem: "the certificate is not stored with the audit log", ...usage };
    }

    const checked = checkCertificate(stored, options);
    // Signed by Aulite and issued for this deployment's key. Whether it is in
    // force today does not matter here; whether it was when the entries were
    // written is checked below.
    const signed = checked.status === "verified" || checked.status === "expired" || checked.status === "not-yet-valid";
    // The stamp is covered by the entry hash; the certificate must be the one it names.
    const matches =
      checked.digest === stamp.digest &&
      checked.certificate?.serial === stamp.serial &&
      checked.certificate?.subscriber === stamp.subscriber;

    if (!signed || !matches || !checked.certificate) {
      const problem = !signed
        ? checked.problem ?? "the certificate is not signed by a trusted Aulite key"
        : "the stored certificate is not the one these entries name";
      return { stamp, certificate: null, file: null, problem, ...usage };
    }
    // What an entry says about the certificate must agree with its own date:
    // "valid" inside the period, "expired" only after its end.
    const firstDay = row.firstSeen.slice(0, 10);
    const lastDay = row.lastSeen.slice(0, 10);
    const { issuedAt, validUntil } = checked.certificate;
    if (stamp.status === "verified" && (firstDay < issuedAt || lastDay > validUntil)) {
      return { stamp, certificate: null, file: null, problem: "entries are dated outside the certificate's validity period", ...usage };
    }
    if (stamp.status === "expired" && firstDay <= validUntil) {
      return { stamp, certificate: null, file: null, problem: "entries recorded as written after the certificate expired are dated before its end", ...usage };
    }
    return { stamp, certificate: checked.certificate, file: stored, problem: null, ...usage };
  });
}
