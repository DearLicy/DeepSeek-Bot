import { createHmac } from "node:crypto";
import type { Message, Store } from "../store.ts";
import type { WorkModelTarget } from "./gateway/index.ts";
import { workDigest, workFinished, type WorkReceipt, type WorkSession, type WorkSessions } from "./sessions.ts";

type Permission = { grant: string; approval: string };
export type WorkOrigin = Permission & { source: Message };
export type WorkRecoveryHost = {
  store: Pick<Store, "activePath" | "patchMessage" | "appendMessage">;
  authorize(row: WorkSession): (Permission & { target: WorkModelTarget }) | undefined;
};

// 绑定原消息、认证来源和操作授权。密钥、授权令牌、消息内容和自定义头均不写进恢复表。
export function workProof(row: WorkSession, origin: WorkOrigin, target: WorkModelTarget): string | undefined {
  const { source, grant, approval } = origin;
  if (!grant || grant === "expired" || !approval || !target.key || target.signal?.aborted || target.active?.() === false ||
      !row.workspaceId || (row.engine === "dsh" && !row.sessionId) || target.instanceId !== row.instanceId ||
      target.model !== row.model || source.role !== "user" || source.kind !== "text" ||
      source.automated || source.relayed || source.peerAsk || source.via === "api") return;
  return createHmac("sha256", target.key).update(JSON.stringify([
    "work-v1", row.hostId, row.botId, row.threadId, row.turnId, row.requestId, row.engine, row.workspace,
    row.workspaceId, row.engine === "dsh" ? row.sessionId : null, row.instanceId, row.model,
    source.id, source.at, source.parentId, source.queueId, source.sendId, source.sender?.id,
    source.text, source.attachments, grant, approval,
    target.url, target.protocol, target.headers, target.thinking, target.effort, target.search,
  ])).digest("hex");
}

function verified(host: WorkRecoveryHost, row: WorkSession, receipt: WorkReceipt) {
  try {
    const access = host.authorize(row);
    if (!access) return;
    const path = host.store.activePath(row.threadId);
    const source = path.findLast(message => message.role === "user");
    if (!source || source.id !== receipt.messageId || workProof(row, { ...access, source }, access.target) !== receipt.proof) return;
    return { source, tail: path.slice(path.indexOf(source) + 1) };
  } catch {
    // 渠道已删除、密钥已撤销或项目已关闭时，禁止改用其他渠道或恢复上下文。
    return;
  }
}

function settle(sessions: WorkSessions, host: WorkRecoveryHost, row: WorkSession) {
  const receipt = sessions.receipt(row.requestId);
  const conversation = receipt && verified(host, row, receipt);
  const stopped = receipt?.stopping === 1 || conversation?.source.requestCancelled === true;
  // 没有收到原请求的终态时，部分文字、子任务结束或进程退出均不能证明工作已完成。
  const outcome = stopped ? "cancelled" : conversation && receipt?.outcome;
  if (!workFinished(row.phase)) sessions.save(row, { phase: outcome || "failed" });
  if (conversation) {
    const { source, tail } = conversation;
    const own = tail.filter(message => message.role === "bot" && message.requestMessageId === source.id);
    for (const message of own) {
      const card = message.card;
      if (!card?.requestId || card.answered || card.dismissed || message.inbox || card.skillRequest || card.routineRequest ||
          (row.engine === "dsh" && !card.requestId.startsWith("work-")) ||
          (card.requestType !== "permission" && card.requestType !== "question")) continue;
      host.store.patchMessage(row.threadId, message.id, { card: { ...card, answered: "unavailable", dismissed: true } });
    }
    const itemId = "work-recovery-" + workDigest([row.requestId]);
    const seen = own.some(message => message.itemId === itemId ||
      (message.turnId === row.turnId && message.turnTerminal && message.turnSucceeded !== undefined));
    // 原请求的 requestPending 只能由原生结算流程清除，启动核对不补造成功回复或执行权限。
    if (!seen && !stopped && source.requestPending === true && row.phase !== "cancelled") {
      const name = row.phase === "completed"
        ? "服务重启前已确认本轮工作完成，可在原会话查看结果。"
        : outcome === "failed" ? "服务重启前，本轮工作已报告失败。可在当前会话继续追问。"
        : "服务已重启，未能确认本轮工作完成。已保留此前的进度，可在当前会话继续追问。";
      host.store.appendMessage(row.threadId, {
        role: "bot", kind: "activity", turnId: row.turnId, itemId, requestMessageId: source.id,
        tool: { name, ok: row.phase === "completed" },
      });
    }
  }
  sessions.acknowledge(row.requestId);
}

// 宿主退出时会关闭所管理的子进程。启动时只做一次离线核对，不创建引擎、分发授权或发起模型请求。
export function recoverWork(sessions: WorkSessions, host: WorkRecoveryHost) {
  let checked = 0, errors = 0;
  for (const row of sessions.pending()) {
    try {
      const latest = sessions.current(row.botId, row.threadId);
      if (!latest || latest.requestId !== row.requestId) continue;
      settle(sessions, host, latest);
      checked++;
    } catch {
      // 单个会话的持久化故障不能阻塞其余会话，也不能让宿主循环重试。
      errors++;
    }
  }
  return { checked, errors };
}
