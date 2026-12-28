package ing.yama.app;

import com.google.ai.edge.litert.Accelerator;
import com.google.ai.edge.litert.CompiledModel;
import com.google.ai.edge.litert.Environment;
import com.google.ai.edge.litert.TensorBuffer;
import java.io.File;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * A `.tflite` model of the scanner's run by LiteRT (Google AI Edge, the successor of TensorFlow Lite),
 * on the best tier this phone has: its NPU (Google Tensor, Qualcomm or MediaTek, through LiteRT's
 * NPU runtimes), else its GPU (LiteRT's ML Drift OpenCL/OpenGL accelerator), else the CPU (XNNPACK)
 * (docs/plans/scanner-hardware-accel.md). The choice is AcceleratorChain's: every accelerated tier is
 * compiled with LiteRT's own fallback to the CPU turned off, so a tier that can't take the whole graph
 * fails instead of quietly running on the CPU, then warmed and checked against the CPU's answer.
 *
 * The models are named by their tensors, not their order (docs/plans/scanner-hardware-accel.md,
 * "What a .tflite model must look like"): a card finder takes `window` (float32 [1, size, size, 4],
 * RGBA 0..255) and gives `quad` (8), `up` (2), `centre` (2) and `short` (1); an art model takes
 * `crops` (float32 [n, 3, 128, 128], CardWarp's cuts, n 1 or 17) or `card` (float32 [1, 3, 224, 224],
 * CardWarp's whole card) and gives `embeddings`.
 *
 * LiteRT ships in the APK for arm64-v8a (and x86_64, the emulator's CPU) only, as ONNX Runtime does;
 * its GPU and NPU libraries for arm64-v8a only. Elsewhere {@link #unavailable} says why.
 */
final class LiteRtRuntime {

    private LiteRtRuntime() {}

    static final String ENGINE_NPU = "litert-npu";
    static final String ENGINE_GPU = "litert-gpu";
    static final String ENGINE_CPU = "litert-cpu";
    /** The ONNX path's engine, for the same status (OrtDetector, OrtEmbedder). */
    static final String ENGINE_ORT = "onnxruntime-cpu";
    /** The CPU tier's threads, as ONNX Runtime's (OrtDetector.THREADS). */
    static final int THREADS = OrtDetector.THREADS;
    /** No signature named: the model's default one. */
    private static final String SIGNATURE = "";

    private static volatile String unavailable;
    private static volatile boolean checked;
    private static volatile Set<Accelerator> available;

    /** Runs that should have ended by now and haven't, and the tier each is inside. */
    private static final Map<Object, String> STUCK = new ConcurrentHashMap<>();

    /**
     * `run`, on `tier`, hasn't answered in far longer than one takes (NativeFinder). Until it ends
     * ({@link #ended}) no load turns to that GPU or NPU: a driver that hangs in one call may hang in
     * the next, and models are loaded on one thread. A run that never ends rules its tier out until
     * the app restarts. The CPU is never ruled out: nothing else could run the model.
     */
    static void stuck(Object run, String tier) {
        if (!AcceleratorStatus.CPU.equals(tier)) STUCK.put(run, tier);
    }

    static void ended(Object run) {
        STUCK.remove(run);
    }

    /** Why `tier` is passed over: a run is stuck in it, or else `otherwise` (null: try it). */
    static String skip(String tier, String otherwise) {
        return STUCK.containsValue(tier) ? "an earlier run on it never answered" : otherwise;
    }

    /** Why LiteRT can't run here (null when it can): its library isn't in the APK for this processor, or didn't load. Checked once. */
    static String unavailable(String nativeLibDir) {
        if (checked) return unavailable;
        synchronized (LiteRtRuntime.class) {
            if (checked) return unavailable;
            try (Environment env = environment(nativeLibDir)) {
                available = env.getAvailableAccelerators();
                unavailable = null;
            } catch (Throwable e) {
                unavailable = "LiteRT isn't in the app for this phone's processor (" + abi() + "): " + AcceleratorChain.reasonOf(e);
            }
            checked = true;
            return unavailable;
        }
    }

    /** The accelerators LiteRT registered on this phone (after {@link #unavailable}): `cpu`, `gpu`, `npu`. */
    static List<String> accelerators(String nativeLibDir) {
        List<String> out = new ArrayList<>();
        if (unavailable(nativeLibDir) != null || available == null) return out;
        if (available.contains(Accelerator.NPU)) out.add(AcceleratorStatus.NPU);
        if (available.contains(Accelerator.GPU)) out.add(AcceleratorStatus.GPU);
        if (available.contains(Accelerator.CPU)) out.add(AcceleratorStatus.CPU);
        return out;
    }

    static String vendor() {
        String soc = android.os.Build.VERSION.SDK_INT >= 31 ? android.os.Build.SOC_MANUFACTURER : null;
        return AcceleratorStatus.vendorOf(soc, android.os.Build.HARDWARE, android.os.Build.BOARD);
    }

    private static String abi() {
        String[] abis = android.os.Build.SUPPORTED_ABIS;
        return abis != null && abis.length > 0 ? abis[0] : "unknown";
    }

    /**
     * LiteRT's environment, told where the APK's own NPU dispatch and compiler-plugin libraries are
     * (the app's native library folder: the NPU runtime AARs put them there), so it never fetches one
     * from Google Play: the app is sideloaded.
     */
    private static Environment environment(String nativeLibDir) throws Exception {
        Map<Environment.Option, String> o = new EnumMap<>(Environment.Option.class);
        if (nativeLibDir != null) {
            o.put(Environment.Option.DispatchLibraryDir, nativeLibDir);
            o.put(Environment.Option.CompilerPluginLibraryDir, nativeLibDir);
        }
        return Environment.create(o);
    }

    /** A model compiled for one tier, with its tensors by name. */
    private static final class Compiled implements AcceleratorChain.Runner {
        private final CompiledModel model;
        private final Environment env;
        private final String[] in;
        private final String[] out;
        private final Map<String, TensorBuffer> ins = new HashMap<>();
        private final Map<String, TensorBuffer> outs = new HashMap<>();

        Compiled(CompiledModel model, Environment env, String[] in, String[] out) throws Exception {
            this.model = model;
            this.env = env;
            this.in = in;
            this.out = out;
            try {
                for (String n : in) ins.put(n, model.createInputBuffer(n, SIGNATURE));
                for (String n : out) outs.put(n, model.createOutputBuffer(n, SIGNATURE));
            } catch (Exception | Error e) {
                close();
                throw e;
            }
        }

        @Override
        public synchronized float[][] run(Object[] inputs) throws Exception {
            for (int i = 0; i < in.length; i++) {
                Object v = inputs[i];
                if (v instanceof float[]) ins.get(in[i]).writeFloat((float[]) v);
                else if (v instanceof byte[]) ins.get(in[i]).writeInt8((byte[]) v);
                else throw new IllegalArgumentException("Input " + in[i] + " isn't floats or bytes");
            }
            model.run(ins, outs, SIGNATURE);
            float[][] got = new float[out.length][];
            for (int i = 0; i < out.length; i++) got[i] = outs.get(out[i]).readFloat();
            return got;
        }

        @Override
        public synchronized void close() {
            for (TensorBuffer b : ins.values()) b.close();
            for (TensorBuffer b : outs.values()) b.close();
            ins.clear();
            outs.clear();
            model.close();
            // The environment lives as long as the model: LiteRT keeps a reference to it.
            env.close();
        }
    }

    /**
     * One tier of the chain: compiles `file` for `accelerator` alone (no quiet fallback to the CPU),
     * unless `skip` says why not, or a run is stuck in it by the time its turn comes.
     */
    static AcceleratorChain.Tier tier(String tier, String engine, Accelerator accelerator, File file, String nativeLibDir, String[] in, String[] out, String skip) {
        return new AcceleratorChain.Tier() {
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
                String why = skip(tier, skip);
                if (why != null) throw new IllegalStateException(why);
                CompiledModel.Options options = new CompiledModel.Options(accelerator);
                if (accelerator == Accelerator.CPU) options.setCpuOptions(new CompiledModel.CpuOptions(THREADS, null, null));
                else options.disableAutoFallbackToCpu();
                Environment env = environment(nativeLibDir);
                CompiledModel m;
                try {
                    m = CompiledModel.Companion.create(file.getAbsolutePath(), options, env);
                } catch (Exception | Error e) {
                    env.close();
                    throw e;
                }
                return new Compiled(m, env, in, out);
            }
        };
    }

    /**
     * Compile `file` on this phone's best tier that agrees with the CPU on `warm` (inputs in `in`'s
     * order), NPU then GPU then CPU, and report every tier tried. `int8`: the model is quantised to
     * INT8, so its parity floor is 0.97 rather than 0.99. `geometry`: a card finder's outputs,
     * checked value by value (AcceleratorChain.GEOMETRY_ABS). Throws when even the CPU can't run it.
     */
    static AcceleratorChain load(File file, String nativeLibDir, String[] in, String[] out, Object[] warm, boolean int8, boolean geometry) throws Exception {
        String why = unavailable(nativeLibDir);
        if (why != null) throw new IllegalStateException(why);
        String vendor = vendor();
        AcceleratorStatus status = new AcceleratorStatus(vendor);
        Set<Accelerator> have = available;
        String npuSkip = vendor == null
            ? "this phone's chip has no NPU LiteRT knows (Google Tensor, Qualcomm or MediaTek)"
            : have == null || !have.contains(Accelerator.NPU)
                ? "LiteRT found no NPU runtime for " + vendor + " (its dispatch library didn't load, or the phone's NPU service refused this app)"
                : null;
        String gpuSkip = have == null || !have.contains(Accelerator.GPU) ? "LiteRT found no GPU accelerator (no OpenCL or OpenGL ES 3.1 it can use)" : null;
        List<AcceleratorChain.Tier> tiers = new ArrayList<>();
        tiers.add(tier(AcceleratorStatus.NPU, ENGINE_NPU, Accelerator.NPU, file, nativeLibDir, in, out, npuSkip));
        tiers.add(tier(AcceleratorStatus.GPU, ENGINE_GPU, Accelerator.GPU, file, nativeLibDir, in, out, gpuSkip));
        AcceleratorChain.Tier cpu = tier(AcceleratorStatus.CPU, ENGINE_CPU, Accelerator.CPU, file, nativeLibDir, in, out, null);
        AcceleratorChain chain = AcceleratorChain.choose(status, tiers, cpu, warm, int8 ? AcceleratorChain.PARITY_INT8 : AcceleratorChain.PARITY_FLOAT, geometry, System::nanoTime);
        android.util.Log.i("YamaAccel", file.getName() + ": " + status.line());
        return chain;
    }

    /**
     * How many values each input in `names` takes, by its buffer's size (float32), or -1 where the
     * model has no such input: compiles once on the CPU so checking several names pays one open.
     */
    static int[] inputFloats(File file, String nativeLibDir, String... names) {
        int[] out = new int[names.length];
        java.util.Arrays.fill(out, -1);
        try (Environment env = environment(nativeLibDir); CompiledModel m = CompiledModel.Companion.create(file.getAbsolutePath(), CompiledModel.Options.Companion.getCPU(), env)) {
            for (int i = 0; i < names.length; i++) {
                try {
                    out[i] = m.getInputBufferRequirements(names[i], SIGNATURE).getBufferSize() / 4;
                } catch (Exception | Error ignored) {
                    // Absent input stays -1.
                }
            }
        } catch (Exception | Error ignored) {
            // Unopenable model leaves all -1.
        }
        return out;
    }

    /** Single-input convenience overload of {@link #inputFloats(File, String, String...)}. */
    static int inputFloats(File file, String nativeLibDir, String name) {
        return inputFloats(file, nativeLibDir, new String[] { name })[0];
    }

    /** True when `key` names a LiteRT model rather than an ONNX one. */
    static boolean isTflite(String key) {
        return key != null && key.toLowerCase(java.util.Locale.ROOT).endsWith(".tflite");
    }

    /** True when a model's file name says it's quantised to INT8 (`-int8.tflite`). */
    static boolean isInt8(String key) {
        return key != null && key.toLowerCase(java.util.Locale.ROOT).contains("int8");
    }

    /** The status of a model run by ONNX Runtime on the CPU: what an `.onnx` file always is here. */
    static AcceleratorStatus onnxStatus(double warmMs) {
        AcceleratorStatus s = new AcceleratorStatus(vendor());
        String why = "an .onnx model runs on ONNX Runtime's CPU; the GPU and NPU need a .tflite model";
        s.tried(AcceleratorStatus.NPU, ENGINE_NPU, false, Double.NaN, why);
        s.tried(AcceleratorStatus.GPU, ENGINE_GPU, false, Double.NaN, why);
        s.tried(AcceleratorStatus.CPU, ENGINE_ORT, true, warmMs, null);
        s.active(AcceleratorStatus.CPU, ENGINE_ORT);
        return s;
    }
}
