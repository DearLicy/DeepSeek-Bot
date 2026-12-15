import { relayLink } from "../../lib/relay-server";
import { openPagesPairing } from "../../pages-pair/client";
import { NETWORK } from "./types";

export const pageLocal = () => import.meta.env.VITE_DEEPSEEK_PAGES === "1" && relayLink()?.localPages === true;

export function NetworkHint() {
  return (
    <span>
      {NETWORK} <button type="button" className="underline text-accent-text" onClick={openPagesPairing}>配对个人服务</button>
    </span>
  );
}
