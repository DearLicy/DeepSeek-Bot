// 保持上游首屏 cursor、hello、ping 和 lastEventId 语义。仅缓存最近事件以跨过重连间隙。
// 当游标已过期或其他窗口提交变更时，通知原状态仓库重新读取快照。
export function pageEvents() {
  const encoder = new TextEncoder();
  const epoch = crypto.randomUUID();
  const recent: Array<{ seq: number; bytes: Uint8Array<ArrayBuffer> }> = [];
  const clients = new Set<{ send(bytes: Uint8Array<ArrayBuffer>): void; close(): void }>();
  let closed = false;
  let bytesHeld = 0;
  let seq = 0;
  let invalidBefore = 0;
  const cursor = () => epoch + ":" + seq;
  const frame = (data: object, id?: string) =>
    encoder.encode((id ? "id: " + id + "\n" : "") + "data: " + JSON.stringify(data) + "\n\n");
  const hello = (resumed: boolean) => frame({ kind: "hello", cursor: cursor(), resumed });
  const ping = frame({ kind: "ping" });

  function emit(data: object) {
    if (closed) return;
    seq++;
    const bytes = frame(data, cursor());
    recent.push({ seq, bytes });
    bytesHeld += bytes.byteLength;
    while (recent.length > 256 || bytesHeld > 1_048_576) {
      const expired = recent.shift()!;
      bytesHeld -= expired.bytes.byteLength;
      invalidBefore = expired.seq;
    }
    for (const client of clients) client.send(bytes);
  }

  function invalidate() {
    if (closed) return;
    invalidBefore = ++seq;
    recent.length = bytesHeld = 0;
    for (const client of clients) client.send(hello(false));
  }

  function subscribe(since: string | null, signal?: AbortSignal) {
    if (closed || signal?.aborted) throw new DOMException("事件流已关闭。", "AbortError");
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        let alive = true;
        const send = (bytes: Uint8Array<ArrayBuffer>) => {
          if (!alive) return;
          controller.enqueue(bytes);
        };
        const close = () => {
          if (!alive) return;
          cleanup();
          controller.close();
        };
        const client = { send, close };
        const timer = setInterval(() => send(ping), 12_000);
        cleanup = () => {
          alive = false;
          clients.delete(client);
          clearInterval(timer);
          signal?.removeEventListener("abort", close);
        };
        clients.add(client);
        signal?.addEventListener("abort", close, { once: true });
        const last = since?.startsWith(epoch + ":") ? Number(since.slice(epoch.length + 1)) : -1;
        const resumed = Number.isSafeInteger(last) && last >= invalidBefore && last <= seq;
        send(hello(resumed));
        if (resumed) for (const event of recent) if (event.seq > last) send(event.bytes);
      },
      cancel() { cleanup(); },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
  }
  function close() {
    closed = true;
    for (const client of clients) client.close();
    recent.length = bytesHeld = 0;
  }
  return { cursor, emit, subscribe, invalidate, close };
}
export type PageEvents = ReturnType<typeof pageEvents>;
