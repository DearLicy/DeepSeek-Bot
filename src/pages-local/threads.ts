import { isMausColor } from "../../shared/wire";
import { reshowWhenMoved } from "../../shared/default-bot";
import { splitTranscriptAttachments } from "../lib/composer-attachments";
import type { Message, ModelSelection, Task } from "../state/store";
import { pageBot, pageTask, pageThread, type PageBot, type PageData, type PageThread, type PagesDatabase } from "./database";
import type { PageEvents } from "./events";
import type { PageFiles } from "./files";
import { json, ModelProblem, object } from "./model/types";
import type { PageModels } from "./model";

export const notFound = () => new ModelProblem("未找到此助手或对话。", 404);
export const conflict = () => new ModelProblem("当前对话仍在执行，请先停止或稍后重试。", 409);
export function findBot(data: PageData, id: string): PageBot {
  const bot = data.bots.find(item => item.id === id);
  if (!bot) throw notFound();
  return bot;
}
export function findThread(data: PageData, botId: string, id?: unknown) {
  const bot = findBot(data, botId);
  const threadId = id ?? bot.threadId;
  const task = bot.tasks?.find(item => item.threadId === threadId);
  if (!task || !Object.hasOwn(data.threads, task.threadId)) throw notFound();
  return { bot, task, thread: data.threads[task.threadId], threadId: task.threadId };
}

export function pageTitle(text: string) {
  const parsed = splitTranscriptAttachments(text);
  return (parsed.display || parsed.files[0]?.name || parsed.images[0]?.name || "新对话").trim().replace(/\s+/g, " ").slice(0, 52);
}

export function activeMessages(thread: PageThread, id = thread.activeLeafId): Message[] {
  const path: Message[] = [];
  const rows = new Map(thread.messages.map(message => [message.id, message]));
  while (id) {
    const message = rows.get(id);
    if (!message) break;
    rows.delete(id);
    path.push(message);
    id = message.parentId ?? null;
  }
  return path.reverse();
}

const number = (raw: string | null, fallback = 200) =>
  raw === null || !/^\d+$/.test(raw) ? fallback : Math.min(Number(raw), 10_000);

function page(thread: PageThread, limit: number, before?: string | null) {
  const end = before ? thread.messages.findIndex(message => message.id === before) : thread.messages.length;
  if (end < 0) throw notFound();
  const start = Math.max(end - limit, 0);
  return { messages: thread.messages.slice(start, end), hasMore: start > 0, activeLeafId: thread.activeLeafId };
}

type Activity = { startedAt(threadId: string): number | undefined; queues(): unknown };
export function displayBot(bot: PageBot, work: Activity): PageBot {
  const tasks = bot.tasks?.map(task => {
    const turnStartedAt = work.startedAt(task.threadId);
    return { ...task, busy: !!turnStartedAt, activity: turnStartedAt ? "working" as const : "idle" as const, turnStartedAt };
  });
  const turnStartedAt = work.startedAt(bot.threadId);
  return { ...bot, tasks, busy: !!turnStartedAt, activity: turnStartedAt ? "working" : "idle", turnStartedAt: turnStartedAt ?? null };
}

function selection(value: unknown): ModelSelection {
  const input = object(value);
  if (typeof input.instanceId !== "string" || !input.instanceId || typeof input.model !== "string" || !input.model) {
    throw new ModelProblem("请先选择可用的模型。");
  }
  return {
    instanceId: input.instanceId, model: input.model,
    ...(typeof input.effort === "string" && { effort: input.effort as ModelSelection["effort"] }),
    ...(typeof input.variant === "string" && { variant: input.variant }),
    ...(typeof input.webSearch === "boolean" && { webSearch: input.webSearch }),
  };
}

function useDefault(bot: PageBot, next: ModelSelection, all = false) {
  bot.modelSelection = next;
  for (const task of bot.tasks ?? []) {
    if (all || task.followsBotModel || !task.modelSelection) {
      task.followsBotModel = true;
      task.modelSelection = next;
    }
  }
}

const fields = [
  "mascotBody", "mascotExpression", "mascotFaceColor", "mascotBodyColor", "mascotMaterial", "avatarUrl", "avatarCrop",
  "avatarZoom", "avatarFocusX", "avatarFocusY", "title", "description", "soul", "notifications", "voice", "voiceNotes",
  "voiceNoteEveryReply", "speakReplies", "replyStyle", "section", "pinned", "pinnedMessageId", "hidden", "welcomed",
  "sidebarHidden", "chiefOfStaff", "toolScope", "toolsOff", "unread", "approvalMode", "autoApprove",
] as const;

function updateProfile(data: PageData, bot: PageBot, input: Record<string, unknown>) {
  if (bot.defaultBot && input.hidden) throw new ModelProblem("可以在设置中隐藏内置助手。");
  const patch = reshowWhenMoved(bot, { ...input } as Partial<PageBot>);
  if (typeof input.name === "string") {
    if (!input.name.trim()) throw new ModelProblem("请填写助手名称。");
    bot.name = input.name.trim();
  }
  if (isMausColor(input.color)) bot.color = input.color;
  if (input.chiefOfStaff === true) {
    for (const other of data.bots) if (other !== bot) other.chiefOfStaff = false;
  }
  // 只存储界面明确可编辑的字段，不能覆盖主键、消息、会话和工作权限。
  for (const key of fields) if (Object.hasOwn(patch, key)) {
    if (patch[key] === null) delete bot[key];
    else Object.assign(bot, { [key]: patch[key] });
  }
  if (input.modelSelection) {
    const next = selection(input.modelSelection);
    useDefault(bot, next, input.applyToAllThreads === true);
    const active = bot.tasks?.find(task => task.threadId === input.threadId);
    if (active && !input.keepThreadModels) { active.modelSelection = next; active.followsBotModel = true; }
  }
  if (input.mainThreadChoice === null) delete bot.mainThreadId;
  else if (typeof input.mainThreadChoice === "string") bot.mainThreadId = findThread(data, bot.id, input.mainThreadChoice).threadId;
  if (bot.section && !data.sections.includes(bot.section)) data.sections.push(bot.section);
}

function updateTask(bot: PageBot, task: Task, input: Record<string, unknown>) {
  if (input.modelSelection) {
    const next = selection(input.modelSelection);
    if (input.updateBotDefault === true) useDefault(bot, next);
    task.modelSelection = next;
    task.followsBotModel = JSON.stringify(bot.modelSelection) === JSON.stringify(next);
  }
  if (typeof input.title === "string" && input.title.trim()) task.title = input.title.trim();
  for (const key of ["pinned", "pinnedMessageId", "projectId", "archivedAt", "approvalMode", "autoApprove"] as const) {
    if (Object.hasOwn(input, key)) {
      if (input[key] === null) delete task[key];
      else Object.assign(task, { [key]: input[key] });
    }
  }
  if (input.resetApprovalToAsk) { task.approvalMode = "ask"; task.autoApprove = false; }
}

function newTask(data: PageData, bot: PageBot, input: Record<string, unknown>) {
  const id = typeof input.sendId === "string" && input.sendId ? input.sendId : undefined;
  const held = id && bot.tasks?.find(task => data.threads[task.threadId]?.prepared === id);
  if (held) { bot.threadId = held.threadId; return; }
  const task = pageTask();
  if (typeof input.projectId === "string") task.projectId = input.projectId;
  data.threads[task.threadId] = { ...pageThread(), ...(id && { prepared: id }) };
  bot.tasks = [task, ...bot.tasks ?? []];
  bot.threadId = task.threadId;
}

function project(bot: PageBot, id: string | undefined, method: string, input: Record<string, unknown>) {
  const name = typeof input.name === "string" && input.name.trim();
  const projects = bot.projects ??= [];
  if (!id && method === "POST" && name) {
    const created = { id: crypto.randomUUID(), name, ...(typeof input.emoji === "string" && { emoji: input.emoji }) };
    projects.push(created);
    return created;
  }
  if (id === "order" && method === "PATCH" && Array.isArray(input.projectIds)) {
    const order = input.projectIds;
    projects.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    return;
  }
  const found = projects.find(item => item.id === id);
  if (!found) throw notFound();
  if (method === "PATCH") {
    if (name) found.name = name;
    if (input.emoji === null) delete found.emoji;
    else if (typeof input.emoji === "string") found.emoji = input.emoji;
  } else if (method === "DELETE") {
    bot.projects = projects.filter(item => item.id !== id);
    for (const task of bot.tasks ?? []) if (task.projectId === id) delete task.projectId;
  } else throw notFound();
  return found;
}

export function pageThreads(db: PagesDatabase, events: PageEvents, models: PageModels, work: Activity, files: PageFiles) {
  async function snapshot(url: URL) {
    const cursor = events.cursor();
    const data = await db.read();
    const query = url.searchParams;
    const open = query.get("open")?.split(",") ?? [];
    const limit = number(query.get("messages"));
    const tail = Math.min(limit, number(query.get("tail"), limit));
    const bots = data.bots.map(bot => ({
      ...displayBot(bot, work), ...page(data.threads[bot.threadId], open.includes(bot.id) ? limit : tail),
    }));
    await files.warm(bots.flatMap(bot => bot.messages));
    return json({ cursor, bots, groups: [], sections: data.sections, botQueuedMessages: work.queues() });
  }
  async function dispatch(url: URL, method: string, body: unknown) {
    const input = object(body);
    const path = url.pathname;
    const query = url.searchParams;
    if (method === "GET" && path === "/api/bots") return snapshot(url);
    const pages = path.match(/^\/api\/threads\/([\w-]+)\/messages$/);
    if (method === "GET" && pages) {
      const data = await db.read();
      if (!Object.hasOwn(data.threads, pages[1])) throw notFound();
      const value = page(data.threads[pages[1]], number(query.get("limit")), query.get("before"));
      await files.warm(value.messages);
      return json(value);
    }
    if (method === "GET" && path === "/api/bot-defaults") return json({
      defaults: { profile: { computer: "off", approvalMode: "ask" }, memory: {}, skills: [], routines: [] },
      suggestedName: "新助手", modelSelection: models.selection(),
    });
    if (method === "POST" && path === "/api/bots") {
      const bot = await db.update(data => {
        const created = pageBot(models.selection());
        updateProfile(data, created, input);
        data.bots.unshift(created);
        data.threads[created.threadId] = pageThread();
        return { ...created, messages: [] };
      });
      events.emit({ kind: "bot", bot });
      return json({ bot });
    }
    if (method === "PUT" && path === "/api/bots/order" && Array.isArray(input.botIds)) {
      const order = input.botIds;
      await db.update(data => { data.bots.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)); });
      events.emit({ kind: "bots.order", botIds: order });
      return json({ ok: true });
    }
    const route = path.match(/^\/api\/bots\/([\w-]+)(?:\/(tasks|read|active-branch|threads|cards|projects)(?:\/([\w-]+)(?:\/(title))?)?)?$/);
    if (!route) return;
    const [, id, action, resource, sub] = route;
    if (method === "GET") {
      const data = await db.read();
      const found = findThread(data, id, resource);
      const bot = { ...displayBot(found.bot, work), threadId: found.threadId, ...page(found.thread, number(query.get("messages"))) };
      await files.warm(bot.messages);
      return json({ bot });
    }
    // 上游会在用户打开空白输入框时预热。网页没有要预启的宿主，首次发送再创建。
    if (action === "tasks" && method === "POST" && input.prepare === true) return json({ prepared: null });
    if (!action && method === "DELETE") {
      await db.update(data => {
        const bot = findBot(data, id);
        if (bot.defaultBot) throw new ModelProblem("可以隐藏内置助手，不能删除。", 409);
        for (const task of bot.tasks ?? []) {
          if (work.startedAt(task.threadId)) throw conflict();
          delete data.threads[task.threadId];
        }
        data.bots = data.bots.filter(item => item !== bot);
      });
      events.emit({ kind: "bot.deleted", botId: id });
      return json({ ok: true });
    }
    const frames: object[] = [];
    let switched = false;
    const reply = await db.update(data => {
      const bot = findBot(data, id);
      let created: ReturnType<typeof project>;
      if (!action && method === "PATCH") updateProfile(data, bot, input);
      else if (action === "read" && method === "POST") {
        const { task, thread } = findThread(data, id, input.threadId);
        task.unread = false;
        task.lastReadMessageId = thread.activeLeafId ?? undefined;
        bot.unread = !!bot.tasks?.some(task => task.unread);
      } else if (action === "cards" && method === "PATCH") {
        const { threadId, thread } = findThread(data, id, input.threadId);
        const message = thread.messages.find(item => item.id === resource);
        if (!message?.card) throw notFound();
        if (typeof input.answered === "string") message.card.answered = input.answered;
        if (input.dismissed === true) message.card.dismissed = true;
        frames.push({ kind: "message.patch", message, threadId });
      } else if (action === "projects") created = project(bot, resource, method, input);
      else if (action === "threads" && resource === "follow-model" && method === "POST") useDefault(bot, bot.modelSelection, true);
      else if (action === "active-branch" && method === "POST") {
        const { threadId, thread } = findThread(data, id, input.threadId);
        if (work.startedAt(threadId)) throw conflict();
        let leaf = thread.messages.find(message => message.id === input.messageId);
        if (!leaf) throw notFound();
        const seen = new Set<string>();
        while (!seen.has(leaf.id)) {
          seen.add(leaf.id);
          const next = thread.messages.findLast(message => message.parentId === leaf?.id);
          if (!next) break;
          leaf = next;
        }
        thread.activeLeafId = leaf.id;
        frames.push({ kind: "thread", threadId, activeLeafId: leaf.id });
      } else if (action === "tasks") {
        if (!resource && method === "POST") {
          newTask(data, bot, input);
          switched = true;
        } else {
          if (!resource) throw notFound();
          const { task, thread } = findThread(data, id, resource);
          if (method === "PATCH") updateTask(bot, task, input);
          else if (method === "POST" && sub === "title") task.title = pageTitle(thread.messages.find(item => item.role === "user")?.text ?? "");
          else if (method === "POST") {
            bot.threadId = task.threadId;
            if (query.get("seen") !== "0") task.unread = false;
            switched = true;
          } else if (method === "DELETE") {
            if (work.startedAt(task.threadId)) throw conflict();
            delete data.threads[task.threadId];
            bot.tasks = bot.tasks?.filter(item => item !== task);
            if (!bot.tasks?.length) newTask(data, bot, {});
            else if (bot.threadId === task.threadId) bot.threadId = bot.tasks[0].threadId;
            if (bot.mainThreadId === task.threadId) bot.mainThreadId = bot.threadId;
            switched = true;
          } else throw notFound();
        }
      } else throw notFound();
      return {
        bot: { ...displayBot(bot, work), ...(switched && page(data.threads[bot.threadId], number(query.get("messages"), 10_000))) },
        ...(created && { project: created }),
      };
    });
    if (reply.bot.messages) await files.warm(reply.bot.messages);
    for (const frame of frames) events.emit(frame);
    events.emit({ kind: "bot", bot: reply.bot });
    return json(reply);
  }
  return { dispatch, snapshot };
}
