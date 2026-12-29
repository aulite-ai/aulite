import { Hono, type Context } from "hono";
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
import { describeCheck, scoreToLevel, type CheckResult, type RiskResult } from "../analysis/types.js";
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
 * request again, together with the response, so most of what the patterns found
 * in the request is in it already. What is not stays: an answer can take away
 * the context that a pattern asks for, and a second analysis can be cut short.
 * The judge is asked anew each time, so both of its verdicts are kept.
 */
function mergeChecks(pre: CheckResult[], post: CheckResult[]): CheckResult[] {
  const byPattern = ({ check }: CheckResult): boolean => ["pii", "keywords", CHECKS_UNFINISHED].includes(check);
  const kind = ({ check, riskScore, details }: CheckResult): string =>
    check === CHECKS_UNFINISHED ? check : `${check} ${riskScore} ${details.replace(/^((?:\[[^\]]*\] Matched|Found) )\d+/, "$1")}`;
  const again = new Set(post.filter(byPattern).map(kind));
  return [...pre.filter((c) => !byPattern(c) || !again.has(kind(c))), ...post];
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

  /** The same without waiting, for an entry that cannot wait: in redacted mode its text is left out. */
  function preparedNow(entry: AuditEntry): AuditEntry {
    if (logContent !== "redacted") return entry;
    const { requestBody, responseBody } = entry;
    return { ...entry, recorded: recordWithoutText({ requestBody, responseBody, checks: JSON.parse(entry.checksJson ?? "[]") }) };
  }

  const failed = (requestBody: string): AuditEntry => ({
    requestBody,
    responseBody: null,
    provider: config.provider.default,
    model: null,
    actionTaken: "error",
    domains,
  });

  /** Nothing is forwarded while its entry could not be written, or when the server is about to stop. */
  function refusal(c: Context): Response | null {
    const reason = auditLog.requests.refusal();
    if (reason === null) return null;
    if (reason === "stopping") c.header("Connection", "close");
    return c.json({
      error: reason === "stopping"
        ? { message: "The proxy is stopping; no request is forwarded", type: "server_stopping" }
        : { message: "The audit log cannot be written; no request is forwarded", type: "audit_unavailable" },
    }, 503);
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
      unwrittenEntries: auditLog.requests.unwrittenEntries,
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

    const refused = refusal(c);
    if (refused) return refused;

    const request = parseRequest(requestBody);
    if (!request) {
      auditLog.append(await prepared(failed(requestBody)));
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

    // The checks took time: the server may have been told to stop, or the log have failed.
    const refusedNow = refusal(c);
    if (refusedNow) return refusedNow;

    let answer = { provider: config.provider.default as string, model: null as string | null, soFar: (): string | null => null };
    /** The entry of this request with what the first analysis found, for when there is no second one. */
    const notAnalysed = (metadata: object): AuditEntry => {
      const responseBody = answer.soFar();
      return {
        requestBody, responseBody, provider: answer.provider, model: answer.model,
        riskScore: preAnalysis.overallScore, riskLevel: preAnalysis.overallLevel,
        actionTaken: responseBody === null ? "error" : preAnalysis.action,
        checksJson: JSON.stringify(preAnalysis.checks), domains,
        metadata: JSON.stringify(metadata),
      };
    };
    const forwarded = auditLog.requests.start(() => preparedNow(notAnalysed({ cutShortByStop: true })));

    /** The entry of this request with what both analyses found. */
    const analysed = (responseBody: string, provider: string, model: string | null, post: RiskResult) => {
      const riskScore = Math.max(preAnalysis.overallScore, post.overallScore);
      const checks = mergeChecks(preAnalysis.checks, post.checks);
      return {
        requestBody, responseBody, provider, model, riskScore,
        riskLevel: scoreToLevel(riskScore),
        actionTaken: actionAfterDelivery(preAnalysis.action, post.action),
        checksJson: JSON.stringify(checks), domains,
        // A request with this score would have been blocked, so the entry is listed with the incidents.
        ...(post.action === "block" ? { metadata: JSON.stringify({ scoredForBlocking: true }) } : {}),
      };
    };
    const logAnswer = ({ riskScore, riskLevel, actionTaken, checksJson }: ReturnType<typeof analysed>, status: number): void => logRequest({
      method: "POST", path: "/v1/chat/completions", status,
      elapsed: `${(performance.now() - startTime).toFixed(0)}ms`,
      score: riskScore, level: riskLevel, action: actionTaken, checks: (JSON.parse(checksJson) as unknown[]).length,
    });

    if (isStreaming) {
      try {
        const { stream, provider, model, contentPromise, contentSoFar } = await forwardStreamingRequest(requestBody, c.req.raw.headers, config);
        answer = { provider, model, soFar: contentSoFar };

        contentPromise.then(async (responseText) => {
          const postAnalysis = await runPipeline(requestBody, responseText, config);
          const entry = analysed(responseText, provider, model, postAnalysis);
          forwarded.record(await prepared(entry));
          logAnswer(entry, 200);
        }).catch((err) => {
          logger.error("Could not analyse a streamed answer", { error: describeError(err) });
          forwarded.record(preparedNow(notAnalysed({ answerNotAnalysed: true })));
        });

        return new Response(stream, {
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" },
        });
      } catch (err) {
        logger.error("Streaming proxy error", { error: describeError(err) });
        forwarded.record(await prepared(failed(requestBody)));
        return c.json({ error: { message: "Proxy error", type: "proxy_error" } }, 502);
      }
    }

    try {
      const { responseBody, statusCode, provider, model } = await forwardRequest(requestBody, c.req.raw.headers, config);
      const entry = analysed(responseBody, provider, model, await runPipeline(requestBody, responseBody, config));
      // Written before the answer is delivered: if this fails, so does the request.
      forwarded.write(await prepared(entry));
      logAnswer(entry, statusCode);
      return c.body(responseBody, statusCode as 200, { "Content-Type": "application/json" });
    } catch (err) {
      logger.error("Proxy error", { error: describeError(err) });
      forwarded.record(await prepared(failed(requestBody)));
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
