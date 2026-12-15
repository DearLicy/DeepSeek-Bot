// Upgrade prompts require an operator opt-in in addition to enabling project announcements.
import { join } from "node:path";

import bundledJson from "../../announcements/prompts.json" with { type: "json" };
import { parsePromptsFlag, PROMPT_NAMES, PROMPTS_FILE, PROMPTS_URL, type PromptName, type PromptsFlag } from "../../shared/prompts-flag.ts";
import { DATA_DIR } from "../config.ts";
import { RemoteJsonFile, type RemoteFileOptions } from "./remote-file.ts";

export { parsePromptsFlag, PROMPT_NAMES, PROMPTS_FILE, PROMPTS_URL, type PromptName, type PromptsFlag };
export const PROMPTS_MAX_BYTES = 16 * 1024;
export const UPGRADE_PROMPTS_ENV = "OMB_UPGRADE_PROMPTS";
/** Only opted-in servers may display an enabled prompt. */
export type PromptSwitches = { upgradeCards: boolean; cloudPopup: boolean };

const parsedBundle = parsePromptsFlag(bundledJson);
if (!parsedBundle.ok) throw new Error(`The bundled prompts file is invalid (${parsedBundle.error})`);
export const BUNDLED_PROMPTS_FLAG: PromptsFlag = parsedBundle.value;

export const promptsCachePath = (dataDir: string): string => join(dataDir, "providers", "announcements", "prompts.json");

export class PromptsFlagStore extends RemoteJsonFile<PromptsFlag> {
  private readonly env: NodeJS.ProcessEnv | undefined;

  constructor(options: RemoteFileOptions & { bundled?: PromptsFlag }) {
    super(options, {
      name: "prompts",
      url: PROMPTS_URL,
      cachePath: promptsCachePath(options.dataDir),
      bundled: options.bundled ?? BUNDLED_PROMPTS_FLAG,
      maxBytes: PROMPTS_MAX_BYTES,
      parse: (value) => parsePromptsFlag(value),
      updatedAt: (flag) => flag.updatedAt,
    });
    this.env = options.env;
  }

  /** A page's ask waits a moment for a copy past its hour too, so a prompt switched off on main stops at the page's next
   * ask rather than the one after. Where the file cannot be fetched the existing copy stands. */
  override ready(firstWaitMs?: number): Promise<void> {
    return super.ready(firstWaitMs, true);
  }

  switches(): PromptSwitches {
    const stopped = this.disabled || (this.env ?? process.env)[UPGRADE_PROMPTS_ENV]?.trim().toLowerCase() !== "on";
    const off = stopped ? PROMPT_NAMES : this.current().off;
    return { upgradeCards: !off.includes("upgrade-cards"), cloudPopup: !off.includes("cloud-popup") };
  }
}

let store: PromptsFlagStore | undefined;

export function promptsFlagStore(): PromptsFlagStore {
  return store ??= new PromptsFlagStore({ dataDir: DATA_DIR });
}
