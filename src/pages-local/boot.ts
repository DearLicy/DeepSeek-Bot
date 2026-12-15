import { setRelayLink, type ServerLink } from "../lib/relay-server";

// 先接管首屏快照和会话探测，避免首次访问静态站时向站点根目录发出 /api 请求。
// 只在 Pages 构建加载浏览器存储。配对失败时不能把发往宿主的操作重放到本地。
if (import.meta.env.VITE_DEEPSEEK_PAGES === "1" && typeof window !== "undefined") {
  let current: ServerLink | undefined;
  let closed = false;
  const ready = import("../pages-pair/client").then(async ({ pagesPairedLink }) => {
    const link = pagesPairedLink() ?? (await import("./runtime")).createPagesLocalLink();
    if (closed) link.close();
    else current = link;
    return link;
  });
  setRelayLink({
    staticSite: true,
    get localPages() { return current?.localPages; },
    localMediaUrl: path => current?.localMediaUrl?.(path),
    async fetch(path, init) {
      const target = await ready;
      if (closed) throw new DOMException("此连接已关闭。", "AbortError");
      return target.fetch(path, init);
    },
    close() { closed = true; current?.close(); },
  });
}
