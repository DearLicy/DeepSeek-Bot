import { expect, it } from "vitest";
import { launchVerificationServer } from "../../scripts/control-omb.ts";

// 通过原服务门禁和路由，不启动引擎、不发送历史消息。
it("真实宿主只接纳本机原生页面，导入后原消息接口可读，撤销后备份仍可恢复", async () => {
  const app = await launchVerificationServer({});
  const { url } = app.info;
  const endpoint = "/api/chat-transfer";
  const api = async (body?: object, path = endpoint) => {
    const response = await fetch(url + path, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", origin: url, "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    expect(response.status, path).toBe(200);
    return await response.json() as any;
  };
  try {
    const untrusted = await fetch(url + endpoint, { headers: { origin: url }, signal: AbortSignal.timeout(10_000) });
    expect(untrusted.status).toBe(403);
    await untrusted.body?.cancel();
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/FOkAAAAASUVORK5CYII=";
    const file = { name: "图标.png", base64: png, size: Buffer.from(png, "base64").length, mime: "image/png" };
    const session = {
      id: "prior", title: "迁移样本", createdAt: 10, updatedAt: 22, messages: [
        { role: "user", at: 16, text: "介绍一下项目", files: [file] },
        { role: "assistant", at: 22, text: "这是一条导入记录", files: [] },
      ],
    };
    const offer = { action: "preview", archive: { version: 1, sessions: [session] } };
    const first = await api(offer);
    expect(first.summary).toEqual({ sessions: 1, messages: 2, files: 1, missing: 0, duplicates: 0 });
    expect(await api()).toEqual({});
    const { backupId, threadId } = await api({ action: "confirm", token: first.token });
    const result = await api(undefined, "/api/threads/" + threadId + "/messages?limit=10");
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].text).toContain("图标.png");
    expect(result.messages[1]).toMatchObject({ role: "bot", text: "这是一条导入记录" });
    expect((await api(offer)).summary).toMatchObject({ duplicates: 1, sessions: 0 });
    expect(await api()).toEqual({ backupId, canUndo: true });
    expect(await api({ action: "undo", backupId, approved: true })).toEqual({ ok: true });
    expect(await api()).toEqual({ backupId, canUndo: false });
    const archive = await api({ action: "backup", backupId });
    expect(archive.sessions[0].messages[0].files[0]).toEqual(file);
    expect((await api({ action: "preview", archive })).summary).toEqual(first.summary);
  } finally {
    await app.close();
  }
}, 100_000);
