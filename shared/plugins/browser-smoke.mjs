// 仅用于 Actions。真实 Chromium 使用浏览器入口和 IndexedDB，静态页面与外部目录由拦截器提供。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { build } from "esbuild";

assert.equal(process.env.GITHUB_ACTIONS, "true", "只在 GitHub Actions 中运行");
const { chromium } = createRequire(new URL("../../migration/official.mjs", import.meta.url))("playwright");
const report = { source: "真实 Chromium 和 IndexedDB，模拟 HTTPS 目录", checks: [], passed: false };
const bundle = await build({
  entryPoints: ["shared/plugins/browser.ts"], bundle: true, write: false,
  platform: "browser", format: "iife", globalName: "botPlugins", target: "es2022",
});
const home = "https://pages.example.test/";
const index = "https://catalog.example.test/index.json";
const remote = {
  format: 1, id: "browser-check", name: "网页检查", description: "写一条草稿", author: "示例作者", version: "1.0.0",
  commands: [{ label: "写草稿", target: "draft", template: "请核对文档。" }],
};
const raw = JSON.stringify(remote, null, 2) + "\n";
const { id, version, author, name, description } = remote;
const sha256 = createHash("sha256").update(raw).digest("hex");
const release = { id, version, author, name, description, sha256, bytes: Buffer.byteLength(raw), file: "demo.json" };
const browser = await chromium.launch();
const path = "/api/plugins/bots/bot/threads/main";
async function open(page) {
  await page.goto(home);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => {
    window.api = window.botPlugins.createBrowserPluginApi({
      canEdit: (bot, thread) => bot === "bot" && thread === "main",
      database: "test.plugins",
    });
  });
}
const read = page => page.evaluate(path => window.api.dispatch(path, "GET"), path);
const post = (page, revision, action) => page.evaluate(async ({ path, revision, action }) => {
  try { return await window.api.dispatch(path, "POST", { revision, action }); }
  catch (error) { return { status: error.status }; }
}, { path, revision, action });
let requestCount = 0, sentCredentials = false, escaped = false;
try {
  const ctx = await browser.newContext({ serviceWorkers: "block" });
  await ctx.addCookies([{ name: "example", value: "test", url: index, secure: true }]);
  await ctx.route("**/*", async route => {
    const request = route.request();
    if (request.url() === home) return route.fulfill({ contentType: "text/html", body: "<!doctype html><html lang=zh><link rel=icon href=data:,><title>扩展</title></html>" });
    const isIndex = request.url() === index;
    if (!isIndex && request.url() !== new URL(release.file, index).href) {
      escaped = true;
      return route.abort();
    }
    const headers = await request.allHeaders();
    sentCredentials ||= !!(headers.cookie || headers.authorization || headers.referer);
    requestCount++;
    return route.fulfill({
      contentType: "application/json", headers: { "access-control-allow-origin": "*" },
      body: isIndex ? JSON.stringify({ format: 1, plugins: [release] }) : raw,
    });
  });
  const a = await ctx.newPage(), b = await ctx.newPage();
  await Promise.all([open(a), open(b)]);
  assert.equal((await read(a)).host, "browser");
  const first = await post(a, 0, { type: "install", id: "bot-notes" });
  const confirm = { type: "confirm", token: first.preview.token };
  assert.equal((await read(b)).installed.length, 0);
  assert.equal((await post(b, 0, confirm)).status, 409);
  assert.equal((await post(a, 0, confirm)).snapshot.revision, 1);
  await open(a);
  assert.deepEqual((await read(a)).available, ["bot-notes"]);
  report.checks.push("预览令牌受窗口限制，安装结果可跨刷新和窗口读取");

  const race = await Promise.all([post(a, 1, { type: "pin", id: "bot-notes", pinned: true }),
    post(b, 1, { type: "configure", id: "bot-notes", config: { language: "中文" } })]);
  assert.equal(race.filter(entry => entry.status === 409).length, 1);
  assert.equal(race.filter(entry => entry.snapshot?.revision === 2).length, 1);
  assert.deepEqual(await read(a), await read(b));
  report.checks.push("两个窗口同时写入只允许一份提交");

  const run = await post(a, 2, { type: "run", id: "bot-notes", command: 0 });
  await a.evaluate(() => window.api.clear());
  assert.equal((await post(a, 2, { type: "confirm", token: run.preview.token })).status, 409);
  assert.equal((await post(a, 2, { type: "bind", id: "bot-notes", workspace: true })).status, 409);
  report.checks.push("切换配对时作废预览，纯网页不能绑定本机路径");

  assert.deepEqual((await post(a, 2, { type: "source", index })).snapshot.sources, [index]);
  assert.equal((await post(a, 3, { type: "catalog", index })).releases[0].sha256, sha256);
  const download = await post(a, 3, { type: "download", index, id, version, sha256 });
  assert.equal(download.preview.sha256, sha256);
  assert.equal((await post(a, 3, { type: "confirm", token: download.preview.token })).snapshot.revision, 4);
  const preview = await post(b, 4, { type: "run", id, command: 0 });
  assert.equal((await post(b, 4, { type: "confirm", token: preview.preview.token })).result.text, remote.commands[0].template);
  assert.equal(requestCount, 3);
  assert.equal(escaped, false);
  assert.equal(sentCredentials, false);
  report.checks.push("跨域目录读取、校验、安装、确认草稿全过程无 Cookie、凭据和来源页");
  report.passed = true;
} finally {
  await browser.close();
  await mkdir("evidence/plugins", { recursive: true });
  await writeFile("evidence/plugins/browser.json", JSON.stringify(report, null, 2) + "\n");
}
