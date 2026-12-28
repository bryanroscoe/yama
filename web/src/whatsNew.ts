// What's new in Yama, newest first. Add an entry when something people will notice ships; the
// app shows a notice about entries newer than a device's first visit until the person opens the
// page (remembered per device).

export interface NewsEntry {
  /** Stable id; the notice compares it with the newest one this device has seen. */
  id: string;
  /** YYYY-MM-DD */
  date: string;
  title: string;
  items: string[];
  /** Where to try it. */
  link?: { to: string; label: string };
}

export const NEWS: NewsEntry[] = [
  {
  },
  {
    id: "2026-12-27-sidebar-pages",
    date: "2026-12-27",
    title: "More of Yama in the sidebar",
    items: [
      "On a laptop, the sidebar lists the pages of the part of Yama you're in, instead of a row above the page. They stay there while you look at a deck.",
      "Plans, Print and Simulations each have their own place in the sidebar, under Workshop (shown with Advanced on). Custom cards and the print log are under Print, and Mythic Tools is under Playgroup.",
    ],
