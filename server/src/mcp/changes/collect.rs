//! `collect_deck`: "Add to my collection" for a deck, staged (27 Dec 2026). The work is
//! `collection::deck_box`'s, the code the deck page and `yama-server collection add-deck` run: a
//! dry run writes the summary, and the apply runs it again in one transaction.
//!
//! - **What was reviewed is what happens.** The change keeps the dry run's plan: the deck's
//!   version, the box, and each printing with the copies it adds, moves (which, and from where)
//!   and leaves out. The apply works the plan out again first; when the deck or the collection
//!   changed so that it would do something else, it refuses and the change stays pending.
//! - **Exact copies.** `copies` is a pasted list of the deck's copies printing by printing, for a
//!   card held in several (a precon with one basic land in two arts); see
//!   [`deck_box::ExactCopies`].

use super::*;
use crate::collection::deck_box::{self, Ask, ExactCopies, Preview, SamePrinting};
use std::collections::BTreeMap;

/// The most lines a list of exact copies may have.
const MAX_LINES: usize = 500;

/// The copies a pasted list names, one entry per printing, read as the web import reads a list.
/// The sideboard isn't collected, so its lines (and a maybeboard's) are left out.
async fn read_copies(pool: &SqlitePool, text: &str) -> AppResult<Vec<ExactCopies>> {
    // The import takes a blank line without headings to set a sideboard or a commander apart.
    // Here every line is a copy of the deck, whatever groups the list has.
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.len() > MAX_LINES {
        return Err(AppError::bad(format!("copies may have at most {MAX_LINES} lines")));
    }
    let (mut out, mut unknown, mut missing) = (Vec::new(), Vec::new(), Vec::new());
    for list in crate::deck_import::read_list(pool, &lines.join("\n"), None).await? {
        unknown.extend(list.unknown_in_deck);
        for c in list.copies.into_iter().filter(|c| c.board != Board::Side) {
            if !(1..=1000).contains(&c.qty) {
                return Err(AppError::bad(format!("copies: {} of {} isn't a number of copies from 1 to 1000", c.qty, c.name)));
            }
            if c.print_missing {
                missing.push(format!("{} ({})", c.name, c.printing().unwrap_or_default()));
            }
            out.push(ExactCopies { oracle_id: c.oracle_id, name: c.name, qty: c.qty, set_code: c.set_code, collector_number: c.collector_number, finish: c.finish, proxy: c.proxy });
        }
    }
    if !unknown.is_empty() {
        return Err(AppError::bad(format!("copies names cards Yama doesn't know: {}.", unknown.join(", "))));
    }
    if !missing.is_empty() {
        return Err(AppError::bad(format!("Yama has no such printing: {}. list_card_printings shows a card's.", missing.join(", "))));
    }
    if out.is_empty() {
        return Err(AppError::bad("copies names no cards"));
    }
    Ok(out)
}

/// What the change does, for the apply to compare with what it would do by then.
fn plan(p: &Preview) -> Value {
    let lines: Vec<Value> = p
        .lines
        .iter()
        .map(|l| {
            // By collection row: another copy in the same place isn't the one that was reviewed.
            let from: Vec<_> = l.elsewhere.iter().filter(|e| e.moves > 0).map(|e| json!([e.item_id, e.container_id, e.moves])).collect();
            json!({
                "card": l.oracle_id, "printing": l.printing.as_ref().map(|pr| &pr.scryfall_id), "finish": l.printing.as_ref().map(|pr| &pr.finish), "proxy": l.proxy,
                "added": l.outcome.added, "left_out": l.outcome.left_out, "from": from,
            })
        })
        .collect();
    json!({"version": p.version_id, "box": p.box_id, "new_box": p.box_id.is_none().then_some(&p.box_name), "links": p.links, "lines": lines})
}

fn copies(n: i64) -> String {
    if n == 1 { "1 copy".into() } else { format!("{n} copies") }
}

/// Says each place by its path ("box: Big box › White"): two sections may have one name.
fn name_places(p: &mut Preview, tree: &Tree) {
    let said = |id: &str| tree.get(id).map(|n| (n.kind.clone(), tree.shown(id)));
    if let Some((_, path)) = p.box_id.as_deref().and_then(said) {
        p.box_name = path;
    }
    for e in p.lines.iter_mut().flat_map(|l| &mut l.elsewhere) {
        if let Some((kind, path)) = e.container_id.as_deref().and_then(said) {
            e.place = format!("{kind}: {path}");
        }
    }
}

/// "2 in box: Bulk, 1 unfiled": the places of copies of the same printings, with how many in each.
fn places(p: &Preview, count: fn(&deck_box::Elsewhere) -> i64) -> Vec<String> {
    let mut by_place: BTreeMap<&str, i64> = BTreeMap::new();
    for e in p.lines.iter().flat_map(|l| &l.elsewhere).filter(|e| count(e) > 0) {
        *by_place.entry(e.place.as_str()).or_default() += count(e);
    }
    by_place.into_iter().map(|(place, n)| if place == "unfiled" { format!("{n} unfiled") } else { format!("{n} in {place}") }).collect()
}

/// The first three, for the summary; the detail has them all.
fn few(all: &[String]) -> String {
    let more = all.len().saturating_sub(3);
    let first = all[..all.len() - more].join(", ");
    if more > 0 { format!("{first} and {more} more") } else { first }
}

fn detail(p: &Preview) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "{}'s commander and main deck: {} cards, {} in the box already.", p.deck_name, p.cards, p.in_box);
    let _ = match (p.box_exists, p.links) {
        (false, _) => writeln!(out, "Box: a new deck box, \"{}\", made for the deck and linked to it.", p.box_name),
        (true, true) => writeln!(out, "Box: \"{}\" ({}), the deck box they have by that name; the deck is linked to it.", p.box_name, p.box_kind),
        (true, false) => writeln!(out, "Box: \"{}\" ({}), the one the deck is linked to.", p.box_name, p.box_kind),
    };
    let proxies = if p.proxies > 0 { format!(" ({} of them proxies)", p.proxies) } else { String::new() };
    let _ = writeln!(out, "Adds {}{proxies}, near mint and English.", copies(p.outcome.added));
    let _ = match p.same_printing {
        SamePrinting::Move if p.outcome.moved > 0 => writeln!(out, "Moves {} they have in the same printing: {}.", copies(p.outcome.moved), places(p, |e| e.moves).join(", ")),
        SamePrinting::Add if p.same_elsewhere > 0 => writeln!(out, "Moves none: copies of the same printings stay where they are ({}), and new ones are added.", places(p, |e| e.qty).join(", ")),
        SamePrinting::Skip if p.same_elsewhere > 0 => writeln!(out, "Moves none, and doesn't add {} they have elsewhere in the same printing ({}).", copies(p.same_elsewhere), places(p, |e| e.qty).join(", ")),
        _ if p.missing == 0 => writeln!(out, "Moves none."),
        _ => writeln!(out, "Moves none: they have no copies of these printings outside deck boxes."),
    };
    if p.not_in_list > 0 {
        let _ = writeln!(out, "The box also holds {} the list doesn't have; they stay.", copies(p.not_in_list));
    }
    if !p.other_printings.is_empty() {
        let _ = writeln!(out, "In the box in another printing than copies names, and left as they are: {}. change_printing files them under another.", p.other_printings.join(", "));
    }
    out.push_str("The deck's list doesn't change.\n");
    out.push_str(&deck_box::lines_text(p));
    out
}

pub(in crate::mcp) async fn collect_deck(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let id = deck_id(pool, &user.id, arg::text(args, "deck")?).await?;
    let same = match arg::opt_text(args, "same_printing", 10)? {
        None | Some("move") => SamePrinting::Move,
        Some("add") => SamePrinting::Add,
        Some("skip") => SamePrinting::Skip,
        Some(_) => return Err(AppError::bad("same_printing is move, add or skip")),
    };
    let unstaged = |e: AppError| match e {
        AppError::BadRequest(why) => AppError::bad(format!("{} Nothing was staged.", if why.ends_with('.') { why } else { format!("{why}.") })),
        other => other,
    };
    let exact = match arg::opt_text(args, "copies", 30_000)? {
        None => None,
        Some(text) => Some(read_copies(pool, text).await.map_err(unstaged)?),
    };
    let mut p = deck_box::add_deck_as(pool, &user.id, &id, &Ask { same, proxies: None, exact: exact.as_deref() }, true).await.map_err(unstaged)?;
    let mut conn = pool.acquire().await?;
    name_places(&mut p, &Tree::load(&mut conn, &user.id).await?);
    // The app lets two decks share a box. What is in it would count for both.
    if let Some(box_id) = &p.box_id
        && let Some(why) = box_taken(&mut conn, &user.id, &id, box_id).await?
    {
        return Err(AppError::bad(format!("{} can't go in {}: {why}. Link the deck to a box of its own first (update_deck, box; null gives it a new one). Nothing was staged.", p.deck_name, p.box_name)));
    }
    drop(conn);
    let (added, moved) = (p.outcome.added, p.outcome.moved);
    // A box to link is worth staging for by itself; an empty new one isn't.
    if added + moved == 0 && !(p.links && p.box_exists) {
        return Err(AppError::bad(format!("There is nothing to add or move.\n{}Nothing was staged.", detail(&p))));
    }
    let place = if p.box_exists { format!("its box, {}", p.box_name) } else { format!("a new deck box, {}", p.box_name) };
    let mut summary = format!("Add {} to the collection in {place}: {added} new {}", p.deck_name, if added == 1 { "copy" } else { "copies" });
    if moved > 0 {
        let _ = write!(summary, ", {moved} moved from elsewhere ({})", few(&places(&p, |e| e.moves)));
    }
    if p.outcome.left_out > 0 {
        let _ = write!(summary, ", {} left out", p.outcome.left_out);
    }
    if !p.no_printing.is_empty() {
        let _ = write!(summary, "; Yama has no printing of {}", few(&p.no_printing));
    }
    let payload = json!({"deck_id": id, "deck": p.deck_name, "same": same, "copies": exact, "plan": plan(&p)});
    stage(st, user, via, args, Staged { kind: "collect_deck", summary, detail: detail(&p), payload }).await
}

pub(super) async fn apply(st: &AppState, user: &User, change: &str, p: &Value) -> AppResult<Value> {
    // The deck page's own limit for this.
    st.limits.imports.check_user(user)?;
    let id = p["deck_id"].as_str().unwrap_or_default();
    let deck = p["deck"].as_str().unwrap_or("the deck");
    let same: SamePrinting = serde_json::from_value(p["same"].clone()).map_err(anyhow::Error::from)?;
    let exact: Option<Vec<ExactCopies>> = serde_json::from_value(p["copies"].clone()).map_err(anyhow::Error::from)?;
    let ask = Ask { same, proxies: None, exact: exact.as_deref() };
    let link = format!("/decks/{id}");
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    if !first_apply(&mut tx, &user.id, change, "collect_deck").await? {
        return Ok(json!({"label": format!("Done: {deck} is in its box"), "link": link}));
    }
    let live: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM decks WHERE id = ? AND owner_id = ? AND archived = 0)").bind(id).bind(&user.id).fetch_one(&mut *tx).await?;
    if !live {
        return Err(AppError::Conflict(format!("{deck} isn't in your decks any more.")));
    }
    let stale = |why: &str| AppError::Conflict(format!("{why}, so it wasn't applied. Discard it and ask again."));
    let now = deck_box::add_deck_in(&mut tx, &user.id, id, &ask, true).await.map_err(|e| match e {
        // Exact copies that no longer match the list, or a printing gone from the card data.
        AppError::BadRequest(why) => stale(&format!("{deck} changed after this was suggested ({})", why.trim_end_matches('.'))),
        other => other,
    })?;
    if let Some(box_id) = &now.box_id
        && let Some(why) = box_taken(&mut tx, &user.id, id, box_id).await?
    {
        return Err(stale(&format!("{deck} can't go in {} now ({why})", now.box_name)));
    }
    if plan(&now) != p["plan"] {
        return Err(stale(&format!("{deck} or the collection changed after this was suggested, and it would add or move other copies now")));
    }
    let done = deck_box::add_deck_in(&mut tx, &user.id, id, &ask, false).await?;
    tx.commit().await?;
    Ok(json!({"label": format!("Done: {deck} is in {}, {} added and {} moved", done.box_name, done.outcome.added, done.outcome.moved), "link": link}))
}
