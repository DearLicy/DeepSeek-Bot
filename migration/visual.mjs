import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
const origin = "http://127.0.0.1:18797";
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, USER: "fixture", TZ: "UTC", LANG: "C.UTF-8" };
const extra = await prepareFixture({ home });
await mkdir(out, { recursive: true });

let browser, phase = "boot";
const server = spawn(process.execPath, ["--experimental-strip-types", "server/index.ts"], {
  detached: true, stdio: ["ignore", "ignore", "pipe"],
  env: {
    ...env, ...extra, ...noHostContainerEnv(home), OMB_PORT: "18797", OMB_WEBHOOK_PORT: "18796", OMB_STATIC_DIR: resolve("dist"),
    OMB_DATA_DIR: home + "/data", OMB_BROWSER_CONNECTION: home + "/browser.json",
    OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0", DO_NOT_TRACK: "1",
  },
});
server.stderr.on("data", (data) => {
  const code = data.toString().match(/\b(?:ERR_[A-Z_]+|EADDRINUSE|ENOENT|EACCES|SyntaxError|TypeError)\b/);
  if (code) report.lastServerDiagnostic = code[0];
});
function stop(signal) {
  if (!server.pid) return;
  try { process.kill(-server.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stop("SIGKILL"); process.exit(1); });

const clean = (s) => String(s)
  .replace(/(?:https?:\/\/|\/(?:home|tmp|Users)\/)[^<"'\s]+/gi, "[location]")
  .replace(/[\w.+-]+@[\w.-]+\.\w+|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|[\w-]{36,}/gi, "[redacted]")
  .replace(/\b[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}\b/g,"[code]");
async function api(path, body, method = body === undefined ? "GET" : "POST") {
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

async function run(width, height, skin) {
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
    const selectors = ['input[type="password"]', '[autocomplete="one-time-code"]', 'time',
      '[data-chathead-avatar]', '[data-avatar]', '[data-mascot]', '[data-bot-avatar]', '[data-clock]'];
    const mask = selectors.map((s) => page.locator(s+":visible"));
    const png=await page.screenshot({path:join(dir,name+".png"),animations:"disabled",caret:"hide",mask,maskColor:"#979da7"});
    const layout = await page.evaluate(() => ({
      width:document.documentElement.clientWidth,
      scroll:document.documentElement.scrollWidth,
      focus:document.activeElement?.tagName,
      dialogs:document.querySelectorAll('[role=dialog]').length,
    }));
    report.screens.push({id,name,...layout});
    assert.ok(layout.scroll<=layout.width+1,"Horizontal document overflow");
    console.log(phase);
    return png;
  };
  try {
    phase=id+"/pair";
    await page.goto(origin+"/",{waitUntil:"domcontentloaded"});
    await page.locator("#pair-code").waitFor();
    await capture("pair");
    const {code} = await api("/api/auth/pairing",{label:"Visual fixture"});
    await page.locator("#pair-code").fill(code);
    await page.locator("#pair-label").fill("Visual fixture");
    const connected=page.waitForResponse((res) => new URL(res.url()).pathname==="/api/auth/pair" && res.request().method()==="POST");
    await page.locator("form button[type=submit]").click();
    assert.ok((await connected).ok());
    await page.locator("#pair-code").waitFor({state:"detached"});
    const main = page.locator('[data-sidebar-root], [data-sidebar-bot-row], [role="dialog"], [data-look="chat"], button[aria-label="打开机器人列表"]').first();
    await main.waitFor({state:"attached"});
    await page.clock.setFixedTime(new Date(fixed));
    await capture("first-run");
    for(let i=0;i<3;i++){
      const entry=mobile ? page.getByRole("button",{name:"打开机器人列表",exact:true}).first() : page.locator("[data-sidebar-bot-row]:visible").first();
      if(await entry.click({trial:true,timeout:1000}).then(()=>true,()=>false))break;
      await page.keyboard.press("Escape");
    }
    await page.waitForTimeout(600);
    const dismiss = page.locator("[data-grok-move-popup]").getByRole("button",{name:/暂时不用|暂不|以后再说|稍后|下次再说|Not now/}).first();
    if (await dismiss.isVisible()) await dismiss.click();
    await capture("home");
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
    await capture("failure").catch(()=>{});
  } finally { await page.close(); }
}
try {
  for(let i=0; i<60; i++){
    assert.equal(server.exitCode,null);
    if(await api("/api/health").catch(()=>false)) break;
    await delay(1000);
  }
  assert.equal((await api("/api/edition")).edition,"oss");
  phase="seed native store";
  try { await seed({api,origin,home}); }
  catch(e) { report.failures.push({after:phase,detail:clean(e.message).slice(0,320)}); }
  browser=await chromium.launch({env});
  report.browser=browser.version();
  for(const [width,height] of sizes) {
    await run(width,height,"daylight");
    if (!report.failures.length) await run(width,height,"midnight");
    if (width===390 && report.failures.length) break;
  }
} catch(e) {
  report.failures.push({after:phase,detail:clean(e.message).slice(0,320),line:clean(e.stack?.split("\n").filter(s=>s.includes(".mjs:")).slice(0,2).map(s=>s.slice(-25)).join(" "))});
} finally {
  stop("SIGTERM");
  await browser?.close();
  for (let i=0;i<30 && server.exitCode===null && !server.signalCode;i++) await delay(100);
  stop("SIGKILL");
  await writeFile(join(out,"report.json"), JSON.stringify(report,null,2)+"\n");
  await rm(home,{recursive:true,force:true});
}
if(report.failures.length) {
  console.error(JSON.stringify(report.failures));
  process.exitCode=1;
}
