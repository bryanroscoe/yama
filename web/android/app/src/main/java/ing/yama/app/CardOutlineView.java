package ing.yama.app;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.os.SystemClock;
import android.view.View;

/**
 * The outline over the card the app's own finder sees (docs/plans/scanner-match-cardvision.md,
 * items 1 and 2), drawn natively from the latest corners so it keeps up with the screen: redrawn
 * every screen frame while it moves or fades, easing towards the corners last found and fading in
 * and out, as web/src/scanner/outline.ts does for the web view's own outline. One card for now.
 *
 * It sits over the camera preview and under the web view, which is transparent while the camera is
 * open. It only draws; nothing in it feeds back into what the scanner decides.
 */
final class CardOutlineView extends View {

    /** outline.ts: EASE_MS, FADE_IN_MS, FADE_OUT_MS, RADIUS, ARM. */
    static final double EASE_MS = 70;
    static final double FADE_IN_MS = 120;
    static final double FADE_OUT_MS = 220;
    static final double RADIUS = 0.05;
    static final double ARM = 0.2;

    private final Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint shade = new Paint(Paint.ANTI_ALIAS_FLAG);
    /** scanner.css `.scan-outline-glare`: the corner nearest the glare, the same white, heavier. */
    private final Paint glareLine = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path glarePath = new Path();
    /** outline.ts GLARE_ARM. */
    static final double GLARE_ARM = 0.35;
    private final Path path = new Path();
    private final Object lock = new Object();

    // Guarded by `lock`: what the finder last said, in its frame's pixels.
    private double[] target;
    private int frameW;
    private int frameH;
    private boolean live;
    private boolean shown = true;
    /** Where the glare is, in the finder's frame pixels, while the page says to tilt the card; null otherwise. */
    private double[] glareAt;
    /** The finder's last corners, drawn or not, and frames in a row that didn't agree (OutlineSteady). */
    private double[] lastSeen;
    private int jumps;

    // The drawing thread's own.
    private double[] drawn;
    private double opacity;
    private long last;

    CardOutlineView(Context context) {
        super(context);
        float dp = context.getResources().getDisplayMetrics().density;
        // scanner.css: a white line (3 px) over a dark one (6 px, 45% black).
        line.setStyle(Paint.Style.STROKE);
        line.setStrokeCap(Paint.Cap.ROUND);
        line.setStrokeJoin(Paint.Join.ROUND);
        line.setColor(Color.WHITE);
        line.setStrokeWidth(3 * dp);
        shade.set(line);
        shade.setColor(Color.argb(115, 0, 0, 0));
        shade.setStrokeWidth(6 * dp);
        glareLine.set(line);
        glareLine.setStrokeWidth(6 * dp);
        setWillNotDraw(false);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }

    /**
     * Any thread: the card's corners in a `w` × `h` frame, or null when no card is in view. Drawn
     * only once they agree with the frame before (OutlineSteady): a "card" the finder sees at another
     * place and size each frame, with nothing there, is never drawn; a drawn one holds its place
     * through one frame that jumps, and goes after OutlineSteady.JUMPS in a row.
     */
    void see(double[] quad, int w, int h) {
        synchronized (lock) {
            if (quad == null) {
                live = false;
                lastSeen = null;
                jumps = 0;
            } else {
                boolean steady = OutlineSteady.agrees(quad, lastSeen) || (live && OutlineSteady.agrees(quad, target, OutlineSteady.FOLLOW));
                lastSeen = quad.clone();
                if (steady) {
                    double[] like = target != null ? target : drawn;
                    target = like != null ? alignCorners(quad, like) : quad.clone();
                    frameW = w;
                    frameH = h;
                    live = true;
                    jumps = 0;
                } else if (live && ++jumps >= OutlineSteady.JUMPS) {
                    live = false;
                }
            }
        }
        postInvalidateOnAnimation();
    }

    /** Any thread: where the glare on the card is (`[x, y]` in the finder's frame pixels), or null for none. */
    void glare(double[] at) {
        synchronized (lock) {
            glareAt = at == null ? null : at.clone();
        }
        postInvalidateOnAnimation();
    }

    /** Any thread: whether the outline shows at all (the web scanner hides it while a card's sheet is open, say). */
    void show(boolean on) {
        synchronized (lock) {
            shown = on;
            if (!on) {
                glareAt = null;
                live = false;
                lastSeen = null;
                jumps = 0;
            }
        }
        postInvalidateOnAnimation();
    }

    /**
     * `q` started from whichever corner keeps each nearest the matching corner of `like` (outline.ts,
     * `alignCorners`): the finder's idea of the card's top can flip between passes, which would spin
     * the outline.
     */
    static double[] alignCorners(double[] q, double[] like) {
        double[] best = q;
        double bestCost = Double.POSITIVE_INFINITY;
        for (int turn = 0; turn < 4; turn++) {
            double[] t = new double[8];
            double cost = 0;
            for (int i = 0; i < 4; i++) {
                int from = (turn + i) % 4;
                t[i * 2] = q[from * 2];
                t[i * 2 + 1] = q[from * 2 + 1];
                cost += Math.hypot(t[i * 2] - like[i * 2], t[i * 2 + 1] - like[i * 2 + 1]);
            }
            if (cost < bestCost) {
                bestCost = cost;
                best = t;
            }
        }
        return best;
    }

    /**
     * The view pixel of a frame pixel: the preview fills the view and is centred in it, cropping the
     * rest (PreviewView's FILL_CENTER, and the web view's `object-fit: cover`).
     */
    static float[] toView(double[] quad, int frameW, int frameH, int viewW, int viewH) {
        double s = Math.max(viewW / (double) frameW, viewH / (double) frameH);
        double ox = (viewW - frameW * s) / 2;
        double oy = (viewH - frameH * s) / 2;
        float[] out = new float[8];
        for (int i = 0; i < 4; i++) {
            out[i * 2] = (float) (quad[i * 2] * s + ox);
            out[i * 2 + 1] = (float) (quad[i * 2 + 1] * s + oy);
        }
        return out;
    }

    @Override
    protected void onDraw(Canvas canvas) {
        double[] goal;
        int w;
        int h;
        boolean on;
        double[] glarePt;
        synchronized (lock) {
            glarePt = glareAt;
            goal = target;
            w = frameW;
            h = frameH;
            on = live && shown;
        }
        long now = SystemClock.uptimeMillis();
        // A long gap (the app away) counts as one frame.
        double dt = last == 0 ? 16 : Math.min(100, Math.max(0, now - last));
        last = now;
        if (goal == null || w <= 0 || h <= 0) return;
        if (drawn == null || opacity <= 0) drawn = goal.clone();
        double ease = 1 - Math.exp(-dt / EASE_MS);
        for (int i = 0; i < 8; i++) drawn[i] += (goal[i] - drawn[i]) * ease;
        opacity = on ? Math.min(1, opacity + dt / FADE_IN_MS) : Math.max(0, opacity - dt / FADE_OUT_MS);
        if (opacity > 0) {
            float[] q = toView(drawn, w, h, getWidth(), getHeight());
            outline(q, path);
            int a = (int) Math.round(opacity * 255);
            shade.setAlpha((int) Math.round(opacity * 115));
            line.setAlpha(a);
            canvas.drawPath(path, shade);
            canvas.drawPath(path, line);
            if (glarePt != null) {
                corner(q, nearestCorner(drawn, glarePt), GLARE_ARM, glarePath);
                glareLine.setAlpha(a);
                canvas.drawPath(glarePath, glareLine);
            }
        }
        // Still moving or fading: draw again next screen frame. Settled and steady: wait for the finder.
        boolean moving = false;
        for (int i = 0; i < 8; i++) if (Math.abs(goal[i] - drawn[i]) > 0.25) moving = true;
        if (moving || (on && opacity < 1) || (!on && opacity > 0)) postInvalidateOnAnimation();
        else if (!on) last = 0;
    }

    /** Four rounded corner marks, as outline.ts's `outlinePath` ("corners"). */
    static void outline(float[] q, Path p) {
        p.reset();
        double shortSide = Double.POSITIVE_INFINITY;
        for (int i = 0; i < 4; i++) {
            int n = (i + 1) % 4;
            shortSide = Math.min(shortSide, Math.hypot(q[n * 2] - q[i * 2], q[n * 2 + 1] - q[i * 2 + 1]));
        }
        if (!(shortSide > 0)) return;
        double r = shortSide * RADIUS;
        double arm = shortSide * ARM;
        for (int i = 0; i < 4; i++) {
            int prev = (i + 3) % 4;
            int next = (i + 1) % 4;
            float[] a0 = along(q, i, prev, arm);
            float[] a1 = along(q, i, prev, r);
            float[] b1 = along(q, i, next, r);
            float[] b0 = along(q, i, next, arm);
            p.moveTo(a0[0], a0[1]);
            p.lineTo(a1[0], a1[1]);
            p.quadTo(q[i * 2], q[i * 2 + 1], b1[0], b1[1]);
            p.lineTo(b0[0], b0[1]);
        }
    }

    /** Which of the quad's corners (frame pixels) is nearest the point. */
    static int nearestCorner(double[] quad, double[] p) {
        int best = 0;
        for (int i = 1; i < 4; i++) {
            if (Math.hypot(quad[i * 2] - p[0], quad[i * 2 + 1] - p[1]) < Math.hypot(quad[best * 2] - p[0], quad[best * 2 + 1] - p[1])) best = i;
        }
        return best;
    }

    /** One rounded corner mark, its arms `armShare` of the short side (outline.ts `cornerPath`). */
    static void corner(float[] q, int i, double armShare, Path p) {
        p.reset();
        double shortSide = Double.POSITIVE_INFINITY;
        for (int k = 0; k < 4; k++) {
            int n = (k + 1) % 4;
            shortSide = Math.min(shortSide, Math.hypot(q[n * 2] - q[k * 2], q[n * 2 + 1] - q[k * 2 + 1]));
        }
        if (!(shortSide > 0)) return;
        int prev = (i + 3) % 4;
        int next = (i + 1) % 4;
        float[] a0 = along(q, i, prev, shortSide * armShare);
        float[] a1 = along(q, i, prev, shortSide * RADIUS);
        float[] b1 = along(q, i, next, shortSide * RADIUS);
        float[] b0 = along(q, i, next, shortSide * armShare);
        p.moveTo(a0[0], a0[1]);
        p.lineTo(a1[0], a1[1]);
        p.quadTo(q[i * 2], q[i * 2 + 1], b1[0], b1[1]);
        p.lineTo(b0[0], b0[1]);
    }

    /** From corner `i`, `d` pixels towards corner `j`. */
    private static float[] along(float[] q, int i, int j, double d) {
        double ax = q[i * 2];
        double ay = q[i * 2 + 1];
        double len = Math.hypot(q[j * 2] - ax, q[j * 2 + 1] - ay);
        if (len == 0) len = 1;
        return new float[] { (float) (ax + ((q[j * 2] - ax) * d) / len), (float) (ay + ((q[j * 2 + 1] - ay) * d) / len) };
    }
}
