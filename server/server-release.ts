import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { LATEST_RELEASE_URL } from "./update-check.ts";

const VERSION = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const LIMIT = 512 * 1024 * 1024;

export function serverReleaseURL(version: string): string {
  if (!VERSION.test(version)) throw new Error("Invalid server release version");
  return `https://github.com/DearLicy/DeepSeek-Bot/releases/download/v${version}/DeepSeek-Bot-server-${version}.tgz`;
}

function install(file: string, version: string, prefix?: string) {
  const manifest = spawnSync("tar", ["-xOzf", file, "package/package.json"], { encoding: "utf8", timeout: 15_000 });
  if (manifest.status !== 0) throw new Error("Could not read package/package.json from the server release");
  const pkg = JSON.parse(manifest.stdout);
  if (pkg?.name !== "deepseek-bot" || pkg.version !== version) throw new Error("Unexpected server package name or version");
  const args = ["install", ...(prefix ? ["--prefix", prefix] : ["-g"]), file, "--no-audit", "--no-fund", "--omit=dev"];
  const installed = process.platform === "win32"
    ? spawnSync(process.execPath, [join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), ...args], { stdio: "inherit" })
    : spawnSync("npm", args, { stdio: "inherit" });
  if (installed.status !== 0) throw new Error("Could not install the verified server release");
}

/** Local CLI only. The release archive and checksum are siblings in this project's GitHub release. */
export async function installServerRelease(argv: string[], fetcher: typeof fetch = fetch, installFile = install): Promise<number> {
  const { values } = parseArgs({ args: argv, options: {
    global: { type: "boolean" }, prefix: { type: "string" }, version: { type: "string" },
  } });
  if (!!values.global === !!values.prefix || values.prefix === "") throw new Error("Specify --global or --prefix DIR");
  const request = async (url: string) => {
    const response = await fetcher(url, { credentials: "omit", signal: AbortSignal.timeout(120_000) });
    if (!response.ok || (response.url && !response.url.startsWith("https://"))) {
      throw new Error(`Server release unavailable (HTTP ${response.status})`);
    }
    return response;
  };
  let version = values.version;
  if (version === undefined) {
    const { tag_name } = await (await request(LATEST_RELEASE_URL)).json() as { tag_name?: string };
    if (!tag_name || !tag_name.startsWith("v")) throw new Error("No tagged server release");
    version = tag_name.slice(1);
  }
  const url = serverReleaseURL(version);
  const expected = (await (await request(url + ".sha256")).text()).trim().split(/\s+/)[0];
  if (!expected || !/^[0-9a-f]{64}$/i.test(expected)) throw new Error("Invalid release checksum");
  const dir = mkdtempSync(join(tmpdir(), "deepseek-bot-release-"));
  try {
    const file = join(dir, "server.tgz");
    const response = await request(url);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty server release");
    const hash = createHash("sha256");
    async function* download() {
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader!.read();
          if (done) return;
          size += value.byteLength;
          if (size > LIMIT) throw new Error("Server release exceeds size limit");
          hash.update(value);
          yield value;
        }
      } finally {
        await reader!.cancel().catch(() => {});
      }
    }
    await pipeline(download(), createWriteStream(file, { flags: "wx", mode: 0o600 }));
    if (hash.digest("hex") !== expected.toLowerCase()) throw new Error("Server release checksum mismatch");
    installFile(file, version, values.prefix ? resolve(values.prefix) : undefined);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
