// The calibration sheet's two readers with the logs of a print profile's printer, paper and
// cutter, for a project's Layout and the Calibrate page (/print/calibrate).
import { cleanCalibrationLog, cleanCutLog, sheetNotes, type CalibrationRecord, type CutRecord, type PrintSettings } from "@yama/core/print";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ErrorText } from "../components/ui";
import { addCalibration, addCut, listProfiles, profilesKey, removeCalibration, removeCut, skipCalibration, skipCut, type Profile } from "./api";
import { CalibrationReader } from "./CalibrationReader";
import { CutReader } from "./CutReader";
import { profileWords } from "./ExportDialog";
import { numbersNow, saveNumbers } from "./gearNumbers";
import { keepProfile, newProfileId, PROFILE_SAVE_KEY } from "./profileCache";
import { gearOf } from "./sheetMade";

type Backs = Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY">;

/**
 * The profile the settings name (the one a project last applied, else the default), and where what
 * a sheet says goes: a project that follows its profile changes the printer's, paper's or cutter's
 * numbers, so every project with them has them; any other changes only itself.
 */
function useReaderProfile(s: PrintSettings) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const profiles = q.data?.profiles ?? [];
  const profile = profiles.find((p) => p.id === s.profileId) ?? profiles.find((p) => p.default) ?? null;
  const save = useMutation({
    mutationKey: PROFILE_SAVE_KEY,
    // One after another: a calibration sheet read after cutting sets the cutter and the backs at once.
    scope: { id: "print-profile-save" },
    mutationFn: ({ next, paper }: { next: Partial<PrintSettings>; paper?: string }) => saveNumbers(qc, profile!, s, next, paper),
  });
  /** `live`: the settings follow the profile for these numbers. */
  const applier =
    <N extends Partial<PrintSettings>>(live: boolean, here: (next: N) => void) =>
    (next: N, paper?: string) => {
      if (profile && ((live && profile.id === s.profileId) || (paper && profile.printer_id && profile.paper_id))) save.mutate({ next, paper });
      else here(next);
    };
  return { qc, q, profile, applier, saveError: save.error, saving: save.isPending };
}

/** The cut test sheet's reader, with the cutter's log. */
export function ProfileCutCheck({ onApply, onApplyBacks, ...props }: Omit<Parameters<typeof CutReader>[0], "log" | "logPending" | "logBusy" | "onRecord" | "onSkip" | "onRemove" | "gear">) {
  const s = props.settings;
  const { qc, q, profile, applier, saveError, saving } = useReaderProfile(s);
  const saved = (p: Profile) => keepProfile(qc, p);
  // Each change is to one sheet, by id, so none overwrites a sheet added meanwhile.
  const add = useMutation({ mutationFn: (r: CutRecord) => addCut(profile!.id, r), onSuccess: saved });
  const skip = useMutation({ mutationFn: ({ id, on }: { id: string; on: boolean }) => skipCut(profile!.id, id, on), onSuccess: saved });
  const remove = useMutation({ mutationFn: (id: string) => removeCut(profile!.id, id), onSuccess: saved });
  const error = q.error ?? add.error ?? skip.error ?? remove.error ?? saveError;
  return (
    <>
      <CutReader
        {...props}
        onApply={applier(s.liveCutOffset, onApply)}
        onApplyBacks={onApplyBacks && applier<Backs>(s.liveBacks, onApplyBacks)}
        gear={gearOf(profile)}
        log={q.data ? (profile ? { id: profile.id, profile: profile.name, of: profile.cutter || undefined, paper: profile.paper, records: cleanCutLog(profile.cut_log), notes: sheetNotes(profile.cut_log) } : null) : undefined}
        // Loading, or failed to load (its error shows below): a sheet waits rather than going unlogged.
        logPending={!q.data}
        logBusy={saving || add.isPending || skip.isPending || remove.isPending}
        onRecord={(r) => add.mutateAsync(r)}
        onSkip={(id, on) => skip.mutate({ id, on })}
        onRemove={(id) => remove.mutate(id)}
        newId={newProfileId}
      />
      {!!error && <ErrorText error={error} small />}
    </>
  );
}

/** The calibration reader, with the log of the printer and paper. */
export function ProfileCalibration({ settings: s, onApply, ...rest }: Omit<Parameters<typeof CalibrationReader>[0], "log" | "logPending" | "logBusy" | "onRecord" | "onSkip" | "onRemove" | "now">) {
  const { qc, q, profile, applier, saveError, saving } = useReaderProfile(s);
  const saved = (p: Profile) => keepProfile(qc, p);
  // Each change is to one sheet, by id, so none overwrites a sheet added meanwhile.
  const add = useMutation({ mutationFn: (r: CalibrationRecord) => addCalibration(profile!.id, r), onSuccess: saved });
  const skip = useMutation({ mutationFn: ({ id, on }: { id: string; on: boolean }) => skipCalibration(profile!.id, id, on), onSuccess: saved });
  const remove = useMutation({ mutationFn: (id: string) => removeCalibration(profile!.id, id), onSuccess: saved });
  const error = q.error ?? add.error ?? skip.error ?? remove.error ?? saveError;
  const of = profile?.printer_id && profile.paper_id ? `${profile.printer} with ${profile.paper}` : undefined;
  return (
    <>
      <CalibrationReader
        settings={s}
        {...rest}
        onApply={applier<Backs>(s.liveBacks, onApply)}
        now={async (x) => (await numbersNow(qc, x))(x)}
        profile={profileWords(s, q.data?.profiles)}
        log={q.data ? (profile ? { id: profile.id, profile: profile.name, of, paper: profile.paper, records: cleanCalibrationLog(profile.calibration_log), notes: sheetNotes(profile.calibration_log) } : null) : undefined}
        // Loading, or failed to load (its error shows below): a sheet waits rather than going unlogged.
        logPending={!q.data}
        logBusy={saving || add.isPending || skip.isPending || remove.isPending}
        onRecord={(r) => add.mutateAsync(r)}
        onSkip={(id, on) => skip.mutate({ id, on })}
        onRemove={(id) => remove.mutate(id)}
        newId={newProfileId}
      />
      {!!error && <ErrorText error={error} small />}
    </>
  );
}
