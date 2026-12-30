import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.js";
import { logger } from "../src/utils/logger.js";

describe("Settings for the text in the audit log", () => {
  const saved = { ...process.env };
  const cwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aulite-logging-"));
    process.chdir(dir);
    process.env.ANTHROPIC_API_KEY = "test";
    delete process.env.AULITE_LOG_CONTENT;
    delete process.env.AULITE_CONTENT_RETENTION_DAYS;
  });
  afterEach(() => {
    process.chdir(cwd);
    process.env = { ...saved };
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const configure = (yaml: string) => writeFileSync("aulite.config.yml", `logging:\n${yaml}`);

  it("keeps the full text for good unless told otherwise", () => {
    expect(loadConfig().logging).toMatchObject({ content: "full" });
    expect(loadConfig().logging.contentRetentionDays).toBeUndefined();
  });

  it("reads both settings from the file, and from the environment first", () => {
    configure("  content: redacted\n  contentRetentionDays: 200\n");
    expect(loadConfig().logging).toMatchObject({ content: "redacted", contentRetentionDays: 200 });

    process.env.AULITE_LOG_CONTENT = "none";
    process.env.AULITE_CONTENT_RETENTION_DAYS = "30";
    expect(loadConfig().logging).toMatchObject({ content: "none", contentRetentionDays: 30 });
  });

  it.each([
    "  content: metadata\n",
    "  content: Redacted\n",
    "  content:\n",
    "  content: false\n",
  ])("does not start on an unknown content mode: %j", (yaml) => {
    configure(yaml);
    expect(() => loadConfig()).toThrow(/logging\.content must be one of full, redacted, none/);
  });

  it.each(["  contents: none\n", "  Content: none\n", "  content: none\n  retention: 5\n"])(
    "does not start on a setting it does not know: %j", (yaml) => {
      configure(yaml);
      expect(() => loadConfig()).toThrow(/Unknown setting in the logging section/);
    });

  it("does not start on an empty section", () => {
    configure("");
    expect(() => loadConfig()).toThrow(/logging section is empty/);
  });

  it.each([
    "  contentRetentionDays: 0\n",
    "  contentRetentionDays: -1\n",
    "  contentRetentionDays: soon\n",
    "  contentRetentionDays:\n",
    '  contentRetentionDays: "90"\n',
  ])("does not start on a retention period it cannot follow: %j", (yaml) => {
    configure(yaml);
    expect(() => loadConfig()).toThrow(/logging\.contentRetentionDays must be a number of days/);
  });

  it("deletes nothing because of the old retentionDays setting, and says so", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    configure("  retentionDays: 1\n");
    expect(loadConfig().logging.contentRetentionDays).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("logging.retentionDays has no effect"));
  });
});

describe("Limits of the checks and of a request", () => {
  const saved = { ...process.env };
  const cwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aulite-limits-"));
    process.chdir(dir);
    process.env.ANTHROPIC_API_KEY = "test";
    delete process.env.AULITE_MAX_BODY_MB;
    delete process.env.AULITE_CHECK_TIMEOUT_SECONDS;
  });
  afterEach(() => {
    process.chdir(cwd);
    process.env = { ...saved };
    rmSync(dir, { recursive: true, force: true });
  });
  const limits = () => {
    const { server, analysis } = loadConfig();
    return [server.maxBodyMb, analysis.checkTimeoutSeconds];
  };

  it("have defaults, and are read from the file, and from the environment first", () => {
    expect(limits()).toEqual([10, 30]);
    writeFileSync("aulite.config.yml", "server:\n  maxBodyMb: 2\nanalysis:\n  checkTimeoutSeconds: 5\n");
    expect(limits()).toEqual([2, 5]);
    process.env.AULITE_MAX_BODY_MB = "0.5";
    process.env.AULITE_CHECK_TIMEOUT_SECONDS = "60";
    expect(limits()).toEqual([0.5, 60]);
  });

  it.each(["0", "-1", ".nan", ".inf", "ten", "'10'", "", "100000"])("do not start the proxy with %j", (value) => {
    writeFileSync("aulite.config.yml", `server:\n  maxBodyMb: ${value}\n`);
    expect(() => loadConfig()).toThrow(/server\.maxBodyMb must be a number above 0 and up to 200/);
    writeFileSync("aulite.config.yml", `analysis:\n  checkTimeoutSeconds: ${value}\n`);
    expect(() => loadConfig()).toThrow(/analysis\.checkTimeoutSeconds must be a number above 0 and up to 600/);
  });

  it("include how much the judge is shown", () => {
    const shown = () => loadConfig().analysis.llmJudge.maxCharacters;
    expect(shown()).toBe(20_000);
    writeFileSync("aulite.config.yml", "analysis:\n  llmJudge:\n    enabled: true\n");
    expect(shown()).toBe(20_000);
    writeFileSync("aulite.config.yml", "analysis:\n  llmJudge:\n    maxCharacters: 50000\n");
    expect(shown()).toBe(50_000);
    writeFileSync("aulite.config.yml", "analysis:\n  llmJudge:\n    maxCharacters: 0\n");
    expect(shown).toThrow(/llmJudge\.maxCharacters must be a number above 0/);
  });

  it("do not start the proxy with an unreadable value in the environment", () => {
    process.env.AULITE_CHECK_TIMEOUT_SECONDS = "30s";
    expect(() => loadConfig()).toThrow(/checkTimeoutSeconds must be a number/);
  });
});

describe("Settings that must not fail open", () => {
  const saved = { ...process.env };
  const cwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aulite-switches-"));
    process.chdir(dir);
    process.env.ANTHROPIC_API_KEY = "test";
    delete process.env.AULITE_WITHHOLD_ANSWERS;
    delete process.env.AULITE_HOST;
  });
  afterEach(() => {
    process.chdir(cwd);
    process.env = { ...saved };
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  const configure = (yaml: string) => writeFileSync("aulite.config.yml", yaml);
  const withheld = () => loadConfig().analysis.withholdAnswers;

  it("withhold answers only when told to, in the file or in the environment first", () => {
    expect(withheld()).toBe(false);
    configure("analysis:\n  mode: enforcing\n  withholdAnswers: true\n");
    expect(withheld()).toBe(true);
    process.env.AULITE_WITHHOLD_ANSWERS = "false";
    expect(withheld()).toBe(false);
    process.env.AULITE_WITHHOLD_ANSWERS = "";
    expect(withheld()).toBe(true);
    configure("analysis:\n  mode: enforcing\n");
    process.env.AULITE_WITHHOLD_ANSWERS = "true";
    expect(withheld()).toBe(true);
  });

  it.each(["yes", "1", "'on'", ""])("do not start the proxy with withholdAnswers: %j", (value) => {
    configure(`analysis:\n  mode: enforcing\n  withholdAnswers: ${value}\n`);
    expect(() => loadConfig()).toThrow(/analysis\.withholdAnswers must be true or false/);
  });

  it("take a switch or a number from the environment, where everything is a string", () => {
    process.env.JUDGE = "true";
    process.env.BLOCK = "7.5";
    configure("analysis:\n  llmJudge:\n    enabled: ${JUDGE}\n    failClosed: ${JUDGE}\n    sampleRate: ${NONE}0\n  thresholds:\n    warn: 3\n    block: ${BLOCK}\n");
    const { llmJudge, thresholds } = loadConfig().analysis;
    expect(llmJudge).toMatchObject({ enabled: true, failClosed: true, sampleRate: 0 });
    expect(thresholds).toEqual({ warn: 3, block: 7.5 });
  });

  it.each([
    ["llmJudge:\n    failClosed: yes", /llmJudge\.failClosed must be true or false; found "yes"/],
    ["llmJudge:\n    failClosed: ${NOT_SET}", /llmJudge\.failClosed must be true or false/],
    ["llmJudge:\n    enabled: on", /llmJudge\.enabled must be true or false/],
    ["llmJudge:\n    sampleRate: 10", /llmJudge\.sampleRate must be a number, 0 or more and up to 1/],
    ["llmJudge:\n    sampleRate: often", /llmJudge\.sampleRate must be a number/],
    ["llmJudge:\n    failclosed: true", /Unknown setting in the analysis\.llmJudge section: failclosed/],
    ["llmJudge:", /The analysis\.llmJudge section is empty/],
    ["thresholds:\n    block: 7,5", /thresholds\.block must be a number, 0 or more; found "7,5"/],
    ["thresholds:\n    block: high", /thresholds\.block must be a number/],
    ["thresholds:\n    warn:", /thresholds\.warn must be a number/],
    ["thresholds:\n    warn: -1", /thresholds\.warn must be a number/],
    ["thresholds:\n    blocked: 7", /Unknown setting in the analysis\.thresholds section: blocked/],
    ["withholdAnswer: true", /Unknown setting in the analysis section: withholdAnswer\. Known are mode/],
  ])("do not start the proxy with %j", (yaml, message) => {
    configure(`analysis:\n  ${yaml}\n`);
    expect(() => loadConfig()).toThrow(message);
  });

  it("say when a section does not exist", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    configure("analysys:\n  mode: enforcing\nserver:\n  port: 3001\n");
    expect(loadConfig().analysis.mode).toBe("advisory");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("sections that do not exist"), expect.objectContaining({ sections: ["analysys"] }));
  });

  it("start the proxy with the example that is in the documentation", () => {
    copyFileSync(join(cwd, "aulite.config.example.yml"), "aulite.config.yml");
    process.env.OPENAI_API_KEY = "test";
    expect(loadConfig().analysis.thresholds.block).toBeGreaterThan(0);
  });

  it("say that nothing is withheld in advisory mode", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    configure("analysis:\n  withholdAnswers: true\n");
    loadConfig();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no effect in advisory mode"));
  });

  it.each(["enforce", "Enforcing", "", "true"])("do not start the proxy with mode: %j", (mode) => {
    configure(`analysis:\n  mode: ${mode}\n`);
    expect(() => loadConfig()).toThrow(/analysis\.mode must be advisory or enforcing/);
  });

  it("do not listen everywhere because the address is missing", () => {
    expect(loadConfig().server.host).toBe("0.0.0.0");
    process.env.AULITE_HOST = "127.0.0.1";
    expect(loadConfig().server.host).toBe("127.0.0.1");
    delete process.env.AULITE_HOST;
    configure("server:\n  host:\n");
    expect(() => loadConfig()).toThrow(/server\.host must be an address/);
  });
});
