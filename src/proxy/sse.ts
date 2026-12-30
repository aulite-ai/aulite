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

/**
 * What was sent under one name so far, as a list, so that something of another
 * kind can follow it. Like all of a message, its parts are made by `copy`: in an
 * ordinary object, a field named `__proto__` would reach the prototype.
 */
function asList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === "") return [];
  return [typeof value === "string" ? copy({ type: "text", text: value }) : value];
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

const isEmpty = (value: unknown): boolean =>
  value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

/** What a message says, without its role, to compare it with another. "" if it says nothing. */
function saying(message: Fields | undefined): string {
  const said = Object.entries(message ?? {}).filter(([key, value]) => key !== "role" && !isEmpty(value));
  return said.length > 0 ? JSON.stringify(said) : "";
}

/** Whether a value is an earlier one with more at its end. */
function continues(value: unknown, earlier: unknown): boolean {
  if (isEmpty(earlier)) return true;
  if (typeof earlier === "string") return typeof value === "string" && value.startsWith(earlier);
  if (Array.isArray(earlier)) return Array.isArray(value) && earlier.every((part, i) => continues(value[i], part));
  if (isObject(earlier)) return isObject(value) && Object.keys(earlier).every((key) => continues(value[key], earlier[key]));
  return value === earlier;
}

/** One choice of the answer. Some providers send all of the text so far next to each piece, so the two are kept apart. */
interface Choice {
  /** Put together from the pieces. */
  pieces: Fields;
  /** From `message`, or from `text` next to a delta: the text so far, or pieces as well. */
  soFar?: Fields;
}

/**
 * Puts a streamed answer together, so that the checks and the audit log see
 * everything the client was sent: all choices, calls of tools, and whatever is
 * not a chunk of a chat completion.
 */
export class StreamedAnswer {
  private choices = new Map<unknown, Choice>();
  private other: string[] = [];
  private stray: string[] = [];

  addText(text: string): void {
    merge(this.choice(0).pieces, { content: text });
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
      const known = this.choice(choice.index ?? 0);
      const text = typeof choice.text === "string" ? { content: choice.text } : null;
      if (isObject(choice.delta)) merge(known.pieces, choice.delta);
      else if (text && !isObject(choice.message)) {
        merge(known.pieces, text);
        continue;
      }
      for (const message of [choice.message, text]) {
        if (!isObject(message)) continue;
        if (known.soFar && !continues(message, known.soFar)) merge(known.soFar, message);
        else known.soFar = copy(message);
      }
    }
  }

  private choice(index: unknown): Choice {
    let known = this.choices.get(index);
    if (!known) this.choices.set(index, known = { pieces: Object.create(null) as Fields });
    return known;
  }

  /** Each choice as one message, and what was sent apart from it if that says something else. */
  private messages(): Array<{ index: unknown; message: Fields; alsoSent?: Fields }> {
    return [...this.choices].map(([index, { pieces, soFar }]) => {
      const [first, second] = [saying(pieces), saying(soFar)];
      if (soFar === undefined || second === "" || first === second) return { index, message: pieces };
      return first === "" ? { index, message: soFar } : { index, message: pieces, alsoSent: soFar };
    });
  }

  /** The answer, if it is nothing but text. Null if there is more to it, or if it was no event stream. */
  asText(): string | null {
    const choices = this.messages();
    if (choices.length > 1 || this.other.length + this.stray.length > 0) return null;
    if (choices.length === 0) return "";
    const [{ message, alsoSent }] = choices;
    const textOnly = !alsoSent && Object.entries(message).every(([key, v]) =>
      key === "role" || (key === "content" && typeof v === "string") || isEmpty(v));
    return textOnly ? (message.content as string | undefined) ?? "" : null;
  }

  /** Plain text if the answer is that, and what was sent if it was no event stream. Else JSON like an answer in one piece. */
  toString(): string {
    const text = this.asText();
    if (text !== null) return text;
    const choices = this.messages();
    if (choices.length === 0 && this.other.length === 0) return this.stray.join("\n");
    const other = [...this.other, ...this.stray];
    return JSON.stringify({ choices, ...(other.length > 0 ? { other } : {}) });
  }
}
