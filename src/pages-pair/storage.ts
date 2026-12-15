// 标签页配对只保存在当前标签页。用户明确记住设备后，在 IndexedDB 保存加密凭据，
// 配对记录的服务地址、设备、线程或有效期变化，原凭据就不能再解开。
export interface Pairing {
  server: string;
  id: string;
  label: string;
  expiresAt: number;
  botId: string;
  threadId: string;
  view: boolean;
  remember: boolean;
}

const name = "deepseek-bot.pages-pair.v1." + import.meta.env.BASE_URL;
const credentials = "devices";
const temporary = name + ".tab";
const tokenFormat = /^omb_sess_[a-zA-Z0-9_-]{43}$/;
const idFormat = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const reference = /^[a-zA-Z0-9_-]{1,128}$/;
const text = new TextEncoder();

export function serviceOrigin(input: string): string {
  const value = input.trim();
  if (!/^https:\/\/[^\s/?#@\\]+\/?$/i.test(value)) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hostname.includes("*") && url.origin !== location.origin
      ? url.origin : "";
  } catch {
    return "";
  }
}

export function validPairing(value: unknown): value is Pairing {
  const row = value as Partial<Pairing> | null;
  return Boolean(row && typeof row.server === "string" && row.server && serviceOrigin(row.server) === row.server
    && typeof row.id === "string" && idFormat.test(row.id)
    && typeof row.label === "string" && row.label.length > 0 && row.label.length <= 64 && !/\p{Cc}/u.test(row.label)
    && typeof row.botId === "string" && reference.test(row.botId)
    && typeof row.threadId === "string" && reference.test(row.threadId)
    && Number.isSafeInteger(row.expiresAt) && typeof row.view === "boolean" && typeof row.remember === "boolean");
}

export function validTicket(value: unknown): value is string {
  return typeof value === "string" && tokenFormat.test(value);
}

function storage(remember: boolean): Storage {
  return remember ? localStorage : sessionStorage;
}

export function canStorePairing(remember: boolean): boolean {
  try {
    const key = name + ".test";
    const target = storage(remember);
    target.setItem(key, "1");
    target.removeItem(key);
    return !remember || Boolean(globalThis.indexedDB && globalThis.crypto?.subtle);
  } catch {
    return false;
  }
}

export function readPairing(): Pairing | undefined {
  for (const remember of [false, true]) {
    try {
      const row: unknown = JSON.parse(storage(remember).getItem(name) ?? "null");
      if (validPairing(row) && row.remember === remember) return row;
    } catch {
      // 未授权永久存储时仍可使用会话配对。
    }
  }
  return undefined;
}

interface StoredKey { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; sealed: ArrayBuffer }

async function access<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(credentials);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error("浏览器暂时无法打开凭据库。"));
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(credentials, mode);
      const request = action(tx.objectStore(credentials));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const associated = (row: Pairing) => text.encode(JSON.stringify([
  row.id, row.server, row.botId, row.threadId, row.expiresAt, row.view, row.label, row.remember,
]));

export async function storePairing(row: Pairing, ticket: string): Promise<void> {
  if (!validPairing(row) || !validTicket(ticket) || row.expiresAt <= Date.now() || readPairing()) {
    throw new Error("配对信息已变化，请刷新页面。");
  }
  if (row.remember) {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: associated(row) }, key, text.encode(ticket));
    await access("readwrite", store => store.put({ key, iv, sealed }, row.id));
  } else {
    sessionStorage.setItem(temporary, JSON.stringify([JSON.stringify(row), ticket]));
  }
  try {
    if (readPairing()) throw new Error("设备已配对。");
    storage(row.remember).setItem(name, JSON.stringify(row));
  } catch (error) {
    await dropPairing(row);
    throw error;
  }
}

export async function loadTicket(row: Pairing): Promise<string> {
  let value: unknown;
  if (row.remember) {
    const record: StoredKey | undefined = await access("readonly", store => store.get(row.id));
    if (record) {
      const bytes = await crypto.subtle.decrypt({
        name: "AES-GCM", iv: record.iv, additionalData: associated(row),
      }, record.key, record.sealed);
      value = new TextDecoder().decode(bytes);
    }
  } else {
    const saved: unknown = JSON.parse(sessionStorage.getItem(temporary) ?? "null");
    if (Array.isArray(saved) && saved[0] === JSON.stringify(row)) value = saved[1];
  }
  if (!validTicket(value)) throw new Error("这台设备的配对信息已失效。");
  return value;
}

export async function dropPairing(row: Pairing): Promise<void> {
  try {
    const target = storage(row.remember);
    if (JSON.parse(target.getItem(name) ?? "null")?.id === row.id) target.removeItem(name);
    if (!row.remember) {
      const saved = JSON.parse(target.getItem(temporary) ?? "null");
      if (saved?.[0] === JSON.stringify(row)) target.removeItem(temporary);
    }
  } catch {
    // 清除站点数据可能使当前标签页失去存储访问，仍须终止现有连接。
  }
  if (row.remember) await access("readwrite", store => store.delete(row.id)).catch(() => {});
}
