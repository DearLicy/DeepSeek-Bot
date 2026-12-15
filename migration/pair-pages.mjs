// GitHub Actions 中的独立浏览器验收。管理员、浏览器和真实 DSH 使用不同身份，只有上游模型为夹具。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { noHostContainerEnv } from "../server/testing/container-env.ts";
import { httpsSites } from "./pair-pages-https.mjs";
import { scenario } from "./work-upstream.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true", "请在 GitHub Actions 中验收网页配对。");
const out = resolve("evidence/pair-pages");
await mkdir(out, { recursive: true });
const home = await mkdtemp(join(process.env.RUNNER_TEMP, "pair-pages-"));
const port = 18791;
const origin = "http://127.0.0.1:" + port;
const runtime = resolve(process.env.DEEPSEEK_BOT_RUNTIME_DIR || "dist-native/work-runtime");
const profile = join(home, "profile");
const workspace = join(home, "已确认项目");
const other = join(home, "未授权项目");
const file = join(workspace, scenario.name);
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, USER: "fixture", LANG: "C.UTF-8", TZ: "UTC" };
const key = "sk-" + randomBytes(24).toString("hex");
const secrets = new Set([key]);
const unknown = new Set([home, encodeURIComponent(home), '"workDelivery":', '"sentInTurn":']);
const modelSelection = { instanceId: "deepseekOfficial", model: scenario.model };
const report = {
  source: "临时证书下的两个独立 HTTPS 站点、原版静态应用、个人服务和真实 DSH。上游为回环模拟，未访问计费模型。",
  passed: false, checks: [], captures: [], responses: {}, denied: {}, leaks: 0, pageErrors: 0, serverErrors: 0, fileRequests: 0,
};
let stage = "启动两个只在本轮验收中受信任的 HTTPS 站点和原版个人服务";
let child, sites, browser, context, page, owner;
function counts() {
  const events = {};
  if (existsSync(join(home, "work.events"))) {
    for (const name of readFileSync(join(home, "work.events"), "utf8").split("\n")) {
      if (/^(ready|review|write|present|completed|next|aborted|bad[A-Za-z]+)$/.test(name)) {
        events[name] = (events[name] ?? 0) + 1;
      }
    }
  }
  return events;
}
function record() {
  report.events = counts();
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
}
function stop(signal) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  stop("SIGKILL");
  report.failure ??= { stage, signal };
  record();
  process.exit(1);
});
function inspect(value, projected = false) {
  const text = String(value);
  if ([...secrets].some(secret => secret && (text.includes(secret) || text.includes(encodeURIComponent(secret)))) ||
      /omb_sess_[\w-]{43}|[?&](token|ticket|credential|code)=/i.test(text) ||
      projected && [...unknown].some(item => item && text.includes(item))) report.leaks++;
}
const done = () => {
  assert.equal(report.leaks, 0);
  report.checks.push(stage);
  record();
  console.log("通过 " + stage);
};
async function until(check, timeout = 60_000) {
  const end = Date.now() + timeout;
  do {
    assert.ok(child && child.exitCode === null && !child.signalCode && !report.spawnError);
    const value = await check();
    if (value) return value;
    await delay(150);
  } while (Date.now() < end);
  throw new DOMException("未等到预期状态", "TimeoutError");
}
async function host(path, { method = "GET", body, cli, expected } = {}) {
  const response = await fetch(origin + path, {
    method, redirect: "error", signal: AbortSignal.timeout(25_000),
    headers: {
      ...(owner ? { authorization: "Bearer " + owner } : {}),
      ...(cli ? { "x-openmausbot-cli": "1" } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    }, body: body ? JSON.stringify(body) : undefined,
  });
  report.lastHostStatus = response.status;
  assert.ok(expected ? response.status === expected : response.ok);
  return response.json();
}
const post = (path, body) => host(path, { method: "POST", body });
async function denied(name, path, init, expected = [403]) {
  const response = await sites.request(path, init);
  report.denied[name] = response.status;
  assert.ok(expected.includes(response.status));
  return response;
}

const locator = selector => page.locator(selector);
const composer = () => locator('[data-tour="composer"]:visible');
const reply = text => locator('[role="log"] [data-look="bot-bubble"]').filter({ hasText: text }).last();
const online = () => locator('[data-pages-connection="online"]').waitFor({ timeout: 45_000 });
const send = async text => {
  await composer().locator("textarea").fill(text);
  await composer().locator("[data-composer-send]").click();
  await locator('[role="log"] [data-chat-bubble]').filter({ hasText: text }).last().waitFor();
};
async function capture(name) {
  await page.evaluate(() => document.fonts.ready.then(() => true));
  inspect(await locator("body").innerText(), true);
  assert.equal(report.leaks, 0);
  await page.screenshot({
    path: join(out, name + ".png"), caret: "hide", animations: "disabled",
    mask: [
      locator('input[type="password"]:visible, [autocomplete=one-time-code]:visible, [data-pages-issued]:visible'),
      page.getByText(home, { exact: false }), page.getByText(/\/(?:home|tmp|Users)\//),
    ],
  });
  report.captures.push(name);
}
async function openPage() {
  page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", () => report.pageErrors++);
  page.on("console", entry => inspect(entry.text()));
  page.on("framenavigated", frame => inspect(frame.url()));
  page.on("response", response => {
    const url = new URL(response.url());
    if (response.status() >= 500) report.serverErrors++;
    if (url.origin !== sites.service) return;
    const category = url.pathname.match(/^\/api\/(pages\/exchange|pages\/session|events|bots|instances|config|auth\/session)$/)?.[1] ||
      url.pathname.match(/\/(messages|respond|interrupt|file)$/)?.[1] ||
      (url.pathname.startsWith("/api/work/") ? "work" : "other");
    report.responses[response.request().method() + " " + category] = response.status();
  });
  const navigation = await page.goto(sites.address, { waitUntil: "domcontentloaded" });
  assert.ok(navigation?.ok() && await page.evaluate(() => window.isSecureContext));
  const simple = locator("[data-simple-mode-prompt]");
  await page.addLocatorHandler(simple, () => simple.getByRole("button", { name: "完成", exact: true }).click());
  const popup = locator("[data-grok-move-popup]");
  await page.addLocatorHandler(popup, () => popup.locator("button:not([data-primary]):not([aria-label])").click());
}
async function storage(remembered) {
  const info = await page.evaluate(async id => {
    const stores = [localStorage, sessionStorage].map(store => JSON.stringify(store));
    const name = (await indexedDB.databases()).find(row => row.name.startsWith("deepseek-bot.pages-pair."))?.name;
    if (!name) return { stores };
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => resolve(open.result);
    });
    try {
      const record = await new Promise((resolve, reject) => {
        const read = db.transaction("devices").objectStore("devices").get(id);
        read.onerror = () => reject(read.error);
        read.onsuccess = () => resolve(read.result);
      });
      return {
        stores, has: Boolean(record),
        sealed: record?.key?.extractable === false && record.key.algorithm.name === "AES-GCM" &&
          record.sealed instanceof ArrayBuffer && record.sealed.byteLength > 16,
      };
    } finally { db.close(); }
  }, sites.device().id);
  for (const text of info.stores) inspect(text, true);
  assert.equal(info.stores[0].includes(sites.device().id), remembered);
  assert.equal(Boolean(info.has), remembered);
  if (remembered) assert.equal(info.sealed, true);
}

try {
  sites = await httpsSites({ home, port, report, inspect });
  for (const dir of [workspace, other]) await mkdir(join(dir, ".git"), { recursive: true });
  await mkdir(profile, { recursive: true, mode: 0o700 });
  if (process.env.OMB_DATA_DIR) {
    const installed = join(process.env.OMB_DATA_DIR, "tools", "standalone", "work");
    if (existsSync(installed)) {
      await mkdir(join(profile, "tools", "standalone"), { recursive: true });
      await symlink(installed, join(profile, "tools", "standalone", "work"), "dir");
    }
  }
  assert.ok(existsSync("dist/index.html") && existsSync("dist-pages/index.html"));
  child = spawn(process.execPath, ["--import", "./migration/pair-pages-upstream.mjs", "server/index.ts"], {
    detached: true, stdio: "ignore",
    env: {
      ...env, ...noHostContainerEnv(home), GITHUB_ACTIONS: "true",
      DSB_FIXTURE_HASH: createHash("sha256").update(key).digest("hex"),
      DEEPSEEK_BOT_RUNTIME_DIR: runtime,
      DEEPSEEK_BOT_SERVER_ORIGIN: sites.service, DEEPSEEK_BOT_PAGES_ORIGIN: sites.pages,
      OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port - 1), OMB_STATIC_DIR: resolve("dist"),
      OMB_DATA_DIR: profile, OMB_BROWSER_CONNECTION: join(home, "browser.json"),
      OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0", DO_NOT_TRACK: "1",
    },
  });
  child.on("error", () => { report.spawnError = true; });
  await until(async () => {
    const response = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1500) }).catch(() => null);
    return response?.ok;
  });
  assert.equal(counts().ready, 1);
  assert.equal((await host("/api/edition")).edition, "oss");
  const local = await host("/api/auth/pairing", { method: "POST", body: { label: "服务管理员" }, cli: true });
  owner = (await post("/api/auth/pair", { label: "服务管理员", code: local.code })).token;
  assert.ok(owner);
  secrets.add(owner);
  const inventory = await host("/api/pages/devices");
  assert.ok(inventory.enabled && inventory.server === sites.service && inventory.origin === sites.pages);
  assert.equal(inventory.devices.length, 0);
  done();

  stage = "个人服务绑定官方渠道和工程师，在确认目录前拒绝签发短码";
  const config = await host("/api/config", { method: "PATCH", body: { deepseek: { key }, defaultModelSelection: modelSelection } });
  assert.ok(config.deepseek?.configured && !JSON.stringify(config).includes(key));
  const create = async name => (await post("/api/bots", {
    name, useDefaults: false, settings: { approvalMode: "ask", color: "teal" }, modelSelection,
  })).bot;
  const hidden = await create("其他会话验收");
  const bot = await create("工程师");
  const botId = bot.id, threadId = bot.threadId;
  assert.ok(botId && threadId && hidden.id && hidden.threadId && hidden.id !== botId && hidden.threadId !== threadId);
  for (const value of [hidden.name, hidden.id, hidden.threadId]) unknown.add(value);
  const work = "/api/work/bots/" + botId + "/threads/" + threadId;
  const message = "/api/bots/" + botId + "/messages";
  const access = { botId, threadId, view: false };
  await host("/api/pages/codes", { method: "POST", body: access, expected: 409 });
  const authorize = workspace => host(work, {
    method: "PATCH", body: { mode: "work", engine: "dsh", workspace, confirmed: true },
  });
  assert.ok((await authorize(other)).confirmed);
  const previous = await post("/api/pages/codes", access);
  const granted = await authorize(workspace);
  assert.ok(granted.confirmed && granted.engine === "dsh" && granted.workspace === workspace);
  const exchange = (code, origin = sites.pages) => ({ token: null, origin, method: "POST", body: { code, label: "测试网页" } });
  await denied("切换目录后旧码", "/api/pages/exchange", exchange(previous.code), [401, 409]);
  done();

  stage = "首次打开静态站，未填写模型密钥即可从原欢迎页配对";
  browser = await chromium.launch({ env, args: sites.args });
  report.chromium = browser.version();
  context = await browser.newContext({ locale: "zh-CN", timezoneId: "UTC", viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  // 拦截网络会让浏览器测试驱动代答预检。只监听请求，解析规则在浏览器启动时限定到两个本地站点。
  context.on("request", request => {
    inspect(request.url());
    const target = new URL(request.url());
    if (target.origin === sites.service && target.pathname.endsWith("/file") && request.method() !== "OPTIONS") report.fileRequests++;
    if (target.origin === sites.service || target.origin === sites.pages || !/^https?:$/.test(target.protocol)) return;
    report.blocked = (report.blocked ?? 0) + 1;
  });
  await context.routeWebSocket("**/*", socket => socket.close());
  await openPage();
  await locator("[data-pages-welcome-pair]:visible").click();
  await locator("[data-pages-pair-form]").waitFor();
  const remember = locator("[data-pages-remember]");
  assert.equal(await remember.getAttribute("aria-checked"), "false");
  await remember.click();
  assert.equal(await remember.getAttribute("aria-checked"), "true");
  await capture("pairing");
  done();

  stage = "仅允许指定网页来源，交换短码并将设备授权加密保存在当前浏览器";
  const pairing = await post("/api/pages/codes", access);
  assert.ok(pairing.expiresAt > Date.now() && pairing.expiresAt <= Date.now() + 120_000);
  assert.ok(pairing.code && pairing.server === sites.service && pairing.origin === sites.pages);
  secrets.add(pairing.code);
  secrets.add(pairing.code.replace(/[\s-]/g, ""));
  const bad = await denied("其他来源", "/api/pages/exchange", exchange(pairing.code, "https://other.deepseek.test"));
  assert.ok(!bad.allowed);
  await locator("[data-pages-server]").fill(pairing.server);
  await locator("[data-pages-code]").fill(pairing.code);
  await locator("[data-pages-label]").fill("项目浏览器");
  await locator("[data-pages-join]").click();
  await online();
  await composer().locator('[data-work-selector="work"]').waitFor();
  const device = sites.device();
  assert.ok(device?.id && device.token && device.botId === botId && device.threadId === threadId && device.view === false);
  secrets.add(device.token);
  assert.equal(report.transport.exchange, 1);
  assert.ok(report.transport.preflight && report.transport.crossSite && report.transport.streams);
  const session = await sites.request("/api/pages/session");
  assert.ok(session.status === 200 && session.allowed === sites.pages && session.data.id === device.id);
  const active = (await host("/api/pages/devices")).devices;
  assert.ok(active.length === 1 && active[0].id === device.id && active[0].label === "项目浏览器");
  await storage(true);
  await capture("connected");
  done();

  stage = "短码只能用一次，网页只看当前会话且无权改目录、重装引擎或管理设备";
  await denied("重复短码", "/api/pages/exchange", exchange(pairing.code), [401]);
  const listed = await sites.request("/api/bots");
  assert.equal(listed.status, 200);
  assert.equal(listed.data.bots.length, 1);
  assert.ok(listed.data.bots[0].id === botId && listed.data.bots[0].threadId === threadId);
  inspect(JSON.stringify(listed.data), true);
  const assigned = await sites.request(work);
  assert.ok(assigned.status === 200 && assigned.data.workspace === "已确认项目" && assigned.data.confirmed);
  await denied("其他会话", "/api/threads/" + hidden.threadId + "/messages");
  await denied("其他助手", "/api/bots/" + hidden.id);
  await denied("切换消息线程", message, { method: "POST", body: { threadId: hidden.threadId, text: "仅作权限验证", sendId: randomUUID() } });
  await denied("重新指定目录", work, { method: "PATCH", body: { mode: "work", engine: "dsh", workspace: other, confirmed: true } });
  await denied("引擎安装", "/api/work/engines/dsh/install", { method: "POST", body: {} });
  await denied("管理原生包", work + "/bundles");
  await denied("无权看原生画面", work + "/preview", { method: "POST", body: {} });
  await denied("原生登录", work + "/view", { method: "POST", body: {} });
  await denied("写入渠道配置", "/api/config", { method: "PATCH", body: { defaultModelSelection: modelSelection } });
  await denied("再次签发配对", "/api/pages/codes", { method: "POST", body: access });
  await denied("管理其他设备", "/api/pages/devices");
  await denied("伪装成普通设备", "/api/bots", { origin: sites.service }, [401, 403]);
  assert.equal((await host(work)).workspace, workspace);
  done();

  stage = "用配对网页发送任务，由原生审批卡展示一次 DSH 请求";
  await send(scenario.begin);
  const approval = locator('[data-ask-card="approval"]:visible');
  await approval.waitFor({ timeout: 90_000 });
  const initial = (await host(work)).current;
  assert.ok(initial?.sessionId && initial.model === scenario.model && initial.engine === "dsh");
  assert.equal(counts().review, 1);
  assert.ok(!existsSync(file) && !counts().write);
  await capture("approval");
  done();

  stage = "批准后暂缓模型回复，关闭所有标签并确认事件流已断开";
  await approval.getByRole("button", { name: "批准", exact: true }).click();
  await until(() => existsSync(join(home, "reviewed")));
  assert.ok(!existsSync(file) && !counts().write);
  await page.close();
  assert.equal(context.pages().length, 0);
  await until(() => report.transport.streams > 0 && report.transport.closed === report.transport.streams, 15_000);
  assert.ok(!counts().completed && !existsSync(file));
  done();

  stage = "在所有标签关闭后允许模型回复，真实 DSH 继续写入文件并完成交接";
  await writeFile(join(home, "tab-closed"), "1", { mode: 0o600, flag: "wx" });
  const finished = await until(async () => {
    const { current } = await host(work);
    report.phase = current?.phase;
    if (current?.phase === "completed") return current;
    assert.ok(!["failed", "cancelled"].includes(current?.phase));
  }, 90_000);
  assert.equal(context.pages().length, 0);
  assert.equal(finished.sessionId, initial.sessionId);
  assert.equal(await readFile(file, "utf8"), scenario.content);
  assert.ok(!existsSync(join(other, scenario.name)));
  for (const event of ["review", "write", "present", "completed"]) assert.equal(counts()[event], 1);
  done();

  stage = "重开同一静态网址，自动恢复配对与工作记录";
  await openPage();
  await online();
  await reply(scenario.reply).waitFor();
  await locator('[role="log"]').filter({ hasText: scenario.name }).waitFor();
  assert.equal(await locator('[data-ask-card="approval"]:visible').count(), 0);
  await storage(true);
  await capture("resumed");
  done();

  stage = "核对聊天快照与历史，工作成果仅保留当前消息的相对引用";
  const thread = "/api/threads/" + encodeURIComponent(threadId);
  const fileApi = id => thread + "/messages/" + encodeURIComponent(id) + "/file";
  const snapshot = await sites.request("/api/bots?messages=200");
  const history = await sites.request(thread + "/messages");
  assert.equal(snapshot.status, 200);
  assert.equal(history.status, 200);
  const delivered = messages => {
    assert.ok(Array.isArray(messages));
    const rows = messages.filter(message => message.attachments?.some(item => item.name === scenario.name));
    assert.equal(rows.length, 1);
    const [message] = rows;
    assert.ok(message.id && !Object.hasOwn(message, "workDelivery") && !Object.hasOwn(message, "sentInTurn"));
    assert.equal(message.attachments.length, 1);
    const [attachment] = message.attachments;
    assert.ok(attachment.kind === "file" && !Object.hasOwn(attachment, "source"));
    assert.equal(attachment.path, "work-result/" + message.id + "/" + encodeURIComponent(attachment.name));
    inspect(JSON.stringify(message), true);
    const another = messages.find(item => item.role === "user" && item.id && item.id !== message.id);
    assert.ok(another);
    return { id: message.id, path: attachment.path, otherId: another.id };
  };
  const result = delivered(snapshot.data.bots.find(row => row.id === botId).messages);
  assert.deepEqual(delivered(history.data.messages), result);
  const endpoint = fileApi(result.id);
  const readFileBody = { method: "POST", body: { path: result.path } };
  assert.equal(report.fileRequests + report.transport.files, 0);
  done();

  stage = "点击原版聊天附件的保存按钮，只请求一次并逐字节核对实际下载";
  const save = locator('[role="log"]').getByRole("button", { name: "保存 " + scenario.name + " 的副本", exact: true });
  const [download, response] = await Promise.all([
    page.waitForEvent("download"),
    page.waitForResponse(item => item.url() === sites.service + endpoint && item.request().method() === "POST"),
    save.click(),
  ]);
  assert.equal(response.status(), 200);
  const headers = await response.allHeaders();
  assert.ok(headers["cache-control"]?.includes("no-store") && !headers["set-cookie"]);
  inspect(headers["content-disposition"] ?? "", true);
  assert.deepEqual(response.request().postDataJSON(), readFileBody.body);
  assert.ok(download.url().startsWith("blob:" + sites.pages + "/"));
  assert.equal(download.suggestedFilename(), scenario.name);
  assert.equal(await download.failure(), null);
  const bytes = await readFile(await download.path());
  assert.ok(bytes.equals(await readFile(file)) && bytes.equals(Buffer.from(scenario.content)));
  report.delivery = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  await download.delete();
  assert.equal(report.fileRequests, 1);
  assert.equal(report.transport.files, 1);
  await capture("downloaded");
  done();

  stage = "拒绝直接打开附件、替换文件名、目录列表、跨消息及额外字段";
  await denied("直接打开附件", endpoint, {});
  await denied("改写文件名", endpoint, { method: "POST", body: { path: result.path + ".bak" } });
  await denied("改为目录", endpoint, { method: "POST", body: { path: "work-result/" + result.id + "/" } });
  await denied("读取目录列表", endpoint, { method: "POST", body: { path: result.path, listFolder: true } });
  await denied("跨消息下载", fileApi(result.otherId), readFileBody);
  await denied("跨线程下载", endpoint.replace(threadId, hidden.threadId), readFileBody);
  await denied("带额外字段下载", endpoint, { method: "POST", body: { path: result.path, entry: scenario.name } });
  assert.equal(report.transport.files, 1);
  done();

  stage = "沿用原 DSH 会话追问，核对审批与交付没有重放";
  await send(scenario.next);
  await reply(scenario.continued).waitFor({ timeout: 60_000 });
  await until(async () => {
    const { current } = await host(work);
    assert.ok(current.sessionId === initial.sessionId);
    return current.phase === "completed";
  });
  assert.equal(counts().next, 1);
  assert.equal(counts().review, 1);
  assert.equal(counts().write, 1);
  assert.equal(report.transport.exchange, 1);
  assert.ok(report.transport.streams >= 2);
  await capture("continued");
  done();

  stage = "从个人服务撤销设备，旧凭据不能读取快照、接收事件或提交消息";
  const closed = report.transport.closed;
  assert.ok((await host("/api/pages/devices/" + device.id, { method: "DELETE" })).ok);
  await until(() => report.transport.closed > closed, 20_000);
  await denied("已撤销会话", "/api/pages/session", {}, [401]);
  await denied("已撤销快照", "/api/bots", {}, [401]);
  await denied("已撤销事件流", "/api/events", {}, [401]);
  await denied("已撤销附件", endpoint, readFileBody, [401]);
  await denied("已撤销发言", message, { method: "POST", body: { threadId, sendId: randomUUID(), text: "不应提交" } }, [401]);
  assert.equal((await host("/api/pages/devices")).devices.length, 0);
  await locator('[data-pages-connection="ended"]').waitFor({ timeout: 45_000 });
  await storage(false);
  assert.equal(await reply(scenario.reply).count(), 0);
  await capture("revoked");
  done();

  stage = "再次刷新后保持本地模式，未将个人服务凭据交给静态站或写入地址";
  await page.reload({ waitUntil: "domcontentloaded" });
  await locator("[data-pages-welcome-pair]:visible, [data-work-selector]:visible").first().waitFor();
  assert.equal(await locator("[data-pages-connection=online]").count(), 0);
  await storage(false);
  assert.equal(report.transport.exchange, 1);
  assert.equal(report.transport.staticApi + report.transport.foreignCookies, 0);
  assert.equal(report.fileRequests, 1);
  assert.equal(report.transport.files, 1);
  assert.equal(report.blocked ?? 0, 0);
  assert.ok(!Object.keys(counts()).some(name => name.startsWith("bad")));
  assert.equal(report.pageErrors + report.serverErrors, 0);
  assert.equal(child.exitCode, null);
  done();
  report.passed = true;
} catch (error) {
  // 日志只写已知阶段、行号与状态，避免暴露断言值、路径、请求体和设备信息。
  report.failure = {
    stage, timeout: error?.name === "TimeoutError",
    line: Number(error?.stack?.match(/pair-pages\.mjs:(\d+):/)?.[1]) || null,
    transportLine: Number(error?.stack?.match(/pair-pages-https\.mjs:(\d+):/)?.[1]) || null,
  };
  if (page && !page.isClosed()) {
    report.visible = await page.evaluate(() => ({
      welcome: !!document.querySelector("[data-welcome]"), form: !!document.querySelector("[data-pages-pair-form]"),
      composer: !!document.querySelector("[data-tour=composer]"), approvals: document.querySelectorAll("[data-ask-card=approval]").length,
      alerts: document.querySelectorAll("[role=alert]").length,
      connection: ["online", "offline", "checking", "ended"].find(value => document.querySelector("[data-pages-connection=" + value + "]")),
    })).catch(() => undefined);
    await capture("failure").catch(() => { report.noFailureCapture = true; });
  }
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  sites?.close();
  stop("SIGTERM");
  for (let n = 0; n < 30 && child?.exitCode === null && !child.signalCode; n++) await delay(100);
  stop("SIGKILL");
  record();
  if (!report.passed) console.error("配对验收未完成", JSON.stringify(report));
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
