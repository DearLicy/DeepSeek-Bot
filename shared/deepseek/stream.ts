/*!
 * SSE and Messages protocol reference: https://github.com/deepseek-ai/chat-demo/tree/v0.1.4/src/services/api
 * MIT License
 *
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */

type ErrorKind = "http" | "network" | "protocol" | "stream" | "interrupted" | "refusal" | "timeout";
const descriptions: Record<ErrorKind, string> = {
  http: "DeepSeek rejected the request",
  network: "Could not reach DeepSeek",
  protocol: "Unexpected DeepSeek Messages response",
  stream: "DeepSeek reported a streaming error",
  interrupted: "DeepSeek closed the stream before message_stop",
  refusal: "DeepSeek declined this turn",
  timeout: "DeepSeek stopped responding",
};

/** Only fixed descriptions and numeric statuses may cross the driver boundary. */
export class DeepSeekMessageError extends Error {
  readonly kind: ErrorKind;
  readonly status?: number;

  constructor(kind: ErrorKind, status?: number) {
    super(descriptions[kind] + (status ? ` (HTTP ${status})` : ""));
    this.name = "DeepSeekMessageError";
    this.kind = kind;
    this.status = status;
  }
}

const MAX_EVENT_CHARS = 8 * 1024 * 1024;

/** SSE framing per WHATWG. A CR dispatches immediately, including when the LF arrives in another chunk. */
export async function* readDeepSeekFrames(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  activity: () => void,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let skipLF = false;
  let event = "";
  let lines: string[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      activity();
      let chunk: string;
      try {
        chunk = decoder.decode(value, { stream: !done });
      } catch {
        throw new DeepSeekMessageError("protocol");
      }
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        if (skipLF) {
          skipLF = false;
          if (ch === "\n") { start++; continue; }
        }
        if (ch !== "\n" && ch !== "\r") continue;
        skipLF = ch === "\r";
        const line = pending + chunk.slice(start, i);
        pending = "";
        start = i + 1;
        size += line.length + 1;
        if (size > MAX_EVENT_CHARS) throw new DeepSeekMessageError("protocol");
        if (!line) {
          if (lines.length || event === "error") {
            yield { event, data: lines.join("\n") };
            signal.throwIfAborted();
          }
          event = "";
          lines = [];
          size = 0;
        } else if (!line.startsWith(":")) {
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const content = colon < 0 ? "" : line.slice(colon + (line[colon + 1] === " " ? 2 : 1));
          if (field === "data") lines.push(content);
          if (field === "event") event = content;
        }
      }
      if (done) return;
      pending += chunk.slice(start);
      if (size + pending.length > MAX_EVENT_CHARS) throw new DeepSeekMessageError("protocol");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
