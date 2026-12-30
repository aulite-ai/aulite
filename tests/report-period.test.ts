import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { AuditLog } from "../src/logging/audit-log.js";
import { initDatabase } from "../src/logging/schema.js";
import { createServer } from "../src/proxy/server.js";
import { pdfText } from "./helpers/pdf-text.js";

describe("The period of a report", () => {
  let db: Database.Database;
  let app: ReturnType<typeof createServer>;

  beforeAll(() => {
    db = initDatabase(":memory:");
    const log = new AuditLog(db);
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const at of [
      "2027-03-30T23:59:59.999Z", "2027-03-31T00:00:00.000Z", "2027-03-31T12:00:30.500Z", "2027-03-31T23:59:59.999Z", "2027-04-01T00:00:00.000Z",
    ]) {
      vi.setSystemTime(new Date(at));
      log.append({ requestBody: "{}", responseBody: null, provider: "openai", model: "m", riskScore: 0, actionTaken: "pass", domains: ["hr"] });
    }
    app = createServer({
      server: { port: 0, host: "127.0.0.1" },
      provider: { default: "openai" },
      analysis: { mode: "advisory", domains: ["hr"], llmJudge: { enabled: false, model: "", sampleRate: 0 }, thresholds: { warn: 4, block: 7 } },
      logging: { database: ":memory:" },
    }, log);
  });
  afterAll(() => {
    vi.useRealTimers();
    db.close();
  });

  const counted = async (query: string) =>
    ((await (await app.request(`/api/stats?${query}`)).json()) as { overview: { totalRequests: number } }).overview.totalRequests;

  it.each([
    ["from=2027-03-31&to=2027-03-31", 3],
    ["from=2027-03-31&to=2027-04-01", 4],
    ["from=2027-01-01&to=2027-03-30", 1],
    ["from=2027-03-31&to=2027-03-31T12:00", 2],
    ["from=2027-03-31&to=2027-03-31T12:00:30Z", 2],
    ["from=2027-03-31&to=2027-03-31T12:00:30.499Z", 1],
    ["from=2027-03-31T12:00:30.5Z&to=2027-03-31", 2],
    ["from=2027-03-31T00:00:00Z&to=2027-03-31T00:00:00Z", 1],
    ["from=2027-03-31T00:00&to=2027-03-31T00:00", 1],
  ])("includes everything up to the end of what %s names", async (query, entries) => {
    expect(await counted(query)).toBe(entries);
  });

  it("ends with today, unless told otherwise", async () => {
    vi.setSystemTime(new Date("2027-03-31T05:00:00Z"));
    expect(await counted("")).toBe(4);
  });

  it.each(["audit", "fria", "monitoring"])("%s: contains the last day, which is printed by its date", async (type) => {
    const res = await app.request(`/api/reports/${type}?from=2027-03-31&to=2027-03-31`);
    const text = pdfText(Buffer.from(await res.arrayBuffer()));
    expect(text).toMatch(/Total [\w ]+: 3\b/);
    expect(text).toMatch(/2027-03-31 to 2027-03-31(?!T)/);
  });
});
