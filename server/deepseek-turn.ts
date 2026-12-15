import { basename, extname } from "node:path";
import { ATTACHMENTS_DIR, FILE_MAX_BYTES } from "./attachments.ts";
import { ownedAttachment } from "./turn-images.ts";
import { splitTranscriptAttachments } from "../src/lib/composer-attachments.ts";
import type { EffortLevel, ModelSelection, SendTurnInput } from "./contracts.ts";

const DOCUMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[a-z0-9]+$/;
const mimeByExtension: Readonly<Record<string, string>> = {
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pdf": "application/pdf",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".bin": "application/octet-stream",
};

/** 仅接受这一轮输入框写入的独立附件标记。排除历史、代码块、粘贴文本和工具回执。 */
export function deepSeekTurn(
  kind: string, selection: ModelSelection, text: string, effort: EffortLevel | undefined,
  dir = ATTACHMENTS_DIR,
): Pick<SendTurnInput, "deepseek" | "documents"> {
  if (kind !== "deepseekOfficial" || selection.instanceId !== "deepseekOfficial") return {};
  const documents: NonNullable<SendTurnInput["documents"]> = [];
  const seen = new Set<string>();
  if (text.includes("<attached-file")) {
    for (const file of splitTranscriptAttachments(text).files) {
      if (!file.private || seen.has(file.path)) continue;
      const ext = extname(file.path);
      // 视频和图片由原生解析器独立处理。其余格式在读取和上传前做逐批校验。
      if (/^\.(?:png|jpg|gif|webp|mp4|webm|mov)$/i.test(ext)) continue;
      const admitted = ownedAttachment(file.path, dir, DOCUMENT, mimeByExtension, FILE_MAX_BYTES);
      if (!admitted) throw Object.assign(new Error("当前附件不可用或格式不受支持，请重新添加。"), { status: 400 });
      seen.add(file.path);
      documents.push({ ...admitted, name: basename(file.name.replaceAll("\\", "/")) });
    }
  }
  return {
    deepseek: { thinking: Boolean(effort && effort !== "none"), search: selection.webSearch === true, readUrls: true },
    ...(documents.length ? { documents } : {}),
  };
}
