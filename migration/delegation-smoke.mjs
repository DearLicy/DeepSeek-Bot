import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createDshHost } from "../server/work/dsh/host.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true", "子智能体验收仅在 GitHub Actions 执行。");
const root = await mkdtemp(join(process.env.RUNNER_TEMP, "delegation-"));
const workspace = join(root, "项目");
await mkdir(join(workspace, ".git"), { recursive: true });
const token = randomUUID(), model = "deepseek-flash";
const plan = { count: 4, concurrency: 2 };
const tasks = Array.from({ length: plan.count }, (_, i) => ({
  label: "资料核对 " + (i + 1), prompt: "独立检查资料 DSB_PART_" + (i + 1),
}));
const seen = [];
let peak = 0, running = 0, offered = false, leaked = false, reports = 0, rejected = 0;
const clues = new Set();

function reply(text, run = false) {
  const block = run ? { type: "tool_use", id: "delegate-call", name: "bot_delegate", input: { tasks } } : { type: "text", text };
  return [
    { type: "message_start", message: { id: randomUUID(), role: "assistant", model, usage: { input_tokens: 8, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: run ? "tool_use" : "end_turn" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ].map(value => "data: " + JSON.stringify(value) + "\n\n").join("");
}
const server = createServer(async (req, res) => {
  if (req.headers["x-api-key"] !== token && req.headers.authorization !== "Bearer " + token) {
    rejected++;
    return res.writeHead(401).end();
  }
  if (req.url.endsWith("/models")) return res.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ data: [{ id: model, object: "model" }] }));
  if (req.method !== "POST" || !req.url.includes("/messages")) return res.writeHead(404).end();
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) body += chunk;
  const { messages, tools } = JSON.parse(body);
  const history = JSON.stringify(messages);
  const tool = tools?.some(item => item.name === "bot_delegate") === true;
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (history.includes("Generate the session title")) return res.end(reply("分工验收"));
  if (history.includes("DSB_FOLLOWUP")) {
    leaked ||= tool;
    return res.end(reply("DSB_FOLLOWUP_OK"));
  }
  if (history.includes("DSB_ASSIGN")) {
    if (reports++ === 0) {
      offered = tool;
      return res.end(reply("", true));
    }
    for (const word of ["TOOL_NOT_FOUND", "unsupported", "not found", "unknown", "invalid", "forbidden",
      "denied", "expired", "授权已失效", "子任务", "分工失败", "未获", "不可用"]) {
      if (history.includes(word)) clues.add(word);
    }
    const complete = tasks.every((_, i) => history.includes("DSB_CHILD_OK_" + (i + 1)));
    return res.end(reply(complete ? "DSB_SUMMARY_OK" : "DSB_SUMMARY_MISSING"));
  }
  const part = history.match(/DSB_PART_(\d+)/);
  if (part) {
    const number = Number(part[1]);
    seen.push(number);
    peak = Math.max(peak, ++running);
    await delay(600);
    running--;
    return res.end(reply("DSB_CHILD_OK_" + number));
  }
  return res.end(reply("分工验收"));
});
await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
const options = {
  home: join(root, "profile"), workspace, model, modelToken: token, nodeBin: process.execPath,
  dshBin: resolve(process.env.DSH_BIN ?? ".tmp/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"),
  modelBaseUrl: "http://127.0.0.1:" + server.address().port,
};
await mkdir(options.home, { recursive: true });
const probe = join(options.home, ".bot-delegation-check");
await writeFile(probe, "", { mode: 0o600 });
let host = createDshHost(options);

async function result(sessionId, requestId, expected) {
  const deadline = Date.now() + 90_000;
  const handled = new Set();
  let status;
  do {
    status = await host.status(sessionId);
    for (const card of status.requests) {
      if (handled.has(card.id)) continue;
      assert.equal(card.kind, "approval", "未预期的工具问题。");
      assert.ok(card.text.includes("bot_delegate"), "模拟端只能授权已知的分工工具。");
      handled.add(card.id);
      await host.respond(sessionId, card.id, "allow");
    }
    if (status.outcomeRequestId === requestId && status.outcome) {
      if (status.outcome === "completed" && status.output?.includes(expected)) return status;
      break;
    }
    await delay(250);
  } while (Date.now() < deadline);
  const known = ["plugin", "granted", "parent", "invoked", "mounted-late", "mounted", "consumed", "started"];
  const stages = (await readFile(probe, "utf8")).split("\n").filter(line => known.includes(line)).slice(0, 12);
  const phases = host.delegationStatus(sessionId, requestId)?.tasks.map(row => row.phase).join(",");
  throw new Error("分工验收失败 " + JSON.stringify({
    stages, offered, reports, children: seen.length, peak, rejected, phases, clues: [...clues], state: status?.outcome,
    recent: status?.events.slice(-8).map(event => event.kind),
  }));
}

try {
  const { sessionId } = await host.create({ title: "真实分工" });
  const requestId = randomUUID();
  const input = { sessionId, requestId, text: "DSB_ASSIGN", delegation: plan };
  await Promise.all([host.prompt(input), host.prompt(input)]);
  const initial = await result(sessionId, requestId, "DSB_SUMMARY_OK");
  assert.equal(offered, true);
  assert.equal(reports, 2);
  assert.deepEqual(seen.toSorted((a, b) => a - b), [1, 2, 3, 4]);
  assert.equal(peak, 2);
  const snapshot = host.delegationStatus(sessionId, requestId);
  assert.equal(snapshot?.phase, "completed");
  assert.equal(new Set(snapshot.tasks.map(task => task.childId)).size, 4);
  assert.ok(snapshot.tasks.every(task => task.phase === "completed" && task.childId));
  assert.equal(JSON.stringify(snapshot).includes("DSB_"), false);
  const catalog = new Set(initial.events.filter(event => event.kind === "subagent/start").map(event => event.subagentId));
  assert.ok(snapshot.tasks.every(task => catalog.has(task.childId)), "真实子智能体未全部登记在父会话。");
  console.log("真实 DSH 已完成四个子智能体分工，峰值同时运行两个，父会话收到四份结果。");
  const follow = { sessionId, requestId: randomUUID(), text: "DSB_FOLLOWUP" };
  await host.prompt(follow);
  await result(sessionId, follow.requestId, "DSB_FOLLOWUP_OK");
  assert.equal(leaked, false, "后续普通消息不能继续分工。");
  assert.equal(host.delegationStatus(sessionId, follow.requestId), undefined);
  await host.close();
  host = createDshHost(options);
  await host.start();
  assert.deepEqual(host.delegationStatus(sessionId, requestId), snapshot);
  await host.prompt(input);
  await delay(500);
  assert.equal(seen.length, 4);
  assert.equal(reports, 2);
  assert.equal(rejected, 0);
  console.log("分工授权限定当前用户请求，重复提交和重启后均未再启动子智能体。");
} finally {
  await host.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { force: true, recursive: true });
}
