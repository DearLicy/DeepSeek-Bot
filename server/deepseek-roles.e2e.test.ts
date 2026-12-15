import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { DEEPSEEK_ROLES } from "../src/lib/deepseek-roles.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { openSse } from "./testing/sse.ts";

// 只有模型选择工具和撰写答复的行为由夹具给出。实际建档、会话、授权、委派、回执和重试均走原服务。
it("办公助手按明确授权交给工程师和研究员，保留审批，不传递另一会话或重复执行", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const plan = join(dataDir, "room-plan.json");
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { origin: url, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    expect(response.ok, method + " " + path + " " + response.status).toBe(true);
    return await response.json() as any;
  };
  const settle = async (bot: string, thread: string) => {
    const state = await runControlOmb(["wait", "--bot", bot, "--task", thread, "--timeout", "45", "--url", url]) as { status: string };
    expect(state.status).toBe("settled");
  };
  const stream = await openSse(url + "/api/events");
  try {
    const { instances } = await api("GET", "/api/instances");
    const engine = instances.find((candidate: { instanceId: string }) => candidate.instanceId === "claude");
    const modelSelection = { instanceId: engine.instanceId, model: engine.models.default };
    const section = "项目交接";
    const create = async (id: string) => {
      const role = DEEPSEEK_ROLES.find(item => item.id === id)!;
      const { bot } = await api("POST", "/api/bots", {
        name: role.name, title: role.title, description: role.description, section, modelSelection, useDefaults: false,
      });
      await api("PATCH", "/api/bots/" + bot.id, { ...role.look, soul: role.soul, approvalMode: "ask" });
      return bot as { id: string; threadId: string };
    };
    const office = await create("office"), coder = await create("coder"), research = await create("research");
    await api("PATCH", "/api/bots/" + office.id, { chiefOfStaff: true, managedSections: [section], acknowledgePeerScope: true });
    const { bots } = await api("GET", "/api/bots");
    const created = bots.filter((bot: { section: string }) => bot.section === section);
    expect(created.map((bot: { name: string }) => bot.name).sort()).toEqual(["工程师", "研究员", "办公助手"].sort());
    for (const bot of created) expect(bot.modelSelection).toMatchObject(modelSelection);

    const privateNote = "私人材料-" + randomUUID();
    const publicNote = "验收编号-" + randomUUID();
    const handoff = (bot: string, key: string, message: string) => ({
      tool: "coordinate_bots", arguments: { bot_ids: [bot], message, request_key: key, thread: "new", in_my_folder: false },
    });
    const done = "已核对公开编号并完成验收记录。";
    writeFileSync(plan, JSON.stringify({
      [office.id]: { turns: [
        { reply: "已收到私聊内容。" },
        { steps: [handoff(coder.id, "review-build", publicNote + " 请核对实现，并交给研究员核实编号。")], reply: "已交给工程师。" },
        { reply: done },
      ] },
      [coder.id]: { turns: [
        { steps: [handoff(research.id, "check-source", publicNote + " 请核实编号。")], reply: "已交给研究员核实。" },
        { reply: "工程师已收到研究员的核实记录。" },
      ] },
      [research.id]: { turns: [{ reply: "研究员核实编号一致。" }] },
    }));
    const endpoint = "/api/bots/" + office.id + "/messages";
    await api("POST", endpoint, { text: privateNote, threadId: office.threadId, sendId: randomUUID() });
    await settle(office.id, office.threadId);
    expect(readHandoffs(dataDir).filter(row => row.parentId)).toHaveLength(0);

    const { task } = await api("POST", "/api/bots/" + office.id + "/tasks", { title: "交接核实", approvalMode: "ask" });
    const input = { text: "授权工程师和研究员依次核实公开编号，只共享 " + publicNote, threadId: task.threadId, sendId: randomUUID() };
    const first = await api("POST", endpoint, input);
    await stream.until(frame => frame.kind === "message" && frame.threadId === task.threadId && frame.message?.text === done, 60_000);
    await settle(office.id, task.threadId);
    const duplicate = await api("POST", endpoint, input);
    expect(duplicate.message.id).toBe(first.message.id);
    await settle(office.id, task.threadId);

    const assignments = readHandoffs(dataDir).filter(row => row.parentId);
    expect(assignments.map(row => row.botId)).toEqual([coder.id, research.id]);
    expect(assignments[1]!.parentId).toBe(assignments[0]!.id);
    expect(assignments.every(row => row.status === "completed")).toBe(true);
    const evidence = readFileSync(plan + ".evidence.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    const work = evidence.filter(row => row.botId === coder.id || row.botId === research.id);
    expect(work.map(row => row.botId)).toEqual([coder.id, research.id, coder.id]);
    for (const row of work) {
      expect(row.permissionMode).toBe("default");
      expect(JSON.stringify([row.prompt, row.system]).includes(privateNote)).toBe(false);
      if (row.turnIndex === 0) expect(JSON.stringify([row.prompt, row.system]).includes(publicNote)).toBe(true);
    }
    expect(JSON.stringify(work.at(-1)?.prompt)).toContain("研究员核实编号一致");
    const { messages } = await api("GET", "/api/threads/" + task.threadId + "/messages?limit=100");
    expect(messages.filter((line: { sendId?: string }) => line.sendId === input.sendId)).toHaveLength(1);
    expect(messages.filter((line: { text?: string }) => line.text === done)).toHaveLength(1);
  } finally {
    stream.close();
    await fixture.close();
  }
}, 150_000);
