// The laptop rail's tooltips (rail.ts): whatever in the rail carries `data-tip` is named beside
// the rail while the pointer is on it or it has the keyboard's focus. Slim, that's every tab, the
// mark, the toggle, the bug and you; full, only the toggle. The rail scrolls when the window is
// short, which clips anything drawn outside it, so the tip is one fixed label placed against the
// item. It is for the eye only: each item already has its name for a screen reader. Escape, a
// click or a scroll puts it away.
//
// It listens on the rail itself rather than through Shell's props, so a hover redraws the tip and
// nothing else of the frame.
import { useEffect, useState, type RefObject } from "react";

interface Tip {
  text: string;
  /** The middle of the item, from the top of the window. */
  y: number;
}

export function RailTip({ rail }: { rail: RefObject<HTMLElement | null> }) {
  const [tip, setTip] = useState<Tip | null>(null);
  useEffect(() => {
    const el = rail.current;
    if (!el) return;
    const show = (e: Event) => {
      const item = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-tip]") : null;
      const text = item?.dataset.tip;
      if (!item || !text || !el.contains(item)) return setTip(null);
      const r = item.getBoundingClientRect();
      setTip({ text, y: r.top + r.height / 2 });
    };
    const hide = () => setTip(null);
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    const on: [string, EventListener][] = [
      ["pointerover", show],
      ["pointerleave", hide],
      ["focusin", show],
      ["focusout", hide],
      // A click can change what the item says (the toggle): the next hover says it again.
      ["click", hide],
      ["scroll", hide],
    ];
    // Captured: the list inside the rail is what scrolls, and a scroll doesn't bubble.
    for (const [type, f] of on) el.addEventListener(type, f, type === "scroll");
    window.addEventListener("keydown", escape);
    return () => {
      for (const [type, f] of on) el.removeEventListener(type, f, type === "scroll");
      window.removeEventListener("keydown", escape);
    };
  }, [rail]);
  if (!tip) return null;
  return (
    <span className="rail-tip" aria-hidden="true" style={{ top: tip.y }}>
      {tip.text}
    </span>
  );
}
