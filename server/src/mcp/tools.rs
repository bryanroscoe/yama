//! The tools (docs/mcp-design.md), one `registry::Tool` each. Each takes the caller and its JSON arguments and returns text for
//! Claude, built only from the caller's own rows (or shared card and precon data). The read tools
//! are here; the write tools only stage a change for the person to review (`changes.rs`).
//!
//! The longer summaries reuse the advisor's context builders (`advisor::context::build`), so a
//! plan or a lab run reads the same to Ask Claude and to an outside client.

use super::args as arg;
use super::registry::{self, Ctx, Kind, Needs, Offer, Tool, run};
use super::{Via, changes};
use crate::advisor::context;
use crate::auth::User;
use crate::cards::{CARD_COLUMNS, Card, SearchCard};
use crate::decks::{Board, DeckCard};
use crate::error::{AppError, AppResult};
use crate::oauth::Surface;
use crate::routes::AppState;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, SqlitePool};
use std::collections::HashMap;
use std::fmt::Write as _;

/// Names one `get_cards` call may ask about.
const MAX_NAMES: usize = 20;

/// A staging tool's handler from one of `changes`' `async fn(st, user, via, args)`.
macro_rules! stage {
    ($f:path) => {
        |c, args| Box::pin($f(c.st, c.user, c.via, args))
    };
}

/// Said by every write tool: what staging means.
macro_rules! staged {
    ($what:literal) => {
        concat!($what, " Stage it only when they asked for it or agreed to it: the change waits in Yama for them to apply or discard, and nothing changes until then.")
    };
}

pub(super) const TOOLS: &[Tool] = &[
    Tool {
        name: "import_mythic_game", aliases: &[], title: "Import one exported Mythic Tools game",
        description: staged!("Preview or stage one missing game from an explicit Mythic Tools export. Never send credentials. Use preview_only=true to inspect identities and duplicates, then confirm any collision with request.choices[id]=import. Apply requires a current preview. Updates and links use the bridge page."),
        schema: || json!({"type":"object","properties":{
            "request":{"type":"object","description":"One exported bridge game request. No credentials."},
            "preview_only":{"type":"boolean"},"op_id":{"type":"string"}
        },"required":["request"],"additionalProperties":false}),
        kind: Kind::Stage, offer: Offer::Everyone, search: false,
        handler: stage!(changes::import_mythic_game), stages: Some(changes::staging::IMPORT_MYTHIC_GAME),
        output: None, untrusted: Some("Exported Mythic Tools game text and player names"), renamed: &[], needs: Needs::Nothing,
    },
    Tool {
        name: "list_datasets",
        aliases: &["datasets"],
        title: "Your evidence datasets",
        description: "List your private imported evidence datasets, active revisions, sources and record counts. Imported aggregates, overlapping windows and ELO points are not independent game records. Use get_dataset to inspect dated evidence.",
        schema: no_args,
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_datasets),
        stages: None,
        output: Some(registry::object),
        untrusted: None,
        renamed: &[],
        needs: Needs::Datasets,
    },
    Tool {
        name: "get_dataset",
        aliases: &["dataset"],
        title: "Read dated dataset evidence",
        description: "Read one private evidence dataset by id. Filter records by kind, entity id or name search; use section=sources for source provenance. Pages are bounded. An exact entity also gets descriptive monthly source-rate averages with a default 180-day exponential half-life; cumulative snapshots, overlapping rolling windows, flagged and undated data are excluded from that average. ELO sequence indices are not dates. This never imports, publishes or changes decks/games.",
        schema: || json!({"type":"object","properties":{
            "id":{"type":"string"},"revision":{"type":"integer","minimum":1},
            "section":{"type":"string","enum":["records","sources"]},
            "kind":{"type":"string","enum":["performance","weekly_activity","commander","commander_history","archetype","source_table"]},
            "entity":{"type":"string","description":"Exact source entity id from a dataset record."},
            "search":{"type":"string","description":"Case-insensitive name search."},
            "offset":{"type":"integer","minimum":0,"maximum":200000},"limit":{"type":"integer","minimum":1,"maximum":50},
            "as_of":{"type":"string","description":"Optional YYYY-MM-DD evaluation date."},
            "half_life_days":{"type":"integer","minimum":1,"maximum":3650},
            "cursor": {"type": "string", "maxLength": 200, "description": "next_cursor from the answer before, with the same other arguments."}},"required":["id"],"additionalProperties":false}),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_dataset),
        stages: None,
        output: Some(registry::paged),
        untrusted: None,
        renamed: &[("search", "query")],
        needs: Needs::Datasets,
    },
    Tool {
        name: "get_research",
        aliases: &["research"],
        title: "Your saved deck research and review choices",
        description: "Read private research and review choices. No id lists reports; id alone gives a compact overview with build power and scenario totals. deck retrieves one full deck audit, optionally narrowed by build; scenario retrieves one exact global shopping/print allocation. full=true returns the complete potentially large document. Research is advice, not installed decks or approved purchases.",
        schema: || obj(&[("id", "string", "Report id; omit to list reports."), ("deck", "string", "Optional deck key within the report."), ("build", "string", "Optional build id, with deck."), ("scenario", "string", "One global acquisition scenario, instead of deck."), ("full", "boolean", "Return the complete document instead of a compact overview; can be large."), ("detail", "string", "summary (default) or full: full is the same as full=true.")], &[]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_research),
        stages: None,
        output: Some(registry::object),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "save_research",
        aliases: &[],
        title: "Save private research for review in Yama",
        description: "Store or refresh a yama-research/1 document (a note): a deck's builds, swaps with reasons and acquisition evidence, private to the caller. It saves directly, replacing the note's earlier revision; their review choices are kept and changed targets flagged. A plan tracking one of the note's builds follows the refreshed note. A document that drops a deck or build a plan tracks is refused unless stop_plans is true. It never changes a deck, the collection, an order or a game. To make a build the deck's plan, use track_build.",
        schema: || json!({"type":"object","properties":{
            "document":{"type":"object","description":"A yama-research/1 report (up to 4 MiB), with id, title, generated_at, decks and exact proposed builds."},
            "stop_plans":{"type":"boolean","description":"Only when they asked to drop the plan: also archive each plan tracking a deck or build this document no longer has, and retire its swaps (default false: such a save is refused and names those plans)."}
        },"required":["document"],"additionalProperties":false}),
        kind: Kind::Write { destroys: true },
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_save_research),
        stages: None,
        output: Some(registry::object),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "review_research",
        aliases: &[],
        title: "Record their research choice or note",
        description: "Save a research preference only when the person states that choice or asks to save the note. Read research first for the exact target, target_hash and review version. This records a preferred build or want/unsure/no, not an installed deck, purchase approval or planner promotion. Use a fresh UUID op_id for each new answer; reuse it unchanged to retry a failed request.",
        schema: || json!({"type":"object","properties":{"id":{"type":"string"},"op_id":{"type":"string"},"target":{"type":"string"},"decision":{"type":["string","null"]},"note":{"type":["string","null"]},"expected_version":{"type":"integer","minimum":0},"target_hash":{"type":"string"}},"required":["id","op_id","target","decision","note","expected_version","target_hash"],"additionalProperties":false}),
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_review_research),
        stages: None,
        output: Some(registry::object),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_overview",
        aliases: &["overview"],
        title: "Your decks and deck plans",
        description: "Start here. This person's Yama account at a glance: how many decks, deck plans and saved notes they have, and the \
                      first few of each, with which note build each plan tracks and its plan key. A deck's configurations (other builds of \
                      it) are listed under that deck, not as decks of their own. The answer stays small on a large account: to list one \
                      kind in full, call again with section decks, plans or notes, limit rows at a time; the answer ends with \
                      next_cursor for the page after.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "section": {"type": "string", "enum": ["decks", "plans", "notes"], "description": "List this kind in full instead of the summary: decks (with ids and each configuration), plans (archived ones included) or notes (every note deck and its builds)."},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 100, "description": "With section: how many rows to list. A row is a deck or one of its configurations, a plan, or a note's deck. Default 40 (15 for notes); at most 100 (40 for notes)."},
                    "cursor": {"type": "string", "maxLength": 200, "description": "With section: next_cursor from the page before, to continue it."},
                },
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_overview),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_deck",
        aliases: &["deck"],
        title: "One deck",
        description: "One of their Yama decks: the current list, the bracket they declared, Commander legality problems \
                      (size, singleton, color identity, banned cards), Game Changers, its market value two ways, real game \
                      results and its swappable spares (kept in its box outside the 100). Give the deck's name (as \
                      `get_overview` lists it) or its id.",
        schema: || obj(&[("deck", "string", "The deck's name or id.")], &["deck"]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_deck),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_plan",
        aliases: &["plan_deck"],
        title: "One deck plan",
        description: "One deck plan: the stock list and the now and after lists as differences, every planned and \
                      proposed swap with its reasons and their review answers, whether each planned swap is installed \
                      (read from their Yama deck's current list when the plan has one), their shopping rules, the newest \
                      paired lab run, and real games. Give the plan key from `get_overview`. A note deck that has no \
                      tracked build yet answers with its builds and how to track one.",
        schema: || obj(&[("key", "string", "The plan key, for example \"riders-of-rohan\".")], &["key"]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_plan_deck),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[("key", "plan")],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_plan_history",
        aliases: &[],
        title: "Where a plan came from",
        description: "Where one of their plans and its changes came from: the request behind it in their words, when, and where the \
                      conversation and work are, as assistants recorded them, with Yama's own record of each version (its source, what \
                      it took in or left out), every answer and archiving. Give card for one change's story. Read it before saying why \
                      a change is in a plan.",
        schema: || {
            json!({"type":"object","properties":{
                "plan":{"type":"string","description":"The plan key or deck name, archived plans included."},
                "card":{"type":"string","maxLength":200,"description":"Optional: a card a change puts in or takes out, for that change's story."}
            },"required":["plan"],"additionalProperties":false})
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_plan_history),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "record_plan_history",
        aliases: &[],
        title: "Record where a plan came from",
        description: "Record where one of their plans or some of its changes came from, or what happened to them: what and why, their \
                      request in their own words, the day, and where the conversation and work are. Record one whenever you make or \
                      change a plan's proposals, so the next assistant can find why a change is there. It saves directly as a private \
                      note on the plan and changes nothing else; replaces deletes the entry it corrects.",
        schema: || {
            json!({"type":"object","properties":{
                "plan":{"type":"string","description":"The plan key or deck name."},
                "on":{"type":"string","maxLength":10,"description":"YYYY-MM-DD: the day it happened (the request, the audit), not today unless it was today."},
                "what":{"type":"string","maxLength":2000,"description":"What happened, in a sentence or two: what was made or changed, and why."},
                "asked":{"type":"string","maxLength":4000,"description":"Optional: what they asked for, quoted in their own words."},
                "conversation":{"type":"string","maxLength":500,"description":"Optional: where the conversation is: a thread's link or title, a session id."},
                "work":{"type":"string","maxLength":500,"description":"Optional: where the work is: a commit, a file, a note."},
                "group":{"type":"string","maxLength":300,"description":"Optional: the plan's proposal group it is about, as get_plan names it."},
                "cards":{"type":"array","maxItems":60,"items":{"type":"string","maxLength":200},"description":"Optional: the changes it is about, by a card each puts in or takes out."},
                "replaces":{"type":"string","maxLength":64,"description":"Optional, with op_id: the id of an earlier entry of this plan that this one corrects; it goes."},
                "op_id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Optional: your own id for this entry, so a retry records it once."}
            },"required":["plan","on","what"],"additionalProperties":false})
        },
        // `replaces` deletes the entry it corrects.
        kind: Kind::Write { destroys: true },
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_record_plan_history),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "make_checklist",
        aliases: &[],
        title: "Make a checklist for sorting or swapping cards",
        description: "Make a checklist Yama shows them for sorting or swapping their physical cards. Each step is one card moving, or a \
                      swap (one card out, one in), with where each card comes from and goes. They tick steps done, skipped or missing \
                      in Yama (page /decks/checklists/<id>); read the marks with get_checklist before staging move_cards. Give each \
                      card's printed name when the printing's name differs (flavor_name), its set, number, finish and frame. checklist \
                      replaces one of theirs (its version goes up): steps keep their marks when their id stays and they move the same cards from and to the same places. It \
                      saves directly and moves nothing.",
        schema: || {
            let text = |max: u32, description: &str| json!({"type": "string", "maxLength": max, "description": description});
            json!({"type":"object","properties":{
                "title": text(200, "What the sheet is for."),
                "intro": text(8000, "Optional: what to know before starting, shown above the steps."),
                "work": text(500, "Optional: where the sheet's source is: a file, a commit."),
                "steps": {"type":"array","minItems":1,"maxItems":2000,"description":"The rows they tick, in order.","items":{"type":"object","properties":{
                    "id": text(64, "Optional: the step's own id, kept when the checklist is replaced (default its place: 1, 2, ...)."),
                    "section": text(200, "Optional: the heading it sits under, such as a deck."),
                    "why": text(1000, "Optional: why, in a sentence."),
                    "cards": {"type":"array","minItems":1,"maxItems":2,"description":"One card moving, or a swap: one card with role out and one with role in.","items":{"type":"object","properties":{
                        "role": {"type":"string","enum":["move","out","in"]},
                        "card": text(300, "The Oracle name."),
                        "printed": text(300, "The name printed on it, when it differs (Scryfall flavor_name or printed_name)."),
                        "set": text(10, "Set code."),
                        "number": text(20, "Collector number."),
                        "finish": {"type":"string","enum":["nonfoil","foil","etched"]},
                        "frame": text(100, "Optional: a frame or treatment worth knowing it by: borderless, showcase, surge foil."),
                        "proxy": {"type":"boolean"},
                        "qty": {"type":"integer","minimum":1,"maximum":100},
                        "from": text(300, "Where it is now: a container path, a deck, a pile."),
                        "to": text(300, "Where it goes.")
                    },"required":["card"],"additionalProperties":false}}
                },"required":["cards"],"additionalProperties":false}},
                "checklist": text(64, "Optional: the id of one of their checklists to replace."),
                "op_id": {"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Optional: your own id for a new checklist, so a retry makes it once."}
            },"required":["title","steps"],"additionalProperties":false})
        },
        // Replacing a checklist replaces its steps.
        kind: Kind::Write { destroys: true },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::checklists::make),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_checklist",
        aliases: &[],
        title: "Their checklists and marks",
        description: "Their checklists for sorting or swapping cards, with how many steps are done, skipped, missing or still to do. Give \
                      checklist (id or title) for its steps: each card with its role, printed name, set, number, finish, proxy, quantity, \
                      from and to, the step's mark, why and their note. Read it before staging move_cards for the steps they did; \
                      status filters by mark.",
        schema: || {
            json!({"type":"object","properties":{
                "checklist":{"type":"string","maxLength":200,"description":"Optional: a checklist's id or exact title; leave out to list theirs."},
                "status":{"type":"array","maxItems":4,"items":{"type":"string","enum":["open","done","skipped","missing"]},"description":"Optional: only steps with these marks."},
                "limit":{"type":"integer","minimum":1,"maximum":500,"description":"Steps (or checklists) per page."},
                "cursor":{"type":"string","maxLength":200,"description":"next_cursor from the answer before, with the same other arguments."}
            },"additionalProperties":false})
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::checklists::get),
        stages: None,
        output: None,
        untrusted: Some("the checklist's author and the person's own notes on it"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "mark_checklist",
        aliases: &[],
        title: "Mark checklist steps for them",
        description: "Mark steps of one of their checklists done, skipped, missing or open, when they tell you the physical work is \
                      finished (or a card can't be found): give steps by id (get_checklist), or all_open to mark every step still \
                      open, which closes out the sheet. A note replaces each step's note; leave it out to keep theirs. Yama shows the \
                      marks as an assistant's and they can change any of them; a mark keeps through a make_checklist replace as theirs \
                      do. It saves directly and moves no card: stage move_cards only when they ask. Returns the new counts.",
        schema: || {
            json!({"type":"object","properties":{
                "checklist":{"type":"string","maxLength":200,"description":"The checklist's id (or exact title)."},
                "mark":{"type":"string","enum":["done","skipped","missing","open"],"description":"The mark to set; open takes a mark back."},
                "steps":{"type":"array","minItems":1,"maxItems":500,"items":{"type":"string","maxLength":64},"description":"The step ids to mark, as get_checklist gives them."},
                "all_open":{"type":"boolean","description":"Instead of steps: mark every step still open."},
                "note":{"type":"string","maxLength":500,"description":"Optional: a short note for each step marked (\"\" clears it)."}
            },"required":["checklist","mark"],"additionalProperties":false})
        },
        // It overwrites their marks and notes.
        kind: Kind::Write { destroys: true },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::checklists::mark),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_print_projects",
        aliases: &[],
        title: "Their proxy print projects",
        description: "Their proxy print projects (sheets printed at home): status (in progress or done), cards, source deck, times \
                      printed. Give project (id or name) for each picture's maker and resolution (1200 dpi best), holo stamps, faces \
                      without a picture, settings and its print log with their notes. deck or status filters the list.",
        schema: || {
            json!({"type":"object","properties":{
                "project":{"type":"string","maxLength":200,"description":"Optional: a project's id or name, for the whole of it."},
                "deck":{"type":"string","maxLength":200,"description":"Optional: only projects made from this deck of theirs (name or id)."},
                "status":{"type":"string","enum":["in_progress","done"],"description":"Optional: only projects with this status."}
            },"additionalProperties":false})
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::get),
        stages: None,
        output: None,
        untrusted: Some("project names, card names and print log notes they typed, and MPC Autofill makers' names"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "make_print_project",
        aliases: &[],
        title: "Make a proxy print project",
        description: "Make a proxy print project from one of their decks (commanders and main deck) or a list: each face gets MPC \
                      Autofill's sharpest image of the card as printed (else Scryfall's), with their default print profile. It sends \
                      MPC Autofill card names only, saves privately (in progress unless given) and changes no deck. They check it and \
                      print it at /print/<id>. Make one only when they ask for proxies.",
        schema: || {
            json!({"type":"object","properties":{
                "deck":{"type":"string","maxLength":200,"description":"One of their decks, by name or id. Give this or cards."},
                "cards":{"type":"array","minItems":1,"maxItems":1000,"description":"Instead of deck: the cards to print.","items":{"type":"object","properties":{
                    "card":{"type":"string","maxLength":150,"description":"The card's name."},
                    "qty":{"type":"integer","minimum":1,"maximum":100},
                    "set":{"type":"string","maxLength":10,"description":"Optional: a printing's set code, for its Scryfall picture."},
                    "number":{"type":"string","maxLength":20,"description":"Optional: its collector number."}
                },"required":["card"],"additionalProperties":false}},
                "name":{"type":"string","maxLength":200,"description":"Optional: the project's name (default the deck's name and \"proxies\")."},
                "status":{"type":"string","enum":["in_progress","done"],"description":"Optional: in_progress (default) or done."},
                "op_id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Optional: your own id for it, so a retry makes it once."}
            },"additionalProperties":false})
        },
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::make),
        stages: None,
        output: None,
        untrusted: Some("MPC Autofill makers' names and file names"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "update_print_project",
        aliases: &[],
        title: "Mark a proxy print project, or note how a print and its cut went",
        description: "Mark one of their proxy print projects in progress or done (when they say it's printed and cut), rename it, or have it print with \
                      another print profile. On one of its prints, note a cut they tried (the machine's settings and whether it went through, even when it \
                      didn't) and their note or verdict.",
        schema: || {
            json!({"type":"object","properties":{
                "project":{"type":"string","maxLength":200,"description":"The project's id or name."},
                "status":{"type":"string","enum":["in_progress","done"]},
                "name":{"type":"string","maxLength":200,"description":"Optional: a new name."},
                "profile":{"type":"string","maxLength":200,"description":"Optional: print it with this print profile (id or name), as Use does in its Layout: the profile's page, layout and numbers replace its own. Its cards, pictures and order stay. They download the PDF and cut file again."},
                "use_current_numbers":{"type":"boolean","description":"Optional: true to print with its profile's printer, paper and cutter numbers as they are, now and after each change, not its own copy."},
                "print":{"type":"string","maxLength":64,"description":"Optional: which print the cut or note is on, by its print log entry id (get_print_projects lists them). Default: the project's newest print."},
                "cut":{"type":"object","description":"Optional: a cut tried on that print, as Silhouette Studio's Send panel had it.","properties":{
                    "result":{"type":"string","enum":["through","partly","not_through"],"description":"Whether it cut through: every card, only in places, or not at all."},
                    "material":{"type":"string","maxLength":32,"description":"Optional: Studio's material setting."},
                    "blade":{"type":"integer","minimum":1,"maximum":10,"description":"Optional: blade depth."},
                    "force":{"type":"integer","minimum":1,"maximum":50},
                    "speed":{"type":"integer","minimum":1,"maximum":30},
                    "passes":{"type":"integer","minimum":1,"maximum":10},
                    "note":{"type":"string","maxLength":300,"description":"Optional: what they saw (where it missed, whether the print was dry)."}
                },"required":["result"],"additionalProperties":false},
                "print_note":{"type":"string","maxLength":1000,"description":"Optional: their note on that print, in place of the one it has."},
                "print_outcome":{"type":"string","enum":["good","reprint"],"description":"Optional: that print came out well, or needs a reprint."},
                "op_id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Optional: your own id for the cut, so a retry notes it once."}
            },"required":["project"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::update),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "add_to_print_project",
        aliases: &[],
        title: "Add cards to a proxy print project",
        description: "Add cards to the end of one of their proxy print projects in progress, leaving its cards, pictures, card \
                      back, order and settings as they are; new faces get pictures as make_print_project picks them. Give the \
                      version get_print_projects shows (it also shows the sheet's free slots). A project already printed takes cards \
                      only after its full printed sheets (printed_sheets).",
        schema: || {
            json!({"type":"object","properties":{
                "project":{"type":"string","maxLength":200,"description":"The project's id or name."},
                "version":{"type":"integer","minimum":1,"description":"The project's version as read (get_print_projects)."},
                "cards":{"type":"array","minItems":1,"maxItems":1000,"description":"The cards to add, in order.","items":{"type":"object","properties":{
                    "card":{"type":"string","maxLength":150,"description":"The card's name."},
                    "qty":{"type":"integer","minimum":1,"maximum":100},
                    "set":{"type":"string","maxLength":10,"description":"Optional: a printing's set code, for its Scryfall picture."},
                    "number":{"type":"string","maxLength":20,"description":"Optional: its collector number."}
                },"required":["card"],"additionalProperties":false}},
                "printed_sheets":{"type":"integer","minimum":1,"description":"Only for a project already printed: the last sheet printed (at least its print log's). Allowed only in print order Added and when every sheet up to it is full, so the printed sheets stay as they are."},
                "op_id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Your own id for this addition, so a retry adds the cards once."}
            },"required":["project","version","cards","op_id"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::append),
        stages: None,
        output: None,
        untrusted: Some("project names and card names they typed, and MPC Autofill makers' names and file names"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "remove_from_print_project",
        aliases: &[],
        title: "Take cards out of a proxy print project, or change their copies",
        description: "Take card lines out of one of their proxy print projects in progress, or change a line's copies, by card name or \
                      line id; the rest stays as it is. Give the version get_print_projects shows. A printed project changes only after \
                      its printed sheets (printed_sheets).",
        schema: || {
            json!({"type":"object","properties":{
                "project":{"type":"string","maxLength":200,"description":"The project's id or name."},
                "version":{"type":"integer","minimum":1,"description":"The project's version as read (get_print_projects)."},
                "cards":{"type":"array","minItems":1,"maxItems":1000,"description":"The lines to change, each once.","items":{"type":"object","properties":{
                    "card":{"type":"string","maxLength":150,"description":"The line's card name (or front-face name) or line id."},
                    "keep":{"type":"integer","minimum":0,"maximum":100,"description":"Copies the line prints after: 0 (default) takes the line out; another number sets its copies, with the same pictures."}
                },"required":["card"],"additionalProperties":false}},
                "printed_sheets":{"type":"integer","minimum":1,"description":"Only for a project already printed: the last sheet printed (at least its print log's). Allowed only in print order Added, and only for changes that leave every card on those sheets where it is."},
                "op_id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Your own id for this change, so a retry makes it once."}
            },"required":["project","version","cards","op_id"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: true },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::remove),
        stages: None,
        output: None,
        untrusted: Some("project names and card names they typed, and MPC Autofill makers' names and file names"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "set_print_project_art",
        aliases: &[],
        title: "Pick card artwork in a proxy print project",
        description: "Pick or replace card artwork on one or more faces of an in-progress proxy print project, or its card back, leaving \
                      untouched cards, order, settings and line ids as they are. Give either an MPC Autofill Google Drive id or a Scryfall \
                      set and collector number per face, and card_back as an MPC Autofill id or one of Yama's backs, with the version from \
                      get_print_projects. A card's copies can have different pictures (copies).",
        schema: || {
            json!({"type":"object","properties":{
                "project":{"type":"string","maxLength":200,"description":"The project's id or name."},
                "version":{"type":"integer","minimum":1,"description":"The project's version as read (get_print_projects)."},
                "picks":{"type":"array","minItems":1,"maxItems":1000,"description":"Artwork picks to apply. Each sets one face using either mpc_id or set+number.","items":{"type":"object","properties":{
                    "card":{"type":"string","maxLength":150,"description":"Card name (or front-face name) or line id in the project."},
                    "face":{"type":"string","enum":["front","back"],"description":"Which face to update (default front)."},
                    "mpc_id":{"type":"string","maxLength":80,"description":"MPC Autofill Google Drive image id. Give this or set+number."},
                    "set":{"type":"string","maxLength":10,"description":"Scryfall printing set code (with number)."},
                    "number":{"type":"string","maxLength":20,"description":"Scryfall printing collector number (with set)."},
                    "copies":{"type":"integer","minimum":1,"maximum":100,"description":"Optional, fronts only: give the picture to this many of the line's copies, on a line of their own, and leave the rest as they are. Several picks can share out one line."}
                },"required":["card"],"additionalProperties":false}},
                "card_back":{"type":"string","maxLength":80,"description":"Optional: the back every card without its own back prints with: an MPC Autofill card back's Google Drive id, \"magic\" (Scryfall's picture of Magic's back), \"magic-scan\" (Yama's 1200 dpi scan of it), one of Yama's backs (proxy-back, proxy-back-bleed, magic-back-bleed, mana-compass-bleed, arcane-filigree-tile, celestial-weave-tile, dark-leather-tile), or \"none\" for fronts only. Give picks, card_back or both."}
            },"required":["project","version"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::set_art),
        stages: None,
        output: None,
        untrusted: Some("project names and card names they typed, and MPC Autofill makers' names and file names"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "record_print_batch",
        aliases: &[],
        title: "Record a finished proxy batch in the collection",
        description: staged!(
            "Record finished sets of one of their proxy print projects (marked done) in their collection as proxies: each card \
             once per set, a double-faced card once, under the printing it pictures, else Yama's reference printing; cards Yama \
             knows no card for are left out. dry_run only shows it. Only when they say a batch is finished; with one already \
             recorded, give another=true."
        ),
        schema: || {
            json!({"type":"object","properties":{
                "project":{"type":"string","maxLength":200,"description":"The project's id or name."},
                "sets":{"type":"integer","minimum":1,"maximum":100,"description":"Whole sets finished in this batch (default 1)."},
                "container":{"type":"string","description":"Optional: their box, binder or section for the proxies, by name or path, or \"Loose\" (the default) for none."},
                "version":{"type":"integer","minimum":1,"description":"Optional: the project's version as read; a project changed since is refused."},
                "another":{"type":"boolean","description":"true when the project already has a batch recorded and they finished another."},
                "already_recorded":{"type":"array","maxItems":1000,"description":"Optional: copies of this batch they already entered by hand, so they aren't added again; each must be there as proxies of that card in the destination. Covering every copy records the batch with nothing added (a project reconciled by hand, marked received).","items":{"type":"object","properties":{
                    "card":{"type":"string","maxLength":150,"description":"The card's name as the project names it."},
                    "qty":{"type":"integer","minimum":1}
                },"required":["card","qty"],"additionalProperties":false}},
                "dry_run":{"type":"boolean","description":"true: only show what it would add."}
            },"required":["project"],"additionalProperties":false})
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::record_print_batch),
        stages: Some(changes::staging::RECORD_PRINT_BATCH),
        output: None,
        untrusted: Some("project names and card names they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_print_profiles",
        aliases: &[],
        title: "Their print profiles and calibration logs",
        description: "Their print profiles: page, how the sheet is turned over, the back alignment and the calibration log with its \
                      average. Give profile for every sheet in its log, or guide true for how to measure a sheet from photos and which way each number goes.",
        schema: || {
            json!({"type":"object","properties":{
                "guide":{"type":"boolean","description":"true: only the guide to reading sheets and setting back alignment and Cut offset. Read it before changing either."},
                "profile":{"type":"string","maxLength":200,"description":"Optional: a profile's id or name, for its whole calibration log."}
            },"additionalProperties":false})
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::profiles),
        stages: None,
        output: None,
        untrusted: Some("profile names, printer and paper names, notes and calibration notes they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "save_print_profile",
        aliases: &[],
        title: "Create, update or delete a print profile",
        description: "Create a new print profile (optionally cloning settings and printer from copy_from) or update an existing one's \
                      name, printer, paper, notes, default flag, back alignment, cutter mat/offset, flip, orientation, double-faced cards or colour, or delete one. \
                      Can also leave a sheet out of its logs' averages. Saves directly.",
        schema: || {
            json!({"type":"object","properties":{
                "profile":{"type":"string","maxLength":200,"description":"Existing profile's id or name to update. Omit to create a new profile."},
                "copy_from":{"type":"string","maxLength":200,"description":"When creating: clone settings and printer from this existing profile (id or name)."},
                "name":{"type":"string","maxLength":80,"description":"Profile name (required when creating)."},
                "printer":{"type":"string","maxLength":120,"description":"Printer name (e.g. ET-8550)."},
                "paper":{"type":"string","maxLength":120,"description":"Paper stock name. Its back alignment is that printer and paper's; another paper starts uncalibrated. A new profile is laid out for the paper's saved size."},
                "cutter":{"type":"string","maxLength":120,"description":"Their cutter's name (get_print_gear); \"\" for none."},
                "notes":{"type":"string","maxLength":2000,"description":"Notes (driver settings, paper type, tray)."},
                "default":{"type":"boolean","description":"Make this their default print profile (false clears default on it)."},
                "back":{"type":"object","description":"Back alignment fields to set.","properties":{
                    "backRotate":{"type":"number","minimum":-3,"maximum":3,"description":"Degrees clockwise as the back reads."},
                    "backOffsetX":{"type":"number","minimum":-50,"maximum":50,"description":"mm, plus is right."},
                    "backOffsetY":{"type":"number","minimum":-50,"maximum":50,"description":"mm, plus is down."}
                },"additionalProperties":false},
                "cut_mat":{"type":"string","enum":["sticky","electrostatic"],"description":"Silhouette 12×12 cutting mat (sticky is Standard)."},
                "cut_shift":{"type":"object","description":"Silhouette cut shift to set, mm.","properties":{
                    "cutShiftX":{"type":"number","minimum":-3,"maximum":3},
                    "cutShiftY":{"type":"number","minimum":-3,"maximum":3}
                },"additionalProperties":false},
                "flip":{"type":"string","enum":["long","short","hand","hand-same"],"description":"How backs turn over; by hand, the other or same end first."},
                "landscape":{"type":"boolean","description":"Landscape page orientation."},
                "double_faced":{"type":"string","enum":["pair","behind","both","beside"],"description":"What a double-faced card prints as: two two-sided cards, for the deck and the deck box (pair, the usual), one two-sided card (behind), a front with the regular back plus a two-sided one (both), or each face on its own card (beside)."},
                "colour":{"type":"object","description":"Picture colour, such as the pick from their colour test sheet on foil. 0 (gamma 1) is no change.","properties":{
                    "brightness":{"type":"integer","minimum":-40,"maximum":40},
                    "contrast":{"type":"integer","minimum":-40,"maximum":40},
                    "saturation":{"type":"integer","minimum":-60,"maximum":60},
                    "gamma":{"type":"number","minimum":0.5,"maximum":2,"description":"Above 1 lifts dark parts."}
                },"additionalProperties":false},
                "delete":{"type":"boolean","description":"true, with profile (its id) alone: delete it, only when they ask. What is saved for its printer, paper and cutter stays."},
                "sheet":{"type":"object","description":"With profile alone: change one sheet in its logs (get_print_profiles gives their ids). The numbers in use stay as they are.","properties":{
                    "log":{"type":"string","enum":["backs","cut"],"description":"Calibration log or cut log."},
                    "id":{"type":"string","maxLength":64},
                    "change":{"type":"string","enum":["leave_out","count","remove"],"description":"Leave it out of the average, count it again, or remove it (only when they ask)."}
                },"required":["log","id","change"],"additionalProperties":false},
                "op_id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Optional (create only): your own id, so a retry creates it once."}
            },"additionalProperties":false})
        },
        kind: Kind::Write { destroys: true },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::save_profile),
        stages: None,
        output: None,
        untrusted: Some("profile, printer and paper names and notes they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "record_print_calibration",
        aliases: &[],
        title: "Add a calibration sheet to a print profile",
        description: "Add a calibration sheet they read, or a sheet of cut cards, to a print profile's log (default: their default profile); optionally set \
                      its back alignment to the log's average. Give cut_backs to have a cut sheet worked out. First read get_print_profiles with guide true. Saves directly.",
        schema: || {
            let fit = |what: &str| json!({"type":"object","description":what,"properties":{
                "backRotate":{"type":"number","description":"Degrees clockwise as the back reads."},
                "backOffsetX":{"type":"number","description":"mm, plus is right."},
                "backOffsetY":{"type":"number","description":"mm, plus is down."}
            },"required":["backRotate","backOffsetX","backOffsetY"],"additionalProperties":false});
            let mut printed = fit("The back settings the sheet was printed with (all 0 for a raw sheet).");
            printed["properties"]["corrected"] = json!({"type":"boolean","description":"Printed with the corrections on (default true)."});
            json!({"type":"object","properties":{
                "profile":{"type":"string","maxLength":200,"description":"Optional: the profile's id or name. Default: their default profile."},
                "printer":{"type":"string","maxLength":120,"description":"Optional: the printer it was printed on. Refused if the profile has another."},
                "sheet":{"type":"object","properties":{
                    "date":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"The day it was read."},
                    "printed_with":printed,
                    "cut_backs":{"type":"object","description":"A cut sheet, instead of says and spread: by the card number printed on the calibration sheet's backs (across, then down, as the back page reads), where the card's cut sits from what is printed on its back, mm, averaged over opposite edges. Two cards well apart at least.","additionalProperties":{"type":"object","properties":{
                        "right":{"type":"number","minimum":-10,"maximum":10,"description":"mm, plus: the cut is right of the print."},
                        "down":{"type":"number","minimum":-10,"maximum":10,"description":"mm, plus: the cut is below the print, so the print is high on the card."}
                    },"required":["right","down"],"additionalProperties":false}},
                    "cut_fronts":{"type":"object","description":"With cut_backs: the same for the fronts, averaged over the sheet, so the cutter's own miss isn't put on the backs. Default 0.","properties":{"right":{"type":"number","minimum":-10,"maximum":10},"down":{"type":"number","minimum":-10,"maximum":10}},"required":["right","down"],"additionalProperties":false},
                    "upside_down":{"type":"boolean","description":"With cut_backs: true when read with the cards' pictures upright and the PDF's back page prints them upside down. The cards keep the back page's numbers (held so, the last is at the top left). The calibration sheet's backs read upright: false."},
                    "says":fit("The back settings this sheet says are right, unrounded. Needed without cut_backs."),
                    "spread":{"type":"number","minimum":0,"description":"How far its readings miss one whole-page move (RMS, mm). Needed without cut_backs."},
                    "readings":{"type":"object","description":"Optional: Yama scale readings only, mm (plus is R or D), by <card>-<edge> as Yama's sheet numbers them.","additionalProperties":{"type":"number"}},
                    "fed":{"type":"object","description":"How it was turned over; only sheets fed as the profile feeds are averaged.","properties":{
                        "flip":{"type":"string","enum":["long","short","hand","hand-same"]},
                        "landscape":{"type":"boolean"}
                    },"required":["flip","landscape"],"additionalProperties":false},
                    "paper":{"type":"string","maxLength":120},
                    "note":{"type":"string","maxLength":500},
                    "skip":{"type":"boolean","description":"Optional: leave it out of the average (misfed or misread)."}
                },"required":["date","printed_with"],"additionalProperties":false},
                "use_average":{"type":"boolean","description":"Optional: then set the back alignment to the log's average. Refused when its sheets are too far apart to average."},
                "set_back":fit("Optional: instead, the back alignment to set."),
                "op_id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Optional: your own id for the sheet, so a retry adds it once."}
            },"required":["sheet"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::record_calibration),
        stages: None,
        output: None,
        untrusted: Some("profile, printer and paper names and calibration notes they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "record_cut_check",
        aliases: &[],
        title: "Add a cut test sheet to a print profile",
        description: "Add a cut test sheet they cut and read (where the cut crossed each card's scales) to a print profile's cut log \
                      (default: their default profile); optionally set its Cut offset to the log's average. First read get_print_profiles with guide true. Saves directly.",
        schema: || {
            let shift = |what: &str| json!({"type":"object","description":what,"properties":{
                "cutShiftX":{"type":"number","minimum":-3,"maximum":3,"description":"mm, plus is the cut landed right."},
                "cutShiftY":{"type":"number","minimum":-3,"maximum":3,"description":"mm, plus is the cut landed down."}
            },"required":["cutShiftX","cutShiftY"],"additionalProperties":false});
            json!({"type":"object","properties":{
                "profile":{"type":"string","maxLength":200,"description":"Optional: the profile's id or name. Default: their default profile."},
                "cutter":{"type":"string","maxLength":120,"description":"Optional: the cutter it was cut on. Refused if the profile has another."},
                "sheet":{"type":"object","properties":{
                    "date":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"The day it was cut."},
                    "time":{"type":"string","pattern":"^\\d{2}:\\d{2}$","description":"Optional: when, 24 hour."},
                    "readings":{"type":"object","description":"Where the cut crossed each scale, mm (plus is R or D), by <card>-<edge> as the sheet numbers its cards, like 1-left. Sides read R/L, top and bottom D/U; at least one of each.","additionalProperties":{"type":"number","minimum":-2.75,"maximum":2.75}},
                    "mat":{"type":"string","enum":["sticky","electrostatic"],"description":"Optional: the mat it was cut on. Default: the profile's."},
                    "cut_with":shift("Optional: the Cut offset its cut file had. Default: the profile's."),
                    "spread":{"type":"number","minimum":0,"description":"Optional: how far its readings miss the fit (RMS, mm)."},
                    "turn":{"type":"number","minimum":-2,"maximum":2,"description":"Optional: the cut's turn against the print, degrees clockwise."},
                    "stretch_x":{"type":"number","minimum":-3,"maximum":3,"description":"Optional: mm per 100 mm the cut is longer across."},
                    "stretch_y":{"type":"number","minimum":-3,"maximum":3,"description":"Optional: mm per 100 mm the cut is longer down."},
                    "gauges":{"type":"object","description":"Optional: its lettered paper gauges read before cutting, mm from the paper's edge, like {\"A\": 4.2}.","additionalProperties":{"type":"number","minimum":0,"maximum":20}},
                    "paper":{"type":"string","maxLength":120},
                    "note":{"type":"string","maxLength":500},
                    "skip":{"type":"boolean","description":"Optional: leave it out of the average (moved on the mat or misread)."}
                },"required":["date","readings"],"additionalProperties":false},
                "use_average":{"type":"boolean","description":"Optional: then set the Cut offset to the average of sheets cut on the profile's mat."},
                "set_cut_shift":shift("Optional: instead, the Cut offset to set (±3 mm)."),
                "op_id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Optional: your own id for the sheet, so a retry adds it once."}
            },"required":["sheet"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::record_cut),
        stages: None,
        output: None,
        untrusted: Some("profile, printer and paper names and cut notes they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_print_gear",
        aliases: &[],
        title: "Their printers, papers and cutters",
        description: "Their printers, papers and cutters: the Cut offset per mat, back alignment and colour per printer and paper, what to \
                      choose in the print dialog, notes, and any number they still have to choose between.",
        schema: || json!({"type":"object","properties":{},"additionalProperties":false}),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print_gear::gear),
        stages: None,
        output: None,
        untrusted: Some("printer, paper, cutter, preset and profile names and notes they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "save_print_gear",
        aliases: &[],
        title: "Save a printer, paper or cutter",
        description: "Add a printer, paper or cutter, or change one (gear): name, notes, a paper's page. Can merge two that are the same \
                      thing, or delete one no profile uses. Saves directly.",
        schema: || {
            json!({"type":"object","properties":{
                "kind":{"type":"string","enum":["printer","paper","cutter"]},
                "gear":{"type":"string","maxLength":120,"description":"Id or name of the one to change, merge or delete. Omit to add one (a name they already have is changed, not doubled)."},
                "name":{"type":"string","maxLength":120,"description":"Its name, or its new one."},
                "notes":{"type":"string","maxLength":2000,"description":"Their notes; \"\" clears them."},
                "page":{"type":"string","enum":["letter","legal","tabloid","superb","a4","a3","archb","custom"],"description":"Papers only: its size."},
                "page_w":{"type":"number","minimum":50,"maximum":1500,"description":"mm, with page custom."},
                "page_h":{"type":"number","minimum":50,"maximum":1500,"description":"mm, with page custom."},
                "merge_into":{"type":"string","maxLength":120,"description":"Id or name of the one to keep: it takes gear's sheets, presets and the numbers it lacks. Only when they say both are the same."},
                "delete":{"type":"boolean","description":"true: delete it with its numbers and sheets, only when they ask."}
            },"required":["kind"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: true },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print_gear::save_gear),
        stages: None,
        output: None,
        untrusted: Some("printer, paper, cutter and profile names they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "save_print_numbers",
        aliases: &[],
        title: "Set a cutter's, printer's or paper's numbers",
        description: "Set a cutter's Cut offset for a mat, a printer and paper's back alignment or colour, or a paper's cutter settings. Every \
                      profile with that gear uses them; everyone true also settles which of several numbers is right. Saves directly.",
        schema: || {
            json!({"type":"object","properties":{
                "what":{"type":"string","enum":["cut_offset","backs","colour","cut_settings"],"description":"cut_offset needs cutter and mat; backs printer, paper and flip; colour printer and paper; cut_settings paper and cutter."},
                "printer":{"type":"string","maxLength":120,"description":"Id or name."},
                "paper":{"type":"string","maxLength":120,"description":"Id or name."},
                "cutter":{"type":"string","maxLength":120,"description":"Id or name."},
                "mat":{"type":"string","enum":["sticky","electrostatic"]},
                "flip":{"type":"string","enum":["long","short","hand","hand-same"],"description":"How the sheet is turned for its backs."},
                "landscape":{"type":"boolean","description":"With flip: a landscape page (default false)."},
                "value":{"type":"object","description":"The ones to change. One left out stays as it is, or is 0 or none when none are set yet.","properties":{
                    "cutShiftX":{"type":"number","minimum":-3,"maximum":3,"description":"mm, plus is the cut landed right."},
                    "cutShiftY":{"type":"number","minimum":-3,"maximum":3,"description":"mm, plus is the cut landed down."},
                    "backRotate":{"type":"number","minimum":-3,"maximum":3,"description":"Degrees clockwise as the back reads."},
                    "backOffsetX":{"type":"number","minimum":-50,"maximum":50,"description":"mm, plus is right."},
                    "backOffsetY":{"type":"number","minimum":-50,"maximum":50,"description":"mm, plus is down."},
                    "brightness":{"type":"integer","minimum":-40,"maximum":40},
                    "contrast":{"type":"integer","minimum":-40,"maximum":40},
                    "saturation":{"type":"integer","minimum":-60,"maximum":60},
                    "gamma":{"type":"number","minimum":0.5,"maximum":2},
                    "cutMaterial":{"type":"string","maxLength":32},
                    "cutDepth":{"type":"integer","minimum":1,"maximum":10},
                    "cutForce":{"type":"integer","minimum":1,"maximum":50},
                    "cutSpeed":{"type":"integer","minimum":1,"maximum":30},
                    "cutPasses":{"type":"integer","minimum":1,"maximum":10}
                },"additionalProperties":false},
                "clear":{"type":"boolean","description":"true instead of value: not set."},
                "everyone":{"type":"boolean","description":"true: profiles keeping their own number use this one too. Only when they say it's right."},
                "profile":{"type":"string","maxLength":200,"description":"With own, instead of the rest: a profile's id or name."},
                "own":{"type":"string","enum":["keep","follow"],"description":"The profile keeps its own number, or follows its gear's."}
            },"required":["what"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print_gear::save_numbers),
        stages: None,
        output: None,
        untrusted: Some("printer, paper, cutter and profile names they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "save_printer_preset",
        aliases: &[],
        title: "Save what to choose in the print dialog",
        description: "Keep what to choose in the computer's print dialog for a printer and paper, as they say it; several are fine, one is \
                      the one to use. Yama shows it when they print and changes nothing on the computer. Saves directly.",
        schema: || {
            let words = |what: &str| json!({"type":"string","maxLength":160,"description":what});
            json!({"type":"object","properties":{
                "printer":{"type":"string","maxLength":120,"description":"Id or name."},
                "paper":{"type":"string","maxLength":120,"description":"Id or name."},
                "preset":{"type":"string","maxLength":120,"description":"Id or name of the one to change or delete. Omit to add one."},
                "name":words("The preset's name in the print dialog."),
                "computer":words("Which computer it is on."),
                "media":words("Media type."),
                "icc":words("ICC colour profile."),
                "quality":words("Print quality."),
                "feed":words("Paper feed, like rear slot."),
                "thick":{"type":"boolean","description":"Thick paper on or off."},
                "drying":words("Drying time."),
                "colour_management":words("Who manages colour, like ColorSync."),
                "scale":words("Scale, like 100%."),
                "notes":{"type":"string","maxLength":2000},
                "chosen":{"type":"boolean","description":"true: the one to use. The first is unless you say false."},
                "delete":{"type":"boolean"}
            },"required":["printer","paper"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: true },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print_gear::save_preset),
        stages: None,
        output: None,
        untrusted: Some("printer, paper and preset names and notes they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "record_studio_calibration",
        aliases: &[],
        title: "Note that the cutter was calibrated in Studio",
        description: "Record that they changed their cutter's own Print & Cut calibration in Silhouette Studio: cuts from before it leave the \
                      average and a new cut test is due. Its Cut offset stays. Saves directly.",
        schema: || {
            json!({"type":"object","properties":{
                "cutter":{"type":"string","maxLength":120,"description":"Id or name. Default: their only one."},
                "date":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"The day they changed it."},
                "time":{"type":"string","pattern":"^\\d{2}:\\d{2}$","description":"Optional: when, 24 hour."},
                "note":{"type":"string","maxLength":500},
                "cut_after":{"type":"array","maxItems":100,"items":{"type":"string","maxLength":64},"description":"Ids of that day's sheets already logged that were cut after it (get_print_gear lists them); that day's others count as before."},
                "remove":{"type":"string","maxLength":64,"description":"Instead: the id of one recorded by mistake."}
            },"additionalProperties":false})
        },
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print_gear::record_studio),
        stages: None,
        output: None,
        untrusted: Some("the cutter's name they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "list_custom_cards",
        aliases: &[],
        title: "Their custom proxy cards",
        description: "List saved custom proxy card designs (title, reskin name, frame, group), newest first, 50 at a time (next_cursor continues). Filter by group or query.",
        schema: || {
            json!({"type":"object","properties":{
                "group":{"type":"string","maxLength":80,"description":"Optional: filter to a group or deck tag."},
                "query":{"type":"string","maxLength":150,"description":"Optional: filter by title, real card name, or group."},
                "limit":{"type":"integer","minimum":1,"maximum":100,"description":"Cards to list (default 50)."},
                "cursor":{"type":"string","maxLength":200,"description":"next_cursor from the previous page, with the same filters."}
            },"additionalProperties":false})
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::list_custom),
        stages: None,
        output: None,
        untrusted: Some("custom card names, rules text, flavor text and group names they typed"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "save_custom_card",
        aliases: &[],
        title: "Save a custom proxy card design",
        description: "Create or update a private custom proxy card recipe (/print/custom). Give base_card to prefill cost, type, rules and nickname bar from a Magic card. Saves privately without changing decks; custom art uploads stay in the browser.",
        schema: || {
            json!({"type":"object","properties":{
                "id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Optional: existing custom card id to update."},
                "op_id":{"type":"string","minLength":8,"maxLength":64,"pattern":"^[A-Za-z0-9_-]+$","description":"Optional: idempotency key so a retry returns the saved receipt without overwriting later edits."},
                "base_card":{"type":"string","maxLength":150,"description":"Optional: real Magic card name from Yama's catalog to prefill rules, cost, type and nickname."},
                "name":{"type":"string","maxLength":150,"description":"Custom printed title of the card."},
                "real_name":{"type":"string","maxLength":150,"description":"Optional: official Magic card name shown in the nickname bar beneath the title."},
                "mana_cost":{"type":"string","maxLength":80,"description":"Mana cost in brace notation, e.g. {3}{R}{W}{B}."},
                "type_line":{"type":"string","maxLength":160,"description":"Card type line, e.g. Legendary Artifact — Equipment."},
                "rules_text":{"type":"string","maxLength":2000,"description":"Rules text with {W}/{2}/{T} symbols and newlines."},
                "flavor_text":{"type":"string","maxLength":600,"description":"Optional italic flavor text."},
                "power":{"type":"string","maxLength":12},
                "toughness":{"type":"string","maxLength":12},
                "loyalty":{"type":"string","maxLength":12},
                "frame":{"type":"string","enum":["borderless","showcase","modern","extended","fullart-land"]},
                "color":{"type":"string","enum":["auto","W","U","B","R","G","gold","artifact","land","colorless"]},
                "rarity":{"type":"string","enum":["none","common","uncommon","rare","mythic","special"]},
                "font_style":{"type":"string","enum":["classic","gothic","clean"]},
                "legendary":{"type":"boolean"},
                "group":{"type":"string","maxLength":80,"description":"Optional: deck or theme group, e.g. Berserk."},
                "set_code":{"type":"string","maxLength":16},
                "collector_number":{"type":"string","maxLength":24},
                "artist":{"type":"string","maxLength":100},
                "footer_note":{"type":"string","maxLength":80}
            },"additionalProperties":false})
        },
        kind: Kind::Write { destroys: false },
        offer: Offer::Everyone,
        search: false,
        handler: run!(super::print::save_custom),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_shopping_trip",
        aliases: &["shopping_trip"],
        title: "Which stores to visit",
        description: "Plan a trip to their stores for the cards they want to buy: the fewest stores covering the most cards under their buy rule and store preferences. Needed cards are the buys in their approved plans with no order yet; their wishlist only comes along from stores already on the trip. Gives each store's cards, total and cart or search links, what to print instead and why, and the wishlist by price tier. Listings are dated quotes, not purchases; a missing price is unknown, never $0. For a build that isn't approved, read yama://shopping/workflow first.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "today": {"type": "string", "description": "Optional YYYY-MM-DD the trip is for; picks the rule set. Default: today (UTC)."},
                    "stores": {"type": "array", "items": {"type": "string"}, "description": "Optional store keys they're going to this time (see get_shopping_settings); the rest are left off. Default: every store they'll go to."},
                },
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_shopping_trip),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[("today", "as_of")],
        needs: Needs::Stores,
    },
    Tool {
        name: "get_shopping_settings",
        aliases: &["shopping_settings"],
        title: "Shopping rules and stores",
        description: "Their shopping rules and stores: the local buy rule in force today (and the dated rule set it comes from, \
                      made in Yama or imported), every dated rule set, the most they'll pay for a sealed precon, and each store's \
                      level (favourite to support, fine, maybe, won't go), its place in their order of how easy stores are to get \
                      to, and a favourite's premium. Use the store keys with get_shopping_trip and set_store_preference.",
        schema: || obj(&[], &[]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_shopping_settings),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Stores,
    },
    Tool {
        name: "set_shopping_rules",
        aliases: &[],
        title: "Change the buy rule",
        description: staged!("Change their buy rule and sealed precon limit, as a new rule set from the day they apply it; parts left out keep the rule in force. A listing qualifies at or under always_ok_usd whatever the market; otherwise it may cost at most max_usd and at most max_multiple times market, by the first tier whose market_under is above the market."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "max_usd": {"type": ["number", "null"], "description": "The most a card may cost; null: no limit."},
                    "always_ok_usd": {"type": ["number", "null"], "description": "At or under this, fine whatever the market; null: none."},
                    "tiers": {"type": "array", "description": "Market ranges, lowest first; only the last may have market_under null.",
                              "items": {"type": "object", "properties": {"market_under": {"type": ["number", "null"]}, "max_multiple": {"type": "number"}},
                                        "required": ["market_under", "max_multiple"], "additionalProperties": false}},
                    "sealed_max_usd": {"type": ["number", "null"], "description": "The most for a sealed precon, per deck, before tax; null: no limit."},
                    "note": {"type": "string", "description": "Why it changed."},
                },
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::set_shopping_rules),
        stages: Some(changes::staging::SET_SHOPPING_RULES),
        output: None,
        untrusted: None,
        renamed: &[("note", "reason")],
        needs: Needs::Stores,
    },
    Tool {
        name: "set_store_preference",
        aliases: &[],
        title: "Set how they feel about a store",
        description: staged!("Set how they feel about one of their stores: favorite (on every trip it has a card for, and it gets a card when it costs at most premium_usd more than the cheapest), ok, maybe (only for cards no other store has) or never; its place in their order of how easy stores are to get to (hassle, 1 is easiest); and a note. Parts left out stay as they are."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "store": {"type": "string", "description": "The store's key or name, from get_shopping_settings."},
                    "preference": {"type": "string", "enum": ["favorite", "ok", "maybe", "never"]},
                    "hassle": {"type": ["integer", "null"], "description": "Place in their order, 1 = easiest to get to; null clears it."},
                    "premium_usd": {"type": ["number", "null"], "description": "How much more a card may cost at a favourite, $0 to $10; null clears it."},
                    "note": {"type": "string"},
                },
                "required": ["store"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::set_store_preference),
        stages: Some(changes::staging::SET_STORE_PREFERENCE),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Stores,
    },
    Tool {
        name: "get_store_stock",
        aliases: &["store_stock"],
        title: "A store's stock",
        description: "One of their stores' newest stock answers for cards: each listing's price, condition, finish and \
                      quantity where the store gives them, or not in stock, with the time it was read. Default cards: every card \
                      the trip plans for. Listings are dated quotes from a snapshot (read when they asked, or imported), not \
                      proof the card is still there; a missing price is unknown.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "store": {"type": "string", "description": "The store's key or name, from get_shopping_settings."},
                    "cards": {"type": "array", "items": {"type": "string"}, "description": "Card names; default every card the trip plans for."},
                },
                "required": ["store"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_store_stock),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Stores,
    },
    Tool {
        name: "check_stores",
        aliases: &[],
        title: "Read stores' stock",
        description: staged!("Read their stores' stock when they apply it, as a dated snapshot for each store that the trip and get_store_stock then read. A store Yama can't read is refused by name. yestcg true also asks YesTCG, a stock search covering some local stores. Default stores: every store they'll go to that Yama can read. Default cards: every card the trip plans for; for a build that isn't approved, give its cards (at most 300). See yama://shopping/workflow."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "stores": {"type": "array", "items": {"type": "string"}, "description": "Store keys or names, from get_shopping_settings."},
                    "cards": {"type": "array", "items": {"type": "string"}, "description": "Card names, at most 300. For catalog-only refresh, omit or pass an empty list."},
                    "yestcg": {"type": "boolean", "description": "Also ask YesTCG, a stock search for some local stores, about the stores it covers."},
                    "refresh_catalog": {"type":"boolean","description":"Rebuild complete public Shopify catalogs. Otherwise reuse the dated saved catalog when present, or search cards when none exists. Quantity checks remain variant-specific; no cart is modified."},
                },
                "additionalProperties": false,
            })
        },
        kind: Kind::StageOutside,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::check_stores),
        stages: Some(changes::staging::CHECK_STORES),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Stores,
    },
    Tool {
        name: "get_shopping_list",
        aliases: &["shopping_list"],
        title: "Their shopping list",
        description: "Everything on their shopping list and where the store trip puts each card: planned buys with no order yet, proposals they want or haven't decided on, cards and sealed products they added (add_wish), and a count of their wishlist. Each card says the store and price the trip picks, or why it isn't on the trip. Sealed products show each store's newest price against their sealed limit. Listings are dated quotes, not purchases.",
        schema: || obj(&[("today", "string", "Optional YYYY-MM-DD; picks the rule set. Default: today (UTC).")], &[]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_shopping_list),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[("today", "as_of")],
        needs: Needs::Nothing,
    },
    Tool {
        name: "compare_with_friend",
        aliases: &[],
        title: "Compare with a friend's profile",
        description: "What they could trade with a friend on Yama, by the friend's profile handle: the cards on the friend's \
                      shared want list (\"looking for\") they own real copies of, with how many are in deck boxes, and the \
                      cards on their own shopping list in the friend's shared collection, with its printings and conditions. \
                      Only what the friend shares is read: a list or collection they haven't shared is reported as not \
                      shared. Market prices are dated, not offers.",
        schema: || obj(&[("handle", "string", "The friend's profile handle, with or without @ (yama.ing/u/<handle>).")], &["handle"]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_compare_with_friend),
        stages: None,
        output: None,
        untrusted: Some("another person's shared profile"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "browse_public_decks",
        aliases: &[],
        title: "Browse public decks",
        description: "Commander decks other players made public on Yama, the most recently saved first, 24 at a time \
                      (next_cursor continues): each with its name, builder's handle, commanders, colors, declared bracket, \
                      card count, the precon it started from and its page's address. The Browse page's list; it reads no \
                      account.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "search": {"type": "string", "description": "Part of a deck's or a commander's name, or @handle."},
                    "commander": {"type": "string", "description": "Part of a commander's name."},
                    "colors": {"type": "string", "maxLength": 20, "description": "Colors the deck includes, as letters of WUBRG, such as UB. C alone: colorless decks."},
                    "bracket": {"type": "integer", "minimum": 1, "maximum": 5, "description": "The bracket its builder declares."},
                    "precon": {"type": "string", "description": "any: decks that started from a precon. Or one precon's id (get_precon)."},
                    "cursor": {"type": "string", "maxLength": 200, "description": "next_cursor from the answer before, with the same other arguments."}
                },
                "additionalProperties": false
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_browse_public_decks),
        stages: None,
        output: Some(registry::paged),
        untrusted: Some("other players' public decks (deck names and handles)"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "add_wish",
        aliases: &[],
        title: "Add to their shopping list",
        description: staged!("Add a card or a sealed product to their shopping list. priority need (default) is a reason to go to a store; along means only from a store already on the trip. deck is one of their decks by name, or a label for a deck not in Yama yet. Each copy is its own want."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "The card's name (Yama must know it), or a sealed product's name."},
                    "kind": {"type": "string", "enum": ["card", "sealed"]},
                    "qty": {"type": "integer", "minimum": 1, "maximum": 99},
                    "priority": {"type": "string", "enum": ["need", "along"]},
                    "deck": {"type": "string", "description": "A Yama deck's name, or a label for a deck not in Yama."},
                    "why": {"type": "string"},
                },
                "required": ["name"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::add_wish),
        stages: Some(changes::staging::ADD_WISH),
        output: None,
        untrusted: None,
        renamed: &[("why", "reason")],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_review_queue",
        aliases: &["review_queue"],
        title: "Proposals to review",
        description: "Proposed swaps waiting for their answer: every plan deck's count of waiting and answered proposals, then the \
                      waiting ones with their reasons, 15 at a time, deck by deck. plan narrows it to one deck; answered true also \
                      lists the ones they answered, with their answers. The answer ends with next_cursor when there are more. A \
                      cursor counts from the start of the list: after a proposal is answered, start again without one.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "plan": {"type": "string", "maxLength": 300, "description": "Only this plan: its key or deck name from `get_overview`."},
                    "answered": {"type": "boolean", "description": "Also list the proposals they already answered (default false: only counted)."},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 100, "description": "Swaps to list (default 15)."},
                    "cursor": {"type": "string", "maxLength": 600, "description": "next_cursor from the page before, with the same plan and answered."},
                },
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_review_queue),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "search_cards",
        aliases: &["find_cards"],
        title: "Search cards",
        description: "Search Magic cards with Yama's Scryfall-style syntax: o:\"draw a card\", t:artifact, id<=rw \
                      (fits a Boros commander), mv<=3, f:commander (legal), is:gamechanger, -t:creature, or, \
                      parentheses, !\"Exact Name\". 60 cards at a time (next_cursor continues), each with cost, type, color \
                      identity, Commander legality, Game Changer, Reserve List, printing history, card rating, a dated \
                      market price (null when none is recorded) and how many copies they own.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "query": {"type": "string", "maxLength": 1000, "description": "The search, for example: id<=rw t:artifact o:treasure f:commander. Also set:cmm, a:\"rebecca guay\" (artist), year>=2020, usd<5 (a card with no price never matches a price), is:reserved, is:partner, is:mdfc."},
                    "order": {"type": "string", "enum": ["name", "mv", "edhrec", "rating", "color", "usd", "usd_asc", "released", "released_asc"], "description": "name (default), mv (mana value), edhrec (most played first), rating (best first), color, usd (dearest first; usd_asc cheapest first; no price last) or released (newest first; released_asc oldest first)."},
                    "page": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "The older way to continue: page number, from 1. cursor is preferred."},
                    "cursor": {"type": "string", "maxLength": 200, "description": "next_cursor from the answer before, with the same other arguments."},
                },
                "required": ["query"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: true,
        handler: run!(run_find_cards),
        stages: None,
        output: Some(registry::paged),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_cards",
        aliases: &["card"],
        title: "Card details",
        description: "Full details for up to 20 cards by name: Oracle text, cost, type, color identity, Commander legality, \
                      Game Changer, EDHREC rank, Reserve List, printing history, card rating and why, the latest market price with its date, \
                      and the copies they own (where, and which are proxies). Optionally the official rulings.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "names": {"type": "array", "items": {"type": "string"}, "description": "Card names (any face).", "maxItems": MAX_NAMES},
                    "rulings": {"type": "boolean", "description": "Include the official rulings."},
                },
                "required": ["names"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: true,
        handler: run!(run_card),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[("names", "cards")],
        needs: Needs::Nothing,
    },
    Tool {
        name: "find_similar_cards",
        aliases: &[],
        title: "Similar cards",
        description: "Cards that do the same job as a card, or that fit one of their decks: ones they have a free copy of \
                      apart from the rest, best first. With card, its close stand-ins, and the same card under another name \
                      marked same_card; add deck to keep to cards that could go in it. With deck alone, cards of its colors \
                      with most of what the deck is about, weighed with the card rating; staples strong in most decks; how many cards do each job \
                      (ramp, draw, removal) beside the usual; and which could come out. Keeps to its bracket's Game Changers; no lands.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "card": {"type": "string", "maxLength": 200, "description": "A card name (any face)."},
                    "deck": {"type": "string", "maxLength": 200, "description": "One of their decks, by name or id."},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 40, "description": "How many of each list (default 12)."},
                    "max_usd": {"type": "number", "minimum": 0.01, "maximum": 100000, "description": "For a deck alone: the most the cheapest printing may cost. Cards they have free are still listed."},
                },
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: true,
        handler: run!(run_similar_cards),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_price_history",
        aliases: &["price_history"],
        title: "Price history",
        description: "One printing's price over time from one source, on the days Yama read it: first and last price, low and high, and each change with its date. Give a card name (its default printing, or with cheapest the cheapest playable one), a Scryfall printing id, or set and collector number. Sources: TCGplayer market (default), Card Kingdom retail or buylist, Mana Pool's lowest listing, in USD. None is a store quote. A missing price is null; days Yama didn't read are gaps.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "card": {"type": "string", "description": "A card name (any face)."},
                    "source": {"type": "string", "enum": ["tcgplayer", "cardkingdom_retail", "cardkingdom_buylist", "manapool"], "description": "Whose price: TCGplayer market via Scryfall (default), Card Kingdom retail or buylist, or Mana Pool's lowest listing (via MTGJSON). One source at a time; they're never combined."},
                    "cheapest": {"type": "boolean", "description": "With card: the cheapest playable printing instead of the default one."},
                    "printing": {"type": "string", "description": "A Scryfall printing id."},
                    "set": {"type": "string", "description": "A set code, with number."},
                    "number": {"type": "string", "description": "A collector number, with set."},
                    "finish": {"type": "string", "enum": ["nonfoil", "foil", "etched"], "description": "nonfoil (default), foil or etched."},
                    "days": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "How far back, in days (default 90)."},
                },
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: true,
        handler: run!(run_price_history),
        stages: None,
        output: Some(registry::object),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "check_deck_list",
        aliases: &["check_list"],
        title: "Check a deck list",
        description: "Check a proposed Commander list without saving it: the 100-card count, singleton, color identity, \
                      commander eligibility, cards banned in Commander, Game Changers, and names Yama doesn't know. \
                      One card per line (\"1 Sol Ring\"); a \"Commander\" header, or else the first card is the commander. \
                      Legality is Scryfall's as of Yama's last card import.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "list": {"type": "string", "description": "The list, one card per line."},
                    "first_is_commander": {"type": "boolean", "description": "With no Commander header, treat the first card as the commander (default true)."},
                },
                "required": ["list"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_check_list),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "list_games",
        aliases: &["games"],
        title: "Your game history",
        description: "Games they played in person with Yama's life counter or online, newest first, 10 at a time (next_cursor continues): each with its seats (player, commander, final life, knockout turn), winner, turns, status and note. query matches a player's or commander's name; playgroup lists one playgroup's games, also ones they weren't in; filter unfinished or unnamed finds games to tidy up; detail summary gives one short row a game. These are real games, unlike lab results. `get_game` has one game's events or, for an online game, its log.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "search": {"type": "string", "description": "A player's or commander's name, or part of one."},
                    "playgroup": {"type": "string", "description": "Only this playgroup's games, including ones they weren't in: its name or id."},
                    "filter": {"type": "string", "enum": ["all", "unfinished", "unnamed"], "description": "unfinished: not finished; unnamed: a seat still called Player 2 or similar (default all)."},
                    "order": {"type": "string", "enum": ["newest", "oldest"]},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "Games to list (default 10)."},
                    "offset": {"type": "integer", "minimum": 0, "description": "The older way to continue: games to skip. cursor is preferred."},
                    "cursor": {"type": "string", "maxLength": 200, "description": "next_cursor from the answer before, with the same other arguments."},
                    "detail": {"type": "string", "enum": ["summary", "full"], "description": "summary: fewer fields a row, for a shorter answer. full (default): every field."}
                },
                "additionalProperties": false
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_games),
        stages: None,
        output: Some(registry::paged),
        untrusted: Some("other players as well as the account owner (names, deck labels and notes)"),
        renamed: &[("search", "query")],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_game",
        aliases: &["game"],
        title: "One game",
        description: "One game from their history by id (from `list_games`): its seats, winner, turns and note. With events true, what happened: a life-counter game's events (life changes, knockouts), or an online game's log as the players saw it, the last 300 lines. Someone else's game is not found.",
        schema: || obj(&[("id", "string", "The game's id."), ("events", "boolean", "Include what happened: the events, or an online game's log (default false).")], &["id"]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_game),
        stages: None,
        output: Some(registry::object),
        untrusted: Some("other players as well as the account owner (names, deck labels and notes)"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_collection_summary",
        aliases: &["collection_summary"],
        title: "Collection totals and containers",
        description: "Their collection as the Collection page totals it: copies, proxies, distinct printings, market value of the \
                      copies with a price (with the newest price date), how many have none, and what they paid; then each binder, \
                      deck box, box and list in tree order with its path, copies and market value (total_*: with its sections). \
                      Proxies have no market value. A missing price is \
                      unknown, never zero, and a market value isn't what a store would pay. Use list_collection_cards for the cards.",
        schema: no_args,
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_collection_summary),
        stages: None,
        output: Some(registry::object),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "assign_games_to_playgroup",
        aliases: &[],
        title: "Assign recorded games to an existing playgroup",
        description: staged!("Assign up to 50 explicit finished table games they recorded to an existing group from list_playgroups. Keep players, or correct seats to exact unambiguous destination member names. Preserve results; fence old offline writes and undo."),
        schema: || json!({"type":"object","properties":{
            "playgroup":{"type":"string","description":"Existing group ID or unambiguous exact name from list_playgroups."},
            "games":{"type":"array","minItems":1,"maxItems":50,"items":{"type":"string"}},
            "players":{"type":"array","maxItems":300,"items":{"type":"object","properties":{
                "game":{"type":"string"},"seat":{"type":"integer"},"member":{"type":"string","description":"Exact unambiguous destination member display name."}
            },"required":["game","seat","member"],"additionalProperties":false}}
        },"required":["playgroup","games"],"additionalProperties":false}),
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::assign_games_to_playgroup),
        stages: Some(changes::staging::ASSIGN_GAMES),
        output: None,
        untrusted: Some("other players as well as the account owner (names)"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "split_playgroup",
        aliases: &[],
        title: "Make a playgroup from selected members and games",
        description: staged!("Create a new playgroup with a subset of account members from a group they own, and move explicitly selected finished in-person games they recorded. Each game must have exactly those members, and belong to the source group or no group. Results stay; old offline writes and app history editing are fenced. Use exact member display names from list_playgroups. Never adds arbitrary accounts."),
        schema: || json!({"type":"object","properties":{
            "source_playgroup":{"type":"string","description":"ID of a playgroup they own."},
            "name":{"type":"string","maxLength":60},
            "members":{"type":"array","minItems":1,"maxItems":100,"items":{"type":"string"},"description":"Exact, unambiguous account member display names, including yourself."},
            "games":{"type":"array","minItems":1,"maxItems":200,"items":{"type":"string"},"description":"Explicit game IDs, each with exactly these players."}
        },"required":["source_playgroup","name","members","games"],"additionalProperties":false}),
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::split_playgroup),
        stages: Some(changes::staging::SPLIT_PLAYGROUP),
        output: None,
        untrusted: Some("other players as well as the account owner (names)"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "list_playgroups",
        aliases: &["playgroups"],
        title: "Your playgroups and their stats",
        description: "The playgroups they own or are in, with each one's members, as the Playgroup page lists them. With id, that \
                      group's stats from its finished games: games played, each player's and commander's record, average turns, \
                      typical (median) minutes, wins by seat, win conditions and head-to-head. Small samples are marked provisional; \
                      these are real games, not simulations.",
        schema: || obj(&[("id", "string", "A playgroup's id, for its stats; omit to list playgroups.")], &[]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_playgroups),
        stages: None,
        output: Some(registry::object),
        untrusted: Some("other players as well as the account owner (names)"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "list_devices",
        aliases: &[],
        title: "Your devices and the Yama build each runs",
        description: "Their signed-in devices, most recent first: each device's name and the Yama app version, web build and native hash it last reported, with when. Use it to tell which build is on their phone.",
        schema: no_args,
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_devices),
        stages: None,
        output: Some(registry::object),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "list_lab_runs",
        aliases: &["lab_runs"],
        title: "Your lab experiments",
        description: "Their simulation experiments (\"Try a change\"), newest first, with ids for `get_lab_run`.",
        schema: no_args,
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_lab_runs),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::LabRuns,
    },
    Tool {
        name: "get_lab_run",
        aliases: &["lab_run"],
        title: "One lab experiment",
        description: "One simulation experiment: its lists, opponents, engines and limits, live progress, and each engine's result: the paired difference with its interval and verdict, the games that weren't scored and why, and how many more pods would likely settle an unclear answer. For a run on both engines, the ETA and queue position are for Phase; Forge has its own queue.",
        schema: || obj(&[("id", "string", "The experiment id from `list_lab_runs`.")], &["id"]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_lab_run),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[("id", "run_id")],
        needs: Needs::LabRuns,
    },
    Tool {
        name: "list_lab_games",
        aliases: &["lab_games"],
        title: "A lab experiment's games",
        description: "An experiment's games pod by pod on one engine: each game's end, turns, CPU seconds, place and error. With `game`, that game's schedule line, result line and every seat's list, enough to replay it. For head-to-head and tournament runs, `deck` (a deck's name or entrant id) or `table` gives those tables game by game: who went first, the finish order, each seat's knockout turn or final life.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "id": {"type": "string", "description": "The experiment id from `list_lab_runs`."},
                    "engine": {"type": "string", "enum": ["phase", "forge"], "description": "Which engine's games (default: the run's first)."},
                    "only": {"type": "string", "enum": ["all", "unscored"], "description": "unscored: only pods with a game that wasn't scored (default all)."},
                    "game": {"type": "string", "description": "One game id (from this list) for its schedule line, result line and lists."},
                    "deck": {"type": "string", "description": "Head to head and tournaments: only the tables this deck sat at (its name as the run shows it, or its entrant id e0, e1, ...)."},
                    "table": {"type": "integer", "minimum": 1, "description": "Head to head and tournaments: only this table (1-based, as the run's pages number them)."},
                },
                "required": ["id"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_lab_games),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[("id", "run_id")],
        needs: Needs::LabRuns,
    },
    Tool {
        name: "get_precon",
        aliases: &["precon"],
        title: "A precon",
        description: "A Commander precon from Yama's catalog, by name (or part of it) or id: its list, market value, real results from playgroup.gg with their dated history, the simulated rating and matchups, and source-backed upgradeability grades (1 to 5) with card examples and named reviews. Each commander configuration has its own grade and list: compare them as separate lists. An unsupported grade is null. Commander win rates mix stock and modified lists, so never read an upgrade gain from them.",
        schema: || obj(&[("precon", "string", "The precon's name, part of it, or its id.")], &["precon"]),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_precon),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "list_changes",
        aliases: &["changes"],
        title: "Changes waiting for review",
        description: "The changes you (or another Claude) staged that they haven't applied or discarded yet, with ids, newest first, \
                      25 at a time (next_cursor continues; after a change is applied or discarded, start again without a cursor). A \
                      long summary is cut in the list: id gives one change whole, with its details and status, which is the way to \
                      check exactly what applying it would do. Check here before staging the same change twice.",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "id": {"type": "string", "maxLength": 300, "description": "One change's id, for that change whole instead of the list."},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "Changes to list (default 25)."},
                    "cursor": {"type": "string", "maxLength": 200, "description": "next_cursor from the page before."},
                },
                "additionalProperties": false,
            })
        },
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_changes),
        stages: None,
        output: None,
        untrusted: Some("saved changes, including other players' names"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "edit_deck",
        aliases: &[],
        title: "Change a deck's list",
        description: staged!(
            "Change one of their Yama decks: add cards to the main deck and remove cards from it, one copy per name \
             (name a card twice for two copies). Applying saves a new version of the deck, with your note; the old \
             version stays in its history. If the deck changes before they apply it, it won't apply."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "deck": {"type": "string", "description": "The deck's name or id."},
                    "add": {"type": "array", "items": {"type": "string"}, "description": "Card names to add."},
                    "remove": {"type": "array", "items": {"type": "string"}, "description": "Card names to remove."},
                    "note": {"type": "string", "description": "Why, in a sentence; saved with the version."},
                    "open_slots": {"type": "boolean", "description": "true when they took cards out and haven't said what replaces them: the list may end under 100 cards, with the slots left open (default false). Never to get past a refusal they don't know about."},
                },
                "required": ["deck"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::edit_deck),
        stages: Some(changes::staging::EDIT_DECK),
        output: None,
        untrusted: None,
        renamed: &[("note", "reason")],
        needs: Needs::Nothing,
    },
    Tool {
        name: "delete_deck",
        aliases: &[],
        title: "Delete a deck or configuration",
        description: staged!("Delete one of their decks, or one configuration of a deck (name the configuration's own deck). Its share link stops working; games played with it keep their record. A deck's configurations become decks of their own unless configurations is true, which deletes them too. It can't be undone in Yama: only when they asked to delete that deck."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "deck": {"type": "string", "description": "The deck's (or configuration's) name or id."},
                    "configurations": {"type": "boolean", "description": "For a main deck: delete its configurations too (default false: they become decks of their own)."},
                },
                "required": ["deck"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::delete_deck),
        stages: Some(changes::staging::DELETE_DECK),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "new_configuration",
        aliases: &[],
        title: "Add a configuration of a deck",
        description: staged!(
            "Add a configuration of one of their decks (a \"Bracket 3\" build), as the deck page's New configuration does: a copy \
             of its current list, or list, a complete list of its own. save_deck changes an existing configuration's list."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "deck": {"type": "string", "description": "Their deck (or one of its configurations) to start from, by name or id."},
                    "configuration": {"type": "string", "maxLength": 60, "description": "The configuration's label, e.g. \"Bracket 3\"."},
                    "list": {"type": "string", "maxLength": 30000, "description": "Optional: a complete list to start from instead of the deck's current one, with Commander and Deck sections."},
                    "first_is_commander": {"type": "boolean", "description": "With list and no sections: the first card is the commander (default true)."},
                    "bracket": {"type": ["integer", "null"], "minimum": 1, "maximum": 5, "description": "Optional: the bracket they declare for the new configuration."},
                    "note": {"type": "string", "maxLength": 1000, "description": "Why, in a sentence; saved with its first version."},
                },
                "required": ["deck", "configuration"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::new_configuration),
        stages: Some(changes::staging::NEW_CONFIGURATION),
        output: None,
        untrusted: None,
        renamed: &[("note", "reason")],
        needs: Needs::Nothing,
    },
    Tool {
        name: "track_build",
        aliases: &[],
        title: "Make a note's build the deck's plan",
        description: "Make one build of a deck in one of their saved notes that deck's plan, straight away: nobody approves a plan. Its \
                      changes go into the plan and its shopping list now, replacing any other plan for the deck; a change whose cut \
                      clashes is left out, and the answer names it. Another build switches to it; build null stops it. Saving the note \
                      again updates the plan. Do it when they ask for a plan or agree to one. On a connection limited to staging, it \
                      stages instead.",
        schema: || {
            json!({"type":"object","properties":{
                "note":{"type":"string","description":"The note's id."},
                "deck":{"type":"string","description":"The deck's key in the note."},
                "build":{"type":["string","null"],"description":"The build's id; null to stop tracking this deck."},
                "yama_deck":{"type":"string","description":"Optional: the Yama deck (name or id) the plan is for. Default: the one already linked, else their only deck with the note deck's name."},
                "asked":{"type":"string","maxLength":4000,"description":"Optional: what they asked for, in their own words. It goes in the plan's history (get_plan_history) with the build."},
                "conversation":{"type":"string","maxLength":500,"description":"Optional: where this conversation is (a thread's link or title, a session id), for the plan's history."}
            },"required":["note","deck","build"],"additionalProperties":false})
        },
        kind: Kind::Write { destroys: true },
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_track_build),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "propose_swap",
        aliases: &[],
        title: "Suggest a swap for a plan",
        description: staged!(
            "Suggest a swap for one of their upgrade plans: a card to put in and, usually, the card it replaces. \
             Applying saves it as an idea in the plan, where it goes through their usual review."
        ),
        schema: || {
            obj(
                &[
                    ("plan", "string", "The plan key or deck name from `get_overview`."),
                    ("card_in", "string", "The card to put in."),
                    ("card_out", "string", "The card it replaces, if any."),
                    ("why", "string", "Why, in a sentence or two."),
                ],
                &["plan", "card_in"],
            )
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::propose_swap),
        stages: Some(changes::staging::PROPOSE_SWAP),
        output: None,
        untrusted: None,
        renamed: &[("why", "reason")],
        needs: Needs::Nothing,
    },
    Tool {
        name: "answer_review",
        aliases: &[],
        title: "Answer a proposal in Review",
        description: staged!(
            "Answer a swap in one of their plans the way they would on the Review page: want, unsure or no, with an \
             optional note and a different card to cut. Only when they've told you their answer."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "plan": {"type": "string", "description": "The plan key or deck name."},
                    "card_in": {"type": "string", "description": "The card the swap puts in."},
                    "card_out": {"type": "string", "description": "The card it takes out, when several swaps put in the same card."},
                    "decision": {"type": "string", "enum": ["want", "unsure", "no"]},
                    "note": {"type": "string"},
                    "cut": {"type": "string", "description": "A different card to cut instead."},
                },
                "required": ["plan", "card_in", "decision"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::answer_review),
        stages: Some(changes::staging::ANSWER_REVIEW),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "mark_bought",
        aliases: &[],
        title: "Mark a plan card bought",
        description: staged!(
            "Mark a swap's card as bought in one of their plans, as \"Bought it\" does: when, how many, the price and \
             the store. It's their claim, not an order. value false clears the mark."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "plan": {"type": "string"},
                    "card_in": {"type": "string"},
                    "card_out": {"type": "string"},
                    "value": {"type": "boolean", "description": "true (the default) marks it, false clears it."},
                    "on": {"type": "string", "description": "YYYY-MM-DD; today if left out."},
                    "qty": {"type": "integer", "minimum": 1, "maximum": 100},
                    "price_paid": {"type": "number", "minimum": 0},
                    "store": {"type": "string"},
                },
                "required": ["plan", "card_in"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::mark_bought),
        stages: Some(changes::staging::MARK_BOUGHT),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "swap_in_prints",
        aliases: &[],
        title: "Swap a plan deck's prints in",
        description: staged!("When their printed proxies have arrived and are sleeved into a deck: move that plan deck from its now list to its after-prints list. The linked deck gets the new list as a version, the prints go into the deck's box as proxies, each card coming out goes to the deck or box that takes it next, and the swaps are ticked installed. The reply previews exactly what applying does."),
        schema: || {
            json!({
                "type": "object",
                "properties": {"plan": {"type": "string", "description": "The plan key or deck name from `get_overview`."}},
                "required": ["plan"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::swap_in_prints),
        stages: Some(changes::staging::SWAP_IN_PRINTS),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "mark_installed",
        aliases: &[],
        title: "Mark a plan swap installed",
        description: staged!("Mark a swap in one of their plans as installed in the real deck (value false clears it). This only decides for a plan deck with no Yama deck: with one, installed is read from that deck's current list, so change the deck instead."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "plan": {"type": "string"},
                    "card_in": {"type": "string"},
                    "card_out": {"type": "string"},
                    "value": {"type": "boolean"},
                },
                "required": ["plan", "card_in"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::mark_installed),
        stages: Some(changes::staging::MARK_INSTALLED),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "start_lab_run",
        aliases: &[],
        title: "Start a lab run",
        description: staged!("Simulate in the lab, under their lab allowance; results arrive over time (get_lab_run). Modes: change (default: a list against itself with cards added and cut, in paired games), compare (two lists in the same pods), solo (one list's win rate), versus (2 to 4 lists head to head) and tournament (one large field in balanced four-player pods). Lists are their decks or precons by name, or pasted."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "mode": {"type": "string", "enum": ["change", "compare", "solo", "versus", "tournament"]},
                    "deck": {"type": "string", "description": "change, solo: the list to start from; compare: the first list. One of their decks or a precon, by name or id."},
                    "list": {"type": "string", "description": "Or a whole list instead of deck, one card per line, commander first."},
                    "label": {"type": "string", "description": "A name for a pasted list."},
                    "other": {"type": "string", "description": "compare: the second list, one of their decks or a precon."},
                    "other_list": {"type": "string", "description": "compare: or a whole second list."},
                    "other_label": {"type": "string", "description": "A name for the second pasted list."},
                    "entrants": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 256, "description": "versus: 2 to 4 decks; tournament: a large shared field, up to 256 distinct lists including optional benchmark opponents."},
                    "entrant_lists": {"type": "array", "maxItems": 256, "items": {"type": "object", "required": ["label", "list"], "properties": {"label": {"type": "string", "minLength": 1, "maxLength": 120}, "list": {"type": "string", "minLength": 1, "maxLength": 65536}}, "additionalProperties": false}, "description": "versus/tournament: labelled pasted lists, including distinct commander configurations. Combined with named entrants; never creates saved decks."},
                    "pod": {"type": "integer", "enum": [4, 2], "description": "versus: 4 players (the default; precons fill empty seats) or 2 (1v1, two lists)."},
                    "add": {"type": "array", "items": {"type": "string"}, "description": "change: cards to add."},
                    "cut": {"type": "array", "items": {"type": "string"}, "description": "change: cards to cut."},
                    "games": {"type": "integer", "description": "Games per engine, or appearances per deck per engine for tournament: a size the account may run (20 on the one short run a day every account gets; 100, 200 or 400 for power users; admins up to 2,000). Left out: the smallest. Tournament total games scale with field size and are charged in full."},
                    "opponents": {
                        "type": "string",
                        "enum": ["strongest", "similar", "all_precons", "my_decks"],
                        "description": "strongest (the default): the 20 strongest precons; similar: the 20 precons nearest in strength to `near` (or to the list, when it's a precon); all_precons; my_decks: their other decks.",
                    },
                    "near": {"type": "string", "description": "similar: the precon whose power level to match."},
                    "engine": {"type": "string", "enum": ["phase", "forge", "both"], "description": "phase (the default), forge, or both side by side (each engine plays every pod; costs both)."},
                    "ai": {"type": "string", "enum": ["Easy", "Medium"], "description": "phase's AI level (default Easy)."},
                    "forge_ai": {"type": "string", "enum": crate::lab::forge::FORGE_PROFILES, "description": "Forge's AI profile (default Default)."},
                    "runner": {"type": "string", "enum": ["auto", "saget", "workers"], "description": "Admins only: where phase plays the run. auto (the default): their lab workers when one is online, else the server; saget: the server; workers: their lab workers (the server takes over if none plays for ten minutes)."},
                },
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::start_lab_run),
        stages: Some(changes::staging::START_LAB_RUN),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::LabRuns,
    },
    Tool {
        name: "add_lab_games",
        aliases: &["more_lab_games"],
        title: "Add games to a lab run",
        description: staged!("Add games to one of their finished runs (not versus) so its answer gets clearer: the new pods continue the run's schedule and pool with the results so far. Without `games`, enough to reach the run's own estimate of what would settle it. A run whose engine has changed since can't take more games: use rerun_lab_run."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "id": {"type": "string", "description": "The experiment id."},
                    "games": {"type": "integer", "description": "Games per engine to add: a size the account may run (20 on the one short run a day every account gets; 100, 200 or 400 for power users; admins up to 2,000)."},
                },
                "required": ["id"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::more_lab_games),
        stages: Some(changes::staging::MORE_LAB_GAMES),
        output: None,
        untrusted: None,
        renamed: &[("id", "run_id")],
        needs: Needs::LabRuns,
    },
    Tool {
        name: "rerun_lab_run",
        aliases: &["run_lab_again"],
        title: "Run a lab experiment again",
        description: staged!(
            "Run one of their experiments again as a new run: the same frozen lists, opponents, engines and AI, a new seed. \
             Use it when the engine has changed since, or for a fresh sample."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "id": {"type": "string", "description": "The experiment id."},
                    "games": {"type": "integer", "description": "Games per engine (default: as many as the run had)."},
                },
                "required": ["id"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::run_lab_again),
        stages: Some(changes::staging::RUN_LAB_AGAIN),
        output: None,
        untrusted: None,
        renamed: &[("id", "run_id")],
        needs: Needs::LabRuns,
    },
    Tool {
        name: "cancel_lab_run",
        aliases: &[],
        title: "Cancel a lab run",
        description: staged!("Stop one of their queued or running experiments: games already playing finish and count, no new ones start."),
        schema: || obj(&[("id", "string", "The experiment id.")], &["id"]),
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::cancel_lab_run),
        stages: Some(changes::staging::CANCEL_LAB_RUN),
        output: None,
        untrusted: None,
        renamed: &[("id", "run_id")],
        needs: Needs::LabRuns,
    },
    Tool {
        name: "add_to_collection",
        aliases: &[],
        title: "Add cards to the collection",
        description: staged!(
            "Add copies of a card to their collection, in a binder, deck box or list they already have (or loose). \
             Without a set, Yama's default printing."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "card": {"type": "string"},
                    "qty": {"type": "integer", "minimum": 1, "maximum": 100},
                    "set": {"type": "string", "description": "Set code, such as \"cmm\"."},
                    "number": {"type": "string", "description": "Collector number in that set."},
                    "container": {"type": "string", "description": "Their binder, deck box, box or section, by name or path (\"Big box/Bulk Basic\"), or \"Loose\" for copies in none."},
                    "proxy": {"type": "boolean"},
                    "finish": {"type": "string", "enum": ["nonfoil", "foil", "etched"], "description": "Regular unless said, or the printing's only finish. A special foil (surge, galaxy, textured...) is its own printing: give its set and number, with foil."},
                },
                "required": ["card"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::add_to_collection),
        stages: Some(changes::staging::ADD_TO_COLLECTION),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "collect_deck",
        aliases: &[],
        title: "Add a deck to the collection",
        description: staged!(
            "Put a deck they have in hand into their collection, as the deck page's Add to my collection does. Its deck box \
             (made and linked if it has none) gets every copy it is short of, in the printings the deck names; copies outside \
             deck boxes can move in instead. The deck's list never changes."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "deck": {"type": "string", "description": "Their deck, by name or id."},
                    "same_printing": {"type": "string", "enum": ["move", "add", "skip"], "description": "For copies of the same printing they have outside deck boxes: move them in (default), leave them and add new ones, or leave them and add none."},
                    "copies": {"type": "string", "maxLength": 30000, "description": "Optional: the deck's exact copies as a pasted list with sets, numbers and finishes, when it holds a card in several printings: \"16 Mountain (FDN) 278\" and \"16 Mountain (FDN) 279\". Every card, as many as the deck has."},
                },
                "required": ["deck"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::collect_deck),
        stages: Some(changes::staging::COLLECT_DECK),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "move_cards",
        aliases: &[],
        title: "Move cards between binders and boxes",
        description: staged!("Move copies of a card between their containers; moves (up to 500) stages many as one all-or-nothing \
                      change. A deck's swappable spares are cards kept in its box outside the 100: to_deck_spares puts copies \
                      there (swaps_for and bracket say what each comes in for), from_deck_spares takes them out."),
        schema: || {
            let one = |required: bool| {
                let mut o = json!({
                    "type": "object",
                    "properties": {
                        "card": {"type": "string"},
                        "qty": {"type": "integer", "minimum": 1, "maximum": 1000},
                        "from": {"type": "string", "description": "Where the copies are: a container by name or path (\"Big box/Bulk Basic\"), or \"Loose\" for copies in none. Give this or from_deck_spares."},
                        "to": {"type": "string", "description": "Where they go, the same way. Give this or to_deck_spares. A deck box by name means the deck's 100."},
                        "from_deck_spares": {"type": "string", "description": "A deck's name or id: take the copies out of that deck's swappable spares."},
                        "to_deck_spares": {"type": "string", "description": "A deck's name or id: put the copies in that deck's swappable spares (in its box, outside the 100). A configuration means its main deck."},
                        "swaps_for": {"type": "string", "description": "With to_deck_spares: the card in the deck this spare comes in for."},
                        "bracket": {"type": "integer", "minimum": 1, "maximum": 5, "description": "With to_deck_spares: the Commander bracket that swap is for."},
                        "proxy": {"type": "boolean", "description": "true moves only proxies, false only real copies. Left out, real copies go first."},
                        "set": {"type": "string", "maxLength": 10, "description": "Only copies of this printing: its set code."},
                        "number": {"type": "string", "maxLength": 20, "description": "Collector number in that set."},
                        "finish": {"type": "string", "enum": ["nonfoil", "foil", "etched"], "description": "Only copies with this finish."},
                    },
                    "additionalProperties": false,
                });
                if required {
                    o["required"] = json!(["card"]);
                }
                o
            };
            let mut s = one(false);
            s["properties"]["moves"] = json!({"type": "array", "maxItems": 500, "minItems": 1, "items": one(true), "description": "Several moves as one change, instead of card, from and to."});
            s
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::move_cards),
        stages: Some(changes::staging::MOVE_CARDS),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "set_condition",
        aliases: &[],
        title: "Set the condition of cards",
        description: staged!(
            "Set the condition of every copy in one of their binders, deck boxes or lists, or only the copies of one card there: \
             NM (near mint), LP (lightly played), MP (moderately played), HP (heavily played) or DMG (damaged)."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "container": {"type": "string", "description": "Their binder, deck box, box or section, by name or path (\"Big box/Bulk Basic\"), or \"Loose\" for copies in none."},
                    "card": {"type": "string", "description": "Only this card's copies; every card there if left out."},
                    "condition": {"type": "string", "enum": ["NM", "LP", "MP", "HP", "DMG"]},
                },
                "required": ["container", "condition"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::set_condition),
        stages: Some(changes::staging::SET_CONDITION),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "update_deck",
        aliases: &[],
        title: "Rename a deck, declare its bracket or link its box",
        description: staged!("Rename one of their decks, set the bracket they declare for it (1 to 5), say which box its cards are in, or several. The declared bracket is their own call, separate from Yama's estimate. Linking a box moves no card and changes no list."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "deck": {"type": "string", "description": "Their deck, by name or id."},
                    "name": {"type": "string", "maxLength": 120, "description": "The deck's new name."},
                    "bracket": {"type": ["integer", "null"], "minimum": 1, "maximum": 5, "description": "The bracket they declare; null clears it."},
                    "box": {"type": ["string", "null"], "maxLength": 300, "description": "The container its cards are in, by name, path or id; null unlinks it. Not another deck's box or swappable spares."},
                },
                "required": ["deck"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::update_deck),
        stages: Some(changes::staging::UPDATE_DECK),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "remove_wish",
        aliases: &[],
        title: "Take a wish off their shopping list",
        description: staged!("Take a card or sealed product they added to their shopping list off it. A card an approved plan buys stays."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "wish": {"type": "string", "description": "The wish's name as get_shopping_list shows it, or its id when two share a name."},
                },
                "required": ["wish"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::remove_wish),
        stages: Some(changes::staging::REMOVE_WISH),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "create_container",
        aliases: &[],
        title: "Make a binder, box, section or list",
        description: staged!("Make a new, empty binder, deck box, box or list in their collection, or a section inside one (parent)."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "name": {"type": "string", "maxLength": 80},
                    "kind": {"type": "string", "enum": ["binder", "deck", "box", "list"], "description": "deck is a deck box; list holds cards they don't physically keep together. A section can leave it out: it takes its parent's."},
                    "parent": {"type": "string", "description": "Make it a section of this container: a name or path, such as \"Big box/Bulk Basic\". Left out: top level."},
                },
                "required": ["name"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::create_container),
        stages: Some(changes::staging::CREATE_CONTAINER),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "update_container",
        aliases: &[],
        title: "Rename or move a binder, box or section",
        description: staged!(
            "Rename one of their containers, or move it with its cards and sections into another (parent) or to the top level."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "container": {"type": "string", "description": "The container: a name or path, such as \"Big box/Bulk Basic/Plains\", or its id."},
                    "name": {"type": "string", "maxLength": 80, "description": "Its new name."},
                    "parent": {"type": "string", "description": "Move it inside this container (name or path)."},
                    "top_level": {"type": "boolean", "description": "true moves it out of any container, to the top level."},
                },
                "required": ["container"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::update_container),
        stages: Some(changes::staging::UPDATE_CONTAINER),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "delete_container",
        aliases: &[],
        title: "Delete an empty binder, box or section",
        description: staged!(
            "Delete one of their binders, boxes, lists or sections that is empty: no cards, no sections. Deck boxes are refused."
        ),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "container": {"type": "string", "description": "The container, named exactly: a name or path, such as \"Big box/Bulk Basic\", or its id."},
                },
                "required": ["container"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::delete_container),
        stages: Some(changes::staging::DELETE_CONTAINER),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "remove_from_collection",
        aliases: &[],
        title: "Remove copies from their collection",
        description: staged!("Remove copies of a card from one of their binders, deck boxes or lists for good: sold, traded or lost. When the copies there differ, say which with set and number, finish or proxy."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "card": {"type": "string"},
                    "qty": {"type": "integer", "minimum": 1, "maximum": 100, "description": "How many copies (default 1)."},
                    "from": {"type": "string", "description": "Their binder, deck box, box or section, by name or path (\"Big box/Bulk Basic\"), or \"Loose\" for copies in none."},
                    "set": {"type": "string", "maxLength": 10, "description": "Only copies of this printing: its set code, such as \"cmm\"."},
                    "number": {"type": "string", "maxLength": 20, "description": "Collector number in that set."},
                    "finish": {"type": "string", "enum": ["nonfoil", "foil", "etched"], "description": "Only copies with this finish."},
                    "proxy": {"type": "boolean", "description": "Only proxies (true) or only real cards (false)."},
                },
                "required": ["card", "from"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::remove_from_collection),
        stages: Some(changes::staging::REMOVE_FROM_COLLECTION),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "edit_copies",
        aliases: &[],
        title: "Correct copies in their collection",
        description: staged!("Correct the copies of a card in one of their binders, deck boxes or lists: finish or proxy mark for some or all of them, a note or the price paid each for all of them. Give only what changes; set, number or current_finish say which copies."),
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "card": {"type": "string"},
                    "container": {"type": "string", "description": "Their binder, deck box, box or section, by name or path (\"Big box/Bulk Basic\"), or \"Loose\" for copies in none."},
                    "qty": {"type": "integer", "minimum": 1, "maximum": 100, "description": "How many copies get a new finish or proxy mark; every copy that would change if left out. A note or price is for all of them: leave it out."},
                    "set": {"type": "string", "maxLength": 10, "description": "Only copies of this printing: its set code."},
                    "number": {"type": "string", "maxLength": 20, "description": "Collector number in that set."},
                    "current_finish": {"type": "string", "enum": ["nonfoil", "foil", "etched"], "description": "Only copies with this finish now."},
                    "finish": {"type": "string", "enum": ["nonfoil", "foil", "etched"], "description": "The finish they get."},
                    "proxy": {"type": "boolean"},
                    "note": {"type": ["string", "null"], "maxLength": 500, "description": "A note on the copies; null clears it."},
                    "price_paid": {"type": ["number", "null"], "minimum": 0, "maximum": 1000000, "description": "What each copy cost; null clears it."},
                },
                "required": ["card", "container"],
                "additionalProperties": false,
            })
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::edit_copies),
        stages: Some(changes::staging::EDIT_COPIES),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "change_printing",
        aliases: &[],
        title: "File copies under another printing",
        description: staged!(
            "File copies of a card in one of their binders, deck boxes or lists under another printing of the same card (to_set, to_number); each keeps its finish, condition, proxy mark, note, price and place. set, number, finish or proxy say which copies. corrections takes up to 500 at once, all or none."
        ),
        schema: || {
            let correction = json!({
                "card": {"type": "string"},
                "container": {"type": "string", "description": "Their binder, deck box, box or section, by name or path (\"Big box/Bulk Basic\"), or \"Loose\" for copies in none."},
                "to_set": {"type": "string", "maxLength": 10, "description": "The printing to file them under: its set code, such as \"3ed\"."},
                "to_number": {"type": "string", "maxLength": 20, "description": "Its collector number in that set."},
                "set": {"type": "string", "maxLength": 10, "description": "Only copies filed under this printing now: its set code."},
                "number": {"type": "string", "maxLength": 20, "description": "Collector number in that set."},
                "finish": {"type": "string", "enum": ["nonfoil", "foil", "etched"], "description": "Only copies with this finish."},
                "proxy": {"type": "boolean", "description": "Only proxies (true) or only real cards (false)."},
                "qty": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "How many copies; every copy that would change if left out."},
            });
            let mut properties = correction.clone();
            properties["corrections"] = json!({
                "type": "array", "minItems": 1, "maxItems": changes::MAX_PRINTING_CHANGES,
                "description": "Several corrections at once, instead of one: each with card, container, to_set and to_number, and optionally set, number, finish, proxy and qty.",
                "items": {"type": "object", "properties": correction, "required": ["card", "container", "to_set", "to_number"], "additionalProperties": false},
            });
            json!({"type": "object", "properties": properties, "additionalProperties": false})
        },
        kind: Kind::Stage,
        offer: Offer::Everyone,
        search: false,
        handler: stage!(changes::change_printing),
        stages: Some(changes::staging::CHANGE_PRINTING),
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "list_scan_diagnostics",
        aliases: &[],
        title: "Your scanner diagnostics",
        description: "The scanner diagnostics this account kept: one per card the scanner struggled with or the person sent (with their note), newest first, with how it ended, why it was kept and its images. Read one with get_scan_diagnostic.",
        schema: || json!({"type": "object", "properties": {
            "limit": {"type": "integer", "minimum": 1, "maximum": 100, "description": "Records per page, default 20."},
            "cursor": {"type": "string", "maxLength": 200, "description": "next_cursor from the answer before."}}, "additionalProperties": false}),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_scan_diagnostics),
        stages: None,
        output: Some(registry::paged),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_scan_diagnostic",
        aliases: &[],
        title: "One scanner diagnostic, or one of its images",
        description: "One scanner diagnostic by id: the camera, every frame's reads with the evidence, the art and title reads, and how it ended. With image (a name it lists, such as \"strip\" or \"card\"), that JPEG as an image, or as base64 text with encoding \"base64\".",
        schema: || json!({"type": "object", "properties": {
            "id": {"type": "string", "description": "The diagnostic id from list_scan_diagnostics."},
            "image": {"type": "string", "description": "Optional: one image name from the record, to see that image."},
            "encoding": {"type": "string", "enum": ["image", "base64"], "description": "With image: as MCP image content (default) or base64 text, for saving it."}},
            "required": ["id"], "additionalProperties": false}),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_scan_diagnostic),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_scan_timings",
        aliases: &[],
        title: "How fast your scans settle",
        description: "How fast scans settle: Scanner diagnostics' timing records, one per card. Median and p90 time to name a card, the share named by each rule, how printings were settled and in how long, by art model, look option and mode; each look option's look times and where its vectors came from (server, phone cache, made on the phone); then the records.",
        schema: || json!({"type": "object", "properties": {
            "since": {"type": "string", "maxLength": 40, "description": "Only records from this date or moment (2026-11-20)."},
            "model": {"type": "string", "maxLength": 200, "description": "Only records from this art model, as the answer's art_models list names it."},
            "mode": {"type": "string", "enum": ["printing", "identity"], "description": "Only the collection (printing) or deck and box scans (identity)."},
            "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "Records per page, default 20."},
            "cursor": {"type": "string", "maxLength": 200, "description": "next_cursor from the answer before."}}, "additionalProperties": false}),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_scan_timings),
        stages: None,
        output: Some(registry::paged),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_scan_speed_tests",
        aliases: &[],
        title: "Scanner speed on your devices",
        description: "Scanner speed tests run on this account's devices (Scan settings, Test scanner speed), newest first: per model choice (the device's, the defaults, the faster options) median and p90 ms of a card finder pass, art embedding, search and a whole frame, the warm-up and the printing look, with the browser's cores, threads and WebGPU.",
        schema: || json!({"type": "object", "properties": {
            "frames": {"type": "boolean", "description": "Also each configuration's per-frame times (large). Default false."},
            "limit": {"type": "integer", "minimum": 1, "maximum": 20, "description": "Tests per page, default 3."},
            "cursor": {"type": "string", "maxLength": 200, "description": "next_cursor from the answer before."}}, "additionalProperties": false}),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_scan_speed_tests),
        stages: None,
        output: Some(registry::paged),
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "get_scan_photos",
        aliases: &[],
        title: "Your scan photos, as a training set",
        description: "The scan photos this account kept (Save scan photos, on unless a device turned it off): how many and their bytes, by kind (added, corrected, wrong, unconfirmed), camera, mode and the rule that named the card, how many have each full-resolution crop (symbol, strip, card), the last 14 days, the caps, and the newest few with no images.",
        schema: || json!({"type": "object", "properties": {
            "newest": {"type": "integer", "minimum": 0, "maximum": 20, "description": "How many of the newest photos to describe, default 5."}}, "additionalProperties": false}),
        kind: Kind::Read,
        offer: Offer::Everyone,
        search: false,
        handler: run!(run_scan_photos),
        stages: None,
        output: None,
        untrusted: None,
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "apply_change",
        aliases: &[],
        title: "Apply a staged change",
        description: "Apply one staged change. Call it only after they have said yes to that exact change in this conversation; \
                      otherwise let them apply it in Yama. If the deck or plan moved on, it fails with the reason and stays waiting.",
        schema: || obj(&[("id", "string", "The change id from staging or `list_changes`.")], &["id"]),
        kind: Kind::Write { destroys: true },
        offer: Offer::Appliers,
        search: false,
        handler: run!(run_apply_change),
        stages: None,
        output: None,
        untrusted: Some("saved changes (including other players’ names)"),
        renamed: &[],
        needs: Needs::Nothing,
    },
    Tool {
        name: "discard_change",
        aliases: &[],
        title: "Discard a staged change",
        description: "Discard one staged change, when they say no to it or you staged it by mistake.",
        schema: || obj(&[("id", "string", "The change id.")], &["id"]),
        kind: Kind::Write { destroys: true },
        offer: Offer::Appliers,
        search: false,
        handler: run!(run_discard_change),
        stages: None,
        output: None,
        untrusted: Some("saved changes (including other players’ names)"),
        renamed: &[],
        needs: Needs::Nothing,
    },
];

fn no_args() -> Value {
    json!({"type": "object", "properties": {}, "additionalProperties": false})
}

fn obj(props: &[(&str, &str, &str)], required: &[&str]) -> Value {
    let mut p = serde_json::Map::new();
    for (name, ty, description) in props {
        p.insert((*name).into(), json!({"type": ty, "description": description}));
    }
    json!({"type": "object", "properties": p, "required": required, "additionalProperties": false})
}

/// `tools/list` for this caller (`registry::list`).
pub fn list(user: &User, via: &Via) -> Vec<Value> {
    registry::list(user, via)
}

/// Whether this caller may call the tool, by its name or an older name.
pub fn offered(name: &str, user: &User, via: &Via) -> bool {
    registry::find(name).is_some_and(|t| registry::offered_to(t, user, via))
}

/// `tools/call` (`registry::call`).
pub async fn call(st: &AppState, user: &User, via: &Via, name: &str, args: &Value) -> AppResult<String> {
    registry::call(st, user, via, name, args).await
}

// ── handlers: one per tool that isn't a staged write (those are in `changes.rs`) ─────────────

async fn run_scan_diagnostics(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let page = super::page::page(args, "scan_diagnostics", 20, 100)?;
    let mut out = crate::scan_diagnostics::list(&c.st.pool, &c.user.id, page.offset as i64, page.limit as i64).await?;
    let total = out["count"].as_u64().unwrap_or(0) as usize;
    out["next_cursor"] = json!(page.next("scan_diagnostics", total));
    Ok(out.to_string())
}

async fn run_scan_diagnostic(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let id = args.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| AppError::bad("id is required"))?;
    let pool = &c.st.pool;
    if let Some(name) = args.get("image").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        let bytes = crate::scan_diagnostics::image(pool, &c.st.cfg.data_dir, &c.user.id, id, name)
            .await?
            .ok_or_else(|| AppError::bad(format!("No image \"{name}\" on scan diagnostic {id}. get_scan_diagnostic with the id alone lists its images.")))?;
        if args.get("encoding").and_then(Value::as_str) == Some("base64") {
            use base64::Engine as _;
            return Ok(json!({"id": id, "image": name, "mime": "image/jpeg", "base64": base64::engine::general_purpose::STANDARD.encode(&bytes)}).to_string());
        }
        return Ok(registry::image_answer("image/jpeg", &format!("Scan diagnostic {id}, image {name} ({} bytes).", bytes.len()), &bytes));
    }
    let one = crate::scan_diagnostics::one(pool, &c.user.id, id).await?.ok_or_else(|| AppError::bad(format!("No scan diagnostic {id} on this account. list_scan_diagnostics lists them.")))?;
    Ok(serde_json::to_string_pretty(&one).map_err(anyhow::Error::from)?)
}

async fn run_scan_timings(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let arg = |k: &str| args.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    let filter = crate::scan_timings::Filter { since: arg("since"), model: arg("model"), mode: arg("mode") };
    if filter.mode.as_deref().is_some_and(|m| !crate::scan_timings::MODES.contains(&m)) {
        return Err(AppError::bad("mode is printing or identity"));
    }
    let scope = super::page::scope("scan_timings", &[filter.since.as_deref().unwrap_or(""), filter.model.as_deref().unwrap_or(""), filter.mode.as_deref().unwrap_or("")]);
    let page = super::page::page(args, &scope, 20, 50)?;
    let mut out = crate::scan_timings::summary(&c.st.pool, &c.user.id, &filter, page.offset, page.limit).await?;
    let total = out["records"].as_u64().unwrap_or(0) as usize;
    out["next_cursor"] = json!(page.next(&scope, total));
    Ok(out.to_string())
}

async fn run_scan_photos(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let newest = match args.get("newest") {
        None | Some(Value::Null) => 5,
        Some(v) => v.as_u64().filter(|n| *n <= 20).ok_or_else(|| AppError::bad("newest is a whole number from 0 to 20"))? as i64,
    };
    let mut out = crate::scan_samples::own_summary(&c.st.pool, c.user).await?;
    out["newest"] = json!(crate::scan_samples::newest(&c.st.pool, &c.user.id, newest).await?);
    Ok(out.to_string())
}

async fn run_scan_speed_tests(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let frames = args.get("frames").and_then(Value::as_bool).unwrap_or(false);
    let scope = super::page::scope("scan_speed_tests", &[if frames { "frames" } else { "" }]);
    let page = super::page::page(args, &scope, 3, 20)?;
    let mut out = crate::scan_speed::list(&c.st.pool, &c.user.id, page.offset, page.limit, frames).await?;
    let total = out["count"].as_u64().unwrap_or(0) as usize;
    out["next_cursor"] = json!(page.next(&scope, total));
    Ok(out.to_string())
}

#[allow(unused_variables)]
async fn run_datasets(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    Ok(serde_json::to_string(&crate::datasets::list(pool,&user.id).await?).map_err(anyhow::Error::from)?)
}

#[allow(unused_variables)]
async fn run_dataset(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let mut query=args.as_object().cloned().ok_or_else(||AppError::bad("arguments must be an object"))?;
            let id=query.remove("id").and_then(|v|v.as_str().map(str::to_owned)).filter(|s|!s.is_empty()).ok_or_else(||AppError::bad("id is required"))?;
            // A cursor continues one read; the older offset argument still works.
            let part = |k: &str| query.get(k).map(|v| v.to_string()).unwrap_or_default();
            let scope = super::page::scope("dataset", &[&id, &part("revision"), &part("section"), &part("kind"), &part("entity"), &part("search")]);
            let older = query.get("offset").and_then(Value::as_u64).and_then(|n| usize::try_from(n).ok()).unwrap_or(0);
            let offset = super::page::start(args, &scope, older)?;
            query.remove("cursor");
            query.insert("offset".into(), json!(offset));
            let q:crate::datasets::ReadQuery=serde_json::from_value(Value::Object(query)).map_err(|e|AppError::bad(format!("invalid dataset query: {e}")))?;
            let mut out = crate::datasets::read(pool,&user.id,&id,q).await?;
            if let Some(next) = out["next_offset"].as_u64().and_then(|n| usize::try_from(n).ok()) {
                out["next_cursor"] = json!(super::page::cursor(&scope, next));
            }
            Ok(out.to_string())
        }
}

#[allow(unused_variables)]
async fn run_save_research(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let document = args.get("document").ok_or_else(|| AppError::bad("Missing document."))?;
            let stop_plans = match args.get("stop_plans") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(b)) => *b,
                Some(_) => return Err(AppError::bad("stop_plans must be true or false")),
            };
            // Ask Claude can't apply a change, so it can't archive a plan this way either.
            if stop_plans && !via.may_apply() {
                return Err(AppError::bad("stop_plans isn't available here: they can archive a plan on its page in Yama. Nothing was saved."));
            }
            Ok(crate::deck_research::save_guarded(pool, &user.id, document, stop_plans).await?.to_string())
        }
}

async fn run_track_build(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    changes::track_build(c.st, c.user, c.via, args).await
}

#[allow(unused_variables)]
async fn run_review_research(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let id=arg::text(args,"id")?;
            let op:crate::deck_research::ReviewOp=serde_json::from_value(args.clone()).map_err(|e|AppError::bad(format!("Invalid research review: {e}")))?;
            Ok(serde_json::to_string(&crate::deck_research::review(pool,&user.id,id,&op).await?).map_err(anyhow::Error::from)?)
        }
}

#[allow(unused_variables)]
async fn run_research(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let Some(id) = args.get("id").and_then(Value::as_str) else { return Ok(crate::deck_research::list(pool, &user.id).await?.to_string()); };
            if args.get("build").is_some() && args.get("deck").is_none() { return Err(AppError::bad("build requires deck.")); }
            if args.get("scenario").is_some() && args.get("deck").is_some() { return Err(AppError::bad("Choose a deck or a global scenario.")); }
            let mut report = crate::deck_research::load(pool, &user.id, id).await?;
            if let Some(key) = args.get("deck").and_then(Value::as_str) {
                let decks = report["document"]["decks"].as_array_mut().unwrap();
                decks.retain(|d| d["key"] == key);
                if decks.is_empty() { return Err(AppError::NotFound("research deck")); }
                if let Some(build) = args.get("build").and_then(Value::as_str) {
                    let builds = decks[0]["builds"].as_array_mut().unwrap();
                    builds.retain(|b| b["id"] == build);
                    if builds.is_empty() { return Err(AppError::NotFound("research build")); }
                }
                // A focused read should not carry every other deck's print orders and store
                // searches. The exact chosen acquisition rows remain on the selected builds.
                let names: std::collections::HashSet<String> = report["document"]["decks"][0]["builds"].as_array().unwrap().iter()
                    .flat_map(|b| b["list"].as_str().unwrap_or_default().lines())
                    .filter_map(|line| line.split_once(' ').map(|(_, name)| name.to_string())).collect();
                report["document"]["scenarios"] = json!([]);
                if let Some(checks) = report["document"]["local_checks"].as_object_mut() { checks.retain(|name,_| names.contains(name)); }
                let prefix = format!("swap:{key}:");
                let preferred = format!("deck:{key}");
                if let Some(reviews) = report["reviews"].as_array_mut() { reviews.retain(|r| r["target"].as_str().is_some_and(|t| t==preferred || t.starts_with(&prefix))); }
                if let Some(hashes) = report["target_hashes"].as_object_mut() { hashes.retain(|t,_| t==&preferred || t.starts_with(&prefix)); }
            } else if let Some(scenario) = args.get("scenario").and_then(Value::as_str) {
                let scenarios=report["document"]["scenarios"].as_array_mut().ok_or_else(||AppError::bad("No acquisition scenarios in this report."))?;
                scenarios.retain(|s|s["id"]==scenario);
                if scenarios.is_empty(){return Err(AppError::NotFound("research scenario"));}
                report["document"]["decks"]=json!([]);
                report["document"]["local_checks"]=json!({});
                report["target_hashes"]=json!({});report["reviews"]=json!([]);
            } else if args.get("full").and_then(Value::as_bool)!=Some(true) && !matches!(arg::opt_text(args, "detail", 20)?, Some("full")) {
                for deck in report["document"]["decks"].as_array_mut().unwrap() {
                    if let Some(o)=deck.as_object_mut(){o.retain(|k,_|["key","name","commander","ownership","installed_state","recommended_build","summary","builds"].contains(&k.as_str()));}
                    for build in deck["builds"].as_array_mut().unwrap(){if let Some(o)=build.as_object_mut(){o.retain(|k,_|["id","label","bracket","gameplay_profile","accounting","why","game_changers","prospective"].contains(&k.as_str()));}}
                }
                for deck in report["document"]["decks"].as_array_mut().unwrap(){for build in deck["builds"].as_array_mut().unwrap(){if let Some(profile)=build["gameplay_profile"].as_object_mut(){profile.retain(|key,_|["plan","pace"].contains(&key.as_str()));}}}
                if let Some(scenarios)=report["document"]["scenarios"].as_array_mut(){for scenario in scenarios{if let Some(o)=scenario.as_object_mut(){o.remove("prints");o.remove("buys");}}}
                report["document"]["local_checks"]=json!({});
                // Overview reads need deck preference hashes and any reviewed swaps, not
                // thousands of unrelated swap fingerprints. Focused reads retain exact hashes.
                let reviewed:std::collections::HashSet<String>=report["reviews"].as_array().unwrap().iter().filter_map(|r|r["target"].as_str().map(String::from)).collect();
                if let Some(hashes)=report["target_hashes"].as_object_mut(){hashes.retain(|key,_|key.starts_with("deck:")||reviewed.contains(key));}
                report["view"]=json!("Overview only. Read deck/build or scenario for exact cards; full=true for the complete document.");
            }
            Ok(report.to_string())
        }
}

#[allow(unused_variables)]
async fn run_changes(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    changes_text(pool, user, c.surface, args).await
}

#[allow(unused_variables)]
async fn run_apply_change(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let id = arg::text(args, "id")?;
            change_for(pool, user, c.surface, id).await?;
            let c = changes::apply(st, user, id).await?;
            match (c.status.as_str(), c.error) {
                ("applied", _) => Ok(format!("Applied: {}. {}", c.summary, c.result.and_then(|r| r["label"].as_str().map(String::from)).unwrap_or_default())),
                (_, Some(e)) => Err(AppError::Conflict(format!("Not applied: {e}"))),
                (status, None) => Err(AppError::Conflict(format!("Not applied; the change is {status}."))),
            }
        }
}

#[allow(unused_variables)]
async fn run_discard_change(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let id = arg::text(args, "id")?;
            change_for(pool, user, c.surface, id).await?;
            let c = changes::discard(pool, &user.id, id).await?;
            Ok(format!("Discarded: {}", c.summary))
        }
}

#[allow(unused_variables)]
async fn run_overview(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    super::overview::overview(pool, &user.id, c.surface, args).await
}

#[allow(unused_variables)]
async fn run_deck(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    deck(pool, user, arg::text(args, "deck")?).await
}

#[allow(unused_variables)]
async fn run_plan_deck(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let key = arg::text(args, "key")?;
            match context::build(pool, user, "plan_deck", Some(key)).await {
                // A note deck with no tracked build yet is still a deck plan: say what it has.
                Err(AppError::NotFound(_)) => {
                    let text = super::overview::untracked_note_deck(pool, &user.id, key).await?;
                    if text.is_empty() { Err(AppError::NotFound("plan deck")) } else { Ok(text) }
                }
                other => other,
            }
        }
}

async fn run_plan_history(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let plan = arg::text(args, "plan")?;
    let card = arg::opt_text(args, "card", 200)?;
    crate::plan::history::text(&c.st.pool, &c.user.id, plan, card).await
}

async fn run_record_plan_history(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    use crate::plan::history::{ASKED_MAX, CARDS_MAX, Entry, PlanRef, WHAT_MAX, WHERE_MAX, record};
    let Ctx { st, user, via, .. } = c;
    let entry = Entry {
        on: arg::text_max(args, "on", 10)?.to_string(),
        what: arg::text_max(args, "what", WHAT_MAX)?.to_string(),
        asked: arg::opt_string(args, "asked", ASKED_MAX)?,
        conversation: arg::opt_string(args, "conversation", WHERE_MAX)?,
        work: arg::opt_string(args, "work", WHERE_MAX)?,
        group: arg::opt_string(args, "group", 300)?,
        cards: arg::names(args, "cards", CARDS_MAX)?,
    };
    let op_id = arg::opt_text(args, "op_id", 64)?;
    if let Some(op) = op_id
        && (op.len() < 8 || !op.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
    {
        return Err(AppError::bad("op_id: 8 to 64 letters, digits, - or _"));
    }
    let replaces = arg::opt_text(args, "replaces", 64)?;
    st.limits.deck_writes.check_user(user)?;
    let r = record(&st.pool, &user.id, PlanRef::Named(arg::text(args, "plan")?), &entry, op_id, replaces, via.as_str()).await?;
    let about = match (&r.group, r.cards.is_empty()) {
        (Some(g), true) => format!(" It is about the group \"{g}\"."),
        (Some(g), false) => format!(" It is about the group \"{g}\": {}.", r.cards.join(", ")),
        (None, false) => format!(" It is about {}.", r.cards.join(", ")),
        (None, true) => String::new(),
    };
    Ok(if r.again {
        format!("That is already in {}'s history (entry {}); nothing new was recorded.", r.deck, r.id)
    } else {
        format!(
            "Recorded in {}'s history (plan key {}, entry {}){}.{about} `get_plan_history` reads it; record again with replaces {} to correct it.",
            r.deck,
            r.deck_key,
            r.id,
            replaces.map(|old| format!(", replacing entry {old}")).unwrap_or_default(),
            r.id
        )
    })
}

#[allow(unused_variables)]
async fn run_review_queue(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    review_queue(pool, user, args).await
}

#[allow(unused_variables)]
async fn run_shopping_trip(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let today = match args.get("today").and_then(Value::as_str) {
                Some(d) if crate::plan::model::is_date(d) => d.to_string(),
                Some(d) => return Err(AppError::bad(format!("today: \"{d}\" isn't a YYYY-MM-DD date"))),
                None => chrono::Utc::now().format("%Y-%m-%d").to_string(),
            };
            let going: Option<Vec<String>> = match args.get("stores").filter(|v| !v.is_null()) {
                None => None,
                Some(v) => Some(
                    v.as_array()
                        .and_then(|a| a.iter().map(|x| x.as_str().map(String::from)).collect::<Option<Vec<_>>>())
                        .ok_or_else(|| AppError::bad("stores must be a list of store keys"))?,
                ),
            };
            let bundle = crate::plan::bundle::load_bundle(pool, &user.id).await?;
            if let Some(g) = &going {
                let known: Vec<&str> = bundle["stores"]
                    .as_array()
                    .map(|a| a.iter().filter(|s| s["retired"] != true && s["kind"] != "printer").filter_map(|s| s["key"].as_str()).collect())
                    .unwrap_or_default();
                if let Some(bad) = g.iter().find(|k| !known.contains(&k.as_str())) {
                    return Err(AppError::bad(format!("No store with key \"{bad}\". Their store keys: {}.", known.join(", "))));
                }
            }
            Ok(crate::plan::trip::text(&crate::plan::trip::plan(&bundle, &today, going.as_deref())))
        }
}

#[allow(unused_variables)]
async fn run_shopping_settings(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let bundle = crate::plan::bundle::load_bundle(pool, &user.id).await?;
            Ok(crate::plan::shopping::settings_text(&bundle, &chrono::Utc::now().format("%Y-%m-%d").to_string()))
        }
}

#[allow(unused_variables)]
async fn run_shopping_list(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let today = match args.get("today").and_then(Value::as_str) {
                Some(d) if crate::plan::model::is_date(d) => d.to_string(),
                Some(d) => return Err(AppError::bad(format!("today: \"{d}\" isn't a YYYY-MM-DD date"))),
                None => chrono::Utc::now().format("%Y-%m-%d").to_string(),
            };
            let bundle = crate::plan::bundle::load_bundle(pool, &user.id).await?;
            let mut text = crate::plan::trip::list_text(&bundle, &today);
            // Sealed products along the way only from stores the card trip visits.
            let trip = crate::plan::trip::plan(&bundle, &today, None);
            let on_trip = trip.stops.iter().filter_map(|st| st.store["key"].as_str().map(String::from)).collect();
            let scope = crate::plan::sealed::Scope { going: None, trip: Some(on_trip) };
            text.push_str(&crate::plan::sealed::text(&crate::plan::sealed::view(pool, &user.id, &today, &scope).await?));
            Ok(text)
        }
}

#[allow(unused_variables)]
async fn run_compare_with_friend(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let handle = arg::text(args, "handle")?;
            Ok(crate::sharing::wants::text(&crate::sharing::wants::compare(pool, &user.id, &handle).await?))
        }
}

#[allow(unused_variables)]
async fn run_store_stock(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            let (key, name) = changes::their_store(pool, &user.id, arg::text(args, "store")?).await?;
            let cards: Vec<String> = match args.get("cards").filter(|v| !v.is_null()) {
                Some(v) => v
                    .as_array()
                    .and_then(|a| a.iter().map(|x| x.as_str().map(|s| s.trim().to_string())).collect::<Option<Vec<_>>>())
                    .filter(|c| c.len() <= crate::plan::stock::MAX_CARDS)
                    .ok_or_else(|| AppError::bad("cards must be a list of at most 300 card names"))?,
                None => crate::plan::stock::trip_cards(&crate::plan::bundle::load_bundle(pool, &user.id).await?),
            };
            crate::plan::stock::stock_text(pool, &user.id, &key, &name, &cards).await
        }
}

#[allow(unused_variables)]
async fn run_find_cards(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            find_cards(pool, user, args).await
        }
}

#[allow(unused_variables)]
async fn run_card(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            card(pool, user, args).await
        }
}

async fn run_similar_cards(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    similar_cards(c.st, c.user, args).await
}

#[allow(unused_variables)]
async fn run_price_history(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    {
            price_history(pool, args).await
        }
}

#[allow(unused_variables)]
async fn run_check_list(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    check_list(pool, args).await
}

#[allow(unused_variables)]
async fn run_collection_summary(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    collection_summary(pool, user).await
}

#[allow(unused_variables)]
async fn run_playgroups(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    playgroups(pool, user, args).await
}

/// `list_devices`: the caller's own devices and their builds (`client_builds.rs`), never anyone else's.
async fn run_devices(c: Ctx<'_>, _args: &Value) -> AppResult<String> {
    let devices = crate::client_builds::list(&c.st.pool, &c.user.id).await?;
    let note = if devices.is_empty() { "No device has reported its build yet. Apps and browsers report it from 15 Nov 2026, the next time they use Yama signed in." } else { "Times are UTC." };
    Ok(serde_json::to_string(&json!({"devices": devices, "note": note})).map_err(anyhow::Error::from)?)
}

/// `browse_public_decks`: the Browse page's listing (`sharing::browse::listed`), so the tool and
/// the page can't disagree about what is listed. No account is read, the caller's included.
async fn run_browse_public_decks(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    use crate::sharing::browse::{Filter, PER_PAGE, listed};
    let st = c.st;
    let text = |key: &str, max: usize| arg::opt_text(args, key, max).map(|t| t.map(str::to_string));
    let bracket = match args.get("bracket").filter(|v| !v.is_null()) {
        None => None,
        Some(v) => Some(v.as_i64().filter(|b| (1..=5).contains(b)).ok_or_else(|| AppError::bad("bracket must be a whole number from 1 to 5"))?.to_string()),
    };
    let mut filter = Filter { q: text("search", 1000)?, commander: text("commander", arg::TEXT)?, colors: text("colors", 20)?, bracket, precon: text("precon", arg::TEXT)?, sort: None, page: None };
    // A cursor continues the list these arguments make, and no other.
    let parts = [&filter.q, &filter.commander, &filter.colors, &filter.bracket, &filter.precon].map(|v| v.as_deref().unwrap_or(""));
    let scope = super::page::scope("browse_public_decks", &parts);
    let start = super::page::start(args, &scope, 0)?;
    filter.page = Some((start / PER_PAGE).to_string());
    let found = listed(&st.pool, &filter, PER_PAGE).await?;
    let base = st.cfg.public_url.as_deref().map(|b| b.trim_end_matches('/')).unwrap_or("");
    let decks: Vec<Value> = found
        .decks
        .iter()
        .map(|d| {
            json!({
                "name": d.name,
                "by": format!("@{}", d.handle),
                "commanders": d.commanders,
                "colors": if d.color_identity.is_empty() { "colorless" } else { d.color_identity.as_str() },
                "bracket": d.bracket,
                "cards": d.card_count,
                "saved": d.updated_at.get(..10).unwrap_or(&d.updated_at),
                "started_from": d.precon.as_ref().map(|p| p.name.as_str()),
                "page": format!("{base}/d/{}", d.token),
            })
        })
        .collect();
    let at = super::page::Page { offset: found.page * PER_PAGE, limit: PER_PAGE };
    let total = usize::try_from(found.total).unwrap_or(0);
    Ok(json!({ "total": found.total, "decks": decks, "next_cursor": at.next(&scope, total) }).to_string())
}

#[allow(unused_variables)]
async fn run_games(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    games(pool, user, args).await
}

#[allow(unused_variables)]
async fn run_game(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    game(pool, user, args).await
}

#[allow(unused_variables)]
async fn run_lab_runs(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    lab_runs(pool, user).await
}

#[allow(unused_variables)]
async fn run_lab_run(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    context::build(pool, user, "experiment", Some(arg::text(args, "id")?)).await
}

#[allow(unused_variables)]
async fn run_lab_games(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    lab_games(pool, user, args).await
}

#[allow(unused_variables)]
async fn run_precon(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, via, .. } = c;
    let pool = &st.pool;
    let _ = via;
    precon(pool, user, arg::text(args, "precon")?).await
}

/// The printing a `get_price_history` call names: (Scryfall id, name, set code, collector number).
async fn history_printing(pool: &SqlitePool, args: &Value) -> AppResult<(String, String, String, String)> {
    const COLUMNS: &str = "p.scryfall_id, p.name, p.set_code, p.collector_number";
    let arg = |k: &str| args.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let found: Option<(String, String, String, String)> = if let Some(id) = arg("printing") {
        sqlx::query_as(AssertSqlSafe(format!("SELECT {COLUMNS} FROM printings p WHERE p.scryfall_id = ?"))).bind(id).fetch_optional(pool).await?
    } else if let (Some(set), Some(number)) = (arg("set"), arg("number")) {
        sqlx::query_as(AssertSqlSafe(format!("SELECT {COLUMNS} FROM printings p WHERE p.set_code = lower(?) AND p.collector_number = ? ORDER BY p.lang = 'en' DESC LIMIT 1")))
            .bind(set)
            .bind(number)
            .fetch_optional(pool)
            .await?
    } else if let Some(name) = arg("card") {
        let ids = crate::cards::resolve_names(pool, &[name.to_string()]).await?;
        let Some(oid) = ids.values().next() else { return Err(AppError::bad(format!("Yama doesn't know a card called {name:?}"))) };
        if args.get("cheapest").and_then(Value::as_bool).unwrap_or(false) {
            // As `get_cards` picks it: real paper copies only.
            sqlx::query_as(AssertSqlSafe(format!(
                "SELECT {COLUMNS} FROM printings p JOIN price_latest ps ON ps.scryfall_id = p.scryfall_id
                  WHERE p.oracle_id = ? AND ps.usd IS NOT NULL AND IFNULL(p.digital, 0) = 0 AND {}
                  ORDER BY ps.usd LIMIT 1",
                crate::cards::search::REAL_CARD_SQL
            )))
            .bind(oid)
            .fetch_optional(pool)
            .await?
        } else {
            sqlx::query_as(AssertSqlSafe(format!("SELECT {COLUMNS} FROM printings p JOIN cards c ON c.default_printing = p.scryfall_id WHERE c.oracle_id = ?")))
                .bind(oid)
                .fetch_optional(pool)
                .await?
        }
    } else {
        return Err(AppError::bad("name a card, a printing (Scryfall id), or a set and number"));
    };
    found.ok_or(AppError::NotFound("printing"))
}

/// A printing's market price over time (the `get_price_history` tool): change points, not every day.
async fn price_history(pool: &SqlitePool, args: &Value) -> AppResult<String> {
    let finish = args.get("finish").and_then(Value::as_str).unwrap_or("nonfoil");
    let offset = match finish {
        "nonfoil" => 0,
        "foil" => 1,
        "etched" => 2,
        other => return Err(AppError::bad(format!("finish: {other:?} isn't nonfoil, foil or etched"))),
    };
    // Each source is its own series (migrations 0060, 0065); never a number from two of them.
    let source = args.get("source").and_then(Value::as_str).unwrap_or("tcgplayer");
    let (series, feed, note) = match source {
        "tcgplayer" => (1, crate::prices::SCRYFALL, "Daily market reference prices on the days Yama read them. Not a store quote. A null price means none was listed; gaps are days Yama didn't read. This product uses TCGplayer data but is not endorsed or certified by TCGplayer."),
        "cardkingdom_retail" => (20, crate::prices::mtgjson::CARDKINGDOM, "Card Kingdom's retail price on each day Yama read it, via MTGJSON. Not proof it's in stock today, and not a quote from your stores. A null price means none was listed; gaps are days Yama didn't read."),
        "cardkingdom_buylist" => (23, crate::prices::mtgjson::CARDKINGDOM, "What Card Kingdom was buying near-mint copies for on each day Yama read its buylist, via MTGJSON: what it was paying, not what you'll get. Worse condition pays less. A null price means it wasn't buying; gaps are days Yama didn't read."),
        "manapool" => (26, crate::prices::mtgjson::MANAPOOL, "Mana Pool's lowest listing on each day Yama read it, via MTGJSON. Not a store quote. A null price means nothing was listed; gaps are days Yama didn't read."),
        other => return Err(AppError::bad(format!("source: {other:?} isn't tcgplayer, cardkingdom_retail, cardkingdom_buylist or manapool"))),
    };
    let series = series + offset;
    let days = args.get("days").and_then(Value::as_i64).unwrap_or(90);
    if !(1..=1000).contains(&days) {
        return Err(AppError::bad("days: 1 to 1000"));
    }
    let (id, name, set, number) = history_printing(pool, args).await?;
    let Some(to) = crate::prices::newest_observation(pool, feed).await? else {
        return Ok("No prices from that source have been read yet.".into());
    };
    let label: String = sqlx::query_scalar("SELECT label FROM price_series WHERE id = ?").bind(series).fetch_one(pool).await?;
    let from = to - days + 1;
    let h = crate::prices::history::changes(pool, &id, series, from, to).await?;
    let point = |p: &Option<(String, Option<f64>)>| p.as_ref().map(|(d, v)| json!({"date": d, "price": v}));
    let extreme = |p: &Option<(String, f64)>| p.as_ref().map(|(d, v)| json!({"date": d, "price": v}));
    let out = json!({
        "printing": format!("{name} ({}) #{number}", set.to_uppercase()),
        "scryfall_id": id,
        "series": label,
        "source": source,
        "currency": "USD",
        "finish": finish,
        "from": crate::prices::date_of(from),
        "to": crate::prices::date_of(to),
        "observed_days": h.observed_days,
        "first": point(&h.first),
        "last": point(&h.last),
        "low": extreme(&h.low),
        "high": extreme(&h.high),
        "changes": h.changes.iter().map(|(d, v)| json!({"date": d, "price": v})).collect::<Vec<_>>(),
        "note": note,
    });
    Ok(serde_json::to_string(&out).map_err(anyhow::Error::from)?)
}

fn price(usd: Option<f64>, date: Option<&str>) -> String {
    match (usd, date) {
        (Some(p), Some(d)) => format!("${p:.2} market ({d})"),
        (Some(p), None) => format!("${p:.2} market"),
        _ => "price unknown".into(),
    }
}

fn legality(card: &Card) -> String {
    match card.legalities.get("commander").map(String::as_str) {
        Some("legal") => "legal in Commander".into(),
        Some("banned") => "BANNED in Commander".into(),
        Some(other) => format!("{} in Commander", other.replace('_', " ")),
        None => "Commander legality unknown".into(),
    }
}

fn game_changer(card: &Card) -> String {
    match card.game_changer {
        Some(true) => match crate::brackets::game_changer_category(&card.name) {
            Some(cat) => format!(", Game Changer ({})", cat.label()),
            None => ", Game Changer".into(),
        },
        _ => String::new(),
    }
}

fn identity(ci: &str) -> String {
    if ci.is_empty() { "colorless".into() } else { ci.to_string() }
}

// ── decks ───────────────────────────────────────────────────────────────────

/// The caller's deck by id or (case-insensitive) name. Several matches is a 400 naming them.
pub(super) async fn deck_id(pool: &SqlitePool, owner: &str, wanted: &str) -> AppResult<String> {
    let by_id: Option<String> = sqlx::query_scalar("SELECT id FROM decks WHERE id = ? AND owner_id = ? AND archived = 0").bind(wanted).bind(owner).fetch_optional(pool).await?;
    if let Some(id) = by_id {
        return Ok(id);
    }
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT id, name FROM decks WHERE owner_id = ? AND archived = 0 AND (lower(name) = lower(?1) OR instr(lower(name), lower(?2)) > 0)
         ORDER BY lower(name) = lower(?2) DESC, name LIMIT 10",
    )
    .bind(owner)
    .bind(wanted)
    .fetch_all(pool)
    .await?;
    match rows.as_slice() {
        [] => Err(AppError::NotFound("deck")),
        [(id, _)] => Ok(id.clone()),
        [(id, name), ..] if name.eq_ignore_ascii_case(wanted) => Ok(id.clone()),
        many => Err(AppError::bad(format!("Several decks match \"{wanted}\": {}. Say which.", many.iter().map(|(_, n)| n.as_str()).collect::<Vec<_>>().join(", ")))),
    }
}

pub(super) use crate::decks::card_info;

/// Legality, Game Changers and Reserve List cards for a list, as lines.
pub(super) fn checks(cards: &[DeckCard], info: &HashMap<String, Card>) -> String {
    let v = crate::decks::validate(cards, info);
    let mut out = String::new();
    let _ = writeln!(out, "Cards (commander and main): {}. Color identity: {}.", v.total, identity(&v.color_identity));
    if v.errors.is_empty() {
        out.push_str("Commander checks: no problems found.\n");
    }
    for e in &v.errors {
        let _ = writeln!(out, "Problem: {e}");
    }
    for w in &v.warnings {
        let _ = writeln!(out, "Warning: {w}");
    }
    for p in &v.prerelease {
        let _ = writeln!(out, "Prerelease: {p}");
    }
    match crate::decks::game_changers(cards, info) {
        Some(g) if g.is_empty() => out.push_str("Game Changers: none.\n"),
        Some(g) => {
            let fast = crate::brackets::permanent_fast_mana(&g).len();
            let head = if fast > 0 { format!("{} ({fast} Permanent Fast Mana)", g.len()) } else { g.len().to_string() };
            let labeled: Vec<String> = g
                .iter()
                .map(|n| match crate::brackets::game_changer_category(n) {
                    Some(cat) => format!("{n} [{}]", cat.label()),
                    None => n.clone(),
                })
                .collect();
            let _ = writeln!(out, "Game Changers ({head}): {}", labeled.join(", "));
        }
        None => out.push_str("Game Changers: unknown (the list isn't loaded for every card).\n"),
    }
    match crate::decks::reserved_list(cards, info) {
        Some(r) if r.is_empty() => out.push_str("Reserve List cards: none.\n"),
        Some(r) => {
            let _ = writeln!(out, "Reserve List cards ({}): {}", r.len(), r.join(", "));
        }
        None => out.push_str("Reserve List cards: unknown (the flag isn't loaded for every card).\n"),
    }
    out
}

async fn deck(pool: &SqlitePool, user: &User, wanted: &str) -> AppResult<String> {
    let id = deck_id(pool, &user.id, wanted).await?;
    let mut out = context::build(pool, user, "deck", Some(&id)).await?;
    let version: Option<String> = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ? AND owner_id = ?").bind(&id).bind(&user.id).fetch_one(pool).await?;
    if let Some(v) = version {
        let cards = crate::decks::load_version_cards(pool, &v).await?;
        let info = card_info(pool, &cards).await?;
        out.push('\n');
        out.push_str(&checks(&cards, &info));
        // Both totals, as the deck page shows them (Bryan, 8 Dec 2026: a deck that costs $2,000
        // at its printings may cost $100 at the cheapest).
        let (cheapest, at) = crate::decks::deck_values(pool, &user.id, &id, &cards).await?;
        let _ = writeln!(out, "Market value of the commander and main deck: {}", crate::deck_prices::totals_text(Some(&at), &cheapest));
    }
    out.push_str(&spares_text(&crate::decks::spares::view(pool, &user.id, &id).await?));
    let _ = writeln!(out, "Deck id: {id}");
    Ok(out)
}

/// A deck's swappable spares as lines for `get_deck`.
fn spares_text(s: &crate::decks::spares::Spares) -> String {
    let mut out = String::new();
    let swap_line = |w: &crate::decks::spares::SpareSwap| {
        let mut said = match (&w.out, w.bracket) {
            (Some(o), Some(b)) => format!("for {o} at Bracket {b}"),
            (Some(o), None) => format!("for {o}"),
            (None, Some(b)) => format!("at Bracket {b}"),
            (None, None) => String::new(),
        };
        if let Some(n) = &w.note {
            said = if said.is_empty() { n.clone() } else { format!("{said} ({n})") };
        }
        format!("{said} [{}]", if w.from == "plan" { "plan's bracket bag" } else { "their note" })
    };
    match &s.container_name {
        None => {
            let _ = writeln!(out, "Swappable spares (in the deck box, outside the 100): none set up. move_cards with to_deck_spares puts a card there.");
        }
        Some(box_name) => {
            let _ = writeln!(
                out,
                "Swappable spares (in the deck box, outside the 100; not counted in the list or its checks): {} copies, kept as \"{box_name}\"{}",
                s.copies,
                if s.cards.is_empty() { ", empty" } else { ":" }
            );
            for c in &s.cards {
                let swaps: Vec<String> = c.swaps.iter().map(swap_line).collect();
                let _ = writeln!(
                    out,
                    "- {} {}{}{}",
                    c.qty,
                    c.name,
                    if c.proxies > 0 { format!(" ({} proxy)", c.proxies) } else { String::new() },
                    if swaps.is_empty() { String::new() } else { format!(": {}", swaps.join("; ")) }
                );
            }
        }
    }
    if !s.planned_missing.is_empty() {
        let names: Vec<String> = s.planned_missing.iter().map(|m| format!("{} ({})", m.name, m.swaps.iter().map(swap_line).collect::<Vec<_>>().join("; "))).collect();
        let _ = writeln!(out, "The plan's bracket bags name these, not in the swappable spares: {}", names.join(", "));
    }
    out
}

async fn check_list(pool: &SqlitePool, args: &Value) -> AppResult<String> {
    let text = args.get("list").and_then(Value::as_str).ok_or_else(|| AppError::bad("list is missing"))?;
    let first = args.get("first_is_commander").and_then(Value::as_bool).unwrap_or(true);
    // The reader the `/check` page uses for a list nobody has saved (list_check.rs).
    let crate::list_check::Read { cards, unknown, info } = crate::list_check::read(pool, text, first).await?;
    let parsed = crate::decks::ParseResult { cards, unknown };
    let mut out = String::new();
    let commanders: Vec<&str> = parsed.cards.iter().filter(|c| c.board == Board::Commander).map(|c| c.name.as_str()).collect();
    let _ = writeln!(out, "Commander: {}", if commanders.is_empty() { "none found".into() } else { commanders.join(" and ") });
    out.push_str(&checks(&parsed.cards, &info));
    if !parsed.unknown.is_empty() {
        let _ = writeln!(out, "Names Yama doesn't know (not counted): {}", parsed.unknown.join(", "));
    }
    Ok(out)
}

// ── cards ───────────────────────────────────────────────────────────────────

/// One card of a search as data. A price that isn't recorded is null, never 0, beside the date
/// Yama read it and found none (null too when the printing was never read).
fn search_row(c: &SearchCard, history: Option<&crate::cards::history::PrintingHistory>) -> Value {
    let card = &c.card;
    let mut row = json!({
        "name": card.name,
        "mana_cost": card.mana_cost,
        "type_line": card.type_line,
        "color_identity": card.color_identity,
        "commander": card.legalities.get("commander"),
        "game_changer": card.game_changer,
        "game_changer_category": card.game_changer.filter(|&g| g).and_then(|_| crate::brackets::game_changer_category(&card.name).map(|cat| cat.label())),
        "reserved": card.reserved,
        "printing_history": history,
        "edhrec_rank": card.edhrec_rank,
        "price_usd": c.usd,
        "price_date": c.price_date,
        "owned": c.owned,
        "owned_in": c.owned_in,
    });
    rating_fields(&mut row, card.rating.as_ref());
    row
}

/// A card's rating as the tools give it, flat beside the card's other fields: `rating` (0–100,
/// null when unrated), `tier`, `rating_status` (rated, new, unranked or prerelease),
/// `rating_why`, and for new cards `looks_playable` and `weeks_out`, for a card not out yet
/// `releases_on`, and for one under six months out or not out yet its look-alike `estimate`.
/// Nothing for a card the rating leaves out.
pub(super) fn rating_fields(row: &mut Value, mark: Option<&crate::rating::Mark>) {
    let (Some(o), Some(m)) = (row.as_object_mut(), mark) else { return };
    o.insert("rating".into(), json!(m.rating));
    o.insert("tier".into(), json!(m.tier));
    o.insert("rating_status".into(), json!(m.status));
    o.insert("rating_why".into(), json!(m.why));
    if m.status != "rated" {
        o.insert("looks_playable".into(), json!(m.looks_playable));
    }
    if m.status == "new" || m.status == "unranked" {
        o.insert("weeks_out".into(), json!(m.weeks_out));
    }
    if let Some(d) = &m.releases_on {
        o.insert("releases_on".into(), json!(d));
    }
    if let Some(e) = m.estimate {
        o.insert("estimate".into(), json!(e));
    }
}

/// The rating note every answer that carries ratings ends with.
pub(super) const RATING_NOTE: &str = "rating (0-100) is Yama's card rating: how much players want the card in the decks that can run it, from Scryfall's EDHREC rank, color identity and market price, Commander Spellbook's combos of two or three cards that decks really run and the public commander records (tiers: top 80, strong 68, playable 55). A card under 16 weeks out (rating_status new) has its rank read for its age; looks_playable marks one whose rank points into the top 5,000. A card not out yet or not ranked yet has no rating but an estimate from the established cards it plays most like (looks_playable at 55 or more); a new card's estimate is read into its rating, and a rated card under six months out has it beside its rating, which it doesn't change. For a card under six months out, rating_why also says when Card Kingdom is buying it: its best nonfoil buylist offer that day, read through MTGJSON, a sign of demand that isn't part of the rating or a quote; saying nothing means no offer on file, not that it won't buy. A card made for one kind of deck (Elves, equipment) may say in rating_why what it rates in those decks: read partly against how often they are played, and beside the rating too. It is demand, not a test of strength, and it doesn't know the deck.";

async fn find_cards(pool: &SqlitePool, user: &User, args: &Value) -> AppResult<String> {
    let query = arg::text_max(args, "query", 1000)?;
    let order = arg::opt_text(args, "order", 20)?;
    // "cmc" is Scryfall's word for mv and has always been taken.
    if let Some(o) = order.filter(|o| !["name", "mv", "cmc", "edhrec", "rating", "color", "usd", "usd_asc", "released", "released_asc"].contains(o)) {
        return Err(AppError::bad(format!("order: \"{o}\" isn't name, mv, edhrec, rating, color, usd, usd_asc, released or released_asc")));
    }
    // The search pages by sixty. A cursor continues one search; the older page argument still
    // works, and out of range it is the nearest page, as it always was (a page 0 is an easy slip).
    const PAGE: usize = 60;
    let scope = super::page::scope("find_cards", &[query, order.unwrap_or("name")]);
    let older = (args.get("page").and_then(Value::as_u64).unwrap_or(1).clamp(1, 1000) as usize - 1) * PAGE;
    let page = u32::try_from(super::page::start(args, &scope, older)? / PAGE + 1).ok().filter(|p| *p <= 1000).ok_or_else(|| AppError::bad("cursor is out of range"))?;
    let r = crate::cards::search(pool, &user.id, query, order, page).await?;
    let shown = (r.page as usize - 1) * r.page_size as usize + r.cards.len();
    let more = usize::try_from(r.total).is_ok_and(|total| shown < total) && !r.cards.is_empty();
    let ids: Vec<&str> = r.cards.iter().map(|c| c.card.oracle_id.as_str()).collect();
    let histories = crate::cards::history::printing_history(pool, &ids).await?;
    let out = json!({
        "query": query,
        "total": r.total,
        "cards": r.cards.iter().map(|c| search_row(c, histories.get(&c.card.oracle_id))).collect::<Vec<_>>(),
        "next_cursor": more.then(|| super::page::cursor(&scope, shown)),
        "note": format!("price_usd is a market reference dated by price_date, not a store quote. A null price is unknown, never zero; a date beside it is the day Yama read the price and found none. commander is Scryfall's Commander legality as of Yama's last card import. owned counts their copies. reserved: on Wizards' Reserve List, which Wizards has promised never to reprint (null: not loaded). printing_history counts paper printings made for play (no Arena or MTGO, gold-bordered or other memorabilia), the first and last out, and next: one announced for a later date. It says what was printed, not whether a card is in print now. {RATING_NOTE}"),
    });
    Ok(out.to_string())
}

/// Cards like a card, cards like it for a deck, or cards that fit a deck (`crate::similar`).
async fn similar_cards(st: &AppState, user: &User, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let limit = arg::int(args, "limit", crate::similar::SHOWN as i64, 1, crate::similar::MOST as i64)? as usize;
    let deck = match arg::opt_text(args, "deck", 200)? {
        Some(wanted) => Some(deck_id(pool, &user.id, wanted).await?),
        None => None,
    };
    let max_usd = arg::opt_number(args, "max_usd")?.flatten();
    if max_usd.is_some_and(|usd| usd <= 0.0) {
        return Err(AppError::bad("max_usd has to be more than zero."));
    }
    let mut for_deck = json!({});
    let (name, yours, others, deck) = match (arg::opt_text(args, "card", 200)?, deck) {
        (Some(_), _) if max_usd.is_some() => return Err(AppError::bad("max_usd is for a deck on its own, not for cards like one.")),
        (Some(name), deck) => {
            let ids = crate::cards::resolve_names(pool, &[name.to_string()]).await?;
            let Some(oid) = ids.get(name) else {
                let near = near_names(pool, name).await?;
                return Err(AppError::bad(format!("Yama doesn't know the card \"{name}\".{}", if near.is_empty() { String::new() } else { format!(" Close: {}.", near.join(", ")) })));
            };
            let known: String = sqlx::query_scalar("SELECT name FROM cards WHERE oracle_id = ?").bind(oid).fetch_one(pool).await?;
            let (found, deck) = crate::similar::similar(st, &user.id, oid, deck.as_deref(), limit).await?;
            (Some(known), similar_rows(&found.yours), similar_rows(&found.others), deck)
        }
        (None, Some(id)) => {
            let (found, deck) = crate::similar::fits(st, &user.id, &id, limit, max_usd).await?;
            let has = crate::similar::cuts::read(st, &user.id, &id).await?;
            for_deck = json!({
                "jobs": has.jobs.iter().map(|j| json!({"job": j.job, "count": j.count, "usual": [j.low, j.typical, j.high], "cards": j.cards})).collect::<Vec<_>>(),
                "could_come_out": has.cuts.iter().map(|c| json!({
                    "name": c.found.hit.card.name,
                    "why": c.why,
                    "little_in_common": c.little,
                    "shares": c.found.shares,
                    "rating": c.found.hit.card.rating.as_ref().and_then(|m| m.rating),
                    "rated_above": c.rated_above,
                    "of": c.of,
                })).collect::<Vec<_>>(),
                "combos_known": has.combos_known,
                "whole_deck": has.whole,
                "staples": similar_rows(&found.staples), "bracket": found.bracket, "no_game_changers": found.no_game_changers,
            });
            (None, similar_rows(&found.yours), similar_rows(&found.others), Some(deck))
        }
        (None, None) => return Err(AppError::bad("Give a card, a deck, or both.")),
    };
    let mut out = json!({
        "card": name,
        "deck": deck.map(|d| d.name),
        "yours": yours,
        "others": others,
        "note": format!("yours have a free copy: a real one no deck holds, in its box or its swappable spares (free counts them). closeness (0 to 1) compares Scryfall's role tags and the rules text, so read both cards before calling one a replacement; same_card is the same words, colors, cost, type and size under another name. For a deck, order is by how much of what the deck is about a card has, with the card rating: shares names it and how many of the deck's cards have it, most_like the deck's closest cards. staples are strong in most decks of its colors, not picked for this one. bracket is the deck's own, else the least its Game Changers allow; Game Changers that would pass it are left out, all of them when no_game_changers. jobs counts the deck's lands and its nonland cards by role tag; usual is the 25th, 50th and 75th percentile of decks in its colors (Playgroup.gg deck template, read 30 Dec 2026, CC BY 4.0: credit it), and outside that isn't wrong. could_come_out is its cards rated lowest for how little they share with the rest, likeliest first (why: apart, little in common and none of the usual jobs; crowded, more of a job than usual; weaker, neither): in published upgrade guides about six of the first ten were really cut. Cards of combos the deck has are left out, unless combos_known is false: then check before cutting a piece. Both are empty of advice when whole_deck is false (under 95 cards). None of this is from results. price_usd is the default printing (another when that has none), cheapest_usd the cheapest paper printing in any finish: market references with their dates, not store quotes; null is unknown, never zero. {RATING_NOTE}"),
    });
    if let (Some(out), Value::Object(more)) = (out.as_object_mut(), for_deck) {
        out.extend(more);
    }
    Ok(out.to_string())
}

fn similar_rows(found: &[crate::similar::Found]) -> Vec<Value> {
    found
        .iter()
        .map(|f| {
            let mut row = search_row(&f.hit, None);
            if let Some(o) = row.as_object_mut() {
                o.remove("printing_history");
                o.insert("free".into(), json!(f.free));
                if let Some(c) = f.closeness {
                    o.insert("closeness".into(), json!(c));
                    o.insert("same_card".into(), json!(f.same));
                }
                if !f.like.is_empty() {
                    o.insert("most_like".into(), json!(f.like));
                }
                if !f.shares.is_empty() {
                    o.insert("shares".into(), json!(f.shares));
                }
                if let Some(usd) = f.cheapest_usd {
                    o.insert("cheapest_usd".into(), json!(usd));
                    o.insert("cheapest_date".into(), json!(f.cheapest_date));
                }
            }
            row
        })
        .collect()
}

/// `get_cards`' line on a card's rating: the number and tier, the reason, and the inputs.
fn rating_line(r: &crate::rating::Row) -> String {
    let tier = r.tier.as_deref().map(|t| format!(", {}", crate::rating::tier_word(t))).unwrap_or_default();
    let head = match (r.status.as_str(), r.rating) {
        ("prerelease", _) => "Rating: none yet".to_string(),
        (_, Some(v)) => format!("Rating (Yama's, 0-100): {v:.1}{tier}{}", if r.provisional { ", provisional (under six months out)" } else { "" }),
        _ => "Rating: none yet".to_string(),
    };
    let mut line = format!("{head}. {}", r.why);
    // The reason ends with the offer, so this follows it.
    if r.ck_offer_usd.is_some() {
        line.push_str(" That is its best nonfoil buylist offer, through MTGJSON: beside the rating, not part of it.");
    }
    if r.looks_playable {
        line.push_str(if r.rating.is_some() { " Looks playable: read for its age, its rank points into the top 5,000." } else { " Looks playable: its estimate is 55 or more." });
    }
    if let Some(e) = r.estimate {
        let near: Vec<String> = r.looks_like.iter().flatten().map(|l| format!("{} ({:.2} close, rated {:.1})", l.name, l.closeness, l.rating)).collect();
        line.push_str(&format!(" Look-alike estimate {e:.1}{}.", if near.is_empty() { String::new() } else { format!("; closest established cards: {}", near.join(", ")) }));
    }
    // The reason says it when it is clearly more than the rating.
    if let (Some(theme), Some(inside)) = (&r.theme, r.theme_rating) {
        line.push_str(&if r.theme_words().is_some() {
            format!(" That theme is Scryfall's role tag {theme}, and its number is beside the rating, not part of it.")
        } else {
            format!(" In {} (Scryfall's role tag {theme}) it rates {inside:.1}: beside the rating, not part of it.", crate::rating::theme::decks_words(theme))
        });
    }
    if let (Some(share), Some(read)) = (r.play_share, r.read_rank) {
        let price = match (r.price_usd, &r.price_date) {
            (Some(p), Some(d)) => format!("${p:.2} (cheapest paper printing, Scryfall market, {d})"),
            (Some(p), None) => format!("${p:.2} (cheapest paper printing)"),
            _ => "none recorded (read as $0.50)".into(),
        };
        line.push_str(&format!(
            " Inputs: play share {:.1}% read at rank {read}; price {price}; {} popular combos (two or three cards, Commander Spellbook); {} precon printings; {}.",
            share * 100.0,
            r.combos,
            r.precon_printings,
            r.method
        ));
    }
    line.push('\n');
    line
}

/// Close names for one Yama doesn't know, for "did you mean": the whole name inside a longer one,
/// else cards sharing one of its longer words (so a typo in one word still finds it).
pub(super) async fn near_names(pool: &SqlitePool, name: &str) -> AppResult<Vec<String>> {
    let clean = name.trim().replace(['%', '_'], "");
    let mut out: Vec<String> = sqlx::query_scalar("SELECT name FROM cards WHERE name LIKE ? ORDER BY length(name) LIMIT 5").bind(format!("%{clean}%")).fetch_all(pool).await?;
    for word in clean.split_whitespace().filter(|w| w.chars().count() >= 4).take(4) {
        if out.len() >= 5 {
            break;
        }
        let more: Vec<String> = sqlx::query_scalar("SELECT name FROM cards WHERE name LIKE ? ORDER BY edhrec_rank IS NULL, edhrec_rank LIMIT 5").bind(format!("%{word}%")).fetch_all(pool).await?;
        for n in more {
            if out.len() < 5 && !out.contains(&n) {
                out.push(n);
            }
        }
    }
    Ok(out)
}

async fn card(pool: &SqlitePool, user: &User, args: &Value) -> AppResult<String> {
    let names: Vec<String> = args
        .get("names")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty() && s.len() <= 200).collect())
        .unwrap_or_default();
    if names.is_empty() {
        return Err(AppError::bad("names is missing"));
    }
    if names.len() > MAX_NAMES {
        return Err(AppError::bad(format!("at most {MAX_NAMES} names at a time")));
    }
    let with_rulings = args.get("rulings").and_then(Value::as_bool).unwrap_or(false);
    let ids = crate::cards::resolve_names(pool, &names).await?;
    let found: Vec<&str> = ids.values().map(String::as_str).collect();
    let histories = crate::cards::history::printing_history(pool, &found).await?;
    let items = crate::collection::items_for_owner(pool, &user.id).await?;
    let mut out = String::new();
    for name in &names {
        let Some(oid) = ids.get(name) else {
            let near = near_names(pool, name).await?;
            let _ = writeln!(
                out,
                "## {name}\nYama doesn't know this name.{}\n",
                if near.is_empty() { String::new() } else { format!(" Close: {}.", near.join(", ")) }
            );
            continue;
        };
        let Some(card) = sqlx::query_as::<_, Card>(AssertSqlSafe(format!("SELECT {CARD_COLUMNS} FROM cards WHERE oracle_id = ?"))).bind(oid).fetch_optional(pool).await? else {
            continue;
        };
        let _ = writeln!(out, "## {} {}", card.name, card.mana_cost.as_deref().unwrap_or(""));
        let _ = writeln!(out, "{} (mana value {})", card.type_line, card.cmc);
        if !card.oracle_text.is_empty() {
            let _ = writeln!(out, "{}", card.oracle_text);
        }
        if let (Some(p), Some(t)) = (&card.power, &card.toughness) {
            let _ = writeln!(out, "{p}/{t}");
        }
        if let Some(l) = &card.loyalty {
            let _ = writeln!(out, "Loyalty {l}");
        }
        let rank = card.edhrec_rank.map(|r| format!(", EDHREC rank {r}")).unwrap_or_default();
        let _ = writeln!(out, "Color identity {}; {}{}{}", identity(&card.color_identity), legality(&card), game_changer(&card), rank);
        match card.reserved {
            Some(true) => out.push_str("Reserve List: yes. Wizards has promised never to reprint it.\n"),
            Some(false) => out.push_str("Reserve List: no.\n"),
            None => out.push_str("Reserve List: not loaded on this server yet.\n"),
        }
        if let Some(h) = histories.get(oid) {
            let _ = writeln!(out, "Printings (paper, made for play): {}", crate::cards::history::history_text(h));
        }
        if let Some(r) = crate::rating::row_for(pool, oid).await? {
            out.push_str(&rating_line(&r));
        }
        let latest: Option<(Option<f64>, String, String, String)> = sqlx::query_as(
            "SELECT COALESCE(ps.usd, ps.usd_foil, ps.usd_etched), ps.date, p.set_name, p.collector_number
             FROM printings p JOIN price_latest ps ON ps.scryfall_id = p.scryfall_id
             WHERE p.scryfall_id = ?",
        )
        .bind(card.default_printing.as_deref().unwrap_or(""))
        .fetch_optional(pool)
        .await?;
        // The same copies a deck's cheapest total counts, so the two agree.
        let cheapest: Option<(f64, String, String, String)> = sqlx::query_as(AssertSqlSafe(format!(
            "SELECT ps.usd, ps.date, p.set_name, p.collector_number FROM printings p JOIN price_latest ps ON ps.scryfall_id = p.scryfall_id
             WHERE p.oracle_id = ? AND ps.usd IS NOT NULL AND IFNULL(p.digital, 0) = 0 AND {}
             ORDER BY ps.usd LIMIT 1",
            crate::cards::search::REAL_CARD_SQL
        )))
        .bind(oid)
        .fetch_optional(pool)
        .await?;
        match latest {
            Some((usd, date, set, num)) => {
                let _ = writeln!(out, "Price (Scryfall market, default printing: {set} #{num}): {}", price(usd, Some(&date)));
                if let Some(day) = crate::prices::day_of(&date) {
                    let then = crate::prices::history::history(pool, card.default_printing.as_deref().unwrap_or(""), day - 30, day - 30).await?;
                    if let Some(p) = then.first().filter(|p| p.usd.is_some() || p.usd_foil.is_some() || p.usd_etched.is_some()) {
                        let _ = writeln!(out, "30 days ago: {}", price(p.usd.or(p.usd_foil).or(p.usd_etched), Some(&p.date)));
                    }
                }
            }
            None => out.push_str("Price: unknown (none recorded)\n"),
        }
        if let Some((usd, date, set, num)) = cheapest {
            let _ = writeln!(out, "Cheapest printing: {set} #{num}, {}", price(Some(usd), Some(&date)));
        }
        let mine: Vec<_> = items.iter().filter(|i| i.oracle_id.as_deref() == Some(oid.as_str()) && i.qty > 0).collect();
        if mine.is_empty() {
            out.push_str("They own: none\n");
        } else {
            let places: Vec<String> = mine
                .iter()
                .map(|i| {
                    format!(
                        "{} from {} #{}{}{}",
                        i.qty,
                        i.set_name.as_deref().unwrap_or("an unknown set"),
                        i.collector_number.as_deref().unwrap_or("?"),
                        if i.proxy { " (proxy)" } else { "" },
                        i.container_name.as_deref().map(|n| format!(" in {n}")).unwrap_or_else(|| " (not in a binder or deck box)".into())
                    )
                })
                .collect();
            let _ = writeln!(out, "They own: {}", places.join("; "));
        }
        if with_rulings {
            let rulings: Vec<(String, String)> =
                sqlx::query_as("SELECT published_at, comment FROM rulings WHERE oracle_id = ? ORDER BY published_at, rowid").bind(oid).fetch_all(pool).await?;
            for (date, text) in rulings {
                let _ = writeln!(out, "Ruling ({date}): {text}");
            }
        }
        out.push('\n');
    }
    Ok(out)
}

// ── lab and precons ─────────────────────────────────────────────────────────

async fn lab_runs(pool: &SqlitePool, user: &User) -> AppResult<String> {
    let rows: Vec<(String, String, String, i64, i64, String)> = sqlx::query_as(
        "SELECT id, name, status, games_done, games_total, created_at FROM lab_experiments WHERE owner_id = ? ORDER BY created_at DESC LIMIT 30",
    )
    .bind(&user.id)
    .fetch_all(pool)
    .await?;
    if rows.is_empty() {
        return Ok("No lab experiments yet.".into());
    }
    let mut out = String::from("Their lab experiments, newest first:\n");
    for (id, name, status, done, total, created) in rows {
        let _ = writeln!(out, "- {} ({status}, {done} of {total} games, made {}) id {id}", clip(&name, 120), created.get(..10).unwrap_or(&created));
    }
    Ok(out)
}

/// The Collection page's totals and container tiles, without the tiles' art.
async fn collection_summary(pool: &SqlitePool, user: &User) -> AppResult<String> {
    let summary = crate::collection::summary_for(pool, &user.id).await?;
    let mut containers = serde_json::to_value(crate::collection::containers_for(pool, &user.id).await?).map_err(anyhow::Error::from)?;
    for c in containers.as_array_mut().into_iter().flatten() {
        if let Some(o) = c.as_object_mut() {
            o.remove("art");
            o.remove("artist");
            // "Big box › Bulk Basic › Plains": the path as one string, as the tools take it.
            let path: Vec<String> = o.get("path").and_then(|p| serde_json::from_value(p.clone()).ok()).unwrap_or_default();
            o.insert("path".into(), json!(path.join(crate::collection::sections::SHOWN)));
        }
    }
    let out = json!({
        "totals": summary,
        "containers": containers,
        "note": "Market values are dated market references, not store or buylist offers. Loose copies are in no container. Containers are in tree order; a tool takes a section by its path with / (\"Big box/Bulk Basic\").",
    });
    Ok(out.to_string())
}

/// Takes account and member ids out of a games or stats answer before it goes to an assistant: it
/// gets names, never the ids behind other people. Stats keys (`u:<account>`, `m:<member>`) become
/// `you` or `player-N`, the same alias everywhere in one answer, so head-to-head still lines up.
fn without_people_ids(v: &mut Value, me: &str) {
    fn walk(v: &mut Value, me: &str, aliases: &mut HashMap<String, String>) {
        match v {
            Value::Object(o) => {
                for k in ["user_id", "member_id", "owner_id", "created_by", "deck_version_id"] {
                    o.remove(k);
                }
                for (k, x) in o.iter_mut() {
                    if let ("key" | "a" | "b", Value::String(id)) = (k.as_str(), &*x) {
                        if id.starts_with("u:") || id.starts_with("m:") {
                            let alias = if id.strip_prefix("u:") == Some(me) {
                                "you".to_string()
                            } else {
                                let n = aliases.len() + 1;
                                aliases.entry(id.clone()).or_insert_with(|| format!("player-{n}")).clone()
                            };
                            *x = Value::String(alias);
                            continue;
                        }
                    }
                    walk(x, me, aliases);
                }
            }
            Value::Array(a) => a.iter_mut().for_each(|x| walk(x, me, aliases)),
            _ => {}
        }
    }
    walk(v, me, &mut HashMap::new());
}

/// Drops every null field, for a list whose rows are mostly empty optional fields.
fn without_nulls(v: &mut Value) {
    match v {
        Value::Object(o) => {
            o.retain(|_, x| !x.is_null());
            o.values_mut().for_each(without_nulls);
        }
        Value::Array(a) => a.iter_mut().for_each(without_nulls),
        _ => {}
    }
}

/// The Playgroup page: the groups, or one group's stats. Join codes and account ids stay out: an
/// assistant has no use for them, and a join code lets anyone in.
async fn playgroups(pool: &SqlitePool, user: &User, args: &Value) -> AppResult<String> {
    let id = args.get("id").and_then(Value::as_str).map(str::trim).filter(|i| !i.is_empty());
    let out = match id {
        Some(id) => {
            let mut stats = serde_json::to_value(crate::playgroups::stats_for(pool, &user.id, id).await?).map_err(anyhow::Error::from)?;
            without_people_ids(&mut stats, &user.id);
            stats
        }
        None => {
            let mut groups = serde_json::to_value(crate::playgroups::groups_for(pool, &user.id).await?).map_err(anyhow::Error::from)?;
            for g in groups.as_array_mut().into_iter().flatten() {
                let Some(o) = g.as_object_mut() else { continue };
                o.remove("join_code");
                let owner = o.remove("owner_id");
                o.insert("yours".into(), json!(owner.as_ref().and_then(Value::as_str) == Some(user.id.as_str())));
                for m in o.get_mut("members").and_then(Value::as_array_mut).into_iter().flatten() {
                    if let Some(m) = m.as_object_mut() {
                        let is_you = m.get("user_id").and_then(Value::as_str) == Some(user.id.as_str());
                        let guest = m.get("user_id").is_none_or(Value::is_null);
                        m.remove("id");
                        m.remove("user_id");
                        m.remove("guest_name");
                        m.insert("guest".into(), json!(guest));
                        if is_you {
                            m.insert("you".into(), json!(true));
                        }
                    }
                }
            }
            groups
        }
    };
    Ok(serde_json::to_string(&out).map_err(anyhow::Error::from)?)
}

/// Games one `list_games` answer lists unless `limit` asks for more (the page itself holds 50).
const GAMES_PAGE: usize = 10;

/// One of the playgroups the caller owns or is a member of (`playgroups::is_member`'s rule), by
/// id or name: (id, name).
async fn their_playgroup(pool: &SqlitePool, owner: &str, wanted: &str) -> AppResult<(String, String)> {
    let all: Vec<(String, String)> =
        sqlx::query_as("SELECT DISTINCT p.id, p.name FROM playgroups p LEFT JOIN playgroup_members m ON m.playgroup_id = p.id WHERE p.owner_id = ? OR m.user_id = ? ORDER BY p.name, p.id")
            .bind(owner)
            .bind(owner)
            .fetch_all(pool)
            .await?;
    if let Some(group) = all.iter().find(|(id, name)| id == wanted || name.eq_ignore_ascii_case(wanted)) {
        return Ok(group.clone());
    }
    let near: Vec<&(String, String)> = all.iter().filter(|(_, name)| name.to_lowercase().contains(&wanted.to_lowercase())).collect();
    match near.as_slice() {
        [one] => Ok((*one).clone()),
        _ => Err(AppError::bad(format!(
            "They are in no playgroup called \"{wanted}\". Theirs: {}.",
            if all.is_empty() { "none yet".into() } else { all.iter().take(40).map(|(_, name)| name.as_str()).collect::<Vec<_>>().join(", ") }
        ))),
    }
}

/// The Game history page's list (`games::history_page`), same search and filter.
async fn games(pool: &SqlitePool, user: &User, args: &Value) -> AppResult<String> {
    use crate::games::{HistoryFilter, HistoryOrder, HistoryParams};
    let word = |key: &str| args.get(key).and_then(Value::as_str).map(str::trim).filter(|w| !w.is_empty());
    let filter = match word("filter") {
        None | Some("all") => HistoryFilter::All,
        Some("unfinished") => HistoryFilter::Unfinished,
        Some("unnamed") => HistoryFilter::Unnamed,
        Some(_) => return Err(AppError::bad("filter is all, unfinished or unnamed")),
    };
    let order = match word("order") {
        None | Some("newest") => HistoryOrder::Newest,
        Some("oldest") => HistoryOrder::Oldest,
        Some(_) => return Err(AppError::bad("order is newest or oldest")),
    };
    let offset = match args.get("offset") {
        None | Some(Value::Null) => 0,
        Some(v) => v.as_u64().and_then(|n| u32::try_from(n).ok()).ok_or_else(|| AppError::bad("offset is a whole number"))?,
    };
    let limit = match args.get("limit") {
        None | Some(Value::Null) => GAMES_PAGE,
        Some(v) => v.as_u64().filter(|n| (1..=50).contains(n)).ok_or_else(|| AppError::bad("limit is a whole number from 1 to 50"))? as usize,
    };
    let q = word("search").unwrap_or("").to_string();
    let playgroup = match arg::opt_text(args, "playgroup", arg::TEXT)? {
        Some(wanted) => Some(their_playgroup(pool, &user.id, wanted).await?.0),
        None => None,
    };
    // A cursor continues one search; the older offset argument still works. The playgroup is
    // part of the search only when one is given, so a cursor handed out before the argument
    // existed still continues its list.
    let scope = {
        let mut searched = vec![word("filter").unwrap_or("all"), word("order").unwrap_or("newest"), q.as_str()];
        if let Some(group) = &playgroup {
            searched.push(group.as_str());
        }
        super::page::scope("games", &searched)
    };
    let offset = u32::try_from(super::page::start(args, &scope, offset as usize)?).map_err(|_| AppError::bad("cursor is out of range"))?;
    let summary = arg::summary(args)?;
    let page = crate::games::history_page(pool, &user.id, HistoryParams { filter, order, q, offset, playgroup }).await?;
    // The page holds up to 50 games; a smaller limit hands out part of it and says where to go on.
    let more = page.has_more || page.games.len() > limit;
    let mut out = serde_json::to_value(&page).map_err(anyhow::Error::from)?;
    without_people_ids(&mut out, &user.id);
    if let Some(games) = out["games"].as_array_mut() {
        games.truncate(limit);
    }
    // A seat or a game says only what was recorded: an absent field is one nobody filled in.
    without_nulls(&mut out);
    // A guest's name is already the seat's display name.
    for game in out["games"].as_array_mut().into_iter().flatten() {
        for seat in game["seats"].as_array_mut().into_iter().flatten() {
            if let Some(seat) = seat.as_object_mut() {
                if seat.get("guest_name").is_some() && seat.get("guest_name") == seat.get("display_name") {
                    seat.remove("guest_name");
                }
            }
        }
    }
    if summary {
        // One short row a game: when, how it ended, who won and who played what.
        for game in out["games"].as_array_mut().into_iter().flatten() {
            let seats = game["seats"].as_array().cloned().unwrap_or_default();
            let name = |seat: &Value| seat["display_name"].as_str().unwrap_or("?").to_string();
            let winner = game["winner_seat"].as_i64().and_then(|w| seats.iter().find(|s| s["seat"].as_i64() == Some(w))).map(name);
            let players: Vec<String> = seats.iter().map(|s| match s["commander_name"].as_str() {
                Some(commander) => format!("{} ({commander})", name(s)),
                None => name(s),
            }).collect();
            // A game of a match says which: "game 2 of 3".
            let in_match = game["match_game"].as_i64().zip(game["match_best_of"].as_i64()).map(|(n, of)| format!("game {n} of {of}"));
            *game = json!({"id": game["id"], "started_at": game["started_at"], "status": game["status"], "format": game["format"], "match": in_match, "match_id": game["match_id"], "turns": game["turns"], "winner": winner, "players": players});
        }
        without_nulls(&mut out);
    }
    // A page of full rows that would be too long is a shorter page; the cursor says where it stopped.
    let mut rows = out["games"].take().as_array().cloned().unwrap_or_default();
    let more = super::page::fit(&mut rows, super::page::PAGE_BUDGET) || more;
    let listed = rows.len();
    out["games"] = Value::Array(rows);
    out["has_more"] = json!(more);
    if more {
        out["next_offset"] = json!(u64::from(offset) + listed as u64);
        out["next_cursor"] = json!(super::page::cursor(&scope, offset as usize + listed));
    }
    if page.games.is_empty() {
        out["note"] = json!("No games match. Games logged on a phone that hasn't synced yet aren't here.");
    }
    Ok(out.to_string())
}

/// One game as its page shows it (`games::game_detail`); the event log only when asked.
async fn game(pool: &SqlitePool, user: &User, args: &Value) -> AppResult<String> {
    const MAX_EVENTS: usize = 500;
    /// An online game's log can run to thousands of lines; the end is what a question is about.
    const MAX_LOG: usize = 300;
    let id = arg::text(args, "id")?;
    let detail = crate::games::game_detail(pool, &user.id, id).await?;
    let mut out = serde_json::to_value(&detail).map_err(anyhow::Error::from)?;
    without_people_ids(&mut out, &user.id);
    if let Some(o) = out.as_object_mut() {
        let events = o.remove("events").and_then(|e| if let Value::Array(a) = e { Some(a) } else { None }).unwrap_or_default();
        o.insert("event_count".into(), json!(events.len()));
        if args.get("events").and_then(Value::as_bool).unwrap_or(false) {
            if events.len() > MAX_EVENTS {
                o.insert("events_note".into(), json!(format!("Only the first {MAX_EVENTS} of {} events.", events.len())));
            }
            o.insert("events".into(), Value::Array(events.into_iter().take(MAX_EVENTS).collect()));
        }
        // An online game has no life-counter events: what happened is the rules engine's log.
        // `game_detail` above has already refused a game the caller can't see.
        let online: Option<(Option<String>, String)> = sqlx::query_as("SELECT log, seats FROM online_games WHERE game_id = ?").bind(id).fetch_optional(pool).await?;
        if let Some((log, seats)) = online {
            let seats: Vec<Value> = serde_json::from_str(&seats).unwrap_or_default();
            let mine = seats.iter().find(|s| s["user_id"].as_str() == Some(user.id.as_str())).and_then(|s| s["seat"].as_u64());
            let lines: Vec<Value> = log.and_then(|l| serde_json::from_str(&l).ok()).unwrap_or_default();
            // A line marked for one seat was shown to that player alone: theirs if they sat
            // there, nobody else's.
            let lines: Vec<Value> = lines
                .into_iter()
                .filter(|l| l.get("seat").is_none_or(|seat| seat.is_null() || (mine.is_some() && seat.as_u64() == mine)))
                .map(|l| json!({"turn": l["turn"], "text": l["text"]}))
                .collect();
            o.insert("log_lines".into(), json!(lines.len()));
            if args.get("events").and_then(Value::as_bool).unwrap_or(false) {
                if lines.len() > MAX_LOG {
                    o.insert("log_note".into(), json!(format!("The last {MAX_LOG} of {} lines.", lines.len())));
                }
                let from = lines.len().saturating_sub(MAX_LOG);
                o.insert("log".into(), Value::Array(lines.into_iter().skip(from).collect()));
            }
        }
    }
    Ok(serde_json::to_string(&out).map_err(anyhow::Error::from)?)
}

/// An experiment's games pod by pod on one engine, or one game in full (`game`).
async fn lab_games(pool: &SqlitePool, user: &User, args: &Value) -> AppResult<String> {
    use crate::lab::experiments::{GameView, pods_for};
    let id = arg::text(args, "id")?;
    let engine = args.get("engine").and_then(Value::as_str).map(str::trim).filter(|e| !e.is_empty());
    if let Some(game) = args.get("game").and_then(Value::as_str).map(str::trim).filter(|g| !g.is_empty()) {
        return lab_game(pool, user, id, game).await;
    }
    let deck = args.get("deck").and_then(Value::as_str).map(str::trim).filter(|d| !d.is_empty());
    let table = args.get("table").and_then(Value::as_u64);
    if deck.is_some() || table.is_some() {
        return lab_tables(pool, user, id, engine, deck, table).await;
    }
    let unscored_only = match args.get("only").and_then(Value::as_str) {
        None | Some("all") => false,
        Some("unscored") => true,
        Some(other) => return Err(AppError::bad(format!("only: \"{other}\" isn't all or unscored"))),
    };
    let pods = pods_for(pool, &user.id, id, engine).await?;
    let (base, variant): (Option<String>, Option<String>) =
        sqlx::query_as("SELECT json_extract(spec, '$.base.label'), json_extract(spec, '$.variant.label') FROM lab_experiments WHERE id = ? AND owner_id = ?")
            .bind(id)
            .bind(&user.id)
            .fetch_one(pool)
            .await?;
    let engine_name = match engine {
        Some(e) => e.to_string(),
        None => sqlx::query_scalar("SELECT engine FROM lab_experiment_games WHERE experiment_id = ? ORDER BY ord LIMIT 1").bind(id).fetch_optional(pool).await?.unwrap_or_else(|| "phase".into()),
    };
    let unscored = |g: &Option<GameView>| g.as_ref().is_some_and(|g| !g.scored);
    let shown: Vec<_> = pods.iter().filter(|p| !unscored_only || unscored(&p.base) || unscored(&p.variant) || p.game.as_ref().is_some_and(|g| !g.scored)).collect();
    let mut out = format!(
        "{} pod{} on {engine_name}{}. Seat 1 takes the first turn. A game that ran out of CPU time, crashed or failed isn't scored. \
         Ask for one game's id with `game` to get what's needed to replay it.\n",
        shown.len(),
        if shown.len() == 1 { "" } else { "s" },
        if unscored_only { format!(" with a game that wasn't scored (of {})", pods.len()) } else { String::new() },
    );
    let (base, variant) = (base.unwrap_or_else(|| "base".into()), variant.unwrap_or_else(|| "changed".into()));
    for p in shown {
        if let Some(g) = &p.game {
            let seats: Vec<String> = p.seats.iter().map(|s| s.clone().unwrap_or_default()).collect();
            let result = if !g.scored {
                end_words(&g.end, g.error.as_deref())
            } else if let Some(w) = &g.winner {
                format!("{w} won")
            } else {
                end_words(&g.end, None)
            };
            let _ = writeln!(out, "- Game {} ({}): {result}, {} turns, {:.0} s CPU [{}]", p.pod, seats.join(", "), g.turns, g.seconds, g.game);
            continue;
        }
        let others: Vec<&str> = p.seats.iter().flatten().map(String::as_str).collect();
        let _ = writeln!(
            out,
            "- Pod {} (tested seat {}; others {}): {}: {}; {}: {}",
            p.pod,
            p.seat + 1,
            others.join(", "),
            base,
            game_words(p.base.as_ref()),
            variant,
            game_words(p.variant.as_ref())
        );
    }
    Ok(out)
}

/// A head-to-head or tournament run's tables for one deck, or one table, game by game.
async fn lab_tables(pool: &SqlitePool, user: &User, id: &str, engine: Option<&str>, deck: Option<&str>, table: Option<u64>) -> AppResult<String> {
    use crate::lab::experiments::tables_for;
    let table = table.map(|t| usize::try_from(t).unwrap_or(usize::MAX));
    // A deck by entrant id, or by its name (exact first, then the only one containing it).
    let entrant = match deck {
        None => None,
        Some(d) => {
            let own: Option<i64> = sqlx::query_scalar("SELECT 1 FROM lab_experiments WHERE id = ? AND owner_id = ?").bind(id).bind(&user.id).fetch_optional(pool).await?;
            if own.is_none() {
                return Err(AppError::NotFound("experiment"));
            }
            let names: Vec<(String, String)> = sqlx::query_as(
                "SELECT json_extract(o.value, '$.id'), json_extract(o.value, '$.label') FROM lab_experiments e, json_each(e.spec, '$.entrants') o WHERE e.id = ? AND e.owner_id = ?",
            )
            .bind(id)
            .bind(&user.id)
            .fetch_all(pool)
            .await?;
            let low = d.to_lowercase();
            let listed = |m: &[&(String, String)]| m.iter().take(8).map(|(i, l)| format!("{l} ({i})")).collect::<Vec<_>>().join(", ");
            // An entrant id wins; then a name only when exactly one deck has it, or contains it.
            if let Some((i, _)) = names.iter().find(|(i, _)| i.eq_ignore_ascii_case(d)) {
                Some(i.clone())
            } else {
                let exact: Vec<&(String, String)> = names.iter().filter(|(_, l)| l.to_lowercase() == low).collect();
                let partial: Vec<&(String, String)> = names.iter().filter(|(_, l)| l.to_lowercase().contains(&low)).collect();
                let pick = if exact.is_empty() { &partial } else { &exact };
                match pick.as_slice() {
                    [one] => Some(one.0.clone()),
                    [] => return Err(AppError::bad(format!("No deck in this run is called \"{d}\""))),
                    many => return Err(AppError::bad(format!("\"{d}\" matches {} decks: {}; give its entrant id", many.len(), listed(many)))),
                }
            }
        }
    };
    let t = tables_for(pool, &user.id, id, engine, entrant.as_deref(), table).await?;
    let label = |d: &str| t.decks.iter().find(|x| x.id == d).map_or_else(|| d.to_string(), |x| x.label.clone());
    let mut out = format!(
        "{} table{} on {}{}. A table is the same decks for a block of games, a seat apart. Turns count every player's turn. \
         Each seat is listed best first with its place (1 is the winner; \"tied 2\" when several shared it).\n",
        t.tables.len(),
        if t.tables.len() == 1 { "" } else { "s" },
        t.engine,
        entrant.as_deref().map(|e| format!(" where {} sat", label(e))).unwrap_or_default(),
    );
    for tv in &t.tables {
        let names: Vec<String> = tv.decks.iter().map(|d| label(d)).collect();
        let _ = writeln!(out, "Table {} ({}):", tv.table, names.join(", "));
        for g in &tv.games {
            if !g.played {
                let _ = writeln!(out, "- {}: not played yet", g.game);
                continue;
            }
            let n = g.seats.len();
            let first = usize::from(g.first_seat.unwrap_or(0));
            let mut order: Vec<usize> = (0..n).map(|i| (first + i) % n).collect();
            if g.scored {
                order.sort_by(|a, b| g.places[*a].unwrap_or(99.0).total_cmp(&g.places[*b].unwrap_or(99.0)));
            }
            let seats: Vec<String> = order
                .iter()
                .map(|&s| {
                    // Tied players share the mean of their places: name the place the tie starts at.
                    let place = g.places[s].map(|p| {
                        let better = g.places.iter().flatten().filter(|o| **o < p).count();
                        let tied = g.places.iter().flatten().filter(|o| **o == p).count() > 1;
                        format!("{}{}", if tied { "tied " } else { "" }, better + 1)
                    });
                    let went = (s + n - first) % n + 1;
                    let how = if g.winner == Some(s as u8) && g.end.as_deref() == Some("win") {
                        "won".to_string()
                    } else if let Some(turn) = g.out_turn[s] {
                        format!("out on turn {turn}")
                    } else {
                        g.final_life[s].map_or_else(|| "lasted".to_string(), |l| format!("lasted, {l} life"))
                    };
                    let went = ["first", "second", "third", "fourth", "fifth", "sixth"].get(went - 1).map_or_else(|| format!("{went}th"), |w| (*w).to_string());
                    format!("{}{} (went {went}, {how})", place.map(|p| format!("{p}. ")).unwrap_or_default(), label(&g.seats[s]))
                })
                .collect();
            let end = end_words(g.end.as_deref().unwrap_or("error"), g.error.as_deref());
            let _ = writeln!(out, "- {} ({end}, {} turns, {:.0} s CPU): {}", g.game, g.turns, g.seconds, seats.join("; "));
        }
    }
    Ok(out)
}

fn game_words(g: Option<&crate::lab::experiments::GameView>) -> String {
    let Some(g) = g else { return "not played yet".into() };
    let what = if !g.scored {
        end_words(&g.end, g.error.as_deref())
    } else if g.won {
        "won".into()
    } else {
        match (g.end.as_str(), g.place) {
            ("win", Some(p)) => format!("lost (place {})", fmt_place(p)),
            (end, _) => end_words(end, None),
        }
    };
    format!("{what}, {} turns, {:.0} s CPU [{}]", g.turns, g.seconds, g.game)
}

fn fmt_place(p: f64) -> String {
    if p.fract() == 0.0 { format!("{p:.0}") } else { format!("{p:.1}") }
}

/// A game's end in words; `error` adds the reason a failed game gave.
fn end_words(end: &str, error: Option<&str>) -> String {
    let why = error.map(|e| format!(": {}", e.chars().take(300).collect::<String>())).unwrap_or_default();
    match end {
        "win" => "won".into(),
        "draw" => "a draw".into(),
        "turn_cap" => "nobody won by the turn cap".into(),
        "action_cap" => "nobody won by the action cap".into(),
        "time_cap" => "ran out of CPU time (not scored)".into(),
        "panic" => format!("crashed (not scored){why}"),
        "error" => format!("failed (not scored){why}"),
        other => format!("{other}{why}"),
    }
}

/// One game of the owner's experiment in full: schedule line, result line, and each seat's list
/// in the lab runner's deck format.
async fn lab_game(pool: &SqlitePool, user: &User, id: &str, game: &str) -> AppResult<String> {
    let row: Option<(String, Option<String>, String, i64, i64, String)> = sqlx::query_as(
        "SELECT g.spec, g.result, g.engine, g.attempts, g.retried, e.spec FROM lab_experiment_games g JOIN lab_experiments e ON e.id = g.experiment_id
         WHERE g.experiment_id = ? AND e.owner_id = ? AND g.game = ?",
    )
    .bind(id)
    .bind(&user.id)
    .bind(game)
    .fetch_optional(pool)
    .await?;
    let Some((line, result, engine, attempts, retried, spec)) = row else { return Err(AppError::NotFound("game")) };
    let spec: crate::lab::experiments::ExperimentSpec = serde_json::from_str(&spec).map_err(anyhow::Error::from)?;
    let game_spec: yama_play::lab::GameSpec = serde_json::from_str(&line).map_err(anyhow::Error::from)?;
    let lists: HashMap<&str, &crate::lab::experiments::LabList> = std::iter::once(&spec.base)
        .chain(spec.variant.iter())
        .chain(spec.entrants.iter())
        .chain(spec.opponents.iter().map(|o| &o.list))
        .map(|l| (l.id.as_str(), l))
        .collect();
    let mut out = format!("Game {game} on {engine}, started {attempts} time{}", if attempts == 1 { "" } else { "s" });
    if retried != 0 {
        out.push_str(", played a second time after the machine cut its first try short");
    }
    out.push_str(".\n");
    let _ = writeln!(out, "Schedule line:\n{line}");
    let _ = writeln!(out, "Result line:\n{}", result.as_deref().unwrap_or("(not played yet)"));
    if engine == "forge" {
        out.push_str("Forge games are played by the Forge worker and don't replay with the lab runner.\n");
    } else {
        out.push_str(
            "To replay: save each list below as <decks-root>/<deck id>.txt and the schedule line as a one-line file, then \
             `lab --card-data <card-data-HASH.json> --decks-root <dir> --schedule <file> --out <results.jsonl>`, or \
             `labtrace ... --game <id>` for a turn-by-turn trace. A list the server froze with combos has them below too: \
             save them beside it as <deck id>.combos.json and a runner built since 5 Dec 2026 tells that seat what the server's seat was told \
             (an older runner ignores the file, and a game whose seats were told combos then parts ways). \
             It replays move for move on the build the result line names (engine and card_data). An engine \
             label ending in \"+loops\" is the runner's default; one without needs `--no-loops`.\n",
        );
    }
    for (seat, deck) in game_spec.decks.iter().enumerate() {
        match lists.get(deck.as_str()) {
            Some(l) => {
                let _ = writeln!(out, "\nSeat {}: {} ({deck}.txt)\n{}", seat + 1, l.label, crate::lab::experiments::list_text(&l.cards));
                if !l.combos.is_empty() && engine != "forge" {
                    let json = serde_json::to_string(&l.combos).map_err(anyhow::Error::from)?;
                    let _ = writeln!(out, "Seat {} combos ({deck}{}):\n{json}", seat + 1, yama_play::lab::COMBOS_FILE);
                }
            }
            None => {
                let _ = writeln!(out, "\nSeat {}: {deck} (its list isn't in the experiment)", seat + 1);
            }
        }
    }
    Ok(out)
}

async fn precon(pool: &SqlitePool, user: &User, wanted: &str) -> AppResult<String> {
    let (id, _) = precon_id(pool, wanted).await?;
    context::build(pool, user, "precon", Some(&id)).await
}

/// A precon by slug or name (or part of one): (slug, name).
pub(super) async fn precon_id(pool: &SqlitePool, wanted: &str) -> AppResult<(String, String)> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT id, name FROM precons WHERE id = ?1 OR lower(name) = lower(?1) OR instr(lower(name), lower(?1)) > 0
         ORDER BY id = ?1 DESC, lower(name) = lower(?1) DESC, released DESC LIMIT 10",
    )
    .bind(wanted)
    .fetch_all(pool)
    .await?;
    match rows.as_slice() {
        [] => Err(AppError::NotFound("precon")),
        [one] => Ok(one.clone()),
        [first, ..] if first.0 == wanted || first.1.eq_ignore_ascii_case(wanted) => Ok(first.clone()),
        many => Err(AppError::bad(format!(
            "Several precons match \"{wanted}\": {}. Say which.",
            many.iter().map(|(id, n)| format!("{n} ({id})")).collect::<Vec<_>>().join(", ")
        ))),
    }
}

// ── staged changes ──────────────────────────────────────────────────────────

/// Changes one `list_changes` answer lists unless `limit` asks for more.
const CHANGES_PAGE: usize = 25;

/// The longest a change's summary is in the list, and its details when it is read whole.
const CHANGE_SUMMARY: usize = 400;
const CHANGE_DETAIL: usize = 12_000;

/// One of the caller's changes, if their list of tools has the kind of change it is. On the short
/// list, a lab run or store check staged from a full connection stays for Yama's own page: that
/// list promises what its tools do and no more.
async fn change_for(pool: &SqlitePool, user: &User, surface: Surface, id: &str) -> AppResult<changes::ChangeView> {
    let c = changes::one(pool, &user.id, id).await?;
    if !super::chat::covers(surface, &c.kind) {
        return Err(AppError::bad("This change is of a kind the tools here don't make, so it can't be read, applied or discarded here. It is under Suggested changes in Yama."));
    }
    Ok(c)
}

async fn changes_text(pool: &SqlitePool, user: &User, surface: Surface, args: &Value) -> AppResult<String> {
    if args.get("id").is_some_and(|id| !id.is_null()) {
        // One change whole: the list cuts a long summary, and applying needs the exact change.
        let c = change_for(pool, user, surface, arg::text(args, "id")?).await?;
        let mut out = format!("Change {} ({}, staged {}): {}\n", c.id, c.status, c.created_at.get(..10).unwrap_or(&c.created_at), c.summary);
        if let Some(d) = c.detail.as_deref().filter(|d| !d.trim().is_empty()) {
            let _ = writeln!(out, "{}", clip(d.trim(), CHANGE_DETAIL));
        }
        if let Some(e) = &c.error {
            let _ = writeln!(out, "The last try to apply it failed: {e}");
        }
        return Ok(out);
    }
    let page = super::page::page(args, "changes", CHANGES_PAGE, changes::MAX_PENDING as usize)?;
    let mut waiting = changes::list(pool, &user.id, true, None).await?;
    let every = waiting.len();
    waiting.retain(|c| super::chat::covers(surface, &c.kind));
    let elsewhere = match every - waiting.len() {
        0 => String::new(),
        n => format!("{n} more of other kinds: under Suggested changes in Yama.\n"),
    };
    if waiting.is_empty() {
        return Ok(format!("No changes are waiting for their review.{}{}", if elsewhere.is_empty() { "" } else { " " }, elsewhere.trim_end()));
    }
    let mut out = format!("{} change{} waiting for their review, newest first:\n", waiting.len(), if waiting.len() == 1 { " is" } else { "s are" });
    for c in waiting.iter().skip(page.offset).take(page.limit) {
        let cut = if c.summary.chars().count() > CHANGE_SUMMARY { "; cut here, `list_changes` with this id shows it whole" } else { "" };
        let _ = write!(out, "- {} (id {}, staged {}{cut}", clip(&c.summary, CHANGE_SUMMARY), c.id, c.created_at.get(..10).unwrap_or(&c.created_at));
        if let Some(e) = &c.error {
            let _ = write!(out, "; the last try to apply it failed: {}", clip(e, 240));
        }
        out.push_str(")\n");
    }
    if let Some(next) = page.next("changes", waiting.len()) {
        let _ = writeln!(out, "next_cursor: {next}");
    }
    out.push_str(&elsewhere);
    Ok(out)
}

/// The Review queue (`advisor::context::review_page`): counts for every plan deck, then a page of
/// the swaps waiting for an answer.
async fn review_queue(pool: &SqlitePool, user: &User, args: &Value) -> AppResult<String> {
    let key = match args.get("plan").filter(|v| !v.is_null()) {
        None => None,
        Some(_) => Some(changes::plan_deck(pool, &user.id, arg::text(args, "plan")?).await?.0),
    };
    let answered = match args.get("answered") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(AppError::bad("answered must be true or false")),
    };
    // A cursor belongs to one listing: the same plan, with or without the answered ones.
    let scope = format!("review_queue.{}.{answered}", key.as_deref().unwrap_or(""));
    let page = super::page::page(args, &scope, REVIEW_PAGE, 100)?;
    let (mut out, total) = context::review_page(pool, &user.id, key.as_deref(), answered, page.offset, page.limit).await?;
    if let Some(next) = page.next(&scope, total) {
        let _ = writeln!(out, "\nnext_cursor: {next}");
    }
    Ok(out)
}

/// Swaps one `get_review_queue` answer lists unless `limit` asks for more.
const REVIEW_PAGE: usize = 15;

/// Text people typed, cut to `max` characters for a list line.
fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}
