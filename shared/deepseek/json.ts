type ErrorKind = "invalid" | "too-large" | "aborted";

/** 解析失败时不转发原始异常，避免把服务端回显的凭据或内容带到调用方。 */
export class DeepSeekJsonError extends Error {
  readonly kind: ErrorKind;
  constructor(kind: ErrorKind) {
    super(kind === "aborted" ? "已取消读取。" : kind === "too-large" ? "响应超过大小限制。" : "响应数据无效。");
    this.name = "DeepSeekJsonError";
    this.kind = kind;
  }
}

/** 按解压后的实际字节计数，兼容分块响应和跨块的中文字符。 */
export async function readDeepSeekJson(response: Response, maxBytes: number, signal?: AbortSignal): Promise<unknown> {
  const body = response.body;
  if (!body || body.locked) throw new DeepSeekJsonError("invalid");
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let content = "";
  try {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new DeepSeekJsonError("invalid");
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new DeepSeekJsonError("too-large");
      content += decoder.decode(value, { stream: true });
    }
    return JSON.parse(content + decoder.decode());
  } catch (error) {
    cancel();
    if (signal?.aborted) throw new DeepSeekJsonError("aborted");
    if (error instanceof DeepSeekJsonError) throw error;
    throw new DeepSeekJsonError("invalid");
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
