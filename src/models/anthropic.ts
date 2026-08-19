import type { JsonObject, JsonValue, Message, ModelCapabilities, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "../types.js";
import { emptyUsage, normalizeUsage, parseSse, readJsonResponse, renderDirectives } from "./provider.js";
import { id } from "../util/ids.js";
import { toJsonValue } from "../util/json.js";

function contentForMessage(message: Message): JsonObject[] {
  const blocks: JsonObject[] = [];
  for (const part of message.parts) {
    if (part.type === "text") blocks.push({ type: "text", text: part.text });
    else if (part.type === "image") {
      if (part.dataBase64) blocks.push({ type: "image", source: { type: "base64", media_type: part.mimeType, data: part.dataBase64 } });
      else if (part.url) blocks.push({ type: "image", source: { type: "url", url: part.url } });
    } else if (part.type === "file") {
      if (part.dataBase64) blocks.push({ type: "document", source: { type: "base64", media_type: part.mimeType, data: part.dataBase64 }, title: part.name });
      else if (part.url) blocks.push({ type: "document", source: { type: "url", url: part.url }, title: part.name });
    } else if (part.type === "tool_call") blocks.push({ type: "tool_use", id: part.callId, name: part.name, input: part.arguments });
    else if (part.type === "tool_result") blocks.push({ type: "tool_result", tool_use_id: part.callId, content: typeof part.output === "string" ? part.output : JSON.stringify(part.output), is_error: part.isError });
  }
  return blocks;
}

function toAnthropicMessages(messages: Message[]): JsonObject[] {
  const output: JsonObject[] = [];
  for (const message of messages) {
    const role = message.role === "assistant" ? "assistant" : "user";
    const content = contentForMessage(message);
    if (!content.length) continue;
    const previous = output.at(-1);
    if (previous?.role === role && Array.isArray(previous.content)) (previous.content as JsonValue[]).push(...content);
    else output.push({ role, content });
  }
  return output;
}

function parseAnthropic(provider: string, body: JsonObject, model: string): ModelResponse {
  const content = Array.isArray(body.content) ? body.content as Array<Record<string, unknown>> : [];
  const text: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") text.push(block.text);
    if (block.type === "tool_use" && typeof block.name === "string") toolCalls.push({ callId: String(block.id ?? id("call")), name: block.name, arguments: block.input && typeof block.input === "object" && !Array.isArray(block.input) ? block.input as JsonObject : {} });
  }
  const usage = body.usage && typeof body.usage === "object" ? body.usage as Record<string, unknown> : {};
  return {
    id: String(body.id ?? id("resp")),
    provider,
    model: String(body.model ?? model),
    text: text.join(""),
    toolCalls,
    stopReason: toolCalls.length ? "tool_calls" : body.stop_reason === "max_tokens" ? "length" : body.stop_reason === "refusal" ? "content_filter" : "stop",
    usage: normalizeUsage({ input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cached_input_tokens: Number(usage.cache_read_input_tokens ?? 0) }),
    raw: toJsonValue(body),
  };
}

export class AnthropicProvider implements ModelProvider {
  readonly capabilities: ModelCapabilities = { tools: true, parallelTools: true, vision: true, files: true, jsonSchema: false, reasoning: true, streaming: true };

  constructor(
    readonly id: string,
    private readonly options: { apiKey: string; baseUrl?: string; apiVersion?: string },
  ) {}

  private headers(): Headers {
    return new Headers({
      "content-type": "application/json",
      "x-api-key": this.options.apiKey,
      "anthropic-version": this.options.apiVersion ?? "2023-06-01",
    });
  }

  private body(request: ModelRequest, stream: boolean): JsonObject {
    const body: JsonObject = {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      system: renderDirectives(request.directives),
      messages: toAnthropicMessages(request.messages),
      tools: request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema as unknown as JsonValue })),
      stream,
      metadata: { user_id: String(request.metadata.userId ?? request.sessionId) },
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.toolChoice === "none") body.tool_choice = { type: "none" };
    else if (request.toolChoice === "required") body.tool_choice = { type: "any" };
    else if (typeof request.toolChoice === "object") body.tool_choice = { type: "tool", name: request.toolChoice.name };
    else body.tool_choice = { type: "auto", disable_parallel_tool_use: !request.parallelToolCalls };
    return body;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const response = await fetch(`${this.options.baseUrl ?? "https://api.anthropic.com/v1"}/messages`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(this.body(request, false)),
      signal: request.signal,
    });
    return parseAnthropic(this.id, await readJsonResponse(response, this.id), request.model);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await fetch(`${this.options.baseUrl ?? "https://api.anthropic.com/v1"}/messages`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(this.body(request, true)),
      signal: request.signal,
    });
    let responseId = id("resp");
    let model = request.model;
    let text = "";
    const toolStates = new Map<number, { callId: string; name: string; argumentsText: string }>();
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason = "end_turn";
    for await (const item of parseSse(response, this.id)) {
      if (item.data === "[DONE]") break;
      const event = item.json;
      if (!event) continue;
      const type = String(event.type ?? item.event ?? "");
      if (type === "message_start") {
        const message = event.message as Record<string, unknown> | undefined;
        responseId = String(message?.id ?? responseId);
        model = String(message?.model ?? model);
        const usage = message?.usage as Record<string, unknown> | undefined;
        inputTokens = Number(usage?.input_tokens ?? 0);
        yield { type: "response_started", responseId };
      } else if (type === "content_block_start") {
        const block = event.content_block as Record<string, unknown> | undefined;
        if (block?.type === "tool_use") {
          const state = { callId: String(block.id ?? id("call")), name: String(block.name ?? "unknown"), argumentsText: "" };
          toolStates.set(Number(event.index ?? toolStates.size), state);
          yield { type: "tool_call_started", callId: state.callId, name: state.name };
        }
      } else if (type === "content_block_delta") {
        const delta = event.delta as Record<string, unknown> | undefined;
        if (delta?.type === "text_delta" && typeof delta.text === "string") { text += delta.text; yield { type: "text_delta", delta: delta.text }; }
        if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const state = toolStates.get(Number(event.index));
          if (state) { state.argumentsText += delta.partial_json; yield { type: "tool_call_arguments_delta", callId: state.callId, delta: delta.partial_json }; }
        }
      } else if (type === "message_delta") {
        const delta = event.delta as Record<string, unknown> | undefined;
        stopReason = String(delta?.stop_reason ?? stopReason);
        const usage = event.usage as Record<string, unknown> | undefined;
        outputTokens = Number(usage?.output_tokens ?? outputTokens);
      } else if (type === "error") {
        const error = event.error as Record<string, unknown> | undefined;
        yield { type: "response_error", error: new Error(String(error?.message ?? "Anthropic streaming response failed")) };
      }
    }
    const toolCalls: ToolCall[] = [...toolStates.values()].map((state) => {
      let arguments_: JsonObject = {};
      try { arguments_ = JSON.parse(state.argumentsText || "{}") as JsonObject; } catch { arguments_ = {}; }
      return { callId: state.callId, name: state.name, arguments: arguments_ };
    });
    yield { type: "response_completed", response: {
      id: responseId,
      provider: this.id,
      model,
      text,
      toolCalls,
      stopReason: toolCalls.length ? "tool_calls" : stopReason === "max_tokens" ? "length" : "stop",
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
    } };
  }
}
