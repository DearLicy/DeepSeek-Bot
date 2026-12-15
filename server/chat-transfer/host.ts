import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { MAX_TRANSFER_IMAGE_BYTES, type TransferFile, type TransferResult, type TransferSession } from "../../shared/chat-transfer/types.ts";
import { serializeTransferMessage, sessionDigest, summarize } from "../../shared/chat-transfer/validate.ts";
import { ATTACHMENTS_DIR, deleteAttachments, saveImage } from "../attachments.ts";
import { botFolder, SOUL_FILE, soulFile } from "../bot-folder.ts";
import { DATA_DIR } from "../config.ts";
import { newId } from "../contracts.ts";
import { journalFile } from "../memory-journal.ts";
import { deleteThreads, threadsReferencing } from "../message-db.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { buildTask } from "../task-record.ts";
import { TASK_WORKSPACES_DIR, workspaceDir } from "../workspace.ts";
import { changed, fingerprint, prepareBackup, safeDirectory, TransferError, type Receipt } from "./backup.ts";

export interface Host {
  store: Store;
  maxBots: number;
  inUse(botId: string): boolean;
  remove(botId: string, revalidate: () => void): Promise<{ status: number }>;
}

type Item = { session: TransferSession; key: string };
export type Plan = { items: Item[]; fresh: Item[]; summary: TransferResult["summary"] };

function additions(store: Store, items: Item[]) {
  const seen = new Set(store.bots.flatMap(bot => (bot.tasks ?? []).map(task => task.creationKey)));
  return items.filter(({ key }) => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function planTransfer(store: Store, sessions: TransferSession[]): Promise<Plan> {
  const items: Item[] = [];
  for (const session of sessions) {
    items.push({ session, key: "old-chat-" + await sessionDigest(session) });
  }
  const fresh = additions(store, items);
  return { items, fresh, summary: summarize(fresh.map(item => item.session), items.length - fresh.length) };
}

// 浏览、切换分支或阅读不算编辑。内容、助手配置、成员关系、任务和工作目录有变化则拒绝撤销。
function state(store: Store, bot: BotRecord): string {
  const hash = createHash("sha256");
  const details = JSON.stringify({ ...bot, threadId: undefined }, (key, value) => {
    if (["lastReadMessageId", "unread", "activeLeafId", "updatedAt", "lastThreadOrderAt"].includes(key)) return;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]));
    }
    return value;
  });
  hash.update(details);
  for (const task of bot.tasks ?? []) hash.update(JSON.stringify(store.messagesFor(task.threadId)));
  return hash.digest("hex");
}

function safeToDelete(bot: BotRecord): boolean {
  if ([workspaceDir(bot.id), journalFile(bot.id), join(DATA_DIR, "skill-state", bot.id)]
    .some(path => lstatSync(path, { throwIfNoEntry: false }))) return false;
  const tasks = join(TASK_WORKSPACES_DIR, bot.id);
  if (safeDirectory(tasks, false) && readdirSync(tasks).some(name => {
    const folder = join(tasks, name);
    return !safeDirectory(folder, false) || readdirSync(folder).length > 0;
  })) return false;
  const folder = botFolder(bot.id);
  if (!safeDirectory(folder, false)) return true;
  return readdirSync(folder).every(file => {
    if (file !== SOUL_FILE) return false;
    const stat = lstatSync(soulFile(bot.id));
    return stat.isFile() && stat.size === 0;
  });
}

export function unchanged(host: Host, row: Receipt) {
  const { store } = host;
  const bot = store.bot(row.botId);
  if (!bot || bot.defaultBot || bot.busy || bot.visibility !== "admins" || host.inUse(bot.id) ||
    store.groups.some(group => group.memberIds.includes(bot.id)) || !safeToDelete(bot)) return false;
  if (state(store, bot) !== row.original) return false;
  if (row.files.length && !safeDirectory(ATTACHMENTS_DIR, false)) return false;
  return row.files.every(file => {
    const path = join(ATTACHMENTS_DIR, file.name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    return info?.isFile() && info.nlink === 1 && info.size <= MAX_TRANSFER_IMAGE_BYTES &&
      fingerprint(readFileSync(path)) === file.digest;
  });
}

export function importChats(host: Host, owner: string, plan: Plan): TransferResult {
  const { store } = host;
  const { items, fresh, summary } = plan;
  const current = additions(store, items);
  if (current.length !== fresh.length || current.some((entry, index) => entry !== fresh[index])) throw changed();
  if (!fresh.length) return { summary };
  if (store.bots.length >= host.maxBots) throw new TransferError(409, "助手数量已达上限，尚未写入任何会话。");
  const sessions = fresh.map(item => item.session);
  const botId = newId();
  const threads = sessions.map(() => newId());
  const inserted: string[] = [];
  const saved = new Map<string, string>();
  const images: Receipt["files"] = [];
  const backup = prepareBackup(owner, { version: 1, sessions });
  const imagePath = (file: TransferFile) => {
    const bytes = Buffer.from(file.base64!, "base64");
    const digest = fingerprint(bytes);
    const found = saved.get(digest);
    if (found) return found;
    safeDirectory(ATTACHMENTS_DIR, true);
    const { path } = saveImage(bytes, file.mime!);
    saved.set(digest, path);
    images.push({ name: basename(path), digest });
    return path;
  };
  try {
    // 每批创建私有助手，仅在所有新线程已落盘后发布一次。禁止写到归档自带的编号。
    for (const [index, source] of sessions.entries()) {
      const ids = source.messages.map(() => newId());
      const messages: Message[] = source.messages.map((message, i) => ({
        id: ids[i], at: message.at, kind: "text", role: message.role === "assistant" ? "bot" : "user",
        text: serializeTransferMessage(message, imagePath),
        parentId: message.parent === null ? null : ids[message.parent ?? i - 1] ?? null,
      }));
      store.importTranscript(threads[index], messages, ids[source.active ?? ids.length - 1] ?? null);
      inserted.push(threads[index]);
    }
    const taken = new Set(store.bots.map(bot => bot.name));
    let name = "旧版会话";
    for (let i = 2; taken.has(name); i++) name = "旧版会话 " + i;
    const bot = store.createBot({ name, visibility: "admins" }, {
      id: botId, threadId: threads[0], seedMessages: false,
      settle(created) {
        created.activity = "idle";
        created.busy = false;
        created.tasks = fresh.map(({ session, key }, i) => {
          const task = buildTask(created, session.title, undefined, undefined, "ask");
          const last = session.messages.reduce((latest, message) => Math.max(latest, message.at), session.createdAt);
          return { ...task, threadId: threads[i], creationKey: key, createdAt: session.createdAt,
            updatedAt: Math.max(last, session.updatedAt), lastThreadOrderAt: last };
        });
      },
    });
    backup.commit({ botId, original: state(store, bot), files: images });
    return { summary, botId, threadId: bot.threadId, backupId: backup.backupId };
  } catch (error) {
    // 同一个同步写入段中失败，只移除本次已经提交的新记录。旧助手、文件与上一次备份保持原样。
    if (store.bot(botId)) store.deleteBot(botId);
    if (store.bot(botId)) throw changed();
    deleteThreads(inserted);
    if (saved.size) deleteAttachments([...saved.values()]);
    backup.discard();
    throw error;
  }
}

export async function undoChats(host: Host, row: Receipt, recheck: () => void) {
  const check = () => {
    recheck();
    if (!unchanged(host, row)) throw new TransferError(409, "新助手或其文件已有变化，为保留新增内容，已停止撤销。");
  };
  check();
  const removed = await host.remove(row.botId, check);
  if (removed.status !== 200 || host.store.bot(row.botId)) throw changed();
  // 原生命令已负责清理消息。若用户在其他会话复用了图片则必须保留。
  if (row.files.length && safeDirectory(ATTACHMENTS_DIR, false)) {
    const remaining = row.files.filter(file => {
      if (threadsReferencing(file.name).length) return false;
      const path = join(ATTACHMENTS_DIR, file.name);
      const current = lstatSync(path, { throwIfNoEntry: false });
      return current?.isFile() && current.nlink === 1 && current.size <= MAX_TRANSFER_IMAGE_BYTES &&
        fingerprint(readFileSync(path)) === file.digest;
    })
      .map(file => join(ATTACHMENTS_DIR, file.name));
    if (remaining.length) deleteAttachments(remaining);
  }
  return { ok: true };
}
