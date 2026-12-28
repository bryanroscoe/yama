package ing.yama.app;

import android.Manifest;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.TotalCaptureResult;
import android.hardware.camera2.params.MeteringRectangle;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Range;
import android.util.Rational;
import android.util.Size;
import android.util.SizeF;
import android.view.Display;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebView;
import androidx.annotation.OptIn;
import androidx.camera.camera2.interop.Camera2CameraControl;
import androidx.camera.camera2.interop.Camera2Interop;
import androidx.camera.camera2.interop.CaptureRequestOptions;
import androidx.camera.camera2.interop.ExperimentalCamera2Interop;
import androidx.camera.core.Camera;
import androidx.camera.core.CameraControl;
import androidx.camera.core.CameraInfo;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.CameraState;
import androidx.camera.core.DisplayOrientedMeteringPointFactory;
import androidx.camera.core.ExposureState;
import androidx.camera.core.FocusMeteringAction;
import androidx.camera.core.ImageAnalysis;
import androidx.camera.core.ImageProxy;
import androidx.camera.core.Preview;
import androidx.camera.core.ResolutionInfo;
import androidx.camera.core.TorchState;
import androidx.camera.core.ZoomState;
import androidx.camera.core.resolutionselector.AspectRatioStrategy;
import androidx.camera.core.resolutionselector.ResolutionSelector;
import androidx.camera.core.resolutionselector.ResolutionStrategy;
import androidx.camera.lifecycle.ProcessCameraProvider;
import androidx.camera.view.PreviewView;
import androidx.core.content.ContextCompat;
import androidx.core.view.ViewCompat;
import androidx.lifecycle.Observer;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.getcapacitor.util.WebColor;
import com.google.common.util.concurrent.ListenableFuture;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * The card scanner's camera inside the app (docs/scanner.md, "The camera source, and the app's
 * own camera"). CameraX opens
 * the back camera and draws its preview in a view placed behind the web view, which is made
 * transparent while the camera is open, so the web scanner's sheet and controls sit over it
 * unchanged. The web scanner pulls frames from the same camera: a small one to find the card in,
 * and a region of the full frame to read (web/src/scanner/nativeCamera.ts).
 *
 * What a browser can't ask of the camera is asked here: a lens by name, a capture rate, a pinned
 * focus distance, the torch's strength, the exposure. Frames live in memory only; nothing is
 * written to a file.
 *
 * The card finder can run here too (NativeFinder.java, `finderLoad` and `finderSet`): on every
 * frame the camera analyses, with the outline drawn natively over the preview (CardOutlineView),
 * and the web scanner handed each frame with the card's corners already found.
 */
@OptIn(markerClass = ExperimentalCamera2Interop.class)
@CapacitorPlugin(name = "ScannerCamera", permissions = { @Permission(alias = "camera", strings = { Manifest.permission.CAMERA }) })
public class ScannerCameraPlugin extends Plugin {

    private static final String TAG = "ScannerCamera";
    /** The object the page posts frame requests to, and hears the frames from as ArrayBuffers. */
    private static final String CHANNEL = "yamaScannerCamera";
    /**
     * A reply's header: id, status, width, height, full width, full height, frame, format (u32
     * each), sent at (f64), convert ms, wait ms (f32 each); then the app's card finder on this frame:
     * its state (u32, NativeFinder.STATE_*), vote, the four corners (x0, y0, …), the find's ms
     * (f32 each), its detector runs (u32), and how long ago the camera took the frame (f32 ms);
     * then what the camera said of the frame as it took it (LineFocus.pack: autofocus state, focus
     * distance, exposure; zero from APKs before 27 Nov 2026, which kept the four bytes empty).
     */
    static final int HEADER = 104;
    /** The most pixels one reply carries: a 4K frame's worth. */
    private static final long MAX_PIXELS = 3840L * 2160L;
    private static final int FORMAT_RGBA = 0;
    private static final int FORMAT_JPEG = 1;

    private final Handler main = new Handler(Looper.getMainLooper());
    /** Frames are converted here, one request at a time, off the camera's and the page's threads. */
    private final ExecutorService reader = Executors.newSingleThreadExecutor();
    private final ExecutorService cameraThread = Executors.newSingleThreadExecutor();
    private final ScannerFrames frames = new ScannerFrames();
    /** The card finder in native code, and where it loads and the page's own frames are found (the speed test). */
    private final NativeFinder finder = new NativeFinder(frames);
    private final ExecutorService loader = Executors.newSingleThreadExecutor();
    private CardOutlineView outlineView;
    /** Whether the web scanner shows the outline now (it hides it while a card's sheet is open, say). */
    private volatile boolean outlineWanted = true;
    /** The reader thread's: the finder's result it handed the page last. */
    private long handed;
    /** A new camera: the reader starts its count of the finder's results again. */
    private volatile boolean handedReset;

    private boolean binary;
    private ProcessCameraProvider provider;
    private Camera camera;
    private Preview preview;
    private ImageAnalysis analysis;
    private PreviewView previewView;
    private DisplayManager.DisplayListener displayListener;
    /** What was asked for and what the phone gave, as the page is told (`describe`). */
    private volatile Opened opened;
    /** Counts the cameras opened, so a check scheduled for one never acts on the next. */
    private int session;
    /**
     * The main thread's: counts every binding of the camera, a silent camera bound again included
     * ({@link #reopenIfSilent}), so a setting asked of one binding never settles against, or is
     * remembered for, the next (Codex re-check of #210).
     */
    private int binding;
    /** Counts opens and closes, so a camera closed while it waited to open isn't opened after all. */
    private int opening;
    private CameraSelector selector;
    /** The main thread's; volatile since the finder's thread reads it too (`lineFocusWhy`). */
    private volatile String focusMode = "continuous";
    private double focusDistance;
    private int torchLevel;
    /**
     * The main thread's: the exposure compensation index the page last set and the camera took (0,
     * the camera's own, for a new camera). CameraX puts the index back to 0 whenever the camera
     * stops (the app away, a rebind), so it is set again each time the camera opens
     * ({@link #exposureWatch}): the page's slider and the scanner never see it drift.
     */
    private int exposureIndex;
    /**
     * The main thread's: exposure changes from the page not yet ended. While one is, the exposure
     * isn't set again by the plugin itself ({@link #restoreExposure}), which would cancel it.
     */
    private int exposureWrites;
    /** Watches the open camera's state to set the exposure again when it reopens. */
    private Observer<CameraState> exposureWatch;
    private Camera exposureWatched;
    /** The lens the phone is really using, as each frame's result says (Android 10 on), or null. */
    private volatile String activePhysicalId;

    // ---- Focus on the collector line (LineFocus) ----

    /** The page asked for autofocus to look at the collector line of the card the finder sees (`lineFocus`, as the camera opens or later). */
    private volatile boolean lineFocusAsked;
    /** The main thread's: when the focus region follows the card. */
    private final LineFocus.Follower follower = new LineFocus.Follower();
    /** What the camera said of each of the last frames, matched to frames as they're kept. */
    private final LineFocus.Captures captures = new LineFocus.Captures();
    /** The main thread's (read anywhere): the focus region in force, in the sensor's coordinates (left, top, right, bottom), or null. */
    private volatile int[] lineRect;
    /** The same as shares of the upright frame (u0, v0, u1, v1), for the page, or null. */
    private volatile double[] lineBox;
    /** How many times the region was moved for this camera. */
    private volatile int lineMoves;
    /**
     * The finder's newest observation for the main thread (its loop's token with it), and whether
     * one is posted: a busy main thread takes only the newest, never a queue of old ones.
     */
    private final java.util.concurrent.atomic.AtomicReference<LineSeen> lineSeenNext = new java.util.concurrent.atomic.AtomicReference<>();
    private final java.util.concurrent.atomic.AtomicBoolean lineSeenPosted = new java.util.concurrent.atomic.AtomicBoolean();
    /** The crop region last changed (ms): a frame without its own capture just after isn't mapped with the new one (a cropping zoom under way). */
    private volatile long scalerCropAt;

    /** One frame the finder looked at, for the main thread: which loop, the card's upright box and its region on the sensor (both null without a card). */
    private static final class LineSeen {
        final Opened opened;
        final int loop;
        final double[] box;
        final int[] rect;

        LineSeen(Opened opened, int loop, double[] box, int[] rect) {
            this.opened = opened;
            this.loop = loop;
            this.box = box;
            this.rect = rect;
        }
    }
    /** The regions sent last, which a capture's reported region is matched against (`afLine`). */
    private final LineFocus.Sent sentRects = new LineFocus.Sent();
    /** The camera's crop region as its last capture result said (left, top, right, bottom), or null. */
    private volatile int[] scalerCrop;
    /** The camera thread's: the newest frame's buffer size, crop and turn, for a card the page holds (`followPage`). */
    private volatile int[] frameShape;
    /** How long a settings call's camera write holds region moves back at most, should the camera never say it settled. */
    static final long INTEROP_WAIT_MS = 1500;
    /**
     * The main thread's: settings calls' `Camera2CameraControl` writes still settling for this
     * binding (each for {@link #INTEROP_WAIT_MS} at most). A region isn't moved meanwhile: a newer
     * write would cancel the one a settings call waits on, and the call would say the camera
     * refused it (Codex review of #218).
     */
    private int interopWrites;
    /**
     * The main thread's: a tap-to-focus point (CameraX's FocusMeteringAction) has run since focus was
     * last held by hand. Only then is it cancelled: CameraX's cancel puts its own default metering
     * regions into every request, over the line's (Codex review of #218).
     */
    private boolean pointStarted;
    /** The main thread's: a check for a region nobody has kept up is scheduled. */
    private boolean staleWatch;

    /** Frames are copied only while the page is asking for them. */
    private volatile long wantedUntil;
    /** When each of the last frames arrived (ns), for the capture rate obtained. */
    private final long[] arrivals = new long[32];
    private int arrivalCount;

    private static final class Opened {
        String lensAsked;
        String lens;
        String lensNote;
        String physicalId;
        String cameraId;
        int fpsAsked;
        Range<Integer> fpsRange;
        Range<Integer>[] fpsRanges;
        float nearestDiopters;
        /** The open camera's focal length as a 35 mm camera's, or 0 when the phone doesn't say. */
        float equivalent;
        float hyperfocalDiopters;
        List<Lens> lenses;
        /** The camera's active array, which focus regions are given in, and how many autofocus regions it takes (0: none). */
        int arrayWidth;
        int arrayHeight;
        int afRegions;
        /** The lens reports its focus distance in dioptres (calibrated or approximately); an uncalibrated one in its own units, which aren't said. */
        boolean focusCalibrated;
    }

    private static final class Lens {
        final String id;
        final float equivalent;
        String name;

        Lens(String id, float equivalent) {
            this.id = id;
            this.equivalent = equivalent;
        }
    }

    // ---- Start-up ----

    @Override
    public void load() {
        // Each frame the app's card finder looks at moves autofocus with the card, where the page asked.
        finder.onSeen(this::lineSeen);
        // The finder slows down as the phone heats (NativeFinder, frameGapMs): Android 10 on says how hot.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            android.os.PowerManager power = (android.os.PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            if (power != null) finder.setThermalSource(power::getCurrentThermalStatus);
        }
        // Frames cross to the page as ArrayBuffers where the web view can (no base64); else the
        // page asks through plugin calls (`frame`, `region`).
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)) {
                WebViewCompat.addWebMessageListener(bridge.getWebView(), CHANNEL, bridge.getAllowedOriginRules(), (view, message, origin, isMainFrame, reply) -> {
                    if (!isMainFrame) return;
                    String text = message.getData();
                    if (text == null) return;
                    reader.execute(() -> answer(text, reply));
                });
                binary = true;
            }
            // A page that loads anew (a reload, a new web build) never closed the camera it had
            // open: close it, so the camera doesn't run on behind a page that isn't scanning.
            bridge.addWebViewListener(
                new WebViewListener() {
                    @Override
                    public void onPageStarted(WebView webView) {
                        main.post(() -> {
                            if (camera != null || previewView != null) shut();
                            // A new page isn't scanning: the screen may sleep again.
                            screenOn(false);
                        });
                    }
                }
            );
        } catch (RuntimeException e) {
            Logger.warn(TAG, "No binary channel for camera frames: " + e.getMessage());
            binary = false;
        }
    }

    @Override
    protected void handleOnDestroy() {
        try {
            shut();
        } catch (RuntimeException e) {
            Logger.warn(TAG, "Closing the camera as the app ends: " + e.getMessage());
        }
        finder.shutdown();
        reader.shutdown();
        cameraThread.shutdown();
        loader.shutdownNow();
        embedder.shutdownNow();
    }

    // ---- What the page calls ----

    @PluginMethod
    public void available(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("available", true);
        ret.put("binary", binary);
        call.resolve(ret);
    }

    /**
     * `{ lens, fps, width, height, rect }`: opens the camera (asking for it first) and draws the
     * preview at `rect`. Resolves with what was asked for and what the phone gave.
     */
    @PluginMethod
    public void open(PluginCall call) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "cameraAllowed");
            return;
        }
        start(call);
    }

    @PermissionCallback
    private void cameraAllowed(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED) start(call);
        else call.reject("The camera isn't allowed. Allow it for Yama in Android's settings, then open the scanner again.", "denied");
    }

    @PluginMethod
    public void close(PluginCall call) {
        main.post(() -> {
            shut();
            call.resolve();
        });
    }

    /**
     * `{ on }`: keep the screen on while the scanner's camera runs, or let it sleep again (Bryan, 22 Nov
     * 2026: "the screen turned off while I was using it"). Android's web view has no Screen Wake Lock,
     * so the page asks here, for the app's camera and the browser's alike. The flag holds only while
     * the app is in front; the page turns it off when the scanner closes.
     */
    @PluginMethod
    public void keepScreenOn(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        main.post(() -> {
            screenOn(on);
            call.resolve();
        });
    }

    private void screenOn(boolean on) {
        if (getActivity() == null) return;
        if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    /** `{ x, y, width, height, viewWidth }` in the page's CSS pixels: where the preview goes. */
    @PluginMethod
    public void setRect(PluginCall call) {
        main.post(() -> {
            place(call.getObject("rect", call.getData()));
            call.resolve();
        });
    }

    /**
     * `{ zoom?, torch?, torchLevel?, focusMode?, focusDistance?, point?, exposure? }` (exposure in EV,
     * clamped to the camera's range); resolves with the settings now, once the camera has taken
     * every one, and rejects if it refuses any.
     */
    @PluginMethod
    public void set(PluginCall call) {
        main.post(() -> {
            if (camera == null) {
                call.reject("The camera isn't open", "closed");
                return;
            }
            try {
                apply(call);
            } catch (RuntimeException e) {
                call.reject("The camera refused that setting: " + e.getMessage(), "failed");
            }
        });
    }

    /** The settings now and the capture rate the camera is delivering. */
    @PluginMethod
    public void status(PluginCall call) {
        main.post(() -> {
            if (camera == null) {
                call.reject("The camera isn't open", "closed");
                return;
            }
            call.resolve(describe());
        });
    }

    /** A frame for the recognizer, base64 (where the binary channel isn't there): `{ shortSide, format, quality }`. */
    @PluginMethod
    public void frame(PluginCall call) {
        ask(call, "frame");
    }

    /** A region of the frame last taken, at up to full resolution, base64: `{ x, y, w, h, maxSide, format, quality }`. */
    @PluginMethod
    public void region(PluginCall call) {
        ask(call, "region");
    }

    // ---- The card finder in native code ----

    /** `{ finder, reason?, abi }`: whether ONNX Runtime runs on this phone (arm64-v8a and x86_64 APKs only). */
    @PluginMethod
    public void finderAvailable(PluginCall call) {
        loader.execute(() -> {
            String why = OrtDetector.unavailable();
            JSObject ret = new JSObject();
            ret.put("finder", why == null);
            if (why != null) ret.put("reason", why);
            String[] abis = Build.SUPPORTED_ABIS;
            ret.put("abi", abis != null && abis.length > 0 ? abis[0] : "unknown");
            call.resolve(ret);
        });
    }

    /** The app's native libraries, where LiteRT's NPU dispatch and compiler-plugin libraries are. */
    private String nativeLibDir() {
        return getContext().getApplicationInfo().nativeLibraryDir;
    }

    /**
     * `{ litert, reason?, vendor, available, finder, art }` (docs/plans/scanner-hardware-accel.md):
     * whether LiteRT runs on this phone, its NPU vendor, the accelerators LiteRT registered (`npu`,
     * `gpu`, `cpu`), and where the loaded card finder and art model run, with every tier tried
     * (`{ active, engine, vendor, tried }`, null when none is loaded).
     */
    @PluginMethod
    public void accelerators(PluginCall call) {
        loader.execute(() -> {
            JSObject ret = new JSObject();
            try {
                String why = LiteRtRuntime.unavailable(nativeLibDir());
                ret.put("litert", why == null);
                if (why != null) ret.put("reason", why);
                String vendor = LiteRtRuntime.vendor();
                ret.put("vendor", vendor == null ? org.json.JSONObject.NULL : vendor);
                JSArray have = new JSArray();
                for (String a : LiteRtRuntime.accelerators(nativeLibDir())) have.put(a);
                ret.put("available", have);
                ret.put("finder", accelJson(finder.finderAccel()));
                ret.put("art", accelJson(finder.artAccel()));
                call.resolve(ret);
            } catch (RuntimeException | Error e) {
                call.reject("The app couldn't say where its models run: " + e.getMessage(), "failed");
            }
        });
    }

    private static Object accelJson(AcceleratorStatus s) {
        return s == null ? org.json.JSONObject.NULL : s.toJson();
    }

    /** Why the runtime for `key` can't run here (null when it can): LiteRT for a `.tflite` model, ONNX Runtime for an `.onnx` one. */
    private String runtimeUnavailable(String key) {
        return LiteRtRuntime.isTflite(key) ? LiteRtRuntime.unavailable(nativeLibDir()) : OrtDetector.unavailable();
    }

    /** A kept model file the runtime couldn't read (rather than a phone out of memory): dropped, to be handed over afresh. */
    private static boolean unreadable(Exception e) {
        return e instanceof ai.onnxruntime.OrtException || e instanceof com.google.ai.edge.litert.LiteRtException;
    }

    /** `{ key, data }`: keep a model file the page hands over (base64), by its file name. */
    @PluginMethod
    public void finderModel(PluginCall call) {
        String key = call.getString("key");
        String data = call.getString("data");
        loader.execute(() -> {
            try {
                if (data == null) throw new IllegalArgumentException("No model was given");
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                NativeFinder.writeModel(NativeFinder.modelDir(getContext().getFilesDir()), key, bytes);
                JSObject ret = new JSObject();
                ret.put("key", key);
                ret.put("bytes", bytes.length);
                call.resolve(ret);
            } catch (Exception | OutOfMemoryError e) {
                call.reject("The app couldn't keep that model: " + e.getMessage(), "failed");
            }
        });
    }

    /**
     * `{ key, constants, shortSide }`: load the card finder kept under `key` (rejects "need-model"
     * when the page hasn't handed it over yet) for the bundle's constants, on frames scaled to
     * `shortSide`. Resolves with `{ key, loadMs }`; the same key already loaded resolves at once.
     */
    @PluginMethod
    public void finderLoad(PluginCall call) {
        String key = call.getString("key");
        JSObject c = call.getObject("constants", new JSObject());
        int shortSide = call.getInt("shortSide", 640);
        loader.execute(() -> {
            try {
                String why = runtimeUnavailable(key);
                if (why != null) {
                    call.reject(why, "unavailable");
                    return;
                }
                CardFinder.Constants k = constants(c);
                String id = key + "|" + k.scene + "|" + k.detInput + "|" + k.rotations + "|" + k.refineFill + "|" + k.refineMinSide + "|" + k.cardAspect + "|" + shortSide;
                // Loaded again for another model, or after it failed (ticking the option again tries
                // once more), or when the one loaded is stuck in a find that never answered.
                if (!id.equals(finder.key()) || !finder.loaded() || finder.failure() != null || finder.stuck()) {
                    byte[] model = NativeFinder.readModel(NativeFinder.modelDir(getContext().getFilesDir()), key);
                    if (model == null) {
                        call.reject("The app doesn't have that model yet", "need-model");
                        return;
                    }
                    try {
                        // `id` is the cache identity only; the runtime is chosen by the model's own name (`key`) and bytes.
                        finder.load(id, key, model, k, shortSide, new File(NativeFinder.modelDir(getContext().getFilesDir()), NativeFinder.fileName(key)), nativeLibDir());
                    } catch (Exception e) {
                        if (!unreadable(e)) throw e;
                        // A kept copy ONNX Runtime can't read (a file named by its bundle isn't checked
                        // against its bytes): dropped, so the next session hands it over afresh. Not on
                        // running out of memory: that isn't the file's fault.
                        new File(NativeFinder.modelDir(getContext().getFilesDir()), NativeFinder.fileName(key)).delete();
                        throw e;
                    }
                }
                JSObject ret = new JSObject();
                ret.put("key", key);
                ret.put("loadMs", finder.loadMs());
                call.resolve(ret);
            } catch (Exception | OutOfMemoryError | UnsatisfiedLinkError e) {
                call.reject("The app's card finder didn't load: " + e.getMessage(), "failed");
            }
        });
    }

    /**
     * `{ on?, outline?, reset?, glare? }`: run the loaded finder on the open camera's frames, or stop;
     * show its outline or not; `glare`, `[x, y]` in the finder's frame pixels, marks the outline's
     * corner nearest it while the page says to tilt the card out of the glare (null: no mark).
     */
    @PluginMethod
    public void finderSet(PluginCall call) {
        Boolean on = call.getBoolean("on");
        Boolean outline = call.getBoolean("outline");
        boolean reset = Boolean.TRUE.equals(call.getBoolean("reset"));
        boolean glareSaid = call.getData().has("glare");
        double[] glare = null;
        if (glareSaid) {
            try {
                com.getcapacitor.JSArray g = call.getArray("glare");
                if (g != null && g.length() == 2) glare = new double[] { g.getDouble(0), g.getDouble(1) };
            } catch (org.json.JSONException | RuntimeException e) {
                glare = null;
            }
        }
        double[] glareAt = glare;
        main.post(() -> {
            try {
                if (glareSaid && outlineView != null) outlineView.glare(glareAt);
                if (outline != null) {
                    outlineWanted = outline;
                    if (outlineView != null) outlineView.show(outline);
                }
                if (reset) finder.resetTracking();
                if (Boolean.TRUE.equals(on)) {
                    if (camera == null) throw new IllegalStateException("The camera isn't open");
                    // One that failed stays stopped: the status says why, and the page's own finder runs.
                    // (A stopped or failed finder leaves the focus region to the page's held card, or to
                    // going stale: `checkStale`.)
                    if (finder.failure() == null) finder.start(() -> wantedUntil = System.currentTimeMillis() + 1000, outlineView, why -> Logger.warn(TAG, why));
                } else if (Boolean.FALSE.equals(on)) finder.stop();
                call.resolve(finderStatus());
            } catch (RuntimeException e) {
                call.reject(e.getMessage(), "failed");
            }
        });
    }

    /** Let the finder's model go (the scanner closed), and the art model with it. */
    @PluginMethod
    public void finderUnload(PluginCall call) {
        loader.execute(() -> {
            finder.unload();
            finder.unloadArt();
            call.resolve();
        });
    }

    /**
     * `{ key }`: load the art model kept under `key` (rejects "need-model" when the page hasn't
     * handed it over yet). From then on each frame with a card handed to the page keeps the card's
     * crop for a while, and `embed` reads its art here. The same key loaded resolves at once.
     */
    @PluginMethod
    public void artLoad(PluginCall call) {
        String key = call.getString("key");
        loader.execute(() -> {
            try {
                String why = runtimeUnavailable(key);
                if (why != null) {
                    call.reject(why, "unavailable");
                    return;
                }
                if (!finder.artLoaded() || !String.valueOf(key).equals(finder.artKey())) {
                    byte[] model = NativeFinder.readModel(NativeFinder.modelDir(getContext().getFilesDir()), key);
                    if (model == null) {
                        call.reject("The app doesn't have that model yet", "need-model");
                        return;
                    }
                    try {
                        finder.loadArt(key, model, new File(NativeFinder.modelDir(getContext().getFilesDir()), NativeFinder.fileName(key)), nativeLibDir());
                    } catch (Exception e) {
                        if (!unreadable(e)) throw e;
                        // As for the finder: a kept copy that won't load goes, to be handed over afresh.
                        new File(NativeFinder.modelDir(getContext().getFilesDir()), NativeFinder.fileName(key)).delete();
                        throw e;
                    }
                }
                JSObject ret = new JSObject();
                ret.put("key", key);
                ret.put("loadMs", finder.artLoadMs());
                call.resolve(ret);
            } catch (Exception | OutOfMemoryError | UnsatisfiedLinkError e) {
                call.reject("The app's art model didn't load: " + e.getMessage(), "failed");
            }
        });
    }

    @PluginMethod
    public void artUnload(PluginCall call) {
        loader.execute(() -> {
            finder.unloadArt();
            call.resolve();
        });
    }

    /**
     * `{ seq, quad, cuts?, key? }`: the art at `quad` (frame pixels, top-left first) on the frame handed
     * to the page as `seq`, for these frame cuts (every one without). Resolves `{ data, rows, dim,
     * ms }` (data: the float32 embedding, little-endian, base64), or rejects "gone" when that
     * frame's crop isn't kept any more, or the model loaded isn't `key` (the page reads the art
     * itself then).
     */
    @PluginMethod
    public void embed(PluginCall call) {
        double seqD = call.getData().optDouble("seq", Double.NaN);
        JSArray q = call.getArray("quad");
        JSArray c = call.getArray("cuts");
        String artKey = call.getString("key");
        embedder.execute(() -> {
            try {
                if (Double.isNaN(seqD) || q == null || q.length() != 4) throw new IllegalArgumentException("A read needs a frame and four corners");
                double[] quad = new double[8];
                for (int i = 0; i < 4; i++) {
                    org.json.JSONArray p = q.getJSONArray(i);
                    quad[i * 2] = p.getDouble(0);
                    quad[i * 2 + 1] = p.getDouble(1);
                }
                long[] cuts = null;
                if (c != null) {
                    cuts = new long[c.length()];
                    for (int i = 0; i < cuts.length; i++) cuts[i] = c.getLong(i);
                }
                NativeFinder.Embedding e = finder.embed((long) seqD, quad, cuts, artKey);
                if (e == null) {
                    call.reject("That frame isn't kept any more", "gone");
                    return;
                }
                ByteBuffer b = ByteBuffer.allocate(e.data.length * 4).order(ByteOrder.LITTLE_ENDIAN);
                for (float v : e.data) b.putFloat(v);
                JSObject ret = new JSObject();
                ret.put("data", Base64.encodeToString(b.array(), Base64.NO_WRAP));
                ret.put("rows", e.rows);
                ret.put("dim", e.dim);
                ret.put("ms", e.ms);
                call.resolve(ret);
            } catch (Exception | OutOfMemoryError e) {
                call.reject("The app couldn't read the art: " + e.getMessage(), "failed");
            }
        });
    }

    /** Art reads, one at a time, apart from the loads and from the frames. */
    private final ExecutorService embedder = Executors.newSingleThreadExecutor();

    /**
     * `{ width, height, data, reset? }`: find the card on a frame the page hands over (RGBA,
     * base64), with a finder of its own that tracks across calls until `reset`: the speed test's
     * frames, timed here as the camera's are. Resolves `{ state, quad?, vote, ms, runs }`.
     */
    @PluginMethod
    public void find(PluginCall call) {
        int width = call.getInt("width", 0);
        int height = call.getInt("height", 0);
        String data = call.getString("data");
        boolean reset = Boolean.TRUE.equals(call.getBoolean("reset"));
        loader.execute(() -> {
            try {
                if (data == null || width <= 0 || height <= 0) throw new IllegalArgumentException("No frame was given");
                byte[] rgba = Base64.decode(data, Base64.DEFAULT);
                if (rgba.length != width * height * 4) throw new IllegalArgumentException("The frame doesn't match its size");
                if (reset || pageFinder == null || pageFinderFor != finder.generation()) {
                    pageFinder = finder.testFinder();
                    pageFinderFor = finder.generation();
                }
                finder.needIdle();
                CardFinder.Result r = pageFinder.find(new CardFinder.Frame(width, height, rgba, 0));
                JSObject ret = new JSObject();
                // The page's frames are kept as negative numbers, apart from the camera's.
                long seq = -(++pageSeq);
                if (r.inView && finder.artLoaded()) finder.keepCrop(seq, rgba, 0, width, height, r.quad);
                ret.put("seq", seq);
                ret.put("state", r.inView ? NativeFinder.STATE_CARD : NativeFinder.STATE_NONE);
                if (r.inView) ret.put("quad", quadOf(r.quad));
                ret.put("vote", r.vote);
                ret.put("ms", r.ms);
                JSArray runs = new JSArray();
                for (double ms : r.runs) runs.put(ms);
                ret.put("runs", runs);
                call.resolve(ret);
            } catch (Exception | OutOfMemoryError e) {
                call.reject("The app's card finder couldn't look at that frame: " + e.getMessage(), "failed");
            }
        });
    }

    /** The speed test's own finder (the loader thread's), and the detector it was made for. */
    private CardFinder pageFinder;
    private int pageFinderFor;
    private long pageSeq;

    private static JSArray quadOf(double[] q) {
        JSArray a = new JSArray();
        for (int i = 0; i < 4; i++) {
            JSArray p = new JSArray();
            try {
                p.put(q[i * 2]);
                p.put(q[i * 2 + 1]);
            } catch (org.json.JSONException e) {
                throw new IllegalStateException(e);
            }
            a.put(p);
        }
        return a;
    }

    private static CardFinder.Constants constants(JSObject c) {
        CardFinder.Constants k = new CardFinder.Constants();
        k.scene = c.optDouble("scene", 0);
        k.detInput = c.optInt("det_input", 0);
        k.rotations = c.optDouble("rotations", 0);
        k.refineFill = c.optDouble("refine_fill", 0);
        k.refineMinSide = c.optDouble("refine_min_side", 0);
        k.cardAspect = c.optDouble("card_aspect", 0);
        if (!(k.scene > 0 && k.detInput > 0 && k.detInput <= 1024 && k.rotations > 0 && k.refineFill > 0 && k.cardAspect > 0)) throw new IllegalArgumentException("The bundle's constants aren't a card finder's");
        return k;
    }

    /** What the finder is doing, for `status` and `finderSet`. */
    private JSObject finderStatus() {
        JSObject f = new JSObject();
        f.put("loaded", finder.loaded());
        f.put("on", finder.running());
        String failed = finder.failure();
        if (failed != null) f.put("failed", failed);
        if (finder.loaded()) f.put("loadMs", finder.loadMs());
        double[] pace = finder.pace();
        if (pace[0] > 0) f.put("ms", Math.round(pace[0] * 10) / 10.0);
        if (pace[1] > 0) f.put("fps", Math.round(pace[1] * 10) / 10.0);
        // Where the rest of a frame's time goes: scaling the camera's frame for the finder, waiting
        // for the camera's next one or for a text region being cut from the last, and the camera
        // thread's copy of each frame it keeps.
        double[] stages = finder.stages();
        if (pace[0] > 0) {
            f.put("convertMs", Math.round(stages[0] * 10) / 10.0);
            f.put("waitMs", Math.round(stages[1] * 10) / 10.0);
            f.put("cutWaitMs", Math.round(stages[2] * 10) / 10.0);
        }
        // Its pacing: the phone's thermal status, the gap between finds it keeps to now, and the
        // frames handed on as still without a find (Dec 2026 glare audit).
        long[] pacing = finder.pacing();
        if (finder.running()) {
            f.put("thermal", pacing[0]);
            f.put("gapMs", pacing[1]);
            f.put("stillSkips", pacing[2]);
        }
        double copy = frames.copyMs();
        if (copy > 0) f.put("copyMs", Math.round(copy * 10) / 10.0);
        f.put("art", finder.artLoaded());
        // Where each model runs and every tier tried (docs/plans/scanner-hardware-accel.md).
        JSObject accel = new JSObject();
        accel.put("finder", accelJson(finder.finderAccel()));
        accel.put("art", accelJson(finder.artAccel()));
        f.put("accel", accel);
        return f;
    }

    // ---- Opening and closing ----

    private void start(PluginCall call) {
        Context context = getContext();
        ListenableFuture<ProcessCameraProvider> future = ProcessCameraProvider.getInstance(context);
        future.addListener(
            () -> {
                try {
                    provider = future.get();
                    // Whatever this plugin had open is closed first, so the wait below is only
                    // for someone else's hold on the camera.
                    provider.unbindAll();
                    CameraManager manager = (CameraManager) context.getSystemService(Context.CAMERA_SERVICE);
                    int mine = ++opening;
                    whenFree(manager, backCamera(manager), () -> {
                        // Closed while it waited: the camera stays shut.
                        if (mine != opening) {
                            call.reject("The camera closed", "closed");
                            return;
                        }
                        try {
                            bind(call);
                        } catch (Exception e) {
                            failed(call, e);
                        }
                    });
                } catch (Exception e) {
                    failed(call, e);
                }
            },
            ContextCompat.getMainExecutor(context)
        );
    }

    private void failed(PluginCall call, Exception e) {
        Logger.error(TAG, "The camera didn't open", e);
        shut();
        call.reject("The camera didn't open: " + e.getMessage(), "failed");
    }

    /** The longest the camera is waited for while someone else holds it. */
    private static final long FREE_WAIT_MS = 3000;

    /**
     * Run `then` once the camera is free. The web view's own camera (the scanner's, until the
     * option was turned on) lets go a moment after the page stops it; opened before that, Android
     * evicts it, and on the emulator that left the camera service stuck [ran, 21 Nov 2026]. Not
     * free within {@link #FREE_WAIT_MS}: opened anyway.
     */
    private void whenFree(CameraManager manager, String cameraId, Runnable then) {
        if (cameraId == null) {
            then.run();
            return;
        }
        long asked = System.nanoTime();
        boolean[] done = { false };
        CameraManager.AvailabilityCallback[] holder = new CameraManager.AvailabilityCallback[1];
        Runnable go = () -> {
            if (done[0]) return;
            done[0] = true;
            manager.unregisterAvailabilityCallback(holder[0]);
            long waited = (System.nanoTime() - asked) / 1_000_000;
            if (waited > 50) Logger.info(TAG, "Waited " + waited + " ms for the camera to be free");
            then.run();
        };
        holder[0] = new CameraManager.AvailabilityCallback() {
            @Override
            public void onCameraAvailable(String id) {
                if (id.equals(cameraId)) go.run();
            }
        };
        // Registering reports each camera's state now, then every change.
        manager.registerAvailabilityCallback(holder[0], main);
        main.postDelayed(go, FREE_WAIT_MS);
    }

    @SuppressWarnings("unchecked")
    private void bind(PluginCall call) throws Exception {
        String lensAsked = call.getString("lens", "auto");
        int fpsAsked = call.getInt("fps", 30);
        int width = Math.max(320, call.getInt("width", 1920));
        int height = Math.max(240, call.getInt("height", 1080));

        CameraManager manager = (CameraManager) getContext().getSystemService(Context.CAMERA_SERVICE);
        String cameraId = backCamera(manager);
        if (cameraId == null) throw new IllegalStateException("this phone has no back camera");
        CameraCharacteristics logical = manager.getCameraCharacteristics(cameraId);

        Opened o = new Opened();
        o.cameraId = cameraId;
        o.lensAsked = lensAsked;
        o.lenses = lenses(manager, logical);
        o.lens = "auto";
        if (!"auto".equals(lensAsked)) {
            for (Lens l : o.lenses) {
                if (lensAsked.equals(l.name)) {
                    o.lens = l.name;
                    o.physicalId = l.id;
                }
            }
            // The main lens, the scanner's default, on a phone that doesn't list its lenses is the
            // camera as Android presents it: nothing to say about that.
            if (o.physicalId == null && !("main".equals(lensAsked) && o.lenses.isEmpty())) o.lensNote = "This phone doesn't offer that lens by itself, so the camera is choosing the lens.";
        }
        CameraCharacteristics chosen = o.physicalId != null ? manager.getCameraCharacteristics(o.physicalId) : logical;
        Float nearest = chosen.get(CameraCharacteristics.LENS_INFO_MINIMUM_FOCUS_DISTANCE);
        Float hyperfocal = chosen.get(CameraCharacteristics.LENS_INFO_HYPERFOCAL_DISTANCE);
        o.nearestDiopters = nearest == null ? 0 : nearest;
        o.equivalent = equivalent(chosen);
        o.hyperfocalDiopters = hyperfocal == null ? 0 : hyperfocal;
        o.fpsAsked = fpsAsked;
        o.fpsRanges = logical.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
        o.fpsRange = pickRate(o.fpsRanges, fpsAsked);
        // Focus regions are given in the camera's own active array (the logical camera's: the line
        // follows only the camera as Android presents it, `lineFocusWhy`).
        android.graphics.Rect array = logical.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
        Integer afRegions = logical.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AF);
        o.arrayWidth = array == null ? 0 : array.width();
        o.arrayHeight = array == null ? 0 : array.height();
        o.afRegions = afRegions == null ? 0 : afRegions;
        Integer calibration = chosen.get(CameraCharacteristics.LENS_INFO_FOCUS_DISTANCE_CALIBRATION);
        o.focusCalibrated = calibration != null && calibration != CameraMetadata.LENS_INFO_FOCUS_DISTANCE_CALIBRATION_UNCALIBRATED;

        finder.stop();
        frames.clear();
        handedReset = true;
        synchronized (arrivals) {
            arrivalCount = 0;
        }
        focusMode = "continuous";
        focusDistance = 0;
        torchLevel = 0;
        exposureIndex = 0;
        exposureWrites = 0;
        binding++;
        lineFocusAsked = Boolean.TRUE.equals(call.getBoolean("lineFocus", false));
        forgetLine();
        lineMoves = 0;
        captures.clear();
        sentRects.clear();
        scalerCrop = null;
        frameShape = null;
        interopWrites = 0;
        pointStarted = false;

        CameraSelector.Builder chosenCamera = new CameraSelector.Builder().requireLensFacing(CameraSelector.LENS_FACING_BACK);
        if (o.physicalId != null) chosenCamera.setPhysicalCameraId(o.physicalId);
        selector = chosenCamera.build();

        // Both streams 16:9, so the preview and the frames the scanner reads show the same view.
        ResolutionSelector frameSize = new ResolutionSelector.Builder()
            .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
            .setResolutionStrategy(new ResolutionStrategy(new Size(Math.max(width, height), Math.min(width, height)), ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER))
            .setAllowedResolutionMode(ResolutionSelector.PREFER_HIGHER_RESOLUTION_OVER_CAPTURE_RATE)
            .build();
        ResolutionSelector previewSize = new ResolutionSelector.Builder().setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY).build();

        Preview.Builder previewBuilder = new Preview.Builder().setResolutionSelector(previewSize);
        ImageAnalysis.Builder analysisBuilder = new ImageAnalysis.Builder()
            .setResolutionSelector(frameSize)
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
            .setTargetRotation(rotation());
        Camera2Interop.Extender<Preview> previewExtras = new Camera2Interop.Extender<>(previewBuilder);
        if (o.fpsRange != null) {
            // The capture rate, with the exposure held under it. An ordinary session only: 120 and
            // 240 are high-speed video sessions, which can't feed the scanner frames.
            previewExtras.setCaptureRequestOption(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, o.fpsRange);
            new Camera2Interop.Extender<>(analysisBuilder).setCaptureRequestOption(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, o.fpsRange);
        }
        // Which lens the phone is using for each frame: whether "Automatic" changes lens up close
        // is the phone maker's choice, so it is reported, never assumed. And what the camera says
        // of each frame (its focus and exposure), kept with the frame (LineFocus.Captures).
        activePhysicalId = null;
        previewExtras.setSessionCaptureCallback(
            new CameraCaptureSession.CaptureCallback() {
                @Override
                public void onCaptureCompleted(CameraCaptureSession s, CaptureRequest request, TotalCaptureResult result) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) activePhysicalId = result.get(CaptureResult.LOGICAL_MULTI_CAMERA_ACTIVE_PHYSICAL_ID);
                    noteCapture(request, result);
                }
            }
        );
        preview = previewBuilder.build();
        analysis = analysisBuilder.build();
        analysis.setAnalyzer(cameraThread, this::keep);

        showPreview(call.getObject("rect"));
        camera = provider.bindToLifecycle(getActivity(), selector, preview, analysis);
        preview.setSurfaceProvider(previewView.getSurfaceProvider());
        watchExposure();
        opened = o;
        watchRotation();
        int mine = ++session;
        main.postDelayed(() -> reopenIfSilent(mine, 1), SILENT_MS);
        call.resolve(describe());
    }

    /** How long a camera may deliver nothing after opening before it is opened again: longer than CameraX's own retries take. */
    private static final long SILENT_MS = 12000;

    /**
     * A camera that was bound and still delivers no frame after CameraX's own retries (seen on
     * the emulator when the open timed out for good) is bound again, twice at most.
     */
    private void reopenIfSilent(int mine, int attempt) {
        if (mine != session || camera == null || provider == null || getActivity().isFinishing()) return;
        // The app is away: nothing is expected until it's back, and the camera starts again by itself.
        if (!getActivity().getLifecycle().getCurrentState().isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)) {
            main.postDelayed(() -> reopenIfSilent(mine, attempt), SILENT_MS);
            return;
        }
        synchronized (arrivals) {
            if (arrivalCount > 0) return;
        }
        Logger.warn(TAG, "The camera delivered no frame; opening it again (" + attempt + ")");
        try {
            provider.unbindAll();
            // Settings asked of the last binding end with it; the exposure it took goes back on as this one opens.
            binding++;
            exposureWrites = 0;
            interopWrites = 0;
            pointStarted = false;
            camera = provider.bindToLifecycle(getActivity(), selector, preview, analysis);
            preview.setSurfaceProvider(previewView.getSurfaceProvider());
            watchExposure();
            // A new binding has no focus region: the next frame with a card sends it again.
            forgetLine();
        } catch (RuntimeException e) {
            Logger.warn(TAG, "Opening the camera again: " + e.getMessage());
        }
        if (attempt < 2) main.postDelayed(() -> reopenIfSilent(mine, attempt + 1), SILENT_MS);
    }

    /** Close the camera, take the preview away and give the web view its ground back. */
    private void shut() {
        if (displayListener != null) {
            ((DisplayManager) getContext().getSystemService(Context.DISPLAY_SERVICE)).unregisterDisplayListener(displayListener);
            displayListener = null;
        }
        finder.stop();
        if (analysis != null) analysis.clearAnalyzer();
        if (provider != null) {
            try {
                provider.unbindAll();
            } catch (RuntimeException e) {
                Logger.warn(TAG, "Closing the camera: " + e.getMessage());
            }
        }
        unwatchExposure();
        session++;
        binding++;
        opening++;
        forgetLine();
        captures.clear();
        interopWrites = 0;
        camera = null;
        preview = null;
        analysis = null;
        opened = null;
        frames.clear();
        if (!reader.isShutdown()) reader.execute(() -> syntheticFrame = null);
        WebView web = bridge.getWebView();
        if (previewView != null) {
            ViewGroup parent = (ViewGroup) previewView.getParent();
            if (parent != null) parent.removeView(previewView);
            previewView = null;
        }
        if (outlineView != null) {
            ViewGroup parent = (ViewGroup) outlineView.getParent();
            if (parent != null) parent.removeView(outlineView);
            outlineView = null;
        }
        web.setBackgroundColor(ground());
    }

    /** The web view's own ground (capacitor.config.ts), put back when the camera closes. */
    private int ground() {
        try {
            String color = bridge.getConfig().getBackgroundColor();
            if (color != null) return WebColor.parseColor(color);
        } catch (RuntimeException e) {
            // Falls through to Night table's ground.
        }
        return 0xff0b0c0e;
    }

    private void showPreview(JSObject rect) {
        WebView web = bridge.getWebView();
        if (previewView == null) {
            previewView = new PreviewView(getContext());
            // A view in the page's own window (not a separate surface), so it sits behind the
            // web view like any other view and turns with it.
            previewView.setImplementationMode(PreviewView.ImplementationMode.COMPATIBLE);
            previewView.setScaleType(PreviewView.ScaleType.FILL_CENTER);
            previewView.setBackgroundColor(Color.BLACK);
            previewView.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            ((ViewGroup) web.getParent()).addView(previewView, 0, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        if (outlineView == null) {
            // Over the preview, under the web view: the app's own finder draws the card's outline here.
            outlineView = new CardOutlineView(getContext());
            outlineView.show(outlineWanted);
            ViewGroup parent = (ViewGroup) web.getParent();
            parent.addView(outlineView, parent.indexOfChild(previewView) + 1, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        place(rect);
        web.setBackgroundColor(Color.TRANSPARENT);
    }

    /** Put the preview where the page's camera box is. Without a usable box it fills the web view. */
    private void place(JSObject rect) {
        if (previewView == null) return;
        WebView web = bridge.getWebView();
        ViewGroup.LayoutParams lp = previewView.getLayoutParams();
        double viewWidth = rect == null ? 0 : rect.optDouble("viewWidth", 0);
        double w = rect == null ? 0 : rect.optDouble("width", 0);
        double h = rect == null ? 0 : rect.optDouble("height", 0);
        if (viewWidth <= 0 || w <= 0 || h <= 0 || web.getWidth() <= 0) {
            lp.width = ViewGroup.LayoutParams.MATCH_PARENT;
            lp.height = ViewGroup.LayoutParams.MATCH_PARENT;
            previewView.setTranslationX(0);
            previewView.setTranslationY(0);
        } else {
            double k = web.getWidth() / viewWidth;
            lp.width = (int) Math.round(w * k);
            lp.height = (int) Math.round(h * k);
            previewView.setTranslationX(web.getLeft() + (float) (rect.optDouble("x", 0) * k));
            previewView.setTranslationY(web.getTop() + (float) (rect.optDouble("y", 0) * k));
        }
        previewView.setLayoutParams(lp);
        if (outlineView != null) {
            ViewGroup.LayoutParams olp = outlineView.getLayoutParams();
            olp.width = lp.width;
            olp.height = lp.height;
            outlineView.setLayoutParams(olp);
            outlineView.setTranslationX(previewView.getTranslationX());
            outlineView.setTranslationY(previewView.getTranslationY());
        }
    }

    private int rotation() {
        Display display = ViewCompat.getDisplay(bridge.getWebView());
        return display == null ? android.view.Surface.ROTATION_0 : display.getRotation();
    }

    /** The phone turned (also upside down, which changes no layout): frames stay upright. */
    private void watchRotation() {
        if (displayListener != null) return;
        displayListener = new DisplayManager.DisplayListener() {
            @Override
            public void onDisplayAdded(int id) {}

            @Override
            public void onDisplayRemoved(int id) {}

            @Override
            public void onDisplayChanged(int id) {
                if (analysis != null) analysis.setTargetRotation(rotation());
            }
        };
        ((DisplayManager) getContext().getSystemService(Context.DISPLAY_SERVICE)).registerDisplayListener(displayListener, main);
    }

    // ---- Lenses and capture rates ----

    /** The fastest capture rate asked of the camera. */
    private static final int MAX_FPS = 60;

    private static String backCamera(CameraManager manager) throws Exception {
        for (String id : manager.getCameraIdList()) {
            Integer facing = manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING);
            if (facing != null && facing == CameraMetadata.LENS_FACING_BACK) return id;
        }
        return null;
    }

    /** A lens's focal length as a 35 mm camera's, or 0 when the phone doesn't say. */
    private static float equivalent(CameraCharacteristics c) {
        float[] focal = c.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS);
        SizeF sensor = c.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE);
        if (focal == null || focal.length == 0 || sensor == null) return 0;
        double diagonal = Math.hypot(sensor.getWidth(), sensor.getHeight());
        return diagonal <= 0 ? 0 : (float) (focal[0] * 43.27 / diagonal);
    }

    /**
     * The lenses behind the back camera, named by how wide they see: under 20 mm (as a 35 mm
     * camera's) is the ultra-wide, over 40 mm the telephoto, and the one nearest 26 mm of the rest
     * is the main lens. A phone with one back lens, or one that doesn't list them, has none here.
     */
    static List<Lens> nameLenses(List<Lens> all) {
        List<Lens> named = new ArrayList<>();
        Lens ultra = null;
        Lens tele = null;
        Lens mainLens = null;
        for (Lens l : all) {
            if (l.equivalent <= 0) continue;
            if (l.equivalent < 20) {
                if (ultra == null || l.equivalent < ultra.equivalent) ultra = l;
            } else if (l.equivalent > 40) {
                if (tele == null || l.equivalent > tele.equivalent) tele = l;
            } else if (mainLens == null || Math.abs(l.equivalent - 26) < Math.abs(mainLens.equivalent - 26)) {
                mainLens = l;
            }
        }
        if (mainLens != null) {
            mainLens.name = "main";
            named.add(mainLens);
        }
        if (ultra != null) {
            ultra.name = "ultrawide";
            named.add(ultra);
        }
        if (tele != null) {
            tele.name = "telephoto";
            named.add(tele);
        }
        return named;
    }

    private static List<Lens> lenses(CameraManager manager, CameraCharacteristics logical) {
        List<Lens> all = new ArrayList<>();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return all;
        try {
            for (String id : logical.getPhysicalCameraIds()) all.add(new Lens(id, equivalent(manager.getCameraCharacteristics(id))));
        } catch (Exception e) {
            Logger.warn(TAG, "Couldn't list the lenses: " + e.getMessage());
        }
        return nameLenses(all);
    }

    /**
     * The exposure's frame-rate range for a capture rate: exactly that rate if the camera offers
     * it, else the range that tops out there with the highest floor, else the fastest range under
     * it. Null when the camera lists none.
     */
    static Range<Integer> pickRate(Range<Integer>[] ranges, int asked) {
        if (ranges == null) return null;
        // 30 or 60: anything faster is a high-speed session.
        int fps = Math.min(MAX_FPS, asked);
        Range<Integer> best = null;
        for (Range<Integer> r : ranges) {
            if (r.getUpper() > fps) continue;
            if (best == null || r.getUpper() > best.getUpper() || (r.getUpper().equals(best.getUpper()) && r.getLower() > best.getLower())) best = r;
        }
        return best;
    }

    // ---- Settings ----

    private void apply(PluginCall call) {
        CameraControl control = camera.getCameraControl();
        CameraInfo info = camera.getCameraInfo();
        // The exposure is checked first, so a refusal changes nothing else.
        Integer exposure = exposureAsked(call.getData(), info.getExposureState());
        List<ListenableFuture<?>> pending = new ArrayList<>();
        Double zoom = call.getDouble("zoom");
        if (zoom != null) {
            ZoomState z = info.getZoomState().getValue();
            float lo = z == null ? 1 : z.getMinZoomRatio();
            float hi = z == null ? 1 : z.getMaxZoomRatio();
            pending.add(control.setZoomRatio((float) Math.max(lo, Math.min(hi, zoom))));
        }
        Integer level = call.getInt("torchLevel");
        Boolean torch = call.getBoolean("torch");
        if (torch != null || level != null) {
            boolean on = torch != null ? torch : level > 0;
            Integer state = info.getTorchState().getValue();
            boolean lit = state != null && state == TorchState.ON;
            boolean strength = on && level != null && level > 0 && info.isTorchStrengthSupported();
            if (strength) torchLevel = Math.max(1, Math.min(info.getMaxTorchStrengthLevel(), level));
            if (strength && lit) {
                // Already lit: only the strength changes. Turning it on again would put the
                // strength back on and cancel this change (CameraX 1.6's TorchControl).
                pending.add(control.setTorchStrengthLevel(torchLevel));
            } else {
                // Turning it on applies the strength set here; that change itself isn't waited for,
                // since the turning on cancels it.
                if (strength) control.setTorchStrengthLevel(torchLevel);
                pending.add(control.enableTorch(on));
            }
        }
        String mode = call.getString("focusMode");
        Double distance = call.getDouble("focusDistance");
        if ("continuous".equals(mode)) {
            focusMode = "continuous";
            focusDistance = 0;
            pending.add(interop(Camera2CameraControl.from(control).clearCaptureRequestOptions()));
            // That cleared the focus region too: the next frame with a card sends it again.
            forgetLine();
        } else if ("manual".equals(mode) || distance != null) {
            if (opened.nearestDiopters <= 0) throw new IllegalStateException("this lens's focus can't be set by hand");
            // The page speaks metres; the camera, dioptres (1 / metres). Never nearer than the lens can.
            double metres = distance != null && distance > 0 ? distance : focusDistance > 0 ? focusDistance : 1 / opened.nearestDiopters;
            float diopters = (float) Math.max(0, Math.min(opened.nearestDiopters, 1 / metres));
            focusMode = "manual";
            focusDistance = diopters > 0 ? 1 / diopters : metres;
            // The lens held by hand replaces the focus region; it isn't moved while focus is held.
            forgetLine();
            // A tap-to-focus point under way would hold the lens itself; only then is it cancelled.
            if (pointStarted) {
                pointStarted = false;
                pending.add(control.cancelFocusAndMetering());
            }
            pending.add(
                interop(
                    Camera2CameraControl.from(control).setCaptureRequestOptions(
                        new CaptureRequestOptions.Builder()
                            .setCaptureRequestOption(CaptureRequest.CONTROL_AF_MODE, CameraMetadata.CONTROL_AF_MODE_OFF)
                            .setCaptureRequestOption(CaptureRequest.LENS_FOCUS_DISTANCE, diopters)
                            .build()
                    )
                )
            );
        }
        // Autofocus on the collector line of the card the finder sees, or not (LineFocus). Turned
        // off, a region in force goes at once; turned on, the next frame with a card sends one.
        Boolean line = call.getBoolean("lineFocus");
        if (line != null && line != lineFocusAsked) {
            lineFocusAsked = line;
            boolean had = lineRect != null;
            forgetLine();
            if (!line && had && "continuous".equals(focusMode)) pending.add(interop(Camera2CameraControl.from(control).clearCaptureRequestOptions()));
        }
        // The card held while its sheet is open, where the page found it (`lineQuad`, its corners as
        // shares of the frame): the app's finder rests then, so the page says where the card is.
        JSArray held = call.getArray("lineQuad");
        if (held != null) followPage(held, call.getDouble("lineAspect", 0.0));
        JSObject point = call.getObject("point");
        if (point != null && "continuous".equals(focusMode)) {
            Display display = ViewCompat.getDisplay(bridge.getWebView());
            if (display != null) {
                float x = (float) Math.max(0, Math.min(1, point.optDouble("x", 0.5)));
                float y = (float) Math.max(0, Math.min(1, point.optDouble("y", 0.5)));
                FocusMeteringAction action = new FocusMeteringAction.Builder(new DisplayOrientedMeteringPointFactory(display, info, 1f, 1f).createPoint(x, y), FocusMeteringAction.FLAG_AF).build();
                // Best effort, not waited for: it ends only once the lens has hunted, and a newer
                // point cancels it.
                if (info.isFocusMeteringSupported(action)) {
                    pointStarted = true;
                    control.startFocusAndMetering(action);
                }
            }
        }
        int mine = binding;
        ExposureWrite write = exposure != null ? setExposure(control, exposure, mine) : null;
        if (write != null) pending.add(write.future);
        settle(call, pending, write, mine);
    }

    // ---- Focus on the collector line ----

    /**
     * A region nobody has seen its card for this long is cleared: the finder at rest and no card
     * held, so nothing keeps it where the card is. Longer than a slow hold-and-read turn (a locate,
     * a cut and four crops read can take 2 to 3 s on a busy phone), so it never lapses mid-read.
     */
    static final long STALE_MS = 6000;

    /**
     * The finder's thread, after each frame: where the card it sees puts the focus region on the
     * sensor, worked out from this frame's own geometry, handed to the main thread, which alone
     * decides whether the region moves (LineFocus). Never waits.
     */
    private void lineSeen(double[] quad, int w, int h, ScannerFrames.Frame f, int loop) {
        Opened o = opened;
        if (!lineFocusAsked || o == null) return;
        double[] box = quad == null ? null : LineFocus.uprightBox(quad, w, h);
        int[] rect = null;
        if (box != null) {
            LineFocus.Capture c = captures.exact(f.timestamp);
            // Without this frame's own crop region just after it changed (a cropping zoom under
            // way), which one the frame was made from isn't known: it says nothing.
            if ((c == null || c.crop == null) && SystemClock.elapsedRealtime() - scalerCropAt < 500) return;
            rect = LineFocus.sensorRect(box, geometry(o, f.bufferWidth, f.bufferHeight, f.cropLeft, f.cropTop, f.cropWidth, f.cropHeight, f.rotation, c != null && c.crop != null ? c.crop : scalerCrop));
            // A card whose place on the sensor isn't known: this frame says nothing.
            if (rect == null) return;
        }
        lineSeenNext.set(new LineSeen(o, loop, box, rect));
        if (lineSeenPosted.compareAndSet(false, true)) {
            main.post(() -> {
                lineSeenPosted.set(false);
                LineSeen seen = lineSeenNext.getAndSet(null);
                // (Only a loop still running: one stopped since, its frame waiting here, can't move
                // or clear the region the held card has put in place; Codex re-check of #218.)
                if (seen != null && finder.isLoop(seen.loop)) considerLine(seen.opened, seen.box, seen.rect);
            });
        }
    }

    /**
     * The main thread: the card held while its sheet is open, its corners (x0, y0, …, top left as
     * printed first) as shares of the upright frame, as the page found it. The app's finder rests
     * then, and the held card's frames are the ones the collector line is read from (Codex review
     * of #218): the region follows it as it follows the finder's card. Mapped with the newest
     * frame's geometry: the turn or crop changing between the page's frame and that one moves the
     * region on the sensor, which the next frame's corners then put right.
     */
    private void followPage(JSArray held, double aspect) {
        Opened o = opened;
        int[] shape = frameShape;
        // While the finder runs it follows the card itself: a held card's corners arriving late,
        // after the sheet closed, are the card that was (Codex re-check of #218).
        if (!lineFocusAsked || o == null || shape == null || held.length() < 8 || finder.running()) return;
        // The page's frame and the newest aren't the same shape (the phone turned meanwhile): its
        // corners would land elsewhere on the sensor, and the next frame's are on their way.
        int uw = shape[6] % 180 == 0 ? shape[4] : shape[5];
        int uh = shape[6] % 180 == 0 ? shape[5] : shape[4];
        if (!(aspect > 0) || uh <= 0 || Math.abs(aspect - uw / (double) uh) > 0.02 * aspect) return;
        double[] quad = new double[8];
        for (int i = 0; i < 8; i++) quad[i] = held.optDouble(i, Double.NaN);
        double[] box = LineFocus.uprightBox(quad, 1, 1);
        if (box == null) return;
        int[] rect = LineFocus.sensorRect(box, geometry(o, shape[0], shape[1], shape[2], shape[3], shape[4], shape[5], shape[6], scalerCrop));
        if (rect == null) return;
        considerLine(o, box, rect);
    }

    private static LineFocus.Geometry geometry(Opened o, int bufferWidth, int bufferHeight, int cropLeft, int cropTop, int cropWidth, int cropHeight, int rotation, int[] crop) {
        return new LineFocus.Geometry(bufferWidth, bufferHeight, cropLeft, cropTop, cropWidth, cropHeight, rotation, o.arrayWidth, o.arrayHeight, crop);
    }

    /**
     * The main thread: a frame's card (its upright box and the region it puts on the sensor), or
     * none (null), from the finder's running loop or the page's held card. Every decision and
     * camera write happens here, and the follower is told only what is done: a frame the camera
     * can't take now (closed, focus held, a settings write settling) changes nothing, and the next
     * frame tries again.
     */
    private void considerLine(Opened o, double[] box, int[] rect) {
        if (camera == null || opened != o || !lineFocusAsked || lineFocusWhy(o) != null) return;
        if (interopWrites > 0) return;
        double[] at = rect == null ? null : new double[] { rect[0], rect[1], rect[2], rect[3] };
        double[] to = follower.decide(at, SystemClock.elapsedRealtime());
        if (to == null) return;
        Camera2CameraControl c2 = Camera2CameraControl.from(camera.getCameraControl());
        if (to == LineFocus.Follower.CLEAR_BOX) {
            if (lineRect == null) return;
            endLine();
            c2.clearCaptureRequestOptions();
            return;
        }
        // Only the region: the camera's own continuous autofocus mode (CameraX's) stays as it is,
        // and no focus scan is started or lens held (a FocusMeteringAction would do both). These
        // options are the only ones set this way while focus is its own: holding the lens by hand
        // replaces them (`apply`).
        MeteringRectangle region = new MeteringRectangle(rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1], MeteringRectangle.METERING_WEIGHT_MAX);
        lineRect = rect;
        lineBox = box;
        lineMoves++;
        sentRects.add(rect, SystemClock.elapsedRealtime());
        c2.setCaptureRequestOptions(new CaptureRequestOptions.Builder().setCaptureRequestOption(CaptureRequest.CONTROL_AF_REGIONS, new MeteringRectangle[] { region }).build());
        watchStale();
    }

    /** The main thread: check, after a while, that someone still sees the card the region is on. */
    private void watchStale() {
        if (staleWatch) return;
        staleWatch = true;
        main.postDelayed(this::checkStale, STALE_MS);
    }

    /**
     * The main thread: a region whose card nobody has seen for {@link #STALE_MS} (the finder at
     * rest or failed, and no card held on the sheet) is cleared, so the camera's own autofocus
     * meets the next card, rather than the region staying where the last one was.
     */
    private void checkStale() {
        staleWatch = false;
        if (lineRect == null || camera == null) return;
        long since = SystemClock.elapsedRealtime() - follower.cardAt();
        // (Not over a settings call's write still settling: clearing now would cancel it.)
        if (since < STALE_MS || interopWrites > 0) {
            staleWatch = true;
            main.postDelayed(this::checkStale, since < STALE_MS ? Math.max(100, STALE_MS - since) : 250);
            return;
        }
        boolean continuous = "continuous".equals(focusMode);
        forgetLine();
        if (continuous) Camera2CameraControl.from(camera.getCameraControl()).clearCaptureRequestOptions();
    }

    /**
     * A settings call's own `Camera2CameraControl` write: counted until it settles or
     * {@link #INTEROP_WAIT_MS} has passed, whichever is first, once, for this binding only.
     */
    private <T> ListenableFuture<T> interop(ListenableFuture<T> write) {
        int mine = binding;
        interopWrites++;
        boolean[] released = { false };
        Runnable release = () -> {
            if (released[0]) return;
            released[0] = true;
            if (mine == binding) interopWrites = Math.max(0, interopWrites - 1);
        };
        write.addListener(release, ContextCompat.getMainExecutor(getContext()));
        main.postDelayed(release, INTEROP_WAIT_MS);
        return write;
    }

    /** The main thread: the region in force is gone from now (the captures after it aren't on the line). */
    private void endLine() {
        lineRect = null;
        lineBox = null;
        sentRects.end(SystemClock.elapsedRealtime());
    }

    /** Whatever region was in force is gone (or replaced): forgotten, so the next frame with a card sends one again. */
    private void forgetLine() {
        endLine();
        follower.forget();
    }

    /**
     * Why autofocus can't follow the collector line on this camera, or null when it can. Only the
     * camera as Android presents it ("Automatic"): its regions are given in its own coordinates,
     * and for a lens chosen by itself (CameraX's physical camera) which camera's coordinates the
     * phone reads them in isn't documented [inferred], so a region could land beside the card.
     */
    private String lineFocusWhy(Opened o) {
        if (o.afRegions <= 0 || o.arrayWidth <= 0 || o.arrayHeight <= 0) return "This camera can't be told where to focus.";
        if (o.physicalId != null) return "Only with the lens on Automatic.";
        if (!"continuous".equals(focusMode)) return "Focus is held at a distance.";
        return null;
    }

    /**
     * The camera's capture thread: what it says of a frame (focus, exposure, and whether it asked
     * for and focused on a region sent for the line), kept to be matched with the frame by its
     * timestamp; and the crop region, for where frames lie on the sensor.
     */
    private void noteCapture(CaptureRequest request, TotalCaptureResult result) {
        android.graphics.Rect cropped = result.get(CaptureResult.SCALER_CROP_REGION);
        int[] crop = null;
        if (cropped != null) {
            int[] known = scalerCrop;
            if (known != null && known[0] == cropped.left && known[1] == cropped.top && known[2] == cropped.right && known[3] == cropped.bottom) crop = known;
            else {
                if (known != null) scalerCropAt = SystemClock.elapsedRealtime();
                scalerCrop = crop = new int[] { cropped.left, cropped.top, cropped.right, cropped.bottom };
            }
        }
        Long at = result.get(CaptureResult.SENSOR_TIMESTAMP);
        if (at == null) return;
        Integer af = result.get(CaptureResult.CONTROL_AF_STATE);
        Float diopters = result.get(CaptureResult.LENS_FOCUS_DISTANCE);
        Long exposure = result.get(CaptureResult.SENSOR_EXPOSURE_TIME);
        long now = SystemClock.elapsedRealtime();
        // Asked for, and what the camera says it used (it may trim or move a region); unknown where
        // its result doesn't say (Codex re-check of #218: the request alone isn't the camera's word).
        // The line's region this frame asked for, and whether the region the camera reports using
        // is that one, not merely another recent one (Codex re-check of #218).
        int[] asked = lineRegion(request.get(CaptureRequest.CONTROL_AF_REGIONS), now);
        MeteringRectangle[] used = result.get(CaptureResult.CONTROL_AF_REGIONS);
        Boolean confirmed = used == null ? null : asked != null && usedOn(used, asked);
        Opened o = opened;
        // In dioptres only where the lens says it is calibrated, at least roughly (Codex review of #218).
        float d = diopters == null || o == null || !o.focusCalibrated ? -1 : diopters;
        captures.note(at, new LineFocus.Capture(af == null ? -1 : af, d, exposure == null ? 0 : exposure, confirmed, asked != null, crop));
    }

    private static int[] rectOf(MeteringRectangle m) {
        return new int[] { m.getX(), m.getY(), m.getX() + m.getWidth(), m.getY() + m.getHeight() };
    }

    /** The region sent for the line (in force or just replaced) that one of a request's regions is, or null. */
    private int[] lineRegion(MeteringRectangle[] regions, long now) {
        if (regions == null) return null;
        for (MeteringRectangle m : regions) {
            if (m.getMeteringWeight() <= 0) continue;
            int[] sent = sentRects.match(rectOf(m), now);
            if (sent != null) return sent;
        }
        return null;
    }

    /** Whether the camera reports using `asked` (overlapping it by half or more). */
    private static boolean usedOn(MeteringRectangle[] used, int[] asked) {
        for (MeteringRectangle m : used) if (m.getMeteringWeight() > 0 && LineFocus.overlap(rectOf(m), asked) >= 0.5) return true;
        return false;
    }

    /** What the page is told of it (`describe`). */
    private JSObject lineFocusStatus(Opened o) {
        JSObject line = new JSObject();
        line.put("asked", lineFocusAsked);
        String why = lineFocusWhy(o);
        line.put("on", lineFocusAsked && why == null);
        if (lineFocusAsked && why != null) line.put("why", why);
        line.put("moves", lineMoves);
        double[] b = lineBox;
        if (b != null) {
            JSArray box = new JSArray();
            // As objects: JSONArray's put(double) throws for a value that isn't finite (these always are).
            for (double v : b) box.put((Object) (Math.round(v * 1000) / 1000.0));
            line.put("box", box);
        }
        return line;
    }

    /** How long a settings call waits for the camera to confirm a new exposure before counting it as taken. */
    static final long EXPOSURE_WAIT_MS = 1000;

    /** One exposure change from the page: it ends once, taken or refused. */
    private static final class ExposureWrite {
        ListenableFuture<Integer> future;
        /** End it as taken: the camera has it, but hasn't confirmed it within {@link #EXPOSURE_WAIT_MS}. */
        Runnable excuse;
    }

    /**
     * Ask the camera for this exposure index. Kept, to set again when the camera reopens, only once
     * the camera has taken it; a refused one puts the last one taken back, so what the page was
     * told stays true. A newer change cancels this one, and ends it as refused.
     */
    private ExposureWrite setExposure(CameraControl control, int index, int mine) {
        ExposureWrite w = new ExposureWrite();
        exposureWrites++;
        w.future = control.setExposureCompensationIndex(index);
        boolean[] ended = { false };
        java.util.function.Consumer<Boolean> end = took -> {
            if (ended[0] || mine != binding) return;
            ended[0] = true;
            exposureWrites--;
            if (camera == null) return;
            if (took) exposureIndex = index;
            else restoreExposure();
        };
        w.excuse = () -> end.accept(true);
        w.future.addListener(
            () -> {
                boolean took;
                try {
                    w.future.get();
                    took = true;
                } catch (Exception e) {
                    took = false;
                }
                end.accept(took);
            },
            ContextCompat.getMainExecutor(getContext())
        );
        return w;
    }

    /**
     * Resolve the call with the settings once the camera has taken every change, or reject it with
     * the first it refused. Heard on the main thread when each change lands, never waited for. A
     * camera closed (or another opened) meanwhile is said as closed, never described in its place.
     *
     * An exposure change is confirmed by CameraX only once the camera's auto-exposure has settled
     * at it, which a foil moving under a light can hold off indefinitely (Codex review of #210):
     * after {@link #EXPOSURE_WAIT_MS} it counts as taken (the camera is already using it), so the
     * scanner's start and its later settings never wait on it.
     */
    private void settle(PluginCall call, List<ListenableFuture<?>> pending, ExposureWrite exposure, int mine) {
        if (pending.isEmpty()) {
            call.resolve(describe());
            return;
        }
        int[] left = { pending.size() };
        boolean[] excused = { false };
        Runnable finish = () -> {
            if (camera == null || mine != binding) {
                call.reject("The camera closed", "closed");
                return;
            }
            for (ListenableFuture<?> done : pending) {
                // An excused exposure has its outcome, taken, whatever it does later; the rest are
                // done, and get() only reads how each ended.
                if (excused[0] && exposure != null && done == exposure.future) continue;
                try {
                    done.get();
                } catch (Exception e) {
                    call.reject("The camera refused that setting: " + e.getMessage(), "failed");
                    return;
                }
            }
            call.resolve(describe());
        };
        for (ListenableFuture<?> f : pending) {
            f.addListener(
                () -> {
                    if (excused[0] && exposure != null && f == exposure.future) return;
                    if (--left[0] == 0) finish.run();
                },
                ContextCompat.getMainExecutor(getContext())
            );
        }
        if (exposure != null) {
            main.postDelayed(
                () -> {
                    // Ended (or about to be heard ending) by itself, or the call is already answered.
                    if (exposure.future.isDone() || left[0] == 0) return;
                    excused[0] = true;
                    exposure.excuse.run();
                    if (--left[0] == 0) finish.run();
                },
                EXPOSURE_WAIT_MS
            );
        }
    }

    /**
     * The exposure compensation index a setting asks for (`exposure`, in EV), or null when it asks
     * for none. Throws when the value isn't a number or this camera's exposure can't be changed.
     */
    private static Integer exposureAsked(JSONObject data, ExposureState state) {
        if (!data.has("exposure")) return null;
        Object v = data.opt("exposure");
        if (!(v instanceof Number)) throw new IllegalArgumentException("the exposure isn't a number");
        if (!state.isExposureCompensationSupported()) throw new IllegalStateException("this camera's exposure can't be changed");
        Range<Integer> range = state.getExposureCompensationRange();
        Rational step = state.getExposureCompensationStep();
        return exposureIndex(((Number) v).doubleValue(), range.getLower(), range.getUpper(), step.getNumerator(), step.getDenominator());
    }

    /**
     * The exposure compensation index nearest `ev` on a camera whose index runs `lo` to `hi` in
     * steps of `num / den` EV, never outside that range.
     */
    static int exposureIndex(double ev, int lo, int hi, int num, int den) {
        if (Double.isNaN(ev) || Double.isInfinite(ev)) throw new IllegalArgumentException("the exposure isn't a number");
        if (num <= 0 || den <= 0 || lo > hi) throw new IllegalStateException("this camera's exposure can't be changed");
        long index = Math.round(ev * den / num);
        return (int) Math.max(lo, Math.min(hi, index));
    }

    /**
     * Set the exposure again each time the camera opens: CameraX puts it back to 0 whenever the
     * camera stops (the app away and back, a rebind), and the page isn't told. The main thread's.
     */
    private void watchExposure() {
        unwatchExposure();
        Camera c = camera;
        if (c == null || getActivity() == null) return;
        exposureWatch = state -> {
            if (camera == c && state.getType() == CameraState.Type.OPEN) restoreExposure();
        };
        exposureWatched = c;
        c.getCameraInfo().getCameraState().observe(getActivity(), exposureWatch);
    }

    /**
     * Put back the exposure the camera last took, where it has drifted from it (the camera reopened
     * at 0, or a change was refused), unless the page is changing it now: that change ends by
     * itself, and putting this back would cancel it. Only on an open camera; the watch puts it
     * back once the camera opens. Main thread.
     */
    private void restoreExposure() {
        Camera c = camera;
        if (c == null || exposureWrites > 0) return;
        CameraState state = c.getCameraInfo().getCameraState().getValue();
        if (state == null || state.getType() != CameraState.Type.OPEN) return;
        ExposureState ex = c.getCameraInfo().getExposureState();
        if (!ex.isExposureCompensationSupported() || ex.getExposureCompensationIndex() == exposureIndex) return;
        ListenableFuture<Integer> again = c.getCameraControl().setExposureCompensationIndex(exposureIndex);
        again.addListener(
            () -> {
                try {
                    again.get();
                } catch (Exception e) {
                    // A newer change from the page, or the camera closing: either way not this one's to say.
                    Logger.info(TAG, "Setting the exposure again: " + e.getMessage());
                }
            },
            ContextCompat.getMainExecutor(getContext())
        );
    }

    private void unwatchExposure() {
        if (exposureWatch != null && exposureWatched != null) exposureWatched.getCameraInfo().getCameraState().removeObserver(exposureWatch);
        exposureWatch = null;
        exposureWatched = null;
    }

    /** What was asked for, what the phone gave, what it can do and how it's set now. */
    private JSObject describe() {
        Opened o = opened;
        CameraInfo info = camera.getCameraInfo();
        JSObject ret = new JSObject();
        ret.put("binary", binary);
        ret.put("lensAsked", o.lensAsked);
        ret.put("lens", o.lens);
        if (o.lensNote != null) ret.put("lensNote", o.lensNote);
        ret.put("cameraId", o.cameraId);
        if (o.physicalId != null) ret.put("physicalId", o.physicalId);
        String active = activePhysicalId;
        if (active != null) {
            ret.put("activePhysicalId", active);
            for (Lens l : o.lenses) if (active.equals(l.id)) ret.put("activeLens", l.name);
        }
        JSArray lenses = new JSArray();
        for (Lens l : o.lenses) {
            JSObject lens = new JSObject();
            lens.put("lens", l.name);
            lens.put("equivalent", Math.round(l.equivalent));
            lenses.put(lens);
        }
        ret.put("lenses", lenses);
        ret.put("fpsAsked", o.fpsAsked);
        if (o.fpsRange != null) ret.put("fpsRange", range(o.fpsRange));
        JSArray ranges = new JSArray();
        if (o.fpsRanges != null) for (Range<Integer> r : o.fpsRanges) ranges.put(range(r));
        ret.put("fpsRanges", ranges);
        double fps = measuredRate();
        if (fps > 0) ret.put("fps", Math.round(fps * 10) / 10.0);
        ResolutionInfo size = analysis == null ? null : analysis.getResolutionInfo();
        if (size != null) {
            boolean turned = size.getRotationDegrees() % 180 != 0;
            Size s = size.getResolution();
            ret.put("width", turned ? s.getHeight() : s.getWidth());
            ret.put("height", turned ? s.getWidth() : s.getHeight());
        }
        ZoomState z = info.getZoomState().getValue();
        if (z != null) {
            ret.put("zoom", z.getZoomRatio());
            ret.put("zoomMin", z.getMinZoomRatio());
            ret.put("zoomMax", z.getMaxZoomRatio());
        }
        ret.put("hasTorch", info.hasFlashUnit());
        Integer torch = info.getTorchState().getValue();
        ret.put("torch", torch != null && torch == TorchState.ON);
        // How many strengths the torch has: 1 is on or off only.
        int levels = info.hasFlashUnit() ? (info.isTorchStrengthSupported() ? info.getMaxTorchStrengthLevel() : 1) : 0;
        ret.put("torchLevels", levels);
        // The strength the torch is at (the phone's own until one is chosen), where it has strengths.
        Integer strength = levels > 1 ? info.getTorchStrengthLevel().getValue() : null;
        if (strength != null && strength > 0) ret.put("torchLevel", strength);
        else if (torchLevel > 0) ret.put("torchLevel", torchLevel);
        ret.put("exposure", exposureStatus(info.getExposureState()));
        ret.put("focusMode", focusMode);
        if (focusDistance > 0) ret.put("focusDistance", focusDistance);
        // With the nearest focus, how near a card is can be estimated (web/src/scanner/closer.ts).
        if (o.equivalent > 0) ret.put("equivalent", Math.round(o.equivalent * 10) / 10.0);
        if (o.nearestDiopters > 0) {
            // In metres: from as near as the lens focuses to where everything beyond is sharp.
            ret.put("focusNearest", 1.0 / o.nearestDiopters);
            ret.put("focusFarthest", o.hyperfocalDiopters > 0 ? 1.0 / o.hyperfocalDiopters : 10.0);
        }
        ret.put("finder", finderStatus());
        ret.put("lineFocus", lineFocusStatus(o));
        return ret;
    }

    /**
     * The exposure compensation, in EV and as the camera counts it: whether it can be changed, its
     * range, its step (also as the camera's fraction) and where it is now.
     */
    private static JSObject exposureStatus(ExposureState state) {
        JSObject e = new JSObject();
        Rational step = state.getExposureCompensationStep();
        boolean supported = state.isExposureCompensationSupported() && step.getNumerator() > 0 && step.getDenominator() > 0;
        e.put("supported", supported);
        if (!supported) return e;
        Range<Integer> range = state.getExposureCompensationRange();
        double ev = step.doubleValue();
        int index = state.getExposureCompensationIndex();
        e.put("index", index);
        e.put("minIndex", range.getLower());
        e.put("maxIndex", range.getUpper());
        JSArray fraction = new JSArray();
        fraction.put(step.getNumerator());
        fraction.put(step.getDenominator());
        e.put("stepRational", fraction);
        e.put("step", ev);
        e.put("min", range.getLower() * ev);
        e.put("max", range.getUpper() * ev);
        e.put("ev", index * ev);
        return e;
    }

    private static JSArray range(Range<Integer> r) {
        JSArray a = new JSArray();
        a.put(r.getLower());
        a.put(r.getUpper());
        return a;
    }

    // ---- Frames ----

    /** The camera thread: note the frame's arrival, and keep it if the page is asking for frames. */
    private void keep(ImageProxy image) {
        try {
            long now = System.nanoTime();
            synchronized (arrivals) {
                arrivals[arrivalCount % arrivals.length] = now;
                arrivalCount++;
            }
            if (System.currentTimeMillis() > wantedUntil) return;
            ImageProxy.PlaneProxy[] planes = image.getPlanes();
            if (planes.length < 3) return;
            android.graphics.Rect crop = image.getCropRect();
            frames.put(
                planes[0].getBuffer(),
                planes[1].getBuffer(),
                planes[2].getBuffer(),
                planes[0].getRowStride(),
                planes[1].getRowStride(),
                planes[1].getPixelStride(),
                crop.left,
                crop.top,
                crop.width(),
                crop.height(),
                image.getImageInfo().getRotationDegrees(),
                image.getWidth(),
                image.getHeight(),
                image.getImageInfo().getTimestamp()
            );
            noteShape(image.getWidth(), image.getHeight(), crop, image.getImageInfo().getRotationDegrees());
        } catch (RuntimeException e) {
            Logger.warn(TAG, "A camera frame was dropped: " + e.getMessage());
        } finally {
            image.close();
        }
    }

    /** The camera thread: the newest frame's buffer size, crop and turn (`frameShape`), kept anew only when they change. */
    private void noteShape(int w, int h, android.graphics.Rect crop, int rotation) {
        int[] s = frameShape;
        int turn = ((rotation % 360) + 360) % 360;
        if (s != null && s[0] == w && s[1] == h && s[2] == crop.left && s[3] == crop.top && s[4] == crop.width() && s[5] == crop.height() && s[6] == turn) return;
        frameShape = new int[] { w, h, crop.left, crop.top, crop.width(), crop.height(), turn };
    }

    /** Frames a second over the last arrivals (up to 32), or 0 before there are two. */
    private double measuredRate() {
        synchronized (arrivals) {
            int n = Math.min(arrivalCount, arrivals.length);
            if (n < 2) return 0;
            long newest = arrivals[(arrivalCount - 1) % arrivals.length];
            long oldest = arrivals[(arrivalCount - n) % arrivals.length];
            // Nothing for a second: the camera has stopped (the app was away).
            if (System.nanoTime() - newest > 1_000_000_000L || newest <= oldest) return 0;
            return (n - 1) * 1e9 / (newest - oldest);
        }
    }

    private static final class Failure extends Exception {
        final String code;

        Failure(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    /** One reply: the header's fields and the bytes, with room for the header left in front. */
    private static final class Reply {
        byte[] bytes;
        int length;
        int width;
        int height;
        int fullWidth;
        int fullHeight;
        long seq;
        int format;
        float convertMs;
        float waitMs;
        double sentAt;
        /** The app's card finder on this frame (NativeFinder.STATE_*), and what it found. */
        int finderState;
        double[] quad;
        float vote;
        float findMs;
        int passes;
        float ageMs;
        /** The sensor's timestamp of the frame, whose capture is looked up as the reply is written (LineFocus.Captures), or 0. */
        long timestamp;
    }

    /** The reader thread: make the frame or region a request asks for. */
    private Reply render(JSONObject q) throws Failure, InterruptedException {
        boolean region = "region".equals(q.optString("op"));
        long waitStart = System.nanoTime();
        if (handedReset) {
            handedReset = false;
            handed = 0;
        }
        // The frame the app's own finder looked at last, with the card's corners on it: the page
        // asks for these (`found`) while the finder runs, rather than a frame scaled again here.
        if (!region && q.optBoolean("found") && !q.optBoolean("synthetic") && finder.running()) {
            if (opened == null) throw new Failure("closed", "The camera isn't open");
            NativeFinder.Snapshot snap = finder.take(handed, 1500, HEADER);
            if (snap != null) {
                handed = snap.seq;
                return replyOf(snap, waitStart);
            }
            // Stopped meanwhile (it failed): a plain frame, which says so.
            if (finder.running()) throw new Failure("no-frame", "The camera has no frame yet");
        }
        return renderFrame(q, region, waitStart);
    }

    /** The finder's snapshot as a reply: its pixels are already the frame's, at the finder's size. */
    private Reply replyOf(NativeFinder.Snapshot snap, long waitStart) {
        long now = System.nanoTime();
        Reply r = new Reply();
        r.bytes = snap.bytes;
        r.length = snap.bytes.length;
        r.width = snap.width;
        r.height = snap.height;
        r.fullWidth = snap.fullWidth;
        r.fullHeight = snap.fullHeight;
        r.seq = snap.seq;
        r.format = FORMAT_RGBA;
        r.convertMs = (float) snap.convertMs;
        r.waitMs = (now - waitStart) / 1e6f;
        r.finderState = snap.state;
        r.quad = snap.quad;
        r.vote = (float) snap.vote;
        r.findMs = (float) snap.ms;
        r.passes = snap.passes;
        r.ageMs = (now - snap.takenAt) / 1e6f;
        r.timestamp = snap.timestamp;
        r.sentAt = System.currentTimeMillis();
        return r;
    }

    /**
     * A frame or region scaled and converted here, holding the frame taken last in place
     * (`lockPinned`) while it's read, but not while waiting for the camera.
     */
    private Reply renderFrame(JSONObject q, boolean region, long waitStart) throws Failure, InterruptedException {
        if (q.optBoolean("synthetic")) {
            // A made-up frame the size of the one asked for, so the crossing can be timed with no
            // camera (Scan settings, "Time the camera's frames", where the camera gives none).
            return convert(q, region, waitStart, synthetic(q.optInt("fullWidth", 3840), q.optInt("fullHeight", 2160)));
        }
        if (opened == null) throw new Failure("closed", "The camera isn't open");
        wantedUntil = System.currentTimeMillis() + 1000;
        // While the finder runs it takes the camera's frames: a region or plain frame is cut from
        // the one it took last, never taken from under it. Otherwise this thread takes them.
        boolean takes = !region && !finder.running();
        ScannerFrames.Frame taken = takes ? frames.next(1500) : null;
        if (takes && taken == null) throw new Failure("no-frame", "The camera has no frame yet");
        long takenSeq = taken == null ? 0 : taken.seq;
        frames.lockPinned();
        try {
            ScannerFrames.Frame f = frames.pinned();
            // The finder started meanwhile and took a newer one: this one may be overwritten.
            if (f == null || (taken != null && (f != taken || f.seq != takenSeq))) throw new Failure("no-frame", "The camera has no frame yet");
            return convert(q, region, waitStart, f);
        } finally {
            frames.unlockPinned();
        }
    }

    private Reply convert(JSONObject q, boolean region, long waitStart, ScannerFrames.Frame f) throws Failure {
        long start = System.nanoTime();
        int uw = f.uprightWidth();
        int uh = f.uprightHeight();
        double rx = 0;
        double ry = 0;
        double rw = uw;
        double rh = uh;
        double scale;
        if (region) {
            // The region as fractions of the frame, so the page needn't know the full size.
            rx = Math.max(0, Math.min(1, q.optDouble("x", 0))) * uw;
            ry = Math.max(0, Math.min(1, q.optDouble("y", 0))) * uh;
            rw = Math.min(uw - rx, Math.max(0, q.optDouble("w", 1)) * uw);
            rh = Math.min(uh - ry, Math.max(0, q.optDouble("h", 1)) * uh);
            if (rw < 1 || rh < 1) throw new Failure("bad-region", "That region is outside the frame");
            double maxSide = q.optDouble("maxSide", 0);
            scale = maxSide > 0 ? Math.min(1, maxSide / Math.max(rw, rh)) : 1;
        } else {
            double shortSide = q.optDouble("shortSide", 640);
            scale = Math.min(1, shortSide / Math.min(uw, uh));
        }
        int outW = Math.max(1, (int) Math.round(rw * scale));
        int outH = Math.max(1, (int) Math.round(rh * scale));
        if ((long) outW * outH > MAX_PIXELS) throw new Failure("too-large", "That is more of the frame than one reply carries");
        Reply r = new Reply();
        r.width = outW;
        r.height = outH;
        r.fullWidth = uw;
        r.fullHeight = uh;
        r.seq = f.seq;
        r.timestamp = f.timestamp;
        r.bytes = new byte[HEADER + outW * outH * 4];
        ScannerFrames.toRgba(f, rx, ry, rw, rh, outW, outH, r.bytes, HEADER);
        r.length = r.bytes.length;
        r.format = FORMAT_RGBA;
        if ("jpeg".equals(q.optString("format"))) {
            Bitmap bitmap = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888);
            bitmap.copyPixelsFromBuffer(ByteBuffer.wrap(r.bytes, HEADER, outW * outH * 4));
            ByteArrayOutputStream jpeg = new ByteArrayOutputStream(outW * outH / 4 + HEADER);
            jpeg.write(r.bytes, 0, HEADER);
            bitmap.compress(Bitmap.CompressFormat.JPEG, Math.max(1, Math.min(100, q.optInt("quality", 90))), jpeg);
            bitmap.recycle();
            r.bytes = jpeg.toByteArray();
            r.length = r.bytes.length;
            r.format = FORMAT_JPEG;
        }
        long done = System.nanoTime();
        r.waitMs = (start - waitStart) / 1e6f;
        r.convertMs = (done - start) / 1e6f;
        r.finderState = finder.failure() != null ? NativeFinder.STATE_FAILED : NativeFinder.STATE_OFF;
        r.sentAt = System.currentTimeMillis();
        return r;
    }

    private ScannerFrames.Frame syntheticFrame;

    /** A grey ramp as the camera would deliver it: landscape, a quarter turn from upright. */
    private ScannerFrames.Frame synthetic(int width, int height) {
        int w = Math.max(320, Math.min(3840, Math.max(width, height)));
        int h = Math.max(240, Math.min(2160, Math.min(width, height)));
        ScannerFrames.Frame f = syntheticFrame;
        if (f != null && f.cropWidth == w && f.cropHeight == h) return f;
        f = new ScannerFrames.Frame();
        f.y = new byte[w * h];
        for (int i = 0; i < f.y.length; i++) f.y[i] = (byte) ((i % w) * 255 / w);
        // Chroma as phones deliver it: one byte pair for each two-by-two block, interleaved.
        f.u = new byte[w * (h / 2)];
        java.util.Arrays.fill(f.u, (byte) 128);
        f.v = f.u;
        f.yRowStride = w;
        f.uvRowStride = w;
        f.uvPixelStride = 2;
        f.cropWidth = w;
        f.cropHeight = h;
        f.rotation = 90;
        f.seq = 1;
        syntheticFrame = f;
        return f;
    }

    private static ByteBuffer header(byte[] bytes, int id, int status) {
        ByteBuffer h = ByteBuffer.wrap(bytes, 0, HEADER).order(ByteOrder.LITTLE_ENDIAN);
        h.putInt(id);
        h.putInt(status);
        return h;
    }

    /** The reader thread: answer a request from the binary channel with one ArrayBuffer. */
    private void answer(String text, JavaScriptReplyProxy reply) {
        int id = 0;
        byte[] out;
        try {
            JSONObject q = new JSONObject(text);
            id = q.optInt("id");
            Reply r;
            try {
                r = render(q);
            } catch (OutOfMemoryError e) {
                throw new Failure("too-large", "There isn't the memory for that much of the frame");
            }
            ByteBuffer h = header(r.bytes, id, 0);
            h.putInt(r.width).putInt(r.height).putInt(r.fullWidth).putInt(r.fullHeight).putInt((int) r.seq).putInt(r.format);
            h.putDouble(r.sentAt).putFloat(r.convertMs).putFloat(r.waitMs);
            h.putInt(r.finderState).putFloat(r.vote);
            for (int i = 0; i < 8; i++) h.putFloat(r.quad == null ? Float.NaN : (float) r.quad[i]);
            // What the camera said of the frame, looked up last, by when its result has most likely come.
            h.putFloat(r.findMs).putInt(r.passes).putFloat(r.ageMs).putInt(LineFocus.pack(r.timestamp == 0 ? null : captures.exact(r.timestamp)));
            out = r.bytes;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return;
        } catch (Exception e) {
            // Status 1, and the reason as "code: message" after the header.
            String code = e instanceof Failure ? ((Failure) e).code : "failed";
            byte[] message = (code + ": " + e.getMessage()).getBytes(StandardCharsets.UTF_8);
            out = new byte[HEADER + message.length];
            header(out, id, 1);
            System.arraycopy(message, 0, out, HEADER, message.length);
        }
        byte[] bytes = out;
        main.post(() -> {
            try {
                reply.postMessage(bytes);
            } catch (RuntimeException e) {
                Logger.warn(TAG, "A camera frame didn't reach the page: " + e.getMessage());
            }
        });
    }

    /** The same over a plugin call, the bytes as base64. */
    private void ask(PluginCall call, String op) {
        JSONObject q = call.getData();
        reader.execute(() -> {
            try {
                q.put("op", op);
                Reply r;
                try {
                    r = render(q);
                } catch (OutOfMemoryError e) {
                    throw new Failure("too-large", "There isn't the memory for that much of the frame");
                }
                JSObject ret = new JSObject();
                String data;
                try {
                    data = Base64.encodeToString(r.bytes, HEADER, r.length - HEADER, Base64.NO_WRAP);
                } catch (OutOfMemoryError e) {
                    throw new Failure("too-large", "There isn't the memory for that much of the frame");
                }
                ret.put("width", r.width);
                ret.put("height", r.height);
                ret.put("fullWidth", r.fullWidth);
                ret.put("fullHeight", r.fullHeight);
                ret.put("seq", r.seq);
                ret.put("format", r.format == FORMAT_JPEG ? "jpeg" : "rgba");
                ret.put("convertMs", r.convertMs);
                ret.put("waitMs", r.waitMs);
                JSObject found = new JSObject();
                found.put("state", r.finderState);
                if (r.quad != null) found.put("quad", quadOf(r.quad));
                found.put("vote", r.vote);
                found.put("ms", r.findMs);
                found.put("passes", r.passes);
                found.put("ageMs", r.ageMs);
                ret.put("finder", found);
                // The header's last four bytes, as one number (LineFocus.pack).
                ret.put("capture", LineFocus.pack(r.timestamp == 0 ? null : captures.exact(r.timestamp)));
                ret.put("data", data);
                // After the base64 is made, so the page's "in transit" doesn't count making it.
                ret.put("encodeMs", (float) (System.currentTimeMillis() - r.sentAt));
                ret.put("sentAt", (double) System.currentTimeMillis());
                call.resolve(ret);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                call.reject("The camera closed", "closed");
            } catch (Failure e) {
                call.reject(e.getMessage(), e.code);
            } catch (Exception e) {
                call.reject(String.format(Locale.US, "No frame: %s", e.getMessage()), "failed");
            }
        });
    }
}
