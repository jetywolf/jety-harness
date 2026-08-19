# Security model

## Scope

Jety Harness assumes the language model, user input, retrieved content, remote resources, and external tools may all produce incorrect or adversarial text. Security decisions therefore live outside the model.

The supplied controls are suitable for a trusted single-operator deployment or as a foundation for a larger system. They are not a substitute for operating-system isolation, a production identity platform, network policy, or multi-tenant authorization.

## Assets

Protect:

- API keys and other secrets;
- workspace files and source code;
- external accounts reachable through tools or MCP;
- user and workspace memory;
- approval decisions and audit events;
- model budget and service availability;
- integrity of persisted run history.

## Trust boundaries

1. **Client to HTTP API** — authenticated by an optional static bearer token.
2. **Prompt/context to model provider** — data leaves the host according to provider configuration.
3. **Model to tool executor** — all calls require current-turn exposure, schema validation, and policy.
4. **Tool executor to local filesystem/process/network** — guarded by tool-specific sandboxing.
5. **Host to MCP server** — remote or child-process principal; server annotations are hints, not authority.
6. **Host to plugin** — full in-process trust.
7. **Runtime to SQLite** — local durable state; filesystem permissions are relied upon.

## Implemented controls

### Instruction hierarchy

The context assembler emits an immutable root directive and authority-ordered directives. Retrieved or quoted content is explicitly non-authoritative. This reduces accidental instruction confusion but does not prove model compliance.

### Tool exposure

The model receives only tools selected for the current turn and allowed by the agent's glob patterns. A hallucinated registered tool that was not exposed is rejected as `TOOL_NOT_EXPOSED`.

### Strict schemas

Inputs are defaulted and validated before policy evaluation. Outputs can also be validated. Prefer object schemas with all intended properties listed, required fields declared, and `additionalProperties: false`.

### Policy and approval

Rules can target tool, agent, user, workspace, risk, side-effect, and argument conditions. Consequential built-ins default to `ask`. Approval requests are durable, expiring, and auditable.

Approval is not a substitute for a clear UI. A production interface should display the exact tool, normalized arguments, target account/workspace, risk, and expected side effect.

### Filesystem sandbox

Workspace paths are resolved beneath one configured root. Existing path components are checked through real paths to block symlink escape. Traversal outside the root is rejected. Atomic writes use a temporary file and rename where applicable.

Do not set `workspaceRoot` to `/`, a home directory containing unrelated secrets, or a shared host filesystem.

### Process execution

The process tool:

- invokes an executable directly rather than through a shell;
- restricts executable names to an allowlist;
- sets a bounded working directory under the workspace;
- limits stdout/stderr and duration;
- propagates cancellation.

An allowed executable may itself execute arbitrary code. Treat compilers, package managers, interpreters, and VCS hooks as high capability. Run the entire service in a container or restricted OS account.

### Network and SSRF

The bounded fetch tool:

- accepts only HTTP(S);
- rejects embedded credentials;
- resolves hostnames before connection;
- blocks loopback, private, link-local, multicast, documentation, unspecified, and metadata ranges;
- revalidates every redirect;
- limits redirects, response bytes, and time;
- does not automatically attach secrets.

DNS rebinding cannot be eliminated purely in application code. Use egress firewall rules and a controlled outbound proxy for stronger guarantees.

### Secret handling

Tools retrieve named secrets through `context.getSecret`. Secrets are not automatically inserted into model context. Known values and configured sensitive keys are redacted in tool arguments, outputs, and logs where the framework controls serialization.

Redaction is best-effort. Derived, encoded, split, or previously unknown secrets may evade literal matching. Never expose high-value production credentials to a broadly capable agent process unless necessary.

### Prompt-injection signals

Tool output is scanned for suspicious phrases and emits `security.warning`. The result remains available as untrusted data; it is not automatically discarded. Injection detection is intentionally advisory because string filters are neither complete nor reliably precise.

### Resource budgets

Agents enforce hard limits for turns, tool calls, parallel calls, wall clock, input tokens, output tokens, total tokens, cost, and delegation depth. Tools enforce timeout, retries, output bytes, keyed concurrency, and circuit breaking. The HTTP server limits body size and requests per minute.

These controls reduce accidental runaway behavior. Provider-side quotas and infrastructure-level rate limits are still required.

### Durable trace

Run and tool lifecycle events are persisted before or around execution. Arguments and results are redacted and bounded. The trace supports investigation but is not cryptographically tamper-evident. Export events to append-only external storage when stronger audit guarantees are required.

### Restart behavior

The runtime never assumes an interrupted side effect is safe to replay. It marks abandoned runs interrupted and requires explicit resume. The resume instruction asks the model to verify prior side effects; domain tools should also expose idempotency keys and read-after-write verification.

## High-risk extension surfaces

### Plugins

Plugins are dynamically imported into the Node process. They can read process memory, environment variables, files, and network. Install only reviewed code. For untrusted extensions, use MCP or another process boundary instead.

### stdio MCP

A stdio MCP command is a local executable with host-user privileges. Restrict command paths, environment variables, working directory, and package installation. Prefer pinned binaries or containers.

### HTTP MCP

Use HTTPS, authenticate the server, pin expected origins, and route through egress controls. Tool annotations are mapped into initial risk metadata but must not override local policy.

### Model providers

Messages, files, images, memories, and tool schemas may be transmitted to the chosen provider. Configure data residency and retention according to your requirements. Do not use memory scopes as a legal data-isolation mechanism without a full tenant authorization layer.

## Deployment checklist

- [ ] Run as a dedicated unprivileged OS user.
- [ ] Place the workspace and `.jety` data on least-privilege paths.
- [ ] Put the server behind TLS and identity-aware authentication.
- [ ] Set a strong bearer token even on private networks.
- [ ] Restrict inbound origins and outbound destinations.
- [ ] Review the command allowlist; remove interpreters when unnecessary.
- [ ] Review every plugin and stdio MCP executable.
- [ ] Use narrow, scoped provider and service credentials.
- [ ] Keep high-risk tools behind explicit approval.
- [ ] Persist and monitor audit events and security warnings.
- [ ] Configure provider and infrastructure quotas.
- [ ] Back up and encrypt the SQLite database.
- [ ] Test restore and interrupted-run review procedures.
- [ ] Avoid enabling sensitive memory retrieval by default.
- [ ] Perform a domain-specific threat model before public or multi-tenant exposure.

## Multi-tenant note

The built-in API has one optional static bearer token. Request bodies may supply `userId` and `workspaceId`; the server does not cryptographically bind those values to a principal. Therefore, do not expose this API as a multi-tenant boundary without adding authenticated principals, per-resource authorization, tenant-scoped encryption, quota isolation, and audited administrative controls.

## Reporting

See the top-level `SECURITY.md` for a suggested private reporting process when publishing a fork.
