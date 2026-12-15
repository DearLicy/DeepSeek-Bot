import { createServer } from "node:http";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../../../scripts/control-omb.ts";
import { fixtureApi } from "../../../scripts/testing/preview-fixture.ts";
import type { MemoryScope, ScopedNotes, ScopeChange } from "../../../shared/memory-scopes.ts";
import { isTitleCall } from "../../testing/title-call.ts";

// 真实服务端、原记忆文件、真实发送和频道路由。只有模型厂商以回环服务替代。
it("个人工作记忆仅向明确授权的频道发送选中的原文，撤回后下一个提示不再携带它", async () => {
  const upstream: string[] = [];
  const provider = createServer(async (req, res) => {
    if (req.url === "/v1/models") return res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ data: [{ id: "scope-model" }] }));
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    let text = "";
    req.setEncoding("utf8");
    for await (const chunk of req) text += chunk;
    const request = JSON.parse(text);
    if (request.stream === true && !isTitleCall(text)) upstream.push(JSON.stringify(request.messages));
    if (!request.stream) return res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "记忆检查" }, finish_reason: "stop" }] }));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"choices":[{"index":0,"delta":{"content":"已核对"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const addr = provider.address();
  if (!addr || typeof addr === "string") throw new Error("模型服务未取得测试端口。");
  const fixture = await launchVerificationServer().catch(error => { provider.close(); throw error; });
  const api = fixtureApi(fixture.info.url);
  try {
    await api("PUT", "/api/config", {
      openaiCompat: { url: "http://127.0.0.1:" + addr.port + "/v1", key: "local-memory-fixture" },
      instances: { openaiCompat: { driver: "openai-compat" } },
    });
    const modelSelection = { instanceId: "openaiCompat", model: "scope-model" };
    const { bot } = await api("POST", "/api/bots", { name: "工程师", modelSelection });
    const { bot: peer } = await api("POST", "/api/bots", { name: "研究员", modelSelection });
    const { group } = await api("POST", "/api/groups", {
      name: "设计讨论", memberIds: [bot.id, peer.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    });
    const route = "/api/work/bots/" + bot.id + "/threads/" + bot.threadId + "/memory";
    let state: ScopedNotes = await api("GET", route);
    const update = async (scope: MemoryScope, change: ScopeChange) => {
      const revision = state.scopes.find(row => row.scope === scope)!.revision;
      state = await api("PATCH", route, { scope, revision, ...change });
    };
    const deliver = async (room: boolean, marker: string) => {
      const offset = upstream.length;
      const path = room ? "/api/groups/" + group.id : "/api/bots/" + bot.id;
      await api("POST", path + "/messages", { text: "工程师，核对这次任务 " + marker });
      const received = () => upstream.slice(offset).find(text => text.includes(marker));
      await expect.poll(received, { timeout: 20_000 }).toBeDefined();
      await expect.poll(async () => {
        const { bots } = await api("GET", "/api/bots?messages=1");
        return bots.some((item: { id: string; busy?: boolean }) => item.id === bot.id && !item.busy);
      }, { timeout: 20_000 }).toBe(true);
      return received()!;
    };
    const all = "global-79M", personal = "private-bot-16N", secret = "private-thread-47Z", excerpt = "open-assembly-83J";
    await update("global", { action: "save", text: all });
    await update("bot", { action: "save", text: "- " + personal });
    await update("thread", { action: "save", text: secret + "\n" + excerpt });
    const direct = await deliver(false, "check-personal-11");
    for (const value of [all, personal, secret, excerpt]) expect(direct.includes(value), "个人会话未收到已启用的记忆").toBe(true);
    const first = await deliver(true, "check-before-21");
    for (const value of [all, personal, secret, excerpt]) expect(first.includes(value), "授权前频道不应看见记忆").toBe(false);
    const channel = state.channels.find(item => item.id === group.id)!;
    await update("thread", { action: "share", channelId: channel.id, audience: channel.audience, excerpt });
    const authorized = await deliver(true, "check-after-31");
    expect(authorized.includes(excerpt)).toBe(true);
    for (const value of [all, personal, secret]) expect(authorized.includes(value), "频道只能收到已授权的片段").toBe(false);
    await update("thread", { action: "revoke", channelId: group.id });
    const revoked = await deliver(true, "check-revoked-41");
    for (const value of [all, personal, secret, excerpt]) expect(revoked.includes(value), "取消授权后频道不应看见记忆").toBe(false);
    await update("bot", { action: "disable" });
    await update("thread", { action: "disable" });
    const disabled = await deliver(false, "check-disabled-51");
    expect(disabled.includes(all)).toBe(true);
    for (const value of [personal, secret, excerpt]) expect(disabled.includes(value), "个人会话不应继续收到已停用的记忆").toBe(false);
  } finally {
    await fixture.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
}, 120_000);
