import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type { DshStatus } from "./types.ts";

type Json = Record<string, unknown>;
type WatchOptions = {
  origin: string;
  cookie: string;
  owned(sessionId: string): boolean;
  signal: AbortSignal;
  refreshCookie?(): Promise<string>;
};
type Card = DshStatus["requests"][number];
type Pending = {
  sessionId: string;
  card: Card;
  encode(answer: string): unknown;
};
type Snapshot = { cursor: number; records: unknown[]; hasMore: boolean };
type Delivery = { kind: "next" } | { kind: "result"; value: unknown };

const record = (x: unknown): x is Json => x !== null && typeof x === "object" && !Array.isArray(x);
const string = (x: unknown): x is string => typeof x === "string" && !!x.trim();
const disconnected = () => new Error("DSH interaction stream unavailable");

function decision(answer: string, allow: string, deny: string): string {
  if (answer === "allow") return allow;
  if (answer === "deny") return deny;
  throw new Error("Only allow or deny is supported");
}

function question(value: unknown) {
  if (!record(value) || !string(value.id) || !string(value.question)) return;
  const { id, question, detail, intent } = value;
  const choices = Array.isArray(value.options)
    ? value.options.filter(record).map(option => option.label).filter(string)
    : [];
  const header = [question, detail].filter(string).join("\n");
  if (record(intent) && intent.kind === "approval") {
    const { approve, reject } = intent;
    if (!string(detail) || !string(approve) || !string(reject) || approve === reject
      || !choices.includes(approve) || !choices.includes(reject)) return;
    // Never choose the optional persistent permissions exposed by the native UI.
    return {
      approval: true, text: header,
      encode: (answer: string) => ({ id, selected: [decision(answer, approve, reject)] }),
    };
  }
  if (intent !== undefined && (!record(intent) || intent.kind !== "plan-review")) return;
  return {
    approval: false, text: [header, choices.join(" / ")].filter(Boolean).join("\n"),
    encode(answer: string) {
      if (choices.includes(answer)) return { id, selected: [answer] };
      if (intent !== undefined || !answer.trim()) throw new Error("Choose a listed answer");
      return { id, selected: [], custom: answer };
    },
  };
}

function present(event: unknown, request: unknown, sessionId: string): Pending | undefined {
  if (!record(request)) return;
  const id = randomUUID();
  if (event === "approval/request" && string(request.toolName)) {
    const display = record(request.displayReason) ? request.displayReason : {};
    const reason = [display.zh, request.reason, display.en].find(string)?.replace(
      "Profile changes persist across sessions; installed Host code runs outside the workspace sandbox.",
      "配置变更会保留到其他会话，安装的宿主代码在工作区沙箱外运行。",
    );
    return {
      sessionId, card: { id, ...(string(request.callId) ? { callId: request.callId } : {}), kind: "approval", text: [request.toolName, reason].filter(string).join("\n") },
      encode: answer => decision(answer, "allowed-once", "rejected"),
    };
  }
  if (event !== "user-questions/request" || !Array.isArray(request.questions) || !request.questions.length) return;
  const items = request.questions.map(question).filter(item => item !== undefined);
  if (items.length !== request.questions.length) return;
  const approval = items.some(item => item.approval);
  if (approval && items.length !== 1) return;
  return {
    sessionId, card: { id, kind: approval ? "approval" : "question", text: items.map(item => item.text).join("\n\n") },
    encode(answer) {
      const lines = items.length === 1 ? [answer] : answer.split(/\r?\n/);
      if (lines.length !== items.length) throw new Error("One answer per question is required");
      return { answers: items.map((item, i) => item.encode(lines[i]!)) };
    },
  };
}

/** One DSH Web owner peer shares the native approval waterfall and passive session reads. */
export async function watchInteractions({ origin, cookie, owned, signal, refreshCookie }: WatchOptions) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin) || signal.aborted) throw disconnected();
  const lifetime = new AbortController();
  const pending = new Map<string, Pending>();
  const readers = new Map<string, (value?: unknown) => void>();
  const handled = new Set<string>();
  const submissions = new Map<string, AbortController>();
  const waiting = new Set<() => void>();
  let connection: WebSocket | undefined;
  let clientId: string | undefined;
  let reconnect: NodeJS.Timeout | undefined;
  let backoff = 250;

  function close() {
    signal.removeEventListener("abort", close);
    lifetime.abort();
    for (const ready of waiting) ready();
    clearTimeout(reconnect);
    connection?.terminate();
    pending.clear();
    for (const read of readers.values()) read();
  }

  function remember(eventId: string) {
    handled.add(eventId);
    if (handled.size > 1024) handled.delete(handled.values().next().value!);
  }

  async function submit(eventId: string, outcome: Delivery) {
    const socket = connection;
    if (!clientId || socket?.readyState !== WebSocket.OPEN) throw disconnected();
    remember(eventId);
    const intent = new AbortController();
    submissions.set(eventId, intent);
    const method = "$events/result";
    try {
      const response = await fetch(origin + "/api/" + method, {
        method: "POST", redirect: "error",
        headers: { cookie, "content-type": "application/json" },
        signal: AbortSignal.any([intent.signal, lifetime.signal, AbortSignal.timeout(10_000)]),
        body: JSON.stringify({
          type: "client-request", method, rpcId: randomUUID(),
          payload: { args: { clientId, eventId, outcome } },
        }),
      });
      const data: unknown = await response.json();
      if (!response.ok || !record(data) || !record(data.result) || data.result.ok !== true) throw disconnected();
    } catch {
      if (intent.signal.aborted) throw new Error("DSH interaction expired");
      // A lost HTTP receipt is ambiguous. Only the gateway may re-offer an unanswered request.
      socket.terminate();
      throw new Error("DSH interaction receipt unavailable");
    } finally {
      if (submissions.get(eventId) === intent) submissions.delete(eventId);
    }
  }

  function receive(event: Json) {
    const { eventId, agentId } = event;
    if (!string(eventId)) return;
    if (event.type === "cancel") {
      remember(eventId);
      submissions.get(eventId)?.abort();
      pending.delete(eventId);
      return;
    }
    if (event.type !== "waterfall" || !string(agentId) || pending.has(eventId) || handled.has(eventId)) return;
    const prompt = owned(agentId) ? present(event.event, event.request, agentId) : undefined;
    if (!prompt || prompt.card.text.length > 32_768) {
      void submit(eventId, { kind: "next" }).catch(() => {});
      return;
    }
    const secret = cookie.slice(cookie.indexOf("=") + 1);
    prompt.card.text = prompt.card.text.replaceAll(secret, "[redacted]").replace(/([?&]token=)[^&#\s]+/gi, "$1[redacted]");
    pending.set(eventId, prompt);
  }

  function retry() {
    if (lifetime.signal.aborted) return;
    reconnect = setTimeout(() => {
      void connect(true).catch(retry);
    }, backoff);
    reconnect.unref();
    backoff = Math.min(backoff * 2, 5000);
  }

  async function connect(renew = false) {
    if (renew && refreshCookie) cookie = await refreshCookie();
    if (!/^[^=\s;]+=[^;\s]+$/.test(cookie) || lifetime.signal.aborted) throw disconnected();
    const events = randomUUID();
    const socket = new WebSocket(origin.replace(/^http:/, "ws:") + "/api/remote.mux", {
      headers: { cookie }, handshakeTimeout: 10_000, perMessageDeflate: false,
    });
    connection = socket;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => socket.terminate(), 12_000);
      socket.once("open", () => socket.send(JSON.stringify({
        type: "open", streamId: events, endpoint: "$events", payload: { args: {} },
      })));
      socket.on("error", () => socket.terminate());
      socket.once("close", () => {
        clearTimeout(timer);
        const active = !!clientId;
        clientId = undefined;
        connection = undefined;
        handled.clear();
        pending.clear();
        for (const intent of submissions.values()) intent.abort();
        for (const read of readers.values()) read();
        if (active) retry();
        else reject(disconnected());
      });
      socket.on("message", raw => {
        try {
          const frame: unknown = JSON.parse(raw.toString());
          if (!record(frame) || !string(frame.streamId) || lifetime.signal.aborted) return;
          const value = frame.type === "item" ? frame.value : undefined;
          if (frame.streamId !== events) {
            readers.get(frame.streamId)?.(value);
            return;
          }
          if (!record(value)) return socket.terminate();
          if (!clientId) {
            if (value.type !== "ready" || !string(value.clientId)) return socket.terminate();
            clientId = value.clientId;
            clearTimeout(timer);
            backoff = 250;
            for (const ready of waiting) ready();
            resolve();
          } else receive(value);
        } catch {
          socket.terminate();
        }
      });
    });
  }

  signal.addEventListener("abort", close, { once: true });
  try {
    await connect();
  } catch {
    close();
    throw disconnected();
  }
  return {
    close,
    requests(sessionId: string): Card[] {
      if (!owned(sessionId)) return [];
      return [...pending.values()].filter(row => row.sessionId === sessionId).map(row => ({ ...row.card }));
    },
    async respond(sessionId: string, id: string, answer: string) {
      const entry = [...pending.entries()].find(([, row]) => row.card.id === id && row.sessionId === sessionId);
      if (!entry || !owned(sessionId)) throw new Error("DSH interaction expired");
      if (!string(answer) || answer.length > 8192) throw new Error("Invalid DSH answer");
      const [eventId, row] = entry;
      const value = row.encode(answer);
      pending.delete(eventId);
      await submit(eventId, { kind: "result", value });
    },
    async follow(sessionId: string): Promise<Snapshot> {
      if (lifetime.signal.aborted || !owned(sessionId)) throw disconnected();
      if (!clientId || connection?.readyState !== WebSocket.OPEN) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(ready, 5000);
          function ready() {
            clearTimeout(timer);
            waiting.delete(ready);
            resolve();
          }
          waiting.add(ready);
        });
      }
      const socket = connection;
      if (!owned(sessionId) || !clientId || socket?.readyState !== WebSocket.OPEN) throw disconnected();
      const streamId = randomUUID();
      const request = { address: { kind: "session", sessionId }, maxMessages: 64 };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => readers.get(streamId)?.(), 15_000);
        readers.set(streamId, value => {
          clearTimeout(timer);
          readers.delete(streamId);
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "cancel", streamId }));
          if (!record(value) || value.type !== "snapshot" || !record(value.header)
            || value.header.id !== sessionId || !owned(sessionId)
            || typeof value.cursor !== "number" || !Number.isSafeInteger(value.cursor)
            || !Array.isArray(value.records) || typeof value.hasMore !== "boolean") return reject(disconnected());
          resolve({ cursor: value.cursor, records: value.records, hasMore: value.hasMore });
        });
        socket.send(JSON.stringify({ type: "open", streamId, endpoint: "session/follow", payload: { args: { request } } }));
      });
    },
  };
}
