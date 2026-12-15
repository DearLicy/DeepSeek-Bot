// 由 desktop-verify.mjs 在安装完成后调用。不修改发行文件、预加载桥、服务端或桌面窗口中的应用代码。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron, chromium } from "playwright";
import { MANAGED_PACKAGES } from "../server/engine-versions.ts";
import { noHostContainerEnv } from "../server/testing/container-env.ts";

const assistant = "发行验收";
const draft = "请整理本周工作记录，先保留为草稿。";
const local = /^http:\/\/127\.0\.0\.1:\d+\//;

function isolated(home, data) {
  const env = {
    HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), XDG_DATA_HOME: join(home, "data"),
    OMB_DATA_DIR: data, OMB_OFF_THE_GRID: "1", DO_NOT_TRACK: "1", OMB_DISABLE_ANNOUNCEMENTS: "1",
    OMB_DISABLE_MODEL_MANIFEST_FETCH: "1", GITHUB_ACTIONS: "true", TZ: "UTC", LANG: "en_US.UTF-8",
    ...noHostContainerEnv(home),
  };
  if (process.platform === "win32") {
    env.USERPROFILE = home;
    env.APPDATA = join(home, "Roaming");
    env.LOCALAPPDATA = join(home, "Local");
  }
  for (const name of ["PATH", "DISPLAY", "XAUTHORITY", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT",
    "SystemDrive", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "CommonProgramFiles", "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE", "USERNAME", "USER", "LOGNAME", "SESSIONNAME", "OS", "SHELL"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

async function waitUntil(check, ms) {
  const expiry = Date.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await delay(200);
  } while (Date.now() < expiry);
  throw new Error("等待程序响应超时");
}

// Windows 的图形安装版没有可靠的控制台，无法依赖标准错误里的两行调试地址。
// 仅在托管验收机直接启动安装好的程序，从独立的本地浏览器调试连接读取真实窗口。
async function launchWindows(options, report) {
  const loopback = "127.0.0.1";
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once("error", reject).listen(0, loopback, resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const proc = spawn(options.executablePath, [
    ...options.args, "--remote-debugging-address=" + loopback, "--remote-debugging-port=" + port,
  ], { cwd: options.cwd, env: options.env, stdio: ["ignore", "ignore", "pipe"] });
  const launch = { debugging: false, started: false };
  (report.launches ??= []).push(launch);
  proc.on("spawn", () => { launch.started = true; });
  proc.on("error", error => { launch.failure = error.code; });
  proc.on("exit", code => { launch.exit = code; });
  proc.stderr.on("data", buffer => {
    const line = buffer.toString();
    if (/cannot find module|ERR_MODULE_NOT_FOUND/i.test(line)) launch.missingModule = true;
    if (/uncaught exception/i.test(line)) launch.uncaught = true;
  });
  try {
    const origin = "http://" + loopback + ":" + port;
    await waitUntil(async () => {
      if (proc.exitCode !== null || launch.failure) throw new Error("安装版未完成启动就已退出");
      const res = await fetch(origin + "/json/version", { signal: AbortSignal.timeout(1_000) }).catch(() => null);
      await res?.body?.cancel();
      return res?.ok;
    }, options.timeout);
    launch.debugging = true;
    const browser = await chromium.connectOverCDP(origin, { timeout: 30_000 });
    const windows = () => browser.contexts().flatMap(context => context.pages());
    return {
      windows, process: () => proc,
      async close() {
        const page = windows().find(item => local.test(item.url()));
        if (page) await page.evaluate(() => window.ogb.windowControls.close()).catch(() => {});
        await browser.close().catch(() => {});
      },
    };
  } catch (error) {
    if (proc.exitCode === null) proc.kill();
    throw error;
  }
}

async function close(app) {
  const child = app.process();
  try {
    await Promise.race([
      app.close(),
      delay(60_000, undefined, { ref: false }).then(() => { throw new Error("桌面程序没有正常退出"); }),
    ]);
    await waitUntil(() => child.exitCode !== null || child.signalCode !== null, 10_000);
    assert.equal(child.exitCode, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

async function identify(app, files, profile, report) {
  const identity = await app.evaluate(({ app }) => ({
    name: app.getName(), version: app.getVersion(), packaged: app.isPackaged, app: app.getAppPath(),
    arch: process.arch, electron: process.versions.electron, platform: process.platform, resources: process.resourcesPath,
    executable: process.execPath, profile: app.getPath("userData"), session: app.getPath("sessionData"),
    telemetry: process.env.OMB_TELEMETRY, checkin: process.env.OMB_DAILY_CHECKIN,
  }));
  assert.ok(identity.packaged);
  assert.equal(identity.name, "DeepSeek Bot");
  assert.equal(identity.platform, process.platform);
  assert.equal(identity.arch, process.arch);
  assert.equal(identity.version, report.version);
  assert.equal(identity.telemetry, "0");
  assert.equal(identity.checkin, "0");
  for (const [actual, expected] of [[identity.executable, files.executable], [identity.resources, files.resources],
    [identity.app, join(files.resources, "app.asar")], [identity.profile, profile], [identity.session, profile]]) {
    assert.equal(await realpath(actual), await realpath(expected));
  }
  report.electron = identity.electron;
  report.packaged = true;
}

async function sessionPage(app, report) {
  const page = await waitUntil(() => app.windows().find(item => local.test(item.url())), 90_000);
  page.setDefaultTimeout(45_000);
  await page.waitForFunction(() => typeof window.ogb?.getCapabilities === "function" && !!window.ogb?.workView);
  assert.equal(await page.evaluate(() => typeof window.require), "undefined");
  await page.waitForFunction(() => document.documentElement.lang === "zh-CN" && document.title.includes("DeepSeek Bot"));
  report.language = "zh-CN";
  if (process.platform === "win32") {
    const appInfo = await page.evaluate(() => ({
      version: window.ogb.app.version, own: window.ogb.app.ownPage, platform: window.ogb.platform,
      electron: navigator.userAgent.match(/Electron\/([0-9.]+)/)?.[1],
    }));
    assert.ok(appInfo.own);
    assert.equal(appInfo.platform, "win32");
    assert.equal(appInfo.version, report.version);
    report.electron = appInfo.electron;
    report.packaged = true;
    await page.bringToFront();
  } else {
    const handle = await app.browserWindow(page);
    try {
      await handle.evaluate(win => { win.setSize(1280, 778); win.show(); win.focus(); });
    } finally { await handle.dispose(); }
  }
  const invite = page.locator("[data-grok-move-popup]");
  await page.addLocatorHandler(invite, () => invite.locator("button:not([data-primary]):not([aria-label])").click());
  return page;
}

async function picture(page, name, output, report) {
  assert.ok(local.test(page.url()));
  const png = await page.screenshot({
    path: join(output, name + ".png"), animations: "disabled", caret: "hide",
    mask: [page.locator('input[type="password"],[data-deepseek-key],#pair-code')],
  });
  assert.ok(png.length > 5_000);
  report.screenshots.push({ name, sha256: createHash("sha256").update(png).digest("hex") });
}

// 只将验收用到的无凭据信息带出应用。复用渲染端的原始认证与服务路径。
async function engines(page, id) {
  const result = await page.evaluate(async id => {
    const response = await fetch("/api/work/engines" + (id ? "/" + id + "/install" : ""),
      id ? { method: "POST", headers: { "content-type": "application/json" }, body: "{}" } : { cache: "no-store" });
    if (!response.ok) return { status: response.status };
    const { engines } = await response.json();
    return { status: response.status, engines: engines.map(({ id, version, installed, installing }) =>
      ({ id, version, installed, installing })) };
  }, id);
  assert.equal(result.status, 200);
  assert.deepEqual(result.engines.map(item => item.id).sort(), ["claude", "codex", "dsh"]);
  for (const engine of result.engines) {
    assert.equal(engine.version, MANAGED_PACKAGES[engine.id].version);
    assert.equal(engine.installing, false);
  }
  return result.engines;
}

async function createAssistant(page) {
  const result = await page.evaluate(async name => {
    const response = await fetch("/api/bots", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, useDefaults: false, settings: { approvalMode: "ask", color: "teal" },
        modelSelection: { instanceId: "deepseekOfficial", model: "deepseek-flash" } }),
    });
    if (!response.ok) return { status: response.status };
    const { bot } = await response.json();
    return { status: response.status, id: bot.id, threadId: bot.threadId };
  }, assistant);
  assert.equal(result.status, 201);
  assert.match(result.id, /^[\w-]+$/);
  assert.ok(result.threadId);
  return result;
}

async function openAssistant(page, selected) {
  const saved = await page.evaluate(async id => {
    const response = await fetch("/api/bots?messages=0", { cache: "no-store" });
    if (!response.ok) return;
    const { bots } = await response.json();
    const bot = bots.find(item => item.id === id);
    if (!bot) return;
    const task = bot.tasks?.find(item => item.threadId === bot.threadId);
    return { name: bot.name, threadId: bot.threadId, channel: (task?.modelSelection ?? bot.modelSelection)?.instanceId };
  }, selected.id);
  assert.deepEqual(saved, { name: assistant, threadId: selected.threadId, channel: "deepseekOfficial" });
  const row = page.locator('[data-sidebar-bot-row="' + selected.id + '"]:visible').first();
  await row.click();
  await page.locator('main[data-look="chat"] [data-chathead-identity]').filter({ hasText: assistant }).waitFor();
  const input = page.locator('[data-tour="composer"]:visible textarea').first();
  await input.waitFor();
  return input;
}

export async function smokeInstalledApp({ executable, resources, home, report, output, stage, done }) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const profile = join(home, "electron");
  const data = join(home, "workspace");
  const env = isolated(home, data);
  for (const path of [data, profile, env.APPDATA, env.LOCALAPPDATA].filter(Boolean)) await mkdir(path, { recursive: true });
  let selected;
  for (const fresh of [true, false]) {
    await stage(fresh ? "从安装目录打开原版 Electron 和内置服务" : "正常退出后重开同一安装及资料目录");
    const options = {
      executablePath: executable, cwd: home, env, timeout: 90_000,
      args: ["--user-data-dir=" + profile, "--lang=en-US", "--disable-gpu",
        ...(process.platform === "linux" ? ["--disable-dev-shm-usage"] : []),
        ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])],
    };
    const app = process.platform === "win32" ? await launchWindows(options, report) : await _electron.launch(options);
    let page;
    try {
      if (process.platform !== "win32") await identify(app, { executable, resources }, profile, report);
      page = await sessionPage(app, report);
      await done();
      if (fresh) {
        await stage("使用简体中文首屏的稍后设置入口，不填写密钥");
        const later = page.locator("[data-welcome-later]");
        await later.waitFor();
        await picture(page, "welcome", output, report);
        await later.click();
        await page.locator("[data-welcome]").waitFor({ state: "detached" });
        await page.locator("[data-sidebar-bot-row]:visible").first().waitFor();
        await done();
        await stage("创建中文助手，在原版会话保留草稿");
        selected = await createAssistant(page);
        const input = await openAssistant(page, selected);
        await input.fill(draft);
        await page.waitForFunction(text => Object.values(JSON.parse(localStorage.getItem("omb-drafts") ?? "{}")).includes(text), draft);
        await picture(page, "draft", output, report);
        await done();
        await stage("通过安装包内置的服务复核三款工作引擎");
        const initial = await engines(page);
        assert.ok(initial.find(item => item.id === "dsh")?.installed);
        await done();
        for (const id of ["codex", "claude"]) {
          await stage("通过工作引擎入口安装并验证 " + id);
          const status = await engines(page, id);
          assert.ok(status.find(item => item.id === id)?.installed);
          const folder = join(data, "tools", "standalone", "work", id);
          const saved = JSON.parse(await readFile(join(folder, "current.json"), "utf8"));
          assert.equal(saved.version, MANAGED_PACKAGES[id].version);
          assert.equal(saved.platform, process.platform + "-" + process.arch);
          assert.ok((await stat(join(folder, saved.release, saved.entry))).isFile());
          await done();
        }
      } else {
        await stage("核对原会话编号、默认渠道、中文草稿及三款已安装的工作引擎");
        const input = await openAssistant(page, selected);
        await page.waitForFunction(text => document.querySelector('[data-tour="composer"] textarea')?.value === text, draft);
        assert.equal(await input.inputValue(), draft);
        const status = await engines(page);
        assert.ok(status.every(item => item.installed));
        report.engines = Object.fromEntries(status.map(item => [item.id, item.version]));
        await picture(page, "restored", output, report);
        report.restored = true;
        await done();
      }
    } catch (error) {
      if (page && local.test(page.url())) {
        report.visible = await page.evaluate(() => ({
          ready: document.readyState, language: document.documentElement.lang,
          welcome: Boolean(document.querySelector("[data-welcome]")),
          sidebar: Boolean(document.querySelector("[data-sidebar-root]")),
          dialogs: document.querySelectorAll('[role="dialog"]').length,
          composer: Boolean(document.querySelector('[data-tour="composer"] textarea')),
        })).catch(() => undefined);
      }
      throw error;
    } finally {
      try { await close(app); }
      catch (error) {
        if (!report.visible) throw error;
        report.closeError = error.name;
      }
    }
  }
}
