import { lstatSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { attachedFileLine, attachForTurn, saveBotAttachment } from "../bot-attachment.ts";
import { deleteAttachment } from "../attachments.ts";
import type { Store } from "../store.ts";
import { workFileBinding } from "./delivery-ref.ts";
import type { WorkFiles } from "./driver.ts";
import type { WorkSettings } from "./preferences.ts";
import { workFinished, type WorkSession } from "./sessions.ts";

type DeliveryHost = {
  store: Pick<Store, "appendMessage" | "activePath">;
  settings: Pick<WorkSettings, "read" | "revision">;
  limit: number;
  current(): WorkSession | undefined;
  live(): boolean;
};

// 只有明确交付的成果进入原版附件库。工作区变更、链接和工具输出都不能创建共享文件。
export async function deliverWorkFiles(files: WorkFiles, deps: DeliveryHost) {
  const { botId, threadId, turnId, workspace, grant } = files;
  const refused = () => new Error("未能确认当前工作成果，请在原工作区查看。");
  if (!grant || grant === "expired") throw refused();
  const scope = { botId, threadId, revision: grant };
  const active = () => {
    if (!deps.live() || deps.settings.revision(botId, threadId) !== grant) return false;
    const settings = deps.settings.read(botId, threadId, "");
    const row = deps.current();
    return settings.confirmed && settings.mode !== "chat" && settings.engine === "dsh" && settings.workspace === workspace &&
      row?.engine === "dsh" && !workFinished(row.phase) && row.threadId === threadId && row.botId === botId &&
      row.turnId === turnId && row.workspace === workspace && Boolean(row.sessionId && row.workspaceId);
  };
  if (!active()) throw refused();
  const delivered = deps.store.activePath(threadId).filter(line => line.sentInTurn === turnId && line.workDelivery);
  const turn = { attachedFiles: delivered.length };
  let incomplete = false;
  for (const path of new Set(files.paths)) {
    if (!active()) throw refused();
    if (delivered.some(line => line.attachments?.some(item => item.kind !== "audio" && item.source === path))) continue;
    try {
      const local = relative(workspace, path);
      if (!local || isAbsolute(local) || local.split(sep).some(part => part.startsWith("."))) throw refused();
      const info = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1) throw refused();
      const result = await attachForTurn(turn, deps.limit, {
        save: () => saveBotAttachment({ path, roots: [workspace] }),
        stillLive: active,
        publish: saved => {
          const item = saved.attachment;
          if (item.kind === "audio" || item.source !== path) throw refused();
          deps.store.appendMessage(threadId, attachedFileLine(item, turnId), undefined, message => {
            const binding = workFileBinding(scope, message);
            if (!binding) throw refused();
            return binding;
          });
        },
        discard: saved => deleteAttachment(saved.attachment.path),
      });
      if (result.status !== "attached") throw refused();
    } catch {
      incomplete = true;
    }
  }
  if (incomplete) throw refused();
}
