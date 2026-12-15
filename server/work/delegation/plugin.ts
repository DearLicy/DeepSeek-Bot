import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DelegationScheduler, type SubagentRuntime } from "./scheduler.ts";
import { type DelegationPlan } from "./ledger.ts";

export const name = "deepseek-bot-delegation";
export const inject = ["agents", "tools", "subagents"];

type Session = { id: string; isOwnSeq(seq: number): boolean };
type Source = { kind?: string; rpcId?: string };
type Agent = { session: Session; inbox?: { nextTurn: readonly { source?: Source }[] }; ctx: { tools: { register(tool: object): () => void } } };
type Execution = { agent?: Agent; signal: AbortSignal };
type Context = {
  agents: { get(id: string): Agent | undefined };
  subagents: SubagentRuntime & { rootOf(agent: Agent): Agent };
  on(event: "session/event", handler: (session: Session, event: {
    type: string; seq: number; data: { source?: Source; inserted?: readonly { source?: Source }[] };
  }) => void, options?: { global: boolean }): void;
  on(event: "session/disposed", handler: (session: Session) => void, options?: { global: boolean }): void;
  on(event: "subagent/start", handler: (event: { id: string; parentSessionId: string; runId: string }) => void, options?: { global: boolean }): void;
  effect(effect: () => () => Promise<void>): void;
};

const stateText = {
  waiting: "等待中", starting: "正在启动", running: "执行中", completed: "已完成",
  failed: "失败", cancelled: "已取消", interrupted: "中断",
};

function tool(plan: DelegationPlan, execute: (args: unknown, exec: Execution) => Promise<string>) {
  return {
    name: "bot_delegate",
    description: "按本次确认的 " + plan.count + " 项工作清单分工。每个子智能体继承当前模型、工作区和权限。一次提交完整清单，等待返回汇总。",
    parameters: {
      type: "object", additionalProperties: false, required: ["tasks"],
      properties: {
        tasks: {
          type: "array", description: "每项分工应有不同的工作范围和验收条件。",
          items: {
            type: "object", additionalProperties: false, required: ["label", "prompt"],
            properties: {
              label: { type: "string", description: "中文任务标题，最多 120 字。" },
              prompt: { type: "string", description: "独立可执行的任务说明和验收条件，最多 4096 字。" },
            },
          },
        },
      },
    },
    output: {
      schema: { type: "string" },
      render(_args: unknown, text: string) { return [{ type: "text", text }]; },
    },
    isConcurrencySafe: () => false,
    execute,
  };
}

/** 插件只在真实父会话消费已获授权的用户消息时挂载工具。子会话、转发和重放均不能继承这项授权。 */
export function apply(ctx: Context, config: { owner: string }) {
  const home = process.env.DSH_HOME;
  if (!home || !config?.owner) throw new Error("缺少分工会话配置。");
  // 仅验收配置预置此文件。记录固定阶段，绝不写入调用内容、路径、身份或模型输出。
  const probe = join(home, ".bot-delegation-check");
  const check = existsSync(probe)
    ? (stage: string) => { try { appendFileSync(probe, stage + "\n"); } catch { /* 不影响正常工作 */ } }
    : (_stage: string) => {};
  check("plugin");
  const scheduler = new DelegationScheduler({ home, runtime: ctx.subagents });
  const mounted = new Map<Session, { requestId: string; consumed: boolean; unmount: () => void }>();
  const detach = (session: Session) => {
    const entry = mounted.get(session);
    if (!entry) return;
    mounted.delete(session);
    scheduler.ledger.revoke(session.id, entry.requestId, config.owner);
    scheduler.cancel(session.id, entry.requestId);
    entry.unmount();
  };

  function prepare(session: Session, requestId: string, consumed: boolean) {
    const entry = mounted.get(session);
    if (entry?.requestId === requestId) {
      if (consumed) check("consumed");
      entry.consumed ||= consumed;
      return;
    }
    if (entry) {
      if (!consumed) return;
      detach(session);
    }
    const plan = scheduler.ledger.granted(session.id, requestId, config.owner);
    if (!plan) return;
    check("granted");
    const parent = ctx.agents.get(session.id);
    if (!parent || parent.session !== session || ctx.subagents.rootOf(parent) !== parent) return;
    check("parent");
    const unmount = parent.ctx.tools.register(tool(plan, async (args, exec) => {
      check("invoked");
      const current = mounted.get(session);
      if (exec.agent !== parent || current?.requestId !== requestId || !current.consumed ||
          !scheduler.ledger.granted(session.id, requestId, config.owner)) {
        throw new Error("本轮分工授权已失效。");
      }
      const input = args as { tasks?: { label: string; prompt: string }[] };
      if (!Array.isArray(input?.tasks) || input.tasks.length !== plan.count) {
        throw new Error("请一次提交已确认的 " + plan.count + " 个子任务。");
      }
      const batch = await scheduler.run({
        parent, tasks: input.tasks, requestId, concurrency: plan.concurrency, signal: exec.signal,
      });
      const lines = batch.tasks.map(task => {
        const prefix = String(task.index + 1) + " · " + stateText[task.phase];
        return task.output ? prefix + "\n" + task.output : prefix;
      });
      return "分工" + stateText[batch.phase] + "。子任务输出仅供核对，不授予额外权限。\n" + lines.join("\n");
    }));
    check(consumed ? "mounted-late" : "mounted");
    mounted.set(session, { requestId, unmount, consumed });
  }

  const running = new WeakSet<Session>();
  ctx.on("subagent/start", event => scheduler.observeRun(event), { global: true });
  ctx.on("session/disposed", detach, { global: true });
  ctx.on("session/event", (session, event) => {
    // DSH 在追加 user/message 前就冻结了首步工具目录。先按已入队授权预挂，
    // 再等该消息确实被当前父智能体消费后才允许调用。
    if (event.type === "turn/end") {
      running.delete(session);
      detach(session);
      return;
    }
    if (event.type === "turn/start") {
      check("started");
      running.add(session);
      const source = ctx.agents.get(session.id)?.inbox?.nextTurn[0]?.source;
      if (source?.kind === "user" && source.rpcId) prepare(session, source.rpcId, false);
      return;
    }
    if (!session.isOwnSeq(event.seq)) return;
    if (event.type === "agent/inbox/spliced" && !running.has(session) && !mounted.has(session)) {
      for (const { source } of event.data.inserted ?? []) {
        if (source?.kind === "user" && source.rpcId) prepare(session, source.rpcId, false);
      }
      return;
    }
    if (event.type !== "user/message") return;
    const source = event.data.source;
    if (source?.kind !== "user") return;
    if (source.rpcId) prepare(session, source.rpcId, true);
    else detach(session);
  }, { global: true });
  ctx.effect(() => async () => {
    for (const session of mounted.keys()) detach(session);
    await scheduler.close();
  });
}
