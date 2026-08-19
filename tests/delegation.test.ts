import assert from "node:assert/strict";
import test from "node:test";
import { defaultAgent } from "../src/config/loader.js";
import type { ModelResponse } from "../src/types.js";
import { id } from "../src/util/ids.js";
import { testHarness } from "./helpers.js";

function response(input: Partial<ModelResponse>): ModelResponse {
  return {
    id: id("resp"),
    provider: "mock",
    model: "mock-general",
    text: "",
    toolCalls: [],
    stopReason: "stop",
    usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
    ...input,
  };
}

test("multi-agent delegation preserves lineage and enforces child allowlists", async () => {
  const fixture = await testHarness({
    configure(config) {
      const parent = defaultAgent();
      parent.id = "parent";
      parent.name = "Parent";
      parent.toolPatterns = ["agent.*"];
      parent.delegateAgentIds = ["researcher"];
      parent.limits.maxDelegationDepth = 2;

      const researcher = defaultAgent();
      researcher.id = "researcher";
      researcher.name = "Researcher";
      researcher.toolPatterns = ["time.*"];
      researcher.delegateAgentIds = [];

      const forbidden = defaultAgent();
      forbidden.id = "forbidden";
      forbidden.name = "Forbidden";
      forbidden.toolPatterns = [];
      forbidden.delegateAgentIds = [];
      config.agents = [parent, researcher, forbidden];
    },
    modelHandler(request) {
      const agentId = String(request.metadata.agentId ?? "");
      if (agentId === "researcher") return response({ text: "Child verified result" });
      if (agentId === "parent") {
        const toolResult = request.messages.flatMap((message) => message.parts).find((part) => part.type === "tool_result" && part.name === "agent.delegate");
        if (!toolResult) {
          return response({
            toolCalls: [{ callId: "delegate_1", name: "agent.delegate", arguments: { agentId: "researcher", task: "Verify the result", context: { source: "test" } } }],
            stopReason: "tool_calls",
          });
        }
        return response({ text: `Parent received ${JSON.stringify(toolResult)}` });
      }
      return response({ text: "unexpected" });
    },
  });

  try {
    const result = await fixture.harness.runtime.run({ agentId: "parent", userId: "u1", workspaceId: "w1", message: "Delegate this verification" }, { stream: false });
    assert.equal(result.run.status, "completed");
    assert.match(result.text, /Child verified result/);

    const completed = await fixture.harness.store.listRunsByStatus(["completed"]);
    const child = completed.find((run) => run.parentRunId === result.run.id);
    assert.ok(child);
    assert.equal(child.agentId, "researcher");
    assert.equal(child.rootRunId, result.run.id);
    assert.equal(child.delegationDepth, 1);

    const childSession = await fixture.harness.store.getSession(child.sessionId);
    assert.equal(childSession?.userId, "u1");
    assert.equal(childSession?.workspaceId, "w1");

    await assert.rejects(() => fixture.harness.runtime.run({
      agentId: "forbidden",
      message: "Unauthorized child",
      parentRunId: result.run.id,
      rootRunId: result.run.id,
      delegationDepth: 1,
    }), /may not delegate/i);
  } finally {
    await fixture.close();
  }
});
