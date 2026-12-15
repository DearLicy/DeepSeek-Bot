import { useEffect, useState } from "react";
import { KeyRound } from "lucide-react";
import { SettingRow, SettingsMark, Switch } from "../../components/SettingsPrimitives";
import { relayLink } from "../../lib/relay-server";
import { api } from "../../state/api";

const route = "/api/deepseek/remember";

export function PageCredentialChoice() {
  const [saved, setSaved] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      if (!relayLink()?.localPages) return;
      void api<{ remember: boolean }>(route, { signal: controller.signal, cache: "no-store" }).then(({ remember }) => {
        if (!controller.signal.aborted) setSaved(remember);
      }).catch(() => {
        if (!controller.signal.aborted) setError("暂时无法读取保存方式，请刷新页面。");
      });
    };
    load();
    window.addEventListener("storage", load);
    return () => { controller.abort(); window.removeEventListener("storage", load); };
  }, []);
  async function toggle() {
    if (!relayLink()?.localPages || busy || saved === undefined) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ remember: boolean }>(route, { method: "PATCH", body: JSON.stringify({ remember: !saved }) });
      setSaved(result.remember);
    } catch {
      setError("无法更新保存方式，请检查浏览器的存储权限和可用空间。");
    } finally {
      setBusy(false);
    }
  }
  const label = "在此浏览器记住模型密钥";
  return (
    <SettingRow title={label} leading={<SettingsMark><KeyRound size={18} /></SettingsMark>}
      subtitle={saved
        ? "官方和自定义密钥已保存在浏览器中，同站点脚本可以读取。关闭后仅在当前标签页保留。"
        : "默认仅在当前标签页保留。开启后会长期保存官方和自定义密钥，请仅在个人设备上使用。"}
      message={error && <span role="alert" className="text-danger">{error}</span>}>
      <Switch data-page-credentials="" aria-label={label} checked={saved === true} disabled={busy || saved === undefined} onClick={toggle} />
    </SettingRow>
  );
}
