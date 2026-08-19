import type { JsonObject, JsonValue, RunEventType, ToolCall } from "../types.js";
import type { AgentRuntime } from "../agents/runtime.js";
import type { ToolExecutor } from "../tools/executor.js";
import type { RuntimeStore } from "../persistence/store.js";
import type { RunEventBus } from "../events/event-bus.js";
import { id } from "../util/ids.js";
import { getPath, isJsonObject, toJsonValue } from "../util/json.js";
import { mapConcurrent } from "../util/async.js";
import { JetyError } from "../util/errors.js";

export type WorkflowStep =
  | { id: string; type: "agent"; agentId: string; message: string; outputKey?: string; dependsOn?: string[] }
  | { id: string; type: "tool"; toolName: string; arguments: JsonObject; outputKey?: string; dependsOn?: string[] }
  | { id: string; type: "condition"; path: string; operator: "exists" | "equals" | "not_equals" | "truthy"; value?: JsonValue; then: WorkflowStep[]; else?: WorkflowStep[]; outputKey?: string; dependsOn?: string[] }
  | { id: string; type: "parallel"; steps: WorkflowStep[]; concurrency?: number; outputKey?: string; dependsOn?: string[] }
  | { id: string; type: "map"; itemsPath: string; itemName?: string; steps: WorkflowStep[]; concurrency?: number; outputKey?: string; dependsOn?: string[] }
  | { id: string; type: "set"; value: JsonValue; outputKey?: string; dependsOn?: string[] };

export interface WorkflowDefinition {
  id: string;
  name: string;
  description?: string;
  steps: WorkflowStep[];
  maxParallelism?: number;
  metadata?: JsonObject;
}

export interface WorkflowRunContext {
  workflowRunId?: string;
  runId: string;
  sessionId: string;
  agentId: string;
  userId?: string;
  workspaceId?: string;
  input: JsonObject;
  signal: AbortSignal;
}

export interface WorkflowResult {
  id: string;
  workflowId: string;
  status: "completed" | "failed" | "cancelled";
  state: JsonObject;
  startedAt: string;
  completedAt: string;
}

function interpolateString(template: string, state: JsonObject): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, expression: string) => {
    const value = getPath(state, expression.trim());
    return typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
  });
}

function interpolate(value: JsonValue, state: JsonObject): JsonValue {
  if (typeof value === "string") {
    const exact = /^\{\{\s*([^}]+?)\s*\}\}$/.exec(value);
    if (exact) return toJsonValue(getPath(state, exact[1]!.trim()));
    return interpolateString(value, state);
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, state));
  if (isJsonObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolate(item, state)]));
  return value;
}

function condition(step: Extract<WorkflowStep, { type: "condition" }>, state: JsonObject): boolean {
  const actual = getPath(state, step.path);
  if (step.operator === "exists") return actual !== undefined;
  if (step.operator === "truthy") return Boolean(actual);
  if (step.operator === "equals") return JSON.stringify(actual) === JSON.stringify(step.value);
  return JSON.stringify(actual) !== JSON.stringify(step.value);
}

export class WorkflowEngine {
  #workflows = new Map<string, WorkflowDefinition>();

  constructor(
    private readonly agents: AgentRuntime,
    private readonly tools: ToolExecutor,
    private readonly store: RuntimeStore,
    private readonly events: RunEventBus,
  ) {}

  register(workflow: WorkflowDefinition, options: { replace?: boolean } = {}): void {
    if (this.#workflows.has(workflow.id) && !options.replace) throw new JetyError("WORKFLOW_EXISTS", `Workflow exists: ${workflow.id}`, { status: 409 });
    this.validate(workflow);
    this.#workflows.set(workflow.id, structuredClone(workflow));
  }

  get(id: string): WorkflowDefinition | undefined { const item = this.#workflows.get(id); return item ? structuredClone(item) : undefined; }
  list(): WorkflowDefinition[] { return [...this.#workflows.values()].map((item) => structuredClone(item)); }

  async execute(workflowOrId: string | WorkflowDefinition, context: WorkflowRunContext): Promise<WorkflowResult> {
    const workflow = typeof workflowOrId === "string" ? this.get(workflowOrId) : workflowOrId;
    if (!workflow) throw new JetyError("WORKFLOW_NOT_FOUND", `Workflow not found: ${String(workflowOrId)}`, { status: 404 });
    const workflowRunId = context.workflowRunId ?? id("wfr");
    const startedAt = new Date().toISOString();
    const state: JsonObject = { input: context.input, steps: {}, vars: {}, workflow: { id: workflow.id, runId: workflowRunId } };
    await this.events.emit(context.runId, context.sessionId, "workflow.started", { workflowId: workflow.id, workflowRunId });
    try {
      await this.executeSteps(workflow.steps, workflow, { ...context, workflowRunId }, state);
      const completedAt = new Date().toISOString();
      await this.events.emit(context.runId, context.sessionId, "workflow.completed", { workflowId: workflow.id, workflowRunId, status: "completed" });
      return { id: workflowRunId, workflowId: workflow.id, status: "completed", state, startedAt, completedAt };
    } catch (error) {
      const completedAt = new Date().toISOString();
      const status = context.signal.aborted ? "cancelled" : "failed";
      await this.events.emit(context.runId, context.sessionId, "workflow.completed", { workflowId: workflow.id, workflowRunId, status, error: String(error) });
      throw error;
    }
  }

  private async executeSteps(steps: WorkflowStep[], workflow: WorkflowDefinition, context: WorkflowRunContext & { workflowRunId: string }, state: JsonObject): Promise<void> {
    const pending = new Map(steps.map((step) => [step.id, step]));
    const completed = new Set<string>();
    while (pending.size) {
      context.signal.throwIfAborted();
      const ready = [...pending.values()].filter((step) => (step.dependsOn ?? []).every((dependency) => completed.has(dependency)));
      if (!ready.length) throw new JetyError("WORKFLOW_DEADLOCK", `Workflow ${workflow.id} has unresolved or cyclic dependencies: ${[...pending.keys()].join(", ")}`, { status: 400 });
      await mapConcurrent(ready, workflow.maxParallelism ?? 4, async (step) => {
        const result = await this.executeStep(step, workflow, context, state);
        const key = step.outputKey ?? step.id;
        const stepsState = state.steps as JsonObject;
        stepsState[key] = toJsonValue(result);
        await this.store.putCheckpoint(context.workflowRunId, step.id, { status: "completed", outputKey: key, result: toJsonValue(result) });
        completed.add(step.id);
        pending.delete(step.id);
      });
    }
  }

  private async executeStep(step: WorkflowStep, workflow: WorkflowDefinition, context: WorkflowRunContext & { workflowRunId: string }, state: JsonObject): Promise<JsonValue> {
    await this.events.emit(context.runId, context.sessionId, "workflow.step_started", { workflowId: workflow.id, workflowRunId: context.workflowRunId, stepId: step.id, stepType: step.type });
    let result: JsonValue;
    switch (step.type) {
      case "set": result = interpolate(step.value, state); break;
      case "agent": {
        const child = await this.agents.run({
          agentId: step.agentId,
          message: interpolateString(step.message, state),
          ...(context.userId ? { userId: context.userId } : {}),
          ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
          parentRunId: context.runId,
          metadata: { workflowId: workflow.id, workflowRunId: context.workflowRunId, workflowStepId: step.id },
        }, { signal: context.signal, stream: false });
        result = { runId: child.run.id, sessionId: child.session.id, text: child.text, usage: child.run.usage, cost: child.run.cost } as unknown as JsonValue;
        break;
      }
      case "tool": {
        const call: ToolCall = { callId: id("wfcall"), name: step.toolName, arguments: interpolate(step.arguments, state) as JsonObject };
        const toolResult = await this.tools.execute(call, { runId: context.runId, sessionId: context.sessionId, agentId: context.agentId, ...(context.userId ? { userId: context.userId } : {}), ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}), signal: context.signal, metadata: { workflowId: workflow.id, workflowRunId: context.workflowRunId, workflowStepId: step.id } });
        result = { output: toolResult.output, isError: toolResult.isError, metadata: toolResult.metadata } as unknown as JsonValue;
        if (toolResult.isError) throw new JetyError("WORKFLOW_TOOL_FAILED", `Workflow tool step ${step.id} failed`, { status: 502, details: { result: result as JsonObject } });
        break;
      }
      case "parallel": {
        const localState = structuredClone(state);
        const parallelWorkflow: WorkflowDefinition = { ...workflow, ...(step.concurrency !== undefined ? { maxParallelism: step.concurrency } : {}) };
        await this.executeSteps(step.steps, parallelWorkflow, context, localState);
        result = localState.steps ?? {};
        break;
      }
      case "condition": {
        const branch = condition(step, state) ? step.then : step.else ?? [];
        const localState = structuredClone(state);
        await this.executeSteps(branch, workflow, context, localState);
        result = { matched: condition(step, state), steps: localState.steps } as unknown as JsonValue;
        break;
      }
      case "map": {
        const items = getPath(state, step.itemsPath);
        if (!Array.isArray(items)) throw new JetyError("WORKFLOW_MAP_INPUT", `Map path ${step.itemsPath} is not an array`, { status: 400 });
        const outputs = await mapConcurrent(items, step.concurrency ?? workflow.maxParallelism ?? 4, async (item, index) => {
          const localState = structuredClone(state);
          const vars = localState.vars as JsonObject;
          vars[step.itemName ?? "item"] = toJsonValue(item);
          vars.index = index;
          await this.executeSteps(step.steps, workflow, context, localState);
          return localState.steps;
        });
        result = outputs as unknown as JsonValue;
        break;
      }
      default: throw new JetyError("WORKFLOW_STEP_UNKNOWN", `Unknown workflow step`, { status: 400 });
    }
    await this.events.emit(context.runId, context.sessionId, "workflow.step_completed", { workflowId: workflow.id, workflowRunId: context.workflowRunId, stepId: step.id, stepType: step.type });
    return result;
  }

  private validate(workflow: WorkflowDefinition): void {
    const walk = (steps: WorkflowStep[]): void => {
      const ids = new Set<string>();
      for (const step of steps) {
        if (ids.has(step.id)) throw new JetyError("WORKFLOW_DUPLICATE_STEP", `Duplicate workflow step: ${step.id}`, { status: 400 });
        ids.add(step.id);
        if (step.type === "parallel" || step.type === "map") walk(step.steps);
        if (step.type === "condition") { walk(step.then); walk(step.else ?? []); }
      }
      for (const step of steps) for (const dependency of step.dependsOn ?? []) if (!ids.has(dependency)) throw new JetyError("WORKFLOW_DEPENDENCY", `Step ${step.id} depends on unknown step ${dependency}`, { status: 400 });
    };
    walk(workflow.steps);
  }
}
