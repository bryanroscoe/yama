// One small "?" per section (design/tokens.md, "No micro copy"): the explanation a heading would
// otherwise carry as hint lines opens in a popover beside it. Escape, a press outside or the
// button again closes it; focus goes back to the button. The popover opens in the browser's top
// layer, placed from its button: a narrow scrolling side panel can't clip it and a sticky heading
// can't cover it, while it stays in the page where it is, so a dialog's focus and inert rules
// still count it as inside.

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import "./helpPopover.css";
import { Button } from "./Button";

/** The popover's edge sits this far left of its button, and keeps this margin from the screen's edge. */
const LEAD = 8;
const MARGIN = 16;
/** The gap between the button and the popover; below it unless there's much more room above. */
const GAP = 8;
const TALLEST = 520;

/**
 * The popover's width, and where its left edge goes relative to its button, so it stays on screen:
 * a "?" far to the right moves its popover left until it fits. Worked out from the button before
 * the popover is drawn: on a phone, a popover laid out past the screen's edge even for a moment
 * widens the page for good (the Cards help made a 390 px screen 474 px wide), so it's never laid
 * out there. `page` is the page's width without a scrollbar (the root's clientWidth); the width
 * is set from it too, since the stylesheet's `100vw` counts a scrollbar the page doesn't have
 * room behind.
 */
export function popoverPlace(buttonLeft: number, page: number): { left: number; width: number } {
  const width = Math.max(0, Math.min(380, page - 2 * MARGIN));
  const clamped = Math.min(Math.max(MARGIN, buttonLeft - LEAD), Math.max(MARGIN, page - MARGIN - width));
  return { left: clamped - buttonLeft, width };
}

export function HelpPopover({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties>({});
  const placeBody = () => {
    if (!button.current) return;
    const at = button.current.getBoundingClientRect();
    const { left, width } = popoverPlace(at.left, document.documentElement.clientWidth);
    const below = Math.max(0, window.innerHeight - at.bottom - GAP - MARGIN);
    const above = Math.max(0, at.top - GAP - MARGIN);
    const up = below < 240 && above > below;
    const tallest = Math.min(TALLEST, window.innerHeight * 0.6);
    setPlace({
      left: at.left + left,
      width,
      ...(up
        ? { bottom: window.innerHeight - at.top + GAP, maxHeight: Math.max(0, Math.min(tallest, above)) }
        : { top: at.bottom + GAP, maxHeight: Math.max(0, Math.min(tallest, below)) }),
    });
  };
  const toggle = () => {
    if (!open) placeBody();
    setOpen(!open);
  };
  useLayoutEffect(() => {
    if (!open) return;
    // Where there's no top layer (jsdom), it's a fixed box in the page instead.
    if (typeof body.current?.showPopover === "function") body.current.showPopover();
    // Fixed to the screen, so it follows its button when anything scrolls or the window resizes.
    window.addEventListener("scroll", placeBody, { capture: true, passive: true });
    window.addEventListener("resize", placeBody);
    return () => {
      window.removeEventListener("scroll", placeBody, { capture: true });
      window.removeEventListener("resize", placeBody);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Handled here: a dialog this sits in stays open.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);
  return (
    <span className="help-pop" ref={root}>
      <Button ref={button} className="help-pop-button" aria-label={`Help: ${label}`} aria-expanded={open} aria-controls={id} onClick={toggle}>
        ?
      </Button>
      {open && (
        <div ref={body} id={id} role="note" popover="manual" className="help-pop-body" style={place}>
          {children}
        </div>
      )}
    </span>
  );
}
