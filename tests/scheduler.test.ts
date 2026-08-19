import assert from "node:assert/strict";
import test from "node:test";
import { nextCronOccurrence, parseCron } from "../src/scheduler/cron.js";
import { sleep } from "../src/util/async.js";
import { testHarness } from "./helpers.js";

function response(text: string) {
  return { id: `response-${Date.now()}-${Math.random()}`, provider: "mock", model: "mock-general", text, toolCalls: [], stopReason: "stop" as const, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
}

test("cron parser supports ranges, aliases, steps, and standard DOM/DOW semantics", () => {
  const parsed = parseCron("*/15 9-17 * jan,mar mon-fri");
  assert.equal(parsed.minute.values.has(45), true);
  assert.equal(parsed.hour.values.has(17), true);
  assert.equal(parsed.month.values.has(3), true);
  assert.equal(parsed.dayOfWeek.values.has(5), true);
  const next = nextCronOccurrence("*/15 * * * *", new Date("2026-08-19T10:51:34.000Z"));
  assert.equal(next.toISOString(), "2026-08-19T11:00:00.000Z");
});

test("durable once schedules execute and persist terminal state", async () => {
  const fixture = await testHarness();
  try {
    const job = await fixture.harness.scheduler.create({
      name: "one shot",
      agentId: "general",
      message: "scheduled hello",
      schedule: { type: "once", at: new Date(Date.now() + 30).toISOString() },
    });
    await sleep(45);
    await fixture.harness.scheduler.tick();
    await fixture.harness.scheduler.drain();
    const stored = await fixture.harness.scheduler.get(job.id);
    assert.equal(stored?.enabled, false);
    assert.equal(stored?.lastStatus, "completed");
    assert.ok(stored?.lastRunId);
    const run = await fixture.harness.store.getRun(stored!.lastRunId!);
    assert.equal(run?.status, "completed");
  } finally { await fixture.close(); }
});

test("misfire skip advances without invoking a model", async () => {
  let calls = 0;
  const fixture = await testHarness({
    modelHandler: () => { calls += 1; return response("should not run"); },
    configure: (config) => { config.scheduler = { enabled: false, pollIntervalMs: 10, maxConcurrentJobs: 4, leaseMs: 5_000, misfireGraceMs: 5 }; },
  });
  try {
    const job = await fixture.harness.scheduler.create({
      name: "skip stale",
      agentId: "general",
      message: "stale",
      schedule: { type: "once", at: new Date(Date.now() - 100).toISOString() },
      misfirePolicy: "skip",
    });
    await fixture.harness.scheduler.tick();
    await fixture.harness.scheduler.drain();
    const stored = await fixture.harness.scheduler.get(job.id);
    assert.equal(calls, 0);
    assert.equal(stored?.lastStatus, "cancelled");
    assert.equal(stored?.enabled, false);
    assert.match(String(stored?.metadata.lastSkipReason), /Misfire/);
  } finally { await fixture.close(); }
});

test("overlap allow advances the cursor before the prior invocation completes", async () => {
  const fixture = await testHarness({
    modelHandler: async (_request, index) => { await sleep(1_350); return response(`run ${index}`); },
    configure: (config) => { config.scheduler = { enabled: false, pollIntervalMs: 10, maxConcurrentJobs: 4, leaseMs: 5_000, misfireGraceMs: 30_000 }; },
  });
  try {
    const startAt = new Date(Date.now() + 20).toISOString();
    const job = await fixture.harness.scheduler.create({
      name: "overlap",
      agentId: "general",
      message: "overlap run",
      schedule: { type: "interval", everyMs: 1_000, startAt },
      overlapPolicy: "allow",
      misfirePolicy: "catch_up",
    });
    await sleep(35);
    await fixture.harness.scheduler.tick();
    await sleep(1_010);
    await fixture.harness.scheduler.tick();
    await sleep(25);
    assert.equal(fixture.harness.scheduler.activeCount(), 2);
    await fixture.harness.scheduler.update(job.id, { enabled: false });
    await fixture.harness.scheduler.drain();
    const stored = await fixture.harness.scheduler.get(job.id);
    assert.equal(stored?.lastStatus, "completed");
  } finally { await fixture.close(); }
});
