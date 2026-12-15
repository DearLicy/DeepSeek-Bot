import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseTransfer } from "./legacy.ts";

// 在 Pages 工作流已经打开的原版设置窗口中运行。样本由锁定的旧版导出器生成。
export async function verifyLegacyImport({ page, capture }) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const bytes = await readFile(".tmp/legacy-tools/deepseek_data-sample.zip");
  const original = parseTransfer(bytes);
  const zip = { name: "deepseek_data-sample.zip", mimeType: "application/zip", buffer: bytes };
  const input = page.locator("[data-transfer-file]");
  const button = name => page.getByRole("button", { name, exact: true });
  const dialog = page.locator("[data-settings-dialog]").filter({ has: page.locator("[data-transfer-summary]") });
  const state = () => page.evaluate(async () => {
    const get = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await get(indexedDB.open("deepseek-bot.pages.v1"));
    const tx = db.transaction(["pages", "files"]);
    const [data, files] = await Promise.all([
      get(tx.objectStore("pages").get("current")), get(tx.objectStore("files").getAll()),
    ]);
    db.close();
    const row = data.transfer?.undo;
    const thread = row && data.threads[row.threadIds[0]];
    const image = row && files.find(file => file.path === row.paths[0]);
    return {
      bots: data.bots.length, threads: Object.keys(data.threads).length, files: files.length,
      backup: data.transfer?.backup instanceof Blob,
      restored: !!(thread && image && image.blob.size > 0 && image.mime === "image/png" &&
        thread.messages.length === 3 && thread.messages[0].text.includes(image.path) &&
        thread.messages[0].text.includes("目录.pdf") && thread.activeLeafId === thread.messages[1].id &&
        thread.messages[2].parentId === thread.messages[0].id && !Object.keys(thread.sources).length),
    };
  });
  await page.locator('[data-settings-page="transfer"]:visible').first().click();
  await input.waitFor({ state: "attached" });
  const before = await state();
  // 同源旧站数据仅写入本次隔离的浏览器上下文，不读取用户站点。
  await page.evaluate(async sample => {
    const get = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const req = indexedDB.open("chat-demo", 11);
    req.onupgradeneeded = () => {
      for (const name of ["sessions", "files", "sessionSummaries"]) req.result.createObjectStore(name, { keyPath: "id" });
    };
    const db = await get(req);
    const tx = db.transaction(["sessions", "files"], "readwrite");
    const img = sample.messages[0].files[0];
    const blob = new Blob([Uint8Array.from(atob(img.base64), ch => ch.charCodeAt(0))], { type: img.mime });
    tx.objectStore("files").put({ id: "a", blob });
    tx.objectStore("sessions").put({
      id: sample.id, title: sample.title, createdAt: sample.createdAt, updatedAt: sample.updatedAt,
      rootMessageId: "m0",
      messages: sample.messages.map((m, i) => ({
        id: "m" + i, role: m.role, parentId: m.parent === null ? null : "m" + m.parent, createdAt: m.at,
        ...(i === 0 ? { selectedChildId: "m1", content: m.text, files: m.files.map((file, n) => ({
          id: n ? "b" : "a", name: file.name, size: file.size, isImage: n === 0, serverId: "不应写入备份",
        })) } : { blocks: [{ type: "text", text: m.text }], latestReminder: "不应写入备份" }),
      })),
    });
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    db.close();
  }, original.sessions[0]);
  await button("找回旧版聊天").click();
  await dialog.getByText("旧版画册", { exact: true }).waitFor();
  const [found] = await Promise.all([
    page.waitForEvent("download"), dialog.getByRole("button", { name: "下载所选会话的备份" }).click(),
  ]);
  const chunks = [];
  for await (const chunk of await found.createReadStream()) chunks.push(chunk);
  assert.deepEqual(parseTransfer(Buffer.concat(chunks)), original);
  await found.delete();
  await dialog.getByRole("button", { name: "取消" }).click();
  assert.deepEqual(await state(), before);
  await input.setInputFiles(zip);
  await dialog.getByText("旧版画册", { exact: true }).waitFor();
  await dialog.getByText(/1 个附件缺少可用原件/).waitFor();
  await capture("chat-transfer-preview");
  await dialog.getByRole("button", { name: "取消" }).click();
  assert.deepEqual(await state(), before);

  async function check(inputFile) {
    await input.setInputFiles(inputFile);
    await dialog.getByRole("button", { name: "检查重复" }).click();
  }
  async function commit() {
    await dialog.getByRole("button", { name: "备份并导入" }).click();
    await button("撤销导入").waitFor();
    assert.deepEqual(await state(), {
      bots: before.bots + 1, threads: before.threads + 1,
      files: before.files + 1, backup: true, restored: true,
    });
  }
  async function undo() {
    await button("撤销导入").click();
    await button("确认撤销").click();
    await button("撤销导入").waitFor({ state: "hidden" });
    assert.deepEqual(await state(), { ...before, backup: true });
  }
  await check(zip);
  await commit();
  await capture("chat-transfer-success");
  await check(zip);
  await dialog.getByText(/已跳过 1 个重复会话/).waitFor();
  await dialog.getByRole("button", { name: "完成" }).click();
  const [download] = await Promise.all([page.waitForEvent("download"), button("下载备份").click()]);
  const parts = [];
  for await (const chunk of await download.createReadStream()) parts.push(chunk);
  const backup = Buffer.concat(parts);
  assert.deepEqual(parseTransfer(backup), original);
  await download.delete();
  await undo();
  await check({ name: "backup.json", mimeType: "application/json", buffer: backup });
  await commit();
  await undo();
}
