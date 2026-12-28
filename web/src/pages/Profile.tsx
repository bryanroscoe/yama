import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Link, useLocation } from "react-router";
import { api, publicOrigin, type Sharing } from "../api";
import { advancedOf, useMe } from "../auth";
import { contactHref } from "../components/PowerOnly";
import { Button, ButtonLink, ErrorText, Loading, PageHeader } from "../components/ui";
import { WORKSHOP } from "../nav";
import { useCopy } from "../decks/ShareDeck";
import { isNative } from "../native";
import { AccountSettings } from "./AccountSettings";
import "./profile.css";

/**
 * You: the page the avatar opens, and its menu. Your public profile, sharing settings, settings,
 * connecting an assistant, What's new, help, the admin area and (on a phone, which has no rail
 * entry for it) the Workshop. Public pages always use their own document links.
 */
export function ProfilePage() {
  const me = useMe().data;
  const enabled = !!me && !me.viewing;
  const sharing = useQuery({
    queryKey: ["sharing", me?.id],
    queryFn: ({ signal }) => api<Sharing>("/api/me/sharing", { signal }),
    enabled,
  });
  const [copied, copy] = useCopy();
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === "#grp-you" || hash === "#delete-account" || hash === "#install") document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [hash, sharing.data, me?.id]);
  if (!me) return null;
  const s = enabled ? sharing.data : undefined;
  const profile = s?.handle ? `${publicOrigin()}/u/${encodeURIComponent(s.handle)}` : null;
  return <main className="page profile-page">
    <PageHeader
      className="profile-heading"
      title="You"
      sub={<>
        <p className="profile-name">{me.display_name || me.email}</p>
        {s?.handle && <p className="dim">@{s.handle}</p>}
      </>}
    />

    {enabled && <section className="profile-public" aria-labelledby="profile-public-title">
      <h2 id="profile-public-title">Your public profile</h2>
      {sharing.isPending && <Loading>Loading profile…</Loading>}
      <ErrorText error={sharing.error} />
      {profile ? <>
        <div className="row">
          <ButtonLink variant="primary" href={profile} target="_blank" rel="noreferrer">View public profile</ButtonLink>
          <Button variant="outline" onClick={() => void copy(profile)}>Copy profile link</Button>
        </div>
        {copied && <p className="small" role="status">{copied}</p>}
        {copied?.startsWith("Couldn't") && <input aria-label="Public profile link" readOnly value={profile} onFocus={(e) => e.currentTarget.select()} />}
        <nav className="profile-public-links" aria-label="Your public pages">
          {s?.collection_public && <a href={`${profile}/collection`} target="_blank" rel="noreferrer">Public collection</a>}
          {s?.wants_public && <a href={`${profile}/wants`} target="_blank" rel="noreferrer">Public want list</a>}
        </nav>
      </> : s && <>
        <p>Choose a handle to give friends a link to your public profile.</p>
        <ButtonLink variant="primary" to="/sharing#sharing">Set up public profile</ButtonLink>
      </>}
    </section>}

    <nav className="profile-library" aria-label="You">
      {!me.viewing && <Link to="/sharing"><b>Sharing settings</b><span>Your handle, what your profile shows and everything you've shared.</span></Link>}
      {!isNative() && <a href="#install"><b>Get the app</b><span>Install Yama on your phone or computer, or get the Android app.</span></a>}
      <a href="#grp-you"><b>Settings</b><span>Your name, cards saved on this device and your account.</span></a>
      <a href={`${publicOrigin()}/docs/mcp/`}><b>Connect an assistant</b><span>Use Yama from Claude or Codex.</span></a>
      <Link to="/new"><b>What's new</b><span>What has changed in Yama lately.</span></Link>
      <a href={contactHref()}><b>Help</b><span>How to reach the person who runs Yama.</span></a>
      {me.is_admin && <Link to="/admin"><b>Admin</b><span>Who can sign in, accounts, usage and the server.</span></Link>}
      {/* With Advanced on (Settings). Phones only: the laptop rail has the Workshop's tabs (profile.css). */}
      {advancedOf(me) && <Link to={WORKSHOP.to} className="you-workshop"><b>Workshop</b><span>Plans, getting the cards, swap sheets, printing proxies and simulations.</span></Link>}
    </nav>
    <AccountSettings />
  </main>;
}
