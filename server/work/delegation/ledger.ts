import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DelegationPlan = { count: number; concurrency: number };
export type BatchPhase = "running" | "completed" | "failed" | "cancelled" | "interrupted";
export type TaskPhase = BatchPhase | "starting" | "waiting";
export type TaskProgress = { index: number; phase: TaskPhase; childId?: string; runId?: string };
export type DelegationSnapshot = {
  sessionId: string; requestId: string; phase: BatchPhase; concurrency: number; tasks: TaskProgress[];
};

export function checkPlan(plan: DelegationPlan): void {
  if (!plan || !Number.isSafeInteger(plan.count) || plan.count < 4 || plan.count > 128 ||
      !Number.isSafeInteger(plan.concurrency) || plan.concurrency < 1 || plan.concurrency > plan.count) {
    throw new Error("请分配 4 至 128 个任务，并发数应为 1 至任务总数之间的整数。");
  }
}

export function checkIdentity(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /\p{Cc}/u.test(value)) {
    throw new Error("无法识别分工所属的工作请求。");
  }
  return value;
}

function progress(db: DatabaseSync, sessionId: string, requestId: string, digest?: string): DelegationSnapshot | undefined {
  const row = db.prepare("SELECT digest,phase,concurrency,tasks FROM batches WHERE session=? AND request=?")
    .get(sessionId, requestId);
  if (!row) return;
  if (digest && row.digest !== digest) throw new Error("该请求已绑定原任务清单，不能再次分配。");
  const original = JSON.parse(row.tasks as string) as TaskProgress[];
  if (!Array.isArray(original)) throw new Error("分工记录损坏。");
  const concurrency = row.concurrency as number;
  checkPlan({ count: original.length, concurrency });
  const phases = ["running", "completed", "failed", "cancelled", "interrupted"];
  const phase = row.phase as BatchPhase;
  if (!phases.includes(phase)) throw new Error("分工状态无效。");
  const tasks = original.map((item, index) => {
    if (item.index !== index || ![...phases, "waiting", "starting"].includes(item.phase)) throw new Error("子任务状态无效。");
    return {
      index, phase: item.phase,
      ...(item.childId ? { childId: checkIdentity(item.childId) } : {}),
      ...(item.runId ? { runId: checkIdentity(item.runId) } : {}),
    };
  });
  return { sessionId, requestId, phase, concurrency, tasks };
}

function afterInterruption(state: DelegationSnapshot) {
  if (state.phase !== "running") return state;
  for (const task of state.tasks) {
    if (["waiting", "starting", "running"].includes(task.phase)) task.phase = "interrupted";
  }
  state.phase = "interrupted";
  return state;
}

/** 未启动引擎时只读查询，不创建配置目录、不改变原始状态，也不补发中断任务。 */
export function readDelegationProgress(home: string, sessionId: string, requestId: string) {
  const path = join(home, "delegations.sqlite");
  if (!existsSync(path)) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const state = progress(db, sessionId, requestId);
    return state && afterInterruption(state);
  } catch { return undefined; }
  finally { db?.close(); }
}

/** 与 DSH 共享本地状态。只保存授权数量、请求摘要和子任务身份，正文由原生会话保管。 */
export class DelegationLedger {
  private readonly db: DatabaseSync;

  constructor(home: string) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const db = this.db = new DatabaseSync(join(home, "delegations.sqlite"));
    db.exec([
      "PRAGMA busy_timeout=5000",
      "PRAGMA synchronous=FULL",
      "CREATE TABLE IF NOT EXISTS grants (session TEXT, request TEXT, owner TEXT, count INTEGER, concurrency INTEGER, PRIMARY KEY(session,request))",
      "CREATE TABLE IF NOT EXISTS batches (session TEXT, request TEXT, digest TEXT NOT NULL, phase TEXT NOT NULL, concurrency INTEGER, tasks TEXT NOT NULL, PRIMARY KEY(session,request))",
    ].join(";\n"));
  }

  grant(sessionId: string, requestId: string, plan: DelegationPlan, owner: string) {
    checkPlan(plan);
    this.db.prepare("INSERT OR IGNORE INTO grants VALUES(?,?,?,?,?)")
      .run(checkIdentity(sessionId), checkIdentity(requestId), owner, plan.count, plan.concurrency);
    const accepted = this.granted(sessionId, requestId, owner);
    if (!accepted || accepted.count !== plan.count || accepted.concurrency !== plan.concurrency) {
      throw new Error("该请求已经使用过其他分工授权。");
    }
  }

  granted(sessionId: string, requestId: string, owner: string) {
    return this.db.prepare("SELECT count,concurrency FROM grants WHERE session=? AND request=? AND owner=?")
      .get(sessionId, requestId, owner) as DelegationPlan | undefined;
  }

  revoke(sessionId: string, requestId: string, owner: string) {
    this.db.prepare("DELETE FROM grants WHERE session=? AND request=? AND owner=?").run(sessionId, requestId, owner);
  }

  revokeOwner(owner: string) {
    this.db.prepare("DELETE FROM grants WHERE owner=?").run(owner);
  }

  claim(snapshot: DelegationSnapshot, digest: string): boolean {
    const { sessionId, requestId, phase, concurrency, tasks } = snapshot;
    const { changes } = this.db.prepare("INSERT OR IGNORE INTO batches VALUES(?,?,?,?,?,?)")
      .run(sessionId, requestId, digest, phase, concurrency, JSON.stringify(tasks));
    return changes === 1;
  }

  query(sessionId: string, requestId: string, digest?: string): DelegationSnapshot | undefined {
    return progress(this.db, sessionId, requestId, digest);
  }

  save(snapshot: DelegationSnapshot) {
    const { sessionId, requestId, phase, tasks } = snapshot;
    const metadata = tasks.map(({ index, phase, childId, runId }) => ({ index, phase, childId, runId }));
    const result = this.db.prepare("UPDATE batches SET phase=?,tasks=? WHERE session=? AND request=? AND phase='running'")
      .run(phase, JSON.stringify(metadata), sessionId, requestId);
    if (!result.changes) throw new Error("分工请求已结束，无法继续派发。");
  }

  /** 单个独立 DSH 配置只启动一个执行器。重开时只标记原进程未能确认的任务，永远不补发。 */
  recover() {
    for (const row of this.db.prepare("SELECT session,request FROM batches WHERE phase='running'").all()) {
      const state = this.query(row.session as string, row.request as string);
      if (!state || state.phase !== "running") continue;
      this.save(afterInterruption(state));
    }
  }

  close() { this.db.close(); }
}
