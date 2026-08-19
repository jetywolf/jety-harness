# Architectural decisions

## ADR-001: Model-agnostic normalized protocol

Provider adapters normalize messages, tools, streaming, usage, and stop reasons. The runtime does not use provider SDK object types as its domain model.

**Consequence:** provider-specific features require explicit normalized fields or adapter metadata, but the run loop remains portable.

## ADR-002: SQLite first, interface boundary retained

SQLite provides durable local state without a service dependency. Runtime persistence is hidden behind `RuntimeStore`; scheduler persistence is separate.

**Consequence:** excellent desktop/single-node ergonomics, but horizontal scale requires replacement components.

## ADR-003: Tool authorization outside the model

The model proposes calls. The harness checks current-turn exposure, schema, policy, approval, timeout, and side-effect metadata.

**Consequence:** model text cannot directly grant itself capability.

## ADR-004: Explicit interruption rather than automatic replay

After restart, nonterminal runs become interrupted. No tool call is automatically replayed.

**Consequence:** progress may require manual resume, but duplicate real-world side effects are less likely.

## ADR-005: Retrieved content is untrusted data

Tool output, memory, files, web data, and MCP resources are never promoted into system authority.

**Consequence:** the model can still reason over them, while the harness preserves a clear trust boundary.

## ADR-006: Dynamic tool selection

Only a bounded relevant subset of registered tools is sent each turn.

**Consequence:** smaller prompts, lower tool confusion, and an enforceable exposure check. Relevance selection can omit a needed tool, so definitions can opt into always exposure and agents/skills can narrow patterns.

## ADR-007: Dependency-free runtime

The core uses Node built-ins, including SQLite.

**Consequence:** minimal supply-chain surface and easy embedding, at the cost of custom protocol clients and a newer Node requirement.

## ADR-008: Plugins trusted; MCP for isolation

In-process plugins are intentionally simple and powerful. Untrusted or independently deployed extensions belong behind MCP or another process boundary.

**Consequence:** plugin installation is a code-execution decision.

## ADR-009: Schedules advance before overlap-allowed runs

An overlap-allowed job releases its lease and advances `nextRunAt` before invoking the agent.

**Consequence:** future occurrences are not blocked by a long invocation; result updates do not rewind the schedule cursor.

## ADR-010: Evaluation uses persisted traces

Evaluations inspect the same runs and events as production execution.

**Consequence:** test failures are debuggable with exact provider/tool traces, and evaluation does not need a parallel instrumentation path.
