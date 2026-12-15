// Actions 浏览器验收。只通过页面和公开查询接口驱动，工作数据目录独立于安装和命令行验证。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { scenario } from "./work-upstream.mjs";
import { noHostContainerEnv } from "../server/testing/container-env.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true", "请在 GitHub Actions 中验证工作引擎。");
assert.ok(process.env.OMB_DATA_DIR && process.env.DEEPSEEK_BOT_RUNTIME_DIR, "请先完成引擎安装。");
const out = resolve("evidence/work-browser");
await mkdir(out, { recursive: true });
const home = await mkdtemp(join(process.env.RUNNER_TEMP, "work-browser-"));
const workspace = join(home, "交接项目");
const file = join(workspace, scenario.name);
const profile = join(home, "profile");
const origin = "http://127.0.0.1:18785";
const key = "sk-" + randomBytes(24).toString("hex");
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, USER: "fixture", TZ: "UTC", LANG: "C.UTF-8" };
const report = {
  source: "真实 Chromium、服务端与三款受管引擎，模型供应商使用本机模拟响应。",
  passed: false, checks: [], captures: [], responses: {}, pageErrors: 0, serverErrors: 0, blocked: 0,
};
let server, browser, page, code, workPath, botId, threadId;
let stage = "启动隔离的开源版服务端";
function stop(signal) {
  if (server?.pid) {
    try { process.kill(-server.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}
const record = () => {
  report.events = events();
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
};
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  stop("SIGKILL");
  if (!report.passed) {
    report.failure ??= { stage, timeout: true, signal };
    record();
    console.error("工作流程已中断", JSON.stringify(report));
  }
  process.exit(1);
});

const done = () => {
  report.checks.push(stage);
  record();
  console.log("通过：" + stage);
};
function events() {
  let log;
  try { log = readFileSync(join(home, "work.events"), "utf8"); }
  catch { return {}; }
  const counts = {};
  for (const name of log.trim().split("\n")) {
    if (/^(ready|auxiliary|review|write|present|completed|next|waiting|aborted|codex|claude|bad[A-Za-z]+)$/.test(name)) {
      counts[name] = (counts[name] ?? 0) + 1;
    }
  }
  return counts;
}

async function until(check, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    assert.ok(!report.spawnError && server.exitCode === null && !server.signalCode);
    if (await check()) return;
    await delay(200);
  }
  throw new Error("等待工作状态超时。");
}

const locator = selector => page.locator(selector);
const hidden = target => target.waitFor({ state: "hidden" });
async function capture(name) {
  assert.equal(await locator("#pair-code, [data-deepseek-key]").count(), 0);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const text = await locator("body").innerText();
  assert.ok(!text.includes(key) && !text.includes(code) && !/[?&]token=|\bsk-[A-Za-z\d_-]{12,}/.test(text));
  await page.screenshot({
    path: join(out, name + ".png"), animations: "disabled", caret: "hide",
    mask: [
      locator("input:visible, [autocomplete=one-time-code]:visible"),
      page.getByText(home, { exact: false }), page.getByText(/\/(?:home|tmp|Users)\//),
    ],
  });
  report.captures.push(name);
}
async function act(path, method, action) {
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === method),
    action(),
  ]);
  assert.ok(response.ok());
  return response;
}
async function query(path) {
  const data = await page.evaluate(async endpoint => {
    const response = await fetch(endpoint, { cache: "no-store", redirect: "error" });
    if (!response.ok) throw new Error("读取状态失败。");
    return response.json();
  }, path);
  assert.ok(!JSON.stringify(data).includes(key));
  return data;
}
async function thread() {
  const data = await query("/api/bots?messages=0");
  const bot = data.bots.find(item => item.id === botId);
  const task = bot?.tasks?.find(item => item.threadId === bot.threadId);
  return { threadId: bot?.threadId, busy: bot?.busy, model: task?.modelSelection ?? bot?.modelSelection };
}
async function work() {
  const value = await query(workPath);
  assert.ok(!JSON.stringify(value).includes("?token="));
  if (value.current) report.phase = value.current.phase;
  return value;
}
const composer = () => locator('[data-tour="composer"]:visible');
const reply = text => locator('[role="log"] [data-look="bot-bubble"]').filter({ hasText: text }).last();
const stopButton = () => composer().locator('[data-composer-end="stop"]');
async function selectEngine(engine) {
  await composer().locator("[data-work-selector]").click();
  const dialog = locator('[role="dialog"][aria-label="会话模式"]');
  await dialog.locator('[data-work-mode="work"]').click();
  await dialog.locator('[data-work-engine="' + engine + '"]').click();
  await dialog.locator("[data-work-workspace]").fill(workspace);
  await dialog.locator("[data-work-save]:enabled").waitFor();
  if (engine === "dsh") await capture("workspace");
  await act(workPath, "PATCH", () => dialog.locator("[data-work-save]").click());
  await hidden(dialog);
  await composer().locator('[data-work-selector="work"]').waitFor();
  const state = await work();
  assert.ok(state.confirmed && state.mode === "work" && state.workspace === workspace && state.engine === engine);
}
async function send(text) {
  await composer().locator("textarea").fill(text);
  await composer().locator("[data-composer-send]").click();
  await locator('[role="log"] [data-chat-bubble]').filter({ hasText: text }).last().waitFor();
}
async function idle(engine, phase, sessionId) {
  await hidden(stopButton());
  await until(async () => {
    const state = await thread();
    return state.threadId === threadId && !state.busy;
  });
  const { current } = await work();
  assert.ok(current && current.engine === engine && current.model === scenario.model && current.sessionId);
  assert.equal(current.phase, phase);
  if (sessionId) assert.equal(current.sessionId, sessionId);
  return current.sessionId;
}

try {
  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(join(profile, "tools", "standalone"), { recursive: true });
  await symlink(join(process.env.OMB_DATA_DIR, "tools", "standalone", "work"), join(profile, "tools", "standalone", "work"), "dir");
  server = spawn(process.execPath, ["--import", "./migration/work-upstream.mjs", "server/index.ts"], {
    detached: true, stdio: "ignore",
    env: {
      ...env, ...noHostContainerEnv(home), GITHUB_ACTIONS: "true",
      DSB_FIXTURE_HASH: createHash("sha256").update(key).digest("hex"),
      DEEPSEEK_BOT_RUNTIME_DIR: process.env.DEEPSEEK_BOT_RUNTIME_DIR,
      OMB_CHROME_PATH: chromium.executablePath(), OMB_BROWSER_SANDBOX: "0",
      OMB_PORT: "18785", OMB_WEBHOOK_PORT: "18784", OMB_STATIC_DIR: resolve("dist"),
      OMB_DATA_DIR: profile, OMB_BROWSER_CONNECTION: join(home, "browser.json"),
      OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0", DO_NOT_TRACK: "1",
    },
  });
  server.on("error", () => { report.spawnError = true; });
  await until(async () => {
    const res = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1500) }).catch(() => null);
    return res?.ok;
  });
  assert.equal(events().ready, 1);
  const edition = await fetch(origin + "/api/edition", { signal: AbortSignal.timeout(8000) });
  assert.equal((await edition.json()).edition, "oss");
  done();

  stage = "浏览器一次性配对，在欢迎页保存唯一的模拟官方密钥";
  browser = await chromium.launch({ env });
  report.chromium = browser.version();
  page = await browser.newPage({ viewport: { width: 1280, height: 778 }, locale: "zh-CN", timezoneId: "UTC", serviceWorkers: "block" });
  page.setDefaultTimeout(30_000);
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    report.blocked++;
    return route.abort("blockedbyclient");
  });
  await page.routeWebSocket(url => url.host !== new URL(origin).host, socket => socket.close());
  page.on("pageerror", () => report.pageErrors++);
  page.on("response", res => {
    const path = new URL(res.url()).pathname;
    if (res.status() >= 500) report.serverErrors++;
    const kind = /^\/api\/work\/bots\//.test(path) ? "/api/work/bots/*/threads/*" :
      /^\/api\/(work\/engines|auth\/pair|keys\/test|config|instances)$/.test(path) ? path : undefined;
    if (kind) report.responses[res.request().method() + " " + kind] = res.status();
    if (res.status() >= 400 && res.request().method() === "POST") report.lastPostError = res.status();
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await locator("#pair-code").waitFor();
  const pairing = await fetch(origin + "/api/auth/pairing", {
    method: "POST", headers: { "content-type": "application/json", "x-openmausbot-cli": "1" },
    body: JSON.stringify({ label: "工作引擎验证" }), signal: AbortSignal.timeout(8000),
  });
  assert.ok(pairing.ok);
  code = (await pairing.json()).code;
  assert.ok(typeof code === "string" && code.length);
  await locator("#pair-code").fill(code);
  await locator("#pair-label").fill("工作引擎验证");
  await act("/api/auth/pair", "POST", () => locator("form button[type=submit]").click());
  await locator("#pair-code").waitFor({ state: "detached" });
  const input = locator('[data-welcome="connect"] input[data-deepseek-key][type="password"]');
  await input.fill(key);
  const verdict = await act("/api/keys/test", "POST", () => locator("form[data-deepseek-connect] button[data-primary]").click());
  const checked = await verdict.json();
  assert.ok(checked.ok && checked.models?.includes(scenario.model) && !JSON.stringify(checked).includes(key));
  await locator("[data-welcome]").waitFor({ state: "detached", timeout: 45_000 });
  const invite = locator("[data-grok-move-popup]");
  await page.addLocatorHandler(invite, () => invite.locator("button:not([data-primary]):not([aria-label])").click());
  await composer().locator("textarea").waitFor();
  assert.ok((await query("/api/config")).deepseek?.configured);
  done();

  stage = "用原版接口创建逐次审批的工程师，在名册中进入原生会话";
  botId = await page.evaluate(async model => {
    const response = await fetch("/api/bots", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "工程师", useDefaults: false, settings: { approvalMode: "ask", color: "teal" },
        modelSelection: { instanceId: "deepseekOfficial", model },
      }),
    });
    if (!response.ok) return;
    const { bot } = await response.json();
    if (bot?.approvalMode === "ask") return bot.id;
  }, scenario.model);
  assert.ok(botId);
  await locator('[data-sidebar-bot-row="' + botId + '"]:visible').first().click();
  await locator('main[data-look="chat"] [data-chathead-identity]').filter({ hasText: "工程师" }).waitFor();
  await until(async () => {
    const state = await thread();
    threadId = state.threadId;
    return threadId && state.model?.instanceId === "deepseekOfficial" && state.model.model === scenario.model;
  });
  workPath = "/api/work/bots/" + encodeURIComponent(botId) + "/threads/" + encodeURIComponent(threadId);
  done();

  stage = "核对三款受管引擎，原生输入框确认 DSH 与当前工作目录";
  const engines = (await query("/api/work/engines")).engines;
  assert.deepEqual(engines.map(one => one.id).sort(), ["claude", "codex", "dsh"]);
  assert.ok(engines.every(one => one.installed && !one.installing));
  report.versions = Object.fromEntries(engines.map(one => [one.id, one.version]));
  assert.equal((await work()).mode, "chat");
  await selectEngine("dsh");
  done();

  stage = "从原生聊天发起工作，等待 DSH 在应用内请求一次性审批";
  await send(scenario.begin);
  const approval = locator('[data-ask-card="approval"]:visible');
  await approval.waitFor({ timeout: 90_000 });
  assert.equal(events().review, 1);
  assert.ok(!existsSync(file) && !events().write);
  const running = (await work()).current;
  assert.ok(running?.sessionId && running.engine === "dsh" && running.model === scenario.model);
  await capture("approval");
  done();

  stage = "在原卡片批准一次，检查工作区文件、交付卡片及原会话答复";
  await approval.getByRole("button", { name: "批准", exact: true }).click();
  await hidden(approval);
  await reply(scenario.reply).waitFor({ timeout: 90_000 });
  await idle("dsh", "completed", running.sessionId);
  assert.equal(await readFile(file, "utf8"), scenario.content);
  await locator('[role="log"]').filter({ hasText: scenario.name }).waitFor();
  for (const event of ["review", "write", "present", "completed"]) assert.equal(events()[event], 1);
  await capture("delivery");
  done();

  stage = "只读查看当前原生 DSH 会话";
  let previewFailure;
  try {
    await (await import("../server/pages-view/view-browser.mjs")).verifyPreview({
      page, workPath, sessionId: running.sessionId, capture,
    });
    done();
  } catch (error) {
    previewFailure = error;
    report.previewFailed = true;
    await capture("preview-failure").catch(() => {});
    await page.reload({ waitUntil: "domcontentloaded" });
    await composer().locator('[data-work-selector="work"]').waitFor();
    await reply(scenario.reply).waitFor();
  }

  stage = "验收同一会话的双层插件";
  await (await import("./plugin-browser.mjs")).verifyPlugins({
    page, botId, threadId, workPath, sessionId: running.sessionId, key, code, home,
  });
  done();

  stage = "整页刷新后复用同一 DSH 会话追问，核对历史与当前模型";
  await page.reload({ waitUntil: "domcontentloaded" });
  await composer().locator('[data-work-selector="work"]').waitFor();
  await reply(scenario.reply).waitFor();
  assert.equal((await work()).current.sessionId, running.sessionId);
  await send(scenario.next);
  await reply(scenario.continued).waitFor({ timeout: 60_000 });
  await idle("dsh", "completed", running.sessionId);
  assert.equal(events().next, 1);
  await capture("followup");
  done();

  stage = "在聊天中停止 DSH，确认同一会话停止且模型请求已中断";
  await send(scenario.hold);
  await until(() => events().waiting === 1);
  await stopButton().click();
  await until(async () => events().aborted === 1 && (await work()).current.phase === "cancelled");
  await idle("dsh", "cancelled", running.sessionId);
  await capture("stopped");
  done();

  const sessions = new Set([running.sessionId]);
  for (const engine of ["codex", "claude"]) {
    stage = "原生输入框切换至 " + (engine === "codex" ? "Codex" : "Claude Code") + "，验证同一应用模型接管";
    await selectEngine(engine);
    await send(scenario[engine]);
    await reply(scenario[engine + "Reply"]).waitFor({ timeout: 90_000 });
    const sessionId = await idle(engine, "completed");
    assert.ok(!sessions.has(sessionId));
    sessions.add(sessionId);
    assert.ok(events()[engine] >= 1);
    await capture(engine);
    done();
  }
  stage = "切回普通聊天并检查浏览器存储和模型路由未泄露凭据";
  await composer().locator("[data-work-selector]").click();
  await locator('[data-work-mode="chat"]').click();
  await act(workPath, "PATCH", () => locator("[data-work-save]").click());
  await composer().locator('[data-work-selector="chat"]').waitFor();
  assert.ok(!(await work()).confirmed);
  assert.ok(!await page.evaluate(secret => [localStorage, sessionStorage].some(store => JSON.stringify(store).includes(secret)), key));
  assert.ok(!Object.keys(events()).some(name => name.startsWith("bad")));
  assert.equal(report.pageErrors + report.serverErrors, 0);
  assert.equal(server.exitCode, null);
  done();
  if (previewFailure) {
    stage = "只读查看当前原生 DSH 会话";
    throw previewFailure;
  }
  report.passed = true;
} catch (error) {
  report.failure = { stage, detailLine: error?.stack?.match(/(?:view|plugin)-browser\.mjs:(\d+)/)?.[1], timeout: error?.name === "TimeoutError", line: Number(error?.stack?.match(/work-browser\.mjs:(\d+):/)?.[1]) || null };
  if (page && code && !page.isClosed()) {
    if (workPath) await work().catch(() => {});
    await capture("failure").catch(() => { report.noFailureCapture = true; });
  }
  process.exitCode = 1;
} finally {
  stop("SIGTERM");
  await browser?.close().catch(() => {});
  for (let i = 0; i < 30 && server?.exitCode === null && !server.signalCode; i++) await delay(100);
  stop("SIGKILL");
  record();
  if (!report.passed) console.error("工作流程验证未通过", JSON.stringify(report));
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
