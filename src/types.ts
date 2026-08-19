export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject { [key: string]: JsonValue }

export type Authority = "root" | "system" | "developer" | "skill" | "user";

export interface Directive {
  id: string;
  authority: Authority;
  text: string;
  source: string;
  immutable?: boolean;
  metadata?: JsonObject;
}

export type TrustLevel = "trusted" | "user" | "untrusted";

export interface TextPart {
  type: "text";
  text: string;
  trust?: TrustLevel;
}

export interface ImagePart {
  type: "image";
  mimeType: string;
  url?: string;
  dataBase64?: string;
  detail?: "low" | "high" | "auto";
  trust?: TrustLevel;
}

export interface FilePart {
  type: "file";
  mimeType: string;
  name: string;
  url?: string;
  dataBase64?: string;
  fileId?: string;
  trust?: TrustLevel;
}

export interface ToolCallPart {
  type: "tool_call";
  callId: string;
  name: string;
  arguments: JsonObject;
}

export interface ToolResultPart {
  type: "tool_result";
  callId: string;
  name: string;
  output: JsonValue | string;
  isError: boolean;
  trust: "untrusted";
  metadata?: JsonObject;
}

export type MessagePart = TextPart | ImagePart | FilePart | ToolCallPart | ToolResultPart;
export type MessageRole = "user" | "assistant" | "tool";

export interface Message {
  id: string;
  sessionId: string;
  role: MessageRole;
  parts: MessagePart[];
  createdAt: string;
  name?: string;
  metadata?: JsonObject;
}

export interface SessionRecord {
  id: string;
  agentId: string;
  userId?: string;
  workspaceId?: string;
  title?: string;
  summary?: string;
  metadata: JsonObject;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  totalTokens: number;
}

export interface CostUsage {
  inputUsd: number;
  outputUsd: number;
  totalUsd: number;
}

export interface RunRecord {
  id: string;
  sessionId: string;
  agentId: string;
  parentRunId?: string;
  rootRunId: string;
  delegationDepth: number;
  status: RunStatus;
  input: JsonObject;
  output?: JsonValue;
  error?: JsonObject;
  usage: TokenUsage;
  cost: CostUsage;
  turnCount: number;
  toolCallCount: number;
  startedAt?: string;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
  metadata: JsonObject;
}

export interface ToolSchema {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, ToolSchema>;
  required?: string[];
  additionalProperties?: boolean | ToolSchema;
  items?: ToolSchema;
  prefixItems?: ToolSchema[];
  enum?: JsonValue[];
  const?: JsonValue;
  anyOf?: ToolSchema[];
  oneOf?: ToolSchema[];
  allOf?: ToolSchema[];
  not?: ToolSchema;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minProperties?: number;
  maxProperties?: number;
  format?: string;
  default?: JsonValue;
  [key: string]: unknown;
}

export type ToolRisk = "low" | "medium" | "high" | "critical";
export type SideEffect = "none" | "local_read" | "local_write" | "network_read" | "network_write" | "external_irreversible";

export interface ToolDefinition {
  name: string;
  displayName?: string;
  description: string;
  inputSchema: ToolSchema;
  outputSchema?: ToolSchema;
  tags: string[];
  risk: ToolRisk;
  sideEffect: SideEffect;
  readOnly: boolean;
  idempotent: boolean;
  requiresApproval: "never" | "policy" | "always";
  timeoutMs: number;
  maxRetries: number;
  maxResultBytes: number;
  concurrencyKey?: string;
  alwaysExpose?: boolean;
  provider?: string;
  metadata?: JsonObject;
}

export interface ToolCall {
  callId: string;
  name: string;
  arguments: JsonObject;
}

export interface ToolExecutionContext {
  runId: string;
  sessionId: string;
  agentId: string;
  userId?: string;
  workspaceId?: string;
  workspaceRoot: string;
  callId: string;
  signal: AbortSignal;
  metadata: JsonObject;
  getSecret(name: string): string | undefined;
  emit(type: RunEventType, data: JsonObject): Promise<void>;
}

export type ToolHandler = (arguments_: JsonObject, context: ToolExecutionContext) => Promise<JsonValue | string>;

export interface RegisteredTool {
  definition: ToolDefinition;
  handler: ToolHandler;
}

export interface ToolExecutionResult {
  callId: string;
  toolName: string;
  output: JsonValue | string;
  isError: boolean;
  errorCode?: string;
  durationMs: number;
  attemptCount: number;
  truncated: boolean;
  metadata: JsonObject;
}

export interface ModelToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolSchema;
  strict: boolean;
}

export type ModelStopReason = "stop" | "tool_calls" | "length" | "content_filter" | "error" | "unknown";

export interface ModelRequest {
  runId: string;
  sessionId: string;
  model: string;
  directives: Directive[];
  messages: Message[];
  tools: ModelToolDefinition[];
  toolChoice?: "auto" | "none" | "required" | { name: string };
  maxOutputTokens: number;
  temperature?: number;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  responseSchema?: ToolSchema;
  parallelToolCalls: boolean;
  metadata: JsonObject;
  signal: AbortSignal;
}

export interface ModelResponse {
  id: string;
  provider: string;
  model: string;
  text: string;
  toolCalls: ToolCall[];
  stopReason: ModelStopReason;
  usage: TokenUsage;
  raw?: JsonValue;
  providerState?: JsonObject;
}

export type ModelStreamEvent =
  | { type: "response_started"; responseId?: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_call_started"; callId: string; name: string }
  | { type: "tool_call_arguments_delta"; callId: string; delta: string }
  | { type: "response_completed"; response: ModelResponse }
  | { type: "response_error"; error: Error };

export interface ModelCapabilities {
  tools: boolean;
  parallelTools: boolean;
  vision: boolean;
  files: boolean;
  jsonSchema: boolean;
  reasoning: boolean;
  streaming: boolean;
  embeddings?: boolean;
}

export interface ModelProvider {
  readonly id: string;
  readonly capabilities: ModelCapabilities;
  generate(request: ModelRequest): Promise<ModelResponse>;
  stream?(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
  countTokens?(request: Omit<ModelRequest, "signal">): Promise<number>;
  embed?(texts: string[], model?: string): Promise<number[][]>;
}

export interface ModelRouteCandidate {
  providerId: string;
  model: string;
  priority: number;
  weight?: number;
  maxInputTokens?: number;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  requiredCapabilities?: Partial<ModelCapabilities>;
}

export interface ModelPolicy {
  candidates: ModelRouteCandidate[];
  fallbackOn: string[];
}

export interface MemoryRecord {
  id: string;
  scope: "global" | "user" | "workspace" | "session";
  scopeId: string;
  category: "instruction" | "preference" | "fact" | "project" | "episode" | "summary" | "custom";
  key?: string;
  content: string;
  value?: JsonValue;
  tags: string[];
  importance: number;
  confidence: number;
  sensitivity: "normal" | "sensitive" | "secret";
  provenance: JsonObject;
  embedding?: number[];
  expiresAt?: string;
  supersedesId?: string;
  createdAt: string;
  updatedAt: string;
  accessedAt?: string;
}

export interface MemoryQuery {
  text: string;
  scopes: Array<{ scope: MemoryRecord["scope"]; scopeId: string }>;
  categories?: MemoryRecord["category"][];
  tags?: string[];
  limit: number;
  includeSensitive: boolean;
}

export interface MemorySearchResult {
  memory: MemoryRecord;
  score: number;
  lexicalScore: number;
  semanticScore: number;
  recencyScore: number;
}

export interface ApprovalRequestRecord {
  id: string;
  runId: string;
  sessionId: string;
  toolName: string;
  arguments: JsonObject;
  reason: string;
  risk: ToolRisk;
  status: "pending" | "approved" | "denied" | "expired";
  requestedAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  expiresAt: string;
  metadata: JsonObject;
}

export interface PermissionContext {
  runId: string;
  sessionId: string;
  agentId: string;
  userId?: string;
  workspaceId?: string;
  tool: ToolDefinition;
  arguments: JsonObject;
}

export interface PermissionDecision {
  effect: "allow" | "deny" | "ask";
  reason: string;
  ruleId?: string;
}

export interface PolicyRule {
  id: string;
  priority: number;
  effect: "allow" | "deny" | "ask";
  toolPattern?: string;
  agentPattern?: string;
  userPattern?: string;
  workspacePattern?: string;
  sideEffects?: SideEffect[];
  risks?: ToolRisk[];
  argumentConditions?: Array<{
    path: string;
    operator: "equals" | "not_equals" | "contains" | "matches" | "exists";
    value?: JsonValue;
  }>;
  reason: string;
}

export interface AgentLimits {
  maxTurns: number;
  maxToolCalls: number;
  maxParallelToolCalls: number;
  maxWallClockMs: number;
  maxInputTokens: number;
  maxOutputTokensPerTurn: number;
  maxTotalTokens: number;
  maxCostUsd: number;
  maxDelegationDepth: number;
}

export interface ContextPolicy {
  recentMessageLimit: number;
  memoryLimit: number;
  memoryTokenBudget: number;
  toolLimit: number;
  toolTokenBudget: number;
  reserveOutputTokens: number;
  compactionThreshold: number;
  preserveRecentTurns: number;
}

export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  directives: Directive[];
  modelPolicy: ModelPolicy;
  toolPatterns: string[];
  skillIds: string[];
  delegateAgentIds: string[];
  memory: {
    enabled: boolean;
    autoRetrieve: boolean;
    autoConsolidate: boolean;
    includeSensitive: boolean;
  };
  context: ContextPolicy;
  limits: AgentLimits;
  parallelToolCalls: boolean;
  outputSchema?: ToolSchema;
  metadata: JsonObject;
}

export interface ContextManifest {
  estimatedInputTokens: number;
  directiveTokens: number;
  messageTokens: number;
  memoryTokens: number;
  toolTokens: number;
  includedMessageIds: string[];
  omittedMessageIds: string[];
  includedMemoryIds: string[];
  includedToolNames: string[];
  includedSkillIds: string[];
  compacted: boolean;
  warnings: string[];
}

export interface AssembledContext {
  directives: Directive[];
  messages: Message[];
  tools: ModelToolDefinition[];
  memories: MemoryRecord[];
  manifest: ContextManifest;
}

export type RunEventType =
  | "run.created"
  | "run.started"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "run.interrupted"
  | "turn.started"
  | "turn.completed"
  | "context.assembled"
  | "context.compacted"
  | "model.route_selected"
  | "model.requested"
  | "model.text_delta"
  | "model.responded"
  | "model.failed"
  | "tool.requested"
  | "tool.started"
  | "tool.completed"
  | "tool.failed"
  | "tool.denied"
  | "approval.requested"
  | "approval.resolved"
  | "memory.retrieved"
  | "memory.created"
  | "memory.updated"
  | "memory.forgotten"
  | "skill.activated"
  | "agent.delegated"
  | "workflow.started"
  | "workflow.step_started"
  | "workflow.step_completed"
  | "workflow.completed"
  | "security.warning"
  | "scheduler.job_started"
  | "scheduler.job_completed"
  | "scheduler.job_failed";

export interface RunEvent {
  id: string;
  sequence?: number;
  runId: string;
  sessionId: string;
  type: RunEventType;
  timestamp: string;
  data: JsonObject;
}

export interface RunInput {
  sessionId?: string;
  agentId: string;
  userId?: string;
  workspaceId?: string;
  message: string;
  attachments?: Array<ImagePart | FilePart>;
  parentRunId?: string;
  rootRunId?: string;
  delegationDepth?: number;
  metadata?: JsonObject;
}

export interface RunResult {
  run: RunRecord;
  session: SessionRecord;
  message?: Message;
  text: string;
}

export interface SkillDefinition {
  id: string;
  name: string;
  description: string;
  activation: "explicit" | "auto" | "always";
  instructions: string;
  toolPatterns: string[];
  keywords: string[];
  priority: number;
  sourcePath?: string;
  metadata: JsonObject;
}

export interface McpServerConfig {
  id: string;
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  protocolVersion?: "2026-07-28" | "2025-11-25";
  toolPrefix?: string;
  enabled: boolean;
}


export type JobSchedule =
  | { type: "once"; at: string }
  | { type: "interval"; everyMs: number; startAt?: string }
  | { type: "cron"; expression: string };

export interface ScheduledAgentJob {
  id: string;
  name: string;
  agentId: string;
  message: string;
  userId?: string;
  workspaceId?: string;
  schedule: JobSchedule;
  misfirePolicy: "skip" | "fire_once" | "catch_up";
  overlapPolicy: "skip" | "allow";
  enabled: boolean;
  nextRunAt: string;
  lastRunAt?: string;
  lastRunId?: string;
  lastStatus?: "completed" | "failed" | "cancelled";
  failureCount: number;
  maxFailures: number;
  lockOwner?: string;
  lockedUntil?: string;
  metadata: JsonObject;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeConfig {
  dataDir: string;
  databasePath: string;
  workspaceRoot: string;
  api?: {
    host: string;
    port: number;
    bearerToken?: string;
    corsOrigins: string[];
    requestBodyLimitBytes: number;
    requestsPerMinute: number;
  };
  providers: Array<
    | { id: string; type: "openai-responses"; apiKeyEnv: string; baseUrl?: string; organization?: string; project?: string }
    | { id: string; type: "anthropic"; apiKeyEnv: string; baseUrl?: string; apiVersion?: string }
    | { id: string; type: "openai-compatible"; apiKeyEnv?: string; baseUrl: string }
    | { id: string; type: "mock" }
  >;
  agents: AgentDefinition[];
  policies: PolicyRule[];
  mcpServers: McpServerConfig[];
  skillDirectories: string[];
  plugins: string[];
  secrets: Record<string, string>;
  scheduler?: { enabled: boolean; pollIntervalMs: number; maxConcurrentJobs: number; leaseMs: number; misfireGraceMs?: number };
  logging: {
    level: "debug" | "info" | "warn" | "error";
    json: boolean;
    redactKeys: string[];
  };
}
