import type { JsonObject } from "../types.js";

export class JetyError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retriable: boolean;
  readonly details: JsonObject;

  constructor(code: string, message: string, options: { status?: number; retriable?: boolean; details?: JsonObject; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "JetyError";
    this.code = code;
    this.status = options.status ?? 500;
    this.retriable = options.retriable ?? false;
    this.details = options.details ?? {};
  }
}

export function asError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === "string") return new Error(value);
  try {
    return new Error(JSON.stringify(value));
  } catch {
    return new Error(String(value));
  }
}

export function errorToJson(value: unknown): JsonObject {
  const error = asError(value);
  const base: JsonObject = {
    name: error.name,
    message: error.message,
  };
  if (error instanceof JetyError) {
    base.code = error.code;
    base.status = error.status;
    base.retriable = error.retriable;
    base.details = error.details;
  }
  if (error.stack) base.stack = error.stack;
  return base;
}
