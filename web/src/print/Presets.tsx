// What to choose in the computer's print dialog for a printer and paper, in the owner's words
// (Bryan, 28 Dec 2026: "what print profile to use as well on my computer"). Yama only shows it.
import type { Preset } from "./api";

export const PRESET_FIELDS = [
  ["name", "Preset", 120],
  ["computer", "On", 80],
  ["media", "Media type", 120],
  ["icc", "ICC profile", 160],
  ["quality", "Quality", 80],
  ["feed", "Paper feed", 80],
  ["colour_management", "Colour management", 160],
  ["scale", "Scale", 40],
  ["drying", "Drying time", 80],
] as const satisfies readonly (readonly [keyof Preset, string, number])[];

export function PresetFacts({ preset: p }: { preset: Preset }) {
  const rows: [string, string][] = [
    ...PRESET_FIELDS.flatMap(([k, label]): [string, string][] => (p[k] ? [[label, p[k]]] : [])),
    ...(p.thick === undefined ? [] : ([["Thick paper", p.thick ? "On" : "Off"]] as [string, string][])),
  ];
  return (
    <>
      {rows.length > 0 && (
        <dl className="pp-profile-facts pp-preset-facts small">
          {rows.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {p.notes && <p className="small pp-profile-notes">{p.notes}</p>}
    </>
  );
}
