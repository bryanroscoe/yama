package ing.yama.app;

/**
 * The card's warp in the app's own code, for models that take crops rather than the whole frame
 * (docs/plans/scanner-hardware-accel.md): a GPU or NPU runs a network, not the warp, so on those the
 * warp is done here and only the network runs on the accelerator.
 *
 * <ul>
 * <li>{@link #cuts} is the shipped art graph's own front half (`front.onnx`, scanner-lab/split.py)
 * step for step: the card warped to 250 × 350 by its corners (GridSample, bilinear, zeros past the
 * frame, align_corners), rounded, then its 17 frame cuts, each sliced, turned and resized to
 * 128 × 128 (Resize, linear, half_pixel), rounded again and ImageNet-normalised. CardWarpTest checks
 * it against the graph's own output (scanner-lab/warp_fixture.py).</li>
 * <li>{@link #whole} is the whole-card crop v2 models take: the card corner to corner, stretched to a
 * square (224 × 224), each pixel sampled at its centre, bilinear, zeros past the frame, rounded,
 * ImageNet-normalised.</li>
 * </ul>
 *
 * Plain Java with no Android classes, so it runs in JVM tests.
 */
final class CardWarp {

    private CardWarp() {}

    /** The warped card the frame cuts are sliced from (front.onnx's `uv1`: 250 across, 350 down). */
    static final int CARD_W = 250;
    static final int CARD_H = 350;
    /** Each frame cut's side, and how many cuts there are. */
    static final int CUT = 128;
    static final int CUTS = 17;
    /** The whole-card crop's side for v2 models. */
    static final int WHOLE = 224;

    static final float[] MEAN = { 0.485f, 0.456f, 0.406f };
    static final float[] STD = { 0.229f, 0.224f, 0.225f };

    /**
     * The 17 frame cuts in front.onnx's order: rows [r0, r1) and columns [c0, c1) of the 250 × 350
     * card, then `turns` quarter turns (each a transpose and a flip of the rows, as the graph does).
     */
    static final int[][] CUT_BOXES = {
        { 40, 193, 20, 230, 0 },
        { 35, 188, 30, 220, 0 },
        { 42, 196, 0, 250, 0 },
        { 40, 278, 20, 230, 0 },
        { 39, 292, 125, 230, 0 },
        { 39, 292, 18, 123, 0 },
        { 169, 318, 33, 133, 3 },
        { 17, 166, 33, 133, 3 },
        { 197, 315, 40, 122, 3 },
        { 33, 150, 40, 122, 3 },
        { 40, 117, 18, 231, 0 },
        { 197, 320, 137, 207, 1 },
        { 110, 229, 21, 122, 0 },
        { 110, 229, 127, 228, 2 },
        { 40, 231, 10, 239, 0 },
        { 40, 282, 10, 239, 0 },
        { 41, 235, 24, 227, 0 },
    };

    /**
     * The homography from the unit square onto the card's corners (x0, y0, … top-left first, then
     * clockwise), in front.onnx's own order of operations and in float, as the graph computes it:
     * {a, b, c, d, e, f, g, h} with x = (a u + b v + c) / (g u + h v + 1), y likewise with d, e, f.
     */
    static float[] homography(float[] q) {
        float x0 = q[0], y0 = q[1], x1 = q[2], y1 = q[3], x2 = q[4], y2 = q[5], x3 = q[6], y3 = q[7];
        float dx1 = x1 - x2, dx2 = x3 - x2, dx3 = ((x0 - x1) + x2) - x3;
        float dy1 = y1 - y2, dy2 = y3 - y2, dy3 = ((y0 - y1) + y2) - y3;
        float den = dx1 * dy2 - dx2 * dy1;
        float g = (dx3 * dy2 - dx2 * dy3) / den;
        float h = (dx1 * dy3 - dx3 * dy1) / den;
        return new float[] { (x1 - x0) + g * x1, (x3 - x0) + h * x3, x0, (y1 - y0) + g * y1, (y3 - y0) + h * y3, y0, g, h };
    }

    /**
     * The card warped to CARD_W × CARD_H, RGB planes (3 × CARD_H × CARD_W), whole numbers 0..255: the
     * graph's GridSample, Round and Clip. `rgba` is w × h, 4 bytes a pixel, from `offset`.
     */
    static float[] card(byte[] rgba, int offset, int w, int h, float[] quad) {
        float[] m = homography(quad);
        float[] out = new float[3 * CARD_H * CARD_W];
        int plane = CARD_H * CARD_W;
        // The graph's sample points: uv1's float32 constants j / 250 and i / 350.
        float[] us = new float[CARD_W];
        for (int j = 0; j < CARD_W; j++) us[j] = (float) (j / (double) CARD_W);
        float spanX = w - 1, spanY = h - 1;
        for (int i = 0; i < CARD_H; i++) {
            float v = (float) (i / (double) CARD_H);
            for (int j = 0; j < CARD_W; j++) {
                float u = us[j];
                float z = m[6] * u + m[7] * v + 1f;
                float px = (m[0] * u + m[1] * v + m[2]) / z;
                float py = (m[3] * u + m[4] * v + m[5]) / z;
                // Normalised to [-1, 1] and back, as the graph's grid is and GridSample reads it.
                float gx = px * 2f / spanX - 1f;
                float gy = py * 2f / spanY - 1f;
                float sx = (gx + 1f) / 2f * spanX;
                float sy = (gy + 1f) / 2f * spanY;
                int at = i * CARD_W + j;
                sampleRounded(rgba, offset, w, h, sx, sy, out, at, plane);
            }
        }
        return out;
    }

    /** Bilinear at (x, y) with zeros outside, rounded half to even and clipped, into the three planes. */
    private static void sampleRounded(byte[] rgba, int offset, int w, int h, float x, float y, float[] out, int at, int plane) {
        int x1 = (int) Math.floor(x);
        int y1 = (int) Math.floor(y);
        int x2 = x1 + 1;
        int y2 = y1 + 1;
        float dx2 = x2 - x, dx1 = x - x1, dy2 = y2 - y, dy1 = y - y1;
        float w11 = dy2 * dx2, w12 = dy2 * dx1, w21 = dy1 * dx2, w22 = dy1 * dx1;
        for (int c = 0; c < 3; c++) {
            float p11 = pixel(rgba, offset, w, h, x1, y1, c);
            float p12 = pixel(rgba, offset, w, h, x2, y1, c);
            float p21 = pixel(rgba, offset, w, h, x1, y2, c);
            float p22 = pixel(rgba, offset, w, h, x2, y2, c);
            float v = w11 * p11 + w12 * p12 + w21 * p21 + w22 * p22;
            out[c * plane + at] = clip((float) Math.rint(v));
        }
    }

    private static float pixel(byte[] rgba, int offset, int w, int h, int x, int y, int c) {
        if (x < 0 || y < 0 || x >= w || y >= h) return 0f;
        return rgba[offset + (y * w + x) * 4 + c] & 0xff;
    }

    private static float clip(float v) {
        return v < 0f ? 0f : (v > 255f ? 255f : v);
    }

    /**
     * The 17 frame cuts of the card at `quad`, as front.onnx gives them: CUTS × 3 × CUT × CUT,
     * normalised, the cuts in the graph's order. `rounded` (may be null) receives the same values
     * before normalising (whole numbers), for tests.
     */
    static float[] cuts(byte[] rgba, int offset, int w, int h, float[] quad, float[] rounded) {
        float[] card = card(rgba, offset, w, h, quad);
        int per = 3 * CUT * CUT;
        float[] out = new float[CUTS * per];
        for (int k = 0; k < CUTS; k++) cutInto(card, k, out, k * per, rounded);
        return out;
    }

    /** Only these cuts (k in CUT_BOXES), one after another: n × 3 × CUT × CUT, normalised. */
    static float[] cutsOf(byte[] rgba, int offset, int w, int h, float[] quad, int[] which) {
        float[] card = card(rgba, offset, w, h, quad);
        int per = 3 * CUT * CUT;
        float[] out = new float[which.length * per];
        for (int n = 0; n < which.length; n++) cutInto(card, which[n], out, n * per, null);
        return out;
    }

    private static void cutInto(float[] card, int k, float[] out, int at, float[] rounded) {
        int[] b = CUT_BOXES[k];
        int rh = b[1] - b[0], rw = b[3] - b[2];
        // The slice, 3 planes of rh × rw.
        float[] img = new float[3 * rh * rw];
        for (int c = 0; c < 3; c++) {
            for (int i = 0; i < rh; i++) {
                System.arraycopy(card, c * CARD_H * CARD_W + (b[0] + i) * CARD_W + b[2], img, c * rh * rw + i * rw, rw);
            }
        }
        int ih = rh, iw = rw;
        // Each quarter turn: transpose, then the rows reversed (C[i][j] = A[j][W - 1 - i]).
        for (int t = 0; t < b[4]; t++) {
            float[] next = new float[img.length];
            int nh = iw, nw = ih;
            for (int c = 0; c < 3; c++) {
                int base = c * ih * iw;
                for (int i = 0; i < nh; i++) {
                    for (int j = 0; j < nw; j++) next[base + i * nw + j] = img[base + j * iw + (iw - 1 - i)];
                }
            }
            img = next;
            ih = nh;
            iw = nw;
        }
        resizeInto(img, ih, iw, out, at, rounded);
    }

    /** Resize (linear, half_pixel, as ONNX Runtime's) to CUT × CUT, rounded, then normalised. */
    private static void resizeInto(float[] img, int ih, int iw, float[] out, int at, float[] rounded) {
        float sy = (float) CUT / (float) ih;
        float sx = (float) CUT / (float) iw;
        int[] x1s = new int[CUT], x2s = new int[CUT];
        float[] dx1s = new float[CUT], dx2s = new float[CUT];
        for (int x = 0; x < CUT; x++) {
            float inX = (x + 0.5f) / sx - 0.5f;
            inX = Math.max(0f, Math.min(inX, iw - 1));
            int a = Math.min((int) inX, iw - 1);
            int b = Math.min(a + 1, iw - 1);
            float d1 = Math.abs(inX - a), d2 = Math.abs(inX - b);
            if (a == b) {
                d1 = 0.5f;
                d2 = 0.5f;
            }
            x1s[x] = a;
            x2s[x] = b;
            dx1s[x] = d1;
            dx2s[x] = d2;
        }
        for (int y = 0; y < CUT; y++) {
            float inY = (y + 0.5f) / sy - 0.5f;
            inY = Math.max(0f, Math.min(inY, ih - 1));
            int y1 = Math.min((int) inY, ih - 1);
            int y2 = Math.min(y1 + 1, ih - 1);
            float dy1 = Math.abs(inY - y1), dy2 = Math.abs(inY - y2);
            if (y1 == y2) {
                dy1 = 0.5f;
                dy2 = 0.5f;
            }
            for (int c = 0; c < 3; c++) {
                int base = c * ih * iw;
                for (int x = 0; x < CUT; x++) {
                    float x11 = img[base + y1 * iw + x1s[x]];
                    float x21 = img[base + y1 * iw + x2s[x]];
                    float x12 = img[base + y2 * iw + x1s[x]];
                    float x22 = img[base + y2 * iw + x2s[x]];
                    float v = dx2s[x] * dy2 * x11 + dx1s[x] * dy2 * x21 + dx2s[x] * dy1 * x12 + dx1s[x] * dy1 * x22;
                    float r = (float) Math.rint(v);
                    int o = at + c * CUT * CUT + y * CUT + x;
                    if (rounded != null) rounded[o] = r;
                    out[o] = (r / 255f - MEAN[c]) / STD[c];
                }
            }
        }
    }

    /**
     * The whole card at `quad`, stretched to side × side (WHOLE for v2 models): 3 × side × side
     * (`nhwc` false) or side × side × 3 (true), normalised. `rounded` (may be null, NCHW) receives the
     * values before normalising. Computed in double: it's Yama's own definition, not a graph's.
     */
    static float[] whole(byte[] rgba, int offset, int w, int h, float[] quad, int side, boolean nhwc, float[] rounded) {
        double[] m = homographyD(quad);
        float[] out = new float[3 * side * side];
        int plane = side * side;
        double det = m[0] * (m[4] - m[5] * m[7]) - m[1] * (m[3] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
        boolean valid = Double.isFinite(det) && Math.abs(det) > 1e-9;
        for (double coeff : m) {
            if (!Double.isFinite(coeff)) {
                valid = false;
                break;
            }
        }
        if (!valid) {
            if (rounded != null) {
                for (int k = 0; k < 3 * plane; k++) rounded[k] = 0f;
            }
            for (int i = 0; i < side; i++) {
                for (int j = 0; j < side; j++) {
                    for (int c = 0; c < 3; c++) {
                        out[nhwc ? (i * side + j) * 3 + c : c * plane + i * side + j] = -MEAN[c] / STD[c];
                    }
                }
            }
            return out;
        }
        for (int i = 0; i < side; i++) {
            double v = (i + 0.5) / side;
            for (int j = 0; j < side; j++) {
                double u = (j + 0.5) / side;
                double z = m[6] * u + m[7] * v + 1.0;
                double px = (m[0] * u + m[1] * v + m[2]) / z;
                double py = (m[3] * u + m[4] * v + m[5]) / z;
                boolean bad = !Double.isFinite(z) || Math.abs(z) < 1e-9 || !Double.isFinite(px) || !Double.isFinite(py);
                int x0 = bad ? 0 : (int) Math.floor(px), y0 = bad ? 0 : (int) Math.floor(py);
                double fx = bad ? 0.0 : px - x0, fy = bad ? 0.0 : py - y0;
                for (int c = 0; c < 3; c++) {
                    double s = bad ? 0.0 : (1 - fx) * (1 - fy) * pixel(rgba, offset, w, h, x0, y0, c)
                        + fx * (1 - fy) * pixel(rgba, offset, w, h, x0 + 1, y0, c)
                        + (1 - fx) * fy * pixel(rgba, offset, w, h, x0, y0 + 1, c)
                        + fx * fy * pixel(rgba, offset, w, h, x0 + 1, y0 + 1, c);
                    float r = Double.isFinite(s) ? clip((float) Math.rint(s)) : 0f;
                    if (rounded != null) rounded[c * plane + i * side + j] = r;
                    float n = (r / 255f - MEAN[c]) / STD[c];
                    out[nhwc ? (i * side + j) * 3 + c : c * plane + i * side + j] = n;
                }
            }
        }
        return out;
    }

    /**
     * A made-up RGBA picture, w × h, that every runtime warms on and parity-checks against the CPU
     * with: textured all over, so no output is a degenerate all-zero one. The formula is also
     * scanner-lab/warp_fixture.py's scene (CardWarpTest checks they agree).
     */
    static byte[] pattern(int w, int h) {
        byte[] rgba = new byte[w * h * 4];
        for (int y = 0; y < h; y++) {
            for (int x = 0; x < w; x++) {
                int o = (y * w + x) * 4;
                rgba[o] = (byte) ((3 * x + 2 * y) % 256);
                rgba[o + 1] = (byte) (((long) x * y >> 4) % 256);
                rgba[o + 2] = (byte) Math.floorMod(200 - 2 * x + 3 * y, 256);
                rgba[o + 3] = (byte) 255;
            }
        }
        return rgba;
    }

    /** {@link #homography} in double, for the whole-card crop. */
    static double[] homographyD(float[] q) {
        double x0 = q[0], y0 = q[1], x1 = q[2], y1 = q[3], x2 = q[4], y2 = q[5], x3 = q[6], y3 = q[7];
        double dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
        double dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
        double den = dx1 * dy2 - dx2 * dy1;
        double g = (dx3 * dy2 - dx2 * dy3) / den;
        double h = (dx1 * dy3 - dx3 * dy1) / den;
        return new double[] { x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h };
    }
}
