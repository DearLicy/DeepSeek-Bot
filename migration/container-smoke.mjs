// 验收真实服务和两个独立镜像。凭据、请求正文、用户目录和数据卷归档不进入日志或产物。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { verifyPages } from "./container-pairing.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const project = "dsb-ci-" + randomUUID().slice(0, 10);
const volumes = [project + "_primary", project + "_restored", project + "_corrupt"];
const temp = await mkdtemp(join(process.env.RUNNER_TEMP, "container-smoke-"));
const archive = join(temp, "backup.tar.gz");
const out = "evidence/container";
await mkdir(out, { recursive: true });
const report = { from: process.env.PREVIOUS_SHA, to: process.env.GITHUB_SHA, checks: [], passed: false };
const env = {
  ...process.env, COMPOSE_PROJECT_NAME: project,
  DEEPSEEK_BOT_IMAGE: "deepseek-bot:previous", DEEPSEEK_BOT_LOCAL_PORT: "18786",
  DEEPSEEK_BOT_DATA_VOLUME: volumes[0], DEEPSEEK_BOT_DATA_EXTERNAL: "false",
};
const origin = "http://127.0.0.1:" + env.DEEPSEEK_BOT_LOCAL_PORT;
const options = ["-f", "compose.deepseek.yml"];
let stage = "准备";
const begin = value => { stage = value; console.log(value); };
const done = () => report.checks.push(stage);
const run = (command, args) => {
  try {
    return execFileSync(command, args, {
      env, timeout: 180_000, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 3_000_000,
    }).trim();
  } catch (error) {
    // 只记固定的操作名和错误分类。完整的命令、标准输出和错误中可能有配对凭据。
    const operation = command === "bash" ? args[1] : args[0] === "compose" ? args[options.length + 1] : args[0];
    error.operation = operation;
    const message = String(error.stderr);
    error.reason = ["permission denied", "unhealthy", "not running", "is restarting", "read-only file system",
      "no such file", "already exists", "not found", "refused", "address already in use",
      "invalid", "not empty", "template", "not permitted", "failed to create", "cannot open",
      "no space left", "no port", "access denied", "timeout"].find(text => message.toLowerCase().includes(text));
    throw error;
  }
};
const docker = (...args) => run("docker", args);
const compose = (...args) => docker("compose", ...options, ...args);
const bot = (...args) => compose("exec", "-T", "bot", ...args);
const volume = (...args) => run("bash", ["deploy/deepseek/volume.sh", ...args]);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const file = Buffer.from("容器升级后校验中文附件和换行。\n" + randomUUID());
const picture = await readFile("dist/app-icon-192.png");
const documentId = randomUUID();
const workspace = "/data/项目";
let token, botId, threadId, attachment;
const work = () => "/api/work/bots/" + botId + "/threads/" + threadId;
async function until(get, timeout = 60_000) {
  const end = Date.now() + timeout;
  do {
    const result = await get().catch(() => undefined);
    if (result) return result;
    await delay(750);
  } while (Date.now() < end);
  throw Object.assign(new Error("等待服务超时"), { code: "WAIT" });
}
const get = (path, option = {}) => fetch(origin + path, {
  redirect: "error", signal: AbortSignal.timeout(10_000), ...option,
});
async function request(path, method = "GET", body, mime = "application/json") {
  const headers = { authorization: "Bearer " + token };
  if (body !== undefined) headers["content-type"] = mime;
  const res = await get(path, { method, headers,
    body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(280_000),
  });
  report.lastStatus = res.status;
  assert.ok(res.ok);
  return res;
}
const json = async (...args) => (await request(...args)).json();
async function ready() {
  await until(async () => (await get("/api/health", { signal: AbortSignal.timeout(2500) })).ok);
}
async function up(tag, index) {
  env.DEEPSEEK_BOT_IMAGE = "deepseek-bot:" + tag;
  env.DEEPSEEK_BOT_DATA_VOLUME = volumes[index];
  env.DEEPSEEK_BOT_DATA_EXTERNAL = String(index !== 0);
  compose("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "120");
  const service = name => JSON.parse(docker("container", "inspect", compose("ps", "-q", name)))[0];
  const app = service("bot");
  assert.equal(app.Config.Labels["org.opencontainers.image.revision"], tag === "previous" ? report.from : report.to);
  assert.equal(app.HostConfig.ReadonlyRootfs, true);
  assert.equal(Object.keys(app.HostConfig.PortBindings ?? {}).length, 0);
  assert.equal(bot("id", "-u"), "1000");
  assert.equal(compose("exec", "-T", "gateway", "id", "-u"), "1000");
  if (!env.DEEPSEEK_BOT_HOST) {
    await ready();
    const port = service("gateway").NetworkSettings.Ports["8080/tcp"];
    assert.deepEqual(port, [{ HostIp: "127.0.0.1", HostPort: "18786" }]);
  }
}
async function persisted(confirmed) {
  const record = (await json("/api/bots")).bots.find(item => item.id === botId);
  assert.ok(record && record.threadId === threadId && record.name === "容器验收");
  // 原服务的通用下载路由只允许图片和音频。文档需经会话授权读取，验收仅在容器内核对原件。
  const fetched = await request("/api/attachments/" + attachment);
  assert.equal(digest(Buffer.from(await fetched.arrayBuffer())), digest(picture));
  const sha = bot("sha256sum", "/data/.deepseek-bot/attachments/" + documentId + ".txt").split(" ")[0];
  assert.equal(sha, digest(file));
  const state = await json(work());
  assert.ok(state.mode === "work" && state.engine === "dsh" && state.workspace === workspace);
  assert.equal(state.confirmed, confirmed);
  assert.equal(bot("sqlite3", "-readonly", "/data/.deepseek-bot/work/preferences.sqlite", "pragma quick_check;"), "ok");
}
function issue() {
  const body = bot("curl", "-fsS", "--max-time", "10", "-H", "content-type: application/json",
    "-H", "x-openmausbot-cli: 1", "--data", '{"label":"容器配对验收"}', "http://127.0.0.1:8799/api/auth/pairing");
  const code = JSON.parse(body).code;
  assert.ok(typeof code === "string" && code.length > 6);
  return code;
}
async function httpsRequest(ca, path, init = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "127.0.0.1", port: 18443, servername: env.DEEPSEEK_BOT_HOST,
      ca, path, agent: false, method: init.method ?? "GET",
      signal: AbortSignal.timeout(12_000),
      headers: { Host: env.DEEPSEEK_BOT_HOST, ...init.headers },
    }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", part => { text += part; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

try {
  begin("旧版构建在非特权容器中启动，网关仅发布回环端口");
  await up("previous", 0);
  assert.match(await (await get("/")).text(), /id=["']root["']/);
  const health = await (await get("/api/health")).json();
  assert.deepEqual(Object.keys(health), ["app"]);
  for (const path of ["/api/bots", "/api/work/engines"]) {
    const res = await get(path, { headers: { "x-openmausbot-cli": "1" } });
    assert.ok([401, 403].includes(res.status));
    await res.body.cancel();
  }
  done();
  begin("一次配对后收到原生事件流，重复码被拒绝");
  const code = issue();
  const exchange = () => get("/api/auth/pair", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, label: "容器验收" }) });
  const signed = await exchange();
  assert.equal(signed.status, 200);
  token = (await signed.json()).token;
  assert.ok(typeof token === "string" && token.length > 12);
  const duplicate = await exchange();
  assert.ok(duplicate.status >= 400 && duplicate.status < 500);
  await duplicate.body.cancel();
  const events = await get("/api/events", { headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(15_000) });
  assert.ok(events.ok && events.headers.get("content-type")?.startsWith("text/event-stream"));
  const reader = events.body.getReader();
  let frame = "";
  while (!frame.includes('"hello"') && frame.length < 8192) {
    const part = await reader.read();
    if (part.done) break;
    frame += Buffer.from(part.value).toString();
  }
  await reader.cancel();
  assert.ok(frame.includes('"hello"'));
  done();
  begin("通过原服务保存助手、附件和已确认的工作区");
  const { bot: created } = await json("/api/bots", "POST", {
    name: "容器验收", useDefaults: false, settings: { approvalMode: "ask", color: "teal" },
    modelSelection: { instanceId: "deepseekOfficial", model: "deepseek-flash" },
  });
  botId = created.id;
  threadId = created.threadId;
  assert.ok(botId && threadId);
  const saved = await json("/api/files?name=restore.txt&uploadId=" + documentId, "POST", file, "text/plain");
  assert.equal(basename(saved.path), documentId + ".txt");
  const uploaded = await json("/api/attachments?uploadId=" + randomUUID(), "POST", picture, "image/png");
  attachment = basename(uploaded.path);
  bot("mkdir", "-p", workspace);
  await json(work(), "PATCH", { mode: "work", engine: "dsh", workspace, confirmed: true });
  await persisted(true);
  done();
  begin("停服备份后自动重启，拦截过期摘要和已有卷");
  volume("backup", archive);
  await ready();
  await persisted(true);
  const checksum = (await readFile(archive + ".sha256", "utf8")).trim();
  assert.equal(checksum, digest(await readFile(archive)));
  assert.throws(() => volume("backup", archive));
  assert.throws(() => volume("restore", archive, volumes[0]));
  await writeFile(archive + ".sha256", "0".repeat(64));
  assert.throws(() => volume("restore", archive, volumes[2]));
  assert.throws(() => docker("volume", "inspect", volumes[2]));
  await writeFile(archive + ".sha256", checksum + "\n");
  volume("restore", archive, volumes[1]);
  done();
  begin("替换为当前镜像后，原会话、附件与工作授权继续有效");
  await up("current", 0);
  await persisted(true);
  assert.equal((await json("/api/edition")).edition, "oss");
  done();
  begin("内置 DSH 和包管理器可以启动，服务内一键安装 Codex 与 Claude");
  const initial = (await json("/api/work/engines")).engines;
  assert.deepEqual(initial.map(one => one.id).sort(), ["claude", "codex", "dsh"]);
  assert.ok(initial.find(one => one.id === "dsh")?.installed);
  assert.ok(initial.filter(one => one.id !== "dsh").every(one => !one.installed));
  const runtime = "/app/work-runtime/";
  report.node = bot(runtime + "bin/node", "--version");
  report.pnpm = bot(runtime + "bin/node", runtime + "package-manager/bin/pnpm.cjs", "--version");
  assert.equal(report.node, "v26.13.1");
  assert.equal(report.pnpm, "10.33.0");
  const root = runtime + "bundled/tools/standalone/work/dsh/";
  const installed = JSON.parse(bot("cat", root + "current.json"));
  assert.ok(bot(runtime + "bin/node", root + installed.release + "/" + installed.entry, "--version").includes(installed.version));
  report.chromium = bot("/usr/lib/chromium/chromium", "--version");
  for (const id of ["codex", "claude"]) {
    const state = await json("/api/work/engines/" + id + "/install", "POST", {});
    assert.ok(state.engines.some(one => one.id === id && one.installed && !one.installing));
  }
  compose("restart", "bot");
  await ready();
  await persisted(true);
  const engines = (await json("/api/work/engines")).engines;
  assert.ok(engines.length === 3 && engines.every(one => one.installed));
  report.engines = Object.fromEntries(engines.map(one => [one.id, one.version]));
  done();
  begin("旧镜像读取仅从备份恢复的新卷，目录身份变化要求再次授权");
  await up("previous", 1);
  await persisted(false);
  assert.ok((await json("/api/work/engines")).engines.every(one => one.installed === (one.id === "dsh")));
  done();
  begin("使用新卷再次升级，并确认旧卷仍有已安装的工具");
  await up("current", 1);
  await persisted(false);
  await up("current", 0);
  await persisted(true);
  assert.ok((await json("/api/work/engines")).engines.every(one => one.installed));
  done();
  begin("HTTPS 使用独立测试证书，未配对请求被拒绝，浏览器凭据带安全属性");
  options.push("-f", "deploy/deepseek/https.yml", "-f", "deploy/deepseek/ci.yml");
  env.DEEPSEEK_BOT_HOST = "bot.localhost";
  await up("current", 0);
  const ca = await until(async () => compose("exec", "-T", "gateway", "cat", "/data/caddy/pki/authorities/local/root.crt"));
  await until(async () => (await httpsRequest(ca, "/api/health")).status === 200);
  const denied = await httpsRequest(ca, "/api/bots");
  assert.ok([401, 403].includes(denied.status));
  const paired = await httpsRequest(ca, "/api/bots", { headers: { authorization: "Bearer " + token } });
  assert.ok(paired.status === 200 && JSON.parse(paired.text).bots.some(one => one.id === botId));
  const result = await httpsRequest(ca, "/api/auth/pair", {
    method: "POST", headers: { "content-type": "application/json", origin: "https://bot.localhost" },
    body: JSON.stringify({ code: issue(), cookie: true, label: "浏览器验收" }),
  });
  assert.equal(result.status, 200);
  const cookie = result.headers["set-cookie"]?.[0];
  assert.ok(cookie && /;\s*secure\b/i.test(cookie) && /;\s*httponly\b/i.test(cookie));
  done();
  await verifyPages({
    request: (path, init) => httpsRequest(ca, path, init),
    admin: token, botId, threadId, begin, done,
    restart: async () => {
      compose("restart", "bot");
      await until(async () => (await httpsRequest(ca, "/api/health")).status === 200);
    },
  });
  report.passed = true;
} catch (error) {
  report.failure = { stage, code: String(error.code || error.name).slice(0, 30), status: error.status,
    operation: error.operation, reason: error.reason,
    lines: error.stack?.split("\n").filter(line => /^\s+at /.test(line)).flatMap(line =>
      line.match(/container-(?:smoke|pairing)\.mjs:\d+/g) ?? []).slice(0, 8) };
  for (const name of ["bot", "gateway"]) {
    try {
      const id = compose("ps", "--all", "-q", name);
      if (id) report.failure[name] = docker("inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", id);
    } catch { /* 尚未创建 */ }
  }
  process.exitCode = 1;
} finally {
  console.log(JSON.stringify(report));
  await writeFile(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  try { compose("down", "--volumes"); } catch { /* 仅本次临时项目 */ }
  for (const name of volumes) {
    try { docker("volume", "rm", name); } catch { /* 不存在或仍被占用 */ }
  }
  await rm(temp, { recursive: true, force: true });
}
