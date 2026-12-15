// 原生 DSH 的独立沙盒。沿用其本地选择恢复机制，不向页面暴露 IPC 或 Node。
if (process.isMainFrame && location.protocol === "http:" && location.hostname === "127.0.0.1" && location.pathname === "/") {
  const prefix = "--deepseek-work-session=";
  const sessionId = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  if (sessionId && /^[a-zA-Z0-9_.:-]{1,256}$/.test(sessionId)) {
    localStorage.setItem("dsh.locale", "zh");
    localStorage.setItem("dsh.sessions.current", JSON.stringify({ sessionId }));
  }
}
