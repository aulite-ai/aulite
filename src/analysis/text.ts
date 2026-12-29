const ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(.))/g;
const CONTROL: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: " ", f: " " };

/** JSON inside a string of a JSON body, such as the arguments of a tool call, is escaped twice. */
const MAX_PASSES = 3;

/**
 * A request or response body as the pattern checks read it. In JSON a line
 * break is written as `\n`, and many clients write `ü` as `\u00fc`: a phrase
 * would be missed because of how it was sent. The escapes are resolved and the
 * rest stays, so that a value is still next to the name of its field.
 */
export function readableText(body: string): string {
  if (!body.includes("\\")) return body;
  try {
    JSON.parse(body);
  } catch {
    return body;
  }
  let text = body;
  for (let pass = 0; pass < MAX_PASSES && text.includes("\\"); pass++) {
    text = text.replace(ESCAPE, (_, code: string | undefined, char: string | undefined) =>
      code !== undefined ? String.fromCharCode(parseInt(code, 16)) : CONTROL[char!] ?? char!);
  }
  return text;
}
