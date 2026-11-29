// Four scan options kept on this device (Scan settings; docs/plans/scanner-match-cardvision.md, stage 5):
//
// - Card first, printing after (item 22): a card's row appears as soon as the card is named, and
//   its printing is worked out after. Off until phone timings support it (the plan's rule: an
//   option first, the default flips on the records).
// - Tie by price (item 26): printings the scanner can't tell apart, priced within 15% of each other,
//   are filed as the dearest and marked "by price". Off unless chosen (Bryan, 22 Nov 2026).
// - Feedback by price (item 28): a short buzz per card, a different one for a card worth the
//   threshold, and the chime pitched by price. On by default.
// - Fast printing (Bryan, 29 Nov 2026: "a scanning mode that does not care about exact printing but
//   just tries to get close like the other proxy ones"): a real card is filed under the plainest
//   printing that looks about as close as the closest, as a proxy is (look.ts `proxyPick`), without
//   reading its collector line. Off unless chosen.

export const CARD_FIRST_KEY = "yama.scan.cardFirst";
export const TIE_BY_PRICE_KEY = "yama.scan.tieByPrice";
export const BY_PRICE_KEY = "yama.scan.feedbackByPrice";
export const FAST_PRINTING_KEY = "yama.scan.fastPrinting";

function store(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function read(key: string, fallback: boolean): boolean {
  try {
    const v = store()?.getItem(key);
    return v == null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

function write(key: string, on: boolean) {
  try {
    store()?.setItem(key, on ? "1" : "0");
  } catch {
    /* storage off */
  }
}

export const cardFirstOn = () => read(CARD_FIRST_KEY, false);
export const setCardFirst = (on: boolean) => write(CARD_FIRST_KEY, on);
export const tieByPriceOn = () => read(TIE_BY_PRICE_KEY, false);
export const setTieByPrice = (on: boolean) => write(TIE_BY_PRICE_KEY, on);
export const feedbackByPriceOn = () => read(BY_PRICE_KEY, true);
export const setFeedbackByPrice = (on: boolean) => write(BY_PRICE_KEY, on);
export const fastPrintingOn = () => read(FAST_PRINTING_KEY, false);
/** Whether this device has chosen exact or fast yet (the first collection scan asks). */
export const fastPrintingChosen = () => {
  try {
    // No storage at all: the answer couldn't be kept, so don't ask every time.
    const s = store();
    return !s || s.getItem(FAST_PRINTING_KEY) != null;
  } catch {
    return true;
  }
};
export const setFastPrinting = (on: boolean) => write(FAST_PRINTING_KEY, on);
