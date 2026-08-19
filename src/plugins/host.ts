import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentDefinition, ModelProvider, SkillDefinition, ToolDefinition, ToolHandler } from "../types.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { SkillRegistry } from "../skills/registry.js";
import type { ModelRouter } from "../models/router.js";
import type { Logger } from "../util/logger.js";
import { JetyError } from "../util/errors.js";

export interface JetyPluginApi {
  readonly version: "0.1.0";
  registerTool(definition: ToolDefinition, handler: ToolHandler): () => void;
  registerAgent(agent: AgentDefinition): () => void;
  registerSkill(skill: SkillDefinition): () => void;
  registerProvider(provider: ModelProvider): () => void;
  onDispose(callback: () => void | Promise<void>): void;
  logger: Logger;
}

export interface JetyPlugin {
  name?: string;
  activate(api: JetyPluginApi): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

export class PluginHost {
  #plugins: Array<{ path: string; plugin: JetyPlugin; disposers: Array<() => void | Promise<void>> }> = [];

  constructor(
    private readonly tools: ToolRegistry,
    private readonly agents: AgentRegistry,
    private readonly skills: SkillRegistry,
    private readonly models: ModelRouter,
    private readonly logger: Logger,
  ) {}

  async load(pluginPaths: string[], baseDirectory = process.cwd()): Promise<void> {
    for (const inputPath of pluginPaths) {
      const resolved = path.isAbsolute(inputPath) ? inputPath : path.resolve(baseDirectory, inputPath);
      const imported = await import(pathToFileURL(resolved).href);
      const candidate = (imported.default ?? imported.plugin ?? imported) as Partial<JetyPlugin>;
      if (typeof candidate.activate !== "function") throw new JetyError("INVALID_PLUGIN", `Plugin does not export activate(): ${resolved}`, { status: 500 });
      const plugin = candidate as JetyPlugin;
      const disposers: Array<() => void | Promise<void>> = [];
      const api: JetyPluginApi = {
        version: "0.1.0",
        registerTool: (definition, handler) => { const dispose = this.tools.register(definition, handler); disposers.push(dispose); return dispose; },
        registerAgent: (agent) => { const dispose = this.agents.register(agent); disposers.push(dispose); return dispose; },
        registerSkill: (skill) => { const dispose = this.skills.register(skill); disposers.push(dispose); return dispose; },
        registerProvider: (provider) => { const dispose = this.models.register(provider); disposers.push(dispose); return dispose; },
        onDispose: (callback) => disposers.push(callback),
        logger: this.logger,
      };
      await plugin.activate(api);
      this.#plugins.push({ path: resolved, plugin, disposers });
      this.logger.info("Loaded plugin", { path: resolved, name: plugin.name ?? path.basename(resolved) });
    }
  }

  async close(): Promise<void> {
    for (const loaded of this.#plugins.reverse()) {
      await loaded.plugin.deactivate?.();
      for (const dispose of loaded.disposers.reverse()) await dispose();
    }
    this.#plugins = [];
  }
}
