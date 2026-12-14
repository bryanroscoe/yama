export interface PickerAnchor { left: number; top: number; bottom: number; width: number }
export interface PickerBounds { top: number; bottom: number }

/**
 * Element's layout rectangle inside `container`'s visible padding box, accounting for scroll
 * offsets and unaffected by ancestor CSS rotation transforms.
 */
export function localBoundsIn(el: HTMLElement, container: HTMLElement): PickerAnchor | null {
  if (!container.contains(el)) return null;
  let left = 0;
  let top = 0;
  let node: HTMLElement | null = el;
  while (node && node !== container) {
    left += node.offsetLeft;
    top += node.offsetTop;
    const parent = node.offsetParent as HTMLElement | null;
    for (let s: HTMLElement | null = node.parentElement; s && s !== parent && s !== container; s = s.parentElement) {
      left -= s.scrollLeft;
      top -= s.scrollTop;
    }
    if (!parent) return null;
    if (parent !== container && !container.contains(parent)) return null;
    left -= parent.scrollLeft;
    top -= parent.scrollTop;
    if (parent !== container) {
      left += parent.clientLeft;
      top += parent.clientTop;
    }
    node = parent;
  }
  if (node !== container) return null;
  return { left, top, bottom: top + el.offsetHeight, width: el.offsetWidth };
}

/** Fit a scrollable list beside its field, above it when the space below is too short. */
export function pickerPlacement(anchor: PickerAnchor, viewport: { width: number; height: number }, clip?: PickerBounds) {
  const margin = 16, gap = 4;
  const top = Math.max(margin, clip?.top ?? margin);
  const bottom = Math.min(viewport.height - margin, clip?.bottom ?? viewport.height - margin);
  const width = Math.max(0, Math.min(Math.max(anchor.width, 400), viewport.width - margin * 2));
  const left = Math.max(margin, Math.min(anchor.left, viewport.width - width - margin));
  const below = Math.max(0, bottom - anchor.bottom - gap);
  const above = Math.max(0, anchor.top - gap - top);
  const preferred = Math.min(352, viewport.height / 2);
  const opensAbove = below < preferred && above > below;
  return { width, left: left - anchor.left, opensAbove, maxHeight: Math.min(preferred, opensAbove ? above : below) };
}
