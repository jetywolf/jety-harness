import type { JsonObject, RunEvent } from "../types.js";
import type { EventSink } from "../events/event-bus.js";

function metricName(value: string): string { return value.replace(/[^a-zA-Z0-9_:]/g, "_"); }
function escapeLabel(value: string): string { return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"'); }
function labels(input: Record<string, string>): string {
  const entries = Object.entries(input).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? `{${entries.map(([key, value]) => `${metricName(key)}="${escapeLabel(value)}"`).join(",")}}` : "";
}

interface Sample { value: number; help: string; type: "counter" | "gauge" }

export class MetricsCollector implements EventSink {
  #samples = new Map<string, Sample>();
  #runStarted = new Map<string, number>();

  async write(event: RunEvent): Promise<void> {
    this.increment("jety_events_total", { type: event.type }, 1, "Total persisted harness events");
    if (event.type === "run.started") {
      this.#runStarted.set(event.runId, Date.parse(event.timestamp));
      this.increment("jety_active_runs", {}, 1, "Currently active agent runs", "gauge");
    }
    if (["run.completed", "run.failed", "run.cancelled", "run.interrupted"].includes(event.type)) {
      const status = event.type.slice("run.".length);
      this.increment("jety_runs_total", { status }, 1, "Agent runs by terminal status");
      this.increment("jety_active_runs", {}, -1, "Currently active agent runs", "gauge", true);
      const started = this.#runStarted.get(event.runId);
      const durationMs = typeof event.data.durationMs === "number" ? event.data.durationMs : started ? Date.parse(event.timestamp) - started : undefined;
      if (durationMs !== undefined) this.observe("jety_run_duration_seconds", {}, durationMs / 1_000, "Agent run wall-clock duration");
      this.#runStarted.delete(event.runId);
    }
    if (event.type === "model.responded") {
      const usage = event.data.usage;
      if (usage && typeof usage === "object" && !Array.isArray(usage)) {
        const record = usage as JsonObject;
        if (typeof record.inputTokens === "number") this.increment("jety_model_tokens_total", { direction: "input", provider: String(event.data.providerId ?? "unknown"), model: String(event.data.model ?? "unknown") }, record.inputTokens, "Model tokens processed");
        if (typeof record.outputTokens === "number") this.increment("jety_model_tokens_total", { direction: "output", provider: String(event.data.providerId ?? "unknown"), model: String(event.data.model ?? "unknown") }, record.outputTokens, "Model tokens processed");
      }
      const cost = event.data.cost;
      if (cost && typeof cost === "object" && !Array.isArray(cost) && typeof (cost as JsonObject).totalUsd === "number") this.increment("jety_model_cost_usd_total", { provider: String(event.data.providerId ?? "unknown"), model: String(event.data.model ?? "unknown") }, Number((cost as JsonObject).totalUsd), "Estimated model cost in USD");
    }
    if (event.type === "tool.completed" || event.type === "tool.failed" || event.type === "tool.denied") {
      const status = event.type.slice("tool.".length);
      const tool = String(event.data.toolName ?? "unknown");
      this.increment("jety_tool_calls_total", { tool, status }, 1, "Tool calls by status");
      if (typeof event.data.durationMs === "number") this.observe("jety_tool_duration_seconds", { tool }, event.data.durationMs / 1_000, "Tool execution duration");
    }
    if (event.type === "approval.requested") this.increment("jety_approvals_total", { status: "requested" }, 1, "Human approval decisions");
    if (event.type === "approval.resolved") this.increment("jety_approvals_total", { status: event.data.approved === true ? "approved" : event.data.expired === true ? "expired" : "denied" }, 1, "Human approval decisions");
    if (event.type === "security.warning") this.increment("jety_security_warnings_total", { kind: String(event.data.kind ?? "unknown") }, 1, "Security warning signals");
    if (event.type.startsWith("scheduler.job_")) this.increment("jety_scheduled_jobs_total", { status: event.type.slice("scheduler.job_".length) }, 1, "Scheduled job executions");
  }

  snapshot(): JsonObject {
    const output: JsonObject = {};
    for (const [key, sample] of this.#samples) output[key] = sample.value;
    return output;
  }

  renderPrometheus(): string {
    const byName = new Map<string, Array<[string, Sample]>>();
    for (const [key, sample] of this.#samples) {
      const name = key.split("{")[0]!;
      const group = byName.get(name) ?? [];
      group.push([key, sample]);
      byName.set(name, group);
    }
    const lines: string[] = [];
    for (const [name, samples] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const first = samples[0]![1];
      lines.push(`# HELP ${name} ${first.help}`, `# TYPE ${name} ${first.type}`);
      for (const [key, sample] of samples.sort(([a], [b]) => a.localeCompare(b))) lines.push(`${key} ${Number.isFinite(sample.value) ? sample.value : 0}`);
    }
    return `${lines.join("\n")}\n`;
  }

  private observe(name: string, labels_: Record<string, string>, value: number, help: string): void {
    this.increment(`${name}_sum`, labels_, value, `${help} sum`);
    this.increment(`${name}_count`, labels_, 1, `${help} count`);
  }

  private increment(name: string, labels_: Record<string, string>, amount: number, help: string, type: Sample["type"] = "counter", clampZero = false): void {
    const key = `${metricName(name)}${labels(labels_)}`;
    const existing = this.#samples.get(key);
    const value = (existing?.value ?? 0) + amount;
    this.#samples.set(key, { value: clampZero ? Math.max(0, value) : value, help, type });
  }
}
