import type {
  ApprovalRequestRecord,
  JsonObject,
  MemoryQuery,
  MemoryRecord,
  Message,
  RunEvent,
  RunRecord,
  RunStatus,
  SessionRecord,
} from "../types.js";

export interface MemoryLexicalCandidate {
  memory: MemoryRecord;
  lexicalScore: number;
}

export interface RuntimeStore {
  initialize(): Promise<void>;
  close(): Promise<void>;

  createSession(session: SessionRecord): Promise<void>;
  getSession(id: string): Promise<SessionRecord | undefined>;
  updateSession(id: string, patch: Partial<Pick<SessionRecord, "title" | "summary" | "metadata" | "updatedAt">>): Promise<void>;
  listSessions(limit?: number, offset?: number): Promise<SessionRecord[]>;

  appendMessage(message: Message): Promise<void>;
  getMessage(id: string): Promise<Message | undefined>;
  listMessages(sessionId: string, options?: { limit?: number; before?: string }): Promise<Message[]>;

  createRun(run: RunRecord): Promise<void>;
  getRun(id: string): Promise<RunRecord | undefined>;
  updateRun(id: string, patch: Partial<RunRecord>): Promise<void>;
  listRuns(sessionId: string, limit?: number): Promise<RunRecord[]>;
  listRunsByStatus(statuses: RunStatus[]): Promise<RunRecord[]>;

  appendEvent(event: RunEvent): Promise<RunEvent>;
  listEvents(runId: string, afterSequence?: number, limit?: number): Promise<RunEvent[]>;

  putMemory(memory: MemoryRecord): Promise<void>;
  getMemory(id: string): Promise<MemoryRecord | undefined>;
  getMemoryByKey(scope: MemoryRecord["scope"], scopeId: string, key: string): Promise<MemoryRecord | undefined>;
  lexicalSearchMemories(query: MemoryQuery, candidateLimit?: number): Promise<MemoryLexicalCandidate[]>;
  listRecentMemories(query: Omit<MemoryQuery, "text">): Promise<MemoryRecord[]>;
  deleteMemory(id: string): Promise<void>;
  touchMemories(ids: string[], accessedAt: string): Promise<void>;

  putApproval(approval: ApprovalRequestRecord): Promise<void>;
  getApproval(id: string): Promise<ApprovalRequestRecord | undefined>;
  updateApproval(id: string, patch: Partial<ApprovalRequestRecord>): Promise<void>;
  listPendingApprovals(runId?: string): Promise<ApprovalRequestRecord[]>;

  putCheckpoint(workflowRunId: string, stepId: string, state: JsonObject): Promise<void>;
  getCheckpoints(workflowRunId: string): Promise<Array<{ stepId: string; state: JsonObject; updatedAt: string }>>;
}
