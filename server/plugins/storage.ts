import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginStorage } from "../../shared/plugins/store.ts";
import { unavailable } from "../../shared/plugins/validation.ts";

/** 同一数据目录共用一个注册表，手动导入不会读到旧应用的数据。 */
export function createPluginStorage(dataDir: string): PluginStorage {
  const dir = join(dataDir, "plugins");
  function access<T>(run: (db: DatabaseSync) => T): T {
    let db: DatabaseSync | undefined;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      db = new DatabaseSync(join(dir, "declarative.sqlite"));
      db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS registry (key INTEGER PRIMARY KEY CHECK(key=1), value TEXT NOT NULL)");
      return run(db);
    } catch {
      throw unavailable();
    } finally {
      db?.close();
    }
  }
  return {
    async read() {
      return access(db => {
        const row = db.prepare("SELECT value FROM registry WHERE key=1").get();
        if (row && typeof row.value !== "string") throw unavailable();
        return row ? row.value as string : null;
      });
    },
    async replace(expected, next, authorized) {
      return access(db => {
        if (!authorized()) return false;
        const result = expected === null
          ? db.prepare("INSERT OR IGNORE INTO registry(key,value) VALUES (1,?)").run(next)
          : db.prepare("UPDATE registry SET value=? WHERE key=1 AND value=?").run(next, expected);
        return result.changes === 1;
      });
    },
  };
}
