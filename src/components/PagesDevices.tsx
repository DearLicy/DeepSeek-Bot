import { useCallback, useEffect, useRef, useState } from "react";
import { useCopyFeedback } from "@/lib/copy-text";
import { api } from "@/state/api";
import { useStoreSelector } from "@/state/store-select";
import { formatPairingCode } from "../../shared/pairing-code";
import { ConfirmDialog } from "./ConfirmDialog";
import { SettingsGroup, SettingsRows, SettingRow, SettingsFormFoot, Switch } from "./SettingsPrimitives";

interface Device {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  botId: string;
  threadId: string;
  view: boolean;
}
interface Inventory { enabled: boolean; origin?: string; server?: string; devices: Device[] }
interface Code { code: string; expiresAt: number; server: string; origin: string }
const deviceList = "/api/pages/devices";

function CodePanel({ issued }: { issued: Code }) {
  const formatted = formatPairingCode(issued.code);
  const { state, copy } = useCopyFeedback(issued.server + "\n" + formatted);
  return <SettingRow title="一次性配对码"
    subtitle={<span data-pages-issued="" className="select-all font-mono text-[16px] leading-6 tracking-wider text-ink">{formatted}</span>}
    message={state === "failed" ? "复制失败，请手动输入地址和配对码。" :
      issued.server + " · " + new Date(issued.expiresAt).toLocaleTimeString("zh-CN") + " 前有效"}>
    <button type="button" data-pages-copy="" className="ui-button ui-button-sm" onClick={copy}>
      {state === "copied" ? "已复制" : "复制配对信息"}
    </button>
  </SettingRow>;
}

export function PagesDevices() {
  const bots = useStoreSelector(state => state.bots);
  const selected = useStoreSelector(state => state.selectedId);
  const newChat = useStoreSelector(state => state.newChat);
  const current = newChat ? undefined : bots.find(bot => bot.id === selected);
  const botId = current?.id, threadId = current?.threadId;
  const displayName = (botId: string, threadId: string) => {
    const bot = bots.find(item => item.id === botId);
    return [bot?.name, bot?.tasks?.find(task => task.threadId === threadId)?.title].filter(Boolean).join(" · ") || "已授权会话";
  };
  return <ManageDevices key={JSON.stringify([botId, threadId])} botId={botId} threadId={threadId} name={displayName} />;
}

function ManageDevices({ botId, threadId, name }: {
  botId?: string; threadId?: string; name: (botId: string, threadId: string) => string;
}) {
  const [inventory, setInventory] = useState<Inventory>();
  const [issued, setIssued] = useState<Code>();
  const [view, setView] = useState(false);
  const [revoke, setRevoke] = useState<Device>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const known = useRef(new Set<string>());
  const refresh = useCallback(async (background = false) => {
    const revision = ++latest.current;
    try {
      const next = await api<Inventory>(deviceList, { timeoutMs: 12_000, background });
      if (revision !== latest.current || !Array.isArray(next?.devices)) return;
      setInventory(next);
      if (!background) setError("");
      if (issued && next.devices.some(item => item.botId === botId && item.threadId === threadId && !known.current.has(item.id))) {
        setIssued(undefined);
        setNotice("新设备已配对。");
      }
    } catch {
      if (revision === latest.current && !background) setError("设备列表暂时不可用，请刷新重试。");
    }
  }, [issued, botId, threadId]);
  useEffect(() => {
    void refresh(true);
    const revisit = () => { void refresh(true); };
    window.addEventListener("focus", revisit);
    return () => { ++latest.current; window.removeEventListener("focus", revisit); };
  }, [refresh]);
  useEffect(() => {
    if (!issued) return;
    const poll = window.setInterval(() => { if (!document.hidden) void refresh(true); }, 4_000);
    const expire = window.setTimeout(() => {
      setIssued(undefined);
      setNotice("配对码已过期，请重新生成。");
    }, Math.max(0, issued.expiresAt - Date.now()));
    return () => { window.clearInterval(poll); window.clearTimeout(expire); };
  }, [issued, refresh]);
  if (!inventory?.enabled) return null;

  const generate = async () => {
    if (busy || !botId || !threadId || !inventory) return;
    setBusy(true);
    setNotice("");
    setError("");
    known.current = new Set(inventory.devices.map(item => item.id));
    try {
      const result = await api<Code>("/api/pages/codes", {
        method: "POST", body: JSON.stringify({ botId, threadId, view }), timeoutMs: 15_000,
      });
      if (typeof result.code !== "string" || !result.server || result.expiresAt <= Date.now()) throw new Error();
      setIssued(result);
    } catch (reason) {
      const status = (reason as { status?: number })?.status;
      setError(status === 409 ? "先在此会话切换到工作模式，选择引擎并确认工作区，再生成配对码。"
        : status === 429 ? "请求过于频繁，请稍后再试。" : "未能生成配对码，请检查会话权限和网页来源设置。");
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (busy || !revoke) return;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const answer = await api<{ ok: boolean }>(deviceList + "/" + encodeURIComponent(revoke.id), {
        method: "DELETE", timeoutMs: 12_000,
      });
      if (!answer.ok) throw new Error();
      setInventory(old => old && { ...old, devices: old.devices.filter(item => item.id !== revoke.id) });
      setNotice("已撤销此设备的配对。");
      await refresh();
    } catch {
      setError("暂时无法撤销配对，请刷新设备列表后重试。");
    } finally {
      setBusy(false);
      setRevoke(undefined);
    }
  };
  return <SettingsGroup block="pages-devices" label="网页配对" description={"只向 " + inventory.origin + " 授权当前会话的消息、工作和审批。"}
    actions={<button className="settings-quiet cursor-pointer" type="button" onClick={() => void refresh()} disabled={busy}>刷新</button>}>
    <SettingsRows>
      <SettingRow title={botId && threadId ? name(botId, threadId) : "先选中助手的工作会话"}
        subtitle="网页将使用这个会话在个人服务上选定的模型、引擎和工作区。">
        <button className="ui-button ui-button-primary ui-button-sm" type="button" data-pages-issue=""
          disabled={busy || !botId || !threadId || !!issued} onClick={() => void generate()}>生成配对码</button>
      </SettingRow>
      <SettingRow title="允许查看当前 DSH 会话画面" subtitle="仅限此配对。查看时仍需单独确认。">
        <Switch data-pages-view="" checked={view} disabled={busy || !!issued} aria-label="允许查看当前 DSH 会话画面"
          onClick={() => setView(!view)} />
      </SettingRow>
      {issued && <CodePanel issued={issued} />}
      {inventory.devices.map(device => <SettingRow key={device.id} title={device.label}
        subtitle={name(device.botId, device.threadId) + (device.view ? " · 可申请查看画面" : "")}
        message={"上次连接于 " + new Date(device.lastSeenAt || device.createdAt).toLocaleString("zh-CN")}>
        <button type="button" data-danger="" className="settings-quiet cursor-pointer" data-pages-remove="" disabled={busy}
          onClick={() => setRevoke(device)}>撤销配对</button>
      </SettingRow>)}
      {(error || notice) && <SettingsFormFoot status={error ? <span role="alert" className="text-danger">{error}</span> :
        <span role="status">{notice}</span>}>{null}</SettingsFormFoot>}
    </SettingsRows>
    <ConfirmDialog open={!!revoke} pending={busy} tone="danger" title="撤销此设备的配对？"
      body={"设备「" + revoke?.label + "」将无法继续访问该会话，重新连接需要新配对码。"}
      confirmLabel="确认撤销" cancelLabel="取消" onCancel={() => { if (!busy) setRevoke(undefined); }} onConfirm={() => void remove()} />
  </SettingsGroup>;
}
