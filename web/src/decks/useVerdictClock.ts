import { useEffect, useState } from "react";
import { VERDICT_SHOWN_MS } from "./deckCheck";

/** The time, moving on once the card counted at `lastAt` has had its verdict shown for VERDICT_SHOWN_MS. */
export function useVerdictClock(lastAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // Also when the newest card was removed, so an older one isn't shown for good.
    setNow(Date.now());
    const left = lastAt + VERDICT_SHOWN_MS - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), left);
    return () => clearTimeout(timer);
  }, [lastAt]);
  return now;
}
