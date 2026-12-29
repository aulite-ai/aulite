import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { readVersionInfo, formatVersion } from "../src/version.js";

describe("Version info", () => {
  it("reads version and codename from Aulite's package.json", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf-8"));
    expect(readVersionInfo()).toEqual({ version: pkg.version, codename: pkg.codename ?? null });
  });

  it("formats the version with and without a codename", () => {
    expect(formatVersion({ version: "0.5.0", codename: "Annals" })).toBe('0.5.0 "Annals"');
    expect(formatVersion({ version: "0.5.0", codename: null })).toBe("0.5.0");
  });
});
