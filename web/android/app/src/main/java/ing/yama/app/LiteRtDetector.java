package ing.yama.app;

import java.io.File;

/**
 * A `.tflite` card finder run by LiteRT on this phone's best tier (LiteRtRuntime): the same window
 * and outputs as the ONNX one (OrtDetector), its input as float32 RGBA 0..255 [1, size, size, 4]
 * named `window`, its outputs named `quad`, `up`, `centre` and `short`.
 */
final class LiteRtDetector implements CardFinder.Detector, AcceleratorStatus.Placed, AutoCloseable {

    static final String[] IN = { "window" };
    static final String[] OUT = { "quad", "up", "centre", "short" };

    private final AcceleratorChain chain;
    private final int size;
    private final float[] input;

    private LiteRtDetector(AcceleratorChain chain, int size) {
        this.chain = chain;
        this.size = size;
        this.input = new float[size * size * 4];
    }

    /** Compile `file` for windows of `size` px on the best tier that agrees with the CPU, warmed on a made-up window. */
    static LiteRtDetector load(File file, String nativeLibDir, int size) throws Exception {
        byte[] pattern = CardWarp.pattern(size, size);
        float[] warm = new float[size * size * 4];
        for (int i = 0; i < warm.length; i++) warm[i] = pattern[i] & 0xff;
        AcceleratorChain chain = LiteRtRuntime.load(file, nativeLibDir, IN, OUT, new Object[] { warm }, LiteRtRuntime.isInt8(file.getName()), true);
        LiteRtDetector d = new LiteRtDetector(chain, size);
        try {
            CardFinder.Output o = d.run(new byte[size * size * 4]);
            for (float v : o.quad) if (!Float.isFinite(v)) throw new IllegalStateException("This card finder's outputs aren't the bundle detector's");
        } catch (Exception | Error e) {
            d.close();
            throw e;
        }
        return d;
    }

    @Override
    public AcceleratorStatus status() {
        return chain.status();
    }

    @Override
    public CardFinder.Output run(byte[] window) throws Exception {
        float[][] r;
        synchronized (input) {
            for (int i = 0; i < size * size * 4; i++) input[i] = window[i] & 0xff;
            r = chain.run(new Object[] { input });
        }
        if (r[0].length < 8 || r[1].length < 2 || r[2].length < 2 || r[3].length < 1) throw new IllegalStateException("This card finder's outputs aren't the bundle detector's");
        CardFinder.Output out = new CardFinder.Output();
        System.arraycopy(r[0], 0, out.quad, 0, 8);
        out.upX = r[1][0];
        out.upY = r[1][1];
        out.centreX = r[2][0];
        out.centreY = r[2][1];
        out.shortSide = r[3][0];
        return out;
    }

    @Override
    public void close() {
        synchronized (input) {
            chain.close();
        }
    }
}
