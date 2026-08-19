# Operations

## Runtime topology

The included distribution is designed for one durable Node process with one SQLite database and optional external model/MCP services.

```text
reverse proxy / identity
          |
     Jety HTTP API
          |
  Agent runtime + scheduler
          |
      SQLite WAL
```

Multiple processes can technically open the same SQLite file, but live event delivery, in-memory cancellation, rate limits, model circuits, tool caches, and scheduler activity are process-local. Do not treat the default build as horizontally scalable without replacing those components.

## Startup

Recommended sequence:

1. load and validate configuration;
2. initialize SQLite and migrations;
3. recover abandoned runs and approvals;
4. register providers, tools, agents, skills, and policies;
5. initialize scheduler store;
6. connect MCP servers;
7. load trusted plugins;
8. bind HTTP;
9. report readiness.

`createHarness` implements the core initialization order. The CLI starts HTTP only after harness creation succeeds.

## Shutdown

SIGINT/SIGTERM handling stops accepting HTTP, stops the scheduler, drains active scheduled invocations, unloads plugins, closes MCP transports, and closes database connections.

Interactive active runs are not globally drained by the server shutdown helper. In a hardened service wrapper, first stop ingress, cancel or await active run IDs, then close the harness.

## Database

### Files

SQLite may use:

```text
jety.sqlite
jety.sqlite-wal
jety.sqlite-shm
```

Keep them on a local or SQLite-compatible durable filesystem. Avoid network filesystems with weak locking semantics.

### Backup

Use one of:

- the SQLite online backup API in an operational wrapper;
- a database-native backup command;
- a coordinated WAL checkpoint followed by a consistent copy.

Do not copy only the main file while ignoring active WAL data.

### Restore

1. stop the service;
2. preserve the failed database for investigation;
3. restore the complete consistent backup;
4. run `jety doctor`;
5. inspect runs that were active around the backup point;
6. resume only after checking external side effects.

### Retention

The framework does not automatically purge events or messages. Add a retention job appropriate to audit and privacy requirements. Before deletion, consider whether summaries or memory provenance refer to removed rows.

## Logs

Human-readable and JSON modes are available. JSON is recommended in containers. Logs are separate from durable events; events are the structured per-run trace.

Set:

```json
{
  "logging": {
    "level": "info",
    "json": true,
    "redactKeys": ["authorization", "token", "secret", "password", "cookie"]
  }
}
```

Do not enable debug logs in production without reviewing data exposure.

## Metrics

Scrape `GET /metrics`. The collector derives values from event traffic. Useful alerts include:

- increased `run.failed` or `model.failed` rate;
- tool circuit opening or tool failures;
- approvals pending near expiration;
- token/cost acceleration;
- interrupted runs on startup;
- scheduler job failures and disabled schedules;
- active runs stuck near wall-clock limits.

The in-process collector resets on restart. Use a Prometheus-compatible time-series backend for history.

## Budget controls

Set budgets at several layers:

- provider account quota;
- reverse-proxy rate limit;
- API requests per minute;
- agent total token and cost limits;
- per-turn output limit;
- maximum turns and tool calls;
- tool timeouts and result bytes;
- scheduler concurrency and failure cutoff.

Cost accounting is only as accurate as configured candidate prices and provider usage responses.

## Scheduler operations

Schedules are durable. Monitor:

- `nextRunAt` advancing;
- stale `lockedUntil` leases;
- `failureCount` approaching `maxFailures`;
- job `enabled` state;
- run IDs linked from schedules.

`overlapPolicy: allow` advances the cursor before starting the invocation, enabling the next occurrence while the first remains active. It should be used only for tasks whose concurrent side effects are safe.

`catch_up` may produce a burst after downtime. Pair it with appropriate concurrency and provider quotas.

## Recovery and replay

Automatic replay is intentionally absent. When a process dies after an external tool succeeds but before completion is persisted, the durable run may be interrupted even though the side effect occurred.

Recommended domain-tool design:

- accept idempotency keys;
- return external operation IDs;
- expose read/verify tools;
- use compare-and-set or conditional writes;
- persist intent before action where possible;
- include expected before/after state in approval UI.

## Container deployment

The included Dockerfile builds and runs the CLI server with `examples/docker.config.json`. It binds to `0.0.0.0:4317`, stores state under `/data`, and uses `/workspace` as the tool sandbox. The API token is intentionally required.

```bash
export JETY_API_TOKEN="$(openssl rand -hex 32)"
docker compose up --build
```

Mount:

- `/data` for durable state;
- `/workspace` for the dedicated workspace;
- configuration as read-only when overriding the image default;
- secrets through the orchestrator, not baked into the image.

The image runs as the unprivileged `node` user. Keep the supplied capability drop/read-only-root settings and add CPU, memory, process, and outbound-network limits appropriate to the deployment.

## TLS and authentication

The built-in server is plain HTTP with optional static bearer authentication. Put it behind a reverse proxy for:

- TLS;
- identity-aware access;
- token rotation;
- request IDs;
- distributed rate limits;
- access logs;
- maximum connection duration;
- tenant-aware authorization if needed.

## Scaling beyond one node

Replace at least:

- SQLite `RuntimeStore` with a transactional shared store;
- process-local EventEmitter with a durable shared event stream;
- static approval waiters with a distributed notification mechanism;
- in-memory cancellation with a shared command channel;
- scheduler claims with database/advisory locks in the shared store;
- in-memory model/tool circuits and caches with shared or deliberately local policy;
- static bearer authentication with a principal and authorization layer.

Keep run IDs, event sequencing, tool call IDs, and idempotency keys stable across the migration.

## Upgrade procedure

1. back up the database;
2. review schema changes and release notes;
3. build and run tests;
4. start a staging copy against a cloned database;
5. run `doctor` and evaluations;
6. verify MCP and provider connectivity;
7. deploy with ingress drained;
8. inspect recovery logs and `/health`;
9. keep rollback artifacts until side-effect state is reconciled.
