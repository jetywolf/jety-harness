import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { FilePart, ImagePart, JsonObject, JsonValue, Message, RunEvent, RunInput, SessionRecord } from "../types.js";
import type { JetyHarness } from "../bootstrap.js";
import { JetyError, asError, errorToJson } from "../util/errors.js";
import { id } from "../util/ids.js";
import { isJsonObject, toJsonValue } from "../util/json.js";

interface RateWindow { startedAt: number; count: number }

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(toJsonValue(value));
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  response.end(body);
}

function routeParts(pathname: string): string[] { return pathname.split("/").filter(Boolean).map(decodeURIComponent); }
function terminalEvent(type: RunEvent["type"]): boolean { return ["run.completed", "run.failed", "run.cancelled", "run.interrupted"].includes(type); }

export class HttpApiServer {
  #server: Server | undefined;
  #rates = new Map<string, RateWindow>();

  constructor(private readonly harness: JetyHarness) {}

  async listen(): Promise<{ host: string; port: number; url: string }> {
    if (this.#server) throw new Error("HTTP server is already listening");
    const api = this.harness.config.api;
    if (!api) throw new JetyError("API_DISABLED", "HTTP API is not configured", { status: 500 });
    this.#server = createServer((request, response) => this.handle(request, response).catch((error: unknown) => this.handleError(response, error)));
    await new Promise<void>((resolve, reject) => {
      this.#server!.once("error", reject);
      this.#server!.listen(api.port, api.host, () => resolve());
    });
    const address = this.#server.address() as AddressInfo;
    return { host: address.address, port: address.port, url: `http://${address.address.includes(":") ? `[${address.address}]` : address.address}:${address.port}` };
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (!server) return;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const api = this.harness.config.api!;
    this.applyCors(request, response);
    if (request.method === "OPTIONS") { response.writeHead(204); response.end(); return; }
    this.authorize(request);
    this.rateLimit(request);
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    const parts = routeParts(url.pathname);

    if (request.method === "GET" && url.pathname === "/metrics") {
      const body = this.harness.metrics.renderPrometheus(); response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" }); response.end(body); return;
    }
    if (request.method === "GET" && url.pathname === "/health") {
      writeJson(response, 200, { status: "ok", version: "0.1.0", activeRuns: this.harness.runtime.activeRunIds().length, providers: this.harness.models.list().map((provider) => provider.id), mcpServers: this.harness.mcp.list(), timestamp: new Date().toISOString() });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/agents") {
      writeJson(response, 200, { data: this.harness.agents.list().map((agent) => ({ id: agent.id, name: agent.name, description: agent.description, modelRoutes: agent.modelPolicy.candidates.map((candidate) => ({ providerId: candidate.providerId, model: candidate.model, priority: candidate.priority })), toolPatterns: agent.toolPatterns, skillIds: agent.skillIds, delegateAgentIds: agent.delegateAgentIds, limits: agent.limits, metadata: agent.metadata })) });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/tools") {
      writeJson(response, 200, { data: this.harness.tools.definitions().map((tool) => ({ ...tool, metadata: tool.metadata ?? {} })) });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/skills") {
      writeJson(response, 200, { data: this.harness.skills.list().map((skill) => ({ id: skill.id, name: skill.name, description: skill.description, activation: skill.activation, toolPatterns: skill.toolPatterns, keywords: skill.keywords, priority: skill.priority, metadata: skill.metadata })) });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/sessions") {
      writeJson(response, 200, { data: await this.harness.store.listSessions(Number(url.searchParams.get("limit") ?? 100), Number(url.searchParams.get("offset") ?? 0)) });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/sessions") {
      const body = await this.readJson(request, api.requestBodyLimitBytes);
      const agentId = String(body.agentId ?? this.harness.agents.list()[0]?.id ?? "");
      this.harness.agents.require(agentId);
      const now = new Date().toISOString();
      const session: SessionRecord = { id: id("ses"), agentId, ...(typeof body.userId === "string" ? { userId: body.userId } : {}), ...(typeof body.workspaceId === "string" ? { workspaceId: body.workspaceId } : {}), ...(typeof body.title === "string" ? { title: body.title } : {}), metadata: isJsonObject(body.metadata) ? body.metadata : {}, createdAt: now, updatedAt: now };
      await this.harness.store.createSession(session);
      writeJson(response, 201, session); return;
    }
    if (parts[0] === "v1" && parts[1] === "sessions" && parts[2]) {
      const sessionId = parts[2];
      const session = await this.harness.store.getSession(sessionId);
      if (!session) throw new JetyError("SESSION_NOT_FOUND", `Session not found: ${sessionId}`, { status: 404 });
      if (request.method === "GET" && parts.length === 3) { writeJson(response, 200, session); return; }
      if (request.method === "GET" && parts[3] === "messages") { writeJson(response, 200, { data: await this.harness.store.listMessages(sessionId, { limit: Number(url.searchParams.get("limit") ?? 500), ...(url.searchParams.get("before") ? { before: url.searchParams.get("before")! } : {}) }) }); return; }
      if (request.method === "POST" && parts[3] === "runs") {
        const body = await this.readJson(request, api.requestBodyLimitBytes);
        await this.startRun(response, { ...body, sessionId, agentId: String(body.agentId ?? session.agentId) }); return;
      }
    }
    if (request.method === "POST" && url.pathname === "/v1/runs") {
      const body = await this.readJson(request, api.requestBodyLimitBytes);
      await this.startRun(response, body); return;
    }
    if (parts[0] === "v1" && parts[1] === "runs" && parts[2]) {
      const runId = parts[2];
      if (request.method === "GET" && parts.length === 3) {
        const run = await this.harness.store.getRun(runId); if (!run) throw new JetyError("RUN_NOT_FOUND", `Run not found: ${runId}`, { status: 404 });
        writeJson(response, 200, run); return;
      }
      if (request.method === "GET" && parts[3] === "events") { await this.streamEvents(request, response, runId, Number(url.searchParams.get("after") ?? request.headers["last-event-id"] ?? 0)); return; }
      if (request.method === "POST" && parts[3] === "resume") { const body = await this.readJson(request, api.requestBodyLimitBytes).catch((): JsonObject => ({})); const result = await this.harness.runtime.resume(runId, typeof body.instruction === "string" ? body.instruction : undefined, { stream: body.stream !== false }); writeJson(response, 200, result); return; }
      if (request.method === "POST" && parts[3] === "cancel") { const body: JsonObject = await this.readJson(request, api.requestBodyLimitBytes).catch((): JsonObject => ({})); const cancelled = this.harness.runtime.cancel(runId, typeof body.reason === "string" ? body.reason : "Cancelled through API"); if (!cancelled) throw new JetyError("RUN_NOT_ACTIVE", `Run is not active: ${runId}`, { status: 409 }); writeJson(response, 202, { runId, cancelled: true }); return; }
    }
    if (request.method === "GET" && url.pathname === "/v1/approvals") {
      writeJson(response, 200, { data: await this.harness.approvals.pending(url.searchParams.get("runId") ?? undefined) }); return;
    }
    if (parts[0] === "v1" && parts[1] === "approvals" && parts[2] && request.method === "POST") {
      const body = await this.readJson(request, api.requestBodyLimitBytes);
      await this.harness.approvals.resolve(parts[2], { approved: body.approved === true, resolvedBy: typeof body.resolvedBy === "string" ? body.resolvedBy : "api", ...(typeof body.note === "string" ? { note: body.note } : {}) });
      writeJson(response, 200, await this.harness.store.getApproval(parts[2])); return;
    }
    if (request.method === "GET" && url.pathname === "/v1/schedules") { writeJson(response, 200, { data: await this.harness.scheduler.list({ ...(url.searchParams.has("enabled") ? { enabled: url.searchParams.get("enabled") === "true" } : {}), limit: Number(url.searchParams.get("limit") ?? 100), offset: Number(url.searchParams.get("offset") ?? 0) }) }); return; }
    if (request.method === "POST" && url.pathname === "/v1/schedules") {
      const body = await this.readJson(request, api.requestBodyLimitBytes);
      if (!isJsonObject(body.schedule)) throw new JetyError("INVALID_REQUEST", "schedule is required", { status: 400 });
      const job = await this.harness.scheduler.create({ name: String(body.name ?? "Scheduled agent run"), agentId: String(body.agentId ?? ""), message: String(body.message ?? ""), schedule: body.schedule as unknown as import("../types.js").JobSchedule, ...(typeof body.userId === "string" ? { userId: body.userId } : {}), ...(typeof body.workspaceId === "string" ? { workspaceId: body.workspaceId } : {}), ...(body.misfirePolicy === "skip" || body.misfirePolicy === "fire_once" || body.misfirePolicy === "catch_up" ? { misfirePolicy: body.misfirePolicy } : {}), ...(body.overlapPolicy === "skip" || body.overlapPolicy === "allow" ? { overlapPolicy: body.overlapPolicy } : {}), ...(typeof body.maxFailures === "number" ? { maxFailures: body.maxFailures } : {}), ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}), ...(isJsonObject(body.metadata) ? { metadata: body.metadata } : {}) });
      writeJson(response, 201, job); return;
    }
    if (parts[0] === "v1" && parts[1] === "schedules" && parts[2]) {
      const jobId = parts[2];
      if (request.method === "GET" && parts.length === 3) { const job = await this.harness.scheduler.get(jobId); if (!job) throw new JetyError("JOB_NOT_FOUND", `Scheduled job not found: ${jobId}`, { status: 404 }); writeJson(response, 200, job); return; }
      if (request.method === "DELETE" && parts.length === 3) { const deleted = await this.harness.scheduler.delete(jobId); if (!deleted) throw new JetyError("JOB_NOT_FOUND", `Scheduled job not found: ${jobId}`, { status: 404 }); writeJson(response, 200, { id: jobId, deleted: true }); return; }
      if (request.method === "POST" && parts[3] === "run") { const runId = await this.harness.scheduler.runNow(jobId); writeJson(response, 200, { jobId, runId }); return; }
      if (request.method === "POST" && parts.length === 3) {
        const body = await this.readJson(request, api.requestBodyLimitBytes);
        const patch: Partial<Pick<import("../types.js").ScheduledAgentJob, "name" | "agentId" | "message" | "userId" | "workspaceId" | "schedule" | "misfirePolicy" | "overlapPolicy" | "enabled" | "maxFailures" | "metadata">> = {
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.agentId === "string" ? { agentId: body.agentId } : {}),
          ...(typeof body.message === "string" ? { message: body.message } : {}),
          ...(typeof body.userId === "string" ? { userId: body.userId } : {}),
          ...(typeof body.workspaceId === "string" ? { workspaceId: body.workspaceId } : {}),
          ...(isJsonObject(body.schedule) ? { schedule: body.schedule as unknown as import("../types.js").JobSchedule } : {}),
          ...(body.misfirePolicy === "skip" || body.misfirePolicy === "fire_once" || body.misfirePolicy === "catch_up" ? { misfirePolicy: body.misfirePolicy } : {}),
          ...(body.overlapPolicy === "skip" || body.overlapPolicy === "allow" ? { overlapPolicy: body.overlapPolicy } : {}),
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(typeof body.maxFailures === "number" ? { maxFailures: body.maxFailures } : {}),
          ...(isJsonObject(body.metadata) ? { metadata: body.metadata } : {}),
        };
        const job = await this.harness.scheduler.update(jobId, patch);
        writeJson(response, 200, job); return;
      }
    }
    if (request.method === "GET" && url.pathname === "/v1/memory/search") {
      const text = url.searchParams.get("q") ?? ""; const userId = url.searchParams.get("userId"); const workspaceId = url.searchParams.get("workspaceId"); const sessionId = url.searchParams.get("sessionId");
      const scopes: Array<{ scope: "global" | "user" | "workspace" | "session"; scopeId: string }> = [{ scope: "global", scopeId: "default" }];
      if (userId) scopes.push({ scope: "user", scopeId: userId }); if (workspaceId) scopes.push({ scope: "workspace", scopeId: workspaceId }); if (sessionId) scopes.push({ scope: "session", scopeId: sessionId });
      writeJson(response, 200, { data: await this.harness.memory.search({ text, scopes, limit: Number(url.searchParams.get("limit") ?? 20), includeSensitive: url.searchParams.get("includeSensitive") === "true" }) }); return;
    }
    if (request.method === "POST" && url.pathname === "/v1/chat/completions") { await this.chatCompletion(request, response); return; }

    throw new JetyError("NOT_FOUND", `Route not found: ${request.method} ${url.pathname}`, { status: 404 });
  }

  private async startRun(response: ServerResponse, body: JsonObject): Promise<void> {
    const input = this.parseRunInput(body);
    const wait = body.wait === true;
    const runOptions = { stream: body.stream !== false, ...(Array.isArray(body.skillIds) ? { explicitSkillIds: body.skillIds.map(String) } : {}) };
    if (wait) { const result = await this.harness.runtime.run(input, runOptions); writeJson(response, 200, result); return; }
    const handle = await this.harness.runtime.start(input, runOptions);
    handle.result.catch((error: unknown) => this.harness.logger.error("Asynchronous run failed", { runId: handle.runId, error: asError(error).message }));
    writeJson(response, 202, { runId: handle.runId, sessionId: handle.sessionId, status: "queued", eventsUrl: `/v1/runs/${handle.runId}/events` });
  }

  private parseRunInput(body: JsonObject): RunInput {
    if (typeof body.agentId !== "string" || !body.agentId) throw new JetyError("INVALID_REQUEST", "agentId is required", { status: 400 });
    if (typeof body.message !== "string") throw new JetyError("INVALID_REQUEST", "message is required", { status: 400 });
    const attachments = Array.isArray(body.attachments) ? body.attachments.filter(isJsonObject).map((attachment): ImagePart | FilePart => {
      if (attachment.type === "image") return { type: "image", mimeType: String(attachment.mimeType ?? "application/octet-stream"), ...(typeof attachment.url === "string" ? { url: attachment.url } : {}), ...(typeof attachment.dataBase64 === "string" ? { dataBase64: attachment.dataBase64 } : {}), ...(attachment.detail === "low" || attachment.detail === "high" || attachment.detail === "auto" ? { detail: attachment.detail } : {}), trust: "user" };
      return { type: "file", mimeType: String(attachment.mimeType ?? "application/octet-stream"), name: String(attachment.name ?? "attachment"), ...(typeof attachment.url === "string" ? { url: attachment.url } : {}), ...(typeof attachment.dataBase64 === "string" ? { dataBase64: attachment.dataBase64 } : {}), ...(typeof attachment.fileId === "string" ? { fileId: attachment.fileId } : {}), trust: "user" };
    }) : undefined;
    return { agentId: body.agentId, message: body.message, ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}), ...(typeof body.userId === "string" ? { userId: body.userId } : {}), ...(typeof body.workspaceId === "string" ? { workspaceId: body.workspaceId } : {}), ...(attachments?.length ? { attachments } : {}), ...(isJsonObject(body.metadata) ? { metadata: body.metadata } : {}) };
  }

  private async streamEvents(request: IncomingMessage, response: ServerResponse, runId: string, afterSequence: number): Promise<void> {
    const run = await this.harness.store.getRun(runId); if (!run) throw new JetyError("RUN_NOT_FOUND", `Run not found: ${runId}`, { status: 404 });
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    response.write("retry: 2000\n\n");
    const controller = new AbortController(); request.once("close", () => controller.abort());
    for await (const item of this.harness.events.subscribe(runId, { afterSequence, signal: controller.signal })) {
      if ("heartbeat" in item) { response.write(`: heartbeat ${item.timestamp}\n\n`); continue; }
      response.write(`id: ${item.sequence ?? ""}\nevent: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`);
      if (terminalEvent(item.type)) break;
    }
    response.end();
  }

  private async chatCompletion(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await this.readJson(request, this.harness.config.api!.requestBodyLimitBytes);
    const agentId = String(body.agentId ?? body.model ?? this.harness.agents.list()[0]?.id ?? "general");
    const messages = Array.isArray(body.messages) ? body.messages.filter(isJsonObject) : [];
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const content = typeof lastUser?.content === "string" ? lastUser.content : Array.isArray(lastUser?.content) ? lastUser.content.filter(isJsonObject).filter((part) => part.type === "text").map((part) => String(part.text ?? "")).join("\n") : "";
    if (!content) throw new JetyError("INVALID_REQUEST", "A user message is required", { status: 400 });
    const runInput: RunInput = { agentId, message: content, ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}), ...(typeof body.user === "string" ? { userId: body.user } : {}) };
    if (body.stream === true) {
      const handle = await this.harness.runtime.start(runInput, { stream: true });
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
      const created = Math.floor(Date.now() / 1000); let sentRole = false;
      for await (const item of this.harness.events.subscribe(handle.runId)) {
        if ("heartbeat" in item) continue;
        if (item.type === "model.text_delta") {
          const chunk = { id: handle.runId, object: "chat.completion.chunk", created, model: agentId, choices: [{ index: 0, delta: { ...(sentRole ? {} : { role: "assistant" }), content: String(item.data.delta ?? "") }, finish_reason: null }] };
          sentRole = true; response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        if (terminalEvent(item.type)) break;
      }
      const result = await handle.result;
      response.write(`data: ${JSON.stringify({ id: handle.runId, object: "chat.completion.chunk", created, model: agentId, choices: [{ index: 0, delta: {}, finish_reason: result.run.status === "completed" ? "stop" : "error" }] })}\n\n`);
      response.write("data: [DONE]\n\n"); response.end(); return;
    }
    const result = await this.harness.runtime.run(runInput, { stream: false });
    writeJson(response, 200, { id: result.run.id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: agentId, choices: [{ index: 0, message: { role: "assistant", content: result.text }, finish_reason: "stop" }], usage: { prompt_tokens: result.run.usage.inputTokens, completion_tokens: result.run.usage.outputTokens, total_tokens: result.run.usage.totalTokens }, session_id: result.session.id });
  }

  private authorize(request: IncomingMessage): void {
    const token = this.harness.config.api?.bearerToken;
    if (!token) return;
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ") || !constantTimeEqual(header.slice(7), token)) throw new JetyError("UNAUTHORIZED", "Invalid bearer token", { status: 401 });
  }

  private rateLimit(request: IncomingMessage): void {
    const limit = this.harness.config.api?.requestsPerMinute ?? 120;
    const key = request.socket.remoteAddress ?? "unknown"; const now = Date.now(); const current = this.#rates.get(key);
    if (!current || now - current.startedAt >= 60_000) { this.#rates.set(key, { startedAt: now, count: 1 }); return; }
    current.count += 1; if (current.count > limit) throw new JetyError("RATE_LIMIT", "Too many requests", { status: 429 });
    if (this.#rates.size > 10_000) for (const [ip, window] of this.#rates) if (now - window.startedAt > 120_000) this.#rates.delete(ip);
  }

  private applyCors(request: IncomingMessage, response: ServerResponse): void {
    const origin = request.headers.origin; const allowed = this.harness.config.api?.corsOrigins ?? [];
    if (origin && (allowed.includes(origin) || allowed.includes("*"))) response.setHeader("access-control-allow-origin", allowed.includes("*") ? "*" : origin);
    response.setHeader("vary", "Origin"); response.setHeader("access-control-allow-headers", "authorization,content-type,last-event-id"); response.setHeader("access-control-allow-methods", "GET,POST,DELETE,OPTIONS");
  }

  private async readJson(request: IncomingMessage, limit: number): Promise<JsonObject> {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of request) { const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += buffer.length; if (size > limit) throw new JetyError("BODY_TOO_LARGE", `Request body exceeds ${limit} bytes`, { status: 413 }); chunks.push(buffer); }
    if (!chunks.length) return {};
    let parsed: unknown; try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new JetyError("INVALID_JSON", "Request body is not valid JSON", { status: 400 }); }
    if (!isJsonObject(parsed)) throw new JetyError("INVALID_JSON", "Request body must be a JSON object", { status: 400 }); return parsed;
  }

  private handleError(response: ServerResponse, error: unknown): void {
    if (response.headersSent) { response.end(); return; }
    const normalized = asError(error); const status = error instanceof JetyError ? error.status : 500;
    if (status >= 500) this.harness.logger.error("HTTP request failed", { status, error: normalized.message });
    writeJson(response, status, { error: errorToJson(error) });
  }
}
