import type { AuliteConfig } from "../config/types.js";
import { buildUpstreamRequest, UPSTREAM_TIMEOUT_MS } from "./provider.js";
import { SseParser, StreamedAnswer, type SseEvent } from "./sse.js";
import { ProxyError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

export interface StreamForwardResult {
  stream: ReadableStream<Uint8Array>;
  provider: string;
  model: string | null;
  contentPromise: Promise<string>;
  /** The answer as far as it has arrived. */
  contentSoFar: () => string;
  /** Whether that is the text of the answer itself, and not JSON it is in. */
  isPlainText: () => boolean;
  /** End the answer here: nothing more reaches the client. */
  cut: () => void;
}

/**
 * The type or code an error reply carries. Only that goes to the server log: the
 * message can quote the request.
 */
function errorName(body: string): string | null {
  try {
    const { type, code } = (JSON.parse(body) as { error?: { type?: unknown; code?: unknown } }).error ?? {};
    return [type, code].find((v): v is string => typeof v === "string" && /^[\w.-]{1,64}$/.test(v)) ?? null;
  } catch {
    return null;
  }
}

function errorType(body: string): string {
  const name = errorName(body);
  return name ? ` (${name})` : "";
}

export async function forwardStreamingRequest(
  requestBody: string,
  _headers: Headers,
  config: AuliteConfig,
): Promise<StreamForwardResult> {
  const upstream = buildUpstreamRequest(requestBody, config, true);

  logger.debug("Streaming request", { provider: upstream.provider, model: upstream.model });

  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  const response = await fetch(upstream.url, {
    method: "POST",
    headers: upstream.headers,
    body: upstream.body,
    signal: controller.signal,
  }).finally(() => clearTimeout(connectTimer));

  if (!response.ok || !response.body) {
    const text = await response.text();
    throw new ProxyError(`Upstream error ${response.status}${errorType(text)}`);
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const needsTransform = upstream.format === "anthropic";
  if (needsTransform && /json/i.test(response.headers.get("content-type") ?? "")) {
    const text = await response.text();
    throw new ProxyError(`The provider did not answer with a stream${errorType(text)}`, text);
  }

  const answer = new StreamedAnswer();
  let resolveContent: (content: string) => void;
  const contentPromise = new Promise<string>((resolve) => { resolveContent = resolve; });
  let messageId = `chatcmpl-${Date.now()}`;
  const reader = response.body.getReader();

  let cut = (): void => {};
  const transformedStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      cut = () => {
        controller.error(new Error("The proxy has stopped"));
        reader.cancel().catch(() => {});
      };
      const parser = new SseParser();
      let failed = false;
      const read = (events: SseEvent[]): void => {
        for (const event of events) {
          if (!needsTransform) {
            if (event.stray) answer.addStray(event.data);
            else answer.add(event.data);
            continue;
          }
          if (event.event === "error") {
            // The answer is not complete, and the client has to know: no [DONE] follows.
            failed = true;
            const data = JSON.stringify({ error: { message: "The provider ended the answer with an error", type: errorName(event.data) ?? "provider_error" } });
            answer.add(data);
            controller.enqueue(encoder.encode(`data: ${data}\n\n`));
            continue;
          }
          const result = transformAnthropicEvent(event, messageId, upstream.model);
          if (result.id) messageId = result.id;
          if (result.text) answer.addText(result.text);
          if (result.output) controller.enqueue(encoder.encode(result.output));
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          // Recorded first: what cannot be delivered is noted, never the reverse.
          read(parser.push(decoder.decode(value, { stream: true })));
          if (!needsTransform) controller.enqueue(value);
        }
        read(parser.push(decoder.decode()));
        read(parser.end());

        if (needsTransform && !failed) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (err) {
        if (!needsTransform) read(parser.end());
        controller.error(err);
        // The client is gone, or the provider is: either way nobody reads on.
        reader.cancel().catch(() => {});
      } finally {
        resolveContent(answer.toString());
      }
    },
  });

  return {
    stream: transformedStream,
    provider: upstream.provider,
    model: upstream.model,
    contentPromise,
    contentSoFar: () => answer.toString(),
    isPlainText: () => answer.asText() !== null,
    cut: () => cut(),
  };
}

function transformAnthropicEvent(
  { event, data }: SseEvent,
  messageId: string,
  model: string | null,
): { output?: string; text?: string; id?: string } {
  try {
    const parsed = JSON.parse(data);

    switch (event) {
      case "message_start": {
        const id = parsed.message?.id ?? messageId;
        return { output: sseChunk(id, model, { role: "assistant" }, null), id };
      }
      case "content_block_delta": {
        const text = parsed.delta?.text ?? "";
        if (!text) return {};
        return { output: sseChunk(messageId, model, { content: text }, null), text };
      }
      case "message_delta": {
        const stopMap: Record<string, string> = { end_turn: "stop", max_tokens: "length", stop_sequence: "stop" };
        return { output: sseChunk(messageId, model, {}, stopMap[parsed.delta?.stop_reason] ?? "stop") };
      }
      default:
        return {};
    }
  } catch {
    return {};
  }
}

function sseChunk(id: string, model: string | null, delta: Record<string, string>, finishReason: string | null): string {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: model ?? "unknown",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}
