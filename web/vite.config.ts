import react from "@vitejs/plugin-react";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { defineConfig, type Plugin } from "vite";
import { ocrVersion } from "./scripts/ocr-version.mjs";
import { paddleVersion } from "./scripts/paddle-models.mjs";

const OCR_VERSION = ocrVersion();
// Which build this is (src/version.tsx): the commit (the Android release sets VITE_APP_BUILD, the
// production image YAMA_GIT_SHA; otherwise Git, when there is one) and when it was built.
function buildCommit(): string {
  const given = process.env.VITE_APP_BUILD || process.env.YAMA_GIT_SHA;
  if (given) return given;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
}
const BUILD_COMMIT = /^[0-9a-f]{7,40}$/.test(buildCommit()) ? buildCommit().slice(0, 12) : "";
// The PaddleOCR models' folder under /ocr/ (scripts/copy-ocr.mjs), or "" when they weren't fetched.
const PADDLE_DIR = existsSync(new URL(`./public/ocr/${paddleVersion()}/rec.onnx`, import.meta.url)) ? `/ocr/${paddleVersion()}` : "";

/**
 * The build's file list for the service worker (public/sw.js): `/assets/precache-<hash>.json`,
 * named in index.html by `<meta name="yama-precache">`. The worker saves `precache` as soon as it
 * sees a new shell, so every page works offline, not only the ones already opened; it keeps
 * `files` and the `keep` folders and drops other build code (ARCHITECTURE.md, "Caching and cache
 * busting"). The scanner's WASM and the old .woff fallbacks are listed but not saved up front, and
 * so is onnxruntime-web's WebGPU build (`LAZY_GPU_CHUNK`): only a device with a hardware WebGPU
 * adapter ever loads it, and it's kept once it has.
 */
/** onnxruntime-web's WebGPU build's chunks (the `yama-ort-webgpu` alias below), by their file name. */
export const LAZY_GPU_CHUNK = /\/ort\.webgpu[^/]*\.m?js$/;

/** The build's files saved up front: its code, styles and fonts, but not the WebGPU build's chunks. */
export function eagerPrecache(files: readonly string[]): string[] {
  return files.filter((f) => /\.(js|css|woff2)$/.test(f) && !LAZY_GPU_CHUNK.test(f));
}

function precacheList(): Plugin {
  let outDir = "dist";
  return {
    name: "yama-precache-list",
    apply: "build",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    writeBundle(_options, bundle) {
      const files = Object.keys(bundle)
        .filter((f) => f.startsWith("assets/"))
        .sort()
        .map((f) => `/${f}`);
      const precache = eagerPrecache(files);
      // The WebGPU build must stay listed in `files` (so a session using it keeps it offline) and out of `precache`.
      if (!files.some((f) => LAZY_GPU_CHUNK.test(f))) throw new Error("The build has no onnxruntime-web WebGPU chunk: LAZY_GPU_CHUNK no longer matches its name");
      const keep = [`/ocr/${OCR_VERSION}/`, ...(PADDLE_DIR ? [`${PADDLE_DIR}/`] : [])];
      const body = JSON.stringify({ precache, files, keep });
      const name = `assets/precache-${createHash("sha256").update(body).digest("hex").slice(0, 16)}.json`;
      writeFileSync(join(outDir, name), body);
      const index = join(outDir, "index.html");
      const html = readFileSync(index, "utf8");
      if (!html.includes("</head>")) throw new Error("index.html has no </head> for the precache list");
      writeFileSync(index, html.replace("</head>", `  <meta name="yama-precache" content="/${name}" />\n  </head>`));
    },
  };
}

/**
 * `.br` and `.gz` copies beside every compressible file of the build, for the server to send as
 * they are instead of compressing each request (ARCHITECTURE.md, "Caching and cache busting").
 * The Android app (VITE_API_BASE set) carries the build in its package and has no use for them.
 */
function precompress(): Plugin {
  let outDir = "dist";
  return {
    name: "yama-precompress",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      if (process.env.VITE_API_BASE) return;
      const walk = (dir: string): string[] =>
        readdirSync(dir).flatMap((name) => {
          const path = join(dir, name);
          return statSync(path).isDirectory() ? walk(path) : [path];
        });
      for (const path of walk(outDir)) {
        if (!/\.(js|mjs|css|html|json|svg|wasm|webmanifest|txt|xml)$/.test(path)) continue;
        const body = readFileSync(path);
        if (body.length < 1024) continue;
        // Brotli's best for the app's code; one step down for the multi-MB engines (the scanner's
        // WASM takes 20 s at 11 and only gains 13%).
        const quality = body.length > 1024 * 1024 ? 9 : 11;
        writeFileSync(`${path}.br`, brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } }));
        writeFileSync(`${path}.gz`, gzipSync(body, { level: 9 }));
      }
    },
  };
}

/**
 * In development, the public pages kept as `public/<page>/index.html` (/about/, /privacy/, /tos/,
 * …) at their own addresses, as the server sends them in production. Vite would otherwise hand
 * them the app, which has no such route.
 */
function publicPages(): Plugin {
  const root = new URL("./public/", import.meta.url);
  return {
    name: "yama-public-pages",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const [path, query = ""] = (req.url ?? "").split("?");
        const page = path.endsWith("/") && path.length > 1 ? new URL(`.${path}index.html`, root) : null;
        // Only a file inside public/ (an encoded ../ resolves outside it).
        if (page && page.href.startsWith(root.href) && existsSync(page)) {
          req.url = `${path}index.html${query ? `?${query}` : ""}`;
        }
        next();
      });
    },
  };
}

/**
 * Development-only macOS Preview launcher: lets `npm run local` / Vite dev open a browser-built
 * PDF directly in macOS Preview.app without going through Downloads (matching Card Maker's "Open
 * in Preview"). Never included in production builds (`apply: "serve"`).
 */
function localMacPreview(): Plugin {
  const MAX_BYTES = 250 * 1024 * 1024;
  return {
    name: "yama-local-mac-preview",
    apply: "serve",
    configureServer(server) {
      if (process.platform !== "darwin") return;
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith("/__local/open-preview")) return next();
        const hostHeader = req.headers.host ?? "";
        const host = hostHeader.split(":")[0];
        const origin = req.headers.origin;
        const sameOrigin = !origin || origin === `http://${hostHeader}` || origin === `https://${hostHeader}`;
        if ((host !== "localhost" && host !== "127.0.0.1") || !sameOrigin) {
          res.statusCode = 403;
          res.end(JSON.stringify({ ok: false, error: "Localhost only" }));
          return;
        }
        if (req.method === "GET") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: true, app: "Preview" }));
          return;
        }
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end();
          return;
        }
        const url = new URL(req.url, "http://127.0.0.1");
        const rawName = basename(url.searchParams.get("filename") ?? "yama.pdf");
        const safe = (rawName.replace(/[^A-Za-z0-9._ -]/g, "").trim() || "yama.pdf").replace(/(?:\.pdf)?$/i, ".pdf");
        const chunks: Buffer[] = [];
        let total = 0;
        let failed = false;
        req.on("data", (chunk: Buffer) => {
          if (failed) return;
          total += chunk.length;
          if (total > MAX_BYTES) {
            failed = true;
            res.statusCode = 413;
            res.end(JSON.stringify({ ok: false, error: "PDF too large" }));
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (failed) return;
          const body = Buffer.concat(chunks);
          if (body.length < 5 || body.subarray(0, 5).toString("latin1") !== "%PDF-") {
            res.statusCode = 400;
            res.end(JSON.stringify({ ok: false, error: "Not a PDF" }));
            return;
          }
          try {
            const dir = join(tmpdir(), "yama-preview");
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            const now = Date.now();
            const stale = readdirSync(dir)
              .filter((name) => name.endsWith(".pdf") && name !== safe)
              .map((name) => {
                const p = join(dir, name);
                try {
                  return { path: p, mtimeMs: statSync(p).mtimeMs };
                } catch {
                  return null;
                }
              })
              .filter((e): e is { path: string; mtimeMs: number } => e !== null)
              .sort((a, b) => b.mtimeMs - a.mtimeMs);
            stale.forEach((entry, idx) => {
              if (idx >= 4 || now - entry.mtimeMs > 3_600_000) {
                try {
                  unlinkSync(entry.path);
                } catch {
                  // Ignore if already removed or locked.
                }
              }
            });
            const outPath = join(dir, safe);
            writeFileSync(outPath, body, { mode: 0o600 });
            execFile("open", ["-a", "Preview", outPath], (err) => {
              res.setHeader("Content-Type", "application/json");
              if (err) {
                res.statusCode = 500;
                res.end(JSON.stringify({ ok: false, error: err.message }));
              } else {
                res.end(JSON.stringify({ ok: true, path: outPath }));
              }
            });
          } catch (err) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "Could not open Preview" }));
          }
        });
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), precacheList(), precompress(), publicPages(), localMacPreview()],
  resolve: {
    alias: [
      // onnxruntime-web's WebGPU build that loads its runtime from where it's told (src/print/
      // upscale.worker.ts gives it pinned copies): its default build would put the 28 MB runtime
      // in every build, and so in every Android web update.
      { find: /^yama-ort-webgpu$/, replacement: fileURLToPath(new URL("../node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs", import.meta.url)) },
    ],
  },
  define: {
    // A changed worker must reach browsers even when a CDN retains the old /sw.js.
    "import.meta.env.VITE_SW_VERSION": JSON.stringify(createHash("sha256").update(readFileSync(new URL("./public/sw.js", import.meta.url))).digest("hex").slice(0, 16)),
    // The OCR engine's folder under /ocr/ (scripts/copy-ocr.mjs).
    "import.meta.env.VITE_OCR_VERSION": JSON.stringify(OCR_VERSION),
    // The PaddleOCR models' folder, or "" (scripts/copy-ocr.mjs).
    "import.meta.env.VITE_PADDLE_DIR": JSON.stringify(PADDLE_DIR),
    // Which build this is, shown in Settings and Scan settings (src/version.tsx).
    "import.meta.env.VITE_BUILD_COMMIT": JSON.stringify(BUILD_COMMIT),
    "import.meta.env.VITE_BUILD_TIME": JSON.stringify(new Date().toISOString()),
  },
  // The scanner's art recognizer runs in a module worker (src/scanner/art.worker.ts).
  worker: { format: "es" },
  server: {
    port: 5173,
    // The Rust server; run it with `cargo run -p yama-server -- serve`.
    proxy: {
      "/api": { target: "http://127.0.0.1:8787", ws: true },
      "^/(precons(?:/|$)|commanders(?:/|$)|r/|[ud]/[^/]+/[^/]|print/s/[^/]+/report|sitemap\\.xml$)": { target: "http://127.0.0.1:8787" },
      // The scanner's recognition bundle (server/src/scan.rs).
      "/scan-bundle": { target: "http://127.0.0.1:8787" },
      // phase's own board (deploy/build-board.sh, served by the server from YAMA_BOARD_DIST).
      "/board": { target: "http://127.0.0.1:8787" },
      // Claude's tools and their OAuth sign-in (server/src/mcp, server/src/oauth). `/oauth/authorize`
      // stays here: it's the web app's consent page.
      "^/(mcp|oauth/(register|token|revoke)|\\.well-known/oauth-)": { target: "http://127.0.0.1:8787" },
    },
  },
});
