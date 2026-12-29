#!/usr/bin/env node
import "dotenv/config";
import { flagValue, positional } from "./utils/args.js";

const command = process.argv[2];

switch (command) {
  case "init":
    await runInit();
    break;
  case "start":
    await runStart();
    break;
  case "domains":
    await runDomains();
    break;
  case "verify":
    await runVerify();
    break;
  case "anchor":
    await runAnchor();
    break;
  case "find":
    await runFind();
    break;
  case "erase":
    await runErase();
    break;
  case "content":
    await runContent();
    break;
  case "certificate":
    await runCertificate();
    break;
  case "--version":
  case "-v":
  case "version": {
    const { readVersionInfo, formatVersion } = await import("./version.js");
    console.log(`aulite ${formatVersion(readVersionInfo())}`);
    break;
  }
  case "--help":
  case "-h":
  case "help":
    printUsage();
    break;
  default:
    if (command) {
      console.error(`  Unknown command: ${command}\n`);
    }
    printUsage();
    process.exit(command ? 1 : 0);
}

function printUsage(): void {
  console.log(`
  aulite — EU AI Act Compliance Proxy

  Usage:
    aulite init       Set up a new project (interactive wizard)
    aulite start      Start the compliance proxy server
    aulite domains    List available compliance domains
    aulite verify     Verify the audit hash-chain + anchors (--online to check Rekor)
    aulite anchor     Anchor the current chain head to the Rekor transparency log
    aulite find       List the audit entries whose text contains something, such as a name
    aulite erase      Erase the text of audit entries; the entries and the hash chain stay
    aulite content    Check the installed rule content against its signed manifest
    aulite certificate  Show the subscriber certificate this deployment records evidence under
    aulite version    Print the version and release codename
    aulite help       Show this help message

  Environment variables:
    AULITE_DOMAINS         Comma-separated domains (e.g. "hr,finance")
    AULITE_PORT            Server port (default: 3000)
    AULITE_RULES_DIR       Custom rules directory path
    AULITE_CERTIFICATE     Path to the subscriber certificate file
    AULITE_LOG_CONTENT     Text kept in the audit log: "full" (default), "redacted" or "none"
    AULITE_CONTENT_RETENTION_DAYS  Erase the text of entries older than this
    AULITE_ANCHOR_ENABLED  Enable periodic Rekor anchoring ("true"/"false")
    AULITE_REKOR_URL       Rekor base URL (default: https://rekor.sigstore.dev)

  Examples:
    $ aulite init
    $ aulite start
    $ AULITE_DOMAINS=hr,finance aulite start
`);
}

async function runDomains(): Promise<void> {
  const { discoverDomains, loadRulePacks, clearRuleCache } = await import("./rules/loader.js");
  clearRuleCache();
  const domains = discoverDomains();

  const { rules: baseRules } = loadRulePacks([]);
  clearRuleCache();

  console.log(`
  Available compliance domains:
  ${"─".repeat(70)}
  ${"base".padEnd(22)} Always loaded — Art. 5 prohibitions, GDPR Art. 9 (${baseRules.length} rules)
  ${"─".repeat(70)}`);

  for (const d of domains) {
    console.log(`  ${d.name.padEnd(22)} ${d.description} (${d.ruleCount} rules)`);
  }

  console.log(`
  Configure in aulite.config.yml:

    analysis:
      domains:
        - hr
        - finance

  Or via environment variable:

    AULITE_DOMAINS=hr,finance aulite start
`);
}

async function runInit(): Promise<void> {
  const { createInterface } = await import("node:readline/promises");
  const { existsSync, writeFileSync } = await import("node:fs");
  const { discoverDomains, clearRuleCache } = await import("./rules/loader.js");

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  clearRuleCache();

  console.log("\n  Aulite — EU AI Act Compliance Proxy\n");

  const domains = discoverDomains();

  console.log("  Available compliance domains:\n");
  domains.forEach((d, i) => {
    console.log(`    ${String(i + 1).padStart(2)}. ${d.name.padEnd(20)} ${d.description} (${d.ruleCount} rules)`);
  });

  const selection = await rl.question("\n  Select domains (comma-separated numbers, e.g. 1,2): ");
  const indices = selection
    .split(",")
    .map((s) => parseInt(s.trim()) - 1)
    .filter((i) => i >= 0 && i < domains.length);
  const selectedDomains = indices.map((i) => domains[i].name);

  if (selectedDomains.length === 0) {
    console.log("  No valid selection, defaulting to: hr");
    selectedDomains.push("hr");
  }

  /** Ask until the answer is one of the options. The first one is the default. */
  const choose = async (question: string, options: string[]): Promise<string> => {
    for (;;) {
      const answer = (await rl.question(`  ${question} (${options.join("/")}) [${options[0]}]: `)).trim().toLowerCase();
      if (answer === "") return options[0];
      if (options.includes(answer)) return answer;
      console.log(`  Please answer ${options.join(", ")}, or press Enter for ${options[0]}.`);
    }
  };

  console.log("");
  const provider = await choose("AI provider", ["anthropic", "openai"]);
  const mode = await choose("Analysis mode", ["advisory", "enforcing"]);

  console.log(`
  How much of the text of requests and responses should the audit log keep?
    full      everything
    redacted  everything but the personal data the patterns recognise
    none      no text, only the facts: time, model, score, detections, action`);
  const logContent = await choose("Text in the audit log", ["full", "redacted", "none"]);

  rl.close();

  const domainsYaml = selectedDomains.map((d) => `    - ${d}`).join("\n");
  const config = `# Aulite Configuration
# EU AI Act Compliance Proxy
# Generated by: aulite init

server:
  port: 3000
  host: "0.0.0.0"

provider:
  default: ${provider}

analysis:
  mode: ${mode}
  domains:
${domainsYaml}
  llmJudge:
    enabled: false
    model: claude-sonnet-4-6
    sampleRate: 0.1
  thresholds:
    warn: 4
    block: 7

logging:
  database: "./aulite-audit.db"
  content: ${logContent}   # full, redacted or none
  # contentRetentionDays: 365   # erase the text of older entries; the entries stay
`;

  const configPath = existsSync("aulite.config.yml") ? "aulite.config.new.yml" : "aulite.config.yml";
  writeFileSync(configPath, config);

  if (configPath !== "aulite.config.yml") {
    console.log(`\n  aulite.config.yml already exists, wrote to: ${configPath}`);
  } else {
    console.log(`\n  Created: ${configPath}`);
  }

  if (!existsSync(".env")) {
    const envKey = provider === "openai" ? "OPENAI_API_KEY=sk-..." : "ANTHROPIC_API_KEY=sk-ant-...";
    writeFileSync(".env", `${envKey}\n`);
    console.log("  Created: .env");
  }

  console.log(`
  Next steps:
    1. Add your ${provider.toUpperCase()} API key to .env
    2. Run: aulite start
    3. Point your AI client to http://localhost:3000
`);
}

async function cliConfig(): Promise<{
  database: string;
  anchor: { enabled: boolean; intervalMinutes: number; rekorUrl: string; keyPath: string };
  certificate: string | undefined;
}> {
  const { existsSync, readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const { DEFAULT_CONFIG } = await import("./config/types.js");

  let raw: Record<string, any> = {};
  for (const p of ["aulite.config.yml", "aulite.config.yaml"]) {
    if (existsSync(p)) {
      raw = (parse(readFileSync(p, "utf-8")) as Record<string, any>) ?? {};
      break;
    }
  }

  const { defaultStatePaths } = await import("./config/config.js");
  const state = defaultStatePaths();
  const anchor = { ...DEFAULT_CONFIG.anchor!, keyPath: state.keyPath, ...(raw.anchor ?? {}) };
  if (process.env.AULITE_REKOR_URL) anchor.rekorUrl = process.env.AULITE_REKOR_URL;
  if (process.env.AULITE_SIGNING_KEY_PATH) anchor.keyPath = process.env.AULITE_SIGNING_KEY_PATH;
  const database = process.env.AULITE_DATABASE ?? raw.logging?.database ?? state.database;
  const certificate: string | undefined = process.env.AULITE_CERTIFICATE ?? raw.subscriber?.certificate;

  return { database, anchor, certificate };
}

async function runVerify(): Promise<void> {
  const { existsSync } = await import("node:fs");
  const { initDatabase } = await import("./logging/schema.js");
  const { AuditLog } = await import("./logging/audit-log.js");
  const { verifyAnchorsAgainstChain, verifyAllAnchorsInRekor } = await import("./logging/anchor.js");

  const online = process.argv.includes("--online");
  const { database, anchor } = await cliConfig();

  if (!existsSync(database)) {
    console.error(`\n  No audit database found at: ${database}\n`);
    process.exit(1);
  }

  const db = initDatabase(database);
  const auditLog = new AuditLog(db);

  const chain = auditLog.verify();
  const anchors = verifyAnchorsAgainstChain(db);

  console.log(`\n  Aulite audit verification\n  ${"─".repeat(52)}`);
  console.log(`  Hash chain:  ${chain.valid ? "VALID" : `BROKEN at sequence ${chain.brokenAt}`} (${chain.entriesChecked} entries)`);
  if (chain.contentErased) {
    console.log(`  Text:        erased from ${count(chain.contentErased)} after writing`);
  }
  const unpublished = anchors.checkpointsChecked > 0 ? `, ${anchors.checkpointsChecked} unpublished checkpoints` : "";
  console.log(`  Anchors:     ${anchors.valid ? "VALID" : "FAILED"} (${anchors.anchorsChecked} checked${unpublished})`);
  if (anchors.inclusionChecked > 0) {
    const incOk = anchors.inclusionValid === anchors.inclusionChecked;
    console.log(`  Inclusion:   ${incOk ? "VALID" : "FAILED"} (${anchors.inclusionValid}/${anchors.inclusionChecked} Rekor proofs verified offline)`);
  }
  for (const p of anchors.problems) console.log(`    ! ${p}`);

  let onlineOk = true;
  if (online) {
    console.log(`\n  Checking anchors against public Rekor (${anchor.rekorUrl})...`);
    const rekor = await verifyAllAnchorsInRekor(db, { rekorUrl: anchor.rekorUrl });
    for (const r of rekor.results) {
      console.log(`    seq=${r.sequence} logIndex=${r.logIndex}: ${r.ok ? "confirmed" : "NOT FOUND"}`);
    }
    onlineOk = rekor.confirmed === rekor.checked;
    console.log(`  Rekor:       ${onlineOk ? "VALID" : "FAILED"} (${rekor.confirmed}/${rekor.checked} confirmed)`);
  }

  db.close();
  console.log("");
  if (!chain.valid || !anchors.valid || !onlineOk) process.exit(1);
}

/** "1 entry", "2 entries" */
function count(entries: number): string {
  return `${entries} ${entries === 1 ? "entry" : "entries"}`;
}

async function runErase(): Promise<void> {
  const { existsSync } = await import("node:fs");
  const { initDatabase } = await import("./logging/schema.js");
  const { countErasable, eraseContent, purgeErased } = await import("./logging/entry-content.js");

  const args = process.argv.slice(3);
  const id = flagValue(args, "entry");
  const before = flagValue(args, "before");
  const isDate = before !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(before) && !Number.isNaN(Date.parse(before));
  if ((id === undefined) === (before === undefined) || (before !== undefined && !isDate)) {
    console.error(`
  Erase the text of audit entries: requests, responses and what the checks quote.
  The entries stay in the log and the hash chain still verifies.

  Usage:
    aulite erase --entry <id>            the text of one entry
    aulite erase --before <YYYY-MM-DD>   the text of all entries written before that day (UTC)

  Without --confirm yes the command only says what it would erase.
`);
    process.exit(1);
  }

  const { database } = await cliConfig();
  if (!existsSync(database)) {
    console.error(`\n  No audit database found at: ${database}\n`);
    process.exit(1);
  }

  const db = initDatabase(database);
  const selection = id !== undefined ? { id } : { before: before! };
  const { erasable, fixed } = countErasable(db, selection);

  if (fixed > 0) {
    console.log(`\n  ${count(fixed)} in the selection ${fixed === 1 ? "comes" : "come"} from a version before 0.7. Text recorded then is part of the`);
    console.log("  hash chain and cannot be erased without breaking it. It is left as it is.");
  }
  if (erasable > 0 && flagValue(args, "confirm") !== "yes") {
    console.log(`\n  This would erase the text of ${count(erasable)} for good. Repeat with --confirm yes to do it.\n`);
    db.close();
    return;
  }

  const erased = erasable > 0 ? await eraseContent(db, selection) : 0;
  // Also when there is nothing to erase: an earlier run may have left this undone.
  const purged = purgeErased(db, 5000);
  db.close();
  if (!purged) {
    console.error(`
  ${erased > 0 ? `The text of ${count(erased)} is erased from the log, but it` : "No text to erase, but text that was erased before"} can still be read in the
  files of the database: another program is reading ${database}.
  Stop it (a backup, an open sqlite3 shell) and run the same command again.
`);
    process.exit(1);
  }
  console.log(erased > 0
    ? `\n  Erased the text of ${count(erased)}. Copies in backups are not affected.\n`
    : "\n  No text to erase.\n");
}

async function runFind(): Promise<void> {
  const { existsSync } = await import("node:fs");
  const { initDatabase } = await import("./logging/schema.js");
  const { findText } = await import("./logging/entry-content.js");

  const wanted = process.argv.slice(3).join(" ").trim();
  if (wanted === "") {
    console.error(`
  List the audit entries whose recorded text contains something: requests,
  responses and what the checks quote. Capital and small letters are the same.

  Usage:
    aulite find <text>        for example: aulite find jane.doe@example.com
`);
    process.exit(1);
  }

  const { database } = await cliConfig();
  if (!existsSync(database)) {
    console.error(`\n  No audit database found at: ${database}\n`);
    process.exit(1);
  }

  const db = initDatabase(database);
  let found = 0;
  console.log("");
  for (const { id, timestamp } of findText(db, wanted)) {
    console.log(`  ${timestamp}  ${id}`);
    found++;
  }
  console.log(found > 0
    ? `\n  ${count(found)}. Erase the text of one with: aulite erase --entry <id> --confirm yes\n`
    : "  No entry contains this text.\n");
  db.close();
}

async function runAnchor(): Promise<void> {
  const { initDatabase } = await import("./logging/schema.js");
  const { AuditLog } = await import("./logging/audit-log.js");
  const { loadOrCreateSigningKey, Anchorer } = await import("./logging/anchor.js");

  const { database, anchor } = await cliConfig();
  const db = initDatabase(database);
  const auditLog = new AuditLog(db);
  const key = loadOrCreateSigningKey(anchor.keyPath);
  const anchorer = new Anchorer(db, auditLog, key, { rekorUrl: anchor.rekorUrl });

  console.log(`\n  Anchoring chain head to Rekor (${anchor.rekorUrl})...`);
  const rec = await anchorer.anchorNow();

  if (!rec) {
    console.log("  Nothing to anchor (empty chain, or already anchored at this sequence).\n");
  } else if (rec.status === "anchored") {
    console.log(`  Anchored sequence ${rec.anchoredSequence} → Rekor logIndex ${rec.rekorLogIndex}`);
    console.log(`  Public proof: ${rec.rekorLogUrl}\n`);
  } else {
    console.log(`  Signed locally but Rekor upload failed (status: ${rec.status}). Will retry next run.\n`);
  }

  db.close();
}

async function runContent(): Promise<void> {
  const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
  const { resolve, relative, isAbsolute } = await import("node:path");
  const { resolveRulesDir } = await import("./rules/loader.js");
  const { inspectContentPack, writeManifest, generateContentKeyPair } = await import("./rules/content-pack.js");

  const sub = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : "verify";
  const args = process.argv.slice(sub === process.argv[3] ? 4 : 3);
  const today = new Date().toISOString().slice(0, 10);

  if (sub === "verify") {
    const dir = resolveRulesDir(flagValue(args, "dir") ?? process.env.AULITE_RULES_DIR);
    if (!existsSync(dir)) {
      console.error(`\n  Rules directory not found: ${dir}\n`);
      process.exit(1);
    }
    const pack = inspectContentPack(dir);
    const label: Record<string, string> = {
      verified: "VERIFIED — signed by Aulite, files intact",
      untrusted: "UNTRUSTED — files match the manifest, but it is not signed by Aulite",
      modified: "MODIFIED — files differ from the manifest",
      unsigned: "UNSIGNED — no manifest (custom rules)",
    };
    console.log(`
  Rule content: ${dir}
  Pack:         ${pack.name} ${pack.version}
  Released:     ${pack.releasedAt ?? "—"}
  Law reviewed: ${pack.reviewedAt ?? "—"}
  Content:      sha256:${pack.digest}
  Manifest:     ${pack.manifestDigest ? `sha256:${pack.manifestDigest}` : "—"}
  Status:       ${label[pack.status]}`);
    for (const problem of pack.problems) console.log(`    - ${problem}`);
    console.log("");
    if (pack.status === "modified") process.exit(1);
    return;
  }

  if (sub === "sign") {
    const name = flagValue(args, "name");
    const version = flagValue(args, "version");
    const reviewedAt = flagValue(args, "reviewed");
    if (!name || !version || !reviewedAt) {
      console.error(
        "\n  Usage: aulite content sign --name <pack> --version <version> --reviewed <YYYY-MM-DD>\n" +
          "                            [--released <YYYY-MM-DD>] [--dir <rules dir>] [--key <private key file>]\n\n" +
          "  The key path can also come from AULITE_CONTENT_SIGNING_KEY. Without a key the manifest is written unsigned.\n",
      );
      process.exit(1);
    }
    const dir = resolveRulesDir(flagValue(args, "dir") ?? process.env.AULITE_RULES_DIR);
    const keyPath = flagValue(args, "key") ?? process.env.AULITE_CONTENT_SIGNING_KEY;
    if (keyPath && !existsSync(keyPath)) {
      console.error(`\n  Signing key not found: ${keyPath}\n`);
      process.exit(1);
    }
    const { manifest, signed } = writeManifest(
      dir,
      { name, version, releasedAt: flagValue(args, "released") ?? today, reviewedAt },
      keyPath ? readFileSync(keyPath, "utf-8") : undefined,
    );
    const pack = inspectContentPack(dir);
    console.log(`
  Wrote manifest for ${manifest.name} ${manifest.version} (${Object.keys(manifest.files).length} files) in ${dir}
  Signature: ${signed ? "written" : "none (no key given)"}
  Status with the built-in publisher keys: ${pack.status}
`);
    return;
  }

  if (sub === "keygen") {
    const out = positional(args);
    if (!out) {
      console.error("\n  Usage: aulite content keygen <private key file>\n");
      process.exit(1);
    }
    const target = resolve(out);
    const rel = relative(process.cwd(), target);
    if (existsSync(target)) {
      console.error(`\n  ${target} already exists; refusing to overwrite a signing key.\n`);
      process.exit(1);
    }
    if (existsSync(resolve(process.cwd(), ".git")) && !rel.startsWith("..") && !isAbsolute(rel)) {
      console.error("\n  Refusing to write a signing key inside a git working tree. Choose a path outside the repository.\n");
      process.exit(1);
    }
    const { privateKeyPem, publicKeyPem } = generateContentKeyPair();
    writeFileSync(target, privateKeyPem, { mode: 0o600, flag: "wx" });
    console.log(`
  Private key written to ${target} (keep it offline and backed up).
  Public key — add it to the trusted publisher keys of the engine:

${publicKeyPem}`);
    return;
  }

  console.error(`\n  Unknown content command: ${sub}\n  Use: aulite content [verify|sign|keygen]\n`);
  process.exit(1);
}

async function runCertificate(): Promise<void> {
  const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const {
    readCertificate, issueCertificate, checkCertificate, deploymentKeyOf, deploymentKeyFingerprint,
  } = await import("./attestation/certificate.js");
  const { loadSigningKey, loadOrCreateSigningKey, DEFAULT_KEY_PATH } = await import("./logging/anchor.js");

  const sub = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : "show";
  const args = process.argv.slice(sub === process.argv[3] ? 4 : 3);

  /** Settings from the config file, when there is a usable one. */
  const fromConfig = async (): Promise<{ certificate?: string; keyPath?: string }> => {
    try {
      const { loadConfig } = await import("./config/config.js");
      const config = loadConfig();
      return { certificate: config.subscriber?.certificate, keyPath: config.anchor?.keyPath };
    } catch {
      // The full configuration needs a provider key. These commands do not:
      // they must find the same key file the server uses without one.
      const { anchor, certificate } = await cliConfig();
      return { certificate, keyPath: anchor.keyPath };
    }
  };

  const describe = (info: ReturnType<typeof readCertificate>): string => {
    const label: Record<string, string> = {
      verified: "VERIFIED — signed by Aulite, issued for this deployment's key, within its validity period",
      expired: "EXPIRED — signed by Aulite for this deployment's key; validity period over",
      "not-yet-valid": "NOT ACCEPTED — the validity period has not started",
      unbound: "NOT ACCEPTED — signed by Aulite, but not for this deployment's key",
      untrusted: "NOT ACCEPTED — not signed by a trusted Aulite key",
      invalid: "NOT ACCEPTED — not a readable certificate",
      none: "NONE — no certificate installed",
    };
    const c = info.certificate;
    const lines = c
      ? [
          `  Subscriber:   ${c.subscriber}${c.subscriberId ? ` (${c.subscriberId})` : ""}`,
          `  Certificate:  ${c.serial}, plan ${c.plan}`,
          `  Valid:        ${c.issuedAt} to ${c.validUntil}`,
          `  Issued for:   deployment key sha256:${deploymentKeyFingerprint(c.deploymentKey)}`,
          `  SHA-256:      ${info.digest}`,
        ]
      : [];
    lines.push(`  Status:       ${label[info.status]}`);
    if ((info.status === "invalid" || info.status === "unbound") && info.problem) lines.push(`                ${info.problem}`);
    return lines.join("\n");
  };

  if (sub === "request") {
    // The subscriber's side of issuing: the public half of this deployment's signing key.
    const keyPath = flagValue(args, "key") ?? process.env.AULITE_SIGNING_KEY_PATH ?? (await fromConfig()).keyPath ?? DEFAULT_KEY_PATH;
    const existed = existsSync(keyPath);
    // What this command prints is copied and sent on: no log lines in between.
    const { setLogLevel } = await import("./utils/logger.js");
    setLogLevel("warn");
    const key = loadOrCreateSigningKey(keyPath);
    const deploymentKey = deploymentKeyOf(key.publicKey);
    console.log(`
  Deployment signing key: ${resolve(keyPath)}${existed ? "" : " (created now)"}
  Keep this file on the deployment and back it up. It is the private half; never send it to anyone.

  Send this public key to Aulite to have a certificate issued for this deployment:

  ${deploymentKey}

  Fingerprint: sha256:${deploymentKeyFingerprint(deploymentKey)}
`);
    return;
  }

  if (sub === "show") {
    const config = await fromConfig();
    const path = positional(args) ?? process.env.AULITE_CERTIFICATE ?? config.certificate;
    const keyPath = flagValue(args, "key") ?? process.env.AULITE_SIGNING_KEY_PATH ?? config.keyPath ?? DEFAULT_KEY_PATH;
    const key = loadSigningKey(keyPath);

    const info = readCertificate(path, { deploymentKey: key ? deploymentKeyOf(key.publicKey) : null });
    console.log(`
  Certificate file: ${path ? resolve(path) : "—"}
  Deployment key:   ${key ? `${resolve(keyPath)} (sha256:${deploymentKeyFingerprint(deploymentKeyOf(key.publicKey))})` : `none at ${resolve(keyPath)}`}
${describe(info)}
`);
    if (info.status === "none") {
      console.log("  Evidence is recorded without a subscriber certificate. Every feature works the same.\n");
    }
    if (info.status !== "none" && info.status !== "verified" && info.status !== "expired") process.exit(1);
    return;
  }

  if (sub === "issue") {
    const subscriber = flagValue(args, "subscriber");
    const serial = flagValue(args, "serial");
    const plan = flagValue(args, "plan");
    const validUntil = flagValue(args, "valid-until");
    const deploymentKey = flagValue(args, "deployment-key");
    const out = flagValue(args, "out");
    const keyPath = flagValue(args, "key") ?? process.env.AULITE_CONTENT_SIGNING_KEY;
    if (!subscriber || !serial || !plan || !validUntil || !deploymentKey || !out || !keyPath) {
      console.error(
        "\n  Usage: aulite certificate issue --subscriber <legal name> --serial <number> --plan <plan>\n" +
          "                                  --valid-until <YYYY-MM-DD> --deployment-key <public key>\n" +
          "                                  --out <file> --key <publisher private key file>\n" +
          "                                  [--id <registration or VAT number>] [--issued <YYYY-MM-DD>]\n\n" +
          "  --deployment-key is what the subscriber's `aulite certificate request` prints.\n" +
          "  The publisher key path can also come from AULITE_CONTENT_SIGNING_KEY.\n",
      );
      process.exit(1);
    }
    if (!existsSync(keyPath)) {
      console.error(`\n  Signing key not found: ${keyPath}\n`);
      process.exit(1);
    }
    const target = resolve(out);
    if (existsSync(target)) {
      console.error(`\n  ${target} already exists; refusing to overwrite a certificate.\n`);
      process.exit(1);
    }

    let file;
    try {
      file = issueCertificate(
        {
          serial,
          subscriber,
          subscriberId: flagValue(args, "id") ?? null,
          plan,
          issuedAt: flagValue(args, "issued") ?? new Date().toISOString().slice(0, 10),
          validUntil,
          deploymentKey,
        },
        readFileSync(keyPath, "utf-8"),
      );
    } catch (err) {
      console.error(`\n  ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
    writeFileSync(target, `${JSON.stringify(file, null, 2)}\n`, { flag: "wx" });
    // Judged as the deployment it was issued for will judge it.
    console.log(`\n  Certificate written to ${target}\n${describe(checkCertificate(file, { deploymentKey }))}\n`);
    return;
  }

  console.error(`\n  Unknown certificate command: ${sub}\n  Use: aulite certificate [show|request|issue]\n`);
  process.exit(1);
}

async function runStart(): Promise<void> {
  await import("./index.js");
}
