import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MAX_TRANSFER_BYTES, MAX_TRANSFER_FILES, type TransferArchive } from "../../shared/chat-transfer/types.ts";
import { writeFileAtomic } from "../atomic.ts";
import { DATA_DIR } from "../config.ts";

export class TransferError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const changed = () => new TransferError(409, "预览、授权或导入记录已变更，请重新检查。");
const unavailable = () => new TransferError(409, "无法安全读取迁移备份，请检查宿主的数据目录。");
const directory = join(DATA_DIR, "chat-transfer");
const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const fingerprint = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const receipt = z.object({
  owner: hash,
  backupId: z.string().uuid(),
  digest: hash,
  botId: z.string().uuid(),
  original: hash,
  files: z.array(z.object({
    name: z.string().regex(/^[0-9a-f-]{36}\.(?:png|jpg|webp|gif)$/),
    digest: hash,
  }).strict()).max(MAX_TRANSFER_FILES),
}).strict();
export type Receipt = z.infer<typeof receipt>;

export function safeDirectory(path: string, create: boolean): boolean {
  const exists = lstatSync(path, { throwIfNoEntry: false });
  if (!exists && !create) return false;
  if (!exists) mkdirSync(path, { mode: 0o700 });
  if (!(exists ?? lstatSync(path)).isDirectory()) throw unavailable();
  return true;
}

function read(path: string, limit: number): string | undefined {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit) throw unavailable();
  return readFileSync(path, "utf8");
}

// 仅设备摘要和随机编号用于路径。归档内的文件名、会话号和请求参数均不参与拼接。
const pointerPath = (owner: string) => join(directory, hash.parse(owner) + ".latest");
const dataPath = (id: string) => join(directory, z.string().uuid().parse(id) + ".json");

export function latest(owner: string): Receipt | undefined {
  if (!safeDirectory(directory, false)) return;
  const raw = read(pointerPath(owner), 1024 * 1024);
  if (raw === undefined) return;
  const result = receipt.parse(JSON.parse(raw));
  if (result.owner !== owner) throw unavailable();
  return result;
}

export function readBackup(row: Receipt): unknown {
  if (!safeDirectory(directory, false)) throw unavailable();
  const raw = read(dataPath(row.backupId), MAX_TRANSFER_BYTES);
  if (!raw || row.digest !== fingerprint(raw)) throw unavailable();
  return JSON.parse(raw);
}

// 每台设备保留最近一次已确认迁入的原文和图片，撤销后仍能下载。先单独持久化，
// 旧备份须等新助手已经存盘后才能被替换。主数据仍只由原版 Store 和附件目录持有。
export function prepareBackup(owner: string, archive: TransferArchive) {
  safeDirectory(directory, true);
  const previous = latest(owner);
  const backupId = randomUUID();
  const raw = JSON.stringify(archive);
  const digest = fingerprint(raw);
  const path = dataPath(backupId);
  writeFileAtomic(path, raw, { mode: 0o600 });
  if (read(path, MAX_TRANSFER_BYTES) !== raw) throw unavailable();
  const remove = (file: string) => {
    try { unlinkSync(file); } catch { /* 残留副本只会留在原设备的私有数据目录。 */ }
  };
  return {
    backupId,
    commit(value: Pick<Receipt, "botId" | "original" | "files">) {
      const row = receipt.parse({ owner, backupId, digest, ...value });
      writeFileAtomic(pointerPath(owner), JSON.stringify(row), { mode: 0o600 });
      if (previous) remove(dataPath(previous.backupId));
    },
    discard: () => remove(path),
  };
}
