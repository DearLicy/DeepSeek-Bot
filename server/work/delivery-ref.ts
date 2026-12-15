import { createHmac } from "node:crypto";
import type { PagesGrant } from "../sessions.ts";
import type { Message } from "../store.ts";

type Scope = Pick<PagesGrant, "botId" | "threadId" | "revision">;

// 只有宿主的交付流程持有工作区授权版本。附件副本、工作轮次和原会话任何一项改变都会作废。
export function workFileBinding(scope: Scope, message: Pick<Message, "id" | "attachments" | "sentInTurn">) {
  const { botId, threadId, revision } = scope;
  const file = message.attachments?.[0];
  if (!revision || revision === "expired" || !message.sentInTurn || message.attachments?.length !== 1 ||
      !file || file.kind === "audio" || !file.path || !file.source) return;
  return createHmac("sha256", revision).update(JSON.stringify([
    "work-file-1", botId, threadId, message.id, message.sentInTurn, file.kind, file.path, file.name, file.mime, file.source,
  ])).digest("hex");
}

export function workFileRef(scope: Scope, message: Message): string | undefined {
  if (!message || message.role !== "bot" || message.kind !== "text" || message.text || message.from ||
      !/^[\w-]{1,128}$/.test(message.id) || !message.workDelivery ||
      message.workDelivery !== workFileBinding(scope, message)) return;
  const file = message.attachments?.[0];
  if (!file || file.kind === "audio") return;
  const name = file.name ?? "成果";
  if (!name || name === "." || name === ".." || /[\\/\p{Cc}]/u.test(name)) return;
  try {
    return "work-result/" + message.id + "/" + encodeURIComponent(name);
  } catch {
    return;
  }
}
