// Delete a deck or one of its other lists (More, then Delete deck / Delete list on a deck's
// page; the code and the server call a list a configuration). The server's delete is an archive: the deck leaves your decks and its share link
// stops working, and games already played keep their record (server/src/decks.rs, delete).

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { api, type DeckView } from "../api";
import { Button, Dialog, ErrorText } from "../components/ui";
import { configurationLabel } from "./buildCatalog";
import { forgetPublicPages } from "../shared/data";

export interface DeleteWording {
  /** "Delete deck" or "Delete list": the button and the sheet's heading. */
  action: string;
  /** What goes, in a sentence. */
  what: string;
  /** For a main deck with other lists: their labels, for the choice to delete them too. */
  configurations: string[];
  /** Where to go after: the main deck after one of its lists, else the deck list. */
  after: string;
}

export function deleteWording(deck: Pick<DeckView, "id" | "name" | "parent_id" | "configuration" | "configurations">): DeleteWording {
  if (deck.parent_id) {
    const main = deck.configurations.find((c) => c.id === deck.parent_id)?.name ?? deck.configurations[0]?.name ?? "its main deck";
    return {
      action: "Delete list",
      what: `The ${configurationLabel(deck.configuration, deck.name)} list of ${main} is deleted. ${main} and its other lists stay.`,
      configurations: [],
      after: `/decks/${deck.parent_id}`,
    };
  }
  const others = deck.configurations.filter((c) => c.id !== deck.id);
  return {
    action: "Delete deck",
    what: `${deck.name} leaves your decks.`,
    configurations: others.map((c) => configurationLabel(c.configuration, c.name)),
    after: "/decks",
  };
}

export function DeleteDeck({ deck, onClose }: { deck: DeckView; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const w = deleteWording(deck);
  const many = w.configurations.length;
  // The less destructive choice comes first; deleting the other lists too is one tap away.
  const [withConfigurations, setWithConfigurations] = useState(false);
  const remove = useMutation({
    mutationFn: () => api(`/api/decks/${deck.id}${withConfigurations ? "?configurations=true" : ""}`, { method: "DELETE" }),
    onSuccess: () => {
      // The main deck's switcher (often cached already) drops the deleted configuration at once.
      if (deck.parent_id)
        qc.setQueryData<DeckView>(["deck", deck.parent_id], (prev) => prev && { ...prev, configurations: prev.configurations.filter((c) => c.id !== deck.id) });
      void qc.invalidateQueries({ queryKey: ["decks"] });
      forgetPublicPages(qc);
      void qc.invalidateQueries({ queryKey: ["deck"], predicate: (q) => q.queryKey[1] !== deck.id });
      onClose();
      // The deleted deck's page leaves the history and the cache, so Back goes to where the
      // person was before it instead of showing the deck again.
      navigate(w.after, { replace: true });
      // Once the deck's page has gone: removed while it is still mounted, the page would ask for
      // the deleted deck again.
      setTimeout(() => qc.removeQueries({ queryKey: ["deck", deck.id], exact: true }), 0);
    },
  });
  const label = withConfigurations && many ? `Delete deck and ${many === 1 ? "its other list" : `${many} lists`}` : w.action;
  return (
    <Dialog title={w.action} onClose={onClose}>
      <form className="stack deck-delete-sheet" onSubmit={(e) => { e.preventDefault(); remove.mutate(); }}>
        <p>{w.what} Its share link stops working, and you can't undo this from Yama. Games you've played with it keep their record.</p>
        {many > 0 && (
          <fieldset className="deck-delete-choice">
            <legend>Its {many === 1 ? "other list" : `${many} other lists`}: {w.configurations.join(", ")}</legend>
            <label>
              <input type="radio" name="configurations" checked={!withConfigurations} onChange={() => setWithConfigurations(false)} />
              Keep {many === 1 ? "it as a deck of its own" : "them as decks of their own"}
            </label>
            <label>
              <input type="radio" name="configurations" checked={withConfigurations} onChange={() => setWithConfigurations(true)} />
              Delete {many === 1 ? "it" : "them"} too
            </label>
          </fieldset>
        )}
        <ErrorText error={remove.error} />
        <div className="row">
          <Button type="submit" variant="destructive" disabled={remove.isPending}>{remove.isPending ? "Deleting…" : label}</Button>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}
