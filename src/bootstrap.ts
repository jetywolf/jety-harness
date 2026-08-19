import { mkdir } from "node:fs/promises";
import type { ApprovalRequestRecord, RuntimeConfig } from "./types.js";
import { SqliteRuntimeStore } from "./persistence/sqlite-store.js";
import { Logger } from "./util/logger.js";
import { RunEventBus } from "./events/event-bus.js";
import { ToolRegistry } from "./tools/registry.js";
import { SkillRegistry } from "./skills/registry.js";
import { AgentRegistry } from "./agents/registry.js";
import { ModelRouter } from "./models/router.js";
import { MockModelProvider } from "./models/mock.js";
import { OpenAIResponsesProvider } from "./models/openai-responses.js";
import { AnthropicProvider } from "./models/anthropic.js";
import { OpenAICompatibleProvider } from "./models/openai-compatible.js";
import { SecretRedactor } from "./security/redaction.js";
import { PermissionEngine } from "./security/policy.js";
import { DurableApprovalBroker, type ApprovalResolution } from "./tools/approval.js";
import { MemoryManager, ModelMemoryExtractor } from "./memory/manager.js";
import { HeuristicTokenCounter } from "./context/tokenizer.js";
import { ExtractiveCompactor, ModelConversationCompactor, type ConversationCompactor } from "./context/compactor.js";
import { ContextAssembler } from "./context/assembler.js";
import { ToolExecutor } from "./tools/executor.js";
import { registerBuiltinTools } from "./tools/builtins.js";
import { AgentRuntime } from "./agents/runtime.js";
import { registerDelegationTools } from "./agents/delegation.js";
import { McpManager } from "./mcp/manager.js";
import { PluginHost } from "./plugins/host.js";
import { WorkflowEngine } from "./workflows/engine.js";
import { MetricsCollector } from "./observability/metrics.js";
import { recoverInterruptedState } from "./persistence/recovery.js";
import { SqliteSchedulerStore } from "./scheduler/store.js";
import { RunScheduler } from "./scheduler/scheduler.js";
import { EvalRunner } from "./evals/runner.js";

export interface JetyHarness {
  config: RuntimeConfig;
  logger: Logger;
  store: SqliteRuntimeStore;
  events: RunEventBus;
  tools: ToolRegistry;
  skills: SkillRegistry;
  agents: AgentRegistry;
  models: ModelRouter;
  approvals: DurableApprovalBroker;
  memory: MemoryManager;
  executor: ToolExecutor;
  runtime: AgentRuntime;
  workflows: WorkflowEngine;
  mcp: McpManager;
  plugins: PluginHost;
  metrics: MetricsCollector;
  schedulerStore: SqliteSchedulerStore;
  scheduler: RunScheduler;
  evals: EvalRunner;
  close(): Promise<void>;
}

export async function createHarness(config: RuntimeConfig, options: {
  terminalApprovalPrompt?: (approval: ApprovalRequestRecord) => Promise<ApprovalResolution>;
  connectMcp?: boolean;
  loadPlugins?: boolean;
} = {}): Promise<JetyHarness> {
  await mkdir(config.dataDir, { recursive: true });
  const logger = new Logger(config.logging);
  const store = new SqliteRuntimeStore(config.databasePath);
  await store.initialize();
  const events = new RunEventBus(store, logger);
  const metrics = new MetricsCollector();
  events.addSink(metrics);
  await recoverInterruptedState(store, events, logger);
  const tools = new ToolRegistry();
  const skills = new SkillRegistry();
  await skills.loadDirectories(config.skillDirectories);
  const agents = new AgentRegistry();
  for (const agent of config.agents) agents.register(agent);
  const models = new ModelRouter();

  for (const provider of config.providers) {
    if (provider.type === "mock") models.register(new MockModelProvider(provider.id));
    else if (provider.type === "openai-responses") {
      const apiKey = process.env[provider.apiKeyEnv] ?? config.secrets[provider.apiKeyEnv];
      if (!apiKey) { logger.warn("Skipping provider because API key is missing", { providerId: provider.id, env: provider.apiKeyEnv }); continue; }
      models.register(new OpenAIResponsesProvider(provider.id, { apiKey, ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}), ...(provider.organization ? { organization: provider.organization } : {}), ...(provider.project ? { project: provider.project } : {}) }));
    } else if (provider.type === "anthropic") {
      const apiKey = process.env[provider.apiKeyEnv] ?? config.secrets[provider.apiKeyEnv];
      if (!apiKey) { logger.warn("Skipping provider because API key is missing", { providerId: provider.id, env: provider.apiKeyEnv }); continue; }
      models.register(new AnthropicProvider(provider.id, { apiKey, ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}), ...(provider.apiVersion ? { apiVersion: provider.apiVersion } : {}) }));
    } else {
      const apiKey = provider.apiKeyEnv ? process.env[provider.apiKeyEnv] ?? config.secrets[provider.apiKeyEnv] : undefined;
      models.register(new OpenAICompatibleProvider(provider.id, { baseUrl: provider.baseUrl, ...(apiKey ? { apiKey } : {}) }));
    }
  }

  const redactor = new SecretRedactor([...Object.values(config.secrets), ...config.providers.flatMap((provider) => "apiKeyEnv" in provider ? [process.env[provider.apiKeyEnv] ?? ""] : [])].filter(Boolean));
  const permissions = new PermissionEngine(config.policies, "ask");
  const approvals = new DurableApprovalBroker(store, events, { timeoutMs: 15 * 60_000, autoApproveReadOnly: true, ...(options.terminalApprovalPrompt ? { terminalPrompt: options.terminalApprovalPrompt } : {}) });
  const firstAgent = config.agents[0];
  const firstCandidate = firstAgent?.modelPolicy.candidates.find((candidate) => models.get(candidate.providerId));
  const memoryProvider = firstCandidate ? models.get(firstCandidate.providerId) : undefined;
  const extractor = memoryProvider && firstCandidate ? new ModelMemoryExtractor(memoryProvider, firstCandidate.model) : undefined;
  const memory = new MemoryManager(store, events, { ...(memoryProvider?.embed && firstCandidate ? { embeddingProvider: memoryProvider, embeddingModel: firstCandidate.model } : {}), ...(extractor ? { extractor } : {}), redactor });
  const counter = new HeuristicTokenCounter();
  const extractive = new ExtractiveCompactor(counter);
  let compactor: ConversationCompactor = extractive;
  if (memoryProvider && firstCandidate) compactor = new ModelConversationCompactor(memoryProvider, firstCandidate.model, extractive);
  const context = new ContextAssembler(store, memory, tools, skills, events, counter, compactor);
  const executor = new ToolExecutor(tools, permissions, approvals, events, logger, {
    workspaceRoot: config.workspaceRoot,
    secrets: config.secrets,
    redactor,
    onApprovalState: async (runId, waiting) => {
      const run = await store.getRun(runId);
      if (run && run.status !== "cancelled" && run.status !== "failed" && run.status !== "completed") await store.updateRun(runId, { status: waiting ? "waiting_approval" : "running" });
    },
  });
  registerBuiltinTools(tools, {
    workspaceRoot: config.workspaceRoot,
    memory,
    ...(process.env.SEARXNG_URL ? { searxngUrl: process.env.SEARXNG_URL } : {}),
    allowedCommands: (process.env.JETY_ALLOWED_COMMANDS ?? "git,node,npm,pnpm,npx,python,python3,pytest,tsc,cargo,rustc,go").split(",").map((item) => item.trim()).filter(Boolean),
  });
  const runtime = new AgentRuntime(agents, store, events, context, models, executor, memory, logger);
  registerDelegationTools(tools, runtime, agents, store);
  const workflows = new WorkflowEngine(runtime, executor, store, events);
  const evals = new EvalRunner(runtime, store);
  const schedulerStore = new SqliteSchedulerStore(config.databasePath);
  await schedulerStore.initialize();
  const schedulerConfig = config.scheduler ?? { enabled: false, pollIntervalMs: 1_000, maxConcurrentJobs: 4, leaseMs: 60 * 60_000 };
  const scheduler = new RunScheduler(schedulerStore, runtime, agents, events, logger, schedulerConfig);
  if (schedulerConfig.enabled) scheduler.start();
  const mcp = new McpManager(tools, logger);
  if (options.connectMcp !== false) await mcp.connect(config.mcpServers);
  const plugins = new PluginHost(tools, agents, skills, models, logger);
  if (options.loadPlugins !== false) await plugins.load(config.plugins);

  return {
    config, logger, store, events, tools, skills, agents, models, approvals, memory, executor, runtime, workflows, mcp, plugins, metrics, schedulerStore, scheduler, evals,
    async close() { await scheduler.close(); await plugins.close(); await mcp.close(); await schedulerStore.close(); await store.close(); },
  };
}
