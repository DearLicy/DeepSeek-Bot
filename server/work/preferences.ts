import { randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isWorkRequest, workPrefix } from "../../shared/work-intent.ts";
import { z } from "zod";
import { workDirectory, type WorkEngine } from "./sessions.ts";

export const preferencesSchema = z.object({
  mode: z.enum(["chat", "auto", "work"]),
  engine: z.enum(["dsh", "claude", "codex"]),
  workspace: z.string().max(4096).refine(value => !/[\p{Cc}]/u.test(value)),
  confirmed: z.boolean(),
}).strict();

export type WorkPreferences = z.infer<typeof preferencesSchema>;
export type WorkChoice = { engine: WorkEngine; workspace: string; text: string; grant: string };
type Stored = WorkPreferences & { grant: string; identity: string };
const refusal = (message: string) => Object.assign(new Error(message), { status: 409, code: "work_confirmation" });
const confirm = () => refusal("请先在当前会话中确认工作引擎、设备和目录。");
const identity = (folder: string) => {
  const info = statSync(folder, { bigint: true });
  return [info.dev, info.ino, info.birthtimeNs].join("/");
};

function contains(root: string, target: string) {
  const name = relative(root, target);
  return name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}

// 工作授权绑定在本机的实际目录上。更换符号链接目标或删除并重建目录都会使原授权失效。
export class WorkSettings {
  private readonly db: DatabaseSync;
  private readonly dataDir: string;
  private readonly grants = new Map<string, AbortController>();

  constructor(dataDir: string) {
    const dir = join(dataDir, "work");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dataDir = workDirectory(dataDir);
    this.db = new DatabaseSync(join(dir, "preferences.sqlite"));
    this.db.exec("CREATE TABLE IF NOT EXISTS settings (bot TEXT,thread TEXT,mode TEXT,engine TEXT,workspace TEXT,identity TEXT,grantId TEXT,PRIMARY KEY(bot,thread))");
  }

  private row(bot: string, thread: string): Stored | undefined {
    const row = this.db.prepare("SELECT mode,engine,workspace,identity,grantId FROM settings WHERE bot=? AND thread=?").get(bot, thread);
    if (!row) return;
    const { mode, engine, workspace, identity: saved, grantId } = row;
    const result = preferencesSchema.safeParse({ mode, engine, workspace, confirmed: false });
    if (!result.success || typeof saved !== "string" || typeof grantId !== "string") return;
    let confirmed = false;
    if (typeof workspace === "string" && grantId && saved) {
      try { confirmed = workDirectory(workspace) === workspace && saved === identity(workspace); } catch { /* 撤销失效目录 */ }
    }
    return { ...result.data, confirmed, identity: saved, grant: grantId };
  }

  read(bot: string, thread: string, proposed: string): WorkPreferences {
    const row = this.row(bot, thread);
    if (!row) return { mode: "chat", engine: "dsh", workspace: proposed, confirmed: false };
    const { mode, engine, workspace, confirmed } = row;
    return { mode, engine, workspace, confirmed };
  }

  save(bot: string, thread: string, value: WorkPreferences): void {
    const { mode, engine, confirmed } = preferencesSchema.parse(value);
    if (mode !== "chat" && !confirmed) throw confirm();
    let workspace = "", stamp = "", grant = "";
    if (confirmed && mode !== "chat") {
      try {
        workspace = workDirectory(value.workspace);
        if (dirname(workspace) === workspace || contains(workspace, this.dataDir) || contains(join(this.dataDir, "work"), workspace)) throw confirm();
        stamp = identity(workspace);
      } catch { throw refusal("该工作目录不可用，请选择有效的项目文件夹。"); }
      grant = randomUUID();
    }
    const previous = this.row(bot, thread);
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?,?,?,?,?,?)")
      .run(bot, thread, mode, engine, workspace || previous?.workspace || value.workspace, stamp, grant);
    if (previous) this.revoke(previous.grant);
  }

  private revoke(grant: string) {
    this.grants.get(grant)?.abort();
    this.grants.delete(grant);
  }

  revision(bot: string, thread: string): string | undefined {
    const row = this.row(bot, thread);
    return row && row.mode !== "chat" ? row.confirmed ? row.grant : "expired" : undefined;
  }

  signal(grant: string): AbortSignal {
    let cancel = this.grants.get(grant);
    if (!cancel) this.grants.set(grant, cancel = new AbortController());
    return cancel.signal;
  }

  select(bot: string, thread: string, text: string, role?: string): WorkChoice | undefined {
    const prefix = text.match(workPrefix);
    const row = this.row(bot, thread);
    if (!prefix && (!row || row.mode === "chat" || (row.mode === "auto" && !isWorkRequest(text, role)))) return;
    if (!row?.confirmed || row.mode === "chat" || (prefix?.[1]?.toLowerCase() === "dsh" && row.engine !== "dsh")) throw confirm();
    const prompt = text.replace(workPrefix, "").trim();
    if (!prompt) throw refusal("请填写需要完成的工作。");
    return { engine: row.engine, workspace: row.workspace, text: prompt, grant: row.grant };
  }

  forget(bot: string, thread?: string) {
    const where = thread === undefined ? "bot=?" : "bot=? AND thread=?";
    const params = thread === undefined ? [bot] : [bot, thread];
    const rows = this.db.prepare("DELETE FROM settings WHERE " + where + " RETURNING grantId").all(...params);
    for (const row of rows) if (typeof row.grantId === "string") this.revoke(row.grantId);
  }

  close() {
    for (const grant of this.grants.keys()) this.revoke(grant);
    this.db.close();
  }
}
