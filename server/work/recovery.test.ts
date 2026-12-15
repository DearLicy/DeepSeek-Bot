import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../store.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { createWorkDriver, type WorkDriverOptions } from "./driver.ts";
import type { WorkModelTarget } from "./gateway/index.ts";
import { recoverWork, workProof, type WorkRecoveryHost } from "./recovery.ts";
import { workDirectory, WorkSessions, type WorkSession } from "./sessions.ts";

const botId = "开发者", threadId = "当前线程";
const source: Message = { id: "原消息", role: "user", kind: "text", at: 3, text: "继续核对并整理报告", requestPending: true };
const origin = { grant: "仅本轮测试的目录授权", approval: "ask", source };
const model: WorkModelTarget = {
  instanceId: "自定义渠道", model: "当前模型", key: "仅作测试的渠道密钥",
  url: "https://example.test", headers: { "x-custom": "测试渠道头部" },
};
const card: Message = {
  id: "等待审批", at: 4, role: "bot", kind: "options", requestMessageId: source.id,
  card: { title: "操作", subtitle: "确认保存", options: ["允许", "拒绝"], requestId: "work-审批", requestType: "permission" },
};
let root: string, sessions: WorkSessions, row: WorkSession, lines: Message[], host: WorkRecoveryHost;

function restart() {
  sessions.close();
  sessions = new WorkSessions(root);
  return recoverWork(sessions, host);
}
const current = () => sessions.current(botId, threadId)!;

beforeEach(() => {
  root = workDirectory(mkdtempSync(join(tmpdir(), "deepseek-recovery-")));
  sessions = new WorkSessions(root);
  row = sessions.claim({ engine: "dsh", workspace: root, botId, threadId, turnId: "本轮",
    instanceId: model.instanceId, model: model.model }, "内容摘要").row;
  sessions.save(row, { phase: "running", sessionId: "原生会话", workspaceId: "工作区", seq: 11, replySeq: 7 });
  sessions.record(row.requestId, source.id, workProof(row, origin, model)!);
  lines = [
    { ...source },
    { id: "已显示", role: "bot", kind: "text", at: 4, text: "已完成第一步",
      turnId: row.turnId, requestMessageId: source.id, itemId: "本轮:reply-7" },
    structuredClone(card), { ...structuredClone(card), id: "别的卡片", requestMessageId: "其他请求" },
  ];
  host = {
    authorize: vi.fn(() => ({ ...origin, target: model })),
    store: {
      activePath: () => lines,
      patchMessage: (_thread, id, patch) => {
        const found = lines.find(line => line.id === id);
        return found ? Object.assign(found, patch) : null;
      },
      appendMessage: (_thread, message) => {
        const entry = { ...message, id: "恢复提示", at: 5 };
        lines.push(entry);
        return entry;
      },
    },
  };
});
afterEach(() => {
  sessions.close();
  rmSync(root, { recursive: true, force: true });
});

describe("服务启动时离线核对工作现场", () => {
  it("从原适配器接收请求到重启后核对，全程只提交一次，不重开引擎、授权或分工", async () => {
    const send = vi.fn(async () => ({ accepted: true } as const));
    const runtime = vi.fn(() => ({ id: "dsh" as const, version: "测试", node: "node", root, command: "node", args: ["dsh"] }));
    const gateway = vi.fn(async () => ({
      url: "http://127.0.0.1:2345", baseUrl: "http://127.0.0.1:2345/v1", model: model.model,
      token: "临时测试授权", signal: new AbortController().signal, renew: () => true, close: async () => {},
    }));
    const options: WorkDriverOptions = {
      dataDir: join(root, "独立宿主"), publish: vi.fn(), runtime, gateway,
      dsh: () => ({
        start: async () => ({ workspaceId: "工作区" }),
        create: async () => ({ workspaceId: "工作区", sessionId: "原生会话" }),
        prompt: send,
        status: async () => ({ active: true, running: true, queued: 0, requests: [], pendingInput: [], cursor: 0, events: [] }),
        respond: vi.fn(), cancel: vi.fn(), loginUrl: vi.fn(), close: async () => {},
      }),
    };
    const original = await makeFakeDriver().driver.create({
      instanceId: model.instanceId, enabled: true, displayName: undefined, environment: {}, config: {},
    });
    const claimDelegation = vi.fn(() => undefined);
    const first = createWorkDriver(options);
    const engine = first.forTurn(original, {
      engine: "dsh", turnId: row.turnId, workspace: root, target: model, origin: () => origin, claimDelegation,
    });
    await engine.adapter.sendTurn({ botId, threadId, text: source.text! });
    const id = first.current(botId, threadId)?.requestId;
    expect(first.tracks(botId, threadId)).toBe(true);
    await first.close();
    const reopened = createWorkDriver(options);
    try {
      expect(reopened.recover(host)).toEqual({ checked: 1, errors: 0 });
      expect(reopened.current(botId, threadId)).toMatchObject({ phase: "failed", requestId: id });
      expect(reopened.recover(host).checked).toBe(0);
      expect(runtime).toHaveBeenCalledOnce();
      expect(gateway).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
      expect(claimDelegation).toHaveBeenCalledOnce();
      expect(lines.at(-1)?.tool?.name).toContain("未能确认");
    } finally { await reopened.close(); }
  });

  it("不把部分回复当作成功，只关闭本条请求的旧审批，并保留原生会话供用户追问", () => {
    expect(restart()).toEqual({ checked: 1, errors: 0 });
    expect(current()).toMatchObject({ phase: "failed", seq: 11, replySeq: 7, sessionId: row.sessionId, requestId: row.requestId });
    expect(lines[0]).toEqual(source);
    expect(lines[1]?.text).toBe("已完成第一步");
    expect(lines[2]?.card).toMatchObject({ answered: "unavailable", dismissed: true });
    expect(lines[3]?.card?.answered).toBeUndefined();
    expect(lines[4]?.tool?.name).toContain("未能确认");
    expect(JSON.stringify(lines)).not.toContain(row.requestId);
    expect(restart()).toEqual({ checked: 0, errors: 0 });
    expect(lines).toHaveLength(5);
    const follow = sessions.claim({ botId, threadId, turnId: "用户追问", engine: "dsh", workspace: root,
      instanceId: model.instanceId, model: model.model }, "新请求").row;
    expect(follow.sessionId).toBe(row.sessionId);
    expect(follow.requestId).not.toBe(row.requestId);
  });

  it("原请求已确认完成时只补状态，忽略其他轮次的回执，重复启动不会重放回答", () => {
    sessions.confirm("无关请求", "failed");
    sessions.confirm(row.requestId, "completed");
    sessions.confirm(row.requestId, "failed");
    expect(restart()).toEqual({ checked: 1, errors: 0 });
    expect(current().phase).toBe("completed");
    expect(lines.filter(line => line.kind === "text")).toHaveLength(2);
    expect(lines.at(-1)?.tool).toMatchObject({ ok: true });
    expect(restart().checked).toBe(0);
  });

  it("停止意图优先于晚到的回执，已停任务不重开或写入成功提示", () => {
    sessions.stopping(row.requestId, true);
    sessions.confirm(row.requestId, "completed");
    restart();
    expect(current().phase).toBe("cancelled");
    expect(lines).toHaveLength(4);
  });

  it.each(["工作区授权", "审批模式", "模型", "密钥", "服务地址", "请求头", "搜索", "消息编辑", "新分支", "离线"] as const)(
    "%s 变化后不回填旧状态或修改聊天", change => {
      const access = { grant: origin.grant, approval: origin.approval, target: { ...model } };
      if (change === "工作区授权") access.grant = "新授权";
      if (change === "审批模式") access.approval = "full";
      if (change === "模型") access.target.model = "其他模型";
      if (change === "密钥") access.target.key = "新的密钥";
      if (change === "服务地址") access.target.url = "https://another.example";
      if (change === "请求头") access.target.headers = {};
      if (change === "搜索") access.target.search = true;
      if (change === "消息编辑") lines[0]!.text = "已编辑";
      if (change === "新分支") lines.push({ ...source, id: "新消息" });
      if (change === "离线") access.target.active = () => false;
      host.authorize = () => access;
      const original = structuredClone(lines);
      sessions.confirm(row.requestId, "completed");
      restart();
      expect(current().phase).toBe("failed");
      expect(lines).toEqual(original);
    },
  );

  it("无法写入会话时一次启动只尝试一次，即使写后中断也不会留下两条提示", () => {
    const append = host.store.appendMessage;
    const interrupted = vi.fn<typeof append>((thread, item) => {
      append(thread, item);
      throw new Error("写入后进程退出");
    });
    host.store.appendMessage = interrupted;
    expect(restart()).toEqual({ checked: 0, errors: 1 });
    expect(interrupted).toHaveBeenCalledOnce();
    expect(restart()).toEqual({ checked: 1, errors: 0 });
    expect(interrupted).toHaveBeenCalledOnce();
    expect(lines).toHaveLength(5);
  });

  it("旧记录无授权回执时只终止旧现场，恢复表不含明文凭据、原文或授权令牌", () => {
    sessions.close();
    const bytes = readFileSync(join(root, "work", "sessions.sqlite"));
    sessions = new WorkSessions(root);
    for (const secret of [model.key, model.headers!["x-custom"]!, origin.grant, source.text!]) {
      expect(bytes.includes(secret)).toBe(false);
    }
    sessions.acknowledge(row.requestId);
    restart();
    expect(host.authorize).not.toHaveBeenCalled();
    expect(current().phase).toBe("failed");
    expect(lines).toHaveLength(4);
  });
});
