import type { RegisteredTool } from "../types.js";
import { lexicalScore, matchesGlob } from "../util/text.js";
import type { TokenCounter } from "./tokenizer.js";

export class ToolSelector {
  constructor(private readonly tokenCounter: TokenCounter) {}

  select(
    query: string,
    allTools: RegisteredTool[],
    options: { patterns: string[]; additionalPatterns?: string[]; limit: number; tokenBudget: number },
  ): RegisteredTool[] {
    const patterns = [...options.patterns, ...(options.additionalPatterns ?? [])];
    const eligible = allTools.filter(({ definition }) => patterns.some((pattern) => matchesGlob(definition.name, pattern)));
    const scored = eligible.map((tool) => ({
      tool,
      score: tool.definition.alwaysExpose ? Number.POSITIVE_INFINITY : lexicalScore(query, `${tool.definition.name} ${tool.definition.displayName ?? ""} ${tool.definition.description} ${tool.definition.tags.join(" ")}`),
    })).sort((a, b) => b.score - a.score || a.tool.definition.name.localeCompare(b.tool.definition.name));
    const selected: RegisteredTool[] = [];
    let tokens = 0;
    for (const item of scored) {
      if (selected.length >= options.limit) break;
      if (item.score <= 0 && !item.tool.definition.alwaysExpose && selected.length >= Math.min(4, options.limit)) continue;
      const modelTool = { name: item.tool.definition.name, description: item.tool.definition.description, inputSchema: item.tool.definition.inputSchema, strict: true };
      const cost = this.tokenCounter.countTool(modelTool);
      if (tokens + cost > options.tokenBudget && !item.tool.definition.alwaysExpose) continue;
      selected.push(item.tool);
      tokens += cost;
    }
    return selected;
  }
}
