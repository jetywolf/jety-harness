# Build verification

Release: **Jety Harness 0.1.0**  
Verification date: **2026-08-19**

## Environment used

- Debian GNU/Linux 13, x86_64
- Node.js 22.16.0
- npm 10.9.2
- TypeScript 5.8.3
- strict ESM TypeScript configuration

Node 22 prints an expected experimental warning for `node:sqlite`. The runtime itself does not depend on third-party npm packages; TypeScript and Node type declarations are development dependencies.

## Final verification commands

```bash
npm run check
node dist/src/cli/main.js doctor --config jety.config.json
npm pack --dry-run --json
```

Expected release results:

- strict TypeScript build passes;
- **24/24** Node integration tests pass;
- **2/2** smoke-evaluation cases pass;
- package root and subpath ESM exports load successfully;
- `doctor` emits parseable JSON on stdout while logs remain on stderr;
- npm package dry run contains compiled JavaScript, declarations, docs, examples, and the configuration schema.

The integration suite covers:

- tool-loop execution and current-turn tool exposure;
- durable human approval;
- model routing surfaces and provider adapter contracts;
- OpenAI Responses function calls;
- Anthropic Messages tool-use blocks;
- OpenAI-compatible SSE aggregation;
- scoped hybrid memory and forgetting;
- multi-agent lineage, identity inheritance, and delegation allowlists;
- MCP initialization, discovery, tools, resources, and prompts;
- REST and OpenAI-style API behavior;
- restart recovery without blind side-effect replay;
- workflow DAG checkpoints;
- durable schedules, UTC cron, misfires, leases, and overlap;
- strict JSON Schema validation;
- workspace traversal/symlink protection;
- IPv4 and IPv6 SSRF classification;
- plugin registration and clean unloading;
- evaluation assertions and machine-readable reports.

## Additional release checks

- Repository JSON files parse successfully.
- Local Markdown links resolve.
- No unfinished implementation markers remain in shipped source or documentation.
- Generated configuration uses environment-substitutable model identifiers.
- `npm pack --dry-run` verifies the published-file allowlist.
- The release ZIP excludes `node_modules`, SQLite state, `.jety`, and VCS metadata, while including compiled `dist/` output.

## Verification limitations

- No real provider credentials were available, so no billable live OpenAI or Anthropic request was made. Provider wire contracts are exercised against deterministic loopback HTTP/SSE servers.
- Docker and Podman are not installed in the verification sandbox. The Dockerfile and Compose configuration were reviewed and path/configuration issues were corrected, but the image was not built here.
- The supplied SQLite/API implementation is a single-node, trusted-operator foundation. Public multi-tenant use still requires principal-bound authorization, shared persistence/event infrastructure, stronger identity, and infrastructure-level network isolation.
