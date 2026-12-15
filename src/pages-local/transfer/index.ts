import type {
  TransferArchive, TransferPreview, TransferResult, TransferSession,
} from "../../../shared/chat-transfer/types";
import {
  check, digest, imageBytes, invalidTransfer, serializeTransferMessage, sessionDigest, summarize, validateArchive,
} from "../../../shared/chat-transfer/validate";
import type { Message, ModelSelection, Task } from "../../state/store";
import { pageBot, pageTask, type PageBot, type PageData, type PageFile, type PagesDatabase, type PageThread } from "../database";
import { exportPageHistory } from "./export";

export type TransferState = {
  imported: Record<string, string>;
  // 浏览器的备份作为 Blob 单独保存。快照不包含它，也不把它放入可下载附件的目录。
  backup: Blob;
  backupId: string;
  undo?: { botId: string; threadIds: string[]; paths: string[]; fingerprint: string };
};
type Models = { secret?(text: string): boolean; selection(): ModelSelection };
type Pending = TransferPreview & {
  entries: [string, TransferSession][];
  before: string;
  expires: number;
};

const changed = () => Object.assign(new Error("预览已过期或导入记录有变化，请重新预览。"), { status: 409 });
const edited = () => Object.assign(new Error("导入的会话已修改或被引用，无法安全撤销。已保留现有内容和备份。"), { status: 409 });
const previews = new WeakMap<PagesDatabase, Pending>();
const extensions: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
};
function previous(data: PageData): Record<string, string> {
  const rows = Object.entries(data.transfer?.imported ?? {});
  return Object.fromEntries(rows.filter(([, thread]) => Object.hasOwn(data.threads, thread)));
}
function revision(data: PageData) {
  return JSON.stringify([data.transfer?.backupId, previous(data)]);
}

// 阅读、切换会话和选择回答分支均不会改写历史。除此以外的任何变化均阻止撤销。
function content(bot: PageBot | undefined, threads: Record<string, PageThread | undefined>) {
  return [
    bot && { ...bot, threadId: undefined, unread: undefined, tasks: bot.tasks?.map(task => ({
      ...task, unread: undefined, lastReadMessageId: undefined,
    })) },
    Object.fromEntries(Object.entries(threads).map(([id, thread]) =>
      [id, thread && { ...thread, activeLeafId: undefined }])),
  ];
}

async function preview(raw: unknown, db: PagesDatabase, models: Models): Promise<TransferPreview> {
  const archive = validateArchive(raw, models.secret);
  const data = await db.read();
  const seen = new Set(Object.keys(previous(data)));
  const entries: Pending["entries"] = [];
  for (const session of archive.sessions) {
    const key = await sessionDigest(session);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push([key, session]);
  }
  const token = crypto.randomUUID();
  const summary = summarize(entries.map(([, session]) => session), archive.sessions.length - entries.length);
  const expires = Date.now() + 5 * 60_000;
  previews.set(db, { token, entries, summary, before: revision(data), expires });
  const timer = setTimeout(() => { if (previews.get(db)?.token === token) previews.delete(db); }, 5 * 60_000);
  if (typeof timer === "object" && "unref" in timer) timer.unref();
  return { token, summary };
}

function importedThread(session: TransferSession, files: PageFile[]): PageThread {
  const ids = session.messages.map(() => crypto.randomUUID());
  const messages: Message[] = session.messages.map((message, index) => ({
    id: ids[index],
    role: message.role === "user" ? "user" : "bot",
    kind: "text", at: message.at, parentId: message.parent == null ? null : ids[message.parent],
    text: serializeTransferMessage(message, file => {
      const mime = file.mime!;
      const path = crypto.randomUUID() + "." + extensions[mime];
      files.push({ path, name: file.name, mime, blob: new Blob([imageBytes(file.base64!)], { type: mime }) });
      return path;
    }),
  }));
  const activeLeafId = session.active === undefined ? null : ids[session.active];
  return { messages, activeLeafId, sources: {} };
}

async function confirm(token: unknown, db: PagesDatabase, models: Models): Promise<TransferResult> {
  const preview = previews.get(db);
  if (!preview || preview.token !== token || preview.expires <= Date.now()) throw changed();
  previews.delete(db);
  const { summary, entries } = preview;
  if (!summary.sessions) return { summary };
  const archive = validateArchive({ version: 1, sessions: entries.map(([, session]) => session) }, models.secret);
  const backup = new Blob([JSON.stringify(archive)], { type: "application/json" });
  const backupId = crypto.randomUUID();
  const files: PageFile[] = [];
  const tasks: Task[] = [];
  const threads: Record<string, PageThread> = {};
  const imported: Record<string, string> = {};
  for (const [key, session] of entries) {
    const task = { ...pageTask(), title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt };
    tasks.push(task);
    imported[key] = task.threadId;
    threads[task.threadId] = importedThread(session, files);
  }
  const threadIds = Object.keys(threads);
  const bot = {
    ...pageBot(models.selection()), threadId: threadIds[0], mainThreadId: threadIds[0], tasks,
    name: "旧版会话", description: "从聊天备份导入", memoryEnabled: false,
  };
  const botId = bot.id;
  const fingerprint = await digest(content(bot, threads));
  const paths = files.map(file => file.path);
  return db.update((data, store) => {
    if (revision(data) !== preview.before || preview.expires <= Date.now()) throw changed();
    if (threadIds.some(id => Object.hasOwn(data.threads, id)) || data.bots.some(entry => entry.id === botId)) throw changed();
    // 先保存备份，和新助手、会话、附件一起原子提交。任何一步失败均不改变现有记录。
    data.transfer = {
      backupId, backup, imported: { ...previous(data), ...imported },
      undo: { botId, threadIds, paths, fingerprint },
    };
    for (const file of files) store.put(file);
    data.bots.push(bot);
    Object.assign(data.threads, threads);
    return { backupId, summary, botId, threadId: bot.threadId };
  });
}

function selected(data: PageData, undo: NonNullable<TransferState["undo"]>) {
  return content(
    data.bots.find(entry => entry.id === undo.botId),
    Object.fromEntries(undo.threadIds.map(id => [id, data.threads[id]])),
  );
}

async function undo(backupId: unknown, db: PagesDatabase) {
  const before = await db.read();
  const record = before.transfer?.undo;
  if (!record || before.transfer?.backupId !== backupId) throw changed();
  const original = selected(before, record);
  if (await digest(original) !== record.fingerprint) throw edited();
  const saved = JSON.stringify(original);
  const owned = new Set(record.threadIds);
  const protectedNames = new Set([record.botId, ...record.threadIds, ...record.paths]);
  return db.update((data, store) => {
    const state = data.transfer;
    if (!state?.undo || state.backupId !== backupId) throw changed();
    if (JSON.stringify(selected(data, record)) !== saved) throw edited();
    const peers = data.bots.filter(entry => entry.id !== record.botId);
    const rest = Object.fromEntries(Object.entries(data.threads).filter(([id]) => !owned.has(id)));
    const others = JSON.stringify([peers, rest, data.settings]);
    // 在一次扫描中找出任何被其他会话继续使用的图片、助手或线程。
    for (const match of others.matchAll(/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}(?:\.(?:png|jpg|webp|gif))?/gi)) {
      if (protectedNames.has(match[0])) throw edited();
    }
    data.bots = peers;
    data.threads = rest;
    for (const path of record.paths) store.delete(path);
    state.imported = previous(data);
    delete state.undo;
    return { ok: true };
  });
}

export async function handleTransfer(path: string, method: string, body: unknown, db: PagesDatabase, models: Models) {
  if (path !== "/api/chat-transfer") return undefined;
  if (method === "GET") {
    const state = (await db.read()).transfer;
    return { backupId: state?.backupId, canUndo: Boolean(state?.undo) };
  }
  check(method === "POST" && body && typeof body === "object" && !Array.isArray(body));
  const request = body as Record<string, unknown>;
  switch (request.action) {
    case "recover": {
      check(request.approved === true, "请先确认是否查找旧版浏览器中的聊天。");
      const { recoverLegacyPage } = await import("./recover");
      return recoverLegacyPage(models.secret);
    }
    case "export":
      check(request.approved === true, "请确认后再导出。");
      return exportPageHistory(db, models.secret);
    case "preview": return preview(request.archive, db, models);
    case "confirm": return confirm(request.token, db, models);
    case "backup": {
      const state = (await db.read()).transfer;
      if (!state || state.backupId !== request.backupId) throw changed();
      return validateArchive(JSON.parse(await state.backup.text()) as TransferArchive, models.secret);
    }
    case "undo":
      check(request.approved === true, "请确认后再撤销。");
      return undo(request.backupId, db);
    default: return invalidTransfer("不支持此导入操作。");
  }
}
