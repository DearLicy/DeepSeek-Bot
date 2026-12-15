import { createHash } from "node:crypto";

export type Payload = Record<string, unknown>;

/** 仅在工作引擎和渠道协议不同的情况下转换。流迭代器接收已校验的 JSON 帧，输出完整 SSE 帧。 */
export interface GatewayAdapter {
  toChat(input: Payload): Payload;
  fromChat(output: Payload, request: Payload): Payload;
  stream(chunks: AsyncIterable<Payload>, request: Payload): AsyncIterable<string>;
}

/** 只允许静态错误消息。上游正文、请求、堆栈和认证头一律不传给工作引擎。 */
export class GatewayInputError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "GatewayInputError";
    this.status = status;
  }
}

// 将命名空间折叠到兼容接口的函数名中，返回时只按本次请求的清单还原。
export function wireName(name: string, namespace?: string): string {
  const full = namespace ? `${namespace}__${name}` : name;
  if (/^[\w-]{1,64}$/.test(full)) return full;
  const suffix = createHash("sha256").update(full).digest("hex").slice(0, 16);
  return `${full.slice(0, 45).replace(/[^\w-]/g, "_")}__${suffix}`;
}
