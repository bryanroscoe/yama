// Glare on the card's art (Bryan, 23 Nov 2026: "the glare is really killing me. It was really bad
// for foils"). Measured on his 392 named scans and 104 struggle records that day
// (docs/scanner.md, "Glare and foils"):
// - No filter on one picture gets the art back. Fourteen were tried against the art model (filling
//   the glare in, contrast, highlight compression, gamma, white balance, taking the white sheen out,
//   greying the rainbow): none locked more right cards, and filling the glare in locked 79% against 89%.
// - Two views beat one cleaned view: of two scans of the same printing, the better one was named
//   99.3% of the time, and the two merged so each spot came from the one with less glare 93 to 95%.
//   So the scanner's way past glare is another view of the card: tilted, from another lens, or in
//   another light.
// - Struggle records with the flashlight on had more of the art blown out (a median 2.3% against
//   0.0%), but that was Bryan turning it on for the hard foils, not the flashlight's glare: "The
//   flashlight made it better. The normal lights did it too" (23 Nov 2026). So the scanner turns it
//   on for a card it struggles with (TorchOnStruggle), never off.
// - Blown out here is ARTGLARE_HOT or brighter, as a 3 × 3 mean; GLARE_ART of the art's points
//   blown out is glare: at that share the art model's top match was right 87% of the time against
//   97% below it (at 0.04, 71%).
// - A December 2026 audit of 1,635 production scans (glare quick wins, Dec 2026) found that rule
//   blind to two kinds of glare: a foil's glare that clips one colour channel while the luminance
//   stays under 235, and a sleeve's milky haze over dark art (luminance about 140 to 210, flat). A
//   point now counts as blown out when its brightest channel reaches ARTGLARE_CLIP, and as haze when
//   it is flat, well over the art's own dark level, on dark art (HAZE_*). Offline on the audit's
//   missed scans that found glare on 38.5% of them instead of 23.1%, and more precisely (glare
//   flagged on a miss 26.3% of the time against 18.8%). The haze constants are the audit's first
//   cut [inferred]: the timing records' `glare_haze` shows how often it fires.

import type { Quad, RgbaImage } from "./types";

/** The art box of a modern frame, as shares of the card (the region the glare is measured in). */
const ART = { x0: 0.08, y0: 0.11, x1: 0.92, y1: 0.56 } as const;
/** The grid of points sampled over the art box. */
const GX = 24;
const GY = 16;
/** A point this bright (luminance, 3 × 3 mean) is blown out (the rule before Dec 2026, kept for reference). */
export const ARTGLARE_HOT = 235;
/** A point whose brightest channel (3 × 3 mean) reaches this is blown out: clipped in at least one channel. */
export const ARTGLARE_CLIP = 242;
/**
 * ...when its dimmest channel is also at least this bright: glare is near white, so a saturated
 * red, blue, yellow or cyan in the art (fire, sun, sky) fills a channel without counting. Not in
 * the audit's rule [inferred] (review of #278: a luminance floor still counted yellow and cyan);
 * a foil's cyan-white glare (200, 240, 252) keeps all three channels high.
 */
export const ARTGLARE_CLIP_MIN = 150;
/** Haze: a point between these (luminance; the audit's haze sat about 140 to 210, brighter is the art's own whites)... */
export const HAZE_MIN = 140;
export const HAZE_MAX = 210;
/** ...this much brighter than the art's dark level (its 25th percentile of luminance)... */
export const HAZE_LIFT = 50;
/** ...and this flat (spread of luminance over its neighbourhood, a third of a grid cell either way)... */
export const HAZE_FLAT = 12;
/** ...on art this dark (its dark level at most this): a sleeve's milky sheen over dark art. */
export const HAZE_DARK = 100;
/** This share of the art's points blown out (or hazed) is glare. */
export const GLARE_ART = 0.03;

/** One frame's glare on the art. */
export interface GlareRead {
  /** The share of the art's points blown out or hazed (what GLARE_ART is measured against). */
  share: number;
  /** The share clipped (ARTGLARE_CLIP). */
  clip: number;
  /** The share hazed (HAZE_*), not counting points also clipped. */
  haze: number;
  /**
   * The quarter of the art with the most glare, as the card corner it's nearest (0 top left as
   * printed, clockwise, as the quad's corners), or null with no glare: where the outline marks it.
   */
  corner: 0 | 1 | 2 | 3 | null;
}

const luma = (data: Uint8ClampedArray | Uint8Array, k: number) => 0.299 * data[k]! + 0.587 * data[k + 1]! + 0.114 * data[k + 2]!;

/**
 * The glare on the art box on this frame, with `quad` the card's corners in the image (top left
 * first, clockwise). Cheap: 384 points, nine pixels each, and nine more for the haze test.
 */
export function artGlareRead(img: RgbaImage, quad: Quad): GlareRead {
  const [a, b, c, d] = quad;
  const { width: w, height: h, data } = img;
  const at = (x: number, y: number) => (Math.min(h - 1, Math.max(0, Math.round(y))) * w + Math.min(w - 1, Math.max(0, Math.round(x)))) * 4;
  // The haze neighbourhood: a third of a grid cell either way, at least a pixel.
  const cardW = (Math.hypot(b[0] - a[0], b[1] - a[1]) + Math.hypot(c[0] - d[0], c[1] - d[1])) / 2;
  const reach = Math.max(1, ((ART.x1 - ART.x0) * cardW) / GX / 3);
  const n = GX * GY;
  const lum = new Float32Array(n);
  const flat = new Uint8Array(n);
  const clipped = new Uint8Array(n);
  for (let j = 0; j < GY; j += 1) {
    const v = ART.y0 + ((ART.y1 - ART.y0) * (j + 0.5)) / GY;
    for (let i = 0; i < GX; i += 1) {
      const u = ART.x0 + ((ART.x1 - ART.x0) * (i + 0.5)) / GX;
      const x = (1 - v) * ((1 - u) * a[0] + u * b[0]) + v * ((1 - u) * d[0] + u * c[0]);
      const y = (1 - v) * ((1 - u) * a[1] + u * b[1]) + v * ((1 - u) * d[1] + u * c[1]);
      let r = 0;
      let g = 0;
      let bl = 0;
      let lo = Infinity;
      let hi = -Infinity;
      for (let dy = -1; dy <= 1; dy += 1)
        for (let dx = -1; dx <= 1; dx += 1) {
          const k = at(x + dx, y + dy);
          r += data[k]!;
          g += data[k + 1]!;
          bl += data[k + 2]!;
          const l = luma(data, at(x + dx * reach, y + dy * reach));
          lo = Math.min(lo, l);
          hi = Math.max(hi, l);
        }
      const p = j * GX + i;
      lum[p] = (0.299 * r + 0.587 * g + 0.114 * bl) / 9;
      clipped[p] = Math.max(r, g, bl) / 9 >= ARTGLARE_CLIP && Math.min(r, g, bl) / 9 >= ARTGLARE_CLIP_MIN ? 1 : 0;
      flat[p] = hi - lo <= HAZE_FLAT ? 1 : 0;
    }
  }
  const dark = Float32Array.from(lum).sort()[Math.floor(n / 4)]!;
  const hazeOn = dark <= HAZE_DARK;
  let clip = 0;
  let haze = 0;
  const quarters = [0, 0, 0, 0];
  for (let p = 0; p < n; p += 1) {
    const hazed = !clipped[p] && hazeOn && flat[p] === 1 && lum[p]! >= HAZE_MIN && lum[p]! <= HAZE_MAX && lum[p]! >= dark + HAZE_LIFT;
    if (!clipped[p] && !hazed) continue;
    if (clipped[p]) clip += 1;
    else haze += 1;
    const right = p % GX >= GX / 2;
    const low = Math.floor(p / GX) >= GY / 2;
    quarters[low ? (right ? 2 : 3) : right ? 1 : 0]! += 1;
  }
  const most = quarters.indexOf(Math.max(...quarters));
  return { share: (clip + haze) / n, clip: clip / n, haze: haze / n, corner: clip + haze > 0 ? (most as 0 | 1 | 2 | 3) : null };
}

/** The share of the art box's points blown out or hazed on this frame (artGlareRead's `share`). */
export function artGlare(img: RgbaImage, quad: Quad): number {
  return artGlareRead(img, quad).share;
}

/** Glare on this card this long while it goes unnamed: say so ("tilt it"). */
export const GLARE_HINT_MS = 1000;

/**
 * Whether the card being looked for has glare on its art, frame by frame: on two of the last
 * three frames read, or far over the line on one (a glare spot comes and goes as the hand moves).
 * `seeking` is a card in view the scanner is still trying to name; anything else starts it again.
 */
export class GlareWatch {
  private recent: boolean[] = [];
  private since: number | null = null;
  /** The most glare seen on the card being looked for (for its timing record). */
  peak = 0;

  frame(glare: number | null, seeking: boolean, now: number): { glary: boolean; hint: boolean } {
    if (!seeking || glare == null) {
      this.reset();
      return { glary: false, hint: false };
    }
    this.peak = Math.max(this.peak, glare);
    this.recent.push(glare >= GLARE_ART);
    if (this.recent.length > 3) this.recent.shift();
    const glary = glare >= 2 * GLARE_ART || this.recent.filter(Boolean).length >= 2;
    if (!glary) this.since = null;
    else this.since ??= now;
    return { glary, hint: glary && now - this.since! >= GLARE_HINT_MS };
  }

  /** A new card, or none: nothing seen yet. */
  reset(): void {
    this.recent = [];
    this.since = null;
    this.peak = 0;
  }
}

/** A card the scanner can't name this long with the flashlight off: the flashlight goes on. */
export const TORCH_ON_MS = 1500;

/**
 * The flashlight on for a card the scanner struggles with (Bryan, 23 Nov 2026, after #207 turned it
 * off for glare: "The flashlight made it better ... It was hard to scan them with no flashlight on
 * too"). A card it's reading and can't name for TORCH_ON_MS with the flashlight off: on, once a
 * session. The person's choice stands: once they have used the flashlight button (`person`), or the
 * flashlight has been seen on and then off (the camera reopened), it's never turned on by itself
 * again that session. Not on a frame whose art may name the card this pass (`hold`): the next frame
 * that doesn't. `frame` asks once; `answered` says whether the camera took it.
 */
export class TorchOnStruggle {
  private since: number | null = null;
  /** Asked the camera to turn it on (once a session). */
  private asked = false;
  /** The camera turned it on this session (for the record, whatever happened after). */
  turnedOn = false;
  /** Seen on, by anyone, and then seen off. */
  private seenOn = false;
  private leftOff = false;

  /** One frame: `struggling`, a card being read and not yet named. True when the flashlight should go on now. */
  frame(struggling: boolean, torchOn: boolean, now: number, o: { person?: boolean; hold?: boolean } = {}): boolean {
    if (torchOn) this.seenOn = true;
    else if (this.seenOn) this.leftOff = true;
    if (torchOn || this.asked || this.leftOff || o.person || !struggling) {
      this.since = null;
      return false;
    }
    this.since ??= now;
    if (o.hold || now - this.since < TORCH_ON_MS) return false;
    this.asked = true;
    this.since = null;
    return true;
  }

  /** The camera's answer to turning it on: taken, or not (then not asked again). */
  answered(ok: boolean): void {
    if (ok) this.turnedOn = true;
  }
}

// Exposure down for glare (Bryan, 23 Nov 2026: "be nice to be able to change the exposure"; "you can
// make a new app install. Let's make this as good as possible"). A blown-out patch of art has no
// detail left for the art model; less exposure shrinks the blown-out area and keeps the detail under
// a foil's sheen, and is another view of the card besides. Where the camera can change its exposure
// (the app's own camera since #210; Chrome's where it offers it).

/** Glare this long on a card the scanner is reading: the exposure goes down (and again, as long again, one step more). */
export const EXPOSE_GLARE_MS = 800;
/** By this much (EV) a step, within the camera's range. */
export const GLARE_EV = 1;
/**
 * At most this many steps (Dec 2026 glare audit: one stop often left a foil's glare clipped; 0, then
 * -1, then -2 EV while the glare stays). Back where the person had it once the card is named or gone.
 */
export const GLARE_STEPS = 2;

/** The camera's exposure range, in EV. */
export interface ExposureRange {
  min: number;
  max: number;
  step: number;
}

/** A restore the camera refused is asked again this many times, then let go. */
const RESTORE_TRIES = 3;

/**
 * The exposure down while glare stays on the art of a card being read, a step at a time (GLARE_EV,
 * up to GLARE_STEPS), and back to where the person had it (Scan settings) once that card is named
 * or gone. Theirs stands: moved while down, it's left where they put it (and not stepped further).
 * `frame` says the exposure to set now (or null); `answered` whether a lowering was taken,
 * `restored` whether a restore was: until the camera has gone back, the exposure it came from is
 * kept, a refused restore is asked again (RESTORE_TRIES), and nothing is lowered meanwhile (Codex
 * review of #212: a lowering from a restore not yet taken started from the lowered value).
 */
export class ExposureOnGlare {
  private since: number | null = null;
  /** Down: the exposure it went down from, the one it set, and how many steps that was. */
  private down: { from: number; to: number; steps: number } | null = null;
  /** A lowering asked for and not yet answered: where it was before it (null: not down at all). */
  private asking: { to: number; steps: number } | null | undefined;
  /** A restore asked for and not yet answered. */
  private restoring = false;
  private tries = 0;

  /** Whether it has the exposure down now (or on its way back). */
  get isDown(): boolean {
    return !!this.down;
  }

  /** How many steps down it is now (0: not down), for the timing record. */
  get steps(): number {
    return this.down?.steps ?? 0;
  }

  frame(glary: boolean, reading: boolean, now: number, exposure: number, range: ExposureRange | null): number | null {
    if (!range || this.restoring) {
      this.since = null;
      return null;
    }
    const near = (a: number, b: number) => Math.abs(a - b) <= range.step / 2;
    if (this.down) {
      const d = this.down;
      if (reading) {
        // Still glary: one step more, unless it's as far as it goes, a step is on its way, or the
        // person has moved it meanwhile.
        if (!glary || d.steps >= GLARE_STEPS || this.asking !== undefined || !near(exposure, d.to)) {
          this.since = null;
          return null;
        }
        this.since ??= now;
        if (now - this.since < EXPOSE_GLARE_MS) return null;
        this.since = null;
        const to = Math.max(range.min, d.from - (d.steps + 1) * GLARE_EV);
        if (to > d.to - range.step / 2) return null;
        this.asking = { to: d.to, steps: d.steps };
        this.down = { from: d.from, to, steps: d.steps + 1 };
        return to;
      }
      this.since = null;
      // Moved by the person meanwhile (neither where it was, where it went, nor the step before a
      // step still on its way): theirs stands (Codex review of #278).
      const stepping = this.asking ? near(exposure, this.asking.to) : false;
      if (!near(exposure, d.to) && !near(exposure, d.from) && !stepping) {
        this.down = null;
        this.asking = undefined;
        return null;
      }
      this.restoring = true;
      this.asking = undefined;
      return d.from;
    }
    if (!reading || !glary) {
      this.since = null;
      return null;
    }
    this.since ??= now;
    if (now - this.since < EXPOSE_GLARE_MS) return null;
    this.since = null;
    const to = Math.max(range.min, exposure - GLARE_EV);
    // Already as low as it goes: nothing to do.
    if (to > exposure - range.step / 2) return null;
    this.down = { from: exposure, to, steps: 1 };
    this.asking = null;
    this.tries = 0;
    return to;
  }

  /** The camera's answer to a lowering: not taken, so it's where it was before that step. */
  answered(ok: boolean): void {
    const before = this.asking;
    this.asking = undefined;
    if (ok || before === undefined || !this.down) return;
    this.down = before ? { ...this.down, ...before } : null;
  }

  /** The camera's answer to a restore: taken, it's back; refused, asked again on a later frame, a few times. */
  restored(ok: boolean): void {
    this.restoring = false;
    if (ok || ++this.tries >= RESTORE_TRIES) this.down = null;
  }

  /** Another camera: what this one did to the last one's exposure is nothing to put back. */
  forget(): void {
    this.down = null;
    this.asking = undefined;
    this.restoring = false;
    this.since = null;
  }
}
