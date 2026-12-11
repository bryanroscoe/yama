// A `.ygv2` gallery made in tests (galleryV2.test.ts, v2recognizer.test.ts).

/** A `.ygv2` file as scanner-lab/v2/gallery.py writes it. */
export function ygv2(rows: unknown[][], vectors: number[][], penalties: number[]): Uint8Array {
  const dim = vectors[0]!.length;
  const head = new TextEncoder().encode(JSON.stringify({ version: 1, dim, count: rows.length, columns: ["id", "name", "set", "number", "illustration_id", "layout", "printings"], rows }));
  const pad = (4 - ((8 + head.length) % 4)) % 4;
  const scale = vectors.map((v) => Math.max(...v.map(Math.abs)) / 127);
  const out = new Uint8Array(8 + head.length + pad + rows.length * 8 + rows.length * dim);
  const view = new DataView(out.buffer);
  out.set([89, 71, 86, 50], 0);
  view.setUint32(4, head.length, true);
  out.set(head, 8);
  let p = 8 + head.length + pad;
  scale.forEach((s, i) => view.setFloat32(p + i * 4, s, true));
  p += rows.length * 4;
  penalties.forEach((s, i) => view.setFloat32(p + i * 4, s, true));
  p += rows.length * 4;
  vectors.forEach((v, i) => v.forEach((x, j) => view.setInt8(p + i * dim + j, Math.round(x / scale[i]!))));
  return out;
}
