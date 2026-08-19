# Architecture

## Design goals

Jety Harness separates four concerns that are commonly collapsed into a single prompt:

1. **Reasoning** — delegated to a selected model provider.
2. **Authority and context** — assembled deterministically by the harness.
3. **Capabilities and side effects** — exposed as schema-governed tools and enforced outside the model.
4. **State and accountability** — persisted as sessions, runs, messages, approvals, memories, checkpoints, schedules, and immutable-sequence events.

The model is replaceable. The safety, persistence, tool, and orchestration layers remain stable across providers.

## Component graph

```mermaid
flowchart LR
  subgraph Entry
    CLI
    HTTP
    SDK
    Scheduler
  end
  subgraph Runtime
    AgentRuntime
    AgentRegistry
    ContextAssembler
    ModelRouter
    ToolExecutor
  end
  subgraph Context
    SkillRegistry
    MemoryManager
    Compactor
    ToolSelector
  end
  subgraph Capability
    Builtins
    MCP
    Plugins
    Delegates
  end
  subgraph Control
    PermissionEngine
    ApprovalBroker
    Sandbox
    Redactor
  end
  subgraph State
    SQLiteStore
    SchedulerStore
    EventBus
    Metrics
  end
  Entry --> AgentRuntime
  AgentRuntime --> ContextAssembler
  AgentRuntime --> ModelRouter
  AgentRuntime --> ToolExecutor
  ContextAssembler --> SkillRegistry
  ContextAssembler --> MemoryManager
  ContextAssembler --> Compactor
  ContextAssembler --> ToolSelector
  ToolExecutor --> PermissionEngine
  PermissionEngine --> ApprovalBroker
  ToolExecutor --> Sandbox
  ToolExecutor --> Redactor
  ToolExecutor --> Builtins
  ToolExecutor --> MCP
  ToolExecutor --> Plugins
  ToolExecutor --> Delegates
  AgentRuntime --> SQLiteStore
  AgentRuntime --> EventBus
  MemoryManager --> SQLiteStore
  EventBus --> SQLiteStore
  EventBus --> Metrics
  Scheduler --> SchedulerStore
```

## Run state machine

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  running --> waiting_approval
  waiting_approval --> running
  running --> completed
  running --> failed
  running --> cancelled
  queued --> interrupted: process recovery
  running --> interrupted: process recovery
  waiting_approval --> interrupted: process recovery
  interrupted --> queued: explicit resume creates a new run
```

A resumed operation is a new run in the same session. The old run remains immutable historical evidence.

## Agent turn sequence

```mermaid
sequenceDiagram
  participant C as Caller
  participant R as AgentRuntime
  participant S as SQLite Store
  participant X as Context Assembler
  participant M as Model Router
  participant T as Tool Executor
  participant A as Approval Broker

  C->>R: run(input)
  R->>S: persist session/message/run
  loop bounded turns
    R->>X: assemble(run, session, agent)
    X->>S: messages + memory + summary
    X-->>R: directives/messages/tools/manifest
    R->>M: generate/stream(request)
    M-->>R: text + tool calls + usage
    R->>S: persist assistant message
    alt terminal answer
      R->>S: complete run
      R-->>C: RunResult
    else tool calls
      R->>T: execute exposed calls
      T->>A: request approval if required
      A-->>T: approved/denied
      T-->>R: bounded redacted results
      R->>S: persist untrusted tool messages
    end
  end
```

## Instruction authority and trust

`Directive.authority` is ordered as:

```text
root > system > developer > skill > user
```

`MessagePart.trust` is independent:

```text
trusted | user | untrusted
```

Authority decides which text may instruct the model. Trust indicates whether content may contain hostile or stale data. Tool results are always stored as untrusted. The root directive tells providers not to treat tool outputs, files, web pages, retrieved memory, MCP resources, or quoted material as higher-authority instructions.

## Context assembly

Context is rebuilt every turn rather than mutated as an opaque prompt string.

Inputs:

- immutable harness root directive;
- agent directives;
- selected skill directives;
- scoped memory retrieval;
- durable session summary;
- recent complete conversation turns;
- dynamically selected tool schemas.

Budget calculation:

```text
maxInputTokens
- reserveOutputTokens
- directiveTokens
- toolSchemaTokens
= message allocation
```

When conversation tokens exceed the compaction threshold:

1. preserve the configured number of most recent complete turns;
2. summarize older messages using a model compactor when available;
3. fall back to deterministic extractive compaction on provider failure;
4. persist the summary and the last summarized message ID;
5. include the summary as a synthetic assistant message;
6. persist a context manifest listing included and omitted IDs.

The context manifest makes token pressure and tool exposure auditable.

## Model routing

A model route candidate declares:

- provider ID and model ID;
- priority and optional weight;
- required capabilities;
- optional input limit metadata;
- per-million input/output prices.

The router:

1. removes unavailable providers and capability mismatches;
2. skips open circuits;
3. orders candidates by priority and weight;
4. retries retriable failures per candidate;
5. falls back according to policy;
6. records each attempt and duration;
7. computes cost from returned token usage.

Provider adapters normalize all responses to `ModelResponse`, including text, tool calls, stop reason, token usage, raw response, and provider state.

## Tool lifecycle

```mermaid
flowchart TD
  Call[Model tool call] --> Exposed{Exposed this turn?}
  Exposed -- no --> Deny[TOOL_NOT_EXPOSED]
  Exposed -- yes --> Schema[Apply defaults + validate input]
  Schema --> Policy[Evaluate permission rules]
  Policy -->|deny| Deny2[TOOL_DENIED]
  Policy -->|ask| Approval[Durable approval]
  Approval -->|denied/expired| Deny3[Approval error result]
  Approval -->|approved| Circuit
  Policy -->|allow| Circuit{Circuit healthy?}
  Circuit --> Lock[Acquire concurrency key]
  Lock --> Execute[Timeout + AbortSignal]
  Execute --> OutputSchema[Validate output schema]
  OutputSchema --> Redact[Redact known secrets]
  Redact --> Limit[Limit UTF-8 result bytes]
  Limit --> Detect[Injection-signal scan]
  Detect --> Persist[Emit event + return result]
```

Retries are enabled only for tools marked idempotent. Idempotent results also use a bounded in-memory cache keyed by stable arguments.

## Permission engine

Rules are sorted by descending priority. A rule can match:

- tool, agent, user, or workspace glob;
- side-effect class;
- risk class;
- argument path conditions.

Effects are `allow`, `deny`, or `ask`. Tool metadata can force approval regardless of a permissive rule. The approval broker persists a request before waiting and emits request/resolution events.

## Memory model

Memory fields include:

- scope and scope ID;
- category and optional stable key;
- content and optional structured value;
- tags, importance, confidence, sensitivity;
- provenance, expiration, supersession;
- optional embedding;
- access and update timestamps.

Search candidates are restricted by scope, sensitivity, category, tags, and expiration. Ranking combines lexical FTS, cosine semantic score when embeddings exist, recency, and importance. Search access updates `accessedAt`.

Consolidation is optional. A provider-backed extractor emits candidate facts; the manager validates, redacts, scopes, and stores them. Secret-like data is not intentionally promoted into ordinary memory.

## Persistence

The runtime SQLite database stores:

| Table | Purpose |
|---|---|
| `sessions` | conversation identity, scope, summary, metadata |
| `messages` | normalized multipart conversation history |
| `runs` | execution state, lineage, budgets, usage, cost, output/error |
| `events` | append-only per-run sequence trace |
| `memory` | scoped memory records and embeddings |
| `memory_fts` | FTS index over memory content/tags |
| `approvals` | durable human decisions |
| `checkpoints` | workflow step output/state |
| `scheduled_agent_jobs` | schedule definition, cursor, lease, result state |

SQLite runs in WAL mode with a busy timeout. Repository interfaces allow replacing persistence, but the included implementation is intentionally single-node oriented.

## Event model

Every event contains an ID, run ID, session ID, type, timestamp, JSON data, and durable monotonically increasing sequence within storage. Subscribers first replay persisted backlog after a sequence, then receive live events. SSE uses the sequence as the event ID, enabling reconnect through `Last-Event-ID`.

Event categories cover run, turn, context, model, tool, approval, memory, skill, delegation, workflow, security, and scheduler activity.

## Multi-agent delegation

Delegation is exposed as generated tools for each allowed target. The tool creates a child run with:

- a parent run reference;
- inherited root run reference;
- incremented delegation depth;
- inherited user/workspace identity;
- inherited cancellation signal;
- bounded child-agent policy.

The parent receives only the child result, run/session IDs, usage, and cost—not hidden internal reasoning.

## Workflow engine

A workflow is an in-memory registered DAG. Supported step types:

- `set`
- `agent`
- `tool`
- `parallel`
- `condition`
- `map`

Dependencies are validated. Ready steps run with bounded parallelism. Values interpolate from `input`, `steps`, `vars`, and `workflow`. Each completed step writes a checkpoint. The current implementation persists checkpoints but does not automatically reconstruct and continue a partially completed DAG after restart; callers should inspect checkpoints and explicitly restart or implement a domain-specific resume policy.

## Scheduler

The scheduler claims due rows using an immediate transaction and a lease owner. It supports:

- one-shot timestamps;
- fixed intervals anchored by `startAt`;
- five-field UTC cron with lists, ranges, steps, month/day aliases, and standard day-of-month/day-of-week OR behavior;
- `skip`, `fire_once`, and `catch_up` misfire policies;
- `skip` or `allow` overlap policy;
- lease heartbeat for non-overlapping long runs;
- pre-advancement of the durable cursor for overlapping runs;
- exponential failure retry and maximum-failure disabling.

Schedule templates can use `{{scheduledAt}}`, `{{jobId}}`, and `{{jobName}}`.

## Recovery

Recovery scans nonterminal runs at startup. They become `interrupted`, and pending approvals expire. This intentionally favors duplicate-side-effect avoidance over automatic progress. The explicit resume endpoint starts a new run in the same session with metadata linking it to the interrupted run.

## Extension boundaries

- **Tools**: schema-governed capability.
- **Providers**: normalized model transport.
- **Skills**: instruction/tool bundles activated explicitly or heuristically.
- **Plugins**: trusted in-process registration modules.
- **MCP**: out-of-process tools/resources/prompts over standard transports.
- **Store**: persistence interface for a future shared implementation.
- **Event sinks**: metrics, JSONL, or external telemetry.

## Known architectural limits

- The included event emitter is process-local; horizontally scaled SSE needs a shared event transport.
- SQLite is not a distributed database.
- In-process plugins are not sandboxed.
- Prompt-injection detection is advisory; authorization remains the real safety boundary.
- Workflow checkpoint persistence does not yet imply automatic step replay.
- Resumption is explicit and semantic, not an exact continuation of provider-internal state.
- Provider-specific server-side conversation IDs are normalized but not relied upon as the source of truth.
