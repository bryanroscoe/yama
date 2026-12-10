package ing.yama.app;

import java.io.File;

/**
 * A `.tflite` art model run by LiteRT on this phone's best tier (LiteRtRuntime), the card warped here
 * (CardWarp) so only the network runs on the accelerator. Either the shipped art model's network on
 * its 17 frame cuts (`crops`, float32 [n, 3, 128, 128], n 17 or 1: the rows of cuts not asked for are
 * zeros, as the ONNX cascade gives them), or a v2 model on the whole card (`card`, float32
 * [1, 3, 224, 224]: one row). Its output is `embeddings`.
 */
final class LiteRtEmbedder implements ArtReader {

    static final String CROPS = "crops";
    static final String CARD = "card";
    static final String[] OUT = { "embeddings" };
    private static final int PER_CUT = 3 * CardWarp.CUT * CardWarp.CUT;
    private static final int PER_CARD = 3 * CardWarp.WHOLE * CardWarp.WHOLE;

    private final AcceleratorChain chain;
    /** Cuts the model takes at once (17 or 1), or 0 for a whole-card model. */
    private final int batch;
    private int rows;
    private int dim;

    private LiteRtEmbedder(AcceleratorChain chain, int batch) {
        this.chain = chain;
        this.batch = batch;
    }

    /** Which input `file` takes, and its batch: {batch} (17 or 1) for `crops`, {0} for `card`. */
    static int batchOf(int cropsFloats, int cardFloats) {
        if (cropsFloats > 0 && cropsFloats % PER_CUT == 0 && (cropsFloats / PER_CUT == CardWarp.CUTS || cropsFloats / PER_CUT == 1)) return cropsFloats / PER_CUT;
        if (cardFloats == PER_CARD) return 0;
        throw new IllegalStateException("This isn't an art model the app runs: it takes neither crops [17 or 1, 3, 128, 128] nor card [1, 3, 224, 224]");
    }

    static LiteRtEmbedder load(File file, String nativeLibDir) throws Exception {
        int batch = batchOf(LiteRtRuntime.inputFloats(file, nativeLibDir, CROPS), LiteRtRuntime.inputFloats(file, nativeLibDir, CARD));
        int w = 260, h = 360;
        byte[] scene = CardWarp.pattern(w, h);
        float[] quad = { 5, 5, 255, 5, 255, 355, 5, 355 };
        float[] warm = batch == 0 ? CardWarp.whole(scene, 0, w, h, quad, CardWarp.WHOLE, false, null) : batch == 1 ? CardWarp.cutsOf(scene, 0, w, h, quad, new int[] { 0 }) : CardWarp.cuts(scene, 0, w, h, quad, null);
        String[] in = { batch == 0 ? CARD : CROPS };
        AcceleratorChain chain = LiteRtRuntime.load(file, nativeLibDir, in, OUT, new Object[] { warm }, LiteRtRuntime.isInt8(file.getName()), false);
        LiteRtEmbedder e = new LiteRtEmbedder(chain, batch);
        try {
            float[] out = e.embed(scene, w, h, quad, batch == 0 ? null : new long[] { 0 });
            for (float v : out) if (!Float.isFinite(v)) throw new IllegalStateException("This art model's output isn't a number");
        } catch (Exception | Error ex) {
            e.close();
            throw ex;
        }
        return e;
    }

    @Override
    public synchronized float[] embed(byte[] scene, int w, int h, float[] quad, long[] cuts) throws Exception {
        if (batch == 0) {
            float[] out = chain.run(new Object[] { CardWarp.whole(scene, 0, w, h, quad, CardWarp.WHOLE, false, null) })[0];
            rows = 1;
            dim = out.length;
            return out;
        }
        boolean[] want = new boolean[CardWarp.CUTS];
        if (cuts == null) java.util.Arrays.fill(want, true);
        else for (long c : cuts) if (c >= 0 && c < CardWarp.CUTS) want[(int) c] = true;
        if (batch == CardWarp.CUTS) {
            float[] out = chain.run(new Object[] { CardWarp.cuts(scene, 0, w, h, quad, null) })[0];
            int d = out.length / CardWarp.CUTS;
            for (int k = 0; k < CardWarp.CUTS; k++) if (!want[k]) java.util.Arrays.fill(out, k * d, (k + 1) * d, 0f);
            rows = CardWarp.CUTS;
            dim = d;
            return out;
        }
        float[] out = null;
        for (int k = 0; k < CardWarp.CUTS; k++) {
            if (!want[k]) continue;
            float[] row = chain.run(new Object[] { CardWarp.cutsOf(scene, 0, w, h, quad, new int[] { k }) })[0];
            if (out == null) out = new float[CardWarp.CUTS * row.length];
            System.arraycopy(row, 0, out, k * row.length, row.length);
            dim = row.length;
        }
        if (out == null) throw new IllegalArgumentException("No frame cut was asked for");
        rows = CardWarp.CUTS;
        return out;
    }

    @Override
    public synchronized int rows() {
        return rows;
    }

    @Override
    public synchronized int dim() {
        return dim;
    }

    @Override
    public AcceleratorStatus status() {
        return chain.status();
    }

    @Override
    public synchronized void close() {
        chain.close();
    }
}
