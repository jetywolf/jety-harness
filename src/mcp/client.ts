import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import type { JsonObject, JsonValue, McpServerConfig, ToolSchema } from "../types.js";
import { JetyError, asError } from "../util/errors.js";
import { id } from "../util/ids.js";
import { isJsonObject, safeJsonParse, toJsonValue } from "../util/json.js";
import { combineSignals, withTimeout } from "../util/async.js";

interface JsonRpcRequest { jsonrpc: "2.0"; id: string | number; method: string; params?: JsonObject }
interface JsonRpcNotification { jsonrpc: "2.0"; method: string; params?: JsonObject }
interface JsonRpcResponse { jsonrpc: "2.0"; id: string | number; result?: JsonValue; error?: { code: number; message: string; data?: JsonValue } }

export interface McpRemoteTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: ToolSchema;
  outputSchema?: ToolSchema;
  annotations?: JsonObject;
}
export interface McpRemoteResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}
export interface McpRemotePrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpClient {
  readonly id: string;
  connect(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
  listTools(signal?: AbortSignal): Promise<McpRemoteTool[]>;
  callTool(name: string, arguments_: JsonObject, signal?: AbortSignal): Promise<JsonValue>;
  listResources(signal?: AbortSignal): Promise<McpRemoteResource[]>;
  readResource(uri: string, signal?: AbortSignal): Promise<JsonValue>;
  listPrompts(signal?: AbortSignal): Promise<McpRemotePrompt[]>;
  getPrompt(name: string, arguments_: JsonObject, signal?: AbortSignal): Promise<JsonValue>;
}

function parseRpc(value: unknown): JsonRpcResponse {
  if (!isJsonObject(value) || value.jsonrpc !== "2.0" || !("id" in value)) {
    throw new JetyError("MCP_PROTOCOL_ERROR", "Invalid JSON-RPC response", { status: 502, details: { response: toJsonValue(value) } });
  }
  return value as unknown as JsonRpcResponse;
}

async function parseHttpResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok) throw new JetyError("MCP_HTTP_ERROR", `MCP server returned HTTP ${response.status}`, { status: 502, retriable: response.status >= 500 });
  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    const data = text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean);
    for (const item of data.reverse()) {
      const parsed = safeJsonParse(item);
      if (parsed) return parseRpc(parsed);
    }
    throw new JetyError("MCP_PROTOCOL_ERROR", "MCP event stream contained no JSON-RPC response", { status: 502 });
  }
  return parseRpc(await response.json());
}

function resultObject(response: JsonRpcResponse): JsonValue {
  if (response.error) throw new JetyError("MCP_REMOTE_ERROR", `${response.error.code}: ${response.error.message}`, { status: 502, details: { data: response.error.data ?? null } });
  return response.result ?? null;
}

export class HttpMcpClient implements McpClient {
  readonly id: string;
  #sessionId?: string;
  #initialized = false;
  #requestCounter = 0;

  constructor(private readonly config: McpServerConfig) {
    if (!config.url) throw new Error(`MCP HTTP server ${config.id} requires url`);
    this.id = config.id;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.#initialized) return;
    const result = await this.request("initialize", {
      protocolVersion: this.config.protocolVersion ?? "2026-07-28",
      capabilities: { roots: { listChanged: true }, sampling: {}, elicitation: {} },
      clientInfo: { name: "jety-harness", version: "0.1.0" },
    }, signal, false);
    if (!isJsonObject(result)) throw new JetyError("MCP_PROTOCOL_ERROR", "MCP initialize returned an invalid result", { status: 502 });
    await this.notify("notifications/initialized", {}, signal);
    this.#initialized = true;
  }

  async close(): Promise<void> { this.#initialized = false; }

  async listTools(signal?: AbortSignal): Promise<McpRemoteTool[]> {
    await this.connect(signal);
    const result = await this.paginate("tools/list", signal);
    return result.flatMap((page) => Array.isArray(page.tools) ? page.tools : []).filter(isJsonObject).map((tool) => ({
      name: String(tool.name),
      ...(typeof tool.title === "string" ? { title: tool.title } : {}),
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      inputSchema: isJsonObject(tool.inputSchema) ? tool.inputSchema as unknown as ToolSchema : { type: "object", additionalProperties: true },
      ...(isJsonObject(tool.outputSchema) ? { outputSchema: tool.outputSchema as unknown as ToolSchema } : {}),
      ...(isJsonObject(tool.annotations) ? { annotations: tool.annotations } : {}),
    }));
  }

  async callTool(name: string, arguments_: JsonObject, signal?: AbortSignal): Promise<JsonValue> {
    await this.connect(signal);
    return this.request("tools/call", { name, arguments: arguments_ }, signal);
  }

  async listResources(signal?: AbortSignal): Promise<McpRemoteResource[]> {
    await this.connect(signal);
    const pages = await this.paginate("resources/list", signal);
    return pages.flatMap((page) => Array.isArray(page.resources) ? page.resources : []).filter(isJsonObject).map((resource) => ({
      uri: String(resource.uri), name: String(resource.name ?? resource.uri),
      ...(typeof resource.description === "string" ? { description: resource.description } : {}),
      ...(typeof resource.mimeType === "string" ? { mimeType: resource.mimeType } : {}),
    }));
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<JsonValue> {
    await this.connect(signal);
    return this.request("resources/read", { uri }, signal);
  }

  async listPrompts(signal?: AbortSignal): Promise<McpRemotePrompt[]> {
    await this.connect(signal);
    const pages = await this.paginate("prompts/list", signal);
    return pages.flatMap((page) => Array.isArray(page.prompts) ? page.prompts : []).filter(isJsonObject).map((prompt) => ({
      name: String(prompt.name),
      ...(typeof prompt.title === "string" ? { title: prompt.title } : {}),
      ...(typeof prompt.description === "string" ? { description: prompt.description } : {}),
      ...(Array.isArray(prompt.arguments) ? { arguments: prompt.arguments.filter(isJsonObject).map((argument) => ({ name: String(argument.name), ...(typeof argument.description === "string" ? { description: argument.description } : {}), ...(typeof argument.required === "boolean" ? { required: argument.required } : {}) })) } : {}),
    }));
  }

  async getPrompt(name: string, arguments_: JsonObject, signal?: AbortSignal): Promise<JsonValue> {
    await this.connect(signal);
    return this.request("prompts/get", { name, arguments: arguments_ }, signal);
  }

  private async paginate(method: string, signal?: AbortSignal): Promise<JsonObject[]> {
    const pages: JsonObject[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 1_000; page += 1) {
      const result = await this.request(method, cursor ? { cursor } : {}, signal);
      if (!isJsonObject(result)) throw new JetyError("MCP_PROTOCOL_ERROR", `${method} returned a non-object`, { status: 502 });
      pages.push(result);
      cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return pages;
  }

  private async request(method: string, params: JsonObject, signal?: AbortSignal, includeSession = true): Promise<JsonValue> {
    const request: JsonRpcRequest = { jsonrpc: "2.0", id: ++this.#requestCounter, method, params };
    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": this.config.protocolVersion ?? "2026-07-28",
      ...this.config.headers,
    });
    if (includeSession && this.#sessionId) headers.set("Mcp-Session-Id", this.#sessionId);
    const response = await withTimeout((timeoutSignal) => fetch(this.config.url!, { method: "POST", headers, body: JSON.stringify(request), signal: combineSignals(signal, timeoutSignal) }), 60_000, signal, `MCP ${this.id} ${method}`);
    const sessionId = response.headers.get("Mcp-Session-Id");
    if (sessionId) this.#sessionId = sessionId;
    return resultObject(await parseHttpResponse(response));
  }

  private async notify(method: string, params: JsonObject, signal?: AbortSignal): Promise<void> {
    const notification: JsonRpcNotification = { jsonrpc: "2.0", method, params };
    const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream", "MCP-Protocol-Version": this.config.protocolVersion ?? "2026-07-28", ...this.config.headers });
    if (this.#sessionId) headers.set("Mcp-Session-Id", this.#sessionId);
    const response = await fetch(this.config.url!, { method: "POST", headers, body: JSON.stringify(notification), ...(signal ? { signal } : {}) });
    if (!response.ok && response.status !== 202) throw new JetyError("MCP_HTTP_ERROR", `MCP notification failed with HTTP ${response.status}`, { status: 502 });
  }
}

interface PendingRpc { resolve: (response: JsonRpcResponse) => void; reject: (error: unknown) => void; timer: NodeJS.Timeout }

export class StdioMcpClient implements McpClient {
  readonly id: string;
  #child: ChildProcessWithoutNullStreams | undefined;
  #pending = new Map<string | number, PendingRpc>();
  #counter = 0;
  #buffer = "";
  #initialized = false;
  #events = new EventEmitter();

  constructor(private readonly config: McpServerConfig) {
    if (!config.command) throw new Error(`MCP stdio server ${config.id} requires command`);
    this.id = config.id;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.#initialized) return;
    if (!this.#child) this.spawn();
    const result = await this.request("initialize", {
      protocolVersion: this.config.protocolVersion ?? "2025-11-25",
      capabilities: { roots: { listChanged: true }, sampling: {} },
      clientInfo: { name: "jety-harness", version: "0.1.0" },
    }, signal);
    if (!isJsonObject(result)) throw new JetyError("MCP_PROTOCOL_ERROR", "MCP initialize returned invalid result", { status: 502 });
    this.notify("notifications/initialized", {});
    this.#initialized = true;
  }

  async close(): Promise<void> {
    this.#initialized = false;
    if (this.#child) {
      this.#child.kill("SIGTERM");
      this.#child = undefined;
    }
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new JetyError("MCP_CLOSED", `MCP server ${this.id} closed`, { status: 502 }));
    }
    this.#pending.clear();
  }

  async listTools(signal?: AbortSignal): Promise<McpRemoteTool[]> {
    await this.connect(signal);
    const pages = await this.paginate("tools/list", signal);
    return pages.flatMap((page) => Array.isArray(page.tools) ? page.tools : []).filter(isJsonObject).map((tool) => ({
      name: String(tool.name),
      ...(typeof tool.title === "string" ? { title: tool.title } : {}),
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      inputSchema: isJsonObject(tool.inputSchema) ? tool.inputSchema as unknown as ToolSchema : { type: "object", additionalProperties: true },
      ...(isJsonObject(tool.outputSchema) ? { outputSchema: tool.outputSchema as unknown as ToolSchema } : {}),
      ...(isJsonObject(tool.annotations) ? { annotations: tool.annotations } : {}),
    }));
  }
  async callTool(name: string, arguments_: JsonObject, signal?: AbortSignal): Promise<JsonValue> { await this.connect(signal); return this.request("tools/call", { name, arguments: arguments_ }, signal); }
  async listResources(signal?: AbortSignal): Promise<McpRemoteResource[]> {
    await this.connect(signal); const pages = await this.paginate("resources/list", signal);
    return pages.flatMap((page) => Array.isArray(page.resources) ? page.resources : []).filter(isJsonObject).map((resource) => ({ uri: String(resource.uri), name: String(resource.name ?? resource.uri), ...(typeof resource.description === "string" ? { description: resource.description } : {}), ...(typeof resource.mimeType === "string" ? { mimeType: resource.mimeType } : {}) }));
  }
  async readResource(uri: string, signal?: AbortSignal): Promise<JsonValue> { await this.connect(signal); return this.request("resources/read", { uri }, signal); }
  async listPrompts(signal?: AbortSignal): Promise<McpRemotePrompt[]> {
    await this.connect(signal); const pages = await this.paginate("prompts/list", signal);
    return pages.flatMap((page) => Array.isArray(page.prompts) ? page.prompts : []).filter(isJsonObject).map((prompt) => ({ name: String(prompt.name), ...(typeof prompt.title === "string" ? { title: prompt.title } : {}), ...(typeof prompt.description === "string" ? { description: prompt.description } : {}) }));
  }
  async getPrompt(name: string, arguments_: JsonObject, signal?: AbortSignal): Promise<JsonValue> { await this.connect(signal); return this.request("prompts/get", { name, arguments: arguments_ }, signal); }

  private spawn(): void {
    const child = spawn(this.config.command!, this.config.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...this.config.env },
      windowsHide: true,
    });
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.#events.emit("stderr", chunk));
    child.once("error", (error) => this.failAll(error));
    child.once("exit", (code, signal) => this.failAll(new JetyError("MCP_PROCESS_EXIT", `MCP server ${this.id} exited (${code ?? signal ?? "unknown"})`, { status: 502 })));
  }

  private onData(chunk: string): void {
    this.#buffer += chunk;
    while (this.#buffer.length) {
      if (/^Content-Length:/i.test(this.#buffer)) {
        const boundary = this.#buffer.indexOf("\r\n\r\n");
        if (boundary < 0) return;
        const header = this.#buffer.slice(0, boundary);
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        if (!match) { this.#buffer = this.#buffer.slice(boundary + 4); continue; }
        const length = Number(match[1]);
        const start = boundary + 4;
        if (Buffer.byteLength(this.#buffer.slice(start), "utf8") < length) return;
        const body = Buffer.from(this.#buffer.slice(start), "utf8").subarray(0, length).toString("utf8");
        const consumed = Buffer.byteLength(this.#buffer.slice(0, start), "utf8") + length;
        this.#buffer = Buffer.from(this.#buffer, "utf8").subarray(consumed).toString("utf8");
        this.dispatch(body);
        continue;
      }
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) this.dispatch(line);
    }
  }

  private dispatch(text: string): void {
    const parsed = safeJsonParse(text);
    if (!isJsonObject(parsed)) return;
    if ("id" in parsed) {
      const response = parseRpc(parsed);
      const pending = this.#pending.get(response.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.#pending.delete(response.id);
        pending.resolve(response);
      }
    } else if (typeof parsed.method === "string") this.#events.emit("notification", parsed);
  }

  private async paginate(method: string, signal?: AbortSignal): Promise<JsonObject[]> {
    const pages: JsonObject[] = []; let cursor: string | undefined;
    for (let page = 0; page < 1_000; page += 1) {
      const result = await this.request(method, cursor ? { cursor } : {}, signal);
      if (!isJsonObject(result)) throw new JetyError("MCP_PROTOCOL_ERROR", `${method} returned non-object`, { status: 502 });
      pages.push(result); cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined; if (!cursor) break;
    }
    return pages;
  }

  private request(method: string, params: JsonObject, signal?: AbortSignal): Promise<JsonValue> {
    if (!this.#child) this.spawn();
    const rpcId = ++this.#counter;
    const request: JsonRpcRequest = { jsonrpc: "2.0", id: rpcId, method, params };
    this.#child!.stdin.write(`${JSON.stringify(request)}\n`);
    return new Promise<JsonValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(rpcId);
        reject(new JetyError("MCP_TIMEOUT", `${this.id} ${method} timed out`, { status: 504, retriable: true }));
      }, 60_000);
      const onAbort = () => {
        clearTimeout(timer); this.#pending.delete(rpcId); reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(rpcId, {
        timer,
        resolve: (response) => { signal?.removeEventListener("abort", onAbort); try { resolve(resultObject(response)); } catch (error) { reject(error); } },
        reject,
      });
    });
  }

  private notify(method: string, params: JsonObject): void {
    const notification: JsonRpcNotification = { jsonrpc: "2.0", method, params };
    this.#child?.stdin.write(`${JSON.stringify(notification)}\n`);
  }

  private failAll(error: unknown): void {
    this.#child = undefined; this.#initialized = false;
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(asError(error)); }
    this.#pending.clear();
  }
}

export function createMcpClient(config: McpServerConfig): McpClient {
  return config.transport === "http" ? new HttpMcpClient(config) : new StdioMcpClient(config);
}
