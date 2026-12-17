import { describe, expect, it, vi } from "vitest";
import {
  createRoomRecognizerLoader,
  createSeatSourceTracker,
  identifyVideoClick,
  recognitionCandidates,
  spotlightMatchesSeat,
  type ScanRecognizer,
  type VideoSourceSeat,
} from "./videoScan";

describe("tabletop video scan", () => {
  it("converts top art matches into scan candidates", () => {
    expect(
      recognitionCandidates([
        { id: "scry-1", name: "Sol Ring", score: 0.91 },
        { id: "scry-2", name: "Mana Crypt", score: 0.52 },
      ]),
    ).toEqual([
      { scryfall_id: "scry-1", name: "Sol Ring", score: 0.91 },
      { scryfall_id: "scry-2", name: "Mana Crypt", score: 0.52 },
    ]);
  });

  it("resets temporal memory and falls back to wider crop if focused crop sees no card", async () => {
    const locateCalls: number[] = [];
    const fakeRec: ScanRecognizer = {
      reset: vi.fn(),
      locate: vi.fn(async (image) => {
        locateCalls.push(locateCalls.length + 1);
        if (locateCalls.length === 1) {
          return { quad: null, upright: 0, sharp: 0, frame: { sharp: 0 }, image } as never;
        }
        return {
          quad: [
            [120, 80],
            [360, 80],
            [360, 400],
            [120, 400],
          ],
          upright: 0.9,
          sharp: 100,
          frame: { sharp: 100 },
          image,
        } as never;
      }),
      matchAt: vi.fn(async () => ({
        quad: [
          [120, 80],
          [360, 80],
          [360, 400],
          [120, 400],
        ],
        upright: 0.9,
        matches: [{ id: "scry-bolt", name: "Lightning Bolt", set: "lea", number: "161", illustrationId: null, layout: "normal", printings: 1, index: 0, score: 0.88 }],
        back: false,
      })) as never,
    };

    const fractions: number[] = [];
    const fakeExtract = vi.fn((_src, dims, _dx, _dy, opts) => {
      fractions.push(opts?.boxFraction ?? 0);
      return {
        image: { data: new Uint8ClampedArray(16), width: 2, height: 2 },
        crop: {
          sx: 100,
          sy: 100,
          sw: Math.round(400 * (opts?.boxFraction ?? 0.45)),
          sh: Math.round(400 * (opts?.boxFraction ?? 0.45)),
          outSize: 480,
          rotated: false,
          videoWidth: dims.videoWidth,
          videoHeight: dims.videoHeight,
        },
      };
    });

    const out = await identifyVideoClick(fakeRec, {} as CanvasImageSource, { videoWidth: 1000, videoHeight: 1000 }, 0.5, 0.5, {
      extract: fakeExtract as never,
    });

    expect(fakeRec.reset).toHaveBeenCalledTimes(2);
    expect(fractions).toEqual([0.45, 0.78]);
    expect(out.candidates).toHaveLength(1);
    expect(out.candidates[0]!.name).toBe("Lightning Bolt");
    expect("preview" in out).toBe(false);
    expect(out.quad).toHaveLength(4);
  });

  it("deduplicates concurrent recognizer loads without acquiring an outer Web Lock", async () => {
    const fetchInfo = vi.fn(async () => ({ bundle: "v1" }) as never);
    const fakeRecognizer = { dispose: vi.fn() } as never;
    const loadImpl = vi.fn(async () => {
      await Promise.resolve();
      return fakeRecognizer;
    });
    const loader = createRoomRecognizerLoader(fetchInfo, loadImpl as never);

    const [a, b] = await Promise.all([loader.ensureLoaded(), loader.ensureLoaded()]);
    expect(a).toBe(fakeRecognizer);
    expect(b).toBe(fakeRecognizer);
    expect(fetchInfo).toHaveBeenCalledTimes(1);
    expect(loadImpl).toHaveBeenCalledTimes(1);
  });

  it("aborts and disposes late-resolving recognizer loads after dispose()", async () => {
    let resolveLoad!: (rec: { dispose: () => void }) => void;
    const lateRec = { dispose: vi.fn() };
    const nextRec = { dispose: vi.fn() };
    let capturedSignal: AbortSignal | undefined;
    let call = 0;

    const loadImpl = vi.fn((_onState, opts?: { signal?: AbortSignal }) => {
      call += 1;
      if (call === 1) {
        capturedSignal = opts?.signal;
        return new Promise<{ dispose: () => void }>((res) => {
          resolveLoad = res;
        });
      }
      return Promise.resolve(nextRec);
    });

    const loader = createRoomRecognizerLoader(async () => ({ bundle: "v1" }) as never, loadImpl as never);
    const pending = loader.ensureLoaded();
    await Promise.resolve();
    expect(capturedSignal?.aborted).toBe(false);

    loader.dispose();
    expect(capturedSignal?.aborted).toBe(true);

    resolveLoad(lateRec);
    await expect(pending).rejects.toThrow("Stopped");
    expect(lateRec.dispose).toHaveBeenCalledTimes(1);
    expect(loader.current()).toBeNull();

    const loaded = await loader.ensureLoaded();
    expect(loaded).toBe(nextRec);
    expect(loader.current()).toBe(nextRec);
  });

  it("invalidates delayed scan snapshots across phone camera switches, pause/resume, and rotation", async () => {
    const tracker = createSeatSourceTracker();
    const baseSeat: VideoSourceSeat = {
      seat: 0,
      claimed: true,
      mode: "video",
      video_peer_id: "p2",
      video_seq: 1,
      camera_rotated: false,
    };
    tracker.observeSeats([baseSeat]);

    // Unrelated seat updates (life change) do not invalidate the snapshot.
    const snap1 = tracker.capture(baseSeat)!;
    expect(snap1).not.toBeNull();
    expect(tracker.observeSeats([{ ...baseSeat }])).toEqual([]);
    expect(tracker.isValid(snap1, baseSeat)).toBe(true);

    // Same-peer camera switch (front <-> rear) bumps video_seq and invalidates delayed scan even without a pause frame.
    const switchedSeat: VideoSourceSeat = { ...baseSeat, video_seq: 2 };
    expect(tracker.observeSeats([switchedSeat])).toEqual([0]);
    expect(tracker.isValid(snap1, switchedSeat)).toBe(false);

    // Pause -> resume on same peer also invalidates a snapshot captured before pause.
    const snap2 = tracker.capture(switchedSeat)!;
    const pausedSeat: VideoSourceSeat = { ...switchedSeat, video_peer_id: undefined, video_seq: 0 };
    const resumedSeat: VideoSourceSeat = { ...switchedSeat, video_peer_id: "p2", video_seq: 3 };
    expect(tracker.observeSeats([pausedSeat])).toEqual([0]);
    expect(tracker.observeSeats([resumedSeat])).toEqual([0]);
    expect(tracker.isValid(snap2, resumedSeat)).toBe(false);

    // 180-degree rotation toggle and digital round-trip also invalidate prior snapshots.
    const snap3 = tracker.capture(resumedSeat)!;
    const rotatedSeat: VideoSourceSeat = { ...resumedSeat, camera_rotated: true };
    const unrotatedSeat: VideoSourceSeat = { ...resumedSeat, camera_rotated: false };
    expect(tracker.observeSeats([rotatedSeat])).toEqual([0]);
    expect(tracker.observeSeats([unrotatedSeat])).toEqual([0]);
    expect(tracker.isValid(snap3, unrotatedSeat)).toBe(false);

    const snap4 = tracker.capture(unrotatedSeat)!;
    expect(tracker.observeSeats([{ ...unrotatedSeat, mode: "digital" }])).toEqual([0]);
    expect(tracker.observeSeats([unrotatedSeat])).toEqual([0]);
    expect(tracker.isValid(snap4, unrotatedSeat)).toBe(false);
  });

  it("gates spotlight quad overlays on matching seat video source identity and sequence", () => {
    const activeSeat: VideoSourceSeat = {
      seat: 0,
      claimed: true,
      mode: "video",
      video_peer_id: "p2",
      video_seq: 4,
      camera_rotated: false,
    };
    const matchingSpotlight = {
      target_seat: 0,
      quad: [
        [0.1, 0.2],
        [0.3, 0.2],
        [0.3, 0.6],
        [0.1, 0.6],
      ] as [number, number][],
      source_peer_id: "p2",
      source_video_seq: 4,
      source_rotated: false,
    };

    expect(spotlightMatchesSeat(matchingSpotlight, activeSeat)).toBe(true);
    expect(spotlightMatchesSeat(matchingSpotlight, { ...activeSeat, video_seq: 5 })).toBe(false);
    expect(spotlightMatchesSeat(matchingSpotlight, { ...activeSeat, video_peer_id: "p3" })).toBe(false);
    expect(spotlightMatchesSeat(matchingSpotlight, { ...activeSeat, camera_rotated: true })).toBe(false);
    expect(spotlightMatchesSeat(matchingSpotlight, { ...activeSeat, mode: "digital" })).toBe(false);
    expect(spotlightMatchesSeat(matchingSpotlight, { ...activeSeat, claimed: false })).toBe(false);
    expect(spotlightMatchesSeat({ ...matchingSpotlight, source_video_seq: null }, activeSeat)).toBe(false);
  });
});
