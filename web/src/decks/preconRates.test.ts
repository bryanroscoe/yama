import { describe, expect, it } from "vitest";
import type { PreconItem, PreconList } from "../lab/api";
import { preconRates, sortRate } from "./preconRates";

const precon = (id: string, p4: number | null, over: Partial<PreconItem> = {}): PreconItem =>
  ({
    id,
    lab_id: `precons/${id}`,
    name: `${id} name`,
    set_code: "TST",
    set_name: null,
    released: null,
    commanders: [],
    color_identity: "",
    same_list_as: null,
    card_count: 100,
    art: null,
    playgroup: null,
    rating: p4 == null ? null : ({ p4_field: p4, games: 12 } as PreconItem["rating"]),
    ...over,
  }) as PreconItem;

describe("precon rates", () => {
  it("keys each rated precon by the list it is filed under, preferring the precon filed under itself", () => {
    const list: PreconList = {
      run: null,
      precons: [precon("reprint", 0.4, { same_list_as: "first" }), precon("first", 0.25), precon("unrated", null)],
    };
    const rates = preconRates(list);
    expect([...rates.keys()]).toEqual(["first"]);
    expect(rates.get("first")).toEqual({ name: "first name", rate: 0.25, games: 12, confidence: null });
    // A reprint alone stands for its list.
    expect(preconRates({ run: null, precons: [precon("reprint", 0.4, { same_list_as: "first" })] }).get("first")?.rate).toBe(0.4);
    expect(preconRates(undefined).size).toBe(0);
  });

  it("gives the sort no rate for a precon the simulator can't judge", () => {
    const rated = (level: "ok" | "doubtful" | "unreliable") => {
      const rating = { p4_field: 0.6, games: 12, confidence: { level, reasons: [] } } as unknown as PreconItem["rating"];
      return preconRates({ run: null, precons: [precon("a", 0.6, { rating })] }).get("a");
    };
    expect(sortRate(rated("ok"))).toBe(0.6);
    expect(sortRate(rated("doubtful"))).toBe(0.6);
    expect(sortRate(rated("unreliable"))).toBeNull();
    expect(sortRate(null)).toBeNull();
  });
});
