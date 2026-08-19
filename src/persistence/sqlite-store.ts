import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ApprovalRequestRecord,
  CostUsage,
  JsonObject,
  JsonValue,
  MemoryQuery,
  MemoryRecord,
  Message,
  RunEvent,
  RunRecord,
  RunStatus,
  SessionRecord,
  TokenUsage,
} from "../types.js";
import type { MemoryLexicalCandidate, RuntimeStore } from "./store.js";
import { escapeFtsQuery } from "../util/text.js";

interface Row { [key: string]: unknown }

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function toSession(row: Row): SessionRecord {
  return {
    id: String(row.id),
    agentId: String(row.agent_id),
    ...(optionalString(row.user_id) ? { userId: optionalString(row.user_id)! } : {}),
    ...(optionalString(row.workspace_id) ? { workspaceId: optionalString(row.workspace_id)! } : {}),
    ...(optionalString(row.title) ? { title: optionalString(row.title)! } : {}),
    ...(optionalString(row.summary) ? { summary: optionalString(row.summary)! } : {}),
    metadata: json<JsonObject>(row.metadata_json, {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function toMessage(row: Row): Message {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    role: row.role as Message["role"],
    parts: json<Message["parts"]>(row.parts_json, []),
    createdAt: String(row.created_at),
    ...(optionalString(row.name) ? { name: optionalString(row.name)! } : {}),
    ...(row.metadata_json ? { metadata: json<JsonObject>(row.metadata_json, {}) } : {}),
  };
}

function zeroUsage(): TokenUsage { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; }
function zeroCost(): CostUsage { return { inputUsd: 0, outputUsd: 0, totalUsd: 0 }; }

function toRun(row: Row): RunRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    agentId: String(row.agent_id),
    ...(optionalString(row.parent_run_id) ? { parentRunId: optionalString(row.parent_run_id)! } : {}),
    rootRunId: String(row.root_run_id),
    delegationDepth: Number(row.delegation_depth),
    status: row.status as RunStatus,
    input: json<JsonObject>(row.input_json, {}),
    ...(row.output_json ? { output: json<JsonValue>(row.output_json, null) } : {}),
    ...(row.error_json ? { error: json<JsonObject>(row.error_json, {}) } : {}),
    usage: json<TokenUsage>(row.usage_json, zeroUsage()),
    cost: json<CostUsage>(row.cost_json, zeroCost()),
    turnCount: Number(row.turn_count),
    toolCallCount: Number(row.tool_call_count),
    ...(optionalString(row.started_at) ? { startedAt: optionalString(row.started_at)! } : {}),
    ...(optionalString(row.completed_at) ? { completedAt: optionalString(row.completed_at)! } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    metadata: json<JsonObject>(row.metadata_json, {}),
  };
}

function toEvent(row: Row): RunEvent {
  return {
    id: String(row.id),
    sequence: Number(row.sequence),
    runId: String(row.run_id),
    sessionId: String(row.session_id),
    type: row.type as RunEvent["type"],
    timestamp: String(row.timestamp),
    data: json<JsonObject>(row.data_json, {}),
  };
}

function toMemory(row: Row): MemoryRecord {
  return {
    id: String(row.id),
    scope: row.scope as MemoryRecord["scope"],
    scopeId: String(row.scope_id),
    category: row.category as MemoryRecord["category"],
    ...(optionalString(row.memory_key) ? { key: optionalString(row.memory_key)! } : {}),
    content: String(row.content),
    ...(row.value_json ? { value: json<JsonValue>(row.value_json, null) } : {}),
    tags: json<string[]>(row.tags_json, []),
    importance: Number(row.importance),
    confidence: Number(row.confidence),
    sensitivity: row.sensitivity as MemoryRecord["sensitivity"],
    provenance: json<JsonObject>(row.provenance_json, {}),
    ...(row.embedding_json ? { embedding: json<number[]>(row.embedding_json, []) } : {}),
    ...(optionalString(row.expires_at) ? { expiresAt: optionalString(row.expires_at)! } : {}),
    ...(optionalString(row.supersedes_id) ? { supersedesId: optionalString(row.supersedes_id)! } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(optionalString(row.accessed_at) ? { accessedAt: optionalString(row.accessed_at)! } : {}),
  };
}

function toApproval(row: Row): ApprovalRequestRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    sessionId: String(row.session_id),
    toolName: String(row.tool_name),
    arguments: json<JsonObject>(row.arguments_json, {}),
    reason: String(row.reason),
    risk: row.risk as ApprovalRequestRecord["risk"],
    status: row.status as ApprovalRequestRecord["status"],
    requestedAt: String(row.requested_at),
    ...(optionalString(row.resolved_at) ? { resolvedAt: optionalString(row.resolved_at)! } : {}),
    ...(optionalString(row.resolved_by) ? { resolvedBy: optionalString(row.resolved_by)! } : {}),
    expiresAt: String(row.expires_at),
    metadata: json<JsonObject>(row.metadata_json, {}),
  };
}

export class SqliteRuntimeStore implements RuntimeStore {
  #database: DatabaseSync | undefined;

  constructor(readonly filename: string) {}

  private get db(): DatabaseSync {
    if (!this.#database) throw new Error("Store has not been initialized");
    return this.#database;
  }

  async initialize(): Promise<void> {
    await mkdir(path.dirname(path.resolve(this.filename)), { recursive: true });
    this.#database = new DatabaseSync(this.filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        user_id TEXT,
        workspace_id TEXT,
        title TEXT,
        summary TEXT,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_updated_idx ON sessions(updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        name TEXT,
        parts_json TEXT NOT NULL,
        metadata_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_session_time_idx ON messages(session_id, created_at, id);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        parent_run_id TEXT,
        root_run_id TEXT NOT NULL,
        delegation_depth INTEGER NOT NULL,
        status TEXT NOT NULL,
        input_json TEXT NOT NULL,
        output_json TEXT,
        error_json TEXT,
        usage_json TEXT NOT NULL,
        cost_json TEXT NOT NULL,
        turn_count INTEGER NOT NULL,
        tool_call_count INTEGER NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runs_session_time_idx ON runs(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS runs_status_idx ON runs(status, updated_at);

      CREATE TABLE IF NOT EXISTS run_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_run_sequence_idx ON run_events(run_id, sequence);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        category TEXT NOT NULL,
        memory_key TEXT,
        content TEXT NOT NULL,
        value_json TEXT,
        tags_json TEXT NOT NULL,
        importance REAL NOT NULL,
        confidence REAL NOT NULL,
        sensitivity TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        embedding_json TEXT,
        expires_at TEXT,
        supersedes_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        accessed_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS memories_scope_key_idx ON memories(scope, scope_id, memory_key) WHERE memory_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS memories_scope_time_idx ON memories(scope, scope_id, updated_at DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        content,
        memory_key,
        tags,
        tokenize = 'unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        arguments_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        risk TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT,
        expires_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS approvals_status_idx ON approvals(status, expires_at);

      CREATE TABLE IF NOT EXISTS workflow_checkpoints (
        workflow_run_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(workflow_run_id, step_id)
      );
    `);
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async close(): Promise<void> {
    this.#database?.close();
    this.#database = undefined;
  }

  async createSession(session: SessionRecord): Promise<void> {
    this.db.prepare(`INSERT INTO sessions(id, agent_id, user_id, workspace_id, title, summary, metadata_json, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(session.id, session.agentId, session.userId ?? null, session.workspaceId ?? null, session.title ?? null, session.summary ?? null, JSON.stringify(session.metadata), session.createdAt, session.updatedAt);
  }

  async getSession(id: string): Promise<SessionRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return row ? toSession(row) : undefined;
  }

  async updateSession(id: string, patch: Partial<Pick<SessionRecord, "title" | "summary" | "metadata" | "updatedAt">>): Promise<void> {
    const existing = await this.getSession(id);
    if (!existing) return;
    this.db.prepare("UPDATE sessions SET title = ?, summary = ?, metadata_json = ?, updated_at = ? WHERE id = ?")
      .run(patch.title ?? existing.title ?? null, patch.summary ?? existing.summary ?? null, JSON.stringify(patch.metadata ?? existing.metadata), patch.updatedAt ?? new Date().toISOString(), id);
  }

  async listSessions(limit = 100, offset = 0): Promise<SessionRecord[]> {
    return (this.db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ? OFFSET ?").all(limit, offset) as Row[]).map(toSession);
  }

  async appendMessage(message: Message): Promise<void> {
    this.db.prepare("INSERT INTO messages(id, session_id, role, name, parts_json, metadata_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)")
      .run(message.id, message.sessionId, message.role, message.name ?? null, JSON.stringify(message.parts), message.metadata ? JSON.stringify(message.metadata) : null, message.createdAt);
    this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(message.createdAt, message.sessionId);
  }

  async getMessage(id: string): Promise<Message | undefined> {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Row | undefined;
    return row ? toMessage(row) : undefined;
  }

  async listMessages(sessionId: string, options: { limit?: number; before?: string } = {}): Promise<Message[]> {
    const limit = options.limit ?? 200;
    const rows = options.before
      ? this.db.prepare("SELECT * FROM messages WHERE session_id = ? AND created_at < ? ORDER BY created_at DESC, id DESC LIMIT ?").all(sessionId, options.before, limit) as Row[]
      : this.db.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT ?").all(sessionId, limit) as Row[];
    return rows.reverse().map(toMessage);
  }

  async createRun(run: RunRecord): Promise<void> {
    this.db.prepare(`INSERT INTO runs(id, session_id, agent_id, parent_run_id, root_run_id, delegation_depth, status, input_json, output_json, error_json, usage_json, cost_json, turn_count, tool_call_count, started_at, completed_at, created_at, updated_at, metadata_json) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(run.id, run.sessionId, run.agentId, run.parentRunId ?? null, run.rootRunId, run.delegationDepth, run.status, JSON.stringify(run.input), run.output === undefined ? null : JSON.stringify(run.output), run.error ? JSON.stringify(run.error) : null, JSON.stringify(run.usage), JSON.stringify(run.cost), run.turnCount, run.toolCallCount, run.startedAt ?? null, run.completedAt ?? null, run.createdAt, run.updatedAt, JSON.stringify(run.metadata));
  }

  async getRun(id: string): Promise<RunRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Row | undefined;
    return row ? toRun(row) : undefined;
  }

  async updateRun(id: string, patch: Partial<RunRecord>): Promise<void> {
    const existing = await this.getRun(id);
    if (!existing) return;
    const next: RunRecord = { ...existing, ...patch, updatedAt: patch.updatedAt ?? new Date().toISOString() };
    this.db.prepare(`UPDATE runs SET status=?, input_json=?, output_json=?, error_json=?, usage_json=?, cost_json=?, turn_count=?, tool_call_count=?, started_at=?, completed_at=?, updated_at=?, metadata_json=? WHERE id=?`)
      .run(next.status, JSON.stringify(next.input), next.output === undefined ? null : JSON.stringify(next.output), next.error ? JSON.stringify(next.error) : null, JSON.stringify(next.usage), JSON.stringify(next.cost), next.turnCount, next.toolCallCount, next.startedAt ?? null, next.completedAt ?? null, next.updatedAt, JSON.stringify(next.metadata), id);
  }

  async listRuns(sessionId: string, limit = 100): Promise<RunRecord[]> {
    return (this.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?").all(sessionId, limit) as Row[]).map(toRun);
  }

  async listRunsByStatus(statuses: RunStatus[]): Promise<RunRecord[]> {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => "?").join(",");
    return (this.db.prepare(`SELECT * FROM runs WHERE status IN (${placeholders}) ORDER BY updated_at`).all(...statuses) as Row[]).map(toRun);
  }

  async appendEvent(event: RunEvent): Promise<RunEvent> {
    const result = this.db.prepare("INSERT INTO run_events(id, run_id, session_id, type, timestamp, data_json) VALUES(?, ?, ?, ?, ?, ?)")
      .run(event.id, event.runId, event.sessionId, event.type, event.timestamp, JSON.stringify(event.data));
    return { ...event, sequence: Number(result.lastInsertRowid) };
  }

  async listEvents(runId: string, afterSequence = 0, limit = 1_000): Promise<RunEvent[]> {
    return (this.db.prepare("SELECT * FROM run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence LIMIT ?").all(runId, afterSequence, limit) as Row[]).map(toEvent);
  }

  async putMemory(memory: MemoryRecord): Promise<void> {
    const transaction = (item: MemoryRecord): void => this.transaction(() => {
      this.db.prepare(`INSERT INTO memories(id, scope, scope_id, category, memory_key, content, value_json, tags_json, importance, confidence, sensitivity, provenance_json, embedding_json, expires_at, supersedes_id, created_at, updated_at, accessed_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET scope=excluded.scope, scope_id=excluded.scope_id, category=excluded.category, memory_key=excluded.memory_key, content=excluded.content, value_json=excluded.value_json, tags_json=excluded.tags_json, importance=excluded.importance, confidence=excluded.confidence, sensitivity=excluded.sensitivity, provenance_json=excluded.provenance_json, embedding_json=excluded.embedding_json, expires_at=excluded.expires_at, supersedes_id=excluded.supersedes_id, updated_at=excluded.updated_at, accessed_at=excluded.accessed_at`)
        .run(item.id, item.scope, item.scopeId, item.category, item.key ?? null, item.content, item.value === undefined ? null : JSON.stringify(item.value), JSON.stringify(item.tags), item.importance, item.confidence, item.sensitivity, JSON.stringify(item.provenance), item.embedding ? JSON.stringify(item.embedding) : null, item.expiresAt ?? null, item.supersedesId ?? null, item.createdAt, item.updatedAt, item.accessedAt ?? null);
      this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(item.id);
      this.db.prepare("INSERT INTO memories_fts(memory_id, content, memory_key, tags) VALUES(?, ?, ?, ?)").run(item.id, item.content, item.key ?? "", item.tags.join(" "));
    });
    transaction(memory);
  }

  async getMemory(id: string): Promise<MemoryRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as Row | undefined;
    return row ? toMemory(row) : undefined;
  }

  async getMemoryByKey(scope: MemoryRecord["scope"], scopeId: string, key: string): Promise<MemoryRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM memories WHERE scope = ? AND scope_id = ? AND memory_key = ?").get(scope, scopeId, key) as Row | undefined;
    return row ? toMemory(row) : undefined;
  }

  async lexicalSearchMemories(query: MemoryQuery, candidateLimit = Math.max(query.limit * 4, 20)): Promise<MemoryLexicalCandidate[]> {
    if (query.scopes.length === 0) return [];
    const fts = escapeFtsQuery(query.text);
    if (!fts) return (await this.listRecentMemories({ ...query, limit: candidateLimit })).map((memory) => ({ memory, lexicalScore: 0 }));
    const scopeClause = query.scopes.map(() => "(m.scope = ? AND m.scope_id = ?)").join(" OR ");
    const params: Array<string | number> = [fts];
    for (const scope of query.scopes) params.push(scope.scope, scope.scopeId);
    let sql = `SELECT m.*, bm25(memories_fts, 0.0, 1.0, 0.7, 0.4) AS rank FROM memories_fts JOIN memories m ON m.id = memories_fts.memory_id WHERE memories_fts MATCH ? AND (${scopeClause}) AND (m.expires_at IS NULL OR m.expires_at > ?)`;
    params.push(new Date().toISOString());
    if (!query.includeSensitive) sql += " AND m.sensitivity = 'normal'";
    if (query.categories?.length) {
      sql += ` AND m.category IN (${query.categories.map(() => "?").join(",")})`;
      params.push(...query.categories);
    }
    sql += " ORDER BY rank LIMIT ?";
    params.push(candidateLimit);
    return (this.db.prepare(sql).all(...params) as Row[]).map((row) => ({ memory: toMemory(row), lexicalScore: 1 / (1 + Math.abs(Number(row.rank ?? 10))) }));
  }

  async listRecentMemories(query: Omit<MemoryQuery, "text">): Promise<MemoryRecord[]> {
    if (query.scopes.length === 0) return [];
    const scopeClause = query.scopes.map(() => "(scope = ? AND scope_id = ?)").join(" OR ");
    const params: Array<string | number> = [];
    for (const scope of query.scopes) params.push(scope.scope, scope.scopeId);
    let sql = `SELECT * FROM memories WHERE (${scopeClause}) AND (expires_at IS NULL OR expires_at > ?)`;
    params.push(new Date().toISOString());
    if (!query.includeSensitive) sql += " AND sensitivity = 'normal'";
    if (query.categories?.length) {
      sql += ` AND category IN (${query.categories.map(() => "?").join(",")})`;
      params.push(...query.categories);
    }
    sql += " ORDER BY importance DESC, updated_at DESC LIMIT ?";
    params.push(query.limit);
    return (this.db.prepare(sql).all(...params) as Row[]).map(toMemory);
  }

  async deleteMemory(id: string): Promise<void> {
    const transaction = (memoryId: string): void => this.transaction(() => {
      this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(memoryId);
      this.db.prepare("DELETE FROM memories WHERE id = ?").run(memoryId);
    });
    transaction(id);
  }

  async touchMemories(ids: string[], accessedAt: string): Promise<void> {
    if (ids.length === 0) return;
    const statement = this.db.prepare("UPDATE memories SET accessed_at = ? WHERE id = ?");
    const transaction = (items: string[]): void => this.transaction(() => { for (const id of items) statement.run(accessedAt, id); });
    transaction(ids);
  }

  async putApproval(approval: ApprovalRequestRecord): Promise<void> {
    this.db.prepare(`INSERT INTO approvals(id, run_id, session_id, tool_name, arguments_json, reason, risk, status, requested_at, resolved_at, resolved_by, expires_at, metadata_json)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, resolved_at=excluded.resolved_at, resolved_by=excluded.resolved_by, expires_at=excluded.expires_at, metadata_json=excluded.metadata_json`)
      .run(approval.id, approval.runId, approval.sessionId, approval.toolName, JSON.stringify(approval.arguments), approval.reason, approval.risk, approval.status, approval.requestedAt, approval.resolvedAt ?? null, approval.resolvedBy ?? null, approval.expiresAt, JSON.stringify(approval.metadata));
  }

  async getApproval(id: string): Promise<ApprovalRequestRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return row ? toApproval(row) : undefined;
  }

  async updateApproval(id: string, patch: Partial<ApprovalRequestRecord>): Promise<void> {
    const existing = await this.getApproval(id);
    if (!existing) return;
    await this.putApproval({ ...existing, ...patch });
  }

  async listPendingApprovals(runId?: string): Promise<ApprovalRequestRecord[]> {
    const rows = runId
      ? this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND run_id = ? ORDER BY requested_at").all(runId) as Row[]
      : this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY requested_at").all() as Row[];
    return rows.map(toApproval);
  }

  async putCheckpoint(workflowRunId: string, stepId: string, state: JsonObject): Promise<void> {
    this.db.prepare(`INSERT INTO workflow_checkpoints(workflow_run_id, step_id, state_json, updated_at) VALUES(?, ?, ?, ?)
      ON CONFLICT(workflow_run_id, step_id) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at`)
      .run(workflowRunId, stepId, JSON.stringify(state), new Date().toISOString());
  }

  async getCheckpoints(workflowRunId: string): Promise<Array<{ stepId: string; state: JsonObject; updatedAt: string }>> {
    return (this.db.prepare("SELECT * FROM workflow_checkpoints WHERE workflow_run_id = ? ORDER BY updated_at").all(workflowRunId) as Row[])
      .map((row) => ({ stepId: String(row.step_id), state: json<JsonObject>(row.state_json, {}), updatedAt: String(row.updated_at) }));
  }
}
