package ing.yama.app;

import java.util.List;
import java.util.Locale;

/**
 * The scanner's model tiers in order, NPU, then GPU, then CPU, and the choice between them
 * (docs/plans/scanner-hardware-accel.md). No tier is trusted because it compiled: each accelerated
 * one runs a warm-up on the same input as the CPU, and runs only when every output is a number and
 * agrees with the CPU's: an embedding within the parity floor (cosine 0.99 for a float model, 0.97
 * for an INT8 one), and a card finder's geometry (its corners, direction, centre and size) value by
 * value within {@link #GEOMETRY_ABS} plus a share of that output's scale, which a cosine can't
 * judge (corners scaled up, or a size of 100 for 10, point the same way). One
 * that fails to compile, to run, or to agree falls through to the next, and the reason is kept in
 * the {@link AcceleratorStatus}. A tier that fails later, while running, hands that run and every
 * later one to the CPU, and says so.
 *
 * Plain Java: the runtimes (LiteRtRuntime) supply the tiers, so JVM tests drive it with fakes.
 */
final class AcceleratorChain implements AutoCloseable {

    /** Cosine floors against the CPU's answer: a float (FP32 or FP16) model, and an INT8 one. */
    static final double PARITY_FLOAT = 0.99;
    static final double PARITY_INT8 = 0.97;

    /**
     * A geometry output's tolerance: this, plus a share of the output's largest CPU value
     * ({@link #GEOMETRY_REL} for a float model, {@link #GEOMETRY_REL_INT8} for an INT8 one). The
     * web view's accel.ts uses the same.
     */
    static final double GEOMETRY_ABS = 0.05;
    static final double GEOMETRY_REL = 0.02;
    static final double GEOMETRY_REL_INT8 = 0.05;

    /** A model compiled for one tier: runs inputs to outputs (each a float array, the model's order). */
    interface Runner extends AutoCloseable {
        float[][] run(Object[] inputs) throws Exception;

        @Override
        void close();
    }

    /** One tier the runtime can try: compiles the model for it, or throws why it can't. */
    interface Tier {
        String tier();

        String engine();

        Runner open() throws Exception;
    }

    interface Clock {
        long nanos();
    }

    private final AcceleratorStatus status;
    private final Runner cpu;
    private volatile Runner accelerated;

    private AcceleratorChain(AcceleratorStatus status, Runner cpu, Runner accelerated) {
        this.status = status;
        this.cpu = cpu;
        this.accelerated = accelerated;
    }

    AcceleratorStatus status() {
        return status;
    }

    /**
     * Try `accelerated` in order (NPU first), against `cpu`, the reference that must work: compile
     * each, run `warm` twice (the second run is timed), and keep the first that agrees. Throws only
     * when the CPU itself can't run the model.
     */
    static AcceleratorChain choose(AcceleratorStatus status, List<Tier> accelerated, Tier cpu, Object[] warm, double floor, Clock clock) throws Exception {
        return choose(status, accelerated, cpu, warm, floor, false, clock);
    }

    /** As above; `geometry`: the outputs are a card finder's, checked value by value rather than by cosine. */
    static AcceleratorChain choose(AcceleratorStatus status, List<Tier> accelerated, Tier cpu, Object[] warm, double floor, boolean geometry, Clock clock) throws Exception {
        Runner ref = cpu.open();
        float[][] want;
        double cpuMs;
        try {
            ref.run(warm);
            long t0 = clock.nanos();
            want = ref.run(warm);
            cpuMs = (clock.nanos() - t0) / 1e6;
            String bad = notNumbers(want);
            if (bad != null) throw new IllegalStateException("The model's CPU run gave " + bad);
        } catch (Exception | Error e) {
            ref.close();
            throw e;
        }
        for (Tier t : accelerated) {
            Runner r;
            try {
                r = t.open();
            } catch (Exception | Error e) {
                status.tried(t.tier(), t.engine(), false, Double.NaN, reasonOf(e));
                continue;
            }
            try {
                r.run(warm);
                long t0 = clock.nanos();
                float[][] got = r.run(warm);
                double ms = (clock.nanos() - t0) / 1e6;
                String why = disagreement(want, got, floor, geometry);
                if (why == null && cpuMs >= 1.0 && ms > cpuMs) {
                    why = String.format(Locale.ROOT, "slower than the CPU (%.1f ms vs %.1f ms)", ms, cpuMs);
                }
                if (why != null) {
                    r.close();
                    status.tried(t.tier(), t.engine(), false, ms, why);
                    continue;
                }
                status.tried(t.tier(), t.engine(), true, ms, null);
                status.tried(AcceleratorStatus.CPU, cpu.engine(), true, cpuMs, "kept as the reference and fallback");
                status.active(t.tier(), t.engine());
                return new AcceleratorChain(status, ref, r);
            } catch (Exception | Error e) {
                r.close();
                status.tried(t.tier(), t.engine(), false, Double.NaN, "failed its warm-up: " + reasonOf(e));
            }
        }
        status.tried(AcceleratorStatus.CPU, cpu.engine(), true, cpuMs, null);
        status.active(AcceleratorStatus.CPU, cpu.engine());
        return new AcceleratorChain(status, ref, null);
    }

    /**
     * Run on the tier chosen. An accelerated tier that throws, gives anything but numbers, or gives
     * only zeros (it did no work: no model here ever answers so) is let go for good: this run, and every one after, runs on the CPU, and the status says why.
     */
    float[][] run(Object[] inputs) throws Exception {
        Runner a = accelerated;
        if (a != null) {
            String why;
            try {
                float[][] out = a.run(inputs);
                why = onlyZeros(out) ? "only zeros" : notNumbers(out);
                if (why == null) return out;
                why = "gave " + why + " while running";
            } catch (Exception | Error e) {
                why = "failed while running: " + reasonOf(e);
            }
            demote(a, why);
        }
        return cpu.run(inputs);
    }

    private synchronized void demote(Runner a, String why) {
        if (accelerated != a) return;
        accelerated = null;
        status.tried(status.active(), status.engine(), false, Double.NaN, why);
        status.active(AcceleratorStatus.CPU, cpuEngine());
        a.close();
    }

    private String cpuEngine() {
        for (AcceleratorStatus.Try t : status.tried()) if (AcceleratorStatus.CPU.equals(t.tier) && t.ok) return t.engine;
        return "cpu";
    }

    @Override
    public void close() {
        Runner a = accelerated;
        accelerated = null;
        if (a != null) a.close();
        cpu.close();
    }

    /** Why `got` isn't `want` within `floor` (null when it is): shapes, numbers, then each output's cosine. */
    static String disagreement(float[][] want, float[][] got, double floor) {
        return disagreement(want, got, floor, false);
    }

    /**
     * As above, and with `geometry` each output's values each within the geometry tolerance of the
     * CPU's, in place of the cosine.
     */
    static String disagreement(float[][] want, float[][] got, double floor, boolean geometry) {
        if (got == null || got.length != want.length) return "gave " + (got == null ? 0 : got.length) + " outputs, not " + want.length;
        String bad = notNumbers(got);
        if (bad != null) return "gave " + bad;
        for (int i = 0; i < want.length; i++) {
            if (got[i].length != want[i].length) return "output " + i + " has " + got[i].length + " values, not " + want[i].length;
            if (geometry) {
                String off = geometryOff(i, want[i], got[i], floor);
                if (off != null) return off;
                continue;
            }
            double c = cosine(want[i], got[i]);
            if (!(c >= floor)) return String.format(Locale.ROOT, "output %d's cosine with the CPU's is %.4f, under %.2f", i, c, floor);
        }
        return null;
    }

    /** Why geometry output `i` is off the CPU's by more than its tolerance, or null. */
    static String geometryOff(int i, float[] want, float[] got, double floor) {
        double scale = 0;
        for (float v : want) scale = Math.max(scale, Math.abs(v));
        double tol = GEOMETRY_ABS + (floor >= PARITY_FLOAT ? GEOMETRY_REL : GEOMETRY_REL_INT8) * scale;
        for (int j = 0; j < want.length; j++) {
            double d = Math.abs((double) got[j] - want[j]);
            if (!(d <= tol)) return String.format(Locale.ROOT, "output %d's value %d is %.4f, the CPU's %.4f: more than %.4f apart", i, j, got[j], want[j], tol);
        }
        return null;
    }

    /** Whether every value of every output is 0. The web view's accel.ts checks the same. */
    static boolean onlyZeros(float[][] outs) {
        for (float[] o : outs) for (float v : o) if (v != 0) return false;
        return outs.length > 0;
    }

    /** "NaN" or "infinity" when an output has one, else null. */
    static String notNumbers(float[][] outs) {
        for (float[] o : outs) {
            for (float v : o) {
                if (Float.isNaN(v)) return "NaN";
                if (Float.isInfinite(v)) return "infinity";
            }
        }
        return null;
    }

    /** The cosine of two vectors; two all-zero vectors agree (1), one all-zero against another doesn't (0). */
    static double cosine(float[] a, float[] b) {
        double dot = 0, na = 0, nb = 0;
        for (int i = 0; i < a.length; i++) {
            dot += (double) a[i] * b[i];
            na += (double) a[i] * a[i];
            nb += (double) b[i] * b[i];
        }
        if (na == 0 && nb == 0) return 1;
        if (na == 0 || nb == 0) return 0;
        return dot / Math.sqrt(na * nb);
    }

    /** An exception's own message, or its kind: what the status and the log say. */
    static String reasonOf(Throwable e) {
        String m = e.getMessage();
        String kind = e.getClass().getSimpleName();
        if (m == null || m.trim().isEmpty()) return kind;
        m = m.trim().replaceAll("\\s+", " ");
        return m.length() > 300 ? m.substring(0, 300) + "…" : m;
    }
}
