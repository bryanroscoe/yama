// What every place that saves a print profile shares: one key, so two never save at once, and the
// list kept as the server has it.
import type { QueryClient } from "@tanstack/react-query";
import { defaultsKey, gearKey, profilesKey, type Profile } from "./api";
import { newLineId } from "./fill";

/** Shared mutation key so no two parts of the page send overlapping profile writes. */
export const PROFILE_SAVE_KEY = ["print-profile-save"] as const;

/** Puts a profile as the server saved it in the list at once: a second press before the list is read again mustn't send the old one back. */
export const keepProfile = (qc: QueryClient, saved: Profile) => {
  qc.setQueryData<{ profiles: Profile[]; max: number }>(profilesKey, (old) => {
    if (!old) return old;
    const rest = old.profiles.map((x) => (x.id === saved.id ? saved : saved.default && x.default ? { ...x, default: false } : x));
    return { ...old, profiles: rest.some((x) => x.id === saved.id) ? rest : [...rest, saved] };
  });
  void qc.invalidateQueries({ queryKey: profilesKey });
  void qc.invalidateQueries({ queryKey: defaultsKey });
  void qc.invalidateQueries({ queryKey: gearKey });
};

/** A new profile's id: 32 letters and digits, so a project can name it in its settings (at most 32 characters a value). */
export const newProfileId = () => newLineId().replace(/-/g, "").slice(0, 32);
