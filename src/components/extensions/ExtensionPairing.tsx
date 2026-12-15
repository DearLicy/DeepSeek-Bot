import { useRef } from "react";
import { relayLink } from "@/lib/relay-server";
import { isLocalPages, openPagesPairing } from "@/pages-pair/client";
import { ExtensionNotice, compact } from "./ExtensionRows";

/** 配对页只收到无参数的打开事件。浏览器中的清单、配置和草稿保留在本机。 */
export function ExtensionPairing({ onLeave }: { onLeave: () => void }) {
  const origin = useRef(relayLink()).current;
  return <ExtensionNotice>
    请先配对个人自托管服务，再在服务端使用这项功能。
    {isLocalPages() && <button type="button" data-extension-pair="" className={compact + " ms-2"}
      onClick={() => {
        if (!isLocalPages() || origin !== relayLink()) return;
        onLeave();
        openPagesPairing();
      }}>配对个人服务</button>}
  </ExtensionNotice>;
}
