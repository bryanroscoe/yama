// The page files in docs/qc/pages: what each page is for, how it should look and work, what is
// wrong with it, and when it was last checked. This reads them; qc.mjs is the command, and
// qc.test.mjs fails when a page of the app has no file. docs/qc/README.md explains the method.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_ROUTES, routesFromApp } from "../polish/routes.mjs";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const PAGES_DIR = "docs/qc/pages";
/** The two checks a page gets, by the field that records each. */
export const CHECKS = { looked: "look", worked: "work" };
/** A check goes stale after this many days even if the page's own code never changed: the data,
 *  the shared pieces and the browsers move under it. */
export const STALE_DAYS = 90;

const TEST_FILE = /\.(test|fixture)\.[a-z]+$/;

/** The day here, not in Greenwich: an evening's check is dated that evening. */
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** One page file's text as data. The front matter is `key: value` and `key:` with `  - item` lines. */
export function parsePage(name, text) {
  const m = /^---\n([^]*?)\n---\n([^]*)$/.exec(text);
  if (!m) throw new Error(`${name}: starts with a --- block (docs/qc/README.md, "A page file")`);
  const page = { name, title: "", routes: [], files: [], looked: null, worked: null, body: m[2] };
  let list = null;
  for (const line of m[1].split("\n")) {
    const item = /^\s+- (.+)$/.exec(line);
    if (item && list) {
      list.push(item[1].trim());
      continue;
    }
    const field = /^(\w+):\s*(.*)$/.exec(line);
    if (!field) throw new Error(`${name}: can't read "${line}"`);
    const [, key, value] = field;
    list = null;
    if (key === "routes" || key === "files") {
      list = page[key];
      if (value && value !== "[]") throw new Error(`${name}: ${key} is a list, one "  - " line each`);
    } else if (key === "title") page.title = value;
    else if (key in CHECKS) page[key] = parseCheck(name, value);
    else throw new Error(`${name}: doesn't have a field called ${key}`);
  }
  page.leaveAlone = leaveAlone(name, page.body);
  return page;
}

/** "2026-12-27 3fa9c1b2e4d5 laptop, mobile" or "never". */
function parseCheck(name, value) {
  if (value === "never") return null;
  const m = /^(\d{4}-\d{2}-\d{2}) ([0-9a-f]{12})(?: (.+))?$/.exec(value);
  if (!m) throw new Error(`${name}: "${value}" isn't a check; npm run qc -- record writes them`);
  return { date: m[1], print: m[2], note: m[3] ?? "" };
}

/** The findings a page's "Leave alone" section says are meant: "- `kind` `part of the selector or message`: why". */
function leaveAlone(name, body) {
  const section = /^## Leave alone\n([^]*?)(?=^## |(?![^]))/m.exec(body)?.[1] ?? "";
  return section
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => {
      const m = /^- `([\w-]+)` `([^`]+)`: \S/.exec(l);
      if (!m) throw new Error(`${name}: Leave alone lines are "- \`kind\` \`selector\`: why", not "${l}"`);
      return { kind: m[1], match: m[2] };
    });
}

export function loadPages(root = REPO) {
  return readdirSync(join(root, PAGES_DIR))
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parsePage(f.slice(0, -3), readFileSync(join(root, PAGES_DIR, f), "utf8")));
}

function filesUnder(root, path) {
  const full = join(root, path);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [path];
  // Not .DS_Store and the like: they are this machine's, and would make its fingerprints its own.
  return readdirSync(full, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")).flatMap((e) => filesUnder(root, `${path.replace(/\/$/, "")}/${e.name}`));
}

/** The stylesheets a component loads, less the two that are on every page (the frame's). */
function stylesOf(root, file) {
  if (!file.endsWith(".tsx") || !existsSync(join(root, file))) return [];
  return [...readFileSync(join(root, file), "utf8").matchAll(/^import "(\.[^"]+\.css)";/gm)]
    .map((m) => join(dirname(file), m[1]))
    .filter((css) => css.startsWith("web/src/") && !/^web\/src\/(styles|controls)\.css$/.test(css));
}

/**
 * The files each page is made of, tests and fixtures left out, as {page name: [path]}. A folder
 * (`web/src/print/`) means everything in it that no other page names outright, so a page can take
 * one file out of a folder without the folder's page going due with it. A stylesheet belongs to
 * every page with a component that loads it, whoever names it.
 */
export function pageFiles(pages, root = REPO) {
  const named = new Set(pages.flatMap((p) => p.files.filter((f) => !f.endsWith("/"))));
  return Object.fromEntries(
    pages.map((p) => {
      const own = p.files.flatMap((f) => (f.endsWith("/") ? filesUnder(root, f).filter((x) => !named.has(x)) : [f]));
      const code = own.filter((f) => !TEST_FILE.test(f));
      return [p.name, [...new Set([...code, ...code.flatMap((f) => stylesOf(root, f))])].sort()];
    }),
  );
}

/** The paths among `paths` that are each page's, whether or not the file is still there. */
export function pageChanges(pages, paths, root = REPO) {
  const files = pageFiles(pages, root);
  const named = new Set(pages.flatMap((p) => p.files.filter((f) => !f.endsWith("/"))));
  const code = [...paths].filter((f) => !TEST_FILE.test(f));
  return Object.fromEntries(pages.map((p) => [p.name, code.filter((f) => files[p.name].includes(f) || p.files.includes(f) || (!named.has(f) && p.files.some((d) => d.endsWith("/") && f.startsWith(d))))]));
}

/**
 * What the page's code is, in 12 characters: it changes when any of its files does. Stored with
 * a check instead of a commit, because a squash, a rebase or a merge gives a commit a new name
 * and leaves the code the same.
 */
export function fingerprint(files, root = REPO) {
  const hash = createHash("sha256");
  for (const file of files) {
    const path = join(root, file);
    hash.update(`${file}\0`);
    if (existsSync(path)) hash.update(readFileSync(path));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

/** Why a page needs a check, or null: "never", "changed" or "old". */
export function whyDue(check, print, today) {
  if (!check) return "never checked";
  if (check.print !== print) return `changed since ${check.date}`;
  const days = Math.floor((Date.parse(today) - Date.parse(check.date)) / 86_400_000);
  return days > STALE_DAYS ? `checked ${days} days ago` : null;
}

/** Every page with why each check is due (null when it isn't). */
export function status(pages, root = REPO, today = localDay()) {
  const files = pageFiles(pages, root);
  return pages.map((page) => {
    const print = fingerprint(files[page.name], root);
    return { page, print, files: files[page.name], look: whyDue(page.looked, print, today), work: whyDue(page.worked, print, today) };
  });
}

/** Writes a check into a page file. */
export function record(name, field, print, note, root = REPO, today = localDay()) {
  if (/[\r\n]/.test(note)) throw new Error("A note is one line");
  const path = join(root, PAGES_DIR, `${name}.md`);
  const text = readFileSync(path, "utf8");
  const line = `${field}: ${today} ${print}${note ? ` ${note}` : ""}`;
  // A function, so a "$" in the note is a "$".
  const next = text.replace(new RegExp(`^${field}: .*$`, "m"), () => line);
  if (next === text && !text.includes(line)) throw new Error(`${name}: no "${field}:" line`);
  writeFileSync(path, next);
  return line;
}

/** Every address the app and the server draw a page at. */
export function allRoutes(root = REPO) {
  return [...new Set([...routesFromApp(readFileSync(join(root, "web/src/App.tsx"), "utf8")), ...SERVER_ROUTES])];
}

/**
 * Which page an address belongs to: "/decks/:id" itself, or any address it matches or sits over
 * (an old address that redirects). The route with the most words of its own wins, so
 * /decks/research/x is under /decks/research and not /decks/:id/:tab.
 */
export function pageFinder(pages) {
  const known = pages.flatMap((page) =>
    page.routes.map((route) => {
      const parts = route.split("/").filter(Boolean);
      return { page, route, parts, words: parts.filter((p) => !p.startsWith(":")).length };
    }),
  );
  return (address) => {
    if (!address) return null;
    const path = address.split("?")[0].replace(/(.)\/$/, "$1");
    const parts = path.split("/").filter(Boolean);
    const fits = known.filter(
      (k) => k.route === path || (k.parts.length <= parts.length && (k.words > 0 || !parts.length) && k.parts.every((p, i) => p.startsWith(":") || p === parts[i])),
    );
    const rank = (k) => [Number(k.route === path), k.words, k.parts.length];
    fits.sort((a, b) => rank(b).map((n, i) => n - rank(a)[i]).find((d) => d) ?? 0);
    return fits[0]?.page ?? null;
  };
}

/**
 * What a polish run found, less what the page files say to leave alone. The same thing on three
 * or more pages is one finding of a shared piece, listed first: fixing it once clears them all.
 * `broken` is the pages that drew nothing, where nothing else was found because nothing was there.
 */
export function newFindings(report, pages) {
  const pageAt = pageFinder(pages);
  // The frame's and the design page's exceptions hold everywhere: their pieces are on every page.
  const everywhere = pages.filter((p) => p.name === "frame" || p.name === "design").flatMap((p) => p.leaveAlone);
  const alike = new Map();
  const broken = [];
  let left = 0;
  for (const shot of report.pages) {
    const blank = new Set();
    for (const [viewport, view] of Object.entries(shot.views ?? {}))
      for (const e of new Set(view.errors)) {
        // The page's own address answering 5xx is an error page (a deploy, say), not Yama's.
        const address = /^5\d\d (https?:\S+)$/.exec(e)?.[1];
        const down = !!address && address.slice(new URL(address).origin.length) === shot.url;
        if (down) blank.add(viewport);
        if (down || /^(blank page|no route|visit failed|page error)/.test(e)) broken.push({ url: shot.url, viewport, message: e.split("\n")[0] });
      }
    const page = pageAt(shot.pattern ?? shot.url) ?? pageAt(shot.url);
    const allowed = [...everywhere, ...(page?.leaveAlone ?? [])];
    for (const f of shot.findings) {
      if (f.severity === "info" || (blank.size && f.viewports.every((v) => blank.has(v)))) continue;
      if (allowed.some((a) => a.kind === f.kind && `${f.selector} ${f.message}`.includes(a.match))) {
        left++;
        continue;
      }
      // Numbers, quoted words, a color and which one is selected differ from page to page; the
      // element and the fault don't. An element with a class is that piece wherever it sits. A
      // finding of the whole page has no element, so it is only ever that page's.
      const selector = (f.selector ?? "").replace(/\.(active|selected|current|open|on|color-[WUBRGC])(?![\w-])/g, "");
      const last = selector.split(" > ").at(-1);
      const key = `${f.kind}|${!selector ? shot.url : last.includes(".") ? last : selector}|${f.message.replace(/"[^"]*"/g, '""').replace(/-?\d+(\.\d+)?/g, "#")}`;
      if (!alike.has(key)) alike.set(key, []);
      alike.get(key).push({ ...f, page: page?.name ?? "(no page file)", url: shot.url, shot: f.shots[0] ?? "" });
    }
  }
  const shared = [];
  const own = {};
  for (const found of alike.values()) {
    const urls = [...new Set(found.map((f) => f.url))];
    // `count` more than its pages means some page has it several times.
    if (urls.length >= 3) shared.push({ ...found[0], viewports: [...new Set(found.flatMap((f) => f.viewports))], urls, count: found.length });
    else for (const f of found) (own[f.page] ??= []).push(f);
  }
  shared.sort((a, b) => b.urls.length - a.urls.length);
  return { shared, own, left, broken };
}

export const rel = (path) => relative(REPO, path);
