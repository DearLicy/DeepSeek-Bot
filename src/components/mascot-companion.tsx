import { forwardRef, useImperativeHandle, useRef, type ReactNode } from "react";
import type { CursorState } from "./CursorAvatar";
import { FACE_CENTRE, type Ring } from "./cursor-face-data";
import { put } from "./mascot-clock";

const TAU = Math.PI * 2;

// 眼睛的半宽、半高、弯曲、倾斜、两眼高差和嘴角弧度。序号与头像编辑器保存的表情编号一致。
const features = [
  [16, 24, 0, 0, 0, 9], [17, 25, 0, 0, 0, 6], [18, 5, 13, 0, 0, 19],
  [19, 28, 0, 0, 0, 5], [17, 10, -4, 1, 0, 2], [17, 13, -1, 4, 5, -4],
  [17, 25, 0, 0, 0, 12], [18, 16, 1, 8, 0, -12], [16, 22, 5, 0, 0, 15],
  [16, 26, 0, 0, -3, 5], [15, 23, 0, 0, 0, 4], [18, 7, 12, 0, 0, 21],
  [17, 21, 0, 1, -4, 4], [16, 6, -7, 0, 0, 4], [17, 18, -1, 0, 2, 2],
  [16, 25, 0, 0, 3, 7], [16, 19, 1, 3, 0, 2], [17, 24, 0, 0, 4, 8],
  [17, 18, 0, 0, -2, 4], [17, 9, 10, 0, 0, 16], [15, 21, 0, -1, 3, 2],
  [19, 28, 0, 0, 0, 1], [17, 4, -8, 0, 0, 4], [17, 13, -2, 5, 4, -7],
  [16, 16, 2, -2, 0, 9],
] as const;

// 所有表情按相同顺序采样，在连续切换、目光偏移和眨眼时仍可沿用原有的弹簧插值。
export const companionEyes: Ring[][] = features.map(([rx, ry, arc, slope, offset]) =>
  [-1, 1].map(side => Array.from({ length: 48 }, (_, i): [number, number] => {
    const t = TAU * i / 48;
    const x = Math.cos(t);
    const y = Math.sin(t);
    return [
      FACE_CENTRE[0] + side * 40 + rx * x,
      FACE_CENTRE[1] + side * offset + ry * Math.sign(y) * Math.abs(y) ** 0.72 + arc * (x * x - 0.5) - side * slope * x,
    ];
  })),
);
export const companionMouths = features.map(([, height, arc, slope, , smile]) =>
  [smile > 14 ? 15 : 12, smile, 33 - height - Math.abs(arc) * 0.4 - Math.abs(slope) * 0.5, 0],
);

export const companionHead = "M14 97C14 49 46 22 114 22C182 22 214 49 214 97C214 146 175 162 114 162C53 162 14 146 14 97Z";
export const companionAnchor = { x: 114, y: 87, scale: 1 };

export interface CompanionFrame {
  state: CursorState;
  phase: number;
  elapsed: number;
  strength: number;
  lookX: number;
  lookY: number;
  compact: boolean;
}

export interface CompanionHandle {
  draw(frame: CompanionFrame): void;
}

export function companionPose({ state, elapsed, phase, strength, lookX, lookY, compact }: CompanionFrame) {
  const work = state === "working" || state === "writing";
  const think = state === "thinking" || state === "curious";
  const seek = state === "searching" || state === "radar";
  const cheer = state === "celebrate" || state === "happy" || state === "excited" || state === "bouncing";
  const rest = state === "sleeping" || state === "drowsy";
  const wave = (period: number, offset = 0) => Math.sin(TAU * (elapsed / period + phase + offset)) * strength;
  const breathe = wave(rest ? 4400 : 3300);
  const scan = seek ? wave(1550) : 0;
  const hop = cheer ? wave(640) : 0;
  const nod = work ? wave(920) : state === "listening" ? wave(1600) : 0;
  const tap = work && !compact ? wave(460) : 0;
  const lift = cheer ? 56 + 9 * hop : work ? 20 : seek ? 23 : 0;
  return {
    turn: 3 * lookX + 4 * scan + (think ? -7 : rest ? 4 : 0) + 2 * hop,
    offset: 3 * lookY + 4 * nod - 2 * breathe + (rest ? 6 : 0),
    squash: 1 + 0.028 * breathe - 0.035 * nod + 0.045 * hop,
    leaf: 8 * breathe + 8 * nod + 7 * hop - 6 * lookX,
    left: lift + (think ? 45 : 0) + tap * 12,
    right: lift + (seek ? 47 : 0) - tap * 12,
    stride: 6 * hop + 3 * tap,
  };
}

interface CompanionProps {
  paint: string;
  mid: string;
  shade: string;
  compact: boolean;
  darkFace: boolean;
  children: ReactNode;
}

const point = (n: number) => n.toFixed(2);
const rotate = (angle: number, x: number, y: number) => `rotate(${point(angle)} ${x} ${y})`;

// 头、手和肩共用原头像时钟，避免列表中的每个头像另开定时器。
export const CompanionAvatar = forwardRef<CompanionHandle, CompanionProps>(function CompanionAvatar(
  { paint, mid, shade, compact, darkFace, children }, ref,
) {
  const head = useRef<SVGGElement>(null);
  const leaf = useRef<SVGGElement>(null);
  const torso = useRef<SVGGElement>(null);
  const left = useRef<SVGGElement>(null);
  const right = useRef<SVGGElement>(null);
  const feet = useRef<SVGGElement>(null);
  const wasCompact = useRef(true);

  useImperativeHandle(ref, () => ({
    draw(frame: CompanionFrame) {
      const p = companionPose(frame);
      if (head.current) put(head.current, "transform", `translate(0 ${point(p.offset)}) ${rotate(p.turn, 114, 145)}`);
      if (frame.compact) {
        if (!wasCompact.current) {
          for (const part of [leaf, torso, left, right, feet]) if (part.current) put(part.current, "transform", null);
          wasCompact.current = true;
        }
        return;
      }
      wasCompact.current = false;
      if (leaf.current) put(leaf.current, "transform", rotate(p.leaf, 114, 33));
      if (torso.current) put(torso.current, "transform", `translate(114 207) scale(${(2 - p.squash).toFixed(3)} ${p.squash.toFixed(3)}) translate(-114 -207)`);
      if (left.current) put(left.current, "transform", rotate(p.left, 69, 165));
      if (right.current) put(right.current, "transform", rotate(-p.right, 159, 165));
      if (feet.current) put(feet.current, "transform", rotate(p.stride, 114, 208));
    },
  }), []);

  return <g data-companion="" aria-hidden="true">
    <g ref={feet} fill={shade}>
      <ellipse cx="88" cy="207" rx="20" ry="22" transform="rotate(19 88 207)" />
      <ellipse cx="140" cy="207" rx="20" ry="22" transform="rotate(-19 140 207)" />
    </g>
    <g ref={torso} data-companion-chest="">
      <path d="M66 175Q68 144 114 143Q160 144 162 175C168 199 153 213 114 213C75 213 60 199 66 175Z" fill={paint} />
      {!compact && <>
        <path d="M86 198Q114 207 142 198Q139 172 114 172Q89 172 86 198Z" fill="#fff" opacity=".23" />
        <path d="M104 188Q114 198 124 188" stroke="#fff" strokeWidth="6" fill="none" strokeLinecap="round" />
      </>}
    </g>
    <g ref={head} data-companion-head="">
      <g ref={leaf} fill={mid}>
        <path d="M111 34C107 15 122 -4 146 1C146 22 133 31 111 34Z" />
        <path d="M115 31C115 15 100 2 82 7C85 24 97 33 115 31Z" fill={paint} />
      </g>
      <path d={companionHead} fill={paint} />
      {!compact && <path d="M43 55C65 34 98 32 121 32" fill="none" stroke="#fff" strokeWidth="6" opacity=".28" strokeLinecap="round" />}
      <path d="M32 100C34 65 61 50 114 50C167 50 194 65 196 100C199 136 166 148 114 148C62 148 29 136 32 100Z" fill={darkFace ? "#102043" : "#fff"} opacity={darkFace ? 0.9 : 0.79} />
      {!compact && <g fill={mid} opacity=".37">
        <ellipse cx="53" cy="119" rx="12" ry="6" />
        <ellipse cx="175" cy="119" rx="12" ry="6" />
      </g>}
      {children}
    </g>
    <g fill={mid} stroke={shade} strokeOpacity=".25" strokeWidth="2">
      <g ref={left} data-companion-hand="left">
        <path d="M72 154C57 147 35 170 36 187C37 204 56 204 66 186Q79 162 72 154Z" />
        {!compact && <ellipse cx="46" cy="184" rx="4" ry="7" fill="#fff" stroke="none" opacity=".32" transform="rotate(19 46 184)" />}
      </g>
      <g ref={right} data-companion-hand="right">
        <path d="M156 154C171 147 193 170 192 187C191 204 172 204 162 186Q149 162 156 154Z" />
        {!compact && <ellipse cx="182" cy="184" rx="4" ry="7" fill="#fff" stroke="none" opacity=".32" transform="rotate(-19 182 184)" />}
      </g>
    </g>
  </g>;
});
