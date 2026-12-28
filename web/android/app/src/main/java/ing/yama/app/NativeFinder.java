package ing.yama.app;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;

/**
 * The app's own card finder on the camera's frames (docs/plans/scanner-match-cardvision.md, stage
 * 3): while it runs, a thread of its own takes every frame the camera analyses, scales it to the
 * frame the web scanner reads (its short side `shortSide`, as ScannerFrames.toRgba always made
 * it), finds the card on it ({@link CardFinder}, the web recognizer's window logic, with ONNX
 * Runtime running the graph) and keeps the result: the frame's pixels and the card's corners. The
 * web scanner is then handed those (ScannerCameraPlugin, `frame`) and matches the art at the
 * corners it is given, so the card is found once, here, and the outline is drawn from every frame.
 *
 * Any failure to load or run the model stops it for good (until the scanner loads it again): the
 * web scanner is told (`failed`) and finds the card itself, as before. So does a run that never
 * answers ({@link #watch}): the GPU or NPU driver has hung, and can't be stopped or waited for.
 */
final class NativeFinder {

    /** What a frame reply says of the finder (ScannerCameraPlugin's header, nativeCamera.ts). */
    static final int STATE_OFF = 0;
    static final int STATE_CARD = 1;
    static final int STATE_NONE = 2;
    static final int STATE_FAILED = 3;

    /** One frame the finder looked at. */
    static final class Snapshot {
        int state;
        long seq;
        int width;
        int height;
        int fullWidth;
        int fullHeight;
        /** The card's corners in the frame's pixels (x0, y0, …), when one is in view. */
        double[] quad;
        double vote;
        /** The find's milliseconds, and how many detector runs it took. */
        double ms;
        int passes;
        /** Scaling the camera's frame to the finder's (as `convertMs` is for the web view's frames). */
        double convertMs;
        /** When the camera delivered it (System.nanoTime). */
        long takenAt;
        /** The sensor's timestamp of the frame, to find what the camera said of it (LineFocus.Captures), or 0. */
        long timestamp;
        /** The frame, with `header` bytes left in front of it. */
        byte[] bytes;
    }

    private final ScannerFrames frames;
    private final Object lock = new Object();
    private CardFinder.Constants constants;
    private int shortSide;
    // Written under this object's lock; read without it (status from the main thread never waits on a compile).
    private volatile CardFinder.Detector detector;
    private volatile String key;
    private volatile int generation;
    private volatile double loadMs;
    private volatile CardFinder live;
    private Thread thread;
    /** Counts the loops started and stopped: a loop runs only while it is the newest (a stop that timed out can't leave two). */
    private volatile int loopGen;
    /** The plugin has gone (the app is closing): a load that finishes after this lets its model go at once. */
    private volatile boolean closed;
    private volatile boolean running;
    private volatile String failure;
    private volatile Runnable wantFrames;
    private volatile CardOutlineView outline;
    private volatile FailureListener onFailure;

    // A run that never answers (issue #331). A model that fails throws, and the loop says so; a GPU
    // or NPU driver that hangs says nothing, and the loop waits inside it for good. The page then
    // got neither a card nor a failure, and asked again for as long as the scanner was open.

    /**
     * A find watched for this long without an answer is given up on. Well past a slow one: a find
     * took 140 to 230 ms on a hot, busy Pixel, and its first runs, which compile, come as it loads.
     */
    static final long FIND_LIMIT_MS = 5000;
    /** How often a find under way is looked at while the page waits for its result, ms. */
    static final long WATCH_MS = 250;
    /**
     * The most one look adds to the time watched, ms. Android can freeze an app in the background in
     * the middle of a find, and when it wakes, the time it was away isn't the model's silence.
     */
    static final long WATCH_STEP_MS = 500;
    /** FIND_LIMIT_MS (a test's is shorter). */
    long findLimitMs = FIND_LIMIT_MS;

    /** How long the loader's thread waits for a run under way to end, ms ({@link #settle}): several times a slow one. */
    static final long SETTLE_MS = 1000;
    /** SETTLE_MS (tests set their own). */
    long settleMs = SETTLE_MS;

    /** One run of a model under way: a find of the loop `loop`, or a read of the art (0). */
    private static final class Run {
        final Object model;
        final int loop;
        /** How long it has been watched, and when it was last looked at. */
        long watchedNs;
        long lookedAt = System.nanoTime();
        /** Its GPU or NPU takes no other model until it ends. */
        boolean held;

        Run(Object model, int loop) {
            this.model = model;
            this.loop = loop;
        }
    }

    /** Guarded by this object's lock, which hears each one end. */
    private final List<Run> runs = new ArrayList<>();

    /** Note that `model` is about to run, for `loop` (0: a read of the art); null when it has been stopped or let go meanwhile. */
    private synchronized Run begin(Object model, int loop) {
        Run r = new Run(model, loop);
        if (leftBehind(r)) return null;
        runs.add(r);
        return r;
    }

    private synchronized void end(Run r) {
        runs.remove(r);
        LiteRtRuntime.ended(r);
        notifyAll();
    }

    /** Under this object's lock: whether nothing wants this run's answer now. */
    private boolean leftBehind(Run r) {
        return r.loop == 0 ? r.model != art : r.loop != loopGen;
    }

    /** Under this object's lock: keep other models off the GPU or NPU this run is on, until it ends. */
    private static void hold(Run r) {
        r.held = true;
        AcceleratorStatus where = statusOf(r.model);
        if (where != null) LiteRtRuntime.stuck(r, where.active());
    }

    private static AcceleratorStatus statusOf(Object model) {
        return model instanceof AcceleratorStatus.Placed ? ((AcceleratorStatus.Placed) model).status() : null;
    }

    /**
     * The reader thread, while it waits for a result: a find of the running loop that has gone
     * without an answer for {@link #FIND_LIMIT_MS} is a failure like any other. Its thread is left
     * where it is. (Decided and done in one step under this object's lock, so a find that answers
     * now, or a loop stopped or replaced, is never taken for it.)
     */
    private void watch() {
        String why;
        synchronized (this) {
            Run hung = null;
            long now = System.nanoTime();
            for (Run r : runs) {
                if (leftBehind(r) || r.loop == 0) continue;
                r.watchedNs += Math.min(now - r.lookedAt, WATCH_STEP_MS * 1_000_000L);
                r.lookedAt = now;
                if (r.watchedNs >= findLimitMs * 1_000_000L) hung = r;
            }
            if (hung == null) return;
            hold(hung);
            AcceleratorStatus where = statusOf(hung.model);
            why = failed("no answer in " + findLimitMs / 1000 + " seconds" + (where == null ? "" : " from the " + where.active().toUpperCase(Locale.ROOT)));
        }
        tellFailure(why);
    }

    /**
     * The loader thread, before it loads or closes a model: wait a moment for the runs under way to
     * end. A driver that hasn't answered one by then may have hung, so its GPU or NPU is kept for
     * that run until it ends. (The running loop goes on: whether it has failed is {@link #watch}'s to say.)
     */
    private synchronized void settle() {
        List<Run> under = new ArrayList<>(runs);
        long until = System.nanoTime() + settleMs * 1_000_000L;
        while (true) {
            boolean waiting = false;
            for (Run r : under) waiting |= !r.held && runs.contains(r);
            if (!waiting) return;
            long left = (until - System.nanoTime()) / 1_000_000L;
            if (left <= 0) break;
            try {
                wait(left);
            } catch (InterruptedException e) {
                // The plugin is going: nothing more is waited for.
                Thread.currentThread().interrupt();
                break;
            }
        }
        for (Run r : under) if (!r.held && runs.contains(r)) hold(r);
    }

    /** Under this object's lock: whether a run of `model` is under way. */
    private boolean busy(Object model) {
        for (Run r : runs) if (r.model == model) return true;
        return false;
    }

    /**
     * The loader thread: whether the card finder loaded is stuck in the find of a loop stopped since
     * (before {@link #watch} was sure), so it can't run again and has to be loaded afresh.
     */
    boolean stuck() {
        settle();
        synchronized (this) {
            for (Run r : runs) if (r.model == detector && r.held && leftBehind(r)) return true;
            return false;
        }
    }

    /**
     * The loader thread, before it runs the card finder itself (the speed test): throws when a find
     * on the camera's frames, the running loop's or an earlier one's, still has it after a moment.
     */
    void needIdle() {
        settle();
        synchronized (this) {
            for (Run r : runs) if (r.model == detector && r.held) throw new IllegalStateException("The app's card finder never finished an earlier frame");
        }
    }

    // Guarded by `lock`: the newest result and its pixels; `spare` is what the loop fills next.
    private byte[] published = new byte[0];
    private byte[] spare = new byte[0];
    private Snapshot last;
    private long seq;

    /**
     * The loop's thread priority: Java's normal one, as the speed test's finder (the plugin's loader
     * thread) has. Until 22 Nov 2026 it was one below, which Android turns into a niceness of 10
     * rather than 0 (libartpalette's kNiceValues), about a ninth of a normal thread's share of a
     * busy processor (and older Androids also moved such a thread into the background group):
     * with the camera, the web view and the art read busy, the live finder took 140 to 230 ms a
     * frame on a Pixel against 41 ms in the speed test.
     */
    static final int LOOP_PRIORITY = Thread.NORM_PRIORITY;

    // Pacing (Dec 2026 glare audit: in a 6-minute Pixel session the live loop, finding on every
    // frame the camera delivered, went from 11.3 to 79.5 ms a find and the art read from 46.9 to
    // 146.1 ms as the phone heated). The loop now keeps to a target rate, stretched as the phone
    // reports heat (PowerManager's thermal status, Android 10 on), and doesn't find again on a frame
    // that looks the same as the last one found: that frame is handed on with the last find's
    // corners, so a read waiting for a new frame never waits on a find it didn't need. The
    // thread's priority stays NORM (above).

    /** The least time from one frame's find to the next, ms: about 20 a second when the phone is cool. */
    static final long FRAME_GAP_MS = 50;
    /** PowerManager.THERMAL_STATUS_MODERATE, _SEVERE, _CRITICAL (2, 3, 4; the constants are Android 10 on). */
    static final int THERMAL_MODERATE = 2;
    static final int THERMAL_SEVERE = 3;
    static final int THERMAL_CRITICAL = 4;
    /** The thermal status is asked this often, ms. */
    static final long THERMAL_EVERY_MS = 1000;
    /**
     * A frame is still when no cell of a 16 × 16 grid of luminance means (every 4th pixel each way)
     * moved by more than this, 0 to 255: sensor noise averages out within a cell, while a card's
     * edge moved a few pixels shifts the cells it crosses by several levels (review of #279: a
     * mean over the whole grid let a card nudged 4 px count as still).
     */
    static final double STILL_DIFF = 3;
    /** A still frame is handed on with the last find's corners for at most this long, ms: the finder still looks now and then. */
    static final long STILL_MAX_MS = 400;
    /** The still-frame grid's side. */
    static final int STILL_GRID = 16;

    /** The least gap between finds at this thermal status: longer as the phone heats. */
    static long frameGapMs(int thermal) {
        if (thermal >= THERMAL_CRITICAL) return 333;
        if (thermal >= THERMAL_SEVERE) return 200;
        if (thermal >= THERMAL_MODERATE) return 100;
        return FRAME_GAP_MS;
    }

    /** A 16 × 16 grid of luminance means (every 4th pixel each way) of a `w` × `h` RGBA frame, for telling a still frame. */
    static float[] stillSignature(byte[] rgba, int w, int h) {
        float[] out = new float[STILL_GRID * STILL_GRID];
        for (int j = 0; j < STILL_GRID; j++) {
            int y0 = j * h / STILL_GRID;
            int y1 = Math.max(y0 + 1, (j + 1) * h / STILL_GRID);
            for (int i = 0; i < STILL_GRID; i++) {
                int x0 = i * w / STILL_GRID;
                int x1 = Math.max(x0 + 1, (i + 1) * w / STILL_GRID);
                double sum = 0;
                int n = 0;
                for (int y = y0; y < y1 && y < h; y += 4) {
                    for (int x = x0; x < x1 && x < w; x += 4) {
                        int k = (y * w + x) * 4;
                        sum += 0.299 * (rgba[k] & 0xff) + 0.587 * (rgba[k + 1] & 0xff) + 0.114 * (rgba[k + 2] & 0xff);
                        n++;
                    }
                }
                out[j * STILL_GRID + i] = n == 0 ? 0 : (float) (sum / n);
            }
        }
        return out;
    }

    /** Whether two signatures are the same view: no cell moved by more than STILL_DIFF. */
    static boolean still(float[] a, float[] b) {
        if (a == null || b == null || a.length != b.length) return false;
        for (int i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > STILL_DIFF) return false;
        return true;
    }

    /** Any thread: the phone's thermal status (PowerManager's, 0 none), or null where it can't say. */
    private volatile java.util.function.IntSupplier thermalSource;
    /** The loop's: the thermal status last asked, and when. */
    private volatile int thermal;
    private long thermalAt;
    /** Frames handed on as still (no find) since the loop started, for `status`. */
    private volatile int stillSkips;
    /** The loop's current gap between finds, ms, for `status`. */
    private volatile long gapMs = FRAME_GAP_MS;

    /** Where the loop reads the phone's thermal status (Android 10 on); null reads none. */
    void setThermalSource(java.util.function.IntSupplier source) {
        thermalSource = source;
    }

    /** The thermal status last read, the gap between finds now (ms), and frames passed over as still. */
    long[] pacing() {
        return new long[] { thermal, gapMs, stillSkips };
    }

    // The loop's own: frame times for `status` (the find, scaling the camera's frame for it,
    // waiting for the camera to deliver one, and waiting for a region being cut from the last).
    private final double[] recent = new double[30];
    private final double[] recentConvert = new double[30];
    private final double[] recentWait = new double[30];
    private final double[] recentCutWait = new double[30];
    private int recentCount;
    private long firstAt;
    private long frameCount;

    interface FailureListener {
        void failed(String why);
    }

    /**
     * Hears every frame the loop looked at: the card's corners (null without one) in its `w` × `h`
     * frame, the camera's frame they were found on (the loop's until its next frame), and the loop's
     * own token (`isLoop` says whether it still runs). On the loop's thread: it must not wait.
     */
    interface SeenListener {
        void seen(double[] quad, int w, int h, ScannerFrames.Frame frame, int loop);
    }

    /** Whether the loop that gave `loop` to a SeenListener is still the one running: not stopped, nor replaced. */
    boolean isLoop(int loop) {
        return running && loop == loopGen;
    }

    private volatile SeenListener onSeen;

    /** Who hears each frame looked at (ScannerCameraPlugin's focus on the collector line), or nobody. */
    void onSeen(SeenListener l) {
        onSeen = l;
    }

    // ---- The art read in the app (stage 4) ----

    /**
     * A card's part of a frame handed to the page (or of a frame the page handed in, the speed
     * test's), as recognizer.ts's `cardWindow` cuts it: what the art graph reads, so the art can be
     * read in the app from exactly the pixels the web worker would have used.
     */
    static final class Crop {
        long seq;
        int x0;
        int y0;
        int width;
        int height;
        byte[] rgba;
        /** The kept card's own box (frame pixels, not clamped to the frame): a read must be of this card. */
        double minX;
        double minY;
        double maxX;
        double maxY;
    }

    /** The crops of the last frames with a card handed to the page: a read may come a little after. */
    private static final int CROPS = 8;
    private final Crop[] crops = new Crop[CROPS];
    private int cropNext;
    private volatile ArtReader art;
    private volatile String artKey;
    private volatile double artLoadMs;

    String artKey() {
        return artKey;
    }

    double artLoadMs() {
        return artLoadMs;
    }

    boolean artLoaded() {
        return art != null;
    }

    /** Compile this art model (outside the lock), replacing any other. */
    void loadArt(String key, byte[] model) throws Exception {
        loadArt(key, model, null, null);
    }

    /**
     * Compile this art model (outside the lock), replacing any other: an `.onnx` graph on ONNX
     * Runtime's CPU, or a `.tflite` network kept at `file` on LiteRT's best tier (NPU, GPU, CPU),
     * with `nativeLibDir` the app's native libraries (LiteRT's NPU runtimes are there).
     */
    void loadArt(String key, byte[] model, File file, String nativeLibDir) throws Exception {
        long t0 = System.nanoTime();
        settle();
        ArtReader e;
        if (isTfliteModel(key, model)) {
            if (file == null) throw new IllegalArgumentException("A .tflite model is read from its file");
            e = LiteRtEmbedder.load(file, nativeLibDir);
        } else e = OrtEmbedder.load(model);
        useArt(key, e);
        artLoadMs = (System.nanoTime() - t0) / 1e6;
    }

    /** Read the art with this model from now on (loadArt's, or a test's). */
    void useArt(String key, ArtReader e) {
        ArtReader old;
        synchronized (this) {
            if (closed) {
                e.close();
                throw new IllegalStateException("The camera's plugin has closed");
            }
            old = art;
            art = e;
            artKey = key;
            artLoadMs = 0;
        }
        letGo(old);
    }

    void unloadArt() {
        ArtReader old;
        synchronized (this) {
            old = art;
            art = null;
            artKey = null;
        }
        letGo(old);
        synchronized (lock) {
            java.util.Arrays.fill(crops, null);
        }
    }

    /** keepCrop, from inside `lock` (take()): the lock is re-entrant. */
    private void keepCropLocked(long seq, byte[] frame, int offset, int w, int h, double[] quad) {
        keepCrop(seq, frame, offset, w, h, quad);
    }

    /** Keep the card's crop of this frame (RGBA, w × h) under `seq`, for the art read. */
    void keepCrop(long seq, byte[] frame, int offset, int w, int h, double[] quad) {
        Crop c = cropOf(seq, frame, offset, w, h, quad);
        synchronized (lock) {
            crops[cropNext % CROPS] = c;
            cropNext++;
        }
    }

    /** The card's crop of a frame, as recognizer.ts's `cardWindow` cuts it (the whole frame where it reads that). */
    static Crop cropOf(long seq, byte[] frame, int offset, int w, int h, double[] quad) {
        int[] box = CardFinder.cardWindow(w, h, quad);
        Crop c = new Crop();
        c.seq = seq;
        c.minX = Math.min(Math.min(quad[0], quad[2]), Math.min(quad[4], quad[6]));
        c.maxX = Math.max(Math.max(quad[0], quad[2]), Math.max(quad[4], quad[6]));
        c.minY = Math.min(Math.min(quad[1], quad[3]), Math.min(quad[5], quad[7]));
        c.maxY = Math.max(Math.max(quad[1], quad[3]), Math.max(quad[5], quad[7]));
        if (box == null) {
            c.width = w;
            c.height = h;
            c.rgba = java.util.Arrays.copyOfRange(frame, offset, offset + w * h * 4);
        } else {
            c.x0 = box[0];
            c.y0 = box[1];
            c.width = box[2] - box[0];
            c.height = box[3] - box[1];
            c.rgba = new byte[c.width * c.height * 4];
            for (int y = 0; y < c.height; y++) System.arraycopy(frame, offset + ((c.y0 + y) * w + c.x0) * 4, c.rgba, y * c.width * 4, c.width * 4);
        }
        return c;
    }

    /**
     * The quad (frame pixels) in the crop's own pixels, as float32s for the graph, or null when it
     * isn't this crop's card: its box isn't the kept card's (to a pixel or so, whichever corner it
     * calls the top). A card partly off the frame is still its own: its corners may lie beyond the
     * crop, which the graph pads as the worker's copy would.
     */
    static float[] inCrop(Crop c, double[] quad) {
        double minX = Double.POSITIVE_INFINITY, minY = Double.POSITIVE_INFINITY, maxX = Double.NEGATIVE_INFINITY, maxY = Double.NEGATIVE_INFINITY;
        for (int i = 0; i < 4; i++) {
            if (!Double.isFinite(quad[i * 2]) || !Double.isFinite(quad[i * 2 + 1])) return null;
            minX = Math.min(minX, quad[i * 2]);
            maxX = Math.max(maxX, quad[i * 2]);
            minY = Math.min(minY, quad[i * 2 + 1]);
            maxY = Math.max(maxY, quad[i * 2 + 1]);
        }
        double slack = 2 + 0.01 * Math.max(c.maxX - c.minX, c.maxY - c.minY);
        if (Math.abs(minX - c.minX) > slack || Math.abs(maxX - c.maxX) > slack || Math.abs(minY - c.minY) > slack || Math.abs(maxY - c.maxY) > slack) return null;
        float[] q = new float[8];
        for (int i = 0; i < 4; i++) {
            q[i * 2] = (float) (quad[i * 2] - c.x0);
            q[i * 2 + 1] = (float) (quad[i * 2 + 1] - c.y0);
        }
        return q;
    }

    private Crop crop(long seq) {
        synchronized (lock) {
            for (Crop c : crops) if (c != null && c.seq == seq) return c;
            return null;
        }
    }

    /** What an art read in the app gives: every row of the embedding, its shape, and the run's ms. */
    static final class Embedding {
        float[] data;
        int rows;
        int dim;
        double ms;
    }

    /**
     * The art at `quad` (frame pixels) on the frame kept as `seq`, for these cuts (null: every one).
     * Null when that frame's crop has gone or doesn't hold the quad: the page reads it itself.
     */
    Embedding embed(long seq, double[] quad, long[] cuts, String key) throws Exception {
        ArtReader e = art;
        if (e == null) throw new IllegalStateException("The app's art model isn't loaded");
        // Asked of another model than the one loaded now (a switch under way): the page reads it.
        if (key != null && !key.equals(artKey)) return null;
        Crop c = crop(seq);
        if (c == null) return null;
        float[] q = inCrop(c, quad);
        if (q == null) return null;
        Run run = begin(e, 0);
        if (run == null) return null;
        long t0 = System.nanoTime();
        Embedding out = new Embedding();
        try {
            out.data = e.embed(c.rgba, c.width, c.height, q, cuts);
        } catch (Exception ex) {
            // The model was switched (or let go) under this read: not the reader's failure, so the
            // page reads this one itself, as for a frame no longer kept.
            if (art != e) return null;
            throw ex;
        } finally {
            end(run);
        }
        out.ms = (System.nanoTime() - t0) / 1e6;
        out.rows = e.rows();
        out.dim = e.dim();
        return out;
    }

    NativeFinder(ScannerFrames frames) {
        this.frames = frames;
    }

    /** The model and constants it runs (any thread). */
    String key() {
        return key;
    }

    /** Counts the detectors it has run, so a finder made for one ({@link #testFinder}) is known for another's. */
    int generation() {
        return generation;
    }

    double loadMs() {
        return loadMs;
    }

    /** Where the card finder runs, and every tier tried (null when none is loaded). */
    AcceleratorStatus finderAccel() {
        return statusOf(detector);
    }

    /** Where the art model runs, and every tier tried (null when none is loaded). */
    AcceleratorStatus artAccel() {
        ArtReader a = art;
        return a == null ? null : a.status();
    }

    boolean loaded() {
        return detector != null;
    }

    String failure() {
        return failure;
    }

    boolean running() {
        return running;
    }

    /**
     * Compile this model for these constants, replacing any other. Stops the loop first. Throws
     * when it can't be loaded here (no ONNX Runtime for this processor, a graph that isn't a card
     * finder's).
     */
    void load(String key, byte[] model, CardFinder.Constants c, int shortSide) throws Exception {
        load(key, key, model, c, shortSide, null, null);
    }

    /** How a card finder's file is compiled: LiteRT for a `.tflite` one, ONNX Runtime for an `.onnx` one. */
    interface Runtimes {
        CardFinder.Detector liteRt(File file, String nativeLibDir, int size) throws Exception;

        CardFinder.Detector ort(byte[] model, int size) throws Exception;
    }

    /** The real runtimes. */
    static final Runtimes RUNTIMES = new Runtimes() {
        @Override
        public CardFinder.Detector liteRt(File file, String nativeLibDir, int size) throws Exception {
            return LiteRtDetector.load(file, nativeLibDir, size);
        }

        @Override
        public CardFinder.Detector ort(byte[] model, int size) throws Exception {
            return OrtDetector.load(model, size);
        }
    };

    /** The runtimes this finder compiles with (tests hand in fakes). */
    Runtimes runtimes = RUNTIMES;

    /**
     * True when a card finder is a LiteRT model: its file is named `.tflite`, or its bytes carry
     * TFLite's `TFL3` identifier (bytes 4 to 7 of the FlatBuffer). Never decided by a cache id,
     * which carries the constants and frame size after the name (`…|256`; review of #286).
     */
    static boolean isTfliteModel(String modelName, byte[] model) {
        if (LiteRtRuntime.isTflite(modelName)) return true;
        return model != null && model.length >= 8 && model[4] == 'T' && model[5] == 'F' && model[6] == 'L' && model[7] == '3';
    }

    /**
     * Compile `modelName`'s card finder for these constants and run it under `id` (the cache
     * identity: the name with the constants and `shortSide`), replacing any other. A `.tflite`
     * finder is read from `file` and run by LiteRT on the phone's best tier, its NPU runtimes in
     * `nativeLibDir`; an `.onnx` one by ONNX Runtime from `model`. The runtime is chosen by the
     * model's own name and bytes, never by `id`.
     */
    void load(String id, String modelName, byte[] model, CardFinder.Constants c, int shortSide, File file, String nativeLibDir) throws Exception {
        long t0 = System.nanoTime();
        settle();
        // Compiled outside the lock: the page's status and the camera's start and stop don't wait on it.
        CardFinder.Detector d;
        if (isTfliteModel(modelName, model)) {
            if (file == null) throw new IllegalArgumentException("A .tflite model is read from its file");
            d = runtimes.liteRt(file, nativeLibDir, c.detInput);
        } else d = runtimes.ort(model, c.detInput);
        use(id, d, c, shortSide);
        loadMs = (System.nanoTime() - t0) / 1e6;
    }

    /** Run this detector from now on (load's, or a test's). */
    void use(String key, CardFinder.Detector d, CardFinder.Constants c, int shortSide) {
        CardFinder.Detector old;
        synchronized (this) {
            // A load still compiling when the plugin went: nothing to run it for (Codex review of #196).
            if (closed) {
                close(d);
                throw new IllegalStateException("The camera's plugin has closed");
            }
            stop();
            old = detector;
            detector = d;
            constants = c;
            this.shortSide = shortSide;
            this.key = key;
            generation++;
            loadMs = 0;
            failure = null;
        }
        // Outside the lock: closing a model can take a while.
        if (old != d) letGo(old);
    }

    private static void close(Object model) {
        if (model instanceof AutoCloseable) {
            try {
                ((AutoCloseable) model).close();
            } catch (Exception e) {
                // Nothing more to let go of.
            }
        }
    }

    /**
     * Close a model taken out of use, once the run of it under way has ended: a whole find, not one
     * pass of it. One that doesn't end in a moment may never, so then the closing waits for it on a
     * thread of its own, not here: the plugin's loader calls this, and every later load waits for
     * the loader. No new run can begin ({@link #begin}).
     */
    private void letGo(Object model) {
        if (model == null) return;
        settle();
        synchronized (this) {
            if (busy(model)) {
                Thread t = new Thread(() -> closeOnceEnded(model), "yama-model-close");
                t.setDaemon(true);
                t.start();
                return;
            }
        }
        close(model);
    }

    private void closeOnceEnded(Object model) {
        synchronized (this) {
            while (busy(model)) {
                try {
                    wait();
                } catch (InterruptedException e) {
                    return;
                }
            }
        }
        close(model);
    }

    /**
     * The plugin is going: stop, refuse any load that finishes later, and let the model go on a
     * thread of its own, since letting a session go waits for a run under way and this is called on
     * the lifecycle (main) thread (Codex review of #196).
     */
    void shutdown() {
        synchronized (this) {
            closed = true;
            stop();
        }
        Thread t = new Thread(() -> {
            unload();
            unloadArt();
        }, "yama-card-finder-close");
        t.setDaemon(true);
        t.start();
    }

    /** Let the model go (the scanner closed). */
    void unload() {
        CardFinder.Detector old;
        synchronized (this) {
            stop();
            old = detector;
            detector = null;
            key = null;
            generation++;
            failure = null;
        }
        letGo(old);
    }

    /** A finder of its own for frames handed in from the page (the speed test), with the same model. */
    synchronized CardFinder testFinder() {
        if (detector == null) throw new IllegalStateException("The app's card finder isn't loaded");
        return new CardFinder(detector, constants);
    }

    /**
     * Start finding cards on the camera's frames. `wantFrames` is run before each frame is
     * waited for, so the camera keeps copying them; `onFailure` hears, once, why it stopped.
     */
    synchronized void start(Runnable wantFrames, CardOutlineView outline, FailureListener onFailure) {
        if (detector == null) throw new IllegalStateException("The app's card finder isn't loaded");
        if (failure != null) throw new IllegalStateException(failure);
        this.wantFrames = wantFrames;
        this.outline = outline;
        this.onFailure = onFailure;
        if (running) return;
        CardFinder.Detector d = detector;
        CardFinder mineFinder = new CardFinder(d, constants);
        live = mineFinder;
        synchronized (lock) {
            last = null;
        }
        synchronized (recent) {
            recentCount = 0;
            frameCount = 0;
            firstAt = 0;
        }
        stillSkips = 0;
        thermalAt = 0;
        running = true;
        int mine = ++loopGen;
        Thread t = new Thread(() -> loop(mine, mineFinder, d), "yama-card-finder");
        t.setPriority(LOOP_PRIORITY);
        thread = t;
        t.start();
    }

    /**
     * Stop the loop (the camera closed, or the scanner paused), without waiting for it: a run under
     * way in ONNX Runtime can't be interrupted, and this is called on the main thread. The loop
     * stops at its next step, and as it's no longer the newest it publishes nothing more and
     * reports no failure; a detector it may still be running is closed only after that run.
     */
    synchronized void stop() {
        running = false;
        loopGen++;
        Thread t = thread;
        thread = null;
        if (t != null && t != Thread.currentThread()) t.interrupt();
        CardOutlineView o = outline;
        if (o != null) o.see(null, 0, 0);
        synchronized (lock) {
            last = null;
            lock.notifyAll();
        }
    }

    /** Forget the card being tracked (the scanner reset it). */
    void resetTracking() {
        // Done by the loop before its next find: never waits on one under way (it holds the finder
        // through a whole run, and this is called on the main thread; Codex review of #196).
        resetPending = true;
    }

    /** The loop forgets the tracked card before its next find. */
    private volatile boolean resetPending;

    private void loop(int mine, CardFinder finder, CardFinder.Detector model) {
        // From the end of the last frame's work: a camera that delivers nothing for a while is
        // timed whole, across the 250 ms waits.
        long waitFrom = 0;
        // The last frame found: its signature and when (for passing over still frames).
        float[] lastSig = null;
        long lastFindAt = 0;
        // The last frame handed on (for its pace), and the last find's result (handed on again with a still frame).
        long lastPublishAt = 0;
        Snapshot lastFound = null;
        try {
            while (running && mine == loopGen) {
                long now = System.nanoTime();
                java.util.function.IntSupplier src = thermalSource;
                if (src != null && (thermalAt == 0 || now - thermalAt >= THERMAL_EVERY_MS * 1_000_000L)) {
                    thermalAt = now;
                    try {
                        thermal = src.getAsInt();
                    } catch (RuntimeException e) {
                        thermal = 0;
                    }
                    gapMs = frameGapMs(thermal);
                }
                // Paced: no sooner than the gap after the last find.
                long due = lastPublishAt + gapMs * 1_000_000L;
                if (lastPublishAt != 0 && now < due) {
                    Thread.sleep(Math.max(1, (due - now) / 1_000_000L));
                    waitFrom = 0;
                    continue;
                }
                Runnable want = wantFrames;
                if (want != null) want.run();
                if (waitFrom == 0) waitFrom = System.nanoTime();
                ScannerFrames.Frame f = frames.next(250);
                if (f == null || !running || mine != loopGen) continue;
                long taken = System.nanoTime();
                // The wait for a region being cut from the frame before isn't the camera's.
                double cutWaitMs = frames.lastCutWaitMs();
                double waitMs = Math.max(0, (taken - waitFrom) / 1e6 - cutWaitMs);
                waitFrom = 0;
                int uw = f.uprightWidth();
                int uh = f.uprightHeight();
                double scale = Math.min(1, shortSide / (double) Math.min(uw, uh));
                int w = Math.max(1, (int) Math.round(uw * scale));
                int h = Math.max(1, (int) Math.round(uh * scale));
                int n = w * h * 4;
                byte[] into;
                synchronized (lock) {
                    if (spare.length != n) spare = new byte[n];
                    into = spare;
                }
                ScannerFrames.toRgba(f, 0, 0, uw, uh, w, h, into, 0);
                double convertMs = (System.nanoTime() - taken) / 1e6;
                // The same view as the last frame found, and no reset asked: handed on with the last
                // find's corners (its pixels are this frame's), for a while, without finding again.
                float[] sig = stillSignature(into, w, h);
                Snapshot was = lastFound;
                if (was != null && was.width == w && was.height == h && !resetPending && still(sig, lastSig) && taken - lastFindAt < STILL_MAX_MS * 1_000_000L) {
                    Snapshot s = new Snapshot();
                    s.state = was.state;
                    s.width = w;
                    s.height = h;
                    s.fullWidth = uw;
                    s.fullHeight = uh;
                    s.quad = was.quad == null ? null : was.quad.clone();
                    s.vote = was.vote;
                    s.ms = 0;
                    s.passes = 0;
                    s.convertMs = convertMs;
                    s.takenAt = taken;
                    s.timestamp = f.timestamp;
                    synchronized (lock) {
                        if (mine != loopGen) break;
                        s.seq = ++seq;
                        spare = published;
                        published = into;
                        last = s;
                        lock.notifyAll();
                    }
                    stillSkips++;
                    lastPublishAt = taken;
                    // The same corners again: the outline's steadiness counts them (a card first seen
                    // on the last moving frame is drawn without waiting for the next find).
                    CardOutlineView o = outline;
                    if (o != null && mine == loopGen) o.see(s.quad, w, h);
                    SeenListener l = onSeen;
                    if (l != null && mine == loopGen) l.seen(s.quad, w, h, f, mine);
                    continue;
                }
                lastSig = sig;
                lastFindAt = taken;
                lastPublishAt = taken;
                CardFinder.Result r;
                if (resetPending) {
                    resetPending = false;
                    finder.reset();
                }
                Run run = begin(model, mine);
                if (run == null) break;
                try {
                    r = finder.find(new CardFinder.Frame(w, h, into, 0));
                } finally {
                    end(run);
                }
                Snapshot s = new Snapshot();
                s.state = r.inView ? STATE_CARD : STATE_NONE;
                s.width = w;
                s.height = h;
                s.fullWidth = uw;
                s.fullHeight = uh;
                s.quad = r.inView ? r.quad.clone() : null;
                s.vote = r.vote;
                s.ms = r.ms;
                s.passes = r.runs.length;
                s.convertMs = convertMs;
                s.takenAt = taken;
                s.timestamp = f.timestamp;
                synchronized (lock) {
                    // Stopped while it looked: this frame isn't the page's any more.
                    if (mine != loopGen) break;
                    s.seq = ++seq;
                    spare = published;
                    published = into;
                    last = s;
                    lock.notifyAll();
                }
                lastFound = s;
                note(r.ms, convertMs, waitMs, cutWaitMs);
                CardOutlineView o = outline;
                // (A loop stopped meanwhile draws nothing over the outline its stop cleared.)
                if (o != null && mine == loopGen) o.see(s.quad, w, h);
                SeenListener l = onSeen;
                if (l != null && mine == loopGen) l.seen(s.quad, w, h, f, mine);
            }
        } catch (InterruptedException e) {
            // Stopped.
        } catch (Throwable e) {
            fail(mine, e);
        }
    }

    /**
     * The loop `mine` failed: unless it's no longer the newest, the finder stops and says why. The
     * check and the change are one step under this object's lock, which every change of loop takes,
     * so a loop replaced meanwhile can't mark its replacement failed (Codex review of #196).
     */
    private void fail(int mine, Throwable e) {
        String why;
        synchronized (this) {
            if (mine != loopGen) return;
            why = failed(e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
        }
        tellFailure(why);
    }

    /** Under this object's lock: the finder stops, and its loop is no longer the newest. Gives what `failure` says from now on. */
    private String failed(String why) {
        String said = "The app's card finder stopped: " + why;
        // Before `running`: whoever sees that it stopped can read why.
        failure = said;
        running = false;
        loopGen++;
        return said;
    }

    private void tellFailure(String why) {
        CardOutlineView o = outline;
        if (o != null) o.see(null, 0, 0);
        synchronized (lock) {
            lock.notifyAll();
        }
        FailureListener l = onFailure;
        if (l != null) l.failed(why);
    }

    private void note(double ms, double convertMs, double waitMs, double cutWaitMs) {
        synchronized (recent) {
            recent[recentCount % recent.length] = ms;
            recentConvert[recentCount % recent.length] = convertMs;
            recentWait[recentCount % recent.length] = waitMs;
            recentCutWait[recentCount % recent.length] = cutWaitMs;
            recentCount++;
            long now = System.nanoTime();
            if (frameCount == 0) firstAt = now;
            frameCount++;
        }
    }

    /** The median find of the last frames (ms), and frames found a second since it started; zeros before any. */
    double[] pace() {
        synchronized (recent) {
            int n = Math.min(recentCount, recent.length);
            if (n == 0) return new double[] { 0, 0 };
            double secs = (System.nanoTime() - firstAt) / 1e9;
            return new double[] { median(recent, n), frameCount > 1 && secs > 0 ? (frameCount - 1) / secs : 0 };
        }
    }

    /**
     * The medians of the last frames' scaling of the camera's frame for the finder, wait for the
     * camera to deliver one, and wait for a text region being cut from the frame before (ms); zeros
     * before any. With {@link #pace}'s find, the loop's time a frame: where the live time goes.
     */
    double[] stages() {
        synchronized (recent) {
            int n = Math.min(recentCount, recent.length);
            if (n == 0) return new double[] { 0, 0, 0 };
            return new double[] { median(recentConvert, n), median(recentWait, n), median(recentCutWait, n) };
        }
    }

    private static double median(double[] values, int n) {
        double[] s = Arrays.copyOf(values, n);
        Arrays.sort(s);
        return s[n / 2];
    }

    /**
     * The reader thread: the newest result after `after` (a seq), waiting up to `timeoutMs`, with
     * its pixels copied after `header` bytes; null when none came (no frame, or the finder stopped,
     * which a find that never answers does here: {@link #watch}).
     */
    Snapshot take(long after, long timeoutMs, int header) throws InterruptedException {
        long until = System.currentTimeMillis() + timeoutMs;
        while (true) {
            // Not under `lock`: stopping takes this object's lock first, then that one.
            watch();
            synchronized (lock) {
                if (last != null && last.seq > after) return handed(last, header);
                long left = until - System.currentTimeMillis();
                if (!running || left <= 0) return null;
                lock.wait(Math.min(left, WATCH_MS));
            }
        }
    }

    /** Under `lock`: `s`, the newest result, with its pixels copied after `header` bytes. */
    private Snapshot handed(Snapshot s, int header) {
        Snapshot out = new Snapshot();
        out.state = s.state;
        out.seq = s.seq;
        out.width = s.width;
        out.height = s.height;
        out.fullWidth = s.fullWidth;
        out.fullHeight = s.fullHeight;
        out.quad = s.quad;
        out.vote = s.vote;
        out.ms = s.ms;
        out.passes = s.passes;
        out.convertMs = s.convertMs;
        out.takenAt = s.takenAt;
        out.bytes = new byte[header + s.width * s.height * 4];
        System.arraycopy(published, 0, out.bytes, header, s.width * s.height * 4);
        // With the art read in the app: the card's crop of this frame, for when it's asked for.
        if (art != null && out.quad != null) keepCropLocked(out.seq, out.bytes, header, s.width, s.height, out.quad);
        return out;
    }

    // ---- The model files, kept in the app's own storage ----

    /** At most this many model files are kept. */
    private static final int KEEP_MODELS = 6;

    /** A file name for a key: the model's own file name (letters, digits, dot, dash, underscore). */
    static String fileName(String key) {
        if (key == null || key.isEmpty() || key.length() > 120 || !key.matches("[A-Za-z0-9._-]+") || key.startsWith(".")) throw new IllegalArgumentException("That isn't a model's name");
        return key;
    }

    /** Where the app keeps the models the page has handed it. */
    static File modelDir(File filesDir) {
        return new File(filesDir, "scanner-models");
    }

    static byte[] readModel(File dir, String key) throws IOException {
        File f = new File(dir, fileName(key));
        if (!f.isFile()) return null;
        // Touched, so the clean-up keeps the ones in use.
        f.setLastModified(System.currentTimeMillis());
        // (java.nio.file is Android 8 on; the app runs from Android 7.)
        try (FileInputStream in = new FileInputStream(f); ByteArrayOutputStream out = new ByteArrayOutputStream((int) Math.min(Integer.MAX_VALUE, f.length()))) {
            byte[] buf = new byte[1 << 16];
            for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }

    /**
     * Keep a model the page handed over. A content-addressed name (`corners-<12 hex>.onnx`, as the
     * server names Yama's files) must match the bytes' SHA-256.
     */
    static void writeModel(File dir, String key, byte[] bytes) throws IOException {
        String name = fileName(key);
        String hex = sha256(bytes);
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("-([0-9a-f]{12})\\.(onnx|tflite)$").matcher(name);
        if (m.find() && !hex.startsWith(m.group(1))) throw new IOException("That model's bytes aren't the file it names");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("Couldn't make the models folder");
        File tmp = new File(dir, name + ".part");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(bytes);
            out.getFD().sync();
        }
        File f = new File(dir, name);
        if (!tmp.renameTo(f)) {
            tmp.delete();
            throw new IOException("Couldn't keep the model");
        }
        File[] all = dir.listFiles((d, n) -> !n.endsWith(".part"));
        if (all != null && all.length > KEEP_MODELS) {
            Arrays.sort(all, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
            for (int i = KEEP_MODELS; i < all.length; i++) if (!all[i].getName().equals(name)) all[i].delete();
        }
    }

    static String sha256(byte[] bytes) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(bytes);
            StringBuilder s = new StringBuilder();
            for (byte b : d) s.append(String.format(Locale.US, "%02x", b));
            return s.toString();
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
