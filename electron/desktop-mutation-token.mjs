export function postDesktopMutationToken(proc, token, companionToken, slog, workViewToken) {
  try {
    proc.postMessage({
      type: "openmausbot:desktop-mutation-token",
      token,
      companionToken,
      ...(workViewToken ? { workViewToken } : {}),
    });
  } catch (error) {
    slog(`desktop mutation capability sync failed: ${error?.message ?? error}`);
  }
}
