import { useCallback, useState } from "react";
import type { ServerLink } from "@/lib/relay-server";
import { currentPluginCommand, pluginDirectoryPath, type PluginCommandTarget } from "@/lib/plugin-commands";
import { api } from "@/state/api";
import type { Bot } from "@/state/store";
import type {
  Plugin, PluginAction, PluginPreview, PluginRequest, PluginResponse, PluginResult, PluginSnapshot,
} from "../../../shared/plugins/types.ts";
import { AppsSection } from "../AppsSection";
import { ExtensionNotice, ExtensionTile, linkButton, matches } from "./ExtensionRows";
import { PluginActions } from "./PluginActions";
import { hostName, PluginInspector, ReviewPlugin } from "./PluginInspector";
import { ImportManifest, PluginSources, type SourceList } from "./PluginSources";
import { useExtensionChannel } from "./useExtensionChannel";

type Props = { host: ServerLink | null; bots: Bot[]; bot: Bot; search: string; onClose: () => void; shortcut?: PluginCommandTarget };
type Page = { type: "home" } | { type: "detail"; id: string; command?: number } |
  { type: "import"; target?: string } | { type: "sources"; list?: SourceList };

function Directory({ snapshot, busy, search, open }: {
  snapshot: PluginSnapshot; busy: boolean; search: string; open: (page: Page) => void;
}) {
  const installed = new Map(snapshot.installed.map(row => [row.plugin.id, row]));
  function matchesPlugin(plugin: Plugin) {
    return matches(search, plugin.name, plugin.id, plugin.description, plugin.author, plugin.category,
      ...plugin.commands.map(item => item.label + (item.slash ? " /" + item.slash : "")));
  }
  const current = snapshot.installed.map(row => row.plugin).filter(matchesPlugin);
  const builtin = snapshot.builtin.filter(plugin => !installed.has(plugin.id) && matchesPlugin(plugin));
  const tools = builtin.filter(plugin => !plugin.team);
  const teams = builtin.filter(plugin => plugin.team);
  function tile(plugin: Plugin) {
    const row = installed.get(plugin.id);
    const action = !row ? "查看" : !row.enabled ? "已停用" : snapshot.available.includes(plugin.id) ? "使用" : "更改绑定";
    return <ExtensionTile key={plugin.id} id={plugin.id} version={plugin.version} name={plugin.name}
      kind={plugin.team ? "team" : undefined} action={action} description={plugin.description} disabled={busy}
      onClick={() => open({ type: "detail", id: plugin.id })} />;
  }
  return <div className="flex min-w-0 flex-col gap-5">
    <div className="flex flex-wrap items-center justify-between gap-2 px-2">
      <span className="text-ink-secondary">{hostName(snapshot.host)} · {snapshot.workspace ? "已确认工作区" : "按助手绑定"}</span>
      <div className="flex flex-wrap gap-1">
        <button type="button" disabled={busy} className={linkButton} data-extension-action="import"
          onClick={() => open({ type: "import" })}>导入清单</button>
        <button type="button" disabled={busy} className={linkButton} data-extension-action="sources"
          onClick={() => open({ type: "sources" })}>自定义目录</button>
      </div>
    </div>
    {!!current.length && <AppsSection id="extensions-installed" title="已安装" note={String(current.length)}>{current.map(tile)}</AppsSection>}
    {!!tools.length && <AppsSection id="extensions-builtin" title="内置扩展" note={String(tools.length)}>{tools.map(tile)}</AppsSection>}
    {!!teams.length && <AppsSection id="extensions-teams" title="团队" note={String(teams.length)}>{teams.map(tile)}</AppsSection>}
    {!current.length && !builtin.length && <ExtensionNotice>{search.trim() ? "没有匹配的扩展。" : "暂时没有可用的扩展。"}</ExtensionNotice>}
  </div>;
}

export function BotExtensions({ host, bots, bot, search, onClose, shortcut }: Props) {
  const path = pluginDirectoryPath(bot.id, bot.threadId);
  const valid = useCallback((value: PluginSnapshot) =>
    value.botId === bot.id && value.threadId === bot.threadId && Number.isSafeInteger(value.revision)
    && ["server", "desktop", "browser"].includes(value.host)
    && [value.installed, value.builtin, value.available, value.sources].every(Array.isArray), [bot.id, bot.threadId]);
  const { data: snapshot, busy, error, run, accept, reload } = useExtensionChannel(host, path, valid);
  const [visited, setPage] = useState<Page>();
  const [review, setReview] = useState<{ preview: PluginPreview; workspace: boolean; fileDigest: boolean }>();
  const [result, setResult] = useState<PluginResult>();
  const [notice, setNotice] = useState("");

  function open(next: Page) {
    setReview(undefined);
    setResult(undefined);
    setPage(next);
    setNotice("");
  }
  const home = () => open({ type: "home" });
  const retry = () => { home(); void reload(); };
  if (!snapshot) return <ExtensionNotice busy={busy} error={error} retry={retry}>正在读取扩展…</ExtensionNotice>;
  const target = !visited && shortcut && currentPluginCommand(shortcut, snapshot, host) ? shortcut : undefined;
  const page: Page = visited ?? (target ? { type: "detail", id: target.plugin, command: target.command } : { type: "home" });

  const submit = (action: PluginAction) => {
    if (!visited) setPage(page);
    const request: PluginRequest = { revision: snapshot.revision, action };
    setNotice("");
    void run(signal => api<PluginResponse>(path, { method: "POST", signal, body: JSON.stringify(request), timeoutMs: 45_000 }), response => {
      if (response.snapshot.host !== snapshot.host || response.snapshot.workspace !== snapshot.workspace) {
        throw Object.assign(new Error(), { status: 409 });
      }
      accept(response.snapshot);
      if (action.type === "confirm") {
        // 只有显式点击确认后，且回执与刚刚预览的操作完全相同，才允许交给原有编辑器。
        if (!review || review.preview.token !== action.token ||
          JSON.stringify(review.preview.result) !== JSON.stringify(response.result)) throw Object.assign(new Error(), { status: 409 });
        setReview(undefined);
        if (response.result) setResult(response.result);
        else {
          open({ type: "detail", id: review.preview.plugin.id });
          setNotice("已保存「" + review.preview.plugin.name + "」" + review.preview.plugin.version + "。");
        }
        return;
      }
      if (response.preview) {
        if ("id" in action && action.id !== response.preview.plugin.id) throw Object.assign(new Error(), { status: 409 });
        setReview({
          preview: response.preview, workspace: "workspace" in action && !!action.workspace,
          fileDigest: action.type === "import" || action.type === "download",
        });
        return;
      }
      switch (action.type) {
        case "catalog": open({ type: "sources", list: { index: action.index, releases: response.releases ?? [] } }); break;
        case "source": open({ type: "sources" }); setNotice(action.remove ? "已移除目录。" : "已添加目录。"); break;
        case "remove": home(); setNotice("已卸载扩展。"); break;
        case "enable": setNotice(action.enabled ? "已启用扩展。" : "已停用扩展。"); break;
        case "configure": setNotice("已保存设置。"); break;
        case "bind": setNotice("已更新绑定。"); break;
        case "pin": setNotice(action.pinned ? "已锁定版本。" : "已解锁版本。"); break;
        default: throw new Error("未收到预览。");
      }
    });
  };

  const selected = page.type === "detail" ? page.id : undefined;
  const row = snapshot.installed.find(item => item.plugin.id === selected);
  const plugin = row?.plugin ?? snapshot.builtin.find(item => item.id === selected);
  const props = { snapshot, submit, busy, onBack: home };
  const command = (index?: number) => { if (plugin) open({ type: "detail", id: plugin.id, command: index }); };
  const upgrade = () => {
    if (row?.source) submit({ type: "catalog", index: row.source.index });
    else open({ type: "import", target: selected });
  };
  return <>
    <ExtensionNotice busy={busy} error={error} retry={retry}>{!visited && shortcut && !target
      ? "命令的适用范围或版本已变化，请重新选择扩展。" : notice}</ExtensionNotice>
    {review && <ReviewPlugin {...props} {...review} bot={bot} bots={bots} onBack={() => setReview(undefined)} />}
    {result && <PluginActions result={result} bot={bot} host={snapshot.host} onDismiss={() => setResult(undefined)} onLeave={onClose}
      onCommand={index => {
        command(index);
        if (plugin && !plugin.commands[index]?.form?.length) submit({ type: "run", id: plugin.id, command: index });
      }} />}
    {/* 用户取消预览后保留已经填好的表单。 */}
    <div hidden={!!review || !!result}>
      {page.type === "sources" ? <PluginSources key={snapshot.revision} {...props} search={search} list={page.list} />
        : page.type === "import" ? <ImportManifest {...props} target={page.target} />
          : page.type === "detail" && plugin ? <PluginInspector {...props} key={plugin.id + ":" + plugin.version + ":" + snapshot.revision}
            plugin={plugin} row={row} command={page.command} onCommand={command} onUpgrade={upgrade} bot={bot} bots={bots} />
            : <Directory snapshot={snapshot} open={open} search={search} busy={busy} />}
    </div>
  </>;
}
