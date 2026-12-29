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
  /** End the answer here: nothing more reaches the client. */
  cut: () => void;
}

/**
 * The type or code an error reply carries. Only that goes to the server log: the
 * message can quote the request.
 */
function errorType(body: string): string {
  try {
    const { type, code } = (JSON.parse(body) as { error?: { type?: unknown; code?: unknown } }).error ?? {};
    const name = [type, code].find((v): v is string => typeof v === "string" && /^[\w.-]{1,64}$/.test(v));
    return name ? ` (${name})` : "";
  } catch {
    return "";
  }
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
      const read = (events: SseEvent[]): void => {
        for (const event of events) {
          if (!needsTransform) {
            answer.add(event.data);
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

        if (needsTransform) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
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
