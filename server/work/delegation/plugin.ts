import { DelegationScheduler, type SubagentRuntime } from "./scheduler.ts";
import { type DelegationPlan } from "./ledger.ts";

export const name = "deepseek-bot-delegation";
export const inject = ["agents", "tools", "subagents"];

type Session = { id: string; isOwnSeq(seq: number): boolean };
type Agent = { session: Session; ctx: { tools: { register(tool: object): () => void } } };
type Execution = { agent?: Agent; signal: AbortSignal };
type Context = {
  agents: { get(id: string): Agent | undefined };
  subagents: SubagentRuntime & { rootOf(agent: Agent): Agent };
  on(event: "session/event", handler: (session: Session, event: {
    type: string; seq: number; data: { source?: { kind?: string; rpcId?: string } };
  }) => void): void;
  on(event: "session/disposed", handler: (session: Session) => void): void;
  on(event: "subagent/start", handler: (event: { id: string; parentSessionId: string; runId: string }) => void): void;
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
  const scheduler = new DelegationScheduler({ home, runtime: ctx.subagents });
  const mounted = new Map<Session, { requestId: string; unmount: () => void }>();
  const detach = (session: Session) => {
    const entry = mounted.get(session);
    if (!entry) return;
    mounted.delete(session);
    scheduler.ledger.revoke(session.id, entry.requestId, config.owner);
    scheduler.cancel(session.id, entry.requestId);
    entry.unmount();
  };

  ctx.on("subagent/start", event => scheduler.observeRun(event));
  ctx.on("session/disposed", detach);
  ctx.on("session/event", (session, event) => {
    if (event.type === "turn/end") { detach(session); return; }
    if (event.type !== "user/message" || !session.isOwnSeq(event.seq)) return;
    const source = event.data.source;
    if (source?.kind !== "user") return;
    const requestId = source.rpcId;
    if (requestId && mounted.get(session)?.requestId === requestId) return;
    detach(session);
    if (!requestId) return;
    const plan = scheduler.ledger.granted(session.id, requestId, config.owner);
    if (!plan) return;
    const parent = ctx.agents.get(session.id);
    if (!parent || parent.session !== session || ctx.subagents.rootOf(parent) !== parent) return;
    const unmount = parent.ctx.tools.register(tool(plan, async (args, exec) => {
      if (exec.agent !== parent || mounted.get(session)?.requestId !== requestId ||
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
    mounted.set(session, { requestId, unmount });
  });
  ctx.effect(() => async () => {
    for (const session of mounted.keys()) detach(session);
    await scheduler.close();
  });
}
