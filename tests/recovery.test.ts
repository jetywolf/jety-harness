import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultRuntimeConfig } from "../src/config/loader.js";
import { createHarness } from "../src/bootstrap.js";
import { id } from "../src/util/ids.js";

test("startup recovery marks abandoned runs interrupted instead of replaying side effects", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jety-recovery-"));
  const config = defaultRuntimeConfig(root); config.dataDir = path.join(root, ".jety"); config.databasePath = path.join(root, ".jety", "db.sqlite"); config.workspaceRoot = root; config.skillDirectories = [];
  let first = await createHarness(config, { connectMcp: false, loadPlugins: false });
  const now = new Date().toISOString(); const sessionId = id("ses"); const runId = id("run");
  await first.store.createSession({ id: sessionId, agentId: "general", metadata: {}, createdAt: now, updatedAt: now });
  await first.store.createRun({ id: runId, sessionId, agentId: "general", rootRunId: runId, delegationDepth: 0, status: "running", input: { message: "unfinished" }, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, cost: { inputUsd: 0, outputUsd: 0, totalUsd: 0 }, turnCount: 0, toolCallCount: 0, startedAt: now, createdAt: now, updatedAt: now, metadata: {} });
  await first.close();
  const second = await createHarness(config, { connectMcp: false, loadPlugins: false });
  try {
    const recovered = await second.store.getRun(runId);
    assert.equal(recovered?.status, "interrupted");
    assert.equal((recovered?.error as Record<string, unknown> | undefined)?.code, "PROCESS_RESTART");
    const events = await second.store.listEvents(runId);
    assert.equal(events.at(-1)?.type, "run.interrupted");
  } finally { await second.close(); await rm(root, { recursive: true, force: true }); }
});
