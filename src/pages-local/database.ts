import type { Bot, ConfigStatus, Message, ModelSelection, Task } from "../state/store";
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_NAME } from "../../shared/default-bot";
import { DEEPSEEK_ROLES } from "../../shared/deepseek-roles";
import type { TransferState } from "./transfer";
import { pageIntro, pagePrompts } from "./intro";

export type PageBot = Omit<Bot, "messages">;
export type PageFile = { path: string; name: string; mime: string; blob: Blob };
export type PageThread = {
  messages: Message[];
  activeLeafId: string | null;
  /** 只保留用户发送时选择的渠道编号，绝不保存密钥或临时授权。 */
  sources: Record<string, string>;
  /** 这些消息保留供本人查看，只有成功完成的轮次才可被后续模型当作历史读取。 */
  incomplete?: string[];
  prepared?: string;
};
export interface PageData {
  bots: PageBot[];
  threads: Record<string, PageThread>;
  settings: Pick<ConfigStatus, "onboarding" | "profile" | "everyBotRules" | "features">;
  sections: string[];
  transfer?: TransferState;
}
type Files = { put(file: PageFile): void; delete(path: string): void };
export interface PagesDatabase {
  read(): Promise<PageData>;
  update<T>(change: (data: PageData, files: Files) => T): Promise<T>;
  attachment(path: string): Promise<PageFile | undefined>;
  attachments(): Promise<PageFile[]>;
  close(): void;
}

export function pageTask(): Task {
  return { threadId: crypto.randomUUID(), createdAt: Date.now(), title: "新对话", followsBotModel: true };
}
export function pageThread(): PageThread {
  return { messages: [], activeLeafId: null, sources: {} };
}
export function pageBot(selection: ModelSelection): PageBot {
  const task = pageTask();
  return {
    id: crypto.randomUUID(), threadId: task.threadId, mainThreadId: task.threadId, tasks: [task],
    name: "新助手", title: "", description: "", color: "blue", unread: false, notifications: true,
    modelSelection: selection, computer: "off", activity: "idle", busy: false,
  };
}
export function initialData(selection: ModelSelection): PageData {
  const bot: PageBot = {
    ...pageBot(selection), name: DEFAULT_BOT_NAME, color: DEFAULT_BOT_COLOR,
    defaultBot: {}, chiefOfStaff: true, soul: DEEPSEEK_ROLES[0].soul,
  };
  const lines = pageIntro(bot.name);
  const greeting: Message = {
    id: crypto.randomUUID(), at: Date.now(), kind: "options", role: "bot", helperIntro: true,
    text: lines.join("\n"),
    card: {
      title: lines[0], subtitle: lines[1], options: [...pagePrompts], fixedOptions: true,
    },
  };
  return {
    bots: [bot], settings: {}, sections: [],
    threads: { [bot.threadId]: { ...pageThread(), messages: [greeting], activeLeafId: greeting.id } },
  };
}

const unavailable = (cause?: unknown) => Object.assign(new Error(
  cause instanceof DOMException && cause.name === "QuotaExceededError"
    ? "浏览器存储空间不足，请先备份会话并释放空间。"
    : "浏览器未能读写会话，请允许本站使用本地存储。"
), { status: 507 });

// 同一事务先读再写，两个页面同时更新时不会以各自的旧快照覆盖对方。
// 附件是独立的 Blob 记录，日常写入消息时不复制文件本体。数据版本更新失败时保留原库。
export function createPagesDatabase(selection: () => ModelSelection, options: {
  name?: string;
  committed?: (data: PageData) => void;
} = {}): PagesDatabase {
  let handle: IDBDatabase | undefined;
  let closed = false;
  let opening: Promise<IDBDatabase> | undefined;
  const open = () => {
    if (closed) return Promise.reject(unavailable());
    if (handle) return Promise.resolve(handle);
    if (opening) return opening;
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try { request = indexedDB.open(options.name ?? "deepseek-bot.pages.v1", 1); }
      catch { reject(unavailable()); return; }
      request.onupgradeneeded = () => {
        request.result.createObjectStore("pages").put(initialData(selection()), "current");
        request.result.createObjectStore("files", { keyPath: "path" });
      };
      request.onerror = () => reject(unavailable(request.error));
      request.onsuccess = () => {
        const db = request.result;
        if (closed) { db.close(); reject(unavailable()); return; }
        handle = db;
        db.onversionchange = () => { db.close(); handle = undefined; };
        db.onclose = () => { handle = undefined; };
        resolve(db);
      };
    }).finally(() => { opening = undefined; });
    return opening;
  };

  async function access<T>(write: boolean, change: (data: PageData, files: Files) => T): Promise<T> {
    const db = await open();
    if (closed) throw unavailable();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(write ? ["pages", "files"] : ["pages"], write ? "readwrite" : "readonly");
      const table = tx.objectStore("pages");
      const current = table.get("current");
      let result: T;
      let data: PageData;
      let failure: unknown;
      current.onsuccess = () => {
        try {
          data = current.result as PageData;
          if (closed || !data || !Array.isArray(data.bots) || !data.threads) throw unavailable();
          result = change(data, {
            put: file => { tx.objectStore("files").put(file); },
            delete: path => { tx.objectStore("files").delete(path); },
          });
          if (result instanceof Promise) throw new Error("请在数据库事务前完成异步操作。");
          if (write) table.put(data, "current");
        } catch (error) { failure = error; tx.abort(); }
      };
      tx.onabort = () => reject(failure ?? unavailable(tx.error));
      tx.oncomplete = () => {
        if (write && !closed) options.committed?.(data);
        resolve(result);
      };
    });
  }

  async function files<T>(action: (table: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await open();
    if (closed) throw unavailable();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction("files", "readonly");
      const request = action(tx.objectStore("files"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(unavailable(tx.error));
    });
  }

  return {
    read: () => access(false, data => data),
    update: change => access(true, change),
    attachment: path => files<PageFile | undefined>(table => table.get(path)),
    attachments: () => files<PageFile[]>(table => table.getAll()),
    close: () => { closed = true; handle?.close(); handle = undefined; },
  };
}
