import type { AuliteConfig, ProviderConfig } from "../config/types.js";
import { ProxyError } from "../utils/errors.js";

export const ANTHROPIC_API_VERSION = "2023-06-01";
export const UPSTREAM_TIMEOUT_MS = 120_000;
type ApiFormat = "openai" | "anthropic";

export interface UpstreamRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  provider: string;
  model: string | null;
  format: ApiFormat;
}

const MODEL_PREFIXES: Record<string, string> = {
  "claude-": "anthropic",
  "gpt-": "openai",
  "o1-": "openai",
  "o3-": "openai",
  "o4-": "openai",
  "chatgpt-": "openai",
};

function detectProvider(model: string | null, config: AuliteConfig): string {
  if (model) {
    for (const [prefix, provider] of Object.entries(MODEL_PREFIXES)) {
      if (model.startsWith(prefix) && config.provider[provider as keyof typeof config.provider]) {
        return provider;
      }
    }
  }
  return config.provider.default;
}

function getFormat(providerName: string): ApiFormat {
  return providerName === "anthropic" ? "anthropic" : "openai";
}

/** More levels than any real request has, tool definitions included. */
export const MAX_NESTING = 100;

/**
 * Whether JSON has more levels than {@link MAX_NESTING}. Writing JSON takes
 * time in proportion to its length times its depth: without a limit, one
 * request within the size limit could hold up all others for seconds.
 */
export function isNestedTooDeeply(json: string): boolean {
  let depth = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    if (c === 0x22) { // a string, up to its closing quote
      for (i++; i < json.length && json.charCodeAt(i) !== 0x22; i++) if (json.charCodeAt(i) === 0x5c) i++;
    } else if (c === 0x5b || c === 0x7b) {
      if (++depth > MAX_NESTING) return true;
    } else if (c === 0x5d || c === 0x7d) {
      depth--;
    }
  }
  return false;
}

/** The request as an object, or null if the body is not a JSON object. */
export function parseRequest(requestBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(requestBody);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Where a request goes. */
export interface Route {
  provider: string;
  model: string | null;
}

export function routeOf(request: Record<string, unknown>, config: AuliteConfig): Route {
  const model = typeof request.model === "string" ? request.model : null;
  return { provider: detectProvider(model, config), model };
}

export function buildUpstreamRequest(
  requestBody: string,
  config: AuliteConfig,
  stream: boolean,
): UpstreamRequest {
  const parsed = parseRequest(requestBody);
  if (!parsed) throw new ProxyError("The request body is not a JSON object");
  const { provider: providerName, model } = routeOf(parsed, config);
  const providerConfig = config.provider[providerName as keyof typeof config.provider] as ProviderConfig | undefined;

  if (!providerConfig) {
    throw new ProxyError(
      `No provider configured for the requested model. ` +
      `Set ${providerName.toUpperCase()}_API_KEY or configure provider.${providerName} in config.`,
    );
  }

  const format = getFormat(providerName);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let url: string;
  let body: string;

  if (format === "anthropic") {
    url = `${providerConfig.baseUrl}/v1/messages`;
    headers["x-api-key"] = providerConfig.apiKey;
    headers["anthropic-version"] = ANTHROPIC_API_VERSION;
    body = toAnthropicBody(parsed, stream);
  } else if (providerName === "azure") {
    const azure = config.provider.azure!;
    const apiVersion = azure.apiVersion ?? "2024-02-01";
    url = `${azure.baseUrl}/openai/deployments/${azure.deploymentId}/chat/completions?api-version=${apiVersion}`;
    headers["api-key"] = azure.apiKey;
    parsed.stream = stream;
    body = JSON.stringify(parsed);
  } else {
    url = `${providerConfig.baseUrl}/v1/chat/completions`;
    headers["Authorization"] = `Bearer ${providerConfig.apiKey}`;
    parsed.stream = stream;
    body = JSON.stringify(parsed);
  }

  return { url, headers, body, provider: providerName, model, format };
}

// Anthropic doesn't accept "system" role in messages — it's a top-level field
function toAnthropicBody(openai: Record<string, unknown>, stream: boolean): string {
  const messages = (openai.messages as Array<{ role: string; content: string }>) ?? [];
  const systemMessages = messages.filter((m) => m.role === "system");
  const nonSystemMessages = messages.filter((m) => m.role !== "system");

  const body: Record<string, unknown> = {
    model: openai.model ?? "claude-sonnet-4-6",
    max_tokens: openai.max_tokens ?? 4096,
    messages: nonSystemMessages,
    stream,
  };

  if (systemMessages.length > 0) {
    body.system = systemMessages.map((m) => m.content).join("\n");
  }
  if (openai.temperature !== undefined) body.temperature = openai.temperature;
  if (openai.top_p !== undefined) body.top_p = openai.top_p;

  return JSON.stringify(body);
}
