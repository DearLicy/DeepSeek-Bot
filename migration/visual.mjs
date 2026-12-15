import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { pathToFileURL } from "node:url";

const { noHostContainerEnv } = await import(pathToFileURL(resolve("server/testing/container-env.ts")).href);
import { prepareFixture, seed, transcript } from "./pair-seed.mjs";
import { scenes } from "./pair-scenes.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const out = resolve(process.argv[2]);
const fixed = "2026-12-15T11:30:00.000Z";
const sizes = [[1280,778], [390,844], [1440,900]];
const report = { fixed, screens: [], failures: [] };
const home = await mkdtemp(join(process.env.RUNNER_TEMP, "compare-"));
const firstShots = new Map();
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, USER: "fixture", TZ: "UTC", LANG: "C.UTF-8" };
await mkdir(out, { recursive: true });

let browser, server, phase = "boot";
function stop(signal) {
  if (!server?.pid) return;
  try { process.kill(-server.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
}
async function isolate(fresh, exercise) {
  const port = fresh ? 18897 : 18797;
  const origin = "http://127.0.0.1:" + port;
  const profile = join(home, fresh ? "fresh" : "configured");
  const data = join(profile, "data");
  await mkdir(data, { recursive: true });
  // A usable engine skips WelcomeFlow's connect screen. Keep its real, unconfigured
  // first launch apart from the verification drivers used for the rest of the run.
  if (fresh) await writeFile(join(data, "config.json"), JSON.stringify({ language: "zh" }), { flag: "wx" });
  const extra = fresh ? { PATH: dirname(process.execPath) } : await prepareFixture({ home: profile });
  server = spawn(process.execPath, ["--experimental-strip-types", "server/index.ts"], {
    detached: true, stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...env, HOME: profile, TMPDIR: profile, ...extra, ...noHostContainerEnv(profile),
      OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port - 1), OMB_STATIC_DIR: resolve("dist"),
      OMB_DATA_DIR: data, OMB_BROWSER_CONNECTION: join(profile, "browser.json"),
      OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0", DO_NOT_TRACK: "1",
      OMB_TEST_SEALED_PATH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1", OMB_DISABLE_MODEL_MANIFEST_FETCH: "1",
    },
  });
  server.stderr.on("data", (data) => {
    const code = data.toString().match(/\b(?:ERR_[A-Z_]+|EADDRINUSE|ENOENT|EACCES|SyntaxError|TypeError)\b/);
    if (code) report.lastServerDiagnostic = code[0];
  });
  const api = (path, body, method) => request(origin, path, body, method);
  try {
    for (let i=0; i<60; i++) {
      assert.equal(server.exitCode, null);
      if (await api("/api/health").catch(() => false)) break;
      await delay(1000);
    }
    assert.equal((await api("/api/edition")).edition, "oss");
    await exercise({ api, origin, home: profile });
  } finally {
    stop("SIGTERM");
    for (let i=0; i<30 && server.exitCode === null && !server.signalCode; i++) await delay(100);
    stop("SIGKILL");
    server = undefined;
  }
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stop("SIGKILL"); process.exit(1); });

const clean = (s) => String(s)
  .replace(/(?:https?:\/\/|\/(?:home|tmp|Users)\/)[^<"'\s]+/gi, "[location]")
  .replace(/[\w.+-]+@[\w.-]+\.\w+|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|[\w-]{36,}/gi, "[redacted]")
  .replace(/\b[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}\b/g,"[code]");
async function request(origin, path, body, method = body === undefined ? "GET" : "POST") {
  assert.ok(path.startsWith("/api/"));
  const result = await fetch(origin + path, {
    method, signal: AbortSignal.timeout(12000),
    headers: { "content-type": "application/json", "x-openmausbot-cli": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!result.ok) {
    const code=(await result.json().catch(()=>({}))).code;
    const reason=typeof code==="string" && /^[a-z_]{1,36}$/i.test(code) ? " "+code : "";
    throw new Error(method+" "+path.split("/").slice(0,3).join("/")+" "+result.status+reason);
  }
  return result.json();
}

async function foregroundMasks(page) {
  // Playwright's :visible includes elements behind a dialog. Mask their boxes
  // only when they participate in hit testing on the actual foreground surface.
  const dynamic = page.locator('time, [data-chathead-avatar], [data-avatar], [data-mascot], [data-bot-avatar], [data-clock]');
  const indices = await dynamic.evaluateAll((nodes) => {
    const foreground = [...document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"], [role="dialog"][data-look="settings"]')]
      .filter((node) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true })).at(-1);
    return nodes.flatMap((node, index) => {
      if (foreground && !foreground.contains(node)) return [];
      if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return [];
      const { left, top, width, height } = node.getBoundingClientRect();
      if (!width || !height) return [];
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return hit && (node.contains(hit) || hit.contains(node)) ? [index] : [];
    });
  });
  return [
    page.locator('input[type="password"]:visible, [autocomplete="one-time-code"]:visible'),
    ...indices.map((index) => dynamic.nth(index)),
  ];
}

async function run({ origin, api }, mode, width, height, skin) {
  const mobile = width === 390;
  const id = width + "x" + height + "-" + skin;
  const dir = join(out,id);
  await mkdir(dir, {recursive:true});
  const page = await browser.newPage({
    locale:"zh-CN", timezoneId:"UTC", viewport:{ width, height }, serviceWorkers: "block",
    isMobile:mobile, hasTouch:mobile, colorScheme: skin === "midnight" ? "dark" : "light",
  });
  page.setDefaultTimeout(12000);
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort("blockedbyclient"));
  await page.routeWebSocket((url) => url.host !== new URL(origin).host, (socket) => socket.close());
  await page.addInitScript((choice) => {
    localStorage.removeItem("omb-language");
    localStorage.setItem("omb-advanced-mode","0");
    localStorage.setItem("omb-skin",choice);
  }, skin);
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  const capture = async (name) => {
    phase = id + "/" + name;
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.skin),skin);
    const dom = await page.evaluate(() => {
      const root = document.body.cloneNode(true);
      root.querySelectorAll("script,style,iframe,object,embed,template,textarea").forEach((n) => n.remove());
      for (const el of [root,...root.querySelectorAll("*")]) {
        for (const {name} of [...el.attributes]) {
          if (name.startsWith("data-")) el.setAttribute(name,"");
          else if (!/^(class|role|type|aria-(label|expanded|current|selected|hidden|disabled))$/.test(name)) el.removeAttribute(name);
        }
      }
      return root.outerHTML;
    });
    await writeFile(join(dir,name + ".html"),clean(dom));
    const mask = await foregroundMasks(page);
    const png=await page.screenshot({path:join(dir,name+".png"),animations:"disabled",caret:"hide",mask,maskColor:"#979da7"});
    const layout = await page.evaluate(() => ({
      width:document.documentElement.clientWidth,
      scroll:document.documentElement.scrollWidth,
      focus:document.activeElement?.tagName,
      dialogs:document.querySelectorAll('[role=dialog]').length,
    }));
    report.screens.push({id,name,...layout, dynamicMasks: mask.length - 1});
    assert.ok(layout.scroll<=layout.width+1,"Horizontal document overflow");
    console.log(phase);
    return png;
  };
  try {
    phase=id+"/"+mode+"-pair";
    await page.goto(origin+"/",{waitUntil:"domcontentloaded"});
    await page.locator("#pair-code").waitFor();
    if (mode === "first-run") await capture("pair");
    const {code} = await api("/api/auth/pairing",{label:"验收浏览器"});
    await page.locator("#pair-code").fill(code);
    await page.locator("#pair-label").fill("验收浏览器");
    const connected=page.waitForResponse((res) => new URL(res.url()).pathname==="/api/auth/pair" && res.request().method()==="POST");
    await page.locator("form button[type=submit]").click();
    assert.ok((await connected).ok());
    await page.locator("#pair-code").waitFor({state:"detached"});
    const main = page.locator('[data-sidebar-root], [data-sidebar-bot-row], [role="dialog"], [data-look="chat"], button[aria-label="打开机器人列表"]').first();
    await main.waitFor({state:"attached"});
    await page.clock.setFixedTime(new Date(fixed));
    phase=id+"/"+mode;
    assert.equal(await page.evaluate(async () => (await fetch("/api/bots?messages=0")).status), 200);
    if (mode === "first-run") {
      const welcome = page.locator('[data-welcome="connect"][role="dialog"]');
      await welcome.locator("[data-welcome-later]").waitFor();
      await welcome.locator("#welcome-title").waitFor();
      firstShots.set(id, await capture("first-run"));
      assert.ok(await welcome.isVisible(), "首次连接界面提前消失");
      assert.deepEqual(errors, []);
      return;
    }
    for(let i=0;i<3;i++){
      const entry=mobile ? page.getByRole("button",{name:"打开机器人列表",exact:true}).first() : page.locator("[data-sidebar-bot-row]:visible").first();
      if(await entry.click({trial:true,timeout:1000}).then(()=>true,()=>false))break;
      await page.keyboard.press("Escape");
    }
    await page.waitForTimeout(600);
    const dismiss = page.locator("[data-grok-move-popup]").getByRole("button",{name:/暂时不用|暂不|以后再说|稍后|下次再说|Not now/}).first();
    if (await dismiss.isVisible()) await dismiss.click();
    if (mode === "home") {
      await page.locator("[data-welcome]").waitFor({ state: "hidden" });
      await page.locator('main[data-look="chat"] [data-chathead-identity]').waitFor();
      await page.locator('[data-tour="composer"] textarea').first().waitFor();
      await page.locator('[role="log"] [data-chat-bubble], [data-chat-welcome-head]').first().waitFor();
      assert.equal(await page.locator('[data-ask-card="approval"]:visible, [role="dialog"]:visible').count(), 0);
      const idle = await capture("home");
      const first = firstShots.get(id);
      assert.ok(first && !first.equals(idle), "首次连接和空闲主页截图重复或缺失");
      assert.deepEqual(errors, []);
      return;
    }
    const args={ page, origin, capture, api, mobile };
    for (const action of [scenes,transcript]) {
      phase=id+"/"+action.name;
      try { await action(args); }
      catch (e) {
        report.failures.push({after:phase,scenario:action.name,detail:clean(e.message).slice(0,350)});
        await capture("failure-"+action.name).catch(()=>{});
        await page.reload({waitUntil:"domcontentloaded"});
        await page.waitForTimeout(850);
      }
    }
    assert.deepEqual(errors,[]);
  } catch(e) {
    report.failures.push({after:phase,detail:clean(e.message).slice(0,300)});
    await capture("failure-"+mode).catch(()=>{});
  } finally { await page.close(); }
}
async function matrix(fixture, mode) {
  for (const [width, height] of sizes) {
    await run(fixture, mode, width, height, "daylight");
    await run(fixture, mode, width, height, "midnight");
  }
}
try {
  browser = await chromium.launch({ env });
  report.browser = browser.version();
  phase = "新安装启动";
  await isolate(true, (fixture) => matrix(fixture, "first-run"));
  phase = "已配置引擎启动";
  await isolate(false, async (fixture) => {
    await matrix(fixture, "home");
    phase = "seed native store";
    try { await seed(fixture); }
    catch(e) { report.failures.push({after:phase,detail:clean(e.message).slice(0,320)}); }
    await matrix(fixture, "interactive");
  });
} catch(e) {
  report.failures.push({after:phase,detail:clean(e.message).slice(0,320),line:clean(e.stack?.split("\n").filter(s=>s.includes(".mjs:")).slice(0,2).map(s=>s.slice(-25)).join(" "))});
} finally {
  await browser?.close();
  await writeFile(join(out,"report.json"), JSON.stringify(report,null,2)+"\n");
  await rm(home,{recursive:true,force:true});
}
if(report.failures.length) {
  console.error(JSON.stringify(report.failures));
  process.exitCode=1;
}
