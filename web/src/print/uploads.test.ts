import { afterEach, describe, expect, it, vi } from "vitest";
import { getUpload, putUpload } from "./images";

afterEach(() => vi.unstubAllGlobals());

/** An IndexedDB whose writes end the way `finish` says. */
function stubDb(finish: (tx: { oncomplete?: () => void; onabort?: () => void }) => void) {
  const db = {
    transaction: () => {
      const tx = { objectStore: () => ({ put: () => undefined, get: () => ({ set onsuccess(f: () => void) { queueMicrotask(f); } }) }) } as { objectStore: () => unknown; oncomplete?: () => void; onabort?: () => void };
      queueMicrotask(() => finish(tx));
      return tx;
    },
    close: () => undefined,
  };
  vi.stubGlobal("indexedDB", { open: () => ({ result: db, set onsuccess(f: () => void) { queueMicrotask(f); } }) });
}

describe("putUpload", () => {
  it("keeps a picture the browser stored", async () => {
    stubDb((tx) => tx.oncomplete?.());
    const key = await putUpload(new Blob(["stored"]), "a.png");
    expect(await getUpload(key)).toBeInstanceOf(Blob);
  });

  it("fails, rather than hanging, when the browser runs out of space", async () => {
    stubDb((tx) => tx.onabort?.());
    await expect(putUpload(new Blob(["too big"]), "huge.png")).rejects.toThrow("couldn't store \"huge.png\"");
  });
});
