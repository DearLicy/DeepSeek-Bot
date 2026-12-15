// 原版 Vite 页面在纯静态子目录首启和刷新，只有模型端使用隔离的 HTTPS 样本。
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { sample } from "./official-fixture.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true", "仅在 GitHub Actions 进行网页验收");
const online = process.env.DEEPSEEK_PAGES_URL;
const out = resolve("evidence/pages-browser");
const home = await mkdtemp(join(process.env.RUNNER_TEMP, "pages-browser-"));
const env = { HOME: home, TMPDIR: home, LANG: "C.UTF-8", TZ: "UTC", PATH: process.env.PATH, USER: "fixture" };
const key = "sk-" + randomBytes(20).toString("hex");
const digest = value => createHash("sha256").update(value).digest("hex");
const report = {
  source: (online ? "线上 Pages" : "仓库子目录静态站") + "，真实 Chromium、原版应用及本地存储，模拟官方模型与余额",
  passed: false, checks: [], captures: [], staticRequests: 0, errors: [], pageErrors: 0, hostRequests: 0,
  unexpected: 0, misplacedCredential: false, socketRequests: 0,
};
await mkdir(out, { recursive: true });
let staticServer, fixture, browser, page, site;
let stage = "启用只读静态站和隔离的上游样本";
const save = () => writeFile(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
async function done() {
  report.checks.push(stage);
  console.log("已通过 " + stage);
  await save();
}

async function localSite() {
  const root = await realpath("dist-pages");
  const prefix = "/DeepSeek-Bot/";
  const types = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
    ".css": "text/css", ".json": "application/json", ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webp": "image/webp",
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".avif": "image/avif",
    ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".wasm": "application/wasm",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4",
  };
  staticServer = createServer(async (req, res) => {
    try {
      const target = new URL(req.url, "http://127.0.0.1");
      const path = decodeURIComponent(target.pathname);
      if (!["GET", "HEAD"].includes(req.method) || !path.startsWith(prefix) || /(^|\/)api(\/|$)/.test(path)) {
        res.writeHead(404).end();
        return;
      }
      const file = await realpath(resolve(root, path.slice(prefix.length) || "index.html"));
      if (!file.startsWith(root + sep)) throw new Error("路径超出目录");
      const data = await readFile(file);
      res.writeHead(200, {
        "Content-Type": types[extname(file)] ?? "application/octet-stream",
        "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
      }).end(req.method === "GET" ? data : undefined);
    } catch { res.writeHead(404).end(); }
  });
  staticServer.listen(0, "127.0.0.1");
  await once(staticServer, "listening");
  return new URL("http://127.0.0.1:" + staticServer.address().port + prefix);
}

async function counts() {
  const log = await readFile(join(home, "official.events"), "utf8").catch(() => "");
  const result = {};
  for (const name of log.trim().split("\n")) {
    if (/^(ready|preflight|models|balance|search|upload|document|delete|pending|aborted|tcpBlocked|fetchBlocked|badTransport|badKey|badRequest|badModel|badUpload|badOptions|badReference|unexpectedEndpoint|unexpectedTurn)$/.test(name)) {
      result[name] = (result[name] ?? 0) + 1;
    }
  }
  return result;
}
async function until(predicate, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    assert.ok(fixture?.exitCode === null && !fixture.signalCode);
    if (await predicate()) return;
    await delay(80);
  }
  throw new Error("等待状态超时");
}
const get = selector => page.locator(selector);
const hide = item => item.waitFor({ state: "hidden" });
async function capture(name) {
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const text = await get("body").innerText();
  assert.ok(!text.includes(key) && !/\bsk-[A-Za-z0-9_-]{12,}|[?&]token=/.test(text));
  const png = await page.screenshot({
    path: join(out, name + ".png"), animations: "disabled", caret: "hide",
    mask: [get('input[type=password]:visible,[data-deepseek-key]:visible,[autocomplete=one-time-code]:visible')],
  });
  report.captures.push({ name, sha256: digest(png), ...page.viewportSize() });
}

function recordFailure(url, type, reason) {
  if (report.errors.length >= 20) return;
  const path = new URL(url).pathname;
  const resource = /^\/[A-Za-z0-9_/.@-]{1,130}$/.test(path) && !path.includes(key)
    ? path.replace(/[A-Fa-f0-9-]{32,}/g, "_") : "(已省略)";
  report.errors.push({ resource, type, reason });
}

async function setup() {
  site = online ? new URL(online) : await localSite();
  assert.ok(!online || (site.protocol === "https:" && site.hostname !== "api.deepseek.com"));
  assert.ok(!site.search && !site.hash && !site.username && !site.password && site.pathname.endsWith("/"));
  report.target = site.pathname;
  fixture = fork(new URL("./pages-browser-fixture.mjs", import.meta.url), [], {
    env: { ...env, GITHUB_ACTIONS: "true", DSB_FIXTURE_HASH: digest(key), DSB_TEST_SITE: site.origin },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const [{ pin, port }] = await Promise.race([
    once(fixture, "message", { signal: AbortSignal.timeout(15_000) }),
    once(fixture, "exit").then(() => { throw new Error("样本进程提前退出"); }),
  ]);
  assert.ok(Number.isInteger(port) && /^[\w+/=]{44}$/.test(pin));
  browser = await chromium.launch({
    env, args: [
      "--proxy-server=http://127.0.0.1:" + port, "--proxy-bypass-list=" + site.hostname,
      "--ignore-certificate-errors-spki-list=" + pin, "--disable-background-networking",
    ],
  });
  report.browser = browser.version();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 778 }, locale: "zh-CN", timezoneId: "UTC", serviceWorkers: "block",
  });
  context.setDefaultTimeout(20_000);
  await context.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    const isModel = url.origin === "https://api.deepseek.com";
    const headers = await req.allHeaders();
    if (url.href.includes(key) || req.postDataBuffer()?.includes(key) ||
      (!isModel && Object.values(headers).some(value => value.includes(key)))) {
      report.misplacedCredential = true;
      return route.abort();
    }
    if (isModel) return route.continue();
    if (url.origin !== site.origin) {
      report.unexpected++;
      return route.abort();
    }
    if (/(^|\/)api(\/|$)/.test(url.pathname) || !["HEAD", "GET"].includes(req.method())) {
      report.hostRequests++;
      recordFailure(req.url(), req.resourceType(), "调用了静态站的宿主接口");
      return route.abort();
    }
    if (!url.pathname.startsWith(site.pathname)) {
      recordFailure(req.url(), req.resourceType(), "超出站点子目录");
      return route.abort();
    }
    report.staticRequests++;
    return route.continue();
  });
  await context.routeWebSocket("**/*", socket => { report.socketRequests++; return socket.close(); });
  context.on("page", current => current.on("pageerror", () => report.pageErrors++));
  context.on("response", res => {
    if (new URL(res.url()).origin === site.origin && res.status() >= 400) {
      recordFailure(res.url(), res.request().resourceType(), res.status());
    }
  });
  context.on("requestfailed", req => {
    if (new URL(req.url()).origin !== site.origin || req.failure()?.errorText === "net::ERR_ABORTED") return;
    recordFailure(req.url(), req.resourceType(), "资源请求失败");
  });
  page = await context.newPage();
}

async function readState() {
  return page.evaluate(async secret => {
    const load = request => new Promise((resolve, reject) => {
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const stores = await indexedDB.databases();
    const names = stores.map(s => s.name);
    const name = "deepseek-bot.pages.v1";
    if (!names.includes(name)) throw new Error("纯网页数据库未就绪");
    const db = await load(indexedDB.open(name));
    const tx = db.transaction(["pages", "files"]);
    const [data, files] = await Promise.all([
      load(tx.objectStore("pages").get("current")), load(tx.objectStore("files").getAll()),
    ]);
    db.close();
    let extensions = "";
    if (names.includes("deepseek-bot.plugins.v1")) {
      const catalog = await load(indexedDB.open("deepseek-bot.plugins.v1"));
      extensions = await load(catalog.transaction("extensions").objectStore("extensions").get("catalog")) ?? "";
      catalog.close();
    }
    const bot = data.bots[0], thread = data.threads[bot.threadId];
    const saved = bot.tasks?.find(item => item.threadId === bot.threadId)?.modelSelection ?? bot.modelSelection;
    const transcript = thread.messages.map(({ id, role }) => [id, role]);
    return {
      active: bot.threadId, model: saved.model, channel: saved.instanceId, thinking: saved.effort, search: !!saved.webSearch,
      transcript, fileCount: files.length, hasNotes: extensions.includes("bot-notes"),
      ephemeral: JSON.stringify(sessionStorage).includes(secret),
      remembered: JSON.stringify(localStorage).includes(secret),
      leaked: [data, files, extensions, location.href, document.cookie].some(value => JSON.stringify(value).includes(secret)),
    };
  }, key);
}

async function checkAssets() {
  const assets = await page.evaluate(async () => {
    const href = rel => document.querySelector('link[rel="' + rel + '"]')?.href;
    const manifest = href("manifest");
    const metadata = await (await fetch(manifest)).json();
    const urls = [...new Set([
      href("icon"), href("apple-touch-icon"), manifest,
      ...metadata.icons.map(icon => new URL(icon.src, manifest).href),
      ...Array.from(document.querySelectorAll('link[rel="stylesheet"],script[type=module]'), tag => tag.href || tag.src),
    ])];
    const statuses = await Promise.all(urls.map(async url => {
      const result = await fetch(url);
      const mime = result.headers.get("content-type") ?? "";
      return result.ok && !mime.includes("text/html") && (await result.arrayBuffer()).byteLength > 0;
    }));
    return {
      count: urls.length, ok: statuses.every(Boolean), name: metadata.name,
      start: new URL(metadata.start_url, manifest).href, scope: new URL(metadata.scope, manifest).href,
      language: document.documentElement.lang,
    };
  });
  assert.ok(assets.ok && assets.count >= 6 && assets.name === "DeepSeek Bot");
  assert.equal(assets.start, site.href);
  assert.equal(assets.scope, site.href);
  assert.match(assets.language, /^zh/i);
  report.assetChecks = assets.count;
}

try {
  await setup();
  await done();
  stage = "从子路径打开原版欢迎页，核对启动地址、样式、清单与图标";
  const landing = await page.goto(site.href, { waitUntil: "domcontentloaded" });
  assert.ok(landing.ok());
  const input = get('[data-welcome="connect"] input[data-deepseek-key][type="password"]');
  await input.waitFor();
  assert.equal(await get("#pair-code").count(), 0);
  await checkAssets();
  await capture("welcome");
  await done();

  stage = "输入单一官方密钥，核对模型发现和当前标签页的凭据边界";
  await input.fill(key);
  await get("form[data-deepseek-connect] button[data-primary]").click();
  await get("[data-welcome]").waitFor({ state: "detached", timeout: 45_000 });
  const composer = get('[data-tour="composer"]:visible');
  const editor = composer.locator("textarea");
  const invite = get("[data-grok-move-popup]");
  await page.addLocatorHandler(invite, () => invite.locator("button:not([data-primary]):not([aria-label])").click());
  await editor.waitFor();
  await until(async () => (await counts()).models > 0);
  await until(async () => {
    const state = await readState();
    return state.model === "deepseek-flash" && state.channel === "deepseekOfficial" && state.ephemeral;
  });
  const original = await readState();
  assert.ok(!original.remembered && !original.leaked);
  await done();

  stage = "中文版余额、赠金明细和手动刷新";
  const balance = get('[data-tour="deepseek-balance"]:visible');
  await balance.filter({ hasText: /¥\d+\.1250/ }).waitFor();
  const initialBalance = await balance.innerText();
  await balance.click();
  await get('[data-menu-key="CNY"]').filter({ hasText: /赠金余额\s+0\.1250/ }).waitFor();
  const previous = (await counts()).balance;
  await get('[data-menu-key="balance-refresh"]').click();
  await until(async () => (await counts()).balance > previous && (await balance.innerText()) !== initialBalance);
  await capture("balance");
  await page.keyboard.press("Escape");
  await hide(get('[data-menu-key="balance-refresh"]'));
  await done();

  async function toggle(name, enabled) {
    const button = composer.locator("[data-deepseek-" + name + "]:visible");
    await button.waitFor();
    if (await button.getAttribute("aria-pressed") !== String(enabled)) await button.click();
    await until(async () => {
      const state = await readState();
      return name === "thinking" ? state.thinking === (enabled ? "high" : "none") : state.search === enabled;
    });
  }
  const stop = composer.locator('[data-composer-end="stop"]');
  const bubble = text => get('[role="log"] [data-look="bot-bubble"]').filter({ hasText: text }).last();
  async function send(text) {
    await editor.fill(text);
    await composer.locator("[data-composer-send]").click();
    await get('[role="log"] [data-chat-bubble]').filter({ hasText: text }).last().waitFor();
  }
  stage = "开启深度思考和搜索，等待实时思考内容";
  await toggle("thinking", true);
  await toggle("search", true);
  await send(sample.question);
  await page.getByRole("button", { name: "查看思考过程" }).click();
  await get("[data-live-reasoning]").filter({ hasText: sample.thought }).waitFor();
  await capture("thinking");
  await writeFile(join(home, "continue.reasoning"), "");
  await done();

  stage = "中文正文在完整回复和引用之前流式显示";
  await bubble(sample.first).waitFor();
  await stop.waitFor();
  assert.equal(await bubble(sample.last).count(), 0);
  await capture("stream");
  await writeFile(join(home, "continue.stream"), "");
  const citation = bubble(sample.first + sample.last).locator('a[href="' + sample.url + '"]');
  await citation.waitFor();
  assert.equal((await citation.innerText()).trim(), "1");
  await hide(stop);
  await capture("citation");
  await done();

  stage = "整页刷新后恢复同一原版会话、模型、引用及选项";
  const first = await readState();
  await page.reload({ waitUntil: "domcontentloaded" });
  await citation.waitFor();
  const restored = await readState();
  assert.equal(restored.active, first.active);
  assert.deepEqual(restored.transcript, first.transcript);
  assert.ok(restored.ephemeral && !restored.remembered && !restored.leaked);
  for (const field of ["thinking", "search"]) {
    await composer.locator('[data-deepseek-' + field + '][aria-pressed="true"]').waitFor();
  }
  await hide(get("[data-live-reasoning]"));
  await done();

  stage = "上传文本附件，以文件编号传给模型并清理临时远端文件";
  await toggle("search", false);
  await toggle("thinking", false);
  await composer.locator('input[type="file"][multiple]').setInputFiles({
    name: "spring.txt", mimeType: "text/plain", buffer: Buffer.from(sample.file),
  });
  await until(async () => (await readState()).fileCount > 0);
  await send(sample.attachment);
  await bubble(sample.file).waitFor();
  await hide(stop);
  await until(async () => (await counts()).delete === 1);
  await capture("attachment");
  await done();

  stage = "点击停止，中断尚未完成的模型请求";
  await send(sample.cancel);
  await bubble(sample.partial).waitFor();
  await stop.click();
  await until(async () => (await counts()).aborted === 1);
  await hide(stop);
  await done();

  stage = "原版应用页预览并安装会议记录员，确认后只生成草稿";
  const panel = get('[role="dialog"][data-tour="apps-panel"]');
  const extensions = panel.locator("[data-extension-directory]");
  async function openDirectory() {
    await get('[data-sidebar-root] [data-sidebar-nav="apps"]:visible').first().click();
    const filter = panel.locator('[data-apps-filter="extensions"]');
    if (await filter.getAttribute("aria-pressed") !== "true") await filter.click();
    await extensions.locator('[data-extension-action="import"]').waitFor();
  }
  await openDirectory();
  report.tools = await extensions.locator('[data-apps-section="extensions-builtin"] [data-extension-tile]').count();
  report.teams = await extensions.locator('[data-apps-section="extensions-teams"] [data-extension-tile]').count();
  assert.ok(report.tools >= 12 && report.teams >= 3);
  await capture("directory");
  await extensions.locator('[data-extension-tile="bot-notes"]').click();
  await extensions.locator('[data-extension-action="install"]').click();
  const preview = extensions.locator('[data-extension-preview="bot-notes"]');
  const confirm = extensions.locator("[data-extension-confirm]");
  await preview.waitFor();
  assert.equal((await readState()).hasNotes, false);
  await confirm.click();
  await extensions.locator('[data-extension-command="0"]').click();
  await preview.getByText(/请用简体中文整理以下会议记录/).waitFor();
  assert.ok((await readState()).hasNotes);
  await capture("plugin-preview");
  const beforeDraft = await readState();
  await confirm.click();
  await extensions.locator('[data-plugin-action="draft"]').click();
  await hide(panel);
  assert.match(await editor.inputValue(), /请用简体中文整理以下会议记录/);
  assert.deepEqual((await readState()).transcript, beforeDraft.transcript);
  await editor.fill("");
  await done();

  stage = "刷新后保留扩展和会话附件，核对密钥未进入长期存储";
  await page.reload({ waitUntil: "domcontentloaded" });
  await bubble(sample.file).waitFor();
  await openDirectory();
  await extensions.locator('[data-apps-section="extensions-installed"] [data-extension-tile="bot-notes"]').waitFor();
  const reloaded = await readState();
  assert.equal(reloaded.active, first.active);
  assert.ok(reloaded.hasNotes && reloaded.fileCount > 0 && reloaded.ephemeral && !reloaded.remembered && !reloaded.leaked);
  await page.keyboard.press("Escape");
  await hide(panel);
  await done();

  stage = "工作模式引导到原版设备页，配对码及服务地址默认留空";
  await composer.locator("[data-work-selector]:visible").click();
  const form = get("[data-pages-pair-form]");
  await form.waitFor();
  for (const field of ["server", "code"]) assert.equal(await form.locator("[data-pages-" + field + "]").inputValue(), "");
  assert.equal(await form.locator("[data-pages-remember]").getAttribute("aria-checked"), "false");
  assert.ok(await form.locator("[data-pages-join]").isDisabled());
  await capture("pairing");
  await done();
  if (!online) {
    stage = "在原设置中预览、取消、导入、去重、撤销和还原旧版归档";
    await (await import("../shared/chat-transfer/browser.mjs")).verifyLegacyImport({ page, capture });
    await done();
  }

  stage = "在设置主动记住渠道凭据，撤回后清除长期副本";
  await get('[data-settings-page="ai"]:visible').first().click();
  const remember = get("[data-page-credentials]:enabled");
  await remember.waitFor();
  assert.equal(await remember.getAttribute("aria-checked"), "false");
  await remember.click();
  await get('[data-page-credentials][aria-checked="true"]:enabled').waitFor();
  const optedIn = await readState();
  assert.ok(optedIn.remembered && !optedIn.ephemeral && !optedIn.leaked);
  await remember.click();
  await get('[data-page-credentials][aria-checked="false"]:enabled').waitFor();
  const revoked = await readState();
  assert.ok(!revoked.remembered && revoked.ephemeral && !revoked.leaked);
  await page.keyboard.press("Escape");
  await hide(remember);
  await done();

  stage = "在 390 × 844 窄屏刷新，旧回复与输入框可操作且页面不横向溢出";
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await editor.waitFor();
  await bubble(sample.file).waitFor();
  await editor.fill("下一项活动是什么？");
  await composer.locator("[data-composer-send]:enabled").waitFor();
  report.phoneWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(report.phoneWidth <= 391);
  await capture("phone");
  await editor.fill("");
  await done();

  stage = "关闭标签页后凭据失效，新标签页仍保留聊天和插件记录";
  const context = page.context();
  await page.close();
  const balanceCalls = (await counts()).balance;
  page = await context.newPage();
  await page.goto(site.href, { waitUntil: "domcontentloaded" });
  await get('[data-welcome="connect"], [data-tour="composer"]').first().waitFor();
  const fresh = await readState();
  assert.ok(!fresh.ephemeral && !fresh.remembered && !fresh.leaked && fresh.hasNotes && fresh.fileCount > 0);
  assert.equal(fresh.active, first.active);
  assert.deepEqual(fresh.transcript, reloaded.transcript);
  assert.equal((await counts()).balance, balanceCalls);
  await done();

  stage = "核对静态资源、浏览器异常、跨域请求和隔离范围";
  const events = await counts();
  assert.ok(events.models >= 1 && events.balance >= 2);
  for (const name of ["ready", "search", "upload", "document", "delete", "pending", "aborted"]) assert.equal(events[name], 1);
  assert.ok(!Object.keys(events).some(name => /^(bad|unexpected)/.test(name)));
  assert.ok(report.staticRequests > 0 && !report.misplacedCredential);
  assert.deepEqual(report.errors, []);
  assert.equal(report.hostRequests + report.pageErrors + report.socketRequests + report.unexpected, 0);
  await done();
  report.passed = true;
} catch (error) {
  // 错误消息、请求头和浏览器日志都可能包含输入内容，仅输出固定阶段和代码行。
  report.failure = { stage, line: Number(error?.stack?.match(/pages-browser\.mjs:(\d+):/)?.[1]) || null, timeout: error?.name === "TimeoutError" };
  if (page && !page.isClosed()) await capture("failure").catch(() => { report.noFailureCapture = true; });
  console.error("纯网页验收在“" + stage + "”时失败，请查看脱敏报告。");
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (fixture && fixture.exitCode === null && !fixture.signalCode) fixture.kill();
  if (staticServer) {
    staticServer.closeAllConnections();
    staticServer.close();
  }
  report.events = await counts();
  await save();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
