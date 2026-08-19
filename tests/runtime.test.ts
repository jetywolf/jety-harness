import test from "node:test";
import assert from "node:assert/strict";
import type { ModelResponse } from "../src/types.js";
import { id } from "../src/util/ids.js";
import { testHarness } from "./helpers.js";

function response(input: Partial<ModelResponse>): ModelResponse {
  return { id: id("resp"), provider: "mock", model: "mock-general", text: "", toolCalls: [], stopReason: "stop", usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 }, ...input };
}

test("agent runtime executes a tool loop, persists trace, and returns a terminal answer", async () => {
  const fixture = await testHarness({
    modelHandler: (request, index) => index === 0
      ? response({ toolCalls: [{ callId: "call_math", name: "math.evaluate", arguments: { expression: "2+2", variables: {} } }], stopReason: "tool_calls" })
      : response({ text: `The result is ${JSON.stringify(request.messages.at(-1)?.parts[0])}` }),
  });
  try {
    const result = await fixture.harness.runtime.run({ agentId: "general", userId: "u1", message: "Calculate 2+2 with the math tool" });
    assert.equal(result.run.status, "completed");
    assert.match(result.text, /4/);
    assert.equal(result.run.toolCallCount, 1);
    assert.equal(result.run.turnCount, 2);
    const messages = await fixture.harness.store.listMessages(result.session.id);
    assert.equal(messages.length, 4);
    assert.ok(messages.some((message) => message.parts.some((part) => part.type === "tool_result" && JSON.stringify(part.output).includes("4"))));
    const events = await fixture.harness.store.listEvents(result.run.id);
    assert.ok(events.some((event) => event.type === "tool.completed"));
    assert.equal(events.at(-1)?.type, "run.completed");
  } finally { await fixture.close(); }
});

test("tool calls not exposed in the assembled context are rejected", async () => {
  const fixture = await testHarness({ modelHandler: (_request, index) => index === 0 ? response({ toolCalls: [{ callId: "x", name: "totally.hidden", arguments: {} }], stopReason: "tool_calls" }) : response({ text: "Handled safely" }) });
  try {
    const result = await fixture.harness.runtime.run({ agentId: "general", message: "Do something" });
    const messages = await fixture.harness.store.listMessages(result.session.id);
    const toolPart = messages.flatMap((message) => message.parts).find((part) => part.type === "tool_result");
    assert.equal(toolPart?.type, "tool_result");
    if (toolPart?.type === "tool_result") assert.match(JSON.stringify(toolPart.output), /TOOL_NOT_EXPOSED/);
  } finally { await fixture.close(); }
});
