import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareDelegation } from "./bridge.ts";
import { apply } from "./plugin.ts";

type Context = Parameters<typeof apply>[0];
type Agent = NonNullable<ReturnType<Context["agents"]["get"]>>;
type Tool = {
  name: string;
  execute(args: unknown, execution: { agent: Agent; signal: AbortSignal }): Promise<string>;
};
const requestId = "request";
const plan = { count: 4, concurrency: 2 };
const tasks = Array.from({ length: plan.count }, (_, index) =>
  ({ label: "核对" + index, prompt: "检查第" + index + "段" }));

// 真实宿主桥和分工插件分别打开同一份授权记录。只替换 Cordis 事件与 DSH 子任务。
function fixture(home: string) {
  const bridge = prepareDelegation(home);
  const events = new EventEmitter();
  const cleanup: Array<() => Promise<void>> = [];
  let mounted: Tool | undefined;
  const register = vi.fn((entry: object) => {
    mounted = entry as Tool;
    return () => { if (mounted === entry) mounted = undefined; };
  });
  function agent(id: string): Agent {
    return { session: { id, isOwnSeq: seq => seq >= 10 }, ctx: { tools: { register } } };
  }
  const root = agent("root");
  const child = agent("child");
  const members = new Map([[root.session.id, root], [child.session.id, child]]);
  const capacityOf = vi.fn(() => ({ running: 0, limit: 2 }));
  const startActivation = vi.fn<Context["subagents"]["startActivation"]>(async spec => {
    events.emit("subagent/start", { id: spec.childId, parentSessionId: spec.parent.session.id, runId: "run-" + spec.label });
    const output = [{ type: "text", text: "完成" + spec.label }];
    return { childId: spec.childId, result: Promise.resolve({ stopReason: "completed", output }), dispose: async () => {} };
  });
  const ctx: Context = {
    agents: { get: id => members.get(id) },
    subagents: { rootOf: () => root, capacityOf, startActivation },
    on: events.on.bind(events),
    effect: setup => { cleanup.push(setup()); },
  };
  apply(ctx, bridge.patch[0].insert[0].config);
  // DSH 在 user/message 前捕获本轮工具。入队时可以展示，实际消费后才能执行。
  function queue(agent = root, rpcId = requestId, kind = "user", seq = 10) {
    events.emit("session/event", agent.session, {
      type: "agent/inbox/spliced", seq, data: { inserted: [{ source: { kind, rpcId } }] },
    });
  }
  function consume(agent = root, rpcId = requestId, kind = "user", seq = 11) {
    events.emit("session/event", agent.session, { type: "user/message", seq, data: { source: { kind, rpcId } } });
  }
  function message(agent = root, rpcId = requestId, kind = "user", seq = 10) {
    queue(agent, rpcId, kind, seq);
    consume(agent, rpcId, kind, seq + 1);
  }
  function invoke(tool: Tool, actor = root, work = tasks) {
    return tool.execute({ tasks: work }, { agent: actor, signal: new AbortController().signal });
  }
  async function close() {
    try { for (const release of cleanup.splice(0)) await release(); }
    finally { bridge.close(); }
  }
  return { bridge, root, child, events, register, capacityOf, startActivation, queue, consume, message, invoke, tool: () => mounted, close };
}

let home: string;
let host: ReturnType<typeof fixture>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bot-delegation-plugin-"));
  vi.stubEnv("DSH_HOME", home);
  host = fixture(home);
});
afterEach(async () => {
  try { await host.close(); }
  finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

describe("当前工作会话的分工授权", () => {
  it("只接受当前宿主、原父会话、本轮用户提交的请求", () => {
    const { bridge, root, child, message, register } = host;
    const other = prepareDelegation(home);
    try {
      other.grant(root.session.id, "other", plan);
      bridge.grant(root.session.id, requestId, plan);
      bridge.grant(child.session.id, requestId, plan);
      message(root, "other");
      message(root, requestId, "agent");
      message(root, requestId, "user", 8);
      message(child);
      message({ ...root, session: { ...root.session } });
      expect(register).not.toHaveBeenCalled();
      message();
      message();
      expect(register).toHaveBeenCalledOnce();
      expect(host.tool()?.name).toBe("bot_delegate");
    } finally { other.close(); }
  });

  it("入队时准备原生工具，实际消费前不准执行，后续排队不抢占当前请求", async () => {
    const { root, bridge, queue, consume, invoke, startActivation } = host;
    bridge.grant(root.session.id, requestId, plan);
    bridge.grant(root.session.id, "next", plan);
    queue();
    const prepared = host.tool()!;
    expect(prepared.name).toBe("bot_delegate");
    await expect(invoke(prepared)).rejects.toThrow();
    expect(startActivation).not.toHaveBeenCalled();
    consume();
    queue(root, "next", "user", 12);
    expect(host.tool()).toBe(prepared);
    const summary = await invoke(prepared);
    expect(summary).toContain("完成核对0");
    expect(bridge.status(root.session.id, requestId)?.phase).toBe("completed");
    expect(bridge.status(root.session.id, "next")).toBeUndefined();
    expect(startActivation).toHaveBeenCalledTimes(4);
  });

  it("当前轮执行期间新排队的授权，留给下一轮从收件箱读取", async () => {
    const { bridge, root, events, queue, consume, invoke } = host;
    bridge.grant(root.session.id, requestId, plan);
    events.emit("session/event", root.session, { type: "turn/start", seq: 10, data: {} });
    queue(root, requestId, "user", 11);
    expect(host.tool()).toBeUndefined();
    events.emit("session/event", root.session, { type: "turn/end", seq: 12, data: {} });
    root.inbox = { nextTurn: [{ source: { kind: "user", rpcId: requestId } }] };
    events.emit("session/event", root.session, { type: "turn/start", seq: 13, data: {} });
    const prepared = host.tool()!;
    expect(prepared.name).toBe("bot_delegate");
    await expect(invoke(prepared)).rejects.toThrow();
    consume(root, requestId, "user", 14);
    expect(await invoke(prepared)).toContain("完成核对0");
  });

  it("工具执行时重新校验调用者、授权与总数，重复调用只接受原任务清单", async () => {
    const { root, child, bridge, invoke, startActivation } = host;
    bridge.grant(root.session.id, requestId, plan);
    host.message();
    const tool = host.tool()!;
    await expect(invoke(tool, child)).rejects.toThrow();
    await expect(invoke(tool, { ...root })).rejects.toThrow();
    await expect(invoke(tool, root, tasks.slice(1))).rejects.toThrow();
    expect(startActivation).not.toHaveBeenCalled();
    const answer = await invoke(tool);
    for (const task of tasks) expect(answer).toContain("完成" + task.label);
    await invoke(tool);
    await expect(invoke(tool, root, tasks.toReversed())).rejects.toThrow();
    expect(startActivation).toHaveBeenCalledTimes(4);
    for (const [spec] of startActivation.mock.calls) expect(spec.parent).toBe(root);
    const state = bridge.status(root.session.id, requestId);
    expect(state?.phase).toBe("completed");
    expect(state?.tasks.map(task => task.runId)).toEqual(tasks.map(task => "run-" + task.label));
    host.events.emit("session/event", root.session, { type: "turn/end", seq: 12, data: {} });
    expect(host.tool()).toBeUndefined();
    host.message();
    expect(host.tool()).toBeUndefined();
    await expect(invoke(tool)).rejects.toThrow();
  });

  it("断开宿主后即使留有旧工具引用也不能发起任务", async () => {
    host.bridge.grant(host.root.session.id, requestId, plan);
    host.message();
    const tool = host.tool()!;
    host.bridge.close();
    await expect(host.invoke(tool)).rejects.toThrow();
    expect(host.startActivation).not.toHaveBeenCalled();
  });

  it("父会话释放后取消名额等待，不继承到下一条用户消息", async () => {
    const { root, bridge, events, capacityOf } = host;
    bridge.grant(root.session.id, requestId, plan);
    capacityOf.mockReturnValue({ running: 2, limit: 2 });
    host.message();
    const pending = host.invoke(host.tool()!);
    await vi.waitFor(() => expect(capacityOf).toHaveBeenCalled());
    events.emit("session/disposed", root.session);
    await pending;
    expect(bridge.status(root.session.id, requestId)?.phase).toBe("cancelled");
    expect(host.startActivation).not.toHaveBeenCalled();
    host.message(root, "next");
    expect(host.tool()).toBeUndefined();
  });
});
