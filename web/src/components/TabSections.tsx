// A tab's pages (nav.tsx has the table). In the full laptop rail they are listed under their tab
// (RailPages). On a phone and beside the slim rail they are a strip under the frame and above the
// page (TabSections), which shows on the tab's own pages and the pages under them (a run, a saved
// game), and not on a deck's or a plan deck's own page, which has its own way back.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Link, useLocation } from "react-router";
import { api, publicOrigin } from "../api";
import { advancedOf, useMe } from "../auth";
import { datasets } from "../datasets/api";
import { holdsPath, phoneTabOf, sectionOf, sectionsFor, tabOf, type NavSection, type NavTab, type TabId, type Who } from "../nav";
import { AlphaTag } from "./AlphaTag";

/** Who is looking, for the sections of `t` to list. The account's datasets and the Mythic bridge
 *  are asked for only where a tab lists them (the pages themselves share the queries). */
function useWho(t: TabId | undefined): Who {
  const me = useMe().data;
  const advanced = advancedOf(me);
  const evidence = t === "simulations" || t === "workshop";
  const bridge = t === "workshop" || (t === "playgroup" && advanced);
  // An admin may upload a dataset, so always has the page; not while viewing as someone.
  const admin = !!me?.is_admin && !me.viewing;
  const list = useQuery({ queryKey: ["datasets", me?.id], queryFn: datasets, enabled: evidence && !!me && !admin, staleTime: 5 * 60_000 });
  // Whether this server can read Mythic Tools: the same question, under the same key, as the
  // Mythic pages ask (bridges/mythic/mythic.ts, useMythicBridge), asked here without their code.
  const mythic = useQuery({
    queryKey: ["mythic-bridge"],
    queryFn: ({ signal }) => api("/api/bridges/mythic", { signal }).then(() => true, () => false),
    enabled: bridge && !!me,
    staleTime: Infinity,
    retry: false,
  });
  return { signedIn: !!me, power: me?.power === true, evidence: admin || !!list.data?.length, mythic: mythic.data === true, advanced };
}

/** On a phone the strip can run past the screen's edge: bring the current page's entry into view
 *  and mark which ends have more (`data-more`), so the row fades there instead of cutting a word off. */
function useScrollHint<T extends HTMLElement>(content: unknown) {
  const ref = useRef<T>(null);
  const { pathname } = useLocation();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const active = el.querySelector<HTMLElement>("a.active");
    if (active && el.scrollWidth > el.clientWidth) {
      const a = active.getBoundingClientRect();
      const e = el.getBoundingClientRect();
      el.scrollLeft += a.left - e.left - (e.width - a.width) / 2;
    }
    const update = () => {
      const more = [el.scrollLeft > 1 && "start", el.scrollLeft + el.clientWidth < el.scrollWidth - 1 && "end"].filter(Boolean).join(" ");
      if (more) el.dataset.more = more;
      else delete el.dataset.more;
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    resize?.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      resize?.disconnect();
    };
  }, [pathname, content]);
  return ref;
}

/** One entry of a tab's pages, in the strip or in the rail. */
function Entry({ section: s, current }: { section: NavSection; current: NavSection | null }) {
  const { pathname } = useLocation();
  if (s.page) return <a href={`${publicOrigin()}${s.to}`}>{s.label}</a>;
  return (
    // Only the entry's own address is "the page"; on a page under it (a run) it is the place.
    <Link to={s.to} className={s === current ? "active" : undefined} aria-current={s === current ? (pathname.replace(/\/+$/, "") === s.to ? "page" : "true") : undefined}>
      {s.label}
      {s.alpha && <AlphaTag />}
    </Link>
  );
}

/** A tab's pages for whoever is looking, and the one that is open. */
function usePages(t: NavTab | null): { sections: NavSection[]; current: NavSection | null } {
  const { pathname } = useLocation();
  const asked = useWho(t?.id);
  if (!t) return { sections: [], current: null };
  // The Datasets page lists itself while open, even for an account the strip would leave it out
  // for, and before the account's datasets have answered: the strip doesn't come and go there.
  const who = { ...asked, evidence: asked.evidence || holdsPath(pathname, "/lab/datasets") };
  return { sections: sectionsFor(t, who), current: sectionOf(t, pathname, who) };
}

function Strip({ t, sections, current, className }: { t: NavTab; sections: NavSection[]; current: NavSection | null; className?: string }) {
  const track = useScrollHint<HTMLElement>(sections.length);
  return (
    <nav ref={track} className={["tab-sections", className].filter(Boolean).join(" ")} aria-label={`${t.label} pages`}>
      {sections.map((s) => <Entry key={s.to} section={s} current={current} />)}
    </nav>
  );
}

/**
 * The strip above the page. `inRail` says the laptop rail has the page's tab, so it lists these
 * pages itself while it is full (RailPages) and the stylesheet puts the strip away there.
 *
 * A phone has the Workshop as one strip where a laptop has its tabs (nav.tsx, WORKSHOP): on those
 * pages both are drawn and the stylesheet shows each screen its own.
 */
export function TabSections({ inRail = false }: { inRail?: boolean }) {
  const { pathname } = useLocation();
  const t = tabOf(pathname);
  const phone = phoneTabOf(pathname);
  const here = usePages(t);
  const there = usePages(phone);
  const phoneSections = there.sections.filter((s) => !s.laptop);
  const laptop = t && here.current && here.sections.length > 1;
  const onPhone = phone && there.current && phoneSections.length > 1;
  const rail = inRail ? "in-rail" : undefined;
  if (laptop && onPhone && phone === t) return <Strip t={t} {...here} className={rail} />;
  return (
    <>
      {laptop && <Strip t={t} {...here} className={["for-laptop", rail].filter(Boolean).join(" ")} />}
      {onPhone && <Strip t={phone} sections={phoneSections} current={there.current} className="for-phone" />}
    </>
  );
}

/**
 * The open tab's pages under it in the full laptop rail (Bryan, 27 Dec 2026: "splitting stuff out
 * into more and more sidebar things"). Unlike the strip it stays on a page with its own way back
 * (a deck, a plan's deck), with none of its entries lit.
 */
export function RailPages({ t }: { t: NavTab }) {
  const { sections, current } = usePages(t);
  const ref = useRef<HTMLDivElement>(null);
  // In a short window the rail scrolls: opening a tab low in it brings its pages into view.
  useEffect(() => {
    // In braces: Chrome's scrollIntoView returns a promise, which React would call as a cleanup.
    ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [t.id, sections.length]);
  if (sections.length < 2) return null;
  return (
    <div ref={ref} className="nav-pages" role="group" aria-label={`${t.label} pages`}>
      {sections.map((s) => <Entry key={s.to} section={s} current={current} />)}
    </div>
  );
}
