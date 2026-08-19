import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JsonObject, ScheduledAgentJob } from "../types.js";

interface Row { [key: string]: unknown }
function parse<T>(value: unknown, fallback: T): T { try { return typeof value === "string" ? JSON.parse(value) as T : fallback; } catch { return fallback; } }
function optional(value: unknown): string | undefined { return typeof value === "string" && value ? value : undefined; }
function toJob(row: Row): ScheduledAgentJob {
  const userId = optional(row.user_id); const workspaceId = optional(row.workspace_id); const lastRunAt = optional(row.last_run_at); const lastRunId = optional(row.last_run_id); const lastStatus = optional(row.last_status); const lockOwner = optional(row.lock_owner); const lockedUntil = optional(row.locked_until);
  return {
    id: String(row.id), name: String(row.name), agentId: String(row.agent_id), message: String(row.message),
    ...(userId ? { userId } : {}), ...(workspaceId ? { workspaceId } : {}),
    schedule: parse<ScheduledAgentJob["schedule"]>(row.schedule_json, { type: "once", at: String(row.next_run_at) }),
    misfirePolicy: row.misfire_policy as ScheduledAgentJob["misfirePolicy"], overlapPolicy: row.overlap_policy as ScheduledAgentJob["overlapPolicy"],
    enabled: Number(row.enabled) === 1, nextRunAt: String(row.next_run_at), ...(lastRunAt ? { lastRunAt } : {}),
    ...(lastRunId ? { lastRunId } : {}), ...(lastStatus ? { lastStatus: lastStatus as NonNullable<ScheduledAgentJob["lastStatus"]> } : {}),
    failureCount: Number(row.failure_count), maxFailures: Number(row.max_failures),
    ...(lockOwner ? { lockOwner } : {}), ...(lockedUntil ? { lockedUntil } : {}),
    metadata: parse<JsonObject>(row.metadata_json, {}), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

export class SqliteSchedulerStore {
  #db: DatabaseSync | undefined;
  constructor(readonly filename: string) {}
  private get db(): DatabaseSync { if (!this.#db) throw new Error("Scheduler store is not initialized"); return this.#db; }

  async initialize(): Promise<void> {
    await mkdir(path.dirname(path.resolve(this.filename)), { recursive: true });
    this.#db = new DatabaseSync(this.filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS scheduled_agent_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        message TEXT NOT NULL,
        user_id TEXT,
        workspace_id TEXT,
        schedule_json TEXT NOT NULL,
        misfire_policy TEXT NOT NULL,
        overlap_policy TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        next_run_at TEXT NOT NULL,
        last_run_at TEXT,
        last_run_id TEXT,
        last_status TEXT,
        failure_count INTEGER NOT NULL,
        max_failures INTEGER NOT NULL,
        lock_owner TEXT,
        locked_until TEXT,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS scheduled_jobs_due_idx ON scheduled_agent_jobs(enabled, next_run_at, locked_until);
    `);
  }

  async close(): Promise<void> { this.#db?.close(); this.#db = undefined; }

  async put(job: ScheduledAgentJob): Promise<void> {
    this.db.prepare(`INSERT INTO scheduled_agent_jobs(id,name,agent_id,message,user_id,workspace_id,schedule_json,misfire_policy,overlap_policy,enabled,next_run_at,last_run_at,last_run_id,last_status,failure_count,max_failures,lock_owner,locked_until,metadata_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,agent_id=excluded.agent_id,message=excluded.message,user_id=excluded.user_id,workspace_id=excluded.workspace_id,schedule_json=excluded.schedule_json,misfire_policy=excluded.misfire_policy,overlap_policy=excluded.overlap_policy,enabled=excluded.enabled,next_run_at=excluded.next_run_at,last_run_at=excluded.last_run_at,last_run_id=excluded.last_run_id,last_status=excluded.last_status,failure_count=excluded.failure_count,max_failures=excluded.max_failures,lock_owner=excluded.lock_owner,locked_until=excluded.locked_until,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`)
      .run(job.id,job.name,job.agentId,job.message,job.userId??null,job.workspaceId??null,JSON.stringify(job.schedule),job.misfirePolicy,job.overlapPolicy,job.enabled?1:0,job.nextRunAt,job.lastRunAt??null,job.lastRunId??null,job.lastStatus??null,job.failureCount,job.maxFailures,job.lockOwner??null,job.lockedUntil??null,JSON.stringify(job.metadata),job.createdAt,job.updatedAt);
  }

  async get(id: string): Promise<ScheduledAgentJob | undefined> { const row=this.db.prepare("SELECT * FROM scheduled_agent_jobs WHERE id=?").get(id) as Row|undefined; return row?toJob(row):undefined; }
  async list(options: { enabled?: boolean; limit?: number; offset?: number } = {}): Promise<ScheduledAgentJob[]> {
    const where=options.enabled===undefined?"":"WHERE enabled=?"; const params:Array<number> = options.enabled===undefined?[]:[options.enabled?1:0];
    return (this.db.prepare(`SELECT * FROM scheduled_agent_jobs ${where} ORDER BY next_run_at LIMIT ? OFFSET ?`).all(...params,options.limit??100,options.offset??0) as Row[]).map(toJob);
  }
  async delete(id: string): Promise<boolean> { return Number(this.db.prepare("DELETE FROM scheduled_agent_jobs WHERE id=?").run(id).changes)>0; }

  async claimDue(owner: string, now: string, limit: number, leaseMs: number): Promise<ScheduledAgentJob[]> {
    if (limit <= 0) return [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows=this.db.prepare("SELECT * FROM scheduled_agent_jobs WHERE enabled=1 AND next_run_at<=? AND (locked_until IS NULL OR locked_until<?) ORDER BY next_run_at LIMIT ?").all(now,now,limit) as Row[];
      const lockedUntil=new Date(Date.parse(now)+leaseMs).toISOString();
      const update=this.db.prepare("UPDATE scheduled_agent_jobs SET lock_owner=?,locked_until=?,updated_at=? WHERE id=? AND (locked_until IS NULL OR locked_until<?)");
      const claimed:ScheduledAgentJob[]=[];
      for(const row of rows){ const result=update.run(owner,lockedUntil,now,String(row.id),now); if(Number(result.changes)>0) claimed.push({...toJob(row),lockOwner:owner,lockedUntil,updatedAt:now}); }
      this.db.exec("COMMIT"); return claimed;
    } catch(error){ this.db.exec("ROLLBACK"); throw error; }
  }

  async extendLease(id: string, owner: string, lockedUntil: string): Promise<boolean> {
    const result = this.db.prepare("UPDATE scheduled_agent_jobs SET locked_until=?,updated_at=? WHERE id=? AND lock_owner=?").run(lockedUntil,new Date().toISOString(),id,owner);
    return Number(result.changes)>0;
  }

  /** Advance the durable cursor and release the lease before an overlap-allowed invocation starts. */
  async advanceAndRelease(id: string, owner: string, patch: { enabled: boolean; nextRunAt: string; lastRunAt: string }): Promise<boolean> {
    const result = this.db.prepare("UPDATE scheduled_agent_jobs SET enabled=?,next_run_at=?,last_run_at=?,lock_owner=NULL,locked_until=NULL,updated_at=? WHERE id=? AND lock_owner=?")
      .run(patch.enabled?1:0,patch.nextRunAt,patch.lastRunAt,patch.lastRunAt,id,owner);
    return Number(result.changes)>0;
  }

  async complete(id: string, owner: string, patch: { enabled: boolean; nextRunAt: string; lastRunAt: string; lastRunId?: string; lastStatus: NonNullable<ScheduledAgentJob["lastStatus"]>; failureCount: number; metadata?: JsonObject }): Promise<boolean> {
    const result = this.db.prepare("UPDATE scheduled_agent_jobs SET enabled=?,next_run_at=?,last_run_at=?,last_run_id=?,last_status=?,failure_count=?,lock_owner=NULL,locked_until=NULL,metadata_json=CASE WHEN ? IS NULL THEN metadata_json ELSE json_patch(metadata_json,?) END,updated_at=? WHERE id=? AND lock_owner=?")
      .run(patch.enabled?1:0,patch.nextRunAt,patch.lastRunAt,patch.lastRunId??null,patch.lastStatus,patch.failureCount,patch.metadata?JSON.stringify(patch.metadata):null,patch.metadata?JSON.stringify(patch.metadata):null,patch.lastRunAt,id,owner);
    return Number(result.changes)>0;
  }

  /** Record an invocation result without touching the next-run cursor or an unrelated lease. */
  async recordResult(id: string, patch: { lastRunAt: string; lastRunId?: string; lastStatus: NonNullable<ScheduledAgentJob["lastStatus"]>; failed: boolean; metadata?: JsonObject }): Promise<ScheduledAgentJob | undefined> {
    const metadata = patch.metadata ? JSON.stringify(patch.metadata) : null;
    if (patch.failed) {
      this.db.prepare(`UPDATE scheduled_agent_jobs
        SET last_run_at=?,last_run_id=?,last_status=?,failure_count=failure_count+1,
            enabled=CASE WHEN failure_count+1>=max_failures THEN 0 ELSE enabled END,
            metadata_json=CASE WHEN ? IS NULL THEN metadata_json ELSE json_patch(metadata_json,?) END,updated_at=?
        WHERE id=?`)
        .run(patch.lastRunAt,patch.lastRunId??null,patch.lastStatus,metadata,metadata,patch.lastRunAt,id);
    } else {
      this.db.prepare(`UPDATE scheduled_agent_jobs
        SET last_run_at=?,last_run_id=?,last_status=?,failure_count=0,
            metadata_json=CASE WHEN ? IS NULL THEN metadata_json ELSE json_patch(metadata_json,?) END,updated_at=?
        WHERE id=?`)
        .run(patch.lastRunAt,patch.lastRunId??null,patch.lastStatus,metadata,metadata,patch.lastRunAt,id);
    }
    return this.get(id);
  }

  async release(id: string, owner: string): Promise<void> { this.db.prepare("UPDATE scheduled_agent_jobs SET lock_owner=NULL,locked_until=NULL,updated_at=? WHERE id=? AND lock_owner=?").run(new Date().toISOString(),id,owner); }
}
