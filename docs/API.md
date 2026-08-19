# HTTP API

The server binds to the configured host and port. JSON responses use `cache-control: no-store`. Errors have the shape:

```json
{
  "error": {
    "name": "JetyError",
    "message": "...",
    "code": "...",
    "status": 400,
    "retriable": false,
    "details": {}
  }
}
```

When `api.bearerToken` is set, send:

```text
Authorization: Bearer <token>
```

## Health and metrics

### `GET /health`

Returns process health, loaded provider IDs, connected MCP servers, active run count, and timestamp.

### `GET /metrics`

Prometheus text exposition. Metrics are accumulated from the event sink and include run, model, tool, approval, memory, workflow, scheduler, token, cost, and active-state counters/gauges.

## Discovery

### `GET /v1/agents`

Returns agent IDs, descriptions, model routes, visible tool patterns, skills, delegation targets, limits, and metadata.

### `GET /v1/tools`

Returns registered tool definitions and schemas.

### `GET /v1/skills`

Returns loaded skill metadata and activation policy.

## Sessions

### `GET /v1/sessions?limit=100&offset=0`

Lists sessions newest first according to store behavior.

### `POST /v1/sessions`

```json
{
  "agentId": "general",
  "userId": "user-123",
  "workspaceId": "project-a",
  "title": "Architecture review",
  "metadata": {}
}
```

### `GET /v1/sessions/:id`

Returns one session.

### `GET /v1/sessions/:id/messages?limit=500&before=<message-id>`

Returns persisted normalized messages.

### `POST /v1/sessions/:id/runs`

Starts a run in the existing session. The body is the same as `POST /v1/runs`; `agentId` defaults to the session agent.

## Runs

### `POST /v1/runs`

Asynchronous by default:

```json
{
  "agentId": "general",
  "message": "Inspect package.json and explain the architecture.",
  "userId": "user-123",
  "workspaceId": "project-a",
  "stream": true,
  "skillIds": ["research"],
  "metadata": {}
}
```

Response:

```json
{
  "runId": "run_...",
  "sessionId": "ses_...",
  "status": "queued",
  "eventsUrl": "/v1/runs/run_.../events"
}
```

Set `"wait": true` to wait and receive a complete `RunResult`.

Attachments use normalized image/file parts:

```json
{
  "attachments": [
    {
      "type": "image",
      "mimeType": "image/png",
      "dataBase64": "...",
      "detail": "high"
    },
    {
      "type": "file",
      "mimeType": "text/plain",
      "name": "notes.txt",
      "dataBase64": "..."
    }
  ]
}
```

Provider adapters decide how supported attachments are transmitted.

### `GET /v1/runs/:id`

Returns persisted status, lineage, usage, cost, output, or error.

### `GET /v1/runs/:id/events`

SSE event stream. Resume from a sequence with either:

```text
Last-Event-ID: 42
```

or:

```text
/v1/runs/:id/events?after=42
```

Frames:

```text
id: 43
event: tool.started
data: {"id":"evt_...","sequence":43,...}
```

Heartbeat comments are emitted during idle periods. The stream closes after a terminal run event.

### `POST /v1/runs/:id/cancel`

```json
{ "reason": "User stopped the operation" }
```

Returns `409` if the run is no longer active in this process.

### `POST /v1/runs/:id/resume`

Only failed, cancelled, or interrupted runs can be resumed.

```json
{
  "instruction": "Continue. First verify whether the external write already happened.",
  "stream": true
}
```

A new run is created in the same session. The prior run is not modified.

## Approvals

### `GET /v1/approvals?runId=<optional>`

Lists pending approval records.

### `POST /v1/approvals/:id`

```json
{
  "approved": true,
  "resolvedBy": "alice@example.com",
  "note": "Reviewed target path and diff"
}
```

Approvals can expire while a client is disconnected. Resolve by durable approval ID rather than assuming only one request exists.

## Schedules

### `GET /v1/schedules?enabled=true&limit=100&offset=0`

Lists durable jobs.

### `POST /v1/schedules`

```json
{
  "name": "Weekday research brief",
  "agentId": "researcher",
  "message": "Prepare the brief for {{scheduledAt}}.",
  "schedule": { "type": "cron", "expression": "0 9 * * mon-fri" },
  "userId": "user-123",
  "workspaceId": "research",
  "misfirePolicy": "fire_once",
  "overlapPolicy": "skip",
  "maxFailures": 5,
  "enabled": true,
  "metadata": { "kind": "brief" }
}
```

Cron is evaluated in UTC. `misfirePolicy` is `skip`, `fire_once`, or `catch_up`. `overlapPolicy` is `skip` or `allow`.

### `GET /v1/schedules/:id`

Returns one job.

### `POST /v1/schedules/:id`

Updates only accepted mutable fields. Internal IDs, leases, result state, and timestamps cannot be overwritten through this route.

### `DELETE /v1/schedules/:id`

Deletes the schedule. An already-started invocation is not cancelled.

### `POST /v1/schedules/:id/run`

Runs immediately without advancing the normal schedule cursor. The result is still recorded on the job.

## Memory search

### `GET /v1/memory/search`

Parameters:

- `q`
- `userId`
- `workspaceId`
- `sessionId`
- `limit`
- `includeSensitive`

The server always includes the global scope and adds supplied scopes.

Memory write/forget is available through built-in tools and the programmatic `MemoryManager` API. A public deployment should not expose unrestricted memory mutation without an authenticated identity model.

## OpenAI-style compatibility

### `POST /v1/chat/completions`

The route accepts the latest user message from a Chat Completions-shaped payload. `model` is interpreted as an Jety agent ID unless `agentId` is supplied.

Non-streaming:

```json
{
  "model": "general",
  "messages": [{ "role": "user", "content": "Hello" }],
  "stream": false,
  "user": "user-123"
}
```

Streaming emits `chat.completion.chunk` SSE records followed by `[DONE]`.

This is an interoperability surface, not a byte-for-byte clone of every OpenAI option. Native Jety endpoints expose approvals, traces, sessions, schedules, and resume semantics.

## Rate limiting

The built-in limiter is per remote address and process-local. Use an upstream distributed limiter for multiple replicas or untrusted public traffic.
