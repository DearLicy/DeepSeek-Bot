import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeLocale, intlLocale, setLocale, t } from "./i18n";
import { effectiveLanguage, languageChoice, loadPageLanguage, useLanguageChoice, usePageLanguage } from "./language-preference";

vi.mock("react", () => ({
  useEffect: (effect: () => void) => { effect(); },
}));

const root = { lang: "", dir: "" };
const desktop = {
  choice: vi.fn(() => "ja"),
  shown: vi.fn(),
  set: vi.fn(),
  onChange: vi.fn(),
};
const storage = { getItem: vi.fn(() => "fr"), setItem: vi.fn(), removeItem: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("document", { documentElement: root });
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", { ogb: { desktopLanguage: desktop } });
  vi.stubGlobal("navigator", { language: "en-US" });
  setLocale("en");
});

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("固定简体中文", () => {
  it("历史浏览器和桌面语言偏好都不会改变或覆盖当前语言", async () => {
    expect(languageChoice()).toBe("zh");
    expect(useLanguageChoice()).toBe("zh");
    expect(effectiveLanguage(useLanguageChoice(), "de")).toBe("zh");
    expect(effectiveLanguage(null, "fr")).toBe("zh");
    expect(effectiveLanguage("", "zh-TW")).toBe("zh");
    expect(await loadPageLanguage()).toBe("zh");
    expect(activeLocale()).toBe("zh");
    expect(t("rail.thisComputer")).toBe("这台电脑");
    expect(root).toEqual({ lang: "zh-CN", dir: "ltr" });
    expect(intlLocale()).toBe("zh-CN");
    expect(storage.getItem).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(desktop.choice).not.toHaveBeenCalled();
    expect(desktop.set).not.toHaveBeenCalled();
    expect(desktop.onChange).not.toHaveBeenCalled();
  });

  it.each(["", "de", "zh-TW", "fa"])("主窗口和侧栏忽略传入的语言 %s，只有主窗口通知桌面端", (language) => {
    usePageLanguage(language);
    expect(activeLocale()).toBe("zh");
    expect(desktop.shown).not.toHaveBeenCalled();
    setLocale("fa");
    usePageLanguage(language, true);
    expect(activeLocale()).toBe("zh");
    expect(root).toEqual({ lang: "zh-CN", dir: "ltr" });
    expect(desktop.shown).toHaveBeenCalledOnce();
    expect(desktop.shown).toHaveBeenCalledWith("zh");
    expect(desktop.set).not.toHaveBeenCalled();
  });

  it("没有桌面桥接或浏览器存储时仍使用简体中文", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("localStorage", undefined);
    vi.stubGlobal("navigator", { language: "zh-TW" });
    await loadPageLanguage();
    usePageLanguage("en", true);
    expect(activeLocale()).toBe("zh");
    expect(intlLocale()).toBe("zh-CN");
    expect(t("settings.language.title")).toBe("语言");
  });
});
