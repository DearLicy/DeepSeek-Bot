// 只在 GitHub Actions 的隔离 Xvfb 桌面运行。使用打包形态的原版引导与 UtilityProcess，
// 唯一测试改动是复制出的服务端入口在装载正式 bundle 前拦截外部模型请求。
"use strict";
const assert = require("node:assert/strict");
const { randomBytes, createHash } = require("node:crypto");
const { writeFileSync } = require("node:fs");
const { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } = require("node:fs/promises");
const { dirname, join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { setTimeout: delay } = require("node:timers/promises");
const { _electron } = require("../migration/node_modules/playwright");

assert.equal(process.platform, "linux");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.ok(process.env.RUNNER_TEMP && process.env.OMB_DATA_DIR && process.env.DEEPSEEK_BOT_RUNTIME_DIR);
const key = "sk-" + randomBytes(24).toString("hex");
const output = resolve("evidence/work-desktop");
const report = { checks: [], screenshots: [], stage: "准备桌面资源" };
const progress = () => writeFileSync(join(output, "report.json"), JSON.stringify(report, null, 2));
const mark = (next) => {
  report.checks.push(report.stage);
  console.log("已通过 " + report.stage);
  report.stage = next;
  progress();
};

async function until(probe, timeout = 60_000) {
  const end = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await delay(250);
  } while (Date.now() < end);
  throw new Error("等待桌面状态超时");
}

async function prepare(home) {
  const runtime = join(home, "desktop");
  const resources = join(runtime, "resources");
  const profile = join(home, "state");
  const electron = require("electron");
  await cp(dirname(electron), runtime, { recursive: true, verbatimSymlinks: true });
  const executablePath = join(runtime, "deepseek-bot");
  await rename(join(runtime, "electron"), executablePath);
  await mkdir(join(resources, "app"), { recursive: true });
  await mkdir(join(resources, "server"), { recursive: true });
  await mkdir(join(profile, "tools", "standalone"), { recursive: true });
  await symlink(join(process.env.OMB_DATA_DIR, "tools", "standalone", "work"), join(profile, "tools", "standalone", "work"), "dir");
  await symlink(process.env.DEEPSEEK_BOT_RUNTIME_DIR, join(resources, "work-runtime"), "dir");
  await symlink(resolve("dist"), join(resources, "ui"), "dir");
  for (const item of ["package.json", "electron", "src", "node_modules"]) {
    await symlink(resolve(item), join(resources, "app", item), item === "package.json" ? "file" : "dir");
  }
  const url = file => JSON.stringify(pathToFileURL(resolve(file)).href);
  await writeFile(join(resources, "server", "desktop-entry.mjs"),
    "await import(" + url("migration/work-upstream.mjs") + ");\n" +
    "await import(" + url("dist-server/desktop-entry.mjs") + ");\n");
  const { noHostContainerEnv } = await import("../server/testing/container-env.ts");
  return {
    executablePath,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--lang=zh-CN", "--user-data-dir=" + join(home, "profile")],
    timeout: 60_000,
    env: {
      HOME: home, TMPDIR: home, PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY,
      XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), OMB_DATA_DIR: profile,
      OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0", DO_NOT_TRACK: "1", TZ: "UTC",
      OMB_DISABLE_ANNOUNCEMENTS: "1", OMB_DISABLE_MODEL_MANIFEST_FETCH: "1", GITHUB_ACTIONS: "true",
      OMB_DEEPSEEK_API_KEY: key, DSB_FIXTURE_HASH: createHash("sha256").update(key).digest("hex"),
      ...noHostContainerEnv(home),
    },
  };
}

async function run() {
  const { scenario } = await import("../migration/work-upstream.mjs");
  await mkdir(output, { recursive: true });
  progress();
  const home = await mkdtemp(join(process.env.RUNNER_TEMP, "desktop-work-"));
  const workspace = join(home, "工程");
  await mkdir(join(workspace, ".git"), { recursive: true });
  let application, page;
  try {
    const options = await prepare(home);
    mark("启动原生主进程与桌面服务");
    application = await _electron.launch(options);
    report.packaged = await application.evaluate(({ app }) => app.isPackaged);
    assert.equal(report.packaged, true);
    mark("等待桌面窗口与本机服务连接");
    page = await until(() => application.windows().find(item => /^http:\/\/127\.0\.0\.1:\d+\//.test(item.url())));
    page.setDefaultTimeout(30_000);
    const $ = selector => page.locator(selector);
    await page.waitForFunction(() => !!window.ogb?.workView);
    const fixtureLog = async () => (await readFile(join(home, "work.events"), "utf8").catch(() => "")).trim().split("\n");
    assert.ok((await fixtureLog()).includes("ready"));
    mark("加载原版应用和内置模型");
    const invite = $("[data-grok-move-popup]");
    await page.addLocatorHandler(invite, () => invite.locator("button:not([data-primary]):not([aria-label])").click());
    await $("[data-sidebar-bot-row]:visible").first().waitFor();
    // 首屏启动窗口可能正在销毁。等名册可交互后只聚焦实际承载聊天的窗口。
    await page.bringToFront();
    mark("从原版应用创建工程师会话");
    const target = await page.evaluate(async (model) => {
      const response = await fetch("/api/bots", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "工程师", useDefaults: false, settings: { approvalMode: "ask", color: "teal" },
          modelSelection: { instanceId: "deepseekOfficial", model } }),
      });
      if (!response.ok) return { status: response.status };
      const { bot } = await response.json();
      return { status: response.status, botId: bot.id, threadId: bot.threadId };
    }, scenario.model);
    report.createStatus = target.status;
    assert.ok(target.botId && target.threadId);
    const path = "/api/work/bots/" + encodeURIComponent(target.botId) + "/threads/" + encodeURIComponent(target.threadId);
    const current = () => page.evaluate(async (path) => {
      const response = await fetch(path);
      return response.ok ? (await response.json()).current : null;
    }, path);
    await $('[data-sidebar-bot-row="' + target.botId + '"]:visible').first().click();
    await $('main[data-look="chat"] [data-chathead-identity]').filter({ hasText: "工程师" }).waitFor();
    mark("确认工作区并发送原生 DSH 任务");
    const composer = $('[data-tour="composer"]:visible');
    await composer.locator("[data-work-selector]").click();
    const dialog = $('[role="dialog"][aria-label="会话模式"]');
    await dialog.locator('[data-work-mode="work"]').click();
    await dialog.locator('[data-work-engine="dsh"]').click();
    await dialog.locator("[data-work-workspace]").fill(workspace);
    await dialog.locator("[data-work-save]:enabled").click();
    await dialog.waitFor({ state: "hidden" });
    mark("等待原聊天出现审批请求");
    const send = async (text) => {
      await composer.locator("textarea").fill(text);
      await composer.locator("[data-composer-send]").click();
    };
    const reply = text => $('[role="log"] [data-look="bot-bubble"]').filter({ hasText: text }).last().waitFor({ timeout: 80_000 });
    await send(scenario.begin);
    const approval = $('[data-ask-card="approval"]:visible');
    await approval.waitFor({ timeout: 90_000 });
    const first = await current();
    assert.ok(first?.engine === "dsh" && first.sessionId && first.model === scenario.model);
    mark("普通桌面渲染器无权领取 DSH 登录地址");
    report.rendererStatus = await page.evaluate(async (path) => {
      const res = await fetch(path + "/view", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      return res.status;
    }, path);
    assert.ok([403, 404].includes(report.rendererStatus));
    mark("计算机面板通过主进程接管同一次待审批操作");
    await $('[data-tour="computer"]:visible').first().click();
    const panel = $("[data-computer-panel]");
    const open = async () => {
      await panel.getByRole("button", { name: "接管 DSH" }).click();
      await panel.locator("[data-work-view=ready],[data-work-view=failed]").waitFor({ timeout: 130_000 });
      assert.equal(await panel.locator("[data-work-view]").getAttribute("data-work-view"), "ready");
    };
    const hide = async () => {
      await panel.getByRole("button", { name: "隐藏 DSH" }).click();
      await panel.locator("[data-work-view]").waitFor({ state: "detached" });
    };
    const native = async (action) => application.evaluate(async ({ webContents, session }, [action, sessionId]) => {
      const view = webContents.getAllWebContents().find(wc => !wc.isDestroyed()
        && wc.session !== session.defaultSession && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(wc.getURL()));
      if (!view || view.isDestroyed()) return false;
      const state = await view.executeJavaScript("(" + (function () {
        const selection = JSON.parse(localStorage.getItem("dsh.sessions.current") || "{}");
        const panel = document.querySelector("[data-approval-key]");
        const allow = [...(panel?.querySelectorAll("button") ?? [])]
          .find(button => button.textContent?.includes("允许一次") && !button.disabled);
        const rect = allow?.getBoundingClientRect();
        return {
          id: selection.sessionId,
          allowed: rect ? { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) } : null,
          hasReply: document.querySelector("[data-conversation-scroll]")?.innerText?.includes("海棠七号"),
        };
      }).toString() + ")()");
      if (state.id !== sessionId) return false;
      if (action === "reopen") return Boolean(state.hasReply);
      if (!state.allowed) return false;
      if (action === "approve") {
        view.focus();
        for (const type of ["mouseDown", "mouseUp"]) {
          view.sendInputEvent({ type, button: "left", clickCount: 1, ...state.allowed });
        }
      }
      return true;
    }, [action, first.sessionId]);
    const capture = async (name) => {
      const body = await $("body").innerText();
      assert.ok(!body.includes(key) && !/[?&]token=/.test(body));
      const png = await application.evaluate(async ({ desktopCapturer }) => {
        const [screen] = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1440, height: 900 } });
        return !screen?.thumbnail.isEmpty() && screen.thumbnail.toPNG().toString("base64");
      });
      assert.ok(png);
      await writeFile(join(output, name + ".png"), Buffer.from(png, "base64"));
      report.screenshots.push(name);
    };
    await open();
    mark("核对原生 DSH 的会话和单次审批按钮");
    await until(() => native("check"));
    await capture("approval");
    mark("在原生 DSH 批准一次并核对原卡片关闭、文件回传");
    assert.equal(await native("approve"), true);
    await approval.waitFor({ state: "hidden" });
    await hide();
    await reply(scenario.reply);
    assert.equal(await readFile(join(workspace, scenario.name), "utf8"), scenario.content);
    await until(async () => (await current())?.phase === "completed");
    assert.equal((await current()).sessionId, first.sessionId);
    mark("隐藏后从原聊天追问，再次打开相同的原生会话");
    await send(scenario.next);
    await reply(scenario.continued);
    await until(async () => (await current())?.phase === "completed");
    assert.equal((await current()).sessionId, first.sessionId);
    await open();
    await until(() => native("reopen"));
    await capture("resume");
    await hide();
    const events = await fixtureLog();
    for (const name of ["review", "write", "present", "completed", "next"]) {
      assert.equal(events.filter(item => item === name).length, 1);
    }
    mark("完成");
    report.passed = true;
  } catch (error) {
    report.passed = false;
    report.failure = { name: error.name, line: error.stack?.match(/work-view-app\.test\.cjs:(\d+)/)?.[1] };
    const hint = String(error.message).split("\n")[0].replaceAll(key, "…")
      .replace(/https?:\/\/\S+|[\w-]{24,}|\/[^ ]+/gi, "…").slice(0, 156);
    if (!/token|password|secret|cookie|key|authorization/i.test(hint)) report.failure.hint = hint;
    progress();
    const events = await readFile(join(home, "work.events"), "utf8").catch(() => "");
    report.events = events.split("\n").filter(value => /^(ready|auxiliary|review|write|present|completed|next|bad[A-Za-z]+)$/.test(value));
    if (application) report.windows = application.windows().map(item => {
      try {
        const url = new URL(item.url());
        return url.hostname === "127.0.0.1" ? "本机" : url.protocol;
      } catch { return "未就绪"; }
    });
    progress();
    if (page) report.visible = await page.evaluate(() => ({
      ready: document.readyState,
      welcome: !!document.querySelector("[data-welcome]"),
      dialogs: document.querySelectorAll("[role=dialog]").length,
      composer: !!document.querySelector("[data-tour=composer]"),
      card: !!document.querySelector("[data-ask-card=approval]"),
      computer: !!document.querySelector("[data-computer-panel]"),
      view: document.querySelector("[data-work-view]")?.dataset.workView,
    })).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    console.log(JSON.stringify(report));
    progress();
    if (application) {
      await Promise.race([application.close().catch(() => {}), delay(10_000)]);
      if (application.process().exitCode === null) application.process().kill("SIGKILL");
    }
    await rm(home, { recursive: true, force: true, maxRetries: 2 });
  }
}
void run().catch(() => { console.error("桌面工作验证未能完成"); process.exitCode = 1; });
