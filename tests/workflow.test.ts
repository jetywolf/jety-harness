import test from "node:test";
import assert from "node:assert/strict";
import { testHarness } from "./helpers.js";

test("workflow engine executes dependency DAG, conditions, and mapped tool steps", async () => {
  const fixture = await testHarness();
  try {
    const parent = await fixture.harness.runtime.run({ agentId: "general", message: "parent" }, { stream: false });
    fixture.harness.workflows.register({
      id: "math-flow", name: "Math flow", maxParallelism: 3,
      steps: [
        { id: "seed", type: "set", value: [1, 2, 3] },
        { id: "mapped", type: "map", itemsPath: "steps.seed", itemName: "n", dependsOn: ["seed"], steps: [{ id: "calc", type: "tool", toolName: "math.evaluate", arguments: { expression: "{{vars.n}}*2", variables: {} } }] },
        { id: "branch", type: "condition", path: "steps.seed", operator: "exists", dependsOn: ["mapped"], then: [{ id: "yes", type: "set", value: "ok" }], else: [{ id: "no", type: "set", value: "bad" }] },
      ],
    });
    const result = await fixture.harness.workflows.execute("math-flow", { runId: parent.run.id, sessionId: parent.session.id, agentId: "general", input: {}, signal: new AbortController().signal });
    assert.equal(result.status, "completed");
    assert.equal((result.state.steps as Record<string, unknown>).branch !== undefined, true);
    const checkpoints = await fixture.harness.store.getCheckpoints(result.id);
    assert.equal(checkpoints.length, 5);
  } finally { await fixture.close(); }
});
