import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { watchInteractions } from "./interactions.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function gateway() {
  const results: unknown[] = [];
  const cookies: string[] = [];
  const reads: string[] = [];
  const cancelled: string[] = [];
  const sockets: WebSocket[] = [];
  const lifetime = new AbortController();
  const server = createServer(async (req, res) => {
    if (req.url !== "/api/$events/result" || req.method !== "POST") return res.writeHead(404).end();
    cookies.push(req.headers.cookie ?? "");
    let body = "";
    for await (const chunk of req) body += chunk;
    const { type, method, rpcId, payload } = JSON.parse(body);
    if (type !== "client-request" || method !== "$events/result" || !rpcId) return res.writeHead(400).end();
    results.push(payload.args);
    if (payload.args.eventId === "race") return;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ result: { ok: true } }));
  });
  const wss = new WebSocketServer({ server, path: "/api/remote.mux" });
  let streamId = "";
  function emit(value: unknown) {
    sockets.at(-1)!.send(JSON.stringify({ type: "item", streamId, value }));
  }
  wss.on("connection", (ws, request) => {
    sockets.push(ws);
    cookies.push(request.headers.cookie ?? "");
    ws.on("message", data => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "cancel") {
        cancelled.push(frame.streamId);
      } else if (frame.endpoint === "$events") {
        streamId = frame.streamId;
        emit({ type: "ready", clientId: "owner-" + sockets.length, host: { home: "private" } });
      } else if (frame.endpoint === "session/follow") {
        const { request } = frame.payload.args;
        reads.push(request.address.sessionId);
        if (request.activate || request.maxMessages < 32) return;
        ws.send(JSON.stringify({ type: "item", streamId: frame.streamId, value: {
          type: "snapshot", header: { id: request.address.sessionId }, cursor: 3, records: [], hasMore: true,
        } }));
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP fixture");
  cleanup.push(async () => {
    lifetime.abort();
    for (const socket of sockets) socket.terminate();
    wss.close();
    await new Promise<void>(done => {
      server.close(() => done());
      server.closeAllConnections();
    });
  });
  const host = await watchInteractions({
    origin: "http://127.0.0.1:" + address.port,
    cookie: "test=fixture-cookie",
    refreshCookie: async () => "test=renewed-cookie",
    owned: id => id === "a" || id === "b",
    signal: lifetime.signal,
  });
  return { host, results, cookies, reads, cancelled, sockets, emit, lifetime };
}

function ask(eventId: string, agentId = "a") {
  return {
    type: "waterfall", event: "approval/request", eventId, agentId,
    request: { toolName: "write", reason: "one file", displayReason: { zh: "仅一个文件" } },
  };
}

describe("DSH shared owner events", () => {
  it("only answers a scoped request once, even on repeated frames and clicks", async () => {
    const { host, emit, results, cookies } = await gateway();
    emit(ask("tool"));
    emit(ask("tool"));
    await vi.waitFor(() => expect(host.requests("a")).toHaveLength(1));
    const card = host.requests("a")[0]!;
    expect(card).toMatchObject({ kind: "approval", text: "write\n仅一个文件" });
    expect(host.requests("b")).toEqual([]);
    await expect(host.respond("b", card.id, "allow")).rejects.toThrow("expired");
    await expect(host.respond("a", card.id, "always")).rejects.toThrow("allow or deny");
    const once = host.respond("a", card.id, "allow");
    await expect(host.respond("a", card.id, "allow")).rejects.toThrow("expired");
    await once;
    emit(ask("tool"));
    emit(ask("other", "outside"));
    await vi.waitFor(() => expect(results).toHaveLength(2));
    expect(results).toEqual([
      { clientId: "owner-1", eventId: "tool", outcome: { kind: "result", value: "allowed-once" } },
      { clientId: "owner-1", eventId: "other", outcome: { kind: "next" } },
    ]);
    expect(cookies).toEqual(Array(3).fill("test=fixture-cookie"));
    expect(host.requests("a")).toEqual([]);
    expect(host.requests("outside")).toEqual([]);
  });

  it("withdraws native answers and shares the socket with simultaneous passive reads", async () => {
    const { host, emit, results, sockets, reads, cancelled } = await gateway();
    emit(ask("native"));
    await vi.waitFor(() => expect(host.requests("a")).toHaveLength(1));
    const card = host.requests("a")[0]!;
    emit({ type: "cancel", eventId: "native" });
    const snapshots = await Promise.all([host.follow("a"), host.follow("b")]);
    expect(snapshots[0]).toEqual({ cursor: 3, records: [], hasMore: true });
    await vi.waitFor(() => expect(cancelled).toHaveLength(2));
    expect(new Set(cancelled).size).toBe(2);
    expect(host.requests("a")).toEqual([]);
    await expect(host.respond("a", card.id, "allow")).rejects.toThrow("expired");
    await expect(host.follow("outside")).rejects.toThrow("unavailable");
    expect(reads).toEqual(["a", "b"]);
    expect(sockets).toHaveLength(1);
    expect(results).toEqual([]);
  });

  it("treats native cancellation during the answer POST as a lost race", async () => {
    const { host, emit, results, sockets } = await gateway();
    emit(ask("race"));
    await vi.waitFor(() => expect(host.requests("a")).toHaveLength(1));
    const result = host.respond("a", host.requests("a")[0]!.id, "allow");
    const check = expect(result).rejects.toThrow("expired");
    await vi.waitFor(() => expect(results).toHaveLength(1));
    emit({ type: "cancel", eventId: "race" });
    await check;
    emit(ask("race"));
    expect((await host.follow("a")).cursor).toBe(3);
    expect(sockets).toHaveLength(1);
    expect(host.requests("a")).toEqual([]);
  });

  it("uses fixed permission labels and returns answers in question order", async () => {
    const { host, emit, results } = await gateway();
    const base = { type: "waterfall", event: "user-questions/request", agentId: "a" };
    emit({ ...base, eventId: "cua", request: { questions: [{
      id: "app", question: "Read?", detail: "This window",
      intent: { kind: "approval", approve: "Just once", reject: "No", remember: { approve: "Always", reject: "Never" } },
      options: ["Just once", "No", "Always", "Never"].map(label => ({ label })),
    }] } });
    await vi.waitFor(() => expect(host.requests("a")[0]?.kind).toBe("approval"));
    const id = host.requests("a")[0]!.id;
    await expect(host.respond("a", id, "Always")).rejects.toThrow("allow or deny");
    await host.respond("a", id, "deny");
    emit({ ...base, eventId: "question", request: { questions: [
      { id: "pick", question: "Pick", options: [{ label: "A" }] },
      { id: "detail", question: "Notes? ?token=secret fixture-cookie" },
    ] } });
    await vi.waitFor(() => expect(host.requests("a")[0]?.kind).toBe("question"));
    const card = host.requests("a")[0]!;
    expect(card.text).not.toMatch(/secret|fixture-cookie/);
    await expect(host.respond("a", card.id, "A")).rejects.toThrow("per question");
    await host.respond("a", card.id, "A\n中文");
    expect(results).toMatchObject([
      { eventId: "cua", outcome: { kind: "result", value: { answers: [{ id: "app", selected: ["No"] }] } } },
      { eventId: "question", outcome: { kind: "result", value: { answers: [
        { id: "pick", selected: ["A"] }, { id: "detail", selected: [], custom: "中文" },
      ] } } },
    ]);
  });

  it("invalidates old cards and waits for redelivery after reconnect", async () => {
    const { host, emit, sockets, cookies, results, lifetime } = await gateway();
    emit(ask("pending"));
    await vi.waitFor(() => expect(host.requests("a")).toHaveLength(1));
    const stale = host.requests("a")[0]!.id;
    sockets[0]!.terminate();
    await vi.waitFor(() => expect(host.requests("a")).toHaveLength(0));
    expect((await host.follow("a")).cursor).toBe(3);
    expect(sockets).toHaveLength(2);
    emit(ask("pending"));
    await vi.waitFor(() => expect(host.requests("a")).toHaveLength(1));
    await expect(host.respond("a", stale, "allow")).rejects.toThrow("expired");
    await host.respond("a", host.requests("a")[0]!.id, "deny");
    expect(cookies).toEqual(["test=fixture-cookie", "test=renewed-cookie", "test=renewed-cookie"]);
    expect(results).toEqual([{ clientId: "owner-2", eventId: "pending", outcome: { kind: "result", value: "rejected" } }]);
    lifetime.abort();
    await expect(host.follow("a")).rejects.toThrow("unavailable");
    expect(host.requests("a")).toEqual([]);
  });
});
