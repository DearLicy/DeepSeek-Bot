// 三款工作引擎与旧版安装入口共用版本。实际启动记录由 Actions 生成，验收状态见 docs/ACCEPTANCE.md。
import { ANTIGRAVITY_RELEASE_VERSION } from "./drivers/antigravity-release.ts";
import { OPENCODE_STANDALONE } from "./drivers/acp/opencode-release.ts";

/** 历史引擎仍支持跟随上游。三个内置工作引擎始终使用下方锁定版本。 */
export const LATEST = "latest";

export const MANAGED_NODE_VERSION = "26.13.1";
export const MANAGED_PACKAGES = {
  codex: {
    name: "@openai/codex", version: "0.167.0",
    integrity: "sha512-1FSQgbTIKAdTub5Ln6z36NT4eXDmBRkinfigzycbgn9yLZdJ3UdkQZqr0N7jnl8/D1xxT/Pz3Fl2l7S2dmRaFA==",
  },
  claude: {
    name: "@anthropic-ai/claude-code", version: "2.1.347",
    integrity: "sha512-+0F1CvWmu5Rdo3tQdp7VdIOksVmgmFeUYgQwncRtxwmFfJ6ZzNaajEw738TXZyKoLzC8BimuZYYqN7JGIpyOGw==",
  },
  dsh: {
    name: "@deepseek-ai/dsh", version: "0.3.0-rc.2",
    integrity: "sha512-BJ0uIr5IzKTt3ngON6wwzl1SNTTmU4PMFmPO3lpaxOGgfk7Mrk765Xie+Wptmm7lK9wWVs004+iVaTmuPkAM/A==",
  },
} as const;

// npm 的入口包与平台二进制分别下载，两个摘要均需匹配。
export const MANAGED_NATIVE_INTEGRITY: Record<"claude" | "codex", Readonly<Record<string, string>>> = {
  codex: {
    "darwin-arm64": "sha512-7YtMDZX/jbWH9+fCVQg7BVsov8WvBzu4iuedXJEDlUdZxaTrYX2bEQwHIn3p0gxgSMfm30HGK9+bZm1aGSZaHw==",
    "darwin-x64": "sha512-wKoBiI6SBSg8fqiEYEOJs/NM/ZzKaCgy1cseX9LJbuDq3GCCKkeW9BUGe1ZEkyhhZ5Yfj+HzdUfp698abP2tDA==",
    "linux-arm64": "sha512-5cv+sybRWqpRJL6KCv3YSnIx1GHRmjek997C38n1Zfno4HomKDLkNSjWLDOOc2+ISlVNSRRnySWq4zKmzlY12g==",
    "linux-x64": "sha512-FNc7danfUng9Sp6w+Fh7kofNHHZpA6VMyNKWsWrS3OwHly69gywTWeiuwrUPXpJSho8Df4xqRsHfHRPzj7zYQg==",
    "win32-arm64": "sha512-dYeYQZ66LCNnFXyF5vHRsbJQLyfbY3G8vDyn6XG3NxcwMFz4stkgSdC94UPc1NhCxkhpufHlkAm1oe+Z28Pw5Q==",
    "win32-x64": "sha512-duPCBwflc8qhQdLekbL8fDYF646tW4gj0/l9BDnsVhEzoqm6OwxMAJXDFwSOLUUJPCmjBeM+eHYAx4fP/hwfjg==",
  },
  claude: {
    "darwin-arm64": "sha512-32whkcx3Zi5qJvZfdx3HneraI36Ch3ET7YgpXIAHRYHkhSIAbWfZ2YANTw7zAOFiNcAfD6eMORQHuZy0DfJMAQ==",
    "darwin-x64": "sha512-/DnqETn7XRank98J6cdBhJxbkkioY0FLhwmqTMJNN0eRw8N8j9qBLzbtIvV9ePqRgbkKXsP6T0JetosC3xD3sA==",
    "linux-arm64": "sha512-w43y3GcHNgd0OBGfg5jZHyIqlvEqriCvQ7ky4wiI7H6NAra3kyedCJiqA2iHD5h4NSkMhxoqkFnuzlOZbzglOw==",
    "linux-x64": "sha512-13ZShVMwoWtibYvT+gl3wEDTiwkFo1sVYtXRWNKirgxkgtxa298K0ycR2L200qy3SGQpaYur4+D7V2FqAKfmSQ==",
    "win32-arm64": "sha512-kAnwkPcG/ha83yeSJvliMUknQhovzeh08TNTf9bpTsO99Y1J65E3MrALLb03rrMfTv9bZyx1aQztSkh35zKBtg==",
    "win32-x64": "sha512-vzXroKHb0puGbXM+di816WKxdRh307fgvvjmxJKVCR31XqQkgHBW4wSZHAdmRS7nMta+VpZT68+aNmbwk72a8g==",
  },
};

export interface EngineVersionPin {
  /** The version Install gives and the updater moves to, or LATEST. */
  target: string;
  /** The oldest version this release's driver is known to work with; the target when no older one was checked. A copy
   * below it is retried sooner after a failed update. */
  minimum: string;
  /** The arguments that start the engine's ACP server: a new copy must answer `initialize` there before it replaces one. */
  acp?: readonly string[];
  /** npm packages earlier releases installed this engine as, into the app's npm folder; the app's own build replaces them. */
  formerNpm?: readonly string[];
}

export const ENGINE_VERSIONS: Readonly<Record<string, EngineVersionPin>> = {
  claudeAgent: { target: MANAGED_PACKAGES.claude.version, minimum: "2.1.267" },
  codex: { target: MANAGED_PACKAGES.codex.version, minimum: "0.146.0" },
  geminiAgent: { target: "0.67.0", minimum: "0.67.0", acp: ["--acp"] },
  kimiAgent: { target: "2.5.2", minimum: "2.4.1", acp: ["acp"] },
  clineAgent: { target: "3.0.74", minimum: "3.0.70", acp: ["--acp", "--auto-approve", "false"] },
  copilotAgent: { target: "1.0.106", minimum: "1.0.103", acp: ["--acp", "--stdio"] },
  commandCodeAgent: { target: "1.88.4", minimum: "1.88.4", acp: ["acp"] },
  minimaxCodeAgent: { target: "0.8.2", minimum: "0.8.2", acp: ["acp"] },
  qoderAgent: { target: "1.1.107", minimum: "1.1.107", acp: ["--acp"] },
  piAgent: { target: "1.5.0", minimum: "1.5.0" },
  ompAgent: { target: "18.13.1", minimum: "18.13.1", acp: ["acp"] },
  mistralVibeAgent: { target: "3.1.2", minimum: "3.1.1" },
  deepseekAgent: { target: MANAGED_PACKAGES.dsh.version, minimum: "0.2.1-rc.2", acp: ["--profile", "acp"] },
  opencodeGo: { target: OPENCODE_STANDALONE.version, minimum: "1.19.4", acp: ["acp"], formerNpm: ["opencode-ai"] },
  antigravityAgent: { target: ANTIGRAVITY_RELEASE_VERSION, minimum: ANTIGRAVITY_RELEASE_VERSION },
};

/** The exact npm version Install asks for; undefined follows npm's `latest` tag. */
export function pinnedNpmVersion(driverKind: string): string | undefined {
  const target = ENGINE_VERSIONS[driverKind]?.target;
  return target && target !== LATEST ? target : undefined;
}
