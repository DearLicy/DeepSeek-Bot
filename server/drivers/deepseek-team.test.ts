import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../../scripts/control-omb.ts";
import { DEEPSEEK_ROLES } from "../../shared/deepseek-roles.ts";
import type { RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { readHandoffs } from "../testing/handoff-rows.ts";
import { freePortBlock } from "../testing/ports.ts";
import { openSse } from "../testing/sse.ts";
import { createDeepSeekTeam } from "./deepseek-team.ts";

it("访客、跨地点、未授权、工具范围被收窄、当前任务与授权不匹配时不提供接力", async () => {
  const env = { OMB_BOT_ID: "office", OMB_THREAD_ID: "public", OMB_COMMS_TOKEN: randomUUID(), OMB_HARNESS_URL: "http://127.0.0.1:9" };
  const deepseekTeam = { env, peers: [{ id: "coder", name: "工程师" }], messageId: randomUUID() };
  const turn: SendTurnInput = { text: "@工程师 请核查", botId: "office", threadId: "public", deepseekTeam };
  const events: RuntimeEvent[] = [];
  const team = createDeepSeekTeam(event => { events.push(event); });
  const base = () => ({ provider: "deepseekOfficial" as const, threadId: turn.threadId, turnId: "turn", eventId: randomUUID(), createdAt: new Date().toISOString() });
  const abort = new AbortController();
  const grant = (fields: Partial<SendTurnInput>) => team.grant({ ...turn, ...fields }, base, abort.signal, "fixture-only");
  for (const change of [
    { guestConfined: true }, { linkLimited: true }, { ephemeral: true }, { threadId: "private" }, { botId: "another" },
    { deepseekTeam: undefined }, { toolScope: { allow: [] } }, { toolScope: { deny: ["mcp:agents:coordinate_bots"] } },
  ] as Partial<SendTurnInput>[]) expect(grant(change)).toBeUndefined();
  const run = grant({ approvalMode: "full" })!;
  const send = (input: Record<string, unknown>) => run({ id: randomUUID(), name: "coordinate_bots", input });
  const payload = { bot_ids: ["coder"], message: "核查公开编号" };
  for (const fields of [
    { bot_ids: ["other"] }, { bot_ids: ["coder", "research"] }, { in_my_folder: true }, { files: ["private"] },
    { group_id: "another" }, { message: env.OMB_COMMS_TOKEN }, { message: "fixture-only" }, { thread: "standing" },
  ]) expect((await send({ ...payload, ...fields })).is_error).toBe(true);
  expect(events).toHaveLength(0);
  const pending = send(payload);
  const request = events[0]!;
  expect(request).toMatchObject({ type: "request.opened", requiresExplicitApproval: true, summary: expect.stringContaining(payload.message) });
  expect((await send(payload)).is_error).toBe(true);
  expect(events).toHaveLength(1);
  expect(await team.respondToRequest("private", request.requestId!, { behavior: "allow" })).toBe("unavailable");
  abort.abort();
  expect((await pending).is_error).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: "request.resolved", behavior: "deny", source: "unavailable" });
  expect(await team.respondToRequest("public", request.requestId!, { behavior: "allow" })).toBe("unavailable");
});

it("审批过程中撤销了队友的访问权，旧卡片即便获批也不再转交", async () => {
  const calls: string[] = [];
  const port = await freePortBlock([0]);
  const internal = createServer((req, res) => {
    calls.push(req.url!);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ bots: [] }));
  });
  await new Promise<void>(resolve => internal.listen(port, "127.0.0.1", resolve));
  try {
    const env = { OMB_BOT_ID: "office", OMB_THREAD_ID: "direct", OMB_COMMS_TOKEN: randomUUID(), OMB_HARNESS_URL: "http://127.0.0.1:" + port };
    const events: RuntimeEvent[] = [];
    const team = createDeepSeekTeam(event => { events.push(event); });
    const run = team.grant({
      threadId: "direct", botId: "office", text: "@工程师 请核查",
      deepseekTeam: { env, peers: [{ id: "coder", name: "工程师" }], messageId: randomUUID() },
    }, () => ({ provider: "deepseekOfficial", threadId: "direct", eventId: randomUUID(), createdAt: new Date().toISOString() }),
    new AbortController().signal, "fixture-only")!;
    const pending = run({ id: "action", name: "coordinate_bots", input: { bot_ids: ["coder"], message: "请核查" } });
    expect(calls).toHaveLength(0);
    expect(await team.respondToRequest("direct", events[0]!.requestId!, { behavior: "allow" })).toBe("allowed-once");
    expect(await pending).toMatchObject({ is_error: true, content: expect.stringContaining("权限已变更") });
    expect(calls).toEqual(["/api/internal/agents?self=office"]);
  } finally {
    internal.closeAllConnections();
    await new Promise<void>(resolve => internal.close(() => resolve()));
  }
});

const frame = (data: object) => "data: " + JSON.stringify(data) + "\n\n";
const reply = (block: Record<string, unknown>) => frame({ type: "content_block_start", index: 0, content_block: block }) +
  frame({ type: "content_block_stop", index: 0 }) +
  frame({ type: "message_delta", delta: { stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn" } }) +
  frame({ type: "message_stop" });
const text = (value: string) => reply({ type: "text", text: value });
const tool = (name: string, input: object) => reply({ type: "tool_use", name, id: randomUUID(), input });

// 除官方厂商由回环 HTTP 响应模拟外，三位角色均运行真实宿主、官方驱动、原版审批卡和 MCP 委派。
it("官方渠道仅按点选名单和逐次批准交接，依次接收工程师与研究员的回执，重发只执行一次", async () => {
  const port = await freePortBlock([0, 1, 2]);
  const origin = "http://127.0.0.1:" + port;
  const home = await mkdtemp(join(tmpdir(), "omb-team-"));
  const key = "sk-" + randomUUID().replaceAll("-", "");
  const privateNote = "独立会话-" + randomUUID();
  const publicNote = "公开编号-" + randomUUID();
  const observations: { roster: unknown[]; tools: string[][]; children: string[]; errors: string[] } = {
    roster: [], tools: [], children: [], errors: [],
  };
  let phase = "私聊";
  const upstream = createServer(async (req, res) => {
    if (req.url === "/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "deepseek-flash", input_modalities: ["text"], effort: { supported_levels: ["high"] } }] }));
      return;
    }
    if (req.url !== "/anthropic/v1/messages") { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    const raw = Buffer.concat(chunks).toString("utf8");
    if (req.headers["x-api-key"] !== key) observations.errors.push("官方渠道凭据未沿用");
    const input = JSON.parse(raw);
    if (raw.includes(key)) observations.errors.push("请求正文出现官方密钥");
    if (raw.includes("OMB_COMMS_TOKEN")) observations.errors.push("请求正文出现宿主授权环境");
    if (phase !== "私聊" && raw.includes(privateNote)) {
      const where = JSON.stringify(input.system ?? "").includes(privateNote) ? "系统提示" : "消息正文";
      observations.errors.push(phase + "的" + where + "包含其他会话隐私");
    }
    const names: string[] = input.tools.map((item: { name: string }) => item.name);
    const last = input.messages.at(-1)?.content;
    const result = Array.isArray(last) && last[0]?.type === "tool_result" ? last[0] : undefined;
    const value = JSON.stringify(last ?? "");
    let answer: string;
    if (names.includes("coordinate_bots")) {
      observations.tools.push(names);
      if (!result) answer = tool("list_bots", {});
      else if (result.content.startsWith("{")) {
        const { bots } = JSON.parse(result.content);
        observations.roster.push(bots);
        answer = tool("coordinate_bots", { bot_ids: [bots[0]?.id], message: "请核验-" + phase + "-" + publicNote });
      } else answer = text(result.is_error ? "未发出-" + phase : "已提交-" + phase);
    } else if (value.includes("核验回执-" + phase)) {
      answer = text("已汇总-" + phase);
    } else if (value.includes("请核验-" + phase + "-" + publicNote)) {
      observations.children.push(phase);
      answer = text("核验回执-" + phase);
    } else answer = text("普通答复-" + phase);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(answer);
  });
  await mkdir(join(home, "tmp"));
  await writeFile(join(home, "config.json"), JSON.stringify({
    features: { smartSetupChoices: false }, deepseek: { key }, instances: { deepseekOfficial: { driver: "deepseekOfficial", config: {} } },
  }));
  await new Promise<void>(resolve => upstream.listen(port + 2, "127.0.0.1", resolve));
  const env = { ...verificationServerEnvironment({}, home, port), DSB_TEAM_TEST_UPSTREAM: "http://127.0.0.1:" + (port + 2),
    OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0" };
  const child = spawn(process.execPath, ["--import", "./migration/roles-upstream.mjs", ...verificationServerArgs(env)], {
    env, stdio: "ignore",
  });
  const api = async (path: string, body?: object, method = body ? "POST" : "GET") => {
    const response = await fetch(origin + path, { method, headers: { origin, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
    expect(response.ok, method + " " + path + " " + response.status).toBe(true);
    return await response.json() as any;
  };
  let stream: Awaited<ReturnType<typeof openSse>> | undefined;
  try {
    await vi.waitFor(async () => { expect((await api("/api/health")).app).toBe("openmausbot"); }, { timeout: 30_000, interval: 150 });
    stream = await openSse(origin + "/api/events");
    const section = "官方接力";
    const modelSelection = { instanceId: "deepseekOfficial", model: "deepseek-flash", effort: "none" };
    const create = async (id: string) => {
      const role = DEEPSEEK_ROLES.find(item => item.id === id)!;
      const { bot } = await api("/api/bots", { name: role.name, section, modelSelection, useDefaults: false });
      await api("/api/bots/" + bot.id, { soul: role.soul, approvalMode: "ask" }, "PATCH");
      return { id: bot.id as string, name: role.name, threadId: bot.threadId as string };
    };
    const office = await create("office"), coder = await create("coder"), research = await create("research");
    await api("/api/bots/" + office.id, { chiefOfStaff: true, managedSections: [section], acknowledgePeerScope: true }, "PATCH");
    const send = "/api/bots/" + office.id + "/messages";
    const settle = async (thread: string, line: string) => {
      await stream!.until(event => event.kind === "message" && event.threadId === thread && event.message?.text === line, 25_000);
      const state = await runControlOmb(["wait", "--bot", office.id, "--task", thread, "--timeout", "20", "--url", origin]) as { status: string };
      expect(state.status).toBe("settled");
    };
    await api(send, { text: privateNote, threadId: office.threadId, sendId: randomUUID() });
    await settle(office.threadId, "普通答复-" + phase);
    const { task } = await api("/api/bots/" + office.id + "/tasks", { title: "受托核验", approvalMode: "ask" });
    const threadId = task.threadId as string;
    phase = "未点选";
    await api(send, { text: "@工程师 仅作说明", threadId, sendId: randomUUID() });
    await settle(threadId, "普通答复-" + phase);
    expect(observations.tools).toHaveLength(0);
    const assignments = () => readHandoffs(home).filter(row => row.parentId);
    for (const [index, peer] of [coder, coder, research].entries()) {
      phase = index === 0 ? "拒绝转交" : peer.name;
      // 即使用户为这个测试任务开启完全访问，向队友发送的内容仍须逐次审批。
      if (index === 2) await api("/api/bots/" + office.id + "/tasks/" + threadId, { approvalMode: "full" }, "PATCH");
      const input = { text: "@" + peer.name + " 请核验 " + publicNote, threadId, sendId: randomUUID(), mentions: [peer.id] };
      const first = await api(send, input);
      const frame = await stream.until(event => event.kind === "message" && event.threadId === threadId &&
        event.message?.card?.requestType === "permission" && event.message.card.subtitle?.includes("请核验-" + phase), 20_000);
      const card = frame.message.card;
      expect(card.subtitle).toContain(peer.name);
      expect(card.allowSession).toBeFalsy();
      expect(assignments()).toHaveLength(Math.max(0, index - 1));
      expect(observations.roster.at(-1)).toEqual([{ id: peer.id, name: peer.name }]);
      await api("/api/threads/" + threadId + "/respond", { requestId: card.requestId, behavior: index === 0 ? "deny" : "allow" });
      await settle(threadId, (index === 0 ? "未发出-" : "已汇总-") + phase);
      const duplicate = await api(send, input);
      expect(duplicate.message.id).toBe(first.message.id);
      expect(assignments()).toHaveLength(index);
    }
    expect(assignments().map(row => row.botId)).toEqual([coder.id, research.id]);
    expect(assignments().every(row => row.status === "completed")).toBe(true);
    expect(observations.children).toEqual([coder.name, research.name]);
    expect(observations.roster).toHaveLength(3);
    for (const names of observations.tools) {
      expect(names.filter(name => !name.startsWith("deepseek_"))).toEqual(["list_bots", "coordinate_bots"]);
    }
    expect(observations.errors).toEqual([]);
  } finally {
    stream?.close();
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed;
    }
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 150_000);
