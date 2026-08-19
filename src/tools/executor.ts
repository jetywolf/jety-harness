import type {
  JsonObject,
  JsonValue,
  PermissionContext,
  ToolCall,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../types.js";
import type { ToolRegistry } from "./registry.js";
import type { PermissionEngine } from "../security/policy.js";
import type { ApprovalBroker } from "./approval.js";
import type { RunEventBus } from "../events/event-bus.js";
import { SecretRedactor, detectPromptInjection } from "../security/redaction.js";
import { applySchemaDefaults, validateSchema } from "../schema/validator.js";
import { KeyedSemaphore, exponentialBackoff, sleep, withTimeout } from "../util/async.js";
import { JetyError, asError, errorToJson } from "../util/errors.js";
import { byteLength, isJsonObject, stableStringify, toJsonValue } from "../util/json.js";
import { truncateUtf8 } from "../util/text.js";
import type { Logger } from "../util/logger.js";

interface CircuitState { failures: number; openUntil: number }

export class ToolExecutor {
  #locks = new KeyedSemaphore(1);
  #idempotencyCache = new Map<string, ToolExecutionResult>();
  #circuits = new Map<string, CircuitState>();

  constructor(
    private readonly registry: ToolRegistry,
    private readonly permissions: PermissionEngine,
    private readonly approvals: ApprovalBroker,
    private readonly events: RunEventBus,
    private readonly logger: Logger,
    private readonly options: {
      workspaceRoot: string;
      secrets: Record<string, string>;
      redactor?: SecretRedactor;
      idempotencyCacheSize?: number;
      onApprovalState?: (runId: string, waiting: boolean) => Promise<void>;
    },
  ) {}

  async execute(
    call: ToolCall,
    runContext: {
      runId: string;
      sessionId: string;
      agentId: string;
      userId?: string;
      workspaceId?: string;
      signal: AbortSignal;
      metadata?: JsonObject;
    },
  ): Promise<ToolExecutionResult> {
    const registered = this.registry.get(call.name);
    if (!registered) return this.errorResult(call, "TOOL_NOT_FOUND", `Unknown tool: ${call.name}`, 0, 0);
    const { definition, handler } = registered;
    const defaulted = applySchemaDefaults(definition.inputSchema, call.arguments) ?? {};
    const arguments_: JsonObject = isJsonObject(defaulted) ? defaulted : call.arguments;
    const validation = validateSchema(definition.inputSchema, arguments_);
    if (!validation.valid) return this.errorResult(call, "INVALID_TOOL_ARGUMENTS", validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "), 0, 0, { validationIssues: validation.issues as unknown as JsonValue });

    const permissionContext: PermissionContext = {
      runId: runContext.runId,
      sessionId: runContext.sessionId,
      agentId: runContext.agentId,
      ...(runContext.userId ? { userId: runContext.userId } : {}),
      ...(runContext.workspaceId ? { workspaceId: runContext.workspaceId } : {}),
      tool: definition,
      arguments: arguments_,
    };
    const decision = this.permissions.decide(permissionContext);
    await this.events.emit(runContext.runId, runContext.sessionId, "tool.requested", {
      callId: call.callId,
      toolName: call.name,
      arguments: this.redactor.redact(arguments_),
      permission: decision.effect,
      reason: decision.reason,
    });
    if (decision.effect === "deny") {
      await this.events.emit(runContext.runId, runContext.sessionId, "tool.denied", { callId: call.callId, toolName: call.name, reason: decision.reason });
      return this.errorResult(call, "TOOL_DENIED", decision.reason, 0, 0);
    }
    if (decision.effect === "ask") {
      await this.options.onApprovalState?.(runContext.runId, true);
      try {
        const resolution = await this.approvals.request(permissionContext, decision.reason, runContext.signal);
        if (!resolution.approved) return this.errorResult(call, "APPROVAL_DENIED", resolution.note ?? `Tool execution denied by ${resolution.resolvedBy}`, 0, 0);
      } finally {
        await this.options.onApprovalState?.(runContext.runId, false);
      }
    }

    const cacheKey = definition.idempotent ? `${definition.name}:${stableStringify(arguments_)}` : undefined;
    if (cacheKey && this.#idempotencyCache.has(cacheKey)) {
      const cached = this.#idempotencyCache.get(cacheKey)!;
      return { ...cached, callId: call.callId, metadata: { ...cached.metadata, cacheHit: true } };
    }

    const circuit = this.#circuits.get(definition.name);
    if (circuit && circuit.openUntil > Date.now()) return this.errorResult(call, "TOOL_CIRCUIT_OPEN", `Tool circuit is open until ${new Date(circuit.openUntil).toISOString()}`, 0, 0);

    const started = Date.now();
    const lockKey = definition.concurrencyKey ?? definition.name;
    return this.#locks.run(lockKey, async () => {
      let lastError: Error | undefined;
      const maxAttempts = 1 + (definition.idempotent ? definition.maxRetries : 0);
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await this.events.emit(runContext.runId, runContext.sessionId, "tool.started", { callId: call.callId, toolName: call.name, attempt });
          const output = await withTimeout(async (signal) => {
            const context: ToolExecutionContext = {
              runId: runContext.runId,
              sessionId: runContext.sessionId,
              agentId: runContext.agentId,
              ...(runContext.userId ? { userId: runContext.userId } : {}),
              ...(runContext.workspaceId ? { workspaceId: runContext.workspaceId } : {}),
              workspaceRoot: this.options.workspaceRoot,
              callId: call.callId,
              signal,
              metadata: runContext.metadata ?? {},
              getSecret: (name) => this.options.secrets[name] ?? process.env[name],
              emit: (type, data) => this.events.emit(runContext.runId, runContext.sessionId, type, data).then(() => undefined),
            };
            return handler(arguments_, context);
          }, definition.timeoutMs, runContext.signal, `tool ${definition.name}`);

          if (definition.outputSchema) {
            const outputValidation = validateSchema(definition.outputSchema, output);
            if (!outputValidation.valid) throw new JetyError("INVALID_TOOL_OUTPUT", outputValidation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "), { status: 502 });
          }
          const redacted = this.redactor.redact(output);
          const normalized = this.limitOutput(redacted, definition.maxResultBytes);
          const text = typeof normalized.output === "string" ? normalized.output : JSON.stringify(normalized.output);
          const injectionSignals = detectPromptInjection(text);
          if (injectionSignals.length) await this.events.emit(runContext.runId, runContext.sessionId, "security.warning", { callId: call.callId, toolName: call.name, kind: "prompt_injection_signal", signals: injectionSignals as unknown as JsonValue });
          const result: ToolExecutionResult = {
            callId: call.callId,
            toolName: call.name,
            output: normalized.output,
            isError: false,
            durationMs: Date.now() - started,
            attemptCount: attempt,
            truncated: normalized.truncated,
            metadata: { permissionRuleId: decision.ruleId ?? null, injectionSignals: injectionSignals as unknown as JsonValue },
          };
          this.#circuits.delete(definition.name);
          if (cacheKey) this.cache(cacheKey, result);
          await this.events.emit(runContext.runId, runContext.sessionId, "tool.completed", { callId: call.callId, toolName: call.name, durationMs: result.durationMs, attemptCount: attempt, truncated: result.truncated, outputBytes: byteLength(result.output) });
          return result;
        } catch (error) {
          lastError = asError(error);
          const retriable = error instanceof JetyError ? error.retriable : false;
          if (attempt < maxAttempts && retriable) {
            await sleep(exponentialBackoff(attempt), runContext.signal);
            continue;
          }
          const previous = this.#circuits.get(definition.name) ?? { failures: 0, openUntil: 0 };
          const failures = previous.failures + 1;
          this.#circuits.set(definition.name, { failures, openUntil: failures >= 5 ? Date.now() + 30_000 : 0 });
          const result = this.errorResult(call, error instanceof JetyError ? error.code : "TOOL_EXECUTION_FAILED", lastError.message, Date.now() - started, attempt, { error: errorToJson(error) });
          await this.events.emit(runContext.runId, runContext.sessionId, "tool.failed", { callId: call.callId, toolName: call.name, durationMs: result.durationMs, attemptCount: attempt, error: this.redactor.redact(errorToJson(error)) });
          this.logger.warn("Tool failed", { runId: runContext.runId, toolName: call.name, callId: call.callId, error: lastError.message });
          return result;
        }
      }
      return this.errorResult(call, "TOOL_EXECUTION_FAILED", lastError?.message ?? "Tool failed", Date.now() - started, maxAttempts);
    }, runContext.signal);
  }

  private get redactor(): SecretRedactor {
    return this.options.redactor ?? new SecretRedactor(Object.values(this.options.secrets));
  }

  private limitOutput(value: JsonValue, maxBytes: number): { output: JsonValue | string; truncated: boolean } {
    if (typeof value === "string") { const truncated = truncateUtf8(value, maxBytes); return { output: truncated.text, truncated: truncated.truncated }; }
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized) <= maxBytes) return { output: value, truncated: false };
    const truncated = truncateUtf8(serialized, maxBytes);
    return { output: truncated.text, truncated: true };
  }

  private errorResult(call: ToolCall, code: string, message: string, durationMs: number, attemptCount: number, metadata: JsonObject = {}): ToolExecutionResult {
    return { callId: call.callId, toolName: call.name, output: { error: { code, message } }, isError: true, errorCode: code, durationMs, attemptCount, truncated: false, metadata };
  }

  private cache(key: string, value: ToolExecutionResult): void {
    this.#idempotencyCache.set(key, value);
    const limit = this.options.idempotencyCacheSize ?? 500;
    while (this.#idempotencyCache.size > limit) this.#idempotencyCache.delete(this.#idempotencyCache.keys().next().value as string);
  }
}
