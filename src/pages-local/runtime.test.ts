import { afterEach, describe, expect, it, vi } from "vitest";
import { relayEventSource, serverFetch, setRelayLink, type ServerLink } from "../lib/relay-server";
import { initialData, type PageFile, type PagesDatabase } from "./database";
import { pageEvents } from "./events";
import type { PageChat, PageModels } from "./model";
import { json, ModelProblem, OFFICIAL } from "./model/types";
import { createPagesLocalLink } from "./runtime";
import { activeMessages } from "./threads";

const selection = { instanceId: OFFICIAL, model: "deepseek-flash" };
const encoder = new TextEncoder();
const pages: ServerLink[] = [];
afterEach(() => {
  for (const page of pages.splice(0)) page.close();
});

function fixture() {
  let data = initialData(selection);
  const blobs = new Map<string, PageFile>();
  const db: PagesDatabase = {
    read: async () => structuredClone(data),
    async update(callback) {
      const next = structuredClone(data);
      const answer = callback(next, {
        put: file => { blobs.set(file.path, file); },
        delete: path => { blobs.delete(path); },
      });
      data = next;
      return answer;
    },
    attachment: async path => blobs.get(path),
    attachments: async () => [...blobs.values()],
    close: vi.fn(),
  };
  let version = "original";
  const conversation = vi.fn<PageModels["chat"]>(async (input: PageChat) => {
    input.onThinking("核对");
    input.onText("这");
    input.onText("是回答");
    input.onUsage?.({ inputTokens: 12, outputTokens: 3 });
    return { text: "这是回答", thinking: "核对" };
  });
  const secret = "private-value";
  const models: PageModels = {
    selection: () => selection, config: () => ({ deepseek: { configured: true, revision: version } }),
    secret: text => text.includes(secret), revision: () => version, clear: vi.fn(), instances: () => [],
    dispatch: async (path, method) => path === "/api/config" && method === "PATCH"
      ? json({ deepseek: { configured: true, revision: version } }) : undefined,
    chat: conversation,
  };
  const open = () => {
    const page = createPagesLocalLink({ db, models, channel: false });
    pages.push(page);
    return page;
  };
  const link = open();
  const { id, threadId } = data.bots[0];
  const base = "/api/bots/" + id;
  const send = (text: string, sendId: string = crypto.randomUUID()) =>
    request(link, base + "/messages", "POST", { text, sendId, threadId });
  const messages = () => data.threads[threadId].messages;
  return {
    secret, link, base, id, threadId, send, db, messages, conversation, models, blobs, open,
    rotate() { version = "changed"; },
    async finish() {
      await vi.waitFor(async () => expect((await request(link, "/api/bots")).bots[0].busy).toBe(false));
    },
  };
}

async function request(page: ServerLink, path: string, method = "GET", body?: unknown, expected = 200) {
  const response = await page.fetch(path, {
    method, headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: encoder.encode(JSON.stringify(body)) }),
  });
  expect(response.status).toBe(expected);
  return response.json();
}

describe("原版页面的本地接口", () => {
  it("配对切换期间不把尚未发出的配置请求转给静态站点", async () => {
    const f = fixture();
    const native = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("不应访问站点"));
    try {
      setRelayLink(f.link);
      setRelayLink(null);
      await expect(serverFetch("/api/config", { method: "PATCH", body: f.secret })).rejects.toMatchObject({ name: "AbortError" });
      expect(native).not.toHaveBeenCalled();
    } finally {
      setRelayLink({ fetch: async () => json({}), close() {} });
      setRelayLink(null);
      native.mockRestore();
    }
  });
  it("用原快照打开内置助手并保存欢迎记录，模型凭据不进入对话库", async () => {
    const f = fixture();
    expect(await request(f.link, "/api/auth/session")).toEqual({ kind: "loopback" });
    const snapshot = await request(f.link, "/api/bots?messages=200&tail=20");
    expect(snapshot).toMatchObject({ bots: [{ id: f.id, name: "DeepSeek", defaultBot: {}, threadId: f.threadId }], groups: [] });
    expect(snapshot.cursor).toBeTruthy();
    await request(f.link, "/api/config", "PUT", { onboarding: { completedAt: "今天", version: 1 } });
    const answer = await request(f.link, "/api/config", "PATCH", { deepseek: { key: f.secret } });
    expect(answer).toMatchObject({ deepseek: { configured: true }, rooms: { turnTimeoutMinutes: 10 }, onboarding: { completedAt: "今天" } });
    expect(JSON.stringify(await f.db.read())).not.toContain(f.secret);
    await request(f.link, "/api/config", "PUT", { profile: { name: f.secret } }, 400);
    expect((await f.db.read()).settings.profile).toBeUndefined();
  });

  it("同一发送编号只计一次，重开后恢复用户消息、回答、用量与活动分支，不保存思考", async () => {
    const f = fixture();
    const first = await f.send("你好", "once");
    await f.finish();
    const second = await f.send("你好", "once");
    expect(second.message.id).toBe(first.message.id);
    f.link.close();
    const reloaded = await request(f.open(), "/api/bots");
    expect(reloaded.bots[0].messages.map((row: { text: string }) => row.text).slice(-2)).toEqual(["你好", "这是回答"]);
    expect(reloaded.bots[0].tasks[0].usage).toMatchObject({ input: 12, output: 3, turns: 1 });
    expect(reloaded.bots[0].activeLeafId).toBe(reloaded.bots[0].messages.at(-1).id);
    expect(f.conversation).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(reloaded)).not.toContain("核对");
  });

  it("首屏游标与原实时接口衔接，思考、正文和结束帧只到达一次", async () => {
    const f = fixture();
    const snapshot = await request(f.link, "/api/bots");
    await f.send("测试流式输出");
    await f.finish();
    const source = relayEventSource(f.link, "/api/events?since=" + encodeURIComponent(snapshot.cursor));
    const events: Array<{ kind: string; resumed?: boolean; event?: { type: string; delta?: string } }> = [];
    source.onmessage = row => events.push(JSON.parse(row.data));
    await vi.waitFor(() => expect(events.some(row => row.event?.type === "turn.completed")).toBe(true));
    expect(events[0]).toMatchObject({ kind: "hello", resumed: true });
    expect(events.flatMap(row => row.event?.delta ?? [])).toEqual(["核对", "这", "是回答"]);
    expect(events.filter(row => row.kind === "message")).toHaveLength(2);
    source.close();
  });

  it("切换并编辑消息后沿当前分支构造历史，不把旁支发给模型", async () => {
    const f = fixture();
    const first = await f.send("第一版");
    await f.finish();
    await request(f.link, f.base + "/messages/" + first.message.id + "/edit", "POST", {
      threadId: f.threadId, text: "新版本", sendId: "edit",
    });
    await f.finish();
    const after = (await f.db.read()).threads[f.threadId];
    expect(activeMessages(after).map(m => m.text)).not.toContain("第一版");
    await request(f.link, f.base + "/active-branch", "POST", { threadId: f.threadId, messageId: first.message.id });
    await f.send("继续");
    await f.finish();
    expect(f.conversation.mock.calls.at(-1)?.[0].history).toEqual([
      { role: "user", text: "第一版" }, { role: "assistant", text: "这是回答" },
    ]);
  });

  it("预热输入框不创建空会话，相同会话创建请求得到同一条记录", async () => {
    const f = fixture();
    const path = f.base + "/tasks";
    await request(f.link, path, "POST", { prepare: true, sendId: "a" });
    expect((await f.db.read()).bots[0].tasks).toHaveLength(1);
    const first = await request(f.link, path, "POST", { sendId: "a" });
    const again = await request(f.link, path, "POST", { sendId: "a" });
    expect(first.bot.threadId).toBe(again.bot.threadId);
    expect(again.bot.tasks).toHaveLength(2);
    const prior = await request(f.link, path + "/" + f.threadId, "POST");
    expect(prior.bot.messages[0].helperIntro).toBe(true);
    const other = await request(f.link, "/api/bots", "POST", { name: "研究员" });
    await request(f.link, path + "/" + other.bot.threadId, "POST", {}, 404);
  });

  it("按消息编号向前分页，模型与思考档位按会话切换", async () => {
    const f = fixture();
    const modelSelection = { ...selection, effort: "high", webSearch: true };
    await request(f.link, f.base + "/tasks/" + f.threadId, "PATCH", { modelSelection });
    await f.send("查询");
    await f.finish();
    expect(f.conversation.mock.calls[0][0].selection).toEqual(modelSelection);
    const latest = await request(f.link, "/api/threads/" + f.threadId + "/messages?limit=1");
    expect(latest.hasMore).toBe(true);
    const older = await request(f.link, "/api/threads/" + f.threadId + "/messages?limit=1&before=" + latest.messages[0].id);
    expect(older.messages[0].text).toBe("查询");
  });

  it("仅本轮附件进入模型，删除草稿不能删除已发送的附件", async () => {
    const f = fixture();
    const url = "/api/files?name=note.txt&uploadId=a";
    const upload = () => f.link.fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: encoder.encode("资料") });
    const { path } = await (await upload()).json();
    expect((await (await upload()).json()).path).toBe(path);
    await f.send('阅读\n<attached-file path="' + path + '" name="note.txt" />');
    await f.finish();
    const input = f.conversation.mock.calls[0][0];
    expect(input.text).toBe("阅读");
    expect(await input.attachments[0].blob.text()).toBe("资料");
    await request(f.link, "/api/attachments/" + path, "DELETE");
    expect(f.blobs.has(path)).toBe(true);
    await f.send("继续");
    await f.finish();
    expect(f.conversation.mock.calls[1][0].attachments).toHaveLength(0);
    expect(f.conversation.mock.calls[1][0].history[0]).toEqual({ role: "user", text: "阅读" });
  });

  it("连续排队任务在同一个会话锁内依次提交，每条回执只出现一次", async () => {
    const f = fixture();
    let finish!: () => void;
    f.conversation.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { text: "第一条回复" };
    });
    await f.send("首先");
    const second = await f.send("其次", "two");
    const third = await f.send("最后", "three");
    expect(second.queued && third.queued).toBe(true);
    finish();
    await f.finish();
    expect(f.conversation.mock.calls.map(([turn]) => turn.text)).toEqual(["首先", "其次", "最后"]);
    expect(f.messages().filter(row => row.queueId).map(row => row.queueId)).toEqual([second.queueId, third.queueId]);
    expect(f.conversation.mock.calls[1][0].history).toEqual([
      { role: "user", text: "首先" }, { role: "assistant", text: "第一条回复" },
    ]);
  });

  it("密钥变化后不向新账号提交已接受的排队消息", async () => {
    const f = fixture();
    let finish!: () => void;
    f.conversation.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { text: "旧账号回复" };
    });
    await f.send("进行中");
    const queue = await f.send("下一条", "next");
    expect(queue.queued).toBe(true);
    expect((await f.send("下一条", "next")).queueId).toBe(queue.queueId);
    f.rotate();
    finish();
    await f.finish();
    expect(f.conversation).toHaveBeenCalledTimes(1);
    expect(f.messages().at(-1)?.text).toContain("凭据已变化");
    await f.send("确认后的第一条");
    await f.finish();
    expect(f.conversation.mock.calls.at(-1)?.[0].history).toEqual([]);
    expect(f.messages().some(row => row.text === "下一条")).toBe(true);
  });

  it("取消排队和中止当前轮各自生效，旧停止请求不能打断后续轮次", async () => {
    const f = fixture();
    f.conversation.mockImplementationOnce(async input => {
      await new Promise<void>((_, reject) => input.signal.addEventListener("abort", () => reject(input.signal.reason)));
      return { text: "" };
    });
    const first = await f.send("暂停这一轮");
    const queued = await f.send("取消排队");
    await request(f.link, f.base + "/queue/" + queued.queueId, "DELETE", { threadId: f.threadId });
    const stop = (turnId: string) => request(f.link, f.base + "/interrupt", "POST", { threadId: f.threadId, turnId });
    expect((await stop("older")).outcome).toBe("already-stopped");
    expect((await stop(first.message.turnId)).outcome).toBe("stopped");
    await f.finish();
    expect(f.conversation).toHaveBeenCalledTimes(1);
    expect(f.messages().at(-1)?.text).toContain("已停止");
  });

  it("未知异常只保留固定中文提示，关闭连接会撤销后续操作", async () => {
    const f = fixture();
    f.conversation.mockRejectedValueOnce(new Error(f.secret));
    await f.send("请回答");
    await f.finish();
    expect(JSON.stringify(f.messages())).not.toContain(f.secret);
    f.conversation.mockRejectedValueOnce(new ModelProblem("模型暂不可用。"));
    await f.send("重试");
    await f.finish();
    expect(f.messages().at(-1)?.text).toBe("模型暂不可用。");
    f.link.close();
    expect(f.models.clear).toHaveBeenCalledTimes(1);
    await expect(f.link.fetch("/api/bots")).rejects.toMatchObject({ name: "AbortError" });
  });

  it("超出回放窗口时强制读取新快照，关闭事件流时取消心跳", async () => {
    const events = pageEvents();
    const cursor = events.cursor();
    for (let count = 0; count < 257; count++) events.emit({ kind: "message", count });
    const source = events.subscribe(cursor).body!.getReader();
    expect(new TextDecoder().decode((await source.read()).value)).toContain('"resumed":false');
    events.close();
    expect((await source.read()).done).toBe(true);
  });
});
