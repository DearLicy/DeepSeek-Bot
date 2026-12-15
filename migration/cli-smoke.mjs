// Actions 中执行已安装的官方 CLI。只在模拟厂商边界替换 fetch，保留真实驱动、回环授权和协议转换。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { ensureDirs } from "../server/config.ts";
import { recordEvents } from "../server/testing/events.ts";
import { createWorkCli } from "../server/work/cli.ts";
import { startModelGateway } from "../server/work/gateway/index.ts";
import { getManagedEngine } from "../server/work/installer.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true", "请在 GitHub Actions 中验收工作引擎。");
ensureDirs();
const root = await mkdtemp(join(process.env.RUNNER_TEMP, "work-cli-"));
const model = "deepseek-v4-flash", key = randomUUID(), url = "https://fixture.invalid/v1";
const first = "工作结果甲" + randomUUID(), next = "工作结果乙" + randomUUID();
const begin = "第一轮" + randomUUID(), follow = "第二轮" + randomUUID();

function response(answer, stream) {
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
  const base = { id: "chatcmpl-" + randomUUID(), model, created: Math.floor(Date.now() / 1000) };
  if (!stream) return Response.json({
    ...base, object: "chat.completion", usage,
    choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
  });
  const frame = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
  const chunks = [
    frame({ role: "assistant" }), frame({ content: answer.slice(0, 2) }), frame({ content: answer.slice(2) }),
    frame({}, "stop"), { choices: [], usage },
  ];
  const text = chunks.map(part => "data: " + JSON.stringify({ ...base, object: "chat.completion.chunk", ...part }) + "\n\n").join("");
  return new Response(text + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

async function run(engine, runtime, workspace, cursor) {
  const resumed = Boolean(cursor);
  const stage = engine + (resumed ? " 续接" : " 首轮");
  const threadId = "thread", botId = "bot";
  let calls = 0, workCalls = 0, invalid = false;
  const gateway = await startModelGateway({
    engine, target: { instanceId: "fixture", model, protocol: "chat", key, url },
    async fetcher(requestUrl, init) {
      calls++;
      const input = JSON.parse(init.body);
      if (requestUrl !== url + "/chat/completions" || init.method !== "POST" || input.model !== model ||
          new Headers(init.headers).get("authorization") !== "Bearer " + key ||
          init.body.includes(key) || init.body.includes(gateway.token)) {
        invalid = true;
        throw new Error("模型路由或凭据隔离不符合预期。");
      }
      const history = JSON.stringify(input.messages);
      if (!history.includes(resumed ? follow : begin)) return response("辅助请求", input.stream);
      if (resumed && !history.includes(first)) return response("未收到上一轮内容", input.stream);
      workCalls++;
      return response(resumed ? next : first, input.stream);
    },
  });
  let instance, recorder;
  try {
    instance = await createWorkCli({
      engine, home: join(root, engine, "profile"), workspace, cli: runtime.command, cliArgs: runtime.args,
      nodeBin: runtime.node, botId, threadId, model: gateway.model,
      modelToken: gateway.token, modelBaseUrl: gateway.baseUrl,
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({
      threadId, botId, cwd: workspace, approvalMode: "ask", model: gateway.model, resumeCursor: cursor,
      text: resumed ? follow : begin,
    });
    const done = await recorder.until(event => event.type === "turn.completed", 90_000);
    const events = recorder.events;
    const encoded = JSON.stringify(events);
    assert.ok(!encoded.includes(key) && !encoded.includes(gateway.token), stage + " 事件中出现了凭据。");
    const session = events.find(event => event.type === "session.started");
    const reply = events.filter(event => event.type === "item.completed" && event.itemType === "assistant_text")
      .map(event => event.text).join("");
    const kinds = events.slice(-10).map(event => event.type).join(", ");
    const error = events.find(event => event.type === "runtime.error")?.message;
    if (error) console.error(stage, error.slice(0, 400));
    assert.ok(done.ok && !invalid && workCalls > 0 && reply.includes(resumed ? next : first),
      stage + " 未通过，模型调用 " + workCalls + "/" + calls + "，事件 " + kinds);
    assert.ok(session?.sessionId && !session.rebuilt && (!resumed || session.sessionId === cursor), stage + " 原生会话不一致。");
    assert.ok(done.usage?.output > 0, stage + " 缺少输出用量。");
    console.log(stage + " 通过，已验证模型路由、回复、会话、用量和凭据隔离。");
    return session.sessionId;
  } finally {
    recorder?.stop();
    await gateway.close();
    await instance?.dispose();
  }
}

try {
  for (const engine of process.argv.length > 2 ? process.argv.slice(2) : ["codex", "claude"]) {
    assert.ok(["codex", "claude"].includes(engine));
    const runtime = getManagedEngine(engine);
    assert.ok(runtime, engine + " 未安装。");
    const workspace = join(root, engine, "工作目录");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const cursor = await run(engine, runtime, workspace);
    await run(engine, runtime, workspace, cursor);
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
