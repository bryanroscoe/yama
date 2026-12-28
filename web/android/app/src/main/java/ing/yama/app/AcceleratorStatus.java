package ing.yama.app;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Where a model of the scanner's runs in the app, and why (docs/plans/scanner-hardware-accel.md):
 * the tier running now (`npu`, `gpu` or `cpu`), the engine, the phone's NPU vendor when it has a
 * known one, and every tier tried on the way, with whether it ran, a warm run's milliseconds and why
 * it didn't. The page reads it as `{ active, engine, vendor, tried: [{ tier, engine, ok, ms?, reason? }] }`
 * (nativeCamera.ts, `AcceleratorReport`). Nothing here is trusted silently: a tier is "ok" only
 * when it compiled, ran a warm-up and gave the CPU's answer (AcceleratorChain).
 *
 * Plain Java (org.json only), so JVM tests build and read it. Thread-safe: the loader writes it,
 * the main thread reads it.
 */
final class AcceleratorStatus {

    static final String NPU = "npu";
    static final String GPU = "gpu";
    static final String CPU = "cpu";

    /** A model that says where it runs. */
    interface Placed {
        AcceleratorStatus status();
    }

    /** One tier tried: whether it ran, and why not. */
    static final class Try {
        final String tier;
        final String engine;
        final boolean ok;
        /** A warm run's milliseconds, when it ran; NaN otherwise. */
        final double ms;
        final String reason;

        Try(String tier, String engine, boolean ok, double ms, String reason) {
            this.tier = tier;
            this.engine = engine;
            this.ok = ok;
            this.ms = ms;
            this.reason = reason;
        }
    }

    private String active = CPU;
    private String engine = "";
    private final String vendor;
    private final List<Try> tried = new ArrayList<>();

    AcceleratorStatus(String vendor) {
        this.vendor = vendor;
    }

    synchronized void tried(String tier, String engine, boolean ok, double ms, String reason) {
        tried.add(new Try(tier, engine, ok, ms, reason));
    }

    synchronized void active(String tier, String engine) {
        this.active = tier;
        this.engine = engine;
    }

    synchronized String active() {
        return active;
    }

    synchronized String engine() {
        return engine;
    }

    String vendor() {
        return vendor;
    }

    synchronized List<Try> tried() {
        return new ArrayList<>(tried);
    }

    synchronized JSONObject toJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("active", active);
            o.put("engine", engine);
            o.put("vendor", vendor == null ? JSONObject.NULL : vendor);
            JSONArray a = new JSONArray();
            for (Try t : tried) {
                JSONObject j = new JSONObject();
                j.put("tier", t.tier);
                j.put("engine", t.engine);
                j.put("ok", t.ok);
                if (!Double.isNaN(t.ms)) j.put("ms", Math.round(t.ms * 10) / 10.0);
                if (t.reason != null) j.put("reason", t.reason);
                a.put(j);
            }
            o.put("tried", a);
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
        return o;
    }

    /** One line for the log: "gpu (litert-gpu); tried npu: no (…), gpu: yes 4.1 ms". */
    synchronized String line() {
        StringBuilder b = new StringBuilder(active).append(" (").append(engine).append(")");
        String sep = "; tried ";
        for (Try t : tried) {
            b.append(sep).append(t.tier).append(' ').append(t.engine).append(": ").append(t.ok ? "yes" : "no");
            if (!Double.isNaN(t.ms)) b.append(String.format(Locale.ROOT, " %.1f ms", t.ms));
            if (t.reason != null) b.append(" (").append(t.reason).append(')');
            sep = ", ";
        }
        return b.toString();
    }

    /**
     * The phone's NPU vendor as LiteRT's NPU runtimes name them (`google_tensor`, `qualcomm`,
     * `mediatek`), from Build.SOC_MANUFACTURER (Android 12 on) or else its hardware and board
     * names; null for any other (or an emulator).
     */
    static String vendorOf(String socManufacturer, String hardware, String board) {
        String soc = lower(socManufacturer);
        String hw = lower(hardware) + " " + lower(board);
        if (soc.equals("google") || hw.contains("gs101") || hw.contains("gs201") || hw.contains("zuma") || hw.contains("tensor") || hw.contains("laguna")) return "google_tensor";
        if (soc.equals("qti") || soc.contains("qualcomm") || hw.contains("qcom")) return "qualcomm";
        if (soc.contains("mediatek") || hw.startsWith("mt") || hw.contains(" mt")) return "mediatek";
        return null;
    }

    private static String lower(String s) {
        return s == null ? "" : s.trim().toLowerCase(Locale.ROOT);
    }
}
