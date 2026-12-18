// Bundles entry.ts into one file for Node (onnxruntime-web and jpeg-js stay outside it): run it where
// the photos are (README.md). `node build.mjs OUT.mjs`.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = process.argv[3] ?? "entry.ts";
const built = await build({ input: path.join(here, entry), platform: "node", external: ["onnxruntime-web", "jpeg-js"], write: false, output: { format: "esm" } });
writeFileSync(process.argv[2] ?? "mark-backfill.mjs", built.output[0].code);
