# Contributing

## Development

```bash
npm install
npm test
```

Node 22.5 or later is required. The codebase uses ESM, strict TypeScript, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes`.

## Change expectations

- Keep provider-specific behavior inside adapters.
- Keep authorization outside model prompts.
- Add strict input schemas to every tool.
- Classify risk, side effects, idempotency, and approval mode accurately.
- Propagate `AbortSignal` through network, process, tool, workflow, and child-agent work.
- Avoid automatic replay of non-idempotent actions.
- Persist state transitions and emit events around consequential operations.
- Add tests for success, denial/failure, cancellation, and boundary behavior.
- Update documentation and examples when public types or routes change.

## Tests

Tests use temporary workspaces and the deterministic mock provider. Prefer an integration test that exercises the real persistence and runtime path over a deeply mocked unit test.

Real-provider tests must be opt-in and must not run on untrusted pull requests with secrets.

## Pull requests

Describe:

- user-visible behavior;
- security and side-effect implications;
- persistence or migration impact;
- cancellation/retry/idempotency behavior;
- exact tests run;
- known limitations.
