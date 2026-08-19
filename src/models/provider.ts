import type { Directive, JsonObject, JsonValue, ModelRequest, ModelResponse, ModelStreamEvent, TokenUsage } from "../types.js";
import { JetyError } from "../util/errors.js";
import { toJsonValue } from "../util/json.js";

export function renderDirectives(directives: Directive[]): string {
  return directives.map((directive) => [
    `<<<DIRECTIVE authority=${directive.authority} source=${JSON.stringify(directive.source)} id=${JSON.stringify(directive.id)}>>>`,
    directive.text,
    "<<<END_DIRECTIVE>>>",
  ].join("\n")).join("\n\n");
}

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

export class ModelHttpError extends JetyError {
  readonly provider: string;
  readonly responseBody?: JsonValue;

  constructor(provider: string, status: number, message: string, options: { responseBody?: unknown; cause?: unknown } = {}) {
    super("MODEL_HTTP_ERROR", message, {
      status: status >= 400 && status < 600 ? status : 502,
      retriable: status === 408 || status === 409 || status === 429 || status >= 500,
      details: { provider, upstreamStatus: status, ...(options.responseBody !== undefined ? { responseBody: toJsonValue(options.responseBody) } : {}) },
      cause: options.cause,
    });
    this.provider = provider;
    if (options.responseBody !== undefined) this.responseBody = toJsonValue(options.responseBody);
  }
}

export async function readJsonResponse(response: Response, provider: string): Promise<JsonObject> {
  const text = await response.text();
  let body: unknown;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!response.ok) {
    const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const error = record.error && typeof record.error === "object" ? record.error as Record<string, unknown> : undefined;
    const message = String(error?.message ?? record.message ?? `${provider} returned HTTP ${response.status}`);
    throw new ModelHttpError(provider, response.status, message, { responseBody: body });
  }
  return body as JsonObject;
}

export async function* parseSse(response: Response, provider: string): AsyncGenerator<{ event?: string; data: string; json?: JsonObject }> {
  if (!response.ok) {
    await readJsonResponse(response, provider);
    return;
  }
  if (!response.body) throw new ModelHttpError(provider, 502, "Streaming response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];
  const flush = (): { event?: string; data: string; json?: JsonObject } | undefined => {
    if (dataLines.length === 0) { currentEvent = undefined; return undefined; }
    const data = dataLines.join("\n");
    const event = currentEvent;
    currentEvent = undefined;
    dataLines = [];
    if (data === "[DONE]") return { ...(event ? { event } : {}), data };
    try { return { ...(event ? { event } : {}), data, json: JSON.parse(data) as JsonObject }; }
    catch { return { ...(event ? { event } : {}), data }; }
  };
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line === "") {
        const item = flush();
        if (item) yield item;
      } else if (line.startsWith("event:")) currentEvent = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (done) break;
  }
  if (buffer.startsWith("data:")) dataLines.push(buffer.slice(5).trimStart());
  const final = flush();
  if (final) yield final;
}

export async function collectStream(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelResponse> {
  let completed: ModelResponse | undefined;
  for await (const event of stream) {
    if (event.type === "response_completed") completed = event.response;
    if (event.type === "response_error") throw event.error;
  }
  if (!completed) throw new JetyError("INCOMPLETE_MODEL_STREAM", "Model stream ended without a completed response", { status: 502, retriable: true });
  return completed;
}

export function normalizeUsage(input: Partial<TokenUsage> & Record<string, unknown>): TokenUsage {
  const inputTokens = Number(input.inputTokens ?? input.input_tokens ?? 0);
  const outputTokens = Number(input.outputTokens ?? input.output_tokens ?? 0);
  const totalTokens = Number(input.totalTokens ?? input.total_tokens ?? inputTokens + outputTokens);
  const cached = Number(input.cachedInputTokens ?? input.cached_input_tokens ?? (input.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens ?? 0);
  const reasoning = Number(input.reasoningTokens ?? input.reasoning_tokens ?? (input.output_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens ?? 0);
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cached ? { cachedInputTokens: cached } : {}),
    ...(reasoning ? { reasoningTokens: reasoning } : {}),
  };
}

export function requestHeaders(apiKey: string | undefined, extra: Record<string, string> = {}): Headers {
  const headers = new Headers({ "content-type": "application/json", ...extra });
  if (apiKey) headers.set("authorization", `Bearer ${apiKey}`);
  return headers;
}

export function assertNotAborted(request: ModelRequest): void {
  if (request.signal.aborted) throw request.signal.reason ?? new DOMException("Aborted", "AbortError");
}
