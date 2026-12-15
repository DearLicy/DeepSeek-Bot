// 在无桌面权限的 Actions 中运行实际 DSH，验证加载与拒绝路径。无需真实模型或设备输入。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { computerPluginSource } from "../server/work/computer/plugin.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const dir = await mkdtemp(join(process.env.RUNNER_TEMP, "computer-proof-"));
const home = join(dir, "dsh");
const source = join(dir, "bot-computer.mjs");
const patch = join(dir, "activation.patch.yml");
const bin = resolve(process.env.DSH_BIN || ".tmp/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js");
const topic = "deepseek-bot/computer";
const sessionId = randomUUID();
let child;
try {
  await mkdir(home);
  const evidence = new Set();
  const marker = name => 'process.send?.({ probe: "' + name + '" });';
  // 走真实 Cordis 工具管线，末端只计数。这里没有注册原生设备或发送输入。
  const checkDenial = async ctx => {
    let delegated = false;
    for (const name of ["cua", "cua_run_code"]) {
      try {
        await ctx.waterfall("tools/execute", { name, signal: new AbortController().signal, agent: { id: "fixture" } },
          async () => { delegated = true; return { isError: false }; });
        return;
      } catch (error) {
        if (delegated || !String(error).includes("确认 DSH 操作授权")) return;
      }
    }
    process.send?.({ probe: "denied" });
  };
  const code = marker("loaded") + "\n" + computerPluginSource("other")
    .replace("export function apply(ctx) {", "export function apply(ctx) { " + marker("applying"))
    .replace(/\}\s*$/, marker("attached") + "void (" + checkDenial.toString() + ")(ctx); }");
  await writeFile(source, code, { mode: 0o600 });
  await writeFile(patch, JSON.stringify([{ insert: [{ id: "bot-computer-permission", name: pathToFileURL(source).href }] }]), { mode: 0o600 });
  child = spawn(process.execPath, [bin, "--profile", "web", "--patch", patch, "--host", "127.0.0.1", "--port", "0", "--no-open"], {
    cwd: dir, stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      PATH: process.env.PATH, HOME: dir, TMPDIR: dir, DSH_HOME: home, DSH_AGENTS_HOME: join(home, ".agents"),
      NO_COLOR: "1", DSH_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1",
    },
  });
  child.on("message", data => {
    if (["loaded", "applying", "attached", "denied"].includes(data?.probe)) evidence.add(data.probe);
  });
  child.stderr.setEncoding("utf8").on("data", chunk => {
    if (/disabling profile plugin/.test(chunk)) evidence.add("disabled");
    if (/SyntaxError|TypeError|ReferenceError/.test(chunk)) evidence.add("invalid");
  });
  const stages = () => [...evidence].join(", ") || "无";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("DSH 启动超时")), 90_000);
    const fail = () => { clearTimeout(timer); reject(new Error("DSH 加载授权插件时退出")); };
    child.once("exit", fail);
    child.once("error", fail);
    let line = "";
    child.stdout.setEncoding("utf8").on("data", chunk => {
      line = (line + chunk).slice(-4096);
      if (!/^dsh web: http:\/\/127\.0\.0\.1:\d+/m.test(line)) return;
      clearTimeout(timer);
      child.off("exit", fail);
      child.off("error", fail);
      child.stdout.removeAllListeners("data");
      child.stdout.resume();
      line = "";
      resolve();
    });
  });
  for (let i = 0; !evidence.has("denied") && i < 120; i++) await delay(100);
  if (!evidence.has("attached")) throw new Error("DSH 未挂载授权插件，已确认阶段 " + stages());
  if (!evidence.has("denied")) throw new Error("DSH 未拦截未经授权的工具调用，已确认阶段 " + stages());
  async function run(action) {
    const request = randomUUID();
    return new Promise((resolve, reject) => {
      const receive = reply => {
        if (reply?.topic !== topic || reply.request !== request) return;
        clearTimeout(timer);
        child.off("message", receive);
        resolve(reply.state);
      };
      const timer = setTimeout(() => {
        child.off("message", receive);
        reject(new Error("授权插件未回应 " + action + "，已确认阶段 " + stages()));
      }, 12_000);
      child.on("message", receive);
      child.send({ topic, request, input: { action, sessionId } });
    });
  }
  const status = { enabled: false, ready: false, phase: "idle", applications: [] };
  assert.deepEqual(await run("status"), status);
  assert.equal(await run("enable"), undefined);
  assert.deepEqual(await run("status"), status);
  console.log("已验证真实 DSH Web 授权插件拦截桌面工具和脚本，未获平台授权时拒绝启用。");
} finally {
  if (child && child.exitCode === null && !child.signalCode) {
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
    try { await exit; } finally { clearTimeout(timer); }
  }
  await rm(dir, { recursive: true, force: true });
}
