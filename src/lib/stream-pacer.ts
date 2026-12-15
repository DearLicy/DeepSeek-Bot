/** A single delta that adds more than this many characters is a burst worth spreading over frames; anything smaller is
 * drawn as it arrives, with no frame of its own. */
export const PACE_BURST_CHARS = 96;
/** A burst's backlog closes with this time constant, but never slower than MIN_CHARS_PER_SEC. */
const CATCHUP_MS = 90;
const MIN_CHARS_PER_SEC = 140;
/** A frame this long after the last one means the page was in the background: what is waiting shows at once. */
export const PACE_STALE_FRAME_MS = 250;

// 汉字和中文标点后可以显示下一段。英文单词和凭据仍要等完整边界。
const BREAK_AFTER = /[ \n\p{Unified_Ideograph}，。！？、；：“”《》【】（）]/u;
/** Characters that belong to the one before them, so a cut must never fall just before one. */
const JOINS_PREVIOUS = /^(?:\p{M}|\u200d)/u;

function canCut(text: string, at: number): boolean {
  const code = text.charCodeAt(at - 1);
  const letter = code >= 0xdc00 && code <= 0xdfff ? text.slice(at - 2, at) : text[at - 1]!;
  return BREAK_AFTER.test(letter) && !JOINS_PREVIOUS.test(text.slice(at, at + 2));
}

/** 中英文流式回复共用同一组安全切分点。 */
export function wordBoundary(text: string, done: boolean): number {
  if (done) return text.length;
  for (let at = text.length; at > 0; at--) {
    if (canCut(text, at)) return at;
  }
  return 0;
}

/** 从指定位置向后找下一个安全边界。 */
function cutFrom(text: string, from: number, goal: number): number {
  for (let at = Math.max(1, from); at < goal; at++) {
    if (canCut(text, at)) return at;
  }
  return goal;
}

/** 在一帧内从已显示的位置向目标边界推进，避免拆开英文单词或表情。 */
export function nextPacedLength(shown: number, text: string, goal: number, dtMs: number): number {
  if (shown >= goal) return goal;
  const dt = Math.min(Math.max(dtMs, 4), 64);
  const step = Math.max(Math.ceil(((goal - shown) * dt) / CATCHUP_MS), Math.ceil((MIN_CHARS_PER_SEC * dt) / 1000));
  return shown + step >= goal ? goal : cutFrom(text, shown + step, goal);
}
