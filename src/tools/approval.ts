import type { ApprovalRequestRecord, JsonObject, PermissionContext } from "../types.js";
import type { RuntimeStore } from "../persistence/store.js";
import { id } from "../util/ids.js";
import { JetyError } from "../util/errors.js";
import type { RunEventBus } from "../events/event-bus.js";

export interface ApprovalResolution {
  approved: boolean;
  resolvedBy: string;
  note?: string;
}

export interface ApprovalBroker {
  request(context: PermissionContext, reason: string, signal: AbortSignal): Promise<ApprovalResolution>;
}

interface PendingWaiter {
  resolve: (value: ApprovalResolution) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

export class DurableApprovalBroker implements ApprovalBroker {
  #waiters = new Map<string, PendingWaiter>();

  constructor(
    private readonly store: RuntimeStore,
    private readonly events: RunEventBus,
    private readonly options: {
      timeoutMs: number;
      autoApproveReadOnly?: boolean;
      terminalPrompt?: (approval: ApprovalRequestRecord) => Promise<ApprovalResolution>;
    },
  ) {}

  async request(context: PermissionContext, reason: string, signal: AbortSignal): Promise<ApprovalResolution> {
    if (this.options.autoApproveReadOnly && context.tool.readOnly && context.tool.risk === "low") return { approved: true, resolvedBy: "auto-read-only" };
    const now = new Date();
    const approval: ApprovalRequestRecord = {
      id: id("apr"),
      runId: context.runId,
      sessionId: context.sessionId,
      toolName: context.tool.name,
      arguments: context.arguments,
      reason,
      risk: context.tool.risk,
      status: "pending",
      requestedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.options.timeoutMs).toISOString(),
      metadata: { agentId: context.agentId },
    };
    await this.store.putApproval(approval);
    await this.events.emit(context.runId, context.sessionId, "approval.requested", { approvalId: approval.id, toolName: approval.toolName, reason, risk: approval.risk, arguments: approval.arguments });

    if (this.options.terminalPrompt) {
      const resolution = await this.options.terminalPrompt(approval);
      await this.resolve(approval.id, resolution);
      return resolution;
    }

    return new Promise<ApprovalResolution>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(approval.id);
        this.store.updateApproval(approval.id, { status: "expired", resolvedAt: new Date().toISOString(), resolvedBy: "timeout" }).catch(() => undefined);
        reject(new JetyError("APPROVAL_TIMEOUT", `Approval expired for ${context.tool.name}`, { status: 408 }));
      }, this.options.timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        this.#waiters.delete(approval.id);
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#waiters.set(approval.id, {
        resolve: (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject,
        timer,
      });
    });
  }

  async resolve(approvalId: string, resolution: ApprovalResolution): Promise<void> {
    const approval = await this.store.getApproval(approvalId);
    if (!approval) throw new JetyError("APPROVAL_NOT_FOUND", `Approval not found: ${approvalId}`, { status: 404 });
    if (approval.status !== "pending") throw new JetyError("APPROVAL_ALREADY_RESOLVED", `Approval is already ${approval.status}`, { status: 409 });
    const resolvedAt = new Date().toISOString();
    const metadata: JsonObject = { ...approval.metadata, ...(resolution.note ? { note: resolution.note } : {}) };
    await this.store.updateApproval(approvalId, {
      status: resolution.approved ? "approved" : "denied",
      resolvedAt,
      resolvedBy: resolution.resolvedBy,
      metadata,
    });
    await this.events.emit(approval.runId, approval.sessionId, "approval.resolved", { approvalId, approved: resolution.approved, resolvedBy: resolution.resolvedBy, ...(resolution.note ? { note: resolution.note } : {}) });
    const waiter = this.#waiters.get(approvalId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.#waiters.delete(approvalId);
      waiter.resolve(resolution);
    }
  }

  async pending(runId?: string): Promise<ApprovalRequestRecord[]> {
    return this.store.listPendingApprovals(runId);
  }
}

export class StaticApprovalBroker implements ApprovalBroker {
  constructor(private readonly approved: boolean, private readonly actor = "static-policy") {}
  async request(): Promise<ApprovalResolution> { return { approved: this.approved, resolvedBy: this.actor }; }
}
