import type { WireBot, WireInstance } from "../../shared/wire.ts";
import type { PagesGrant } from "../sessions.ts";

export function pagesBot(scope: PagesGrant, bot: WireBot) {
  const task = bot.tasks?.find(row => row.threadId === scope.threadId);
  if (bot.id !== scope.botId || !task) return;
  const modelSelection = task.modelSelection ?? bot.modelSelection;
  const activity = task.activity ?? (bot.threadId === scope.threadId ? bot.activity : "idle");
  const busy = task.busy ?? (bot.threadId === scope.threadId && Boolean(bot.busy));
  return {
    id: bot.id, threadId: scope.threadId, mainThreadId: scope.threadId,
    name: bot.name, title: bot.title, description: "", color: bot.color, notifications: false,
    mascotBody: bot.mascotBody, mascotExpression: bot.mascotExpression, mascotMaterial: bot.mascotMaterial,
    mascotFaceColor: bot.mascotFaceColor, mascotBodyColor: bot.mascotBodyColor,
    avatarUrl: null, unread: Boolean(task.unread), createdAt: bot.createdAt,
    approvalMode: task.approvalMode ?? bot.approvalMode, modelSelection, activity, busy,
    tasks: [{
      threadId: task.threadId, title: task.title, createdAt: task.createdAt, updatedAt: task.updatedAt,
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
  return Object.hasOwn(queues, scope.threadId) ? { [scope.threadId]: queues[scope.threadId] } : {};
}

// 即时帧和断线重放经过同一投影。未知类型一律留在个人服务端。
export function pagesFrame(scope: PagesGrant, frame: Record<string, unknown>) {
  const { kind, seq } = frame;
  switch (kind) {
    case "thread":
      return frame.threadId === scope.threadId ? { kind, seq, threadId: scope.threadId, activeLeafId: frame.activeLeafId } : null;
    case "message":
    case "message.patch":
      return frame.threadId === scope.threadId ? { kind, seq, threadId: scope.threadId, message: frame.message } : null;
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
      return { kind, seq, event };
    }
    default: return null;
  }
}
