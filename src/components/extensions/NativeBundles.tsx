import { useState } from "react";
import { askComputerPanelView, openComputerPanelOn } from "@/lib/computer-panel-focus";
import { relayLink, type ServerLink } from "@/lib/relay-server";
import { api } from "@/state/api";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import type { DshBundle, DshBundleAction, DshBundlePreview, DshBundles } from "../../../shared/dsh-bundles.ts";
import { AppsSection } from "../AppsSection";
import { compact, Details, ExtensionNotice, ExtensionTile, Fact, inputStyle, linkButton, matches, primary, Prompt } from "./ExtensionRows";
import { useExtensionChannel } from "./useExtensionChannel";

type Props = { host: ServerLink | null; bot: Bot; search: string; onClose: () => void };
type Change = Extract<DshBundleAction, { name: string }>["action"];
const verbs = { enable: "启用", disable: "停用", remove: "卸载", rollback: "回滚" };
const origins = { builtin: "DSH 内置", native: "原生配置", npm: "npm 公共仓库" };
const warning = "原生包可在工作设备上运行代码、访问工作区、进程和网络。请仅启用可信的包。";
function SubagentNote({ name }: { name: string }) {
  if (!name.startsWith("@deepseek-ai/dsh-subagent-")) return null;
  return <p className="rounded-lg bg-control/50 px-3 py-2">
    这是可选的 DSH 原生子智能体，使用独立的原生模型设置。要沿用程序当前的模型，请在会话的工作模式中直接选择 Codex、Claude 或 DSH。
  </p>;
}
function officialOffer(bundle: DshBundle) {
  return !bundle.installed && !bundle.enabled && !bundle.problem && bundle.official && bundle.installSpec?.startsWith(bundle.name + "@")
    ? bundle.installSpec : undefined;
}
function valid(data: DshBundles) {
  return data.profile === "web" && typeof data.ready === "boolean" && Array.isArray(data.bundles)
    && (!data.ready || !!data.sessionId);
}

function InspectForm({ disabled, name, inspect }: {
  disabled: boolean; name?: string; inspect: (spec: string) => void;
}) {
  const [spec, setSpec] = useState(name ? name + "@" : "");
  return <form autoComplete="off" className="flex flex-wrap items-end gap-2 px-1" onSubmit={e => {
    e.preventDefault();
    if (!name || spec.trim().startsWith(name + "@")) inspect(spec.trim());
  }}>
    <label className="flex min-w-44 flex-1 flex-col gap-1 text-ink-secondary">
      {name ? "输入要安装的新版本" : "使用 npm 包名和固定版本安装"}
      <input className={inputStyle} spellCheck={false} value={spec} required maxLength={315} disabled={disabled}
        aria-label="原生包及版本" placeholder="@scope/package@1.0.0" onChange={e => setSpec(e.target.value)} />
    </label>
    <button type="submit" className={compact} data-bundle-action="inspect" disabled={disabled || !spec.trim() ||
      !!name && (!spec.trim().startsWith(name + "@") || spec.trim() === name + "@")}>预览安装</button>
  </form>;
}

function BundleFacts({ bundle }: { bundle: DshBundle }) {
  return <dl>
    <Fact name="版本">{bundle.version ?? officialOffer(bundle)?.slice(bundle.name.length + 1) ?? "未标注"}</Fact>
    <Fact name="来源">{origins[bundle.source]}{bundle.official && " · 官方"}</Fact>
    <Fact name="状态">{!bundle.installed ? "未安装" : bundle.enabled ? "已启用" : "已停用"}</Fact>
    <Fact name="说明">{bundle.description}</Fact>
    <Fact name="模块">{bundle.rows.map(row => row.module + " · " + row.id + (row.active ? "（生效）" : "（未生效）")).join("\n")}</Fact>
    <Fact name="配置覆盖">{bundle.overrides.join("\n")}</Fact>
    <Fact name="SHA-256">{bundle.sha256}</Fact>
    <Fact name="可回滚至">{bundle.previous}</Fact>
  </dl>;
}

function InstallPreview({ preview, previous }: { preview: DshBundlePreview; previous?: DshBundle }) {
  return <div data-bundle-preview={preview.name} className="space-y-3">
    <SubagentNote name={preview.name} />
    <dl>
      <Fact name="包名">{preview.name}</Fact>
      <Fact name="版本">{previous?.version && previous.version + " → "}{preview.version}</Fact>
      <Fact name="说明">{preview.description}</Fact>
      <Fact name="来源">{preview.source}</Fact>
      <Fact name="大小">{preview.bytes.toLocaleString("zh-CN")} 字节</Fact>
      <Fact name="运行要求">{preview.requirements}</Fact>
      <Fact name="SHA-256">{preview.sha256}</Fact>
      <Fact name="权限">{preview.permissions.join("\n")}</Fact>
    </dl>
    {!!preview.patch.length && <details><summary className={linkButton}>查看配置补丁</summary><Prompt>{preview.patch.join("\n")}</Prompt></details>}
    <p>安装后默认停用。启用前需再次确认。</p>
  </div>;
}

/** 操作限定到当前工作会话。客户端只提交一次确认值和摘要，不接触原生包本体。 */
export function NativeBundles({ host, bot, search, onClose }: Props) {
  const dispatch = useStoreDispatch();
  const path = "/api/work/bots/" + encodeURIComponent(bot.id) + "/threads/" + encodeURIComponent(bot.threadId) + "/bundles";
  const { data, busy, error, reload, run, accept } = useExtensionChannel(host, path, valid);
  const [selected, select] = useState("");
  const [preview, setPreview] = useState<DshBundlePreview>();
  const [confirm, setConfirm] = useState<Change>();
  const [notice, setNotice] = useState("");
  const [upgrade, setUpgrade] = useState(false);
  function clear() {
    setConfirm(undefined);
    setPreview(undefined);
    setNotice("");
  }
  function back() {
    if (!confirm && !preview) { select(""); setUpgrade(false); }
    clear();
  }
  function retry() {
    clear();
    select("");
    setUpgrade(false);
    void reload();
  }
  function showBot() {
    if (relayLink() !== host) return;
    onClose();
    dispatch({ type: "select", id: bot.id });
  }
  if (!data?.ready || !data.sessionId) return <>
    <ExtensionNotice busy={busy} error={error} retry={retry}>{data?.message || "正在读取 DSH 原生包…"}</ExtensionNotice>
    {!busy && <div className="space-y-2 px-2">
      <p className="text-ink-secondary">原生包需要已授权的工作设备。纯网页请先配对自托管服务。</p>
      <button type="button" className={compact} onClick={showBot}>前往「{bot.name}」选择 DSH 工作</button>
      <button type="button" className={linkButton} onClick={retry}>重新读取</button>
    </div>}
  </>;

  const sessionId = data.sessionId;
  const bundle = data.bundles.find(item => item.name === selected);
  const offer = bundle && officialOffer(bundle);
  function submit(action: DshBundleAction) {
    setNotice("");
    void run(signal => api<DshBundles>(path, { method: "POST", body: JSON.stringify(action), signal, timeoutMs: 180_000 }), next => {
      if (!next.ready || next.sessionId !== sessionId || next.workspace !== data?.workspace) {
        throw Object.assign(new Error(), { status: 409 });
      }
      if (action.action === "inspect") {
        const item = next.preview;
        if (!item || action.spec !== item.name + "@" + item.version || !item.confirmation || !/^[a-f0-9]{64}$/.test(item.sha256)) {
          throw Object.assign(new Error(), { status: 409 });
        }
        accept(next);
        setPreview(item);
      } else {
        accept(next);
        clear();
        setUpgrade(false);
        if (action.action === "install") {
          select(preview?.name ?? "");
          setNotice("已安装原生包，请检查状态后决定是否启用。");
        } else {
          if (action.action === "remove") select("");
          setNotice("已" + verbs[action.action] + "原生包。");
        }
      }
    });
  }
  const inspect = (spec: string) => submit({ action: "inspect", sessionId, spec });
  const visible = data.bundles.filter(item => matches(search, item.name, item.description, origins[item.source], ...item.rows.map(row => row.module)));
  return <div className="space-y-3 [overflow-wrap:anywhere]">
    <ExtensionNotice error={error} busy={busy} retry={retry}>{notice || (busy ? "正在处理原生包…" : "")}</ExtensionNotice>
    {data.restartRequired && <ExtensionNotice>请在工作设备上重启 DSH，使变更生效。</ExtensionNotice>}
    <div className="space-y-1 px-2 text-ink-secondary">
      <p>DSH {data.runtime} · 原生网页配置 · {bot.name}</p>
      <p>工作区 · {data.workspace || "当前工作区"}</p>
      {!host && window.ogb?.workView ? <button type="button" className={linkButton} disabled={busy}
        onClick={event => {
          if (relayLink() !== host) return;
          showBot();
          openComputerPanelOn(dispatch, bot.id, "computer", event.currentTarget, event.detail === 0);
          askComputerPanelView(bot.id, "computer");
        }}>前往计算机面板接管 DSH，查看设置和市场</button>
        : <p>原生设置、市场和客户端模块可在运行任务的桌面端接管 DSH 后查看。</p>}
    </div>
    {preview ? <Details title="确认安装原生包" onBack={back} busy={busy}>
      <InstallPreview preview={preview} previous={data.bundles.find(item => item.name === preview.name)} />
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={compact} onClick={back} disabled={busy}>取消</button>
        <button type="button" className={primary} data-bundle-action="install" disabled={busy}
          onClick={() => submit({ action: "install", sessionId, confirmation: preview.confirmation, sha256: preview.sha256, approved: true })}>
          确认安装并保持停用
        </button>
      </div>
    </Details> : bundle ? <Details title={confirm ? "确认" + verbs[confirm] + " · " + bundle.name : bundle.name} onBack={back} busy={busy}>
      <BundleFacts bundle={bundle} />
      <SubagentNote name={bundle.name} />
      <p className="text-ink-secondary">{warning}</p>
      {bundle.problem && <ExtensionNotice error={bundle.problem} />}
      {offer ? <div><button type="button" data-bundle-action="official" className={primary} disabled={busy}
        onClick={() => inspect(offer)}>预览安装官方包</button></div>
        : confirm && bundle.version ? <div className="space-y-2">
        {confirm === "rollback" && <p>将恢复至 {bundle.previous} 并保持停用。</p>}
        {confirm === "remove" && <p>卸载后会移除当前版本和回滚副本。</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={compact} onClick={back} disabled={busy}>取消</button>
          <button type="button" className={primary} data-bundle-confirm={confirm} disabled={busy}
            onClick={() => { if (bundle.version) submit({ action: confirm, sessionId, name: bundle.name, version: bundle.version, approved: true }); }}>
            确认{verbs[confirm]}
          </button>
        </div>
      </div> : bundle.editable && bundle.version ? <>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={compact} disabled={busy} data-bundle-action={bundle.enabled ? "disable" : "enable"}
            onClick={() => setConfirm(bundle.enabled ? "disable" : "enable")}>{bundle.enabled ? "停用" : "启用"}</button>
          {bundle.removable && <>
            {!bundle.official && <button type="button" className={compact} disabled={busy} data-bundle-action="upgrade" aria-expanded={upgrade}
              onClick={() => setUpgrade(!upgrade)}>{upgrade ? "收起" : "更新版本"}</button>}
            {bundle.previous && <button type="button" className={compact} disabled={busy} data-bundle-action="rollback"
              onClick={() => setConfirm("rollback")}>回滚</button>}
            <button type="button" className={linkButton} disabled={busy} data-bundle-action="remove"
              onClick={() => setConfirm("remove")}>卸载</button>
          </>}
        </div>
        {upgrade && bundle.removable && !bundle.official && <InspectForm disabled={busy} inspect={inspect} name={bundle.name} />}
      </> : <p className="text-ink-secondary">此包由 DSH 原生配置或设备权限管理。</p>}
    </Details> : <>
      <InspectForm disabled={busy} inspect={inspect} />
      {visible.length ? <AppsSection id="extensions-dsh" title="原生包" note={String(visible.length)}>
        {visible.map(item => <ExtensionTile key={item.name} id={item.name} name={item.name} version={item.version} kind="native"
          description={item.name.startsWith("@deepseek-ai/dsh-subagent-") ? "可选原生子智能体 · 使用独立的模型设置" : item.description || item.problem || origins[item.source]}
          action={officialOffer(item) ? "预览安装" : !item.installed ? "未安装" : item.enabled ? "已启用" : "已停用"} disabled={busy}
          onClick={() => {
            clear();
            const spec = officialOffer(item);
            if (spec) inspect(spec);
            else select(item.name);
          }} />)}
      </AppsSection> : <ExtensionNotice>{search.trim() ? "没有匹配的原生包。" : "尚未安装原生包。"}</ExtensionNotice>}
    </>}
  </div>;
}
