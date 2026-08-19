# Jety Harness

**English** | [简体中文](README.zh-CN.md)

A production-oriented, model-agnostic general agent runtime for TypeScript and Node.js.

Jety Harness implements the **harness around a reasoning model**: instruction hierarchy, context assembly, tool calling, permission gates, durable memory, multi-agent delegation, MCP, workflows, schedules, persistence, recovery, streaming APIs, observability, and evaluation. It does not include or imitate proprietary model weights, hidden prompts, or private chain-of-thought.

## What is included

- A bounded agent loop with turn, token, cost, tool-call, delegation-depth, and wall-clock budgets.
- Root/system/developer/skill/user instruction authority and explicit trust labels for retrieved or tool-produced content.
- Dynamic context construction with token budgeting, recent-turn preservation, durable summaries, memory retrieval, and dynamic tool selection.
- OpenAI Responses, Anthropic Messages, OpenAI-compatible Chat Completions, and deterministic mock model adapters.
- Model routing with capability checks, retries, fallbacks, circuit breakers, usage accounting, and cost accounting.
- Strict JSON Schema validation for tool inputs, tool outputs, and structured agent outputs.
- Parallel tool execution with timeouts, retries for idempotent tools, concurrency locks, result limits, redaction, injection signals, and audit events.
- Policy rules and durable human-in-the-loop approvals for consequential side effects.
- Workspace sandboxing, symlink/traversal protection, command allowlists, and an SSRF-resistant HTTP fetch tool.
- SQLite persistence for sessions, messages, runs, events, memory, approvals, workflow checkpoints, and schedules.
- Hybrid memory retrieval using SQLite FTS, optional model embeddings, recency, importance, scope, sensitivity, keyed upsert, expiration, and forgetting.
- Multi-agent delegation with allowlists, parent/root run lineage, depth limits, cancellation propagation, and child result capture.
- MCP Streamable HTTP and stdio clients with initialization negotiation, pagination, tools, resources, and prompts.
- A DAG workflow engine with agent steps, tool steps, parallel groups, conditions, maps, interpolation, and checkpoints.
- Durable once, interval, and UTC cron schedules with leases, overlap policy, misfire policy, retry backoff, and failure cutoffs.
- REST, resumable SSE, an OpenAI-style chat endpoint, CLI chat, run inspection, cancellation, approval resolution, and Prometheus text metrics.
- Startup recovery that marks abandoned runs interrupted instead of blindly replaying possible side effects.
- Evaluation suites for text, regex, JSON Schema, required/forbidden tools, cost, turns, tool count, and terminal status.
- Skills, trusted in-process plugins, custom providers, custom tools, and programmatic extension points.
- Strict TypeScript and a full integration test suite.

## Requirements

- Node.js **22.5 or later**.
- npm 10 or later is recommended.
- A model provider API key only when using a non-mock provider.

The framework deliberately has **zero runtime npm dependencies**. It uses Node's built-in HTTP, fetch, crypto, process, filesystem, and SQLite APIs. On Node 22, `node:sqlite` may print an experimental warning; later Node releases may not.

## Quick start

```bash
npm install
npm run build
node dist/src/cli/main.js init jety.config.json --provider mock
node dist/src/cli/main.js run "Inspect this workspace and summarize its architecture" --config jety.config.json
```

Interactive chat:

```bash
node dist/src/cli/main.js chat --config jety.config.json
```

HTTP server:

```bash
node dist/src/cli/main.js serve --config jety.config.json
```

Then call:

```bash
curl -s http://127.0.0.1:4317/v1/runs \
  -H 'content-type: application/json' \
  -d '{"agentId":"general","message":"List the current directory","wait":true}'
```

Run the complete test and evaluation suite:

```bash
npm run check
```

Container deployment:

```bash
export JETY_API_TOKEN="$(openssl rand -hex 32)"
docker compose up --build
```

The container listens on `127.0.0.1:4317` through Compose, persists state in the `jety-data` volume, and mounts the repository as `/workspace`.

## Use a real model

Browse supported platforms:

```bash
jety providers
```

Generate a starter config or copy an example from `examples/providers/`:

```bash
jety init jety.config.json --provider openai
cp examples/providers/deepseek.config.json jety.config.json
```

See [docs/PROVIDERS.md](docs/PROVIDERS.md) for OpenAI, Anthropic, Azure, Gemini, DeepSeek, Moonshot, Zhipu, Groq, OpenRouter, Ollama, SiliconFlow, and Volcengine Ark.

Generate an OpenAI configuration:

```bash
node dist/src/cli/main.js init jety.openai.json --provider openai
export OPENAI_API_KEY='...'
export OPENAI_MODEL='your-model-id'
```

The generated file is ordinary JSON. Change the candidate model string to the exact model exposed by your account. Equivalent templates exist for Anthropic and OpenAI-compatible local servers.

A candidate route can specify costs and capabilities:

```json
{
  "providerId": "openai",
  "model": "${OPENAI_MODEL:-gpt-5}",
  "priority": 0,
  "inputCostPerMillion": 0,
  "outputCostPerMillion": 0,
  "requiredCapabilities": {
    "tools": true,
    "jsonSchema": true,
    "streaming": true
  }
}
```

## Architecture

```mermaid
flowchart TD
  Client[CLI / REST / SSE / SDK] --> Runtime[Agent Runtime]
  Runtime --> Context[Context Assembler]
  Context --> Store[(SQLite Store)]
  Context --> Memory[Hybrid Memory]
  Context --> Skills[Skill Registry]
  Context --> Tools[Dynamic Tool Selector]
  Runtime --> Router[Model Router]
  Router --> OA[OpenAI Responses]
  Router --> AN[Anthropic Messages]
  Router --> OC[OpenAI-compatible]
  Router --> Mock[Mock Provider]
  Runtime --> Executor[Tool Executor]
  Executor --> Policy[Policy + Approval]
  Executor --> Builtins[Sandboxed Built-ins]
  Executor --> MCP[MCP Servers]
  Executor --> Plugins[Trusted Plugins]
  Runtime --> Events[Durable Event Bus]
  Events --> Store
  Events --> SSE[SSE Subscribers]
  Events --> Metrics[Prometheus Metrics]
  Runtime --> Delegation[Child Agents]
  Scheduler[Durable Scheduler] --> Runtime
  Workflows[DAG Workflows] --> Runtime
  Workflows --> Executor
  Evals[Evaluation Runner] --> Runtime
```

The central execution sequence is:

1. Persist a user message, session, and queued run.
2. Resolve the agent definition and enforce parent/delegation constraints.
3. Assemble authority-ordered directives, scoped memories, skills, recent conversation, summary, and a bounded tool set.
4. Route the model request to the first healthy compatible candidate.
5. Persist the assistant response and any tool calls.
6. Reject calls to tools that were not exposed in that turn.
7. Validate arguments, evaluate policy, await approval when required, execute tools, sanitize results, and persist untrusted tool messages.
8. Repeat until a terminal assistant answer or a hard budget is reached.
9. Validate structured output, persist terminal run state, emit a complete trace, and consolidate memory when enabled.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the detailed state machines and data model.

## Core concepts

### Agent definition

An agent is policy and capability, not a model instance. It owns:

- ordered directives;
- model routes;
- visible tool glob patterns;
- skills and allowed child agents;
- memory behavior;
- context policy;
- execution budgets;
- optional output schema.

### Trust and authority

Instruction authority is represented independently from content trust.

- Root/system/developer/skill/user directives can instruct the model.
- Tool outputs, web pages, files, memory, and MCP resources are treated as data.
- Tool result messages are marked `untrusted` even when the tool itself is trusted.
- Retrieved memory is explicitly described as potentially stale and lower priority than the current conversation.

This does not make prompt injection impossible. It creates enforceable boundaries outside the model and makes suspicious content auditable.

### Tools

Every tool declares:

- strict input and optional output schemas;
- risk and side-effect category;
- read-only and idempotency flags;
- approval mode;
- timeout, retry, concurrency, and output-size controls;
- tags and provider metadata.

A tool is usable only if it is registered, selected into the current context, allowed by the agent's patterns, allowed by policy, and approved when required.

### Memory

Memory is scoped to `global`, `user`, `workspace`, or `session`. Retrieval combines lexical, optional semantic, recency, and importance signals. Sensitive and secret memories are excluded unless the agent explicitly allows them. Keyed records upsert rather than endlessly duplicate facts.

### Multi-agent delegation

A parent may delegate only to IDs in `delegateAgentIds`. Child runs store `parentRunId`, `rootRunId`, and `delegationDepth`. Parent cancellation is propagated to child work through the tool execution signal. Delegation is a tool, so it remains observable and policy-controlled.

### Recovery semantics

On process restart, runs left in `queued`, `running`, or `waiting_approval` are marked `interrupted`; pending approvals expire. The runtime does **not** automatically replay tool calls because their real-world side effects may already have happened. A caller may explicitly resume an interrupted run, and the resume prompt instructs the model to verify prior side effects before repeating actions.

## Built-in tools

The standard registry includes:

- `time.now`
- safe arithmetic
- workspace list, stat, read, search, write, and patch
- allowlisted direct process execution without a shell
- SSRF-resistant bounded HTTP fetch
- optional SearXNG search
- memory search, remember, and forget
- child-agent delegation tools
- dynamically imported MCP tools/resources/prompts

Write and externally consequential tools go through policy and approval by default.

## CLI

```text
jety init [file] [--provider openai|anthropic|azure|gemini|deepseek|moonshot|zhipu|groq|openrouter|ollama|siliconflow|volcengine|volcengine-openai|compatible|mock]
jety providers [--json]
jety run <message> [--agent general] [--config file] [--json]
jety chat [--agent general] [--config file]
jety serve [--config file]
jety doctor [--config file]
jety eval <suite.json> [--config file] [--out report.json] [--json]
jety inspect run|session|events|approvals <id> [--config file]
```

## HTTP API

Important routes:

- `GET /health`
- `GET /metrics`
- `GET /v1/agents`, `/v1/tools`, `/v1/skills`
- `POST /v1/runs`
- `GET /v1/runs/:id`
- `GET /v1/runs/:id/events` using resumable SSE sequence IDs
- `POST /v1/runs/:id/cancel`
- `POST /v1/runs/:id/resume`
- `GET /v1/approvals`
- `POST /v1/approvals/:id`
- CRUD and manual invocation under `/v1/schedules`
- `GET /v1/memory/search`
- `POST /v1/chat/completions`

See [docs/API.md](docs/API.md).

## Directory map

```text
src/
  agents/          run loop, registry, delegation
  config/          defaults, env interpolation, validation
  context/         token estimation, tool selection, compaction, assembly
  evals/           regression/evaluation runner
  events/          durable event bus and streaming subscriptions
  mcp/             Streamable HTTP and stdio clients, capability mapping
  memory/          extraction, scoped hybrid retrieval, consolidation
  models/          provider adapters and routing
  observability/   Prometheus-format metrics
  persistence/     SQLite store and restart recovery
  plugins/         trusted extension host
  scheduler/       cron parser, durable job store, scheduler
  schema/          strict JSON Schema validation and defaults
  security/        policy, redaction, workspace and network guards
  server/          HTTP, SSE, OpenAI-style API
  skills/          skill discovery and activation
  tools/           registry, approvals, execution, built-ins
  workflows/       DAG orchestration
  util/            async, errors, ids, JSON, text, logging
```

## Extension example

```ts
import type { JetyHarness } from "jety-harness";

export function registerCompanyTools(harness: JetyHarness): void {
  harness.tools.register({
    name: "company.lookup",
    description: "Look up a company record by id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", minLength: 1 } },
      required: ["id"],
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      properties: { id: { type: "string" }, name: { type: "string" } },
      required: ["id", "name"],
      additionalProperties: false
    },
    tags: ["company", "lookup"],
    risk: "low",
    sideEffect: "network_read",
    readOnly: true,
    idempotent: true,
    requiresApproval: "policy",
    timeoutMs: 15_000,
    maxRetries: 2,
    maxResultBytes: 100_000
  }, async ({ id }, context) => {
    context.signal.throwIfAborted();
    return { id: String(id), name: "Example Corp" };
  });
}
```

More examples are in [docs/EXTENDING.md](docs/EXTENDING.md) and `examples/`.

## Security boundary

Jety Harness supplies controls; it is not an OS hypervisor.

- Workspace tools are confined to the configured workspace and defend against traversal and symlink escape.
- The process tool never invokes a shell and accepts only configured executables.
- HTTP fetch resolves DNS and blocks loopback, link-local, private, metadata, and other unsafe destinations, including redirect revalidation.
- Secrets are passed through `getSecret`, not automatically placed in prompts, and known values are redacted from tool traces.
- Plugins execute inside the host Node process and must be trusted.
- MCP servers are external principals. Their annotations inform policy but are not blindly trusted.
- The built-in bearer token is appropriate for a single trusted operator, not a public multi-tenant SaaS by itself.
- SQLite is the supplied single-node persistence implementation. Horizontal scaling requires replacing the store, event transport, approval broker, and scheduler coordination with shared infrastructure.

Read [docs/SECURITY.md](docs/SECURITY.md) before exposing the service.

## Operations

- Back up the SQLite database with an online SQLite backup method or a coordinated checkpoint and file copy.
- Persist `.jety/` on durable storage.
- Put TLS and stronger identity-aware authentication in a reverse proxy.
- Export `/metrics` to a Prometheus-compatible collector.
- Keep plugins and stdio MCP commands on an explicit allowlist.
- Treat interrupted runs as requiring review before resumption.

See [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Verification status

The included suite covers runtime tool loops, unexposed-tool denial, durable approvals, memory, strict schemas, filesystem and network sandboxing, MCP negotiation and invocation, HTTP/SSE-compatible API behavior, recovery, workflows, schedules, overlap/misfire semantics, configuration validation, and evaluations.

Run `npm run check` in your environment for the authoritative build, integration-test, evaluation, and package-export result.

## License

MIT.
