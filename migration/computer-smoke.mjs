// 在无桌面权限的 Actions 中运行实际 DSH，验证加载与拒绝路径。无需真实模型或设备输入。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
  await writeFile(source, computerPluginSource("other"), { mode: 0o600 });
  await writeFile(patch, JSON.stringify([{ insert: [{ id: "bot-computer-permission", name: source }] }]), { mode: 0o600 });
  child = spawn(process.execPath, [bin, "--profile", "web", "--patch", patch, "--host", "127.0.0.1", "--port", "0", "--no-open"], {
    cwd: dir, stdio: ["ignore", "pipe", "ignore", "ipc"],
    env: {
      PATH: process.env.PATH, HOME: dir, TMPDIR: dir, DSH_HOME: home, DSH_AGENTS_HOME: join(home, ".agents"),
      NO_COLOR: "1", DSH_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1",
    },
  });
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
  async function run(action) {
    const request = randomUUID();
    const message = once(child, "message", { signal: AbortSignal.timeout(10_000) });
    child.send({ topic, request, input: { action, sessionId } });
    const [reply] = await message;
    assert.equal(reply.request, request);
    assert.equal(reply.topic, topic);
    return reply.state;
  }
  const status = { enabled: false, ready: false, phase: "idle", applications: [] };
  assert.deepEqual(await run("status"), status);
  assert.equal(await run("enable"), undefined);
  assert.deepEqual(await run("status"), status);
  console.log("已验证真实 DSH Web 加载隔离授权插件，未获平台授权时拒绝启用。");
} finally {
  if (child && child.exitCode === null && !child.signalCode) {
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
    try { await exit; } finally { clearTimeout(timer); }
  }
  await rm(dir, { recursive: true, force: true });
}
