import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultStatePaths, loadConfig } from "../src/config/config.js";

describe("Where the audit log and the signing key live", () => {
  it("is the working directory unless a data directory is set", () => {
    expect(defaultStatePaths({})).toEqual({ database: "./aulite-audit.db", keyPath: "./aulite-signing-key.pem" });
    expect(defaultStatePaths({ AULITE_DATA_DIR: "  " })).toEqual(defaultStatePaths({}));
  });

  it("is the data directory when one is set", () => {
    expect(defaultStatePaths({ AULITE_DATA_DIR: "/app/data" })).toEqual({
      database: "/app/data/aulite-audit.db",
      keyPath: "/app/data/aulite-signing-key.pem",
    });
  });

  describe("in the loaded configuration", () => {
    const saved = { ...process.env };
    const cwd = process.cwd();
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "aulite-state-"));
      process.chdir(dir);
      process.env.ANTHROPIC_API_KEY = "test";
      delete process.env.AULITE_DATA_DIR;
      delete process.env.AULITE_DATABASE;
      delete process.env.AULITE_SIGNING_KEY_PATH;
    });
    afterEach(() => {
      process.chdir(cwd);
      process.env = { ...saved };
      rmSync(dir, { recursive: true, force: true });
    });

    it("moves both defaults into the data directory", () => {
      process.env.AULITE_DATA_DIR = "/app/data";
      const config = loadConfig();
      expect(config.logging.database).toBe("/app/data/aulite-audit.db");
      expect(config.anchor?.keyPath).toBe("/app/data/aulite-signing-key.pem");
      // Only the paths move.
      expect(config.anchor?.enabled).toBe(false);
      expect(config.logging.retentionDays).toBe(365);
    });

    it("leaves a path alone that the config file sets", () => {
      // A deployment that chose its own paths keeps them when the image starts setting a data directory.
      writeFileSync("aulite.config.yml", "logging:\n  database: /srv/audit/log.db\nanchor:\n  keyPath: /srv/keys/deployment.pem\n");
      process.env.AULITE_DATA_DIR = "/app/data";
      const config = loadConfig();
      expect(config.logging.database).toBe("/srv/audit/log.db");
      expect(config.anchor?.keyPath).toBe("/srv/keys/deployment.pem");
    });

    it("lets the variable of a single path win over everything", () => {
      writeFileSync("aulite.config.yml", "logging:\n  database: /srv/audit/log.db\n");
      process.env.AULITE_DATA_DIR = "/app/data";
      process.env.AULITE_DATABASE = "/mnt/audit.db";
      process.env.AULITE_SIGNING_KEY_PATH = "/mnt/key.pem";
      const config = loadConfig();
      expect(config.logging.database).toBe("/mnt/audit.db");
      expect(config.anchor?.keyPath).toBe("/mnt/key.pem");
    });
  });
});
