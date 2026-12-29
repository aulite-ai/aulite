import { createHash } from "node:crypto";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { KeywordRule, LoadedRulePack } from "./types.js";
import { getContentPack, clearContentPackCache } from "./content-pack.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface MergedRules {
  rules: Array<{ regex: RegExp; rule: KeywordRule }>;
  prompt: string;
}

export interface DomainInfo {
  name: string;
  description: string;
  ruleCount: number;
}

/**
 * A domain is a single directory directly under the rules directory. The name
 * rule keeps the loader inside the files that the content-pack digest covers:
 * no path separators, no "..", no dot-directories, no empty name.
 */
const DOMAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function isValidDomainName(name: string): boolean {
  return DOMAIN_NAME.test(name);
}

function domainDir(baseDir: string, domain: string): string {
  if (!isValidDomainName(domain)) {
    throw new Error(`Invalid domain name: "${domain}". Use letters, digits, "-" and "_" only.`);
  }
  const dir = resolve(baseDir, domain);
  if (dirname(dir) !== baseDir) {
    throw new Error(`Domain "${domain}" resolves outside the rules directory.`);
  }
  return dir;
}

const cache = new Map<string, MergedRules>();
let resolvedRulesDir: string | null = null;

/**
 * Auto-detect the rules directory. Works in:
 * - Dev mode (tsx): __dirname = src/rules/
 * - Production bundle (tsup): dist/rules/ or cwd/dist/rules/
 * - Docker: /app/dist/rules/ or /app/rules/
 * Can be overridden via AULITE_RULES_DIR env var.
 */
function findRulesDir(): string {
  if (resolvedRulesDir) return resolvedRulesDir;

  if (process.env.AULITE_RULES_DIR) {
    const dir = resolve(process.env.AULITE_RULES_DIR);
    if (existsSync(resolve(dir, "base", "rules.yml"))) {
      resolvedRulesDir = dir;
      return dir;
    }
    throw new Error(
      `AULITE_RULES_DIR="${process.env.AULITE_RULES_DIR}" does not contain base/rules.yml`,
    );
  }

  const candidates = [
    __dirname, // dev: src/rules/
    resolve(__dirname, "rules"), // prod bundled: dist/ → dist/rules/
    resolve(process.cwd(), "dist", "rules"),
    resolve(process.cwd(), "src", "rules"),
    resolve(process.cwd(), "rules"),
  ];

  for (const dir of candidates) {
    if (existsSync(resolve(dir, "base", "rules.yml"))) {
      resolvedRulesDir = dir;
      return dir;
    }
  }

  throw new Error(
    "Could not find rules directory.\n" +
      "Set AULITE_RULES_DIR env var or 'analysis.rulesDir' in config.\n" +
      `Searched: ${candidates.join(", ")}`,
  );
}

/** Absolute path of the rules directory in use (explicit override or auto-detected). */
export function resolveRulesDir(rulesDir?: string): string {
  return rulesDir ? resolve(rulesDir) : findRulesDir();
}

/**
 * Read a rule file and check it against the content-pack inspection. The audit
 * log records the digest taken at inspection, so the rules that get evaluated
 * must be those exact bytes: a file that changed or appeared since then is refused.
 */
function readInspected(baseDir: string, relPath: string, inspected: Record<string, string>): string {
  const bytes = readFileSync(resolve(baseDir, relPath));
  const expected = Object.prototype.hasOwnProperty.call(inspected, relPath) ? inspected[relPath] : null;

  if (expected === null) {
    throw new Error(
      `Rule file "${relPath}" was not part of the rule content when it was inspected ` +
        `(domain names are case-sensitive). Restart Aulite to re-inspect the rule content.`,
    );
  }
  if (createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error(
      `Rule file "${relPath}" changed after the rule content was inspected. ` +
        `Restart Aulite to re-inspect the rule content.`,
    );
  }
  return bytes.toString("utf-8");
}

/**
 * Reject rules that would misbehave at evaluation time: a missing pattern
 * compiles to a regex that matches everything, and a non-numeric score poisons
 * the overall score.
 */
function validateRules(parsed: unknown, domain: string): KeywordRule[] {
  if (!Array.isArray(parsed)) {
    throw new Error(`Rule pack "${domain}": rules.yml must contain a list of rules`);
  }
  parsed.forEach((rule: unknown, i: number) => {
    const r = (rule ?? {}) as Record<string, unknown>;
    if (typeof r.pattern !== "string" || r.pattern.length === 0) {
      throw new Error(`Rule pack "${domain}": rule #${i + 1} has no pattern`);
    }
    if (typeof r.score !== "number" || !Number.isFinite(r.score)) {
      throw new Error(`Rule pack "${domain}": rule #${i + 1} has an invalid score (must be a number)`);
    }
  });
  return parsed as KeywordRule[];
}

function loadPack(baseDir: string, domain: string, inspected: Record<string, string>): LoadedRulePack {
  const dir = domainDir(baseDir, domain);
  const rulesPath = resolve(dir, "rules.yml");

  if (!existsSync(rulesPath)) {
    throw new Error(`Rule pack "${domain}" missing rules.yml at ${rulesPath}`);
  }

  const rules = validateRules(parseYaml(readInspected(baseDir, `${domain}/rules.yml`, inspected)), domain);
  const prompt = existsSync(resolve(dir, "prompt.txt"))
    ? readInspected(baseDir, `${domain}/prompt.txt`, inspected)
    : "";

  return { domain, rules, prompt };
}

export function loadRulePacks(domains: string[], rulesDir?: string): MergedRules {
  const cacheKey = `${rulesDir ?? ""}:${[...domains].sort().join(",")}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const baseDir = rulesDir ? resolve(rulesDir) : findRulesDir();

  const inspected = getContentPack(baseDir).files;

  const basePack = loadPack(baseDir, "base", inspected);

  const domainPacks: LoadedRulePack[] = [];
  for (const domain of domains) {
    const dir = domainDir(baseDir, domain);
    if (!existsSync(dir)) {
      const available = discoverDomains(baseDir);
      const listing = available.map((d) => `  - ${d.name}: ${d.description}`).join("\n");
      throw new Error(
        `Unknown domain: "${domain}".\n\nAvailable domains:\n${listing}\n\n` +
          `Configure domains in aulite.config.yml or via AULITE_DOMAINS env var.`,
      );
    }
    domainPacks.push(loadPack(baseDir, domain, inspected));
  }

  const allRules = [...basePack.rules];
  for (const pack of domainPacks) {
    allRules.push(...pack.rules);
  }

  // "s": the checks read a body with its line breaks resolved, and a phrase
  // with a gap in it (`.{0,200}`) can go over the end of a line.
  const compiled = allRules.map((rule) => ({
    regex: new RegExp(rule.pattern, "gis"),
    rule,
  }));

  const promptParts = [basePack.prompt];
  for (const pack of domainPacks) {
    if (pack.prompt) {
      promptParts.push(pack.prompt);
    }
  }

  const result: MergedRules = {
    rules: compiled,
    prompt: promptParts.join("\n\n"),
  };

  cache.set(cacheKey, result);
  return result;
}

/** Discover all available domain packs by scanning the rules directory. */
export function discoverDomains(rulesDir?: string): DomainInfo[] {
  const baseDir = rulesDir ?? findRulesDir();
  const entries = readdirSync(baseDir, { withFileTypes: true });

  const result: DomainInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "base" || !isValidDomainName(entry.name)) continue;

    const dir = resolve(baseDir, entry.name);
    const rulesPath = resolve(dir, "rules.yml");
    if (!existsSync(rulesPath)) continue;

    let description = entry.name;
    const promptPath = resolve(dir, "prompt.txt");
    if (existsSync(promptPath)) {
      const firstLine = readFileSync(promptPath, "utf-8").split("\n")[0];
      const match = firstLine.match(/DOMAIN-SPECIFIC ANALYSIS:\s*(.+)/);
      if (match) description = match[1].trim();
    }

    const rules = parseYaml(readFileSync(rulesPath, "utf-8")) as KeywordRule[];
    result.push({ name: entry.name, description, ruleCount: rules.length });
  }

  return result.sort((a, b) => a.name.localeCompare(b.name));
}

/** Clear the internal cache. Useful for testing. */
export function clearRuleCache(): void {
  cache.clear();
  resolvedRulesDir = null;
  clearContentPackCache();
}
