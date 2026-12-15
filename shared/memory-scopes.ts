export const memoryScopes = ["global", "project", "bot", "thread"] as const;
export type MemoryScope = typeof memoryScopes[number];
export const memoryLabels = { global: "全局记忆", project: "项目记忆", bot: "Bot 记忆", thread: "会话记忆" } as const;
export type MemoryAction = "save" | "erase" | "enable" | "disable" | "share" | "revoke" | "external";

export interface ScopeDocument {
  path: string;
  text: string;
  hash: string;
  exists: boolean;
}

export interface ScopeRecord {
  scope: MemoryScope;
  revision: string;
  enabled: boolean;
  doc: ScopeDocument;
  changes: Array<{ action: MemoryAction; at: number; source: string; channel?: string }>;
  shares: Array<{ channelId: string; excerpt: string }>;
}

export interface ScopedNotes {
  scopes: ScopeRecord[];
  channels: Array<{ id: string; name: string; audience: string; count: number }>;
  project?: string;
}

export type ScopeChange =
  | { action: "save"; text: string }
  | { action: "erase" | "enable" | "disable" }
  | { action: "share"; channelId: string; audience: string; excerpt: string }
  | { action: "revoke"; channelId: string };

export type ScopeRequest = { scope: MemoryScope; revision: string } & ScopeChange;
