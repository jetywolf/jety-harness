# Changelog

## 0.1.0 — 2026-08-19

Initial complete reference implementation:

- bounded general agent runtime;
- instruction authority and trust model;
- context budgeting and compaction;
- OpenAI, Anthropic, compatible, and mock providers;
- model routing, retries, fallback, circuits, usage, and cost;
- strict tool schemas, policy, durable approvals, sandboxing, and audit;
- built-in workspace, process, web, math, time, and memory tools;
- scoped hybrid memory;
- multi-agent delegation;
- MCP HTTP/stdio tools, resources, and prompts;
- DAG workflows and checkpoints;
- durable schedules with cron, lease, overlap, and misfire semantics;
- SQLite state, recovery, event streaming, metrics, CLI, and HTTP API;
- evaluation runner;
- documentation, examples, Docker, and CI;
- package-level ESM/type exports and subpath exports;
- stdout/stderr separation for machine-readable CLI commands;
- strengthened write-path symlink handling and IPv6 SSRF classification;
- loopback contract tests for OpenAI Responses, Anthropic Messages, and OpenAI-compatible streaming adapters.
