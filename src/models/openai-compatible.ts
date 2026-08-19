import type { JsonObject, JsonValue, Message, ModelCapabilities, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "../types.js";
import { emptyUsage, normalizeUsage, parseSse, readJsonResponse, renderDirectives, requestHeaders } from "./provider.js";
import { id } from "../util/ids.js";
import { safeJsonParse, toJsonValue } from "../util/json.js";

function toChatMessages(messages: Message[], system: string): JsonObject[] {
  const output: JsonObject[] = [{ role: "system", content: system }];
  for (const message of messages) {
    const text = message.parts.filter((part) => part.type === "text").map((part) => part.type === "text" ? part.text : "").join("\n");
    const toolCalls = message.parts.filter((part) => part.type === "tool_call").map((part) => part.type === "tool_call" ? ({ id: part.callId, type: "function", function: { name: part.name, arguments: JSON.stringify(part.arguments) } }) : null).filter(Boolean) as JsonValue[];
    if (message.role === "assistant") {
      output.push({ role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      continue;
    }
    const toolResults = message.parts.filter((part) => part.type === "tool_result");
    if (toolResults.length) {
      for (const part of toolResults) {
        if (part.type === "tool_result") output.push({ role: "tool", tool_call_id: part.callId, name: part.name, content: typeof part.output === "string" ? part.output : JSON.stringify(part.output) });
      }
      if (!text) continue;
    }
    const multimodal: JsonObject[] = [];
    if (text) multimodal.push({ type: "text", text });
    for (const part of message.parts) {
      if (part.type === "image") {
        const url = part.url ?? (part.dataBase64 ? `data:${part.mimeType};base64,${part.dataBase64}` : undefined);
        if (url) multimodal.push({ type: "image_url", image_url: { url, detail: part.detail ?? "auto" } });
      }
    }
    output.push({ role: "user", content: multimodal.length > 1 ? multimodal : text });
  }
  return output;
}

function parseChat(provider: string, body: JsonObject, model: string): ModelResponse {
  const choice = Array.isArray(body.choices) ? body.choices[0] as Record<string, unknown> | undefined : undefined;
  const message = choice?.message as Record<string, unknown> | undefined;
  const toolCalls: ToolCall[] = Array.isArray(message?.tool_calls) ? (message!.tool_calls as Array<Record<string, unknown>>).map((call) => {
    const fn = call.function as Record<string, unknown> | undefined;
    return { callId: String(call.id ?? id("call")), name: String(fn?.name ?? "unknown"), arguments: safeJsonParse<JsonObject>(String(fn?.arguments ?? "{}")) ?? {} };
  }) : [];
  return {
    id: String(body.id ?? id("resp")),
    provider,
    model: String(body.model ?? model),
    text: typeof message?.content === "string" ? message.content : "",
    toolCalls,
    stopReason: toolCalls.length ? "tool_calls" : choice?.finish_reason === "length" ? "length" : choice?.finish_reason === "content_filter" ? "content_filter" : "stop",
    usage: body.usage && typeof body.usage === "object" ? normalizeUsage(body.usage as Record<string, unknown>) : emptyUsage(),
    raw: toJsonValue(body),
  };
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly capabilities: ModelCapabilities = { tools: true, parallelTools: true, vision: true, files: false, jsonSchema: true, reasoning: false, streaming: true, embeddings: true };

  constructor(
    readonly id: string,
    private readonly options: { baseUrl: string; apiKey?: string },
  ) {}

  private body(request: ModelRequest, stream: boolean): JsonObject {
    const body: JsonObject = {
      model: request.model,
      messages: toChatMessages(request.messages, renderDirectives(request.directives)),
      tools: request.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema as unknown as JsonValue, strict: tool.strict } })),
      tool_choice: typeof request.toolChoice === "object" ? { type: "function", function: { name: request.toolChoice.name } } : request.toolChoice ?? "auto",
      parallel_tool_calls: request.parallelToolCalls,
      max_tokens: request.maxOutputTokens,
      stream,
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.responseSchema) body.response_format = { type: "json_schema", json_schema: { name: "response", strict: true, schema: request.responseSchema as unknown as JsonValue } };
    if (stream) body.stream_options = { include_usage: true };
    return body;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const response = await fetch(`${this.options.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: requestHeaders(this.options.apiKey),
      body: JSON.stringify(this.body(request, false)),
      signal: request.signal,
    });
    return parseChat(this.id, await readJsonResponse(response, this.id), request.model);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await fetch(`${this.options.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: requestHeaders(this.options.apiKey),
      body: JSON.stringify(this.body(request, true)),
      signal: request.signal,
    });
    let responseId = id("resp");
    let text = "";
    let usage = emptyUsage();
    const calls = new Map<number, { callId: string; name: string; argumentsText: string }>();
    let finishReason = "stop";
    yield { type: "response_started", responseId };
    for await (const item of parseSse(response, this.id)) {
      if (item.data === "[DONE]") break;
      const chunk = item.json;
      if (!chunk) continue;
      responseId = String(chunk.id ?? responseId);
      if (chunk.usage && typeof chunk.usage === "object") usage = normalizeUsage(chunk.usage as Record<string, unknown>);
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] as Record<string, unknown> | undefined : undefined;
      if (!choice) continue;
      finishReason = String(choice.finish_reason ?? finishReason);
      const delta = choice.delta as Record<string, unknown> | undefined;
      if (typeof delta?.content === "string") { text += delta.content; yield { type: "text_delta", delta: delta.content }; }
      if (Array.isArray(delta?.tool_calls)) {
        for (const raw of delta.tool_calls as Array<Record<string, unknown>>) {
          const index = Number(raw.index ?? 0);
          const fn = raw.function as Record<string, unknown> | undefined;
          let state = calls.get(index);
          if (!state) {
            state = { callId: String(raw.id ?? id("call")), name: String(fn?.name ?? "unknown"), argumentsText: "" };
            calls.set(index, state);
            yield { type: "tool_call_started", callId: state.callId, name: state.name };
          }
          if (typeof fn?.name === "string" && state.name === "unknown") state.name = fn.name;
          if (typeof fn?.arguments === "string") { state.argumentsText += fn.arguments; yield { type: "tool_call_arguments_delta", callId: state.callId, delta: fn.arguments }; }
        }
      }
    }
    const toolCalls = [...calls.values()].map((state) => ({ callId: state.callId, name: state.name, arguments: safeJsonParse<JsonObject>(state.argumentsText) ?? {} }));
    yield { type: "response_completed", response: { id: responseId, provider: this.id, model: request.model, text, toolCalls, stopReason: toolCalls.length ? "tool_calls" : finishReason === "length" ? "length" : "stop", usage } };
  }

  async embed(texts: string[], model = "text-embedding-3-small"): Promise<number[][]> {
    const response = await fetch(`${this.options.baseUrl.replace(/\/$/, "")}/embeddings`, { method: "POST", headers: requestHeaders(this.options.apiKey), body: JSON.stringify({ model, input: texts }) });
    const body = await readJsonResponse(response, this.id);
    const data = Array.isArray(body.data) ? body.data as Array<Record<string, unknown>> : [];
    return data.sort((a, b) => Number(a.index) - Number(b.index)).map((item) => Array.isArray(item.embedding) ? item.embedding.map(Number) : []);
  }
}
