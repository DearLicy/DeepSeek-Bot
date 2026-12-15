import { useEffect } from "react";
import { setLocale } from "@/lib/i18n";
import { appLanguage } from "@/locales";

// 主窗口、侧栏和在线状态沿用同一语言。保留旧偏好数据，避免读写浏览器和桌面端的历史选择。
export function languageChoice(): string {
  return appLanguage.code;
}

export function useLanguageChoice(): string {
  return languageChoice();
}

export function effectiveLanguage(choice: string | null, _serverDefault: string | undefined): string {
  return choice || appLanguage.code;
}

/** 简中词典已随首屏载入，先同步设置文档语言，再让原启动流程继续。 */
export async function loadPageLanguage(): Promise<string> {
  return setLocale(appLanguage.code);
}

/** 只让主窗口通知原生菜单、托盘和对话框当前的界面语言。 */
export function usePageLanguage(_language: string, windowPage = false): void {
  useEffect(() => {
    const shown = setLocale(appLanguage.code);
    if (windowPage) globalThis.window?.ogb?.desktopLanguage?.shown?.(shown);
  }, [windowPage]);
}
