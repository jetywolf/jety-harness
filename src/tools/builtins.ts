import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Dirent } from "node:fs";
import type { JsonObject, JsonValue, ToolDefinition } from "../types.js";
import type { ToolRegistry } from "./registry.js";
import type { MemoryManager } from "../memory/manager.js";
import { PathSandbox, safeFetch } from "../security/sandbox.js";
import { JetyError } from "../util/errors.js";
import { sha256 } from "../util/json.js";
import { truncateUtf8 } from "../util/text.js";
import { evaluateExpression } from "./math.js";

function definition(partial: Partial<ToolDefinition> & Pick<ToolDefinition, "name" | "description" | "inputSchema">): ToolDefinition {
  return {
    tags: [],
    risk: "low",
    sideEffect: "none",
    readOnly: true,
    idempotent: true,
    requiresApproval: "policy",
    timeoutMs: 30_000,
    maxRetries: 1,
    maxResultBytes: 128_000,
    ...partial,
  };
}

async function walk(root: string, options: { maxDepth: number; includeHidden: boolean; currentDepth?: number }): Promise<Array<{ path: string; entry: Dirent }>> {
  const currentDepth = options.currentDepth ?? 0;
  const entries = await fs.readdir(root, { withFileTypes: true });
  const output: Array<{ path: string; entry: Dirent }> = [];
  for (const entry of entries) {
    if (!options.includeHidden && entry.name.startsWith(".")) continue;
    if (["node_modules", ".git", "dist", "build", ".jety"].includes(entry.name)) continue;
    const target = path.join(root, entry.name);
    output.push({ path: target, entry });
    if (entry.isDirectory() && currentDepth < options.maxDepth) output.push(...await walk(target, { ...options, currentDepth: currentDepth + 1 }));
  }
  return output;
}

function positionToOffset(text: string, line: number, column: number): number {
  if (line < 1 || column < 1) throw new JetyError("INVALID_POSITION", "Line and column are 1-based and must be positive", { status: 400 });
  const lines = text.split("\n");
  if (line > lines.length) throw new JetyError("INVALID_POSITION", `Line ${line} exceeds file length ${lines.length}`, { status: 400 });
  const target = lines[line - 1]!;
  if (column > [...target].length + 1) throw new JetyError("INVALID_POSITION", `Column ${column} exceeds line length`, { status: 400 });
  return lines.slice(0, line - 1).reduce((sum, item) => sum + item.length + 1, 0) + column - 1;
}

async function collectProcess(child: ReturnType<typeof spawn>, maxBytes: number): Promise<{ stdout: string; stderr: string; exitCode: number | null; signal: string | null; truncated: boolean }> {
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  let truncated = false;
  const append = (current: Buffer, chunk: Buffer): Buffer => {
    if (current.length >= maxBytes) { truncated = true; return current; }
    const next = Buffer.concat([current, chunk]);
    if (next.length > maxBytes) { truncated = true; return next.subarray(0, maxBytes); }
    return next;
  };
  child.stdout?.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
  child.stderr?.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
  const [exitCode, signal] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
  return { stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8"), exitCode, signal, truncated };
}

export function registerBuiltinTools(
  registry: ToolRegistry,
  options: {
    workspaceRoot: string;
    memory?: MemoryManager;
    searxngUrl?: string;
    allowedFetchHosts?: string[];
    allowedCommands?: string[];
  },
): void {
  const sandbox = new PathSandbox(options.workspaceRoot);

  registry.register(definition({
    name: "time.now",
    description: "Return the current time in UTC and optionally in a requested IANA time zone.",
    inputSchema: { type: "object", properties: { timeZone: { type: ["string", "null"] } }, required: ["timeZone"], additionalProperties: false },
    alwaysExpose: true,
  }), async ({ timeZone }) => {
    const now = new Date();
    const output: JsonObject = { isoUtc: now.toISOString(), unixMilliseconds: now.getTime() };
    if (typeof timeZone === "string") output.localized = new Intl.DateTimeFormat("en-CA", { dateStyle: "full", timeStyle: "long", timeZone }).format(now);
    return output;
  });

  registry.register(definition({
    name: "math.evaluate",
    description: "Evaluate a deterministic arithmetic expression without executing JavaScript. Supports +, -, *, /, %, ^, parentheses, common math functions, pi/e/tau, and numeric variables.",
    inputSchema: {
      type: "object",
      properties: { expression: { type: "string", minLength: 1, maxLength: 10_000 }, variables: { type: "object", additionalProperties: { type: "number" } } },
      required: ["expression", "variables"],
      additionalProperties: false,
    },
    alwaysExpose: true,
  }), async ({ expression, variables }) => ({ result: evaluateExpression(String(expression), (variables ?? {}) as Record<string, number>) }));

  registry.register(definition({
    name: "workspace.list",
    description: "List files and directories inside the configured workspace. Paths cannot escape the workspace, including through symlinks.",
    sideEffect: "local_read",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, recursive: { type: "boolean" }, maxDepth: { type: "integer", minimum: 0, maximum: 12 }, includeHidden: { type: "boolean" }, limit: { type: "integer", minimum: 1, maximum: 10_000 } },
      required: ["path", "recursive", "maxDepth", "includeHidden", "limit"],
      additionalProperties: false,
    },
  }), async (args) => {
    const target = await sandbox.resolve(String(args.path));
    const stat = await fs.stat(target);
    if (!stat.isDirectory()) throw new JetyError("NOT_A_DIRECTORY", `${args.path as string} is not a directory`, { status: 400 });
    const maxDepth = args.recursive ? Number(args.maxDepth) : 0;
    const entries = (await walk(target, { maxDepth, includeHidden: Boolean(args.includeHidden) })).slice(0, Number(args.limit));
    return { root: sandbox.relative(target), entries: entries.map(({ path: filename, entry }) => ({ path: sandbox.relative(filename), type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "other" })) };
  });

  registry.register(definition({
    name: "workspace.stat",
    description: "Return metadata and SHA-256 for a file or directory inside the workspace.",
    sideEffect: "local_read",
    inputSchema: { type: "object", properties: { path: { type: "string" }, hash: { type: "boolean" } }, required: ["path", "hash"], additionalProperties: false },
  }), async ({ path: inputPath, hash }) => {
    const target = await sandbox.resolve(String(inputPath));
    const stat = await fs.stat(target);
    const output: JsonObject = { path: sandbox.relative(target), type: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other", size: stat.size, modifiedAt: stat.mtime.toISOString(), createdAt: stat.birthtime.toISOString(), mode: stat.mode };
    if (hash && stat.isFile()) output.sha256 = sha256(await fs.readFile(target));
    return output;
  });

  registry.register(definition({
    name: "workspace.read",
    description: "Read UTF-8 text from a workspace file, optionally selecting a 1-based inclusive line range. Binary files are rejected.",
    sideEffect: "local_read",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, startLine: { type: ["integer", "null"], minimum: 1 }, endLine: { type: ["integer", "null"], minimum: 1 }, maxBytes: { type: "integer", minimum: 1, maximum: 2_000_000 } },
      required: ["path", "startLine", "endLine", "maxBytes"],
      additionalProperties: false,
    },
    maxResultBytes: 2_100_000,
  }), async ({ path: inputPath, startLine, endLine, maxBytes }) => {
    const target = await sandbox.resolve(String(inputPath));
    const buffer = await fs.readFile(target);
    if (buffer.subarray(0, Math.min(buffer.length, 8_000)).includes(0)) throw new JetyError("BINARY_FILE", "File appears to be binary", { status: 415 });
    const limited = buffer.subarray(0, Number(maxBytes));
    const text = limited.toString("utf8");
    const lines = text.split("\n");
    const start = startLine === null ? 1 : Number(startLine);
    const end = endLine === null ? lines.length : Math.min(lines.length, Number(endLine));
    return { path: sandbox.relative(target), startLine: start, endLine: end, totalLines: lines.length, sha256: sha256(buffer), truncated: limited.length < buffer.length, content: lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join("\n") };
  });

  registry.register(definition({
    name: "workspace.search",
    description: "Search text files under a workspace path using a literal string or regular expression. Returns bounded line-level matches.",
    sideEffect: "local_read",
    timeoutMs: 60_000,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, query: { type: "string", minLength: 1 }, regex: { type: "boolean" }, caseSensitive: { type: "boolean" }, maxDepth: { type: "integer", minimum: 0, maximum: 20 }, maxFiles: { type: "integer", minimum: 1, maximum: 20_000 }, maxMatches: { type: "integer", minimum: 1, maximum: 5_000 } },
      required: ["path", "query", "regex", "caseSensitive", "maxDepth", "maxFiles", "maxMatches"],
      additionalProperties: false,
    },
  }), async (args) => {
    const root = await sandbox.resolve(String(args.path));
    const stat = await fs.stat(root);
    const files = stat.isFile() ? [{ path: root, entry: { isFile: () => true } as Dirent }] : await walk(root, { maxDepth: Number(args.maxDepth), includeHidden: false });
    const query = String(args.query);
    const flags = args.caseSensitive ? "u" : "iu";
    let regex: RegExp;
    try { regex = args.regex ? new RegExp(query, flags) : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags); }
    catch (error) { throw new JetyError("INVALID_REGEX", String(error), { status: 400 }); }
    const matches: JsonValue[] = [];
    let scannedFiles = 0;
    for (const item of files) {
      if (!item.entry.isFile() || scannedFiles >= Number(args.maxFiles) || matches.length >= Number(args.maxMatches)) continue;
      const buffer = await fs.readFile(item.path).catch(() => undefined);
      if (!buffer || buffer.length > 5_000_000 || buffer.subarray(0, Math.min(buffer.length, 8_000)).includes(0)) continue;
      scannedFiles += 1;
      const lines = buffer.toString("utf8").split("\n");
      lines.forEach((line, index) => {
        regex.lastIndex = 0;
        const match = regex.exec(line);
        if (match && matches.length < Number(args.maxMatches)) matches.push({ path: sandbox.relative(item.path), line: index + 1, column: (match.index ?? 0) + 1, text: line.slice(0, 1_000) });
      });
    }
    return { scannedFiles, matches, truncated: matches.length >= Number(args.maxMatches) };
  });

  registry.register(definition({
    name: "workspace.write",
    description: "Atomically create or replace a UTF-8 workspace file. Use expectedSha256 for optimistic concurrency; set it to null only when intentionally creating a new file.",
    sideEffect: "local_write",
    readOnly: false,
    idempotent: true,
    risk: "medium",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" }, expectedSha256: { type: ["string", "null"] }, createParents: { type: "boolean" } },
      required: ["path", "content", "expectedSha256", "createParents"],
      additionalProperties: false,
    },
  }), async ({ path: inputPath, content, expectedSha256, createParents }) => {
    const target = await sandbox.resolve(String(inputPath), { allowMissing: true, write: true });
    const existing = await fs.readFile(target).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : Promise.reject(error));
    if (expectedSha256 === null && existing) throw new JetyError("FILE_EXISTS", "File already exists; provide expectedSha256 to replace it", { status: 409 });
    if (typeof expectedSha256 === "string") {
      if (!existing) throw new JetyError("FILE_NOT_FOUND", "File does not exist for expectedSha256 check", { status: 409 });
      const actual = sha256(existing);
      if (actual !== expectedSha256) throw new JetyError("STALE_FILE", `File changed: expected ${expectedSha256}, found ${actual}`, { status: 409 });
    }
    if (createParents) await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.jety-${process.pid}-${Date.now()}`;
    await fs.writeFile(temporary, String(content), { encoding: "utf8", mode: existing ? undefined : 0o644 });
    await fs.rename(temporary, target);
    return { path: sandbox.relative(target), bytes: Buffer.byteLength(String(content)), sha256: sha256(String(content)), created: !existing };
  });

  registry.register(definition({
    name: "workspace.patch",
    description: "Apply non-overlapping line/column edits atomically to a UTF-8 workspace file after verifying its SHA-256. Positions are 1-based; the end position is exclusive.",
    sideEffect: "local_write",
    readOnly: false,
    idempotent: true,
    risk: "medium",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        expectedSha256: { type: "string" },
        edits: { type: "array", minItems: 1, maxItems: 1_000, items: { type: "object", properties: { startLine: { type: "integer", minimum: 1 }, startColumn: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 }, endColumn: { type: "integer", minimum: 1 }, text: { type: "string" } }, required: ["startLine", "startColumn", "endLine", "endColumn", "text"], additionalProperties: false } },
      },
      required: ["path", "expectedSha256", "edits"],
      additionalProperties: false,
    },
  }), async ({ path: inputPath, expectedSha256, edits }) => {
    const target = await sandbox.resolve(String(inputPath));
    const beforeBuffer = await fs.readFile(target);
    const before = beforeBuffer.toString("utf8");
    const actualHash = sha256(beforeBuffer);
    if (actualHash !== expectedSha256) throw new JetyError("STALE_FILE", `File changed: expected ${expectedSha256 as string}, found ${actualHash}`, { status: 409 });
    const normalized = (edits as Array<Record<string, JsonValue>>).map((edit) => ({
      start: positionToOffset(before, Number(edit.startLine), Number(edit.startColumn)),
      end: positionToOffset(before, Number(edit.endLine), Number(edit.endColumn)),
      text: String(edit.text),
    })).sort((a, b) => b.start - a.start);
    for (let index = 0; index < normalized.length; index += 1) {
      const edit = normalized[index]!;
      if (edit.start > edit.end) throw new JetyError("INVALID_EDIT", "Edit start must not be after end", { status: 400 });
      const previous = normalized[index - 1];
      if (previous && edit.end > previous.start) throw new JetyError("OVERLAPPING_EDITS", "Edits overlap", { status: 400 });
    }
    let after = before;
    for (const edit of normalized) after = after.slice(0, edit.start) + edit.text + after.slice(edit.end);
    const temporary = `${target}.jety-${process.pid}-${Date.now()}`;
    await fs.writeFile(temporary, after, "utf8");
    await fs.rename(temporary, target);
    return { path: sandbox.relative(target), beforeSha256: actualHash, afterSha256: sha256(after), changedBytes: Buffer.byteLength(after) - beforeBuffer.length, editCount: normalized.length };
  });

  const allowedCommands = new Set(options.allowedCommands ?? ["git", "node", "npm", "pnpm", "npx", "python", "python3", "pytest", "tsc", "cargo", "rustc", "go"]);
  registry.register(definition({
    name: "shell.exec",
    description: "Execute an allowlisted program directly without a shell. The command runs inside the workspace; shell metacharacters are not interpreted.",
    sideEffect: "local_write",
    readOnly: false,
    idempotent: false,
    risk: "high",
    requiresApproval: "always",
    timeoutMs: 120_000,
    maxResultBytes: 500_000,
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" }, maxItems: 200 }, cwd: { type: "string" }, env: { type: "object", additionalProperties: { type: "string" } }, maxOutputBytes: { type: "integer", minimum: 1_024, maximum: 2_000_000 } },
      required: ["command", "args", "cwd", "env", "maxOutputBytes"],
      additionalProperties: false,
    },
  }), async (args, context) => {
    const command = String(args.command);
    if (!allowedCommands.has(command) && !allowedCommands.has(path.basename(command))) throw new JetyError("COMMAND_NOT_ALLOWED", `Command is not allowlisted: ${command}`, { status: 403 });
    const cwd = await sandbox.resolve(String(args.cwd));
    const cleanEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG ?? "C.UTF-8" };
    for (const [key, value] of Object.entries((args.env ?? {}) as Record<string, JsonValue>)) {
      if (/^(?:NODE_OPTIONS|BASH_ENV|ENV|LD_|DYLD_|PYTHONPATH|RUBYOPT)/.test(key)) throw new JetyError("UNSAFE_ENV", `Environment variable is not allowed: ${key}`, { status: 403 });
      cleanEnv[key] = String(value);
    }
    const child = spawn(command, (args.args as JsonValue[]).map(String), { cwd, env: cleanEnv, shell: false, stdio: ["ignore", "pipe", "pipe"], signal: context.signal });
    const result = await collectProcess(child, Number(args.maxOutputBytes));
    return { command, args: args.args ?? [], cwd: sandbox.relative(cwd), ...result };
  });

  registry.register(definition({
    name: "web.fetch",
    description: "Fetch a public HTTP(S) resource with SSRF protection. Only GET and HEAD are allowed; every redirect is revalidated.",
    sideEffect: "network_read",
    timeoutMs: 45_000,
    maxResultBytes: 300_000,
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", format: "uri" }, method: { type: "string", enum: ["GET", "HEAD"] }, headers: { type: "object", additionalProperties: { type: "string" } }, maxBytes: { type: "integer", minimum: 1_024, maximum: 2_000_000 } },
      required: ["url", "method", "headers", "maxBytes"],
      additionalProperties: false,
    },
  }), async (args, context) => {
    const headers = new Headers();
    for (const [key, value] of Object.entries((args.headers ?? {}) as Record<string, JsonValue>)) {
      if (/authorization|cookie|proxy-authorization/i.test(key)) throw new JetyError("SENSITIVE_HEADER_FORBIDDEN", `Header is forbidden: ${key}`, { status: 403 });
      headers.set(key, String(value));
    }
    headers.set("user-agent", "JetyHarness/0.1");
    const response = await safeFetch(String(args.url), { method: String(args.method), headers, signal: context.signal, ...(options.allowedFetchHosts ? { allowedHosts: options.allowedFetchHosts } : {}) });
    const buffer = Buffer.from(await response.arrayBuffer()).subarray(0, Number(args.maxBytes));
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    const textual = /text|json|xml|javascript|svg|yaml/i.test(contentType);
    return { url: response.url, status: response.status, headers: Object.fromEntries(response.headers.entries()), contentType, truncated: Number(response.headers.get("content-length") ?? buffer.length) > buffer.length, body: textual ? buffer.toString("utf8") : buffer.toString("base64"), encoding: textual ? "utf8" : "base64" };
  });

  if (options.searxngUrl) registry.register(definition({
    name: "web.search",
    description: "Search the web through the configured SearXNG instance and return normalized organic results.",
    sideEffect: "network_read",
    timeoutMs: 30_000,
    inputSchema: { type: "object", properties: { query: { type: "string", minLength: 1 }, categories: { type: "string" }, language: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["query", "categories", "language", "limit"], additionalProperties: false },
  }), async (args, context) => {
    const url = new URL("search", options.searxngUrl);
    url.searchParams.set("q", String(args.query));
    url.searchParams.set("format", "json");
    if (args.categories) url.searchParams.set("categories", String(args.categories));
    if (args.language) url.searchParams.set("language", String(args.language));
    const response = await safeFetch(url, { signal: context.signal, allowPrivate: true });
    if (!response.ok) throw new JetyError("SEARCH_FAILED", `SearXNG returned HTTP ${response.status}`, { status: 502, retriable: true });
    const body = await response.json() as Record<string, unknown>;
    const results = Array.isArray(body.results) ? body.results.slice(0, Number(args.limit)).map((item) => {
      const record = item as Record<string, unknown>;
      return { title: String(record.title ?? ""), url: String(record.url ?? ""), snippet: String(record.content ?? ""), engine: String(record.engine ?? ""), score: Number(record.score ?? 0) };
    }) : [];
    return { query: args.query ?? "", results };
  });

  if (options.memory) {
    registry.register(definition({
      name: "memory.search",
      description: "Search durable memory for the current user, workspace, and session. Returned memories may be stale and should be verified when important.",
      sideEffect: "local_read",
      inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 }, includeSensitive: { type: "boolean" } }, required: ["query", "limit", "includeSensitive"], additionalProperties: false },
    }), async (args, context) => {
      const scopes: Array<{ scope: "global" | "user" | "workspace" | "session"; scopeId: string }> = [{ scope: "global", scopeId: "default" }, { scope: "session", scopeId: context.sessionId }];
      if (context.userId) scopes.push({ scope: "user", scopeId: context.userId });
      if (context.workspaceId) scopes.push({ scope: "workspace", scopeId: context.workspaceId });
      const results = await options.memory!.search({ text: String(args.query), scopes, limit: Number(args.limit), includeSensitive: Boolean(args.includeSensitive) }, { runId: context.runId, sessionId: context.sessionId });
      return { results: results.map((result) => ({ id: result.memory.id, category: result.memory.category, key: result.memory.key ?? null, content: result.memory.content, score: result.score, updatedAt: result.memory.updatedAt })) };
    });

    registry.register(definition({
      name: "memory.remember",
      description: "Persist an explicit durable memory. Do not use for credentials or secrets. Prefer a stable key when the fact may be updated later.",
      sideEffect: "local_write",
      readOnly: false,
      risk: "medium",
      idempotent: true,
      inputSchema: {
        type: "object",
        properties: { scope: { type: "string", enum: ["user", "workspace", "session"] }, category: { type: "string", enum: ["instruction", "preference", "fact", "project", "episode", "custom"] }, key: { type: ["string", "null"] }, content: { type: "string", minLength: 1 }, value: {}, tags: { type: "array", items: { type: "string" } }, importance: { type: "number", minimum: 0, maximum: 1 }, confidence: { type: "number", minimum: 0, maximum: 1 }, sensitivity: { type: "string", enum: ["normal", "sensitive"] } },
        required: ["scope", "category", "key", "content", "value", "tags", "importance", "confidence", "sensitivity"],
        additionalProperties: false,
      },
    }), async (args, context) => {
      const scope = args.scope as "user" | "workspace" | "session";
      const scopeId = scope === "user" ? context.userId : scope === "workspace" ? context.workspaceId : context.sessionId;
      if (!scopeId) throw new JetyError("MISSING_SCOPE_ID", `No ${scope} scope is available`, { status: 400 });
      const memory = await options.memory!.remember({ scope, scopeId, category: args.category as import("../types.js").MemoryRecord["category"], ...(typeof args.key === "string" ? { key: args.key } : {}), content: String(args.content), ...(args.value !== undefined ? { value: args.value } : {}), tags: (args.tags as JsonValue[]).map(String), importance: Number(args.importance), confidence: Number(args.confidence), sensitivity: args.sensitivity as "normal" | "sensitive", provenance: { source: "tool", runId: context.runId } }, { runId: context.runId, sessionId: context.sessionId });
      return { id: memory.id, key: memory.key ?? null, updatedAt: memory.updatedAt };
    });

    registry.register(definition({
      name: "memory.forget",
      description: "Delete a durable memory by ID.",
      sideEffect: "local_write",
      readOnly: false,
      risk: "high",
      idempotent: true,
      requiresApproval: "always",
      inputSchema: { type: "object", properties: { memoryId: { type: "string" } }, required: ["memoryId"], additionalProperties: false },
    }), async ({ memoryId }, context) => {
      await options.memory!.forget(String(memoryId), { runId: context.runId, sessionId: context.sessionId });
      return { deleted: true, memoryId: memoryId ?? null };
    });
  }
}
