import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { recordEvents } from "../testing/events.ts";
import { createWorkDriver, type WorkDriverOptions, type WorkEngine } from "./driver.ts";
import type { DshHost, DshStatus } from "./dsh/types.ts";
import { workDirectory } from "./sessions.ts";

const botId = "工程师", threadId = "会话", turnId = "第一条指令";
const target = { instanceId: "deepseekOfficial", key: "原始授权仅供测试", model: "deepseek-flash" };
const token = "网关临时授权仅供测试";
const fixtureInput = { instanceId: target.instanceId, displayName: undefined, enabled: true, environment: {}, config: {} };
let root: string;
let input: SendTurnInput;
let instance: ProviderInstance;
let work: ReturnType<typeof createWorkDriver>;
let state: DshStatus;
let events: RuntimeEvent[];
let host: DshHost;
let options: WorkDriverOptions;

function turn(id = turnId, engine: WorkEngine = "dsh") {
  return work.forTurn(instance, { engine, target, turnId: id });
}
const current = () => work.current(botId, threadId)!;

beforeEach(async () => {
  root = workDirectory(mkdtempSync(join(tmpdir(), "deepseek-work-driver-")));
  const cwd = join(root, "项目");
  mkdirSync(cwd);
  input = { botId, threadId, text: "核对项目", model: target.model, cwd, resumeCursor: "聊天游标" };
  instance = await makeFakeDriver({ kind: "deepseekOfficial" }).driver.create(fixtureInput);
  state = { active: true, running: true, pendingInput: [], queued: 0, cursor: 0, events: [], requests: [] };
  host = {
    start: vi.fn(async () => ({ workspaceId: "项目工作区" })),
    create: vi.fn(async () => ({ workspaceId: "项目工作区", sessionId: "工作游标" })),
    prompt: vi.fn<DshHost["prompt"]>(async ({ requestId }) => {
      expect(current()).toMatchObject({ phase: "submitted", requestId, workspaceId: "项目工作区", sessionId: "工作游标" });
      state.activeRequestId = requestId;
      return { accepted: true } as const;
    }),
    status: vi.fn(async () => structuredClone(state)),
    respond: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    loginUrl: vi.fn(async () => "仅主进程使用的地址"),
    close: vi.fn(async () => {}),
  };
  events = [];
  options = {
    dataDir: root, publish: event => events.push(event), pollMs: 4,
    runtime: id => ({ id, node: "node", command: id === "dsh" ? "node" : id, args: id === "dsh" ? ["dsh"] : [], root, version: "1" }),
    dsh: vi.fn(() => host),
    gateway: vi.fn(async () => ({
      url: "http://127.0.0.1:1234", baseUrl: "http://127.0.0.1:1234/v1", model: "模型别名", token, renew: () => true,
      signal: new AbortController().signal, close: async () => {},
    })),
    onFiles: vi.fn(),
  };
  work = createWorkDriver(options);
});

afterEach(async () => {
  await work.close();
  rmSync(root, { recursive: true, force: true });
});

describe("同一工作会话", () => {
  it("先落盘再提交，同轮去重，不把旧答复或另一轮的请求带进来", async () => {
    const { adapter } = turn();
    const log = recordEvents(adapter);
    state.outcome = "completed";
    state.outcomeRequestId = "旧请求";
    state.output = "旧回复";
    const sent = await Promise.all([adapter.sendTurn(input), turn().adapter.sendTurn(input)]);
    expect(sent).toEqual([{ turnId }, { turnId }]);
    expect(host.prompt).toHaveBeenCalledOnce();
    expect(host.create).toHaveBeenCalledOnce();
    expect(options.dsh).toHaveBeenCalledWith(expect.objectContaining({
      protocol: "deepseek", modelBaseUrl: "http://127.0.0.1:1234", modelToken: token,
    }));
    expect(host.prompt).toHaveBeenCalledWith({ sessionId: "工作游标", requestId: current().requestId, text: input.text, model: "模型别名" });
    await expect(adapter.sendTurn({ ...input, text: "修改任务" })).rejects.toThrow();
    await expect(turn("下一条").adapter.sendTurn(input)).rejects.toThrow();
    expect(await work.loginUrl(botId, threadId)).toBe("仅主进程使用的地址");
    await expect(work.loginUrl("无关的助手", threadId)).rejects.toThrow();
    expect(events.some(event => event.type === "turn.completed")).toBe(false);
    const requestId = current().requestId;
    state.cursor = 9;
    state.events = [
      { seq: 1, requestId: "其他请求", kind: "assistant/message", text: "无关回复" },
      { seq: 2, requestId, kind: "tool/call", callId: "工具一", tool: "读取", text: "文件" },
      { seq: 3, requestId, kind: "tool/result", callId: "工具一", text: "已读取", ok: true },
      { seq: 4, requestId, kind: "subagent/start", subagentId: "子任务一", text: "复核" },
      { seq: 5, requestId, kind: "subagent/end", subagentId: "子任务一", text: "已完成" },
      { seq: 6, requestId, kind: "assistant/message", text: "核对完毕 " + token + target.key, usage: { input: 10, output: 5 } },
      { seq: 7, requestId, kind: "turn/end", text: "completed", ok: true },
      { seq: 8, requestId: "后来的请求", kind: "assistant/message", text: "后来的回复" },
    ];
    await log.until(e => e.type === "turn.completed");
    expect(current()).toMatchObject({ phase: "completed", seq: 9 });
    expect(events).toEqual(log.events);
    expect(events.every(event => event.provider === "deepseekAgent" && event.providerInstanceId === target.instanceId &&
      event.turnId === turnId && event.threadId === threadId)).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: "session.started", sessionId: null }));
    expect(events).toContainEqual(expect.objectContaining({ type: "subagent.completed", agentId: "子任务一" }));
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", usage: { input: 10, output: 5 } });
    for (const secret of ["旧回复", "无关回复", "后来的回复", "工作游标", "仅主进程使用的地址", token, target.key]) {
      expect(JSON.stringify(events)).not.toContain(secret);
    }
    await expect(turn().adapter.sendTurn(input)).rejects.toThrow();
    const second = turn("追问");
    await second.adapter.sendTurn({ ...input, text: "再改一处" });
    expect(host.create).toHaveBeenCalledOnce();
    expect(host.prompt).toHaveBeenCalledTimes(2);
    expect(current().requestId).not.toBe(requestId);
    expect(host.status).toHaveBeenCalledWith("工作游标", 9);
    log.stop();
  });

  it("分工只为本轮已启动的子智能体补发一次结束，保留原生结果和父模型回复", async () => {
    const delegation = { count: 4, concurrency: 2 };
    const claimDelegation = vi.fn(() => delegation);
    const { adapter } = work.forTurn(instance, { engine: "dsh", target, turnId, claimDelegation });
    const log = recordEvents(adapter);
    await adapter.sendTurn(input);
    const { requestId } = current();
    expect(claimDelegation).toHaveBeenCalledOnce();
    expect(host.prompt).toHaveBeenCalledWith(expect.objectContaining({ requestId, delegation }));
    const parent = { sessionId: "工作游标", requestId, phase: "running" as const, concurrency: 2 };
    const first = { index: 0, childId: "甲", runId: "运行一" };
    const second = { index: 1, childId: "乙", runId: "运行二" };
    const third = { index: 2, childId: "丙", runId: "运行三" };
    const fourth = { index: 3, childId: "丁", runId: "运行四" };
    const progress = host.delegationStatus = vi.fn<NonNullable<DshHost["delegationStatus"]>>()
      .mockImplementationOnce(() => { throw new Error("暂时不可读"); })
      .mockReturnValueOnce({ ...parent, requestId: "另一轮", tasks: [{ ...first, phase: "failed" }] })
      .mockReturnValueOnce({ ...parent, sessionId: "另一个会话", tasks: [{ ...first, phase: "failed" }] })
      .mockReturnValueOnce({ ...parent, tasks: [{ ...first, phase: "running" }] })
      .mockReturnValue({ ...parent, tasks: [
        { ...first, runId: "其他运行", phase: "failed" }, { ...second, phase: "completed" },
        { ...third, phase: "failed" }, { ...fourth, phase: "cancelled" },
      ] });
    state.cursor = 3;
    state.events = [
      { seq: 1, requestId, kind: "subagent/start", subagentId: "甲", text: "检查" },
      { seq: 2, requestId, kind: "subagent/start", subagentId: "乙", text: "复核" },
      { seq: 3, requestId: "另一轮", kind: "subagent/start", subagentId: "丁", text: "不应串入" },
    ];
    await log.until(e => e.type === "subagent.completed" && e.agentId === "乙");
    expect(progress).toHaveBeenCalledWith(parent.sessionId, requestId);
    expect(events.filter(e => e.type === "subagent.completed")).toHaveLength(1);
    progress.mockReturnValue({ ...parent, tasks: [
      { ...first, phase: "completed" }, { ...second, phase: "completed" },
      { ...third, phase: "cancelled" }, { ...fourth, phase: "failed" },
    ] });
    state.cursor = 9;
    state.events.push(
      { seq: 4, requestId, kind: "subagent/end", subagentId: "乙", text: "晚到的结束" },
      { seq: 5, requestId, kind: "subagent/end", subagentId: "甲", text: "原生结果" },
      { seq: 6, requestId, kind: "subagent/start", subagentId: "丙", text: "汇总" },
      { seq: 7, requestId, kind: "subagent/start", subagentId: "丁", text: "复查" },
      { seq: 8, requestId, kind: "assistant/message", text: "父模型回复" },
      { seq: 9, requestId, kind: "turn/end", text: "completed", ok: true },
    );
    await log.until(e => e.type === "turn.completed");
    expect(events.filter(e => e.type === "subagent.completed")).toMatchObject([
      { agentId: "乙", status: "done", output: "子任务 2 已完成" },
      { agentId: "甲", status: "done", output: "原生结果" },
      { agentId: "丙", status: "failed", output: "子任务 3 已取消" },
      { agentId: "丁", status: "failed", output: "子任务 4 失败" },
    ]);
    expect(events.filter(e => e.type === "item.completed")).toMatchObject([{ itemType: "assistant_text", text: "父模型回复" }]);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    expect(host.prompt).toHaveBeenCalledOnce();
    log.stop();
  });

  it("重启和回执丢失只恢复已提交的请求，按已应用的游标排除重复输出", async () => {
    vi.mocked(host.prompt).mockRejectedValueOnce(new Error("回执丢失"));
    await turn().adapter.sendTurn(input);
    const { requestId } = current();
    state.cursor = 4;
    state.activeRequestId = requestId;
    state.events = [{ seq: 4, requestId, kind: "assistant/message", text: "已经完成第一步" }];
    await vi.waitFor(() => expect(current().seq).toBe(4));
    await work.close();
    work = createWorkDriver(options);
    const { adapter } = work.forTurn(instance, { engine: "dsh", target, turnId, reconnect: true });
    const log = recordEvents(adapter);
    state.cursor = 5;
    state.running = false;
    state.outcome = "completed";
    state.outcomeRequestId = requestId;
    state.output = "已经完成第一步";
    state.events.push({ seq: 5, requestId, kind: "turn/end", ok: true, text: "completed" });
    await adapter.sendTurn({ ...input, text: "" });
    await log.until(e => e.type === "turn.completed");
    expect(host.prompt).toHaveBeenCalledOnce();
    expect(host.create).toHaveBeenCalledOnce();
    expect(host.status).toHaveBeenCalledWith("工作游标", 4);
    expect(events.filter(event => event.type === "item.completed")).toHaveLength(1);
    log.stop();
  });

  it("审批、提问只能由当前会话各回答一次，原生端先答后关闭旧卡片", async () => {
    const { adapter } = turn();
    const log = recordEvents(adapter);
    state.requests = [{ id: "审批", kind: "approval", text: "允许写入吗" }, { id: "提问", kind: "question", text: "颜色" }];
    await adapter.sendTurn(input);
    const ask = await log.until(e => e.type === "request.opened" && e.requestType === "permission");
    const question = await log.until(e => e.type === "request.opened" && e.requestType === "question");
    const id = ask.requestId!;
    expect(ask).toMatchObject({ requiresExplicitApproval: true });
    expect(await adapter.respondToRequest("另一个会话", id, { behavior: "allow" })).toBe("unavailable");
    expect(await adapter.respondToRequest(threadId, id, { behavior: "answer", message: "允许" })).toBe("unavailable");
    expect(await Promise.all([
      adapter.respondToRequest(threadId, id, { behavior: "allow" }),
      adapter.respondToRequest(threadId, id, { behavior: "deny" }),
    ])).toEqual(["allowed-once", "unavailable"]);
    expect(host.respond).toHaveBeenCalledWith("工作游标", "审批", "allow");
    state.requests = [];
    const settled = await log.until(e => e.type === "request.resolved" && e.requestId === question.requestId);
    expect(settled).toMatchObject({ source: "peer", behavior: "answer" });
    expect(await adapter.respondToRequest(threadId, question.requestId!, { behavior: "answer", message: "蓝色" })).toBe("unavailable");
    expect(host.respond).toHaveBeenCalledOnce();
    log.stop();
  });

  it("仅取消受管请求的活动轮次，保留原生队列", async () => {
    const { adapter } = turn();
    const log = recordEvents(adapter);
    await adapter.sendTurn(input);
    const requestId = current().requestId;
    state.queued = 2;
    state.activeRequestId = "另一个请求";
    await adapter.interruptTurn(threadId);
    await adapter.interruptTurn(threadId, "另一个轮次");
    expect(host.cancel).not.toHaveBeenCalled();
    state.activeRequestId = requestId;
    await adapter.interruptTurn(threadId, turnId);
    expect(host.cancel).toHaveBeenCalledExactlyOnceWith("工作游标");
    state.outcome = "cancelled";
    state.outcomeRequestId = requestId;
    expect(await log.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(current().phase).toBe("cancelled");
    expect(state.queued).toBe(2);
    log.stop();
  });

  it("仅按当前请求的审计编号同步原生审批结果，无法确认时不推定允许", async () => {
    const { adapter } = turn();
    const log = recordEvents(adapter);
    state.requests = [
      { id: "操作一", approvalId: "审计一", kind: "approval", text: "确认写入" },
      { id: "操作二", approvalId: "审计二", kind: "approval", text: "确认覆盖" },
    ];
    await adapter.sendTurn(input);
    const first = await log.until(event => event.type === "request.opened" && event.summary === "确认写入");
    const second = await log.until(event => event.type === "request.opened" && event.summary === "确认覆盖");
    state.requests = [];
    state.cursor = 2;
    state.events = [
      { seq: 1, kind: "approval/decided", requestId: current().requestId, approvalId: "审计一", ok: true, text: "" },
      { seq: 2, kind: "approval/decided", requestId: "其他轮次", approvalId: "审计二", ok: true, text: "" },
    ];
    const settled = (id?: string) => log.until(event => event.type === "request.resolved" && event.requestId === id);
    expect(await settled(first.requestId)).toMatchObject({ source: "peer", behavior: "allow" });
    expect(await settled(second.requestId)).toMatchObject({ source: "unavailable", behavior: "deny" });
    expect(host.respond).not.toHaveBeenCalled();
    log.stop();
  });

  it("只提交工作区内的普通文件，拒绝目录、越界路径和指向外部的符号链接", async () => {
    const file = join(input.cwd!, "结果 #1.txt");
    writeFileSync(file, "成果");
    const outside = join(root, "外部.txt");
    writeFileSync(outside, "不应出现");
    if (process.platform !== "win32") symlinkSync(outside, join(input.cwd!, "链接"));
    const { adapter } = turn();
    const log = recordEvents(adapter);
    await adapter.sendTurn(input);
    const requestId = current().requestId;
    state.cursor = 1;
    state.events = [{ seq: 1, requestId, kind: "deliverables/presented", text: "成果文件",
      files: ["结果 #1.txt", file, ".", outside, "../外部.txt", "链接"] }];
    state.outcome = "completed";
    state.outcomeRequestId = requestId;
    await log.until(e => e.type === "turn.completed");
    expect(options.onFiles).toHaveBeenCalledExactlyOnceWith({ botId, threadId, turnId, workspace: input.cwd, paths: [file] });
    log.stop();
  });

  it("拒绝受限来源、无效目录和不匹配的模型，不启动引擎或申请模型授权", async () => {
    const readOnly = work.forTurn(instance, { engine: "dsh", target, turnId, reconnect: true });
    await expect(readOnly.adapter.sendTurn(input)).rejects.toThrow();
    for (const patch of [{ guestConfined: true }, { linkLimited: true as const }, { cwd: "." }, { model: "别的模型" }]) {
      await expect(turn().adapter.sendTurn({ ...input, ...patch })).rejects.toThrow();
    }
    expect(options.gateway).not.toHaveBeenCalled();
    expect(host.prompt).not.toHaveBeenCalled();
    expect(current()).toBeUndefined();
  });

  it("自定义模型只将短期授权交给 DSH，撤销授权后关闭现场", async () => {
    let enabled = true;
    const custom = { instanceId: "自定义渠道", key: "独立测试密钥", model: "自定义模型", active: () => enabled };
    const { adapter } = work.forTurn({ ...instance, instanceId: custom.instanceId }, { engine: "dsh", turnId, target: custom });
    const log = recordEvents(adapter);
    await adapter.sendTurn({ ...input, model: custom.model });
    expect(options.dsh).toHaveBeenCalledWith(expect.objectContaining({
      protocol: "openai", modelBaseUrl: "http://127.0.0.1:1234/v1", model: "模型别名", modelToken: token,
    }));
    expect(JSON.stringify(vi.mocked(options.dsh!).mock.calls)).not.toContain(custom.key);
    enabled = false;
    await log.until(e => e.type === "runtime.error" && e.terminal === true);
    expect(host.close).toHaveBeenCalledOnce();
    await expect(work.loginUrl(botId, threadId)).rejects.toThrow();
    log.stop();
  });

  it("官方动态模型原样交给宿主，搜索权限改变时更新授权并续用工作会话", async () => {
    const model = "deepseek-v4-flash";
    vi.mocked(options.gateway!).mockImplementation(async () => ({
      url: "http://127.0.0.1:1234", baseUrl: "http://127.0.0.1:1234/v1", model, token, renew: () => true,
      signal: new AbortController().signal, close: async () => {},
    }));
    const official = (id: string, search: boolean) => work.forTurn(instance, {
      engine: "dsh", target: { ...target, model, search }, turnId: id,
    }).adapter;
    const first = official(turnId, true);
    const log = recordEvents(first);
    await first.sendTurn({ ...input, model });
    state.outcome = "completed";
    state.outcomeRequestId = current().requestId;
    await log.until(e => e.type === "turn.completed");
    await official("关闭搜索后追问", false).sendTurn({ ...input, model });
    expect(host.close).toHaveBeenCalledOnce();
    expect(options.gateway).toHaveBeenCalledTimes(2);
    expect(options.dsh).toHaveBeenLastCalledWith(expect.objectContaining({ protocol: "deepseek", model }));
    expect(host.create).toHaveBeenCalledOnce();
    expect(host.prompt).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "工作游标", model }));
    log.stop();
  });

  it.each(["codex", "claude"] as const)("%s 沿用原生适配器，恢复工作游标并统一回传外层轮次", async engine => {
    const provider = engine === "codex" ? "codex" : "claudeAgent";
    const fake = makeFakeDriver({ kind: provider });
    const sent: SendTurnInput[] = [];
    options.cli = vi.fn(async args => {
      expect(args).toMatchObject({ engine, model: "模型别名", modelToken: token, botId, threadId,
        modelBaseUrl: "http://127.0.0.1:1234" + (engine === "claude" ? "" : "/v1") });
      const cli = await fake.driver.create(fixtureInput);
      cli.adapter.sendTurn = async turnInput => {
        sent.push(turnInput);
        const base = { provider, threadId, turnId: "原生轮次", createdAt: "时间", eventId: "事件" };
        const { emit } = fake.created.get(target.instanceId)!;
        emit({ ...base, type: "turn.started" });
        emit({ ...base, type: "session.started", sessionId: "原生工作会话" });
        emit({ ...base, type: "turn.completed", ok: true });
        return { turnId: base.turnId };
      };
      return cli;
    });
    expect(await turn(turnId, engine).adapter.sendTurn(input)).toEqual({ turnId });
    expect(current()).toMatchObject({ sessionId: "原生工作会话", phase: "completed" });
    expect(await turn("追问", engine).adapter.sendTurn(input)).toEqual({ turnId: "追问" });
    expect(sent.map(item => item.resumeCursor)).toEqual([undefined, "原生工作会话"]);
    expect(events.every(event => event.provider === provider && event.turnId !== "原生轮次")).toBe(true);
    expect(fake.disposed).toHaveLength(2);
    expect(host.create).not.toHaveBeenCalled();
  });
});
