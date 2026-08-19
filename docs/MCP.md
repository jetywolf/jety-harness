# MCP integration

Jety Harness includes a dependency-free MCP client for Streamable HTTP and stdio transports.

## Lifecycle

For each enabled server, the manager:

1. creates a transport client;
2. sends `initialize` with the configured protocol version and client capabilities;
3. sends the initialized notification;
4. discovers tools through paginated `tools/list`;
5. registers local names with a sanitized prefix;
6. registers resource and prompt utility tools;
7. closes transports and unregisters capabilities during shutdown.

## Supported operations

- `tools/list`
- `tools/call`
- `resources/list`
- `resources/read`
- `prompts/list`
- `prompts/get`

List methods follow `nextCursor` pagination until exhausted.

## HTTP transport

The client sends JSON-RPC over HTTP and accepts JSON or event-stream responses. It tracks the negotiated MCP session ID from response headers and includes it in later requests. Configuration headers can carry authentication.

Example:

```json
{
  "id": "crm",
  "transport": "http",
  "url": "${CRM_MCP_URL}",
  "headers": {
    "authorization": "Bearer ${CRM_MCP_TOKEN}"
  },
  "protocolVersion": "2026-07-28",
  "toolPrefix": "mcp.crm",
  "enabled": true
}
```

## stdio transport

The client starts the exact configured executable without a shell. JSON-RPC messages are newline-delimited on stdin/stdout. stderr is retained for diagnostics. Process exit rejects pending calls.

Example:

```json
{
  "id": "repo",
  "transport": "stdio",
  "command": "/opt/mcp/repo-server",
  "args": ["--stdio", "--root", "/workspace"],
  "env": {
    "REPO_TOKEN": "${REPO_TOKEN}"
  },
  "protocolVersion": "2026-07-28",
  "enabled": true
}
```

The stdio command is equivalent to a trusted local program. Run it under least privilege.

## Tool mapping

Remote names become:

```text
<prefix>.<sanitized-remote-name>
```

Annotations are converted conservatively:

- `readOnlyHint` → read-only/network-read/low risk;
- `destructiveHint` → external-irreversible/high risk;
- `openWorldHint` → network-write/medium risk;
- `idempotentHint` → one retry is allowed.

Non-read-only remote tools require approval by default. Local policy remains authoritative.

## Resources and prompts

For each server, utility tools are added:

```text
<prefix>.resources.list
<prefix>.resources.read
<prefix>.prompts.list
<prefix>.prompts.get
```

Their outputs are still untrusted data in the agent conversation.

## Failure behavior

A server that fails initial connection is logged and skipped so unrelated providers and tools can start. Runtime call errors are normalized into tool failures and participate in tool timeout/circuit behavior.

## Production recommendations

- Pin server versions and executable paths.
- Prefer HTTPS and strong service authentication.
- Restrict environment variables passed to stdio servers.
- Apply local policy regardless of server annotations.
- Put high-impact tools behind an explicit approval UI.
- Bound result size and timeout for large resources.
- Monitor server connection and tool failure events.
- Use separate credentials and MCP servers for environments or tenants.
