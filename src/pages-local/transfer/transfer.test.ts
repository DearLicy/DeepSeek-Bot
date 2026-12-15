import { expect, it } from "vitest";
import type { TransferArchive, TransferPreview, TransferResult } from "../../../shared/chat-transfer/types";
import { initialData, type PageFile, type PagesDatabase } from "../database";
import { handleTransfer } from "./index";

const models = { selection: () => ({ instanceId: "deepseekOfficial", model: "deepseek-flash" }),
  secret: (value: string) => value.includes("此处为测试凭据") };
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iZtsAAAAASUVORK5CYII=";
const archive: TransferArchive = {
  version: 1,
  sessions: [{
    id: "session-1", title: "迁移检查", createdAt: 1, updatedAt: 3, active: 1,
    messages: [
      { role: "user", at: 1, text: "整理图片", parent: null, files: [
        { name: "图片.png", size: atob(image).length, mime: "image/png", base64: image },
      ] },
      { role: "assistant", at: 2, text: "第一条分支", parent: 0, files: [] },
      { role: "assistant", at: 3, text: "第二条分支", parent: 0, files: [] },
    ],
  }],
};

function setup() {
  let data = initialData(models.selection());
  let blobs = new Map<string, PageFile>();
  let full = false;
  const db: PagesDatabase = {
    async read() { return structuredClone(data); },
    async update(callback) {
      const next = structuredClone(data);
      const files = new Map(blobs);
      const result = callback(next, {
        delete: path => { files.delete(path); },
        put: file => { files.set(file.path, file); if (full) throw new Error("空间不足"); },
      });
      blobs = files;
      data = next;
      return result;
    },
    async attachment(path) { return blobs.get(path); },
    async attachments() { return [...blobs.values()]; },
    close() {},
  };
  const post = <T>(body: unknown) => handleTransfer("/api/chat-transfer", "POST", body, db, models) as Promise<T>;
  const preview = (source = archive) => post<TransferPreview>({ action: "preview", archive: source });
  const confirm = ({ token }: TransferPreview) => post<TransferResult>({ action: "confirm", token });
  const undo = ({ backupId }: TransferResult) => post({ action: "undo", backupId, approved: true });
  return { db, post, preview, confirm, undo, fill: () => { full = true; } };
}

it("只读预览、原子导入、分支还原、重新打开、去重和撤销后恢复", async () => {
  const { db, post, preview, confirm, undo } = setup();
  const before = await db.read();
  const pending = await preview();
  expect(await db.read()).toEqual(before);
  expect(await db.attachments()).toHaveLength(0);
  const result = await confirm(pending);
  await expect(confirm(pending)).rejects.toMatchObject({ status: 409 });
  const snapshot = await db.read();
  const thread = snapshot.threads[result.threadId!];
  expect(thread.messages[0].text).toContain("<attached-image");
  expect(thread.activeLeafId).toBe(thread.messages[1].id);
  expect(thread.messages[2].parentId).toBe(thread.messages[0].id);
  expect(thread.sources).toEqual({});
  expect(await db.attachments()).toHaveLength(1);
  const again = await preview();
  expect(again.summary).toMatchObject({ sessions: 0, duplicates: 1 });
  expect((await confirm(again)).backupId).toBeUndefined();
  const backup = { action: "backup", backupId: result.backupId };
  expect(await post(backup)).toEqual(archive);
  const exported = await post<TransferArchive>({ action: "export", approved: true });
  expect(exported.sessions).toHaveLength(1);
  expect(exported.sessions[0].messages[0].files[0].base64).toBe(image);
  expect(exported.sessions[0].messages[2].parent).toBe(0);
  expect(JSON.stringify(exported)).not.toContain("deepseekOfficial");
  await expect(post({ action: "undo", backupId: result.backupId })).rejects.toThrow();
  await undo(result);
  expect((await db.read()).bots).toEqual(before.bots);
  expect((await db.read()).threads).toEqual(before.threads);
  expect(await db.attachments()).toHaveLength(0);
  await expect(undo(result)).rejects.toMatchObject({ status: 409 });
  const source = await post<TransferArchive>(backup);
  expect((await confirm(await preview(source))).summary.sessions).toBe(1);
  expect(await db.attachments()).toHaveLength(1);
});

it("导入后已有修改或其他会话引用时不能撤销", async () => {
  for (const own of [true, false]) {
    const { db, preview, confirm, undo } = setup();
    const result = await confirm(await preview());
    const file = (await db.attachments())[0];
    await db.update(data => {
      data.threads[own ? result.threadId! : data.bots[0].threadId].messages[0].text = own ? "新增内容" : file.path;
    });
    const after = await db.read();
    await expect(undo(result)).rejects.toMatchObject({ status: 409 });
    expect((await db.read()).threads).toEqual(after.threads);
    expect(await db.attachments()).toHaveLength(1);
  }
});

it("仅阅读会话和切换回答分支后仍可撤销", async () => {
  const { db, preview, confirm, undo } = setup();
  const result = await confirm(await preview());
  await db.update(data => {
    const thread = data.threads[result.threadId!];
    thread.activeLeafId = thread.messages.at(-1)!.id;
    const task = data.bots.find(entry => entry.id === result.botId)!.tasks![0];
    task.unread = false;
    task.lastReadMessageId = thread.activeLeafId;
  });
  await undo(result);
  expect((await db.read()).bots).toHaveLength(1);
  expect(await db.attachments()).toHaveLength(0);
});

it("空间不足、凭据、换页和竞争预览都不会产生部分导入", async () => {
  const { db, preview, confirm, fill } = setup();
  const before = await db.read();
  const bad = structuredClone(archive);
  bad.sessions[0].messages[0].text = "此处为测试凭据";
  await expect(preview(bad)).rejects.toMatchObject({ status: 400 });
  const stale = await preview();
  await expect(setup().confirm(stale)).rejects.toMatchObject({ status: 409 });
  const fresh = await preview();
  await expect(confirm(stale)).rejects.toMatchObject({ status: 409 });
  fill();
  await expect(confirm(fresh)).rejects.toThrow("空间不足");
  expect(await db.read()).toEqual(before);
  expect(await db.attachments()).toHaveLength(0);
});

it("旧站本地会话仅在点击确认后读取，保留文字、分支和图片，过滤账户字段及签名", async () => {
  const { post } = setup();
  await expect(post({ action: "recover" })).rejects.toMatchObject({ status: 400 });
  const { recoverLegacySessions } = await import("./recover");
  const input = {
    id: "session-1", title: "迁移检查", createdAt: 1, updatedAt: 3, rootMessageId: "q",
    messages: [
      { id: "q", role: "user", content: "整理图片", createdAt: 1, parentId: null, selectedChildId: "a1",
        files: [{ id: "f", name: "图片.png", serverId: "不保留", isImage: true, size: atob(image).length }] },
      { id: "a1", role: "assistant", createdAt: 2, parentId: "q", providerId: "不保留", latestReminder: "不保留",
        blocks: [{ type: "thinking", thinking: "不保留", signature: "不保留" }, { type: "text", text: "第一条分支" }] },
      { id: "a2", role: "assistant", createdAt: 3, parentId: "q", blocks: [{ type: "text", text: "第二条分支" }] },
    ],
  };
  const file = new Blob([Uint8Array.from(atob(image), char => char.charCodeAt(0))], { type: "image/png" });
  expect(await recoverLegacySessions([input], new Map([["f", file]]))).toEqual(archive);
  await expect(recoverLegacySessions([{ ...input, rootMessageId: "missing" }], new Map())).rejects.toThrow(/不完整/);
  await expect(recoverLegacySessions([input], new Map(), value => value.includes("整理图片"))).rejects.toThrow(/密钥/);
});
