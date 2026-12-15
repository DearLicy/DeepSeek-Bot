import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createDshHost } from "../server/work/dsh/host.ts";

export async function runDelegation(plan) {
  assert.equal(process.env.GITHUB_ACTIONS, "true", "子智能体验收仅在 GitHub Actions 执行。");
  const root = await mkdtemp(join(process.env.RUNNER_TEMP, "delegation-"));
  const workspace = join(root, "项目");
  await mkdir(join(workspace, ".git"), { recursive: true });
  const token = randomUUID(), model = "deepseek-flash";
  const scale = plan.count === 128;
  const expectedPeak = Math.min(8, plan.concurrency);
  const firstWave = Promise.withResolvers();
  const cancelled = { started: 0, closed: 0 };
  const tasks = Array.from({ length: plan.count }, (_, i) => ({
    label: "资料核对 " + (i + 1), prompt: "独立检查资料 DSB_PART_" + (i + 1),
  }));
  const seen = [];
  let peak = 0, running = 0, offered = false, leaked = false, reports = 0, rejected = 0;
  const clues = new Set();

  function reply(text, run = false, jobs = tasks) {
    const block = run ? { type: "tool_use", id: "delegate-call", name: "bot_delegate", input: { tasks: jobs } } : { type: "text", text };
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
    if (history.includes("DSB_CANCEL_ROOT")) {
      const pending = Array.from({ length: 4 }, (_, index) => ({
        label: "取消验收 " + index, prompt: "等待信号 DSB_CANCEL_PART_" + index,
      }));
      return res.end(reply("", true, pending));
    }
    if (history.includes("DSB_CANCEL_PART_")) {
      cancelled.started++;
      res.once("close", () => { cancelled.closed++; });
      res.write(": waiting\n\n");
      return;
    }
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
      const complete = tasks.every((_, i) => history.includes("DSB_CHILD_OK_" + (i + 1) + "_END"));
      return res.end(reply(complete ? "DSB_SUMMARY_OK" : "DSB_SUMMARY_MISSING"));
    }
    const part = history.match(/DSB_PART_(\d+)/);
    if (part) {
      const number = Number(part[1]);
      seen.push(number);
      peak = Math.max(peak, ++running);
      if (seen.length === expectedPeak) firstWave.resolve();
      if (seen.length < expectedPeak) await Promise.race([firstWave.promise, delay(10_000, null, { ref: false })]);
      await delay(scale ? 100 : 600);
      running--;
      return res.end(reply("DSB_CHILD_OK_" + number + "_END"));
    }
    return res.end(reply("分工验收"));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const options = {
    home: join(root, "profile"), workspace, model, modelToken: token, nodeBin: process.execPath,
    dshBin: resolve(process.env.DSH_BIN ?? ".tmp/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"),
    modelBaseUrl: "http://127.0.0.1:" + server.address().port,
  };
  let host = createDshHost(options);

  async function result(sessionId, requestId, expected) {
    const deadline = Date.now() + (scale ? 240_000 : 90_000);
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
    const phases = host.delegationStatus(sessionId, requestId)?.tasks.map(row => row.phase).join(",");
    throw new Error("分工验收失败 " + JSON.stringify({
      offered, reports, children: seen.length, peak, rejected, phases, clues: [...clues], state: status?.outcome,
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
    assert.deepEqual(seen.toSorted((a, b) => a - b), tasks.map((_, index) => index + 1));
    assert.equal(peak, expectedPeak);
    const snapshot = host.delegationStatus(sessionId, requestId);
    assert.equal(snapshot?.phase, "completed");
    assert.equal(new Set(snapshot.tasks.map(task => task.childId)).size, plan.count);
    assert.equal(new Set(snapshot.tasks.map(task => task.runId)).size, plan.count);
    assert.ok(snapshot.tasks.every(task => task.phase === "completed" && task.childId && task.runId));
    assert.equal(JSON.stringify(snapshot).includes("DSB_"), false);
    const catalog = new Set(initial.events.filter(event => event.kind === "subagent/start").map(event => event.subagentId));
    assert.ok(snapshot.tasks.every(task => catalog.has(task.childId)), "真实子智能体未全部登记在父会话。");
    console.log("真实 DSH 已完成 " + plan.count + " 项子智能体分工，峰值并发 " + peak + "，父会话已收到所有结果。");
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
    assert.equal(seen.length, plan.count);
    assert.equal(reports, 2);
    assert.equal(rejected, 0);
    console.log("分工授权限定当前用户请求，重复提交和重启后均未再启动子智能体。");
    if (scale) {
      const other = await host.create({ title: "停止分工" });
      const stopId = randomUUID();
      await host.prompt({ sessionId: other.sessionId, requestId: stopId, text: "DSB_CANCEL_ROOT",
        delegation: { count: 4, concurrency: 2 } });
      const before = Date.now() + 30_000;
      while (cancelled.started < 2 && Date.now() < before) await delay(100);
      assert.equal(cancelled.started, 2, "应有两个子任务等待响应。");
      const active = host.delegationStatus(other.sessionId, stopId);
      assert.equal(active?.tasks.filter(item => item.phase === "waiting").length, 2);
      await host.cancel(other.sessionId);
      const until = Date.now() + 30_000;
      let state;
      do {
        await delay(150);
        state = host.delegationStatus(other.sessionId, stopId);
      } while ((state?.phase !== "cancelled" || cancelled.closed !== 2) && Date.now() < until);
      assert.equal(state?.phase, "cancelled");
      assert.equal(state.tasks.filter(item => item.phase === "cancelled").length, 4);
      assert.deepEqual(cancelled, { started: 2, closed: 2 });
      assert.deepEqual(host.delegationStatus(sessionId, requestId), snapshot);
      console.log("真实停止已中止两个子任务的模型请求，两个排队任务未启动，其他会话记录未变。");
    }
  } finally {
    await host.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { force: true, recursive: true });
  }
}
