import type { BotQueuedMessages } from "../../shared/wire";
import { splitTranscriptAttachments, TURN_IMAGE_MAX_BYTES } from "../lib/composer-attachments";
import type { Message, ModelSelection } from "../state/store";
import type { PageBot, PagesDatabase } from "./database";
import type { PageEvents } from "./events";
import type { PageFiles } from "./files";
import type { PageModels } from "./model";
import { json, ModelProblem, object, OFFICIAL, type PageChat } from "./model/types";
import { activeMessages, conflict, displayBot, findThread, notFound, pageTitle } from "./threads";

interface Request {
  botId: string;
  threadId: string;
  sendId: string;
  selection: ModelSelection;
  revision: string;
  text: string;
  replyToId?: string;
  edit?: string;
  queueId?: string;
}
type Active = {
  started: number;
  turnId: string;
  request: Request;
  controller: AbortController;
};
type Entry = { message: Message; bot: PageBot; history: PageChat["history"]; system: string };
const timestamp = () => new Date().toISOString();
const sameRoute = (a: Request, b: Request) => a.botId === b.botId && a.threadId === b.threadId;
const changed = () => new ModelProblem("模型凭据已变化，请确认后重新发送。", 409);

// 同一会话只有一位写入者。浏览器关闭时系统会释放锁，不会跨刷新自动重放计费请求。
async function threadLock(id: string): Promise<() => void> {
  if (!globalThis.navigator?.locks) return () => {};
  return new Promise((resolve, reject) => {
    void navigator.locks.request("deepseek-bot.pages." + id, { ifAvailable: true }, lock => {
      if (!lock) { reject(new ModelProblem("另一个页面正在处理此对话，请稍后重试。", 409)); return; }
      return new Promise<void>(release => resolve(release));
    }).catch(reject);
  });
}

export function pageTurns(db: PagesDatabase, events: PageEvents, models: PageModels, files: PageFiles) {
  const active = new Map<string, Active>();
  const waiting = new Map<string, Request[]>();
  let closed = false;
  const startedAt = (id: string) => active.get(id)?.started;
  function queues(): BotQueuedMessages {
    const answer: BotQueuedMessages = {};
    for (const [threadId, rows] of waiting) answer[threadId] = rows.map(row => ({ queueId: row.queueId!, text: row.text }));
    return answer;
  }
  const activity = { startedAt, queues };
  const announce = (bot: PageBot) => events.emit({ kind: "bot", bot: displayBot(bot, activity) });
  const publishQueues = () => events.emit({ kind: "bot.queued", queues: queues() });
  function persistUser(request: Request, turnId: string) {
    const { botId, threadId, text, sendId, edit, queueId, replyToId } = request;
    return db.update(data => {
      const { bot, task, thread } = findThread(data, botId, threadId);
      const existing = thread.messages.find(message => message.sendId === sendId);
      if (existing) return { existing };
      const original = edit && thread.messages.find(message => message.id === edit);
      if (edit && (!original || original.role !== "user")) throw notFound();
      const parentId = original ? original.parentId ?? null : thread.activeLeafId;
      const path = activeMessages(thread, parentId);
      const incomplete = new Set(thread.incomplete);
      const history = path.flatMap<PageChat["history"][number]>(message => {
        if (message.kind !== "text" || !message.text || (message.turnId && incomplete.has(message.turnId))) return [];
        const clean = splitTranscriptAttachments(message.text).display;
        return clean ? [{ role: message.role === "user" ? "user" : "assistant", text: clean }] : [];
      });
      const message: Message = {
        role: "user", kind: "text", text, sendId, parentId, id: crypto.randomUUID(), at: Date.now(),
        ...(replyToId && { replyToId }), ...(queueId && { queueId }), turnId,
      };
      if (!thread.messages.some(row => row.role === "user") && task.title === "新对话") task.title = pageTitle(text);
      thread.messages.push(message);
      thread.activeLeafId = message.id;
      thread.sources[message.id] = request.selection.instanceId;
      (thread.incomplete ??= []).push(turnId);
      task.updatedAt = task.lastThreadOrderAt = message.at;
      const system = [
        "请使用简体中文回答。此对话在浏览器中运行，无法访问用户的桌面或运行本地程序。",
        bot.name, bot.title, bot.description, bot.soul, data.settings.everyBotRules,
      ].filter(Boolean).join("\n");
      return { message, bot, history, system };
    });
  }

  async function complete(turn: Active, entry: Entry) {
    const { request, turnId, controller } = turn;
    const { botId, threadId, selection } = request;
    const { signal } = controller;
    const itemId = turnId + ":text";
    const runtime = (event: object) => events.emit({
      kind: "runtime",
      event: {
        eventId: crypto.randomUUID(), provider: selection.instanceId === OFFICIAL ? OFFICIAL : "openai-compat",
        providerInstanceId: selection.instanceId, threadId, turnId, createdAt: timestamp(), ...event,
      },
    });
    runtime({ type: "turn.started" });
    const calls = new Map<string, Message>();
    let text = "";
    let failure: string | undefined;
    let usage: { input: number; output: number } | undefined;
    const finishSearch = ({ id, ok }: { id: string; ok: boolean }) => {
      const message = calls.get(id);
      if (!message?.tool || message.tool.ok !== undefined) return;
      message.tool.ok = ok;
      runtime({ type: "item.completed", itemType: "tool", itemId: message.itemId, ok });
      events.emit({ kind: "message.patch", message, threadId });
    };
    try {
      signal.throwIfAborted();
      const parsed = splitTranscriptAttachments(request.text);
      const attachments: PageChat["attachments"] = [];
      let bytes = 0;
      for (const attachment of [...parsed.images, ...parsed.files]) {
        const file = attachment.private && await files.attachment(attachment.path);
        signal.throwIfAborted();
        if (!file) throw new ModelProblem("附件已失效，请重新添加。");
        if (file.mime.startsWith("image/") && (bytes += file.blob.size) > TURN_IMAGE_MAX_BYTES) {
          throw new ModelProblem("本次图片总大小超过限制，请分开发送。");
        }
        attachments.push({ blob: file.blob, mime: file.mime, name: attachment.name || file.name });
      }
      if (models.revision(selection.instanceId) !== request.revision) throw changed();
      runtime({ type: "session.started", sessionId: null, model: selection.model });
      const result = await models.chat({
        selection, history: entry.history, text: parsed.display, system: entry.system, toolScope: entry.bot.toolScope,
        attachments, signal,
        onText(delta) {
          if (signal.aborted) return;
          text += delta;
          runtime({ type: "content.delta", itemId, streamKind: "assistant_text", delta });
        },
        onThinking(delta) {
          if (!signal.aborted) runtime({ type: "content.delta", itemId: turnId + ":reasoning", streamKind: "reasoning_text", delta });
        },
        onSearch({ id, name }) {
          if (signal.aborted || calls.has(id)) return;
          const title = name === "deepseek_read_url" ? "读取网页" : "联网搜索";
          const toolId = crypto.randomUUID();
          const message: Message = {
            role: "bot", kind: "activity", at: Date.now(), id: crypto.randomUUID(), turnId, itemId: toolId,
            tool: { name: title, itemId: toolId }, parentId: [...calls.values()].at(-1)?.id ?? entry.message.id,
          };
          calls.set(id, message);
          runtime({ type: "item.started", itemType: "tool", itemId: toolId, title });
          events.emit({ kind: "message", threadId, message });
        },
        onSearchResult: finishSearch,
        onUsage({ inputTokens, outputTokens }) {
          if (signal.aborted) return;
          usage = { input: inputTokens, output: outputTokens };
          runtime({ type: "thread.token-usage.updated", ...usage, contextTokens: inputTokens + outputTokens, cachedInput: 0 });
        },
      });
      signal.throwIfAborted();
      if (models.revision(selection.instanceId) !== request.revision) throw changed();
      text = result.text;
      runtime({ type: "item.completed", itemType: "assistant_text", itemId, text });
    } catch (cause) {
      failure = signal.aborted ? "已停止。" : cause instanceof ModelProblem ? cause.message : "本次请求没有完成，请重试。";
      if (!signal.aborted) runtime({ type: "runtime.error", message: failure, terminal: true });
    }
    if (closed) return;
    for (const id of calls.keys()) finishSearch({ id, ok: false });
    const at = Date.now();
    const message: Message = {
      role: "bot", kind: failure && !text ? "activity" : "text", id: crypto.randomUUID(), at, itemId,
      text: failure ? (text ? text + "\n\n" : "") + failure : text,
      ...(failure && !text && { tool: { name: failure, ok: false, summary: failure } }),
      parentId: [...calls.values()].at(-1)?.id ?? entry.message.id, turnId, turnTerminal: true, turnCompletedAt: at,
    };
    try {
      const updated = await db.update(data => {
        const { bot, task, thread } = findThread(data, botId, threadId);
        if (!thread.messages.some(item => item.id === entry.message.id)) throw notFound();
        thread.messages.push(...calls.values(), message);
        if (!failure) thread.incomplete = thread.incomplete?.filter(id => id !== turnId);
        if (thread.activeLeafId === entry.message.id) thread.activeLeafId = message.id;
        task.updatedAt = task.lastThreadOrderAt = at;
        task.unread = task.threadId !== bot.threadId;
        bot.unread = !!bot.tasks?.some(item => item.unread);
        if (usage) {
          task.usage = {
            input: (task.usage?.input ?? 0) + usage.input, output: (task.usage?.output ?? 0) + usage.output,
            costUsd: null, turns: (task.usage?.turns ?? 0) + 1, lastTurn: { ...usage, costUsd: null },
          };
        }
        return bot;
      });
      events.emit({ kind: "message", threadId, message });
      runtime({ type: "turn.completed", ok: !failure, stopReason: !failure ? "end_turn" : signal.aborted ? "interrupted" : "error", cost: null, usage });
      return updated;
    } catch {
      runtime({ type: "runtime.error", terminal: true, message: "浏览器无法保存回复，请检查存储空间。" });
      events.invalidate();
    }
  }

  async function start(request: Request, inheritedLock?: () => void) {
    const { threadId } = request;
    const turn: Active = { request, started: Date.now(), controller: new AbortController(), turnId: crypto.randomUUID() };
    active.set(threadId, turn);
    let release = inheritedLock;
    const done = (updated?: PageBot) => {
      active.delete(threadId);
      if (closed) { release?.(); return; }
      const rows = waiting.get(threadId);
      const next = rows?.shift();
      if (!rows?.length) waiting.delete(threadId);
      if (next) {
        // Web Locks 的释放异步生效。已受理的下一轮直接继承本页的锁，
        // 避免新一轮抢到仍未释放的旧锁，也不允许别的页面插到队列中间。
        publishQueues();
        void start(next, release).catch(() => events.invalidate());
      } else {
        release?.();
        if (updated) announce(updated);
      }
    };
    try {
      release ??= await threadLock(threadId);
      if (closed) throw changed();
      const entry = await persistUser(request, turn.turnId);
      if (entry.existing) {
        done();
        return json({ threadId, message: entry.existing });
      }
      if (closed) throw changed();
      events.emit({ kind: "message", threadId, message: entry.message });
      announce(entry.bot);
      void complete(turn, entry).then(done, () => { done(); events.invalidate(); });
      return json({ threadId, message: entry.message });
    } catch (error) {
      done();
      throw error;
    }
  }

  async function dispatch(url: URL, method: string, body: unknown) {
    const route = url.pathname.match(/^\/api\/bots\/([\w-]+)\/(messages|interrupt|queue)(?:\/([\w-]+)(?:\/(edit|steer))?)?$/);
    if (!route) return;
    const [, botId, action, id, op] = route;
    const input = object(body);
    const data = await db.read();
    const { thread, threadId, task, bot } = findThread(data, botId, input.threadId);
    const prior = active.get(threadId);
    const rows = waiting.get(threadId) ?? [];
    if (action === "interrupt" && method === "POST") {
      if (!prior || prior.request.botId !== botId || (input.turnId && input.turnId !== prior.turnId)) {
        return json({ outcome: "already-stopped" });
      }
      prior.controller.abort();
      return json({ outcome: "stopped" });
    }
    if (action === "queue" && id && method === "DELETE") {
      waiting.set(threadId, rows.filter(row => row.queueId !== id));
      publishQueues();
      return json({ ok: true });
    }
    if (action === "queue" && id && op === "steer") return json({ queued: true, threadId, queueId: id });
    if (action !== "messages" || method !== "POST" || (id && op !== "edit")) return;
    const sendId = typeof input.sendId === "string" && input.sendId ? input.sendId : crypto.randomUUID();
    const existing = thread.messages.find(message => message.sendId === sendId);
    if (existing) return json({ threadId, message: existing });
    const queued = rows.find(row => row.sendId === sendId);
    if (queued) return json({ queued: true, threadId, queueId: queued.queueId });
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) throw new ModelProblem("请先填写消息。");
    if (models.secret(text)) throw new ModelProblem("消息包含已保存的密钥，请先移除。");
    const selection = task.modelSelection ?? bot.modelSelection;
    const revision = models.revision(selection.instanceId);
    if (!revision) throw new ModelProblem("请先在设置中保存所选模型的密钥。", 409);
    const request: Request = {
      threadId, botId, sendId, text, selection, revision,
      ...(id && { edit: id }), ...(typeof input.replyToId === "string" && { replyToId: input.replyToId }),
    };
    if (prior) {
      if (id || !sameRoute(prior.request, request)) throw conflict();
      if (prior.request.sendId === sendId) return json({ threadId, accepted: true });
      request.queueId = crypto.randomUUID();
      waiting.set(threadId, [...rows, request]);
      publishQueues();
      return json({ queued: true, threadId, queueId: request.queueId });
    }
    return start(request);
  }

  function close() {
    closed = true;
    waiting.clear();
    for (const task of active.values()) task.controller.abort();
  }
  return { ...activity, dispatch, close };
}
