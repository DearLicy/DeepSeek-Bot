// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { relayEventSource, serverFetch, setRelayLink } from "../lib/relay-server";
import {
  forgetThisBrowser, isLocalPages, joinPages, pagesConnection, pagesPairedLink,
  pairedPage, parsePairingPaste, takeEndedPairing,
} from "./client";
import { dropPairing, loadTicket, readPairing, serviceOrigin, storePairing, type Pairing } from "./storage";

const row: Pairing = {
  id: "00000000-1111-4222-9333-444444444444", server: "https://my.example.test",
  label: "我的浏览器", botId: "engineer", threadId: "thread-A", expiresAt: Date.now() + 3600_000, remember: false, view: false,
};
const token = "omb_sess_" + "j".repeat(43);
const code = "7KQ2-M9XD-H4TP";
const reload = vi.fn();
const network = vi.fn<typeof fetch>();
const controller = () => new AbortController();
const join = () => joinPages({ code, server: row.server, label: row.label, remember: false }, controller().signal);

async function connect(current: Pairing = row) {
  await storePairing(current, token);
  const link = pagesPairedLink()!;
  setRelayLink(link);
  return link;
}

beforeEach(() => {
  vi.stubEnv("VITE_DEEPSEEK_PAGES", "1");
  vi.stubGlobal("fetch", network);
  vi.spyOn(window.location, "reload").mockImplementation(reload);
  sessionStorage.clear();
  localStorage.clear();
});
afterEach(() => {
  setRelayLink(null);
  network.mockReset();
  reload.mockReset();
  sessionStorage.clear();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("网页配对的设备凭据", () => {
  it("支持整段粘贴，拒绝路径、用户信息、网址参数及 HTTP", () => {
    expect(parsePairingPaste(row.server + "/\n" + code)).toEqual({ server: row.server, code: "7KQ2M9XDH4TP" });
    for (const raw of [
      "http://service.test", "https://a.test/secret", "https://a.test#code", "https://user:word@a.test",
      "https://a.test?code=x", "https://a.test\\@b.test", "http:example.test", "file:///x",
    ]) expect(serviceOrigin(raw)).toBe("");
    expect(parsePairingPaste(row.server + "\n" + token)).toBeUndefined();
  });

  it("过期或格式错误的记录不能生效，令牌与服务器地址绑定", async () => {
    await expect(storePairing({ ...row, expiresAt: Date.now() - 1 }, token)).rejects.toThrow();
    await expect(storePairing({ ...row, id: "other" }, token)).rejects.toThrow();
    await expect(storePairing(row, "invalid")).rejects.toThrow();
    await storePairing(row, token);
    await expect(loadTicket({ ...row, server: "https://other.example.test" })).rejects.toThrow();
    await dropPairing({ ...row, id: "00000000-1111-4222-9333-555555555555" });
    expect(readPairing()).toEqual(row);
    await dropPairing(row);
    expect(readPairing()).toBeUndefined();
    expect(sessionStorage.length).toBe(0);
  });

  it("短码只在一次请求体里发送，默认关闭持久化，未配对时不泄露本地 API Key", async () => {
    localStorage.setItem("unrelated", "my-local-model-key");
    network.mockResolvedValueOnce(Response.json({ ...row, token }));
    await join();
    expect(network).toHaveBeenCalledTimes(1);
    const [target, init] = network.mock.calls[0];
    expect(target).toBe(row.server + "/api/pages/exchange");
    expect(init).toMatchObject({ credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
    expect(JSON.parse(String(init?.body))).toEqual({ code: "7KQ2M9XDH4TP", label: row.label });
    expect(readPairing()).toEqual(row);
    expect(localStorage.length).toBe(1);
    expect(reload).toHaveBeenCalledOnce();
    const link = pagesPairedLink()!;
    setRelayLink(link);
    expect(pairedPage()).toEqual(row);
    expect(isLocalPages()).toBe(false);
    await forgetThisBrowser();
    expect(isLocalPages()).toBe(true);
    expect(readPairing()).toBeUndefined();
    expect(localStorage.getItem("unrelated")).toBe("my-local-model-key");
  });

  it("错误、拒绝或异常响应不会把服务器诊断或凭据显示给用户", async () => {
    network.mockResolvedValueOnce(Response.json({ error: token }, { status: 429 }));
    await expect(join()).rejects.toThrow("尝试过于频繁");
    network.mockResolvedValueOnce(Response.json({ token: "unknown" }));
    await expect(join()).rejects.toThrow("未返回有效的设备凭据");
    network.mockRejectedValueOnce(new Error(token));
    await expect(join()).rejects.toThrow("连接失败，请检查 HTTPS 地址");
    expect(readPairing()).toBeUndefined();
    expect(reload).not.toHaveBeenCalled();
  });

  it("短码已兑换但记录缺少作用域时主动撤销设备", async () => {
    network.mockResolvedValueOnce(Response.json({ id: row.id, token })).mockResolvedValueOnce(Response.json({ ok: true }));
    await expect(join()).rejects.toThrow("浏览器未能保存配对");
    expect(network.mock.calls[1][0]).toBe(row.server + "/api/pages/session");
    expect(network.mock.calls[1][1]?.method).toBe("DELETE");
    expect(readPairing()).toBeUndefined();
  });
});

describe("配对后沿用原请求与事件通道", () => {
  it("传递 SSE 流和令牌，丢弃上游其他请求头及旧会话标识", async () => {
    const link = await connect();
    network.mockResolvedValueOnce(Response.json({ bots: [] }));
    await serverFetch("/api/bots?messages=200&open=old", { headers: { authorization: "wrong", "X-Private": "private" } });
    const [target, init] = network.mock.calls[0];
    expect(String(target)).toBe(row.server + "/api/bots?messages=200&open=thread-A");
    const headers = new Headers(init?.headers);
    expect(headers.has("X-Private")).toBe(false);
    expect(headers.get("authorization") === "Bearer " + token).toBe(true);
    expect(init?.credentials).toBe("omit");
    network.mockResolvedValueOnce(new Response("id: 7\ndata: 消息\n\n", { headers: { "content-type": "text/event-stream" } }));
    const source = relayEventSource(link, "/api/events");
    const handle = vi.fn();
    source.onmessage = handle;
    await vi.waitFor(() => expect(handle).toHaveBeenCalledWith({ data: "消息", lastEventId: "7" }));
    expect(pagesConnection()).toBe("online");
    source.close();
  });

  it("网页无需把无授权的功能、其他会话或配置转发给宿主", async () => {
    const link = await connect();
    for (const path of ["/api/routines", "/api/webhooks", "/api/notifications", "/api/live/call"]) {
      expect((await link.fetch(path)).status).toBe(200);
    }
    for (const path of ["//other.example.test/api/bots", "/api/bots/other", "/api/bots?code=wrong", "/api/work/engines/dsh/install",
      "/api/pages/devices", "/api/threads/other/messages", "https://my.example.test/api/bots"]) {
      expect((await link.fetch(path)).status).toBe(403);
    }
    for (const path of ["/api/config", "/api/instances", "/api/bots/engineer/messages", "/api/work/bots/engineer/threads/thread-A/preview"]) {
      expect((await serverFetch(path, { method: "POST", body: JSON.stringify({ threadId: "other" }) })).status).toBe(403);
    }
    expect(network).not.toHaveBeenCalled();
    network.mockResolvedValueOnce(Response.json({ ok: true }));
    const message = JSON.stringify({ text: "继续", threadId: row.threadId });
    await serverFetch("/api/bots/engineer/messages", { method: "POST", body: message });
    expect(new TextDecoder().decode(network.mock.calls[0][1]?.body as Uint8Array)).toBe(message);
  });

  it("主机另行授予画面访问后可以请求当前会话预览", async () => {
    const link = await connect({ ...row, view: true });
    network.mockResolvedValueOnce(Response.json({ ready: false }));
    const answer = await link.fetch("/api/work/bots/engineer/threads/thread-A/preview", { method: "POST" });
    expect(answer.status).toBe(200);
    expect(network).toHaveBeenCalledOnce();
  });

  it("原保存按钮只转发当前消息的成果引用，不探测目录、不传本机路径", async () => {
    await connect();
    const file = "/api/threads/thread-A/messages/first/file";
    const path = "work-result/first/" + encodeURIComponent("工作成果 #1.md");
    const post = (url: string, data: unknown) => serverFetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    });
    for (const url of [file + "?media=link", file.replace("first", "other"), file.replace("thread-A", "other"), "/api/attachments"]) {
      expect((await post(url, { path })).status).toBe(403);
    }
    for (const data of [{ path: "/private/report.md" }, { path: "file:///private/report.md" },
      { path: "work-result/first/..%2Freport.md" }, { path: "work-result/first/%5Creport.md" },
      { path: "work-result/first/.." }, { path: "work-result/first/%" },
      { path, allowOutsideWorkspace: true }, { path, entry: "report.md" }, { path, media: true }]) {
      expect((await post(file, data)).status).toBe(403);
    }
    expect((await serverFetch(file)).status).toBe(403);
    for (const payload of [{ text: '<attached-file path="/private/report.md" />' }, { text: "上传", attachments: [path] }]) {
      expect((await post("/api/bots/engineer/messages", { ...payload, threadId: row.threadId })).status).toBe(403);
    }
    expect(network).not.toHaveBeenCalled();
    for (const data of [{ path, listFolder: true }, { path }]) {
      network.mockResolvedValueOnce(new Response("完整文件"));
      expect(await (await post(file, data)).text()).toBe("完整文件");
      const [url, request] = network.mock.calls.at(-1)!;
      expect(String(url)).toBe(row.server + file);
      expect(request?.method).toBe("POST");
      expect(new TextDecoder().decode(request?.body as Uint8Array)).toBe(JSON.stringify({ path }));
    }
    expect(network).toHaveBeenCalledTimes(2);
  });

  it("临时网络中断时保留配对，撤销后旧请求不能改由本地执行", async () => {
    const link = await connect();
    network.mockRejectedValueOnce(new Error("network"));
    await expect(link.fetch("/api/config")).rejects.toThrow("暂时无法连接个人服务");
    expect(pagesConnection()).toBe("offline");
    expect(readPairing()).toEqual(row);
    network.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    expect((await link.fetch("/api/bots")).status).toBe(403);
    expect(readPairing()).toEqual(row);
    network.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    await expect(link.fetch("/api/config")).rejects.toMatchObject({ name: "AbortError" });
    expect(takeEndedPairing()).toBe(true);
    expect(takeEndedPairing()).toBe(false);
    expect(readPairing()).toBeUndefined();
    expect(reload).toHaveBeenCalledOnce();
    await expect(link.fetch("/api/bots")).rejects.toMatchObject({ name: "AbortError" });
    expect(network).toHaveBeenCalledTimes(3);
  });

  it("原生应用不会从网页配对存储接管请求", async () => {
    await storePairing(row, token);
    vi.stubEnv("VITE_DEEPSEEK_PAGES", "");
    expect(pagesPairedLink()).toBeUndefined();
    expect(isLocalPages()).toBe(false);
  });
});
