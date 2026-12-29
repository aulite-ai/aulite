import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TRUSTED_CONTENT_KEYS } from "./trusted-keys.js";

export const MANIFEST_FILE = "manifest.json";
export const SIGNATURE_FILE = "manifest.sig";

/**
 * verified  — files match the manifest, and the manifest is signed by a trusted Aulite key
 * untrusted — files match the manifest, but no trusted key signed it
 * modified  — files on disk differ from what the manifest declares
 * unsigned  — the rules directory has no manifest (custom or hand-written rules)
 */
export type ContentPackStatus = "verified" | "untrusted" | "modified" | "unsigned";

export interface ContentManifest {
  schema: 1;
  name: string;
  version: string;
  /** Date this pack was released (YYYY-MM-DD). */
  releasedAt: string;
  /** Date the rule content was last reviewed against the regulation (YYYY-MM-DD). */
  reviewedAt: string;
  /** Content file path (POSIX, relative to the pack root) -> sha256 hex. */
  files: Record<string, string>;
}

export interface ContentPackInfo {
  name: string;
  version: string;
  releasedAt: string | null;
  reviewedAt: string | null;
  /**
   * sha256 over the sorted digests of the content files actually on disk. It
   * identifies the rules that were evaluated, whatever the manifest claims.
   */
  digest: string;
  /** sha256 of manifest.json, or null when there is no usable manifest. */
  manifestDigest: string | null;
  status: ContentPackStatus;
  /** What differs from the manifest when status is "modified". */
  problems: string[];
  /** sha256 of every content file as inspected (POSIX path relative to the pack root). */
  files: Record<string, string>;
}

export interface ContentPackStamp {
  name: string;
  version: string;
  digest: string;
  manifestDigest: string | null;
  status: ContentPackStatus;
}

const IDENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const STATUSES: readonly string[] = ["verified", "untrusted", "modified", "unsigned"];

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Content packs are signed with ECDSA P-384 / SHA-384; signatures are fixed-length (r || s). */
const SIGNATURE_CURVE = "secp384r1";
const SIGNATURE_HASH = "sha384";
const SIGNATURE_BYTES = 96;

const MAX_PACK_DEPTH = 8;

function isSigningKey(key: KeyObject): boolean {
  return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === SIGNATURE_CURVE;
}

/** Sign `bytes` with a publisher key (ECDSA P-384 / SHA-384, fixed-length signature). */
export function signAsPublisher(bytes: Buffer, privateKeyPem: string): Buffer {
  const key = createPrivateKey(privateKeyPem);
  if (!isSigningKey(key)) throw new Error("Content signing key must be an ECDSA P-384 key");
  return sign(SIGNATURE_HASH, bytes, { key, dsaEncoding: "ieee-p1363" });
}

/** True if `signature` over `bytes` was made by one of `trustedKeys`. Never throws. */
export function isPublisherSignature(bytes: Buffer, signature: Buffer, trustedKeys: readonly string[]): boolean {
  if (signature.length !== SIGNATURE_BYTES) return false;

  return trustedKeys.some((pem) => {
    try {
      const key = createPublicKey(pem);
      return isSigningKey(key) && verify(SIGNATURE_HASH, bytes, { key, dsaEncoding: "ieee-p1363" }, signature);
    } catch {
      return false;
    }
  });
}

function has(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Hash every content file in a pack. Content is everything inside the pack's
 * sub-directories; top-level files (the manifest, source files in dev mode) and
 * dotfiles are not content. Symbolic links are followed, because the rule loader
 * follows them too: whatever it can read must be covered by the digest.
 */
export function digestContentFiles(dir: string): Record<string, string> {
  const found: Array<[string, string]> = [];

  const walk = (abs: string, rel: string, depth: number): void => {
    if (depth > MAX_PACK_DEPTH) throw new Error(`Rule content is nested too deeply (or links to itself) at ${abs}`);
    for (const name of readdirSync(abs)) {
      if (name.startsWith(".")) continue;
      const childAbs = join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const stat = statSync(childAbs, { throwIfNoEntry: false });
      if (!stat) continue; // dangling link: the loader cannot read it either
      if (stat.isDirectory()) walk(childAbs, childRel, depth + 1);
      else if (stat.isFile() && rel) found.push([childRel, sha256(readFileSync(childAbs))]);
    }
  };
  walk(dir, "", 0);

  found.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(found);
}

function fileSetDigest(files: Record<string, string>): string {
  return sha256(
    Object.entries(files)
      .map(([path, hash]) => `${hash}  ${path}\n`)
      .join(""),
  );
}

function parseManifest(raw: Buffer): ContentManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const m = parsed as Record<string, unknown>;

  if (m.schema !== 1) return null;
  if (typeof m.name !== "string" || !IDENT.test(m.name)) return null;
  if (typeof m.version !== "string" || !IDENT.test(m.version)) return null;
  if (typeof m.files !== "object" || m.files === null || Array.isArray(m.files)) return null;

  const files = m.files as Record<string, unknown>;
  for (const hash of Object.values(files)) {
    if (typeof hash !== "string" || !SHA256_HEX.test(hash)) return null;
  }

  return {
    schema: 1,
    name: m.name,
    version: m.version,
    releasedAt: typeof m.releasedAt === "string" ? m.releasedAt : "",
    reviewedAt: typeof m.reviewedAt === "string" ? m.reviewedAt : "",
    files: files as Record<string, string>,
  };
}

function isSignedByTrustedKey(manifestBytes: Buffer, dir: string, trustedKeys: readonly string[]): boolean {
  const sigPath = join(dir, SIGNATURE_FILE);
  if (!existsSync(sigPath)) return false;

  const signature = Buffer.from(readFileSync(sigPath, "utf8").trim(), "base64");
  return isPublisherSignature(manifestBytes, signature, trustedKeys);
}

/**
 * Inspect the rule content in `dir`: compare it to its manifest and check the
 * manifest signature. Never throws for a bad pack — the result says what is wrong.
 */
export function inspectContentPack(
  dir: string,
  trustedKeys: readonly string[] = TRUSTED_CONTENT_KEYS,
): ContentPackInfo {
  const files = digestContentFiles(dir);
  const manifestPath = join(dir, MANIFEST_FILE);

  const custom = (status: ContentPackStatus, problems: string[]): ContentPackInfo => ({
    name: "custom",
    version: "unversioned",
    releasedAt: null,
    reviewedAt: null,
    digest: fileSetDigest(files),
    manifestDigest: null,
    status,
    problems,
    files,
  });

  if (!existsSync(manifestPath)) return custom("unsigned", []);

  const raw = readFileSync(manifestPath);
  const manifest = parseManifest(raw);
  if (!manifest) return custom("modified", [`${MANIFEST_FILE} is not a valid content manifest`]);

  const problems: string[] = [];
  for (const [path, expected] of Object.entries(manifest.files)) {
    if (!has(files, path)) problems.push(`${path}: listed in the manifest but missing`);
    else if (files[path] !== expected) problems.push(`${path}: differs from the manifest`);
  }
  for (const path of Object.keys(files)) {
    if (!has(manifest.files, path)) problems.push(`${path}: not listed in the manifest`);
  }

  let status: ContentPackStatus;
  if (problems.length > 0) status = "modified";
  else status = isSignedByTrustedKey(raw, dir, trustedKeys) ? "verified" : "untrusted";

  return {
    name: manifest.name,
    version: manifest.version,
    releasedAt: manifest.releasedAt || null,
    reviewedAt: manifest.reviewedAt || null,
    digest: fileSetDigest(files),
    manifestDigest: sha256(raw),
    status,
    problems,
    files,
  };
}

const cache = new Map<string, ContentPackInfo>();

/** Cached inspection against the built-in trusted keys, for the running server. */
export function getContentPack(dir: string): ContentPackInfo {
  const key = resolve(dir);
  let info = cache.get(key);
  if (!info) {
    info = inspectContentPack(key);
    cache.set(key, info);
  }
  return info;
}

export function clearContentPackCache(): void {
  cache.clear();
}

/** The compact record written into every audit entry. */
export function contentPackStamp(
  info: Pick<ContentPackInfo, "name" | "version" | "digest" | "manifestDigest" | "status">,
): string {
  const stamp: ContentPackStamp = {
    name: info.name,
    version: info.version,
    digest: info.digest,
    manifestDigest: info.manifestDigest,
    status: info.status,
  };
  return JSON.stringify(stamp);
}

export function parseContentPackStamp(stamp: string | null | undefined): ContentPackStamp | null {
  if (!stamp) return null;
  try {
    const s = JSON.parse(stamp) as Record<string, unknown>;
    if (
      typeof s.name === "string" &&
      typeof s.version === "string" &&
      typeof s.digest === "string" &&
      (s.manifestDigest === null || typeof s.manifestDigest === "string") &&
      typeof s.status === "string" &&
      STATUSES.includes(s.status)
    ) {
      return {
        name: s.name,
        version: s.version,
        digest: s.digest,
        manifestDigest: s.manifestDigest as string | null,
        status: s.status as ContentPackStatus,
      };
    }
  } catch {
    // fall through
  }
  return null;
}

export interface ManifestMeta {
  name: string;
  version: string;
  releasedAt: string;
  reviewedAt: string;
}

/**
 * Write manifest.json for the content in `dir` and, when a private key is given,
 * manifest.sig next to it. Without a key any stale signature is removed.
 */
export function writeManifest(
  dir: string,
  meta: ManifestMeta,
  privateKeyPem?: string,
): { manifest: ContentManifest; signed: boolean } {
  if (!IDENT.test(meta.name)) throw new Error(`Invalid pack name: "${meta.name}"`);
  if (!IDENT.test(meta.version)) throw new Error(`Invalid pack version: "${meta.version}"`);

  const files = digestContentFiles(dir);
  if (Object.keys(files).length === 0) throw new Error(`No content files found under ${dir}`);

  const manifest: ContentManifest = { schema: 1, ...meta, files };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const sigPath = join(dir, SIGNATURE_FILE);

  let signature: Buffer | null = null;
  if (privateKeyPem) signature = signAsPublisher(bytes, privateKeyPem);

  writeFileSync(join(dir, MANIFEST_FILE), bytes);
  if (signature) writeFileSync(sigPath, `${signature.toString("base64")}\n`);
  else rmSync(sigPath, { force: true });

  return { manifest, signed: signature !== null };
}

export function generateContentKeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: SIGNATURE_CURVE });
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) as string,
  };
}
