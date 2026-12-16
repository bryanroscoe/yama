// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPdf, openPendingPdfTab } from "./download";

describe("openPdf", () => {
  const origOpen = window.open;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:test-pdf");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    window.open = origOpen;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it("navigates a pre-opened pending tab to the PDF blob URL when local Preview is unavailable", async () => {
    const replace = vi.fn();
    const close = vi.fn();
    const fakeTab = { closed: false, opener: window, location: { replace, href: "" }, close, document: document.implementation.createHTMLDocument() } as unknown as Window;
    window.open = vi.fn(() => fakeTab);
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 404 }));

    const pending = openPendingPdfTab("Building Test.pdf…");
    const result = await openPdf(new Blob(["%PDF-1.4"], { type: "application/pdf" }), "Test.pdf", pending ?? fakeTab);
    expect(result).toBe("tab");
    expect(replace).toHaveBeenCalledWith("blob:test-pdf");
    expect(close).not.toHaveBeenCalled();
  });

  it("falls back to downloading when popups are blocked", async () => {
    window.open = vi.fn(() => null);
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 404 }));
    const clicks: string[] = [];
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      clicks.push(this.download);
    };
    try {
      const result = await openPdf(new Blob(["%PDF-1.4"], { type: "application/pdf" }), "Blocked.pdf");
      expect(result).toBe("download");
      expect(clicks).toEqual(["Blocked.pdf"]);
    } finally {
      HTMLAnchorElement.prototype.click = origClick;
    }
  });

  it("revokes the blob URL, closes the pending tab and falls back to download if tab navigation throws", async () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 404 }));
    const close = vi.fn();
    const badLoc = {
      replace: vi.fn(() => {
        throw new Error("blocked");
      }),
      set href(_: string) {
        throw new Error("blocked");
      },
    };
    const fakeTab = { closed: false, location: badLoc, close } as unknown as Window;
    const clicks: string[] = [];
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      clicks.push(this.download);
    };
    try {
      const result = await openPdf(new Blob(["%PDF-1.4"], { type: "application/pdf" }), "Fallback.pdf", fakeTab);
      expect(result).toBe("download");
      expect(close).toHaveBeenCalledTimes(1);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test-pdf");
      expect(clicks).toEqual(["Fallback.pdf"]);
    } finally {
      HTMLAnchorElement.prototype.click = origClick;
    }
  });
});
