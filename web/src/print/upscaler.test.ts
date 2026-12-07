// The AI upscaler's GPU runtime comes from jsDelivr at the version in package-lock.json, checked by
// its SHA-256: when onnxruntime-web is upgraded, these must follow (upscaler.ts).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AI_GLUE, AI_MODEL, AI_RUNTIME, ORT_VERSION } from "./upscaler";

// The repository's one node_modules (npm workspaces hoist it to the root).
const ort = new URL("../../../node_modules/onnxruntime-web", import.meta.url).pathname;

describe("the AI upscaler's downloads", () => {
  it("are pinned to the installed onnxruntime-web, byte for byte", () => {
    const pkg = JSON.parse(readFileSync(join(ort, "package.json"), "utf8")) as { version: string };
    expect(ORT_VERSION).toBe(pkg.version);
    expect(AI_RUNTIME.url).toContain(`onnxruntime-web@${pkg.version}/`);
    for (const [file, pinned] of [["ort-wasm-simd-threaded.asyncify.wasm", AI_RUNTIME], ["ort-wasm-simd-threaded.asyncify.mjs", AI_GLUE]] as const) {
      const bytes = readFileSync(join(ort, "dist", file));
      expect([file, bytes.length, createHash("sha256").update(bytes).digest("hex")]).toEqual([file, pinned.size, pinned.sha256]);
      expect(pinned.url).toContain(`onnxruntime-web@${pkg.version}/dist/${file}`);
    }
  });

  it("names the model by a commit, not a branch", () => {
    expect(AI_MODEL.url).toMatch(/\/resolve\/[0-9a-f]{40}\//);
    expect(AI_MODEL.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
