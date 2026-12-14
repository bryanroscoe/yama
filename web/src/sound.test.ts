import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("holdSound", () => {
  it("suspends audio once the last page using it lets go", async () => {
    const suspend = vi.fn(() => Promise.resolve());
    class FakeAudio {
      state = "running";
      suspend = suspend;
      resume = () => Promise.resolve();
    }
    vi.stubGlobal("window", { AudioContext: FakeAudio });
    const { holdSound, unlockSound } = await import("./sound");
    const scanner = holdSound();
    const deckCheck = holdSound();
    expect(unlockSound()).toBe(true);
    scanner();
    expect(suspend).not.toHaveBeenCalled();
    deckCheck();
    expect(suspend).toHaveBeenCalledTimes(1);
    // Releasing twice does nothing more.
    deckCheck();
    expect(suspend).toHaveBeenCalledTimes(1);
  });

  it("resumes a previously suspended context when re-acquired", async () => {
    let resumeCalls = 0;
    class FakeAudio {
      state = "running";
      suspend() {
        this.state = "suspended";
        return Promise.resolve();
      }
      resume() {
        resumeCalls += 1;
        this.state = "running";
        return Promise.resolve();
      }
    }
    vi.stubGlobal("window", { AudioContext: FakeAudio });
    const { holdSound, unlockSound } = await import("./sound");
    const first = holdSound();
    unlockSound();
    first();
    expect(resumeCalls).toBe(0);
    const second = holdSound();
    expect(resumeCalls).toBe(1);
    second();
  });
});

describe("playTone", () => {
  const tone = { wave: "sine" as const, gain: 0.1, notes: [[880, 0, 0.05] as [number, number, number]] };

  it("resumes a suspended context while held and plays when resume succeeds promptly", async () => {
    let starts = 0;
    let resolveResume!: () => void;
    class FakeAudio {
      state = "suspended";
      currentTime = 0;
      destination = {};
      suspend = () => Promise.resolve();
      resume() {
        return new Promise<void>((resolve) => {
          resolveResume = () => {
            this.state = "running";
            resolve();
          };
        });
      }
      createBuffer = () => ({});
      createBufferSource = () => ({ buffer: null, connect() {}, start() {} });
      createOscillator = () => ({
        type: "sine",
        frequency: { value: 0 },
        connect(node: unknown) {
          return node;
        },
        start() {
          starts += 1;
        },
        stop() {},
      });
      createGain = () => ({
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {
          return this;
        },
      });
    }
    vi.stubGlobal("window", { AudioContext: FakeAudio });
    const { holdSound, playTone, unlockSound } = await import("./sound");
    const release = holdSound();
    unlockSound();
    resolveResume();
    await Promise.resolve();

    // Suspend again and play without another tap: prompt resume plays the tone.
    const ctx = new FakeAudio();
    void ctx;
    // Simulate OS suspending/holding after holdSound; test fresh suspended state on playTone.
    release();
    vi.resetModules();
    vi.stubGlobal("window", { AudioContext: FakeAudio });
    const m = await import("./sound");
    const held = m.holdSound();
    expect(m.unlockSound()).toBe(false);
    // Reset starts after buffer-source tap attempt and trigger playTone directly while suspended.
    starts = 0;
    m.playTone(tone);
    resolveResume();
    await Promise.resolve();
    expect(starts).toBe(1);
    held();
  });

  it("drops stale tones when resume resolves after the 250 ms window or after release", async () => {
    vi.useFakeTimers();
    let starts = 0;
    const resolvers: (() => void)[] = [];
    class FakeAudio {
      state = "suspended";
      currentTime = 0;
      destination = {};
      suspend = () => Promise.resolve();
      resume() {
        return new Promise<void>((resolve) => {
          resolvers.push(() => {
            this.state = "running";
            resolve();
          });
        });
      }
      createOscillator = () => ({
        type: "sine",
        frequency: { value: 0 },
        connect(node: unknown) {
          return node;
        },
        start() {
          starts += 1;
        },
        stop() {},
      });
      createGain = () => ({
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {
          return this;
        },
      });
    }
    try {
      vi.stubGlobal("window", { AudioContext: FakeAudio });
      const { holdSound, playTone } = await import("./sound");
      const release = holdSound();
      playTone(tone);
      await vi.advanceTimersByTimeAsync(260);
      resolvers.shift()?.();
      await Promise.resolve();
      expect(starts).toBe(0);

      // Even within 250 ms, releasing holdSound before resume completes drops the tone.
      vi.resetModules();
      vi.stubGlobal("window", { AudioContext: FakeAudio });
      const m2 = await import("./sound");
      const release2 = m2.holdSound();
      m2.playTone(tone);
      release2();
      resolvers.shift()?.();
      await Promise.resolve();
      expect(starts).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
