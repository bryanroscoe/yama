package ing.yama.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.nio.ByteBuffer;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/**
 * The app's card finder on camera frames (NativeFinder): frames as the camera delivers them (grey
 * YUV with the parity fixture's card in the luma) go in, and each result the page is handed carries
 * that frame's pixels and the corners found on exactly those pixels. A detector that fails stops it
 * for good, and says so once: the page's own finder takes over.
 */
public class NativeFinderTest {

    private static final int W = 640;
    private static final int H = 1138;

    /** An upright camera frame of the fixture's frame `i`: its red channel as the luma, chroma grey. */
    private static void put(ScannerFrames frames, JSONObject card) throws Exception {
        byte[] rgba = CardFinderTest.frame(W, H, card);
        byte[] y = new byte[W * H];
        for (int k = 0; k < y.length; k++) y[k] = rgba[k * 4];
        byte[] chroma = new byte[W * (H / 2)];
        java.util.Arrays.fill(chroma, (byte) 128);
        frames.put(ByteBuffer.wrap(y), ByteBuffer.wrap(chroma), ByteBuffer.wrap(chroma), W, W, 2, 0, 0, W, H, 0);
    }

    private static NativeFinder finder(ScannerFrames frames, CardFinder.Detector d) throws Exception {
        NativeFinder f = new NativeFinder(frames);
        f.use("test", d, CardFinderTest.constants(CardFinderTest.fixture().getJSONObject("constants")), 640);
        return f;
    }

    @Test
    public void eachResultIsTheFrameAndTheCornersFoundOnIt() throws Exception {
        JSONArray cards = CardFinderTest.fixture().getJSONArray("frames");
        ScannerFrames frames = new ScannerFrames();
        NativeFinder f = finder(frames, new CardFinderTest.FakeDetector());
        AtomicInteger wanted = new AtomicInteger();
        f.start(wanted::incrementAndGet, null, why -> {});
        try {
            CardFinder reference = new CardFinder(new CardFinderTest.FakeDetector(), CardFinderTest.constants(CardFinderTest.fixture().getJSONObject("constants")));
            long after = 0;
            for (int i = 0; i < 3; i++) {
                put(frames, cards.getJSONObject(i));
                NativeFinder.Snapshot s = f.take(after, 5000, 8);
                assertNotNull("frame " + i + " was found", s);
                after = s.seq;
                assertEquals(W, s.width);
                assertEquals(H, s.height);
                assertEquals(8 + W * H * 4, s.bytes.length);
                // The very pixels the finder looked at, after the header's room.
                byte[] pixels = java.util.Arrays.copyOfRange(s.bytes, 8, s.bytes.length);
                CardFinder.Result r = reference.find(new CardFinder.Frame(W, H, pixels, 0));
                assertEquals(r.inView ? NativeFinder.STATE_CARD : NativeFinder.STATE_NONE, s.state);
                assertTrue("frame " + i + " has a card", r.inView);
                assertArrayEquals(r.quad, s.quad, 1e-9);
                assertEquals(r.runs.length, s.passes);
            }
            assertTrue("the camera was kept copying frames", wanted.get() > 0);
            // Nothing newer: nothing handed.
            assertNull(f.take(after, 50, 8));
            put(frames, null);
            NativeFinder.Snapshot empty = f.take(after, 5000, 8);
            assertEquals(NativeFinder.STATE_NONE, empty.state);
            assertNull(empty.quad);
        } finally {
            f.stop();
        }
        assertFalse(f.running());
        assertNull(f.failure());
    }

    @Test
    public void theLiveFinderRunsAtTheSpeedTestsPriority() throws Exception {
        // One below normal is a niceness of 10 on Android: about a ninth of the processor the
        // speed test's finder gets when the camera, the web view and the art read are busy.
        ScannerFrames frames = new ScannerFrames();
        CardFinderTest.FakeDetector fake = new CardFinderTest.FakeDetector();
        AtomicInteger priority = new AtomicInteger();
        NativeFinder f = finder(frames, window -> {
            priority.compareAndSet(0, Thread.currentThread().getPriority());
            return fake.run(window);
        });
        f.start(() -> {}, null, why -> {});
        try {
            put(frames, CardFinderTest.fixture().getJSONArray("frames").getJSONObject(0));
            assertNotNull(f.take(0, 5000, 8));
            assertEquals(Thread.NORM_PRIORITY, priority.get());
            // And where its time went, for the page's records (noted just after the frame is
            // handed over, so a moment after `take`).
            long until = System.currentTimeMillis() + 5000;
            double[] stages = f.stages();
            while (stages[0] == 0 && System.currentTimeMillis() < until) {
                Thread.sleep(5);
                stages = f.stages();
            }
            assertTrue("the frame was scaled for the finder", stages[0] > 0);
            assertTrue("the wait for the camera was timed", stages[1] >= 0);
            assertTrue("the wait for a cut was timed", stages[2] >= 0);
            assertTrue("the camera's copy was timed", frames.copyMs() > 0);
            // A new camera's copies are timed afresh.
            frames.clear();
            assertEquals(0, frames.copyMs(), 0);
        } finally {
            f.stop();
        }
    }

    @Test
    public void stoppingNeverWaitsForARunUnderWay() throws Exception {
        ScannerFrames frames = new ScannerFrames();
        java.util.concurrent.CountDownLatch inRun = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch release = new java.util.concurrent.CountDownLatch(1);
        CardFinderTest.FakeDetector fake = new CardFinderTest.FakeDetector();
        // A run that takes as long as ONNX Runtime may on a slow phone, and can't be interrupted.
        CardFinder.Detector slow = window -> {
            inRun.countDown();
            while (true) {
                try {
                    if (release.await(5, java.util.concurrent.TimeUnit.SECONDS)) break;
                } catch (InterruptedException ignored) {
                    // Native code doesn't hear interrupts either.
                }
            }
            return fake.run(window);
        };
        NativeFinder f = finder(frames, slow);
        AtomicInteger told = new AtomicInteger();
        f.start(() -> {}, null, why -> told.incrementAndGet());
        put(frames, CardFinderTest.fixture().getJSONArray("frames").getJSONObject(0));
        assertTrue("a run began", inRun.await(5, java.util.concurrent.TimeUnit.SECONDS));
        // Forgetting the tracked card doesn't wait for the run either.
        long r0 = System.nanoTime();
        f.resetTracking();
        assertTrue("reset returned at once", (System.nanoTime() - r0) / 1e6 < 200);
        long t0 = System.nanoTime();
        f.stop();
        assertTrue("stop returned at once", (System.nanoTime() - t0) / 1e6 < 200);
        assertFalse(f.running());
        release.countDown();
        // The stopped loop finishes its run and publishes nothing, and isn't taken for a failure.
        assertNull(f.take(0, 300, 8));
        Thread.sleep(100);
        assertNull(f.failure());
        assertEquals(0, told.get());
    }

    @Test
    public void aLoadThatFinishesAfterShutdownLetsItsModelGo() throws Exception {
        ScannerFrames frames = new ScannerFrames();
        NativeFinder f = finder(frames, new CardFinderTest.FakeDetector());
        f.shutdown();
        // Let go on a thread of its own.
        for (int i = 0; i < 100 && f.loaded(); i++) Thread.sleep(10);
        assertFalse(f.loaded());
        AtomicInteger closed = new AtomicInteger();
        class Closing implements CardFinder.Detector, AutoCloseable {
            @Override
            public CardFinder.Output run(byte[] window) {
                return new CardFinderTest.FakeDetector().run(window);
            }

            @Override
            public void close() {
                closed.incrementAndGet();
            }
        }
        try {
            f.use("late", new Closing(), CardFinderTest.constants(CardFinderTest.fixture().getJSONObject("constants")), 640);
            org.junit.Assert.fail("a load after shutdown was kept");
        } catch (IllegalStateException expected) {
            assertEquals(1, closed.get());
            assertFalse(f.loaded());
        }
    }

    @Test
    public void aFailureStopsItForGoodAndSaysSoOnce() throws Exception {
        ScannerFrames frames = new ScannerFrames();
        AtomicInteger runs = new AtomicInteger();
        CardFinder.Detector broken = window -> {
            if (runs.incrementAndGet() > 1) throw new IllegalStateException("the model ran out of memory");
            return new CardFinderTest.FakeDetector().run(window);
        };
        NativeFinder f = finder(frames, broken);
        AtomicReference<String> heard = new AtomicReference<>();
        AtomicInteger told = new AtomicInteger();
        f.start(() -> {}, null, why -> {
            heard.set(why);
            told.incrementAndGet();
        });
        JSONArray cards = CardFinderTest.fixture().getJSONArray("frames");
        put(frames, cards.getJSONObject(0));
        for (int i = 0; i < 100 && f.running(); i++) Thread.sleep(20);
        assertFalse("it stopped", f.running());
        assertNotNull(f.failure());
        assertTrue(f.failure().contains("ran out of memory"));
        assertEquals(f.failure(), heard.get());
        assertEquals(1, told.get());
        // The page asks: nothing, at once, rather than waiting on a finder that has stopped.
        long t0 = System.nanoTime();
        assertNull(f.take(0, 2000, 8));
        assertTrue((System.nanoTime() - t0) / 1e6 < 1000);
        // Asked to run again, it doesn't: the failure stands until it's loaded again.
        try {
            f.start(() -> {}, null, why -> {});
            org.junit.Assert.fail("a finder that failed started again");
        } catch (IllegalStateException expected) {
            assertFalse(f.running());
        }
        f.use("again", new CardFinderTest.FakeDetector(), CardFinderTest.constants(CardFinderTest.fixture().getJSONObject("constants")), 640);
        assertNull(f.failure());
    }

    /**
     * A detector on the GPU that stops answering, as a hung driver does: from its run `after` on it
     * waits until `release`, deaf to interrupts. Its runs and its close take turns, as LiteRtDetector's do.
     */
    private static final class Hanging implements CardFinder.Detector, AcceleratorStatus.Placed, AutoCloseable {
        final CardFinderTest.FakeDetector fake = new CardFinderTest.FakeDetector();
        final CountDownLatch hanging = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        final CountDownLatch closed = new CountDownLatch(1);
        final AcceleratorStatus status = new AcceleratorStatus(null);
        /** The thread that hung. */
        volatile Thread on;
        volatile boolean ranClosed;
        private int left;

        Hanging(int after) {
            left = after;
            status.active(AcceleratorStatus.GPU, LiteRtRuntime.ENGINE_GPU);
        }

        @Override
        public synchronized CardFinder.Output run(byte[] window) {
            if (closed.getCount() == 0) ranClosed = true;
            if (left-- <= 0) {
                if (on == null) on = Thread.currentThread();
                hanging.countDown();
                while (release.getCount() > 0) {
                    try {
                        release.await();
                    } catch (InterruptedException ignored) {
                        // Native code doesn't hear interrupts either.
                    }
                }
            }
            return fake.run(window);
        }

        @Override
        public AcceleratorStatus status() {
            return status;
        }

        @Override
        public synchronized void close() {
            closed.countDown();
        }

        /** The driver answers after all, and the thread that asked goes on to its end. */
        void answer() throws Exception {
            release.countDown();
            on.join(20_000);
            assertFalse("the thread that hung ended", on.isAlive());
        }
    }

    /** A finder whose first find hangs on this detector, its loop still running. */
    private static NativeFinder hung(ScannerFrames frames, Hanging gpu) throws Exception {
        NativeFinder f = finder(frames, gpu);
        f.settleMs = 200;
        f.start(() -> {}, null, why -> {});
        put(frames, CardFinderTest.fixture().getJSONArray("frames").getJSONObject(0));
        assertTrue("the find hangs", gpu.hanging.await(20, TimeUnit.SECONDS));
        return f;
    }

    /** On the loader's thread, which every load waits for: `work` has to come back. */
    private static void onTheLoader(java.util.concurrent.Callable<?> work) throws Exception {
        AtomicReference<Throwable> threw = new AtomicReference<>();
        Thread loader = new Thread(() -> {
            try {
                work.call();
            } catch (Throwable e) {
                // A failed assertion too: thrown here, it would end this thread and nothing else.
                threw.set(e);
            }
        });
        loader.setDaemon(true);
        loader.start();
        loader.join(20_000);
        assertFalse("the loader got through", loader.isAlive());
        if (threw.get() != null) throw new AssertionError(threw.get());
    }

    private static Object use(NativeFinder f, CardFinder.Detector d) throws Exception {
        f.use("again", d, CardFinderTest.constants(CardFinderTest.fixture().getJSONObject("constants")), 640);
        return null;
    }

    /** Why a model loading now would pass the GPU over, asked as LiteRtRuntime's chain does; null when it would be tried. */
    private static String gpuPassedOver() {
        return LiteRtRuntime.skip(AcceleratorStatus.GPU, null);
    }

    @Test
    public void aFindThatNeverAnswersEndsTheFinder() throws Exception {
        JSONArray cards = CardFinderTest.fixture().getJSONArray("frames");
        ScannerFrames frames = new ScannerFrames();
        // Enough runs for the first frame, and none for the second.
        CardFinder first = new CardFinder(new CardFinderTest.FakeDetector(), CardFinderTest.constants(CardFinderTest.fixture().getJSONObject("constants")));
        int runs = first.find(new CardFinder.Frame(W, H, CardFinderTest.frame(W, H, cards.getJSONObject(0)), 0)).runs.length;
        Hanging gpu = new Hanging(runs);
        NativeFinder f = finder(frames, gpu);
        AtomicReference<String> heard = new AtomicReference<>();
        AtomicInteger told = new AtomicInteger();
        AtomicInteger seen = new AtomicInteger();
        f.onSeen((quad, w, h, frame, loop) -> seen.incrementAndGet());
        f.start(() -> {}, null, why -> {
            heard.set(why);
            told.incrementAndGet();
        });
        try {
            put(frames, cards.getJSONObject(0));
            NativeFinder.Snapshot s = f.take(0, 20_000, 8);
            assertNotNull("the first frame was found", s);
            f.findLimitMs = 600;
            put(frames, cards.getJSONObject(1));
            assertTrue("the second hangs", gpu.hanging.await(20, TimeUnit.SECONDS));
            // The loop before this frame has told of the last one.
            assertEquals(1, seen.get());
            // As the page asks: again and again.
            long until = System.currentTimeMillis() + 20_000;
            while (f.running() && System.currentTimeMillis() < until) assertNull(f.take(s.seq, 1500, 8));
            // It is told, as of any failure, and its own finder takes over.
            assertFalse("it was given up on", f.running());
            assertTrue(f.failure(), f.failure().contains("no answer") && f.failure().endsWith("from the GPU"));
            assertEquals(f.failure(), heard.get());
            assertEquals(1, told.get());
            long t0 = System.nanoTime();
            assertNull(f.take(s.seq, 10_000, 8));
            assertTrue("nothing more is waited for", (System.nanoTime() - t0) / 1e6 < 5000);
            assertNotNull("no other model goes on that GPU", gpuPassedOver());
            // An answer that comes after all is nobody's: no result, no card seen, no second failure.
            gpu.answer();
            assertNull(f.take(s.seq, 100, 8));
            assertEquals(1, seen.get());
            assertEquals(1, told.get());
            assertNull("the GPU answers again", gpuPassedOver());
        } finally {
            gpu.release.countDown();
        }
    }

    @Test
    public void aModelThatHangsNeverHoldsUpTheNextOne() throws Exception {
        ScannerFrames frames = new ScannerFrames();
        Hanging gpu = new Hanging(0);
        // The scanner closes before the find has been watched for long enough: nothing has failed yet.
        NativeFinder f = hung(frames, gpu);
        try {
            f.stop();
            assertNull(f.failure());
            onTheLoader(() -> {
                f.unload();
                assertNotNull("the next model stays off that GPU", gpuPassedOver());
                return use(f, new CardFinderTest.FakeDetector());
            });
            f.start(() -> {}, null, why -> {});
            put(frames, CardFinderTest.fixture().getJSONArray("frames").getJSONObject(1));
            assertNotNull("the new one finds the card", f.take(0, 20_000, 8));
            assertEquals("the old one isn't closed under its find", 1, gpu.closed.getCount());
            gpu.answer();
            assertTrue("it is once the find ends", gpu.closed.await(20, TimeUnit.SECONDS));
            assertFalse("and never runs again", gpu.ranClosed);
            assertTrue("the new one runs on", f.running());
            assertNull(gpuPassedOver());
        } finally {
            gpu.release.countDown();
            f.stop();
        }
    }

    @Test
    public void aFinderStuckInAStoppedLoopIsLoadedAfresh() throws Exception {
        // Scan settings open while the find hangs: the loop stops and the model stays loaded, and
        // the speed test asks for the same one, to run it on the loader's own thread.
        Hanging gpu = new Hanging(0);
        NativeFinder f = hung(new ScannerFrames(), gpu);
        try {
            f.stop();
            onTheLoader(() -> {
                assertTrue(f.stuck());
                use(f, new CardFinderTest.FakeDetector());
                assertFalse(f.stuck());
                f.needIdle();
                byte[] rgba = CardFinderTest.frame(W, H, CardFinderTest.fixture().getJSONArray("frames").getJSONObject(0));
                assertTrue(f.testFinder().find(new CardFinder.Frame(W, H, rgba, 0)).inView);
                return null;
            });
        } finally {
            gpu.release.countDown();
        }
    }

    @Test
    public void nothingOnTheLoaderTurnsToADriverTheRunningLoopIsStuckIn() throws Exception {
        // The scanner still runs, and nothing has failed yet: the page asks for the art model now, or times the finder.
        Hanging gpu = new Hanging(0);
        NativeFinder f = hung(new ScannerFrames(), gpu);
        try {
            onTheLoader(() -> {
                try {
                    f.needIdle();
                    org.junit.Assert.fail("the loader would have waited for the camera's find");
                } catch (IllegalStateException expected) {
                    // The page hears of it.
                }
                return null;
            });
            assertNotNull("the art model stays off that GPU", gpuPassedOver());
            // Whether the find has failed is the watch's to say: the loop is let be, and its card handed over.
            assertTrue(f.running());
            assertNull(f.failure());
            assertFalse("nor is it loaded again under the loop", f.stuck());
            gpu.release.countDown();
            assertNotNull(f.take(0, 20_000, 8));
            assertNull("the GPU answered", gpuPassedOver());
            f.settleMs = 20_000;
            onTheLoader(() -> {
                f.needIdle();
                return null;
            });
        } finally {
            gpu.release.countDown();
            f.stop();
        }
    }

    @Test
    public void aModelLetGoMidFindIsClosedOnceTheFindEnds() throws Exception {
        // Not hung, only at work: it's waited for, as it always was, so one model has gone before the next loads.
        Hanging busy = new Hanging(0);
        NativeFinder f = hung(new ScannerFrames(), busy);
        f.settleMs = 20_000;
        try {
            Thread answers = new Thread(() -> {
                try {
                    Thread.sleep(100);
                } catch (InterruptedException e) {
                    // Answers now.
                }
                busy.release.countDown();
            });
            answers.start();
            f.unload();
            assertEquals("closed by the time it's let go", 0, busy.closed.getCount());
            busy.answer();
            assertFalse("after the whole find, not between its looks", busy.ranClosed);
            assertNull(gpuPassedOver());
        } finally {
            busy.release.countDown();
        }
    }

    @Test
    public void aSlowFindAndAnAppPutToSleepArentTakenForAHungOne() throws Exception {
        Hanging gpu = new Hanging(0);
        NativeFinder f = hung(new ScannerFrames(), gpu);
        f.findLimitMs = 2500;
        try {
            assertNull(f.take(0, 100, 8));
            // Nobody asks for longer than the limit, as when Android freezes the app mid-find: one look, one step.
            Thread.sleep(2600);
            assertNull(f.take(0, 100, 8));
            assertTrue("it wasn't given up on", f.running());
            assertNull(f.failure());
            assertNull(gpuPassedOver());
            // And it answers in the end: the card is handed over as ever.
            f.findLimitMs = 60_000;
            gpu.release.countDown();
            NativeFinder.Snapshot s = f.take(0, 20_000, 8);
            assertNotNull(s);
            assertEquals(NativeFinder.STATE_CARD, s.state);
        } finally {
            gpu.release.countDown();
            f.stop();
        }
    }

    @Test
    public void anArtModelIsLetGoWithoutWaitingForAReadThatHangs() throws Exception {
        NativeFinder f = finder(new ScannerFrames(), new CardFinderTest.FakeDetector());
        f.settleMs = 200;
        Hanging gpu = new Hanging(0);
        f.useArt("art", new ArtReader() {
            @Override
            public float[] embed(byte[] scene, int w, int h, float[] quad, long[] cuts) {
                gpu.run(new byte[256 * 256 * 4]);
                return new float[1];
            }

            @Override
            public int rows() {
                return 1;
            }

            @Override
            public int dim() {
                return 1;
            }

            @Override
            public AcceleratorStatus status() {
                return gpu.status;
            }

            @Override
            public void close() {
                gpu.close();
            }
        });
        double[] quad = { 100, 100, 400, 100, 400, 520, 100, 520 };
        f.keepCrop(7, new byte[W * H * 4], 0, W, H, quad);
        Thread read = new Thread(() -> {
            try {
                f.embed(7, quad, null, "art");
            } catch (Exception e) {
                // The page gave up on this read long ago.
            }
        });
        read.setDaemon(true);
        read.start();
        try {
            assertTrue(gpu.hanging.await(20, TimeUnit.SECONDS));
            onTheLoader(() -> {
                f.unloadArt();
                return null;
            });
            assertFalse(f.artLoaded());
            assertNotNull(gpuPassedOver());
            gpu.answer();
            assertTrue("it's closed once the read ends", gpu.closed.await(20, TimeUnit.SECONDS));
            assertNull(gpuPassedOver());
        } finally {
            gpu.release.countDown();
        }
    }

    @Test
    public void aLoadPassesOverATierWithARunStuckInIt() throws Exception {
        // Made before the run was given up on, as a load's tiers are while the CPU warms up.
        AcceleratorChain.Tier gpu = LiteRtRuntime.tier(AcceleratorStatus.GPU, LiteRtRuntime.ENGINE_GPU, com.google.ai.edge.litert.Accelerator.GPU, new java.io.File("none.tflite"), null, LiteRtDetector.IN, LiteRtDetector.OUT, null);
        Object run = new Object();
        LiteRtRuntime.stuck(run, AcceleratorStatus.GPU);
        try {
            gpu.open();
            org.junit.Assert.fail("a GPU with a run stuck in it was used");
        } catch (IllegalStateException expected) {
            assertTrue(expected.getMessage(), expected.getMessage().contains("never answered"));
        } finally {
            LiteRtRuntime.ended(run);
        }
        assertEquals("no OpenCL", LiteRtRuntime.skip(AcceleratorStatus.GPU, "no OpenCL"));
        // The CPU is always tried: nothing else could run the model.
        LiteRtRuntime.stuck(run, AcceleratorStatus.CPU);
        assertNull(LiteRtRuntime.skip(AcceleratorStatus.CPU, null));
    }

    @Test
    public void pacesFindsLongerAsThePhoneHeats() {
        assertEquals(NativeFinder.FRAME_GAP_MS, NativeFinder.frameGapMs(0));
        assertEquals(NativeFinder.FRAME_GAP_MS, NativeFinder.frameGapMs(1));
        assertTrue(NativeFinder.frameGapMs(NativeFinder.THERMAL_MODERATE) > NativeFinder.frameGapMs(1));
        assertTrue(NativeFinder.frameGapMs(NativeFinder.THERMAL_SEVERE) > NativeFinder.frameGapMs(NativeFinder.THERMAL_MODERATE));
        assertTrue(NativeFinder.frameGapMs(NativeFinder.THERMAL_CRITICAL) > NativeFinder.frameGapMs(NativeFinder.THERMAL_SEVERE));
        assertEquals(NativeFinder.frameGapMs(NativeFinder.THERMAL_CRITICAL), NativeFinder.frameGapMs(6));
    }

    @Test
    public void tellsAStillFrameFromOneThatMoved() {
        int w = 64;
        int h = 96;
        byte[] a = new byte[w * h * 4];
        for (int i = 0; i < w * h; i++) {
            byte v = (byte) ((i * 7) % 200);
            a[i * 4] = v;
            a[i * 4 + 1] = v;
            a[i * 4 + 2] = v;
            a[i * 4 + 3] = (byte) 255;
        }
        byte[] noisy = a.clone();
        // Sensor noise: a level or so here and there.
        for (int i = 0; i < noisy.length; i += 12) noisy[i] = (byte) Math.min(255, (noisy[i] & 0xff) + 1);
        byte[] moved = new byte[a.length];
        // The same picture shifted a fifth of the way across: a card slid in.
        for (int y = 0; y < h; y++) System.arraycopy(a, y * w * 4, moved, (y * w + w / 5) * 4, (w - w / 5) * 4);
        float[] sa = NativeFinder.stillSignature(a, w, h);
        assertEquals(NativeFinder.STILL_GRID * NativeFinder.STILL_GRID, sa.length);
        assertTrue(NativeFinder.still(sa, NativeFinder.stillSignature(noisy, w, h)));
        assertFalse(NativeFinder.still(sa, NativeFinder.stillSignature(moved, w, h)));
        assertFalse(NativeFinder.still(sa, null));
    }

    @Test
    public void marksTheOutlineCornerNearestTheGlare() {
        double[] quad = { 100, 100, 226, 100, 226, 276, 100, 276 };
        assertEquals(2, CardOutlineView.nearestCorner(quad, new double[] { 220, 270 }));
        assertEquals(0, CardOutlineView.nearestCorner(quad, new double[] { 90, 90 }));
        assertEquals(1, CardOutlineView.nearestCorner(quad, new double[] { 230, 120 }));
    }

    @Test
    public void handsOnAStillFrameWithTheLastCornersWithoutFindingAgain() throws Exception {
        JSONObject card = CardFinderTest.fixture().getJSONArray("frames").getJSONObject(0);
        ScannerFrames frames = new ScannerFrames();
        AtomicInteger runs = new AtomicInteger();
        CardFinderTest.FakeDetector fake = new CardFinderTest.FakeDetector();
        NativeFinder f = finder(frames, window -> {
            runs.incrementAndGet();
            return fake.run(window);
        });
        f.start(() -> {}, null, why -> {});
        try {
            put(frames, card);
            NativeFinder.Snapshot first = f.take(0, 5000, 8);
            assertNotNull(first);
            assertTrue(first.passes > 0);
            int found = runs.get();
            // The same view again: a new frame for the reader at once, the same corners, no find.
            put(frames, card);
            NativeFinder.Snapshot again = f.take(first.seq, 5000, 8);
            assertNotNull("a reader waiting gets the still frame", again);
            assertTrue(again.seq > first.seq);
            assertEquals(0, again.passes);
            assertArrayEquals(first.quad, again.quad, 1e-9);
            assertEquals(found, runs.get());
            assertEquals(1, f.pacing()[2]);
            // Another view: found again.
            put(frames, null);
            NativeFinder.Snapshot empty = f.take(again.seq, 5000, 8);
            assertTrue(empty.passes > 0);
            assertNull(empty.quad);
        } finally {
            f.stop();
        }
    }

    /** Runtimes that only say which was asked for. */
    static final class Which implements NativeFinder.Runtimes {
        String asked;

        @Override
        public CardFinder.Detector liteRt(java.io.File file, String nativeLibDir, int size) {
            asked = "litert";
            return new CardFinderTest.FakeDetector();
        }

        @Override
        public CardFinder.Detector ort(byte[] model, int size) {
            asked = "ort";
            return new CardFinderTest.FakeDetector();
        }
    }

    @Test
    public void aTfliteFinderGoesToLiteRtWhateverItsCacheIdEndsIn() throws Exception {
        CardFinder.Constants c = CardFinderTest.constants(CardFinderTest.fixture().getJSONObject("constants"));
        NativeFinder f = new NativeFinder(new ScannerFrames());
        Which which = new Which();
        f.runtimes = which;
        // The plugin's cache id: the name, then the constants and the frame size (`|256`), which isn't `.tflite`.
        String name = "corners-0123456789ab.tflite";
        String id = name + "|640|256|4|0.9|64|0.716|256";
        f.load(id, name, new byte[16], c, 256, new java.io.File("unused.tflite"), "/lib");
        assertEquals("litert", which.asked);
        assertEquals(id, f.key());
        // An .onnx one with the same kind of id: ONNX Runtime.
        f.load("corners-0123456789ab.onnx|640|256|4|0.9|64|0.716|256", "corners-0123456789ab.onnx", new byte[16], c, 256, null, null);
        assertEquals("ort", which.asked);
        // A TFLite file known by its bytes (`TFL3` at 4), whatever it's called.
        byte[] flat = { 0x1c, 0, 0, 0, 'T', 'F', 'L', '3', 0, 0 };
        assertTrue(NativeFinder.isTfliteModel("corners", flat));
        assertFalse(NativeFinder.isTfliteModel("corners.onnx|256", new byte[16]));
        assertFalse(NativeFinder.isTfliteModel("corners.tflite|256", null));
        f.shutdown();
    }
}
