import type {
  JsonObject,
  JsonValue,
  Message,
  MessagePart,
  ModelCapabilities,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ToolCall,
} from "../types.js";
import { emptyUsage, normalizeUsage, parseSse, readJsonResponse, renderDirectives, requestHeaders } from "./provider.js";
import { id } from "../util/ids.js";
import { safeJsonParse, toJsonValue } from "../util/json.js";

function outputString(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function toInputContent(part: MessagePart): JsonObject | undefined {
  switch (part.type) {
    case "text": return { type: "input_text", text: part.text };
    case "image": {
      if (part.url) return { type: "input_image", image_url: part.url, detail: part.detail ?? "auto" };
      if (part.dataBase64) return { type: "input_image", image_url: `data:${part.mimeType};base64,${part.dataBase64}`, detail: part.detail ?? "auto" };
      return undefined;
    }
    case "file": {
      if (part.fileId) return { type: "input_file", file_id: part.fileId };
      if (part.url) return { type: "input_file", file_url: part.url, filename: part.name };
      if (part.dataBase64) return { type: "input_file", file_data: `data:${part.mimeType};base64,${part.dataBase64}`, filename: part.name };
      return undefined;
    }
    default: return undefined;
  }
}

function toOpenAiInput(messages: Message[]): JsonObject[] {
  const input: JsonObject[] = [];
  for (const message of messages) {
    const content = message.parts.map(toInputContent).filter((part): part is JsonObject => Boolean(part));
    if (content.length) input.push({ role: message.role === "tool" ? "user" : message.role, content });
    for (const part of message.parts) {
      if (part.type === "tool_call") input.push({ type: "function_call", call_id: part.callId, name: part.name, arguments: JSON.stringify(part.arguments) });
      if (part.type === "tool_result") input.push({ type: "function_call_output", call_id: part.callId, output: outputString(part.output) });
    }
  }
  return input;
}

function parseResponse(provider: string, body: JsonObject, fallbackModel: string): ModelResponse {
  const output = Array.isArray(body.output) ? body.output as unknown[] : [];
  const text: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const raw of output) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const block of item.content) {
        if (block && typeof block === "object") {
          const candidate = block as Record<string, unknown>;
          if ((candidate.type === "output_text" || candidate.type === "text") && typeof candidate.text === "string") text.push(candidate.text);
        }
      }
    } else if (item.type === "function_call" && typeof item.name === "string") {
      const parsed = typeof item.arguments === "string" ? safeJsonParse<JsonObject>(item.arguments) : item.arguments;
      toolCalls.push({ callId: String(item.call_id ?? item.id ?? id("call")), name: item.name, arguments: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : {} });
    }
  }
  if (text.length === 0 && typeof body.output_text === "string") text.push(body.output_text);
  const status = String(body.status ?? "completed");
  return {
    id: String(body.id ?? id("resp")),
    provider,
    model: String(body.model ?? fallbackModel),
    text: text.join(""),
    toolCalls,
    stopReason: toolCalls.length ? "tool_calls" : status === "incomplete" ? "length" : status === "failed" ? "error" : "stop",
    usage: body.usage && typeof body.usage === "object" ? normalizeUsage(body.usage as Record<string, unknown>) : emptyUsage(),
    raw: toJsonValue(body),
  };
}

export class OpenAIResponsesProvider implements ModelProvider {
  readonly capabilities: ModelCapabilities = { tools: true, parallelTools: true, vision: true, files: true, jsonSchema: true, reasoning: true, streaming: true, embeddings: true };

  constructor(
    readonly id: string,
    private readonly options: { apiKey: string; baseUrl?: string; organization?: string; project?: string },
  ) {}

  private get headers(): Headers {
    const extra: Record<string, string> = {};
    if (this.options.organization) extra["OpenAI-Organization"] = this.options.organization;
    if (this.options.project) extra["OpenAI-Project"] = this.options.project;
    return requestHeaders(this.options.apiKey, extra);
  }

  private body(request: ModelRequest, stream: boolean): JsonObject {
    const body: JsonObject = {
      model: request.model,
      instructions: renderDirectives(request.directives),
      input: toOpenAiInput(request.messages),
      tools: request.tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema as unknown as JsonValue, strict: tool.strict })),
      tool_choice: typeof request.toolChoice === "object" ? { type: "function", name: request.toolChoice.name } : request.toolChoice ?? "auto",
      parallel_tool_calls: request.parallelToolCalls,
      max_output_tokens: request.maxOutputTokens,
      stream,
      store: false,
      metadata: request.metadata,
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.reasoningEffort && request.reasoningEffort !== "none") body.reasoning = { effort: request.reasoningEffort };
    if (request.responseSchema) body.text = { format: { type: "json_schema", name: "response", strict: true, schema: request.responseSchema as unknown as JsonValue } };
    return body;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const response = await fetch(`${this.options.baseUrl ?? "https://api.openai.com/v1"}/responses`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(this.body(request, false)),
      signal: request.signal,
    });
    return parseResponse(this.id, await readJsonResponse(response, this.id), request.model);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await fetch(`${this.options.baseUrl ?? "https://api.openai.com/v1"}/responses`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(this.body(request, true)),
      signal: request.signal,
    });
    let completed: ModelResponse | undefined;
    const callNames = new Map<string, string>();
    for await (const item of parseSse(response, this.id)) {
      if (item.data === "[DONE]") break;
      const event = item.json;
      if (!event) continue;
      const type = String(event.type ?? item.event ?? "");
      if (type === "response.created" || type === "response.in_progress") { const responseId = String((event.response as Record<string, unknown> | undefined)?.id ?? ""); yield { type: "response_started", ...(responseId ? { responseId } : {}) }; }
      else if (type === "response.output_text.delta" && typeof event.delta === "string") yield { type: "text_delta", delta: event.delta };
      else if (type === "response.output_item.added") {
        const outputItem = event.item as Record<string, unknown> | undefined;
        if (outputItem?.type === "function_call") {
          const callId = String(outputItem.call_id ?? outputItem.id ?? id("call"));
          const name = String(outputItem.name ?? "unknown");
          callNames.set(String(event.output_index ?? outputItem.id ?? callId), name);
          yield { type: "tool_call_started", callId, name };
        }
      } else if (type === "response.function_call_arguments.delta" && typeof event.delta === "string") {
        const callId = String(event.call_id ?? event.item_id ?? event.output_index ?? "unknown");
        yield { type: "tool_call_arguments_delta", callId, delta: event.delta };
      } else if (type === "response.completed") {
        const raw = event.response && typeof event.response === "object" ? event.response as JsonObject : event;
        completed = parseResponse(this.id, raw, request.model);
        yield { type: "response_completed", response: completed };
      } else if (type === "error" || type === "response.failed") {
        const detail = event.error && typeof event.error === "object" ? event.error as Record<string, unknown> : event;
        yield { type: "response_error", error: new Error(String(detail.message ?? "OpenAI streaming response failed")) };
      }
    }
    if (!completed) {
      // Some compatible gateways terminate with a complete response event under a custom event name.
      const fallback: ModelResponse = { id: id("resp"), provider: this.id, model: request.model, text: "", toolCalls: [], stopReason: "unknown", usage: emptyUsage() };
      yield { type: "response_completed", response: fallback };
    }
    void callNames;
  }

  async embed(texts: string[], model = "text-embedding-3-small"): Promise<number[][]> {
    const response = await fetch(`${this.options.baseUrl ?? "https://api.openai.com/v1"}/embeddings`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ model, input: texts }),
    });
    const body = await readJsonResponse(response, this.id);
    const data = Array.isArray(body.data) ? body.data as Array<Record<string, unknown>> : [];
    return data.sort((a, b) => Number(a.index) - Number(b.index)).map((item) => Array.isArray(item.embedding) ? item.embedding.map(Number) : []);
  }
}
