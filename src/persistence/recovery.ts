import type { RuntimeStore } from "./store.js";
import type { RunEventBus } from "../events/event-bus.js";
import type { Logger } from "../util/logger.js";

export async function recoverInterruptedState(store: RuntimeStore, events: RunEventBus, logger: Logger): Promise<{ runs: number; approvals: number }> {
  const now = new Date().toISOString();
  const abandoned = await store.listRunsByStatus(["queued", "running", "waiting_approval"]);
  for (const run of abandoned) {
    await store.updateRun(run.id, {
      status: "interrupted",
      completedAt: now,
      updatedAt: now,
      error: { code: "PROCESS_RESTART", message: "The harness process stopped before this run reached a terminal state. Side-effectful operations are not replayed automatically." },
    });
    await events.emit(run.id, run.sessionId, "run.interrupted", { reason: "process_restart", previousStatus: run.status });
  }
  const approvals = await store.listPendingApprovals();
  for (const approval of approvals) {
    await store.updateApproval(approval.id, { status: "expired", resolvedAt: now, resolvedBy: "process-recovery", metadata: { ...approval.metadata, recoveryReason: "process_restart" } });
    await events.emit(approval.runId, approval.sessionId, "approval.resolved", { approvalId: approval.id, approved: false, expired: true, resolvedBy: "process-recovery" });
  }
  if (abandoned.length || approvals.length) logger.warn("Recovered interrupted state", { runs: abandoned.length, approvals: approvals.length });
  return { runs: abandoned.length, approvals: approvals.length };
}
