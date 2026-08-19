import test from "node:test";
import assert from "node:assert/strict";
import { applySchemaDefaults, validateSchema } from "../src/schema/validator.js";
import type { ToolSchema } from "../src/types.js";

const schema: ToolSchema = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 2 },
    count: { type: "integer", minimum: 1, default: 3 },
    mode: { type: "string", enum: ["safe", "fast"], default: "safe" },
  },
  required: ["name", "count", "mode"],
  additionalProperties: false,
};

test("schema validator enforces strict object constraints and defaults", () => {
  const defaulted = applySchemaDefaults(schema, { name: "ok" });
  assert.deepEqual(defaulted, { name: "ok", count: 3, mode: "safe" });
  assert.equal(validateSchema(schema, defaulted).valid, true);
  const invalid = validateSchema(schema, { name: "x", count: 0, mode: "bad", extra: true });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.issues.some((issue) => issue.keyword === "additionalProperties"));
  assert.ok(invalid.issues.some((issue) => issue.keyword === "minLength"));
  assert.ok(invalid.issues.some((issue) => issue.keyword === "minimum"));
});
