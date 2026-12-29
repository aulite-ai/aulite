import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { AuliteConfig } from "../config/types.js";
import type { RecordedContent } from "../logging/entry-content.js";
import { loadRulePacks } from "../rules/loader.js";
import type { CompiledRule } from "../rules/types.js";
import { describeError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import type { CheckResult } from "./types.js";
import type { Reply, Task, WorkerSetup } from "./worker.js";

/** From this length on, a text can take long enough to matter to the requests behind it. */
const LONG_TEXT = 50_000;

/** A shorter text that is not done after this time is slow, and treated like a long one. Usual are a few milliseconds. */
const SLOW_AFTER_MS = 250;

/** Two at least: one of them is always left to the short texts. More than three would mostly add memory. */
const POOL_SIZE = Math.min(3, Math.max(2, availableParallelism() - 1));

export interface Outcome {
  found: CheckResult[];
  recorded?: RecordedContent;
  /** Patterns that were done with the text. Null if no thread was free for it at any time. */
  patternsDone: number | null;
  /** Why the task is not complete, or null if it is. */
  stopped: "time" | "error" | null;
}

interface Job {
  task: Task;
  long: boolean;
  found: CheckResult[];
  timers: NodeJS.Timeout[];
  /** Its time is over. */
  expired: boolean;
  /** Counts the patterns that are done, from the moment it has had a thread. */
  progress: Int32Array | null;
  /** How far it came before it had to give its thread back. */
  before: Pick<Outcome, "found" | "patternsDone"> | null;
  settle: (outcome: Pick<Outcome, "stopped" | "recorded">) => void;
}

interface Member {
  worker: Worker;
  ready: Promise<void>;
  progress: Int32Array;
  job: Job | null;
}

function lengthOf(task: Task): number {
  if (task.kind === "check") return task.requestText.length + task.responseText.length;
  return task.interaction.requestBody.length + (task.interaction.responseBody?.length ?? 0);
}

/** The patterns read a text in the same order every time, so the run that came farther found everything the other did. */
function farthest({ found, progress, before }: Job): Pick<Outcome, "found" | "patternsDone"> {
  const patternsDone = progress && Atomics.load(progress, 0);
  return before && (before.patternsDone ?? 0) > (patternsDone ?? 0) ? before : { found, patternsDone };
}

/** A message can be waiting behind a timer if this thread was busy. It is read first. */
function after(ms: number, run: () => void): NodeJS.Timeout {
  return setTimeout(() => setImmediate(run), ms);
}

/** The build has the compiled worker next to it. The sources need tsx, which a new thread has to load by itself. */
function startWorker(workerData: WorkerSetup): Worker {
  // The keys of the providers are in the environment, and a worker has no use for them.
  const env = Object.fromEntries(["AULITE_LOG_LEVEL", "NO_COLOR"].flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
  if (!import.meta.url.endsWith(".ts")) {
    return new Worker(new URL("./analysis/worker.js", import.meta.url), { workerData, env });
  }
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;
  const source = new URL("./worker.ts", import.meta.url).href;
  const start = `import { register } from ${JSON.stringify(tsx)}; register(); await import(${JSON.stringify(source)});`;
  return new Worker(new URL(`data:text/javascript,${encodeURIComponent(start)}`), { workerData, env });
}

/**
 * The threads that run the patterns, for one set of rules. The rules are handed
 * over and not read again from their files: what a new thread evaluates is what
 * was inspected at startup and is recorded in the audit log.
 */
export class WorkerPool {
  private readonly members = new Set<Member>();
  private readonly waiting: Job[] = [];

  constructor(
    private readonly rules: CompiledRule[],
    private readonly onError: (reason: string) => void,
    private readonly size = POOL_SIZE,
  ) {}

  /** Start all threads and wait for them, so that the first requests do not. Fails if one cannot start. */
  async warmUp(): Promise<void> {
    while (this.members.size < this.size) this.add();
    await Promise.all([...this.members].map(async (member) => {
      member.worker.ref();
      await member.ready;
      if (!member.job) member.worker.unref();
    }));
  }

  /**
   * Run a task for at most `limitMs`, including the time it waits for a free
   * thread. When the time is over, the thread is stopped, wherever it is.
   */
  run(task: Task, limitMs: number): Promise<Outcome> {
    return new Promise((resolve) => {
      const job: Job = {
        task,
        long: lengthOf(task) >= LONG_TEXT,
        found: [],
        timers: [after(limitMs, () => this.expire(job))],
        expired: false,
        progress: null,
        before: null,
        settle: ({ stopped, recorded }) => {
          job.timers.forEach(clearTimeout);
          resolve({ recorded, stopped, ...farthest(job) });
        },
      };
      this.waiting.push(job);
      this.dispatch();
    });
  }

  /** Stop the threads. What they were doing is reported as not complete. */
  async close(): Promise<void> {
    const members = [...this.members];
    this.members.clear();
    for (const job of [...this.waiting.splice(0), ...members.flatMap(({ job }) => job ?? [])]) job.settle({ stopped: "error" });
    await Promise.all(members.map(({ worker }) => worker.terminate()));
  }

  private add(): Member {
    const progress = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const worker = startWorker({ rules: this.rules, progress });
    const ready = new Promise<void>((resolve, reject) => {
      worker.once("message", () => resolve()); // the first one says that it is ready
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("A thread for the checks ended while starting")));
    });
    ready.catch(() => {}); // `lose` reports it, `warmUp` passes it on
    const member: Member = { worker, ready, progress: new Int32Array(progress), job: null };
    this.members.add(member);
    worker.on("message", (message: Reply) => this.receive(member, message));
    worker.on("error", (err) => this.lose(member, describeError(err)));
    worker.on("exit", () => this.lose(member, "the thread ended"));
    // An idle thread does not keep the program running.
    worker.unref();
    return member;
  }

  /** Without a thread, the tasks wait for one that is busy, or until their time is over. */
  private addIfPossible(): Member | null {
    if (this.members.size >= this.size) return null;
    try {
      return this.add();
    } catch (err) {
      this.onError(describeError(err));
      return null;
    }
  }

  private longRunning(): number {
    return [...this.members].filter(({ job }) => job?.long).length;
  }

  private dispatch(): void {
    // One thread is always left to short texts: long ones cannot hold up all others.
    let longRunning = this.longRunning();
    for (const job of [...this.waiting]) {
      if (job.long && longRunning >= this.size - 1) continue;
      const free = [...this.members].find((member) => member.job === null) ?? this.addIfPossible();
      if (!free) return;
      if (job.long) longRunning++;
      this.waiting.splice(this.waiting.indexOf(job), 1);
      free.job = job;
      free.progress[0] = 0;
      job.progress = free.progress;
      job.found = [];
      free.worker.ref();
      free.worker.postMessage(job.task);
      if (!job.long) this.watch(free, job);
    }
  }

  private receive(member: Member, message: Reply): void {
    const { job } = member;
    if (!job || "ready" in message) return;
    if ("found" in message) {
      job.found.push(message.found);
      return;
    }
    member.job = null;
    member.worker.unref();
    if ("failed" in message) this.onError(message.failed);
    job.settle("failed" in message ? { stopped: "error" } : { stopped: null, recorded: message.recorded });
    this.dispatch();
  }

  private expire(job: Job): void {
    job.expired = true;
    const waiting = this.waiting.indexOf(job);
    if (waiting >= 0) {
      this.waiting.splice(waiting, 1);
      job.settle({ stopped: "time" });
      return;
    }
    const member = [...this.members].find((m) => m.job === job);
    if (member) void this.stop(member, job);
  }

  /** The time a new thread needs to start does not count: on a busy machine that is longer than the text takes. */
  private watch(member: Member, job: Job): void {
    member.ready.then(() => {
      if (member.job === job) job.timers.push(after(SLOW_AFTER_MS, () => this.treatAsLong(member, job)));
    }, () => {}); // see `lose`
  }

  /** A short text turned out to be slow. If it has the last thread, it waits for its turn among the long ones. */
  private treatAsLong(member: Member, job: Job): void {
    if (member.job !== job || !this.members.has(member)) return;
    job.long = true;
    if (this.longRunning() >= this.size) void this.stop(member, job);
  }

  /** Stop the thread of a task, wherever it is. What it has found arrives until it has ended. */
  private async stop(member: Member, job: Job): Promise<void> {
    this.members.delete(member);
    await member.worker.terminate();
    if (member.job === job) { // and not done at the last moment
      member.job = null;
      if (job.expired) job.settle({ stopped: "time" });
      else {
        job.before = farthest(job);
        this.waiting.push(job);
      }
    }
    this.dispatch();
  }

  /** A thread that ended by itself, for example for want of memory. */
  private lose(member: Member, reason: string): void {
    if (!this.members.delete(member)) return;
    const { job } = member;
    member.job = null;
    this.onError(reason);
    job?.settle({ stopped: "error" });
    this.dispatch();
  }
}

export const DEFAULT_CHECK_TIMEOUT_SECONDS = 30;

/** How long the patterns may take with one text, in milliseconds. */
export function checkLimitMs(config: AuliteConfig): number {
  return (config.analysis.checkTimeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS) * 1000;
}

const pools = new WeakMap<CompiledRule[], WorkerPool>();

/** The threads for the rules of this configuration. They start when they are first needed, or with `warmUp`. */
export function poolFor(config: AuliteConfig): WorkerPool {
  const { rules } = loadRulePacks(config.analysis.domains, config.analysis.rulesDir);
  let pool = pools.get(rules);
  if (!pool) {
    pool = new WorkerPool(rules, (reason) => logger.error("A thread for the pattern checks failed", { error: reason }));
    pools.set(rules, pool);
  }
  return pool;
}
