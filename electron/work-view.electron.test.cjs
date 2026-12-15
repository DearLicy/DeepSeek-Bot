// 只在 GitHub Actions 中运行。启动真实 DSH Web 与 Electron，外部模型由回环夹具响应。
"use strict";
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { mkdtemp, mkdir, rm, writeFile } = require("node:fs/promises");
const { createServer } = require("node:http");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

assert.equal(process.env.GITHUB_ACTIONS, "true");
const evidence = resolve("evidence/work-view");
const text = "已核对工程目录，等待确认修改。";
const other = "这是另一条对照会话。";
const model = "deepseek-flash";
const meta = { checks: [], phase: "准备" };

async function desktop() {
  const { app, BrowserWindow, WebContentsView, session } = require("electron");
  const { createWorkView } = await import("./work-view.mjs");
  await app.whenReady();
  const win = new BrowserWindow({
    width: 1200, height: 835, show: true, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
  });
  let raw = "";
  for await (const part of process.stdin) raw += part;
  const grant = JSON.parse(raw);
  const token = randomUUID();
  const input = { botId: "engineer", threadId: "project", sessionId: grant.sessionId, viewId: randomUUID() };
  const partitions = new Set();
  let view;
  const controller = createWorkView({
    owner: () => win,
    createView: (options) => view = new WebContentsView(options),
    fromPartition: (name) => {
      assert.ok(!name.startsWith("persist:") && !partitions.has(name));
      partitions.add(name);
      return session.fromPartition(name, { cache: false });
    },
    request: async (path, init) => {
      assert.equal(path, "/api/work/bots/engineer/threads/project/view");
      assert.equal(init.method, "POST");
      assert.ok(init.headers["x-deepseek-work-view"] === token);
      return Response.json(grant);
    },
    token, preload: join(__dirname, "work-view-preload.cjs"),
  });
  try {
    for (const [width, shot] of [[1110, "wide"], [430, "panel"]]) {
      meta.phase = "打开 " + shot;
      input.viewId = randomUUID();
      const opening = controller.open(input);
      assert.equal(controller.layout({ viewId: input.viewId, bounds: { x: 20, y: 10, width, height: 745 } }), true);
      const shown = await opening;
      assert.equal(shown, true);
      meta.phase = "验证隔离 " + shot;
      const page = view.webContents;
      assert.ok(page.getURL() === new URL(grant.url).origin + "/");
      assert.ok(page.session !== session.defaultSession);
      const probe = await page.executeJavaScript("({" +
        "private: typeof window.ogb === 'undefined' && typeof window.require === 'undefined' && !document.cookie," +
        "zh: localStorage.getItem('dsh.locale') === 'zh'," +
        "current: JSON.parse(localStorage.getItem('dsh.sessions.current') || '{}').sessionId" +
        "})");
      assert.ok(probe.private && probe.zh && probe.current === input.sessionId);
      meta.phase = "核对原任务正文 " + shot;
      let matched = false;
      for (let i = 0; i < 120; i++) {
        const body = await page.executeJavaScript(
          "document.querySelector('[data-conversation-scroll]:not([data-sidebar-chat] [data-conversation-scroll])')?.innerText || ''");
        assert.ok(!body.includes(new URL(grant.url).searchParams.get("token")));
        if (body.includes(text) && !body.includes(other)) { matched = true; break; }
        await delay(250);
      }
      assert.ok(matched);
      meta.phase = "核对中文字体 " + shot;
      // 只有中文 DOM 内容仍可能得到全是方框的截图。取正文实际字体，核对不同汉字的图形。
      const glyphs = await page.executeJavaScript(`(async () => {
        await document.fonts.ready;
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 48;
        const ctx = canvas.getContext("2d");
        const content = document.querySelector("[data-conversation-scroll]");
        ctx.font = "32px " + getComputedStyle(content).fontFamily;
        return new Set(Array.from("工程师", char => {
          ctx.clearRect(0, 0, 48, 48);
          ctx.fillText(char, 4, 36);
          return canvas.toDataURL();
        })).size;
      })()`);
      await delay(400);
      const screen = await page.capturePage();
      assert.ok(!screen.isEmpty());
      await writeFile(join(evidence, shot + ".png"), screen.toPNG());
      assert.equal(glyphs, 3, "找不到可显示中文的字体");
      assert.equal(controller.layout({ viewId: input.viewId, bounds: null }), true);
      assert.equal(controller.hide({ viewId: input.viewId }), true);
      meta.checks.push(shot === "wide" ? "宽屏打开原生目标会话" : "独立分区在窄面板恢复同一会话");
    }
    assert.equal(partitions.size, 2);
    meta.checks.push("中文字形可区分、独立分区、登录信息与桌面接口隔离");
    meta.phase = "完成";
  } catch (error) {
    meta.error = { name: error.name, line: error.stack?.match(/work-view\.electron\.test\.cjs:(\d+)/)?.[1] };
    throw error;
  } finally {
    controller.close();
    await writeFile(join(evidence, "electron.json"), JSON.stringify(meta, null, 2));
    win.destroy();
  }
}

async function hostTest() {
  const { createDshHost } = await import("../server/work/dsh/host.ts");
  const root = await mkdtemp(join(process.env.RUNNER_TEMP, "work-view-"));
  const workspace = join(root, "project");
  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(evidence, { recursive: true });
  const key = randomUUID();
  let modelCalls = 0;
  const gateway = createServer(async (req, res) => {
    if (req.headers["x-api-key"] !== key && req.headers.authorization !== "Bearer " + key) return res.writeHead(403).end();
    if (req.url.endsWith("/models")) return res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ data: [{ id: model, object: "model" }] }));
    if (!req.url.includes("/messages")) return res.writeHead(404).end();
    let data = "";
    req.setEncoding("utf8");
    for await (const chunk of req) data += chunk;
    const history = JSON.stringify(JSON.parse(data).messages);
    const target = history.includes("核对工程目录");
    const control = history.includes("对照任务");
    const title = history.includes("Generate the session title");
    if ((target || control) && !title) modelCalls++;
    const output = title || !(target || control) ? "工程核对" : target ? text : other;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "message_start", message: { id: randomUUID(), role: "assistant", model, usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: output } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ]) res.write("data: " + JSON.stringify(event) + "\n\n");
    res.end();
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const host = createDshHost({
    workspace, home: join(root, "profile"), nodeBin: process.execPath,
    dshBin: resolve(process.env.DSH_BIN ?? ".tmp/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"),
    modelBaseUrl: "http://127.0.0.1:" + gateway.address().port, modelToken: key, model,
  });
  async function turn(sessionId, prompt, answer) {
    const requestId = randomUUID();
    await host.prompt({ sessionId, requestId, text: prompt });
    for (let i = 0; i < 180; i++) {
      const status = await host.status(sessionId);
      if (status.outcomeRequestId === requestId) {
        assert.equal(status.outcome, "completed");
        assert.ok(status.output === answer);
        return;
      }
      await delay(250);
    }
    throw new Error("等待模型响应超时");
  }
  try {
    meta.phase = "准备两个真实 DSH 会话";
    const { sessionId } = await host.create({ title: "工程师" });
    await turn(sessionId, "请核对工程目录。", text);
    const control = await host.create({ title: "对照" });
    assert.notEqual(control.sessionId, sessionId);
    await turn(control.sessionId, "开始对照任务。", other);
    meta.phase = "验证 Electron 原生页面";
    const url = await host.loginUrl(sessionId);
    const child = spawn(require("electron"), ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", __filename], {
      env: {
        HOME: root, TMPDIR: root, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY,
        PATH: process.env.PATH, LANG: "zh_CN.UTF-8", GITHUB_ACTIONS: "true",
        XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
      },
      stdio: ["pipe", "ignore", "ignore"], timeout: 340_000, killSignal: "SIGKILL",
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ sessionId, url }));
    const [exit] = await once(child, "close");
    assert.equal(exit, 0);
    meta.phase = "隐藏后继续工作并核对模型调用数";
    assert.equal(modelCalls, 2);
    await turn(sessionId, "继续核对工程目录。", text);
    assert.equal(modelCalls, 3);
    meta.checks.push("两次查看未重复提交模型请求", "隐藏后原会话继续执行并保留回复");
    meta.phase = "完成";
  } finally {
    await writeFile(join(evidence, "host.json"), JSON.stringify(meta, null, 2));
    await host.close();
    gateway.closeAllConnections();
    gateway.close();
    await rm(root, { recursive: true, force: true });
  }
}
const electronProcess = Boolean(process.versions.electron);
(electronProcess ? desktop() : hostTest()).then(() => {
  if (electronProcess) require("electron").app.exit(0);
  else console.log("已验证 Electron 中 DSH 的原生中文界面、会话恢复及隐藏后续接");
}, (error) => {
  const line = error.stack?.match(/work-view\.electron\.test\.cjs:(\d+)/)?.[1];
  if (electronProcess) require("electron").app.exit(1);
  else {
    console.error(JSON.stringify({ phase: meta.phase, error: error.name, line }));
    process.exitCode = 1;
  }
});
