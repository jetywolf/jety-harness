#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output, stderr as errorOutput } from "node:process";
import { loadRuntimeConfig, writeDefaultConfig, listProviderPresets, isProviderPresetId, PROVIDER_PRESET_IDS } from "../config/loader.js";
import { readFile, writeFile } from "node:fs/promises";
import type { EvalSuite } from "../evals/runner.js";
import { createHarness } from "../bootstrap.js";
import { HttpApiServer } from "../server/http-server.js";
import type { ApprovalRequestRecord } from "../types.js";
import { asError } from "../util/errors.js";

interface ParsedArgs { command: string; positionals: string[]; flags: Map<string, string | boolean> }

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv; const positionals: string[] = []; const flags = new Map<string, string | boolean>();
  for (let index = 0; index < rest.length; index += 1) {
    const item = rest[index]!;
    if (!item.startsWith("--")) { positionals.push(item); continue; }
    const [rawKey, inline] = item.slice(2).split("=", 2); const next = rest[index + 1];
    if (inline !== undefined) flags.set(rawKey!, inline);
    else if (next && !next.startsWith("--")) { flags.set(rawKey!, next); index += 1; }
    else flags.set(rawKey!, true);
  }
  return { command, positionals, flags };
}
function flag(args: ParsedArgs, name: string, fallback?: string): string | undefined { const value = args.flags.get(name); return typeof value === "string" ? value : fallback; }
function bool(args: ParsedArgs, name: string): boolean { return args.flags.get(name) === true || args.flags.get(name) === "true"; }

function help(): void {
  output.write(`Jety Harness 0.1.0\n\nUsage:\n  jety init [file] [--provider ${PROVIDER_PRESET_IDS.join("|")}]\n  jety providers [--json]\n  jety run <message> [--agent general] [--config jety.config.json] [--json]\n  jety chat [--agent general] [--config jety.config.json]\n  jety serve [--config jety.config.json]\n  jety doctor [--config jety.config.json]\n  jety eval <suite.json> [--config jety.config.json] [--out report.json] [--json]\n  jety inspect run|session|events|approvals <id> [--config jety.config.json]\n\nEnvironment:\n  Provider-specific keys — run \`jety providers\`. Also JETY_API_TOKEN, SEARXNG_URL, JETY_ALLOWED_COMMANDS\n`);
}

function providersCommand(args: ParsedArgs): void {
  const presets = listProviderPresets();
  if (bool(args, "json")) {
    output.write(`${JSON.stringify(presets, null, 2)}\n`);
    return;
  }
  output.write("Supported provider presets:\n\n");
  for (const preset of presets) {
    output.write(`${preset.id.padEnd(18)} ${preset.label} (${preset.protocol})\n`);
    for (const variable of preset.env) output.write(`  ${variable.required ? "*" : " "}${variable.name.padEnd(24)} ${variable.description}\n`);
    if (preset.notes) output.write(`  note: ${preset.notes}\n`);
    output.write("\n");
  }
  output.write(`Init example: jety init jety.config.json --provider openai\nExamples: examples/providers/\nDocs: docs/PROVIDERS.md\n`);
}

async function terminalApproval(approval: ApprovalRequestRecord): Promise<{ approved: boolean; resolvedBy: string; note?: string }> {
  const rl = createInterface({ input, output });
  try {
    output.write(`\nApproval required\n  Tool: ${approval.toolName}\n  Risk: ${approval.risk}\n  Reason: ${approval.reason}\n  Arguments: ${JSON.stringify(approval.arguments, null, 2)}\n`);
    const answer = (await rl.question("Approve? [y/N] ")).trim().toLowerCase();
    return { approved: answer === "y" || answer === "yes", resolvedBy: "terminal-user" };
  } finally { rl.close(); }
}

async function withHarness<T>(args: ParsedArgs, terminal: boolean, operation: (harness: Awaited<ReturnType<typeof createHarness>>) => Promise<T>): Promise<T> {
  const { config } = await loadRuntimeConfig(flag(args, "config", "jety.config.json"));
  const harness = await createHarness(config, terminal ? { terminalApprovalPrompt: terminalApproval } : {});
  try { return await operation(harness); } finally { await harness.close(); }
}

async function runCommand(args: ParsedArgs): Promise<void> {
  const message = args.positionals.join(" ").trim(); if (!message) throw new Error("run requires a message");
  await withHarness(args, true, async (harness) => {
    const agentId = flag(args, "agent", harness.agents.list()[0]?.id ?? "general")!;
    const result = await harness.runtime.run({ agentId, message, ...(flag(args, "user") ? { userId: flag(args, "user")! } : {}), ...(flag(args, "workspace") ? { workspaceId: flag(args, "workspace")! } : {}) }, { stream: !bool(args, "no-stream") });
    output.write(bool(args, "json") ? `${JSON.stringify(result, null, 2)}\n` : `${result.text}\n\nrun=${result.run.id} session=${result.session.id} tokens=${result.run.usage.totalTokens} cost=$${result.run.cost.totalUsd.toFixed(6)}\n`);
  });
}

async function chatCommand(args: ParsedArgs): Promise<void> {
  await withHarness(args, true, async (harness) => {
    const rl = createInterface({ input, output }); let sessionId: string | undefined; let agentId = flag(args, "agent", harness.agents.list()[0]?.id ?? "general")!;
    output.write(`Jety interactive chat · agent=${agentId}\nCommands: /new, /agent <id>, /session, /exit\n\n`);
    try {
      while (true) {
        const line = (await rl.question("you> ")).trim(); if (!line) continue;
        if (line === "/exit" || line === "/quit") break;
        if (line === "/new") { sessionId = undefined; output.write("Started a new session.\n"); continue; }
        if (line === "/session") { output.write(`${sessionId ?? "(not created)"}\n`); continue; }
        if (line.startsWith("/agent ")) { const next = line.slice(7).trim(); harness.agents.require(next); agentId = next; sessionId = undefined; output.write(`agent=${agentId}\n`); continue; }
        const handle = await harness.runtime.start({ agentId, message: line, ...(sessionId ? { sessionId } : {}) }, { stream: true });
        sessionId = handle.sessionId; output.write("agent> "); let streamed = "";
        for await (const event of harness.events.subscribe(handle.runId)) {
          if ("heartbeat" in event) continue;
          if (event.type === "model.text_delta") { const delta = String(event.data.delta ?? ""); streamed += delta; output.write(delta); }
          if (["run.completed", "run.failed", "run.cancelled"].includes(event.type)) break;
        }
        const result = await handle.result;
        if (!streamed && result.text) output.write(result.text);
        output.write(`\n[run ${result.run.id}; ${result.run.usage.totalTokens} tokens; $${result.run.cost.totalUsd.toFixed(6)}]\n\n`);
      }
    } finally { rl.close(); }
  });
}

async function serveCommand(args: ParsedArgs): Promise<void> {
  const { config } = await loadRuntimeConfig(flag(args, "config", "jety.config.json"));
  const harness = await createHarness(config); const server = new HttpApiServer(harness); const address = await server.listen();
  output.write(`Jety Harness listening at ${address.url}\n`);
  const shutdown = async () => { output.write("\nShutting down...\n"); await server.close(); await harness.close(); process.exit(0); };
  process.once("SIGINT", () => void shutdown()); process.once("SIGTERM", () => void shutdown());
  await new Promise(() => undefined);
}

async function doctorCommand(args: ParsedArgs): Promise<void> {
  await withHarness(args, false, async (harness) => {
    const report = {
      node: process.version,
      workspaceRoot: harness.config.workspaceRoot,
      databasePath: harness.config.databasePath,
      providersConfigured: harness.config.providers.map((provider) => provider.id),
      providersLoaded: harness.models.list().map((provider) => ({ id: provider.id, capabilities: provider.capabilities })),
      agents: harness.agents.list().map((agent) => ({ id: agent.id, routes: agent.modelPolicy.candidates, toolsVisible: harness.tools.list(agent.toolPatterns).length })),
      tools: harness.tools.size,
      skills: harness.skills.list().length,
      mcpServers: harness.mcp.list(),
      activeRuns: harness.runtime.activeRunIds(),
    };
    output.write(`${JSON.stringify(report, null, 2)}\n`);
  });
}


async function evalCommand(args: ParsedArgs): Promise<void> {
  const filename = args.positionals[0];
  if (!filename) throw new Error("eval requires a suite JSON file");
  const suite = JSON.parse(await readFile(filename, "utf8")) as EvalSuite;
  await withHarness(args, true, async (harness) => {
    const result = await harness.evals.runSuite(suite);
    const outputFile = flag(args, "out");
    if (outputFile) await writeFile(outputFile, `${JSON.stringify(result, null, 2)}\n`);
    if (bool(args, "json")) output.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      output.write(`${result.passed ? "PASS" : "FAIL"} ${result.suiteName}: ${result.passedCount}/${result.total} passed in ${result.durationMs}ms\n`);
      for (const item of result.cases) {
        output.write(`  ${item.passed ? "✓" : "✗"} ${item.caseId} (${item.durationMs}ms)${item.runId ? ` run=${item.runId}` : ""}\n`);
        for (const check of item.assertions.filter((entry) => !entry.passed)) output.write(`      - ${check.name}: ${check.message}\n`);
      }
      if (outputFile) output.write(`Report: ${outputFile}\n`);
    }
    if (!result.passed) process.exitCode = 1;
  });
}

async function inspectCommand(args: ParsedArgs): Promise<void> {
  const [kind, identifier] = args.positionals;
  await withHarness(args, false, async (harness) => {
    let value: unknown;
    if (kind === "run" && identifier) value = await harness.store.getRun(identifier);
    else if (kind === "session" && identifier) value = { session: await harness.store.getSession(identifier), messages: await harness.store.listMessages(identifier), runs: await harness.store.listRuns(identifier) };
    else if (kind === "events" && identifier) value = await harness.store.listEvents(identifier);
    else if (kind === "approvals") value = await harness.approvals.pending(identifier);
    else throw new Error("inspect requires: run <id>, session <id>, events <run-id>, or approvals [run-id]");
    output.write(`${JSON.stringify(value ?? null, null, 2)}\n`);
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "help" || bool(args, "help")) { help(); return; }
  if (args.command === "init") {
    const provider = flag(args, "provider", "mock")!;
    if (!isProviderPresetId(provider)) throw new Error(`Unknown provider preset: ${provider}. Run jety providers`);
    await writeDefaultConfig(args.positionals[0] ?? "jety.config.json", { provider });
    output.write(`Created ${args.positionals[0] ?? "jety.config.json"} (${provider})\n`);
    return;
  }
  if (args.command === "providers") { providersCommand(args); return; }
  if (args.command === "run") return runCommand(args);
  if (args.command === "chat") return chatCommand(args);
  if (args.command === "serve") return serveCommand(args);
  if (args.command === "doctor") return doctorCommand(args);
  if (args.command === "eval") return evalCommand(args);
  if (args.command === "inspect") return inspectCommand(args);
  help(); process.exitCode = 1;
}

main().catch((error: unknown) => { errorOutput.write(`Error: ${asError(error).message}\n`); process.exitCode = 1; });
