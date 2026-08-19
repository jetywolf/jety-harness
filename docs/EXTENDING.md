# Extending Jety Harness

## Register a tool

```ts
import type { ToolDefinition } from "../src/types.js";

const definition: ToolDefinition = {
  name: "tickets.get",
  description: "Read a ticket by immutable id.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", minLength: 1 }
    },
    required: ["id"],
    additionalProperties: false
  },
  outputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      status: { type: "string" }
    },
    required: ["id", "title", "status"],
    additionalProperties: false
  },
  tags: ["tickets", "read"],
  risk: "low",
  sideEffect: "network_read",
  readOnly: true,
  idempotent: true,
  requiresApproval: "policy",
  timeoutMs: 15000,
  maxRetries: 2,
  maxResultBytes: 100000,
  concurrencyKey: "tickets-api"
};

harness.tools.register(definition, async ({ id }, context) => {
  const token = context.getSecret("TICKETS_TOKEN");
  if (!token) throw new Error("TICKETS_TOKEN is missing");
  context.signal.throwIfAborted();
  return { id: String(id), title: "Example", status: "open" };
});
```

Guidelines:

- make schemas strict;
- classify side effects honestly;
- mark retries only when idempotent;
- accept and propagate `AbortSignal`;
- bound output before returning large data;
- use stable external idempotency keys for writes;
- never return secrets unless the user explicitly needs them;
- make a read/verify counterpart for write tools.

## Register a model provider

Implement `ModelProvider`:

```ts
import { randomUUID } from "node:crypto";
import type {
  ModelCapabilities,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent
} from "../src/types.js";

export class ExampleProvider implements ModelProvider {
  readonly id = "example";
  readonly capabilities: ModelCapabilities = {
    tools: true,
    parallelTools: true,
    vision: false,
    files: false,
    jsonSchema: true,
    reasoning: true,
    streaming: true,
    embeddings: false
  };

  async generate(request: ModelRequest): Promise<ModelResponse> {
    request.signal.throwIfAborted();
    const lastText = request.messages
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .at(-1) ?? "";
    const text = `Example provider received: ${lastText}`;
    const inputTokens = Math.ceil(JSON.stringify(request.messages).length / 4);
    const outputTokens = Math.ceil(text.length / 4);
    return {
      id: randomUUID(),
      provider: this.id,
      model: request.model,
      text,
      toolCalls: [],
      stopReason: "stop",
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    yield { type: "response_started", responseId: response.id };
    yield { type: "text_delta", delta: response.text };
    yield { type: "response_completed", response };
  }
}
```

Provider requirements:

- preserve tool call IDs;
- parse arguments as JSON objects;
- surface non-2xx responses with useful retry metadata;
- accumulate streaming tool arguments correctly;
- normalize cached and reasoning tokens when available;
- never log authorization headers;
- honor cancellation;
- return the provider's raw response only after secret review.

Register:

```ts
const dispose = harness.models.register(new ExampleProvider());
```

## Skills

A Markdown skill bundles instructions and tool patterns:

```markdown
---
id: incident-response
name: Incident response
activation: auto
description: Investigate and stabilize a production incident.
tools: [mcp.sentry.*, mcp.logs.*, workspace.*]
keywords: [incident, outage, error, latency]
priority: 50
---

Establish impact and timeline before proposing changes. Separate evidence from hypotheses.
Use read-only tools first. Ask approval before modifying flags or infrastructure.
```

Automatic selection uses lexical relevance and a threshold. For safety-critical workflows, use explicit skill IDs instead of relying only on heuristic activation.

## Plugins

A plugin is a trusted JS module:

```js
export default {
  name: "example-plugin",
  async activate(api) {
    api.registerTool({
      name: "example.hello",
      description: "Return a greeting.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false
      },
      tags: ["example"],
      risk: "low",
      sideEffect: "none",
      readOnly: true,
      idempotent: true,
      requiresApproval: "never",
      timeoutMs: 1000,
      maxRetries: 0,
      maxResultBytes: 10000
    }, async ({ name }) => ({ greeting: `Hello, ${String(name)}` }));
  }
};
```

The host automatically records and reverses registrations at shutdown. Use `api.onDispose` only for additional resources such as timers, sockets, or client connections.

Plugins are in-process and trusted. Use MCP for untrusted or independently deployed capabilities.

## Agents

Agents can be registered at runtime:

```ts
const dispose = harness.agents.register({
  id: "reviewer",
  name: "Reviewer",
  description: "Read-only skeptical reviewer",
  directives: [
    {
      id: "reviewer-system",
      authority: "system",
      source: "plugin",
      text: "Review evidence and identify concrete defects. Do not modify files."
    }
  ],
  modelPolicy: {
    candidates: [{ providerId: "openai", model: "model-id", priority: 0 }],
    fallbackOn: ["RATE_LIMIT", "TIMEOUT"]
  },
  toolPatterns: ["workspace.read", "workspace.search", "mcp.*"],
  skillIds: ["code-review"],
  delegateAgentIds: [],
  memory: { enabled: true, autoRetrieve: true, autoConsolidate: false, includeSensitive: false },
  context: {
    recentMessageLimit: 300,
    memoryLimit: 8,
    memoryTokenBudget: 1500,
    toolLimit: 32,
    toolTokenBudget: 6000,
    reserveOutputTokens: 6000,
    compactionThreshold: 0.8,
    preserveRecentTurns: 6
  },
  limits: {
    maxTurns: 12,
    maxToolCalls: 40,
    maxParallelToolCalls: 4,
    maxWallClockMs: 600000,
    maxInputTokens: 100000,
    maxOutputTokensPerTurn: 10000,
    maxTotalTokens: 150000,
    maxCostUsd: 20,
    maxDelegationDepth: 0
  },
  parallelToolCalls: true,
  metadata: { readOnly: true }
});
```

## Workflows

```ts
harness.workflows.register({
  id: "research-review",
  name: "Research then review",
  maxParallelism: 3,
  steps: [
    {
      id: "research",
      type: "agent",
      agentId: "researcher",
      message: "Research: {{input.question}}"
    },
    {
      id: "review",
      type: "agent",
      agentId: "reviewer",
      message: "Review this draft:\n{{steps.research.text}}",
      dependsOn: ["research"]
    }
  ]
});
```

Execute with a parent run/session context so events and delegation constraints remain meaningful.

## Event sinks

```ts
harness.events.addSink({
  async write(event) {
    await externalAuditLog.append(event);
  }
});
```

A sink must not block the run. The event bus invokes sinks asynchronously and logs sink failures.

## Replace persistence

Implement `RuntimeStore` from `src/persistence/store.ts`. A shared implementation must preserve:

- atomic session/message/run updates;
- durable per-run event sequence ordering;
- approval state transitions;
- memory filtering and search semantics;
- workflow checkpoint identity;
- safe concurrent access.

The scheduler currently uses its own SQLite store. Replace it separately for distributed scheduling.
