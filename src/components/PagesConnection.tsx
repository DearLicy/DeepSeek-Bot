import { useEffect, useState, useSyncExternalStore } from "react";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import {
  onPagesConnection, openPagesPairing, pagesConnection, pairedPage, pairingEvent, takeEndedPairing,
} from "../pages-pair/client";
import { SettingsGroup, SettingsLinkRow, SettingsRows, StatusDot } from "./SettingsPrimitives";

export function PagesConnection() {
  const dispatch = useStoreDispatch();
  const [ended, setEnded] = useState(false);
  const row = pairedPage();
  const status = useSyncExternalStore(onPagesConnection, pagesConnection, pagesConnection);
  const connected = useStoreSelector(state => state.connected);
  useEffect(() => {
    if (takeEndedPairing()) setEnded(true);
    const open = () => {
      setEnded(false);
      dispatch({ type: "toggleAppSettings", open: true, section: "devices" });
    };
    window.addEventListener(pairingEvent, open);
    return () => window.removeEventListener(pairingEvent, open);
  }, [dispatch]);
  if (!row && !ended) return null;
  const ready = status === "online" && connected;
  return <div data-pages-connection={ended ? "ended" : ready ? "online" : status === "offline" ? "offline" : "checking"}
    className="flex min-h-8 items-center justify-center gap-3 bg-control px-4 py-1 text-[12px] leading-4 text-ink-secondary">
    <span role="status" className="min-w-0 truncate">
      <StatusDot tone={ready ? "success" : "warning"} />
      {ended ? "配对授权已失效，已回到网页本地会话。" : (ready ? "已连接 " : status === "offline" ? "暂时无法连接 " : "正在连接 ") + row?.server}
    </span>
    <button type="button" className="shrink-0 cursor-pointer text-accent-text hover:underline"
      data-pages-open="" onClick={openPagesPairing}>{ended ? "重新配对" : "管理配对"}</button>
    {ended && <button type="button" className="shrink-0 cursor-pointer hover:underline" onClick={() => setEnded(false)}>关闭</button>}
  </div>;
}

export function PagesEnginesEntry() {
  const paired = pairedPage();
  return <SettingsGroup label="工作引擎">
    <SettingsRows>
      <SettingsLinkRow title={paired ? "管理个人服务配对" : "配对个人服务"}
        subtitle={paired ? "请在个人服务上管理工作引擎和工作区。" : "在个人服务上运行 DSH、Codex 或 Claude Code，关闭网页后仍可继续工作。"}
        data={{ "data-pages-engine-pair": "" }} onClick={openPagesPairing} />
    </SettingsRows>
  </SettingsGroup>;
}
