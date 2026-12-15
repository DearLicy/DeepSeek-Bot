import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type WorkEngine = "codex" | "claude" | "dsh";
export type WorkPhase = "preparing" | "submitted" | "accepted" | "running" | "completed" | "failed" | "cancelled";
export type WorkBinding = {
  botId: string;
  threadId: string;
  turnId: string;
  workspace: string;
  engine: WorkEngine;
  instanceId: string;
  model: string;
};
export type WorkSession = WorkBinding & {
  hostId: string;
  workspaceId: string | null;
  sessionId: string | null;
  requestId: string;
  seq: number;
  replySeq: number;
  phase: WorkPhase;
};
export type WorkReceipt = {
  messageId: string;
  proof: string;
  stopping: number;
  outcome: "completed" | "failed" | "cancelled" | null;
};

export function workDigest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function workDirectory(path?: string): string {
  try {
    if (path && isAbsolute(path)) {
      const directory = realpathSync.native(path);
      if (statSync(directory).isDirectory()) return directory;
    }
  } catch { /* 目录可能在确认后被删除。 */ }
  throw new Error("请先确认本机上可用的工作目录。");
}

export function workFinished(phase: WorkPhase): boolean {
  return phase === "completed" || phase === "failed" || phase === "cancelled";
}

const columns = "hostId,botId,threadId,turnId,workspace,engine,instanceId,model,workspaceId,sessionId,requestId,seq,replySeq,phase";

// 每个数据目录一份宿主身份。这里只保存身份、内容摘要和游标，不保存原文、链接或密钥。
export class WorkSessions {
  private readonly db: DatabaseSync;
  readonly hostId: string;

  constructor(dataDir: string) {
    const root = join(dataDir, "work");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const db = this.db = new DatabaseSync(join(root, "sessions.sqlite"));
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS host (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turns (
        ordinal INTEGER PRIMARY KEY,
        hostId TEXT NOT NULL, botId TEXT NOT NULL, threadId TEXT NOT NULL, turnId TEXT NOT NULL,
        workspace TEXT NOT NULL, engine TEXT NOT NULL, instanceId TEXT NOT NULL, model TEXT NOT NULL,
        workspaceId TEXT, sessionId TEXT, requestId TEXT NOT NULL UNIQUE,
        seq INTEGER NOT NULL DEFAULT 0 CHECK (seq>=0), replySeq INTEGER NOT NULL DEFAULT 0,
        phase TEXT NOT NULL, digest TEXT NOT NULL,
        UNIQUE(hostId,botId,threadId,turnId)
      );
      CREATE INDEX IF NOT EXISTS latest_turn ON turns(hostId,botId,threadId,ordinal DESC);
      CREATE TABLE IF NOT EXISTS work_receipts (
        requestId TEXT PRIMARY KEY, messageId TEXT NOT NULL, proof TEXT NOT NULL,
        stopping INTEGER NOT NULL DEFAULT 0, outcome TEXT CHECK (outcome IN ('completed','failed','cancelled'))
      );
    `);
    db.prepare("INSERT OR IGNORE INTO host VALUES (1,?)").run(randomUUID());
    this.hostId = db.prepare("SELECT id FROM host WHERE singleton=1").get()!.id as string;
  }

  current(botId: string, threadId: string): WorkSession | undefined {
    return this.db.prepare(`SELECT ${columns} FROM turns WHERE hostId=? AND botId=? AND threadId=?
      ORDER BY ordinal DESC LIMIT 1`).get(this.hostId, botId, threadId) as WorkSession | undefined;
  }

  // 只核对每个线程最后一次提交。正常结束的回执会在原会话接收终态后删除。
  pending(): WorkSession[] {
    return this.db.prepare(`SELECT ${columns} FROM turns AS t WHERE hostId=?
       AND (phase IN ('preparing','submitted','accepted','running') OR requestId IN (SELECT requestId FROM work_receipts))
       AND NOT EXISTS (SELECT 1 FROM turns AS newer WHERE newer.hostId=t.hostId
         AND newer.botId=t.botId AND newer.threadId=t.threadId AND newer.ordinal>t.ordinal)`)
      .all(this.hostId) as WorkSession[];
  }

  record(requestId: string, messageId: string, proof: string): void {
    this.db.prepare("INSERT INTO work_receipts(requestId,messageId,proof) VALUES(?,?,?)").run(requestId, messageId, proof);
  }

  receipt(requestId: string): WorkReceipt | undefined {
    return this.db.prepare("SELECT messageId,proof,stopping,outcome FROM work_receipts WHERE requestId=?")
      .get(requestId) as WorkReceipt | undefined;
  }

  stopping(requestId: string, value: boolean): void {
    this.db.prepare("UPDATE work_receipts SET stopping=? WHERE requestId=?").run(Number(value), requestId);
  }

  confirm(requestId: string, outcome: NonNullable<WorkReceipt["outcome"]>): void {
    this.db.prepare("UPDATE work_receipts SET outcome=? WHERE requestId=? AND outcome IS NULL").run(outcome, requestId);
  }

  acknowledge(requestId: string): void {
    this.db.prepare("DELETE FROM work_receipts WHERE requestId=?").run(requestId);
  }

  // 唯一允许调用 prompt 的是首次插入记录的调用方。重连即使发生在发送与收到回执之间，也只能读取。
  claim(binding: WorkBinding, contentDigest: string, reset = false): { row: WorkSession; fresh: boolean } {
    const { botId, threadId, turnId, engine, workspace, instanceId, model } = binding;
    if (![botId, threadId, turnId, instanceId, model].every(id => typeof id === "string" && id.trim() && !id.includes("\0")) ||
        !["codex", "claude", "dsh"].includes(engine) || workDirectory(workspace) !== workspace) {
      throw new Error("工作任务身份无效。");
    }
    const digest = workDigest([engine, workspace, instanceId, model, contentDigest]);
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db.prepare("SELECT digest FROM turns WHERE hostId=? AND botId=? AND threadId=? AND turnId=?")
        .get(this.hostId, botId, threadId, turnId);
      const previous = this.current(botId, threadId);
      if (existing) {
        if (existing.digest !== digest) throw new Error("工作请求的内容或目标已变更，请新建任务。");
        if (!previous || previous.turnId !== turnId) throw new Error("不能接管历史工作请求。");
        db.exec("COMMIT");
        return { row: previous, fresh: false };
      }
      // 已有现场仍在时，由宿主的运行表阻止并发。重启后显式提交的新一轮可续用同一原生会话。
      const resume = !reset && previous && previous.engine === engine && previous.workspace === workspace &&
        previous.instanceId === instanceId && previous.model === model && previous.sessionId ? previous : undefined;
      if (previous) this.acknowledge(previous.requestId);
      const row: WorkSession = {
        ...binding, hostId: this.hostId, workspaceId: resume?.workspaceId ?? null, sessionId: resume?.sessionId ?? null,
        requestId: randomUUID(), seq: resume?.seq ?? 0, replySeq: 0, phase: "preparing",
      };
      db.prepare(`INSERT INTO turns (${columns},digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        row.hostId, botId, threadId, turnId, workspace, engine, instanceId, model, row.workspaceId, row.sessionId,
        row.requestId, row.seq, row.replySeq, row.phase, digest,
      );
      db.exec("COMMIT");
      return { row, fresh: true };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // 先提交工作区和原生会话，再发送请求。游标只能在对应事件已应用后前进。
  save(row: WorkSession, patch: Partial<Pick<WorkSession, "workspaceId" | "sessionId" | "seq" | "replySeq" | "phase">>): void {
    const next = { ...row, ...patch };
    if (!Number.isSafeInteger(next.seq) || next.seq < row.seq || workFinished(row.phase) ||
        !Number.isSafeInteger(next.replySeq) || next.replySeq < row.replySeq || next.replySeq > next.seq ||
        (row.workspaceId && row.workspaceId !== next.workspaceId) ||
        (row.engine === "dsh" && (row.sessionId && row.sessionId !== next.sessionId ||
          next.phase === "submitted" && (!next.workspaceId || !next.sessionId)))) {
      throw new Error("工作会话或进度与原记录不一致。");
    }
    const changed = this.db.prepare(`UPDATE turns SET workspaceId=?, sessionId=?, seq=?, replySeq=?, phase=?
      WHERE hostId=? AND requestId=? AND seq=? AND phase=?`)
      .run(next.workspaceId, next.sessionId, next.seq, next.replySeq, next.phase, this.hostId, row.requestId, row.seq, row.phase);
    if (!changed.changes) throw new Error("工作会话已由其他连接更新。");
    Object.assign(row, patch);
  }

  close(): void {
    this.db.close();
  }
}
