import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { testHarness } from "./helpers.js";

function modelResponse(text: string, toolCalls: Array<{ callId: string; name: string; arguments: Record<string, import("../src/types.js").JsonValue> }> = []) {
  return { id: `plugin-response-${Math.random()}`, provider: "mock", model: "mock-general", text, toolCalls, stopReason: toolCalls.length ? "tool_calls" as const : "stop" as const, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
}

test("trusted plugins register executable tools and unload cleanly", async () => {
  const pluginPath = path.resolve("examples/plugins/example-plugin.mjs");
  const fixture = await testHarness({
    loadPlugins: true,
    configure: (config) => {
      config.plugins = [pluginPath];
      config.agents[0]!.toolPatterns.push("example.*");
    },
    modelHandler: (_request, index) => index === 0
      ? modelResponse("", [{ callId: "word-count", name: "example.word_count", arguments: { text: "one two 三" } }])
      : modelResponse("Counted 3 words."),
  });
  try {
    assert.ok(fixture.harness.tools.get("example.word_count"));
    const result = await fixture.harness.runtime.run({ agentId: "general", message: "Count these words" }, { stream: false });
    assert.equal(result.text, "Counted 3 words.");
    const events = await fixture.harness.store.listEvents(result.run.id);
    assert.ok(events.some((event) => event.type === "tool.completed" && event.data.toolName === "example.word_count"));
    await fixture.harness.plugins.close();
    assert.equal(fixture.harness.tools.get("example.word_count"), undefined);
  } finally { await fixture.close(); }
});
