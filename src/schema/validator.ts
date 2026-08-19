import type { JsonValue, ToolSchema } from "../types.js";
import { stableStringify } from "../util/json.js";

export interface ValidationIssue {
  path: string;
  keyword: string;
  message: string;
  expected?: unknown;
  actual?: unknown;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}

const formatValidators: Record<string, (value: string) => boolean> = {
  "date-time": (value) => !Number.isNaN(Date.parse(value)),
  date: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)),
  time: (value) => /^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value),
  email: (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
  hostname: (value) => /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(value),
  ipv4: (value) => {
    const parts = value.split(".");
    return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  },
  uri: (value) => {
    try { new URL(value); return true; } catch { return false; }
  },
  uuid: (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value),
};

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && Number.isInteger(value)) return "integer";
  return typeof value;
}

function acceptsType(schemaType: string | string[] | undefined, value: unknown): boolean {
  if (!schemaType) return true;
  const types = Array.isArray(schemaType) ? schemaType : [schemaType];
  const actual = typeOf(value);
  return types.some((expected) => expected === actual || (expected === "number" && actual === "integer") || (expected === "object" && actual === "object"));
}

function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

export function validateSchema(schema: ToolSchema, value: unknown, path = "$", issues: ValidationIssue[] = []): ValidationResult {
  if (schema.anyOf) {
    const candidates = schema.anyOf.map((candidate) => validateSchema(candidate, value, path, []));
    if (!candidates.some((candidate) => candidate.valid)) {
      issues.push({ path, keyword: "anyOf", message: "Value does not match any allowed schema" });
      return { valid: false, issues };
    }
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((candidate) => validateSchema(candidate, value, path, []).valid).length;
    if (matches !== 1) issues.push({ path, keyword: "oneOf", message: `Value must match exactly one schema; matched ${matches}` });
  }
  if (schema.allOf) {
    for (const candidate of schema.allOf) validateSchema(candidate, value, path, issues);
  }
  if (schema.not && validateSchema(schema.not, value, path, []).valid) {
    issues.push({ path, keyword: "not", message: "Value matches a forbidden schema" });
  }
  if (!acceptsType(schema.type, value)) {
    issues.push({ path, keyword: "type", message: `Expected ${String(schema.type)}, got ${typeOf(value)}`, expected: schema.type, actual: typeOf(value) });
    return { valid: false, issues };
  }
  if (schema.const !== undefined && !deepEqual(schema.const, value)) {
    issues.push({ path, keyword: "const", message: "Value does not equal the required constant", expected: schema.const, actual: value });
  }
  if (schema.enum && !schema.enum.some((candidate) => deepEqual(candidate, value))) {
    issues.push({ path, keyword: "enum", message: "Value is not in the allowed set", expected: schema.enum, actual: value });
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) issues.push({ path, keyword: "minLength", message: `String must contain at least ${schema.minLength} characters` });
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) issues.push({ path, keyword: "maxLength", message: `String must contain no more than ${schema.maxLength} characters` });
    if (schema.pattern) {
      try {
        if (!new RegExp(schema.pattern, "u").test(value)) issues.push({ path, keyword: "pattern", message: `String does not match /${schema.pattern}/` });
      } catch {
        issues.push({ path, keyword: "pattern", message: `Schema contains an invalid regular expression: ${schema.pattern}` });
      }
    }
    const formatValidator = schema.format ? formatValidators[schema.format] : undefined;
    if (schema.format && formatValidator && !formatValidator(value)) {
      issues.push({ path, keyword: "format", message: `String is not a valid ${schema.format}` });
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) issues.push({ path, keyword: "minimum", message: `Number must be >= ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) issues.push({ path, keyword: "maximum", message: `Number must be <= ${schema.maximum}` });
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) issues.push({ path, keyword: "exclusiveMinimum", message: `Number must be > ${schema.exclusiveMinimum}` });
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) issues.push({ path, keyword: "exclusiveMaximum", message: `Number must be < ${schema.exclusiveMaximum}` });
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) issues.push({ path, keyword: "minItems", message: `Array must contain at least ${schema.minItems} items` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) issues.push({ path, keyword: "maxItems", message: `Array must contain no more than ${schema.maxItems} items` });
    if (schema.uniqueItems) {
      const serialized = value.map(stableStringify);
      if (new Set(serialized).size !== value.length) issues.push({ path, keyword: "uniqueItems", message: "Array items must be unique" });
    }
    schema.prefixItems?.forEach((itemSchema, index) => {
      if (index < value.length) validateSchema(itemSchema, value[index], `${path}[${index}]`, issues);
    });
    if (schema.items) {
      value.forEach((item, index) => validateSchema(schema.items!, item, `${path}[${index}]`, issues));
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) issues.push({ path, keyword: "minProperties", message: `Object must have at least ${schema.minProperties} properties` });
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) issues.push({ path, keyword: "maxProperties", message: `Object must have no more than ${schema.maxProperties} properties` });
    for (const required of schema.required ?? []) {
      if (!(required in record)) issues.push({ path: `${path}.${required}`, keyword: "required", message: "Required property is missing" });
    }
    for (const [key, child] of Object.entries(record)) {
      const childSchema = schema.properties?.[key];
      if (childSchema) validateSchema(childSchema, child, `${path}.${key}`, issues);
      else if (schema.additionalProperties === false) issues.push({ path: `${path}.${key}`, keyword: "additionalProperties", message: "Additional property is not allowed" });
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object") validateSchema(schema.additionalProperties, child, `${path}.${key}`, issues);
    }
  }
  return { valid: issues.length === 0, issues };
}

export function applySchemaDefaults(schema: ToolSchema, value: JsonValue | undefined): JsonValue | undefined {
  if (value === undefined && schema.default !== undefined) return structuredClone(schema.default);
  if (value === null || value === undefined) return value;
  if (Array.isArray(value) && schema.items) return value.map((item) => applySchemaDefaults(schema.items!, item) ?? null);
  if (typeof value === "object" && !Array.isArray(value)) {
    const output = { ...value } as Record<string, JsonValue>;
    for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
      const next = applySchemaDefaults(childSchema, output[key]);
      if (next !== undefined) output[key] = next;
    }
    return output;
  }
  return value;
}
