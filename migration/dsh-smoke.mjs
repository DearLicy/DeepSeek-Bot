import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { watchInteractions } from "../server/work/dsh/interactions.ts";
import { createDshHost } from "../server/work/dsh/host.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true", "Run DSH acceptance in Actions");
const root = await mkdtemp(join(process.env.RUNNER_TEMP, "dsh-acceptance-"));
const workspace = join(root, "workspace");
await mkdir(join(workspace, ".git"), { recursive: true });
const token = randomUUID();
const model = "deepseek-flash";
let workCalls = 0;
let paused = false;
let rejected = 0;
let chatCalls = 0;
let questionCalls = 0;
const decisions = new Map();

function messages(text, ask = false, permission) {
  const block = permission ? {
    type: "tool_use", id: permission, name: "plugin_manager",
    input: { action: "list_plugins", limit: 1 },
  } : ask ? {
    type: "tool_use", id: "format-question", name: "ask_user_question",
    input: { questions: [{ id: "format", question: "Which format?", options: [{ label: "CSV" }, { label: "JSON" }] }] },
  } : { type: "text", text };
  const events = [
    { type: "message_start", message: { id: randomUUID(), role: "assistant", model, usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: ask || permission ? "tool_use" : "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  return events.map(item => "data: " + JSON.stringify(item) + "\n\n").join("");
}

const server = createServer(async (req, res) => {
  if (req.headers["x-api-key"] !== token && req.headers.authorization !== "Bearer " + token) {
    rejected++;
    return res.writeHead(401).end();
  }
  if (req.url.endsWith("/models")) return res.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ data: [{ id: model, object: "model" }] }));
  const compatible = req.url === "/v1/chat/completions";
  if (req.method !== "POST" || (!compatible && !req.url.includes("/messages"))) return res.writeHead(404).end();
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) body += chunk;
  const { messages: history } = JSON.parse(body);
  const context = JSON.stringify(history);
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (compatible) {
    const test = context.includes("DSB_TEST_BRIDGE") && !context.includes("Generate the session title");
    if (test) chatCalls++;
    const id = randomUUID();
    for (const [delta, reason] of [
      [{ role: "assistant", content: test ? "DSB_BRIDGE_OK" : "DSH CI" }, null],
      [{}, "stop"],
    ]) {
      res.write("data: " + JSON.stringify({
        id, model: "bot-test", object: "chat.completion.chunk", created: 1,
        choices: [{ index: 0, delta, finish_reason: reason }],
      }) + "\n\n");
    }
    return res.end("data: [DONE]\n\n");
  }
  if (context.includes("DSB_PERMISSION_") && !context.includes("Generate the session title")) {
    const marker = context.includes("DSB_PERMISSION_ALLOW") ? "ALLOW" : "DENY";
    const count = (decisions.get(marker) ?? 0) + 1;
    decisions.set(marker, count);
    return res.end(messages("PERMISSION_RESULT_" + marker, false, count === 1 ? "inventory-" + marker : undefined));
  }
  if (context.includes("DSB_TEST_SHARED") && !context.includes("Generate the session title")) {
    questionCalls++;
    return res.end(messages("DSB_SHARED_REPLY", questionCalls === 1));
  }
  if (!context.includes("DSB_TEST_BEGIN") || context.includes("Generate the session title")) {
    return res.end(messages("DSH CI"));
  }
  workCalls++;
  if (context.includes("DSB_TEST_WAIT")) {
    paused = true;
    res.write(": hold\n\n");
    return;
  }
  const continuation = context.includes("DSB_TEST_CONTINUE") && context.includes("DSB_RESULT_ONE");
  res.end(messages(continuation ? "DSB_RESULT_TWO" : "DSB_RESULT_ONE"));
});
await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));

const options = {
  workspace, home: join(root, "profile"), nodeBin: process.execPath,
  dshBin: resolve(process.env.DSH_BIN ?? ".tmp/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"),
  modelBaseUrl: "http://127.0.0.1:" + server.address().port, modelToken: token, model,
};
let host = createDshHost(options);

async function waitFor(sessionId, predicate, description) {
  const end = Date.now() + 60_000;
  let status;
  do {
    status = await host.status(sessionId);
    assert.ok(!JSON.stringify(status).includes(token), "DSH returned a gateway credential");
    if (predicate(status)) return status;
    if (status.outcome === "failed") break;
    await delay(300);
  } while (Date.now() < end);
  const kinds = status.events.map(event => event.kind).slice(-8).join(",");
  throw new Error("DSH " + description + " failed; recent events " + kinds
    + ", model calls " + workCalls + ", rejected " + rejected);
}

async function verifyIndependentViewer(sessionId, marker) {
  const url = new URL(await host.loginUrl(sessionId));
  assert.equal(url.hostname, "127.0.0.1");
  const auth = await fetch(url, { redirect: "manual" });
  assert.equal(auth.status, 303);
  const cookie = auth.headers.get("set-cookie").split(";", 1)[0];
  const view = await fetch(url.origin, { headers: { cookie }, redirect: "error" });
  assert.equal(view.status, 200);
  assert.match(view.headers.get("content-type"), /html/);
  assert.ok((await view.text()).includes("<script"), "Expected the native DSH Web entry");
  const method = "session/page";
  const page = await fetch(url.origin + "/api/" + method, {
    method: "POST", headers: { cookie, "content-type": "application/json" }, redirect: "error",
    body: JSON.stringify({
      type: "client-request", method, rpcId: randomUUID(),
      payload: { args: { request: { address: { kind: "session", sessionId }, maxMessages: 20 } } },
    }),
  });
  const { result } = await page.json();
  assert.ok(result.ok && result.value.records.some(({ event }) => event.type === "assistant/message"
    && event.data.message.content.some(part => part.type === "text" && part.text.includes(marker))),
  "The independent DSH viewer could not read the same Session");
}

try {
  const [a, b] = await Promise.all([host.start(), host.start()]);
  assert.ok(a.workspaceId && a.workspaceId === b.workspaceId);
  const { sessionId } = await host.create({ title: "DeepSeek Bot CI" });
  await assert.rejects(host.status(randomUUID()), /outside selected/);
  const first = { sessionId, requestId: randomUUID(), text: "DSB_TEST_BEGIN" };
  const receipts = await Promise.all([host.prompt(first), host.prompt(first)]);
  assert.ok(receipts.every(receipt => receipt.accepted));
  const initial = await waitFor(sessionId, status => status.outcomeRequestId === first.requestId, "initial submit");
  assert.equal(initial.outcome, "completed");
  assert.equal(initial.output, "DSB_RESULT_ONE");
  assert.equal(initial.events.filter(e => e.kind === "user/message").length, 1);
  await host.prompt(first);
  await verifyIndependentViewer(sessionId, "DSB_RESULT_ONE");
  assert.equal(workCalls, 1, "A duplicate prompt was executed");
  console.log("Real DSH Web profile and Session Controller accepted one prompt and verified a second authenticated reader");

  const next = { sessionId, requestId: randomUUID(), text: "DSB_TEST_CONTINUE" };
  await host.prompt(next);
  const continued = await waitFor(sessionId, status => status.outcomeRequestId === next.requestId, "continuation");
  assert.equal(continued.output, "DSB_RESULT_TWO");
  const changed = await host.status(sessionId, initial.cursor);
  assert.ok(changed.events.length && changed.events.every(item => item.seq > initial.cursor));
  assert.equal(workCalls, 2);
  console.log("DSH continued in the same Session with durable request identity and cursor");

  const blocked = { sessionId, requestId: randomUUID(), text: "DSB_TEST_WAIT" };
  await host.prompt(blocked);
  await waitFor(sessionId, status => paused && status.running && status.activeRequestId === blocked.requestId, "active turn");
  await host.cancel(sessionId);
  const cancelled = await waitFor(sessionId, status => status.outcomeRequestId === blocked.requestId, "cancel");
  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(rejected, 0);
  await host.close();
  host = createDshHost(options);
  const restored = await host.status(sessionId);
  assert.ok(restored.events.some(event => event.requestId === next.requestId && event.kind === "turn/end"));
  assert.equal(workCalls, 3);
  console.log("DSH stopped the current turn and restored the same workspace without resubmitting");
  await host.close();

  host = createDshHost({
    ...options, home: join(root, "compatible-profile"), model: "bot-test",
    protocol: "openai", modelBaseUrl: options.modelBaseUrl + "/v1",
  });
  const compatible = await host.create({ title: "Local bridge CI" });
  const requestId = randomUUID();
  await host.prompt({ sessionId: compatible.sessionId, requestId, text: "DSB_TEST_BRIDGE" });
  const custom = await waitFor(compatible.sessionId, state => state.outcomeRequestId === requestId, "local model alias");
  assert.equal(custom.output, "DSB_BRIDGE_OK");
  assert.equal(chatCalls, 1);
  assert.equal(rejected, 0);
  console.log("Real DSH completed through a temporary OpenAI-compatible provider on loopback");
  await host.close();

  host = createDshHost({ ...options, home: join(root, "dynamic-profile"), model: "deepseek-v4-flash" });
  const task = await host.create({ title: "Shared question" });
  const url = new URL(await host.loginUrl(task.sessionId));
  const auth = await fetch(url, { redirect: "manual" });
  assert.equal(auth.status, 303);
  const other = await watchInteractions({
    origin: url.origin, cookie: auth.headers.get("set-cookie").split(";", 1)[0],
    owned: id => id === task.sessionId, signal: AbortSignal.timeout(90_000),
  });
  try {
    const promptId = randomUUID();
    await host.prompt({ sessionId: task.sessionId, requestId: promptId, text: "DSB_TEST_SHARED" });
    const question = await waitFor(task.sessionId, state =>
      state.requests.length === 1 && other.requests(task.sessionId).length === 1, "shared DSH question");
    assert.equal(question.requests[0].kind, "question");
    assert.ok(question.requests[0].text.includes("Which format?"));
    const remote = other.requests(task.sessionId)[0];
    await other.respond(task.sessionId, remote.id, "JSON");
    const reply = await waitFor(task.sessionId, state => state.outcomeRequestId === promptId && !state.requests.length, "remote answer");
    assert.equal(reply.output, "DSB_SHARED_REPLY");
    await assert.rejects(host.respond(task.sessionId, question.requests[0].id, "CSV"), /expired/);
    assert.equal(questionCalls, 2);
    console.log("Real DSH dynamic model and two owner clients shared a tool question with a single accepted answer");

    for (const marker of ["DENY", "ALLOW"]) {
      const requestId = randomUUID();
      await host.prompt({ sessionId: task.sessionId, requestId, text: "DSB_PERMISSION_" + marker });
      const waiting = await waitFor(task.sessionId, state =>
        state.activeRequestId === requestId && state.requests[0]?.kind === "approval"
          && other.requests(task.sessionId)[0]?.kind === "approval", "two-party plugin inventory approval");
      const card = waiting.requests[0];
      const peer = other.requests(task.sessionId)[0];
      assert.ok(card.approvalId && card.text.includes("plugin_manager"));
      if (marker === "ALLOW") await host.respond(task.sessionId, card.id, "allow");
      else await other.respond(task.sessionId, peer.id, "deny");
      const settled = await waitFor(task.sessionId, state => state.outcomeRequestId === requestId
        && !state.requests.length && !other.requests(task.sessionId).length, "single approval settlement");
      const audit = settled.events.filter(e => e.approvalId === card.approvalId && e.kind === "approval/decided");
      assert.equal(audit.length, 1);
      assert.equal(audit[0].ok, marker === "ALLOW");
      assert.equal(decisions.get(marker), 2);
      await assert.rejects(host.respond(task.sessionId, card.id, "deny"), /expired/);
      await assert.rejects(other.respond(task.sessionId, peer.id, "allow"), /expired/);
    }
    console.log("DSH tool approval audit matched both owner clients, one denial and one one-shot inventory grant");
  } finally {
    other.close();
  }
} finally {
  await host.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
