// 仅在 Actions 从旧提交读取导出器，不将旧客户端、旧存储或登录配置引入当前应用。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { parseTransfer } from "./legacy.ts";
import { summarize } from "./validate.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true", "仅允许 Actions 运行旧版归档验收");
const source = "2a8893c612744de8f014dbd34941b7c3db907d3b";
const folder = resolve(".tmp/legacy-tools");
const scratch = join(folder, "old");
await mkdir(join(scratch, "history"), { recursive: true });
for (const file of ["branches.ts", "history/format.ts", "history/paths.ts", "history/exportArchive.ts",
  "history/toArchive.ts", "history/zipWriter.ts"]) {
  const bytes = execFileSync("git", ["show", source + ":apps/pages/src/services/chat/" + file]);
  await writeFile(join(scratch, file), bytes);
}
// 与数据库交互的唯一输入为一张人工样例图片。错误提示和国际化不在这个成功路径上。
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iZtsAAAAASUVORK5CYII=";
await writeFile(join(scratch, "db.ts"), 'export async function loadFile(id) { if (id === "a") return new Blob([Buffer.from("' +
  image + '", "base64")], {type:"image/png"}); throw new Error("未提供原件"); }');
await writeFile(join(scratch, "describe.ts"), 'export function describeReply() { throw new Error("不应读取错误模板"); }');
await writeFile(join(scratch, "history/errors.ts"), 'export function fail() { throw new Error("旧版导出器拒绝样例"); }');
const output = join(folder, "writer.mjs");
await build({
  entryPoints: [join(scratch, "history/exportArchive.ts")], outfile: output,
  bundle: true, platform: "node", format: "esm", target: "node24",
});
const { exportArchive } = await import(pathToFileURL(output).href);
const time = Date.UTC(2026, 10, 11, 2, 33, 23);
const assistant = { id: "reply", parentId: "first", role: "assistant", status: "done", createdAt: time + 1,
  blocks: [{ type: "thinking", thinking: "不应显示的思考字段" }, { type: "text", text: "已整理图片资料。" }] };
const blob = await exportArchive([{
  id: "room-1", rootMessageId: "first", title: "旧版画册", createdAt: time, updatedAt: time + 2,
  messages: [
    { id: "first", parentId: null, selectedChildId: "reply", role: "user", content: "请整理图片。", createdAt: time,
      files: [
        { id: "a", isImage: true, name: "照片.png", size: Buffer.from(image, "base64").length },
        { id: "b", isImage: false, name: "目录.pdf", size: 1024 },
      ] },
    assistant,
    { ...assistant, id: "retry", createdAt: time + 2, blocks: [{ type: "text", text: "另一次回答。" }] },
  ],
}]);
const bytes = Buffer.from(await blob.arrayBuffer());
const archive = parseTransfer(bytes);
const summary = summarize(archive.sessions);
assert.deepEqual(summary, { sessions: 1, duplicates: 0, messages: 3, files: 1, missing: 1 });
const [session] = archive.sessions;
assert.equal(session.active, 1);
assert.equal(session.messages[0].files[0].base64, image);
assert.deepEqual(session.messages.map(message => message.parent), [null, 0, 0]);
assert.deepEqual(session.messages.map(message => message.text), ["请整理图片。", "已整理图片资料。", "另一次回答。"]);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const report = { source, sha256, format: 3, summary, passed: true };
await writeFile(join(folder, "deepseek_data-sample.zip"), bytes);
const evidence = resolve("evidence/chat-transfer/legacy.json");
await mkdir(dirname(evidence), { recursive: true });
await writeFile(evidence, JSON.stringify(report, null, 2));
console.log("旧版导出归档已还原", JSON.stringify(report));
