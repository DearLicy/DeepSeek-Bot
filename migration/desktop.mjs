import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright";
import { noHostContainerEnv } from "../server/testing/container-env.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const home = await mkdtemp(join(process.env.RUNNER_TEMP, "desktop-"));
const origin = "http://127.0.0.1:18794";
const report = { checks: [] };
const env = {
  HOME: home, TMPDIR: home, PATH: process.env.PATH, DISPLAY: process.env.DISPLAY,
  XAUTHORITY: process.env.XAUTHORITY, XDG_CONFIG_HOME: join(home,"config"), XDG_CACHE_HOME: join(home,"cache"),
  OMB_PORT: "18794", OMB_WEBHOOK_PORT: "18793", OMB_STATIC_DIR: resolve("dist"),
  OMB_BROWSER_CONNECTION: join(home,"connection.json"), OMB_DATA_DIR: join(home,"data"),
  ELECTRON_START_URL: origin, OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0", OMB_OFF_THE_GRID: "1",
  OMB_DISABLE_ANNOUNCEMENTS: "1", OMB_DISABLE_MODEL_MANIFEST_FETCH: "1",
  DO_NOT_TRACK: "1", LANG: "en_US.UTF-8", TZ: "UTC", ...noHostContainerEnv(home),
};
await mkdir("evidence", {recursive:true});
const server = spawn(process.execPath, ["--experimental-strip-types", "server/index.ts"], {
  env, detached:true, stdio:"ignore",
});
let app, page, phase="server";
const stop = (signal) => {
  try { process.kill(-server.pid,signal); } catch(e) { if (e.code!=="ESRCH") throw e; }
};
try {
  const ready=await (async()=>{
    for(let i=0;i<60;i++) {
      assert.equal(server.exitCode,null);
      const response=await fetch(origin+"/api/health",{signal:AbortSignal.timeout(1500)}).catch(()=>null);
      if(response?.ok) return true;
      await delay(1000);
    }
    return false;
  })();
  assert.ok(ready);
  report.checks.push("real OSS service");
  phase="electron/boot.mjs";
  app=await _electron.launch({
    executablePath:createRequire(import.meta.url)("electron"),
    args:["--no-sandbox","--disable-dev-shm-usage","--disable-gpu","."],env,timeout:35000,
  });
  const identity=await app.evaluate(({app})=>({
    name:app.getName(),electron:process.versions.electron,appPath:app.getAppPath(),
    profile:app.getPath("userData"),session:app.getPath("sessionData"),
    telemetry:process.env.OMB_TELEMETRY,checkin:process.env.OMB_DAILY_CHECKIN,
  }));
  assert.equal(identity.name,"DeepSeek Bot");
  assert.equal(identity.appPath,process.cwd());
  assert.equal(identity.profile,join(home,"config","deepseek-bot"));
  assert.equal(identity.profile,identity.session);
  assert.equal(identity.telemetry,"0");
  assert.equal(identity.checkin,"0");
  report.version=identity.electron;
  report.checks.push("desktop name, isolated profile and telemetry defaults");
  phase="preload bridge";
  for(let i=0;i<100 && !page;i++){
    page=app.windows().find(win=>win.url().startsWith(origin+"/"));
    if(!page)await delay(250);
  }
  assert.ok(page);
  page.setDefaultTimeout(18000);
  await page.waitForFunction(()=>typeof window.ogb?.getCapabilities==="function");
  assert.equal(await page.evaluate(()=>typeof window.require),"undefined");
  report.checks.push("original preload and isolated renderer");
  phase="desktop pairing";
  await page.locator("#pair-code, [data-sidebar-root], [role=dialog]").first().waitFor({state:"attached"});
  if(await page.locator("#pair-code").isVisible()) {
    const minted=await fetch(origin+"/api/auth/pairing",{
      method:"POST",headers:{"content-type":"application/json","x-openmausbot-cli":"1"},
      body:JSON.stringify({label:"Electron fixture"}),
    });
    assert.ok(minted.ok);
    await page.locator("#pair-code").fill((await minted.json()).code);
    await page.locator("form button[type=submit]").click();
    await page.locator("#pair-code").waitFor({state:"detached"});
  }
  const row=page.locator("[data-sidebar-bot-row]:visible").first();
  await row.waitFor();
  for(let i=0;i<3;i++) {
    if(await row.click({trial:true,timeout:1200}).then(()=>true,()=>false))break;
    await page.keyboard.press("Escape");
  }
  await row.click();
  assert.equal(await page.evaluate(async()=> (await fetch("/api/bots")).status),200);
  assert.ok((await page.title()).includes("DeepSeek Bot"));
  report.language = await page.evaluate(() => document.documentElement.lang);
  assert.equal(report.language, "zh-CN");
  report.checks.push("桌面端配对后使用简体中文");
  await page.screenshot({path:"evidence/electron-home.png",animations:"disabled",caret:"hide"});
  report.passed=true;
} catch(e) {
  report.failure={phase,error:e.name,line:e.stack?.match(/desktop\.mjs:(\d+)/)?.[1]};
  process.exitCode=1;
  if(page?.url().startsWith(origin+"/"))await page.screenshot({
    path:"evidence/electron-failure.png",mask:[page.locator("input,textarea")],
  }).catch(()=>{});
} finally {
  await writeFile("evidence/electron.json",JSON.stringify(report,null,2)+"\n");
  console.log(JSON.stringify(report));
  try {await app?.close();} finally {
    stop("SIGTERM");
    for(let i=0;i<30 && server.exitCode===null && !server.signalCode;i++)await delay(100);
    stop("SIGKILL");
    await rm(home,{recursive:true,force:true});
  }
}
