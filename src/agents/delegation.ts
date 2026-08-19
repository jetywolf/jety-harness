import type { JsonObject, JsonValue, ToolDefinition } from "../types.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { RuntimeStore } from "../persistence/store.js";
import type { AgentRuntime } from "./runtime.js";
import type { AgentRegistry } from "./registry.js";
import { JetyError } from "../util/errors.js";

const base = (definition: Pick<ToolDefinition, "name" | "description" | "inputSchema"> & Partial<ToolDefinition>): ToolDefinition => ({
  displayName: definition.name,
  tags: ["agent", "delegation"],
  risk: "medium",
  sideEffect: "none",
  readOnly: true,
  idempotent: false,
  requiresApproval: "policy",
  timeoutMs: 10 * 60_000,
  maxRetries: 0,
  maxResultBytes: 256_000,
  ...definition,
});

export function registerDelegationTools(registry: ToolRegistry, runtime: AgentRuntime, agents: AgentRegistry, store: RuntimeStore): void {
  registry.register(base({
    name: "agent.list",
    description: "List agents available for delegation and their declared roles.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    risk: "low",
    requiresApproval: "never",
    alwaysExpose: true,
  }), async (_arguments, context) => {
    const current = agents.require(context.agentId);
    return agents.list().filter((agent) => current.delegateAgentIds.includes(agent.id)).map((agent) => ({ id: agent.id, name: agent.name, description: agent.description })) as unknown as JsonValue;
  });

  registry.register(base({
    name: "agent.delegate",
    description: "Delegate a bounded task to another registered specialist agent and wait for its final result. The child receives a separate session and inherits user/workspace identity, root run id, and cancellation.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", minLength: 1 },
        task: { type: "string", minLength: 1, maxLength: 100_000 },
        context: { type: "object", additionalProperties: true, default: {} },
      },
      required: ["agentId", "task", "context"],
      additionalProperties: false,
    },
  }), async (arguments_, context) => {
    const agentId = String(arguments_.agentId ?? "");
    const task = String(arguments_.task ?? "");
    const parent = await store.getRun(context.runId);
    if (!parent) throw new JetyError("PARENT_RUN_NOT_FOUND", `Parent run not found: ${context.runId}`, { status: 404 });
    const session = await store.getSession(context.sessionId);
    if (!session) throw new JetyError("SESSION_NOT_FOUND", `Session not found: ${context.sessionId}`, { status: 404 });
    const result = await runtime.run({
      agentId,
      message: task,
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
      parentRunId: parent.id,
      rootRunId: parent.rootRunId,
      delegationDepth: parent.delegationDepth + 1,
      metadata: {
        delegatedByAgentId: context.agentId,
        delegatedByRunId: context.runId,
        ...(arguments_.context && typeof arguments_.context === "object" && !Array.isArray(arguments_.context) ? arguments_.context as JsonObject : {}),
      },
    }, { signal: context.signal, stream: false });
    return { childRunId: result.run.id, childSessionId: result.session.id, agentId, status: result.run.status, text: result.text, usage: result.run.usage, cost: result.run.cost } as unknown as JsonValue;
  });
}
