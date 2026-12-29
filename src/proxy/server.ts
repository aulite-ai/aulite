import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync } from "node:fs";
import { resolve, dirname as pathDirname } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual, createHash } from "node:crypto";
import type { AuliteConfig } from "../config/types.js";
import type { AuditEntry, AuditLog } from "../logging/audit-log.js";
import { forwardRequest } from "./forwarder.js";
import { parseRequest } from "./provider.js";
import { forwardStreamingRequest } from "./stream.js";
import { CHECKS_UNFINISHED, runPipeline } from "../analysis/pipeline.js";
import { checkLimitMs, poolFor } from "../analysis/worker-pool.js";
import { recordWithoutText } from "../logging/entry-content.js";
import {
  readCertificate, certificateAt, subscriberStamp, deploymentKeyOf, signReportStatement, type CheckOptions,
} from "../attestation/certificate.js";
import { loadSigningKey, DEFAULT_KEY_PATH } from "../logging/anchor.js";
import { describeCheck, scoreToLevel, type CheckResult } from "../analysis/types.js";
import { loadRulePacks, resolveRulesDir } from "../rules/loader.js";
import { getContentPack, contentPackStamp } from "../rules/content-pack.js";
import { getFullStats, type DateRange } from "../reporting/stats.js";
import { generateAuditReport } from "../reporting/audit-report.js";
import { generateFriaReport } from "../reporting/fria-report.js";
import { generateIncidentReport } from "../reporting/incident-report.js";
import { generateMonitoringReport } from "../reporting/monitoring-report.js";
import { describeError } from "../utils/errors.js";
import { logger, logRequest } from "../utils/logger.js";

const __serverDir = pathDirname(fileURLToPath(import.meta.url));
const rateBuckets = new Map<string, { count: number; windowStart: number }>();

function safeCompare(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

function bufferPdf(pdf: PDFKit.PDFDocument): Promise<Buffer> {
  const chunks: Buffer[] = [];
  pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
  return new Promise((resolve) => {
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

/** A date, optionally with a time, as accepted in the `from` and `to` query parameters. */
const DATE_PARAM = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z?)?$/;

/**
 * The checks of an answered request. The analysis after the answer covers the
 * request again, together with the response, so what the patterns found in the
 * request is in it already. The judge is asked anew each time and can say
 * something else, so both of its verdicts are kept. If the second analysis did
 * not finish, what only the first one found is kept as well. If only the first
 * one did not, the entry says so: the request was forwarded like that.
 */
function mergeChecks(pre: CheckResult[], post: CheckResult[]): CheckResult[] {
  const kind = ({ check, details }: CheckResult): string => `${check} ${details.replace(/^((?:\[[^\]]*\] Matched|Found) )\d+/, "$1")}`;
  const again = new Set(post.map(kind));
  const complete = !post.some((c) => c.check === CHECKS_UNFINISHED);
  const kept = pre.filter((c) => {
    if (c.check === CHECKS_UNFINISHED) return complete;
    return (c.check !== "pii" && c.check !== "keywords") || (!complete && !again.has(kind(c)));
  });
  return [...kept, ...post];
}

/** The action recorded for an answer that the client received: whatever was found in it, it was not blocked. */
function actionAfterDelivery(pre: string, post: string): "warn" | "pass" {
  return pre === "pass" && post === "pass" ? "pass" : "warn";
}

export function createServer(
  config: AuliteConfig,
  auditLog: AuditLog,
  version = "0.0.0",
  certificateOptions: CheckOptions = {},
): Hono {
  const app = new Hono();
  const domains = config.analysis.domains;
  const contentPack = getContentPack(resolveRulesDir(config.analysis.rulesDir));
  auditLog.setContentPack(contentPackStamp(contentPack));
  const logContent = config.logging.content ?? "full";
  auditLog.setContentMode(logContent);

  // Whose evidence this is. A certificate only counts together with the
  // deployment's own signing key, which it names. Read once; judged again at
  // every entry, because a certificate can expire while the server runs.
  const signingKey = config.subscriber?.certificate ? loadSigningKey(config.anchor?.keyPath ?? DEFAULT_KEY_PATH) : null;
  const attestation: CheckOptions = {
    ...certificateOptions,
    deploymentKey: signingKey ? deploymentKeyOf(signingKey.publicKey) : null,
  };
  const certificate = readCertificate(config.subscriber?.certificate, attestation);
  if (certificate.digest && certificate.file && (certificate.status === "verified" || certificate.status === "expired")) {
    auditLog.rememberCertificate(certificate.digest, certificate.file);
  }
  auditLog.setSubscriber((at) => subscriberStamp(certificateAt(certificate, at)));

  /**
   * Redacting runs patterns over the text, which this thread must not wait for.
   * An entry is written in any case, if need be without the text.
   */
  async function prepared(entry: AuditEntry): Promise<AuditEntry> {
    if (logContent !== "redacted") return entry;
    const interaction = {
      requestBody: entry.requestBody,
      responseBody: entry.responseBody,
      checks: JSON.parse(entry.checksJson ?? "[]") as CheckResult[],
    };
    const { recorded, stopped } = await poolFor(config).run({ kind: "record", mode: logContent, interaction }, checkLimitMs(config));
    if (!recorded) logger.error("A text could not be redacted and is not recorded", { stopped });
    return { ...entry, recorded: recorded ?? recordWithoutText(interaction) };
  }

  async function appendAuditError(requestBody: string): Promise<void> {
    auditLog.append(await prepared({
      requestBody,
      responseBody: null,
      provider: config.provider.default,
      model: null,
      actionTaken: "error",
      domains,
    }));
  }

  /**
   * Entries of streamed answers that could not be written when the answer was
   * complete. The client has the answer then, so the entry must not be lost: no
   * further request is forwarded until these are in the log.
   */
  const unwritten: AuditEntry[] = [];

  function writeUnwritten(): void {
    while (unwritten.length > 0) {
      const entry = unwritten[0];
      try {
        auditLog.append(entry);
      } catch (err) {
        const code = String((err as { code?: unknown }).code);
        if (code.startsWith("SQLITE_") && code !== "SQLITE_TOOBIG") throw err;
        // The database is there and it is this entry that cannot be written. Its facts can.
        logger.error("Could not write the text of a delivered answer to the audit log", { error: describeError(err) });
        const checks = (JSON.parse(entry.checksJson ?? "[]") as CheckResult[])
          .map(({ flaggedContent: _quote, reasoning: _reasoning, ...facts }) => facts);
        auditLog.append({
          ...entry,
          recorded: undefined,
          requestBody: "",
          responseBody: null,
          checksJson: JSON.stringify(checks),
          metadata: JSON.stringify({ ...JSON.parse(entry.metadata ?? "{}"), textNotWritten: true }),
        });
      }
      unwritten.shift();
    }
  }

  function recordDeliveredAnswer(entry: AuditEntry): void {
    if (unwritten.length === 0) {
      try {
        auditLog.append(entry);
        return;
      } catch {
        // Tried again below, and before the next request.
      }
    }
    unwritten.push({ ...entry, metadata: JSON.stringify({ ...JSON.parse(entry.metadata ?? "{}"), answeredAt: new Date().toISOString() }) });
    try {
      writeUnwritten();
    } catch (err) {
      logger.error("The audit log cannot be written. No request is forwarded until it can.", {
        error: describeError(err), unwrittenEntries: unwritten.length,
      });
    }
  }

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    logger.error("Request failed", { error: describeError(err) });
    return c.json({ error: { message: "Internal error", type: "internal_error" } }, 500);
  });

  const maxBodyMb = config.server.maxBodyMb ?? 10;
  app.use("*", bodyLimit({ maxSize: maxBodyMb * 1024 * 1024 }));

  if (config.auth?.apiKeys?.length) {
    const validateKey = (key: string | undefined): boolean => {
      if (!key) return false;
      return config.auth!.apiKeys.some((valid) => safeCompare(key, valid));
    };

    app.use("/v1/*", async (c, next) => {
      const key = c.req.header("x-api-key") ?? c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
      if (!validateKey(key)) {
        return c.json({ error: { message: "Invalid or missing API key", type: "authentication_error" } }, 401);
      }
      return next();
    });

    app.use("/api/*", async (c, next) => {
      const key = c.req.header("x-api-key") ?? c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
      if (!validateKey(key)) {
        return c.json({ error: { message: "Invalid or missing API key", type: "authentication_error" } }, 401);
      }
      return next();
    });
  }

  if (config.rateLimit?.requestsPerMinute) {
    const maxRpm = config.rateLimit.requestsPerMinute;

    setInterval(() => {
      const cutoff = Date.now() - 120_000;
      for (const [key, bucket] of rateBuckets) {
        if (bucket.windowStart < cutoff) rateBuckets.delete(key);
      }
    }, 300_000).unref();

    app.use("/v1/*", async (c, next) => {
      const clientKey = c.req.header("x-api-key") ?? "anonymous";
      const now = Date.now();
      const bucket = rateBuckets.get(clientKey);

      if (!bucket || now - bucket.windowStart > 60_000) {
        rateBuckets.set(clientKey, { count: 1, windowStart: now });
      } else if (bucket.count >= maxRpm) {
        return c.json({ error: { message: `Rate limit exceeded (${maxRpm} requests/minute)`, type: "rate_limit_error" } }, 429);
      } else {
        bucket.count++;
      }
      return next();
    });
  }

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
  });

  app.get("/health", (c) => {
    const stats = auditLog.getStats();
    const { rules } = loadRulePacks(domains, config.analysis.rulesDir);
    return c.json({
      status: "ok",
      version,
      mode: config.analysis.mode,
      domains,
      rulesLoaded: rules.length,
      contentPack: {
        name: contentPack.name,
        version: contentPack.version,
        status: contentPack.status,
        digest: contentPack.digest,
        manifestDigest: contentPack.manifestDigest,
        reviewedAt: contentPack.reviewedAt,
      },
      // The status only: this endpoint needs no key, and the name of the organisation is not public.
      subscriberCertificate: certificateAt(certificate, new Date()).status,
      auditEntries: stats.total,
      unwrittenEntries: unwritten.length,
      logContent,
      contentRetentionDays: config.logging.contentRetentionDays ?? null,
      checkTimeoutSeconds: checkLimitMs(config) / 1000,
      maxBodyMb,
      auth: !!config.auth?.apiKeys?.length,
      rateLimit: config.rateLimit?.requestsPerMinute ?? null,
    });
  });

  app.get("/verify", (c) => {
    const result = auditLog.verify();
    return c.json(result, result.valid ? 200 : (500 as 200));
  });

  app.post("/v1/chat/completions", async (c) => {
    const startTime = performance.now();
    const requestBody = await c.req.text();

    try {
      writeUnwritten();
    } catch {
      return c.json({ error: { message: "The audit log cannot be written; no request is forwarded", type: "audit_unavailable" } }, 503);
    }

    const request = parseRequest(requestBody);
    if (!request) {
      await appendAuditError(requestBody);
      return c.json({ error: { message: "The request body must be a JSON object", type: "invalid_request_error" } }, 400);
    }
    const isStreaming = request.stream === true;

    const preAnalysis = await runPipeline(requestBody, null, config);

    if (preAnalysis.action === "block") {
      logRequest({
        method: "POST", path: "/v1/chat/completions", status: 403,
        elapsed: `${(performance.now() - startTime).toFixed(0)}ms`,
        score: preAnalysis.overallScore, level: preAnalysis.overallLevel,
        action: "block", checks: preAnalysis.checks.length,
      });

      auditLog.append(await prepared({
        requestBody,
        responseBody: null,
        provider: config.provider.default,
        model: null,
        riskScore: preAnalysis.overallScore,
        riskLevel: preAnalysis.overallLevel,
        actionTaken: "block",
        checksJson: JSON.stringify(preAnalysis.checks),
        domains,
      }));

      return c.json({
        error: {
          message: "Request blocked by Aulite compliance proxy",
          type: "compliance_violation",
          details: preAnalysis.checks.map((ch) => ({
            check: ch.check, score: ch.riskScore, details: describeCheck(ch), articleRef: ch.articleRef,
          })),
        },
      }, 403);
    }

    if (isStreaming) {
      try {
        const { stream, provider, model, contentPromise } = await forwardStreamingRequest(requestBody, c.req.raw.headers, config);

        auditLog.expect(contentPromise.then(async (responseText) => {
          const postAnalysis = await runPipeline(requestBody, responseText, config).catch((err: unknown) => {
            logger.error("Could not analyse a streamed answer", { error: describeError(err) });
            return null;
          });
          if (!postAnalysis) {
            recordDeliveredAnswer(await prepared({
              requestBody, responseBody: responseText, provider, model,
              riskScore: preAnalysis.overallScore, riskLevel: preAnalysis.overallLevel, actionTaken: preAnalysis.action,
              checksJson: JSON.stringify(preAnalysis.checks), domains,
              metadata: JSON.stringify({ answerNotAnalysed: true }),
            }));
            return;
          }

          const finalScore = Math.max(preAnalysis.overallScore, postAnalysis.overallScore);
          const finalChecks = mergeChecks(preAnalysis.checks, postAnalysis.checks);
          const finalLevel = scoreToLevel(finalScore);
          const finalAction = actionAfterDelivery(preAnalysis.action, postAnalysis.action);

          recordDeliveredAnswer(await prepared({
            requestBody, responseBody: responseText, provider, model,
            riskScore: finalScore, riskLevel: finalLevel, actionTaken: finalAction,
            checksJson: JSON.stringify(finalChecks), domains,
          }));

          logRequest({
            method: "POST", path: "/v1/chat/completions", status: 200,
            elapsed: `${(performance.now() - startTime).toFixed(0)}ms`,
            score: finalScore, level: finalLevel, action: finalAction, checks: finalChecks.length,
          });
        }).catch((err) => logger.error("Async audit failed", { error: describeError(err) })));

        return new Response(stream, {
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" },
        });
      } catch (err) {
        logger.error("Streaming proxy error", { error: describeError(err) });
        await appendAuditError(requestBody);
        return c.json({ error: { message: "Proxy error", type: "proxy_error" } }, 502);
      }
    }

    try {
      const { responseBody, statusCode, provider, model } = await forwardRequest(requestBody, c.req.raw.headers, config);
      const postAnalysis = await runPipeline(requestBody, responseBody, config);

      const finalScore = Math.max(preAnalysis.overallScore, postAnalysis.overallScore);
      const finalChecks = mergeChecks(preAnalysis.checks, postAnalysis.checks);
      const finalLevel = scoreToLevel(finalScore);
      const finalAction = actionAfterDelivery(preAnalysis.action, postAnalysis.action);

      auditLog.append(await prepared({
        requestBody, responseBody, provider, model,
        riskScore: finalScore, riskLevel: finalLevel, actionTaken: finalAction,
        checksJson: JSON.stringify(finalChecks), domains,
      }));

      logRequest({
        method: "POST", path: "/v1/chat/completions", status: statusCode,
        elapsed: `${(performance.now() - startTime).toFixed(0)}ms`,
        score: finalScore, level: finalLevel, action: finalAction, checks: finalChecks.length,
      });

      return c.body(responseBody, statusCode as 200, { "Content-Type": "application/json" });
    } catch (err) {
      logger.error("Proxy error", { error: describeError(err) });
      await appendAuditError(requestBody);
      return c.json({ error: { message: "Proxy error", type: "proxy_error" } }, 502);
    }
  });

  function parseDateRange(c: { req: { query: (key: string) => string | undefined } }): DateRange {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000);
    // The period ends up in file names, in report text and in a signed
    // statement: anything that is not a date is ignored.
    const date = (value: string | undefined) => (value && DATE_PARAM.test(value) ? value : undefined);
    return {
      from: date(c.req.query("from")) ?? thirtyDaysAgo.toISOString().split("T")[0],
      to: date(c.req.query("to")) ?? now.toISOString().split("T")[0] + "T23:59:59",
    };
  }

  app.get("/api/stats", (c) => {
    const range = parseDateRange(c);
    return c.json(getFullStats(auditLog.getDatabase(), range));
  });

  app.get("/api/reports/:type", async (c) => {
    const range = parseDateRange(c);
    const type = c.req.param("type");
    const db = auditLog.getDatabase();

    let pdf: PDFKit.PDFDocument;
    let filename: string;

    switch (type) {
      case "audit":
        pdf = generateAuditReport(db, range, {
          ...attestation,
          signStatement: signingKey ? (statement) => signReportStatement(statement, signingKey.privateKey) : undefined,
        });
        filename = `aulite-audit-report-${range.from}.pdf`;
        break;
      case "fria":
        pdf = generateFriaReport(db, range, c.req.query("description"));
        filename = `aulite-fria-draft-${range.from}.pdf`;
        break;
      case "incidents":
        pdf = generateIncidentReport(db, range);
        filename = `aulite-incidents-${range.from}.pdf`;
        break;
      case "monitoring":
        pdf = generateMonitoringReport(db, range);
        filename = `aulite-monitoring-${range.from}.pdf`;
        break;
      default:
        return c.json({ error: { message: "Unknown report type", type: "invalid_request_error" } }, 404);
    }

    const buffer = await bufferPdf(pdf);
    return c.body(buffer, 200, {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
    });
  });

  app.all("/v1/*", (c) => {
    return c.json({ error: { message: `Unsupported endpoint: ${c.req.method} ${c.req.path}`, type: "invalid_request_error" } }, 404);
  });

  const dashPaths = [
    resolve(__serverDir, "../dashboard/dist"),
    resolve(__serverDir, "dashboard"),
    resolve(process.cwd(), "dashboard/dist"),
  ];
  const dashDir = dashPaths.find((d) => existsSync(resolve(d, "index.html")));

  if (dashDir) {
    const relRoot = dashDir.startsWith(process.cwd())
      ? dashDir.slice(process.cwd().length + 1) + "/"
      : dashDir + "/";

    app.use("/assets/*", serveStatic({ root: relRoot }));
    app.use("*", serveStatic({ root: relRoot }));
    app.get("*", serveStatic({ root: relRoot, path: "/index.html" }));

    logger.debug("Dashboard enabled", { path: dashDir });
  }

  return app;
}
