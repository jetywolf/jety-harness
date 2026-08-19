import type { RegisteredTool, ToolDefinition, ToolHandler } from "../types.js";
import { JetyError } from "../util/errors.js";
import { matchesGlob } from "../util/text.js";

const validToolName = /^[A-Za-z0-9_.:-]{1,128}$/;

function normalizeDefinition(definition: ToolDefinition): ToolDefinition {
  if (!validToolName.test(definition.name)) throw new JetyError("INVALID_TOOL_NAME", `Invalid tool name: ${definition.name}`, { status: 400 });
  return {
    ...definition,
    tags: [...new Set(definition.tags.map((tag) => tag.toLowerCase()))],
    timeoutMs: Math.max(100, definition.timeoutMs),
    maxRetries: Math.max(0, Math.min(10, definition.maxRetries)),
    maxResultBytes: Math.max(1_024, definition.maxResultBytes),
  };
}

export class ToolRegistry {
  #tools = new Map<string, RegisteredTool>();

  register(definition: ToolDefinition, handler: ToolHandler, options: { replace?: boolean } = {}): () => void {
    const normalized = normalizeDefinition(definition);
    if (this.#tools.has(normalized.name) && !options.replace) throw new JetyError("TOOL_ALREADY_REGISTERED", `Tool is already registered: ${normalized.name}`, { status: 409 });
    this.#tools.set(normalized.name, { definition: normalized, handler });
    return () => this.#tools.delete(normalized.name);
  }

  unregister(name: string): boolean {
    return this.#tools.delete(name);
  }

  get(name: string): RegisteredTool | undefined {
    return this.#tools.get(name);
  }

  require(name: string): RegisteredTool {
    const tool = this.get(name);
    if (!tool) throw new JetyError("TOOL_NOT_FOUND", `Unknown tool: ${name}`, { status: 404 });
    return tool;
  }

  list(patterns: string[] = ["**"]): RegisteredTool[] {
    return [...this.#tools.values()]
      .filter(({ definition }) => patterns.some((pattern) => matchesGlob(definition.name, pattern)))
      .sort((a, b) => a.definition.name.localeCompare(b.definition.name));
  }

  definitions(patterns: string[] = ["**"]): ToolDefinition[] {
    return this.list(patterns).map((tool) => tool.definition);
  }

  get size(): number {
    return this.#tools.size;
  }
}
