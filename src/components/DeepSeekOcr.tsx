import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Loader2, ScanText, X } from "lucide-react";

import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, ApiError } from "@/state/api";
import { useStoreSelector } from "@/state/store-select";
import { BROWSER_UPLOAD_MAX_BYTES } from "../../shared/upload-limits";
import type { DeepSeekOcrResult } from "../../shared/deepseek/files";
import type { SidebarMenuItem } from "./SidebarPopoverMenu";

const formats = ["pdf", "doc", "docx", "ppt", "pptx", "bmp", "tif", "tiff", "jpg", "jpeg", "jfif", "png", "gif", "webp"];
const accept = formats.map((format) => "." + format).join(",");
const menu = createContext<SidebarMenuItem | null>(null);

export function useDeepSeekOcrMenuItem() {
  return useContext(menu);
}

function explain(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400: return "无法识别，请检查文档格式和密码。";
      case 402: return "DeepSeek 余额不足。";
      case 403: return "只有管理员可以识别文字。";
      case 408: case 504: return "文字识别超时，请检查处理结果。";
      case 409: return "账户已切换，请重新选择文件。";
      case 413: return "文件不能超过 100 MiB。";
      case 422: return "请检查 DeepSeek 官方密钥和账号权限。";
      case 429: return "正在处理的文件过多，请稍后再试。";
    }
  }
  return "未能取得识别结果，请检查网络和文件内容。";
}

/** 只给当前输入框提供菜单。草稿切换时仅重置识别状态，输入框和焦点仍由原组件管理。 */
export function DeepSeekOcr({ onText, draftId = "", enabled = true, children }: {
  onText: (text: string) => void;
  draftId?: string;
  enabled?: boolean;
  children?: ReactNode;
}) {
  const active = useOwnerOrAdmin();
  const revision = useStoreSelector((state) => state.config?.deepseek?.configured ? state.config.deepseek.revision : undefined);
  const allowed = enabled && active === true && Boolean(revision);
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const append = useRef(onText);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useLayoutEffect(() => { append.current = onText; }, [onText]);
  useLayoutEffect(() => {
    setBusy(false);
    setNotice("");
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [draftId, revision, allowed]);

  async function recognize(file: File) {
    if (!allowed || !revision || pending.current) return;
    const format = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase();
    if (!format || !formats.includes(format)) return setNotice("请选择 PDF、Word、PowerPoint 或常用图片。");
    if (!file.size || file.size > BROWSER_UPLOAD_MAX_BYTES) return setNotice("请选择不超过 100 MiB 的非空文件。");
    const controller = pending.current = new AbortController();
    setBusy(true);
    setNotice("");
    try {
      const value = await api<DeepSeekOcrResult & { revision: string }>("/api/deepseek/ocr", {
        method: "POST", body: file, cache: "no-store", redirect: "error", timeoutMs: 320_000,
        signal: controller.signal,
        headers: { "content-type": "application/octet-stream", "x-omb-ocr-format": format, "x-omb-deepseek-revision": revision },
      });
      if (controller.signal.aborted) return;
      if (value?.revision !== revision || typeof value.text !== "string" || !value.text.trim() || typeof value.truncated !== "boolean") {
        return setNotice("未收到当前账户的有效识别结果。");
      }
      append.current(value.text);
      if (value.truncated) setNotice("部分页面文字过长，识别结果已截断，请核对草稿。");
    } catch (error) {
      if (!controller.signal.aborted) setNotice(explain(error));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const item: SidebarMenuItem | null = allowed ? {
    key: "deepseek-ocr", label: "识别文字（按页计费）", icon: <ScanText size={16} />, disabled: busy,
    onSelect: () => picker.current?.click(),
  } : null;

  return (
    <menu.Provider value={item}>
      {item && (busy || notice) && (
        <div role="status" className="relative z-[1] mb-2 flex items-center gap-2 rounded-lg bg-control px-3 py-2 text-[13px] text-ink-secondary">
          {busy && <Loader2 aria-hidden="true" size={14} className="shrink-0 motion-safe:animate-spin" />}
          <span className="min-w-0 flex-1 break-words">{busy ? "正在识别文字，完成后填入草稿" : notice}</span>
          <button type="button" className="shrink-0 rounded p-1 hover:bg-raised hover:text-ink" aria-label={busy ? "取消识别" : "关闭识别提示"}
            onClick={() => { pending.current?.abort(); pending.current = null; setBusy(false); setNotice(""); }}>
            <X aria-hidden="true" size={14} />
          </button>
        </div>
      )}
      {children ?? (item && <button type="button" disabled={busy} onClick={item.onSelect} aria-label={item.label} title={item.label}
        className="flex size-8 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink">{item.icon}</button>)}
      {item && <input key={draftId + "/" + revision} type="file" hidden accept={accept} aria-label="选择文字识别文件" ref={picker}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void recognize(file);
        }} />}
    </menu.Provider>
  );
}
