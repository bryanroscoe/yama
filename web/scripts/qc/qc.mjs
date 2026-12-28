#!/usr/bin/env node
// Which pages need checking, what a polish run found that is new, and a record of each check.
// docs/qc/README.md is the method; docs/qc/pages holds a file per page.
//
//   npm run qc -- due                       every page whose code changed since it was last checked
//   npm run qc -- due --base origin/main    only the pages this branch changes
//   npm run qc -- findings --run DIR        a polish run's findings, less the ones to leave alone
//   npm run qc -- record decks --looked --note "laptop, mobile"
//   npm run qc -- drift                     values off the design's scales, by stylesheet
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { KINDS, drift, lower } from "./drift.mjs";
import { NEVER_VISIT } from "../polish/routes.mjs";
import { CHECKS, PAGES_DIR, REPO, loadPages, newFindings, pageChanges, record, status } from "./pages.mjs";

const USAGE = `Usage:
  qc due [--base REF] [--json]     pages due a check, and the commands to check them;
                                   with --base, only pages whose files differ from REF
  qc findings --run DIR            what a polish run found, less each page's "Leave alone"
  qc record PAGE... --looked|--worked [--note TEXT]
                                   write today's check into ${PAGES_DIR}/PAGE.md
  qc drift [FILE] [--lower]        values off the design's scales by stylesheet, or one
                                   stylesheet's line by line; --lower writes the counts down
  qc list                          every page, its addresses and its last checks`;

const OPTIONS = {
  allowPositionals: true,
  options: {
    base: { type: "string" },
    json: { type: "boolean" },
    run: { type: "string" },
    looked: { type: "boolean" },
    worked: { type: "boolean" },
    lower: { type: "boolean" },
    note: { type: "string", default: "" },
    help: { type: "boolean", short: "h" },
  },
};
let args, positionals;

const git = (...a) => execFileSync("git", a, { cwd: REPO, encoding: "utf8" }).split("\n").filter(Boolean);

/** Files that differ from where this branch left `base`, uncommitted and untracked ones included. */
function changedSince(base) {
  const from = git("merge-base", base, "HEAD")[0];
  return new Set([...git("diff", "--name-only", "--no-renames", from), ...git("ls-files", "--others", "--exclude-standard")]);
}

function due() {
  let rows = status(loadPages());
  if (args.base) {
    const changed = pageChanges(loadPages(), changedSince(args.base));
    rows = rows.map((r) => ({ ...r, changed: changed[r.page.name] })).filter((r) => r.changed.length);
  }
  const waiting = rows.filter((r) => r.look || r.work);
  if (args.json) {
    console.log(JSON.stringify(waiting.map((r) => ({ page: r.page.name, look: r.look, work: r.work, changed: r.changed })), null, 1));
    return;
  }
  if (!waiting.length) {
    console.log(args.base ? `Every page this branch changes since ${args.base} has been checked as it is now.` : "Every page has been checked as it is now.");
    return;
  }
  for (const r of waiting) {
    console.log(`${r.page.name}: ${r.page.title}`);
    if (r.look) console.log(`  look: ${r.look}`);
    if (r.work) console.log(`  work: ${r.work}`);
    if (r.changed) console.log(`  changed here: ${r.changed.slice(0, 6).join(", ")}${r.changed.length > 6 ? ` and ${r.changed.length - 6} more` : ""}`);
  }
  console.log(`\n${waiting.length} of ${rows.length} pages. Read each one's ${PAGES_DIR}/<page>.md, then:`);
  const routes = waiting.filter((r) => r.look).flatMap((r) => r.page.routes);
  // Polish passes these over without a word (it would act on them), so they're looked at by hand.
  const byHand = routes.filter((r) => NEVER_VISIT.some((re) => re.test(r.replace(/:\w+/g, "x"))));
  const fixed = routes.filter((r) => !byHand.includes(r) && !r.includes(":"));
  const open = routes.filter((r) => !byHand.includes(r) && r.includes(":"));
  if (fixed.length) console.log(`  npm run polish -- shoot --base URL --as EMAIL ${fixed.join(" ")}`);
  if (open.length) console.log(`  and one address of each of: ${open.join(" ")}`);
  if (byHand.length) console.log(`  by hand, as polish never opens them: ${byHand.join(" ")}`);
  if (waiting.some((r) => r.page.name === "frame" || r.page.name === "design"))
    console.log("  Shared pieces changed: shoot /admin/design, and look at Home, Decks, a deck, Cards, Collection and Print proxies as well.");
}

function findings() {
  if (!args.run) throw new Error("findings needs --run DIR (an output/polish/<time> folder)");
  const dir = resolve(process.env.INIT_CWD ?? process.cwd(), args.run);
  const { shared, own, left, broken } = newFindings(JSON.parse(readFileSync(join(dir, "report.json"), "utf8")), loadPages());
  const line = (f) => `[${f.severity}] ${f.kind} (${f.viewports.join(", ")}): ${f.message}${f.selector ? ` at ${f.selector}` : ""}`;
  console.log(`# New findings\n\n${left} left alone, as the page files say.`);
  if (broken.length) {
    console.log("\n## Pages that didn't draw: nothing else was checked there\n");
    for (const b of broken) console.log(`- ${b.url} (${b.viewport}): ${b.message}`);
  }
  if (shared.length) {
    console.log("\n## On three pages or more: fix the shared piece\n");
    for (const f of shared) console.log(`- ${line(f)}\n  ${f.count} times on ${f.urls.length} pages, first ${f.shot}\n  ${f.urls.join(" ")}`);
  }
  for (const [page, list] of Object.entries(own).sort()) {
    console.log(`\n## ${page}\n`);
    for (const f of list) console.log(`- ${line(f)}\n  ${f.url}: ${f.shot}`);
  }
}

function recordChecks() {
  const fields = Object.keys(CHECKS).filter((k) => args[k]);
  if (!positionals.length || !fields.length) throw new Error("record needs a page and --looked, --worked or both");
  const rows = status(loadPages());
  // Every name first, so a typo writes nothing.
  const chosen = positionals.map((name) => rows.find((r) => r.page.name === name) ?? fail(`There's no ${PAGES_DIR}/${name}.md`));
  for (const r of chosen) for (const field of fields) console.log(`${r.page.name}: ${record(r.page.name, field, r.print, args.note)}`);
}

function drifted() {
  const now = drift();
  if (args.lower) lower();
  if (positionals.length) {
    const found = now[positionals[0]] ?? fail(`There's no stylesheet ${positionals[0]} (web/src/...)`);
    for (const f of found) console.log(`${positionals[0]}:${f.line}: ${f.text}`);
    return;
  }
  const kinds = Object.keys(KINDS);
  const rows = Object.entries(now).filter(([, found]) => found.length).sort((a, b) => b[1].length - a[1].length);
  for (const [file, found] of rows) console.log(`${file}: ${kinds.map((k) => `${found.filter((f) => f.kind === k).length} ${k}`).join(", ")}`);
  console.log(`\nIn all: ${kinds.map((k) => `${rows.flatMap(([, found]) => found).filter((f) => f.kind === k).length} ${KINDS[k]}`).join(", ")}`);
}

function fail(message) {
  throw new Error(message);
}

function list() {
  for (const { page, look, work } of status(loadPages())) {
    console.log(`${page.name}: ${page.title}\n  ${page.routes.join(" ") || "(on every page)"}`);
    console.log(`  look: ${look ?? `checked ${page.looked.date}`}; work: ${work ?? `checked ${page.worked.date}`}`);
  }
}

try {
  ({ values: args, positionals } = parseArgs(OPTIONS));
  const command = positionals.shift();
  if (args.help) console.log(USAGE);
  else if (command === "due") due();
  else if (command === "findings") findings();
  else if (command === "record") recordChecks();
  else if (command === "drift") drifted();
  else if (command === "list") list();
  else fail(USAGE);
} catch (e) {
  console.error(String(e.message || e));
  process.exitCode = 1;
}
