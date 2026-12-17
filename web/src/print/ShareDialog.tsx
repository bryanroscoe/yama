// Sharing a print project: private, anyone with the link, or public on your profile. Anyone it's
// shared with can look at the sheets and make the PDF themselves, or save a copy to their account;
// your own uploads stay in your browser and aren't shared at all.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, publicOrigin, type Sharing } from "../api";
import { useMe } from "../auth";
import { ActionBar, Button, CopyButton, Dialog, ErrorText, Segmented } from "../components/ui";
import { projectKey, projectsKey, shareProject, type ProjectFull, type Visibility } from "./api";

const MEANS: Record<Visibility, string> = {
  private: "Only you can see it.",
  link: "Anyone with the link can see the sheets and make the PDF, and save a copy if they have an account. It isn't listed anywhere.",
  public: "Anyone with the link can see it, and it is listed on your profile.",
};

export const shareLink = (token: string) => `${publicOrigin()}/print/s/${token}`;

/**
 * `saveNow` saves what's on screen first and says whether all of it is saved: only saved work is
 * shared (the server also refuses a version other than `version()`), so a card just removed
 * can't go out with the link.
 */
export function ShareDialog({ head, hasUploads, onClose, saveNow, version }: { head: ProjectFull; hasUploads: boolean; onClose: () => void; saveNow: () => Promise<boolean>; version: () => number }) {
  const qc = useQueryClient();
  const me = useMe();
  const share = useMutation({
    mutationFn: async (v: { visibility: Visibility; reset?: boolean }) => {
      if (v.visibility !== "private" && !(await saveNow())) throw new Error("This project has changes that aren't saved yet. Let them save (or fix what stops them), then share it.");
      return shareProject(head.id, v.visibility, v.reset, v.visibility === "private" ? undefined : version());
    },
    onSuccess: (r) => {
      qc.setQueryData<ProjectFull>(projectKey(head.id), (old) => (old ? { ...old, visibility: r.visibility, share_token: r.share_token } : old));
      void qc.invalidateQueries({ queryKey: projectsKey });
    },
  });
  const visibility = share.data?.visibility ?? head.visibility;
  const token = share.data ? share.data.share_token : head.share_token;
  const userId = me.data?.id;
  const sharing = useQuery({ queryKey: ["sharing", userId], queryFn: ({ signal }) => api<Sharing>("/api/me/sharing", { signal }), enabled: !!userId });
  const handle = sharing.data?.handle ?? null;
  return (
    <Dialog title="Share" onClose={onClose}>
      <div className="stack">
      <Segmented
        label="Who can see it"
        value={visibility}
        options={[
          ["private", "Private"],
          ["link", "Link only"],
          ["public", "Public"],
        ]}
        onChange={(v) => share.mutate({ visibility: v })}
        disabled={share.isPending}
      />
      <p className="dim">{MEANS[visibility]}</p>
      {visibility === "public" && sharing.data && !handle && <p className="small dim">Pick a handle in Sharing settings to have a profile; until then it is reachable by its link only.</p>}
      {visibility !== "private" && token && (
        <>
          <p className="pp-link">
            <code>{shareLink(token)}</code>
          </p>
          <ActionBar>
            <CopyButton text={shareLink(token)} label="Copy the link" />
            <Button variant="quiet" onClick={() => share.mutate({ visibility, reset: true })} disabled={share.isPending}>
              Make a new link
            </Button>
          </ActionBar>
          <p className="small dim">A new link ends the old one.</p>
        </>
      )}
      {hasUploads && visibility !== "private" && <p className="small dim">Your own uploads stay in this browser: people you share with see them as missing and can choose their own.</p>}
      {share.error && <ErrorText error={share.error} small />}
      </div>
    </Dialog>
  );
}
