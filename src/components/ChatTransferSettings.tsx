import { useEffect, useRef, useState } from "react";
import { api } from "@/state/api";
import { relayLink } from "@/lib/relay-server";
import {
  MAX_TRANSFER_BYTES, type TransferArchive, type TransferPreview, type TransferResult, type TransferSummary,
} from "../../shared/chat-transfer/types";
import { check, summarize, validateArchive } from "../../shared/chat-transfer/validate";
import { SettingRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";
import { SettingsDialog } from "./settings/SettingsDialog";

const path = "/api/chat-transfer";
type Backup = { backupId?: string; canUndo?: boolean };
function download(archive: TransferArchive) {
  const blob = new Blob([JSON.stringify(validateArchive(archive))], { type: "application/json" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.download = "DeepSeek-Bot-" + new Date().toISOString().slice(0, 10) + ".json";
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function Summary({ value }: { value: TransferSummary }) {
  return <div className="flex flex-col gap-1 text-[13px] leading-5" data-transfer-summary="">
    <p>{value.sessions} 个会话，{value.messages} 条消息，{value.files} 张图片</p>
    {!!value.duplicates && <p className="text-ink-secondary">已跳过 {value.duplicates} 个重复会话。</p>}
    {!!value.missing && <p className="text-warning">{value.missing} 个附件缺少可用原件，仅保留文件名和大小。</p>}
  </div>;
}

export function ChatTransferSettings() {
  const [owner] = useState(() => relayLink());
  const local = owner?.localPages === true;
  const [backup, setBackup] = useState<Backup>({});
  const [file, setFile] = useState<TransferArchive | null>(null);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<TransferPreview | null>(null);
  const [undo, setUndo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const locked = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const allowed = !owner || local;
  useEffect(() => {
    if (!allowed || relayLink() !== owner) return;
    const controller = new AbortController();
    void api<Backup>(path, { signal: controller.signal }).then(status => {
      if (!controller.signal.aborted && relayLink() === owner) setBackup(status);
    }).catch(() => {});
    return () => controller.abort();
  }, [allowed, owner]);

  if (!allowed) return null;
  const selected = file?.sessions.filter(entry => selection.has(entry.id)) ?? [];
  const cancel = () => {
    if (locked.current) return;
    setFile(null);
    setPreview(null);
    setUndo(false);
    setError("");
  };
  async function run(task: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      check(relayLink() === owner, "当前设备已改变，请重新打开设置。");
      await task();
    } catch (cause) {
      const code = (cause as { status?: number } | null)?.status;
      setError(cause instanceof Error && code && /[\u4e00-\u9fa5]/u.test(cause.message)
        ? cause.message : "操作未完成，请核对备份格式和当前设备后重试。");
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  const post = async <T,>(body: unknown): Promise<T> => {
    check(relayLink() === owner, "当前设备已改变，请重新打开设置。");
    const result = await api<T>(path, { method: "POST", body: JSON.stringify(body), timeoutMs: 90_000 });
    check(relayLink() === owner, "当前设备已改变，请重新打开设置。");
    return result;
  };
  const choose = (input: File) => run(async () => {
    check(input.size <= MAX_TRANSFER_BYTES, "备份超过 64 MiB，请选择较小的文件。");
    const { parseTransfer } = await import("../../shared/chat-transfer/legacy");
    const parsed = parseTransfer(new Uint8Array(await input.arrayBuffer()));
    setFile(parsed);
    setSelection(new Set(parsed.sessions.map(entry => entry.id)));
  });
  const review = () => run(async () => {
    const result = await post<TransferPreview>({ action: "preview", archive: { version: 1, sessions: selected } });
    check(result.token && result.summary, "未收到有效的导入预览。");
    setPreview(result);
  });
  const confirm = () => run(async () => {
    if (!preview) return;
    const result = await post<TransferResult>({ action: "confirm", token: preview.token });
    if (result.backupId) setBackup({ backupId: result.backupId, canUndo: true });
    setNotice("已导入 " + result.summary.sessions + " 个会话。请在名册中查看新增的助手。");
    setFile(null);
    setPreview(null);
  });
  const recover = () => run(async () => {
    check(local, "请切换到当前浏览器后再试。");
    const parsed = validateArchive(await post<TransferArchive>({ action: "recover", approved: true }));
    setFile(parsed);
    setSelection(new Set(parsed.sessions.map(entry => entry.id)));
  });
  const restore = () => run(async () => {
    const result = await post<{ ok: boolean }>({ action: "undo", backupId: backup.backupId, approved: true });
    check(result.ok);
    setBackup({ ...backup, canUndo: false });
    setNotice("已撤销上次导入，仍可下载备份。");
    setUndo(false);
  });
  const issue = error && <p role="alert" className="text-[13px] text-danger">{error}</p>;
  const title = local ? "当前浏览器" : "当前设备或个人服务";
  return <>
    <SettingsGroup label="聊天迁移" block={local ? "bring-in" : "chat-transfer"}>
      <SettingsRows>
        <SettingRow title="从旧版导入聊天" subtitle="选择旧版导出的 ZIP 或聊天备份 JSON。先在本地预览，保留现有会话。"
          message={!file && !undo && (issue || (notice && <span role="status">{notice} <button type="button"
            className="text-accent-text hover:underline" onClick={() => location.reload()}>刷新列表</button></span>))}>
          <input ref={input} type="file" className="hidden" data-transfer-file="" aria-label="聊天备份文件"
            accept=".zip,.json,application/zip,application/json" onChange={event => {
              const picked = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (picked) void choose(picked);
            }} />
          <button type="button" className="ui-button" disabled={busy} onClick={() => input.current?.click()}>选择备份</button>
        </SettingRow>
        {local && <SettingRow title="未提前导出旧版聊天" subtitle="点击后只在当前浏览器查找原网站的旧会话和图片。不会读取登录设置或修改旧库。">
          <button type="button" className="ui-button" disabled={busy} onClick={() => void recover()}>找回旧版聊天</button>
        </SettingRow>}
        {backup.backupId && <SettingRow title="上次导入的备份" subtitle="包含导入时的会话和可用图片，下载后请妥善保管。可重新选择这份文件恢复。">
          <div className="flex flex-wrap gap-2">
            <button type="button" className="ui-button" disabled={busy} onClick={() => void run(async () => {
              download(await post<TransferArchive>({ action: "backup", backupId: backup.backupId }));
            })}>下载备份</button>
            {backup.canUndo && <button type="button" className="ui-button" disabled={busy}
              onClick={() => { setError(""); setUndo(true); }}>撤销导入</button>}
          </div>
        </SettingRow>}
      </SettingsRows>
    </SettingsGroup>
    {local && <SettingsGroup label="聊天备份" block="take-out"><SettingsRows>
      <SettingRow title="导出浏览器中的聊天" subtitle="导出文字和可用图片。其他附件保留名称和大小。文件未加密，不包含渠道配置。">
        <button type="button" className="ui-button" disabled={busy} onClick={() => void run(async () => {
          download(await post<TransferArchive>({ action: "export", approved: true }));
        })}>导出聊天</button>
      </SettingRow>
    </SettingsRows></SettingsGroup>}
    {file && <SettingsDialog title={preview ? "核对导入内容" : "本地预览"} onClose={cancel} footer={<>
      <button type="button" className="ui-button" disabled={busy} onClick={cancel}>{preview && !preview.summary.sessions ? "完成" : "取消"}</button>
      {preview ? !!preview.summary.sessions && <button type="button" className="ui-button ui-button-primary"
        disabled={busy} onClick={() => void confirm()}>备份并导入</button>
        : <button type="button" className="ui-button ui-button-primary" disabled={busy || !selected.length}
          onClick={() => void review()}>{local ? "检查重复" : "发送并检查重复"}</button>}
    </>}>
      <Summary value={preview?.summary ?? summarize(selected)} />
      {preview ? <p className="text-[13px] leading-5 text-ink-secondary">{preview.summary.sessions
        ? "确认后将在" + title + "保存这批内容的备份，并新建独立助手。现有聊天保持不变。下次导入会替换上次导入备份。"
        : "选中的会话均已存在，没有写入任何内容。"}</p> : <>
        <div className="flex max-h-56 flex-col overflow-y-auto rounded-[12px] border-[0.5px] border-(--settings-edge) bg-menu p-2">
          {file.sessions.length > 1 && <label className="flex items-center gap-2 px-2 py-1.5 text-[13px] font-medium">
            <input type="checkbox" disabled={busy} checked={selected.length === file.sessions.length}
              onChange={event => setSelection(new Set(event.target.checked ? file.sessions.map(entry => entry.id) : []))} />全选
          </label>}
          {file.sessions.map(entry => <label key={entry.id} className="flex items-center gap-2 px-2 py-1.5 text-[13px]">
            <input type="checkbox" disabled={busy} checked={selection.has(entry.id)} onChange={event => {
              const next = new Set(selection);
              if (event.target.checked) next.add(entry.id);
              else next.delete(entry.id);
              setSelection(next);
            }} />
            <span className="min-w-0 flex-1 break-words">{entry.title}</span>
            <span className="shrink-0 text-ink-secondary">{entry.messages.length} 条</span>
          </label>)}
        </div>
        <p className="text-[13px] leading-5 text-ink-secondary">{local
          ? "所选聊天只在当前浏览器检查和保存。"
          : "下一步会将所选会话文字、时间和附件发送到当前设备或个人服务检查重复。"}
          旧版仅导出部分图片。不导入账号、渠道设置、思考过程和工具签名。</p>
        {local && <button type="button" className="ui-button self-start" disabled={busy || !selected.length}
          onClick={() => download({ version: 1, sessions: selected })}>下载所选会话的备份</button>}
      </>}
      {issue}
    </SettingsDialog>}
    {undo && <SettingsDialog title="撤销上次导入" onClose={cancel} footer={<>
      <button type="button" className="ui-button" disabled={busy} onClick={cancel}>取消</button>
      <button type="button" className="ui-button ui-button-primary" disabled={busy} onClick={() => void restore()}>确认撤销</button>
    </>}>
      <p className="text-[13px] text-ink-secondary">将移除上次导入的助手、会话和图片，并保留备份。如果这些内容已修改或被引用，会停止撤销。</p>
      {issue}
    </SettingsDialog>}
  </>;
}
