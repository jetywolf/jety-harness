import test from "node:test";
import assert from "node:assert/strict";
import type { ModelResponse, ToolDefinition } from "../src/types.js";
import { id } from "../src/util/ids.js";
import { testHarness } from "./helpers.js";

const tool: ToolDefinition = {
  name: "danger.write", description: "A test-only consequential write", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
  tags: ["danger"], risk: "high", sideEffect: "local_write", readOnly: false, idempotent: false, requiresApproval: "always", timeoutMs: 5_000, maxRetries: 0, maxResultBytes: 10_000, alwaysExpose: true,
};
const modelResponse = (index: number): ModelResponse => index === 0
  ? { id: id("r"), provider: "mock", model: "mock", text: "", toolCalls: [{ callId: "danger-call", name: "danger.write", arguments: { value: "approved" } }], stopReason: "tool_calls", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
  : { id: id("r"), provider: "mock", model: "mock", text: "done", toolCalls: [], stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };

test("consequential tools pass through durable human approval", async () => {
  let approvals = 0; let writes = 0;
  const fixture = await testHarness({ configure: (config) => { config.agents[0]!.toolPatterns.push("danger.*"); }, modelHandler: (_request, index) => modelResponse(index), approval: async () => { approvals += 1; return { approved: true, resolvedBy: "test" }; } });
  try {
    fixture.harness.tools.register(tool, async ({ value }) => { writes += 1; return { value: value ?? null }; });
    const result = await fixture.harness.runtime.run({ agentId: "general", message: "Use danger.write" });
    assert.equal(result.run.status, "completed"); assert.equal(approvals, 1); assert.equal(writes, 1);
    const events = await fixture.harness.store.listEvents(result.run.id);
    assert.ok(events.some((event) => event.type === "approval.requested"));
    assert.ok(events.some((event) => event.type === "approval.resolved"));
  } finally { await fixture.close(); }
});
