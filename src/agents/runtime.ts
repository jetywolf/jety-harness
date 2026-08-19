import type {
  AgentDefinition,
  CostUsage,
  JsonObject,
  JsonValue,
  Message,
  ModelRequest,
  RunInput,
  RunRecord,
  RunResult,
  SessionRecord,
  TokenUsage,
  ToolExecutionResult,
} from "../types.js";
import type { RuntimeStore } from "../persistence/store.js";
import type { RunEventBus } from "../events/event-bus.js";
import type { ContextAssembler } from "../context/assembler.js";
import type { ModelRouter } from "../models/router.js";
import type { ToolExecutor } from "../tools/executor.js";
import type { MemoryManager } from "../memory/manager.js";
import type { Logger } from "../util/logger.js";
import { AgentRegistry } from "./registry.js";
import { combineSignals, mapConcurrent } from "../util/async.js";
import { JetyError, asError, errorToJson } from "../util/errors.js";
import { id } from "../util/ids.js";
import { isJsonObject, toJsonValue } from "../util/json.js";
import { validateSchema } from "../schema/validator.js";

const zeroUsage = (): TokenUsage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
const zeroCost = (): CostUsage => ({ inputUsd: 0, outputUsd: 0, totalUsd: 0 });

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const cached = (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0);
  const reasoning = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  };
}

function addCost(a: CostUsage, b: CostUsage): CostUsage {
  return { inputUsd: a.inputUsd + b.inputUsd, outputUsd: a.outputUsd + b.outputUsd, totalUsd: a.totalUsd + b.totalUsd };
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError"
    || error instanceof Error && (error.name === "AbortError" || /aborted|cancelled/i.test(error.message));
}

function textFromMessage(message: Message): string {
  return message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

export interface AgentRunOptions {
  signal?: AbortSignal;
  stream?: boolean;
  explicitSkillIds?: string[];
}

export class AgentRuntime {
  #controllers = new Map<string, AbortController>();
  #active = new Map<string, Promise<RunResult>>();

  constructor(
    readonly agents: AgentRegistry,
    private readonly store: RuntimeStore,
    private readonly events: RunEventBus,
    private readonly context: ContextAssembler,
    private readonly models: ModelRouter,
    private readonly tools: ToolExecutor,
    private readonly memory: MemoryManager,
    private readonly logger: Logger,
  ) {}

  async run(input: RunInput, options: AgentRunOptions = {}): Promise<RunResult> {
    const prepared = await this.prepare(input);
    const controller = new AbortController();
    this.#controllers.set(prepared.run.id, controller);
    const signal = combineSignals(controller.signal, options.signal);
    const promise = this.execute(prepared, { ...options, signal });
    this.#active.set(prepared.run.id, promise);
    try {
      return await promise;
    } finally {
      this.#controllers.delete(prepared.run.id);
      this.#active.delete(prepared.run.id);
    }
  }

  start(input: RunInput, options: AgentRunOptions = {}): Promise<{ runId: string; sessionId: string; result: Promise<RunResult> }> {
    const deferred = this.prepare(input).then((prepared) => {
      const controller = new AbortController();
      this.#controllers.set(prepared.run.id, controller);
      const signal = combineSignals(controller.signal, options.signal);
      const result = this.execute(prepared, { ...options, signal }).finally(() => {
        this.#controllers.delete(prepared.run.id);
        this.#active.delete(prepared.run.id);
      });
      this.#active.set(prepared.run.id, result);
      return { runId: prepared.run.id, sessionId: prepared.session.id, result };
    });
    return deferred;
  }


  async resume(runId: string, instruction = "Continue the interrupted task from the persisted conversation and verify prior side effects before repeating anything.", options: AgentRunOptions = {}): Promise<RunResult> {
    const previous = await this.store.getRun(runId);
    if (!previous) throw new JetyError("RUN_NOT_FOUND", `Run not found: ${runId}`, { status: 404 });
    if (!["interrupted", "failed", "cancelled"].includes(previous.status)) throw new JetyError("RUN_NOT_RESUMABLE", `Run ${runId} is ${previous.status}`, { status: 409 });
    const session = await this.store.getSession(previous.sessionId);
    if (!session) throw new JetyError("SESSION_NOT_FOUND", `Session not found: ${previous.sessionId}`, { status: 404 });
    return this.run({
      sessionId: session.id,
      agentId: previous.agentId,
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
      message: instruction,
      metadata: { resumedFromRunId: runId, previousStatus: previous.status },
    }, options);
  }

  cancel(runId: string, reason = "Cancelled by user"): boolean {
    const controller = this.#controllers.get(runId);
    if (!controller) return false;
    controller.abort(new DOMException(reason, "AbortError"));
    return true;
  }

  activeRunIds(): string[] {
    return [...this.#active.keys()];
  }

  async wait(runId: string): Promise<RunResult | undefined> {
    return this.#active.get(runId);
  }

  private async prepare(input: RunInput): Promise<{ agent: AgentDefinition; session: SessionRecord; run: RunRecord; userMessage: Message }> {
    const agent = this.agents.require(input.agentId);
    let parent: RunRecord | undefined;
    if (input.parentRunId) {
      parent = await this.store.getRun(input.parentRunId);
      if (!parent) throw new JetyError("PARENT_RUN_NOT_FOUND", `Parent run not found: ${input.parentRunId}`, { status: 404 });
      const parentAgent = this.agents.require(parent.agentId);
      if (!parentAgent.delegateAgentIds.includes(agent.id)) {
        throw new JetyError("DELEGATION_DENIED", `Agent ${parentAgent.id} may not delegate to ${agent.id}`, { status: 403 });
      }
      const depth = input.delegationDepth ?? parent.delegationDepth + 1;
      if (depth > parentAgent.limits.maxDelegationDepth) {
        throw new JetyError("DELEGATION_DEPTH_EXCEEDED", `Delegation depth ${depth} exceeds ${parentAgent.limits.maxDelegationDepth}`, { status: 400 });
      }
    }

    const now = new Date().toISOString();
    let session: SessionRecord | undefined;
    if (input.sessionId) {
      session = await this.store.getSession(input.sessionId);
      if (!session) throw new JetyError("SESSION_NOT_FOUND", `Session not found: ${input.sessionId}`, { status: 404 });
    } else {
      session = {
        id: id("ses"),
        agentId: agent.id,
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        title: input.message.trim().slice(0, 100) || "Agent session",
        metadata: input.metadata ?? {},
        createdAt: now,
        updatedAt: now,
      };
      await this.store.createSession(session);
    }

    const userMessage: Message = {
      id: id("msg"),
      sessionId: session.id,
      role: "user",
      parts: [
        { type: "text", text: input.message, trust: "user" },
        ...(input.attachments ?? []),
      ],
      createdAt: now,
      metadata: { runInitiator: true, ...(input.metadata ?? {}) },
    };
    await this.store.appendMessage(userMessage);

    const runId = id("run");
    const rootRunId = input.rootRunId ?? parent?.rootRunId ?? runId;
    const run: RunRecord = {
      id: runId,
      sessionId: session.id,
      agentId: agent.id,
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      rootRunId,
      delegationDepth: input.delegationDepth ?? (parent ? parent.delegationDepth + 1 : 0),
      status: "queued",
      input: {
        message: input.message,
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        attachmentCount: input.attachments?.length ?? 0,
      },
      usage: zeroUsage(),
      cost: zeroCost(),
      turnCount: 0,
      toolCallCount: 0,
      createdAt: now,
      updatedAt: now,
      metadata: input.metadata ?? {},
    };
    await this.store.createRun(run);
    await this.events.emit(run.id, session.id, "run.created", { agentId: agent.id, rootRunId, parentRunId: input.parentRunId ?? null, delegationDepth: run.delegationDepth });
    if (parent) await this.events.emit(parent.id, parent.sessionId, "agent.delegated", { childRunId: run.id, childSessionId: session.id, agentId: agent.id, task: input.message });
    return { agent, session, run, userMessage };
  }

  private async execute(
    prepared: { agent: AgentDefinition; session: SessionRecord; run: RunRecord; userMessage: Message },
    options: AgentRunOptions & { signal: AbortSignal },
  ): Promise<RunResult> {
    const { agent, session, userMessage } = prepared;
    let run = prepared.run;
    const started = Date.now();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException("Agent wall-clock limit exceeded", "AbortError")), agent.limits.maxWallClockMs);
    const signal = combineSignals(options.signal, deadline.signal);
    let finalMessage: Message | undefined;
    let finalText = "";

    try {
      const startedAt = new Date().toISOString();
      run = { ...run, status: "running", startedAt, updatedAt: startedAt };
      await this.store.updateRun(run.id, run);
      await this.events.emit(run.id, session.id, "run.started", { agentId: agent.id });

      for (let turn = 1; turn <= agent.limits.maxTurns; turn += 1) {
        signal.throwIfAborted();
        if (Date.now() - started >= agent.limits.maxWallClockMs) throw new JetyError("WALL_CLOCK_LIMIT", "Agent exceeded wall-clock limit", { status: 408 });
        if (run.usage.totalTokens >= agent.limits.maxTotalTokens) throw new JetyError("TOKEN_BUDGET_EXCEEDED", "Agent exceeded total token budget", { status: 429 });
        if (run.cost.totalUsd >= agent.limits.maxCostUsd) throw new JetyError("COST_BUDGET_EXCEEDED", "Agent exceeded cost budget", { status: 429 });

        await this.events.emit(run.id, session.id, "turn.started", { turn });
        const assembled = await this.context.assemble({
          run,
          session,
          agent,
          query: turn === 1 ? textFromMessage(userMessage) : finalText || textFromMessage(userMessage),
          ...(options.explicitSkillIds ? { explicitSkillIds: options.explicitSkillIds } : {}),
          signal,
        });
        const remainingTokens = Math.max(1, agent.limits.maxTotalTokens - run.usage.totalTokens);
        const maxOutputTokens = Math.min(agent.limits.maxOutputTokensPerTurn, remainingTokens);
        const request: Omit<ModelRequest, "model"> = {
          runId: run.id,
          sessionId: session.id,
          directives: assembled.directives,
          messages: assembled.messages,
          tools: assembled.tools,
          toolChoice: "auto",
          maxOutputTokens,
          parallelToolCalls: agent.parallelToolCalls,
          ...(agent.outputSchema ? { responseSchema: agent.outputSchema } : {}),
          metadata: { agentId: agent.id, turn, contextManifest: assembled.manifest as unknown as JsonValue },
          signal,
        };
        await this.events.emit(run.id, session.id, "model.requested", { turn, toolCount: request.tools.length, estimatedInputTokens: assembled.manifest.estimatedInputTokens });
        const routed = await this.models.execute(request, agent.modelPolicy, {
          stream: options.stream ?? true,
          onCandidate: async (candidate) => { await this.events.emit(run.id, session.id, "model.route_selected", { providerId: candidate.providerId, model: candidate.model, turn }); },
          onStreamEvent: async (event, candidate) => {
            if (event.type === "text_delta") await this.events.emit(run.id, session.id, "model.text_delta", { delta: event.delta, providerId: candidate.providerId, model: candidate.model, turn });
          },
        });
        const response = routed.response;
        run = {
          ...run,
          usage: addUsage(run.usage, response.usage),
          cost: addCost(run.cost, routed.cost),
          turnCount: turn,
          updatedAt: new Date().toISOString(),
          metadata: { ...run.metadata, lastProviderId: routed.candidate.providerId, lastModel: routed.candidate.model, routeAttempts: routed.attempts as unknown as JsonValue },
        };
        await this.store.updateRun(run.id, run);
        await this.events.emit(run.id, session.id, "model.responded", {
          turn,
          responseId: response.id,
          providerId: response.provider,
          model: response.model,
          stopReason: response.stopReason,
          toolCallCount: response.toolCalls.length,
          usage: response.usage as unknown as JsonValue,
          cost: routed.cost as unknown as JsonValue,
        });

        const assistantParts: Message["parts"] = [];
        if (response.text) assistantParts.push({ type: "text", text: response.text, trust: "trusted" });
        for (const call of response.toolCalls) assistantParts.push({ type: "tool_call", callId: call.callId, name: call.name, arguments: call.arguments });
        const assistantMessage: Message = {
          id: id("msg"),
          sessionId: session.id,
          role: "assistant",
          parts: assistantParts.length ? assistantParts : [{ type: "text", text: "", trust: "trusted" }],
          createdAt: new Date().toISOString(),
          metadata: { runId: run.id, turn, providerId: routed.candidate.providerId, model: routed.candidate.model, responseId: response.id, stopReason: response.stopReason },
        };
        await this.store.appendMessage(assistantMessage);
        finalMessage = assistantMessage;
        finalText = response.text;

        if (response.toolCalls.length === 0) {
          if (agent.outputSchema) {
            let parsed: unknown;
            try { parsed = JSON.parse(response.text); } catch { throw new JetyError("INVALID_STRUCTURED_OUTPUT", "Model output is not valid JSON", { status: 502 }); }
            const validation = validateSchema(agent.outputSchema, parsed);
            if (!validation.valid) throw new JetyError("INVALID_STRUCTURED_OUTPUT", validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "), { status: 502 });
          }
          await this.events.emit(run.id, session.id, "turn.completed", { turn, terminal: true, stopReason: response.stopReason });
          break;
        }

        if (run.toolCallCount + response.toolCalls.length > agent.limits.maxToolCalls) {
          throw new JetyError("TOOL_CALL_BUDGET_EXCEEDED", `Tool calls would exceed limit ${agent.limits.maxToolCalls}`, { status: 429 });
        }
        const exposed = new Set(assembled.tools.map((tool) => tool.name));
        const calls = response.toolCalls.map((call) => exposed.has(call.name)
          ? call
          : ({ ...call, name: `__denied_unexposed__:${call.name}` }));
        const toolResults = await mapConcurrent<typeof calls[number], ToolExecutionResult>(calls, agent.limits.maxParallelToolCalls, (call) => {
          if (call.name.startsWith("__denied_unexposed__:")) {
            const original = call.name.slice("__denied_unexposed__:".length);
            return Promise.resolve<ToolExecutionResult>({
              callId: call.callId,
              toolName: original,
              output: { error: { code: "TOOL_NOT_EXPOSED", message: `Tool was not exposed in this turn: ${original}` } },
              isError: true,
              errorCode: "TOOL_NOT_EXPOSED",
              durationMs: 0,
              attemptCount: 0,
              truncated: false,
              metadata: {},
            });
          }
          return this.tools.execute(call, {
            runId: run.id,
            sessionId: session.id,
            agentId: agent.id,
            ...(session.userId ? { userId: session.userId } : {}),
            ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
            signal,
            metadata: { turn, parentRunId: run.parentRunId ?? null, rootRunId: run.rootRunId },
          });
        });
        run = { ...run, toolCallCount: run.toolCallCount + toolResults.length, updatedAt: new Date().toISOString() };
        await this.store.updateRun(run.id, run);
        for (const result of toolResults) {
          const message: Message = {
            id: id("msg"),
            sessionId: session.id,
            role: "tool",
            name: result.toolName,
            parts: [{
              type: "tool_result",
              callId: result.callId,
              name: result.toolName,
              output: result.output,
              isError: result.isError,
              trust: "untrusted",
              metadata: { durationMs: result.durationMs, attemptCount: result.attemptCount, truncated: result.truncated, errorCode: result.errorCode ?? null },
            }],
            createdAt: new Date().toISOString(),
            metadata: { runId: run.id, turn },
          };
          await this.store.appendMessage(message);
        }
        await this.events.emit(run.id, session.id, "turn.completed", { turn, terminal: false, toolCallCount: toolResults.length });
      }

      if (!finalMessage || finalMessage.parts.some((part) => part.type === "tool_call")) {
        if (run.turnCount >= agent.limits.maxTurns) throw new JetyError("TURN_LIMIT_EXCEEDED", `Agent reached turn limit ${agent.limits.maxTurns} before producing a terminal answer`, { status: 429 });
      }
      const completedAt = new Date().toISOString();
      const output: JsonValue = agent.outputSchema
        ? (JSON.parse(finalText) as JsonValue)
        : { text: finalText, messageId: finalMessage?.id ?? null };
      run = { ...run, status: "completed", output, completedAt, updatedAt: completedAt };
      await this.store.updateRun(run.id, run);
      await this.events.emit(run.id, session.id, "run.completed", { messageId: finalMessage?.id ?? null, usage: run.usage as unknown as JsonValue, cost: run.cost as unknown as JsonValue, durationMs: Date.now() - started });

      if (agent.memory.enabled && agent.memory.autoConsolidate && finalMessage) {
        this.memory.consolidate([userMessage, finalMessage], {
          runId: run.id,
          sessionId: session.id,
          ...(session.userId ? { userId: session.userId } : {}),
          ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
          signal,
        }).catch((error: unknown) => this.logger.warn("Memory consolidation failed", { runId: run.id, error: asError(error).message }));
      }
      return { run, session: (await this.store.getSession(session.id)) ?? session, ...(finalMessage ? { message: finalMessage } : {}), text: finalText };
    } catch (error) {
      const cancelled = signal.aborted || isAbort(error);
      const completedAt = new Date().toISOString();
      const status = cancelled ? "cancelled" : "failed";
      const normalized = asError(error);
      run = { ...run, status, error: errorToJson(error), completedAt, updatedAt: completedAt };
      await this.store.updateRun(run.id, run);
      await this.events.emit(run.id, session.id, cancelled ? "run.cancelled" : "run.failed", { error: errorToJson(error), durationMs: Date.now() - started });
      this.logger.error("Agent run failed", { runId: run.id, agentId: agent.id, status, error: normalized.message });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
