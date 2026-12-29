const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Text that can be written as UTF-8: half of a surrogate pair is replaced. */
export function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, "\ufffd");
}

const ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(.))/g;
const CONTROL: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: " ", f: " " };

/**
 * JSON inside a string of a JSON body, such as the arguments of a tool call, is
 * escaped once more for every layer. The limit keeps the time in proportion to
 * the length: `\u005cu005cu005c…` has a new escape after every pass.
 */
const MAX_PASSES = 5;

export function resolveEscapes(text: string, passes = MAX_PASSES): string {
  for (let pass = 0; pass < passes && text.includes("\\"); pass++) {
    text = text.replace(ESCAPE, (_, code: string | undefined, char: string | undefined) =>
      code !== undefined ? String.fromCharCode(parseInt(code, 16)) : CONTROL[char!] ?? char!);
  }
  return text;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Bodies as the pattern checks read them. In JSON a line break is written as
 * `\n`, and many clients write `ü` as `\u00fc`: a phrase would be missed because
 * of how it was sent. The escapes are resolved and the rest stays, so that a
 * value is still next to the name of its field.
 *
 * A backslash that is left after that can belong to the text or to JSON inside
 * the text, and one reading would hide what the other shows: `\bsn 1234` is a
 * label with a backslash before it, `\nBSN 1234` a label on a new line. There
 * is a second reading for this case, with all escapes resolved.
 */
export function readings(...bodies: string[]): string[] {
  const asSent = bodies.map((body) => (body.includes("\\") && isJson(body) ? resolveEscapes(body, 1) : body));
  const resolved = asSent.map((text) => resolveEscapes(text));
  return [...new Set([asSent, resolved].map((texts) => texts.join("\n---\n")))];
}

/**
 * What a pattern finds, in the reading where it finds the most. `counts` can
 * leave out a match by what is around it.
 */
export function findIn(
  texts: string[],
  pattern: RegExp,
  counts: (match: string, index: number, text: string) => boolean = () => true,
): string[] {
  let best: string[] = [];
  for (const text of texts) {
    const matches = [...text.matchAll(pattern)].filter((m) => counts(m[0], m.index, text)).map((m) => m[0]);
    if (matches.length > best.length) best = matches;
  }
  return best;
}
