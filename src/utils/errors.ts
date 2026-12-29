/** An error with a message Aulite wrote itself. It must not contain anything from a request. */
export class ProxyError extends Error {
  override name = "ProxyError";
}

/**
 * What the server log may say about an error while a request is handled. The
 * message of any other error can quote the request: a TypeError and the errors
 * of `JSON.parse` do. Only the name and the code are taken from those.
 */
export function describeError(err: unknown): string {
  if (err instanceof ProxyError) return err.message;
  const { name, code, cause } = fields(err);
  const reason = [code, fields(cause).code, fields(cause).name].find((v) => typeof v === "string");
  return `${typeof name === "string" ? name : "unknown error"}${reason ? ` (${reason})` : ""}`;
}

function fields(value: unknown): { name?: unknown; code?: unknown; cause?: unknown } {
  return typeof value === "object" && value !== null ? value : {};
}
