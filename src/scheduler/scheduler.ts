import type { JsonObject, JobSchedule, ScheduledAgentJob } from "../types.js";
import type { AgentRuntime } from "../agents/runtime.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { RunEventBus } from "../events/event-bus.js";
import type { Logger } from "../util/logger.js";
import { SqliteSchedulerStore } from "./store.js";
import { nextCronOccurrence, parseCron } from "./cron.js";
import { compactId, id } from "../util/ids.js";
import { asError } from "../util/errors.js";

export function nextScheduledAt(schedule: JobSchedule, after = new Date()): Date | undefined {
  if (schedule.type === "once") {
    const date = new Date(schedule.at);
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid once schedule: ${schedule.at}`);
    return date > after ? date : undefined;
  }
  if (schedule.type === "interval") {
    if (!Number.isFinite(schedule.everyMs) || schedule.everyMs < 1_000) throw new Error("Interval schedules require everyMs >= 1000");
    const anchorDate = new Date(schedule.startAt ?? after.toISOString());
    if (Number.isNaN(anchorDate.getTime())) throw new Error(`Invalid interval startAt: ${schedule.startAt}`);
    const anchor = anchorDate.getTime();
    const afterMs = after.getTime();
    if (anchor > afterMs) return new Date(anchor);
    const steps = Math.floor((afterMs - anchor) / schedule.everyMs) + 1;
    return new Date(anchor + steps * schedule.everyMs);
  }
  parseCron(schedule.expression);
  return nextCronOccurrence(schedule.expression, after);
}

function renderMessage(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{\s*(scheduledAt|jobId|jobName)\s*\}\}/g, (_match, key: string) => values[key] ?? "");
}

function nextOrCurrent(next: Date | undefined, scheduledAt: string): string {
  return next?.toISOString() ?? scheduledAt;
}

type RuntimeHandle = Awaited<ReturnType<AgentRuntime["start"]>>;

export class RunScheduler {
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;
  #active = new Set<Promise<void>>();
  readonly ownerId = compactId("scheduler");

  constructor(
    readonly store: SqliteSchedulerStore,
    private readonly runtime: AgentRuntime,
    private readonly agents: AgentRegistry,
    private readonly events: RunEventBus,
    private readonly logger: Logger,
    private readonly options: { pollIntervalMs: number; maxConcurrentJobs: number; leaseMs: number; misfireGraceMs?: number },
  ) {}

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.tick(), this.options.pollIntervalMs);
    this.#timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async close(): Promise<void> {
    this.stop();
    await this.drain();
  }

  async drain(): Promise<void> {
    while (this.#active.size > 0) await Promise.allSettled([...this.#active]);
  }

  activeCount(): number { return this.#active.size; }

  async create(input: {
    name: string;
    agentId: string;
    message: string;
    schedule: JobSchedule;
    userId?: string;
    workspaceId?: string;
    misfirePolicy?: ScheduledAgentJob["misfirePolicy"];
    overlapPolicy?: ScheduledAgentJob["overlapPolicy"];
    maxFailures?: number;
    enabled?: boolean;
    metadata?: JsonObject;
  }): Promise<ScheduledAgentJob> {
    this.agents.require(input.agentId);
    if (!input.name.trim()) throw new Error("Scheduled job name is required");
    if (!input.message.trim()) throw new Error("Scheduled job message is required");
    const maxFailures = input.maxFailures ?? 10;
    if (!Number.isInteger(maxFailures) || maxFailures < 1) throw new Error("maxFailures must be a positive integer");
    const now = new Date();
    const next = nextScheduledAt(input.schedule, new Date(now.getTime() - 60_000));
    if (!next) throw new Error("Schedule has no future occurrence");
    const timestamp = now.toISOString();
    const job: ScheduledAgentJob = {
      id: id("job"),
      name: input.name.trim(),
      agentId: input.agentId,
      message: input.message,
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      schedule: input.schedule,
      misfirePolicy: input.misfirePolicy ?? "fire_once",
      overlapPolicy: input.overlapPolicy ?? "skip",
      enabled: input.enabled ?? true,
      nextRunAt: next.toISOString(),
      failureCount: 0,
      maxFailures,
      metadata: input.metadata ?? {},
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await this.store.put(job);
    return job;
  }

  async update(
    id_: string,
    patch: Partial<Pick<ScheduledAgentJob, "name" | "agentId" | "message" | "userId" | "workspaceId" | "schedule" | "misfirePolicy" | "overlapPolicy" | "enabled" | "maxFailures" | "metadata">>,
  ): Promise<ScheduledAgentJob> {
    const existing = await this.store.get(id_);
    if (!existing) throw new Error(`Scheduled job not found: ${id_}`);
    const agentId = patch.agentId ?? existing.agentId;
    this.agents.require(agentId);
    const name = patch.name ?? existing.name;
    const message = patch.message ?? existing.message;
    if (!name.trim()) throw new Error("Scheduled job name is required");
    if (!message.trim()) throw new Error("Scheduled job message is required");
    const maxFailures = patch.maxFailures ?? existing.maxFailures;
    if (!Number.isInteger(maxFailures) || maxFailures < 1) throw new Error("maxFailures must be a positive integer");
    const schedule = patch.schedule ?? existing.schedule;
    const next = patch.schedule ? nextScheduledAt(schedule, new Date(Date.now() - 60_000)) : new Date(existing.nextRunAt);
    if (!next || Number.isNaN(next.getTime())) throw new Error("Schedule has no future occurrence");
    const job: ScheduledAgentJob = {
      id: existing.id,
      name: name.trim(),
      agentId,
      message,
      ...(patch.userId !== undefined ? { userId: patch.userId } : existing.userId ? { userId: existing.userId } : {}),
      ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : existing.workspaceId ? { workspaceId: existing.workspaceId } : {}),
      schedule,
      misfirePolicy: patch.misfirePolicy ?? existing.misfirePolicy,
      overlapPolicy: patch.overlapPolicy ?? existing.overlapPolicy,
      enabled: patch.enabled ?? existing.enabled,
      nextRunAt: next.toISOString(),
      ...(existing.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
      ...(existing.lastRunId ? { lastRunId: existing.lastRunId } : {}),
      ...(existing.lastStatus ? { lastStatus: existing.lastStatus } : {}),
      failureCount: existing.failureCount,
      maxFailures,
      metadata: patch.metadata ?? existing.metadata,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    };
    await this.store.put(job);
    return job;
  }

  get(id_: string): Promise<ScheduledAgentJob | undefined> { return this.store.get(id_); }
  list(options: { enabled?: boolean; limit?: number; offset?: number } = {}): Promise<ScheduledAgentJob[]> { return this.store.list(options); }
  delete(id_: string): Promise<boolean> { return this.store.delete(id_); }

  async runNow(id_: string): Promise<string> {
    const job = await this.store.get(id_);
    if (!job) throw new Error(`Scheduled job not found: ${id_}`);
    const result = await this.executeJob(job, new Date().toISOString(), false);
    return result ?? "";
  }

  async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const available = Math.max(0, this.options.maxConcurrentJobs - this.#active.size);
      if (available === 0) return;
      const now = new Date().toISOString();
      const jobs = await this.store.claimDue(this.ownerId, now, available, this.options.leaseMs);
      for (const job of jobs) this.launch(job, job.nextRunAt);
    } catch (error) {
      this.logger.error("Scheduler tick failed", { error: asError(error).message });
    } finally {
      this.#ticking = false;
    }
  }

  private launch(job: ScheduledAgentJob, scheduledAt: string): void {
    let task: Promise<void>;
    task = this.executeJob(job, scheduledAt, true)
      .then(() => undefined)
      .catch((error: unknown) => this.logger.error("Unhandled scheduled invocation error", { jobId: job.id, error: asError(error).message }))
      .finally(() => this.#active.delete(task));
    this.#active.add(task);
  }

  private async executeJob(job: ScheduledAgentJob, scheduledAt: string, updateSchedule: boolean): Promise<string | undefined> {
    const actualStart = new Date().toISOString();
    const misfireMs = Date.parse(actualStart) - Date.parse(scheduledAt);
    const misfireGraceMs = this.options.misfireGraceMs ?? Math.max(30_000, this.options.pollIntervalMs * 2);

    if (updateSchedule && job.misfirePolicy === "skip" && misfireMs > misfireGraceMs) {
      const next = job.schedule.type === "once" ? undefined : nextScheduledAt(job.schedule, new Date());
      const completed = await this.store.complete(job.id, this.ownerId, {
        enabled: job.schedule.type !== "once" && Boolean(next),
        nextRunAt: nextOrCurrent(next, scheduledAt),
        lastRunAt: actualStart,
        lastStatus: "cancelled",
        failureCount: job.failureCount,
        metadata: { lastSkipReason: `Misfire exceeded ${misfireGraceMs}ms grace`, lastMisfireMs: misfireMs },
      });
      if (!completed) this.logger.warn("Could not persist skipped scheduled job because its lease was lost", { jobId: job.id });
      else this.logger.info("Skipped misfired scheduled job", { jobId: job.id, scheduledAt, misfireMs });
      return undefined;
    }

    let handle: RuntimeHandle | undefined;
    let leaseTimer: NodeJS.Timeout | undefined;
    let releasedBeforeRun = false;
    try {
      if (updateSchedule && job.overlapPolicy === "allow") {
        const next = this.nextAfterRun(job, scheduledAt);
        releasedBeforeRun = await this.store.advanceAndRelease(job.id, this.ownerId, {
          enabled: job.schedule.type !== "once" && Boolean(next),
          nextRunAt: nextOrCurrent(next, scheduledAt),
          lastRunAt: actualStart,
        });
        if (!releasedBeforeRun) throw new Error("Scheduler lease was lost before invocation started");
      } else if (updateSchedule) {
        const heartbeatMs = Math.max(1_000, Math.floor(this.options.leaseMs / 3));
        leaseTimer = setInterval(() => {
          const lockedUntil = new Date(Date.now() + this.options.leaseMs).toISOString();
          void this.store.extendLease(job.id, this.ownerId, lockedUntil).then((extended) => {
            if (!extended && handle) this.runtime.cancel(handle.runId, "Scheduler lease lost");
          }).catch((error: unknown) => this.logger.warn("Scheduler lease renewal failed", { jobId: job.id, error: asError(error).message }));
        }, heartbeatMs);
        leaseTimer.unref();
      }

      handle = await this.runtime.start({
        agentId: job.agentId,
        message: renderMessage(job.message, { scheduledAt, jobId: job.id, jobName: job.name }),
        ...(job.userId ? { userId: job.userId } : {}),
        ...(job.workspaceId ? { workspaceId: job.workspaceId } : {}),
        metadata: { ...job.metadata, scheduledJobId: job.id, scheduledAt },
      }, { stream: false });
      await this.events.emit(handle.runId, handle.sessionId, "scheduler.job_started", { jobId: job.id, scheduledAt, actualStart });
      const result = await handle.result;
      const completedAt = new Date().toISOString();
      await this.events.emit(result.run.id, result.session.id, "scheduler.job_completed", { jobId: job.id, scheduledAt, actualStart, completedAt });

      if (!updateSchedule || releasedBeforeRun) {
        await this.store.recordResult(job.id, { lastRunAt: completedAt, lastRunId: result.run.id, lastStatus: "completed", failed: false });
      } else {
        const next = this.nextAfterRun(job, scheduledAt);
        const completed = await this.store.complete(job.id, this.ownerId, {
          enabled: job.schedule.type !== "once" && Boolean(next),
          nextRunAt: nextOrCurrent(next, scheduledAt),
          lastRunAt: completedAt,
          lastRunId: result.run.id,
          lastStatus: "completed",
          failureCount: 0,
        });
        if (!completed) this.logger.warn("Scheduled result completed after its lease was lost", { jobId: job.id, runId: result.run.id });
      }
      return result.run.id;
    } catch (error) {
      const occurredAt = new Date().toISOString();
      const failureCount = job.failureCount + 1;
      const disabled = failureCount >= job.maxFailures || job.schedule.type === "once";
      const retryAt = new Date(Date.now() + Math.min(60 * 60_000, 2 ** Math.min(failureCount, 10) * 1_000));
      if (handle) {
        await this.events.emit(handle.runId, handle.sessionId, "scheduler.job_failed", {
          jobId: job.id,
          scheduledAt,
          actualStart,
          failedAt: occurredAt,
          error: asError(error).message,
        }).catch(() => undefined);
      }
      if (!updateSchedule || releasedBeforeRun) {
        await this.store.recordResult(job.id, {
          lastRunAt: occurredAt,
          ...(handle ? { lastRunId: handle.runId } : {}),
          lastStatus: "failed",
          failed: true,
          metadata: { lastError: asError(error).message },
        }).catch(() => undefined);
      } else {
        await this.store.complete(job.id, this.ownerId, {
          enabled: !disabled,
          nextRunAt: retryAt.toISOString(),
          lastRunAt: occurredAt,
          ...(handle ? { lastRunId: handle.runId } : {}),
          lastStatus: "failed",
          failureCount,
          metadata: { lastError: asError(error).message },
        }).catch(() => undefined);
      }
      this.logger.error("Scheduled job failed", { jobId: job.id, error: asError(error).message, failureCount });
      return undefined;
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
    }
  }

  private nextAfterRun(job: ScheduledAgentJob, scheduledAt: string): Date | undefined {
    if (job.schedule.type === "once") return undefined;
    const base = job.misfirePolicy === "catch_up" ? new Date(scheduledAt) : new Date();
    return nextScheduledAt(job.schedule, base);
  }
}
