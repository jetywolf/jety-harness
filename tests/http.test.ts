import test from "node:test";
import assert from "node:assert/strict";
import { testHarness } from "./helpers.js";
import { HttpApiServer } from "../src/server/http-server.js";

test("HTTP API serves health, synchronous runs, persisted records, and OpenAI-style completions", async () => {
  const fixture = await testHarness(); const server = new HttpApiServer(fixture.harness);
  try {
    const address = await server.listen();
    const health = await fetch(`${address.url}/health`).then((response) => response.json()) as Record<string, unknown>;
    assert.equal(health.status, "ok");
    const runResponse = await fetch(`${address.url}/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentId: "general", message: "api hello", wait: true }) });
    assert.equal(runResponse.status, 200);
    const run = await runResponse.json() as { run: { id: string; status: string }; text: string };
    assert.equal(run.run.status, "completed"); assert.match(run.text, /api hello/);
    const persisted = await fetch(`${address.url}/v1/runs/${run.run.id}`).then((response) => response.json()) as { status: string };
    assert.equal(persisted.status, "completed");
    const metrics = await fetch(`${address.url}/metrics`).then((response) => response.text());
    assert.match(metrics, /jety_runs_total\{status="completed"\}/);
    const completion = await fetch(`${address.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "general", messages: [{ role: "user", content: "compat hello" }] }) }).then((response) => response.json()) as { choices: Array<{ message: { content: string } }> };
    assert.match(completion.choices[0]!.message.content, /compat hello/);
  } finally { await server.close(); await fixture.close(); }
});
