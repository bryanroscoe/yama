// For tests: an account's printers, papers and cutters as the server lists them (gear.rs), and the
// few writes the print pages make to them. Whose number wins is the server's to say, tested there.
import type { Gear, GearKind, Preset } from "./api";

const item = (id: string, name: string) => ({ id, name, notes: "", profiles: [] });

export function fakeGear(names: Partial<Record<GearKind, Record<string, string>>> = {}, more: Partial<Gear> = {}): Gear {
  const of = (k: GearKind) => Object.entries(names[k] ?? {}).map(([id, name]) => item(id, name));
  return {
    printers: of("printer"),
    papers: of("paper").map((p) => ({ ...p, page: null, page_w: null, page_h: null })),
    cutters: of("cutter").map((c) => ({ ...c, offsets: {}, cut_log: [], studio: [], needs_test: [] })),
    setups: [],
    cut_settings: [],
    questions: [],
    max: 60,
    ...more,
  };
}

type Json = Record<string, unknown>;

/** Answers `/api/print/gear`, its items and presets, changing `gear`; undefined for any other path. */
export function answerGear(gear: Gear, path: string, init?: { method?: string; json?: unknown }): Gear | undefined {
  const json = (init?.json ?? {}) as Json;
  const [, , , area, id, what] = path.split("/");
  if (area === "gear") {
    if (!init?.method) return { ...gear };
    if (what === "studio") {
      gear.cutters = gear.cutters.map((c) => (c.id === id ? { ...c, studio: [...c.studio, { time: null, note: "", after: [], ...(json as { id: string; date: string }) }] } : c));
      return { ...gear };
    }
    for (const list of ["printers", "papers", "cutters"] as const) {
      const all = gear[list] as { id: string }[];
      if (init.method === "DELETE" || what === "merge") (gear[list] as unknown) = all.filter((x) => x.id !== id);
      else if (all.some((x) => x.id === id)) (gear[list] as unknown) = all.map((x) => (x.id === id ? { ...x, ...json } : x));
      else if (list === `${json.kind as string}s`) (gear[list] as unknown) = [...all, ...(fakeGear({ [json.kind as GearKind]: { [id!]: json.name as string } })[list] as object[]).map((x) => ({ ...x, ...json }))];
    }
    return { ...gear };
  }
  if (area === "presets") {
    const { printer_id, paper_id, ...preset } = json;
    gear.setups = gear.setups.map((s) => {
      const there = s.presets.some((p) => p.id === id);
      if (!there && (s.printer_id !== printer_id || s.paper_id !== paper_id)) return s;
      const rest = json.chosen ? s.presets.map((p) => ({ ...p, chosen: false })) : s.presets;
      return { ...s, presets: init?.method === "DELETE" ? rest.filter((p) => p.id !== id) : there ? rest.map((p) => (p.id === id ? ({ ...p, ...preset } as Preset) : p)) : [...rest, { id: id!, ...preset } as Preset] };
    });
    return { ...gear };
  }
  if (area !== "numbers") return undefined;
  if (json.what === "backs") {
    const { printer_id, paper_id, key, value } = json as { printer_id: string; paper_id: string; key: string; value: object };
    const old = gear.setups.find((s) => s.printer_id === printer_id && s.paper_id === paper_id) ?? { printer_id, paper_id, backs: {}, colour: null, calibration_log: [], presets: [] };
    if (json.if_unset && old.backs[key]) return { ...gear };
    gear.setups = [...gear.setups.filter((s) => s !== old), { ...old, backs: { ...old.backs, [key]: { ...old.backs[key], ...value } } }];
  }
  return { ...gear };
}

/** A profile's `printer` and `paper` are its gear's names. */
export const withNames = <P extends object>(gear: Gear, p: P): P => {
  const ids = p as { printer_id?: string; paper_id?: string; cutter_id?: string };
  const name = (list: { id: string; name: string }[], id?: string) => list.find((x) => x.id === id)?.name ?? "";
  return { ...p, ...(ids.printer_id !== undefined && { printer: name(gear.printers, ids.printer_id) }), ...(ids.paper_id !== undefined && { paper: name(gear.papers, ids.paper_id) }), ...(ids.cutter_id !== undefined && { cutter: name(gear.cutters, ids.cutter_id) }) };
};
