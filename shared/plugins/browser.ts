import { createPluginStore, type PluginStorage } from "./store.ts";
import { PluginFailure, pluginPath, unavailable, type SecretCheck } from "./validation.ts";

const bucket = "extensions";
const key = "catalog";

export function createBrowserPluginStorage(name = "deepseek-bot.plugins.v1"): PluginStorage {
  function access<T>(write: boolean, run: (db: IDBObjectStore, value: string | null) => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let open: IDBOpenDBRequest;
      const fail = () => reject(unavailable());
      try { open = indexedDB.open(name, 1); }
      catch { fail(); return; }
      open.onerror = fail;
      open.onupgradeneeded = () => { open.result.createObjectStore(bucket); };
      open.onsuccess = () => {
        const database = open.result;
        try {
          const tx = database.transaction(bucket, write ? "readwrite" : "readonly");
          const store = tx.objectStore(bucket);
          const read = store.get(key);
          let result: T;
          read.onsuccess = () => {
            if (read.result !== undefined && typeof read.result !== "string") { tx.abort(); return; }
            try { result = run(store, read.result ?? null); }
            catch { tx.abort(); }
          };
          tx.oncomplete = () => { database.close(); resolve(result); };
          tx.onabort = () => { database.close(); fail(); };
        } catch {
          database.close();
          fail();
        }
      };
    });
  }
  return {
    read: () => access(false, (_store, value) => value),
    replace: (expected, next, authorized) => access(true, (store, current) => {
      if (current !== expected || !authorized()) return false;
      store.put(next, key);
      return true;
    }),
  };
}

/** 纯网页入口。一个页面保留一个实例，切换到配对服务器后停止分发本地请求。 */
export function createBrowserPluginApi(options: {
  canEdit(botId: string, threadId: string): boolean;
  secret?: SecretCheck;
  database?: string;
}) {
  let owner = crypto.randomUUID();
  const store = createPluginStore({
    host: "browser", storage: createBrowserPluginStorage(options.database), secret: options.secret,
    request: (url, init) => fetch(url, { ...init, credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", cache: "no-store" }),
  });
  async function dispatch(path: string, method: string, body?: unknown) {
    const match = path.match(pluginPath);
    if (!match) return;
    const [, botId, threadId] = match;
    const page = owner;
    const ctx = { owner: page, botId, threadId, authorized: () => page === owner && options.canEdit(botId, threadId) };
    if (method === "GET") return store.read(ctx);
    if (method === "POST") return store.submit(ctx, body);
    throw new PluginFailure(405, "该扩展操作需要配对个人服务。");
  }
  function clear() {
    owner = crypto.randomUUID();
    store.clear();
  }
  return { dispatch, clear };
}
