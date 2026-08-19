import type { AgentDefinition } from "../types.js";
import { JetyError } from "../util/errors.js";

function validate(agent: AgentDefinition): AgentDefinition {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(agent.id)) {
    throw new JetyError("INVALID_AGENT_ID", `Invalid agent id: ${agent.id}`, { status: 400 });
  }
  if (!agent.modelPolicy.candidates.length) {
    throw new JetyError("INVALID_AGENT", `Agent ${agent.id} has no model candidates`, { status: 400 });
  }
  if (agent.limits.maxTurns < 1 || agent.limits.maxToolCalls < 0 || agent.limits.maxParallelToolCalls < 1) {
    throw new JetyError("INVALID_AGENT_LIMITS", `Agent ${agent.id} has invalid execution limits`, { status: 400 });
  }
  return structuredClone(agent);
}

export class AgentRegistry {
  #agents = new Map<string, AgentDefinition>();

  register(agent: AgentDefinition, options: { replace?: boolean } = {}): () => void {
    const normalized = validate(agent);
    if (this.#agents.has(normalized.id) && !options.replace) {
      throw new JetyError("AGENT_ALREADY_REGISTERED", `Agent already registered: ${normalized.id}`, { status: 409 });
    }
    this.#agents.set(normalized.id, normalized);
    return () => this.#agents.delete(normalized.id);
  }

  get(id: string): AgentDefinition | undefined {
    const value = this.#agents.get(id);
    return value ? structuredClone(value) : undefined;
  }

  require(id: string): AgentDefinition {
    const agent = this.get(id);
    if (!agent) throw new JetyError("AGENT_NOT_FOUND", `Agent not found: ${id}`, { status: 404 });
    return agent;
  }

  list(): AgentDefinition[] {
    return [...this.#agents.values()].map((agent) => structuredClone(agent)).sort((a, b) => a.id.localeCompare(b.id));
  }

  unregister(id: string): boolean {
    return this.#agents.delete(id);
  }

  get size(): number {
    return this.#agents.size;
  }
}
