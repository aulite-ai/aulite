export interface SseEvent {
  /** Name from the `event:` line, or "" if there is none. */
  event: string;
  data: string;
}

/** Splits a text/event-stream into events, whatever line ends and spacing the sender uses. */
export class SseParser {
  private rest = "";
  private endsInCr = false;
  private event = "";
  private data: string[] = [];

  push(chunk: string): SseEvent[] {
    // A long line arrives in many pieces: it is only searched once it is complete.
    if (!/[\r\n]/.test(chunk) && !this.endsInCr) {
      this.rest += chunk;
      return [];
    }
    const text = this.rest + chunk;
    // A line break can be split between two chunks: "\r" waits for its "\n".
    const lines = text.split(/\r\n|\n|\r(?!$)/);
    this.rest = lines.pop()!;
    this.endsInCr = this.rest.endsWith("\r");
    return lines.flatMap((line) => this.readLine(line));
  }

  /** What the stream ended with, also if it lacks the blank line at the end. */
  end(): SseEvent[] {
    const last = this.push("\n\n");
    this.rest = "";
    return last;
  }

  private readLine(line: string): SseEvent[] {
    if (line === "") {
      const done = this.data.length > 0 ? [{ event: this.event, data: this.data.join("\n") }] : [];
      this.event = "";
      this.data = [];
      return done;
    }
    const [, field, value] = /^([^:]*)(?:: ?)?([\s\S]*)$/.exec(line)!;
    if (field === "event") this.event = value.trim();
    if (field === "data") this.data.push(value);
    return [];
  }
}

type Fields = Record<string, unknown>;

/** Sent whole, possibly more than once. Every other string comes in pieces. */
const WHOLE_FIELDS = new Set(["role", "id", "type", "name"]);

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function merge(target: Fields, delta: Fields): void {
  for (const [key, value] of Object.entries(delta)) {
    const known = target[key];
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      target[key] = typeof known === "string" && !WHOLE_FIELDS.has(key) ? known + value : value;
    } else if (Array.isArray(value)) {
      const items = Array.isArray(known) ? known : (target[key] = []) as unknown[];
      for (const item of value) {
        const same = isObject(item) && item.index !== undefined
          ? items.find((i): i is Fields => isObject(i) && i.index === item.index)
          : undefined;
        if (same) merge(same, item as Fields);
        else items.push(isObject(item) ? copy(item) : item);
      }
    } else if (isObject(value)) {
      if (isObject(known)) merge(known, value);
      else target[key] = copy(value);
    } else {
      target[key] = value;
    }
  }
}

function copy(value: Fields): Fields {
  const target = Object.create(null) as Fields;
  merge(target, value);
  return target;
}

/**
 * Puts a streamed answer together, so that the checks and the audit log see
 * everything the client was sent: all choices, calls of tools, and whatever is
 * not a chunk of a chat completion.
 */
export class StreamedAnswer {
  private choices = new Map<unknown, Fields>();
  private other: string[] = [];

  addText(text: string): void {
    this.addDelta(0, { content: text });
  }

  add(data: string): void {
    if (data === "[DONE]") return;
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      this.other.push(data);
      return;
    }
    if (!isObject(chunk) || !Array.isArray(chunk.choices)) {
      this.other.push(data);
      return;
    }
    for (const choice of chunk.choices as unknown[]) {
      if (!isObject(choice)) continue;
      const delta = [choice.delta, choice.message].find(isObject) ?? { content: choice.text };
      this.addDelta(choice.index ?? 0, delta);
    }
  }

  private addDelta(index: unknown, delta: Fields): void {
    const message = this.choices.get(index) ?? (Object.create(null) as Fields);
    merge(message, delta);
    this.choices.set(index, message);
  }

  /** Plain text if the answer is nothing but text, else JSON in the form of an answer that was not streamed. */
  toString(): string {
    const choices = [...this.choices].map(([index, message]) => ({ index, message }));
    const textOnly = choices.length <= 1 && this.other.length === 0 &&
      choices.every(({ message }) => Object.entries(message).every(([key, v]) =>
        key === "role" || (key === "content" && typeof v === "string") || v === "" || (Array.isArray(v) && v.length === 0)));
    if (textOnly) return (choices[0]?.message.content as string | undefined) ?? "";
    return JSON.stringify({ choices, ...(this.other.length > 0 ? { other: this.other } : {}) });
  }
}
