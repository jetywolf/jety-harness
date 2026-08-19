import type { AgentRuntime } from "../agents/runtime.js";
import type { RuntimeStore } from "../persistence/store.js";
import type { JsonObject, JsonValue, RunInput, RunRecord, RunResult, ToolSchema } from "../types.js";
import { validateSchema } from "../schema/validator.js";
import { mapConcurrent } from "../util/async.js";
import { asError, errorToJson, JetyError } from "../util/errors.js";
import { id } from "../util/ids.js";

export interface EvalRegexExpectation { pattern: string; flags?: string }
export interface EvalExpectation {
  exactText?: string;
  contains?: string[];
  notContains?: string[];
  regex?: EvalRegexExpectation[];
  jsonSchema?: ToolSchema;
  requiredTools?: string[];
  forbiddenTools?: string[];
  maxCostUsd?: number;
  maxTurns?: number;
  maxToolCalls?: number;
  status?: RunRecord["status"];
}

export interface EvalCase {
  id: string;
  description?: string;
  input: RunInput;
  expect: EvalExpectation;
  metadata?: JsonObject;
}

export interface EvalSuite {
  id: string;
  name: string;
  cases: EvalCase[];
  concurrency?: number;
  failFast?: boolean;
  metadata?: JsonObject;
}

export interface EvalAssertionResult { name: string; passed: boolean; message: string; actual?: JsonValue }
export interface EvalCaseResult {
  id: string;
  caseId: string;
  passed: boolean;
  durationMs: number;
  runId?: string;
  sessionId?: string;
  text?: string;
  run?: RunRecord;
  assertions: EvalAssertionResult[];
  error?: JsonObject;
}
export interface EvalSuiteResult {
  id: string;
  suiteId: string;
  suiteName: string;
  passed: boolean;
  total: number;
  passedCount: number;
  failedCount: number;
  durationMs: number;
  startedAt: string;
  completedAt: string;
  cases: EvalCaseResult[];
  metadata: JsonObject;
}

function assertion(name: string, passed: boolean, message: string, actual?: JsonValue): EvalAssertionResult {
  return { name, passed, message, ...(actual !== undefined ? { actual } : {}) };
}

function validateSuite(suite: EvalSuite): void {
  if (!suite.id?.trim() || !suite.name?.trim()) throw new JetyError("INVALID_EVAL_SUITE", "Eval suite id and name are required", { status: 400 });
  if (!Array.isArray(suite.cases) || suite.cases.length === 0) throw new JetyError("INVALID_EVAL_SUITE", "Eval suite must contain at least one case", { status: 400 });
  const ids = new Set<string>();
  for (const item of suite.cases) {
    if (!item.id?.trim()) throw new JetyError("INVALID_EVAL_CASE", "Every eval case requires an id", { status: 400 });
    if (ids.has(item.id)) throw new JetyError("INVALID_EVAL_CASE", `Duplicate eval case id: ${item.id}`, { status: 400 });
    ids.add(item.id);
    if (!item.input?.agentId || typeof item.input.message !== "string") throw new JetyError("INVALID_EVAL_CASE", `Case ${item.id} requires input.agentId and input.message`, { status: 400 });
  }
}

export class EvalRunner {
  constructor(private readonly runtime: AgentRuntime, private readonly store: RuntimeStore) {}

  async runSuite(suite: EvalSuite, options: { signal?: AbortSignal } = {}): Promise<EvalSuiteResult> {
    validateSuite(suite);
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const cases = suite.failFast
      ? await this.runSequentialFailFast(suite.cases, options.signal)
      : await mapConcurrent(suite.cases, Math.max(1, suite.concurrency ?? 4), (item) => this.runCase(item, options.signal));
    const passedCount = cases.filter((item) => item.passed).length;
    const completedAt = new Date().toISOString();
    return {
      id: id("eval"),
      suiteId: suite.id,
      suiteName: suite.name,
      passed: passedCount === cases.length,
      total: cases.length,
      passedCount,
      failedCount: cases.length - passedCount,
      durationMs: Date.now() - started,
      startedAt,
      completedAt,
      cases,
      metadata: suite.metadata ?? {},
    };
  }

  async runCase(item: EvalCase, signal?: AbortSignal): Promise<EvalCaseResult> {
    const started = Date.now();
    let handle: Awaited<ReturnType<AgentRuntime["start"]>> | undefined;
    let result: RunResult | undefined;
    let thrown: unknown;
    try {
      handle = await this.runtime.start({ ...item.input, metadata: { ...(item.input.metadata ?? {}), evalCaseId: item.id } }, { stream: false, ...(signal ? { signal } : {}) });
      result = await handle.result;
    } catch (error) { thrown = error; }

    const run = handle ? await this.store.getRun(handle.runId) : undefined;
    const events = handle ? await this.store.listEvents(handle.runId, 0, 100_000) : [];
    const tools = events.filter((event) => event.type === "tool.requested").map((event) => String(event.data.toolName ?? ""));
    const text = result?.text ?? (typeof run?.output === "object" && run.output && !Array.isArray(run.output) && typeof run.output.text === "string" ? run.output.text : "");
    const assertions = this.evaluate(item.expect, { text, tools, ...(run ? { run } : {}), ...(thrown !== undefined ? { thrown } : {}) });
    return {
      id: id("evalcase"),
      caseId: item.id,
      passed: assertions.every((entry) => entry.passed),
      durationMs: Date.now() - started,
      ...(handle ? { runId: handle.runId, sessionId: handle.sessionId } : {}),
      ...(text ? { text } : {}),
      ...(run ? { run } : {}),
      assertions,
      ...(thrown ? { error: errorToJson(thrown) } : {}),
    };
  }

  private async runSequentialFailFast(cases: EvalCase[], signal?: AbortSignal): Promise<EvalCaseResult[]> {
    const results: EvalCaseResult[] = [];
    for (const item of cases) {
      signal?.throwIfAborted();
      const result = await this.runCase(item, signal);
      results.push(result);
      if (!result.passed) break;
    }
    return results;
  }

  private evaluate(expect: EvalExpectation, actual: { text: string; run?: RunRecord; tools: string[]; thrown?: unknown }): EvalAssertionResult[] {
    const results: EvalAssertionResult[] = [];
    if (expect.exactText !== undefined) results.push(assertion("exactText", actual.text === expect.exactText, `Expected exact text ${JSON.stringify(expect.exactText)}`, actual.text));
    for (const value of expect.contains ?? []) results.push(assertion(`contains:${value}`, actual.text.includes(value), `Expected output to contain ${JSON.stringify(value)}`, actual.text));
    for (const value of expect.notContains ?? []) results.push(assertion(`notContains:${value}`, !actual.text.includes(value), `Expected output not to contain ${JSON.stringify(value)}`, actual.text));
    for (const value of expect.regex ?? []) {
      let matched = false;
      try { matched = new RegExp(value.pattern, value.flags).test(actual.text); }
      catch (error) { results.push(assertion(`regex:${value.pattern}`, false, `Invalid regex: ${asError(error).message}`)); continue; }
      results.push(assertion(`regex:${value.pattern}`, matched, `Expected output to match /${value.pattern}/${value.flags ?? ""}`, actual.text));
    }
    if (expect.jsonSchema) {
      let parsed: unknown;
      try { parsed = JSON.parse(actual.text); }
      catch { results.push(assertion("jsonSchema", false, "Output is not valid JSON", actual.text)); parsed = undefined; }
      if (parsed !== undefined) {
        const validation = validateSchema(expect.jsonSchema, parsed);
        results.push(assertion("jsonSchema", validation.valid, validation.valid ? "JSON output matched schema" : validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "), parsed as JsonValue));
      }
    }
    for (const name of expect.requiredTools ?? []) results.push(assertion(`requiredTool:${name}`, actual.tools.includes(name), `Expected tool ${name} to be called`, actual.tools));
    for (const name of expect.forbiddenTools ?? []) results.push(assertion(`forbiddenTool:${name}`, !actual.tools.includes(name), `Expected tool ${name} not to be called`, actual.tools));
    if (expect.maxCostUsd !== undefined) results.push(assertion("maxCostUsd", Boolean(actual.run) && actual.run!.cost.totalUsd <= expect.maxCostUsd, `Expected cost <= ${expect.maxCostUsd}`, actual.run?.cost.totalUsd ?? null));
    if (expect.maxTurns !== undefined) results.push(assertion("maxTurns", Boolean(actual.run) && actual.run!.turnCount <= expect.maxTurns, `Expected turns <= ${expect.maxTurns}`, actual.run?.turnCount ?? null));
    if (expect.maxToolCalls !== undefined) results.push(assertion("maxToolCalls", Boolean(actual.run) && actual.run!.toolCallCount <= expect.maxToolCalls, `Expected tool calls <= ${expect.maxToolCalls}`, actual.run?.toolCallCount ?? null));
    const expectedStatus = expect.status ?? "completed";
    results.push(assertion("status", actual.run?.status === expectedStatus, `Expected run status ${expectedStatus}`, actual.run?.status ?? (actual.thrown ? "not-created" : null)));
    return results;
  }
}
