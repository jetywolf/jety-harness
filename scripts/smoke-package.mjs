import assert from "node:assert/strict";
import {
  AnthropicProvider,
  HttpApiServer,
  MockModelProvider,
  OpenAIResponsesProvider,
  PathSandbox,
  createHarness,
  defaultRuntimeConfig,
} from "jety-harness";
import { ModelRouter } from "jety-harness/models/router";

assert.equal(typeof createHarness, "function");
assert.equal(typeof defaultRuntimeConfig, "function");
assert.equal(typeof HttpApiServer, "function");
assert.equal(typeof MockModelProvider, "function");
assert.equal(typeof OpenAIResponsesProvider, "function");
assert.equal(typeof AnthropicProvider, "function");
assert.equal(typeof PathSandbox, "function");
assert.equal(typeof ModelRouter, "function");
console.log("Package exports smoke test: OK");
