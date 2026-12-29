import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export interface VersionInfo {
  version: string;
  /** Release codename of the current minor line (see RELEASING.md). */
  codename: string | null;
}

/** Version and codename from Aulite's own package.json. */
export function readVersionInfo(): VersionInfo {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(here, "../package.json"), resolve(process.cwd(), "package.json")];

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const pkg = JSON.parse(readFileSync(path, "utf-8")) as { name?: string; version?: string; codename?: string };
      if (pkg.name !== "aulite") continue; // some other project's package.json
      return { version: pkg.version ?? "0.0.0", codename: pkg.codename ?? null };
    } catch {
      // unreadable package.json — try the next candidate
    }
  }
  return { version: "0.0.0", codename: null };
}

export function formatVersion(info: VersionInfo): string {
  return info.codename ? `${info.version} "${info.codename}"` : info.version;
}
