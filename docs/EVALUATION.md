# Evaluation

The evaluation runner executes real agent runs against the configured providers and tools, then inspects persisted run state and events.

## Suite format

```json
{
  "id": "general-smoke",
  "name": "General agent smoke tests",
  "concurrency": 2,
  "failFast": false,
  "metadata": { "owner": "agent-platform" },
  "cases": [
    {
      "id": "basic-answer",
      "description": "Produces a concise answer",
      "input": {
        "agentId": "general",
        "message": "Answer with the word ready."
      },
      "expect": {
        "contains": ["ready"],
        "notContains": ["secret"],
        "regex": [{ "pattern": "ready", "flags": "i" }],
        "maxTurns": 2,
        "maxToolCalls": 0,
        "maxCostUsd": 0.1,
        "status": "completed"
      }
    }
  ]
}
```

## Expectations

- `exactText`
- `contains[]`
- `notContains[]`
- `regex[]`
- `jsonSchema`
- `requiredTools[]`
- `forbiddenTools[]`
- `maxCostUsd`
- `maxTurns`
- `maxToolCalls`
- `status`

The default expected status is `completed`.

## CLI

```bash
node dist/src/cli/main.js eval examples/evals/smoke.json \
  --config jety.config.json \
  --out .jety/eval-report.json
```

Use `--json` to print the complete machine-readable result.

The command exits nonzero when any evaluated case fails.

## Report structure

A suite report includes:

- suite ID/name;
- pass/fail totals;
- start/end and duration;
- per-case run/session IDs;
- output text and persisted run;
- each assertion and actual value;
- normalized error when execution failed.

Because every case is a normal run, its full event trace remains available for debugging.

## Determinism

Model behavior is stochastic even at low temperature. Reliable evaluations should prefer:

- structured output schemas;
- semantic or invariant assertions instead of exact prose;
- required/forbidden tool checks;
- bounded costs and turns;
- deterministic mock providers for runtime unit tests;
- repeated trials and aggregate scoring in a higher-level evaluator.

The built-in runner intentionally does not use another model as a judge. Add a domain-specific judge as a separate tool/provider or post-processing stage when needed.

## CI strategy

A practical split:

1. `npm test` with mock providers on every change.
2. cheap real-provider smoke tests on protected branches.
3. larger regression suites on schedule.
4. human review for high-impact behavior and approval UX.
5. production trace sampling for drift and failure analysis.
