import type { JsonObject, JsonValue, McpServerConfig, ToolDefinition, ToolRisk, SideEffect } from "../types.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { Logger } from "../util/logger.js";
import { createMcpClient, type McpClient } from "./client.js";
import { toJsonValue } from "../util/json.js";

function sanitize(value: string): string { return value.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 100); }
function riskFromAnnotations(annotations: JsonObject | undefined): { risk: ToolRisk; sideEffect: SideEffect; readOnly: boolean; idempotent: boolean } {
  const readOnly = annotations?.readOnlyHint === true;
  const destructive = annotations?.destructiveHint === true;
  const idempotent = annotations?.idempotentHint === true;
  const openWorld = annotations?.openWorldHint === true;
  return {
    risk: destructive ? "high" : openWorld ? "medium" : readOnly ? "low" : "medium",
    sideEffect: destructive ? "external_irreversible" : openWorld ? "network_write" : readOnly ? "network_read" : "network_write",
    readOnly,
    idempotent,
  };
}

export class McpManager {
  #clients = new Map<string, McpClient>();
  #unregister: Array<() => void> = [];

  constructor(private readonly registry: ToolRegistry, private readonly logger: Logger) {}

  async connect(configs: McpServerConfig[], signal?: AbortSignal): Promise<void> {
    for (const config of configs.filter((item) => item.enabled)) {
      const client = createMcpClient(config);
      try {
        await client.connect(signal);
        this.#clients.set(config.id, client);
        await this.registerClient(config, client, signal);
        this.logger.info("Connected MCP server", { serverId: config.id, transport: config.transport });
      } catch (error) {
        await client.close().catch(() => undefined);
        this.logger.warn("Failed to connect MCP server", { serverId: config.id, error: String(error) });
      }
    }
  }

  get(id: string): McpClient | undefined { return this.#clients.get(id); }
  list(): string[] { return [...this.#clients.keys()].sort(); }

  async close(): Promise<void> {
    for (const unregister of this.#unregister.splice(0)) unregister();
    await Promise.allSettled([...this.#clients.values()].map((client) => client.close()));
    this.#clients.clear();
  }

  private async registerClient(config: McpServerConfig, client: McpClient, signal?: AbortSignal): Promise<void> {
    const prefix = sanitize(config.toolPrefix ?? `mcp.${config.id}`);
    for (const tool of await client.listTools(signal)) {
      const traits = riskFromAnnotations(tool.annotations);
      const definition: ToolDefinition = {
        name: `${prefix}.${sanitize(tool.name)}`,
        displayName: tool.title ?? tool.name,
        description: `[MCP ${config.id}] ${tool.description ?? tool.name}`,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        tags: ["mcp", config.id, ...tool.name.split(/[._:-]/)],
        ...traits,
        requiresApproval: traits.readOnly ? "policy" : "always",
        timeoutMs: 120_000,
        maxRetries: traits.idempotent ? 1 : 0,
        maxResultBytes: 512_000,
        concurrencyKey: `mcp:${config.id}`,
        provider: `mcp:${config.id}`,
        metadata: { remoteName: tool.name, serverId: config.id, annotations: tool.annotations ?? {} },
      };
      this.#unregister.push(this.registry.register(definition, (arguments_, context) => client.callTool(tool.name, arguments_, context.signal)));
    }

    const utilityDefinitions: Array<[ToolDefinition, (arguments_: JsonObject, signal: AbortSignal) => Promise<JsonValue>]> = [
      [{
        name: `${prefix}.resources.list`, description: `[MCP ${config.id}] List resources exposed by the server.`, inputSchema: { type: "object", properties: {}, additionalProperties: false }, tags: ["mcp", "resources", config.id], risk: "low", sideEffect: "network_read", readOnly: true, idempotent: true, requiresApproval: "policy", timeoutMs: 60_000, maxRetries: 1, maxResultBytes: 256_000, provider: `mcp:${config.id}`,
      }, (_arguments, innerSignal) => client.listResources(innerSignal) as unknown as Promise<JsonValue>],
      [{
        name: `${prefix}.resources.read`, description: `[MCP ${config.id}] Read a resource by URI.`, inputSchema: { type: "object", properties: { uri: { type: "string", minLength: 1 } }, required: ["uri"], additionalProperties: false }, tags: ["mcp", "resources", config.id], risk: "low", sideEffect: "network_read", readOnly: true, idempotent: true, requiresApproval: "policy", timeoutMs: 60_000, maxRetries: 1, maxResultBytes: 1_000_000, provider: `mcp:${config.id}`,
      }, (arguments_, innerSignal) => client.readResource(String(arguments_.uri), innerSignal)],
      [{
        name: `${prefix}.prompts.list`, description: `[MCP ${config.id}] List prompt templates exposed by the server.`, inputSchema: { type: "object", properties: {}, additionalProperties: false }, tags: ["mcp", "prompts", config.id], risk: "low", sideEffect: "network_read", readOnly: true, idempotent: true, requiresApproval: "policy", timeoutMs: 60_000, maxRetries: 1, maxResultBytes: 256_000, provider: `mcp:${config.id}`,
      }, (_arguments, innerSignal) => client.listPrompts(innerSignal) as unknown as Promise<JsonValue>],
      [{
        name: `${prefix}.prompts.get`, description: `[MCP ${config.id}] Render a prompt template.`, inputSchema: { type: "object", properties: { name: { type: "string", minLength: 1 }, arguments: { type: "object", additionalProperties: true, default: {} } }, required: ["name", "arguments"], additionalProperties: false }, tags: ["mcp", "prompts", config.id], risk: "low", sideEffect: "network_read", readOnly: true, idempotent: true, requiresApproval: "policy", timeoutMs: 60_000, maxRetries: 1, maxResultBytes: 256_000, provider: `mcp:${config.id}`,
      }, (arguments_, innerSignal) => client.getPrompt(String(arguments_.name), arguments_.arguments && typeof arguments_.arguments === "object" && !Array.isArray(arguments_.arguments) ? arguments_.arguments as JsonObject : {}, innerSignal)],
    ];
    for (const [definition, handler] of utilityDefinitions) {
      this.#unregister.push(this.registry.register(definition, (arguments_, context) => handler(arguments_, context.signal).then(toJsonValue)));
    }
  }
}
