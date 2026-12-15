// 在干净的 Actions 设备实跑锁定的 DSH、受管 pnpm 以及 SDK 示例。
// 模型端和 npm 发布元数据使用内存样本。原生宿主、插件安装、Cordis 和工具调用全部走实际入口。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { c } from "tar";
import { createDshHost } from "../server/work/dsh/host.ts";
import { createBundleRoutes } from "../server/work/bundles/routes.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true", "请在 Actions 验收原生插件");
process.env.DEEPSEEK_BOT_RUNTIME_DIR = resolve(process.env.DEEPSEEK_BOT_RUNTIME_DIR || "dist-native/work-runtime");
const root = await mkdtemp(join(process.env.RUNNER_TEMP, "dsh-bundles-"));
const workspace = join(root, "workspace");
const home = join(root, "profile");
const sample = resolve("packages/plugin-sdk/examples/dsh-text-tools");
const manifest = JSON.parse(await readFile(join(sample, "package.json"), "utf8"));
const { name } = manifest;
const registry = new Map();

async function publish(version, dsh = manifest.engines.dsh) {
  const dir = join(root, version);
  await mkdir(dir);
  await writeFile(join(dir, "package.json"), JSON.stringify({ ...manifest, version, engines: { dsh } }));
  for (const source of manifest.files) await copyFile(join(sample, source), join(dir, source));
  const file = join(root, version + ".tgz");
  await c({ cwd: dir, gzip: true, file, prefix: "package/" }, ["package.json", ...manifest.files]);
  const data = await readFile(file);
  const integrity = "sha512-" + createHash("sha512").update(data).digest("base64");
  const url = "https://registry.npmjs.org/" + name;
  const tarball = url + "/-/" + name + "-" + version + ".tgz";
  registry.set(tarball, data);
  registry.set(url + "/" + version, JSON.stringify({ name, version, dist: { integrity, tarball } }));
}

const model = "deepseek-flash";
const token = randomUUID();
let toolCalls = 0;
let measured = false;
const server = createServer(async (req, res) => {
  if (req.headers["x-api-key"] !== token && req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
  if (req.url.endsWith("/models")) return res.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ data: [{ id: model }] }));
  if (req.method !== "POST" || !req.url.includes("/messages")) return res.writeHead(404).end();
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  const work = JSON.stringify(request.messages).includes("DSB_MEASURE_TEXT") && !body.includes("Generate the session title");
  const first = work && toolCalls++ === 0;
  if (work && !first) {
    const results = request.messages.flatMap(row => Array.isArray(row.content) ? row.content : [])
      .filter(row => row.type === "tool_result" && !row.is_error);
    measured = results.some(item => JSON.stringify(item).replaceAll("\\", "").includes('"characters":3,"bytes":7,"lines":1'));
  }
  const block = first ? { type: "tool_use", id: "text-metrics", name: "measure_text", input: { text: "中文!" } }
    : { type: "text", text: work ? "DSB_MEASURED" : "原生工具验收" };
  const events = [
    { type: "message_start", message: { id: randomUUID(), role: "assistant", model, usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: first ? "tool_use" : "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
});
await new Promise((accept, reject) => server.once("error", reject).listen(0, "127.0.0.1", accept));

const options = {
  workspace, home, nodeBin: process.execPath,
  dshBin: resolve(process.env.DSH_BIN || ".tmp/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"),
  modelBaseUrl: "http://127.0.0.1:" + server.address().port, modelToken: token, model,
};
let host = createDshHost(options);
let session;
const route = createBundleRoutes({
  allowed: () => true, canEdit: () => true, busy: () => false,
  current: () => ({ ...session, botId: "bot", threadId: "thread", requestId: "request", engine: "dsh", workspace }),
  settings: { read: () => ({ workspace, engine: "dsh", mode: "work", confirmed: true }), revision: () => "grant" },
  fetcher: async url => new Response(registry.get(url), { status: registry.has(url) ? 200 : 404 }),
});

async function call(body, expected = 200) {
  const path = "/api/work/bots/bot/threads/thread/bundles";
  let result;
  await route({
    path, method: body ? "POST" : "GET", auth: { kind: "loopback", desktopViewer: true, scopes: ["admin"] },
    url: new URL(path, "http://localhost"), req: {}, res: { setHeader() {} },
    readBody: async () => ({ ...body, sessionId: session.sessionId }),
    json: (_res, status, data) => { result = { status, data }; },
  });
  assert.equal(result.status, expected, (body?.action || "list") + " " + (result.data.error || result.status));
  assert.ok(!JSON.stringify(result.data).includes(token));
  if (expected === 200) assert.ok(result.data.ready, result.data.message);
  return result.data;
}

const row = result => result.bundles.find(item => item.name === name);
const change = (action, version = "1.0.0") => call({ action, name, version, approved: true });
async function install(version) {
  const { preview } = await call({ action: "inspect", spec: name + "@" + version });
  assert.equal(preview.version, version);
  assert.equal(preview.name, name);
  assert.deepEqual(preview.patch, ["cordis.patch.yml"]);
  const approval = { action: "install", confirmation: preview.confirmation, sha256: preview.sha256 };
  await call(approval, 400);
  await call({ ...approval, approved: true, sha256: "0".repeat(64) }, 409);
  const installed = row(await call({ ...approval, approved: true }));
  assert.equal(installed?.version, version);
  assert.equal(installed.source, "npm");
  assert.equal(installed.sha256, preview.sha256);
  assert.equal(installed.enabled, false);
  await call({ ...approval, approved: true }, 409);
  return installed;
}
async function restart() {
  await host.close();
  host = createDshHost(options);
  await host.start();
  await host.status(session.sessionId);
}
async function exercise() {
  const { sessionId } = session;
  const requestId = randomUUID();
  await host.prompt({ sessionId, requestId, text: "DSB_MEASURE_TEXT" });
  const end = Date.now() + 45000;
  const approved = new Set();
  do {
    const status = await host.status(sessionId);
    for (const request of status.requests) {
      if (approved.has(request.id)) continue;
      assert.equal(request.kind, "approval");
      assert.ok(request.text.includes("measure_text"));
      approved.add(request.id);
      await host.respond(sessionId, request.id, "allow");
    }
    if (status.outcomeRequestId === requestId) {
      assert.equal(status.outcome, "completed");
      assert.equal(status.output, "DSB_MEASURED");
      assert.equal(measured, true, "示例工具须在原生宿主中返回真实统计结果");
      return;
    }
    await delay(300);
  } while (Date.now() < end);
  throw new Error("等待原生插件返回超时");
}

try {
  await mkdir(join(workspace, ".git"), { recursive: true });
  await publish("1.0.0");
  await publish("1.1.0");
  await publish("2.0.0", ">=999.0.0");
  session = await host.create({ title: "原生插件验收" });
  const initial = await call();
  assert.ok(initial.bundles.some(item => item.source === "builtin"));
  assert.equal(row(initial), undefined);
  for (const target of ["@deepseek-ai/dsh-subagent-codex", "@deepseek-ai/dsh-subagent-claude-code"]) {
    const offered = initial.bundles.find(item => item.name === target);
    assert.equal(offered?.installSpec, target + "@" + initial.runtime);
    assert.match(offered.description, /[\u4e00-\u9fa5]/);
  }
  await call({ action: "inspect", spec: name + "@2.0.0" }, 422);
  console.log("已核对 DSH 原生清单并拒绝不兼容版本");
  await install("1.0.0");
  assert.equal(row(await change("enable")).enabled, true);
  await restart();
  assert.ok(row(await call()).rows.some(item => item.id === "dsb-text-tools" && item.active));
  await exercise();
  console.log("已验证授权、来源、摘要、停用安装、启用、重启及原生工具真实输出");
  assert.equal(row(await change("disable")).enabled, false);
  assert.equal((await install("1.1.0")).previous, "1.0.0");
  const restored = row(await change("rollback", "1.1.0"));
  assert.equal(restored.version, "1.0.0");
  assert.equal(restored.enabled, false);
  assert.equal(row(await change("remove")), undefined);
  await restart();
  assert.equal(row(await call()), undefined);
  assert.deepEqual(await readdir(join(home, "bot-bundles")), []);
  console.log("已验证原生包停用、更新、回滚、卸载和持久化");
} finally {
  await host.close();
  server.closeAllConnections();
  await new Promise(accept => server.close(accept));
  await rm(root, { recursive: true, force: true });
}
