//! `yama-server deck-fits-eval [--guides DIR] [--lists DIR] [--json]`: how many of the cards people
//! really add to a deck are near the top of what Yama would offer it (docs/card-rating.md, "What
//! would fit this deck?"), so a change to the order ships with its before and after. It reads the
//! card data of the database it is pointed at and writes nothing. Like every server command it
//! first brings that database up to the current schema, so point it at a copy.
//!
//! - `--guides DIR`: what published upgrade guides add to a stock precon, one file for each
//!   (`<Name>_<SET>.md`, with a table of cards under "## Recommended adds" and the guides' dates
//!   under "## Sources"). The 25 it was measured on are github.com/dan-blanchard/mtg-skills'
//!   `docs/plans/precon-audit`, which aren't Yama's and aren't kept here.
//! - `--lists DIR`: commander-decks' `decks/compare`, as `card-rating-eval` reads it: the stock list
//!   (step 1) and the plan (step 4, else 3). Those plans were made with Yama's rating in hand, so
//!   they favor it; the guides had never heard of it.
//!
//! Each deck counts the same, however many cards were added to it. Only cards it could be offered
//! count: in its colors, not a land, not in it already, and out by the day the guide was written.
//! A Game Changer the deck's bracket has no room for counts as added and never as found in "as
//! offered", which is the list people see; the other orders are of every card, to compare them alike.

use super::*;
use crate::rating::eval::plan_lists;
use anyhow::Context;
use chrono::NaiveDate;
use std::fmt::Write as _;

/// How far down the order is looked.
const DEPTHS: [usize; 3] = [10, 30, 100];
/// A deck with fewer adds than this says too little.
const FEWEST: usize = 4;
/// What fitted a deck until 31 Dec 2026: its closest five cards there, a tenfold worth 40 points.
const BEFORE: (usize, f64, f64) = (5, 40.0, 0.03);

/// A deck as it was, and what was added to it.
struct Case {
    deck: Vec<Held>,
    adds: HashSet<usize>,
    by: Option<NaiveDate>,
    /// The bracket the additions were for, when they say.
    bracket: Option<i64>,
}

/// One order's share of the adds found by each of [`DEPTHS`], as percent.
#[derive(Debug, Serialize)]
pub struct Line {
    pub order: &'static str,
    pub found: [f64; DEPTHS.len()],
}

#[derive(Debug, Serialize)]
pub struct Set {
    pub name: &'static str,
    pub decks: usize,
    pub adds: usize,
    pub lines: Vec<Line>,
}

/// Every card by its name and by each of its faces', lower case.
fn names(index: &Index) -> HashMap<String, usize> {
    let mut out: HashMap<String, usize> = index.cards.iter().enumerate().map(|(i, c)| (c.name.to_lowercase(), i)).collect();
    for (i, c) in index.cards.iter().enumerate() {
        for face in c.name.split(" // ") {
            out.entry(face.to_lowercase()).or_insert(i);
        }
    }
    out
}

fn find(names: &HashMap<String, usize>, name: &str) -> Option<usize> {
    let name = name.trim().to_lowercase().replace('’', "'");
    names.get(&name).or_else(|| names.get(name.split(" // ").next()?.split(" / ").next()?)).copied()
}

/// The card names in the first column of the table under a heading, one row's cards apart by ";"
/// and with any note in brackets off.
fn table_cards(text: &str, heading: &str) -> Vec<String> {
    section(text, heading)
        .lines()
        .filter(|l| l.starts_with('|') && !l.starts_with("| Card") && !l.starts_with("|---") && !l.starts_with("| ---"))
        .filter_map(|l| l.split('|').nth(1))
        .flat_map(|cell| cell.split(';'))
        .map(|name| name.split(" (").next().unwrap_or("").trim().trim_matches('*').to_string())
        .filter(|name| !name.is_empty())
        .collect()
}

fn section<'a>(text: &'a str, heading: &str) -> &'a str {
    let Some(at) = text.find(&format!("## {heading}\n")) else { return "" };
    let body = &text[at + heading.len() + 4..];
    &body[..body.find("\n## ").unwrap_or(body.len())]
}

/// The last day written in the text: a month alone reads as its 28th.
fn last_day(text: &str) -> Option<NaiveDate> {
    let day = |s: &str| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok();
    text.match_indices("20")
        .filter_map(|(i, _)| day(text.get(i..i + 10).unwrap_or("")).or_else(|| day(&format!("{}-28", text.get(i..i + 7)?))))
        .max()
}

#[derive(Deserialize)]
struct StockCard {
    oracle_id: Option<String>,
    board: String,
}

/// Letters only, so "Peace Offering" is "PeaceOffering".
fn plain(name: &str) -> String {
    name.chars().filter(char::is_ascii_alphabetic).collect::<String>().to_lowercase()
}

async fn guides(pool: &SqlitePool, index: &Index, dir: &std::path::Path) -> anyhow::Result<Vec<Case>> {
    let names = names(index);
    let precons: Vec<(String, String, Option<String>, String)> = sqlx::query_as("SELECT name, set_code, released, cards FROM precons ORDER BY id").fetch_all(pool).await?;
    let mut files: Vec<std::path::PathBuf> = std::fs::read_dir(dir).with_context(|| format!("reading {}", dir.display()))?.map(|e| e.map(|e| e.path())).collect::<Result<_, _>>()?;
    files.sort();
    let mut out = Vec::new();
    for path in files {
        let Some((name, set)) = path.file_stem().and_then(|s| s.to_str()).filter(|_| path.extension().is_some_and(|e| e == "md")).and_then(|s| s.rsplit_once('_')) else { continue };
        let named = |p: &&(String, String, Option<String>, String)| plain(&p.0) == plain(name);
        let Some((_, _, released, cards)) = precons.iter().filter(named).find(|p| p.1.eq_ignore_ascii_case(set)).or_else(|| precons.iter().find(named)) else {
            eprintln!("{}: no such precon", path.display());
            continue;
        };
        let text = std::fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?;
        let deck: Vec<Held> = serde_json::from_str::<Vec<StockCard>>(cards)?
            .into_iter()
            .filter_map(|c| Some(Held { card: *index.at.get(&c.oracle_id?)?, leads: c.board == "commander" }))
            .collect();
        let released = released.as_deref().and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok());
        out.push(Case { deck, adds: table_cards(&text, "Recommended adds").iter().filter_map(|n| find(&names, n)).collect(), by: last_day(section(&text, "Sources")).max(released), bracket: None });
    }
    Ok(out)
}

async fn plans(pool: &SqlitePool, index: &Index, dir: &std::path::Path) -> anyhow::Result<Vec<Case>> {
    let names = names(index);
    // The lists don't say which card leads; the precon they start from does.
    let leads: HashMap<String, HashSet<usize>> = sqlx::query_as::<_, (String, String)>("SELECT id, cards FROM precons")
        .fetch_all(pool)
        .await?
        .into_iter()
        .filter_map(|(id, cards)| {
            let cards: Vec<StockCard> = serde_json::from_str(&cards).ok()?;
            Some((id, cards.into_iter().filter(|c| c.board == "commander").filter_map(|c| index.at.get(&c.oracle_id?).copied()).collect()))
        })
        .collect();
    Ok(plan_lists(dir)?
        .into_iter()
        .filter_map(|(id, steps)| {
            // Step 4 is the plan for Bracket 4.
            let (stock, plan, bracket) = (steps.get("1")?, steps.get("4").or(steps.get("3"))?, steps.contains_key("4").then_some(4));
            let lead = leads.get(&id).or_else(|| leads.iter().find(|(k, _)| plain(k) == plain(&id)).map(|(_, v)| v));
            let deck = stock.iter().filter_map(|n| find(&names, n)).map(|card| Held { card, leads: lead.is_some_and(|l| l.contains(&card)) }).collect();
            Some(Case { deck, adds: plan.difference(stock).filter_map(|n| find(&names, n)).collect(), by: None, bracket })
        })
        .collect())
}

/// Every order measured, best card first, over the cards the deck could be offered.
fn orders(index: &Index, case: &Case, allowed: &dyn Fn(usize) -> bool) -> Vec<(&'static str, Vec<usize>)> {
    let could: Vec<usize> = (0..index.cards.len()).filter(|c| allowed(*c)).collect();
    let by = |score: &dyn Fn(usize) -> f64| -> Vec<usize> {
        let mut scored: Vec<(f64, usize)> = could.iter().map(|c| (score(*c), *c)).collect();
        scored.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        scored.into_iter().map(|s| s.1).collect()
    };
    let rating = by(&|c| index.cards[c].points);
    let fits: Vec<usize> = index.fits(&case.deck, allowed).into_iter().map(|f| f.card).collect();
    let (most, points, floor) = BEFORE;
    let near = index.closest_in(&case.deck, most, allowed);
    let mut closest = by(&|c| index.cards[c].points + points * (near.get(&c).map_or(0.0, |n| n.iter().map(|n| n.0).sum::<f64>()) / most as f64 + floor).log10());
    // It never offered a card like none of the deck's.
    closest.retain(|c| near.contains_key(c));
    let changers = case.deck.iter().map(|h| &index.cards[h.card]).filter(|c| c.game_changer).map(|c| c.name.clone()).collect();
    let room = Room::new(case.bracket, changers);
    let offered = |order: &[usize]| -> Vec<usize> { order.iter().copied().filter(|c| !index.cards[*c].game_changer || room.takes(&index.cards[*c].name)).collect() };
    // Two of what fits for one that is strong anywhere: what a reader of both lists would see,
    // though they are shown apart.
    let mut both = Vec::with_capacity(fits.len());
    let mut seen = HashSet::new();
    let (mut f, mut r) = (fits.iter(), rating.iter());
    while both.len() < could.len() {
        let next = if both.len() % 3 == 2 { &mut r } else { &mut f };
        match next.find(|c| !seen.contains(*c)) {
            Some(c) => {
                seen.insert(*c);
                both.push(*c);
            }
            None => break,
        }
    }
    vec![("EDHREC rank", by(&|c| -(index.cards[c].edhrec_rank.unwrap_or(i64::MAX) as f64))), ("rating", rating), ("closest five cards (before 31 Dec 2026)", closest), ("what fits", fits.clone()), ("two that fit to one strong anywhere", both.clone()), ("what fits, as offered", offered(&fits)), ("two to one, as offered", offered(&both))]
}

fn measure(index: &Index, name: &'static str, cases: Vec<Case>) -> Set {
    let mut set = Set { name, decks: 0, adds: 0, lines: Vec::new() };
    for case in cases {
        let inside: HashSet<usize> = case.deck.iter().map(|h| h.card).collect();
        let leads = case.deck.iter().any(|h| h.leads);
        let identity = case.deck.iter().filter(|h| h.leads || !leads).fold(0, |a, h| a | index.cards[h.card].identity);
        let allowed = |c: usize| {
            let card = &index.cards[c];
            !card.land && !inside.contains(&c) && card.identity & !identity == 0 && case.by.is_none_or(|by| card.first.is_some_and(|d| d <= by))
        };
        let adds: Vec<usize> = case.adds.iter().copied().filter(|c| allowed(*c)).collect();
        if adds.len() < FEWEST {
            continue;
        }
        set.decks += 1;
        set.adds += adds.len();
        for (i, (order, cards)) in orders(index, &case, &allowed).into_iter().enumerate() {
            if set.lines.len() == i {
                set.lines.push(Line { order, found: [0.0; DEPTHS.len()] });
            }
            for (found, depth) in set.lines[i].found.iter_mut().zip(DEPTHS) {
                *found += 100.0 * cards.iter().take(depth).filter(|c| adds.contains(c)).count() as f64 / adds.len() as f64;
            }
        }
    }
    for line in &mut set.lines {
        line.found.iter_mut().for_each(|f| *f /= set.decks as f64);
    }
    set
}

pub async fn cli(pool: &SqlitePool, args: &[String]) -> anyhow::Result<()> {
    let flag = |name: &str| args.iter().position(|a| a == name).map(|i| args.get(i + 1).with_context(|| format!("{name} takes a folder"))).transpose();
    let (from_guides, from_lists) = (flag("--guides")?, flag("--lists")?);
    anyhow::ensure!(from_guides.is_some() || from_lists.is_some(), "usage: yama-server deck-fits-eval [--guides DIR] [--lists DIR] [--json]");
    let index = Index::load(pool, String::new()).await?;
    let mut sets = Vec::new();
    if let Some(dir) = from_guides {
        sets.push(measure(&index, "published upgrade guides", guides(pool, &index, dir.as_ref()).await?));
    }
    if let Some(dir) = from_lists {
        sets.push(measure(&index, "Bryan's plans", plans(pool, &index, dir.as_ref()).await?));
    }
    if args.iter().any(|a| a == "--json") {
        println!("{}", serde_json::to_string_pretty(&sets)?);
    } else {
        print!("{}", text(&sets));
    }
    Ok(())
}

fn text(sets: &[Set]) -> String {
    let mut s = String::new();
    for set in sets {
        let _ = writeln!(s, "{}: {} decks, {} cards added. Share of them in the first {}:", set.name, set.decks, set.adds, DEPTHS.map(|d| d.to_string()).join(", "));
        for l in &set.lines {
            let _ = writeln!(s, "  {:<42} {}", l.order, l.found.map(|f| format!("{f:5.1}%")).join("  "));
        }
        s.push('\n');
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_guide_file() {
        let text = "# Deck\n\n## Recommended adds\n\n| Card | Why |\n|---|---|\n| Sol Ring; **Arcane Signet** (both) | mana |\n| Fire // Ice (3) | x |\n\n## Recommended cuts\n\n| Card | Why |\n|---|---|\n| Bad Card | x |\n\n## Sources\n\n- Site, 2025-04-11\n- Other, 2025-06\n\n## Notes\n2031-01-01\n";
        assert_eq!(table_cards(text, "Recommended adds"), ["Sol Ring", "Arcane Signet", "Fire // Ice"]);
        assert_eq!(table_cards(text, "Recommended cuts"), ["Bad Card"]);
        assert!(table_cards(text, "Nothing").is_empty());
        assert_eq!(last_day(section(text, "Sources")), NaiveDate::from_ymd_opt(2025, 6, 28));
        assert_eq!(last_day("no day, 20 cards, $20"), None);
    }

    /// The whole of it on a small database: a guide's add of the deck's kind is found first, and one
    /// not out yet when the guide was written isn't asked for.
    #[tokio::test]
    async fn measures_the_adds_of_a_guide() {
        let st = crate::testutil::state().await;
        let pool = &st.pool;
        let card = async |id: &str, name: &str, type_line: &str, out: &str, rating: f64| {
            sqlx::query("INSERT INTO cards (oracle_id, name, type_line, oracle_text, color_identity, legalities, updated_at) VALUES (?, ?, ?, '', 'G', json_object('commander', 'legal'), 'now')")
                .bind(id).bind(name).bind(type_line).execute(pool).await.unwrap();
            sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, updated_at) VALUES (?1, ?1, ?2, 'tst', 'Test', '1', 'en', ?3, 'now')")
                .bind(id).bind(name).bind(out).execute(pool).await.unwrap();
            sqlx::query("INSERT INTO card_ratings (oracle_id, status, rating, why, mark, method, computed_at) VALUES (?1, 'rated', ?2, '', json_object('status', 'rated', 'rating', ?2, 'why', ''), 'm', 'now')")
                .bind(id).bind(rating).execute(pool).await.unwrap();
        };
        card("lead", "Lead", "Legendary Creature — Elf", "2020-01-01", 50.0).await;
        for i in 0..6 {
            card(&format!("in{i}"), &format!("Stock Elf {i}"), "Creature — Elf", "2020-01-01", 40.0).await;
            card(&format!("add{i}"), &format!("New Elf {i}"), "Creature — Elf", if i == 5 { "2026-01-01" } else { "2020-01-01" }, 60.0).await;
        }
        for i in 0..40 {
            card(&format!("bear{i}"), &format!("Bear {i}"), "Creature — Bear", "2020-01-01", 70.0).await;
        }
        let cards: Vec<serde_json::Value> = std::iter::once(serde_json::json!({"name": "Lead", "oracle_id": "lead", "qty": 1, "board": "commander"}))
            .chain((0..6).map(|i| serde_json::json!({"name": format!("Stock Elf {i}"), "oracle_id": format!("in{i}"), "qty": 1, "board": "main"})))
            .collect();
        let bears: Vec<serde_json::Value> = (0..7).map(|i| serde_json::json!({"name": format!("Bear {i}"), "oracle_id": format!("bear{i}"), "qty": 1, "board": "main"})).collect();
        for (id, name, cards) in [("elf-time", "Elf Time!", cards), ("bears", "Bears", bears)] {
            sqlx::query("INSERT INTO precons (id, lab_id, name, set_code, released, commanders, cards, source, content_sha256, imported_at) VALUES (?1, 'precons/' || ?1, ?2, 'TST', '2020-02-01', '[]', ?3, 'fixture', 'hash', 'now')")
                .bind(id).bind(name).bind(serde_json::to_string(&cards).unwrap()).execute(pool).await.unwrap();
        }
        let dir = std::env::temp_dir().join(format!("yama-fits-eval-{}", crate::util::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rows: String = (0..6).map(|i| format!("| New Elf {i} | why |\n")).collect();
        std::fs::write(dir.join("ElfTime_TST.md"), format!("## Recommended adds\n| Card | Why |\n|---|---|\n{rows}\n## Sources\n- 2021-05\n")).unwrap();
        std::fs::write(dir.join("NoSuch_TST.md"), "").unwrap();
        let index = Index::load(pool, String::new()).await.unwrap();
        let set = measure(&index, "guides", guides(pool, &index, &dir).await.unwrap());
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!((set.decks, set.adds), (1, 5));
        let found = |order: &str| set.lines.iter().find(|l| l.order == order).unwrap().found[0];
        assert_eq!((found("what fits"), found("rating")), (100.0, 0.0), "{}", text(&[set]));
    }
}
