import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { DEFAULT_CONFIG, LOG_CONTENT_MODES, type AuliteConfig } from "./types.js";
import { logger } from "../utils/logger.js";

const CONFIG_PATHS = ["aulite.config.yml", "aulite.config.yaml"];

/**
 * Where the audit database and the deployment's signing key live when the
 * configuration does not say. AULITE_DATA_DIR puts both into one directory:
 * this is how the container image keeps them in its volume, where they
 * survive the container. It changes the defaults only; a path set in the
 * config file or by its own variable still wins.
 */
export function defaultStatePaths(env: NodeJS.ProcessEnv = process.env): { database: string; keyPath: string } {
  const dir = env.AULITE_DATA_DIR?.trim();
  return {
    database: dir ? join(dir, "aulite-audit.db") : DEFAULT_CONFIG.logging.database,
    keyPath: dir ? join(dir, "aulite-signing-key.pem") : DEFAULT_CONFIG.anchor!.keyPath,
  };
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (
      source[key] &&
      typeof source[key] === "object" &&
      !Array.isArray(source[key]) &&
      target[key] &&
      typeof target[key] === "object"
    ) {
      result[key] = deepMerge(target[key] as Record<string, unknown>, source[key] as Record<string, unknown>);
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

function interpolateEnvVars(obj: unknown): unknown {
  if (typeof obj === "string") {
    return obj.replace(/\$\{(\w+)\}/g, (_, key) => process.env[key] ?? "");
  }
  if (Array.isArray(obj)) {
    return obj.map(interpolateEnvVars);
  }
  if (obj !== null && typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = interpolateEnvVars(value);
    }
    return result;
  }
  return obj;
}

const LOGGING_KEYS: ReadonlySet<string> = new Set(["database", "content", "contentRetentionDays", "retentionDays"]);

/** A misspelt setting has no effect, and nobody notices: it stops startup in the sections where that lets something through. */
function checkKeys(section: string, settings: object, known: ReadonlySet<string>): void {
  const unknown = Object.keys(settings).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new Error(`Unknown setting in the ${section} section: ${unknown.join(", ")}. Known are ${[...known].join(", ")}.`);
  }
}

/**
 * Stops startup on a value that cannot be followed. Both settings say what must
 * not be kept, so a typing error has to be noticed before anything is recorded.
 */
function checkLoggingConfig(logging: AuliteConfig["logging"]): void {
  if (typeof logging !== "object" || logging === null) {
    throw new Error("The logging section is empty. Fill it in or take it out.");
  }
  checkKeys("logging", logging, LOGGING_KEYS);
  if (!LOG_CONTENT_MODES.includes(logging.content!)) {
    throw new Error(`logging.content must be one of ${LOG_CONTENT_MODES.join(", ")}; found "${logging.content}"`);
  }
  const days = logging.contentRetentionDays;
  if (days !== undefined && !(Number.isFinite(days) && days >= 1)) {
    throw new Error(`logging.contentRetentionDays must be a number of days, 1 or more; found "${days}". Leave it out to keep the text.`);
  }
  if (logging.retentionDays !== undefined) {
    logger.warn("logging.retentionDays has no effect and nothing is deleted because of it. Use logging.contentRetentionDays to erase the text of old entries.");
  }
}

/** A limit that cannot be read must not turn into no limit. */
function checkLimit(name: string, value: unknown, max: number): void {
  if (typeof value !== "number" || !(value > 0 && value <= max)) {
    throw new Error(`${name} must be a number above 0 and up to ${max}; found "${String(value)}"`);
  }
}

/** A switch that cannot be read must not count as off: here that would let through what should be held back. */
function readSwitch(name: string, value: unknown): boolean {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  throw new Error(`${name} must be true or false; found "${String(value)}"`);
}

/** A number, also written as a string: that is what `${VAR}` in the config file becomes. */
function readNumber(name: string, value: unknown, max: number): number {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !(number >= 0 && number <= max)) {
    throw new Error(`${name} must be a number, 0 or more${max === Infinity ? "" : ` and up to ${max}`}; found "${String(value)}"`);
  }
  return number;
}

const ANALYSIS_KEYS: ReadonlySet<string> = new Set([
  "mode", "domains", "rulesDir", "checkTimeoutSeconds", "llmJudge", "withholdAnswers", "thresholds",
]);
const JUDGE_KEYS: ReadonlySet<string> = new Set(["enabled", "model", "sampleRate", "failClosed", "maxCharacters"]);
const THRESHOLD_KEYS: ReadonlySet<string> = new Set(["warn", "block"]);

/**
 * Reads what decides whether something is held back. Each of these would fail
 * open: a string is no threshold a score can reach, and "yes" is not `true`.
 */
function readAnalysisConfig(analysis: AuliteConfig["analysis"]): void {
  for (const [name, section] of Object.entries({ analysis, "analysis.llmJudge": analysis?.llmJudge, "analysis.thresholds": analysis?.thresholds })) {
    if (typeof section !== "object" || section === null) {
      throw new Error(`The ${name} section is empty. Fill it in or take it out.`);
    }
  }
  const { llmJudge, thresholds } = analysis;
  checkKeys("analysis", analysis, ANALYSIS_KEYS);
  checkKeys("analysis.llmJudge", llmJudge, JUDGE_KEYS);
  checkKeys("analysis.thresholds", thresholds, THRESHOLD_KEYS);

  if (analysis.mode !== "advisory" && analysis.mode !== "enforcing") {
    throw new Error(`analysis.mode must be advisory or enforcing; found "${String(analysis.mode)}"`);
  }
  thresholds.warn = readNumber("analysis.thresholds.warn", thresholds.warn, Infinity);
  thresholds.block = readNumber("analysis.thresholds.block", thresholds.block, Infinity);
  llmJudge.enabled = readSwitch("analysis.llmJudge.enabled", llmJudge.enabled);
  llmJudge.failClosed = readSwitch("analysis.llmJudge.failClosed", llmJudge.failClosed);
  llmJudge.sampleRate = readNumber("analysis.llmJudge.sampleRate", llmJudge.sampleRate, 1);
  checkLimit("analysis.llmJudge.maxCharacters", llmJudge.maxCharacters, 1_000_000);
  checkLimit("analysis.checkTimeoutSeconds", analysis.checkTimeoutSeconds, 600);
  analysis.withholdAnswers = readSwitch("analysis.withholdAnswers", analysis.withholdAnswers);
  if (analysis.withholdAnswers && analysis.mode !== "enforcing") {
    logger.warn("analysis.withholdAnswers has no effect in advisory mode: every answer is delivered");
  }
}

const SECTIONS: ReadonlySet<string> = new Set([
  "server", "provider", "analysis", "subscriber", "auth", "rateLimit", "anchor", "logging",
]);

export function loadConfig(): AuliteConfig {
  let raw: Record<string, unknown> = {};

  for (const path of CONFIG_PATHS) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf-8");
      raw = parseYaml(content) as Record<string, unknown>;
      logger.debug("Config loaded", { path });
      break;
    }
  }

  const unknown = Object.keys(raw ?? {}).filter((section) => !SECTIONS.has(section));
  if (unknown.length > 0) {
    logger.warn("The config file has sections that do not exist and have no effect", { sections: unknown, known: [...SECTIONS] });
  }
  const interpolated = interpolateEnvVars(raw) as Record<string, unknown>;
  const state = defaultStatePaths();
  // A copy, because values from the environment are written into it below.
  const defaults = structuredClone(DEFAULT_CONFIG);
  defaults.anchor!.keyPath = state.keyPath;
  defaults.logging.database = state.database;
  const config = deepMerge(defaults as unknown as Record<string, unknown>, interpolated) as unknown as AuliteConfig;

  if (process.env.AULITE_DATABASE) {
    config.logging.database = process.env.AULITE_DATABASE;
  }
  if (process.env.AULITE_LOG_CONTENT) {
    config.logging.content = process.env.AULITE_LOG_CONTENT as AuliteConfig["logging"]["content"];
  }
  if (process.env.AULITE_CONTENT_RETENTION_DAYS) {
    config.logging.contentRetentionDays = Number(process.env.AULITE_CONTENT_RETENTION_DAYS);
  }
  checkLoggingConfig(config.logging);

  if (process.env.OPENAI_API_KEY) {
    config.provider.openai = {
      baseUrl: config.provider.openai?.baseUrl ?? "https://api.openai.com",
      apiKey: process.env.OPENAI_API_KEY,
    };
  }
  if (process.env.ANTHROPIC_API_KEY) {
    config.provider.anthropic = {
      baseUrl: config.provider.anthropic?.baseUrl ?? "https://api.anthropic.com",
      apiKey: process.env.ANTHROPIC_API_KEY,
    };
  }

  if (process.env.AULITE_PORT) {
    config.server.port = parseInt(process.env.AULITE_PORT, 10);
  }
  if (process.env.AULITE_MAX_BODY_MB) {
    config.server.maxBodyMb = Number(process.env.AULITE_MAX_BODY_MB);
  }
  checkLimit("server.maxBodyMb", config.server.maxBodyMb, 200);

  const { AULITE_CHECK_TIMEOUT_SECONDS: checkTimeout, AULITE_WITHHOLD_ANSWERS: withhold } = process.env;
  if (config.analysis && checkTimeout) config.analysis.checkTimeoutSeconds = Number(checkTimeout);
  if (config.analysis && withhold) config.analysis.withholdAnswers = withhold as unknown as boolean;
  readAnalysisConfig(config.analysis);

  if (process.env.AULITE_HOST) {
    config.server.host = process.env.AULITE_HOST;
  }
  // An empty one would mean all addresses.
  if (typeof config.server.host !== "string" || config.server.host.trim() === "") {
    throw new Error('server.host must be an address, such as 127.0.0.1, or 0.0.0.0 for all; found nothing');
  }
  if (process.env.AULITE_DOMAINS) {
    config.analysis.domains = process.env.AULITE_DOMAINS.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (process.env.AULITE_RULES_DIR) {
    config.analysis.rulesDir = process.env.AULITE_RULES_DIR;
  }
  if (process.env.AULITE_CERTIFICATE) {
    config.subscriber = { ...config.subscriber, certificate: process.env.AULITE_CERTIFICATE };
  }
  if (process.env.AULITE_API_KEYS) {
    config.auth = {
      apiKeys: process.env.AULITE_API_KEYS.split(",").map((s) => s.trim()).filter(Boolean),
    };
  }
  if (process.env.AULITE_RATE_LIMIT) {
    config.rateLimit = {
      requestsPerMinute: parseInt(process.env.AULITE_RATE_LIMIT, 10),
    };
  }
  if (config.anchor) {
    if (process.env.AULITE_ANCHOR_ENABLED) {
      config.anchor.enabled = process.env.AULITE_ANCHOR_ENABLED === "true";
    }
    if (process.env.AULITE_ANCHOR_INTERVAL) {
      config.anchor.intervalMinutes = parseInt(process.env.AULITE_ANCHOR_INTERVAL, 10);
    }
    if (process.env.AULITE_REKOR_URL) {
      config.anchor.rekorUrl = process.env.AULITE_REKOR_URL;
    }
    if (process.env.AULITE_SIGNING_KEY_PATH) {
      config.anchor.keyPath = process.env.AULITE_SIGNING_KEY_PATH;
    }
  }
  if (process.env.AZURE_OPENAI_API_KEY && process.env.AZURE_OPENAI_ENDPOINT) {
    config.provider.azure = {
      baseUrl: process.env.AZURE_OPENAI_ENDPOINT,
      apiKey: process.env.AZURE_OPENAI_API_KEY,
      deploymentId: process.env.AZURE_OPENAI_DEPLOYMENT ?? "gpt-4",
      apiVersion: process.env.AZURE_OPENAI_API_VERSION,
    };
  }

  const dp = config.provider.default;
  if (!config.provider[dp]) {
    throw new Error(`Default provider "${dp}" is not configured. Set ${dp.toUpperCase()}_API_KEY in .env`);
  }

  if (config.analysis.llmJudge.enabled && !config.provider.anthropic) {
    logger.warn("LLM judge is enabled but no Anthropic provider is configured; the judge will not run. Set ANTHROPIC_API_KEY.");
  }

  logger.debug("Provider configured", { provider: dp });
  return config;
}
