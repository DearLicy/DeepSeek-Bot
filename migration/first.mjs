// Run from the OSS checkout after pnpm build, on an isolated Linux Actions runner.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { pathToFileURL } from "node:url";

const { noHostContainerEnv } = await import(pathToFileURL(resolve("server/testing/container-env.ts")).href);

assert.equal(process.env.GITHUB_ACTIONS, "true", "Run this check in GitHub Actions");
await mkdir("evidence", { recursive: true });
const home = await mkdtemp(resolve(process.env.RUNNER_TEMP, "original-"));
const origin = "http://127.0.0.1:18797";
const report = { viewport: { width: 1280, height: 778 }, checks: [], errors: [], responses: {}, apiSuccesses: 0 };
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, USER: "fixture", TZ: "UTC", LANG: "C.UTF-8" };
const server = spawn(process.execPath, ["--experimental-strip-types", "server/index.ts"], {
  detached: true, stdio: ["ignore", "ignore", "pipe"],
  env: {
    ...env, ...noHostContainerEnv(home), OMB_PORT: "18797", OMB_WEBHOOK_PORT: "18796", OMB_STATIC_DIR: resolve("dist"),
    OMB_DATA_DIR: home + "/data", OMB_BROWSER_CONNECTION: home + "/browser.json",
    OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0", DO_NOT_TRACK: "1",
  },
});
let browser, page, serverError, stage = "server startup";
server.on("error", (error) => { serverError = error.code; });
server.stderr.on("data", (data) => {
  const code = data.toString().match(/\b(?:ERR_[A-Z_]+|EADDRINUSE|ENOENT|EACCES|SyntaxError|TypeError)\b/);
  if (code) report.lastServerDiagnostic = code[0];
});
function stop(signal) {
  if (!server.pid) return;
  try { process.kill(-server.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { stop("SIGKILL"); process.exit(1); });
}

async function capture(name) {
  await page.waitForFunction(() => document.fonts.status === "loaded", null, { timeout: 10000 });
  await page.screenshot({
    path: "evidence/" + name + ".png", animations: "disabled", caret: "hide",
    mask: [page.locator('input[type="password"]:visible, [autocomplete="one-time-code"]:visible')],
  });
  // Export inert DOM, never request headers, storage, input values, URL parameters or server logs.
  const dom = await page.evaluate(() => {
    const tree = document.body.cloneNode(true);
    tree.querySelectorAll("script,style,iframe,object,embed,template,textarea").forEach((node) => node.remove());
    for (const node of [tree, ...tree.querySelectorAll("*")]) {
      for (const { name } of [...node.attributes]) {
        if (!/^(class|role|type|aria-(label|expanded|current|selected|hidden|disabled)|data-look|data-sidebar-[\w-]+)$/.test(name)) {
          node.removeAttribute(name);
        } else if (name.startsWith("data-sidebar-")) node.setAttribute(name, "");
      }
    }
    return tree.outerHTML;
  });
  await writeFile("evidence/" + name + ".html", dom
    .replace(/(?:https?:\/\/|\/(?:home|tmp|Users)\/)[^<"'\s]+/gi, "[location]")
    .replace(/\b[\w.+-]+@[\w.-]+\.\w+\b|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|[\w-]{36,}/gi, "[redacted]"));
}

try {
  let health;
  for (let i = 0; i < 60 && !health; i++) {
    assert.ok(!serverError && server.exitCode === null && !server.signalCode, "Server exited before health check");
    const res = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (res?.ok) health = await res.json();
    else await delay(1000);
  }
  const { version } = JSON.parse(await readFile("package.json", "utf8"));
  assert.equal(version, "0.1.206");
  assert.ok(health && typeof health === "object" && (health.version == null || health.version === version), "Unexpected health response");
  report.checks.push("/api/health");
  stage = "OSS edition";
  const edition = await fetch(origin + "/api/edition", { signal: AbortSignal.timeout(10000) });
  assert.ok(edition.ok && (await edition.json()).edition === "oss", "Expected the OSS server");
  report.checks.push("/api/edition=oss");

  stage = "launch Chromium";
  browser = await chromium.launch({ env });
  report.chromium = browser.version();
  page = await browser.newPage({
    viewport: report.viewport, locale: "en-US", timezoneId: "UTC", serviceWorkers: "block",
  });
  page.setDefaultTimeout(20000);
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort("blockedbyclient"));
  await page.routeWebSocket((url) => url.host !== new URL(origin).host, (socket) => socket.close());
  page.on("pageerror", (err) => report.errors.push(err.name));
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/api/") && response.ok()) report.apiSuccesses++;
    if (/^\/api\/(config|bots|session|snapshot|edition)$/.test(pathname)) report.responses[pathname] = response.status();
    if (response.status() >= 500) report.errors.push({ status: response.status(), endpoint: pathname.split("/").slice(0, 3).join("/") });
  });
  stage = "native first run";
  const documentResponse = await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
  assert.ok(documentResponse?.ok() && documentResponse.url() === origin + "/", "Missing native root");
  await page.locator("#root button:visible, #root input:visible, [data-sidebar-root]:visible").first().waitFor();
  stage = "initial browser pairing";
  await page.locator("#pair-code").waitFor();
  await capture("pair");
  const pairing = await fetch(origin + "/api/auth/pairing", {
    method: "POST", headers: { "content-type": "application/json", "x-openmausbot-cli": "1" },
    body: JSON.stringify({ label: "Chromium fixture" }), signal: AbortSignal.timeout(8000),
  });
  assert.equal(pairing.status, 200, "The isolated server did not issue a code");
  const { code } = await pairing.json();
  assert.ok(code);
  await page.locator("#pair-code").fill(code);
  await page.locator("#pair-label").fill("Chromium fixture");
  const connected = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/auth/pair" && res.request().method() === "POST");
  await page.locator("form button[type=submit]").click();
  assert.ok((await connected).ok(), "One-time pairing failed");
  await page.locator("#pair-code").waitFor({state: "detached"});
  await page.waitForFunction(() => !document.querySelector("#pair-code") && !!document.querySelector("[data-sidebar-root], [data-sidebar-bot-row], [role=dialog]"));
  assert.equal(await page.evaluate(async () => (await fetch("/api/bots")).status), 200);
  report.checks.push("native one-time pairing", "authenticated /api/bots");
  stage = "native first run";
  await capture("first-run");
  report.checks.push("first-run");

  report.language = await page.evaluate(() => document.documentElement.lang);
  assert.equal(report.language, "zh-CN");
  assert.ok((await page.title()).includes("DeepSeek Bot"));
  report.checks.push("英文系统下启动简体中文");
  stage = "dismiss onboarding and focus sidebar";
  // Some layouts display only pinned tiles and the New button before a regular bot exists.
  const row = page.locator("[data-sidebar-root] [data-sidebar-bot-row]:visible").first();
  const add = page.locator("[data-sidebar-root] [data-sidebar-top-buttons] div.contents > button[title]:visible").first();
  const control = row.or(add).first();
  for (let i = 0; i < 3; i++) {
    if (await control.click({ trial: true, timeout: 1800 }).then(() => true, () => false)) break;
    await page.keyboard.press("Escape");
  }
  await control.waitFor();
  const hasRow = await row.isVisible();
  const target = hasRow ? row : add;
  await target.focus();
  assert.ok(await target.evaluate((node) => document.activeElement === node), "Sidebar focus did not move");
  await capture("home");
  report.checks.push("sidebar focus");
  stage = hasRow ? "native bot menu" : "native new menu";
  const menu = page.getByRole("menu").filter({ has: page.getByRole("menuitem") }).first();
  assert.ok(!(await menu.isVisible()), "Menu already open");
  if (hasRow) {
    await row.press("Enter");
    await row.click({ button: "right" });
  } else await add.press("Enter");
  await menu.waitFor();
  await menu.getByRole("menuitem").first().waitFor();
  await capture(hasRow ? "bot-menu" : "new-menu");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await target.waitFor();
  report.checks.push(stage + " opened and dismissed");
  stage = "默认动画角色与跟随";
  const avatar = row.locator("[data-companion]").first();
  const head = avatar.locator("[data-companion-head]");
  await avatar.waitFor();
  assert.equal(await avatar.locator("[data-companion-hand]").count(), 2);
  await avatar.hover();
  await page.waitForFunction(() => document.querySelector("[data-sidebar-bot-row] [data-companion-head]")?.hasAttribute("transform"));
  const pose = await head.getAttribute("transform");
  const bounds = await avatar.boundingBox();
  await page.mouse.move(bounds.x + bounds.width * .9, bounds.y + bounds.height * .2, { steps: 6 });
  await page.waitForFunction(before => document.querySelector("[data-sidebar-bot-row] [data-companion-head]")?.getAttribute("transform") !== before, pose);
  report.checks.push(stage);
  stage = "极光渐变读取与刷新";
  const id = await row.getAttribute("data-sidebar-bot-row");
  assert.ok(id);
  assert.ok(await page.evaluate(async bot => {
    const res = await fetch("/api/bots/" + encodeURIComponent(bot), {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ mascotBodyColor: "gradient-aurora" }),
    });
    return res.ok && (await res.json()).bot?.mascotBodyColor === "gradient-aurora";
  }, id));
  await page.reload({ waitUntil: "domcontentloaded" });
  await row.locator('svg stop[stop-color="#61f5c7"]').first().waitFor({ state: "attached" });
  assert.equal(await row.locator('svg stop[stop-color="#7135da"]').count(), 1);
  await capture("gradient");
  report.checks.push(stage);
  stage = "final assertions";
  assert.ok(report.apiSuccesses > 0, "Native app made no successful API request");
  assert.equal(report.errors.length, 0, "Unexpected page errors or 5xx responses");
  assert.ok(!serverError && server.exitCode === null && !server.signalCode, "Server stopped");
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = { stage, type: error.name, serverError, exitCode: server.exitCode };
  if (page && !page.isClosed()) await capture("failure").catch(() => { report.captureFailed = true; });
  console.error("P0 failed during " + stage + ". Inspect evidence/first.json and the last rendered DOM.");
  process.exitCode = 1;
} finally {
  stop("SIGTERM");
  try { await browser?.close(); } finally {
    for (let i = 0; i < 30 && server.exitCode === null && !server.signalCode; i++) await delay(100);
    stop("SIGKILL");
    await writeFile("evidence/first.json", JSON.stringify(report, null, 2) + "\n");
    await rm(home, { recursive: true, force: true });
  }
}
