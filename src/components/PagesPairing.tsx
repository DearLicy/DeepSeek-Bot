import { useEffect, useRef, useState, useSyncExternalStore, type ClipboardEvent } from "react";
import { formatPairingCode } from "../../shared/pairing-code";
import { api } from "@/state/api";
import { useStoreSelector } from "@/state/store-select";
import { retryLiveEvents } from "@/lib/live-events";
import {
  forgetThisBrowser, joinPages, onPagesConnection, pagesConnection,
  pairedPage, parsePairingPaste, type Pairing,
} from "../pages-pair/client";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  SETTINGS_INPUT, SettingRow, SettingsField, SettingsFormFoot, SettingsGroup, SettingsRows, StatusDot, Switch,
} from "./SettingsPrimitives";

export function PagePairing() {
  const row = pairedPage();
  return row ? <PairedDevice row={row} /> : <PairDevice />;
}

function PairDevice() {
  const [server, setServer] = useState("");
  const [code, setCode] = useState("");
  const [label, setLabel] = useState("我的浏览器");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  const paste = (event: ClipboardEvent<HTMLInputElement>) => {
    const parsed = parsePairingPaste(event.clipboardData.getData("text/plain"));
    if (!parsed) return;
    event.preventDefault();
    setServer(parsed.server);
    setCode(formatPairingCode(parsed.code));
    setError("");
  };

  const submit = async () => {
    if (pending.current) return;
    const control = pending.current = new AbortController();
    setError("");
    setBusy(true);
    try {
      await joinPages({ server, code, label, remember }, control.signal);
    } catch (error) {
      if (!control.signal.aborted) setError(error instanceof Error ? error.message : "配对失败，请重新生成配对码。");
    } finally {
      pending.current = null;
      if (!control.signal.aborted) setBusy(false);
    }
  };

  return <SettingsGroup label="配对个人服务" block="pages-pair"
    description="在个人服务上选中会话，确认工作区，再从「设置」的「设备」中复制配对信息。粘贴到下方任一地址或配对码输入框即可。"
    footnote="配对后只打开获准的会话。模型由服务提供，网页本地的聊天、附件和密钥仍留在浏览器中。">
    <SettingsRows>
      <form data-pages-pair-form="" autoComplete="off" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <div className="flex flex-col gap-3 px-4 py-3">
          <SettingsField label="服务地址" hint="请核对地址，只连接自己信任的服务。">
            <input data-pages-server="" className={SETTINGS_INPUT} type="text" inputMode="url" placeholder="https://"
              autoCapitalize="none" spellCheck={false} maxLength={512} value={server} disabled={busy} required
              onChange={event => setServer(event.target.value)} onPaste={paste} />
          </SettingsField>
          <SettingsField label="一次性配对码">
            <input data-pages-code="" className={SETTINGS_INPUT} type="password" placeholder="输入 12 位配对码"
              autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} maxLength={32} value={code}
              disabled={busy} required onChange={event => setCode(event.target.value)} onPaste={paste} />
          </SettingsField>
          <SettingsField label="设备名称">
            <input data-pages-label="" className={SETTINGS_INPUT} type="text" maxLength={40} value={label} disabled={busy}
              required onChange={event => setLabel(event.target.value)} />
          </SettingsField>
        </div>
        <SettingRow title="在此浏览器记住配对" subtitle="开启后，关闭网页再打开也能继续。公共设备请保持关闭。">
          <Switch data-pages-remember="" aria-label="在此浏览器记住配对" checked={remember} disabled={busy}
            onClick={() => setRemember(!remember)} />
        </SettingRow>
        <SettingsFormFoot status={error ? <span role="alert" className="text-danger">{error}</span> : remember ? "保存至授权到期或被撤销" : "仅在当前标签页生效"}>
          <button data-pages-join="" className="ui-button ui-button-primary ui-button-sm" type="submit"
            disabled={busy || !server.trim() || !code.trim() || !label.trim()}>{busy ? "正在连接" : "配对并打开会话"}</button>
        </SettingsFormFoot>
      </form>
    </SettingsRows>
  </SettingsGroup>;
}

function PairedDevice({ row }: { row: Pairing }) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"remove" | "forget" | null>(null);
  const [error, setError] = useState("");
  const status = useSyncExternalStore(onPagesConnection, pagesConnection, pagesConnection);
  const connected = useStoreSelector(state => state.connected);
  const title = useStoreSelector(state => {
    const bot = state.bots.find(item => item.id === row.botId);
    const task = bot?.tasks?.find(item => item.threadId === row.threadId);
    return [bot?.name, task?.title].filter(Boolean).join(" · ");
  });
  const check = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = await api<Pairing>("/api/pages/session", { timeoutMs: 12_000 });
      if (answer.id !== row.id || answer.botId !== row.botId || answer.threadId !== row.threadId) {
        throw new Error("配对授权已变化。");
      }
      retryLiveEvents();
    } catch {
      setError("无法验证配对。请检查个人服务是否在线，或在此忘记配对。");
    } finally {
      setBusy(false);
    }
  };
  const leave = async () => {
    if (busy || !confirm) return;
    setBusy(true);
    setError("");
    try {
      if (confirm === "remove") {
        const answer = await api<{ ok: boolean }>("/api/pages/session", { method: "DELETE", timeoutMs: 12_000 });
        if (!answer.ok) throw new Error("撤销请求未完成。");
      }
      await forgetThisBrowser();
    } catch {
      setError("无法确认撤销。可在个人服务的「设置」中移除此设备，或在此忘记配对。");
    } finally {
      setConfirm(null);
      setBusy(false);
    }
  };
  const online = status === "online" && connected;
  return <SettingsGroup label="个人服务" block="pages-pair"
    description="配对仅限当前会话。可在个人服务上管理模型、安装工作引擎和更改工作区。"
    footnote="关闭网页后，个人服务仍会继续工作。撤销配对或忘记设备后会回到本地会话。">
    <SettingsRows>
      <SettingRow title={row.label} subtitle={row.server} message={<span role="status">
        <StatusDot tone={online ? "success" : "warning"} />{online ? "已连接" : status === "offline" ? "连接中断" : "正在连接"}
      </span>}>
        <button type="button" onClick={() => void check()} className="ui-button ui-button-sm" disabled={busy}>检查连接</button>
      </SettingRow>
      <SettingRow title={title || "授权会话"} subtitle={row.view ? "允许申请查看 DSH 画面" : "未授权查看 DSH 画面"}>{null}</SettingRow>
      <SettingRow title={row.remember ? "此浏览器已记住配对" : "仅当前标签页有效"}
        subtitle={"授权截止至 " + new Date(row.expiresAt).toLocaleString("zh-CN")}>
        <button data-pages-revoke="" type="button" className="settings-quiet cursor-pointer" data-danger=""
          onClick={() => setConfirm("remove")} disabled={busy}>撤销配对</button>
      </SettingRow>
      {(error || status === "offline") && <SettingsFormFoot status={error && <span className="text-danger" role="alert">{error}</span>}>
        <button type="button" className="ui-button ui-button-sm" disabled={busy}
          onClick={() => setConfirm("forget")}>仅忘记此配对</button>
      </SettingsFormFoot>}
    </SettingsRows>
    <ConfirmDialog open={confirm !== null} pending={busy} tone="danger" title={confirm === "forget" ? "仅忘记此配对？" : "撤销浏览器配对？"}
      body={confirm === "forget" ? "此操作只清除浏览器中的配对。请随后在个人服务上撤销这台设备的授权。" : "此设备将失去会话访问权限。再次连接需要生成新的配对码。"}
      confirmLabel={confirm === "forget" ? "忘记配对" : "确认撤销"} cancelLabel="取消"
      onCancel={() => { if (!busy) setConfirm(null); }} onConfirm={() => void leave()} />
  </SettingsGroup>;
}
