import type { JsonObject, RuntimeConfig } from "../types.js";
import { toJsonValue } from "./json.js";

export type LogLevel = RuntimeConfig["logging"]["level"];
const levels: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export class Logger {
  constructor(
    private readonly config: RuntimeConfig["logging"],
    private readonly bindings: JsonObject = {},
  ) {}

  child(bindings: JsonObject): Logger {
    return new Logger(this.config, { ...this.bindings, ...bindings });
  }

  debug(message: string, data: JsonObject = {}): void { this.write("debug", message, data); }
  info(message: string, data: JsonObject = {}): void { this.write("info", message, data); }
  warn(message: string, data: JsonObject = {}): void { this.write("warn", message, data); }
  error(message: string, data: JsonObject = {}): void { this.write("error", message, data); }

  private write(level: LogLevel, message: string, data: JsonObject): void {
    if (levels[level] < levels[this.config.level]) return;
    const record = this.redact({
      timestamp: new Date().toISOString(),
      level,
      message,
      ...this.bindings,
      ...data,
    });
    const output = this.config.json
      ? JSON.stringify(record)
      : `${record.timestamp as string} ${level.toUpperCase().padEnd(5)} ${message}${Object.keys(data).length ? ` ${JSON.stringify(this.redact(data))}` : ""}`;
    // Logs always go to stderr so CLI/API payloads on stdout remain machine-readable.
    process.stderr.write(`${output}\n`);
  }

  private redact(value: JsonObject): JsonObject {
    const keys = new Set(this.config.redactKeys.map((item) => item.toLowerCase()));
    const walk = (input: unknown, key?: string): unknown => {
      if (key && keys.has(key.toLowerCase())) return "[REDACTED]";
      if (Array.isArray(input)) return input.map((item) => walk(item));
      if (input && typeof input === "object") {
        return Object.fromEntries(Object.entries(input).map(([childKey, child]) => [childKey, walk(child, childKey)]));
      }
      return input;
    };
    return toJsonValue(walk(value)) as JsonObject;
  }
}
