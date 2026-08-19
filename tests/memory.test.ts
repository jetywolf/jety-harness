import test from "node:test";
import assert from "node:assert/strict";
import { testHarness } from "./helpers.js";

test("memory supports keyed upsert, FTS/embedding retrieval, and forgetting", async () => {
  const fixture = await testHarness();
  try {
    const first = await fixture.harness.memory.remember({ scope: "user", scopeId: "u1", category: "preference", key: "language", content: "The user prefers detailed Chinese technical explanations", tags: ["language", "style"], importance: 0.9, confidence: 1 });
    const second = await fixture.harness.memory.remember({ scope: "user", scopeId: "u1", category: "preference", key: "language", content: "The user prefers rigorous Chinese explanations with runnable examples", tags: ["language", "code"], importance: 0.95, confidence: 1 });
    assert.equal(first.id, second.id);
    const results = await fixture.harness.memory.search({ text: "Chinese runnable technical examples", scopes: [{ scope: "user", scopeId: "u1" }], limit: 5, includeSensitive: false });
    assert.equal(results[0]?.memory.id, first.id);
    assert.match(results[0]?.memory.content ?? "", /runnable examples/);
    await fixture.harness.memory.forget(first.id);
    assert.equal(await fixture.harness.store.getMemory(first.id), undefined);
  } finally { await fixture.close(); }
});
