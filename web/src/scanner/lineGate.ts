// A found card's collector-line reads weighed for proxy cues (proxyCues.ts) before any of them
// settles its printing (review of #285). Every read is checked, whether or not it names one of the
// card's printings: a crop that reads another artwork's real printing is a proxy's line even when
// the evidence (evidence.ts) can't use it. Once one read contradicts the card, no later read settles
// it, and the reads of one card are decided one at a time in the order they were handed in, so a
// slow check of an early contradicting crop is never overtaken by a later read's settlement.

import type { ProxyCue } from "./proxyCues";

/** What one set of reads said of the card being a proxy: `blocks` when its line names another card's or artwork's printing. */
export interface LineCue {
  cue: ProxyCue | null;
  blocks: boolean;
}

export const NO_CUE: LineCue = { cue: null, blocks: false };

/** One card's collector-line decisions (Card first's row; the sheet's close-up uses `applyLineRead`). */
export class LineGate {
  /** A read so far named another card's or artwork's printing: nothing settles from the line after. */
  contradicted = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly cuesOf: (reads: readonly string[]) => Promise<LineCue>,
    private readonly onCue: (c: LineCue) => void = () => undefined,
  ) {}

  /**
   * Weighs `reads`' proxy cues after every earlier call's, then `fold`s them into the card's evidence
   * (whatever they said), then runs `settle` unless any read so far contradicted the card. Resolves
   * with what `settle` returned, or false when it didn't run. Folding in turn is what keeps a later
   * crop's reads out of an earlier crop's settlement before the later crop's own cues are weighed.
   */
  decide<T>(reads: readonly string[], settle: () => T | Promise<T>, fold: () => void = () => undefined): Promise<T | false> {
    const run = this.chain.then(async () => {
      if (reads.some((r) => r.trim())) {
        const c = await this.cuesOf(reads).catch(() => NO_CUE);
        if (c.blocks) this.contradicted = true;
        if (c.cue || c.blocks) this.onCue(c);
      }
      fold();
      return this.contradicted ? (false as const) : await settle();
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Resolves once every proxy-cue check handed in so far (including any queued while waiting) has finished. */
  async idle(): Promise<void> {
    while (true) {
      const p = this.chain;
      await p;
      if (this.chain === p) return;
    }
  }
}

/**
 * The found card after one read of its collector line, in one update: the read's proxy cue (a line
 * cue always replaces a stamp; a stamp only fills an empty one), and its settlement unless this read
 * or an earlier one contradicted the card. A stamp read with a settling line never drops the
 * settlement (it only asks).
 */
export function applyLineRead<F extends { proxyCue?: ProxyCue; lineContradicts?: boolean }>(cur: F, read: LineCue, settlement: Partial<F> | null): F {
  const contradicted = read.blocks || !!cur.lineContradicts;
  return {
    ...cur,
    ...(read.cue && (read.blocks || !cur.proxyCue) ? { proxyCue: read.cue } : {}),
    ...(contradicted ? { lineContradicts: true } : {}),
    ...(settlement && !contradicted ? settlement : {}),
  };
}
