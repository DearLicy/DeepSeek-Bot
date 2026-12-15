// 桌面和自托管发行时使用相同工具。整个下载包校验后再在 Actions 临时目录解包。
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { x } from "tar";
assert.equal(process.env.GITHUB_ACTIONS, "true");
const root = resolve(process.env.DEEPSEEK_BOT_RUNTIME_DIR || "dist-native/work-runtime");
const target = join(root, "package-manager");
const version = "10.33.0";
const integrity = "sha512-EFaLtKavtYyes2MNqQzJUWQXq+vT+rvmc58K55VyjaFJHp21pUTHatjrdXD1xLs9bGN7LLQb/c20f6gjyGSTGQ==";
const response = await fetch("https://registry.npmjs.org/pnpm/-/pnpm-" + version + ".tgz",
  { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(90000) });
assert.ok(response.ok);
const data = Buffer.from(await response.arrayBuffer());
assert.equal("sha512-" + createHash("sha512").update(data).digest("base64"), integrity);
const file = join(process.env.RUNNER_TEMP, "dsb-pnpm-" + version + ".tgz");
await mkdir(target, { recursive: true });
try {
  await writeFile(file, data);
  await x({ file, cwd: target, strip: 1, strict: true });
  assert.equal(JSON.parse(await readFile(join(target, "package.json"), "utf8")).version, version);
} finally { await rm(file, { force: true }); }
console.log("已校验 DSH 原生包管理工具", version);
