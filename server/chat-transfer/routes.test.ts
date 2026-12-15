import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateArchive } from "../../shared/chat-transfer/validate.ts";
import { ATTACHMENTS_DIR, __resetAttachmentAccountingForTests } from "../attachments.ts";
import { DATA_DIR } from "../config.ts";
import { closeMessageDb, threadsReferencing } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/pass.ts";
import { Store } from "../store.ts";
import { workspaceDir } from "../workspace.ts";
import { createChatTransferRoutes } from "./routes.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/FOkAAAAASUVORK5CYII=";
const image = { name: '图 & "标".png', base64: png, size: Buffer.from(png, "base64").length, mime: "image/png" };
const source = {
  id: "old_chat", title: "旧对话", createdAt: 10, updatedAt: 15, active: 1,
  messages: [
    { role: "user", at: 11, text: "看看这张图", files: [image, { name: "缺少原件.pdf", size: 524 }] },
    { role: "assistant", at: 12, text: "答复一", files: [] },
    { role: "assistant", at: 13, text: "答复二", parent: 0, files: [] },
  ],
};
const archive = { version: 1, sessions: [source] };
const preview = { action: "preview", archive };
const desktop: RequestAuth = { kind: "loopback", scopes: ["admin"], desktopViewer: true };
function admin(): Extract<RequestAuth, { kind: "session" }> {
  const now = Date.now();
  return {
    kind: "session", scopes: ["admin"], via: "cookie",
    session: {
      id: randomUUID(), scopes: ["admin"], label: "测试端", tokenHash: "0".repeat(64),
      createdAt: now, lastSeenAt: now, expiresAt: now + 60_000,
    },
  };
}

function reset() {
  closeMessageDb();
  rmSync(DATA_DIR, { force: true, recursive: true });
  __resetAttachmentAccountingForTests();
}
beforeEach(reset);
afterEach(() => {
  vi.restoreAllMocks();
  reset();
});

function fixture() {
  const store = new Store(() => ({ instanceId: "deepseekOfficial", model: "test" }));
  const control = { live: true, busy: false, key: "private-demo", beforeDelete: () => {} };
  const route = createChatTransferRoutes({
    store, maxBots: 100, allowed: () => control.live, secret: text => text.includes(control.key),
    inUse: () => control.busy,
    remove: async (id, check) => {
      await Promise.resolve();
      control.beforeDelete();
      check();
      return { status: store.deleteBot(id) ? 200 : 404 };
    },
  });
  const call = async (body?: object, auth: RequestAuth = desktop, path = "/api/chat-transfer") => {
    const json = vi.fn();
    const result = await route({
      path, method: body ? "POST" : "GET", url: new URL(path, "http://localhost"), auth, json,
      readBody: async () => body, req: {} as IncomingMessage, res: { setHeader: vi.fn() } as unknown as ServerResponse,
    });
    return { status: json.mock.calls[0]?.[1], data: json.mock.calls[0]?.[2], result };
  };
  const confirm = async (raw: object = archive, auth?: RequestAuth) => {
    const offer = await call({ action: "preview", archive: raw }, auth);
    expect(offer.status).toBe(200);
    const answer = await call({ action: "confirm", token: offer.data.token }, auth);
    expect(answer.status).toBe(200);
    return answer.data;
  };
  return { call, confirm, store, control };
}

it("预览不写盘，确认只创建私有助手，保留消息分支、缺件标记和图片，刷新后仍可去重和恢复", async () => {
  const { store, call } = fixture();
  const original = store.createBot({ name: "原助手" }, { seedMessages: false });
  store.appendMessage(original.threadId, { kind: "text", role: "user", text: "保留原内容" });
  const second = { ...source, id: "another", title: "第二段", createdAt: 20 };
  const two = { version: 1, sessions: [source, { ...source, id: "copy", title: "仅改名" }, second] };
  const offer = await call({ action: "preview", archive: two });
  expect(offer.status).toBe(200);
  expect(offer.data.summary).toEqual({ sessions: 2, duplicates: 1, messages: 6, files: 2, missing: 2 });
  expect(store.bots).toHaveLength(1);
  expect(existsSync(join(DATA_DIR, "chat-transfer"))).toBe(false);
  expect(existsSync(ATTACHMENTS_DIR) ? readdirSync(ATTACHMENTS_DIR) : []).toEqual([]);
  const apply = { action: "confirm", token: offer.data.token };
  const applied = await call(apply);
  expect(applied.status).toBe(200);
  const { botId, threadId, backupId } = applied.data;
  expect((await call(apply)).status).toBe(409);
  expect(store.bots).toHaveLength(2);
  expect(store.bot(botId)).toMatchObject({ visibility: "admins", name: "旧版会话" });
  expect(store.tasks(botId).map(t => t.title)).toEqual(["旧对话", "第二段"]);
  const rows = store.messagesFor(threadId);
  expect(rows).toHaveLength(3);
  expect(rows[0].text).toContain('name="图 &amp; &quot;标&quot;.png"');
  expect(rows[0].text).toContain("缺少原件.pdf");
  expect(rows[1].role).toBe("bot");
  expect(rows[2].parentId).toBe(rows[0].id);
  expect(store.activeLeaf(threadId)).toBe(rows[1].id);
  expect(store.messagesFor(original.threadId)[0].text).toBe("保留原内容");
  const names = readdirSync(ATTACHMENTS_DIR);
  expect(names).toHaveLength(1);
  expect(readFileSync(join(ATTACHMENTS_DIR, names[0])).toString("base64")).toBe(png);
  expect(threadsReferencing(names[0])).toHaveLength(2);
  const saved = await call({ action: "backup", backupId });
  expect(saved.data).toEqual(validateArchive({ version: 1, sessions: [source, second] }));
  expect(JSON.stringify(saved.data)).not.toContain(DATA_DIR);
  closeMessageDb();
  const restart = fixture();
  expect((await restart.call()).data).toEqual({ backupId, canUndo: true });
  expect((await restart.confirm(two)).summary).toMatchObject({ sessions: 0, duplicates: 3 });
  expect(restart.store.bots).toHaveLength(2);
  expect((await restart.call({ action: "undo", backupId })).status).toBe(400);
  const undo = { action: "undo", approved: true, backupId };
  expect((await restart.call(undo)).data).toEqual({ ok: true });
  expect(restart.store.messagesFor(original.threadId)[0].text).toBe("保留原内容");
  expect(existsSync(join(ATTACHMENTS_DIR, names[0]))).toBe(false);
  expect((await restart.call()).data).toEqual({ backupId, canUndo: false });
  expect((await restart.call(undo)).status).toBe(409);
  const restore = await restart.call({ action: "backup", backupId });
  expect((await restart.confirm(restore.data)).summary.sessions).toBe(2);
});

it("确认和备份绑定管理员设备，拒绝其他会话、低权限账号、服务、票据和过期预览", async () => {
  const { call, control, store } = fixture();
  const first = admin();
  const other = admin();
  for (const auth of [
    { ...desktop, trust: "service" }, { ...desktop, companionDevice: "手机" }, { ...first, via: "ticket" },
    { ...first, scopes: ["client"] }, { ...first, session: { ...first.session, token: true } },
  ]) expect((await call(preview, auth as RequestAuth)).status).toBe(403);
  expect((await call(preview, desktop, "/api/else")).result).toBe(PASS);
  const { token } = (await call(preview, first)).data;
  expect((await call({ action: "confirm", token }, other)).status).toBe(409);
  const time = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(time + 600_000);
  expect((await call({ action: "confirm", token }, first)).status).toBe(409);
  now.mockRestore();
  const expired = (await call(preview, first)).data.token;
  control.live = false;
  expect((await call({ action: "confirm", token: expired }, first)).status).toBe(403);
  control.live = true;
  expect((await call({ action: "confirm", token: expired }, first)).status).toBe(409);
  expect(store.bots).toHaveLength(0);
  const stale = (await call(preview, other)).data.token;
  const next = (await call(preview, first)).data.token;
  const { backupId } = (await call({ action: "confirm", token: next }, first)).data;
  expect((await call({ action: "confirm", token: stale }, other)).status).toBe(409);
  expect((await call({ action: "backup", backupId }, other)).status).toBe(409);
  expect((await call({ action: "undo", approved: true, backupId }, other)).status).toBe(409);
  expect((await call(undefined, other)).data).toEqual({});
  expect(store.bots).toHaveLength(1);
});

it("迁入前复核密钥、附件路径、图片类型及管理员授权，不把错误中的私有内容返回客户端", async () => {
  const { call, store, control } = fixture();
  const data = (row: object) => ({ action: "preview", archive: { version: 1, sessions: [row] } });
  const imageWith = (patch: object) => data({ ...source, messages: [{ ...source.messages[0], files: [{ ...image, ...patch }] }] });
  for (const action of [
    data({ ...source, cwd: "/private" }), data({ ...source, title: control.key }),
    imageWith({ name: "../越界.png" }), imageWith({ mime: "image/gif" }), imageWith({ path: "/private" }),
    data({ ...source, messages: [{ ...source.messages[0], text: '<attached-image path="/private" />' }] }),
    { ...preview, apiKey: control.key },
  ]) {
    const reply = await call(action);
    expect(reply.status).toBe(400);
    expect(JSON.stringify(reply.data)).not.toContain(control.key);
  }
  const { token } = (await call(preview)).data;
  control.key = "答复二";
  expect((await call({ action: "confirm", token })).status).toBe(400);
  expect(store.bots).toHaveLength(0);
});

it("新增消息或退出授权时阻止撤销，在删除前再次检查宿主变化", async () => {
  const { control, store, call, confirm } = fixture();
  const { backupId, threadId, botId } = await confirm();
  const undo = { action: "undo", approved: true, backupId };
  control.busy = true;
  expect((await call(undo)).status).toBe(409);
  control.busy = false;
  control.beforeDelete = () => { control.live = false; };
  expect((await call(undo)).status).toBe(403);
  control.live = true;
  control.beforeDelete = () => { store.appendMessage(threadId, { kind: "text", role: "user", text: "新消息" }); };
  expect((await call(undo)).status).toBe(409);
  expect(store.bot(botId)).toBeTruthy();
  expect(store.messagesFor(threadId).at(-1)?.text).toBe("新消息");
  expect((await call()).data.canUndo).toBe(false);
});

it("保留已被别的会话复用的图片，不删除新增的工作区文件", async () => {
  const { store, call, confirm } = fixture();
  const { backupId, threadId, botId } = await confirm();
  const undo = { action: "undo", approved: true, backupId };
  const folder = workspaceDir(botId);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "笔记"), "新增内容");
  expect((await call(undo)).status).toBe(409);
  expect(readFileSync(join(folder, "笔记"), "utf8")).toBe("新增内容");
  rmSync(folder, { recursive: true });
  const bot = store.createBot({ name: "其他助手" }, { seedMessages: false });
  store.appendMessage(bot.threadId, { kind: "text", role: "user", text: store.messagesFor(threadId)[0].text });
  expect((await call(undo)).status).toBe(200);
  expect(readdirSync(ATTACHMENTS_DIR)).toHaveLength(1);
});

it("部分写入失败只清理本次记录，保留原会话、原附件和原备份", async () => {
  const { store, call, confirm } = fixture();
  const { backupId, threadId } = await confirm();
  const files = readdirSync(ATTACHMENTS_DIR);
  const save = store.importTranscript.bind(store);
  const injected = vi.spyOn(store, "importTranscript")
    .mockImplementationOnce(save).mockImplementationOnce(() => { throw new Error("私有路径"); });
  const sessions = [21, 22].map(at => ({ ...source, createdAt: at, id: "another" + at }));
  const { token } = (await call({ action: "preview", archive: { version: 1, sessions } })).data;
  const result = await call({ action: "confirm", token });
  expect(result.status).toBe(500);
  expect(JSON.stringify(result.data)).not.toContain("私有路径");
  expect(store.messagesFor(injected.mock.calls[0][0])).toHaveLength(0);
  expect(store.messagesFor(threadId)).toHaveLength(3);
  expect(store.bots).toHaveLength(1);
  expect(readdirSync(ATTACHMENTS_DIR)).toEqual(files);
  expect((await call()).data.backupId).toBe(backupId);
});

it.skipIf(process.platform === "win32")("拒绝把图片写到符号链接指向的目录", async () => {
  const { store, call } = fixture();
  const target = join(DATA_DIR, "other");
  mkdirSync(target, { recursive: true });
  symlinkSync(target, ATTACHMENTS_DIR, "dir");
  const { token } = (await call(preview)).data;
  expect((await call({ action: "confirm", token })).status).toBe(409);
  expect(readdirSync(target)).toHaveLength(0);
  expect(store.bots).toHaveLength(0);
});
