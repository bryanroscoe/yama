import { useLocation } from "react-router";

/** Keep history's group, filters and page; never accept an external destination. */
export function historyReturn(state: unknown, fallback = "/play"): string {
  const from = state && typeof state === "object" ? (state as { history?: unknown }).history : null;
  return typeof from === "string" && (from.startsWith("/group?") || from.startsWith("/table/games?")) ? from : fallback;
}

export function useHistoryReturn(fallback = "/play") {
  return historyReturn(useLocation().state, fallback);
}
