package ing.yama.app;

import java.util.List;
import java.util.Locale;

/**
 * The scanner's model tiers in order, NPU, then GPU, then CPU, and the choice between them
 * (docs/plans/scanner-hardware-accel.md). No tier is trusted because it compiled: each accelerated
 * one runs a warm-up on the same input as the CPU, and runs only when every output is a number and
 * within the parity floor of the CPU's (cosine 0.99 for a float model, 0.97 for an INT8 one). One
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
                String why = disagreement(want, got, floor);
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
     * Run on the tier chosen. An accelerated tier that throws or gives anything but numbers is let go
     * for good: this run, and every one after, runs on the CPU, and the status says why.
     */
    float[][] run(Object[] inputs) throws Exception {
        Runner a = accelerated;
        if (a != null) {
            String why;
            try {
                float[][] out = a.run(inputs);
                why = notNumbers(out);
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
        if (got == null || got.length != want.length) return "gave " + (got == null ? 0 : got.length) + " outputs, not " + want.length;
        String bad = notNumbers(got);
        if (bad != null) return "gave " + bad;
        for (int i = 0; i < want.length; i++) {
            if (got[i].length != want[i].length) return "output " + i + " has " + got[i].length + " values, not " + want[i].length;
            double c = cosine(want[i], got[i]);
            if (!(c >= floor)) return String.format(Locale.ROOT, "output %d's cosine with the CPU's is %.4f, under %.2f", i, c, floor);
        }
        return null;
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
