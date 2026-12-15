import { useState } from "react";
import type { Bot } from "@/state/store";
import { permissionsFor, supportsPlatform, type Field, type PluginPlatform } from "../../../packages/plugin-sdk/index.ts";
import type {
  Installation, Permission, Plugin, PluginAction, PluginHost, PluginPreview, PluginResult, PluginSnapshot,
} from "../../../shared/plugins/types.ts";
import { Select } from "../Select";
import { compact, Details, ExtensionNotice, Fact, inputStyle, linkButton, primary, Prompt } from "./ExtensionRows";

const platforms: Record<PluginPlatform, string> = { desktop: "桌面", server: "自托管服务", pages: "纯网页" };
const permissions: Record<Permission, string> = {
  draft: "填写聊天草稿", work: "填写工作草稿", team: "导入助手团队", theme: "更改外观",
  card: "展示卡片", workflow: "生成工作步骤", trigger: "创建日程或事件触发器",
};
export const hostName = (host: PluginHost) => platforms[host === "browser" ? "pages" : host];

export function WorkspaceOption({ value, onChange }: { value: boolean; onChange: (value: boolean) => void }) {
  return <label className="flex items-center gap-2 text-[13px]">
    <input type="checkbox" data-extension-workspace="" checked={value} onChange={e => onChange(e.target.checked)} />
    仅在当前工作区可用
  </label>;
}

type SharedProps = {
  snapshot: PluginSnapshot;
  bots: Bot[];
  bot: Bot;
  busy: boolean;
  onBack: () => void;
  submit: (action: PluginAction) => void;
};

function PluginFacts({ plugin, snapshot, bots, bot, preview, workspace, fileDigest }: Pick<SharedProps, "snapshot" | "bots" | "bot"> & {
  plugin: Plugin; preview?: PluginPreview; workspace: boolean; fileDigest?: boolean;
}) {
  const row = snapshot.installed.find(item => item.plugin.id === plugin.id);
  const target = row?.scope?.bot ? bots.find(item => item.id === row.scope?.bot)?.name ?? "其他助手" : bot.name;
  const scope = row ? row.scope?.workspace === undefined ? "不限工作区"
    : row.scope.workspace === snapshot.workspace ? "当前工作区" : "其他工作区"
    : workspace ? "当前工作区" : "不限工作区";
  const builtin = snapshot.builtin.some(item => item.id === plugin.id);
  const digest = preview?.sha256 ?? row?.source?.sha256;
  const platformNames = plugin.platforms?.map(item => platforms[item]) ?? Object.values(platforms);
  return <>
    <p className="text-ink-secondary">{plugin.description}</p>
    <dl>
      <Fact name="版本">{row && row.plugin.version !== plugin.version ? row.plugin.version + " → " : ""}{plugin.version}</Fact>
      <Fact name="来源">{preview?.source ?? row?.source?.index ?? (builtin ? "内置目录" : "本地清单")}</Fact>
      <Fact name="作者">{plugin.author}</Fact>
      <Fact name="许可">{plugin.license}</Fact>
      <Fact name="适用平台">{platformNames.join("、")}</Fact>
      <Fact name="当前宿主">{hostName(snapshot.host)}</Fact>
      <Fact name="生效范围">{target} · {scope}</Fact>
      <Fact name="权限">{(preview?.permissions ?? permissionsFor(plugin)).map(item => permissions[item]).join("、") || "无"}</Fact>
      <Fact name="依赖">{plugin.requires?.map(item => item.id + " ≥ " + item.minVersion).join("、")}</Fact>
      <Fact name="冲突">{plugin.conflicts?.join("、")}</Fact>
      <Fact name="更新内容">{plugin.changes}</Fact>
      <Fact name="配置迁移">{plugin.migrations?.map(item => item.from + " → " + item.to).join("、")}</Fact>
      {preview && plugin.settings?.map(field => <Fact key={field.key} name={field.label}>{preview.config[field.key]}</Fact>)}
      {digest && <Fact name="SHA-256">
        <span className="text-ink-secondary">{fileDigest || row?.source ? "原始文件" : "解析后清单"} · </span>
        <code className="break-all text-[12px]">{digest}</code>
      </Fact>}
    </dl>
    <details><summary className={linkButton}>查看清单</summary><Prompt>{JSON.stringify(plugin, null, 2)}</Prompt></details>
  </>;
}

function ResultPreview({ result }: { result: PluginResult }) {
  const trigger = result.trigger;
  const theme = result.theme;
  const work = result.kind === "work" || (result.kind === "routine" && result.target === "work");
  return <div className="space-y-2">
    <h4 className="font-semibold">{result.label}</h4>
    {trigger && <p>{trigger.type === "daily" ? "每天 " + trigger.time : "收到事件 " + trigger.event}</p>}
    {theme && <p>{{ light: "浅色", dark: "深色", system: "跟随系统" }[theme.mode]} {theme.accent}</p>}
    <Prompt>{work ? "/work " + result.text : result.text}</Prompt>
    {result.team?.map((member, i) => <details key={i}><summary className={linkButton}>{member.name}</summary><Prompt>{member.instructions}</Prompt></details>)}
    <p className="text-ink-secondary">确认后可在下一步检查并使用内容，不会自动发送消息或启动任务。</p>
  </div>;
}

export function ReviewPlugin({ snapshot, bots, bot, busy, onBack, submit, preview, workspace, fileDigest }: SharedProps & {
  preview: PluginPreview; workspace: boolean; fileDigest: boolean;
}) {
  const installed = snapshot.installed.find(item => item.plugin.id === preview.plugin.id);
  return <Details title={preview.title + " · " + preview.plugin.name} onBack={onBack} busy={busy}>
    <div className="space-y-3" data-extension-preview={preview.plugin.id}>
      <PluginFacts plugin={preview.plugin} snapshot={snapshot} bots={bots} bot={bot} preview={preview} workspace={workspace} fileDigest={fileDigest} />
      {preview.result ? <ResultPreview result={preview.result} />
        : <p className="text-ink-secondary">{installed ? "保留原来的绑定和启停状态。" : "安装后对所选助手启用。"}声明式扩展仅使用列出的功能，不运行外部代码。</p>}
    </div>
    <div className="flex flex-wrap justify-end gap-2">
      <button type="button" className={compact} onClick={onBack} disabled={busy}>取消</button>
      <button type="button" className={primary} data-extension-confirm="" disabled={busy}
        onClick={() => submit({ type: "confirm", token: preview.token })}>
        {preview.result ? "确认并继续" : preview.title}
      </button>
    </div>
  </Details>;
}

function Fields({ fields, initial, action, onSubmit }: {
  fields: Field[]; initial?: Record<string, string>; action: string; onSubmit: (values: Record<string, string>) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map(field => [field.key, initial?.[field.key] ?? field.initial])));
  return <form className="grid min-w-0 grid-cols-1 gap-2 @xl:grid-cols-2" autoComplete="off"
    onSubmit={event => { event.preventDefault(); onSubmit(values); }}>
    {fields.map(({ key, label, choices }) => <label key={key} className="flex min-w-0 flex-col gap-1">
      {label}
      {choices ? <Select name={key} value={values[key]} aria-label={label} onChange={e => setValues({ ...values, [key]: e.target.value })}>
        {choices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
      </Select>
        : <input name={key} aria-label={label} value={values[key]} className={inputStyle} maxLength={128} required
          onChange={e => setValues({ ...values, [key]: e.target.value })} />}
    </label>)}
    <div className="col-span-full flex flex-wrap items-center justify-between gap-2">
      <span className="text-[12px] text-ink-secondary">请勿填写密码、令牌或密钥。</span>
      <button type="submit" className={compact} disabled={Object.values(values).some(value => !value.trim())}>{action}</button>
    </div>
  </form>;
}

function Commands({ plugin, submit, selected, onSelect }: {
  plugin: Plugin; submit: SharedProps["submit"]; selected?: number; onSelect: (index?: number) => void;
}) {
  const id = plugin.id;
  return <div className="space-y-2">
    <h4 className="font-semibold">使用扩展</h4>
    {plugin.commands.map((cmd, command) => {
      const form = cmd.form;
      const show = selected === command;
      return <div key={command} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{cmd.label} <span className="text-ink-secondary">{cmd.slash && "/" + cmd.slash} · {cmd.target === "work" ? "工作" : "聊天"}</span></span>
          {form?.length ? <button type="button" className={compact} data-extension-command={command} aria-expanded={show}
            onClick={() => onSelect(show ? undefined : command)}>{show ? "收起表单" : "填写表单"}</button>
            : <button type="button" className={show ? primary : compact} data-extension-command={command}
              onClick={() => submit({ type: "run", id, command })}>预览</button>}
        </div>
        {show && !!form?.length && <Fields fields={form} action="预览操作" onSubmit={values => submit({ type: "run", id, command, values })} />}
      </div>;
    })}
    <div className="flex flex-wrap gap-2">
      {plugin.presets?.map((item, preset) => <button key={preset} type="button" className={compact} data-extension-preset={preset}
        onClick={() => submit({ type: "preset", id, preset })}>预设 · {item.label}</button>)}
      {plugin.cards?.map((item, card) => <button key={card} type="button" className={compact} data-extension-card={card}
        onClick={() => submit({ type: "card", id, card })}>卡片 · {item.title}</button>)}
      {plugin.triggers?.map((item, trigger) => <button key={trigger} type="button" className={compact} data-extension-trigger={trigger}
        onClick={() => submit({ type: "routine", id, trigger })}>触发器 · {item.label}</button>)}
      {plugin.team && <button type="button" className={compact} data-extension-action="team"
        onClick={() => submit({ type: "team", id })}>预览团队 · {plugin.team.length} 位助手</button>}
      {plugin.theme && <button type="button" className={compact} data-extension-action="theme"
        onClick={() => submit({ type: "theme", id })}>预览主题</button>}
    </div>
  </div>;
}

export function PluginInspector({ bot, bots, snapshot, busy, onBack, submit, plugin, row, command, onCommand, onUpgrade }: SharedProps & {
  plugin: Plugin; row?: Installation; command?: number; onCommand: (index?: number) => void; onUpgrade: () => void;
}) {
  const id = plugin.id;
  const [remove, setRemove] = useState(false);
  const [workspace, setWorkspace] = useState(!!snapshot.workspace && row?.scope?.workspace === snapshot.workspace);
  const compatible = supportsPlatform(plugin, snapshot.host === "browser" ? "pages" : snapshot.host);
  const available = snapshot.available.includes(id);
  const bound = row?.scope?.bot === bot.id && row.scope.workspace === (workspace ? snapshot.workspace : undefined);
  const builtin = snapshot.builtin.some(item => item.id === id);
  return <Details title={plugin.name} onBack={onBack} busy={busy}>
    <PluginFacts {...{ plugin, bots, bot, snapshot, workspace }} />
    {!compatible && <ExtensionNotice>此扩展未声明支持当前平台。</ExtensionNotice>}
    <fieldset className="flex min-w-0 flex-col gap-4" disabled={busy}>
      <div className="flex flex-wrap items-center gap-2">
        {snapshot.workspace && <WorkspaceOption value={workspace} onChange={setWorkspace} />}
        {!row ? <button type="button" className={primary} data-extension-action="install" disabled={!compatible}
          onClick={() => submit({ type: "install", id, workspace })}>预览安装</button>
          : !bound && <button type="button" className={compact} data-extension-action="bind"
            onClick={() => submit({ type: "bind", id, workspace })}>改为绑定至「{bot.name}」{workspace && "的当前工作区"}</button>}
      </div>
      {row && <>
        {available ? <Commands {...{ plugin, submit }} selected={command} onSelect={onCommand} />
          : <p className="text-ink-secondary">{row.enabled ? "请将扩展绑定到当前助手及工作区后使用。" : "扩展已停用。"}</p>}
        {!!plugin.settings?.length && <div className="space-y-2">
          <h4 className="font-semibold">扩展设置</h4>
          <Fields fields={plugin.settings} initial={row.config} action="保存设置" onSubmit={config => submit({ type: "configure", id, config })} />
        </div>}
        <div className="flex flex-wrap items-center gap-2 border-t border-hairline/30 pt-3">
          <button type="button" data-extension-action="enable" className={compact} disabled={!row.enabled && !compatible}
            onClick={() => submit({ type: "enable", id, enabled: !row.enabled })}>{row.enabled ? "停用" : "启用"}</button>
          <button type="button" data-extension-action="pin" className={compact}
            onClick={() => submit({ type: "pin", id, pinned: !row.pinned })}>{row.pinned ? "解锁版本" : "锁定版本"}</button>
          {!builtin && <button type="button" data-extension-action="upgrade" disabled={row.pinned} className={compact}
            onClick={onUpgrade}>{row.source ? "检查更新" : "导入新版本"}</button>}
          {row.previous && <button type="button" data-extension-action="rollback" disabled={row.pinned} className={compact}
            onClick={() => submit({ type: "rollback", id })}>回滚至 {row.previous.plugin.version}</button>}
          <button type="button" className={linkButton} data-extension-action="remove" onClick={() => setRemove(!remove)}>{remove ? "取消" : "卸载"}</button>
        </div>
        {remove && <div className="flex flex-wrap items-center gap-2" role="alert">
          卸载「{plugin.name}」会移除设置和绑定。
          <button type="button" data-extension-action="remove-confirm" className={compact}
            onClick={() => submit({ type: "remove", id })}>确认卸载</button>
        </div>}
      </>}
    </fieldset>
  </Details>;
}
