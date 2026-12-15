import type { DelegationPlan, DelegationSnapshot } from "../delegation/ledger.ts";

/** Host-only configuration. The loopback gateway grants a short-lived model capability. */
export interface DshHostOptions {
  home: string;
  workspace: string;
  nodeBin: string;
  dshBin: string;
  modelBaseUrl: string;
  modelToken: string;
  model?: string;
  protocol?: "deepseek" | "openai";
}

export interface DshEvent {
  seq: number;
  kind: string;
  text: string;
  requestId?: string;
  callId?: string;
  approvalId?: string;
  ok?: boolean;
  tool?: string;
  files?: string[];
  subagentId?: string;
  usage?: { input: number; output: number; cachedInput?: number };
}

export interface DshStatus {
  active: boolean;
  running: boolean;
  queued: number;
  pendingInput: string[];
  requests: { id: string; kind: "approval" | "question"; text: string; callId?: string; approvalId?: string }[];
  cursor: number;
  events: DshEvent[];
  outcome?: "completed" | "failed" | "cancelled";
  outcomeRequestId?: string;
  activeRequestId?: string;
  output?: string;
}

export interface DshHost {
  start(): Promise<{ workspaceId: string }>;
  create(input?: { title?: string; sessionId?: string; model?: string }): Promise<{ sessionId: string; workspaceId: string }>;
  delegationStatus?(sessionId: string, requestId: string): DelegationSnapshot | undefined;
  prompt(input: { sessionId: string; requestId: string; text: string; model?: string; delegation?: DelegationPlan }): Promise<{ accepted: true }>;
  status(sessionId: string, afterSeq?: number): Promise<DshStatus>;
  respond(sessionId: string, id: string, answer: string): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  /** Never forward this URL to the Bot renderer. It grants full owner access to DSH. */
  loginUrl(sessionId: string): Promise<string>;
  close(): Promise<void>;
}
