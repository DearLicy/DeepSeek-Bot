// 迁移接口只接受可见的会话文字和图片。没有渠道、签名、工具操作和账号字段。
export const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
export const MAX_TRANSFER_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TRANSFER_SESSIONS = 500;
export const MAX_TRANSFER_MESSAGES = 50_000;
export const MAX_TRANSFER_FILES = 5_000;

export type TransferFile = { name: string; size: number; mime?: string; base64?: string };
export type TransferMessage = {
  role: "user" | "assistant";
  text: string;
  at: number;
  files: TransferFile[];
  /** 父消息在当前会话的下标。未指定时按线性历史处理。 */
  parent?: number | null;
};
export type TransferSession = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: TransferMessage[];
  /** 导出时选中的消息下标。 */
  active?: number;
};
export type TransferArchive = { version: 1; sessions: TransferSession[] };
export type TransferSummary = {
  sessions: number;
  duplicates: number;
  messages: number;
  files: number;
  missing: number;
};
export type TransferPreview = { token: string; summary: TransferSummary };
export type TransferResult = { summary: TransferSummary; backupId?: string; botId?: string; threadId?: string };
