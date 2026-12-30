export interface SseEvent {
  /** Name from the `event:` line, or "" if there is none. */
  event: string;
  data: string;
  /** The line is no part of an event stream. `data` is all of it. */
  stray?: true;
}

/**
 * Splits a text/event-stream into events, whatever line ends and spacing the
 * sender uses. A provider can also answer with something else, such as JSON in
 * one piece: lines that do not belong to an event stream are returned as they are.
 */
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
    else if (field === "data") this.data.push(value);
    // A comment starts with the colon.
    else if (field !== "" && field !== "id" && field !== "retry") return [{ event: "", data: line, stray: true }];
    return [];
  }
}

type Fields = Record<string, unknown>;

/** Sent whole, possibly more than once. Every other string comes in pieces. */
const WHOLE_FIELDS = new Set(["role", "id", "type"]);

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Parts that come in pieces without a number. The pieces of one are next to each other. */
const RUNNING_PARTS = new Set<unknown>(["text", "thinking"]);

/** What was sent under one name so far, as a list, so that something of another kind can follow it. */
function asList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === "") return [];
  return [typeof value === "string" ? { type: "text", text: value } : value];
}

/** Add a part to a list: to the part it continues, or as a new one. */
function addPart(list: unknown[], part: unknown): void {
  if (!isObject(part)) {
    list.push(part);
    return;
  }
  const last = list.at(-1);
  const continued = part.index !== undefined
    ? list.find((known): known is Fields => isObject(known) && known.index === part.index)
    : isObject(last) && last.index === undefined && last.type === part.type && RUNNING_PARTS.has(part.type) ? last : undefined;
  if (continued) merge(continued, part);
  else list.push(copy(part));
}

/**
 * Add a piece of a message to what is known of it. The client is sent every
 * piece, so none may replace another: a field can start as a list and go on as
 * a string, or the other way round.
 */
function merge(target: Fields, delta: Fields): void {
  for (const [key, value] of Object.entries(delta)) {
    const known = target[key];
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      const list = target[key] = asList(known);
      for (const part of value) addPart(list, part);
    } else if (isObject(value)) {
      if (isObject(known)) merge(known, value);
      else if (known === undefined || known === "") target[key] = copy(value);
      else addPart(target[key] = asList(known), value);
    } else if (typeof value === "string") {
      if (Array.isArray(known) || isObject(known)) {
        if (value !== "") addPart(target[key] = asList(known), { type: "text", text: value });
      } else if (typeof known !== "string" || WHOLE_FIELDS.has(key) || (key === "name" && known === value)) {
        target[key] = value;
      } else {
        target[key] = known + value;
      }
    } else if (typeof known !== "string" && typeof known !== "object") {
      target[key] = value;
    }
  }
}

function copy(value: Fields): Fields {
  const target = Object.create(null) as Fields;
  merge(target, value);
  return target;
}

/** Whether there is anything in a message but its role. */
const isEmpty = (value: unknown): boolean =>
  value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
const saysSomething = (message: Fields): boolean =>
  Object.entries(message).some(([key, value]) => key !== "role" && !isEmpty(value));

/**
 * Puts a streamed answer together, so that the checks and the audit log see
 * everything the client was sent: all choices, calls of tools, and whatever is
 * not a chunk of a chat completion.
 */
export class StreamedAnswer {
  private choices = new Map<unknown, Fields>();
  private other: string[] = [];
  private stray: string[] = [];

  addText(text: string): void {
    this.addDelta(0, { content: text });
  }

  /** A line that is no part of an event stream. The client is sent it all the same. */
  addStray(line: string): void {
    this.stray.push(line);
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
    if (!isEmpty(chunk.error)) this.other.push(JSON.stringify({ error: chunk.error }));
    for (const choice of chunk.choices as unknown[]) {
      if (!isObject(choice)) continue;
      const index = choice.index ?? 0;
      let placed = false;
      for (const message of [choice.delta, choice.message, { content: choice.text }].filter(isObject)) {
        const says = saysSomething(message);
        // Two in one chunk can be the same text twice, so they are kept apart.
        if (says || !placed) this.addDelta(placed ? `${String(index)}, also sent` : index, message);
        placed ||= says;
      }
    }
  }

  private addDelta(index: unknown, delta: Fields): void {
    const message = this.choices.get(index) ?? (Object.create(null) as Fields);
    merge(message, delta);
    this.choices.set(index, message);
  }

  /**
   * Plain text if the answer is nothing but text, and what was sent if it was
   * no event stream. Else JSON in the form of an answer that was not streamed.
   */
  toString(): string {
    const choices = [...this.choices].map(([index, message]) => ({ index, message }));
    const other = [...this.other, ...this.stray];
    if (choices.length === 0 && this.other.length === 0) return this.stray.join("\n");
    const textOnly = choices.length <= 1 && other.length === 0 &&
      choices.every(({ message }) => Object.entries(message).every(([key, v]) =>
        key === "role" || (key === "content" && typeof v === "string") || isEmpty(v)));
    if (textOnly) return (choices[0]?.message.content as string | undefined) ?? "";
    return JSON.stringify({ choices, ...(other.length > 0 ? { other } : {}) });
  }
}
