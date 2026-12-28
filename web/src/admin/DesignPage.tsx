// Every general piece of the design, drawn by the app's own code, so it can't fall behind the way
// a drawing of it does. A change to a shared piece is checked here first
// (docs/qc/pages/design.md). design/system/components.md lists the pieces under "General pieces",
// and web/scripts/qc/qc.test.mjs fails when one of them isn't on this page.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AlphaTag } from "../components/AlphaTag";
import { ArtPanel } from "../components/ArtPanel";
import { BracketChips } from "../components/Bracket";
import { ask, tell } from "../components/confirm";
import { Crop } from "../components/Crop";
import { SubNav } from "../components/DeckTabs";
import { HelpPopover } from "../components/HelpPopover";
import { HowTo } from "../components/HowTo";
import { MenuSeparator, MoreMenu } from "../components/MoreMenu";
import { RatingMark } from "../components/RatingMark";
import { ReserveMark } from "../components/ReserveList";
import { SearchPicker } from "../components/SearchPicker";
import { SectionTabs } from "../components/SectionTabs";
import {
  ActionBar,
  BackLink,
  Button,
  ButtonLink,
  CardImage,
  CardThumb,
  CheckRow,
  CopyButton,
  Details,
  Dialog,
  EmptyState,
  ErrorText,
  Field,
  Loading,
  ManaCost,
  PageHeader,
  Pager,
  Pips,
  Segmented,
  ShowMore,
  StatusPill,
  Tag,
  ZoomableCard,
} from "../components/ui";
import { useCardArt } from "../components/useCardArt";
import { useCardPictures } from "../components/useCardPictures";
import "./design.css";

const COLORS = ["ground", "surface", "raised", "line", "text", "dim", "good", "warn", "bad", "good-tint", "warn-tint", "bad-tint", "pick", "seat-1", "seat-2", "seat-3", "seat-4", "seat-5", "seat-6"];
const TYPE = ["hero", "title", "big", "2xl", "36", "xl", "28", "lg", "22", "md", "18", "base", "15", "label", "sm", "12", "xs"];
const SPACES = ["s-1", "s-2", "s-3", "s-4", "s-5"];
const CORNERS = ["r-tile", "r-input", "r-list", "r-panel", "r-sheet", "r-pill"];
const CARD = "Sol Ring";
const COMMANDER = "Atraxa, Praetors' Voice";
const PLACES = ["Atraxa's box", "Binder", "Bulk Forest", "Bulk Island", "Bulk Mountain", "Bulk Plains", "Bulk Swamp", "Missing", "Trade binder"].map((label, i) => ({ id: String(i), label }));

/** A token's value as the page has it now, so a swatch says what the stylesheet says. */
function Value({ token }: { token: string }) {
  const at = useRef<HTMLElement>(null);
  const [value, setValue] = useState("");
  useLayoutEffect(() => {
    if (at.current) setValue(getComputedStyle(at.current).getPropertyValue(`--${token}`).trim());
  }, [token]);
  return (
    <span ref={at} className="ds-value">
      <b>--{token}</b> {value}
    </span>
  );
}

function Piece({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="ds-piece">
      <h3>{name}</h3>
      {children}
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="ds-section" id={id} aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>{title}</h2>
      {children}
    </section>
  );
}

export function DesignPage() {
  const [view, setView] = useState("pictures");
  const [bracket, setBracket] = useState<number | null>(3);
  const [checked, setChecked] = useState(true);
  const [place, setPlace] = useState("1");
  const [picking, setPicking] = useState(false);
  const [page, setPage] = useState(2);
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const art = useCardArt([COMMANDER]).get(COMMANDER);
  const picture = useCardPictures([CARD]).get(CARD);
  return (
    <>
      <SectionTabs
        label="Design"
        tabs={[
          { id: "tokens", label: "Tokens" },
          { id: "controls", label: "Controls" },
          { id: "states", label: "States" },
          { id: "cards", label: "Cards" },
        ]}
      />

      <Section id="tokens" title="Tokens">
        <Piece name="Color">
          <ul className="ds-swatches">
            {COLORS.map((c) => (
              <li key={c}>
                <span className="ds-swatch" style={{ background: `var(--${c})` }} />
                <Value token={c} />
              </li>
            ))}
          </ul>
        </Piece>
        <Piece name="Type">
          {TYPE.map((t, i) => (
            <p key={t} className={i < 8 ? "ds-type is-display" : "ds-type"} style={{ fontSize: `var(--t-${t})` }}>
              Atraxa <Value token={`t-${t}`} />
            </p>
          ))}
        </Piece>
        <Piece name="Space">
          {SPACES.map((s) => (
            <div key={s} className="ds-space">
              <span style={{ width: `var(--${s})` }} />
              <Value token={s} />
            </div>
          ))}
        </Piece>
        <Piece name="Corners">
          <ul className="ds-corners">
            {CORNERS.map((r) => (
              <li key={r} style={{ borderRadius: `var(--${r})` }}>
                <Value token={r} />
              </li>
            ))}
          </ul>
        </Piece>
      </Section>

      <Section id="controls" title="Controls">
        <Piece name="Button">
          <ActionBar>
            <Button variant="primary">Primary</Button>
            <Button>Secondary</Button>
            <Button variant="outline">Outline</Button>
            <Button variant="quiet">Quiet</Button>
            <Button variant="destructive">Destructive</Button>
            <Button danger>Remove</Button>
            <Button disabled>Off</Button>
          </ActionBar>
          <ActionBar>
            <Button size="small">Small</Button>
            <Button variant="outline" size="small">
              Small outline
            </Button>
            <Button variant="quiet" size="small">
              Small quiet
            </Button>
            <ButtonLink to="/admin/design">A link</ButtonLink>
            <CopyButton text="Yama" label="Copy" />
          </ActionBar>
        </Piece>
        <Piece name="A page's actions">
          <PageHeader
            title="Page title"
            sub="One line under it"
            actions={
              <ActionBar>
                <Button variant="primary">Do it</Button>
                <Button>Share</Button>
                <MoreMenu>
                  <Button>Edit</Button>
                  <Button>Export</Button>
                  <MenuSeparator />
                  <Button danger>Delete</Button>
                </MoreMenu>
              </ActionBar>
            }
          />
          <BackLink inline to="/admin/design" text="Back" />
        </Piece>
        <Piece name="Choosing">
          <Segmented label="View" value={view} onChange={setView} options={[["pictures", "Pictures"], ["list", "List"], ["table", "Table"]]} />
          <Segmented compact label="Bracket" value={bracket} onChange={setBracket} options={[1, 2, 3, 4, 5].map((n) => ({ value: n, label: String(n), recommended: n === 3 }))} />
          <CheckRow checked={checked} onChange={(e) => setChecked(e.target.checked)}>
            A check box
          </CheckRow>
          <Button aria-expanded={picking} onClick={() => setPicking(!picking)}>
            {PLACES[Number(place)]!.label}
          </Button>
          {picking && (
            <SearchPicker
              label="Boxes"
              options={PLACES}
              current={place}
              onPick={(id) => {
                setPlace(id);
                setPicking(false);
              }}
            />
          )}
        </Piece>
        <Piece name="Typing">
          <Field label="Deck name">
            <input defaultValue="Atraxa counters" />
          </Field>
          <Field label="Handle" error="That handle is taken.">
            <input defaultValue="yama" />
          </Field>
        </Piece>
        <Piece name="Moving around">
          <SubNav label="Example pages" pages={[{ to: "/admin/design", label: "Here" }, { to: "/admin", label: "People", end: true }]} />
          <Pager label="Example pages of results" page={page} pages={5} onPrevious={() => setPage((n) => Math.max(1, n - 1))} onNext={() => setPage((n) => Math.min(5, n + 1))} />
          <ShowMore total={42} expanded={all} onToggle={() => setAll(!all)} />
        </Piece>
        <Piece name="Over the page">
          <ActionBar>
            <Button onClick={() => setOpen(true)}>Open a dialog…</Button>
            <Button danger onClick={() => void ask({ title: "Delete this deck?", body: "Its versions go with it.", confirm: "Delete deck", danger: true })}>
              Ask…
            </Button>
            <Button onClick={() => void tell({ title: "The export didn't finish.", body: "Try again in a minute." })}>Tell…</Button>
            <HelpPopover label="Over the page">What a section needs explained goes here, on touch and keyboard too.</HelpPopover>
          </ActionBar>
          <Details label="How this is worked out">One fold a section at most, for a method or a long list.</Details>
          {open && (
            <Dialog title="A dialog" onClose={() => setOpen(false)}>
              <p>Escape, Close or a press outside closes it.</p>
              <ActionBar align="end">
                <Button onClick={() => setOpen(false)}>Cancel</Button>
                <Button variant="primary" onClick={() => setOpen(false)}>
                  Save
                </Button>
              </ActionBar>
            </Dialog>
          )}
        </Piece>
      </Section>

      <Section id="states" title="States">
        <Piece name="Pills and tags">
          <ActionBar>
            <StatusPill tone="good">Ready</StatusPill>
            <StatusPill tone="warn">Waiting for your OK</StatusPill>
            <StatusPill tone="bad">Banned</StatusPill>
            <StatusPill>Draft</StatusPill>
            <Tag>Foil</Tag>
            <AlphaTag />
          </ActionBar>
        </Piece>
        <Piece name="Waiting and failing">
          <Loading quiet>Loading the deck…</Loading>
          <ErrorText error="The server didn't answer." retry={() => {}} />
        </Piece>
        <Piece name="Nothing here">
          <EmptyState>No playgroup yet.</EmptyState>
          <EmptyState variant="boxed">No changes yet.</EmptyState>
          <EmptyState variant="panel" title="No plan for this deck" action={<Button>Make one</Button>}>
            Ask your assistant for one.
          </EmptyState>
          <EmptyState variant="compact">No games.</EmptyState>
          <HowTo title="How plans work" open={false} steps={["Ask your assistant for changes.", "Get the cards.", "Swap them in."]} />
        </Piece>
      </Section>

      <Section id="cards" title="Cards">
        <Piece name="Art panel">
          <ArtPanel art={art?.art} artist={art?.artist} wash="bottom" className="ds-art">
            <span className="ds-art-name">{COMMANDER}</span>
          </ArtPanel>
          <ArtPanel art={null} artist={null} wash="bottom" empty className="ds-art">
            No commander yet
          </ArtPanel>
        </Piece>
        <Piece name="Card pictures">
          <div className="ds-cards">
            <ZoomableCard src={picture} name={CARD} />
            <CardImage src={null} name="A card with no picture" />
            <CardThumb className="ds-thumb" src={picture} name={CARD} />
            <Crop src={null} size="md" />
            <Crop src={null} size="md" empty />
          </div>
        </Piece>
        <Piece name="Marks">
          <ActionBar>
            <ManaCost cost="{2}{G/U}{W}{B}" />
            <Pips identity="WUBRG" />
            <ReserveMark />
            <ReserveMark long />
            <RatingMark mark={{ status: "rated", rating: 92.4, tier: "top", why: "In most decks." }} rank={1} />
            <RatingMark mark={{ status: "rated", rating: 60, tier: "playable", why: "In some decks." }} rank={8200} words />
            <BracketChips declared={3} />
          </ActionBar>
        </Piece>
      </Section>
    </>
  );
}
