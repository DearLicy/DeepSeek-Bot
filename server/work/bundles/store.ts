import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../../atomic.ts";
import type { DshBundle, DshBundleAction, DshBundlePreview } from "../../../shared/dsh-bundles.ts";
import type { ActiveProfile } from "./bridge.ts";
import type { Command } from "./plugin.ts";
import { BundleError, digest, inspectRelease, npmName, npmVersion, release, sha, type Preview, type Release } from "./source.ts";

const receipt = z.object({ scope: sha, current: release, previous: release.optional() }).strict();
const state = z.object({ ok: z.literal(true), restartRequired: z.boolean().optional() });
const label = z.string().max(214);
const inventory = state.extend({ bundles: z.array(z.object({
  name: npmName, version: npmVersion.optional(), description: z.string().max(420).optional(), installSpec: z.string().max(315).optional(),
  installed: z.boolean(), enabled: z.boolean(), editable: z.boolean(), removable: z.boolean(),
  official: z.boolean(), source: z.enum(["builtin", "native"]), sha256: sha.optional(),
  rows: z.array(z.object({ id: label, module: label, active: z.boolean() })), overrides: z.array(label),
  problem: z.literal("请在原生插件页查看状态。").optional(),
})) });
const conflict = () => new BundleError("插件版本、授权或安装来源已变化，请刷新后重新确认。");
const damaged = () => new BundleError("本地插件包校验失败，请在 DSH 原生插件页核对安装状态。");
function rejected(reply?: unknown) {
  // 原生诊断会包含本机路径、安装日志或连接信息。这里只使用已知错误分类。
  const code = z.object({ problem: z.string() }).safeParse(reply).data?.problem;
  switch (code) {
    case "pnpm-missing": return new BundleError("内置原生插件安装器不可用，请重新安装工作运行环境。");
    case "incompatible-version": return new BundleError("该版本不兼容当前 DSH。");
    case "network": case "timeout": return new BundleError("下载原生依赖超时或网络不可用，请稍后重试。");
    case "build-blocked": return new BundleError("依赖要求运行构建脚本，已阻止自动执行。请在原生插件页核对。");
    case "integrity": case "unexpected-package": case "not-bundle": return damaged();
    case "disk-full": return new BundleError("工作设备磁盘空间不足。");
    case "permission": return new BundleError("工作设备拒绝写入原生插件目录。");
    default: return new BundleError("DSH 未完成操作，请在原生插件页查看安装和配置状态。");
  }
}
const identity = (row?: DshBundle) => row && JSON.stringify([row.name, row.version, row.sha256, row.enabled, row.source, row.installSpec]);
function offered(row: DshBundle | undefined, spec: string) {
  return row?.official && !row.installed && !row.enabled && !row.problem && row.installSpec === spec;
}

// DSH 拥有实际配置、依赖清单和生效状态。这里仅保存用户确认过的压缩包和两次校验记录。
function archives(profile: ActiveProfile) {
  const dir = join(profile.home, "bot-bundles");
  const scope = digest(Buffer.from(JSON.stringify([profile.workspaceId, profile.workspace])));
  const path = (name: string) => join(dir, digest(Buffer.from(name)) + ".json");
  const file = (item: Release) => join(dir, item.sha256 + ".tgz");
  function ensure() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw damaged();
  }
  function get(name: string) {
    const stat = lstatSync(path(name), { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.size > 4096) throw damaged();
    const info = receipt.parse(JSON.parse(readFileSync(path(name), "utf8")));
    if (info.scope !== scope || info.current.name !== name || (info.previous && info.previous.name !== name)) throw damaged();
    return info;
  }
  function verify(item: Release) {
    const stat = lstatSync(file(item), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 16 * 1024 * 1024 || digest(readFileSync(file(item))) !== item.sha256) throw damaged();
  }
  function forget(item?: Release) {
    if (item) rmSync(file(item), { force: true });
  }
  return {
    ensure, get, verify, forget,
    put(item: Release, data: Buffer) {
      if (digest(data) !== item.sha256) throw damaged();
      writeFileAtomic(file(item), data, { mode: 0o600 });
    },
    save(current: Release, previous?: Release) {
      writeFileAtomic(path(current.name), JSON.stringify({ scope, current, previous }), { mode: 0o600 });
    },
    drop(item: Release) {
      rmSync(path(item.name), { force: true });
      forget(item);
    },
  };
}

type Approval = { binding: string; profile: ActiveProfile; before?: string; preview: Preview; until: number };
export function createBundleStore(fetcher?: typeof fetch) {
  const pending = new Map<string, Approval>();
  function remember(entry: Approval) {
    while (pending.size >= 4) pending.delete(pending.keys().next().value!);
    const id = entry.preview.info.confirmation;
    pending.set(id, entry);
    setTimeout(() => pending.delete(id), Math.max(0, entry.until - Date.now())).unref();
  }

  return async (profile: ActiveProfile, binding: string, guard: () => void, action?: DshBundleAction) => {
    const files = archives(profile);
    guard();
    files.ensure();
    let restartRequired = false;
    let preview: DshBundlePreview | undefined;
    async function list(): Promise<DshBundle[]> {
      guard();
      const reply = inventory.safeParse(await profile.execute({ kind: "list" }));
      guard();
      if (!reply.success) throw rejected();
      return reply.data.bundles.map(row => {
        const editable = !!row.version && row.editable && row.installed && !row.problem;
        if (row.source === "builtin") return { ...row, editable, removable: false };
        const saved = row.sha256 && files.get(row.name);
        if (!saved || row.version !== saved.current.version || row.sha256 !== saved.current.sha256) {
          return { ...row, sha256: undefined, editable: false, removable: false };
        }
        return { ...row, editable, removable: row.removable && editable, source: "npm", previous: saved.previous?.version };
      });
    }
    async function change(command: Command) {
      guard();
      const reply = await profile.execute(command);
      const result = state.safeParse(reply);
      if (!result.success) throw rejected(reply);
      restartRequired ||= result.data.restartRequired === true;
    }
    const rows = await list();
    if (!action) return { bundles: rows };
    if (action.action === "inspect") {
      const inspected = await inspectRelease(action.spec, fetcher);
      guard();
      const { info, manifest } = inspected;
      const existing = rows.find(row => row.name === info.name);
      if (/cua|computer-use/i.test(info.name) ||
          existing && !offered(existing, action.spec) && (existing.official || existing.source !== "npm" || !existing.removable)) {
        throw new BundleError("此包由原生配置或设备权限管理，请使用相应的原生页面。");
      }
      if (existing?.version === info.version) throw new BundleError("该版本已安装，无需重复安装。");
      const compatible = await profile.execute({ kind: "compatibility", pkg: manifest });
      guard();
      if (!state.safeParse(compatible).success) throw new BundleError("该版本与当前 DSH 或设备系统不兼容，请选择其他版本。", 422);
      if (existing?.official && existing.description) info.description = existing.description;
      preview = info;
      remember({ binding, profile, before: identity(existing), preview: inspected, until: Date.now() + 300000 });
      return { bundles: rows, preview };
    }

    let next: Release | undefined;
    let target: DshBundle | undefined;
    if (action.action === "install") {
      const entry = pending.get(action.confirmation);
      if (!entry || entry.profile !== profile || entry.binding !== binding || entry.until <= Date.now() ||
          entry.preview.info.sha256 !== action.sha256) throw conflict();
      pending.delete(action.confirmation);
      const { name, version, sha256 } = entry.preview.info;
      target = rows.find(row => row.name === name);
      if (identity(target) !== entry.before) throw conflict();
      if (offered(target, name + "@" + version)) target = undefined;
      if (target && !target.removable) throw conflict();
      next = { name, version, sha256 };
      files.put(next, entry.preview.data);
    } else {
      target = rows.find(row => row.name === action.name);
      if (!target?.editable || target.version !== action.version) throw conflict();
    }
    const saved = target?.source === "npm" ? files.get(target.name) : undefined;
    if (target && target.source !== "builtin" && !saved) throw conflict();
    if (action.action === "enable" || action.action === "disable") {
      if (action.action === "enable" && saved) files.verify(saved.current);
      await change({ kind: action.action, name: action.name, version: action.version });
      try { guard(); }
      catch (error) {
        if (action.action === "enable" && !target?.enabled) {
          await profile.execute({ kind: "disable", name: action.name, version: action.version }).catch(() => {});
        }
        throw error;
      }
    } else if (action.action === "remove") {
      if (!target?.removable || !saved) throw conflict();
      await change({ kind: "remove", name: action.name, version: action.version });
      files.drop(saved.current);
      files.forget(saved.previous);
    } else {
      if (action.action === "rollback") next = saved?.previous;
      if (!next || target && !target.removable) throw conflict();
      files.verify(next);
      if (saved) {
        files.verify(saved.current);
        await change({ kind: "remove", name: saved.current.name, version: saved.current.version });
      }
      try {
        await change({ kind: "install", ...next });
      } catch (error) {
        // HMR 要求先移除旧包。若替换失败，只在授权仍有效时恢复原包和原启用状态。
        if (saved) {
          try {
            await change({ kind: "install", ...saved.current });
            if (target?.enabled) await change({ kind: "enable", name: saved.current.name, version: saved.current.version });
          } catch {
            throw new BundleError("原生包替换失败，尚未确认恢复状态。已保留原包，请在 DSH 原生设置中核对。");
          }
        }
        if (next.sha256 !== saved?.previous?.sha256) files.forget(next);
        throw error;
      }
      files.save(next, saved?.current);
      if (saved?.previous?.sha256 !== next.sha256) files.forget(saved?.previous);
    }
    guard();
    return { bundles: await list(), restartRequired };
  };
}
