import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { checkPlan, DelegationLedger, type DelegationPlan } from "./ledger.ts";

export function delegationPrompt(text: string, plan: DelegationPlan) {
  checkPlan(plan);
  return text + "\n\n用户已为这次工作授权分工。请调用一次 bot_delegate，把工作拆成 " + plan.count +
    " 个不重复、范围清楚的子任务，最多并行 " + plan.concurrency +
    " 个。各项写入范围须避免冲突。请在同一轮核对汇总结果和失败项，不要另外创建子智能体。";
}

export function prepareDelegation(home: string) {
  // 源码由受管 Node 直接读取。发行时主服务与该插件分别打包，主服务入口和公共模块都在根目录。
  const entry = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./plugin.ts" : "./work/delegation/plugin.js", import.meta.url));
  const owner = randomUUID();
  const ledger = new DelegationLedger(home);
  let closed = false;
  return {
    patch: [{ insert: [{ id: "deepseek-bot-delegation", name: entry, config: { owner } }] }],
    grant: (sessionId: string, requestId: string, plan: DelegationPlan) => ledger.grant(sessionId, requestId, plan, owner),
    status: (sessionId: string, requestId: string) => ledger.query(sessionId, requestId),
    close() {
      if (closed) return;
      closed = true;
      try { ledger.revokeOwner(owner); }
      finally { ledger.close(); }
    },
  };
}
