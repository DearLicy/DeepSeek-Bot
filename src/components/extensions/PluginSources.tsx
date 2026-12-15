import { useState } from "react";
import { isNewer, MAX_BYTES, normalizeIndex, parsePlugin } from "../../../packages/plugin-sdk/index.ts";
import type { PluginAction, PluginRelease, PluginSnapshot } from "../../../shared/plugins/types.ts";
import { AppsSection } from "../AppsSection";
import { compact, Details, ExtensionNotice, ExtensionTile, inputStyle, linkButton, matches, primary } from "./ExtensionRows";
import { WorkspaceOption } from "./PluginInspector";

type Props = {
  snapshot: PluginSnapshot; busy: boolean; onBack: () => void; submit: (action: PluginAction) => void;
};
export type SourceList = { index: string; releases: PluginRelease[] };

export function PluginSources({ snapshot, busy, onBack, submit, search, list }: Props & { search: string; list?: SourceList }) {
  const [workspace, setWorkspace] = useState(false);
  const [index, setIndex] = useState("");
  const [error, setError] = useState("");
  const filtered = list?.releases.filter(item => matches(search, item.name, item.id, item.author, item.description));
  return <Details title="自定义目录" onBack={onBack} busy={busy}>
    <form autoComplete="off" className="flex flex-wrap items-center gap-2" onSubmit={event => {
      event.preventDefault();
      try {
        const source = normalizeIndex(index.trim());
        if (snapshot.sources.includes(source)) { setError("已添加此目录。"); return; }
        submit({ type: "source", index: source });
      } catch { setError("请填写公开的 HTTPS 索引地址，须以 .json 结尾且不含凭据或查询参数。"); }
    }}>
      <div className="min-w-40 flex-1">
        <input type="url" className={inputStyle} aria-label="扩展目录地址" spellCheck={false} placeholder="https://example.org/index.json"
          required maxLength={1024} value={index} onChange={e => { setIndex(e.target.value); setError(""); }} />
      </div>
      <button type="submit" className={compact} disabled={busy || !index.trim() || snapshot.sources.length >= 8}>添加目录</button>
    </form>
    <ExtensionNotice error={error} />
    <p className="text-ink-secondary">最多可添加 8 个公开目录。点“查看”时读取索引，安装前由宿主校验清单摘要。</p>
    {snapshot.sources.map(source => {
      const installed = snapshot.installed.filter(item => item.source?.index === source);
      return <div key={source} className="flex flex-wrap items-center gap-2">
        <span className="min-w-40 flex-1">{source}</span>
        <button type="button" className={compact} data-extension-action="catalog" disabled={busy}
          onClick={() => submit({ type: "catalog", index: source })}>{list?.index === source ? "重新读取" : "查看"}</button>
        <button type="button" className={linkButton} disabled={busy || installed.length > 0}
          title={installed.length ? "请先卸载此目录的扩展" : undefined}
          onClick={() => submit({ type: "source", index: source, remove: true })}>{installed.length ? "已安装 " + installed.length + " 项" : "移除"}</button>
      </div>;
    })}
    {list && <div className="space-y-2">
      <p className="text-ink-secondary">来源 · {list.index}</p>
      {snapshot.workspace && <WorkspaceOption value={workspace} onChange={setWorkspace} />}
      {filtered?.length ? <AppsSection id="extension-releases" title="可用版本" note="升级时保留原来的绑定">
        {filtered.map(item => {
          const { id, version, sha256 } = item;
          const row = snapshot.installed.find(installation => installation.plugin.id === id);
          const other = row && row.source?.index !== list.index;
          const latest = row && !isNewer(version, row.plugin.version);
          const action = other ? "来自其他源" : row?.pinned ? "已锁定" : latest ? "已安装" : row ? "预览升级" : "预览安装";
          return <ExtensionTile key={id + version} id={id} name={item.name} version={version} description={item.description}
            action={action} disabled={busy || !!(other || row?.pinned || latest)}
            onClick={() => submit({ type: "download", index: list.index, id, version, sha256, workspace })} />;
        })}
      </AppsSection> : <ExtensionNotice>{search.trim() ? "没有匹配的扩展。" : "此目录暂时没有可安装的扩展。"}</ExtensionNotice>}
    </div>}
  </Details>;
}

export function ImportManifest({ snapshot, busy, onBack, submit, target }: Props & { target?: string }) {
  const [workspace, setWorkspace] = useState(false);
  const [raw, setRaw] = useState("");
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  async function read(file?: File) {
    if (!file) return;
    setError("");
    setRaw("");
    if (file.size > MAX_BYTES) { setError("清单不能超过 64 KB。"); return; }
    setReading(true);
    try { setRaw(await file.text()); }
    catch { setError("无法读取文件，请检查文件是否可用。"); }
    finally { setReading(false); }
  }
  return <Details title={target ? "导入新版本" : "导入本地清单"} onBack={onBack} busy={busy}>
    <p className="text-ink-secondary">选择或粘贴不超过 64 KB 的 JSON 清单。预览时会发送给当前宿主，请先移除敏感信息。</p>
    <input type="file" accept=".json,application/json" className="min-w-0 max-w-full text-ink-secondary" aria-label="选择扩展清单"
      disabled={busy || reading} onChange={event => { void read(event.target.files?.[0]); event.target.value = ""; }} />
    <textarea className={inputStyle + " font-mono"} rows={8} maxLength={MAX_BYTES} value={raw} spellCheck={false} autoComplete="off"
      disabled={busy || reading} aria-label="扩展清单" onChange={e => { setRaw(e.target.value); setError(""); }} />
    <ExtensionNotice busy={reading} error={error} />
    {snapshot.workspace && !target && <WorkspaceOption value={workspace} onChange={setWorkspace} />}
    <div><button type="button" className={primary} data-extension-action="import-preview" disabled={busy || reading || !raw.trim()}
      onClick={() => {
        try {
          // 在上传之前拒绝可执行声明、超大清单或包含凭据的内容。宿主会再次独立校验。
          const plugin = parsePlugin(raw);
          if (target && plugin.id !== target) { setError("该清单不是所选扩展的新版本。"); return; }
          submit({ type: "import", manifest: raw, workspace });
        } catch { setError("请检查清单格式、版本及大小，移除凭据和不支持的字段。"); }
      }}>预览清单</button></div>
  </Details>;
}
