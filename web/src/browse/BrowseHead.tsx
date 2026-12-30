import { AreaHead } from "../components/DeckTabs";
import { PageTabs } from "../components/SectionTabs";

/** The head of Browse's two pages: public decks, and the people who made them public. */
export function BrowseHead({ current }: { current: "decks" | "people" }) {
  return (
    <>
      <AreaHead index title={current === "decks" ? "Browse decks" : "Browse people"} />
      <PageTabs
        tabs={[{ id: "decks", label: "Decks" }, { id: "people", label: "People" }]}
        current={current}
        hrefFor={(id) => (id === "people" ? "/decks/browse/people" : "/decks/browse")}
        label="Browse"
      />
    </>
  );
}
