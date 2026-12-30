import "dotenv/config";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { loadConfig } from "./config/config.js";
import { initDatabase } from "./logging/schema.js";
import { AuditLog } from "./logging/audit-log.js";
import { startContentRetention } from "./logging/entry-content.js";
import { Connections } from "./proxy/connections.js";
import { createServer } from "./proxy/server.js";
import { poolFor } from "./analysis/worker-pool.js";
import { loadRulePacks, resolveRulesDir } from "./rules/loader.js";
import { getContentPack } from "./rules/content-pack.js";
import { readCertificate, deploymentKeyOf } from "./attestation/certificate.js";
import { Anchorer, loadOrCreateSigningKey, loadSigningKey, DEFAULT_KEY_PATH } from "./logging/anchor.js";
import { printBanner, logger } from "./utils/logger.js";
import { readVersionInfo } from "./version.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** `docker stop` waits ten seconds before it ends the process by force. */
const SHUTDOWN_LIMIT_MS = 8_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const { version, codename } = readVersionInfo();
  const db = initDatabase(config.logging.database);
  const auditLog = new AuditLog(db);
  const app = createServer(config, auditLog, version);

  const { rules } = loadRulePacks(config.analysis.domains, config.analysis.rulesDir);
  await poolFor(config).warmUp();
  const contentPack = getContentPack(resolveRulesDir(config.analysis.rulesDir));
  if (contentPack.status === "modified") {
    logger.warn("Rule content differs from its manifest", { problems: contentPack.problems.slice(0, 10) });
  }

  const deploymentKey = config.subscriber?.certificate ? loadSigningKey(config.anchor?.keyPath ?? DEFAULT_KEY_PATH) : null;
  const certificate = readCertificate(config.subscriber?.certificate, {
    deploymentKey: deploymentKey ? deploymentKeyOf(deploymentKey.publicKey) : null,
  });
  if (certificate.status === "invalid" || certificate.status === "untrusted" || certificate.status === "unbound" || certificate.status === "not-yet-valid") {
    logger.warn("Subscriber certificate not accepted; evidence is recorded without it", {
      status: certificate.status,
      problem: certificate.problem,
    });
  } else if (certificate.status === "expired") {
    logger.warn("Subscriber certificate has expired; entries are recorded as written under an expired certificate", {
      serial: certificate.certificate?.serial,
      validUntil: certificate.certificate?.validUntil,
    });
  }
  const subscriberLine =
    certificate.certificate && (certificate.status === "verified" || certificate.status === "expired")
      ? `${certificate.certificate.subscriber} (${certificate.certificate.serial}, ${
          certificate.status === "expired" ? "expired" : "valid until"
        } ${certificate.certificate.validUntil})`
      : certificate.status === "none" ? undefined : `certificate not accepted (${certificate.status})`;

  if (config.anchor?.enabled) {
    const signingKey = loadOrCreateSigningKey(config.anchor.keyPath);
    const anchorer = new Anchorer(db, auditLog, signingKey, { rekorUrl: config.anchor.rekorUrl });
    anchorer.start(config.anchor.intervalMinutes * 60_000);
    logger.info("Audit anchoring enabled", {
      rekor: config.anchor.rekorUrl,
      intervalMinutes: config.anchor.intervalMinutes,
    });
  }

  if (config.logging.contentRetentionDays !== undefined) {
    startContentRetention(db, config.logging.contentRetentionDays);
  }

  const hasDashboard = [
    resolve(__dirname, "../dashboard/dist/index.html"),
    resolve(__dirname, "dashboard/index.html"),
    resolve(process.cwd(), "dashboard/dist/index.html"),
  ].some(existsSync);

  const { host, port } = config.server;
  // Without a hostname, Node listens on all addresses, IPv6 ones too. That is what 0.0.0.0 has always meant here.
  // For a name, it takes the first address only: "localhost" could be ::1, where a client of 127.0.0.1 finds nobody.
  const hostname = host === "localhost" ? "127.0.0.1" : host;
  const server = serve({ fetch: app.fetch, port, ...(host === "0.0.0.0" ? {} : { hostname }) }, () => {
    printBanner({
      version,
      codename,
      port,
      host,
      provider: config.provider.default,
      mode: config.analysis.mode,
      domains: config.analysis.domains,
      rulesLoaded: rules.length,
      content: `${contentPack.name} ${contentPack.version} (${contentPack.status})`,
      logContent:
        (config.logging.content ?? "full") +
        (config.logging.contentRetentionDays !== undefined ? `, erased after ${config.logging.contentRetentionDays} days` : ""),
      subscriber: subscriberLine,
      auth: !!config.auth?.apiKeys?.length,
      rateLimit: config.rateLimit?.requestsPerMinute,
      dashboard: hasDashboard,
    });
  });

  const connections = new Connections(server as Server);
  let stoppingSince = 0;
  const shutdown = async () => {
    if (stoppingSince > 0) {
      // `npm start` passes on a Ctrl-C that the terminal has sent already. Only a later one means "at once".
      if (Date.now() - stoppingSince > 1000) process.exit(1);
      return;
    }
    stoppingSince = Date.now();
    logger.info("Shutting down...");
    const closed = connections.close();

    const { cutShort, lost } = await auditLog.requests.finish(SHUTDOWN_LIMIT_MS);
    if (cutShort > 0) logger.warn("Requests were cut short by the stop", { requests: cutShort });
    if (lost > 0) logger.error("The audit log could not be written: entries are lost", { entries: lost });

    // Their entries are written, but a slow client may still be reading.
    const rest = Math.max(500, SHUTDOWN_LIMIT_MS - (Date.now() - stoppingSince));
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, rest))]);
    db.close();
    process.exit(lost > 0 ? 1 : 0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

await main();
