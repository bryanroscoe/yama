package ing.yama.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/**
 * CardWarp against the shipped art graph's own warp and cuts (front.onnx), and against the whole-card
 * crop's definition, on the scenes scanner-lab/warp_fixture.py made (warp-parity.json).
 */
public class CardWarpTest {

    /** The fixture's scene formula (warp_fixture.py, `scene`). */
    static byte[] scene(int w, int h) {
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

    static JSONObject fixture() throws Exception {
        try (InputStream in = CardWarpTest.class.getResourceAsStream("/warp-parity.json"); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0;) out.write(buf, 0, n);
            return new JSONObject(new String(out.toByteArray(), StandardCharsets.UTF_8));
        }
    }

    static float[] quadOf(JSONArray q) throws Exception {
        float[] out = new float[8];
        for (int i = 0; i < 4; i++) {
            out[i * 2] = (float) q.getJSONArray(i).getDouble(0);
            out[i * 2 + 1] = (float) q.getJSONArray(i).getDouble(1);
        }
        return out;
    }

    @Test
    public void theSeventeenCutsAreFrontOnnxs() throws Exception {
        JSONArray scenes = fixture().getJSONArray("scenes");
        int per = 3 * CardWarp.CUT * CardWarp.CUT;
        int checked = 0, exact = 0;
        for (int s = 0; s < scenes.length(); s++) {
            JSONObject sc = scenes.getJSONObject(s);
            int w = sc.getInt("width"), h = sc.getInt("height");
            float[] rounded = new float[CardWarp.CUTS * per];
            float[] normal = CardWarp.cuts(scene(w, h), 0, w, h, quadOf(sc.getJSONArray("quad")), rounded);
            JSONArray cuts = sc.getJSONArray("cuts");
            assertEquals(CardWarp.CUTS, cuts.length());
            for (int k = 0; k < cuts.length(); k++) {
                JSONObject cut = cuts.getJSONObject(k);
                double sum = 0;
                for (int i = 0; i < per; i++) sum += rounded[k * per + i];
                // The cut as a whole: its mean within a twentieth of a level (a pixel or two rounded the other way).
                assertEquals("scene " + s + " cut " + k + " mean", cut.getDouble("mean"), sum / per, 0.05);
                JSONArray samples = cut.getJSONArray("samples");
                for (int n = 0; n < samples.length(); n++) {
                    JSONArray p = samples.getJSONArray(n);
                    float got = rounded[k * per + p.getInt(0) * CardWarp.CUT * CardWarp.CUT + p.getInt(1) * CardWarp.CUT + p.getInt(2)];
                    int want = p.getInt(3);
                    // Float sums in another order can land a value on the other side of a half.
                    assertTrue("scene " + s + " cut " + k + " at " + p + ": " + got, Math.abs(got - want) <= 1);
                    checked++;
                    if (got == want) exact++;
                }
                JSONArray norm = cut.getJSONArray("normalised");
                for (int n = 0; n < norm.length(); n++) {
                    JSONArray p = norm.getJSONArray(n);
                    float got = normal[k * per + p.getInt(0) * CardWarp.CUT * CardWarp.CUT + p.getInt(1) * CardWarp.CUT + p.getInt(2)];
                    assertEquals(p.getDouble(3), got, 1.0 / 255 / 0.224 + 1e-5);
                }
            }
        }
        assertTrue("exact " + exact + " of " + checked, exact >= checked * 0.98);
    }

    @Test
    public void theWholeCardCropIsItsDefinition() throws Exception {
        JSONArray scenes = fixture().getJSONArray("scenes");
        for (int s = 0; s < scenes.length(); s++) {
            JSONObject sc = scenes.getJSONObject(s);
            int w = sc.getInt("width"), h = sc.getInt("height");
            JSONObject whole = sc.getJSONObject("whole");
            int side = whole.getInt("side");
            assertEquals(CardWarp.WHOLE, side);
            float[] rounded = new float[3 * side * side];
            float[] nchw = CardWarp.whole(scene(w, h), 0, w, h, quadOf(sc.getJSONArray("quad")), side, false, rounded);
            float[] nhwc = CardWarp.whole(scene(w, h), 0, w, h, quadOf(sc.getJSONArray("quad")), side, true, null);
            double sum = 0;
            for (float v : rounded) sum += v;
            assertEquals(whole.getDouble("mean"), sum / rounded.length, 0.01);
            JSONArray samples = whole.getJSONArray("samples");
            for (int n = 0; n < samples.length(); n++) {
                JSONArray p = samples.getJSONArray(n);
                int c = p.getInt(0), i = p.getInt(1), j = p.getInt(2);
                assertEquals("scene " + s + " at " + p, p.getInt(3), rounded[c * side * side + i * side + j], 0.0);
                assertEquals(nchw[c * side * side + i * side + j], nhwc[(i * side + j) * 3 + c], 0.0);
            }
        }
    }

    @Test
    public void theWarmUpPatternIsTheFixturesScene() {
        assertTrue(java.util.Arrays.equals(scene(53, 41), CardWarp.pattern(53, 41)));
    }

    @Test
    public void aFewCutsAreThoseCutsOfTheWhole() throws Exception {
        JSONObject sc = fixture().getJSONArray("scenes").getJSONObject(0);
        int w = sc.getInt("width"), h = sc.getInt("height");
        byte[] rgba = scene(w, h);
        float[] q = quadOf(sc.getJSONArray("quad"));
        float[] all = CardWarp.cuts(rgba, 0, w, h, q, null);
        float[] some = CardWarp.cutsOf(rgba, 0, w, h, q, new int[] { 3, 0 });
        int per = 3 * CardWarp.CUT * CardWarp.CUT;
        for (int i = 0; i < per; i++) {
            assertEquals(all[3 * per + i], some[i], 0.0);
            assertEquals(all[i], some[per + i], 0.0);
        }
    }

    @Test
    public void aFrameAfterAnOffsetReadsTheSame() throws Exception {
        JSONObject sc = fixture().getJSONArray("scenes").getJSONObject(1);
        int w = sc.getInt("width"), h = sc.getInt("height");
        byte[] rgba = scene(w, h);
        byte[] padded = new byte[rgba.length + 12];
        System.arraycopy(rgba, 0, padded, 12, rgba.length);
        float[] q = quadOf(sc.getJSONArray("quad"));
        float[] a = CardWarp.whole(rgba, 0, w, h, q, 64, false, null);
        float[] b = CardWarp.whole(padded, 12, w, h, q, 64, false, null);
        for (int i = 0; i < a.length; i++) assertEquals(a[i], b[i], 0.0);
    }

    @Test
    public void aDegenerateQuadStaysFinite() {
        byte[] rgba = new byte[16 * 16 * 4];
        java.util.Arrays.fill(rgba, (byte) 255);
        float[] rounded = new float[3 * 8 * 8];
        float[] black = { -0.485f / 0.229f, -0.456f / 0.224f, -0.406f / 0.225f };
        float[][] badQuads = {
            { 4f, 4f, 4f, 4f, 4f, 4f, 4f, 4f },
            { 1f, 1f, 1f, 1f, 3f, 3f, 1f, 3f },
        };
        for (float[] bad : badQuads) {
            java.util.Arrays.fill(rounded, 255f);
            float[] nhwc = CardWarp.whole(rgba, 0, 16, 16, bad, 8, true, rounded);
            float[] nchw = CardWarp.whole(rgba, 0, 16, 16, bad, 8, false, null);
            for (int idx = 0; idx < 64; idx++) {
                for (int c = 0; c < 3; c++) {
                    assertEquals(black[c], nhwc[idx * 3 + c], 1e-6f);
                    assertEquals(black[c], nchw[c * 64 + idx], 1e-6f);
                    assertEquals(0f, rounded[c * 64 + idx], 0f);
                }
            }
        }
    }
}
