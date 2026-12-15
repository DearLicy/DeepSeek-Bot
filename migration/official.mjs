// Actions 运行真实原版入口与宿主。只有宿主到 DeepSeek 的外部 HTTP 请求使用本地模拟响应。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { sample } from "./official-fixture.mjs";
import { noHostContainerEnv } from "../server/testing/container-env.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true", "仅允许在 GitHub Actions 运行");
const out = resolve("evidence/official");
await mkdir(out, { recursive: true });
const home = await mkdtemp(join(process.env.RUNNER_TEMP, "official-"));
const origin = "http://127.0.0.1:18795";
const key = "sk-" + randomBytes(16).toString("hex");
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, USER: "fixture", TZ: "UTC", LANG: "C.UTF-8" };
const report = {
  source: "真实浏览器与宿主，模拟 DeepSeek 上游，未访问计费接口", passed: false,
  checks: [], responses: {}, captures: [], pageErrors: 0, serverErrors: 0, externalBlocked: 0,
};
const server = spawn(process.execPath, ["--experimental-strip-types", "--import", "./migration/official-fixture.mjs", "server/index.ts"], {
  detached: true, stdio: "ignore",
  env: {
    ...env, ...noHostContainerEnv(home), GITHUB_ACTIONS: "true",
    DSB_FIXTURE_HASH: createHash("sha256").update(key).digest("hex"),
    OMB_PORT: "18795", OMB_WEBHOOK_PORT: "18794", OMB_STATIC_DIR: resolve("dist"),
    OMB_DATA_DIR: join(home, "data"), OMB_BROWSER_CONNECTION: join(home, "browser.json"),
    OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0", DO_NOT_TRACK: "1",
  },
});
let page, browser, code, stage = "启动隔离服务";
server.on("error", () => { report.spawnError = true; });
function stop(signal) {
  if (server.pid) {
    try { process.kill(-server.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stop("SIGKILL"); process.exit(1); });
const done = () => report.checks.push(stage);
const locator = selector => page.locator(selector);
const hidden = target => target.waitFor({ state: "hidden" });
const events = async () => {
  const log = await readFile(join(home, "official.events"), "utf8").catch(() => "");
  const counts = {};
  for (const value of log.trim().split("\n")) {
    if (/^(ready|models|balance|search|upload|document|delete|pending|aborted|tcpBlocked|fetchBlocked|badKey|badRequest|badModel|badUpload|badOptions|badReference|unexpectedEndpoint|unexpectedTurn)$/.test(value)) {
      counts[value] = (counts[value] ?? 0) + 1;
    }
  }
  return counts;
};
async function until(check, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    assert.ok(!report.spawnError && server.exitCode === null && !server.signalCode);
    if (await check()) return;
    await delay(125);
  }
  throw new Error("等待状态超时");
}
async function capture(name) {
  // 不在配对页取证。输入值、链接、路径、内联样式与原始接口报文均不导出。
  assert.equal(await locator("#pair-code").count(), 0);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const dom = await page.evaluate(() => {
    const tree = document.body.cloneNode(true);
    tree.querySelectorAll("script,style,iframe,object,embed,template,textarea").forEach(el => el.remove());
    for (const el of [tree, ...tree.querySelectorAll("*")]) {
      for (const { name } of [...el.attributes]) {
        if (name.startsWith("data-")) el.setAttribute(name, "");
        else if (!/^(role|type|aria-(expanded|current|selected|pressed|disabled))$/.test(name)) el.removeAttribute(name);
      }
    }
    return tree.outerHTML;
  });
  assert.ok(!dom.includes(key) && !dom.includes(code) && !/\b[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}\b/.test(dom));
  await page.screenshot({
    path: join(out, name + ".png"), animations: "disabled", caret: "hide",
    mask: [locator('input:visible, [autocomplete="one-time-code"]:visible, [data-deepseek-key]:visible')],
  });
  await writeFile(join(out, name + ".html"), dom
    .replace(/(?:https?:\/\/|\/(?:home|tmp|Users)\/)[^<"'\s]+/gi, "[地址]")
    .replace(/[\w.+-]+@[\w.-]+\.\w+|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|[\w-]{32,}/gi, "[已遮盖]"));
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

try {
  await until(async () => {
    const res = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1500) }).catch(() => null);
    return res?.ok;
  }, 60000);
  assert.equal((await events()).ready, 1);
  const edition = await fetch(origin + "/api/edition", { signal: AbortSignal.timeout(8000) });
  assert.equal((await edition.json()).edition, "oss");
  done();
  stage = "原生页面一次性配对";
  browser = await chromium.launch({ env });
  report.chromium = browser.version();
  page = await browser.newPage({
    viewport: { width: 1280, height: 778 }, locale: "zh-CN", timezoneId: "UTC", serviceWorkers: "block",
  });
  page.setDefaultTimeout(20000);
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    report.externalBlocked++;
    return route.abort("blockedbyclient");
  });
  await page.routeWebSocket(url => url.host !== new URL(origin).host, socket => socket.close());
  page.on("pageerror", () => report.pageErrors++);
  page.on("response", res => {
    const path = new URL(res.url()).pathname;
    if (res.status() >= 500) report.serverErrors++;
    if (/^\/api\/(auth\/pair|keys\/test|config|instances|deepseek\/balance|files)$/.test(path)) {
      report.responses[res.request().method() + " " + path] = res.status();
    }
  });
  await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
  await locator("#pair-code").waitFor();
  const pairing = await fetch(origin + "/api/auth/pairing", {
    method: "POST", headers: { "content-type": "application/json", "x-openmausbot-cli": "1" },
    body: JSON.stringify({ label: "官方聊天测试" }), signal: AbortSignal.timeout(8000),
  });
  assert.ok(pairing.ok);
  code = (await pairing.json()).code;
  assert.ok(typeof code === "string" && code.length);
  await locator("#pair-code").fill(code);
  await locator("#pair-label").fill("官方聊天测试");
  await act("/api/auth/pair", "POST", () => locator("form button[type=submit]").click());
  await locator("#pair-code").waitFor({ state: "detached" });
  done();

  stage = "欢迎页校验并保存一枚密钥";
  const input = locator('[data-welcome="connect"] input[data-deepseek-key][type="password"]');
  await input.waitFor();
  await capture("welcome");
  await input.fill(key);
  const verdict = await act("/api/keys/test", "POST", () => locator("form[data-deepseek-connect] button[data-primary]").click());
  const checked = await verdict.json();
  assert.ok(checked.ok && checked.models?.includes("deepseek-flash") && !JSON.stringify(checked).includes(key));
  await locator("[data-welcome]").waitFor({ state: "detached", timeout: 45000 });
  assert.equal(report.responses["PATCH /api/config"], 200);
  const invite = locator("[data-grok-move-popup]");
  await page.addLocatorHandler(invite, () => invite.locator("button:not([data-primary]):not([aria-label])").click());
  done();

  stage = "只注册官方与自定义模型，拒绝手工命令与额外引擎登录";
  const channels = await page.evaluate(async () => {
    const { instances } = await (await fetch("/api/instances")).json();
    const denied = [];
    for (const path of ["/api/instances/chatgpt-accounts", "/api/instances/grok/install", "/api/cli-test"]) {
      denied.push((await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status);
    }
    return { drivers: instances.map(value => value.driverKind), denied };
  });
  assert.ok(channels.drivers.includes("deepseekOfficial"));
  assert.ok(channels.drivers.every(driver => driver === "deepseekOfficial" || driver === "openai-compat"));
  assert.deepEqual(channels.denied, [403, 403, 403]);
  done();
  stage = "自动选中官方渠道及目录中的首选模型";
  const composer = locator('[data-tour="composer"]:visible');
  await composer.locator("textarea").waitFor();
  const row = locator('[data-sidebar-bot-row][aria-current="page"]:visible').first();
  const botId = await row.getAttribute("data-sidebar-bot-row");
  assert.ok(botId);
  const bot = () => page.evaluate(async id => {
    const data = await (await fetch("/api/bots?messages=0")).json();
    const current = data.bots.find(item => item.id === id);
    const task = current?.tasks?.find(item => item.threadId === current.threadId);
    return { threadId: current?.threadId, busy: current?.busy, model: task?.modelSelection ?? current?.modelSelection };
  }, botId);
  await until(async () => {
    const { model } = await bot();
    return model?.instanceId === "deepseekOfficial" && model.model === "deepseek-flash";
  });
  const config = await page.evaluate(async () => (await fetch("/api/config")).json());
  assert.ok(config.deepseek?.configured && !JSON.stringify(config).includes(key));
  assert.ok((await events()).models >= 1);
  done();

  stage = "余额自动读取、手动刷新和窗口恢复焦点时静默刷新";
  const balance = locator('[data-tour="deepseek-balance"]:visible');
  await balance.filter({ hasText: /¥\d+\.1250/ }).waitFor();
  const refresh = async action => {
    const previous = await balance.innerText();
    const response = await act("/api/deepseek/balance", "GET", action);
    assert.match(response.headers()["cache-control"], /no-store/);
    const amount = (await response.json()).accounts[0].total;
    assert.match(amount, /^\d+\.1250$/);
    await balance.filter({ hasText: "¥" + amount }).waitFor();
    assert.notEqual(previous, await balance.innerText());
  };
  await balance.click();
  const item = locator('[data-menu-key="balance-refresh"]');
  await locator('[data-menu-key="CNY"]').filter({ hasText: /赠金余额\s+0\.1250/ }).waitFor();
  await refresh(() => item.click());
  await capture("balance");
  await page.keyboard.press("Escape");
  await hidden(item);
  await refresh(() => page.evaluate(() => window.dispatchEvent(new Event("focus"))));
  await hidden(item);
  done();

  const option = async (name, enabled) => {
    const selector = "button[data-deepseek-" + name + "]";
    const button = composer.locator(selector);
    await button.waitFor();
    if (await button.getAttribute("aria-pressed") !== String(enabled)) await button.click();
    await composer.locator(selector + '[aria-pressed="' + enabled + '"]').waitFor();
    await until(async () => {
      const { model } = await bot();
      return name === "search" ? !!model?.webSearch === enabled : model?.effort === (enabled ? "high" : "none");
    });
  };
  const send = async text => {
    await composer.locator("textarea").fill(text);
    await composer.locator("[data-composer-send]").click();
    await locator('[role="log"] [data-chat-bubble]').filter({ hasText: text }).last().waitFor();
  };
  const reply = text => locator('[role="log"] [data-look="bot-bubble"]').filter({ hasText: text }).last();
  const stopButton = composer.locator('[data-composer-end="stop"]');
  const idle = async () => {
    await hidden(stopButton);
    await until(async () => { const current = await bot(); return current.threadId && !current.busy; });
  };
  stage = "开启高强度思考和联网搜索，展开原生思考卡片";
  await option("thinking", true);
  await option("search", true);
  await send(sample.question);
  await page.getByRole("button", { name: "查看思考过程" }).click();
  await locator("[data-live-reasoning]").filter({ hasText: sample.thought }).waitFor();
  await capture("thinking");
  await writeFile(join(home, "continue.reasoning"), "");
  done();
  stage = "中文流式分片先于完成事件显示";
  await reply(sample.first).waitFor();
  await stopButton.waitFor();
  assert.ok(!(await reply(sample.last).isVisible()));
  await capture("stream");
  await writeFile(join(home, "continue.stream"), "");
  done();
  stage = "完整中文回复和编号引用";
  const answer = reply(sample.first + sample.last);
  const citation = answer.locator('a[href="' + sample.url + '"]');
  await citation.waitFor();
  assert.equal((await citation.innerText()).trim(), "1");
  await idle();
  await capture("answer");
  done();

  stage = "刷新后同一会话恢复引用和选项";
  const thread = (await bot()).threadId;
  await page.reload({ waitUntil: "domcontentloaded" });
  await citation.waitFor();
  assert.equal((await bot()).threadId, thread);
  for (const name of ["thinking", "search"]) await composer.locator('[data-deepseek-' + name + '][aria-pressed="true"]').waitFor();
  await hidden(locator("[data-live-reasoning]"));
  assert.ok(!await page.evaluate(secret => [localStorage, sessionStorage].some(store => JSON.stringify(store).includes(secret)), key));
  await capture("restored");
  done();

  stage = "关闭搜索与思考，上传文本附件、通过文件编号引用并清理";
  await option("search", false);
  await option("thinking", false);
  await act("/api/files", "POST", () => composer.locator('input[type="file"][multiple]').setInputFiles({
    name: "spring.txt", mimeType: "text/plain", buffer: Buffer.from(sample.file),
  }));
  await send(sample.attachment);
  await reply(sample.file).waitFor();
  await idle();
  await until(async () => (await events()).delete === 1);
  await capture("attachment");
  done();
  stage = "停止未完成的回复并确认上游收到取消信号";
  await send(sample.cancel);
  await reply(sample.partial).waitFor();
  await stopButton.click();
  await until(async () => (await events()).aborted === 1);
  await idle();
  await capture("stopped");
  done();

  stage = "核对模拟接口调用次数和页面异常";
  const calls = await events();
  assert.ok(calls.balance >= 3);
  for (const operation of ["search", "upload", "document", "delete", "pending", "aborted"]) assert.equal(calls[operation], 1);
  assert.ok(!Object.keys(calls).some(event => /^(bad|unexpected)/.test(event)));
  assert.equal(report.pageErrors + report.serverErrors, 0);
  assert.equal(server.exitCode, null);
  done();
  report.passed = true;
} catch (error) {
  // Playwright 的原始异常和调用记录可能含输入内容。只记录固定阶段与代码位置。
  report.failure = { stage, timeout: error?.name === "TimeoutError", line: Number(error?.stack?.match(/official\.mjs:(\d+):/)?.[1]) || null };
  if (page && code && !page.isClosed()) await capture("failure").catch(() => { report.noFailureCapture = true; });
  console.error("官方聊天验证失败，阶段为“" + stage + "”。请检查 evidence/official/report.json。");
  process.exitCode = 1;
} finally {
  stop("SIGTERM");
  await browser?.close().catch(() => {});
  for (let i = 0; i < 30 && server.exitCode === null && !server.signalCode; i++) await delay(100);
  stop("SIGKILL");
  report.events = await events();
  await writeFile(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  await rm(home, { recursive: true, force: true });
}
