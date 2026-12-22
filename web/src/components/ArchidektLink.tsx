import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage, type DeckView } from "../api";
import { Button, ButtonLink } from "./Button";
import { CopyButton } from "./CopyButton";
import { Field } from "./Field";
import { Dialog, ErrorText, Loading } from "./ui";

/** GET /api/archidekt (server/src/archidekt.rs). */
export interface ArchidektStatus {
  /** The server can send decks to Archidekt (it has the secret that encrypts sign-ins, and isn't offline). */
  available: boolean;
  /** The Archidekt account this Yama account signed in to, if any. */
  username: string | null;
}

/** POST /api/decks/{id}/archidekt. */
export interface ArchidektSent {
  url: string;
  /** "created" a new Archidekt deck, "updated" the one sent before, or "unchanged": nothing to send. */
  result: "created" | "updated" | "unchanged";
  /** Lines Archidekt has no card for, left out. */
  missing: string[];
}

export const archidektKey = ["archidekt"] as const;

/** The deck's cards as the Archidekt export names them: the commander, main deck and sideboard, each at its printing. */
export function archidektCards(deck: DeckView) {
  return deck.cards
    .filter((e) => e.qty > 0)
    .map((e) => ({
      name: e.name,
      qty: e.qty,
      board: e.board,
      set_code: e.printing?.set_code ?? null,
      collector_number: e.printing?.collector_number ?? null,
      finish: e.printing?.finish ?? null,
    }));
}

/**
 * The deck on its owner's Archidekt account, as a link to paste elsewhere. The first time it asks
 * them to sign in to Archidekt (Yama keeps the sign-in token, never the password); after that one
 * press makes or updates the Archidekt deck and shows its link, with Copy link ready to press.
 */
export function ArchidektLink({ deck, onClose }: { deck: DeckView; onClose: () => void }) {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: archidektKey, queryFn: ({ signal }) => api<ArchidektStatus>("/api/archidekt", { signal }) });
  const send = useMutation({
    mutationFn: (force: boolean) => api<ArchidektSent>(`/api/decks/${encodeURIComponent(deck.id)}/archidekt`, { method: "POST", json: { cards: archidektCards(deck), force } }),
    onError: () => void qc.invalidateQueries({ queryKey: archidektKey }),
  });
  // Connected: send straight away, so the link is one press from the deck's menu.
  const started = useRef(false);
  useEffect(() => {
    if (!started.current && status.data?.available && status.data.username) {
      started.current = true;
      send.mutate(false);
    }
  }, [status.data, send]);

  return (
    <Dialog title="Archidekt link" onClose={onClose}>
      <div className="stack archidekt-link">
        {status.isPending && <Loading>Checking…</Loading>}
        <ErrorText error={status.error} />
        {status.data && !status.data.available && <p className="dim">This Yama server can't send decks to Archidekt.</p>}
        {status.data?.available && !status.data.username && (
          <>
            {/* An expired sign-in: why it asks again. */}
            <ErrorText error={send.error} />
            <ArchidektSignIn onDone={() => { started.current = false; }} />
          </>
        )}
        {status.data?.available && status.data.username && (
          <>
            {send.isPending && <Loading>Sending {deck.name} to Archidekt…</Loading>}
            <ErrorText error={send.error} retry={() => send.mutate(false)} />
            {send.data && (
              <>
                <p role="status">
                  {send.data.result === "created" ? "Made a deck on Archidekt." : send.data.result === "updated" ? "Updated the deck on Archidekt." : "The Archidekt deck is up to date."}
                </p>
                <Field label="Link">
                  <input readOnly value={send.data.url} onFocus={(e) => e.currentTarget.select()} spellCheck={false} />
                </Field>
                <div className="row">
                  <CopyLink url={send.data.url} />
                  <ButtonLink href={send.data.url} target="_blank" rel="noreferrer">Open on Archidekt</ButtonLink>
                  {send.data.result === "unchanged" && <Button variant="quiet" onClick={() => send.mutate(true)}>Send again</Button>}
                </div>
                {send.data.missing.length > 0 && (
                  <p className="small dim">Archidekt has no card for {send.data.missing.join(", ")}, so {send.data.missing.length === 1 ? "it was" : "they were"} left out.</p>
                )}
              </>
            )}
            <ArchidektAccount username={status.data.username} />
          </>
        )}
      </div>
    </Dialog>
  );
}

/** Copy link, focused as the link arrives, so Enter or one tap copies it. */
function CopyLink({ url }: { url: string }) {
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => box.current?.querySelector("button")?.focus(), [url]);
  return (
    <span ref={box}>
      <CopyButton variant="primary" text={url} label="Copy link" />
    </span>
  );
}

function ArchidektAccount({ username }: { username: string }) {
  const qc = useQueryClient();
  const disconnect = useMutation({
    mutationFn: () => api("/api/archidekt/account", { method: "DELETE" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: archidektKey }),
  });
  return (
    <>
      <p className="small dim">
        Signed in to Archidekt as {username}.{" "}
        <Button variant="quiet" size="small" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>Disconnect</Button>
      </p>
      <ErrorText error={disconnect.error} />
    </>
  );
}

function ArchidektSignIn({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const connect = useMutation({
    mutationFn: () => api<ArchidektStatus>("/api/archidekt/account", { method: "PUT", json: { login: login.trim(), password } }),
    onSuccess: (s) => {
      setPassword("");
      onDone();
      qc.setQueryData(archidektKey, s);
    },
  });
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (login.trim() && password) connect.mutate();
      }}
    >
      <p className="dim">
        Sign in to Archidekt once and Yama makes this deck there, unlisted (anyone with the link can see it), and gives you its link. Yama keeps Archidekt's sign-in token, not your password, and you can disconnect any time.
      </p>
      <Field label="Archidekt email or username">
        <input name="archidekt-login" autoComplete="username" value={login} onChange={(e) => setLogin(e.target.value)} required />
      </Field>
      <Field label="Archidekt password" error={connect.isError ? errorMessage(connect.error) : undefined}>
        <input name="archidekt-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
      </Field>
      <div className="row">
        <Button variant="primary" type="submit" disabled={connect.isPending || !login.trim() || !password}>{connect.isPending ? "Signing in…" : "Sign in and make the link"}</Button>
      </div>
    </form>
  );
}
