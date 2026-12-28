import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { allowed, drift, offScale, tooMuch } from "./drift.mjs";
import { REPO, allRoutes, fingerprint, loadPages, newFindings, pageChanges, pageFiles, pageFinder, parsePage, record, whyDue } from "./pages.mjs";

const read = (path) => readFileSync(join(REPO, path), "utf8");
const under = (dir) => readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? under(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));

describe("every page has its file in docs/qc/pages", () => {
  const pages = loadPages();

  it("each address belongs to one page file", () => {
    // A new <Route>: add its address to the page file it belongs to, or write a new one
    // (docs/qc/README.md, "A page file").
    const owners = (route) => pages.filter((p) => p.routes.includes(route)).map((p) => p.name);
    const wrong = allRoutes().map((r) => [r, owners(r)]).filter(([, by]) => by.length !== 1);
    expect(wrong).toEqual([]);
  });

  it("no page file names an address or a file that's gone", () => {
    const routes = new Set(allRoutes());
    expect(pages.flatMap((p) => p.routes.filter((r) => !routes.has(r)).map((r) => `${p.name}: ${r}`))).toEqual([]);
    const all = new Set([...under("web/src"), ...under("web/public"), ...under("server/src"), ...under("packages/core/src")]);
    const exists = (f) => (f.endsWith("/") ? [...all].some((x) => x.startsWith(f)) : all.has(f));
    expect(pages.flatMap((p) => p.files.filter((f) => !exists(f)).map((f) => `${p.name}: ${f}`))).toEqual([]);
  });

  it("each component and stylesheet belongs to a page", () => {
    // Otherwise a change to it makes no page due a check. List it under `files`.
    const owned = new Set(Object.values(pageFiles(pages)).flat());
    const app = under("web/src").filter((f) => /\.(tsx|css)$/.test(f) && !/\.test\.tsx$/.test(f));
    // The entry point, and the scanner's own test bench, draw no page.
    const none = new Set(["web/src/main.tsx"]);
    expect(app.filter((f) => !owned.has(f) && !none.has(f))).toEqual([]);
  });

  it("the design page is due when any general piece changes, whoever else names it", () => {
    const files = pageFiles(pages);
    const inventory = read("design/system/components.md");
    const general = inventory.slice(inventory.indexOf("\n## General pieces"), inventory.indexOf("\n## Pieces for one job"));
    expect([...general.matchAll(/`([\w-]+\.tsx)`/g)].map((m) => `web/src/components/${m[1]}`).filter((f) => !files.design.includes(f))).toEqual([]);
  });

  it("each says what the page is for and how to tell it works", () => {
    expect(pages.filter((p) => !p.title || !/^\n?\S/.test(p.body) || !/^## Works\n\n- /m.test(p.body)).map((p) => p.name)).toEqual([]);
  });
});

describe("the design is written down as it is built", () => {
  const inventory = read("design/system/components.md");

  it("the inventory has every component, and none that's gone", () => {
    // A new file in web/src/components: add its row to design/system/components.md, and if it's
    // a general piece, draw it on web/src/admin/DesignPage.tsx.
    const files = readdirSync(join(REPO, "web/src/components")).filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"));
    const listed = new Set([...inventory.matchAll(/`([\w-]+\.tsx)`/g)].map((m) => m[1]));
    expect(files.filter((f) => !listed.has(f))).toEqual([]);
    expect([...listed].filter((f) => !files.includes(f) && f !== "DesignPage.tsx")).toEqual([]);
    // Each component a file exports is named in that file's row.
    const row = (f) => inventory.split("\n").filter((l) => l.startsWith("|") && l.includes(`\`${f}\``)).join(" ");
    const exported = (f) => [...read(`web/src/components/${f}`).matchAll(/export (?:function|const|class) ([A-Z]\w*[a-z]\w*)/g)].map((m) => m[1]);
    expect(files.filter((f) => f !== "icons.tsx").flatMap((f) => exported(f).filter((n) => !new RegExp(`\\b${n}\\b`).test(row(f))).map((n) => `${f}: ${n}`))).toEqual([]);
  });

  it("the design page draws every general piece", () => {
    const page = read("web/src/admin/DesignPage.tsx");
    const general = inventory.slice(inventory.indexOf("\n## General pieces"), inventory.indexOf("\n## Pieces for one job"));
    const names = general.split("\n").filter((l) => l.startsWith("| `")).flatMap((l) => [...(l.split("|")[1] ?? "").matchAll(/`(\w+)`/g)].map((m) => m[1]));
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((n) => !new RegExp(`<${n}\\b|\\b${n}\\(\\{`).test(page))).toEqual([]);
  });

  it("design/tokens.md and tokens.json give the colors and type steps the stylesheet has", () => {
    const css = new Map([...read("web/src/styles.css").split("\n}")[0].matchAll(/^\s*--([\w-]+):\s*([^;]+);/gm)].map((m) => [m[1], m[2].trim()]));
    const spec = read("design/tokens.md");
    const colors = [...spec.slice(0, spec.indexOf("\n}")).matchAll(/^\s*--([\w-]+):\s*(#[0-9a-f]+);/gm)];
    expect(colors.length).toBeGreaterThan(10);
    expect(colors.filter((m) => css.get(m[1]) !== m[2]).map((m) => `--${m[1]}: ${m[2]} there, ${css.get(m[1])} in styles.css`)).toEqual([]);
    const system = JSON.parse(read("design/system/tokens.json"));
    const mirror = [system.color, system.spacing, system.radius].flatMap((g) => g.tokens).filter((t) => /^(#[0-9a-f]+|\d+px)$/.test(css.get(t.name) ?? ""));
    expect(mirror.length).toBeGreaterThan(20);
    expect(mirror.filter((t) => css.get(t.name) !== t.value).map((t) => t.name)).toEqual([]);
    // A new token in styles.css is named in tokens.md, where it says what it's for.
    expect([...css.keys()].filter((name) => !name.startsWith("t-") && !new RegExp(`--${name}(?![\\w-])`).test(spec))).toEqual([]);
    const cells = (start) => spec.split("\n").find((l) => l.trim().startsWith(start)).split("|").slice(2, -1).map((c) => c.trim().replace(/`/g, ""));
    const steps = cells("| `--t-…` |").map((name, i) => [name, Number(cells("| px |")[i])]);
    expect([...css.keys()].filter((name) => name.startsWith("t-") && !steps.some(([s]) => `t-${s}` === name) && !spec.includes(`\`--${name}\``))).toEqual([]);
    expect(steps.filter(([name, px]) => parseFloat(css.get(`t-${name}`) ?? "") * 16 !== px)).toEqual([]);
  });

  it("no stylesheet moves further from the scales", () => {
    // Use a step (--s-1 to --s-5, or 8, 12, 16, 24, 32 px), a corner (--r-…) and a color token
    // from web/src/styles.css. `npm run qc -- drift FILE` lists a stylesheet's values. After
    // fixing some, `npm run qc -- drift --lower` keeps them fixed. A stylesheet that is split or
    // renamed takes its counts with it in design/system/drift.json.
    expect(tooMuch(drift(), allowed())).toEqual([]);
  });
});

const PAGE = `---
title: Decks
routes:
  - /decks
files:
  - web/a/
looked: 2026-12-01 0123456789ab laptop, mobile
worked: never
---

Your decks.

## Works

- It opens.

## Leave alone

- \`touching\` \`.deck-tile\`: tiles share an edge on purpose

## Open

- \`touching\` something else
`;

describe("a page file", () => {
  it("reads its fields, checks and exceptions", () => {
    const p = parsePage("decks", PAGE);
    expect(p).toMatchObject({ title: "Decks", routes: ["/decks"], files: ["web/a/"], worked: null });
    expect(p.looked).toEqual({ date: "2026-12-01", print: "0123456789ab", note: "laptop, mobile" });
    expect(p.leaveAlone).toEqual([{ kind: "touching", match: ".deck-tile" }]);
  });

  it("refuses what it can't read, naming the page", () => {
    expect(() => parsePage("x", "# Hello")).toThrow(/^x: starts with/);
    expect(() => parsePage("x", PAGE.replace("worked: never", "worked: yes"))).toThrow(/isn't a check/);
    expect(() => parsePage("x", PAGE.replace("worked:", "tested:"))).toThrow(/field called tested/);
    expect(() => parsePage("x", PAGE.replace(": tiles share", " tiles share"))).toThrow(/Leave alone lines/);
  });

  it("is due when never checked, when its code changed and when the check is old", () => {
    const check = { date: "2026-12-01", print: "a", note: "" };
    expect(whyDue(null, "a", "2026-12-02")).toBe("never checked");
    expect(whyDue(check, "b", "2026-12-02")).toBe("changed since 2026-12-01");
    expect(whyDue(check, "a", "2027-03-01")).toBeNull();
    expect(whyDue(check, "a", "2027-03-02")).toBe("checked 91 days ago");
  });
});

describe("a page's code", () => {
  let root;
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const make = (files) => {
    root = mkdtempSync(join(tmpdir(), "yama-qc-"));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };

  it("is a folder less what other pages name, and never tests", () => {
    make({ "web/a/One.tsx": "1", "web/a/Two.tsx": "2", "web/a/One.test.tsx": "t" });
    const pages = [{ name: "all", files: ["web/a/"] }, { name: "two", files: ["web/a/Two.tsx"] }];
    expect(pageFiles(pages, root)).toEqual({ all: ["web/a/One.tsx"], two: ["web/a/Two.tsx"] });
  });

  it("has the stylesheets its components load, whoever names them", () => {
    make({ "web/src/a/One.tsx": 'import "../b/b.css";\nimport "../styles.css";', "web/src/b/b.css": "" });
    const pages = [{ name: "one", files: ["web/src/a/"] }, { name: "two", files: ["web/src/b/b.css"] }];
    expect(pageFiles(pages, root)).toEqual({ one: ["web/src/a/One.tsx", "web/src/b/b.css"], two: ["web/src/b/b.css"] });
    expect(pageChanges(pages, ["web/src/b/b.css"], root)).toEqual({ one: ["web/src/b/b.css"], two: ["web/src/b/b.css"] });
  });

  it("counts a deleted file as a change, and never the machine's own files", () => {
    make({ "web/a/One.tsx": "1", "web/a/.DS_Store": "x" });
    const pages = [{ name: "all", files: ["web/a/"] }, { name: "two", files: ["web/a/Two.tsx"] }];
    expect(pageFiles(pages, root).all).toEqual(["web/a/One.tsx"]);
    expect(pageChanges(pages, ["web/a/Two.tsx", "web/a/Gone.tsx", "web/a/Gone.test.tsx", "web/b/x.ts"], root)).toEqual({ all: ["web/a/Gone.tsx"], two: ["web/a/Two.tsx"] });
  });

  it("has a new fingerprint when a file changes or goes, and records it once checked", () => {
    make({ "web/a/One.tsx": "1", "docs/qc/pages/decks.md": PAGE });
    const before = fingerprint(["web/a/One.tsx"], root);
    expect(fingerprint(["web/a/One.tsx"], root)).toBe(before);
    writeFileSync(join(root, "web/a/One.tsx"), "2");
    expect(fingerprint(["web/a/One.tsx"], root)).not.toBe(before);
    record("decks", "worked", before, "local, $& kept", root, "2026-12-27");
    const p = parsePage("decks", readFileSync(join(root, "docs/qc/pages/decks.md"), "utf8"));
    expect(p.worked).toEqual({ date: "2026-12-27", print: before, note: "local, $& kept" });
    expect(p.looked.date).toBe("2026-12-01");
    expect(() => record("decks", "worked", before, "laptop\nmobile", root)).toThrow(/one line/);
  });
});

describe("a polish run's findings", () => {
  const find = (selector, over = {}) => ({ kind: "touching", severity: "warn", selector, message: "Touches x", viewports: ["mobile"], shots: ["s.png"], ...over });
  const pages = [
    { name: "decks", routes: ["/decks"], leaveAlone: [{ kind: "touching", match: ".deck-tile" }] },
    { name: "frame", routes: [], leaveAlone: [{ kind: "touching", match: ".rail" }] },
  ];
  const at = (url, findings) => ({ url, pattern: url, findings });

  it("leaves out notes and what a page or the frame says to leave alone", () => {
    const { shared, own, left } = newFindings({ pages: [at("/decks", [find("a.deck-tile"), find("nav.rail"), find("p", { severity: "info" }), find("h2")])] }, pages);
    expect(left).toBe(2);
    expect(shared).toEqual([]);
    expect(own.decks.map((f) => f.selector)).toEqual(["h2"]);
  });

  it("says a fault on three pages once, whatever numbers and words it had", () => {
    const run = { pages: ["/decks", "/a", "/b"].map((u, i) => at(u, [find("footer", { message: `${i}px from "${u}"` })])) };
    const { shared, own } = newFindings(run, pages);
    expect(shared).toHaveLength(1);
    expect(shared[0].urls).toEqual(["/decks", "/a", "/b"]);
    expect(own).toEqual({});
  });

  it("knows a piece by its class wherever it sits, and whichever is selected", () => {
    const seen = ["p > button.card-ref", "li > b > button.card-ref", "td > button.card-ref.active"];
    const run = { pages: ["/decks", "/a", "/b"].map((u, i) => at(u, [find(seen[i])])) };
    expect(newFindings(run, pages).shared).toHaveLength(1);
  });

  it("finds an address's page by its route, the most exact one first", () => {
    const pageAt = pageFinder([{ name: "deck", routes: ["/decks/:id", "/decks/:id/:tab", "/r/:token/:deck"] }, { name: "notes", routes: ["/decks/research"] }, { name: "add", routes: ["/decks/import"] }, { name: "home", routes: ["/"] }]);
    expect(["/decks/import?shared=1", "/decks/ab-1", "/decks/:id", "/r/x/y", "/", "/decks/ab-1/stats/old", "/decks/research/x", "/gone"].map((a) => pageAt(a)?.name)).toEqual(["add", "deck", "deck", "deck", "home", "deck", "notes", undefined]);
  });

  it("keeps a whole page's fault, and each fault of one page, apart", () => {
    const wide = ["/decks", "/a", "/b"].map((u) => at(u, [find("", { kind: "page-overflow-x", message: "The page is 391px wide" })]));
    expect(newFindings({ pages: wide }, pages).shared).toEqual([]);
    const two = newFindings({ pages: [at("/decks", [find("button.small", { message: 'On "Save"' }), find("button.small", { message: 'On "Price"' })])] }, pages);
    expect(two.own.decks.map((f) => f.message)).toEqual(['On "Save"', 'On "Price"']);
  });

  it("says which pages didn't draw", () => {
    const run = { pages: [{ ...at("/decks", []), views: { mobile: { errors: ["blank page", "console: x"] } } }] };
    expect(newFindings(run, pages).broken).toEqual([{ url: "/decks", viewport: "mobile", message: "blank page" }]);
    const down = { pages: [{ ...at("/decks", [find("h3.cf-error")]), views: { mobile: { errors: ["502 https://yama.ing/decks", "502 https://yama.ing/api/decks"] } } }] };
    expect(newFindings(down, pages)).toMatchObject({ own: {}, broken: [{ url: "/decks", viewport: "mobile", message: "502 https://yama.ing/decks" }] });
  });

  it("counts an address once when two shots of it found the same thing", () => {
    const run = { pages: ["/decks", "/a"].map((u) => at(u, [find("footer", { message: "1px" }), find("footer", { message: "2px" })])) };
    expect(newFindings(run, pages).shared).toEqual([]);
  });
});

describe("values off the scales", () => {
  it("are odd spacing, bare corners and written-out colors, with their line", () => {
    const css = "/* 10px\n */\n.a {\n  padding: 10px 12px;\n  border-radius: 14px;\n  color: #fff;\n}";
    expect(offScale(css)).toEqual([
      { kind: "spacing", line: 4, text: "padding: 10px 12px" },
      { kind: "corners", line: 5, text: "border-radius: 14px" },
      { kind: "colors", line: 6, text: "color: #fff" },
    ]);
  });

  it("aren't tokens, steps, small marks or a token's own definition", () => {
    expect(offScale(".a { --x: #fff; margin: 0 -8px; gap: var(--s-1); border-radius: var(--r-list); border-radius: 50%; border-top-left-radius: 3px; width: 10px; scroll-margin-top: 10px }")).toEqual([]);
  });

  it("count rem as px and any way to write a solid color, but not a wash or a mask", () => {
    expect(offScale(".a{gap:.5rem;padding:.7rem;color:rgb(1 2 3);background:white}").map((f) => f.kind)).toEqual(["spacing", "colors", "colors"]);
    expect(offScale(".a{background:rgb(1 2 3 / .5);box-shadow:0 1px rgba(0,0,0,.4);mask-image:linear-gradient(#000,transparent);color:var(--white);background:url(a.svg#fff)}")).toEqual([]);
  });

  it("only go down, a new stylesheet starting at none", () => {
    const now = { "a.css": offScale(".a{gap:10px}"), "b.css": offScale(".a{color:#fff}") };
    expect(tooMuch(now, { "a.css": { spacing: 1 } })).toEqual(["b.css: 1 colors without a token, 0 allowed: line 1 (color:#fff)"]);
  });
});
