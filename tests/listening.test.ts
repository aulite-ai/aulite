import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Whether somebody takes connections there. */
const listensOn = (host: string, port: number) => new Promise<boolean>((done) => {
  const socket = connect({ host, port, timeout: 2000 });
  const finish = (answer: boolean) => { socket.destroy(); done(answer); };
  socket.once("connect", () => finish(true)).once("error", () => finish(false)).once("timeout", () => finish(false));
});

const freePort = () => new Promise<number>((done) => {
  const server = createServer().listen(0, () => {
    const { port } = server.address() as { port: number };
    server.close(() => done(port));
  });
});

describe("The started proxy", () => {
  let dir = "";
  let running: ChildProcess | null = null;
  afterEach(async () => {
    if (running && running.exitCode === null) {
      const ended = new Promise((done) => running!.once("exit", done));
      running.kill("SIGKILL");
      await ended;
    }
    running = null;
    rmSync(dir, { recursive: true, force: true });
  });

  const start = async (host: string): Promise<number> => {
    dir = mkdtempSync(join(tmpdir(), "aulite-listening-"));
    const port = await freePort();
    running = spawn(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, resolve("src/index.ts")], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, AULITE_DATA_DIR: dir, AULITE_HOST: host, AULITE_PORT: String(port), ANTHROPIC_API_KEY: "test" },
      stdio: "ignore",
    });
    const deadline = Date.now() + 30_000;
    while (!(await listensOn("127.0.0.1", port))) {
      if (running.exitCode !== null || Date.now() > deadline) throw new Error(`The proxy did not start (exit code ${running.exitCode})`);
      await new Promise((r) => setTimeout(r, 50));
    }
    return port;
  };

  // Of these, macOS has only ::1 and Linux only 127.0.0.2 in every case. Whoever listens everywhere is there as well.
  const elsewhere = async (port: number) => [await listensOn("::1", port), await listensOn("127.0.0.2", port)];

  it.each(["127.0.0.1", "localhost"])("listens on %s and nowhere else, if that is the host", async (host) => {
    expect(await elsewhere(await start(host))).toEqual([false, false]);
  }, 40_000);

  it("listens on all addresses with 0.0.0.0", async () => {
    expect(await elsewhere(await start("0.0.0.0"))).toContain(true);
  }, 40_000);
});
