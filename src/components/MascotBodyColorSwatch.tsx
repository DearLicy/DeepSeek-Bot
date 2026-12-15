import { useRef } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { MASCOT_GRADIENTS, MAUS_COLORS, mascotGradient } from "@/lib/mascot";
import type { Bot } from "@/state/store";
import { MASCOT_GRADIENT_IDS, mascotBodyHexSchema } from "../../shared/bot-avatar";
import type { AvatarPatch } from "./avatar-editing";

const RAINBOW = "conic-gradient(#ff3b30, #ff9500, #ffcc00, #34c759, #00c7be, #007aff, #af52de, #ff2d55, #ff3b30)";

export function MascotGradientSwatches({ value, disabled, onPatch, className, selectedClassName, radio }: {
  value?: string | null;
  disabled?: boolean;
  onPatch: (patch: AvatarPatch) => void;
  className: string;
  selectedClassName: string;
  radio?: boolean;
}) {
  return MASCOT_GRADIENT_IDS.map((id) => {
    const { name, stops } = MASCOT_GRADIENTS[id];
    const selected = value === id;
    return (
      <button
        key={id}
        type="button"
        data-avatar-gradient={id}
        disabled={disabled}
        role={radio ? "radio" : undefined}
        aria-checked={radio ? selected : undefined}
        aria-pressed={radio ? undefined : selected}
        aria-label={`${name}渐变`}
        title={`${name}渐变`}
        onClick={() => onPatch({ mascotBodyColor: id })}
        className={cn("rounded-full disabled:opacity-50", className, selected && selectedClassName)}
        style={{ background: `linear-gradient(135deg, ${stops.join(", ")})` }}
      />
    );
  });
}

/** The last colour swatch: a rainbow ring that opens the system colour picker and tints only the avatar body. */
export function MascotBodyColorSwatch({ bot, disabled, onPatch, className, selectedClassName, holeClassName }: {
  bot: Pick<Bot, "color" | "mascotBodyColor">;
  disabled: boolean;
  onPatch: (patch: AvatarPatch) => void;
  /** Size of the swatch, matching the named swatches beside it. */
  className: string;
  /** The ring the selected named swatch wears. */
  selectedClassName: string;
  /** The surface behind the swatch, shown inside the ring until a colour is picked. */
  holeClassName: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const custom = mascotBodyHexSchema.safeParse(bot.mascotBodyColor).data;
  const open = () => {
    const picker = input.current;
    if (!picker) return;
    try { picker.showPicker(); } catch { picker.click(); }
  };
  return (
    <>
      <MascotGradientSwatches
        value={bot.mascotBodyColor}
        disabled={disabled}
        onPatch={onPatch}
        className={className}
        selectedClassName={selectedClassName}
      />
      <button
        type="button"
        data-avatar-body-color
        disabled={disabled}
        aria-pressed={Boolean(custom)}
        aria-label={t("mascot.useCustomColor")}
        title={t("mascot.useCustomColor")}
        onClick={open}
        className={cn("rounded-full p-[3px] disabled:opacity-50", className, custom && selectedClassName)}
        style={{ background: RAINBOW }}
      >
        <span className={cn("block size-full rounded-full", !custom && holeClassName)} style={custom ? { background: custom } : undefined} />
      </button>
      <input
        ref={input}
        type="color"
        disabled={disabled}
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        value={custom ?? mascotGradient(bot.mascotBodyColor)?.[1] ?? MAUS_COLORS[bot.color].toLowerCase()}
        onChange={(event) => onPatch({ mascotBodyColor: event.target.value.toLowerCase() })}
      />
    </>
  );
}
