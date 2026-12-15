import type { WireBot, WireInstance } from "../../shared/wire.ts";
import type { PagesGrant } from "../sessions.ts";
import type { Message } from "../store.ts";
import { workFileRef } from "../work/delivery-ref.ts";

// 旧会话中可能还有 file: 链接、上传标签和工具卡片中的本机路径。保留文字及普通网址，
// 只允许下面从已验证的交付记录重新生成附件，不能把历史消息的路径变成下载能力。
function pagesText(value: string): string {
  return value
    .replace(/<attached-(?:image|file|audio)\b[^>]*>/gi, "（本机附件）")
    .replace(/\]\(\s*<?(?:file:\/+|\/(?!\/)|[a-z]:[\\/])[^)\n]*\)/gi, "]（本机文件）")
    .replace(/file:\/+[^\s<>"']+/gi, "（本机文件）")
    .replace(/(^|[\s"'(\[<:=，：（])(?:[a-z]:[\\/]|\\\\|\/(?!\/))[^\\/\s<>"']+[\\/][^\s<>"']*/gi, "$1（本机路径）");
}

function pagesContent(value: unknown): unknown {
  if (typeof value === "string") return pagesText(value);
  if (Array.isArray(value)) return value.map(pagesContent);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== "attachments" && key !== "workDelivery" && key !== "sentInTurn")
    .map(([key, nested]) => [key, pagesContent(nested)]));
}

export function pagesMessage(scope: PagesGrant, value: unknown) {
  const message = value as Message;
  const shown = pagesContent(message) as Message;
  const attachment = message?.attachments?.[0];
  if (!attachment || attachment.kind === "audio") return shown;
  const path = workFileRef(scope, message);
  // 即使交付的是图片，也走原版“保存”按钮，避免带凭据的媒体地址和跨站图片请求。
  if (path) shown.attachments = [{ kind: "file", path, name: attachment.name ?? "成果", mime: attachment.mime }];
  return shown;
}

export function pagesReply(scope: PagesGrant, value: unknown) {
  if (!value || typeof value !== "object") return value;
  const { message, messages, ...rest } = value as Record<string, unknown>;
  return {
    ...(pagesContent(rest) as Record<string, unknown>),
    ...(message ? { message: pagesMessage(scope, message) } : {}),
    ...(Array.isArray(messages) ? { messages: messages.map(row => pagesMessage(scope, row)) } : {}),
  };
}

export function pagesBot(scope: PagesGrant, bot: WireBot) {
  const task = bot.tasks?.find(row => row.threadId === scope.threadId);
  if (bot.id !== scope.botId || !task) return;
  const modelSelection = task.modelSelection ?? bot.modelSelection;
  const activity = task.activity ?? (bot.threadId === scope.threadId ? bot.activity : "idle");
  const busy = task.busy ?? (bot.threadId === scope.threadId && Boolean(bot.busy));
  return {
    id: bot.id, threadId: scope.threadId, mainThreadId: scope.threadId,
    name: pagesText(bot.name), title: pagesText(bot.title), description: "", color: bot.color, notifications: false,
    mascotBody: bot.mascotBody, mascotExpression: bot.mascotExpression, mascotMaterial: bot.mascotMaterial,
    mascotFaceColor: bot.mascotFaceColor, mascotBodyColor: bot.mascotBodyColor,
    avatarUrl: null, unread: Boolean(task.unread), createdAt: bot.createdAt,
    approvalMode: task.approvalMode ?? bot.approvalMode, modelSelection, activity, busy,
    tasks: [{
      threadId: task.threadId, title: pagesText(task.title), createdAt: task.createdAt, updatedAt: task.updatedAt,
      lastReadMessageId: task.lastReadMessageId, unread: task.unread, turnStartedAt: task.turnStartedAt,
      activity, busy, modelSelection, usage: task.usage, approvalMode: task.approvalMode ?? bot.approvalMode,
    }],
  } satisfies WireBot;
}

export function pagesInstances(selection: WireBot["modelSelection"], value: unknown) {
  const rows = (value as { instances?: WireInstance[] } | null)?.instances;
  const match = Array.isArray(rows) && rows.find(row => row.instanceId === selection.instanceId);
  if (!match) return { instances: [] };
  const option = match.models?.options?.find(row => row.id === selection.model);
  return { instances: [{
    instanceId: match.instanceId, driverKind: match.driverKind, displayName: match.displayName, readOnly: true,
    snapshot: { state: match.snapshot?.state, authenticated: match.snapshot?.authenticated },
    capabilities: match.capabilities, access: match.access,
    models: { default: selection.model, options: [{ id: selection.model, label: option?.label ?? selection.model }] },
  }] };
}

export function pagesQueues(scope: PagesGrant, queues: Record<string, unknown>) {
  return Object.hasOwn(queues, scope.threadId) ? { [scope.threadId]: pagesContent(queues[scope.threadId]) } : {};
}

// 即时帧和断线重放经过同一投影。未知类型一律留在个人服务端。
export function pagesFrame(scope: PagesGrant, frame: Record<string, unknown>) {
  const { kind, seq } = frame;
  switch (kind) {
    case "thread":
      return frame.threadId === scope.threadId ? { kind, seq, threadId: scope.threadId, activeLeafId: frame.activeLeafId } : null;
    case "message":
    case "message.patch":
      return frame.threadId === scope.threadId ? { kind, seq, threadId: scope.threadId, message: pagesMessage(scope, frame.message) } : null;
    case "bot": {
      const source = frame.bot as WireBot | undefined;
      const bot = source && pagesBot(scope, source);
      return bot ? { kind, seq, bot } : null;
    }
    case "bot.queued":
      return { kind, seq, queues: pagesQueues(scope, (frame.queues ?? {}) as Record<string, unknown>) };
    case "runtime": {
      const row = frame.event as Record<string, unknown> | undefined;
      if (!row || row.threadId !== scope.threadId) return null;
      const { raw: _raw, sessionId: _sessionId, ...event } = row;
      return { kind, seq, event: pagesContent(event) };
    }
    default: return null;
  }
}
