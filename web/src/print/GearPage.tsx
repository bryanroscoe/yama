// `/print/gear`: the printers, papers and cutters print profiles are made of (Bryan, 28 Dec 2026:
// "Can we save these different offsets to the concept of a printer, cutter, and/or paper"). Each
// with its notes and what was measured for it; for a printer with a paper, what to choose in the
// computer's print dialog too. Measuring is the Calibrate page's.
import { cleanCalibrationLog, cleanCutLog, MAT_WORDS, numberWords, PAGE_SIZES, type CutMat, type PageSize } from "@yama/core/print";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { ask } from "../components/confirm";
import { HelpPopover } from "../components/HelpPopover";
import { MoreMenu } from "../components/MoreMenu";
import { ActionBar, BackLink, Button, ButtonLink, CheckRow, Details, EmptyState, ErrorText, Field, Loading, PageHeader, StatusPill } from "../components/ui";
import { deleteGear, deletePreset, mergeGear, putGear, putPreset, type Cutter, type Gear, type GearItem, type GearKind, type Paper, type Preset, type Setup } from "./api";
import { keepGear, useGear } from "./gearNumbers";
import { keyWords, NeedsTest, Question, StudioChanges } from "./GearParts";
import { PRESET_FIELDS, PresetFacts } from "./Presets";
import { newProfileId } from "./profileCache";
import "./print.css";

const WORDS: Record<GearKind, { title: string; one: string; example: string }> = {
  printer: { title: "Printers", one: "printer", example: "e.g. ET-8550" },
  paper: { title: "Papers", one: "paper", example: "e.g. Matte 250 g, letter" },
  cutter: { title: "Cutters", one: "cutting machine", example: "e.g. CAMEO 5 Alpha" },
};
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function GearPage() {
  const q = useGear();
  const gear = q.data;
  const none = gear && !gear.printers.length && !gear.papers.length && !gear.cutters.length;
  return (
    <main className="page pp-gear">
      <BackLink to="/print" label="Back to print projects" text="Print proxies" />
      <PageHeader
        title="Equipment"
        actions={
          <HelpPopover label="Equipment">
            <p>Your printers, papers and cutters. A print profile is one of each, with a layout. What you measure belongs to them, so every profile and project with them has it:</p>
            <ul>
              <li>Back alignment and colour: a printer with one paper.</li>
              <li>Cut offset: a cutter, for each mat.</li>
              <li>Blade, force, speed and passes: a paper on a cutter.</li>
            </ul>
            <p>Your notes and computer settings are only shown to you, never on a shared project.</p>
          </HelpPopover>
        }
      />
      {q.isPending ? (
        <Loading>Loading your printers…</Loading>
      ) : !gear ? (
        <ErrorText error={q.error} retry={() => void q.refetch()} />
      ) : (
        <>
          {gear.questions.map((x) => (
            <Question key={`${x.what} ${x.printer_id} ${x.paper_id} ${x.cutter_id} ${x.key}`} question={x} gear={gear} />
          ))}
          {none && (
            <EmptyState variant="panel" title="Nothing here yet">
              Name your printer and the papers you print on. If you cut on a Silhouette, name it too.
            </EmptyState>
          )}
          <Section kind="printer" gear={gear} />
          <Section kind="paper" gear={gear} />
          {gear.setups.length > 0 && (
            <section className="pp-gear-section" aria-labelledby="gear-setups">
              <h2 id="gear-setups">Each printer with each paper</h2>
              <ul className="pp-profiles">
                {gear.setups.map((s) => (
                  <SetupRow key={`${s.printer_id} ${s.paper_id}`} setup={s} gear={gear} />
                ))}
              </ul>
            </section>
          )}
          <Section kind="cutter" gear={gear} />
        </>
      )}
    </main>
  );
}

function Section({ kind, gear }: { kind: GearKind; gear: Gear }) {
  const list: GearItem[] = gear[`${kind}s`];
  const [adding, setAdding] = useState<string | null>(null);
  const { title, one } = WORDS[kind];
  return (
    <section className="pp-gear-section" aria-labelledby={`gear-${kind}`}>
      <h2 id={`gear-${kind}`}>{title}</h2>
      {list.length > 0 && (
        <ul className="pp-profiles">
          {list.map((x) => (
            <ItemRow key={x.id} kind={kind} item={x} gear={gear} />
          ))}
        </ul>
      )}
      {adding ? (
        <ItemForm key={adding} kind={kind} id={adding} onDone={() => setAdding(null)} />
      ) : (
        <ActionBar>
          <Button size="small" disabled={list.length >= gear.max} onClick={() => setAdding(newProfileId())}>
            Add a {one}
          </Button>
        </ActionBar>
      )}
    </section>
  );
}

function ItemForm({ kind, id, item, onDone }: { kind: GearKind; id: string; item?: GearItem; onDone: () => void }) {
  const qc = useQueryClient();
  const was = item as Paper | undefined;
  const [d, setD] = useState({ name: item?.name ?? "", notes: item?.notes ?? "", page: was?.page ?? "", w: String(was?.page_w ?? ""), h: String(was?.page_h ?? "") });
  const save = useMutation({
    mutationFn: () => {
      const page =
        kind !== "paper" || (d.page === (was?.page ?? "") && d.w === String(was?.page_w ?? "") && d.h === String(was?.page_h ?? ""))
          ? {}
          : d.page === "custom"
            ? { page: "custom" as PageSize, page_w: Number(d.w), page_h: Number(d.h) }
            : { page: (d.page || null) as PageSize | null };
      // Only what was changed here: Claude or another device may have changed the rest.
      return putGear(id, { ...(item ? {} : { kind }), ...(d.name !== item?.name && { name: d.name.trim() }), ...(d.notes !== (item?.notes ?? "") && { notes: d.notes }), ...page });
    },
    onSuccess: (g) => (keepGear(qc, g), onDone()),
  });
  const { one, example } = WORDS[kind];
  const sized = d.page !== "custom" || [d.w, d.h].every((v) => Number(v) >= 50 && Number(v) <= 1500);
  return (
    <form
      className="pp-profile-form"
      aria-label={item ? `Edit ${item.name}` : `Add a ${one}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (d.name.trim() && sized && !save.isPending) save.mutate();
      }}
    >
      <Field label="Name">
        <input autoFocus value={d.name} maxLength={120} placeholder={example} disabled={save.isPending} onChange={(e) => setD({ ...d, name: e.target.value })} />
      </Field>
      {kind === "paper" && (
        <Field label="Size (optional)">
          <select value={d.page} disabled={save.isPending} onChange={(e) => setD({ ...d, page: e.target.value as PageSize | "" })}>
            <option value="">Not noted</option>
            {(Object.keys(PAGE_SIZES) as (keyof typeof PAGE_SIZES)[]).map((k) => (
              <option key={k} value={k}>
                {PAGE_SIZES[k].label}
              </option>
            ))}
            <option value="custom">Another size</option>
          </select>
        </Field>
      )}
      {kind === "paper" && d.page === "custom" && (
        <div className="pp-pair">
          <Field label="Width (mm)" className="pp-num">
            <input type="number" min={50} max={1500} step={0.1} value={d.w} disabled={save.isPending} onChange={(e) => setD({ ...d, w: e.target.value })} />
          </Field>
          <Field label="Height (mm)" className="pp-num">
            <input type="number" min={50} max={1500} step={0.1} value={d.h} disabled={save.isPending} onChange={(e) => setD({ ...d, h: e.target.value })} />
          </Field>
        </div>
      )}
      <Field label="Notes (optional)">
        <textarea rows={3} value={d.notes} maxLength={2000} disabled={save.isPending} onChange={(e) => setD({ ...d, notes: e.target.value })} />
      </Field>
      <ActionBar>
        <Button type="submit" size="small" variant="primary" disabled={!d.name.trim() || !sized || save.isPending}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        <Button size="small" variant="quiet" disabled={save.isPending} onClick={onDone}>
          Cancel
        </Button>
      </ActionBar>
      {save.error && <ErrorText error={save.error} small />}
    </form>
  );
}

/** Two of a kind that are really one: its sheets and numbers go with the one that stays. */
function MergeForm({ kind, item, others, onDone }: { kind: GearKind; item: GearItem; others: GearItem[]; onDone: () => void }) {
  const qc = useQueryClient();
  const [into, setInto] = useState("");
  const merge = useMutation({ mutationFn: (to: string) => mergeGear(item.id, to), onSuccess: (g) => (keepGear(qc, g), onDone()) });
  const target = others.find((x) => x.id === into);
  const go = async () => {
    if (!target) return;
    if (await ask({ title: `Merge "${item.name}" into "${target.name}"?`, body: `"${target.name}" keeps its numbers and takes the other's where it has none. Their sheets count together. This can't be undone.`, confirm: "Merge", danger: true })) merge.mutate(target.id);
  };
  return (
    <form
      className="pp-profile-form"
      aria-label={`Merge ${item.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        void go();
      }}
    >
      <Field label={`The same ${WORDS[kind].one} as`}>
        <select autoFocus value={into} disabled={merge.isPending} onChange={(e) => setInto(e.target.value)}>
          <option value="">Choose one</option>
          {others.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
        </select>
      </Field>
      <ActionBar>
        <Button type="submit" size="small" disabled={!target || merge.isPending}>
          {merge.isPending ? "Merging…" : "Merge"}
        </Button>
        <Button size="small" variant="quiet" disabled={merge.isPending} onClick={onDone}>
          Cancel
        </Button>
      </ActionBar>
      {merge.error && <ErrorText error={merge.error} small />}
    </form>
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  if (!rows.length) return null;
  return (
    <dl className="pp-profile-facts pp-preset-facts small">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ItemRow({ kind, item, gear }: { kind: GearKind; item: GearItem; gear: Gear }) {
  const qc = useQueryClient();
  const [doing, setDoing] = useState<"edit" | "merge" | null>(null);
  const others = (gear[`${kind}s`] as GearItem[]).filter((x) => x.id !== item.id);
  const remove = useMutation({ mutationFn: () => deleteGear(item.id), onSuccess: (g) => keepGear(qc, g) });
  const drop = async () => {
    if (await ask({ title: `Delete "${item.name}"?`, body: "Its notes, numbers and logged sheets go too.", confirm: "Delete", danger: true })) remove.mutate();
  };
  const paper = kind === "paper" ? (item as Paper) : null;
  const size = paper?.page ? (paper.page === "custom" ? `${paper.page_w} × ${paper.page_h} mm` : PAGE_SIZES[paper.page].label) : null;
  return (
    <li className="pp-profile">
      {doing === "edit" ? (
        <ItemForm kind={kind} id={item.id} item={item} onDone={() => setDoing(null)} />
      ) : doing === "merge" ? (
        <MergeForm kind={kind} item={item} others={others} onDone={() => setDoing(null)} />
      ) : (
        <>
          <div className="pp-profile-head">
            <h3>{item.name}</h3>
            <ActionBar>
              <Button size="small" aria-label={`Edit ${item.name}`} onClick={() => setDoing("edit")}>
                Edit
              </Button>
              {(others.length > 0 || !item.profiles.length) && (
                <MoreMenu
                  size="small"
                  variant="outline"
                  title={item.name}
                  label={
                    <>
                      More<span className="visually-hidden"> for {item.name}</span>
                    </>
                  }
                >
                  {others.length > 0 && <Button onClick={() => setDoing("merge")}>Merge with another</Button>}
                  {!item.profiles.length && (
                    <Button danger disabled={remove.isPending} onClick={() => void drop()}>
                      Delete
                    </Button>
                  )}
                </MoreMenu>
              )}
            </ActionBar>
          </div>
          <Facts rows={[...(size ? ([["Size", size]] as [string, ReactNode][]) : []), ["Profiles", item.profiles.length ? item.profiles.map((p) => p.name).join(", ") : <span className="dim">None</span>]]} />
          {item.notes && <p className="small pp-profile-notes">{item.notes}</p>}
          {kind === "cutter" && <CutterNumbers cutter={item as Cutter} gear={gear} />}
          {remove.error && <ErrorText error={remove.error} small />}
        </>
      )}
    </li>
  );
}

const calibrate = (profile: { id: string } | undefined) => (profile ? `/print/calibrate?profile=${encodeURIComponent(profile.id)}` : null);

function CutterNumbers({ cutter: c, gear }: { cutter: Cutter; gear: Gear }) {
  const log = cleanCutLog(c.cut_log);
  const mats = (Object.keys(MAT_WORDS) as CutMat[]).filter((m) => c.offsets[m] || log.some((r) => r.mat === m));
  const settings = gear.cut_settings.filter((x) => x.cutter_id === c.id);
  const to = calibrate(c.profiles[0]);
  return (
    <>
      <NeedsTest cutter={c} />
      <Facts
        rows={[
          ...mats.map((m): [string, ReactNode] => {
            const sheets = log.filter((r) => r.mat === m).length;
            const asked = gear.questions.some((x) => x.what === "cut_offset" && x.cutter_id === c.id && x.key === m);
            return [MAT_WORDS[m], `${c.offsets[m] ? `Cut offset ${numberWords("cut_offset", c.offsets[m])}` : asked ? "Different in your profiles: choose above" : "Not measured"}${sheets ? `, ${count(sheets, "sheet")} read` : ""}`];
          }),
          ...settings.map((x): [string, ReactNode] => [gear.papers.find((p) => p.id === x.paper_id)?.name ?? "A paper", numberWords("cut_settings", x.value)]),
        ]}
      />
      <Details label={`Studio calibration${c.studio.length ? ` (${c.studio.length})` : ""}`}>
        <p className="small dim">Changed its own Print &amp; Cut calibration in Silhouette Studio? Say when: cuts from before it leave the average, and Yama asks for a new cut test.</p>
        <StudioChanges cutter={c} />
      </Details>
      {to && (
        <ActionBar>
          <ButtonLink size="small" variant="quiet" to={to}>
            Calibrate it
          </ButtonLink>
        </ActionBar>
      )}
    </>
  );
}

function SetupRow({ setup: s, gear }: { setup: Setup; gear: Gear }) {
  const printer = gear.printers.find((x) => x.id === s.printer_id);
  const paper = gear.papers.find((x) => x.id === s.paper_id);
  const [form, setForm] = useState<{ id: string; preset?: Preset } | null>(null);
  if (!printer || !paper) return null;
  const sheets = cleanCalibrationLog(s.calibration_log).length;
  const turns = Object.entries(s.backs);
  const to = calibrate(printer.profiles.find((p) => paper.profiles.some((x) => x.id === p.id)));
  const name = `${printer.name} with ${paper.name}`;
  return (
    <li className="pp-profile">
      <div className="pp-profile-head">
        <h3>{name}</h3>
        {to && (
          <ButtonLink size="small" to={to} aria-label={`Calibrate ${name}`}>
            Calibrate
          </ButtonLink>
        )}
      </div>
      <Facts
        rows={[
          ["Backs", turns.length ? turns.map(([k, v]) => <div key={k}>{`${numberWords("backs", v)} (${keyWords("backs", k)})`}</div>) : <StatusPill tone="warn">Not calibrated</StatusPill>],
          ...(sheets ? ([["Sheets", `${sheets} read`]] as [string, ReactNode][]) : []),
          ...(s.colour ? ([["Colour", numberWords("colour", s.colour)]] as [string, ReactNode][]) : []),
        ]}
      />
      <h4>In your print dialog</h4>
      {!s.presets.length && !form && <p className="small dim">What you choose there for this paper: the preset, media type, ICC profile, quality. Yama shows it when you print.</p>}
      {[...s.presets]
        .sort((a, b) => Number(b.chosen) - Number(a.chosen))
        .map((p) => (form?.preset?.id === p.id ? <PresetForm key={p.id} id={p.id} preset={p} setup={s} onDone={() => setForm(null)} /> : <PresetRow key={p.id} preset={p} several={s.presets.length > 1} onEdit={() => setForm({ id: p.id, preset: p })} />))}
      {form && !form.preset ? (
        <PresetForm key={form.id} id={form.id} setup={s} onDone={() => setForm(null)} />
      ) : (
        !form && (
          <ActionBar>
            <Button size="small" aria-label={`Add print dialog settings for ${name}`} onClick={() => setForm({ id: newProfileId() })}>
              {s.presets.length ? "Add an alternative" : "Add settings"}
            </Button>
          </ActionBar>
        )
      )}
    </li>
  );
}

function PresetRow({ preset: p, several, onEdit }: { preset: Preset; several: boolean; onEdit: () => void }) {
  const qc = useQueryClient();
  const use = useMutation({ mutationFn: () => putPreset(p.id, { chosen: true }), onSuccess: (g) => keepGear(qc, g) });
  const remove = useMutation({ mutationFn: () => deletePreset(p.id), onSuccess: (g) => keepGear(qc, g) });
  const error = use.error ?? remove.error;
  const name = p.name ?? "these settings";
  const drop = async () => {
    if (await ask({ title: `Delete ${p.name ? `"${p.name}"` : "these settings"}?`, body: "Only Yama's note of it: the preset on your computer stays.", confirm: "Delete", danger: true })) remove.mutate();
  };
  return (
    <div className="pp-preset">
      {several && (p.chosen ? <StatusPill tone="good">The one to use</StatusPill> : <StatusPill>Alternative</StatusPill>)}
      <PresetFacts preset={p} />
      <ActionBar>
        {!p.chosen && (
          <Button size="small" disabled={use.isPending} aria-label={`Use ${name}`} onClick={() => use.mutate()}>
            Use this one
          </Button>
        )}
        <Button size="small" variant="quiet" aria-label={`Edit ${name}`} onClick={onEdit}>
          Edit
        </Button>
        <Button size="small" variant="quiet" danger disabled={remove.isPending} aria-label={`Delete ${name}`} onClick={() => void drop()}>
          Delete
        </Button>
      </ActionBar>
      {error && <ErrorText error={error} small />}
    </div>
  );
}

const HINTS: Partial<Record<(typeof PRESET_FIELDS)[number][0], string>> = {
  name: "Its name in the print dialog",
  computer: "e.g. Studio Mac",
  media: "e.g. Premium Presentation Matte",
  icc: "e.g. ICC - Matte 250 g",
  quality: "e.g. High",
  feed: "e.g. Rear feed slot",
  colour_management: "e.g. ColorSync, printer's own off",
  scale: "e.g. 100%",
  drying: "e.g. 30 minutes",
};

function PresetForm({ id, preset, setup, onDone }: { id: string; preset?: Preset; setup: Setup; onDone: () => void }) {
  const qc = useQueryClient();
  const [d, setD] = useState<Record<string, string>>(() => ({ ...Object.fromEntries(PRESET_FIELDS.map(([k]) => [k, preset?.[k] ?? ""])), notes: preset?.notes ?? "", thick: preset?.thick === undefined ? "" : preset.thick ? "on" : "off" }));
  const [chosen, setChosen] = useState(preset?.chosen ?? !setup.presets.some((p) => p.chosen));
  const save = useMutation({
    mutationFn: () =>
      putPreset(id, {
        printer_id: setup.printer_id,
        paper_id: setup.paper_id,
        ...Object.fromEntries([...PRESET_FIELDS.map(([k]) => k), "notes"].map((k) => [k, d[k]!.trim() || null])),
        thick: d.thick === "" ? null : d.thick === "on",
        chosen,
      }),
    onSuccess: (g) => (keepGear(qc, g), onDone()),
  });
  const empty = Object.values(d).every((v) => !v.trim());
  return (
    <form
      className="pp-profile-form"
      aria-label="Print dialog settings"
      onSubmit={(e) => {
        e.preventDefault();
        if (!empty && !save.isPending) save.mutate();
      }}
    >
      <p className="small dim">Fill in what helps. Yama only shows it: it doesn't change anything on your computer.</p>
      {PRESET_FIELDS.map(([k, label, max]) => (
        <Field key={k} label={k === "name" ? "Preset's name" : k === "computer" ? "On which computer" : label}>
          <input value={d[k]} maxLength={max} placeholder={HINTS[k]} disabled={save.isPending} onChange={(e) => setD({ ...d, [k]: e.target.value })} />
        </Field>
      ))}
      <Field label="Thick paper">
        <select value={d.thick} disabled={save.isPending} onChange={(e) => setD({ ...d, thick: e.target.value })}>
          <option value="">Not noted</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
      </Field>
      <Field label="Notes">
        <textarea rows={3} value={d.notes} maxLength={2000} disabled={save.isPending} onChange={(e) => setD({ ...d, notes: e.target.value })} />
      </Field>
      {setup.presets.some((p) => p.id !== id) && (
        <CheckRow checked={chosen} disabled={save.isPending} onChange={(e) => setChosen(e.target.checked)}>
          The one to use
        </CheckRow>
      )}
      <ActionBar>
        <Button type="submit" size="small" variant="primary" disabled={empty || save.isPending}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        <Button size="small" variant="quiet" disabled={save.isPending} onClick={onDone}>
          Cancel
        </Button>
      </ActionBar>
      {save.error && <ErrorText error={save.error} small />}
    </form>
  );
}
