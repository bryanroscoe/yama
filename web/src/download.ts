// Saving a file the app made or fetched (a deck list, an export). A browser downloads it; Android's
// web view can't, so inside the app it's written to the app's cache and handed to the share sheet
// (save to Files or Drive, send it, open it in another app).

import type { MouseEvent } from "react";
import { API_BASE, apiBlob } from "./api";
import { isNative } from "./native";
import { tell } from "./components/confirm";

export async function saveFile(blob: Blob, name: string): Promise<void> {
  if (isNative()) return shareFile(blob, name);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  // Let the browser start saving before releasing the object URL: a large file (a 300 MB PDF of
  // proxies) or a "where to save?" question can take a while to begin.
  setTimeout(() => URL.revokeObjectURL(url), 120_000);
}

/** True when running on macOS under local Vite dev where `/__local/open-preview` can launch Preview.app. */
export function canLocalMacPreview(): boolean {
  return (
    import.meta.env.DEV &&
    !isNative() &&
    typeof navigator !== "undefined" &&
    /Mac/i.test(navigator.platform || navigator.userAgent)
  );
}

/**
 * Open a placeholder tab synchronously during a user click so popup blockers allow navigating it
 * to a generated PDF blob once an async build finishes. Returns null when running in native/local
 * macOS Preview mode or if the browser blocked the popup.
 */
export function openPendingPdfTab(title = "Building PDF…"): Window | null {
  if (isNative() || canLocalMacPreview() || typeof window === "undefined") return null;
  const tab = window.open("", "_blank");
  if (!tab) return null;
  try {
    tab.opener = null;
    tab.document.title = title;
    const p = tab.document.createElement("p");
    p.textContent = `${title} Keep this tab open — the PDF will appear here as soon as it is ready.`;
    p.style.cssText = "font: 15px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; color: #333; margin: 2rem;";
    tab.document.body.append(p);
  } catch {
    // Cross-origin or restricted blank window: still usable for location.replace below.
  }
  return tab;
}

/**
 * Open a PDF for immediate viewing/printing:
 * - Android app: hands off to the native share sheet.
 * - Local Vite dev on macOS (`npm run local`): launches macOS Preview.app directly.
 * - Web (`yama.ing`): opens the PDF blob in a new browser tab (using `pendingTab` if pre-opened
 *   synchronously on click so popup blockers don't interfere), falling back to a normal download
 *   if popups are blocked.
 */
export async function openPdf(blob: Blob, name: string, pendingTab?: Window | null): Promise<"preview-app" | "tab" | "download" | "share"> {
  if (isNative()) {
    await shareFile(blob, name);
    return "share";
  }
  if (canLocalMacPreview()) {
    try {
      const res = await fetch(`/__local/open-preview?filename=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { "Content-Type": "application/pdf" },
        body: blob,
      });
      if (res.ok) {
        const json = (await res.json()) as { ok?: boolean };
        if (json.ok) {
          pendingTab?.close();
          return "preview-app";
        }
      }
    } catch {
      // Dev server middleware unavailable: fall through to browser tab preview.
    }
  }
  const url = URL.createObjectURL(blob);
  const tab = pendingTab && !pendingTab.closed ? pendingTab : window.open(url, "_blank");
  if (tab) {
    let opened = true;
    if (tab === pendingTab) {
      try {
        tab.location.replace(url);
      } catch {
        try {
          tab.location.href = url;
        } catch {
          opened = false;
        }
      }
    } else {
      try {
        tab.opener = null;
      } catch {
        // Ignore if browser disallows clearing opener on a PDF viewer window.
      }
    }
    if (opened) {
      // Keep the blob URL alive long enough for viewing, printing, or "Open in Preview" from Safari.
      setTimeout(() => URL.revokeObjectURL(url), 600_000);
      return "tab";
    }
    try {
      pendingTab?.close();
    } catch {
      // Ignore if window cannot be closed.
    }
  }
  URL.revokeObjectURL(url);
  await saveFile(blob, name);
  return "download";
}

/** An export from the API, with the app's sign-in, saved as `name`. */
export async function saveExport(path: string, name: string): Promise<void> {
  return saveFile(await apiBlob(path), name);
}

/**
 * Props for a link to an API export: a browser follows it and downloads with its cookie; inside the
 * app, where the link would open the browser without the app's sign-in, it's fetched with the
 * app's token and shared instead.
 */
export function exportLink(path: string, name: string) {
  return {
    href: API_BASE + path,
    onClick: (e: MouseEvent) => {
      if (!isNative()) return;
      e.preventDefault();
      saveExport(path, name).catch((err: unknown) => tell({ title: "Couldn't export", body: err instanceof Error ? err.message : String(err) }));
    },
  };
}

async function shareFile(blob: Blob, name: string): Promise<void> {
  const [{ Filesystem, Directory }, { Share }] = await Promise.all([import("@capacitor/filesystem"), import("@capacitor/share")]);
  const safe = name.replace(/[^\w.-]+/g, "_");
  const { uri } = await Filesystem.writeFile({ path: `exports/${safe}`, data: await base64(blob), directory: Directory.Cache, recursive: true });
  try {
    await Share.share({ title: name, files: [uri] });
  } catch (e) {
    // Closing the share sheet without picking anything isn't a failure.
    if (!/cancel/i.test(e instanceof Error ? e.message : String(e))) throw e;
  }
}

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error ?? new Error("Couldn't read the file"));
    reader.readAsDataURL(blob);
  });
}
