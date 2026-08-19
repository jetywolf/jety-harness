import assert from "node:assert/strict";
import test from "node:test";
import { testHarness } from "./helpers.js";

test("evaluation runner checks output, budgets, status, and emits a machine-readable report", async () => {
  const fixture = await testHarness();
  try {
    const report = await fixture.harness.evals.runSuite({
      id: "smoke",
      name: "Smoke suite",
      concurrency: 2,
      cases: [
        { id: "echo", input: { agentId: "general", message: "hello eval" }, expect: { contains: ["hello eval"], notContains: ["forbidden"], regex: [{ pattern: "^Echo:" }], maxTurns: 1, maxToolCalls: 0 } },
        { id: "second", input: { agentId: "general", message: "second case" }, expect: { exactText: "Echo: second case", status: "completed" } },
      ],
    });
    assert.equal(report.passed, true);
    assert.equal(report.passedCount, 2);
    assert.equal(report.failedCount, 0);
    assert.ok(report.cases.every((item) => item.runId && item.assertions.every((entry) => entry.passed)));
  } finally { await fixture.close(); }
});
