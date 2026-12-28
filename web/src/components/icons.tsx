// Simple line icons, 24px grid.
const s = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

/** One card, face up: the Cards tab. */
export const CardsIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><rect x="5.5" y="3" width="13" height="18" rx="1.5" /><path d="M9 7h6M9 13.5h6v3.5H9z" /></svg>
);
/** A card in a camera's viewfinder: the Scan tab, on a phone. */
export const ScanIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" /><rect x="9" y="7.5" width="6" height="9" rx="1" /></svg>
);
/** Search, in the phone's top bar. */
export const SearchIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><circle cx="11" cy="11" r="6" /><path d="m20 20-4.5-4.5" /></svg>
);
export const CollectionIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><rect x="4" y="5" width="10" height="14" rx="1.5" /><path d="M17 7v12M20 9v8" /></svg>
);
export const DecksIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><rect x="6" y="3" width="12" height="16" rx="1.5" /><path d="M4 7v12a2 2 0 0 0 2 2h10" /></svg>
);
export const GroupIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5" /></svg>
);
export const PlayIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><rect x="3" y="6" width="8" height="12" rx="1.5" transform="rotate(-8 7 12)" /><rect x="13" y="6" width="8" height="12" rx="1.5" transform="rotate(8 17 12)" /></svg>
);
/** A list with its first lines ticked: the Plans tab. */
export const PlansIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><path d="m3.5 6 1.5 1.5L8 4.5M3.5 13 5 14.5l3-3M12 6h8.5M12 13h8.5M12 20h8.5M4.5 20h2" /></svg>
);
/** A printer with a sheet coming out: the Print tab. */
export const PrintIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><path d="M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" /><rect x="7" y="13.5" width="10" height="7.5" rx="1" /></svg>
);
/** A flask: the Simulations tab. */
export const SimulationsIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><path d="M9 3h6M10 3v6.5L4.8 18a2 2 0 0 0 1.7 3h11a2 2 0 0 0 1.7-3L14 9.5V3M7.5 14.5h9" /></svg>
);
/** A window with its sidebar, and which way pressing it moves the sidebar's edge: the laptop
 *  rail's toggle (rail.ts). */
export const SidebarIcon = ({ open }: { open: boolean }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" />{open ? <path d="m16 10-2 2 2 2" /> : <path d="m14 10 2 2-2 2" />}</svg>
);
/** An arrow going in through a door: Sign in, in the slim laptop rail. */
export const SignInIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" /><path d="M4 12h11M11 8l4 4-4 4" /></svg>
);
export const BugIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}><rect x="8" y="7" width="8" height="13" rx="4" /><path d="M9.5 7a2.5 2.5 0 0 1 5 0M12 11v9M4 13h4M16 13h4M5 7l3 2M19 7l-3 2M5 19l3-2M19 19l-3-2" /></svg>
);
/** Day or night at the table: a sun with its rays, or a crescent moon. Both read the same from any side. */
export const DayNightIcon = ({ night }: { night: boolean }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" {...s}>
    {night ? <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" /> : <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>}
  </svg>
);
