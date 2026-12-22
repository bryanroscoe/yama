package ing.yama.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.util.Arrays;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/** The NPU → GPU → CPU choice: nothing accelerated runs unless it compiled, ran and agreed with the CPU. */
public class AcceleratorChainTest {

    /** A tier whose runner answers with `out` (or throws `fail` on open, or `runFail` on its n-th run). */
    static final class Fake implements AcceleratorChain.Tier {
        final String tier;
        final String engine;
        final String failOpen;
        final float[] out;
        final int failRunAt;
        int runs;
        boolean closed;

        Fake(String tier, String engine, String failOpen, float[] out, int failRunAt) {
            this.tier = tier;
            this.engine = engine;
            this.failOpen = failOpen;
            this.out = out;
            this.failRunAt = failRunAt;
        }

        @Override
        public String tier() {
            return tier;
        }

        @Override
        public String engine() {
            return engine;
        }

        @Override
        public AcceleratorChain.Runner open() throws Exception {
            if (failOpen != null) throw new IllegalStateException(failOpen);
            return new AcceleratorChain.Runner() {
                @Override
                public float[][] run(Object[] inputs) {
                    runs++;
                    if (failRunAt > 0 && runs >= failRunAt) throw new IllegalStateException("device lost");
                    return new float[][] { out.clone() };
                }

                @Override
                public void close() {
                    closed = true;
                }
            };
        }
    }

    static final float[] WANT = { 1f, 2f, 3f, 4f };
    static final Object[] WARM = { new float[] { 0f } };

    static long tick;

    static AcceleratorChain choose(AcceleratorStatus s, List<AcceleratorChain.Tier> acc, Fake cpu, double floor) throws Exception {
        return AcceleratorChain.choose(s, acc, cpu, WARM, floor, () -> (tick += 2_000_000));
    }

    static Fake cpu() {
        return new Fake("cpu", "litert-cpu", null, WANT, 0);
    }

    @Test
    public void anNpuThatWontCompileFallsToAGpuThatAgrees() throws Exception {
        AcceleratorStatus s = new AcceleratorStatus("google_tensor");
        Fake npu = new Fake("npu", "litert-npu", "edgetpu_app_service: Error 16, this app isn't allowlisted", WANT, 0);
        Fake gpu = new Fake("gpu", "litert-gpu", null, new float[] { 1.001f, 2f, 3f, 4f }, 0);
        try (AcceleratorChain c = choose(s, Arrays.asList(npu, gpu), cpu(), AcceleratorChain.PARITY_FLOAT)) {
            assertEquals("gpu", s.active());
            assertEquals("litert-gpu", s.engine());
            List<AcceleratorStatus.Try> t = s.tried();
            assertEquals("npu", t.get(0).tier);
            assertFalse(t.get(0).ok);
            assertTrue(t.get(0).reason.contains("Error 16"));
            assertTrue(t.get(1).ok);
            assertEquals(2.0, t.get(1).ms, 1e-9);
            assertEquals("cpu", t.get(2).tier);
            assertTrue(t.get(2).ok);
            assertEquals(1.001f, c.run(WARM)[0][0], 0f);
        }
    }

    @Test
    public void aGpuGivingNaNIsNotTrusted() throws Exception {
        AcceleratorStatus s = new AcceleratorStatus(null);
        Fake gpu = new Fake("gpu", "litert-gpu", null, new float[] { 1f, Float.NaN, 3f, 4f }, 0);
        try (AcceleratorChain c = choose(s, Arrays.asList(gpu), cpu(), AcceleratorChain.PARITY_FLOAT)) {
            assertEquals("cpu", s.active());
            assertTrue(s.tried().get(0).reason.contains("NaN"));
        }
    }

    @Test
    public void aGpuThatDisagreesFallsToTheCpuAndSaysByHowMuch() throws Exception {
        AcceleratorStatus s = new AcceleratorStatus(null);
        Fake gpu = new Fake("gpu", "litert-gpu", null, new float[] { 4f, 3f, 2f, 1f }, 0);
        try (AcceleratorChain c = choose(s, Arrays.asList(gpu), cpu(), AcceleratorChain.PARITY_FLOAT)) {
            assertEquals("cpu", s.active());
            AcceleratorStatus.Try t = s.tried().get(0);
            assertFalse(t.ok);
            assertTrue(t.reason, t.reason.contains("cosine") && t.reason.contains("0.99"));
            assertEquals(WANT[0], c.run(WARM)[0][0], 0f);
        }
    }

    @Test
    public void anInt8ModelHasTheLowerFloor() throws Exception {
        // Cosine about 0.987 with WANT: under 0.99, over 0.97.
        float[] near = { 1.6f, 1.4f, 3.3f, 4f };
        double c = AcceleratorChain.cosine(WANT, near);
        assertTrue(c < 0.99 && c > 0.97);
        AcceleratorStatus floatS = new AcceleratorStatus(null);
        choose(floatS, Arrays.asList(new Fake("gpu", "litert-gpu", null, near, 0)), cpu(), AcceleratorChain.PARITY_FLOAT).close();
        assertEquals("cpu", floatS.active());
        AcceleratorStatus int8S = new AcceleratorStatus(null);
        choose(int8S, Arrays.asList(new Fake("gpu", "litert-gpu", null, near, 0)), cpu(), AcceleratorChain.PARITY_INT8).close();
        assertEquals("gpu", int8S.active());
    }

    @Test
    public void aTierThatFailsWhileRunningHandsOverToTheCpuForGood() throws Exception {
        AcceleratorStatus s = new AcceleratorStatus(null);
        // Its warm-up's two runs go; the third (the first real one) fails.
        Fake gpu = new Fake("gpu", "litert-gpu", null, WANT, 3);
        Fake ref = cpu();
        try (AcceleratorChain c = choose(s, Arrays.asList(gpu), ref, AcceleratorChain.PARITY_FLOAT)) {
            assertEquals("gpu", s.active());
            assertEquals(WANT[3], c.run(WARM)[0][3], 0f);
            assertEquals("cpu", s.active());
            assertEquals("litert-cpu", s.engine());
            AcceleratorStatus.Try last = s.tried().get(s.tried().size() - 1);
            assertEquals("gpu", last.tier);
            assertFalse(last.ok);
            assertTrue(last.reason.contains("device lost"));
            assertTrue(gpu.closed);
            int cpuRuns = ref.runs;
            c.run(WARM);
            assertEquals(cpuRuns + 1, ref.runs);
        }
    }

    @Test
    public void aTierThatGivesOnlyZerosWhileRunningHandsOverToTheCpu() throws Exception {
        AcceleratorStatus s = new AcceleratorStatus(null);
        Fake npu = new Fake("npu", "litert-npu", null, WANT.clone(), 0);
        try (AcceleratorChain c = choose(s, Arrays.asList(npu), cpu(), AcceleratorChain.PARITY_FLOAT)) {
            assertEquals("npu", s.active());
            Arrays.fill(npu.out, 0f);
            assertEquals(WANT[3], c.run(WARM)[0][3], 0f);
            assertEquals("cpu", s.active());
            assertTrue(npu.closed);
            assertEquals("gave only zeros while running", s.tried().get(s.tried().size() - 1).reason);
        }
    }

    @Test
    public void aModelTheCpuCantRunIsRefused() {
        AcceleratorStatus s = new AcceleratorStatus(null);
        try {
            choose(s, Arrays.asList(), new Fake("cpu", "litert-cpu", null, new float[] { Float.POSITIVE_INFINITY }, 0), AcceleratorChain.PARITY_FLOAT);
            fail("a CPU run giving infinity was taken");
        } catch (Exception e) {
            assertTrue(e.getMessage().contains("infinity"));
        }
    }

    @Test
    public void theStatusIsWhatThePageReads() throws Exception {
        AcceleratorStatus s = new AcceleratorStatus("qualcomm");
        choose(s, Arrays.asList(new Fake("npu", "litert-npu", "no QNN", WANT, 0)), cpu(), AcceleratorChain.PARITY_FLOAT).close();
        JSONObject j = s.toJson();
        assertEquals("cpu", j.getString("active"));
        assertEquals("litert-cpu", j.getString("engine"));
        assertEquals("qualcomm", j.getString("vendor"));
        JSONArray tried = j.getJSONArray("tried");
        assertEquals(2, tried.length());
        assertFalse(tried.getJSONObject(0).getBoolean("ok"));
        assertFalse(tried.getJSONObject(0).has("ms"));
        assertEquals("no QNN", tried.getJSONObject(0).getString("reason"));
        assertTrue(tried.getJSONObject(1).getBoolean("ok"));
        assertEquals(2.0, tried.getJSONObject(1).getDouble("ms"), 1e-9);
        assertTrue(new AcceleratorStatus(null).toJson().isNull("vendor"));
    }

    @Test
    public void vendorsAreTheNpuRuntimesNames() {
        assertEquals("google_tensor", AcceleratorStatus.vendorOf("Google", "zuma", "zuma"));
        assertEquals("google_tensor", AcceleratorStatus.vendorOf(null, "gs201", "cheetah"));
        assertEquals("qualcomm", AcceleratorStatus.vendorOf("QTI", "qcom", "sun"));
        assertEquals("mediatek", AcceleratorStatus.vendorOf("Mediatek", "mt6989", "k6989"));
        assertNull(AcceleratorStatus.vendorOf("", "ranchu", "goldfish_x86_64"));
    }

    @Test
    public void cosinesOfZeros() {
        assertEquals(1.0, AcceleratorChain.cosine(new float[3], new float[3]), 0);
        assertEquals(0.0, AcceleratorChain.cosine(new float[3], new float[] { 1, 0, 0 }), 0);
        assertNull(AcceleratorChain.disagreement(new float[][] { WANT }, new float[][] { WANT.clone() }, 0.99));
        assertTrue(AcceleratorChain.disagreement(new float[][] { WANT }, new float[][] { { 1, 2 } }, 0.99).contains("values"));
    }

    @Test
    public void anArtModelIsKnownByItsInput() {
        assertEquals(17, LiteRtEmbedder.batchOf(17 * 3 * 128 * 128, -1));
        assertEquals(1, LiteRtEmbedder.batchOf(3 * 128 * 128, -1));
        assertEquals(0, LiteRtEmbedder.batchOf(-1, 3 * 224 * 224));
        try {
            LiteRtEmbedder.batchOf(4 * 3 * 128 * 128, -1);
            fail("a batch of four was taken");
        } catch (IllegalStateException e) {
            assertTrue(e.getMessage().contains("crops"));
        }
        assertTrue(LiteRtRuntime.isTflite("art-0123456789ab.tflite"));
        assertFalse(LiteRtRuntime.isTflite("corners-0123456789ab.onnx"));
        assertTrue(LiteRtRuntime.isInt8("whole-v2-int8.tflite"));
    }

    /** A card finder's four outputs (quad, up, centre, short) on a 256 px window. */
    static float[][] finder(float scale, float shortSide) {
        float[] quad = { 10, 10, 246, 10, 246, 246, 10, 246 };
        for (int k = 0; k < quad.length; k++) quad[k] *= scale;
        return new float[][] { quad, { 0f, -1f }, { 128f, 128f }, { shortSide } };
    }

    /** A tier answering a card finder's outputs. */
    static AcceleratorChain.Tier finderTier(String tier, float[][] out) {
        return new AcceleratorChain.Tier() {
            @Override
            public String tier() {
                return tier;
            }

            @Override
            public String engine() {
                return "litert-" + tier;
            }

            @Override
            public AcceleratorChain.Runner open() {
                return new AcceleratorChain.Runner() {
                    @Override
                    public float[][] run(Object[] inputs) {
                        float[][] copy = new float[out.length][];
                        for (int k = 0; k < out.length; k++) copy[k] = out[k].clone();
                        return copy;
                    }

                    @Override
                    public void close() {}
                };
            }
        };
    }

    @Test
    public void aCardFindersGeometryIsCheckedValueByValueNotByCosine() throws Exception {
        float[][] want = finder(1f, 10f);
        // Corners scaled up, or a size of 100 where the CPU says 10: a cosine passes both.
        assertNull(AcceleratorChain.disagreement(want, finder(2f, 10f), AcceleratorChain.PARITY_FLOAT));
        assertNull(AcceleratorChain.disagreement(want, finder(1f, 100f), AcceleratorChain.PARITY_FLOAT));
        assertTrue(AcceleratorChain.disagreement(want, finder(2f, 10f), AcceleratorChain.PARITY_FLOAT, true).startsWith("output 0's value 0 is 20.0000, the CPU's 10.0000"));
        assertTrue(AcceleratorChain.disagreement(want, finder(1f, 100f), AcceleratorChain.PARITY_FLOAT, true).startsWith("output 3's value 0 is 100.0000"));
        // A GPU's rounding passes: a quarter of a pixel, a hair on the direction.
        float[][] near = finder(1f, 10.1f);
        for (int k = 0; k < near[0].length; k++) near[0][k] += 0.25f;
        near[1][0] = 0.004f;
        assertNull(AcceleratorChain.disagreement(want, near, AcceleratorChain.PARITY_FLOAT, true));
        // An INT8 model is allowed more.
        float[][] looser = finder(1f, 10.4f);
        for (int k = 0; k < looser[0].length; k++) looser[0][k] += 4f;
        assertTrue(AcceleratorChain.disagreement(want, looser, AcceleratorChain.PARITY_FLOAT, true) != null);
        assertNull(AcceleratorChain.disagreement(want, looser, AcceleratorChain.PARITY_INT8, true));
    }

    @Test
    public void aGpuCardFinderOffByAScaleIsRefused() throws Exception {
        AcceleratorStatus s = new AcceleratorStatus(null);
        try (AcceleratorChain c = AcceleratorChain.choose(s, Arrays.asList(finderTier("gpu", finder(2f, 10f))), finderTier("cpu", finder(1f, 10f)), WARM, AcceleratorChain.PARITY_FLOAT, true, () -> (tick += 2_000_000))) {
            assertEquals(AcceleratorStatus.CPU, s.active());
            assertTrue(s.tried().get(0).reason.startsWith("output 0's value 0 is 20.0000"));
        }
        AcceleratorStatus agrees = new AcceleratorStatus(null);
        try (AcceleratorChain c = AcceleratorChain.choose(agrees, Arrays.asList(finderTier("gpu", finder(1f, 10f))), finderTier("cpu", finder(1f, 10f)), WARM, AcceleratorChain.PARITY_FLOAT, true, () -> (tick += 2_000_000))) {
            assertEquals(AcceleratorStatus.GPU, agrees.active());
        }
    }

    @Test
    public void aTierSlowerThanTheCpuIsRefusedInFavorOfAFasterTierOrCpu() throws Exception {
        final long[] stamps = {
            0L, 10_000_000L, // CPU: 10 ms
            20_000_000L, 45_000_000L, // NPU: 25 ms (slower -> rejected)
            50_000_000L, 54_000_000L, // GPU: 4 ms (faster -> kept)
        };
        final int[] si = { 0 };
        AcceleratorChain.Clock exact = () -> stamps[si[0]++];
        Fake npu = new Fake("npu", "litert-npu", null, WANT, 0);
        Fake gpu = new Fake("gpu", "litert-gpu", null, WANT, 0);
        AcceleratorStatus pickedGpu = new AcceleratorStatus("qualcomm");
        try (AcceleratorChain c = AcceleratorChain.choose(pickedGpu, Arrays.asList(npu, gpu), cpu(), WARM, AcceleratorChain.PARITY_FLOAT, false, exact)) {
            assertEquals(AcceleratorStatus.GPU, pickedGpu.active());
            assertTrue(npu.closed);
            assertFalse(pickedGpu.tried().get(0).ok);
            assertTrue(pickedGpu.tried().get(0).reason.contains("slower than the CPU (25.0 ms vs 10.0 ms)"));
            assertTrue(pickedGpu.tried().get(1).ok);
        }

        // If GPU is also slower than CPU, CPU wins.
        final long[] slowBoth = {
            0L, 10_000_000L, // CPU: 10 ms
            20_000_000L, 45_000_000L, // GPU: 25 ms (slower -> rejected)
        };
        final int[] bi = { 0 };
        Fake slowGpu = new Fake("gpu", "litert-gpu", null, WANT, 0);
        AcceleratorStatus fellCpu = new AcceleratorStatus(null);
        try (AcceleratorChain c = AcceleratorChain.choose(fellCpu, Arrays.asList(slowGpu), cpu(), WARM, AcceleratorChain.PARITY_FLOAT, false, () -> slowBoth[bi[0]++])) {
            assertEquals(AcceleratorStatus.CPU, fellCpu.active());
            assertTrue(slowGpu.closed);
            assertFalse(fellCpu.tried().get(0).ok);
            assertTrue(fellCpu.tried().get(0).reason.contains("slower than the CPU (25.0 ms vs 10.0 ms)"));
        }
    }
}
