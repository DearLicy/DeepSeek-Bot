import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { c } from "tar";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DshBundle } from "../../../shared/dsh-bundles.ts";
import type { RequestAuth } from "../../request-auth.ts";
import { packageInvocation, type ActiveProfile } from "./bridge.ts";
import type { Command } from "./plugin.ts";
import { createBundleRoutes } from "./routes.ts";
import { inspectRelease } from "./source.ts";

const name = "dsb-text-tools";
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "dsb-native-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

function registry(version: string, tamper?: "source" | "digest" | "patch") {
  const url = "https://registry.npmjs.org/" + name;
  const tarball = url + "/-/" + name + "-" + version + ".tgz";
  const dsh = { bundle: { patch: tamper === "patch" ? "../escape.yml" : "./cordis.patch.yml" } };
  const file = join(home, version + ".tgz");
  writeFileSync(join(home, "package.json"), JSON.stringify({ name, version, dsh }));
  writeFileSync(join(home, "cordis.patch.yml"), "- insert: []");
  c({ sync: true, cwd: home, file, prefix: "package", gzip: true }, ["package.json", "cordis.patch.yml"]);
  const bytes = readFileSync(file);
  const integrity = "sha512-" + createHash("sha512").update(tamper === "digest" ? "changed" : bytes).digest("base64");
  const responses = new Map([
    [tarball, Uint8Array.from(bytes)],
    [url + "/" + version, Uint8Array.from(Buffer.from(JSON.stringify({
      name, version, dist: { integrity, tarball: tamper === "source" ? "https://invalid.test/foreign.tgz" : tarball },
    })))],
  ]);
  return responses;
}
const fetcher = (data: ReturnType<typeof registry>): typeof fetch => async (url, options) => {
  expect(options?.redirect).toBe("error");
  expect(options?.credentials).toBe("omit");
  return new Response(data.get(String(url)), { status: data.has(String(url)) ? 200 : 404 });
};

function fixture(offer?: DshBundle) {
  const current = {
    sessionId: randomUUID(), workspaceId: randomUUID(), workspace: join(home, "workspace"), engine: "dsh" as const,
    botId: "bot", threadId: "thread", hostId: "host", turnId: "turn", instanceId: "instance", model: "model",
    requestId: "request", phase: "completed" as const, seq: 1, replySeq: 1,
  };
  const access = { revision: "approved", busy: false, allowed: true, online: true, mismatch: false,
    incompatible: false, fail: "", revokeOn: "" };
  let installed: DshBundle | undefined;
  const execute = vi.fn(async (cmd: Command) => {
    if (cmd.kind === access.revokeOn) access.allowed = false;
    if (cmd.kind === "list") return { ok: true, bundles: installed ? [installed] : offer ? [offer] : [] };
    if (cmd.kind === "compatibility") return { ok: !access.incompatible };
    if (cmd.kind === "install") {
      if (access.fail === cmd.version) return { ok: false };
      installed = {
        name, enabled: false, installed: true, version: cmd.version, sha256: cmd.sha256, official: false,
        rows: [], overrides: [], removable: true, editable: true, source: "native",
      };
    } else if (!installed) return { ok: false };
    else if (cmd.kind === "remove") installed = undefined;
    else installed.enabled = cmd.kind === "enable";
    return { ok: true };
  });
  const profile: ActiveProfile = {
    home, workspace: current.workspace, workspaceId: current.workspaceId, sessions: new Set([current.sessionId]),
    execute, exclusive: run => run(),
  };
  const route = createBundleRoutes({
    allowed: () => access.allowed, canEdit: (_, bot, thread) => bot === "bot" && thread === "thread",
    current: () => current, busy: () => access.busy,
    settings: { revision: () => access.revision, read: () => ({
      confirmed: true, mode: "work", engine: "dsh", workspace: access.mismatch ? "other" : current.workspace,
    }) },
    profile: () => access.online ? profile : undefined,
    fetcher: fetcher(new Map([...registry("1.0.0"), ...registry("1.1.0")])),
  });
  async function call(body?: object, auth: RequestAuth = { kind: "loopback", scopes: ["admin"], desktopViewer: true }) {
    const path = "/api/work/bots/bot/threads/thread/bundles";
    const json = vi.fn();
    await route({
      path, method: body ? "POST" : "GET", auth, url: new URL(path, "http://localhost"),
      req: {} as IncomingMessage, res: { setHeader: vi.fn() } as unknown as ServerResponse, json,
      readBody: vi.fn(async () => ({ sessionId: current.sessionId, ...body })),
    });
    return { status: json.mock.calls[0]?.[1], data: json.mock.calls[0]?.[2] };
  }
  async function inspect(version = "1.0.0") {
    const result = await call({ action: "inspect", spec: name + "@" + version });
    expect(result.status).toBe(200);
    const { sha256, confirmation } = result.data.preview;
    return { action: "install", sha256, confirmation, approved: true };
  }
  const change = (action: string, version = "1.0.0") => call({ action, name, version, approved: true });
  return { access, execute, call, inspect, change };
}

it("仅允许官方仓库固定版本和通过清单、归档、摘要校验的真实补丁", async () => {
  const fetch = vi.fn(fetcher(registry("1.0.0")));
  for (const spec of ["https://invalid.test/a.tgz", "@scope/x", "../path@1.0.0", name + "@latest", name + "@^1.0.0"]) {
    await expect(inspectRelease(spec, fetch)).rejects.toMatchObject({ status: 400 });
  }
  expect(fetch).not.toHaveBeenCalled();
  for (const tamper of ["source", "digest", "patch"] as const) {
    await expect(inspectRelease(name + "@1.0.0", fetcher(registry("1.0.0", tamper)))).rejects.toMatchObject({ status: 422 });
  }
  const preview = await inspectRelease(name + "@1.0.0", fetch);
  expect(preview.info.patch).toEqual(["cordis.patch.yml"]);
  expect(preview.info.sha256).toBe(createHash("sha256").update(preview.data).digest("hex"));
});

it("拒绝非本人、流票据、服务和伴随设备，授权的自托管会话只访问宿主", async () => {
  const { call, access, execute } = fixture();
  const now = Date.now();
  const paired: RequestAuth = {
    kind: "session", scopes: ["admin"], via: "bearer",
    session: {
      id: "paired", label: "测试设备", scopes: ["admin"], tokenHash: "0".repeat(64),
      createdAt: now, lastSeenAt: now, expiresAt: now + 60_000,
    },
  };
  for (const auth of [
    { kind: "loopback", scopes: ["admin"] },
    { kind: "loopback", scopes: ["admin"], desktopViewer: true, trust: "service" },
    { kind: "loopback", scopes: ["admin"], desktopViewer: true, companionDevice: "phone" },
    { ...paired, via: "ticket" }, { ...paired, scopes: ["client"] },
  ]) expect((await call(undefined, auth as RequestAuth)).status).toBe(403);
  expect(execute).not.toHaveBeenCalled();
  expect((await call(undefined, paired)).data.ready).toBe(true);
  access.online = false;
  expect((await call()).data.ready).toBe(false);
  access.online = true;
  access.mismatch = true;
  expect((await call()).data.ready).toBe(false);
});

it("安装授权只接受同一次预览、同一会话和同一授权版本，安装默认停用", async () => {
  const { access, call, inspect, execute } = fixture();
  const install = await inspect();
  expect((await call({ ...install, sessionId: randomUUID() })).status).toBe(409);
  expect((await call({ ...install, approved: false })).status).toBe(400);
  expect((await call({ ...install, sha256: "0".repeat(64) })).status).toBe(409);
  expect((await call({ ...install, link: "https://invalid.test" })).status).toBe(400);
  access.busy = true;
  expect((await call(install)).status).toBe(409);
  access.busy = false;
  access.revision = randomUUID();
  expect((await call(install)).status).toBe(409);
  expect(execute.mock.calls.some(([command]) => command.kind === "install")).toBe(false);
  const confirmed = await inspect();
  expect((await call(confirmed)).data.bundles[0]).toMatchObject({ enabled: false, source: "npm", sha256: confirmed.sha256 });
  expect((await call(confirmed)).status).toBe(409);
});

it("不接受不兼容包或篡改的缓存，启用中失效时立即停用", async () => {
  const { access, call, inspect, change, execute } = fixture();
  access.incompatible = true;
  expect((await call({ action: "inspect", spec: name + "@1.0.0" })).status).toBe(422);
  access.incompatible = false;
  const receipt = await inspect();
  await call(receipt);
  access.revokeOn = "enable";
  expect((await change("enable")).status).toBe(409);
  expect(execute.mock.calls.at(-1)?.[0].kind).toBe("disable");
  access.allowed = true;
  access.revokeOn = "";
  writeFileSync(join(home, "bot-bundles", receipt.sha256 + ".tgz"), "changed");
  expect((await change("enable")).status).toBe(409);
  expect((await call()).data.bundles[0].enabled).toBe(false);
});

it("升级失败恢复原包及启用状态，替换后允许回滚并卸载清理", async () => {
  const { access, call, inspect, change } = fixture();
  await call(await inspect());
  await change("enable");
  access.fail = "1.1.0";
  expect((await call(await inspect("1.1.0"))).status).toBe(409);
  expect((await call()).data.bundles[0]).toMatchObject({ version: "1.0.0", enabled: true });
  access.fail = "";
  const updated = (await call(await inspect("1.1.0"))).data.bundles[0];
  expect(updated).toMatchObject({ previous: "1.0.0", version: "1.1.0", enabled: false });
  expect((await change("rollback")).status).toBe(409);
  expect((await change("rollback", "1.1.0")).data.bundles[0].version).toBe("1.0.0");
  expect((await change("remove")).data.bundles).toEqual([]);
  expect(readdirSync(join(home, "bot-bundles"))).toEqual([]);
});

it("受管安装器不继承模型密钥、登录态或任意代理，默认禁止自动执行安装脚本", () => {
  const node = join(home, "bin", "node"), pnpm = join(home, "pnpm.cjs");
  const result = packageInvocation(node, home, pnpm, {
    DEEPSEEK_API_KEY: "private", npm_config_userconfig: "private", HTTPS_PROXY: "private", NODE_OPTIONS: "private",
  });
  expect(result.env.npm_config_ignore_scripts).toBe("true");
  expect(JSON.stringify(result)).not.toContain("private");
  expect(result.env.HOME).toBe(home);
  expect(result.args).toEqual([pnpm]);
});

it("官方按需项目只能经原生目录给出的确切版本安装", async () => {
  const offer: DshBundle = {
    name, installed: false, enabled: false, official: true, editable: false, removable: false,
    source: "native", installSpec: name + "@1.0.0", description: "官方插件示例", rows: [], overrides: [],
  };
  const { call, inspect } = fixture(offer);
  expect((await call()).data.bundles[0].installSpec).toBe(offer.installSpec);
  expect((await call({ action: "inspect", spec: name + "@1.1.0" })).status).toBe(409);
  const installed = (await call(await inspect())).data.bundles[0];
  expect(installed).toMatchObject({ installed: true, version: "1.0.0", enabled: false });
});
