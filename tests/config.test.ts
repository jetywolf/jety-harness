import assert from "node:assert/strict";
import test from "node:test";
import { defaultRuntimeConfig, validateConfig } from "../src/config/loader.js";

test("configuration validation catches cross-reference and scheduler errors", () => {
  const valid = defaultRuntimeConfig("/tmp/jety-config-test");
  assert.doesNotThrow(() => validateConfig(valid));

  const badProvider = structuredClone(valid);
  badProvider.agents[0]!.modelPolicy.candidates[0]!.providerId = "missing";
  assert.throws(() => validateConfig(badProvider), /unknown provider/);

  const badScheduler = structuredClone(valid);
  badScheduler.scheduler = { enabled: true, pollIntervalMs: 1_000, maxConcurrentJobs: 1, leaseMs: 1_000 };
  assert.throws(() => validateConfig(badScheduler), /at least twice/);
});
