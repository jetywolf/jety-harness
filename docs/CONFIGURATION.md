# Configuration reference

Configuration is JSON and supports `${NAME}` or `${NAME:-fallback}` interpolation in every string. A `.env` file beside the configuration is loaded first, then process environment variables override it.

Relative paths are resolved from the configuration file's directory.

## Top-level fields

| Field | Type | Purpose |
|---|---|---|
| `dataDir` | string | Runtime data directory. |
| `databasePath` | string | SQLite database file. |
| `workspaceRoot` | string | Filesystem boundary for workspace tools. |
| `api` | object, optional | HTTP server settings. |
| `providers` | array | Model transports. |
| `agents` | array | Agent definitions. |
| `policies` | array | Tool permission rules. |
| `mcpServers` | array | MCP connections. |
| `skillDirectories` | string[] | Recursive skill search roots. |
| `plugins` | string[] | Trusted JS module paths. |
| `secrets` | object | Named values available only through tool context. |
| `scheduler` | object, optional | Durable scheduler worker settings. |
| `logging` | object | Log level, JSON mode, sensitive keys. |

## API

```json
{
  "api": {
    "host": "127.0.0.1",
    "port": 4317,
    "bearerToken": "${JETY_API_TOKEN}",
    "corsOrigins": ["http://localhost:5173"],
    "requestBodyLimitBytes": 10000000,
    "requestsPerMinute": 120
  }
}
```

- Omit `bearerToken` only for local trusted development.
- Port `0` asks the operating system for an ephemeral port.
- `corsOrigins: ["*"]` is convenient for development but unsuitable for credentialed browser deployments.

## Providers

### OpenAI Responses

```json
{
  "id": "openai",
  "type": "openai-responses",
  "apiKeyEnv": "OPENAI_API_KEY",
  "baseUrl": "https://api.openai.com/v1",
  "organization": "optional",
  "project": "optional"
}
```

`baseUrl`, `organization`, and `project` are optional.

### Anthropic Messages

```json
{
  "id": "anthropic",
  "type": "anthropic",
  "apiKeyEnv": "ANTHROPIC_API_KEY",
  "baseUrl": "https://api.anthropic.com/v1",
  "apiVersion": "2023-06-01"
}
```

### OpenAI-compatible

```json
{
  "id": "local",
  "type": "openai-compatible",
  "baseUrl": "http://127.0.0.1:8000/v1",
  "apiKeyEnv": "LOCAL_API_KEY"
}
```

The adapter expects Chat Completions-compatible JSON and SSE. Tool and structured-output support depends on the server.

### Mock

```json
{ "id": "mock", "type": "mock" }
```

The default mock echoes the latest user text and provides deterministic embeddings. Tests can replace its handler.

## Agents

```json
{
  "id": "general",
  "name": "General Agent",
  "description": "General-purpose orchestrator",
  "directives": [
    {
      "id": "general-system",
      "authority": "system",
      "source": "config",
      "immutable": true,
      "text": "Use tools when they improve correctness."
    }
  ],
  "modelPolicy": {
    "candidates": [
      {
        "providerId": "openai",
        "model": "${OPENAI_MODEL:-gpt-5}",
        "priority": 0,
        "weight": 1,
        "maxInputTokens": 128000,
        "inputCostPerMillion": 0,
        "outputCostPerMillion": 0,
        "requiredCapabilities": {
          "tools": true,
          "parallelTools": true,
          "jsonSchema": true,
          "streaming": true
        }
      }
    ],
    "fallbackOn": ["RATE_LIMIT", "MODEL_HTTP_ERROR", "TIMEOUT"]
  },
  "toolPatterns": ["time.*", "workspace.*", "web.*", "memory.*", "agent.*", "mcp.*"],
  "skillIds": ["research"],
  "delegateAgentIds": ["researcher", "coder"],
  "memory": {
    "enabled": true,
    "autoRetrieve": true,
    "autoConsolidate": true,
    "includeSensitive": false
  },
  "context": {
    "recentMessageLimit": 500,
    "memoryLimit": 12,
    "memoryTokenBudget": 2500,
    "toolLimit": 64,
    "toolTokenBudget": 12000,
    "reserveOutputTokens": 8192,
    "compactionThreshold": 0.82,
    "preserveRecentTurns": 8
  },
  "limits": {
    "maxTurns": 32,
    "maxToolCalls": 128,
    "maxParallelToolCalls": 8,
    "maxWallClockMs": 1800000,
    "maxInputTokens": 128000,
    "maxOutputTokensPerTurn": 16384,
    "maxTotalTokens": 500000,
    "maxCostUsd": 100,
    "maxDelegationDepth": 4
  },
  "parallelToolCalls": true,
  "metadata": {}
}
```

### Directives

Authorities are `root`, `system`, `developer`, `skill`, and `user`. Application configuration should normally use system or developer; the harness injects its own immutable root directive.

### Model candidates

Lower `priority` is attempted first. `weight` breaks equal-priority ties. Costs are optional and used only for accounting. Capability requirements are matched against the provider adapter's declared capabilities.

### Tool patterns

Patterns are glob-like names. Grant the narrowest practical set. Skills can add patterns during an activated turn, but the agent's allowed skill IDs still constrain which skills can activate.

### Output schema

Set `outputSchema` to require the final assistant text to be JSON matching the schema. The schema is also forwarded to providers that support structured output.

## Policies

```json
{
  "id": "allow-project-reads",
  "priority": 100,
  "effect": "allow",
  "toolPattern": "workspace.*",
  "agentPattern": "coder",
  "workspacePattern": "project-*",
  "sideEffects": ["local_read"],
  "risks": ["low", "medium"],
  "argumentConditions": [
    { "path": "path", "operator": "not_equals", "value": ".env" }
  ],
  "reason": "Allow bounded source reads"
}
```

Effects:

- `allow`
- `deny`
- `ask`

Argument operators:

- `equals`
- `not_equals`
- `contains`
- `matches`
- `exists`

Rules are evaluated by descending priority. If no rule matches, the default effect constructed by bootstrap is `ask`.

## MCP servers

### HTTP

```json
{
  "id": "company",
  "transport": "http",
  "url": "${COMPANY_MCP_URL}",
  "headers": {
    "authorization": "Bearer ${COMPANY_MCP_TOKEN}"
  },
  "protocolVersion": "2026-07-28",
  "toolPrefix": "mcp.company",
  "enabled": true
}
```

### stdio

```json
{
  "id": "local-tools",
  "transport": "stdio",
  "command": "/absolute/path/to/server",
  "args": ["--stdio"],
  "env": {
    "SERVICE_TOKEN": "${SERVICE_TOKEN}"
  },
  "protocolVersion": "2026-07-28",
  "enabled": true
}
```

The supported protocol-version strings are defined in `McpServerConfig`. Tool names are prefixed and sanitized before registration.

## Skills

Skill directories are searched recursively for:

- `SKILL.md`
- `*.skill.md`
- `*.skill.json`

Markdown frontmatter supports:

```yaml
---
id: research
name: Research
activation: auto
description: Evidence-backed research workflow
tools: [web.*, mcp.*]
keywords: [research, verify, sources]
priority: 20
---
```

The body becomes the skill directive.

## Plugins

Each path is dynamically imported and must export `activate(api)`. Paths are resolved relative to the configuration. Plugins are fully trusted.

## Scheduler

```json
{
  "scheduler": {
    "enabled": true,
    "pollIntervalMs": 1000,
    "maxConcurrentJobs": 4,
    "leaseMs": 3600000,
    "misfireGraceMs": 30000
  }
}
```

`leaseMs` must be at least twice the poll interval. Long non-overlapping jobs renew their lease periodically.

Schedule definitions are created through the API or programmatically:

```json
{ "type": "once", "at": "2026-08-20T00:00:00.000Z" }
```

```json
{ "type": "interval", "everyMs": 3600000, "startAt": "2026-08-20T00:00:00.000Z" }
```

```json
{ "type": "cron", "expression": "0 9 * * mon-fri" }
```

Cron uses UTC.

## Logging

```json
{
  "logging": {
    "level": "info",
    "json": true,
    "redactKeys": ["authorization", "apiKey", "token", "secret", "password", "cookie"]
  }
}
```

Literal known secret values are also redacted where the harness serializes data.

## Environment variables used by built-ins

- `OPENAI_API_KEY`
- `ANTHROPIC_API_KEY`
- provider-specific variables named in configuration
- `SEARXNG_URL` to enable the optional search tool
- `JETY_ALLOWED_COMMANDS` as a comma-separated executable-name allowlist

## Validation

`loadRuntimeConfig` validates IDs, provider references, agent delegation references, budget ranges, context ranges, API limits, scheduler lease settings, MCP transports, and duplicate IDs. It does not validate whether a remote model ID or endpoint actually exists; use `jety doctor` and a smoke run.
