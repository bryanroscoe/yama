import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { api, ApiError, setToken, type User } from "./api";
import { Button, ErrorText, Field } from "./components/ui";
import { outbox } from "./plan/outbox";
import { discardQuestion, signOut, within } from "./plan/signout";
import { clearPlanData } from "./plan/store";
import { checklistOutbox } from "./checklist/outbox";
import { forgetKeptChecklists } from "./checklist/kept";
import "./auth.css";
import { noteViewing } from "./viewing";
import { Landing } from "./pages/Landing";
import { chooseGuest } from "./guest";
import { isNative, nativeGoogleCredential } from "./native";
import { ask } from "./components/confirm";
import { accountConfirmed, ME_KEY, SIGN_IN_MUTATION, signingOut } from "./session";
import { clearScanAliasCache } from "./scanner/serverCatalog";
import { usePageTitle } from "./pageTitle";
import { forgetJoinCode } from "./play/setup";

/** The account this device last saw signed in, if any (kept by useMe). */
export function savedMe(): User | undefined {
  try {
    const saved = localStorage.getItem(ME_KEY);
    return saved ? (JSON.parse(saved) as User) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The signed-in user. The app opens at once as the account this device last saw, while Yama's
 * server is asked again in the background (Bryan, 2026-11-02: no blank screen while /api/me
 * answers). A 401 means signed out: the saved account goes. Offline, the last known user is
 * used so the life counter still opens.
 */
export function useMe() {
  const kept = useContext(KeptAccount);
  const me = useQuery({
    queryKey: ["me"],
    // Read once, when the query is first made; stale from the start, so it's checked straight away.
    initialData: savedMe,
    initialDataUpdatedAt: 0,
    queryFn: async () => {
      try {
        const me = await api<User>("/api/me");
        // The server's own answer, not this device's saved copy (session.ts).
        accountConfirmed();
        localStorage.setItem(ME_KEY, JSON.stringify(me));
        noteViewing(me);
        return me;
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          localStorage.removeItem(ME_KEY);
          noteViewing(null);
          return null;
        }
        const cached = savedMe();
        if (cached) return cached;
        throw e;
      }
    },
    // Checked again after five minutes (on the next mount or focus), so a power-user grant or its
    // withdrawal reaches an open app without a reload; the cached account shows meanwhile.
    staleTime: 5 * 60_000,
    // Unanswered with no account saved: the app opens without one. Pages mounting then mustn't ask
    // again, which would put the app back to waiting and round again; it's asked once the
    // connection is back. Offline there's no point retrying.
    retryOnMount: false,
    retry: (failures) => failures < 1 && navigator.onLine,
  });
  return kept && !me.data ? ({ ...me, data: kept } as typeof me) : me;
}

/**
 * Set around an account page that is kept open while its sign-in has ended (RequireAccount): the
 * page goes on reading as its account through `useMe`, so it doesn't empty itself or unmount what
 * is typed into it. Outside such a page it is null, and `useMe` says who is really signed in.
 */
export const KeptAccount = createContext<User | null>(null);

/**
 * Whether the signed-in account may use Ask Claude: an admin or a power user. The server refuses
 * everyone else; this only hides what they can't use. Watching the computer play and starting a
 * simulation are open to every account within its allowance, which those pages say.
 */
/**
 * Whether Advanced is on for this account, which shows the Workshop. A user cached by a build
 * from before the switch has no answer yet: admins and power users had those pages, so they
 * keep them until Yama's server says.
 */
export function advancedOf(me: Pick<User, "advanced" | "is_admin" | "power"> | null | undefined): boolean {
  if (!me) return false;
  return me.advanced ?? (me.is_admin || me.power === true);
}

export function useAdvanced(): boolean {
  return advancedOf(useMe().data);
}

export function usePower(): boolean {
  return useMe().data?.power === true;
}

/**
 * Sign out. Plan data and unsent taps leave the device first (web/src/plan/signout.ts has the
 * order), so neither a failed logout request (no connection) nor the Cloudflare Access redirect
 * can leave them behind. Resolves false if the person chose to keep unsent answers; throws when
 * the server couldn't be reached, after the plan data is already gone.
 */
export function useLogout() {
  const qc = useQueryClient();
  return async (): Promise<boolean> => {
    const me = qc.getQueryData<User | null>(["me"]);
    const userId = me?.id;
    // Signing out while viewing as someone: the admin's own plan data leaves the device too.
    const alsoClear = me?.viewing?.admin_id;
    const result = await signOut({
      userId,
      // Checklist ticks wait on the device like plan answers do (checklist/outbox.ts).
      pending: () => outbox.pendingCount(userId) + checklistOutbox.pendingCount(userId),
      flush: () => within(userId ? Promise.all([outbox.sync(userId), checklistOutbox.sync(userId)]) : Promise.resolve(), 4000),
      confirmDiscard: (n) => ask({ title: "Sign out anyway?", body: discardQuestion(n, outbox.sending(userId) || checklistOutbox.sending(userId)), confirm: "Sign out", danger: true }),
      clearPlan: async (id) => {
        await clearPlanData(id);
        if (alsoClear) await clearPlanData(alsoClear);
        // Checklists and their unsent ticks leave with the plans (only on sign-out and account
        // deletion: Clear plan data in Plan settings leaves them).
        for (const who of [id, alsoClear]) {
          checklistOutbox.clear(who);
          await forgetKeptChecklists(who);
        }
      },
      dropQueries: () => {
        qc.removeQueries({ queryKey: ["plan"] });
        qc.removeQueries({ queryKey: ["plan-cache"] });
      },
      logoutRequest: () => api("/api/auth/logout", { method: "POST" }),
      authConfig: async () => qc.getQueryData<AuthConfig>(["auth-config"]) ?? (await api<AuthConfig>("/api/auth/config")),
      cloudflareLogout: () => {
        // Access still holds the sign-in until its own logout page has run: other tabs aren't
        // told to reload yet, or the server would sign them straight back in.
        signingOut({ tellOtherTabs: false });
        clearScanAliasCache();
        localStorage.removeItem(ME_KEY);
        forgetJoinCode(userId);
        location.href = "/cdn-cgi/access/logout";
      },
      finish: () => {
        // Every other tab of this browser signs out with this one (session.ts).
        signingOut();
        clearScanAliasCache();
        setToken(null);
        localStorage.removeItem(ME_KEY);
        // A table code kept for this tab (Play online) was this account's invitation.
        forgetJoinCode(userId);
        // Not qc.clear(): it removes the "me" query out from under the mounted observer, which keeps
        // showing the signed-in user. Set "me" first, drop the rest, then load the page afresh so no
        // cache, socket or timer from the signed-in session survives.
        qc.setQueryData(["me"], null);
        qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
        window.location.replace("/");
      },
    }).catch((e: unknown) => {
      throw new Error(
        `Couldn't reach Yama to sign out (${e instanceof Error ? e.message : String(e)}). Your plans are already off this device; try again when you're online.`,
      );
    });
    return result !== "cancelled";
  };
}

/**
 * Delete the signed-in account and everything it owns (`DELETE /api/me`), and forget it on this
 * device as signing out does: plan data and unsent answers, the token and the cached user. The
 * person types their email to confirm; the server checks it too. A refused deletion (a typo, an
 * expired sign-in) leaves everything on the phone. One whose answer is lost on the way back may
 * have happened, so the plan data (prices paid) leaves then; trying again gets 401 (the session
 * went with the account), which finishes the rest. A 401 on a first try is only an expired
 * sign-in, and the account is still there.
 */
export function useDeleteAccount() {
  const qc = useQueryClient();
  const answerLost = useRef(false);
  return useMutation({
    mutationFn: async (confirmEmail: string) => {
      const userId = qc.getQueryData<User | null>(["me"])?.id;
      const clearPlans = async () => {
        await clearPlanData(userId);
        checklistOutbox.clear(userId);
        await forgetKeptChecklists(userId);
        qc.removeQueries({ queryKey: ["plan"] });
        qc.removeQueries({ queryKey: ["plan-cache"] });
      };
      // Only the server's own yes: a retry answered 401 after a lost first try (below) signs this
      // device out, but can't tell a deleted account from a sign-in that ran out meanwhile.
      let deleted = false;
      try {
        await api("/api/me", { method: "DELETE", json: { confirm_email: confirmEmail } });
        deleted = true;
      } catch (e) {
        if (!(e instanceof ApiError)) {
          answerLost.current = true;
          await clearPlans();
          throw new Error("Couldn't reach Yama. Try again when you're online; if your account was already deleted, that finishes signing this device out.");
        }
        if (e.status !== 401) throw e;
        if (!answerLost.current) throw new Error("Your sign-in has run out. Sign in again to delete your account.");
      }
      await clearPlans();
      signingOut();
      clearScanAliasCache();
      setToken(null);
      localStorage.removeItem(ME_KEY);
      qc.setQueryData(["me"], null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      forgetJoinCode(userId);
      if (deleted) {
        try {
          sessionStorage.setItem(DELETED_KEY, "1");
        } catch {
          // Storage blocked: Home opens without the line that says it happened.
        }
      }
      window.location.replace("/");
    },
  });
}

/**
 * Deleting an account ends on the signed-out Home, loaded afresh. This tab remembers that it
 * just happened, so Home can say so once (pages/Home.tsx): after something that can't be undone,
 * a person wants to see that it worked. Kept only when Yama's server said the account is gone.
 */
const DELETED_KEY = "yama.account.deleted";

export function accountJustDeleted(): boolean {
  try {
    return sessionStorage.getItem(DELETED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Said: a reload or the next visit to Home doesn't say it again. */
export function accountDeletedSaid() {
  try {
    sessionStorage.removeItem(DELETED_KEY);
  } catch {
    // Nothing was kept.
  }
}

/** The sign-in page, coming back to `from` (a path on Yama) once signed in. */
export function signInPath(from?: string): string {
  return from && from !== "/" && from !== "/signin" ? `/signin?next=${encodeURIComponent(from)}` : "/signin";
}

/** Where the sign-in page goes once signed in: its `next`, if that's a path on Yama, else home. */
export function afterSignIn(search: string): string {
  const next = new URLSearchParams(search).get("next");
  return next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/";
}

/** A hairline either side of a few words, between two ways to sign in. */
function Or({ children }: { children: string }) {
  return (
    <div className="login-or" aria-hidden="true">
      {children}
    </div>
  );
}

export interface AuthConfig {
  google_client_id: string | null;
  dev_login: boolean;
  password_login: boolean;
  cf_access: boolean;
  /** Anyone with a Google account may join (YAMA_OPEN_SIGNUP). Missing on older servers. */
  open_signup?: boolean;
}

/** The server's sign-in settings, shared by the sign-in page and the admin rows in Group. */
export function useAuthConfig(enabled = true) {
  return useQuery({ queryKey: ["auth-config"], queryFn: ({ signal }) => api<AuthConfig>("/api/auth/config", { signal }), enabled });
}

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize(opts: { client_id: string; callback: (r: { credential: string }) => void }): void;
          renderButton(el: HTMLElement, opts: Record<string, unknown>): void;
        };
      };
    };
  }
}

function loadGoogle(): Promise<void> {
  if (window.google) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Couldn't load Google sign-in. Check your connection."));
    document.head.appendChild(s);
  });
}

/**
 * The sign-in page at /signin (the public landing page around the ways in), and the focused one
 * in front of a full-screen address that needs an account (an app asking to connect, a shared
 * table on Yama's own relay, an online game).
 */
export function Login() {
  const focused = useLocation().pathname !== "/signin";
  usePageTitle("Sign in");
  return (
    <Landing focused={focused}>
      <SignInForm heading={focused ? "h1" : "h2"} countLife />
    </Landing>
  );
}

/**
 * The ways into Yama. On the sign-in page, and inside a page that needs an account
 * (RequireAccount), which shows the page once the account is signed in.
 */
export function SignInForm({ heading: SignInTitle, title = "Sign in to Yama", countLife = false }: { heading: "h1" | "h2"; title?: string; countLife?: boolean }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const config = useAuthConfig();
  const googleRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<unknown>(null);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");

  const signedIn = (r: { user: User; token: string }) => {
    accountConfirmed();
    setToken(r.token);
    // Remembered now, not at the next check: games started or saved from here on are this account's.
    localStorage.setItem(ME_KEY, JSON.stringify(r.user));
    chooseGuest(false);
    // "Your account was deleted" still waiting to be said in this tab was for whoever deleted it.
    accountDeletedSaid();
    qc.setQueryData(["me"], r.user);
  };

  const google = useMutation({
    mutationKey: [SIGN_IN_MUTATION],
    mutationFn: (credential: string) => api<{ user: User; token: string }>("/api/auth/google", { method: "POST", json: { credential } }),
    onSuccess: signedIn,
    onError: setError,
  });
  const dev = useMutation({
    mutationKey: [SIGN_IN_MUTATION],
    mutationFn: () => api<{ user: User; token: string }>("/api/auth/dev", { method: "POST", json: { email, name } }),
    onSuccess: signedIn,
    onError: setError,
  });

  const withPassword = useMutation({
    mutationKey: [SIGN_IN_MUTATION],
    mutationFn: () => api<{ user: User; token: string }>("/api/auth/password", { method: "POST", json: { email, password } }),
    onSuccess: signedIn,
    onError: setError,
  });

  const clientId = config.data?.google_client_id;
  const native = isNative();
  // Inside the Android app Google's web button doesn't work; its own sign-in sends the same ID token.
  const nativeGoogle = useMutation({
    mutationFn: async () => {
      google.mutate(await nativeGoogleCredential(clientId!));
    },
    onError: setError,
  });
  useEffect(() => {
    if (!clientId || !googleRef.current || native) return;
    let cancelled = false;
    loadGoogle()
      .then(() => {
        if (cancelled || !window.google || !googleRef.current) return;
        window.google.accounts.id.initialize({ client_id: clientId, callback: (r) => google.mutate(r.credential) });
        window.google.accounts.id.renderButton(googleRef.current, { theme: "filled_black", size: "large", shape: "pill", text: "signin_with" });
      })
      .catch(setError);
    return () => {
      cancelled = true;
    };
    // google.mutate is stable enough for a one-time button render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId, native]);

  return (
    <>
      <div>
        <SignInTitle className="login-title">{title}</SignInTitle>
        {pathname === "/oauth/authorize" && (
          <p style={{ margin: "0 0 8px" }}>Sign in to review this app's access.</p>
        )}
        {config.data?.open_signup ? (
          <p className="dim" style={{ margin: 0 }}>Free with a verified Google account.</p>
        ) : (
          <p className="dim" style={{ margin: 0 }}>Yama is invite-only. Use the {clientId ? "Google account" : "account"} your host added.</p>
        )}
      </div>
      {/* Google's button is a light-scheme iframe. Inside our dark page Chrome paints an opaque
          white backdrop behind an iframe whose scheme differs, so give its box the light scheme. */}
      {clientId && !native && <div ref={googleRef} style={{ colorScheme: "light" }} />}
      {clientId && native && (
        <Button variant="primary" disabled={nativeGoogle.isPending || google.isPending} onClick={() => nativeGoogle.mutate()}>
          {nativeGoogle.isPending || google.isPending ? "Signing in…" : "Sign in with Google"}
        </Button>
      )}
      {/* The life counter works without an account (guest.ts); sharing a table needs one. */}
      {countLife && (
        <Button className="login-secondary" onClick={() => navigate("/play/table", { replace: true })}>
          Count life without an account
        </Button>
      )}
      {config.data?.cf_access && (
        <div className="stack">
          <p className="dim">Yama signs you in with the email your host invited.</p>
          <Button variant="primary" onClick={() => location.reload()}>Sign in</Button>
        </div>
      )}
      {config.data && !clientId && !config.data.dev_login && !config.data.cf_access && !config.data.password_login && (
        <p className="dim">
          Sign-in isn't set up. Contact your host.
        </p>
      )}
      {config.data?.password_login && (
        // Accounts made with `yama-server user add`. Under Google's button when that's the usual
        // way in, so its own button is the secondary one.
        <>
          {(clientId || config.data.cf_access) && <Or>or with a password</Or>}
          <form
            className="login-form"
            onSubmit={(e) => {
              e.preventDefault();
              withPassword.mutate();
            }}
          >
            <Field label="Email">
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" />
            </Field>
            <Field label="Password">
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
            </Field>
            <Button type="submit" variant={clientId || config.data.cf_access ? "secondary" : "primary"} className={clientId || config.data.cf_access ? "login-secondary" : undefined} disabled={withPassword.isPending}>
              {withPassword.isPending ? "Signing in…" : "Sign in"}
            </Button>
          </form>
        </>
      )}
      {config.data?.dev_login && (
        <form
          className="login-form"
          onSubmit={(e) => {
            e.preventDefault();
            dev.mutate();
          }}
        >
          {(clientId || config.data.password_login) && <Or>or for development</Or>}
          <p className="dim small" style={{ margin: 0 }}>Development sign-in: any email, no password. Only works on a local server.</p>
          <Field label="Email">
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
          </Field>
          <Field label="Name">
            <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="nickname" />
          </Field>
          <Button type="submit" variant={clientId || config.data.password_login ? "secondary" : "primary"} className={clientId || config.data.password_login ? "login-secondary" : undefined} disabled={dev.isPending}>
            Sign in (development)
          </Button>
        </form>
      )}
      {/* The ways in never arrived (no answer from Yama): asking again is the only move. */}
      <ErrorText error={error ?? config.error} retry={!error && config.error ? () => void config.refetch() : undefined} />
    </>
  );
}
