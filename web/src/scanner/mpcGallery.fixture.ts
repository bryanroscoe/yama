export function buildYmpcFixture(opts: {
  model?: string;
  dim?: number;
  frameNames?: string[];
  nProbe?: number;
  cards: [string, string, string, string][];
  blocks: {
    frame: number;
    centroids: number[][];
    rowsPerCluster: { cardIdx: number; vec: number[]; penalty?: number }[][];
  }[];
}): Uint8Array {
  const dim = opts.dim ?? 4;
  const frameNames = opts.frameNames ?? ["modern", "old", "extended"];
  const nProbe = opts.nProbe ?? 2;
  const count = opts.blocks.reduce(
    (sum, b) => sum + b.rowsPerCluster.reduce((s, cl) => s + cl.length, 0),
    0,
  );
  const head = new TextEncoder().encode(
    JSON.stringify({
      version: 1,
      model: opts.model ?? "test/embed",
      dim,
      count,
      frame_names: frameNames,
      n_probe: nProbe,
      cards: opts.cards,
      ivf: opts.blocks.map((b) => ({
        frame: b.frame,
        k: b.centroids.length,
        rows: b.rowsPerCluster.reduce((s, cl) => s + cl.length, 0),
      })),
    }),
  );
  const pad = (n: number) => (4 - (n % 4)) % 4;
  let total = 8 + head.length + pad(8 + head.length);
  for (const b of opts.blocks) {
    const k = b.centroids.length;
    const rows = b.rowsPerCluster.reduce((s, cl) => s + cl.length, 0);
    const sz = k * dim * 4 + (k + 1) * 4 + rows * 12 + rows * dim;
    total += sz + pad(sz);
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([0x59, 0x4d, 0x50, 0x43], 0); // "YMPC"
  view.setUint32(4, head.length, true);
  out.set(head, 8);
  let p = 8 + head.length + pad(8 + head.length);

  for (const b of opts.blocks) {
    const k = b.centroids.length;
    for (const c of b.centroids) {
      for (let j = 0; j < dim; j += 1) {
        view.setFloat32(p, c[j] ?? 0, true);
        p += 4;
      }
    }
    let off = 0;
    view.setUint32(p, 0, true);
    p += 4;
    for (const cl of b.rowsPerCluster) {
      off += cl.length;
      view.setUint32(p, off, true);
      p += 4;
    }
    const flat = b.rowsPerCluster.flat();
    for (const r of flat) {
      view.setUint32(p, r.cardIdx, true);
      p += 4;
    }
    const scales: number[] = [];
    for (const r of flat) {
      const m = Math.max(...r.vec.map((v) => Math.abs(v)), 1e-6);
      const s = m / 127;
      scales.push(s);
      view.setFloat32(p, s, true);
      p += 4;
    }
    for (const r of flat) {
      view.setFloat32(p, r.penalty ?? 0, true);
      p += 4;
    }
    for (let i = 0; i < flat.length; i += 1) {
      const s = scales[i]!;
      const qView = new Int8Array(out.buffer, p, dim);
      for (let j = 0; j < dim; j += 1) {
        qView[j] = Math.max(-127, Math.min(127, Math.round((flat[i]!.vec[j] ?? 0) / s)));
      }
      p += dim;
    }
    p += pad(p);
  }
  return out;
}
