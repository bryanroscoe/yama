// The calibration sheet's two readers with a print profile's own logs, for a project's Layout and
// the Calibrate page (/print/calibrate).
import { cleanCalibrationLog, cleanCutLog, type CalibrationRecord, type CutRecord } from "@yama/core/print";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ErrorText } from "../components/ui";
import { addCalibration, addCut, listProfiles, profilesKey, removeCalibration, removeCut, skipCalibration, skipCut, type Profile } from "./api";
import { CalibrationReader } from "./CalibrationReader";
import { CutReader } from "./CutReader";
import { profileWords } from "./ExportDialog";
import { newProfileId } from "./profileCache";

/**
 * The cut test sheet's reader with the cut log of the profile the settings name (the one a
 * project last applied, else the default): the cutter's habits belong to the printer profile it cuts for, so the
 * log is the profile's, written straight to it, never kept in the project.
 */
export function ProfileCutCheck(props: Omit<Parameters<typeof CutReader>[0], "log" | "logPending" | "logBusy" | "onRecord" | "onSkip" | "onRemove">) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const profiles = q.data?.profiles ?? [];
  const profile = profiles.find((p) => p.id === props.settings.profileId) ?? profiles.find((p) => p.default) ?? null;
  const saved = (p: Profile) => qc.setQueryData<{ profiles: Profile[]; max: number }>(profilesKey, (old) => old && { ...old, profiles: old.profiles.map((x) => (x.id === p.id ? p : x)) });
  // Each change is to one sheet, by id, so none overwrites a sheet added meanwhile.
  const add = useMutation({ mutationFn: (r: CutRecord) => addCut(profile!.id, r), onSuccess: saved });
  const skip = useMutation({ mutationFn: ({ id, on }: { id: string; on: boolean }) => skipCut(profile!.id, id, on), onSuccess: saved });
  const remove = useMutation({ mutationFn: (id: string) => removeCut(profile!.id, id), onSuccess: saved });
  const error = q.error ?? add.error ?? skip.error ?? remove.error;
  return (
    <>
      <CutReader
        {...props}
        log={q.data ? (profile ? { id: profile.id, profile: profile.name, paper: profile.paper, records: cleanCutLog(profile.cut_log) } : null) : undefined}
        // Loading, or failed to load (its error shows below): a sheet waits rather than going unlogged.
        logPending={!q.data}
        logBusy={add.isPending || skip.isPending || remove.isPending}
        onRecord={(r) => add.mutateAsync(r)}
        onSkip={(id, on) => skip.mutate({ id, on })}
        onRemove={(id) => remove.mutate(id)}
        newId={newProfileId}
      />
      {!!error && <ErrorText error={error} small />}
    </>
  );
}

/**
 * The calibration reader with the log of the profile the settings name (the one a project last
 * applied, else the default): calibration belongs to the printer, so the log is the profile's, written
 * straight to it, never kept in the project.
 */
export function ProfileCalibration({ settings: s, ...rest }: Omit<Parameters<typeof CalibrationReader>[0], "log" | "logPending" | "logBusy" | "onRecord" | "onSkip" | "onRemove">) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: profilesKey, queryFn: ({ signal }) => listProfiles(signal), staleTime: 60_000 });
  const profiles = q.data?.profiles ?? [];
  const profile = profiles.find((p) => p.id === s.profileId) ?? profiles.find((p) => p.default) ?? null;
  const saved = (p: Profile) => qc.setQueryData<{ profiles: Profile[]; max: number }>(profilesKey, (old) => old && { ...old, profiles: old.profiles.map((x) => (x.id === p.id ? p : x)) });
  // Each change is to one sheet, by id, so none overwrites a sheet added meanwhile.
  const add = useMutation({ mutationFn: (r: CalibrationRecord) => addCalibration(profile!.id, r), onSuccess: saved });
  const skip = useMutation({ mutationFn: ({ id, on }: { id: string; on: boolean }) => skipCalibration(profile!.id, id, on), onSuccess: saved });
  const remove = useMutation({ mutationFn: (id: string) => removeCalibration(profile!.id, id), onSuccess: saved });
  const error = q.error ?? add.error ?? skip.error ?? remove.error;
  return (
    <>
      <CalibrationReader
        settings={s}
        {...rest}
        profile={profileWords(s, q.data?.profiles)}
        log={q.data ? (profile ? { id: profile.id, profile: profile.name, paper: profile.paper, records: cleanCalibrationLog(profile.calibration_log) } : null) : undefined}
        // Loading, or failed to load (its error shows below): a sheet waits rather than going unlogged.
        logPending={!q.data}
        logBusy={add.isPending || skip.isPending || remove.isPending}
        onRecord={(r) => add.mutateAsync(r)}
        onSkip={(id, on) => skip.mutate({ id, on })}
        onRemove={(id) => remove.mutate(id)}
        newId={newProfileId}
      />
      {!!error && <ErrorText error={error} small />}
    </>
  );
}
