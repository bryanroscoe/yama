// The Yama print helper (extension/mpc): whether it's in this browser, and sending it an order.
// Print with MakePlayingCards (MpcPrint.tsx) and Print proxies (print/) both use it.
import type { MpcOrder } from "@yama/core/plan";
import { useEffect, useState } from "react";

/** Whether the Yama print helper (extension/mpc) is in this browser, and what it said last. Print proxies uses it too. */
export function useHelper() {
  const [version, setVersion] = useState<string | null>(() => (typeof document === "undefined" ? null : (document.documentElement.dataset.yamaMpc ?? null)));
  const [reply, setReply] = useState<{ type: "started" | "refused"; error: string | null } | null>(null);
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== window || e.origin !== location.origin) return;
      const m = e.data as { yamaMpcExt?: number; type?: string; version?: string; error?: string | null } | null;
      if (!m || m.yamaMpcExt !== 1) return;
      if (m.type === "ready") setVersion(m.version ?? "?");
      if (m.type === "started" || m.type === "refused") setReply({ type: m.type, error: m.error ?? null });
    };
    window.addEventListener("message", on);
    window.postMessage({ yamaMpc: 1, type: "hello" }, location.origin);
    return () => window.removeEventListener("message", on);
  }, []);
  const send = (order: MpcOrder) => {
    setReply(null);
    window.postMessage({ yamaMpc: 1, type: "order", order }, location.origin);
  };
  return { version, reply, send };
}
