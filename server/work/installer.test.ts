import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGED_NATIVE_INTEGRITY, MANAGED_NODE_VERSION, MANAGED_PACKAGES } from "../engine-versions.ts";
import * as procs from "../procs.ts";
import {
  cancelManagedEngineInstall, getManagedEngine, installManagedEngine, isManagedEngineId, managedEngineStatus, type ManagedEngineId,
} from "./installer.ts";

const platform = process.platform + "-" + process.arch;
let scratch: string;
let options: { dataDir: string; runtimeDir: string };
let node: string;
let npm: string;

function put(file: string, body = "") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "工作引擎 测试-"));
  options = { dataDir: join(scratch, "data"), runtimeDir: join(scratch, "runtime") };
  const windows = process.platform === "win32";
  node = join(options.runtimeDir, windows ? "node.exe" : "bin/node");
  npm = join(options.runtimeDir, windows ? "node_modules" : "lib/node_modules", "npm/bin/npm-cli.js");
  put(node);
  put(npm);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

type Failure = "包摘要" | "平台摘要" | "版本" | "缺少文件" | "下载失败" | "等待取消" | "运行环境";

// 模拟进程边界，保留安装目录、锁校验、版本确认、活动记录与回退的真实文件操作。
function fixture(id: ManagedEngineId) {
  const pin = MANAGED_PACKAGES[id];
  const native = pin.name + "-" + platform;
  const state: { failure?: Failure } = {};
  const stop = vi.spyOn(procs, "killCliTree").mockResolvedValue(true);
  const spawn = vi.spyOn(procs, "spawnCli").mockImplementation((command, args, opts) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    }) as unknown as ReturnType<typeof procs.spawnCli>;
    queueMicrotask(() => {
      const root = String(opts.cwd);
      if (args[0] === npm && args[1] === "install") {
        const resolved = "https://registry.npmjs.org/package.tgz";
        const packages = {
          ["node_modules/" + pin.name]: { version: pin.version, resolved, integrity: state.failure === "包摘要" ? "unknown" : pin.integrity },
          ["node_modules/" + native]: {
            version: id === "codex" ? pin.version + "-" + platform : pin.version, resolved,
            integrity: id !== "dsh" && state.failure !== "平台摘要" ? MANAGED_NATIVE_INTEGRITY[id][platform] : "unknown",
          },
        };
        put(join(root, "package-lock.json"), JSON.stringify({ packages }));
      } else if (args[0] === npm && args[1] === "ci") {
        if (state.failure === "等待取消") return;
        if (state.failure === "下载失败") {
          child.stderr.emit("data", Buffer.from("npm error code ENOSPC fixture-private-error"));
          child.emit("close", 1);
          return;
        }
        if (state.failure !== "缺少文件") {
          const bin = id === "dsh" ? join(pin.name, "lib/bin.js") :
            join(native, "vendor", "target", "bin", id + (process.platform === "win32" ? ".exe" : ""));
          put(join(root, "node_modules", bin));
        }
      } else {
        const checkNode = command === node && args.length === 1;
        const version = checkNode ? (state.failure === "运行环境" ? "v20.0.0" : "v" + MANAGED_NODE_VERSION) :
          (state.failure === "版本" ? "0.0.0" : id + " " + pin.version);
        child.stdout.emit("data", Buffer.from(version));
      }
      child.emit("close", 0);
    });
    return child;
  });
  return { spawn, stop, state };
}

describe("安装内置工作引擎", () => {
  it.each(["claude", "codex", "dsh"] as const)("用独立运行环境安装 %s 并合并重复点击", async (id) => {
    const { spawn } = fixture(id);
    vi.stubEnv("ANTHROPIC_API_KEY", "fixture-personal");
    vi.stubEnv("NODE_OPTIONS", "fixture-personal");
    vi.stubEnv("npm_config_userconfig", "fixture-personal");
    vi.stubEnv("PATH", "");
    const first = installManagedEngine(id, options);
    expect(managedEngineStatus(id, options)).toMatchObject({ installed: false, installing: true });
    const [engine, second] = await Promise.all([first, installManagedEngine(id, options)]);
    expect(engine).toEqual(second);
    expect(getManagedEngine(id, options)).toEqual(engine);
    expect(await installManagedEngine(id, options)).toEqual(engine);
    expect(managedEngineStatus(id, options)).toMatchObject({ installed: true, installing: false, version: MANAGED_PACKAGES[id].version });
    expect(engine.node).toBe(node);
    expect(engine.args).toHaveLength(id === "dsh" ? 1 : 0);
    expect(engine.command === node).toBe(id === "dsh");
    expect(spawn).toHaveBeenCalledTimes(4);
    for (const [command, args, opts] of spawn.mock.calls) {
      expect([node, engine.command]).toContain(command);
      expect(opts.env?.PATH).toBe(dirname(node));
      expect(JSON.stringify(opts.env)).not.toContain("fixture-personal");
      if (args[0] === npm) {
        expect(args).toContain("--ignore-scripts");
        expect(args).not.toContain("-g");
      }
    }
    expect(existsSync(join(engine.root, ".install"))).toBe(false);
    expect(process.env.PATH).toBe("");
  });

  it.each(["包摘要", "平台摘要", "运行环境"] as const)("拒绝错误的%s，未执行安装包", async (failure) => {
    const { state, spawn } = fixture("codex");
    state.failure = failure;
    await expect(installManagedEngine("codex", options)).rejects.toThrow(/不匹配/);
    expect(spawn.mock.calls.some(([, args]) => args[1] === "ci")).toBe(false);
    expect(getManagedEngine("codex", options)).toBeNull();
  });

  it.each(["版本", "缺少文件", "下载失败"] as const)("修复遇到%s时保留原副本并清除中间状态", async (failure) => {
    const { state } = fixture("claude");
    const previous = await installManagedEngine("claude", options);
    state.failure = failure;
    const result = installManagedEngine("claude", { ...options, force: true });
    await expect(result).rejects.toThrow({ "版本": "版本不一致", "缺少文件": "缺少当前平台", "下载失败": "ENOSPC" }[failure]);
    await expect(result).rejects.not.toThrow("fixture-private-error");
    expect(getManagedEngine("claude", options)).toEqual(previous);
    expect(managedEngineStatus("claude", options).installing).toBe(false);
    state.failure = undefined;
    const replacement = await installManagedEngine("claude", { ...options, force: true });
    expect(replacement.root).not.toBe(previous.root);
    expect(existsSync(previous.command)).toBe(true);
  });

  it("只取消当前宿主和引擎的安装，释放任务后可以重试", async () => {
    const { state, spawn, stop } = fixture("dsh");
    state.failure = "等待取消";
    const pending = installManagedEngine("dsh", options);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
    expect(cancelManagedEngineInstall("codex", options)).toBe(false);
    expect(cancelManagedEngineInstall("dsh", { dataDir: scratch })).toBe(false);
    expect(cancelManagedEngineInstall("dsh", options)).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(managedEngineStatus("dsh", options)).toMatchObject({ installing: false, installed: false });
    state.failure = undefined;
    await expect(installManagedEngine("dsh", options)).resolves.toMatchObject({ id: "dsh" });
  });

  it("发行包 DSH 可直接使用，修复另存在用户数据目录", async () => {
    const { spawn } = fixture("dsh");
    const bundled = await installManagedEngine("dsh", { ...options, dataDir: join(options.runtimeDir, "bundled") });
    expect(await installManagedEngine("dsh", options)).toEqual(bundled);
    expect(spawn).toHaveBeenCalledTimes(4);
    const fixed = await installManagedEngine("dsh", { ...options, force: true });
    expect(fixed.root.startsWith(options.dataDir)).toBe(true);
    expect(getManagedEngine("dsh", options)).toEqual(fixed);
    rmSync(fixed.args[0]);
    expect(getManagedEngine("dsh", options)).toEqual(bundled);
  });

  it("篡改的活动路径不得指向安装目录之外", async () => {
    fixture("dsh");
    const engine = await installManagedEngine("dsh", options);
    const file = join(dirname(engine.root), "current.json");
    const current = JSON.parse(readFileSync(file, "utf8"));
    put(file, JSON.stringify({ ...current, release: "../../other" }));
    expect(getManagedEngine("dsh", options)).toBeNull();
    put(file, JSON.stringify({ ...current, entry: "../bin.js" }));
    expect(getManagedEngine("dsh", options)).toBeNull();
  });

  it("拒绝任意包名、已取消的请求和缺少的内置运行环境", async () => {
    const { spawn } = fixture("dsh");
    for (const unknown of ["__proto__", "../codex", "opencode", "dsh@latest", "constructor"]) {
      expect(isManagedEngineId(unknown)).toBe(false);
      await expect(installManagedEngine(unknown as ManagedEngineId, options)).rejects.toThrow("不支持");
    }
    await expect(installManagedEngine("dsh", { ...options, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    rmSync(node);
    await expect(installManagedEngine("dsh", options)).rejects.toThrow("缺少内置");
    expect(spawn).not.toHaveBeenCalled();
  });
});
