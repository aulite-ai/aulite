import { parentPort, workerData } from "node:worker_threads";
import type { CompiledRule } from "../rules/types.js";
import type { LogContentMode } from "../config/types.js";
import type { CheckResult } from "./types.js";
import { recordContent, type Interaction, type RecordedContent } from "../logging/entry-content.js";
import { describeError } from "../utils/errors.js";
import { piiSteps } from "./checks/pii.js";
import { keywordSteps } from "./checks/keywords.js";
import { readings } from "./text.js";

/**
 * A thread of its own for everything that runs patterns over the text of a
 * request: the thread that serves requests never waits for a pattern, and this
 * one can be stopped in the middle of it. See worker-pool.ts for the other side.
 */

export interface WorkerSetup {
  rules: CompiledRule[];
  /** One number: how many patterns are done with the current text. */
  progress: SharedArrayBuffer;
}

export type Task =
  | { kind: "check"; requestText: string; responseText: string }
  | { kind: "record"; mode: LogContentMode; interaction: Interaction };

export type Reply =
  | { ready: true }
  | { found: CheckResult }
  | { done: true; recorded?: RecordedContent }
  | { failed: string };

const { rules, progress } = workerData as WorkerSetup;
const patternsDone = new Int32Array(progress);
const reply = (message: Reply): void => parentPort!.postMessage(message);

function* steps(requestText: string, responseText: string): Generator<CheckResult | null> {
  const texts = readings(requestText, responseText);
  yield* piiSteps(texts);
  yield* keywordSteps(texts, rules);
}

parentPort!.on("message", (task: Task) => {
  try {
    if (task.kind === "record") {
      reply({ done: true, recorded: recordContent(task.mode, task.interaction) });
      return;
    }
    // Reported one by one, so that what was found is known even if the rest is never done.
    for (const found of steps(task.requestText, task.responseText)) {
      Atomics.add(patternsDone, 0, 1);
      if (found) reply({ found });
    }
    reply({ done: true });
  } catch (err) {
    reply({ failed: describeError(err) });
  }
});
reply({ ready: true });
