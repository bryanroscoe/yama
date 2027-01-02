//! `get_print_projects`, `make_print_project`, `update_print_project`, `add_to_print_project`
//! and `set_print_project_art` (print.rs): an assistant reads their proxy print projects
//! (pictures, their quality, what still needs one, the print log), makes one from a deck or a
//! list with the sharpest MPC Autofill images, marks one in progress or done, and notes on its
//! print log how a print came out and each cut tried on it (the cutting machine's settings and
//! whether it went through; Bryan, 8 Dec 2026). `add_to_print_project` adds cards to the end of
//! one in progress (16 Dec 2026); `set_print_project_art` picks or replaces card artwork on an in-
//! progress project (17 Dec 2026), and its card back (30 Dec 2026); `remove_from_print_project`
//! takes lines out or changes their copies (30 Dec 2026: an assistant cutting a project from 11
//! cards to 8 had to make a new one); `record_print_batch` (changes.rs) stages a finished batch into
//! the collection. Bryan, 7 Dec 2026: "I do want to be able to make proxies for this deck and record that
//! they're in progress versus done." Making, art picking and marking save directly, privately, and
//! change no deck or card; the PDF is made in Yama's page, in their browser.

use super::args as arg;
use super::registry::Ctx;
use crate::error::{AppError, AppResult};
use crate::mpc::{self, Image};
use crate::print::{self, Base};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::fmt::Write as _;

/// Lines a list shows before the rest are counted.
const SHOW_LINES: usize = 300;
/// Cards one `cards` list may name.
const MAX_LIST: usize = 1000;

fn page(id: &str) -> String {
    format!("/print/{id}")
}

/// The caller's project by id or (case-insensitive) exact name, else one whose name contains it.
pub(super) async fn project_id(pool: &SqlitePool, owner: &str, wanted: &str) -> AppResult<String> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT id, name FROM print_projects WHERE owner_id = ?1 AND (id = ?2 OR lower(name) = lower(?2) OR instr(lower(name), lower(?2)) > 0)
         ORDER BY id = ?2 DESC, lower(name) = lower(?2) DESC, updated_at DESC LIMIT 10",
    )
    .bind(owner)
    .bind(wanted)
    .fetch_all(pool)
    .await?;
    match rows.as_slice() {
        [] => Err(AppError::NotFound("print project")),
        [(id, _), ..] if id == wanted => Ok(id.clone()),
        [(id, _)] => Ok(id.clone()),
        [(id, name), ..] if name.eq_ignore_ascii_case(wanted) => Ok(id.clone()),
        many => Err(AppError::bad(format!("Several print projects match \"{wanted}\": {}. Say which.", many.iter().map(|(_, n)| n.as_str()).collect::<Vec<_>>().join(", ")))),
    }
}

/// Magic's own card back as a Scryfall picture's id (packages/core types.ts `MAGIC_BACK_ID`).
const MAGIC_BACK_ID: &str = "0aeebaf5-8c7d-4636-9e82-8c27447861f7";

/// A picture's resolution and tier as the page names them (quality.ts).
fn quality(img: &Value) -> (Option<u64>, &'static str) {
    let dpi = match img["src"].as_str() {
        Some("scryfall") => Some(300),
        // Yama's own scan of the card back (types.ts YAMA_PICTURES), or a custom card rendered natively at print DPI.
        Some("yama" | "custom") => Some(1200),
        Some(_) => img["dpi"].as_u64(),
        None => None,
    };
    let upscaled = img["tags"].as_array().is_some_and(|t| t.iter().any(|t| t == mpc::UPSCALED_TAG));
    let rank = if upscaled { dpi.map(|d| d.min(600)) } else { dpi };
    let tier = match rank {
        None => "unknown",
        Some(d) if d >= 1150 => "best",
        Some(d) if d >= 780 => "great",
        Some(d) if d >= 580 => "good",
        Some(_) => "low",
    };
    (dpi, tier)
}

fn picture(img: &Value) -> String {
    let (dpi, tier) = quality(img);
    let at = dpi.map(|d| format!(", {d} dpi ({tier})")).unwrap_or_default();
    let stamp = if img["stamp"] == true { ", has a holo stamp" } else { "" };
    let upscaled = if img["tags"].as_array().is_some_and(|t| t.iter().any(|t| t == mpc::UPSCALED_TAG)) { ", an upscaled scan" } else { "" };
    match img["src"].as_str() {
        Some("mpc") => format!("MPC Autofill ({}){at}{upscaled}{stamp}", img["source"].as_str().unwrap_or("unknown maker")),
        // Magic's own card back (types.ts MAGIC_BACK_ID), from Scryfall's backs host.
        Some("scryfall") if img["id"] == MAGIC_BACK_ID => format!("the official Magic card back from Scryfall{at}"),
        Some("scryfall") => format!("Scryfall {} {}{at}", img["set"].as_str().unwrap_or("").to_uppercase(), img["number"].as_str().unwrap_or("")),
        Some("yama") => match img["id"].as_str() {
            Some(print::PROXY_MAGIC_BACK) => format!("the Proxy: The Gathering card back, made for Yama{at}"),
            Some("proxy-back-bleed") => format!("the Proxy: The Gathering bleed-tolerant card back, made for Yama{at}"),
            Some("magic-back-bleed") => format!("the official Magic bleed-tolerant card back, made for Yama{at}"),
            Some("mana-compass-bleed") => format!("the Five-Color Compass bleed-tolerant card back, made for Yama{at}"),
            Some("arcane-filigree-tile") => format!("the Arcane Filigree seamless pattern card back, made for Yama{at}"),
            Some("celestial-weave-tile") => format!("the Celestial Astrolabe seamless pattern card back, made for Yama{at}"),
            Some("dark-leather-tile") => format!("the Diamond Grimoire Leather seamless pattern card back, made for Yama{at}"),
            _ => format!("the official Magic card back, scanned for Yama{at}"),
        },
        Some("custom") => match img["name"].as_str().filter(|s| !s.is_empty()) {
            Some(n) => format!("their custom card \"{n}\"{at}"),
            None => format!("their custom card{at}"),
        },
        Some("upload") => format!("their own upload{at}"),
        _ => "no picture yet".into(),
    }
}

/// A cut tried, as the print log keeps it: its settings, whether it went through, the note.
fn cut_words(c: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(m) = c["material"].as_str().filter(|m| !m.is_empty()) {
        parts.push(m.to_string());
    }
    for (k, word) in [("depth", "blade"), ("force", "force"), ("speed", "speed"), ("passes", "passes")] {
        match c[k].as_i64() {
            Some(n) => parts.push(format!("{word} {n}")),
            None => parts.push(format!("{word} not noted")),
        }
    }
    let result = match c["result"].as_str() {
        Some("through") => "went through",
        Some("partly") => "went through only in places",
        _ => "didn't go through",
    };
    let mut out = format!("{}; {result}", parts.join(", "));
    if let Some(n) = c["note"].as_str().filter(|n| !n.is_empty()) {
        let _ = write!(out, ". Their note: {n}");
    }
    out
}

fn status_word(s: &str) -> &'static str {
    if s == "done" { "done" } else { "in progress" }
}

fn visibility_word(s: &str) -> &'static str {
    match s {
        "public" => "public",
        "link" => "shared by link",
        _ => "private",
    }
}

async fn deck_name(pool: &SqlitePool, owner: &str, deck: Option<&str>) -> AppResult<Option<String>> {
    let Some(deck) = deck else { return Ok(None) };
    Ok(sqlx::query_scalar("SELECT name FROM decks WHERE id = ? AND owner_id = ?").bind(deck).bind(owner).fetch_optional(pool).await?)
}

async fn log_lines(pool: &SqlitePool, owner: &str, project: Option<&str>, limit: i64) -> AppResult<String> {
    let mut out = String::new();
    for e in print::log::list(pool, owner, project, limit, None).await? {
        let mode = match e["mode"].as_str() {
            Some("duplex") => "fronts and backs",
            Some("backs") => "backs",
            Some("alignment") => "a duplex test sheet",
            _ => "fronts",
        };
        let _ = write!(out, "- {}: {} of \"{}\", {} sheets, {} cards", e["printed_at"].as_str().unwrap_or(""), mode, e["project_name"].as_str().unwrap_or(""), e["sheets"], e["cards"]);
        if let Some(pages) = e["pages"].as_str().filter(|p| !p.is_empty()) {
            if pages == "reprint" {
                out.push_str(", reprint");
            } else if let Some(rest) = pages.strip_prefix("reprint ") {
                let _ = write!(out, ", reprint (sheets {rest})");
            } else {
                let _ = write!(out, ", sheets {pages}");
            }
        }
        if let Some(d) = e["dpi"].as_i64() {
            let _ = write!(out, ", {d} dpi");
        }
        if let Some(p) = e["profile_name"].as_str() {
            let _ = write!(out, ", profile \"{p}\"");
        }
        match e["outcome"].as_str() {
            Some("good") => out.push_str(", came out well"),
            Some("reprint") => out.push_str(", needs a reprint"),
            _ => {}
        }
        if let Some(n) = e["note"].as_str().filter(|n| !n.is_empty()) {
            let _ = write!(out, ". Their note: {n}");
        }
        let _ = write!(out, " (entry {})", e["id"].as_str().unwrap_or(""));
        for c in e["cuts"].as_array().into_iter().flatten() {
            let _ = write!(out, "\n  - cut tried {}: {}", c["at"].as_str().unwrap_or(""), cut_words(c));
        }
        out.push('\n');
    }
    Ok(out)
}

/// One project in full: where it stands, its pictures and their quality, and its print log.
async fn detail(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<String> {
    let p = print::read(pool, owner, id).await?;
    let doc = &p["doc"];
    let cards = doc["cards"].as_array().cloned().unwrap_or_default();
    let mut out = String::new();
    let _ = write!(out, "Print project \"{}\" (id {id}): {}", p["name"].as_str().unwrap_or(""), status_word(p["status"].as_str().unwrap_or("")));
    if let Some(d) = p["done_at"].as_str() {
        let _ = write!(out, " since {d}");
    }
    let _ = write!(out, ", {}, version {}. {} cards in {} lines.", visibility_word(p["visibility"].as_str().unwrap_or("")), p["version"], p["copies"], cards.len());
    if let Some(name) = deck_name(pool, owner, p["deck_id"].as_str()).await? {
        let _ = write!(out, " Made from their deck \"{name}\".");
    }
    let _ = writeln!(out, " Page: {}.", page(id));
    if doc["forReprints"] == true {
        out.push_str("It collects cards reprinted for other projects: they replace ones that failed, so don't add them to the collection as well.\n");
    }
    let s = &doc["settings"];
    let _ = writeln!(
        out,
        "Prints at {} dpi on {} paper; pictures below that are {}; holo stamps {}.",
        s["dpi"].as_u64().unwrap_or(1200),
        s["page"].as_str().unwrap_or("letter"),
        match s["upscale"].as_str().unwrap_or("ai") {
            "off" => "left as they are",
            "bicubic" => "upscaled (bicubic)",
            "lanczos" => "upscaled (Lanczos)",
            _ => "upscaled (AI below 600 dpi, Lanczos above)",
        },
        match (s["avoidStamp"].as_bool().unwrap_or(true), &s["coverStamp"]) {
            // The frame's notch stays, for a real holo sticker.
            (_, Value::String(v)) if v == "spot" => "emptied when printed, keeping the notch as a spot for a sticker",
            (_, Value::Bool(true)) => "painted out when printed",
            (true, _) => "avoided where another picture has none",
            (false, _) => "left alone",
        }
    );
    if let Some(colour) = colour_words(s) {
        let _ = writeln!(out, "Pictures print with {colour}.");
    }
    let _ = writeln!(out, "{}", sheet_words(s, &cards));
    let flip = match s["flip"].as_str().unwrap_or("long") {
        "hand" => "turned over by hand (fed other end first)",
        "hand-same" => "turned over by hand (fed same end first)",
        "short" => "duplex, short edge",
        _ => "duplex, long edge",
    };
    let num = |k: &str| s[k].as_f64().unwrap_or(0.0);
    let _ = write!(
        out,
        "Layout: {}, {flip}; back alignment: turn {}°, right {} mm, down {} mm",
        if s["landscape"] == true { "landscape" } else { "portrait" },
        num("backRotate"),
        num("backOffsetX"),
        num("backOffsetY"),
    );
    if matches!(s["registration"].as_str(), Some("scm" | "silhouette")) {
        let mat = if s["cutMat"].as_str() == Some("electrostatic") { "Electrostatic 12×12 mat" } else { "Standard 12×12 mat" };
        let (cx, cy) = (num("cutShiftX"), num("cutShiftY"));
        if cx != 0.0 || cy != 0.0 {
            let _ = write!(out, "; cutter: {mat}, cut offset right {} mm, down {} mm", signed(cx, 2), signed(cy, 2));
        } else {
            let _ = write!(out, "; cutter: {mat}");
        }
    }
    out.push_str(".\n");
    if let Some(words) = live_words(pool, owner, s).await? {
        let _ = writeln!(out, "{words}");
    }
    let mut tiers = [0usize; 5];
    let mut missing: Vec<String> = Vec::new();
    let mut low: Vec<String> = Vec::new();
    for c in &cards {
        for (face, name) in [("front", c["name"].as_str()), ("back", c["backName"].as_str())] {
            let img = &c[face];
            if img.is_object() {
                let (dpi, tier) = quality(img);
                tiers[["best", "great", "good", "low", "unknown"].iter().position(|t| *t == tier).unwrap_or(4)] += 1;
                if tier == "low" && face == "front" {
                    low.push(format!("{} ({} dpi)", name.unwrap_or(""), dpi.unwrap_or(0)));
                }
            } else if face == "front" || name.is_some() {
                missing.push(name.unwrap_or("").to_string());
            }
        }
    }
    let _ = writeln!(out, "Pictures: {} best (1200 dpi), {} great (800+), {} good (600+), {} low, {} unknown resolution.", tiers[0], tiers[1], tiers[2], tiers[3], tiers[4]);
    if !missing.is_empty() {
        let _ = writeln!(out, "No picture yet: {}.", missing.join(", "));
    }
    if !low.is_empty() {
        let _ = writeln!(out, "Low resolution (upscaled when printed): {}.", low.join(", "));
    }
    let back = card_back_words(&doc);
    let _ = writeln!(out, "Card back: {back}.");
    let dfc_backs = match s["dfcBacks"].as_str() {
        Some("both") => "both",
        Some("pair") => "pair",
        Some("beside") => "beside",
        _ => "behind",
    };
    let reprint_cards: Vec<(usize, String)> = cards
        .iter()
        .filter_map(|c| {
            let keys = c["reprints"].as_array().filter(|a| !a.is_empty())?;
            let name = c["name"].as_str().unwrap_or("");
            let is_dfc = c["backName"].is_string();
            if !is_dfc {
                let n = keys.len();
                return Some((n, if n > 1 { format!("{n} {name}") } else { name.to_string() }));
            }
            if dfc_backs == "behind" {
                let copies: std::collections::HashSet<&str> = keys.iter().filter_map(|v| v.as_str()?.split(':').next()).collect();
                let n = copies.len();
                return (n > 0).then(|| (n, if n > 1 { format!("{n} {name}") } else { name.to_string() }));
            }
            let mut first_copies = std::collections::BTreeSet::<u32>::new();
            let mut second_copies = std::collections::BTreeSet::<u32>::new();
            for k in keys.iter().filter_map(Value::as_str) {
                let Some((copy_s, part)) = k.split_once(':') else {
                    if let Ok(copy) = k.parse::<u32>() {
                        first_copies.insert(copy);
                        second_copies.insert(copy);
                    }
                    continue;
                };
                let Ok(copy) = copy_s.parse::<u32>() else {
                    continue;
                };
                match (dfc_backs, part) {
                    ("both" | "pair", "front") => {
                        first_copies.insert(copy);
                    }
                    ("both" | "pair", "two_sided" | "back") => {
                        second_copies.insert(copy);
                    }
                    ("beside", "front") => {
                        first_copies.insert(copy);
                    }
                    ("beside", "back") => {
                        second_copies.insert(copy);
                    }
                    ("beside", "two_sided") => {
                        first_copies.insert(copy);
                        second_copies.insert(copy);
                    }
                    _ => {}
                }
            }
            let (first, second) = (first_copies.len(), second_copies.len());
            let slots = first + second;
            if slots == 0 {
                return None;
            }
            let (first_label, second_label) = match dfc_backs {
                "pair" => ("deck copy", "deck box copy"),
                "both" => ("deck front", "two-sided"),
                _ => ("front face", "back face"),
            };
            let desc = if first > 0 && second == 0 {
                if first > 1 { format!("{first} {name} ({first_label} only)") } else { format!("{name} ({first_label} only)") }
            } else if second > 0 && first == 0 {
                if second > 1 { format!("{second} {name} ({second_label} only)") } else { format!("{name} ({second_label} only)") }
            } else if first_copies == second_copies {
                if first > 1 { format!("{first} {name}") } else { name.to_string() }
            } else {
                format!("{name} ({first} {first_label}, {second} {second_label})")
            };
            Some((slots, desc))
        })
        .collect();
    if !reprint_cards.is_empty() {
        let total: usize = reprint_cards.iter().map(|(n, _)| *n).sum();
        let shown: Vec<&str> = reprint_cards.iter().take(20).map(|(_, s)| s.as_str()).collect();
        let more = if reprint_cards.len() > 20 { format!(", and {} more", reprint_cards.len() - 20) } else { String::new() };
        let _ = writeln!(
            out,
            "Marked for reprint: {total} {} in {} {} ({}{more}).",
            if total == 1 { "card" } else { "cards" },
            reprint_cards.len(),
            if reprint_cards.len() == 1 { "line" } else { "lines" },
            shown.join(", ")
        );
    }
    out.push_str("Cards:\n");
    for c in cards.iter().take(SHOW_LINES) {
        let _ = write!(out, "- {} {} (line {}): {}", c["count"], c["name"].as_str().unwrap_or(""), c["id"].as_str().unwrap_or(""), picture(&c["front"]));
        if let Some(b) = c["backName"].as_str() {
            let _ = write!(out, "; back face {b}: {}", picture(&c["back"]));
        } else if c["back"].is_object() {
            let _ = write!(out, "; own back: {}", picture(&c["back"]));
        }
        out.push('\n');
    }
    if cards.len() > SHOW_LINES {
        let _ = writeln!(out, "... and {} more lines.", cards.len() - SHOW_LINES);
    }
    let log = log_lines(pool, owner, Some(id), 10).await?;
    if log.is_empty() {
        out.push_str("Not printed yet.\n");
    } else {
        let _ = write!(out, "Printed (newest first):\n{log}");
    }
    for f in print::cut_files::out_of_date(pool, owner, Some(id)).await? {
        let _ = writeln!(
            out,
            "Their cut file (.{}) of {} was made with Cut offset {}, which is out of date: the cutter's is now {} on the {}. {}",
            f["format"].as_str().unwrap_or(""), f["made_at"].as_str().unwrap_or(""), offset_words(&f["offset"]), offset_words(&f["now"]), mat_words(f["mat"].as_str().unwrap_or("sticky")),
            if f["own_offset"] == true {
                "The project keeps its own Cut offset, so a new file would have the old one too: use_current_numbers (update_print_project), then they download it again before cutting."
            } else {
                "They download it again before cutting."
            },
        );
    }
    let batches = print::batch::list(pool, owner, id).await?;
    if batches.is_empty() {
        out.push_str("No finished batch recorded in their collection.\n");
    } else {
        out.push_str("Finished batches recorded in their collection as proxies (newest first):\n");
        for b in &batches {
            let _ = writeln!(out, "- {}: {}", b["created_at"].as_str().unwrap_or(""), batch_words(b));
        }
    }
    Ok(out)
}

/// Whether a project uses its profile's printer, paper and cutter numbers as they are, or a copy, and what they are now.
async fn live_words(pool: &SqlitePool, owner: &str, s: &Value) -> AppResult<Option<String>> {
    let account = print::gear::read(pool, owner).await?;
    let Some(p) = s["profileId"].as_str().and_then(|id| account.profiles.iter().find(|p| p.id == id)) else { return Ok(None) };
    let copies: Vec<_> = print::gear::LIVE_KEYS.iter().filter(|(_, k)| s[*k] != true).map(|(g, _)| *g).collect();
    if copies.is_empty() {
        return Ok(Some(format!("Its measured numbers are profile \"{}\"'s, as they are now.", p.name)));
    }
    let now: Vec<String> = copies.iter().filter_map(|g| {
        let (v, state) = account.current(p, *g, s);
        let differs = g.keys().iter().any(|k| s.get(*k).filter(|x| !x.is_null()).is_some_and(|x| x != &v[*k] && x.as_f64().zip(v[*k].as_f64()).is_none_or(|(a, b)| (a - b).abs() > 1e-9)));
        differs.then(|| match (g, state) {
            (_, "unset") => format!("{} not measured", g.words()),
            (print::gear::Group::Backs, _) => format!("backs {}", fit_words(&v)),
            (print::gear::Group::CutOffset, _) => format!("Cut offset {}", offset_words(&v)),
            _ => g.words().to_string(),
        })
    }).collect();
    let differ = if now.is_empty() { "the same as they are now".into() } else { format!("and profile \"{}\" now has {}", p.name, now.join("; ")) };
    Ok(Some(format!("It keeps its own copy of the {}, {differ} (update_print_project's use_current_numbers to follow the profile).", copies.iter().map(|g| g.words()).collect::<Vec<_>>().join(", "))))
}

/// How a project's common card back is described: its picture, or whether card-specific backs still print.
fn card_back_words(doc: &Value) -> String {
    if doc["back"].is_object() {
        return picture(&doc["back"]);
    }
    let sheet = print::sheet(&doc["settings"]);
    let has_card_backs = doc["cards"].as_array().into_iter().flatten().any(|c| {
        if c["backName"].is_string() {
            !matches!(sheet.dfc_backs, print::DfcBacks::Beside)
        } else {
            c["back"].is_object()
        }
    });
    if has_card_backs { "none (only card-specific backs print)".into() } else { "none (fronts only)".into() }
}

/// The sheet's grid and how this project's cards fill it, for adding cards that fill the last sheet.
fn sheet_words(settings: &Value, cards: &[Value]) -> String {
    let sheet = print::sheet(settings);
    let used = slots_used(&sheet, cards);
    let two_faced: i64 = cards.iter().filter(|c| c["backName"].is_string()).map(|c| c["count"].as_i64().unwrap_or(1)).sum();
    let dfc = match sheet.dfc_backs {
        print::DfcBacks::Beside => "a double-faced card's back face prints beside its front, in a slot of its own",
        print::DfcBacks::Pair => "each double-faced card prints twice, both two-sided (1 for the deck + 1 for the deck box)",
        print::DfcBacks::Both => "each double-faced card prints twice (1 front copy for the sleeved deck + 1 two-sided copy for a clear sleeve)",
        print::DfcBacks::Behind => "a double-faced card's back face prints behind its front (duplex), taking no slot of its own",
    };
    let own = if sheet.dfc_own_sheet {
        if matches!(sheet.dfc_backs, print::DfcBacks::Both) {
            "; two-sided copies start on their own sheets"
        } else {
            "; double-faced cards start on their own sheets"
        }
    } else {
        ""
    };
    let mut out = format!("Sheet: {} × {} grid, {} card slots a sheet; {dfc}{own}.", sheet.cols, sheet.rows, sheet.slots);
    if sheet.slots > 0 {
        if sheet.dfc_own_sheet {
            let single: i64 = cards.iter().filter(|c| !c["backName"].is_string()).map(|c| c["count"].as_i64().unwrap_or(1)).sum();
            let regular_slots = single + if matches!(sheet.dfc_backs, print::DfcBacks::Both) { two_faced } else { 0 };
            // Every card a double-faced copy prints as, less the sleeve copy already among the regular ones.
            let dfc_slots = used - regular_slots;
            let regular_sheets = (regular_slots + sheet.slots - 1) / sheet.slots;
            let dfc_sheets = (dfc_slots + sheet.slots - 1) / sheet.slots;
            let total_sheets = regular_sheets + dfc_sheets;
            let empty = if dfc_sheets > 0 { dfc_sheets * sheet.slots - dfc_slots } else { regular_sheets * sheet.slots - regular_slots };
            let _ = write!(
                out,
                " Its cards fill {used} slots ({two_faced} double-faced copies): {total_sheets} sheets ({regular_sheets} regular-backed, {dfc_sheets} double-faced), {empty} slots empty on the last."
            );
        } else {
            let sheets = (used + sheet.slots - 1) / sheet.slots;
            let empty = sheets * sheet.slots - used;
            let _ = write!(out, " Its cards fill {used} slots ({two_faced} double-faced copies): {sheets} sheets, {empty} slots empty on the last.");
        }
    }
    out
}

/// Regular-backed slots before the dedicated double-faced section when `dfc_own_sheet` is on.
fn regular_slots_used(sheet: &print::Sheet, cards: &[Value]) -> i64 {
    let single: i64 = cards.iter().filter(|c| !c["backName"].is_string()).map(|c| c["count"].as_i64().unwrap_or(1)).sum();
    let two_faced: i64 = cards.iter().filter(|c| c["backName"].is_string()).map(|c| c["count"].as_i64().unwrap_or(1)).sum();
    single + if matches!(sheet.dfc_backs, print::DfcBacks::Both) { two_faced } else { 0 }
}

/// The slots a project's cards fill, in print order (layout.ts `paginate`).
fn slots_used(sheet: &print::Sheet, cards: &[Value]) -> i64 {
    let per_dfc = sheet.dfc_backs.cards();
    cards.iter().map(|c| c["count"].as_i64().unwrap_or(1) * if c["backName"].is_string() { per_dfc } else { 1 }).sum()
}

fn is_reprint_pages(pages: Option<&str>) -> bool {
    pages.is_some_and(|p| p == "reprint" || p.starts_with("reprint "))
}

/// The last sheet a print log entry printed: its page range's last ("1-8, 9"), else all its sheets.
/// Selective card reprints ("reprint" / "reprint 1-2") pack a subset onto fresh sheets rather than
/// printing sheet N of the full project, so they don't advance the full-project sheet watermark.
fn last_sheet_printed(pages: Option<&str>, sheets: i64) -> i64 {
    if is_reprint_pages(pages) {
        return 0;
    }
    pages.and_then(|p| p.split(|c: char| !c.is_ascii_digit()).filter_map(|n| n.parse::<i64>().ok()).max()).unwrap_or(sheets)
}

/// A recorded batch in words: sets, copies, where, the receipt.
pub(super) fn batch_words(b: &Value) -> String {
    let sets = b["sets"].as_i64().unwrap_or(1);
    let place = b["container_name"].as_str().map(|n| format!("in {n}")).unwrap_or_else(|| if b["container_id"].is_string() { "in a container since deleted".into() } else { "not in a container".into() });
    let reference = b["lines"].as_array().map(|l| l.iter().filter(|l| l["exact"] == false).count()).unwrap_or(0);
    let skipped: Vec<String> = b["skipped"].as_array().into_iter().flatten().map(|s| format!("{} {}", s["qty"], s["name"].as_str().unwrap_or(""))).collect();
    let mut out = format!("{sets} {} of \"{}\" (version {}), {} proxies {place}", if sets == 1 { "set" } else { "sets" }, b["project_name"].as_str().unwrap_or(""), b["project_version"], b["copies"]);
    if reference > 0 {
        let _ = write!(out, ", {reference} printings filed under Yama's reference printing (the picture named none)");
    }
    if !skipped.is_empty() {
        let _ = write!(out, ", not recorded (no card Yama knows): {}", skipped.join(", "));
    }
    let _ = write!(out, " (receipt {})", b["id"].as_str().unwrap_or(""));
    out
}

/// `get_print_projects`: their projects (filtered by deck or status), or one in full.
pub(super) async fn get(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    if let Some(wanted) = arg::opt_text(args, "project", 200)? {
        let id = project_id(pool, &user.id, wanted).await?;
        return detail(pool, &user.id, &id).await;
    }
    let deck = match arg::opt_text(args, "deck", 200)? {
        Some(d) => Some(super::tools::deck_id(pool, &user.id, d).await?),
        None => None,
    };
    let status = arg::opt_text(args, "status", 20)?;
    if let Some(s) = status
        && !print::STATUSES.contains(&s)
    {
        return Err(AppError::bad("status: in_progress or done"));
    }
    let rows: Vec<Value> = print::list(pool, &user.id)
        .await?
        .into_iter()
        .filter(|p| deck.as_deref().is_none_or(|d| p["deck_id"].as_str() == Some(d)) && status.is_none_or(|s| p["status"].as_str() == Some(s)))
        .collect();
    if rows.is_empty() {
        let mut text = String::from("They have no print projects");
        if deck.is_some() || status.is_some() {
            text.push_str(" like that");
        }
        text.push_str(". make_print_project makes one from a deck or a list.");
        let log = log_lines(pool, &user.id, None, 5).await?;
        if !log.is_empty() {
            let _ = write!(text, "\nRecent prints:\n{log}");
        }
        return Ok(text);
    }
    let mut out = format!("{} print projects (newest change first):\n", rows.len());
    for p in &rows {
        let id = p["id"].as_str().unwrap_or("");
        let _ = write!(out, "- \"{}\" (id {id}, version {}): {}, {} cards, {}", p["name"].as_str().unwrap_or(""), p["version"], status_word(p["status"].as_str().unwrap_or("")), p["copies"], visibility_word(p["visibility"].as_str().unwrap_or("")));
        if let Some(name) = deck_name(pool, &user.id, p["deck_id"].as_str()).await? {
            let _ = write!(out, ", from deck \"{name}\"");
        }
        if p["for_reprints"] == true {
            out.push_str(", collects reprints from other projects");
        }
        if let Some(r) = p["reprints"].as_i64().filter(|r| *r > 0) {
            let _ = write!(out, ", {r} marked to reprint");
        }
        match p["printed"].as_i64() {
            Some(n) if n > 0 => {
                let _ = write!(out, ", printed {n} {} (last {})", if n == 1 { "time" } else { "times" }, p["last_printed"].as_str().unwrap_or(""));
            }
            _ => out.push_str(", not printed yet"),
        }
        let _ = writeln!(out, ", changed {}. {}", p["updated_at"].as_str().unwrap_or(""), page(id));
    }
    out.push_str("Give project for its pictures, their quality and its print log.");
    Ok(out)
}

/// One line to make, as asked.
struct Wanted {
    name: String,
    qty: i64,
    set: Option<String>,
    number: Option<String>,
}

/// A `cards` argument: {card, qty, set, number} each.
fn list_lines(list: &Value) -> AppResult<Vec<Wanted>> {
    let list = list.as_array().ok_or_else(|| AppError::bad("cards: a list of {card, qty}"))?;
    if list.is_empty() || list.len() > MAX_LIST {
        return Err(AppError::bad(format!("cards: 1 to {MAX_LIST} cards")));
    }
    let mut lines = Vec::new();
    for (i, c) in list.iter().enumerate() {
        let name = c["card"].as_str().map(str::trim).filter(|n| !n.is_empty() && n.chars().count() <= print::MAX_NAME).ok_or_else(|| AppError::bad(format!("cards[{i}].card: a card's name")))?;
        let qty = c.get("qty").and_then(Value::as_i64).unwrap_or(1);
        if !(1..=print::MAX_COPIES).contains(&qty) {
            return Err(AppError::bad(format!("cards[{i}].qty: 1 to {}", print::MAX_COPIES)));
        }
        let text = |k: &str| c[k].as_str().map(str::trim).filter(|s| !s.is_empty() && s.len() <= 20).map(str::to_string);
        lines.push(Wanted { name: name.to_string(), qty, set: text("set"), number: text("number") });
    }
    Ok(lines)
}

fn image_json(img: &Image) -> Value {
    // Yama's own pick: the holo stamp pass may swap it when the page opens.
    let mut v = json!({"src": "mpc", "id": img.id, "name": img.name, "source": img.source, "dpi": img.dpi, "size": img.size, "auto": true});
    if !img.tags.is_empty() {
        v["tags"] = json!(img.tags);
    }
    v
}

fn picked_mpc_image(img: &Image) -> Value {
    // Explicit art pick: keeps `picked: true` (no `auto: true`), so the holo stamp pass leaves it alone.
    let mut v = json!({"src": "mpc", "id": img.id, "name": img.name, "source": img.source, "dpi": img.dpi, "size": img.size, "picked": true});
    if !img.tags.is_empty() {
        v["tags"] = json!(img.tags);
    }
    v
}

fn scryfall(printing: &Value, face: &str) -> Value {
    if printing["id"].as_str().is_none() {
        return Value::Null;
    }
    json!({"src": "scryfall", "id": printing["id"], "face": face, "set": printing["set"], "number": printing["number"]})
}

/// Lines as `make_print_project` and `add_to_print_project` make them: each face given MPC
/// Autofill's sharpest image (Scryfall's printing when it has none), with MPC Autofill's card backs.
struct Built {
    cards: Vec<Value>,
    backs: Vec<Image>,
    from_mpc: usize,
    from_scryfall: usize,
    none: Vec<String>,
    mpc_note: Option<&'static str>,
}

async fn build_lines(st: &crate::routes::AppState, user: &crate::auth::User, wanted: &[Wanted]) -> AppResult<Built> {
    let pool = &st.pool;
    st.limits.print_saves.check_user(user)?;
    st.limits.print_lookups.check_user(user)?;
    let resolved = print::resolve(pool, &wanted.iter().map(|w| print::Wanted { name: w.name.clone(), set: w.set.clone(), number: w.number.clone() }).collect::<Vec<_>>()).await?;

    // MPC Autofill's images for every face: one search, its card backs too.
    let mut names: Vec<String> = Vec::new();
    let mut tokens: Vec<String> = Vec::new();
    for (w, r) in wanted.iter().zip(&resolved) {
        let front = r["card"].as_str().unwrap_or(&w.name).to_string();
        let into = if r["token"] == true { &mut tokens } else { &mut names };
        into.push(front);
        if let Some(b) = r["back_name"].as_str() {
            into.push(b.to_string());
        }
    }
    let mut mpc_note = None;
    let answer = if st.cfg.offline {
        mpc_note = Some("MPC Autofill isn't reachable from this server, so pictures come from Scryfall.");
        None
    } else {
        // Each name once, then MPC Autofill's limit; the rest get Scryfall's pictures.
        let mut seen = std::collections::HashSet::new();
        names.retain(|n| seen.insert(n.to_lowercase()));
        let mut seen = std::collections::HashSet::new();
        tokens.retain(|n| seen.insert(n.to_lowercase()));
        names.truncate(mpc::MAX_NAMES);
        tokens.truncate(mpc::MAX_NAMES - names.len());
        st.limits.mpc_images.check_user_n(user, mpc::search_cost(mpc::MPCFILL, &names, &tokens))?;
        match mpc::answer_in_time(&st.http, mpc::MPCFILL, &names, &tokens, true).await {
            Ok(a) => Some(a),
            Err(e) => {
                tracing::warn!("print project pictures: MPC Autofill: {e:?}");
                mpc_note = Some("MPC Autofill didn't answer, so pictures come from Scryfall; pick MPC Autofill's in Yama later.");
                None
            }
        }
    };
    let images = |name: &str, token: bool| -> Vec<Image> {
        answer.as_ref().and_then(|a| a[if token { "tokens" } else { "cards" }].get(name)).and_then(|v| serde_json::from_value::<Vec<Image>>(v.clone()).ok()).unwrap_or_default()
    };
    let best = |name: &str, token: bool| -> Option<Value> {
        let list = images(name, token);
        mpc::best_first(&list).first().map(|i| image_json(i))
    };
    let (mut from_mpc, mut from_scryfall, mut none) = (0, 0, Vec::new());
    let mut cards = Vec::new();
    for (w, r) in wanted.iter().zip(&resolved) {
        let token = r["token"] == true;
        let front_name = r["card"].as_str().unwrap_or(&w.name).to_string();
        let mut card = json!({"id": uuid::Uuid::new_v4().simple().to_string(), "name": front_name, "count": w.qty});
        if r["found"] == true {
            card["oracleId"] = r["oracle_id"].clone();
            card["type"] = r["type"].clone();
            card["mv"] = r["mv"].clone();
            card["colors"] = r["colors"].clone();
            if token {
                card["token"] = json!(true);
            }
        }
        let mut pick = |face_name: &str, face: &str| -> Value {
            if let Some(img) = best(face_name, token) {
                from_mpc += 1;
                return img;
            }
            let s = scryfall(&r["printing"], face);
            if s.is_null() {
                none.push(face_name.to_string());
            } else {
                from_scryfall += 1;
            }
            s
        };
        card["front"] = pick(&front_name, "front");
        if let Some(b) = r["back_name"].as_str() {
            card["backName"] = json!(b);
            card["back"] = pick(b, "back");
        }
        cards.push(card);
    }
    let backs: Vec<Image> = answer.as_ref().and_then(|a| a["cardbacks"].as_array()).map(|l| l.iter().filter_map(|v| serde_json::from_value::<Image>(v.clone()).ok()).collect()).unwrap_or_default();
    Ok(Built { cards, backs, from_mpc, from_scryfall, none, mpc_note })
}

/// `make_print_project`: a project from one of their decks or a list, each face given MPC
/// Autofill's sharpest image (Scryfall's printing when it has none), saved privately.
pub(super) async fn make(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    let op = arg::opt_text(args, "op_id", 64)?;
    if let Some(op) = op
        && (op.len() < 8 || !op.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
    {
        return Err(AppError::bad("op_id: 8 to 64 letters, digits, - or _"));
    }
    let status = arg::opt_text(args, "status", 20)?.unwrap_or("in_progress");
    if !print::STATUSES.contains(&status) {
        return Err(AppError::bad("status: in_progress or done"));
    }
    // A retry's id: the account's and the whole op_id's, so it can't meet another account's or another call's.
    let id = match op {
        Some(op) => format!("mcp-{}", &crate::util::sha256_hex(&format!("{}\n{op}", user.id))[..32]),
        None => uuid::Uuid::new_v4().simple().to_string(),
    };
    if op.is_some() && print::read(pool, &user.id, &id).await.is_ok() {
        // Made before: answered as it is now (a status changed since stays changed).
        return Ok(format!("That print project was already made (id {id}); nothing new was made.\n{}", detail(pool, &user.id, &id).await?));
    }
    // What to print: a deck's commanders and main deck, or the list given.
    let (deck_id, default_name, wanted) = match (arg::opt_text(args, "deck", 200)?, args.get("cards")) {
        (Some(_), Some(_)) => return Err(AppError::bad("Give deck or cards, not both.")),
        (Some(d), None) => {
            let deck = super::tools::deck_id(pool, &user.id, d).await?;
            let (name, version): (String, Option<String>) = sqlx::query_as("SELECT name, current_version_id FROM decks WHERE id = ? AND owner_id = ?").bind(&deck).bind(&user.id).fetch_one(pool).await?;
            let cards = match version {
                Some(v) => crate::decks::load_version_cards(pool, &v).await?,
                None => Vec::new(),
            };
            let mut lines: Vec<Wanted> = Vec::new();
            for board in [crate::decks::Board::Commander, crate::decks::Board::Main] {
                for c in cards.iter().filter(|c| c.board == board) {
                    // More copies than a line holds (a deck may have 150 Islands): more lines.
                    let mut left = c.qty.max(1);
                    while left > 0 {
                        let n = left.min(print::MAX_COPIES);
                        lines.push(Wanted { name: c.name.clone(), qty: n, set: None, number: None });
                        left -= n;
                    }
                }
            }
            (Some(deck), format!("{name} proxies"), lines)
        }
        (None, Some(list)) => (None, "Proxies".to_string(), list_lines(list)?),
        (None, None) => return Err(AppError::bad("Give deck (one of theirs) or cards (a list).")),
    };
    if wanted.is_empty() {
        return Err(AppError::bad("That deck has no cards to print."));
    }
    if wanted.len() > print::MAX_CARDS {
        return Err(AppError::bad(format!("At most {} card lines in a project.", print::MAX_CARDS)));
    }
    let name = arg::opt_text(args, "name", print::MAX_TITLE)?.map(|n| n.chars().filter(|c| !c.is_control()).collect::<String>()).filter(|n| !n.trim().is_empty()).unwrap_or(default_name);
    let Built { cards, backs, from_mpc, from_scryfall, none, mpc_note } = build_lines(st, user, &wanted).await?;
    let settings = print::profiles::default_settings(pool, &user.id)
        .await?
        .unwrap_or_else(|| json!({"dfcBacks": "pair", "dfcOwnSheet": true}));
    // The card back: the one the default profile names (`cardBack`, types.ts), else MPC Autofill's first.
    let back = match settings["cardBack"].as_str() {
        Some("magic") => json!({"src": "scryfall", "id": MAGIC_BACK_ID, "face": "front", "picked": true}),
        Some("magic-scan") => json!({"src": "yama", "id": print::SCANNED_MAGIC_BACK, "picked": true}),
        Some(id) if print::YAMA_PICTURES.contains(&id) => json!({"src": "yama", "id": id, "picked": true}),
        Some(id) => backs.iter().find(|b| b.id == id).map(image_json).unwrap_or_else(|| json!({"src": "mpc", "id": id})),
        None => backs.first().map(image_json).unwrap_or(Value::Null),
    };
    let (doc, copies) = print::clean_doc(&json!({"cards": cards, "back": back, "settings": settings}))?;
    match print::save(pool, &user.id, &id, &name, &doc, copies, Base::New, deck_id.as_deref()).await {
        // The same op_id sent twice at once: the other call made it.
        Err(AppError::Conflict(_)) if op.is_some() => {
            return Ok(format!("That print project was already made (id {id}); nothing new was made.\n{}", detail(pool, &user.id, &id).await?));
        }
        other => other?,
    };
    if status == "done" {
        print::set_status(pool, &user.id, &id, "done").await?;
    }
    let mut out = format!("Made print project \"{name}\" (id {id}), {}, private: {copies} cards in {} lines. ", status_word(status), wanted.len());
    let _ = write!(out, "Pictures: {from_mpc} faces from MPC Autofill (the sharpest each has, the card as printed before other art), {from_scryfall} from Scryfall (about 300 dpi; upscaled when printed)");
    if none.is_empty() {
        out.push_str(". ");
    } else {
        let _ = write!(out, ", and none yet for {}. ", none.join(", "));
    }
    if let Some(n) = mpc_note {
        let _ = write!(out, "{n} ");
    }
    let _ = write!(
        out,
        "Card back: {}. They check pictures, holo stamps (looked at when the page opens), the layout and print at {}: the PDF is made in their browser. Mark it done with update_print_project.",
        card_back_words(&doc),
        page(&id)
    );
    Ok(out)
}

/// `add_to_print_project`: cards added to the end of an in-progress project not printed yet, in
/// place: its lines, their pictures, its card back, order and settings stay as they are. The
/// caller names the version it read, so cards aren't added to a project changed since; the new
/// lines' ids come from `op_id`, so a retry finds them there and adds nothing.
pub(super) async fn append(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    let id = project_id(pool, &user.id, arg::text(args, "project")?).await?;
    let op = arg::text(args, "op_id")?;
    if !(8..=64).contains(&op.len()) || !op.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-') {
        return Err(AppError::bad("op_id: 8 to 64 letters, digits, - or _"));
    }
    let version = args.get("version").and_then(Value::as_i64).ok_or_else(|| AppError::bad("version: the project's version, as get_print_projects gives it"))?;
    let wanted = list_lines(args.get("cards").ok_or_else(|| AppError::bad("cards: the cards to add"))?)?;
    // Line ids carry the op_id and the cards asked for, so a retry is found, and the same op_id
    // sent with other cards is refused rather than taken for one.
    let of_op = format!("mcp-{}-", &crate::util::sha256_hex(&format!("{}\n{op}", user.id))[..16]);
    let of_call = format!("{of_op}{}-", &crate::util::sha256_hex(&args["cards"].to_string())[..16]);
    let line_id = |i: usize| format!("{of_call}{i}");
    let added_before = |p: &Value| -> AppResult<bool> {
        let ids: Vec<&str> = p["doc"]["cards"].as_array().into_iter().flatten().filter_map(|c| c["id"].as_str()).filter(|i| i.starts_with(&of_op)).collect();
        if ids.iter().any(|i| !i.starts_with(&of_call)) {
            return Err(AppError::bad("op_id: that op_id already added other cards to this project. Use a new op_id for new cards."));
        }
        Ok(!ids.is_empty())
    };
    let already = |p: &Value| format!("Those cards were already added with this op_id (project now at version {}); nothing new was added.", p["version"]);
    let p = print::read(pool, &user.id, &id).await?;
    if added_before(&p)? {
        return Ok(format!("{}\n{}", already(&p), detail(pool, &user.id, &id).await?));
    }
    if p["status"] != "in_progress" {
        return Err(AppError::bad(format!("Print project {id} is marked done: cards are added only to one in progress. Mark it in progress first if it isn't finished.")));
    }
    if p["version"].as_i64() != Some(version) {
        return Err(AppError::Conflict(format!("Print project {id} is at version {}, not {version}: it changed since it was read. Read it again (get_print_projects) and decide again.", p["version"])));
    }
    let mut cards = p["doc"]["cards"].as_array().cloned().unwrap_or_default();
    // Printed already: new cards go after the last card, so only in print order "added", and
    // only when every sheet printed is full of the cards before them (a printed sheet unchanged).
    let rows = print::printed_rows(pool, &user.id, &id).await?;
    let logs = print::log_key(&rows);
    let printed: Vec<(Option<String>, i64)> = rows.into_iter().map(|(_, pages, sheets)| (pages, sheets)).collect();
    let full_printed: Vec<&(Option<String>, i64)> = printed.iter().filter(|(pages, _)| !is_reprint_pages(pages.as_deref())).collect();
    if !full_printed.is_empty() {
        let logged = full_printed.iter().map(|(pages, sheets)| last_sheet_printed(pages.as_deref(), *sheets)).max().unwrap_or(0);
        let settings = &p["doc"]["settings"];
        let sheet = print::sheet(settings);
        let full = if sheet.slots > 0 {
            let slots = if sheet.dfc_own_sheet { regular_slots_used(&sheet, &cards) } else { slots_used(&sheet, &cards) };
            slots / sheet.slots
        } else {
            0
        };
        if settings["sort"].as_str().is_some_and(|s| s != "added") {
            return Err(AppError::bad(format!("Print project {id} has been printed and sorts its cards by {}: new cards would move cards on the printed sheets. Make a new project for them, or set Order to \"Added\" in Yama first.", settings["sort"].as_str().unwrap_or(""))));
        }
        if sheet.dfc_own_sheet && logged > full {
            return Err(AppError::bad(format!(
                "Print project {id} has been printed past its full regular sheets ({full}) and puts double-faced cards on their own sheets: adding cards could shift the printed sheets. Make a new project for them, or turn off \"Put double-faced cards on their own sheets\" in Yama first."
            )));
        }
        let Some(said) = args.get("printed_sheets").and_then(Value::as_i64) else {
            return Err(AppError::bad(format!(
                "Print project {id} has been printed: its print log goes up to sheet {logged}, and its first {full} {} are full. To add cards after them, give printed_sheets: the last sheet printed (at least {logged}); the cards then start on the sheet after the last full one.",
                if sheet.dfc_own_sheet { "regular sheets" } else { "sheets" }
            )));
        };
        if said < 1 {
            return Err(AppError::bad("printed_sheets: a sheet number from 1"));
        }
        if said < logged {
            return Err(AppError::bad(format!("printed_sheets: its print log goes up to sheet {logged}, past {said}.")));
        }
        if said > full {
            if sheet.dfc_own_sheet {
                return Err(AppError::bad(format!(
                    "Print project {id} has {full} full regular sheets, and sheet {said} was printed: adding cards could shift printed partial or double-faced sheets. Make a new project for them, or turn off \"Put double-faced cards on their own sheets\" in Yama first."
                )));
            }
            return Err(AppError::bad(format!(
                "Print project {id} has {full} full sheets, and sheet {said} was printed: new cards would land on a printed sheet ({} slots a sheet). Make a new project for them.",
                sheet.slots
            )));
        }
    }
    if cards.len() + wanted.len() > print::MAX_CARDS {
        return Err(AppError::bad(format!("At most {} card lines in a project; it has {}.", print::MAX_CARDS, cards.len())));
    }
    let Built { cards: new, from_mpc, from_scryfall, none, mpc_note, .. } = build_lines(st, user, &wanted).await?;
    let copies_added: i64 = new.iter().map(|c| c["count"].as_i64().unwrap_or(1)).sum();
    for (i, mut card) in new.into_iter().enumerate() {
        card["id"] = json!(line_id(i));
        cards.push(card);
    }
    let mut doc = p["doc"].clone();
    doc["cards"] = json!(cards);
    let (doc, copies) = print::clean_doc(&doc)?;
    let name = p["name"].as_str().unwrap_or("Untitled proxies");
    match print::save(pool, &user.id, &id, name, &doc, copies, Base::Append { version, logs }, None).await {
        // The same call twice at once, or a change on the page meanwhile: the read says which.
        Err(AppError::Conflict(e)) => {
            let now = print::read(pool, &user.id, &id).await?;
            if added_before(&now)? {
                return Ok(format!("{}\n{}", already(&now), detail(pool, &user.id, &id).await?));
            }
            return Err(AppError::Conflict(e));
        }
        other => other?,
    };
    let mut out = format!("Added {copies_added} cards in {} lines to the end of print project \"{name}\" (id {id}); its other cards, pictures, card back and settings are as they were. ", wanted.len());
    let _ = write!(out, "Pictures: {from_mpc} faces from MPC Autofill, {from_scryfall} from Scryfall");
    if none.is_empty() {
        out.push_str(". ");
    } else {
        let _ = write!(out, ", and none yet for {}. ", none.join(", "));
    }
    if let Some(n) = mpc_note {
        let _ = write!(out, "{n} ");
    }
    let _ = write!(out, "They check it at {}.\n{}", page(&id), detail(pool, &user.id, &id).await?);
    Ok(out)
}

/// What one slot of a project's sheets holds, in print order: the line's id, the copy, the face
/// and whether it is the deck's copy of a double-faced card that prints twice (`Both`, `Pair`).
/// None is a slot left empty before the double-faced cards' own sheets.
type Slot = Option<(String, i64, &'static str, bool)>;

/// Every slot a project's cards fill, in print order "added" (packages/core layout.ts `paginate`;
/// `sheet.slots` already leaves out the slots kept empty).
fn placements(sheet: &print::Sheet, cards: &[Value]) -> Vec<Slot> {
    let mut out: Vec<Slot> = Vec::new();
    let beside = matches!(sheet.dfc_backs, print::DfcBacks::Beside);
    let faces = |out: &mut Vec<Slot>, c: &Value, id: &str, copy: i64| {
        let only = c["besideFace"].as_str();
        let back_beside = beside && c["backName"].is_string();
        if !back_beside || only.is_none_or(|f| f == "front") {
            out.push(Some((id.to_string(), copy, "front", false)));
        }
        if back_beside && only.is_none_or(|f| f == "back") {
            out.push(Some((id.to_string(), copy, "back", false)));
        }
    };
    let both = matches!(sheet.dfc_backs, print::DfcBacks::Both);
    let pair = matches!(sheet.dfc_backs, print::DfcBacks::Pair);
    let line = |c: &Value| (c["id"].as_str().unwrap_or("").to_string(), c["count"].as_i64().unwrap_or(1), c["backName"].is_string());
    if !sheet.dfc_own_sheet {
        for c in cards {
            let (id, count, two_faced) = line(c);
            for copy in 0..count {
                if two_faced && (both || pair) {
                    out.push(Some((id.clone(), copy, "front", true)));
                    out.push(Some((id.clone(), copy, "front", false)));
                } else {
                    faces(&mut out, c, &id, copy);
                }
            }
        }
        return out;
    }
    for c in cards {
        let (id, count, two_faced) = line(c);
        if two_faced && !both {
            continue;
        }
        for copy in 0..count {
            out.push(Some((id.clone(), copy, "front", two_faced)));
        }
    }
    if cards.iter().any(|c| c["backName"].is_string()) {
        if sheet.slots > 0 && !out.is_empty() && out.len() as i64 % sheet.slots != 0 {
            let pad = sheet.slots - out.len() as i64 % sheet.slots;
            out.extend((0..pad).map(|_| None));
        }
        for c in cards.iter().filter(|c| c["backName"].is_string()) {
            let (id, count, _) = line(c);
            for copy in 0..count {
                if pair {
                    out.push(Some((id.clone(), copy, "front", true)));
                }
                faces(&mut out, c, &id, copy);
            }
        }
    }
    out
}

/// One change `remove_from_print_project` was asked for: the line, and the copies it keeps.
struct LineChange {
    card: String,
    keep: i64,
}

fn parse_line_changes(list: &Value) -> AppResult<Vec<LineChange>> {
    let list = list.as_array().ok_or_else(|| AppError::bad("cards: a list of {card, keep}"))?;
    if list.is_empty() || list.len() > MAX_LIST {
        return Err(AppError::bad(format!("cards: 1 to {MAX_LIST} cards")));
    }
    let mut out = Vec::with_capacity(list.len());
    for (i, item) in list.iter().enumerate() {
        let o = item.as_object().ok_or_else(|| AppError::bad(format!("cards[{i}]: an object")))?;
        for k in o.keys() {
            if !matches!(k.as_str(), "card" | "keep") {
                return Err(AppError::bad(format!("cards[{i}].{k}: unknown field")));
            }
        }
        let card = o
            .get("card")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= print::MAX_NAME)
            .ok_or_else(|| AppError::bad(format!("cards[{i}].card: a card name or line id (1 to {} characters)", print::MAX_NAME)))?
            .to_string();
        let keep = match o.get("keep") {
            None | Some(Value::Null) => 0,
            Some(v) => v.as_i64().filter(|k| (0..=print::MAX_COPIES).contains(k)).ok_or_else(|| AppError::bad(format!("cards[{i}].keep: 0 to {}", print::MAX_COPIES)))?,
        };
        out.push(LineChange { card, keep });
    }
    Ok(out)
}

/// The answer a `remove_from_print_project` op already got, when this op_id has been used.
async fn lines_op_before(pool: &SqlitePool, owner: &str, op: &str, project: &str, asked: &str) -> AppResult<Option<String>> {
    let row: Option<(String, String, i64, String)> = sqlx::query_as("SELECT project_id, asked, version, summary FROM print_project_ops WHERE owner_id = ? AND op_id = ?")
        .bind(owner)
        .bind(op)
        .fetch_optional(pool)
        .await?;
    let Some((was_project, was_asked, version, summary)) = row else { return Ok(None) };
    if was_project != project || was_asked != asked {
        return Err(AppError::bad("op_id: that op_id already changed other cards. Use a new op_id for a new change."));
    }
    Ok(Some(format!("That change was already made with this op_id (it saved version {version}: {summary}); nothing more was changed.")))
}

/// `remove_from_print_project`: card lines taken out of an in-progress project, or the copies a
/// line prints changed, in place: the other lines, every picture, the card back, order and
/// settings stay. As `add_to_print_project`, the caller names the version it read; the op_id is
/// recorded with the save, so a retry is answered with what the first call did. A project
/// already printed changes only after its printed sheets (`printed_sheets`), so no printed
/// sheet's cards move.
pub(super) async fn remove(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    let id = project_id(pool, &user.id, arg::text_max(args, "project", 200)?).await?;
    let op = arg::text(args, "op_id")?;
    if !(8..=64).contains(&op.len()) || !op.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-') {
        return Err(AppError::bad("op_id: 8 to 64 letters, digits, - or _"));
    }
    let version = args
        .get("version")
        .and_then(Value::as_i64)
        .filter(|v| *v >= 1)
        .ok_or_else(|| AppError::bad("version: the project's version, as get_print_projects gives it"))?;
    let changes = parse_line_changes(args.get("cards").ok_or_else(|| AppError::bad("cards: the lines to take out or change"))?)?;
    let said_sheets = match args.get("printed_sheets") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_i64().filter(|n| *n >= 1).ok_or_else(|| AppError::bad("printed_sheets: a sheet number from 1"))?),
    };
    let asked = crate::util::sha256_hex(&json!({"cards": args["cards"], "printed_sheets": said_sheets}).to_string());
    if let Some(done) = lines_op_before(pool, &user.id, op, &id, &asked).await? {
        return Ok(format!("{done}\n{}", detail(pool, &user.id, &id).await?));
    }
    let p = print::read(pool, &user.id, &id).await?;
    if p["status"] != "in_progress" {
        return Err(AppError::bad(format!("Print project {id} is marked done: cards are changed only on one in progress. Mark it in progress first if it isn't finished.")));
    }
    if p["version"].as_i64() != Some(version) {
        // The same call, sent twice at once, may have just been saved by the other.
        if let Some(done) = lines_op_before(pool, &user.id, op, &id, &asked).await? {
            return Ok(format!("{done}\n{}", detail(pool, &user.id, &id).await?));
        }
        return Err(AppError::Conflict(format!("Print project {id} is at version {}, not {version}: it changed since it was read. Read it again (get_print_projects) and decide again.", p["version"])));
    }
    let before = p["doc"]["cards"].as_array().cloned().unwrap_or_default();
    // Each change found on the lines as they are, before any is made, so names don't shift.
    let mut keep: Vec<Option<i64>> = vec![None; before.len()];
    for (i, ch) in changes.iter().enumerate() {
        let idx = find_card_line(&before, &ch.card, &format!("cards[{i}]"))?;
        if keep[idx].is_some() {
            return Err(AppError::bad(format!("cards[{i}]: \"{}\" (line {}) is named twice.", before[idx]["name"].as_str().unwrap_or(&ch.card), before[idx]["id"].as_str().unwrap_or(""))));
        }
        keep[idx] = Some(ch.keep);
    }
    let mut after = Vec::with_capacity(before.len());
    let mut said = Vec::new();
    for (c, k) in before.iter().zip(&keep) {
        let name = c["name"].as_str().unwrap_or("");
        let was = c["count"].as_i64().unwrap_or(1);
        match *k {
            None => after.push(c.clone()),
            Some(0) => said.push(format!("took out {was} {name}")),
            Some(n) if n == was => {
                said.push(format!("{name} already prints {n}"));
                after.push(c.clone());
            }
            Some(n) => {
                let mut c = c.clone();
                // Reprint marks past the new count go with those copies (print::clean_doc).
                c["count"] = json!(n);
                said.push(format!("{name} from {was} to {n}"));
                after.push(c);
            }
        }
    }
    if after == before {
        return Ok(format!("Print project {id} already prints those lines that way; nothing was changed.\n{}", detail(pool, &user.id, &id).await?));
    }
    // Printed already: only slots after the last sheet printed may change.
    let rows = print::printed_rows(pool, &user.id, &id).await?;
    let logs = print::log_key(&rows);
    let printed: Vec<(Option<String>, i64)> = rows.into_iter().map(|(_, pages, sheets)| (pages, sheets)).collect();
    let full_printed: Vec<&(Option<String>, i64)> = printed.iter().filter(|(pages, _)| !is_reprint_pages(pages.as_deref())).collect();
    if !full_printed.is_empty() {
        let logged = full_printed.iter().map(|(pages, sheets)| last_sheet_printed(pages.as_deref(), *sheets)).max().unwrap_or(0);
        let settings = &p["doc"]["settings"];
        if settings["sort"].as_str().is_some_and(|s| s != "added") {
            return Err(AppError::bad(format!(
                "Print project {id} has been printed and sorts its cards by {}: changing its lines would move cards on the printed sheets. Set Order to \"Added\" in Yama first, or make a new project.",
                settings["sort"].as_str().unwrap_or("")
            )));
        }
        let Some(said_sheets) = said_sheets else {
            return Err(AppError::bad(format!(
                "Print project {id} has been printed: its print log goes up to sheet {logged}. To change cards after the printed sheets, give printed_sheets: the last sheet printed (at least {logged}). Cards on those sheets stay as they are."
            )));
        };
        if said_sheets < logged {
            return Err(AppError::bad(format!("printed_sheets: its print log goes up to sheet {logged}, past {said_sheets}.")));
        }
        let sheet = print::sheet(settings);
        if sheet.slots <= 0 {
            return Err(AppError::bad(format!("Print project {id} has been printed and its sheet leaves no slot to print in: set its layout in Yama first, or make a new project.")));
        }
        let fixed = said_sheets.checked_mul(sheet.slots).and_then(|n| usize::try_from(n).ok()).ok_or_else(|| AppError::bad("printed_sheets: too large"))?;
        let (was, now) = (placements(&sheet, &before), placements(&sheet, &after));
        if let Some(moved) = (0..fixed).find(|&i| was.get(i).cloned().flatten() != now.get(i).cloned().flatten()) {
            let slots = sheet.slots as usize;
            return Err(AppError::bad(format!(
                "Print project {id}: that change would alter printed sheet {} (slot {} of {}), up to sheet {said_sheets} printed. Only cards after the printed sheets can change; make a new project for a reprint.",
                moved / slots + 1,
                moved % slots + 1,
                slots
            )));
        }
    } else if said_sheets.is_some() {
        return Err(AppError::bad(format!("printed_sheets: print project {id} hasn't been printed yet (its print log has no full print). Leave printed_sheets out.")));
    }
    st.limits.print_saves.check_user(user)?;
    let mut doc = p["doc"].clone();
    doc["cards"] = json!(after);
    let (doc, copies) = print::clean_doc(&doc)?;
    let name = p["name"].as_str().unwrap_or("Untitled proxies");
    let summary = said.join("; ");
    let base = Base::Lines { version, logs, op: print::LinesOp { op_id: op.to_string(), asked: asked.clone(), summary: summary.clone() } };
    let saved = match print::save(pool, &user.id, &id, name, &doc, copies, base, None).await {
        // The same call twice at once, or a change on the page meanwhile: the record says which.
        Err(AppError::Conflict(e)) => {
            if let Some(done) = lines_op_before(pool, &user.id, op, &id, &asked).await? {
                return Ok(format!("{done}\n{}", detail(pool, &user.id, &id).await?));
            }
            return Err(AppError::Conflict(e));
        }
        other => other?,
    };
    Ok(format!(
        "Print project \"{name}\" (id {id}), now version {}: {summary}. Its other lines, pictures, card back and settings are as they were; {copies} cards in {} lines. They check it at {}.\n{}",
        saved["version"],
        after.len(),
        page(&id),
        detail(pool, &user.id, &id).await?
    ))
}

enum PickSource {
    Mpc(String),
    Scryfall { set: String, number: String },
}

struct ArtPick {
    card: String,
    face: &'static str,
    source: PickSource,
    /// Only this many of the line's copies get it, on a line of their own.
    copies: Option<i64>,
}

fn parse_art_picks(list: &Value) -> AppResult<Vec<ArtPick>> {
    let list = list.as_array().ok_or_else(|| AppError::bad("picks: a non-empty list of artwork picks"))?;
    if list.is_empty() || list.len() > MAX_LIST {
        return Err(AppError::bad(format!("picks: 1 to {MAX_LIST} picks")));
    }
    let mut out = Vec::with_capacity(list.len());
    for (i, item) in list.iter().enumerate() {
        let o = item.as_object().ok_or_else(|| AppError::bad(format!("picks[{i}]: an object")))?;
        for k in o.keys() {
            if !matches!(k.as_str(), "card" | "face" | "mpc_id" | "set" | "number" | "copies") {
                return Err(AppError::bad(format!("picks[{i}].{k}: unknown field")));
            }
        }
        let card = o
            .get("card")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= print::MAX_NAME)
            .ok_or_else(|| AppError::bad(format!("picks[{i}].card: a card name or line id (1 to {} characters)", print::MAX_NAME)))?
            .to_string();
        let face = match o.get("face") {
            None | Some(Value::Null) => "front",
            Some(Value::String(s)) if s == "front" => "front",
            Some(Value::String(s)) if s == "back" => "back",
            Some(_) => return Err(AppError::bad(format!("picks[{i}].face: front or back"))),
        };
        let opt_str = |key: &str, max: usize| -> AppResult<Option<String>> {
            match o.get(key) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(s)) => {
                    let s = s.trim();
                    if s.is_empty() || s.chars().count() > max {
                        return Err(AppError::bad(format!("picks[{i}].{key}: 1 to {max} characters")));
                    }
                    Ok(Some(s.to_string()))
                }
                Some(_) => Err(AppError::bad(format!("picks[{i}].{key}: must be text"))),
            }
        };
        let mpc_id = opt_str("mpc_id", 80)?;
        let set = opt_str("set", 10)?;
        let number = opt_str("number", 20)?;
        let source = match (mpc_id, set, number) {
            (Some(id), None, None) => {
                if !print::is_drive_id(&id) {
                    return Err(AppError::bad(format!("picks[{i}].mpc_id: not a valid Google Drive image id")));
                }
                PickSource::Mpc(id)
            }
            (None, Some(set), Some(number)) => PickSource::Scryfall { set: set.to_ascii_lowercase(), number },
            _ => return Err(AppError::bad(format!("picks[{i}]: give either mpc_id or both set and number"))),
        };
        let copies = match o.get("copies") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_i64().filter(|n| (1..=print::MAX_COPIES).contains(n)).ok_or_else(|| AppError::bad(format!("picks[{i}].copies: 1 to {}", print::MAX_COPIES)))?),
        };
        if copies.is_some() && face == "back" {
            return Err(AppError::bad(format!("picks[{i}].copies: for a front only. Give those copies their front first; they get a line of their own, whose back can then be picked.")));
        }
        out.push(ArtPick { card, face, source, copies });
    }
    Ok(out)
}

fn cap_list(items: &[&str], limit: usize) -> String {
    let shown = items.iter().take(limit).copied().collect::<Vec<_>>().join(", ");
    if items.len() > limit {
        format!("{shown}, and {} more", items.len() - limit)
    } else {
        shown
    }
}

/// The line `wanted` names: its line id, else its name (or a double-faced card's front face) on
/// one line only. `label` is the argument's place in the call, for the error ("picks[0]").
fn find_card_line(cards: &[Value], wanted: &str, label: &str) -> AppResult<usize> {
    if let Some(idx) = cards.iter().position(|c| c["id"].as_str() == Some(wanted)) {
        return Ok(idx);
    }
    let wanted_lower = wanted.to_lowercase();
    let exact: Vec<usize> = cards
        .iter()
        .enumerate()
        .filter_map(|(idx, c)| {
            let name = c["name"].as_str()?;
            if name.to_lowercase() == wanted_lower {
                return Some(idx);
            }
            if !name.contains(" // ")
                && let Some(back) = c["backName"].as_str()
                && format!("{name} // {back}").to_lowercase() == wanted_lower
            {
                return Some(idx);
            }
            None
        })
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0]);
    }
    if exact.len() > 1 {
        let ids: Vec<&str> = exact.iter().filter_map(|&idx| cards[idx]["id"].as_str()).collect();
        return Err(AppError::bad(format!(
            "{label}.card: several lines match \"{wanted}\" (ids: {}). Pass the line id instead.",
            cap_list(&ids, 20)
        )));
    }
    let front_matches: Vec<usize> = cards
        .iter()
        .enumerate()
        .filter_map(|(idx, c)| {
            let name = c["name"].as_str()?;
            let front = name.split(" // ").next().unwrap_or(name).trim();
            (front.to_lowercase() == wanted_lower).then_some(idx)
        })
        .collect();
    match front_matches.as_slice() {
        [idx] => Ok(*idx),
        [] => Err(AppError::bad(format!("{label}.card: \"{wanted}\" isn't in this print project."))),
        many => {
            let ids: Vec<&str> = many.iter().filter_map(|&idx| cards[idx]["id"].as_str()).collect();
            Err(AppError::bad(format!(
                "{label}.card: several lines match \"{wanted}\" (ids: {}). Pass the line id instead.",
                cap_list(&ids, 20)
            )))
        }
    }
}

async fn resolve_scryfall_pick(pool: &SqlitePool, card: &Value, face: &str, set: &str, number: &str, pick_idx: usize) -> AppResult<Value> {
    let card_name = card["name"].as_str().unwrap_or("");
    let is_token = card["token"] == true;
    let oracle_id: Option<String> = if let Some(oid) = card["oracleId"].as_str().filter(|s| !s.is_empty()) {
        Some(oid.to_string())
    } else if !card_name.is_empty() {
        let front = card_name.split(" // ").next().unwrap_or(card_name).trim();
        sqlx::query_scalar(
            "SELECT c.oracle_id FROM card_names n JOIN cards c ON c.oracle_id = n.oracle_id
             WHERE n.name = ?1 OR n.name = ?2
             ORDER BY CASE WHEN ?4 THEN c.type_line NOT LIKE 'Token%' ELSE c.type_line LIKE 'Token%' END,
                      c.name = ?3 DESC, json_extract(c.legalities, '$.commander') IS NOT 'legal'
             LIMIT 1",
        )
        .bind(card_name)
        .bind(front)
        .bind(card_name)
        .bind(is_token)
        .fetch_optional(pool)
        .await?
    } else {
        None
    };

    type PrintingRow = (String, String, String, Option<String>, Option<String>);
    let row: Option<PrintingRow> = if let Some(oid) = &oracle_id {
        sqlx::query_as(
            "SELECT scryfall_id, set_code, collector_number, image_normal, back_image_normal
             FROM printings
             WHERE oracle_id = ?1 AND set_code = ?2 AND lower(collector_number) = lower(?3)
             ORDER BY CASE WHEN ?4 = 'back'
                           THEN back_image_normal LIKE 'https://cards.scryfall.io/%'
                           ELSE image_normal LIKE 'https://cards.scryfall.io/%'
                      END DESC,
                      lang = 'en' DESC,
                      scryfall_id ASC
             LIMIT 1",
        )
        .bind(oid)
        .bind(set)
        .bind(number)
        .bind(face)
        .fetch_optional(pool)
        .await?
    } else {
        let front = card_name.split(" // ").next().unwrap_or(card_name).trim();
        sqlx::query_as(
            "SELECT scryfall_id, set_code, collector_number, image_normal, back_image_normal
             FROM printings
             WHERE set_code = ?2 AND lower(collector_number) = lower(?3) AND (lower(name) = lower(?1) OR lower(name) = lower(?5))
             ORDER BY CASE WHEN ?4 = 'back'
                           THEN back_image_normal LIKE 'https://cards.scryfall.io/%'
                           ELSE image_normal LIKE 'https://cards.scryfall.io/%'
                      END DESC,
                      lang = 'en' DESC,
                      scryfall_id ASC
             LIMIT 1",
        )
        .bind(card_name)
        .bind(set)
        .bind(number)
        .bind(face)
        .bind(front)
        .fetch_optional(pool)
        .await?
    };

    let Some((scryfall_id, found_set, found_number, front_img, back_img)) = row else {
        return Err(AppError::bad(format!(
            "picks[{pick_idx}]: no printing {} {} found for \"{card_name}\".",
            set.to_uppercase(),
            number,
        )));
    };
    if !print::is_scryfall_id(&scryfall_id) {
        return Err(AppError::bad(format!(
            "picks[{pick_idx}]: printing {} {} has an unusable Scryfall id.",
            found_set.to_uppercase(),
            found_number,
        )));
    }
    let face_img = if face == "back" { back_img } else { front_img };
    if !face_img.as_deref().is_some_and(|u| u.starts_with("https://cards.scryfall.io/")) {
        return Err(AppError::bad(format!(
            "picks[{pick_idx}]: Scryfall printing {} {} has no {face} image.",
            found_set.to_uppercase(),
            found_number,
        )));
    }
    Ok(json!({
        "src": "scryfall",
        "id": scryfall_id,
        "face": face,
        "set": found_set,
        "number": found_number,
        "picked": true,
    }))
}

/// A project's common card back, as `set_print_project_art`'s card_back names it.
enum BackPick {
    /// An MPC Autofill image (a Google Drive id).
    Mpc(String),
    /// Magic's own back, Scryfall's picture.
    Magic,
    /// One of Yama's own pictures (types.ts `YAMA_PICTURES`).
    Yama(&'static str),
    /// No common back: fronts only (card-specific backs still print).
    None,
}

impl BackPick {
    fn image(&self) -> Value {
        match self {
            BackPick::Mpc(id) => json!({"src": "mpc", "id": id, "picked": true}),
            BackPick::Magic => json!({"src": "scryfall", "id": MAGIC_BACK_ID, "face": "front", "picked": true}),
            BackPick::Yama(id) => json!({"src": "yama", "id": id, "picked": true}),
            BackPick::None => Value::Null,
        }
    }
}

/// card_back as given: an MPC Autofill id, the names a profile's default back takes ("magic",
/// "magic-scan"), one of Yama's own backs, or "none".
fn parse_card_back(b: &str) -> AppResult<BackPick> {
    Ok(match b {
        "none" => BackPick::None,
        "magic" => BackPick::Magic,
        "magic-scan" => BackPick::Yama(print::SCANNED_MAGIC_BACK),
        _ => match print::YAMA_PICTURES.iter().find(|y| **y == b) {
            Some(y) => BackPick::Yama(*y),
            None if print::is_drive_id(b) => BackPick::Mpc(b.to_string()),
            None => {
                return Err(AppError::bad(format!(
                    "card_back: an MPC Autofill card back's Google Drive id, \"magic\" (Scryfall's picture of Magic's back), \"magic-scan\" (Yama's scan), one of Yama's backs ({}), or \"none\".",
                    print::YAMA_PICTURES.join(", ")
                )));
            }
        },
    })
}

/// `set_print_project_art`: pick or replace artwork for one or more card faces in an in-progress
/// private print project, using MPC Autofill Google Drive ids or Scryfall set+number printings.
pub(super) async fn set_art(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    set_art_with_mpc_base(c, args, mpc::MPCFILL).await
}

async fn set_art_with_mpc_base(c: Ctx<'_>, args: &Value, mpc_base: &str) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    let id = project_id(pool, &user.id, arg::text_max(args, "project", 200)?).await?;
    let version = args
        .get("version")
        .and_then(Value::as_i64)
        .filter(|v| *v >= 1)
        .ok_or_else(|| AppError::bad("version: the project's version, as get_print_projects gives it"))?;
    let picks = match args.get("picks") {
        None | Some(Value::Null) => Vec::new(),
        Some(list) => parse_art_picks(list)?,
    };
    let card_back = match args.get("card_back") {
        None | Some(Value::Null) => None,
        Some(Value::String(b)) => Some(parse_card_back(b.trim())?),
        Some(_) => return Err(AppError::bad("card_back: text")),
    };
    if picks.is_empty() && card_back.is_none() {
        return Err(AppError::bad("Give picks (artwork for card faces), card_back, or both."));
    }

    let p = print::read(pool, &user.id, &id).await?;
    if p["status"] != "in_progress" {
        return Err(AppError::bad(format!(
            "Print project {id} is marked done: artwork can only be changed on a project in progress. Mark it in progress first if it isn't finished."
        )));
    }
    if p["version"].as_i64() != Some(version) {
        return Err(AppError::Conflict(format!(
            "Print project {id} is at version {}, not {version}: it changed since it was read. Read it again (get_print_projects) and try again.",
            p["version"]
        )));
    }

    let mut cards = p["doc"]["cards"].as_array().cloned().unwrap_or_default();
    let mut resolved_targets: Vec<usize> = Vec::with_capacity(picks.len());
    let mut targeted = std::collections::HashSet::new();
    // Copies of each line that get a picture of their own.
    let mut split: std::collections::HashMap<usize, i64> = std::collections::HashMap::new();
    let mut mpc_ids: Vec<String> = Vec::new();
    let mut mpc_seen = std::collections::HashSet::new();
    let mut has_scryfall = false;
    for (i, pick) in picks.iter().enumerate() {
        let idx = find_card_line(&cards, &pick.card, &format!("picks[{i}]"))?;
        if pick.face == "back" && cards[idx]["backName"].as_str().is_none_or(|s| s.trim().is_empty()) {
            return Err(AppError::bad(format!(
                "picks[{i}]: \"{}\" has no back face in this project.",
                cards[idx]["name"].as_str().unwrap_or(&pick.card)
            )));
        }
        // Picks for some of a line's copies may share it; a whole line's face is picked once.
        if let Some(n) = pick.copies {
            let was = cards[idx]["count"].as_i64().unwrap_or(1);
            let all = split.entry(idx).or_insert(0);
            *all += n;
            if *all > was {
                return Err(AppError::bad(format!(
                    "picks[{i}].copies: \"{}\" (line {}) prints {was}, fewer than the {all} asked for. Change its copies first (remove_from_print_project).",
                    cards[idx]["name"].as_str().unwrap_or(&pick.card),
                    cards[idx]["id"].as_str().unwrap_or("")
                )));
            }
        } else if !targeted.insert((idx, pick.face)) {
            return Err(AppError::bad(format!(
                "picks[{i}]: duplicate pick for \"{}\" ({} face).",
                cards[idx]["name"].as_str().unwrap_or(&pick.card),
                pick.face
            )));
        }
        match &pick.source {
            PickSource::Mpc(mid) => {
                if mpc_seen.insert(mid.clone()) {
                    mpc_ids.push(mid.clone());
                }
            }
            PickSource::Scryfall { .. } => has_scryfall = true,
        }
        resolved_targets.push(idx);
    }
    // Every copy of a line given a picture of its own, and one for the line's other copies: there are none.
    if let Some((i, pick)) = picks.iter().enumerate().find(|(i, pick)| {
        let idx = resolved_targets[*i];
        pick.copies.is_none() && pick.face == "front" && split.get(&idx).is_some_and(|n| *n >= cards[idx]["count"].as_i64().unwrap_or(1))
    }) {
        return Err(AppError::bad(format!("picks[{i}]: \"{}\" has no copies left for this picture: the other picks take them all.", pick.card)));
    }

    if let Some(BackPick::Mpc(mid)) = &card_back
        && mpc_seen.insert(mid.clone())
    {
        mpc_ids.push(mid.clone());
    }
    if !mpc_ids.is_empty() && st.cfg.offline {
        return Err(crate::error::offline("MPC Autofill"));
    }

    st.limits.print_saves.check_user(user)?;
    if has_scryfall {
        st.limits.print_lookups.check_user(user)?;
    }

    let mut scryfall_images: Vec<Option<Value>> = Vec::with_capacity(picks.len());
    for (i, (pick, &idx)) in picks.iter().zip(&resolved_targets).enumerate() {
        match &pick.source {
            PickSource::Scryfall { set, number } => {
                let img = resolve_scryfall_pick(pool, &cards[idx], pick.face, set, number, i).await?;
                scryfall_images.push(Some(img));
            }
            PickSource::Mpc(_) => scryfall_images.push(None),
        }
    }

    let mpc_known = if mpc_ids.is_empty() {
        std::collections::HashMap::new()
    } else {
        st.limits.mpc_images.check_user_n(user, 1)?;
        let known = mpc::lookup_in_time(&st.http, mpc_base, &mpc_ids).await?;
        let missing: Vec<&str> = mpc_ids.iter().filter(|mid| !known.contains_key(mid.as_str())).map(String::as_str).collect();
        if !missing.is_empty() {
            return Err(AppError::bad(format!("MPC Autofill doesn't know image id(s): {}.", cap_list(&missing, 20))));
        }
        known
    };

    let mut splits: Vec<(usize, i64, Value, usize)> = Vec::new();
    for (at, ((pick, &idx), scry)) in picks.iter().zip(&resolved_targets).zip(scryfall_images).enumerate() {
        let img = match (&pick.source, scry) {
            (PickSource::Mpc(mid), _) => picked_mpc_image(&mpc_known[mid]),
            (PickSource::Scryfall { .. }, Some(v)) => v,
            (PickSource::Scryfall { .. }, None) => unreachable!("resolved above"),
        };
        match pick.copies {
            None => cards[idx][pick.face] = img,
            Some(n) => splits.push((idx, n, img, at)),
        }
    }
    // Where each pick's picture ended up, by line id.
    let mut line_of: Vec<String> = resolved_targets.iter().map(|&idx| cards[idx]["id"].as_str().unwrap_or("").to_string()).collect();
    if !splits.is_empty() {
        let mut after = Vec::with_capacity(cards.len() + splits.len());
        for (idx, card) in cards.iter().enumerate() {
            let mine: Vec<&(usize, i64, Value, usize)> = splits.iter().filter(|s| s.0 == idx).collect();
            let left = card["count"].as_i64().unwrap_or(1) - mine.iter().map(|s| s.1).sum::<i64>();
            if left > 0 {
                let mut card = card.clone();
                // Reprint marks past the new count go with those copies (print::clean_doc).
                card["count"] = json!(left);
                after.push(card);
            }
            for (k, (_, n, img, at)) in mine.into_iter().enumerate() {
                let mut line = card.clone();
                // With no copies left as they were, the first new picture takes the line over.
                if left > 0 || k > 0 {
                    line["id"] = json!(crate::util::new_id());
                    if let Some(o) = line.as_object_mut() {
                        o.remove("reprints");
                    }
                }
                line["count"] = json!(n);
                line["front"] = img.clone();
                line_of[*at] = line["id"].as_str().unwrap_or("").to_string();
                after.push(line);
            }
        }
        if after.len() > print::MAX_CARDS {
            return Err(AppError::bad(format!("A print project holds {} lines: there's no room for these pictures' own.", print::MAX_CARDS)));
        }
        cards = after;
    }

    let mut doc = p["doc"].clone();
    doc["cards"] = json!(cards);
    if let Some(b) = &card_back {
        doc["back"] = match b {
            BackPick::Mpc(mid) => picked_mpc_image(&mpc_known[mid]),
            other => other.image(),
        };
    }
    let (doc, copies) = print::clean_doc(&doc)?;
    let name = p["name"].as_str().unwrap_or("Untitled proxies");
    let saved = print::save(pool, &user.id, &id, name, &doc, copies, Base::InProgress(version), None).await?;
    if st.cfg.scan_mpc {
        match crate::scan_mpc::enqueue_project(&st.pool, &user.id, &id).await {
            Ok(0) => {}
            Ok(_) => crate::scan_mpc::nudge(),
            Err(e) => tracing::warn!(error = %format!("{e:#}"), "couldn't queue a print project's MPC images for the scanner"),
        }
    }

    let cleaned_cards = doc["cards"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let mut updated: Vec<String> = Vec::with_capacity(picks.len());
    let marks = |cards: &[Value]| cards.iter().filter_map(|c| c["reprints"].as_array()).map(Vec::len).sum::<usize>();
    let lost_marks = marks(p["doc"]["cards"].as_array().map(Vec::as_slice).unwrap_or(&[])).saturating_sub(marks(cleaned_cards));
    for (pick, line) in picks.iter().zip(&line_of) {
        let Some(card) = cleaned_cards.iter().find(|c| c["id"].as_str() == Some(line)) else { continue };
        let card_name = card["name"].as_str().unwrap_or(&pick.card);
        let label = if pick.face == "back" {
            match card["backName"].as_str() {
                Some(b) => format!("{card_name} (back face {b})"),
                None => format!("{card_name} (back)"),
            }
        } else {
            match pick.copies {
                Some(n) => format!("{card_name} (front, {n} {}, line {line})", if n == 1 { "copy" } else { "copies" }),
                None => format!("{card_name} (front)"),
            }
        };
        updated.push(format!("{label}: {}", picture(&card[pick.face])));
    }

    let new_version = saved["version"].as_i64().unwrap_or(version + 1);
    let mut out = if updated.is_empty() {
        format!("Print project \"{name}\" (id {id}, version {new_version}): ")
    } else {
        format!("Updated artwork for {} {} in print project \"{name}\" (id {id}, version {new_version}). ", updated.len(), if updated.len() == 1 { "face" } else { "faces" })
    };
    if card_back.is_some() {
        let _ = write!(out, "Card back now: {}. ", card_back_words(&doc));
    }
    let _ = writeln!(out, "Page: {}", page(&id));
    for line in updated.iter().take(SHOW_LINES) {
        let _ = writeln!(out, "- {line}");
    }
    if updated.len() > SHOW_LINES {
        let _ = writeln!(out, "... and {} more.", updated.len() - SHOW_LINES);
    }
    if lost_marks > 0 {
        let _ = writeln!(out, "{lost_marks} reprint {} went with the copies that changed picture.", if lost_marks == 1 { "mark" } else { "marks" });
    }
    Ok(out)
}

/// `update_print_project`: mark a project in progress or done, rename it, or note on one of its
/// prints (its print log entry) how it came out and a cut tried on it.
pub(super) async fn update(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    let id = project_id(pool, &user.id, arg::text(args, "project")?).await?;
    let status = arg::opt_text(args, "status", 20)?;
    let name = arg::opt_text(args, "name", print::MAX_TITLE)?.map(|n| n.chars().filter(|c| !c.is_control()).collect::<String>()).filter(|n| !n.trim().is_empty());
    let name = name.as_deref();
    let print_note = arg::opt_text(args, "print_note", 1000)?;
    let print_outcome = arg::opt_text(args, "print_outcome", 20)?;
    let cut = args.get("cut").filter(|c| !c.is_null());
    let current = args["use_current_numbers"] == true;
    let profile = match arg::opt_text(args, "profile", 200)? {
        Some(wanted) => Some(profile_id(pool, &user.id, Some(wanted)).await?),
        None => None,
    };
    if status.is_none() && name.is_none() && print_note.is_none() && print_outcome.is_none() && cut.is_none() && !current && profile.is_none() {
        return Err(AppError::bad("Give status (in_progress or done), name, profile, use_current_numbers, or for one of its prints a cut, print_note or print_outcome."));
    }
    // Checked before anything is written, so a bad status doesn't leave a rename half done.
    if let Some(s) = status
        && !print::STATUSES.contains(&s)
    {
        return Err(AppError::bad("status: in_progress or done"));
    }
    if let Some(o) = print_outcome
        && !print::log::OUTCOMES.contains(&o)
    {
        return Err(AppError::bad("print_outcome: good or reprint"));
    }
    let op = arg::opt_text(args, "op_id", 64)?;
    if let Some(op) = op
        && (op.len() < 8 || !op.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
    {
        return Err(AppError::bad("op_id: 8 to 64 letters, digits, - or _"));
    }
    let op_cut_id = op.map(|op| format!("mcp-{}", &crate::util::sha256_hex(&format!("{}\n{op}", user.id))[..32]));
    // The print noted on: the one named, else the one this op_id's cut is already on (a retry, with
    // another print made meanwhile), else the project's newest (duplex test sheets aside).
    let entry = if print_note.is_some() || print_outcome.is_some() || cut.is_some() {
        let wanted = arg::opt_text(args, "print", 64)?;
        let found: Option<(String, String, String)> = sqlx::query_as(
            "SELECT id, mode, printed_at FROM print_log WHERE owner_id = ?1 AND project_id = ?2 AND (?3 IS NULL OR id = ?3) AND (?3 IS NOT NULL OR mode != 'alignment')
             ORDER BY EXISTS (SELECT 1 FROM json_each(print_log.cuts) c WHERE json_extract(c.value, '$.id') = ?4) DESC, printed_at DESC, id DESC LIMIT 1",
        )
        .bind(&user.id)
        .bind(&id)
        .bind(wanted)
        .bind(&op_cut_id)
        .fetch_optional(pool)
        .await?;
        Some(found.ok_or_else(|| match wanted {
            Some(w) => AppError::bad(format!("Print project {id} has no print {w} in its print log: get_print_projects lists its prints.")),
            None => AppError::bad(format!("Print project {id} hasn't been printed yet: its print log gets an entry when they make its PDF in Yama (Print), and cuts are noted on that.")),
        })?)
    } else {
        None
    };
    // The cut, checked now; a retry with the same op_id puts it in its own place.
    let cut = match cut {
        None => None,
        Some(c) => {
            let o = c.as_object().ok_or_else(|| AppError::bad("cut: an object"))?;
            let cut_id = op_cut_id.unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
            let given = json!({
                "id": cut_id, "result": o.get("result"), "material": o.get("material"), "depth": o.get("blade"), "force": o.get("force"),
                "speed": o.get("speed"), "passes": o.get("passes"), "note": o.get("note"),
            });
            Some(print::log::clean_cut(&given, "")?)
        }
    };
    st.limits.print_saves.check_user(user)?;
    let mut said = Vec::new();
    if let Some(profile) = &profile {
        let changed = print::use_profile(pool, &user.id, &id, profile).await?;
        let name = print::gear::read(pool, &user.id).await?.profile_by_id(profile)?["name"].as_str().unwrap_or("").to_string();
        said.push(if changed {
            format!("it now prints with profile \"{name}\", its page, layout and numbers as they are; they download its PDF and cut file again before printing")
        } else {
            format!("it already printed with profile \"{name}\" as it is")
        });
    } else if current {
        let changed = print::use_current_numbers(pool, &user.id, &id).await?;
        said.push(if changed { "it now uses its profile's printer, paper and cutter numbers as they are" } else { "it already used its profile's numbers as they are" }.to_string());
    }
    if let Some(n) = name {
        // A rename is a change to the project: an open page with older changes is asked which to keep.
        sqlx::query("UPDATE print_projects SET name = ?, version = version + 1, updated_at = ? WHERE id = ? AND owner_id = ?").bind(n).bind(crate::util::now()).bind(&id).bind(&user.id).execute(pool).await?;
        said.push(format!("renamed it \"{n}\""));
    }
    if let Some(s) = status {
        let v = print::set_status(pool, &user.id, &id, s).await?;
        said.push(format!("marked it {}", status_word(v["status"].as_str().unwrap_or(""))));
    }
    if let Some((entry, mode, at)) = entry {
        let mut body = serde_json::Map::new();
        if let Some(n) = print_note {
            body.insert("note".into(), json!(n));
        }
        if let Some(o) = print_outcome {
            body.insert("outcome".into(), json!(o));
        }
        if let Some(c) = &cut {
            body.insert("cut".into(), c.clone());
        }
        print::log::put(pool, &user.id, &entry, &Value::Object(body)).await?;
        let which = format!("its print of {at} ({}, entry {entry})", if mode == "duplex" { "fronts and backs" } else { mode.as_str() });
        if let Some(c) = &cut {
            said.push(format!("noted a cut tried on {which}: {}", cut_words(c)));
        }
        if print_note.is_some() || print_outcome.is_some() {
            let outcome = match print_outcome {
                Some("good") => " (came out well)",
                Some(_) => " (needs a reprint)",
                None => "",
            };
            said.push(format!("noted on {which}{outcome}{}", if print_note.is_some() { ", with their note" } else { "" }));
        }
    }
    Ok(format!("Print project {id}: {}. Page: {}; print log: /print/log.", said.join(" and "), page(&id)))
}

// ── print profiles: the printer's layout, back alignment and calibration log ─

/// The caller's print profile by id or (case-insensitive) name, else their default when none is named.
pub(super) async fn profile_id(pool: &SqlitePool, owner: &str, wanted: Option<&str>) -> AppResult<String> {
    let rows: Vec<(String, String, bool)> = sqlx::query_as(
        "SELECT id, name, is_default FROM print_profiles WHERE owner_id = ?1 AND (?2 IS NULL OR id = ?2 OR lower(name) = lower(?2) OR instr(lower(name), lower(?2)) > 0)
         ORDER BY id = ?2 DESC, lower(name) = lower(?2) DESC, is_default DESC, name, id LIMIT 50",
    )
    .bind(owner)
    .bind(wanted)
    .fetch_all(pool)
    .await?;
    let Some(wanted) = wanted else {
        return rows.iter().find(|r| r.2).map(|r| r.0.clone()).ok_or_else(|| AppError::bad("They have no default print profile: give profile (get_print_profiles lists them)."));
    };
    if let Some((id, _, _)) = rows.iter().find(|r| r.0 == wanted) {
        return Ok(id.clone());
    }
    if rows.is_empty() {
        return Err(AppError::NotFound("print profile"));
    }
    if rows.len() == 1 {
        return Ok(rows[0].0.clone());
    }
    let exact: Vec<&(String, String, bool)> = rows.iter().filter(|r| r.1.eq_ignore_ascii_case(wanted)).collect();
    if exact.len() == 1 {
        return Ok(exact[0].0.clone());
    }
    let list = if exact.len() > 1 { exact } else { rows.iter().collect() };
    Err(AppError::bad(format!(
        "Several print profiles match \"{wanted}\": {}. Say which by id.",
        list.iter().map(|r| format!("\"{}\" (id {})", r.1, r.0)).collect::<Vec<_>>().join(", ")
    )))
}

/// How to measure and set back alignment and Cut offset, also the resource `yama://guide/print-alignment`.
pub(super) const ALIGNMENT_GUIDE: &str = include_str!("../../../docs/print-alignment.md");

const BACK_KEYS: [&str; 3] = ["backRotate", "backOffsetX", "backOffsetY"];

/// Rounded as the settings are (packages/core calibration.ts `calibrationSummary`): 0.05° and 0.1 mm.
fn round_to(v: f64, step: f64) -> f64 {
    // Halves round up, as JavaScript's Math.round does, so the page and this agree.
    let r = (((v / step) + 0.5).floor() * step * 1000.0).round() / 1000.0;
    if r == 0.0 { 0.0 } else { r }
}

/// A log's sheets fed the way `settings` feed: the only ones its average may use.
fn fed_this_way(log: &[Value], settings: &Value) -> Vec<Value> {
    log.iter().filter(|r| print::profiles::fed_like(r, settings)).cloned().collect()
}

/// Distinct named paper stocks among the non-skipped sheets in `log`, when more than one is present.
fn mixed_calibration_papers(log: &[Value]) -> Option<Vec<String>> {
    let mut seen: Vec<(String, String)> = Vec::new();
    for r in log.iter().filter(|r| r["skip"] != true) {
        let Some(trimmed) = r["paper"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let key = trimmed.to_ascii_lowercase();
        if !seen.iter().any(|(k, _)| k == &key) {
            seen.push((key, trimmed.to_string()));
        }
    }
    if seen.len() > 1 { Some(seen.into_iter().map(|(_, name)| name).collect()) } else { None }
}

/// What a log's sheets say together (core `calibrationSummary`): sheets used, their average,
/// their range and whether they agree (within 0.1° and 0.3 mm).
fn calibration_summary(log: &[Value]) -> Option<(usize, [f64; 3], [f64; 3], bool)> {
    let used: Vec<&Value> = log.iter().filter(|r| r["skip"] != true).collect();
    if used.is_empty() {
        return None;
    }
    let mut mean = [0.0; 3];
    let mut range = [0.0; 3];
    for (i, k) in BACK_KEYS.iter().enumerate() {
        let vals: Vec<f64> = used.iter().map(|r| r["says"][k].as_f64().unwrap_or(0.0)).collect();
        mean[i] = vals.iter().sum::<f64>() / vals.len() as f64;
        range[i] = vals.iter().cloned().fold(f64::MIN, f64::max) - vals.iter().cloned().fold(f64::MAX, f64::min);
    }
    let average = [round_to(mean[0], 0.05).clamp(-3.0, 3.0), round_to(mean[1], 0.1).clamp(-50.0, 50.0), round_to(mean[2], 0.1).clamp(-50.0, 50.0)];
    // The same slack as core's AGREE_SLACK, so 0.4 − 0.1 counts as 0.3.
    let agree = range[0] <= 0.1 + 1e-9 && range[1] <= 0.3 + 1e-9 && range[2] <= 0.3 + 1e-9;
    Some((used.len(), average, range, agree))
}

/// Sheets further apart than this (core `CALIBRATION_TOO_FAR`, mm) weren't fed alike: a printer's own
/// wander averages out, two places in the feeder don't.
const TOO_FAR: f64 = 1.5;

/// Cards that miss one move of the page by more than this, mm, were likely misread (core `CALIBRATION_MISFIT`).
const CUT_MISFIT: f64 = 0.35;

fn too_far_apart(range: &[f64; 3]) -> bool {
    range[1].max(range[2]) > TOO_FAR + 1e-9
}

pub(super) fn signed(v: f64, digits: usize) -> String {
    format!("{}{:.*}", if v > 0.0 { "+" } else { "" }, digits, v)
}

pub(super) fn fit_words(f: &Value) -> String {
    let n = |k: &str| f[k].as_f64().unwrap_or(0.0);
    format!("turn {}°, right {} mm, down {} mm", signed(n("backRotate"), 2), signed(n("backOffsetX"), 2), signed(n("backOffsetY"), 2))
}

/// A profile's layout, back alignment and calibration log, in words.
fn profile_words(p: &Value, full: bool) -> String {
    let s = &p["settings"];
    // A setting the profile doesn't hold is Yama's default (types.ts DEFAULT_SETTINGS).
    let num = |k: &str| s[k].as_f64().unwrap_or(0.0);
    let page = s["page"].as_str().unwrap_or("letter");
    let flip = match s["flip"].as_str().unwrap_or("long") {
        "hand" => "turned over by hand (fed other end first)",
        "hand-same" => "turned over by hand (fed same end first)",
        "short" => "duplex, short edge",
        _ => "duplex, long edge",
    };
    let mut out = format!(
        "- \"{}\" (id {}){}: printer \"{}\", paper \"{}\". {page} {}, {flip}. Back alignment: Turn the backs {}°, Backs right {} mm, Backs down {} mm; calibration sheet printed {}.",
        p["name"].as_str().unwrap_or(""),
        p["id"].as_str().unwrap_or(""),
        if p["default"] == true { " (default)" } else { "" },
        p["printer"].as_str().unwrap_or(""),
        p["paper"].as_str().unwrap_or(""),
        if s["landscape"] == true { "landscape" } else { "portrait" },
        num("backRotate"),
        num("backOffsetX"),
        num("backOffsetY"),
        if s["calibrationCorrected"] == false { "raw (corrections off)" } else { "with the corrections" },
    );
    let (cx, cy) = (num("cutShiftX"), num("cutShiftY"));
    if matches!(s["registration"].as_str(), Some("scm" | "silhouette")) || s["cutMat"].as_str() == Some("electrostatic") || cx != 0.0 || cy != 0.0 {
        let mat = if s["cutMat"].as_str() == Some("electrostatic") { "Electrostatic 12×12 mat" } else { "Standard 12×12 mat" };
        if cx != 0.0 || cy != 0.0 {
            let _ = write!(out, " Cutter: {mat}, cut offset right {} mm, down {} mm.", signed(cx, 2), signed(cy, 2));
        } else {
            let _ = write!(out, " Cutter: {mat}.");
        }
    }
    let sheet = print::sheet(s);
    let dfc_backs = match sheet.dfc_backs {
        print::DfcBacks::Beside => "split into 2 cards (beside front)",
        print::DfcBacks::Behind => "two-sided only (behind front)",
        print::DfcBacks::Pair => "two-sided for the deck and the deck box (2 cards)",
        print::DfcBacks::Both => "front in deck + two-sided in clear sleeve (2 cards)",
    };
    let own_sheet = if sheet.dfc_own_sheet { ", on their own sheets" } else { "" };
    let _ = write!(out, " Double-faced cards: {dfc_backs}{own_sheet}.");
    if let Some(colour) = colour_words(s) {
        let _ = write!(out, " Pictures print with {colour}.");
    }
    out.push_str(&super::print_gear::whose_numbers(p));
    let log: Vec<Value> = p["calibration_log"].as_array().cloned().unwrap_or_default();
    if log.is_empty() {
        out.push_str(" Calibration log: empty.\n");
        out.push_str(&cut_log_words(p, full));
        return out;
    }
    let _ = write!(out, " Calibration log: {} {}", log.len(), if log.len() == 1 { "sheet" } else { "sheets" });
    let applies = fed_this_way(&log, s);
    if applies.len() < log.len() {
        let _ = write!(out, " ({} fed another way, not used)", log.len() - applies.len());
    }
    match calibration_summary(&applies) {
        Some((n, avg, range, agree)) => {
            let mixed = mixed_calibration_papers(&applies);
            let _ = write!(
                out,
                "; the {n} used average turn {}°, right {} mm, down {} mm (rounded as the settings are), differing by up to {:.2}°, {:.2} mm right and {:.2} mm down: {}{}.\n",
                signed(avg[0], 2),
                signed(avg[1], 1),
                signed(avg[2], 1),
                range[0],
                range[1],
                range[2],
                if n < 2 {
                    "one sheet can't show whether the printer lands the same way twice"
                } else if agree {
                    "they agree"
                } else if too_far_apart(&range) {
                    "too far apart to average: the paper probably sat in different places in the feeder. Read their notes, leave out the ones that aren't how it feeds now (save_print_profile, sheet), and check the side guides before moving the numbers"
                } else {
                    "they don't agree, so the average beats any one sheet"
                },
                match mixed {
                    Some(papers) => format!(" (warning: mixes paper stocks {}; skip mismatched sheets before averaging)", papers.join(", ")),
                    None => String::new(),
                },
            );
        }
        None if applies.is_empty() => out.push_str("; none fed the way this profile feeds, so its back alignment is unmeasured.\n"),
        None => out.push_str("; every sheet is left out of the average.\n"),
    }
    if full {
        for (i, r) in log.iter().enumerate() {
            let printed = &r["printedWith"];
            let _ = write!(
                out,
                "  {}. {}{} (id {}): printed with {}; says {}; fit {:.2} mm",
                i + 1,
                r["date"].as_str().unwrap_or(""),
                left_out(r),
                r["id"].as_str().unwrap_or("none"),
                if printed["corrected"] == false { "no corrections (raw)".to_string() } else { fit_words(printed) },
                fit_words(&r["says"]),
                r["spread"].as_f64().unwrap_or(0.0),
            );
            if let Some(flip) = r["fed"]["flip"].as_str() {
                let _ = write!(out, ", fed {flip} {}", if r["fed"]["landscape"] == true { "landscape" } else { "portrait" });
            }
            out.push_str(&paper_words(r));
            if let Some(n) = r["note"].as_str() {
                let _ = write!(out, ". Note: {n}");
            }
            out.push('\n');
        }
    }
    out.push_str(&cut_log_words(p, full));
    out
}

/// Why a sheet isn't in the average, if it isn't (gear.rs `sheets`).
pub(super) fn left_out(r: &Value) -> &'static str {
    if r["beforeStudio"] == true {
        ", from before the cutter was calibrated in Studio, so left out of the average"
    } else if r["copy"] == true {
        ", a copy of a sheet already counted"
    } else if r["skip"] == true {
        ", left out of the average"
    } else {
        ""
    }
}

/// The paper a sheet was on, in words: its own, else its profile's.
pub(super) fn paper_words(r: &Value) -> String {
    match (r["paper"].as_str(), r["profilePaper"].as_str()) {
        (Some(p), _) => match r["paperWas"].as_str() {
            Some(was) => format!(", paper \"{p}\" (logged as \"{was}\")"),
            None => format!(", paper \"{p}\""),
        },
        (None, Some(p)) => format!(", logged for paper \"{p}\""),
        _ => ", paper not said".into(),
    }
}

const CUT_KEYS: [&str; 2] = ["cutShiftX", "cutShiftY"];

pub(super) fn mat_words(mat: &str) -> &'static str {
    if mat == "electrostatic" { "Electrostatic mat" } else { "Standard mat" }
}

pub(super) fn offset_words(f: &Value) -> String {
    let n = |k: &str| f[k].as_f64().unwrap_or(0.0);
    format!("right {} mm, down {} mm", signed(n("cutShiftX"), 2), signed(n("cutShiftY"), 2))
}

/// What a cut log's sheets cut on `mat` say together (core `cutSummary`): sheets used, their
/// average Cut offset (rounded to 0.05 mm, held to ±3), their range, whether they agree (within
/// 0.3 mm), and their average turn and stretch.
fn cut_summary(log: &[Value], mat: &str) -> Option<(usize, [f64; 2], [f64; 2], bool, [f64; 3])> {
    let used: Vec<&Value> = log.iter().filter(|r| r["skip"] != true && r["mat"].as_str() == Some(mat)).collect();
    if used.is_empty() {
        return None;
    }
    let mut average = [0.0; 2];
    let mut range = [0.0; 2];
    for (i, k) in CUT_KEYS.iter().enumerate() {
        let vals: Vec<f64> = used.iter().map(|r| r["says"][k].as_f64().unwrap_or(0.0)).collect();
        average[i] = round_to(vals.iter().sum::<f64>() / vals.len() as f64, 0.05).clamp(-3.0, 3.0);
        range[i] = vals.iter().cloned().fold(f64::MIN, f64::max) - vals.iter().cloned().fold(f64::MAX, f64::min);
    }
    let mean = |k: &str| used.iter().map(|r| r[k].as_f64().unwrap_or(0.0)).sum::<f64>() / used.len() as f64;
    let agree = range[0] <= 0.3 + 1e-9 && range[1] <= 0.3 + 1e-9;
    Some((used.len(), average, range, agree, [mean("turn"), mean("stretchX"), mean("stretchY")]))
}

/// A profile's cut log, in words: one line, then (with `full`) a line per sheet.
fn cut_log_words(p: &Value, full: bool) -> String {
    let log: Vec<Value> = p["cut_log"].as_array().cloned().unwrap_or_default();
    if log.is_empty() {
        return "  Cut log: empty.\n".into();
    }
    let mut out = format!("  Cut log: {} {}", log.len(), if log.len() == 1 { "sheet" } else { "sheets" });
    for mat in print::profiles::CUT_MATS {
        let Some((n, avg, range, agree, [turn, sx, sy])) = cut_summary(&log, mat) else {
            continue;
        };
        let _ = write!(
            out,
            "; on the {}, the {n} used average Cut offset right {} mm, down {} mm (rounded as the setting is), differing by up to {:.2} mm right and {:.2} mm down ({}), with turn {}° and stretch {} / {} mm per 100 mm across / down",
            mat_words(mat).to_lowercase(),
            signed(avg[0], 2),
            signed(avg[1], 2),
            range[0],
            range[1],
            if n < 2 { "one sheet" } else if agree { "they agree" } else { "they don't agree" },
            signed(turn, 2),
            signed(sx, 2),
            signed(sy, 2),
        );
    }
    out.push_str(".\n");
    if full {
        for (i, r) in log.iter().enumerate() {
            let _ = write!(
                out,
                "  Cut {}. {}{} (id {}): {}, cut with {}; says {}; turn {}°, stretch {} / {} mm per 100 mm; fit {:.2} mm",
                i + 1,
                r["date"].as_str().unwrap_or(""),
                left_out(r),
                r["id"].as_str().unwrap_or("none"),
                mat_words(r["mat"].as_str().unwrap_or("sticky")),
                offset_words(&r["cutWith"]),
                offset_words(&r["says"]),
                signed(r["turn"].as_f64().unwrap_or(0.0), 2),
                signed(r["stretchX"].as_f64().unwrap_or(0.0), 2),
                signed(r["stretchY"].as_f64().unwrap_or(0.0), 2),
                r["spread"].as_f64().unwrap_or(0.0),
            );
            if let Some(g) = r["gauges"].as_object() {
                let _ = write!(out, ", paper gauges {}", g.iter().map(|(k, v)| format!("{k} {}", v.as_f64().unwrap_or(0.0))).collect::<Vec<_>>().join(", "));
            }
            out.push_str(&paper_words(r));
            if let Some(n) = r["note"].as_str() {
                let _ = write!(out, ". Note: {n}");
            }
            out.push('\n');
        }
    }
    out
}

/// `get_print_profiles`: their print profiles' layout, back alignment and calibration log.
pub(super) async fn profiles(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    if arg::flag(args, "guide", false)? {
        return Ok(ALIGNMENT_GUIDE.into());
    }
    if let Some(wanted) = arg::opt_text(args, "profile", 200)? {
        let id = profile_id(pool, &user.id, Some(wanted)).await?;
        let all = print::profiles::list(pool, &user.id).await?;
        let p = all.iter().find(|p| p["id"].as_str() == Some(&id)).ok_or(AppError::NotFound("print profile"))?;
        return Ok(format!("{}Their notes on it: {}", profile_words(p, true), p["notes"].as_str().filter(|n| !n.is_empty()).unwrap_or("none")));
    }
    let all = print::profiles::list(pool, &user.id).await?;
    if all.is_empty() {
        return Ok("They have no print profiles: they save one in Yama's print page (Layout, Profiles).".into());
    }
    let mut out = format!("{} print profiles (the default first):\n", all.len());
    for p in &all {
        out.push_str(&profile_words(p, false));
    }
    out.push_str("Give profile for each calibration and cut sheet in its logs and their notes.");
    Ok(out)
}

/// Optional text field on `save_print_profile`: absent/null keeps the current value, `""` clears it.
pub(super) fn opt_patch_text(args: &Value, key: &str, max: usize, keep_newlines: bool) -> AppResult<Option<String>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.chars().count() > max {
                return Err(AppError::bad(format!("{key} is too long: at most {max} characters")));
            }
            let cleaned: String = if keep_newlines {
                trimmed.chars().filter(|c| *c == '\n' || !c.is_control()).collect()
            } else {
                trimmed.chars().filter(|c| !c.is_control()).collect()
            };
            Ok(Some(cleaned))
        }
        Some(_) => Err(AppError::bad(format!("{key} must be text"))),
    }
}

/// Patch a numeric sub-object (`back` or `cut_shift`) into `settings`, validating keys and bounds.
fn patch_numbers(args: &Value, key: &str, allowed: &[(&str, f64)], settings: &mut serde_json::Map<String, Value>) -> AppResult<()> {
    let Some(v) = args.get(key).filter(|v| !v.is_null()) else { return Ok(()) };
    let o = v.as_object().ok_or_else(|| AppError::bad(format!("{key} must be an object")))?;
    for (k, val) in o {
        let Some(&(_, limit)) = allowed.iter().find(|(name, _)| *name == k.as_str()) else {
            return Err(AppError::bad(format!("{key}.{k}: unknown field")));
        };
        let n = val.as_f64().filter(|n| n.is_finite() && n.abs() <= limit).ok_or_else(|| AppError::bad(format!("{key}.{k}: a number from -{limit} to {limit}")))?;
        settings.insert(k.clone(), json!(if n == 0.0 { 0.0 } else { n }));
    }
    Ok(())
}

/// Reads the `colour` arg into `settings`: whole numbers for the first three, gamma to 0.01, in the
/// ranges the page's own fields have (types.ts cleanSettings).
fn patch_colour(args: &Value, settings: &mut serde_json::Map<String, Value>) -> AppResult<()> {
    let Some(v) = args.get("colour").filter(|v| !v.is_null()) else { return Ok(()) };
    let o = v.as_object().ok_or_else(|| AppError::bad("colour must be an object"))?;
    for (k, val) in o {
        let (low, high, step) = match k.as_str() {
            "brightness" | "contrast" => (-40.0, 40.0, 1.0),
            "saturation" => (-60.0, 60.0, 1.0),
            "gamma" => (0.5, 2.0, 100.0),
            _ => return Err(AppError::bad(format!("colour.{k}: unknown field"))),
        };
        let n = val.as_f64().filter(|n| (low..=high).contains(n)).ok_or_else(|| AppError::bad(format!("colour.{k}: a number from {low} to {high}")))?;
        let n = (n * step).round() / step;
        settings.insert(k.clone(), json!(if n == 0.0 { 0.0 } else { n }));
    }
    Ok(())
}

/// The colour settings that aren't "no change", in words: "brightness +20, saturation +15".
pub(super) fn colour_words(s: &Value) -> Option<String> {
    let mut said: Vec<String> = ["brightness", "contrast", "saturation"].iter().filter_map(|k| s[*k].as_f64().filter(|n| *n != 0.0).map(|n| format!("{k} {}", signed(n, 0)))).collect();
    if let Some(gamma) = s["gamma"].as_f64().filter(|n| *n != 1.0) {
        said.push(format!("gamma {gamma}"));
    }
    (!said.is_empty()).then(|| said.join(", "))
}

/// Deletes a profile, by its id alone: a name would do for reading, but here it could take another
/// profile, above all when a call is sent again after the first went through.
fn delete_profile(a: &mut print::gear::Account, wanted: &str) -> AppResult<String> {
    use print::gear::pick;
    let Some(p) = a.profiles.iter().find(|p| p.id == wanted).cloned() else {
        return Err(AppError::NotFound("print profile with that id (delete takes an id, not a name: get_print_profiles lists them)"));
    };
    let stored: Value = serde_json::from_str(&p.settings).unwrap_or(Value::Null);
    let own: Vec<&str> = a
        .states(&p)
        .into_iter()
        .filter(|(g, state)| ["free", "own", "ask"].contains(state) && pick(*g, &stored) != pick(*g, &Value::Null))
        .map(|(g, _)| g.words())
        .collect();
    let sheets = a.delete_profile(&p.id)?;
    let mut said = format!("Deleted print profile \"{}\" (id {}).", p.name, p.id);
    if ![&p.printer_id, &p.paper_id, &p.cutter_id].iter().all(|id| id.is_empty()) {
        said.push_str(" The printer, paper and cutter it named stay, with the numbers and sheets saved for them.");
    }
    let mut lost: Vec<String> = own.iter().map(|w| format!("its own {w}")).collect();
    if sheets > 0 {
        lost.push(format!("{sheets} sheet{} logged only on it", if sheets == 1 { "" } else { "s" }));
    }
    if !lost.is_empty() {
        let _ = write!(said, " Deleted with it: {}.", lost.join(", "));
    }
    said.push_str(" A project that used it keeps its layout and the numbers it was last saved with.");
    if p.is_default {
        said.push_str(" It was their default: they have none now.");
    }
    Ok(said)
}

/// What a create sent again answers: the profile as it is now, or that it has been deleted since.
async fn already_created(pool: &SqlitePool, owner: &str, id: &str, saved: &Value) -> AppResult<String> {
    let name = saved["name"].as_str().unwrap_or("");
    if !print::gear::read(pool, owner).await?.profiles.iter().any(|p| p.id == id) {
        return Ok(format!("Print profile \"{name}\" was already created for this op_id and has been deleted since. Nothing was made: give another op_id to make it again."));
    }
    Ok(format!("Already created print profile \"{name}\" for this op_id.\n{}", profile_words(saved, false).trim_start_matches("- ")))
}

/// `save_print_profile`: create a new print profile (optionally cloning an existing one's settings)
/// or update an existing one's metadata, back alignment, cutter mat/offset, flip/orientation,
/// double-faced cards or colour.
pub(super) async fn save_profile(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    let target = arg::opt_text(args, "profile", 200)?;
    let copy_from = arg::opt_text(args, "copy_from", 200)?;
    if target.is_some() && copy_from.is_some() {
        return Err(AppError::bad("Give profile (to update) or copy_from (to clone into a new profile), not both."));
    }
    if arg::flag(args, "delete", false)? {
        let Some(wanted) = target else { return Err(AppError::bad("profile: which one to delete")) };
        // Something to change as well would be lost with it, so it was probably meant for another.
        if args.as_object().into_iter().flatten().any(|(k, v)| !["profile", "delete"].contains(&k.as_str()) && !v.is_null()) {
            return Err(AppError::bad("delete goes with profile alone."));
        }
        st.limits.print_saves.check_user(user)?;
        return Ok(print::gear::write(pool, &user.id, |a| delete_profile(a, wanted)).await?.0);
    }
    if let Some(sheet) = args.get("sheet").filter(|v| !v.is_null()) {
        let Some(wanted) = target else { return Err(AppError::bad("profile: whose log the sheet is in")) };
        if args.as_object().into_iter().flatten().any(|(k, v)| !["profile", "sheet"].contains(&k.as_str()) && !v.is_null()) {
            return Err(AppError::bad("sheet goes with profile alone."));
        }
        let record = arg::text(sheet, "id")?;
        let skip = match sheet["change"].as_str() {
            Some("leave_out") => Some(true),
            Some("count") => Some(false),
            Some("remove") => None,
            _ => return Err(AppError::bad("change: leave_out, count or remove")),
        };
        let id = profile_id(pool, &user.id, Some(wanted)).await?;
        st.limits.print_saves.check_user(user)?;
        let saved = match sheet["log"].as_str() {
            Some("backs") => print::profiles::change_calibration(pool, &user.id, &id, record, skip).await?,
            Some("cut") => print::profiles::change_cut(pool, &user.id, &id, record, skip).await?,
            _ => return Err(AppError::bad("log: backs or cut")),
        };
        let done = match skip {
            Some(true) => "left out of the average",
            Some(false) => "no longer left out by hand (the log says if it still doesn't count, as one fed another way or cut before a calibration in Studio doesn't)",
            None => "removed",
        };
        return Ok(format!("That sheet is {done}. The numbers in use haven't changed.\n{}", profile_words(&saved, true).trim_start_matches("- ")));
    }
    let op = arg::opt_text(args, "op_id", 64)?;
    if let Some(op) = op {
        if target.is_some() {
            return Err(AppError::bad("Give op_id only when creating a new profile (omit profile)."));
        }
        if op.len() < 8 || !op.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-') {
            return Err(AppError::bad("op_id: 8 to 64 letters, digits, - or _"));
        }
    }

    // Parse and validate every field up front so malformed calls never replay an earlier op_id.
    let name_arg = match args.get("name") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => return Err(AppError::bad("A profile needs a name.")),
        _ => arg::opt_text(args, "name", 80)?.map(String::from),
    };
    let printer_arg = opt_patch_text(args, "printer", 120, false)?;
    let paper_arg = opt_patch_text(args, "paper", 120, false)?;
    let cutter_arg = match args.get("cutter").and_then(Value::as_str).map(str::trim) {
        None => None,
        Some("") => Some(String::new()),
        Some(name) => Some(super::print_gear::find(&print::gear::read(pool, &user.id).await?, "cutter", name)?.id.clone()),
    };
    let notes_arg = opt_patch_text(args, "notes", 2000, true)?;
    let default_arg = match args.get("default") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(AppError::bad("default must be true or false")),
    };
    let mut patch_settings = serde_json::Map::new();
    patch_numbers(args, "back", &[("backRotate", 3.0), ("backOffsetX", 50.0), ("backOffsetY", 50.0)], &mut patch_settings)?;
    patch_numbers(args, "cut_shift", &[("cutShiftX", 3.0), ("cutShiftY", 3.0)], &mut patch_settings)?;
    patch_colour(args, &mut patch_settings)?;
    if let Some(mat) = arg::opt_text(args, "cut_mat", 20)? {
        if !matches!(mat, "sticky" | "electrostatic") {
            return Err(AppError::bad("cut_mat: sticky or electrostatic"));
        }
        patch_settings.insert("cutMat".into(), json!(mat));
    }
    if let Some(flip) = arg::opt_text(args, "flip", 20)? {
        if !print::profiles::SHEET_TURNS.contains(&flip) {
            return Err(AppError::bad("flip: long, short, hand or hand-same"));
        }
        patch_settings.insert("flip".into(), json!(flip));
    }
    if let Some(mode) = arg::opt_text(args, "double_faced", 20)? {
        if !matches!(mode, "pair" | "behind" | "both" | "beside") {
            return Err(AppError::bad("double_faced: pair, behind, both or beside"));
        }
        patch_settings.insert("dfcBacks".into(), json!(mode));
    }
    match args.get("landscape") {
        None | Some(Value::Null) => {}
        Some(Value::Bool(b)) => {
            patch_settings.insert("landscape".into(), json!(*b));
        }
        Some(_) => return Err(AppError::bad("landscape must be true or false")),
    }

    if target.is_some()
        && name_arg.is_none()
        && printer_arg.is_none()
        && paper_arg.is_none()
        && cutter_arg.is_none()
        && notes_arg.is_none()
        && default_arg.is_none()
        && patch_settings.is_empty()
    {
        return Err(AppError::bad("Give at least one field to change (name, printer, paper, cutter, notes, default, back, cut_mat, cut_shift, flip, landscape, double_faced or colour)."));
    }

    if let Some(wanted) = target {
        let id = profile_id(pool, &user.id, Some(wanted)).await?;
        st.limits.print_saves.check_user(user)?;
        let saved = print::profiles::patch(
            pool,
            &user.id,
            &id,
            &print::profiles::ProfilePatch { name: name_arg, printer: printer_arg, paper: paper_arg, notes: notes_arg, default: default_arg, settings: patch_settings, cutter_id: cutter_arg, ..Default::default() },
        )
        .await?;
        return Ok(format!(
            "Updated print profile \"{}\". A project keeps its own copy of the settings until the profile is applied to it in Yama's print page.\n{}",
            saved["name"].as_str().unwrap_or(""),
            profile_words(&saved, false).trim_start_matches("- ")
        ));
    }

    let new_name = name_arg.ok_or_else(|| AppError::bad("A new print profile needs a name."))?;
    // 32 chars total ("mcp-" + 28 hex), matching `profileId` length limits in profiles.rs and types.ts.
    let id = match op {
        Some(op) => format!("mcp-{}", &crate::util::sha256_hex(&format!("{}\n{op}", user.id))[..28]),
        None => uuid::Uuid::new_v4().simple().to_string(),
    };
    let request_hash = crate::util::sha256_hex(&json!({"id": id, "args": args}).to_string());
    // Check completed creation receipts before resolving mutable clone dependencies (`copy_from`),
    // so retrying an identical op_id still replays even if the source profile was renamed or deleted.
    if let Some(op) = op
        && let Some(saved) = print::profiles::check_op_receipt(pool, &user.id, &id, op, &request_hash).await?
    {
        return already_created(pool, &user.id, &id, &saved).await;
    }
    let mut cutter = cutter_arg.clone();
    // Groups given here in part: what isn't said is as it is on the profile's gear, unless the copy brings it.
    let mut partial: Vec<_> = print::gear::GROUPS.into_iter().filter(|g| g.keys().iter().any(|k| patch_settings.contains_key(*k))).collect();
    let given = partial.clone();
    let (mut printer, mut settings) = if let Some(src_wanted) = copy_from {
        let all = print::profiles::list(pool, &user.id).await?;
        let src_id = profile_id(pool, &user.id, Some(src_wanted)).await?;
        let src = all.iter().find(|p| p["id"].as_str() == Some(&src_id)).ok_or(AppError::NotFound("print profile"))?;
        cutter = cutter.or_else(|| src["cutter_id"].as_str().map(String::from));
        let mut settings = src["settings"].as_object().cloned().unwrap_or_default();
        // Numbers measured on other equipment, another mat or with the sheet turned another way say
        // nothing about the copy's: it uses what is known there, or shows them as not measured.
        let other = |arg: &Option<String>, key: &str| arg.as_deref().is_some_and(|a| a != src[key].as_str().unwrap_or(""));
        let turned = |key: &str, unset: Value| patch_settings.get(key).is_some_and(|v| *v != *src["settings"].get(key).unwrap_or(&unset));
        let (printer, paper, cutter) = (other(&printer_arg, "printer"), other(&paper_arg, "paper"), other(&cutter_arg, "cutter_id"));
        for group in print::gear::GROUPS {
            let elsewhere = match group {
                print::gear::Group::Backs => printer || paper || turned("flip", json!("long")) || turned("landscape", json!(false)),
                print::gear::Group::Colour => printer || paper,
                print::gear::Group::CutOffset => cutter || turned("cutMat", json!("sticky")),
                print::gear::Group::CutSettings => cutter || paper,
            };
            if elsewhere {
                settings.retain(|k, _| !group.keys().contains(&k.as_str()));
            } else {
                partial.retain(|g| *g != group);
            }
        }
        (src["printer"].as_str().unwrap_or("").to_string(), settings)
    } else {
        let mut defaults = serde_json::Map::new();
        defaults.insert("dfcBacks".into(), json!("pair"));
        defaults.insert("dfcOwnSheet".into(), json!(true));
        (String::new(), defaults)
    };
    if let Some(v) = printer_arg {
        printer = v;
    }
    let landscape = patch_settings.remove("landscape").and_then(|v| v.as_bool());
    let said: Vec<String> = patch_settings.keys().cloned().collect();
    for (k, v) in patch_settings {
        settings.insert(k, v);
    }
    let wide = |s: &serde_json::Map<String, Value>| s.get("landscape").and_then(Value::as_bool).unwrap_or(false);
    // The page is the paper's own size, not the one the copy came from.
    let gear = print::gear::read(pool, &user.id).await?;
    let paper = paper_arg.as_deref().map(str::trim).filter(|n| !n.is_empty()).and_then(|name| gear.of("paper").find(|x| x.name == name));
    let mut fewer_marks = false;
    if let Some(paper) = paper {
        let was = landscape.unwrap_or(wide(&settings));
        fewer_marks = print::paper_size::lay_out(&mut settings, paper, landscape).map_err(|why| {
            AppError::bad(format!("\"{}\" is another size than this layout's page, and the layout can't be made for it here: {why}. On Yama's Calibrate page (/print/calibrate), Add a paper shows the layout it would make.", paper.name))
        })?;
        // Laid out the other way up, its backs land somewhere else: only what was given for them counts.
        if wide(&settings) != was {
            let backs = print::gear::Group::Backs;
            settings.retain(|k, _| !backs.keys().contains(&k.as_str()) || said.contains(k));
            if given.contains(&backs) && !partial.contains(&backs) {
                partial.push(backs);
            }
        }
    } else if let Some(l) = landscape {
        settings.insert("landscape".into(), json!(l));
    }

    st.limits.print_saves.check_user(user)?;
    let mut profile = print::profiles::Profile::from_json(&json!({
        "name": new_name,
        "printer": printer,
        "paper": paper_arg.unwrap_or_default(),
        "notes": notes_arg.unwrap_or_default(),
        "default": default_arg.unwrap_or(false),
        "settings": Value::Object(settings),
    }))?;
    profile.cutter_id = cutter;
    (profile.partial, profile.given) = (partial, given);
    let (saved, replayed) = print::profiles::put_with_op(pool, &user.id, &id, &profile, op, &request_hash).await?;
    if replayed {
        return already_created(pool, &user.id, &id, &saved).await;
    }
    Ok(format!(
        "Created print profile \"{}\".{} A project keeps its own copy of the settings until it is given the profile (update_print_project's profile, or Use on Yama's print page).\n{}",
        saved["name"].as_str().unwrap_or(""),
        if fewer_marks { " It has 3 marks, not 4: on this paper the cards sit where a Cameo 5 Alpha scans for 4." } else { "" },
        profile_words(&saved, false).trim_start_matches("- ")
    ))
}

/// `record_print_calibration`: adds a calibration sheet to a profile's log and, when asked, sets
/// its back alignment (to the log's average, or numbers given).
pub(super) async fn record_calibration(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    let id = profile_id(pool, &user.id, arg::opt_text(args, "profile", 200)?).await?;
    let op = arg::opt_text(args, "op_id", 64)?;
    if let Some(op) = op
        && (op.len() < 8 || !op.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
    {
        return Err(AppError::bad("op_id: 8 to 64 letters, digits, - or _"));
    }
    let sheet = args.get("sheet").filter(|v| !v.is_null()).ok_or_else(|| AppError::bad("sheet: the calibration sheet to add"))?;
    // What a cut sheet says is worked out here from where each card's cut sits on its back.
    let cut_backs = sheet.get("cut_backs").filter(|v| !v.is_null());
    let given_says = ["says", "spread"].iter().any(|k| sheet.get(*k).is_some_and(|v| !v.is_null()));
    let mut fed = sheet.get("fed").filter(|v| !v.is_null()).cloned();
    let mut worst = None;
    let (says, spread) = match cut_backs {
        Some(_) if given_says => return Err(AppError::bad("Give cut_backs, or says and spread, not both.")),
        Some(cards) => {
            let all = print::profiles::list(pool, &user.id).await?;
            let current = all.iter().find(|p| p["id"].as_str() == Some(id.as_str())).ok_or(AppError::NotFound("print profile"))?;
            let mut settings = current["settings"].clone();
            // Laid out as the sheet was fed, or as the profile feeds when it doesn't say, and logged so:
            // the numbers are right for that turn only.
            let turn = json!({
                "flip": sheet["fed"].get("flip").or(settings.get("flip")).cloned().unwrap_or(json!("long")),
                "landscape": sheet["fed"].get("landscape").cloned().unwrap_or(json!(settings["landscape"] == json!(true))),
            });
            for k in ["flip", "landscape"] {
                settings[k] = turn[k].clone();
            }
            fed = Some(turn);
            let fit = print::profiles::fit_cut_backs(&settings, &sheet["printed_with"], cards, sheet.get("cut_fronts"), arg::flag(sheet, "upside_down", false)?)?;
            worst = Some(fit.worst);
            (Some(fit.says), Some(json!(fit.spread)))
        }
        None => (sheet.get("says").cloned(), sheet.get("spread").cloned()),
    };
    let given = json!({
        "date": sheet.get("date"), "printedWith": sheet.get("printed_with"), "says": says, "spread": spread,
        "readings": sheet.get("readings"), "fed": fed, "paper": sheet.get("paper"), "note": sheet.get("note"), "skip": sheet.get("skip"),
        "id": match op {
            Some(op) => format!("mcp-{}", &crate::util::sha256_hex(&format!("{}\n{op}", user.id))[..32]),
            None => uuid::Uuid::new_v4().simple().to_string(),
        },
    });
    let record = print::profiles::clean_calibration_record(&given)?;
    let use_average = arg::flag(args, "use_average", false)?;
    let set_back = args.get("set_back").filter(|v| !v.is_null()).map(print::profiles::clean_back).transpose()?;
    if use_average && set_back.is_some() {
        return Err(AppError::bad("Give use_average or set_back, not both."));
    }
    let at = match arg::opt_text(args, "printer", 120)? {
        Some(name) => serde_json::Map::from_iter([("backs".into(), json!({"printer_id": super::print_gear::find(&print::gear::read(pool, &user.id).await?, "printer", name)?.id}))]),
        None => serde_json::Map::new(),
    };
    st.limits.print_saves.check_user(user)?;
    // The average is taken in the same transaction as the sheet goes in, so a sheet skipped or
    // removed on the page meanwhile can't slip into it.
    let (saved, added) = print::profiles::add_calibration(pool, &user.id, &id, &record, &at, |log, settings| {
        if !use_average {
            return print::profiles::set_from(&record, settings, set_back.clone());
        }
        let applies = fed_this_way(log, settings);
        if applies.is_empty() {
            return Err(AppError::bad("No sheet in the log was fed the way this profile feeds: give sheet.fed, or match the profile's flip and landscape to it."));
        }
        if let Some(papers) = mixed_calibration_papers(&applies) {
            return Err(AppError::bad(format!(
                "Calibration log mixes different paper stocks ({}): skip mismatched sheets before setting the average.",
                papers.join(", ")
            )));
        }
        let (_, avg, range, _) = calibration_summary(&applies).ok_or_else(|| AppError::bad("Every sheet in the log is left out of the average: nothing to set."))?;
        if too_far_apart(&range) {
            return Err(AppError::bad(format!(
                "Added nothing: with this sheet the log's sheets are up to {:.1} mm apart, too far to average, so the paper probably sat in different places in the feeder. Add it without use_average, then leave out the sheets that aren't how it feeds now (save_print_profile, sheet), or give set_back.",
                range[1].max(range[2])
            )));
        }
        Ok(Some(json!({"backRotate": avg[0], "backOffsetX": avg[1], "backOffsetY": avg[2]})))
    })
    .await?;
    let asked = use_average || set_back.is_some();
    let mut said = vec![match &added.elsewhere {
        _ if !added.new => format!("already had that sheet (same op_id), so changed nothing{}", if asked { "; to set the back alignment now, use save_print_profile" } else { "" }),
        // Its own paper decides whose log it is in, whichever profile printed it.
        Some(paper) => format!("added the sheet of {} to the calibration log of its own paper, \"{paper}\", not this profile's", record["date"].as_str().unwrap_or("")),
        None => format!("added the sheet of {} to its calibration log", record["date"].as_str().unwrap_or("")),
    }];
    if let Some((card, miss)) = worst.filter(|_| added.new) {
        let spread = record["spread"].as_f64().unwrap_or(0.0);
        said[0].push_str(&format!(": its cut cards say {}, missing that by {spread:.2} mm on average and {miss:.2} mm at most (card {card})", fit_words(&record["says"])));
        if spread > CUT_MISFIT || miss > 2.0 * CUT_MISFIT {
            said[0].push_str(". That is more than reading by eye explains: read that card again, check each card has the back page's number, and remove or leave out this sheet if it was misread");
        }
    }
    if let Some((before, now)) = &added.set {
        let was = BACK_KEYS.map(|k| before[k].as_f64().unwrap_or(0.0));
        let whose = if added.elsewhere.is_some() { "that paper's" } else { "its" };
        said.push(format!("set {whose} back alignment from turn {}°, right {} mm, down {} mm to {}", was[0], was[1], was[2], fit_words(now)));
    }
    Ok(format!(
        "Print profile \"{}\": {}. A project keeps its own copy of the settings until the profile is applied to it in Yama's print page.\n{}",
        saved["name"].as_str().unwrap_or(""),
        said.join(" and "),
        profile_words(&saved, false).trim_start_matches("- ")
    ))
}

/// `record_cut_check`: adds a cut test sheet to a profile's cut log and, when asked, sets its Cut
/// offset (to the log's average for the profile's mat, or numbers given). The sheet's mat and the
/// offset its cut file had default to the profile's own; what it says is worked out from the
/// readings (profiles.rs `clean_cut_record`).
pub(super) async fn record_cut(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    let id = profile_id(pool, &user.id, arg::opt_text(args, "profile", 200)?).await?;
    let op = arg::opt_text(args, "op_id", 64)?;
    if let Some(op) = op
        && (op.len() < 8 || !op.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
    {
        return Err(AppError::bad("op_id: 8 to 64 letters, digits, - or _"));
    }
    let sheet = args.get("sheet").filter(|v| !v.is_null()).ok_or_else(|| AppError::bad("sheet: the cut test sheet to add"))?;
    let profiles = print::profiles::list(pool, &user.id).await?;
    let current = profiles.iter().find(|p| p["id"].as_str() == Some(id.as_str())).ok_or(AppError::NotFound("print profile"))?;
    let settings = &current["settings"];
    let profile_mat = if settings["cutMat"].as_str() == Some("electrostatic") { "electrostatic" } else { "sticky" };
    let cut_with = match sheet.get("cut_with").filter(|v| !v.is_null()) {
        Some(v) => v.clone(),
        None => json!({"cutShiftX": settings["cutShiftX"].as_f64().unwrap_or(0.0), "cutShiftY": settings["cutShiftY"].as_f64().unwrap_or(0.0)}),
    };
    let given = json!({
        "date": sheet.get("date"), "mat": sheet.get("mat").filter(|v| !v.is_null()).cloned().unwrap_or(json!(profile_mat)), "cutWith": cut_with,
        "readings": sheet.get("readings"), "spread": sheet.get("spread"),
        "time": sheet.get("time"), "turn": sheet.get("turn"), "stretchX": sheet.get("stretch_x"), "stretchY": sheet.get("stretch_y"), "gauges": sheet.get("gauges"),
        "paper": sheet.get("paper"), "note": sheet.get("note"), "skip": sheet.get("skip"),
        "id": match op {
            Some(op) => format!("mcp-{}", &crate::util::sha256_hex(&format!("{}\ncut\n{op}", user.id))[..32]),
            None => uuid::Uuid::new_v4().simple().to_string(),
        },
    });
    let record = print::profiles::clean_cut_record(&given)?;
    let use_average = arg::flag(args, "use_average", false)?;
    let set_shift = args.get("set_cut_shift").filter(|v| !v.is_null()).map(print::profiles::clean_cut_shift).transpose()?;
    if use_average && set_shift.is_some() {
        return Err(AppError::bad("Give use_average or set_cut_shift, not both."));
    }
    // What the sheet doesn't say was read off the profile above, so the profile must still be there.
    let cutter = match arg::opt_text(args, "cutter", 120)? {
        Some(name) => json!(super::print_gear::find(&print::gear::read(pool, &user.id).await?, "cutter", name)?.id),
        None => current["cutter_id"].clone(),
    };
    let mut at = serde_json::Map::from_iter([("cut_offset".to_string(), json!({"cutter_id": cutter}))]);
    if ["mat", "cut_with"].iter().any(|k| sheet.get(*k).is_none_or(Value::is_null)) {
        at["cut_offset"]["key"] = json!(profile_mat);
    }
    st.limits.print_saves.check_user(user)?;
    // The average is taken in the same transaction as the sheet goes in, so a sheet skipped or
    // removed on the page meanwhile can't slip into it.
    let (saved, added) = print::profiles::add_cut(pool, &user.id, &id, &record, &at, |log, settings| {
        if !use_average {
            return print::profiles::set_from(&record, settings, set_shift.clone());
        }
        let mat = if settings["cutMat"].as_str() == Some("electrostatic") { "electrostatic" } else { "sticky" };
        let (_, avg, _, _, _) = cut_summary(log, mat).ok_or_else(|| AppError::bad(format!("No sheet in the cut log was cut on the {} this profile cuts on (or every one is left out): nothing to average.", mat_words(mat).to_lowercase())))?;
        Ok(Some(json!({"cutShiftX": avg[0], "cutShiftY": avg[1]})))
    })
    .await?;
    let says = &record["says"];
    let asked = use_average || set_shift.is_some();
    let mut said = vec![if added.new {
        format!(
            "added the sheet of {} ({}, cut with {}) to its cut log: it says Cut offset {}",
            record["date"].as_str().unwrap_or(""),
            mat_words(record["mat"].as_str().unwrap_or("sticky")),
            offset_words(&record["cutWith"]),
            offset_words(says)
        )
    } else {
        format!("already had that sheet (same op_id), so changed nothing{}", if asked { "; to set the Cut offset now, use save_print_profile" } else { "" })
    }];
    if let Some((before, now)) = &added.set {
        let was = CUT_KEYS.map(|k| before[k].as_f64().unwrap_or(0.0));
        said.push(format!("set its Cut offset from right {} mm, down {} mm to {}", was[0], was[1], offset_words(now)));
    }
    Ok(format!(
        "Print profile \"{}\": {}. A project keeps its own copy of the settings until the profile is applied to it in Yama's print page.\n{}",
        saved["name"].as_str().unwrap_or(""),
        said.join(" and "),
        profile_words(&saved, false).trim_start_matches("- ")
    ))
}

/// `list_custom_cards`: list the owner's saved custom proxy cards, optionally filtered by group or
/// search text, paged with `limit` and `cursor`.
pub(super) async fn list_custom(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let group = arg::opt_text(args, "group", 80)?;
    let query = arg::opt_text(args, "query", 150)?.map(str::to_lowercase);
    let scope = format!("custom_cards.{}.{}", group.unwrap_or(""), query.as_deref().unwrap_or(""));
    let page = super::page::page(args, &scope, 50, 100)?;
    let mut rows = print::custom::list(&st.pool, &user.id, group, None).await?;
    if let Some(q) = &query {
        rows.retain(|r| {
            let hay = [r["name"].as_str(), r["real_name"].as_str(), r["group_name"].as_str()].into_iter().flatten().collect::<Vec<_>>().join(" ").to_lowercase();
            hay.contains(q.as_str())
        });
    }
    if rows.is_empty() {
        return Ok("They have no custom cards matching that. save_custom_card creates one (and they can upload custom art and print at /print/custom).".into());
    }
    let mut out = format!("{} custom cards (newest change first):\n", rows.len());
    for r in rows.iter().skip(page.offset).take(page.limit) {
        let id = r["id"].as_str().unwrap_or("");
        let name = r["name"].as_str().unwrap_or("");
        let real = r["real_name"].as_str();
        let grp = r["group_name"].as_str().unwrap_or("");
        let frame = r["spec"]["frame"].as_str().unwrap_or("borderless");
        let art_src = r["spec"]["art"]["src"].as_str().unwrap_or("none");
        let _ = write!(out, "- \"{name}\" (id {id})");
        if let Some(rn) = real {
            let _ = write!(out, " [reskin of {rn}]");
        }
        if !grp.is_empty() {
            let _ = write!(out, ", group \"{grp}\"");
        }
        let _ = writeln!(out, ", {frame} frame, art: {art_src}. Page: /print/custom/{id}");
    }
    if let Some(next) = page.next(&scope, rows.len()) {
        let _ = writeln!(out, "next_cursor: {next}");
    }
    Ok(out)
}

/// `save_custom_card`: create or update a private custom card recipe (optionally starting from a
/// real Magic card), preserving optimistic concurrency and `op_id` receipts.
pub(super) async fn save_custom(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let pool = &st.pool;
    let op = arg::opt_text(args, "op_id", 64)?;
    if let Some(op) = op
        && (op.len() < 8 || !op.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
    {
        return Err(AppError::bad("op_id: 8 to 64 letters, digits, - or _"));
    }
    let explicit_id = arg::opt_text(args, "id", 64)?;
    let id = match (explicit_id, op) {
        (Some(id), _) => {
            if !print::is_project_id(id) {
                return Err(AppError::bad("id: 8 to 64 letters, digits, - or _"));
            }
            id.to_string()
        }
        (None, Some(op)) => format!("mcp-{}", &crate::util::sha256_hex(&format!("{}\n{op}", user.id))[..32]),
        (None, None) => uuid::Uuid::new_v4().simple().to_string(),
    };
    let request_hash = crate::util::sha256_hex(&json!({"id": id, "args": args}).to_string());
    if let Some(op) = op
        && let Some(receipt) = print::custom::check_op_receipt(pool, &user.id, op, &request_hash).await?
    {
        let real = receipt["real_name"].as_str().map(|r| format!(" (reskin of {r})")).unwrap_or_default();
        return Ok(format!(
            "Already saved custom card \"{}\"{real} for this op_id (id {}, version {}). Upload custom art, tweak framing and print at /print/custom/{}.",
            receipt["name"].as_str().unwrap_or(""),
            receipt["id"].as_str().unwrap_or(&id),
            receipt["version"],
            receipt["id"].as_str().unwrap_or(&id),
        ));
    }
    // Start from existing card (preserving its version for optimistic concurrency) or fresh object.
    // An explicit `id` must belong to an existing card owned by this account; omit `id` to create.
    // Propagate real database errors instead of treating them as absent rows.
    let (mut spec, base) = match print::custom::read_optional(pool, &user.id, &id).await? {
        Some(existing) => {
            let ver = existing["version"].as_i64().unwrap_or(1);
            (existing["spec"].clone(), print::custom::SaveBase::Version(ver))
        }
        None if explicit_id.is_some() => return Err(AppError::NotFound("custom card")),
        None => (json!({}), print::custom::SaveBase::New),
    };
    if let Some(base_name) = arg::opt_text(args, "base_card", 150)? {
        let seed = print::custom::card_seed_by_name(pool, base_name).await?;
        let face = seed["faces"]
            .as_array()
            .and_then(|faces| {
                faces
                    .iter()
                    .find(|f| f["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(base_name)))
                    .or_else(|| faces.first())
            })
            .unwrap_or(&seed);
        if let Some(o) = spec.as_object_mut() {
            let face_name = face["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(seed["name"].as_str().unwrap_or(""));
            o.entry("name").or_insert_with(|| json!(face_name));
            o.insert("oracleId".into(), seed["oracle_id"].clone());
            if !face["mana_cost"].is_null() {
                o.entry("manaCost").or_insert_with(|| face["mana_cost"].clone());
            }
            o.entry("typeLine").or_insert_with(|| face["type_line"].clone());
            o.entry("rulesText").or_insert_with(|| face["oracle_text"].clone());
            if !face["power"].is_null() {
                o.entry("power").or_insert_with(|| face["power"].clone());
            }
            if !face["toughness"].is_null() {
                o.entry("toughness").or_insert_with(|| face["toughness"].clone());
            }
            if !face["loyalty"].is_null() {
                o.entry("loyalty").or_insert_with(|| face["loyalty"].clone());
            }
            if !seed["rarity"].is_null() {
                o.entry("rarity").or_insert_with(|| seed["rarity"].clone());
            }
            if let Some(new_name) = arg::opt_text(args, "name", 150)?
                && !new_name.eq_ignore_ascii_case(face_name)
            {
                o.entry("realName").or_insert_with(|| json!(face_name));
            }
        }
    }
    if let Some(o) = spec.as_object_mut() {
        for (arg_k, spec_k) in [
            ("name", "name"),
            ("real_name", "realName"),
            ("mana_cost", "manaCost"),
            ("type_line", "typeLine"),
            ("rules_text", "rulesText"),
            ("flavor_text", "flavorText"),
            ("power", "power"),
            ("toughness", "toughness"),
            ("loyalty", "loyalty"),
            ("frame", "frame"),
            ("color", "color"),
            ("rarity", "rarity"),
            ("font_style", "fontStyle"),
            ("group", "group"),
            ("set_code", "setCode"),
            ("collector_number", "collectorNumber"),
            ("artist", "artist"),
            ("footer_note", "footerNote"),
        ] {
            if let Some(v) = args.get(arg_k).filter(|v| !v.is_null()) {
                o.insert(spec_k.into(), v.clone());
            }
        }
        if let Some(leg) = args.get("legendary").and_then(Value::as_bool) {
            o.insert("legendary".into(), json!(leg));
        }
    }
    st.limits.print_saves.check_user(user)?;
    let clean = print::custom::clean_spec(&spec)?;
    let (saved, replayed) = print::custom::save_with_op(pool, &user.id, &id, &clean, base, op, &request_hash).await?;
    let real = saved["real_name"].as_str().map(|r| format!(" (reskin of {r})")).unwrap_or_default();
    let prefix = if replayed { "Already saved" } else { "Saved" };
    Ok(format!(
        "{prefix} custom card \"{}\"{real} (id {id}, version {}). Upload custom art, tweak framing and print at /print/custom/{id}.",
        saved["name"].as_str().unwrap_or(""),
        saved["version"]
    ))
}

#[cfg(test)]
mod tests {
    use super::super::tests::call;
    use crate::testutil::{app, power_user};
    use serde_json::{Value, json};

    #[test]
    fn names_magics_own_card_back() {
        assert_eq!(super::picture(&json!({"src": "scryfall", "id": super::MAGIC_BACK_ID, "face": "front"})), "the official Magic card back from Scryfall, 300 dpi (low)");
        assert!(super::picture(&json!({"src": "scryfall", "id": "6ad8011d-3471-4369-9d68-b264cc027487", "set": "isd", "number": "51"})).starts_with("Scryfall ISD 51"));
    }

    #[test]
    fn rounds_and_agrees_as_the_page_does() {
        // Math.round takes a half up, toward +infinity: -0.25 to the 0.1 mm is -0.2 on both.
        assert_eq!((super::round_to(-0.25, 0.1), super::round_to(0.25, 0.1), super::round_to(0.3315, 0.05)), (-0.2, 0.3, 0.35));
        let sheet = |x: f64| json!({"says": {"backRotate": 0.0, "backOffsetX": x, "backOffsetY": 0.0}});
        assert!(super::calibration_summary(&[sheet(0.4), sheet(0.1)]).unwrap().3, "0.4 and 0.1 are 0.3 apart: they agree");
    }

    #[test]
    fn names_yamas_built_in_card_backs() {
        assert_eq!(super::picture(&json!({"src": "yama", "id": "magic-back"})), "the official Magic card back, scanned for Yama, 1200 dpi (best)");
        assert_eq!(super::picture(&json!({"src": "yama", "id": "proxy-back"})), "the Proxy: The Gathering card back, made for Yama, 1200 dpi (best)");
        assert_eq!(super::picture(&json!({"src": "yama", "id": "proxy-back-bleed"})), "the Proxy: The Gathering bleed-tolerant card back, made for Yama, 1200 dpi (best)");
        assert_eq!(super::picture(&json!({"src": "yama", "id": "magic-back-bleed"})), "the official Magic bleed-tolerant card back, made for Yama, 1200 dpi (best)");
        assert_eq!(super::picture(&json!({"src": "yama", "id": "mana-compass-bleed"})), "the Five-Color Compass bleed-tolerant card back, made for Yama, 1200 dpi (best)");
        assert_eq!(super::picture(&json!({"src": "yama", "id": "arcane-filigree-tile"})), "the Arcane Filigree seamless pattern card back, made for Yama, 1200 dpi (best)");
        assert_eq!(super::picture(&json!({"src": "yama", "id": "celestial-weave-tile"})), "the Celestial Astrolabe seamless pattern card back, made for Yama, 1200 dpi (best)");
        assert_eq!(super::picture(&json!({"src": "yama", "id": "dark-leather-tile"})), "the Diamond Grimoire Leather seamless pattern card back, made for Yama, 1200 dpi (best)");
    }

    #[tokio::test]
    async fn reads_print_profiles_and_records_calibration_sheets_once() {
        let (app, pool) = app().await;
        let (a, a_session) = power_user(&pool, "owner@example.com").await;
        let (_, b_session) = power_user(&pool, "other@example.com").await;
        let a_key = super::super::tests::key(&app, &a_session, Some("mcp")).await;
        let b_key = super::super::tests::key(&app, &b_session, Some("mcp")).await;
        let (err, none) = call(&app, &a_key, "record_print_calibration", json!({"sheet": sheet("2026-12-13", 0.36, -0.25, -0.33)})).await;
        assert!(err && none.contains("no default print profile"), "{none}");
        let profile = crate::print::profiles::Profile::from_json(&json!({"name": "SECRET Epson", "printer": "Epson ET-8550", "default": true, "settings": {"page": "letter", "flip": "hand", "backRotate": 0.2, "registration": "scm", "cutMat": "electrostatic", "cutShiftX": 0.25, "cutShiftY": -0.5}})).unwrap();
        crate::print::profiles::put(&pool, &a, "profile-secret-1", &profile).await.unwrap();

        let (err, list) = call(&app, &a_key, "get_print_profiles", json!({})).await;
        assert!(!err && list.contains("SECRET Epson") && list.contains("(default)") && list.contains("letter portrait, turned over by hand"), "{list}");
        assert!(list.contains("Turn the backs 0.2°, Backs right 0 mm, Backs down 0 mm") && list.contains("Calibration log: empty"), "{list}");
        assert!(list.contains("Cutter: Electrostatic 12×12 mat, cut offset right +0.25 mm, down -0.50 mm."), "{list}");
        assert!(list.contains("Double-faced cards: two-sided only (behind front)."), "{list}");

        // Card Maker's four sheets: a retry with the same op_id adds a sheet once.
        let sheets = [sheet("2026-12-13", 0.35976888104623544, -0.25, -0.325), sheet("2026-12-14", 0.3429539901067711, 0.23253689282152962, -1.3625368928215296), sheet("2026-12-14", 0.222106696048238, 0.16450894332069094, -1.4375), sheet("2026-12-14", 0.40117886843235184, -0.15247226614262044, -0.6503531808775173)];
        for (i, s) in sheets.iter().enumerate() {
            let (err, said) = call(&app, &a_key, "record_print_calibration", json!({"sheet": s, "op_id": format!("cm-sheet-{i:04}")})).await;
            assert!(!err && said.contains("added the sheet"), "{said}");
        }
        let (err, again) = call(&app, &a_key, "record_print_calibration", json!({"sheet": sheets[0], "set_back": {"backRotate": 1, "backOffsetX": 9, "backOffsetY": 9}, "op_id": "cm-sheet-0000"})).await;
        assert!(!err && again.contains("already had that sheet"), "{again}");
        let (_, one) = call(&app, &a_key, "get_print_profiles", json!({"profile": "secret epson"})).await;
        assert!(one.contains("4 sheets; the 4 used average turn +0.35°, right 0.0 mm, down -0.9 mm") && one.contains("they don't agree"), "{one}");
        assert!(one.contains("4. 2026-12-14") && one.contains("Note: From Card Maker"), "{one}");
        assert!(one.contains("Turn the backs 0.2°"), "the alignment stays until asked: {one}");

        // Set to the average, then given numbers; both at once, or out of range, refused.
        let mut with_paper = sheet("2026-12-15", 0.35, 0.0, -0.9);
        with_paper["paper"] = json!("Koala DS Matte 250g");
        let (err, said) = call(&app, &a_key, "record_print_calibration", json!({"sheet": with_paper, "use_average": true, "op_id": "cm-sheet-0005"})).await;
        assert!(!err && said.contains("from turn 0.2°, right 0 mm, down 0 mm to turn +0.35°, right 0.00 mm, down -0.90 mm"), "{said}");
        let (_, full_prof) = call(&app, &a_key, "get_print_profiles", json!({"profile": "secret epson"})).await;
        assert!(full_prof.contains("paper \"Koala DS Matte 250g\""), "{full_prof}");
        // Mixing different named paper stocks in unskipped sheets is refused by use_average, while skipping it succeeds.
        let mut plain_paper = sheet("2026-12-15", 0.25, 0.0, -1.2);
        plain_paper["paper"] = json!("Plain paper");
        let (err, mixed_msg) = call(&app, &a_key, "record_print_calibration", json!({"sheet": plain_paper, "use_average": true, "op_id": "cm-sheet-mixed"})).await;
        assert!(err && mixed_msg.contains("mixes different paper stocks"), "{mixed_msg}");
        plain_paper["skip"] = json!(true);
        let (err, skipped_ok) = call(&app, &a_key, "record_print_calibration", json!({"sheet": plain_paper, "use_average": true, "op_id": "cm-sheet-skip"})).await;
        assert!(!err && skipped_ok.contains("added the sheet"), "{skipped_ok}");
        let (err, _) = call(&app, &a_key, "record_print_calibration", json!({"sheet": sheets[0], "use_average": true, "set_back": {"backRotate": 0, "backOffsetX": 0, "backOffsetY": 0}})).await;
        assert!(err);
        let (err, _) = call(&app, &a_key, "record_print_calibration", json!({"sheet": sheets[0], "set_back": {"backRotate": 9, "backOffsetX": 0, "backOffsetY": 0}})).await;
        assert!(err);
        let (_, settings): (String, String) = sqlx::query_as("SELECT calibration_log, settings FROM print_profiles WHERE id = 'profile-secret-1'").fetch_one(&pool).await.unwrap();
        let settings: Value = serde_json::from_str(&settings).unwrap();
        assert_eq!((settings["backRotate"].as_f64(), settings["backOffsetX"].as_f64(), settings["backOffsetY"].as_f64(), settings["flip"].as_str()), (Some(0.35), Some(0.0), Some(-0.9), Some("hand")));

        // Someone else sees none of it and can't add to it.
        let (_, theirs) = call(&app, &b_key, "get_print_profiles", json!({})).await;
        assert!(!theirs.contains("SECRET"), "{theirs}");
        let (err, _) = call(&app, &b_key, "record_print_calibration", json!({"profile": "profile-secret-1", "sheet": sheets[0]})).await;
        assert!(err);
        let (err, _) = call(&app, &b_key, "get_print_profiles", json!({"profile": "profile-secret-1"})).await;
        assert!(err);
    }

    #[tokio::test]
    async fn records_cut_test_sheets_by_mat_and_sets_the_cut_offset() {
        let (app, pool) = app().await;
        let (a, a_session) = power_user(&pool, "cutter@example.com").await;
        let (_, b_session) = power_user(&pool, "cutter-other@example.com").await;
        let a_key = super::super::tests::key(&app, &a_session, Some("mcp")).await;
        let b_key = super::super::tests::key(&app, &b_session, Some("mcp")).await;
        let profile = crate::print::profiles::Profile::from_json(&json!({"name": "Thin glossy", "default": true, "settings": {"page": "letter", "registration": "scm", "cutMat": "electrostatic", "cutShiftX": 0, "cutShiftY": -0.6}})).unwrap();
        crate::print::profiles::put(&pool, &a, "profile-cut-1", &profile).await.unwrap();
        let (_, list) = call(&app, &a_key, "get_print_profiles", json!({})).await;
        assert!(list.contains("Cut log: empty"), "{list}");

        // Readings alone: the mat and the offset cut with come from the profile, and the offset it
        // says is that plus the average side and top-and-bottom readings.
        let sheet = json!({"date": "2026-12-27", "readings": {"1-left": 0.1, "1-right": 0.3, "1-top": -0.1, "2-bottom": 0.1}, "gauges": {"A": 4.2, "B": 3.8}, "paper": "Plain paper"});
        let (err, said) = call(&app, &a_key, "record_cut_check", json!({"sheet": sheet, "op_id": "cut-sheet-0001"})).await;
        assert!(!err && said.contains("added the sheet of 2026-12-27 (Electrostatic mat, cut with right 0.00 mm, down -0.60 mm) to its cut log: it says Cut offset right +0.20 mm, down -0.60 mm"), "{said}");
        let (err, again) = call(&app, &a_key, "record_cut_check", json!({"sheet": sheet, "op_id": "cut-sheet-0001"})).await;
        assert!(!err && again.contains("already had that sheet"), "{again}");
        // A retry that asks for an offset doesn't set it either: it may have been corrected since.
        let (err, again) = call(&app, &a_key, "record_cut_check", json!({"sheet": sheet, "set_cut_shift": {"cutShiftX": 1, "cutShiftY": 1}, "op_id": "cut-sheet-0001"})).await;
        assert!(!err && again.contains("changed nothing; to set the Cut offset now"), "{again}");
        let (kept,): (String,) = sqlx::query_as("SELECT settings FROM print_profiles WHERE id = 'profile-cut-1'").fetch_one(&pool).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&kept).unwrap()["cutShiftX"].as_f64(), Some(0.0));
        // One cut on the other mat never counts for this one.
        let other_mat = json!({"date": "2026-12-27", "mat": "sticky", "cut_with": {"cutShiftX": 0, "cutShiftY": 0}, "readings": {"1-left": 2.0, "1-top": 2.0}});
        let (err, _) = call(&app, &a_key, "record_cut_check", json!({"sheet": other_mat, "op_id": "cut-sheet-0002"})).await;
        assert!(!err);
        let (err, said) = call(&app, &a_key, "record_cut_check", json!({"sheet": {"date": "2026-12-28", "readings": {"1-left": 0.0, "1-top": 0.0}, "turn": 0.1, "stretch_x": -0.2}, "use_average": true, "op_id": "cut-sheet-0003"})).await;
        // The two electrostatic sheets: +0.20 / -0.60 and 0.00 / -0.60, so +0.10 / -0.60.
        assert!(!err && said.contains("set its Cut offset from right 0 mm, down -0.6 mm to right +0.10 mm, down -0.60 mm"), "{said}");
        let (_, one) = call(&app, &a_key, "get_print_profiles", json!({"profile": "thin glossy"})).await;
        assert!(one.contains("Cut log: 3 sheets; on the standard mat, the 1 used average Cut offset right +2.00 mm") && one.contains("on the electrostatic mat, the 2 used"), "{one}");
        assert!(one.contains("paper gauges A 4.2, B 3.8") && one.contains("paper \"Plain paper\""), "{one}");

        // Refused: both ways of setting at once, an offset out of range, a sheet read on one axis only, bad names.
        let fine = json!({"date": "2026-12-28", "readings": {"1-left": 0.0, "1-top": 0.0}});
        let (err, _) = call(&app, &a_key, "record_cut_check", json!({"sheet": fine, "use_average": true, "set_cut_shift": {"cutShiftX": 0, "cutShiftY": 0}})).await;
        assert!(err);
        let (err, _) = call(&app, &a_key, "record_cut_check", json!({"sheet": fine, "set_cut_shift": {"cutShiftX": 4, "cutShiftY": 0}})).await;
        assert!(err);
        let (err, msg) = call(&app, &a_key, "record_cut_check", json!({"sheet": {"date": "2026-12-28", "readings": {"1-left": 0.2}}})).await;
        assert!(err && msg.contains("top or bottom"), "{msg}");
        let (err, _) = call(&app, &a_key, "record_cut_check", json!({"sheet": {"date": "2026-12-28", "readings": {"left-1": 0.2, "1-top": 0.0}}})).await;
        assert!(err);
        let (err, _) = call(&app, &a_key, "record_cut_check", json!({"sheet": {"date": "2026-12-28", "readings": {"1-left": 0.2, "1-top": 0.0}, "gauges": {"1": 4.0}}})).await;
        assert!(err);

        // Nor can a sheet be read past the end of its scales, or cut with more than the setting allows.
        for bad in [
            json!({"date": "2026-12-28", "readings": {"1-left": 20.0, "1-top": 0.0}}),
            json!({"date": "2026-12-28", "readings": {}}),
            json!({"date": "2026-12-28", "readings": {"1-left": 0.0, "1-top": 0.0}, "cut_with": {"cutShiftX": 9, "cutShiftY": 0}}),
        ] {
            let (err, said) = call(&app, &a_key, "record_cut_check", json!({"sheet": bad, "use_average": true})).await;
            assert!(err, "{said}");
        }

        // Someone else sees none of it and can't add to it.
        let (err, _) = call(&app, &b_key, "record_cut_check", json!({"profile": "profile-cut-1", "sheet": fine})).await;
        assert!(err);
        let (settings,): (String,) = sqlx::query_as("SELECT settings FROM print_profiles WHERE id = 'profile-cut-1'").fetch_one(&pool).await.unwrap();
        let settings: Value = serde_json::from_str(&settings).unwrap();
        assert_eq!((settings["cutShiftX"].as_f64(), settings["cutShiftY"].as_f64()), (Some(0.1), Some(-0.6)));
    }

    #[tokio::test]
    async fn works_out_a_cut_sheet_from_its_cards_and_wont_average_two_places_in_the_feeder() {
        let (app, pool) = app().await;
        let (a, session) = power_user(&pool, "cut-backs@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        // Eight cards on landscape A4, 64.25 by 89.25 mm apart, turned same end first.
        let settings = json!({"page": "a4", "landscape": true, "flip": "hand-same", "bleed": 0.625, "columns": 4, "rows": 2, "backRotate": 0.3, "backOffsetX": 0.1, "backOffsetY": -1.9});
        let profile = crate::print::profiles::Profile::from_json(&json!({"name": "Blue core", "default": true, "settings": settings})).unwrap();
        crate::print::profiles::put(&pool, &a, "profile-cut-backs", &profile).await.unwrap();
        // A page that landed turned 0.4° and moved: each card's cut, from what is printed on its back.
        let turned = |down: f64, sign: f64| {
            let t = 0.4_f64.to_radians();
            let cards = (0..8).map(|i| {
                let (x, y) = (((i % 4) as f64 - 1.5) * 64.25, ((i / 4) as f64 - 0.5) * 89.25);
                ((i + 1).to_string(), json!({"right": sign * (0.2 - t * y), "down": sign * (down + t * x)}))
            });
            Value::Object(cards.collect())
        };
        let base = json!({"backRotate": 0, "backOffsetX": 0, "backOffsetY": -1.0});
        let fed = json!({"flip": "hand-same", "landscape": true});
        let sheet = |cards: Value, more: Value| {
            let mut s = json!({"date": "2027-01-01", "printed_with": base, "fed": fed, "cut_backs": cards});
            for (k, v) in more.as_object().unwrap() {
                s[k] = v.clone();
            }
            s
        };
        let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": sheet(turned(0.8, 1.0), json!({})), "op_id": "cut-backs-0001"})).await;
        assert!(!err && said.contains("its cut cards say turn +0.40°, right +0.19 mm, down -0.20 mm, missing that by 0.00 mm on average"), "{said}");
        // Read with the pictures upright when the page prints them upside down: the same page.
        let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": sheet(turned(0.8, -1.0), json!({"upside_down": true})), "op_id": "cut-backs-0002"})).await;
        assert!(!err && said.contains("say turn +0.40°, right +0.19 mm, down -0.20 mm"), "{said}");
        // The cutter's own miss comes off. Same end first on a landscape page, the front's up is the back's down.
        let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": sheet(turned(0.8, 1.0), json!({"cut_fronts": {"right": 0.1, "down": -0.3}})), "op_id": "cut-backs-0003"})).await;
        assert!(!err && said.contains("say turn +0.40°, right +0.09 mm, down -0.50 mm"), "{said}");

        // A sheet 1.75 mm away sat somewhere else in the feeder: its average is refused, and nothing is added.
        let far = sheet(turned(-0.95, 1.0), json!({}));
        let (err, refused) = call(&app, &key, "record_print_calibration", json!({"sheet": far, "use_average": true, "op_id": "cut-backs-0004"})).await;
        assert!(err && refused.contains("too far to average") && refused.contains("Added nothing"), "{refused}");
        let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": far, "op_id": "cut-backs-0004"})).await;
        assert!(!err && said.contains("Calibration log: 4 sheets") && said.contains("too far apart to average"), "{said}");

        // Without `fed` it was worked out, and is logged, as the profile feeds; a misread card is named.
        let mut odd = turned(0.8, 1.0);
        odd["4"]["down"] = json!(-0.8);
        let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": {"date": "2027-01-02", "printed_with": base, "cut_backs": odd}, "op_id": "cut-backs-0005"})).await;
        assert!(!err && said.contains("(card 4)") && said.contains("read that card again") && said.contains("Calibration log: 5 sheets"), "{said}");
        let (_, log) = call(&app, &key, "get_print_profiles", json!({"profile": "Blue core"})).await;
        assert_eq!(log.matches("fed hand-same landscape").count(), 5, "{log}");
        let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": {"date": "2027-01-02", "printed_with": {"backRotate": 0, "backOffsetX": 0, "backOffsetY": -1, "corrected": false}, "cut_backs": turned(0.8, 1.0)}})).await;
        assert!(err && said.contains("count twice"), "{said}");
        let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": {"date": "2027-01-02", "printed_with": base, "fed": {"flip": "hand-same", "landscape": false}, "cut_backs": turned(0.8, 1.0)}})).await;
        assert!(err && said.contains("don't fit this page portrait"), "{said}");

        for (bad, why) in [
            (json!({"1": {"right": 0, "down": 0}}), "two cards well apart"),
            (json!({"1": {"right": 0, "down": 0}, "9": {"right": 0, "down": 0}}), "1 to 8"),
            (json!({"1": {"right": 0}, "8": {"right": 0, "down": 0}}), "cut_backs.1.down"),
            (json!({}), "two cards well apart"),
        ] {
            let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": sheet(bad, json!({}))})).await;
            assert!(err && said.contains(why), "{said}");
        }
        let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": sheet(turned(0.8, 1.0), json!({"spread": 0.1}))})).await;
        assert!(err && said.contains("not both"), "{said}");

        // The guide to all of it, by tool and as a resource.
        let (err, guide) = call(&app, &key, "get_print_profiles", json!({"guide": true})).await;
        assert!(!err && guide.contains("# Lining up backs and cuts"), "{guide}");
        let (_, r) = crate::testutil::send(&app, axum::http::Method::POST, "/mcp", Some(&key), Some(super::super::tests::rpc("resources/read", json!({"uri": "yama://guide/print-alignment"})))).await;
        assert_eq!(r["result"]["contents"][0]["text"], super::ALIGNMENT_GUIDE);
    }

    #[tokio::test]
    async fn averages_only_the_sheets_fed_the_way_the_profile_feeds() {
        let (app, pool) = app().await;
        let (a, session) = power_user(&pool, "feeds@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        let profile = crate::print::profiles::Profile::from_json(&json!({"name": "Epson", "default": true, "settings": {"page": "letter", "flip": "hand"}})).unwrap();
        crate::print::profiles::put(&pool, &a, "profile-feeds-1", &profile).await.unwrap();
        let fed = |flip: &str, landscape: bool, y: f64| {
            let mut s = sheet("2026-12-22", 0.1, 0.0, y);
            s["fed"] = json!({"flip": flip, "landscape": landscape});
            s
        };
        for s in [sheet("2026-12-14", 0.1, 0.0, -1.0), fed("hand", false, -2.0), fed("hand", true, 5.0)] {
            let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": s})).await;
            assert!(!err, "{said}");
        }
        // Other end first, portrait: the sheet that says so and the one from before sheets said.
        let (_, one) = call(&app, &key, "get_print_profiles", json!({"profile": "Epson"})).await;
        assert!(one.contains("3 sheets (1 fed another way, not used); the 2 used average turn +0.10°, right 0.0 mm, down -1.5 mm"), "{one}");
        assert!(one.contains("fed hand landscape"), "{one}");
        // Same end first: none of them counts, even the one that doesn't say.
        let (err, saved) = call(&app, &key, "save_print_profile", json!({"profile": "Epson", "flip": "hand-same"})).await;
        assert!(!err && saved.contains("fed same end first") && saved.contains("none fed the way this profile feeds"), "{saved}");
        let (err, refused) = call(&app, &key, "record_print_calibration", json!({"sheet": sheet("2026-12-22", 0.1, 0.0, 3.0), "use_average": true})).await;
        assert!(err && refused.contains("give sheet.fed"), "{refused}");
        let (err, said) = call(&app, &key, "record_print_calibration", json!({"sheet": fed("hand-same", false, 0.4), "use_average": true})).await;
        assert!(!err && said.contains("to turn +0.10°, right 0.00 mm, down +0.40 mm"), "{said}");
    }

    fn sheet(date: &str, r: f64, x: f64, y: f64) -> Value {
        json!({"date": date, "printed_with": {"backRotate": 0.35, "backOffsetX": 0, "backOffsetY": -0.9, "corrected": true}, "says": {"backRotate": r, "backOffsetX": x, "backOffsetY": y}, "spread": 0.05, "note": "From Card Maker's sheets."})
    }

    #[tokio::test]
    async fn reads_and_marks_print_projects_and_keeps_them_to_their_owner() {
        let (app, pool) = app().await;
        let (a, a_session) = power_user(&pool, "owner@example.com").await;
        let (_, b_session) = power_user(&pool, "other@example.com").await;
        let a_key = super::super::tests::key(&app, &a_session, Some("mcp")).await;
        let b_key = super::super::tests::key(&app, &b_session, Some("mcp")).await;
        let doc = json!({"cards": [
            {"id": "a", "name": "Sol Ring", "count": 2, "front": {"src": "mpc", "id": "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", "source": "MrTeferi", "dpi": 1200, "stamp": true}},
            {"id": "b", "name": "Delver of Secrets", "count": 1, "backName": "Insectile Aberration", "front": {"src": "scryfall", "id": "6ad8011d-3471-4369-9d68-b264cc027487", "set": "isd", "number": "51"}, "back": null}
        ], "settings": {"dpi": 1200, "coverStamp": "spot", "brightness": 20, "saturation": -15, "gamma": 1.2}});
        let (doc, copies) = crate::print::clean_doc(&doc).unwrap();
        crate::print::save(&pool, &a, "proj-secret-1", "SECRET blue", &doc, copies, crate::print::Base::New, None).await.unwrap();

        let (err, list) = call(&app, &a_key, "get_print_projects", json!({})).await;
        assert!(!err && list.contains("SECRET blue") && list.contains("in progress") && list.contains("not printed yet"), "{list}");
        let (err, one) = call(&app, &a_key, "get_print_projects", json!({"project": "secret blue"})).await;
        assert!(!err, "{one}");
        assert!(one.contains("1 best (1200 dpi)") && one.contains("1 low") && one.contains("has a holo stamp"), "{one}");
        assert!(one.contains("holo stamps emptied when printed, keeping the notch as a spot for a sticker"), "{one}");
        assert!(one.contains("Pictures print with brightness +20, saturation -15, gamma 1.2."), "{one}");
        assert!(one.contains("No picture yet: Insectile Aberration"), "{one}");
        assert!(one.contains("Low resolution (upscaled when printed): Delver of Secrets (300 dpi)"), "{one}");
        assert!(one.contains("a double-faced card's back face prints behind its front"), "{one}");
        assert!(one.contains("Card back: none (only card-specific backs print)."), "{one}");

        let split_doc = json!({"cards": [
            {"id": "b", "name": "Clearwater Pathway // Murkwater Pathway", "count": 1, "backName": "Murkwater Pathway", "front": null, "back": null}
        ], "settings": {"dpi": 1200, "dfcBacks": "beside"}});
        let (split_doc, split_copies) = crate::print::clean_doc(&split_doc).unwrap();
        crate::print::save(&pool, &a, "proj-split-1", "Split pathway", &split_doc, split_copies, crate::print::Base::New, None).await.unwrap();
        let (err, split_one) = call(&app, &a_key, "get_print_projects", json!({"project": "Split pathway"})).await;
        assert!(!err && split_one.contains("a double-faced card's back face prints beside its front"), "{split_one}");
        assert!(split_one.contains("Card back: none (fronts only)."), "{split_one}");

        let split_profile = crate::print::profiles::Profile::from_json(&json!({"name": "Split profile", "settings": {"page": "letter", "dfcBacks": "beside"}})).unwrap();
        crate::print::profiles::put(&pool, &a, "prof-split-1", &split_profile).await.unwrap();
        let behind_profile = crate::print::profiles::Profile::from_json(&json!({"name": "Behind profile", "settings": {"page": "letter", "dfcBacks": "behind"}})).unwrap();
        crate::print::profiles::put(&pool, &a, "prof-behind-1", &behind_profile).await.unwrap();
        let both_profile = crate::print::profiles::Profile::from_json(&json!({"name": "Sleeve + DFC", "settings": {"page": "letter", "dfcBacks": "both", "dfcOwnSheet": true}})).unwrap();
        crate::print::profiles::put(&pool, &a, "prof-both-1", &both_profile).await.unwrap();
        let legacy_profile = crate::print::profiles::Profile::from_json(&json!({"name": "Legacy profile", "settings": {"page": "letter"}})).unwrap();
        crate::print::profiles::put(&pool, &a, "prof-legacy-1", &legacy_profile).await.unwrap();
        let (err, prof_list) = call(&app, &a_key, "get_print_profiles", json!({})).await;
        assert!(!err && prof_list.contains("Double-faced cards: split into 2 cards (beside front)."), "{prof_list}");
        assert_eq!(prof_list.matches("Double-faced cards: two-sided only (behind front).").count(), 2, "{prof_list}");
        assert_eq!(prof_list.matches("Double-faced cards: front in deck + two-sided in clear sleeve (2 cards), on their own sheets.").count(), 1, "{prof_list}");

        let both_doc = json!({"cards": [
            {"id": "a", "name": "Sol Ring", "count": 2, "front": null},
            {"id": "b", "name": "Clearwater Pathway // Murkwater Pathway", "count": 1, "backName": "Murkwater Pathway", "front": null, "back": null}
        ], "settings": {"dpi": 1200, "dfcBacks": "both", "dfcOwnSheet": true}});
        let (both_doc, both_copies) = crate::print::clean_doc(&both_doc).unwrap();
        crate::print::save(&pool, &a, "proj-both-1", "Own sheet pathway", &both_doc, both_copies, crate::print::Base::New, None).await.unwrap();
        let (err, both_one) = call(&app, &a_key, "get_print_projects", json!({"project": "Own sheet pathway"})).await;
        assert!(!err && both_one.contains("each double-faced card prints twice (1 front copy for the sleeved deck + 1 two-sided copy for a clear sleeve); two-sided copies start on their own sheets"), "{both_one}");
        assert!(both_one.contains("2 sheets (1 regular-backed, 1 double-faced), 8 slots empty on the last"), "{both_one}");
        assert!(both_one.contains("Card back: none (only card-specific backs print)."), "{both_one}");

        let mut pair_doc = both_doc.clone();
        pair_doc["settings"]["dfcBacks"] = json!("pair");
        pair_doc["cards"][1]["reprints"] = json!(["0:two_sided"]);
        let (pair_doc, pair_copies) = crate::print::clean_doc(&pair_doc).unwrap();
        crate::print::save(&pool, &a, "proj-pair-1", "Deck box pathway", &pair_doc, pair_copies, crate::print::Base::New, None).await.unwrap();
        let (err, pair_one) = call(&app, &a_key, "get_print_projects", json!({"project": "Deck box pathway"})).await;
        assert!(!err && pair_one.contains("each double-faced card prints twice, both two-sided (1 for the deck + 1 for the deck box); double-faced cards start on their own sheets"), "{pair_one}");
        assert!(pair_one.contains("2 sheets (1 regular-backed, 1 double-faced), 7 slots empty on the last"), "{pair_one}");
        assert!(pair_one.contains("(deck box copy only)"), "{pair_one}");

        let (err, done) = call(&app, &a_key, "update_print_project", json!({"project": "proj-secret-1", "status": "done"})).await;
        assert!(!err && done.contains("marked it done"), "{done}");
        let (_, list) = call(&app, &a_key, "get_print_projects", json!({"status": "done"})).await;
        assert!(list.contains("SECRET blue") && list.contains(": done"), "{list}");

        // Another account sees none of it and can't mark it.
        let (_, theirs) = call(&app, &b_key, "get_print_projects", json!({})).await;
        assert!(!theirs.contains("SECRET"), "{theirs}");
        let (err, _) = call(&app, &b_key, "update_print_project", json!({"project": "proj-secret-1", "status": "in_progress"})).await;
        assert!(err);
        let (err, _) = call(&app, &b_key, "get_print_projects", json!({"project": "proj-secret-1"})).await;
        assert!(err);
    }

    #[tokio::test]
    async fn a_retried_make_makes_one_project_and_leaves_its_status_alone() {
        // Offline: no search goes to MPC Autofill from a test.
        let mut cfg = crate::testutil::config();
        cfg.offline = true;
        let st = crate::testutil::state_with(cfg, crate::db::test_pool().await).await;
        let pool = st.pool.clone();
        let app = crate::routes::app(st);
        let (a, session) = power_user(&pool, "maker@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        let ask = json!({"op_id": "make-once-0001", "name": "Retry me", "cards": [{"card": "Sol Ring", "qty": 2}, {"card": "sol ring"}]});
        let (err, made) = call(&app, &key, "make_print_project", ask.clone()).await;
        assert!(!err, "{made}");
        let (id, raw_doc): (String, String) = sqlx::query_as("SELECT id, doc FROM print_projects WHERE owner_id = ?").bind(&a).fetch_one(&pool).await.unwrap();
        let doc_val: Value = serde_json::from_str(&raw_doc).unwrap();
        assert_eq!(doc_val["settings"]["dfcBacks"], json!("pair"));
        assert_eq!(doc_val["settings"]["dfcOwnSheet"], json!(true));
        let (err, _) = call(&app, &key, "update_print_project", json!({"project": id, "status": "done"})).await;
        assert!(!err);
        // The same call again (a client retrying after a lost answer): nothing new, and still done.
        let (err, again) = call(&app, &key, "make_print_project", ask).await;
        assert!(!err && again.contains("already made"), "{again}");
        let rows: Vec<(String, String)> = sqlx::query_as("SELECT id, status FROM print_projects WHERE owner_id = ?").bind(&a).fetch_all(&pool).await.unwrap();
        assert_eq!(rows, vec![(id, "done".to_string())]);
    }

    #[tokio::test]
    async fn notes_cuts_tried_on_a_print_and_keeps_them_to_their_owner() {
        // Bryan, 8 Dec 2026: force 25, blade 4, speed 4 on a print not yet dry didn't cut through everywhere.
        let (app, pool) = app().await;
        let (a, a_session) = power_user(&pool, "cutter@example.com").await;
        let (_, b_session) = power_user(&pool, "other@example.com").await;
        let a_key = super::super::tests::key(&app, &a_session, Some("mcp")).await;
        let b_key = super::super::tests::key(&app, &b_session, Some("mcp")).await;
        let (doc, copies) = crate::print::clean_doc(&json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 8, "front": null}]})).unwrap();
        crate::print::save(&pool, &a, "proj-cut-0001", "Cut test", &doc, copies, crate::print::Base::New, None).await.unwrap();
        let cut = json!({"project": "Cut test", "op_id": "cut-try-0001", "cut": {"result": "partly", "blade": 4, "force": 25, "speed": 4, "note": "Not dry yet"}});
        // Nothing printed yet: nothing to note it on.
        let (err, said) = call(&app, &a_key, "update_print_project", cut.clone()).await;
        assert!(err && said.contains("hasn't been printed yet"), "{said}");
        for (id, at, mode) in [("print-old-0001", "2026-12-07T10:00:00Z", "duplex"), ("print-new-0001", "2026-12-08T10:00:00Z", "duplex"), ("print-test-001", "2026-12-08T11:00:00Z", "alignment")] {
            sqlx::query("INSERT INTO print_log (id, owner_id, project_id, project_name, mode, printed_at) VALUES (?, ?, 'proj-cut-0001', 'Cut test', ?, ?)")
                .bind(id)
                .bind(&a)
                .bind(mode)
                .bind(at)
                .execute(&pool)
                .await
                .unwrap();
        }
        // On the newest print, not the duplex test sheet; sent twice (a retry), noted once.
        let (err, said) = call(&app, &a_key, "update_print_project", cut.clone()).await;
        assert!(!err && said.contains("blade 4, force 25, speed 4, passes not noted; went through only in places"), "{said}");
        assert!(said.contains("print-new-0001"), "{said}");
        call(&app, &a_key, "update_print_project", cut.clone()).await;
        let (stored,): (String,) = sqlx::query_as("SELECT cuts FROM print_log WHERE id = 'print-new-0001'").fetch_one(&pool).await.unwrap();
        let cuts: Vec<Value> = serde_json::from_str(&stored).unwrap();
        assert_eq!(cuts.len(), 1, "{stored}");
        assert_eq!((cuts[0]["depth"].as_i64(), cuts[0]["passes"].as_i64(), cuts[0]["result"].as_str()), (Some(4), None, Some("partly")));
        // Sent again after another PDF was made: still that one cut, on the print it was noted on.
        sqlx::query("INSERT INTO print_log (id, owner_id, project_id, project_name, mode, printed_at) VALUES ('print-later-01', ?, 'proj-cut-0001', 'Cut test', 'duplex', '2026-12-09T10:00:00Z')")
            .bind(&a)
            .execute(&pool)
            .await
            .unwrap();
        let (err, said) = call(&app, &a_key, "update_print_project", cut).await;
        assert!(!err && said.contains("print-new-0001"), "{said}");
        let (later,): (String,) = sqlx::query_as("SELECT cuts FROM print_log WHERE id = 'print-later-01'").fetch_one(&pool).await.unwrap();
        assert_eq!(later, "[]");
        // A second try on the older print, named, with the verdict and a note on it.
        let (err, said) = call(
            &app,
            &a_key,
            "update_print_project",
            json!({"project": "proj-cut-0001", "print": "print-old-0001", "cut": {"result": "through", "speed": 3, "passes": 2}, "print_outcome": "good", "print_note": "Dried overnight"}),
        )
        .await;
        assert!(!err && said.contains("came out well"), "{said}");
        let (note, outcome): (String, Option<String>) = sqlx::query_as("SELECT note, outcome FROM print_log WHERE id = 'print-old-0001'").fetch_one(&pool).await.unwrap();
        assert_eq!((note.as_str(), outcome.as_deref()), ("Dried overnight", Some("good")));
        // The project's read shows the tries.
        let (_, read) = call(&app, &a_key, "get_print_projects", json!({"project": "proj-cut-0001"})).await;
        assert!(read.contains("cut tried") && read.contains("speed 3, passes 2; went through"), "{read}");
        // Out of range, or another account's: nothing written.
        let (err, _) = call(&app, &a_key, "update_print_project", json!({"project": "proj-cut-0001", "cut": {"result": "partly", "force": 55}})).await;
        assert!(err);
        let (err, _) = call(&app, &a_key, "update_print_project", json!({"project": "proj-cut-0001", "print": "nope-00000", "print_note": "x"})).await;
        assert!(err);
        let (err, _) = call(&app, &b_key, "update_print_project", json!({"project": "proj-cut-0001", "cut": {"result": "through"}})).await;
        assert!(err);
        let (stored,): (String,) = sqlx::query_as("SELECT cuts FROM print_log WHERE id = 'print-new-0001'").fetch_one(&pool).await.unwrap();
        assert_eq!(serde_json::from_str::<Vec<Value>>(&stored).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn saves_and_lists_custom_cards_isolated_by_owner() {
        let (app, pool) = app().await;
        let (_, a_session) = power_user(&pool, "custom-a@example.com").await;
        let (_, b_session) = power_user(&pool, "custom-b@example.com").await;
        let a_key = super::super::tests::key(&app, &a_session, Some("mcp")).await;
        let b_key = super::super::tests::key(&app, &b_session, Some("mcp")).await;
        let (err, saved) = call(
            &app,
            &a_key,
            "save_custom_card",
            json!({
                "op_id": "berserk-sword-01",
                "name": "Dragonslayer",
                "real_name": "Buster Sword",
                "mana_cost": "{3}",
                "type_line": "Artifact — Equipment",
                "rules_text": "Equipped creature gets +3/+2.\nEquip {2}",
                "flavor_text": "A heap of raw iron.",
                "frame": "borderless",
                "group": "Berserk"
            }),
        )
        .await;
        assert!(!err && saved.contains("Dragonslayer") && saved.contains("reskin of Buster Sword"), "{saved}");
        let (err, listed) = call(&app, &a_key, "list_custom_cards", json!({"group": "Berserk"})).await;
        assert!(!err && listed.contains("Dragonslayer") && listed.contains("reskin of Buster Sword"), "{listed}");
        let (err, other) = call(&app, &b_key, "list_custom_cards", json!({})).await;
        assert!(!err && !other.contains("Dragonslayer"), "{other}");

        // Retrying an op_id after a subsequent edit must NOT overwrite the newer edit.
        let (card_id,): (String,) = sqlx::query_as("SELECT id FROM custom_cards LIMIT 1").fetch_one(&pool).await.unwrap();
        let (err, edited) = call(&app, &a_key, "save_custom_card", json!({"id": card_id, "flavor_text": "Edited later in studio."})).await;
        assert!(!err && edited.contains("version 2"), "{edited}");
        let (err, retry) = call(
            &app,
            &a_key,
            "save_custom_card",
            json!({
                "op_id": "berserk-sword-01",
                "name": "Dragonslayer",
                "real_name": "Buster Sword",
                "mana_cost": "{3}",
                "type_line": "Artifact — Equipment",
                "rules_text": "Equipped creature gets +3/+2.\nEquip {2}",
                "flavor_text": "A heap of raw iron.",
                "frame": "borderless",
                "group": "Berserk"
            }),
        )
        .await;
        assert!(!err && retry.contains("Already saved"), "{retry}");
        let (stored_spec, stored_ver): (String, i64) =
            sqlx::query_as("SELECT spec, version FROM custom_cards WHERE id = ?").bind(&card_id).fetch_one(&pool).await.unwrap();
        assert_eq!(stored_ver, 2);
        assert!(stored_spec.contains("Edited later in studio."), "{stored_spec}");
        // Reusing an op_id for different arguments is refused.
        let (err, reused) = call(&app, &a_key, "save_custom_card", json!({"op_id": "berserk-sword-01", "name": "Different Card"})).await;
        assert!(err && reused.contains("op_id"), "{reused}");

        // Cursor pagination walks through all saved custom cards.
        for i in 0..3 {
            let (err, msg) = call(&app, &a_key, "save_custom_card", json!({"name": format!("Card {i}"), "group": "Berserk"})).await;
            assert!(!err, "{msg}");
        }
        let (err, page1) = call(&app, &a_key, "list_custom_cards", json!({"group": "Berserk", "limit": 2})).await;
        assert!(!err && page1.contains("4 custom cards") && page1.contains("next_cursor: "), "{page1}");
        let cursor = page1.lines().find_map(|l| l.strip_prefix("next_cursor: ")).unwrap().trim().to_string();
        let (err, page2) = call(&app, &a_key, "list_custom_cards", json!({"group": "Berserk", "limit": 2, "cursor": cursor})).await;
        assert!(!err && !page2.contains("next_cursor:"), "{page2}");

        // Seeding a multi-faced card picks a single printable face (matching base_card name, or front face).
        const FABLE_ID: &str = "7e8e6e20-6f7f-4a4c-9b1f-111111111111";
        let faces = json!([
            {"name": "Fable of the Mirror-Breaker", "mana_cost": "{2}{R}", "type_line": "Enchantment — Saga", "oracle_text": "I — Create a Goblin Shaman token.", "colors": ["R"]},
            {"name": "Reflection of Kiki-Jiki", "mana_cost": "", "type_line": "Enchantment Creature — Goblin Shaman", "oracle_text": "{1}, {T}: Create a token copy.", "power": "2", "toughness": "2", "colors": ["R"]}
        ]);
        sqlx::query(
            "INSERT INTO cards (oracle_id, name, mana_cost, cmc, type_line, oracle_text, colors, color_identity, rarity, faces, updated_at)
             VALUES (?1, 'Fable of the Mirror-Breaker // Reflection of Kiki-Jiki', '{2}{R}', 3.0, 'Enchantment — Saga // Enchantment Creature — Goblin Shaman', 'I — Create a Goblin Shaman token.\n//\n{1}, {T}: Create a token copy.', 'R', 'R', 'rare', ?2, '2026-12-14')",
        )
        .bind(FABLE_ID)
        .bind(faces.to_string())
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Fable of the Mirror-Breaker', ?1), ('Reflection of Kiki-Jiki', ?1)")
            .bind(FABLE_ID)
            .execute(&pool)
            .await
            .unwrap();
        let (err, front_msg) = call(&app, &a_key, "save_custom_card", json!({"base_card": "Fable of the Mirror-Breaker", "name": "Band of the Hawk"})).await;
        assert!(!err && front_msg.contains("reskin of Fable of the Mirror-Breaker"), "{front_msg}");
        let (front_spec_str,): (String,) = sqlx::query_as("SELECT spec FROM custom_cards WHERE name = 'Band of the Hawk'").fetch_one(&pool).await.unwrap();
        let front_spec: Value = serde_json::from_str(&front_spec_str).unwrap();
        assert_eq!(front_spec["typeLine"], "Enchantment — Saga");
        assert_eq!(front_spec["rulesText"], "I — Create a Goblin Shaman token.");
        assert!(front_spec.get("power").is_none());

        let (err, back_msg) = call(&app, &a_key, "save_custom_card", json!({"base_card": "Reflection of Kiki-Jiki", "name": "Phantom Twin"})).await;
        assert!(!err && back_msg.contains("reskin of Reflection of Kiki-Jiki"), "{back_msg}");
        let (back_spec_str,): (String,) = sqlx::query_as("SELECT spec FROM custom_cards WHERE name = 'Phantom Twin'").fetch_one(&pool).await.unwrap();
        let back_spec: Value = serde_json::from_str(&back_spec_str).unwrap();
        assert_eq!(back_spec["typeLine"], "Enchantment Creature — Goblin Shaman");
        assert_eq!(back_spec["rulesText"], "{1}, {T}: Create a token copy.");
        assert_eq!((back_spec["power"].as_str(), back_spec["toughness"].as_str()), (Some("2"), Some("2")));
    }

    const ORACLE_SOL: &str = "00000000-0000-4000-8000-00000000501a";
    const PRINT_SOL: &str = "11111111-1111-4111-8111-111111111111";

    async fn seed_sol(pool: &sqlx::SqlitePool) {
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, default_printing, cmc, colors, updated_at) VALUES (?, 'Sol Ring', 'Artifact', ?, 1, '', 'now')").bind(ORACLE_SOL).bind(PRINT_SOL).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Sol Ring', ?)").bind(ORACLE_SOL).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, updated_at) VALUES (?, ?, 'Sol Ring', 'c21', 'Commander 2021', '263', 'en', '2021-04-23', 'now')")
            .bind(PRINT_SOL)
            .bind(ORACLE_SOL)
            .execute(pool)
            .await
            .unwrap();
    }

    fn sol_line(id: &str, count: i64) -> Value {
        json!({"id": id, "name": "Sol Ring", "count": count, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", "dpi": 1200}})
    }

    #[tokio::test]
    async fn stages_a_finished_batch_then_applies_it_once_with_credits_for_copies_already_in() {
        let (app, pool) = app().await;
        seed_sol(&pool).await;
        let (a, a_session) = power_user(&pool, "batcher@example.com").await;
        let (_, b_session) = power_user(&pool, "other@example.com").await;
        let key = super::super::tests::key(&app, &a_session, Some("mcp")).await;
        let other = super::super::tests::key(&app, &b_session, Some("mcp")).await;
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('box-1', ?, 'box', 'Proxy Box', 'now')").bind(&a).execute(&pool).await.unwrap();
        let doc = json!({"cards": [sol_line("a", 3), {"id": "b", "name": "My Own Card", "count": 1, "front": {"src": "upload", "key": "b".repeat(64)}}]});
        let (doc, copies) = crate::print::clean_doc(&doc).unwrap();
        crate::print::save(&pool, &a, "proj-batch-01", "Blue proxies", &doc, copies, crate::print::Base::New, None).await.unwrap();
        let held = || async { sqlx::query_as::<_, (Option<String>, i64, bool)>("SELECT container_id, qty, proxy FROM collection_items WHERE owner_id = ?").bind(&a).fetch_all(&pool).await.unwrap() };
        let staged = || async { sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM assistant_changes").fetch_one(&pool).await.unwrap() };

        // Shown, not staged, and refused while it isn't done.
        let (err, said) = call(&app, &key, "record_print_batch", json!({"project": "blue", "sets": 2, "container": "proxy box", "dry_run": true})).await;
        assert!(!err && said.contains("Would: Add 6 proxies") && said.contains("isn't marked done") && said.contains("6 Sol Ring (C21 #263, Yama's reference printing"), "{said}");
        assert!(said.contains("Not recorded, as Yama knows no card for them: 2 My Own Card"), "{said}");
        let (err, said) = call(&app, &key, "record_print_batch", json!({"project": "blue", "sets": 2})).await;
        assert!(err && said.contains("isn't marked done"), "{said}");
        assert_eq!(staged().await, 0);

        call(&app, &key, "update_print_project", json!({"project": "blue", "status": "done"})).await;
        let (err, said) = call(&app, &key, "record_print_batch", json!({"project": "blue", "sets": 2, "container": "proxy box", "version": 9})).await;
        assert!(err && said.contains("version 1, not 9"), "{said}");
        let (err, said) = call(&app, &key, "record_print_batch", json!({"project": "blue", "sets": 2, "container": "proxy box", "version": 1, "op_id": "batch-blue-0001"})).await;
        assert!(!err && said.contains("Add 6 proxies from print project \"Blue proxies\" (2 sets) to Proxy Box"), "{said}");
        assert!(held().await.is_empty(), "staged only");
        let change = super::super::tests::change_id(&said);
        // The same batch staged twice before either is applied: the second can't add it again.
        let (err, twin) = call(&app, &key, "record_print_batch", json!({"project": "blue", "sets": 2, "container": "proxy box", "op_id": "batch-blue-0002"})).await;
        assert!(!err, "{twin}");
        let twin = super::super::tests::change_id(&twin);
        let (err, said) = call(&app, &key, "apply_change", json!({"id": change})).await;
        assert!(!err && said.contains("6 proxies in Proxy Box") && said.contains("receipt pb-"), "{said}");
        let (err, again) = call(&app, &key, "apply_change", json!({"id": change})).await;
        assert!(!again.contains("receipt pb-") || !err, "{again}");
        assert_eq!(held().await, vec![(Some("box-1".to_string()), 6, true)]);
        let (_, said) = call(&app, &key, "apply_change", json!({"id": twin})).await;
        assert!(said.contains("recorded meanwhile"), "{said}");
        assert_eq!(held().await, vec![(Some("box-1".to_string()), 6, true)]);
        // Recorded once already: another needs saying so.
        let (err, said) = call(&app, &key, "record_print_batch", json!({"project": "blue"})).await;
        assert!(err && said.contains("already has batches recorded"), "{said}");

        // Copies entered by hand: credited, checked against what is there, never more than the batch.
        let (err, said) = call(&app, &key, "record_print_batch", json!({"project": "blue", "another": true, "container": "proxy box", "already_recorded": [{"card": "Sol Ring", "qty": 4}]})).await;
        assert!(err && said.contains("adds 3 Sol Ring"), "{said}");
        let (err, said) = call(&app, &key, "record_print_batch", json!({"project": "blue", "another": true, "already_recorded": [{"card": "Sol Ring", "qty": 1}]})).await;
        assert!(err && said.contains("0 proxies of Sol Ring are in that place"), "{said}");
        let (err, said) = call(&app, &key, "record_print_batch", json!({"project": "blue", "another": true, "container": "proxy box", "already_recorded": [{"card": "Mox Pearl", "qty": 1}]})).await;
        assert!(err && said.contains("isn't a card this batch adds"), "{said}");
        let (err, said) = call(&app, &key, "record_print_batch", json!({"project": "blue", "another": true, "container": "proxy box", "already_recorded": [{"card": "sol ring", "qty": 3}]})).await;
        assert!(!err && said.contains("Add 0 proxies") && said.contains("3 already in, not added again"), "{said}");
        let (err, said) = call(&app, &key, "apply_change", json!({"id": super::super::tests::change_id(&said)})).await;
        assert!(!err, "{said}");
        assert_eq!(held().await, vec![(Some("box-1".to_string()), 6, true)], "a fully credited batch adds nothing");
        let (_, read) = call(&app, &key, "get_print_projects", json!({"project": "blue"})).await;
        assert_eq!(read.matches("(receipt pb-").count(), 2, "{read}");

        // Someone else can't see or stage it.
        let (err, _) = call(&app, &other, "record_print_batch", json!({"project": "proj-batch-01", "dry_run": true})).await;
        assert!(err);
    }

    #[tokio::test]
    async fn adds_cards_to_the_end_of_a_project_in_place_once() {
        let mut cfg = crate::testutil::config();
        cfg.offline = true;
        let st = crate::testutil::state_with(cfg, crate::db::test_pool().await).await;
        let pool = st.pool.clone();
        let app = crate::routes::app(st);
        seed_sol(&pool).await;
        let (a, session) = power_user(&pool, "filler@example.com").await;
        let (_, b_session) = power_user(&pool, "other@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        let other = super::super::tests::key(&app, &b_session, Some("mcp")).await;
        let back = json!({"src": "yama", "id": "proxy-back", "picked": true});
        let (doc, copies) = crate::print::clean_doc(&json!({"cards": [sol_line("first-line", 8)], "back": back, "settings": {"bleed": 0.5, "dfcBacks": "beside"}})).unwrap();
        crate::print::save(&pool, &a, "proj-fill-0001", "Fill me", &doc, copies, crate::print::Base::New, None).await.unwrap();
        let stored = || async { serde_json::from_str::<Value>(&sqlx::query_scalar::<_, String>("SELECT doc FROM print_projects WHERE id = 'proj-fill-0001'").fetch_one(&pool).await.unwrap()).unwrap() };

        let (_, read) = call(&app, &key, "get_print_projects", json!({"project": "fill me"})).await;
        assert!(read.contains("version 1") && read.contains("Sheet: 3 × 3 grid, 9 card slots a sheet") && read.contains("fill 8 slots") && read.contains("1 slots empty on the last"), "{read}");
        let add = |version: i64, op: &str, extra: Value| {
            let mut a = json!({"project": "proj-fill-0001", "version": version, "op_id": op, "cards": [{"card": "Sol Ring", "qty": 2}]});
            for (k, v) in extra.as_object().unwrap() {
                a[k] = v.clone();
            }
            a
        };
        let (err, said) = call(&app, &key, "add_to_print_project", add(3, "fill-0000001", json!({}))).await;
        assert!(err && said.contains("version 1, not 3"), "{said}");
        let (err, said) = call(&app, &key, "add_to_print_project", add(1, "fill-0000001", json!({}))).await;
        assert!(!err && said.contains("Added 2 cards in 1 lines") && said.contains("version 2"), "{said}");
        let doc = stored().await;
        assert_eq!(doc["cards"][0], crate::print::clean_doc(&json!({"cards": [sol_line("first-line", 8)]})).unwrap().0["cards"][0], "the first line as it was");
        assert_eq!((doc["back"]["id"].as_str(), doc["settings"]["bleed"].as_f64(), doc["cards"].as_array().map(Vec::len)), (Some("proxy-back"), Some(0.5), Some(2)));
        assert_eq!((doc["cards"][1]["count"].as_i64(), doc["cards"][1]["front"]["id"].as_str()), (Some(2), Some(PRINT_SOL)));
        // The same call again (its answer lost): nothing more.
        let (err, said) = call(&app, &key, "add_to_print_project", add(1, "fill-0000001", json!({}))).await;
        assert!(!err && said.contains("already added with this op_id"), "{said}");
        assert_eq!(stored().await["cards"].as_array().map(Vec::len), Some(2));
        // That op_id again with other cards: refused, not taken for a retry.
        let (err, said) = call(&app, &key, "add_to_print_project", json!({"project": "proj-fill-0001", "version": 2, "op_id": "fill-0000001", "cards": [{"card": "Sol Ring", "qty": 5}]})).await;
        assert!(err && said.contains("already added other cards"), "{said}");

        // Printed sheet 1 of 2 (fronts): cards only after the full printed sheets, and only when said.
        sqlx::query("INSERT INTO print_log (id, owner_id, project_id, project_name, mode, sheets, pages, printed_at) VALUES ('log-1', ?, 'proj-fill-0001', 'Fill me', 'fronts', 1, '1', 'now')").bind(&a).execute(&pool).await.unwrap();
        let (err, said) = call(&app, &key, "add_to_print_project", add(2, "fill-0000002", json!({}))).await;
        assert!(err && said.contains("print log goes up to sheet 1") && said.contains("first 1 sheets are full"), "{said}");
        let (err, _) = call(&app, &key, "add_to_print_project", add(2, "fill-0000002", json!({"printed_sheets": 0}))).await;
        assert!(err);
        let (err, said) = call(&app, &key, "add_to_print_project", add(2, "fill-0000002", json!({"printed_sheets": 2}))).await;
        assert!(err && said.contains("would land on a printed sheet"), "{said}");
        let (err, said) = call(&app, &key, "add_to_print_project", add(2, "fill-0000002", json!({"printed_sheets": 1}))).await;
        assert!(!err && said.contains("Added 2 cards"), "{said}");
        // Sorted by name, new cards would move printed ones.
        let mut doc = stored().await;
        doc["settings"]["sort"] = json!("name");
        let (doc, copies) = crate::print::clean_doc(&doc).unwrap();
        crate::print::save(&pool, &a, "proj-fill-0001", "Fill me", &doc, copies, crate::print::Base::Version(3), None).await.unwrap();
        let (err, said) = call(&app, &key, "add_to_print_project", add(4, "fill-0000003", json!({"printed_sheets": 1}))).await;
        assert!(err && said.contains("sorts its cards by name"), "{said}");
        // Own-sheet double-faced layout still allows safe appends when printed sheets fall within full regular sheets...
        let mut own_doc = stored().await;
        own_doc["settings"]["sort"] = json!("added");
        own_doc["settings"]["dfcOwnSheet"] = json!(true);
        let (own_doc, own_copies) = crate::print::clean_doc(&own_doc).unwrap();
        crate::print::save(&pool, &a, "proj-fill-0001", "Fill me", &own_doc, own_copies, crate::print::Base::Version(4), None).await.unwrap();
        let (err, said) = call(&app, &key, "add_to_print_project", add(5, "fill-0000003b", json!({"printed_sheets": 1}))).await;
        assert!(!err && said.contains("Added 2 cards"), "{said}");
        // ...and refuses appending when a sheet past the full regular sheets (e.g. partial or dedicated DFC sheet) was printed.
        let (err, said) = call(&app, &key, "add_to_print_project", add(6, "fill-0000003c", json!({"printed_sheets": 2}))).await;
        assert!(err && said.contains("full regular sheets") && said.contains("double-faced sheets"), "{said}");
        sqlx::query("INSERT INTO print_log (id, owner_id, project_id, project_name, mode, sheets, pages, printed_at) VALUES ('log-2', ?, 'proj-fill-0001', 'Fill me', 'fronts', 2, '1-2', 'now')").bind(&a).execute(&pool).await.unwrap();
        let (err, said) = call(&app, &key, "add_to_print_project", add(6, "fill-0000003d", json!({"printed_sheets": 2}))).await;
        assert!(err && said.contains("puts double-faced cards on their own sheets"), "{said}");

        // Done, or someone else's: nothing added.
        call(&app, &key, "update_print_project", json!({"project": "proj-fill-0001", "status": "done"})).await;
        let (err, said) = call(&app, &key, "add_to_print_project", add(6, "fill-0000004", json!({"printed_sheets": 1}))).await;
        assert!(err && said.contains("marked done"), "{said}");
        let (err, _) = call(&app, &other, "add_to_print_project", add(6, "fill-0000005", json!({}))).await;
        assert!(err);
        assert_eq!(stored().await["cards"].as_array().map(Vec::len), Some(4));
    }

    #[tokio::test]
    async fn saves_clones_and_updates_print_profiles_for_owner_only() {
        let (app, pool) = app().await;
        let (a, a_session) = power_user(&pool, "owner@example.com").await;
        let (_, b_session) = power_user(&pool, "other@example.com").await;
        let a_key = super::super::tests::key(&app, &a_session, Some("mcp")).await;
        let b_key = super::super::tests::key(&app, &b_session, Some("mcp")).await;

        // Seed a base profile with rich settings + a calibration sheet to confirm update preserves both.
        let base = crate::print::profiles::Profile::from_json(&json!({
            "name": "SECRET Base",
            "printer": "ET-8550",
            "paper": "Matte 250g",
            "notes": "Rear tray",
            "default": true,
            "settings": {"page": "letter", "landscape": true, "flip": "hand", "dpi": 1200, "bleed": 1.5, "registration": "scm", "cutMat": "sticky", "backOffsetX": 0.2, "backOffsetY": -0.3}
        }))
        .unwrap();
        crate::print::profiles::put(&pool, &a, "prof-base-01", &base).await.unwrap();
        let (err, _) = call(&app, &a_key, "record_print_calibration", json!({"profile": "prof-base-01", "sheet": sheet("2026-12-16", 0.0, 0.2, -0.3), "op_id": "base-cal-001"})).await;
        assert!(!err);

        // Clone into a new thin glossy profile with adjusted back alignment and electrostatic mat; retry with same op_id does not overwrite.
        let create_args = json!({
            "copy_from": "SECRET Base",
            "name": "ET-8550 · Thin glossy",
            "paper": "Thin glossy photo paper",
            "notes": "Line 1\nLine 2\u{0007}",
            "back": {"backOffsetX": 1.6, "backOffsetY": -0.7, "backRotate": 0.0},
            "cut_mat": "electrostatic",
            "op_id": "thin-glossy-001"
        });
        let (err, created) = call(&app, &a_key, "save_print_profile", create_args.clone()).await;
        assert!(!err && created.contains("Created print profile \"ET-8550 · Thin glossy\""), "{created}");
        assert!(created.contains("printer \"ET-8550\"") && created.contains("paper \"Thin glossy photo paper\""), "{created}");
        assert!(created.contains("Backs right 1.6 mm, Backs down -0.7 mm") && created.contains("Electrostatic 12×12 mat"), "{created}");

        // The op_id-derived id is 32 chars so default_settings() attaches profileId when set as default.
        let (new_id, new_notes): (String, String) = sqlx::query_as("SELECT id, notes FROM print_profiles WHERE owner_id = ? AND name = 'ET-8550 · Thin glossy'").bind(&a).fetch_one(&pool).await.unwrap();
        assert_eq!(new_id.len(), 32, "{new_id}");
        assert_eq!(new_notes, "Line 1\nLine 2");

        // Update the new profile: set default + cut_shift, and confirm untouched cloned settings survive.
        let (err, updated) = call(&app, &a_key, "save_print_profile", json!({"profile": "ET-8550 · Thin glossy", "default": true, "cut_shift": {"cutShiftX": 0.2, "cutShiftY": -0.1}})).await;
        assert!(!err && updated.contains("Updated print profile \"ET-8550 · Thin glossy\"") && updated.contains("(default)") && updated.contains("cut offset right +0.20 mm, down -0.10 mm"), "{updated}");
        let def = crate::print::profiles::default_settings(&pool, &a).await.unwrap().unwrap();
        assert_eq!(def["profileId"], json!(new_id));

        // Retry create with same op_id returns existing without clobbering later cut_shift/default edits;
        // reusing op_id with different args is refused with Conflict.
        let (err, replay) = call(&app, &a_key, "save_print_profile", create_args.clone()).await;
        assert!(!err && replay.contains("Already created print profile") && replay.contains("cut offset right +0.20 mm"), "{replay}");
        let (err, conflict) = call(&app, &a_key, "save_print_profile", json!({"name": "Different", "op_id": "thin-glossy-001"})).await;
        assert!(err && conflict.contains("already used"), "{conflict}");

        // Retrying create with copy_from + op_id still replays cleanly even after the clone source is renamed.
        let (err, renamed_base) = call(&app, &a_key, "save_print_profile", json!({"profile": "prof-base-01", "name": "SECRET Base Renamed"})).await;
        assert!(!err, "{renamed_base}");
        let (err, replay_after_rename) = call(&app, &a_key, "save_print_profile", create_args.clone()).await;
        let first_create = create_args;
        assert!(!err && replay_after_rename.contains("Already created print profile") && replay_after_rename.contains("cut offset right +0.20 mm"), "{replay_after_rename}");

        let (stored_settings,): (String,) = sqlx::query_as("SELECT settings FROM print_profiles WHERE id = ?").bind(&new_id).fetch_one(&pool).await.unwrap();
        let stored_settings: Value = serde_json::from_str(&stored_settings).unwrap();
        assert_eq!(stored_settings["landscape"], json!(true));
        assert_eq!(stored_settings["flip"], json!("hand"));
        assert_eq!(stored_settings["dpi"], json!(1200));
        assert_eq!(stored_settings["bleed"], json!(1.5));
        assert_eq!(stored_settings["cutMat"], json!("electrostatic"));
        assert_eq!(stored_settings["backOffsetX"], json!(1.6));
        assert_eq!(stored_settings["backOffsetY"], json!(-0.7));

        // Clear printer/paper/notes with "" and toggle cut_mat back to canonical "sticky" and default off.
        let (err, cleared) = call(&app, &a_key, "save_print_profile", json!({"profile": new_id, "printer": "", "paper": "", "notes": "", "cut_mat": "sticky", "default": false})).await;
        assert!(!err && !cleared.contains("(default)") && cleared.contains("Standard 12×12 mat"), "{cleared}");
        let (p_str, pa_str, n_str, s_str): (String, String, String, String) = sqlx::query_as("SELECT printer, paper, notes, settings FROM print_profiles WHERE id = ?").bind(&new_id).fetch_one(&pool).await.unwrap();
        assert_eq!((p_str.as_str(), pa_str.as_str(), n_str.as_str()), ("", "", ""));
        assert_eq!(serde_json::from_str::<Value>(&s_str).unwrap()["cutMat"], json!("sticky"));

        // A foil stock's colour, picked off the colour test sheet: said and stored, 0 puts it back.
        let (err, foil) = call(&app, &a_key, "save_print_profile", json!({"profile": new_id, "colour": {"brightness": 20, "saturation": 15, "gamma": 1.2}})).await;
        assert!(!err && foil.contains("Pictures print with brightness +20, saturation +15, gamma 1.2."), "{foil}");
        let (s_str,): (String,) = sqlx::query_as("SELECT settings FROM print_profiles WHERE id = ?").bind(&new_id).fetch_one(&pool).await.unwrap();
        let stored: Value = serde_json::from_str(&s_str).unwrap();
        assert_eq!((stored["brightness"].as_f64(), stored["saturation"].as_f64(), stored["gamma"].as_f64(), &stored["cutMat"]), (Some(20.0), Some(15.0), Some(1.2), &json!("sticky")));
        let (err, plain) = call(&app, &a_key, "save_print_profile", json!({"profile": new_id, "colour": {"brightness": 0, "saturation": 0, "gamma": 1}})).await;
        assert!(!err && !plain.contains("Pictures print with"), "{plain}");

        // Updating the base profile preserves its calibration log.
        let (err, base_up) = call(&app, &a_key, "save_print_profile", json!({"profile": "prof-base-01", "default": true, "notes": "Updated note"})).await;
        assert!(!err && base_up.contains("(default)") && base_up.contains("Calibration log: 1 sheet"), "{base_up}");

        // Fresh profile without copy_from initializes the new DFC default and reports explicit electrostatic mat / cut shift.
        let (err, fresh) = call(&app, &a_key, "save_print_profile", json!({"name": "Fresh ES", "cut_mat": "electrostatic", "flip": "hand", "landscape": true})).await;
        assert!(
            !err
                && fresh.contains("Electrostatic 12×12 mat")
                && fresh.contains("letter landscape, turned over by hand")
                && fresh.contains("Double-faced cards: two-sided for the deck and the deck box (2 cards), on their own sheets."),
            "{fresh}"
        );
        // How double-faced cards print, changed alone; the rest of the profile stays.
        let (err, single) = call(&app, &a_key, "save_print_profile", json!({"profile": "Fresh ES", "double_faced": "behind"})).await;
        assert!(!err && single.contains("two-sided only (behind front), on their own sheets") && single.contains("Electrostatic 12×12 mat"), "{single}");
        assert!(call(&app, &a_key, "save_print_profile", json!({"profile": "Fresh ES", "double_faced": "twice"})).await.0);

        // Duplicate exact names require disambiguation by id rather than silently picking one.
        let (err, dup) = call(&app, &a_key, "save_print_profile", json!({"name": "Fresh ES"})).await;
        assert!(!err, "{dup}");
        let (err, ambig) = call(&app, &a_key, "save_print_profile", json!({"profile": "Fresh ES", "notes": "Which one?"})).await;
        assert!(err && ambig.contains("Several print profiles match") && ambig.contains("(id "), "{ambig}");

        // Project detail reports layout, back alignment and cutter mat.
        let (doc, copies) = crate::print::clean_doc(&json!({
            "cards": [{"id": "c1", "name": "Sol Ring", "count": 1, "front": null}],
            "settings": {"landscape": true, "flip": "hand", "backRotate": 0.25, "backOffsetX": 1.6, "backOffsetY": -0.7, "registration": "scm", "cutMat": "electrostatic"}
        }))
        .unwrap();
        crate::print::save(&pool, &a, "proj-layout-01", "Layout check", &doc, copies, crate::print::Base::New, None).await.unwrap();
        let (err, proj_out) = call(&app, &a_key, "get_print_projects", json!({"project": "proj-layout-01"})).await;
        assert!(!err && proj_out.contains("Layout: landscape, turned over by hand (fed other end first); back alignment: turn 0.25°, right 1.6 mm, down -0.7 mm; cutter: Electrostatic 12×12 mat."), "{proj_out}");

        // Bad arguments rejected cleanly (including no-op update, blank name, unknown keys, non-canonical mat).
        for bad_args in [
            json!({}),
            json!({"profile": "prof-base-01"}),
            json!({"profile": "prof-base-01", "name": "   "}),
            json!({"profile": "prof-base-01", "copy_from": "prof-base-01"}),
            json!({"profile": "prof-base-01", "op_id": "bad-update-op"}),
            json!({"name": "Bad back", "back": {"backRotate": 9.0}}),
            json!({"name": "Bad back key", "back": {"extra": 1.0}}),
            json!({"name": "Bad mat", "cut_mat": "standard"}),
            json!({"name": "Bad shift", "cut_shift": {"cutShiftX": 9.0}}),
            json!({"name": "Bad shift key", "cut_shift": {"extra": 1.0}}),
            json!({"name": "Bad colour", "colour": {"brightness": 41}}),
            json!({"name": "Bad gamma", "colour": {"gamma": 0}}),
            json!({"name": "Bad colour key", "colour": {"hue": 10}}),
        ] {
            let (err, msg) = call(&app, &a_key, "save_print_profile", bad_args.clone()).await;
            assert!(err, "expected error for {bad_args}: {msg}");
        }

        // Deleted by name or id, on its own, and only that one.
        for (bad_args, why) in [
            (json!({"delete": true}), "which one"),
            (json!({"delete": true, "profile": new_id, "name": "Kept?"}), "alone"),
            (json!({"delete": true, "profile": "Fresh ES"}), "takes an id, not a name"),
            (json!({"delete": true, "profile": "ET-8550 · Thin glossy"}), "takes an id, not a name"),
        ] {
            let (err, msg) = call(&app, &a_key, "save_print_profile", bad_args.clone()).await;
            assert!(err && msg.contains(why), "{bad_args}: {msg}");
        }
        let (err, msg) = call(&app, &b_key, "save_print_profile", json!({"delete": true, "profile": new_id})).await;
        assert!(err, "{msg}");
        let ids = async || sqlx::query_scalar::<_, String>("SELECT id FROM print_profiles WHERE owner_id = ? ORDER BY id").bind(&a).fetch_all(&pool).await.unwrap();
        let before = ids().await;
        let (err, gone) = call(&app, &a_key, "save_print_profile", json!({"delete": true, "profile": new_id})).await;
        assert!(!err && gone.contains("Deleted print profile \"ET-8550 · Thin glossy\"") && !gone.contains("default"), "{gone}");
        let left: Vec<String> = before.into_iter().filter(|id| *id != new_id).collect();
        assert_eq!(ids().await, left);
        let (err, msg) = call(&app, &a_key, "save_print_profile", json!({"delete": true, "profile": new_id})).await;
        assert!(err, "{msg}");
        // Its create sent again says so, and makes nothing.
        let (err, replay) = call(&app, &a_key, "save_print_profile", first_create).await;
        assert!(!err && replay.contains("has been deleted since"), "{replay}");
        assert_eq!(ids().await, left);

        // A profile named as another's id: sent again, it never takes that one. What was only the
        // profile's goes with it, and the answer says so.
        let (err, said) = call(&app, &a_key, "save_print_profile", json!({"name": "Tray", "printer": "ET-8550", "back": {"backOffsetX": 0.3}})).await;
        assert!(!err, "{said}");
        let tray: String = sqlx::query_scalar("SELECT id FROM print_profiles WHERE owner_id = ? AND name = 'Tray'").bind(&a).fetch_one(&pool).await.unwrap();
        let (err, said) = call(&app, &a_key, "save_print_profile", json!({"name": tray, "printer": "ET-8550"})).await;
        assert!(!err, "{said}");
        let (err, said) = call(&app, &a_key, "record_print_calibration", json!({"profile": tray, "sheet": sheet("2026-12-29", 0.0, 0.3, 0.0)})).await;
        assert!(!err, "{said}");
        let (err, gone) = call(&app, &a_key, "save_print_profile", json!({"delete": true, "profile": tray})).await;
        assert!(!err && gone.contains("Deleted print profile \"Tray\"") && gone.contains("Deleted with it: its own back alignment, 1 sheet logged only on it."), "{gone}");
        let (err, msg) = call(&app, &a_key, "save_print_profile", json!({"delete": true, "profile": tray})).await;
        assert!(err, "{msg}");
        let named: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM print_profiles WHERE owner_id = ? AND name = ?").bind(&a).bind(&tray).fetch_one(&pool).await.unwrap();
        assert_eq!(named, 1, "the one named as that id stays");

        // Another account cannot update or clone A's profile.
        let (err, msg) = call(&app, &b_key, "save_print_profile", json!({"profile": "prof-base-01", "name": "Stolen"})).await;
        assert!(err && !msg.contains("SECRET"), "{msg}");
        let (err, msg) = call(&app, &b_key, "save_print_profile", json!({"copy_from": "prof-base-01", "name": "Cloned"})).await;
        assert!(err && !msg.contains("SECRET"), "{msg}");
    }

    #[tokio::test]
    async fn sheets_of_two_papers_merged_into_one_average_together() {
        let (app, pool) = app().await;
        let (_, session) = power_user(&pool, "merge-mcp@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        let ok = async |tool: &str, args: Value| {
            let (err, said) = call(&app, &key, tool, args).await;
            assert!(!err, "{tool}: {said}");
            said
        };
        for (paper, day) in [("Matte", "2026-12-16"), ("Matte 250", "2026-12-17")] {
            ok("save_print_profile", json!({"name": paper, "printer": "Photo printer", "paper": paper, "flip": "hand", "landscape": true})).await;
            let mut read = sheet(day, 0.0, 0.2, -0.3);
            read["paper"] = json!(paper);
            ok("record_print_calibration", json!({"profile": paper, "sheet": read})).await;
        }
        ok("save_print_gear", json!({"kind": "paper", "gear": "Matte 250", "merge_into": "Matte"})).await;
        ok("record_print_calibration", json!({"profile": "Matte", "sheet": sheet("2026-12-18", 0.0, 0.2, -0.3), "use_average": true})).await;
        let said = ok("get_print_profiles", json!({"profile": "Matte"})).await;
        assert!(said.contains("paper \"Matte\" (logged as \"Matte 250\")"), "{said}");
    }

    #[tokio::test]
    async fn a_copied_profile_brings_no_numbers_measured_elsewhere() {
        let (app, pool) = app().await;
        let (owner, session) = power_user(&pool, "clone-mcp@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        for kind in ["Old cutter", "New cutter"] {
            let (err, said) = call(&app, &key, "save_print_gear", json!({"kind": "cutter", "name": kind})).await;
            assert!(!err, "{said}");
        }
        let mut base = crate::print::profiles::Profile::from_json(&json!({
            "name": "Matte", "printer": "Photo printer", "paper": "Matte",
            "settings": {"registration": "scm", "cutMat": "sticky", "cutShiftX": 0.4, "cutShiftY": -0.6, "cutDepth": 5, "backOffsetX": 0.2, "backOffsetY": -0.3, "brightness": 12}
        }))
        .unwrap();
        let (cutter,): (String,) = sqlx::query_as("SELECT id FROM print_gear WHERE owner_id = ? AND name = 'Old cutter'").bind(&owner).fetch_one(&pool).await.unwrap();
        base.cutter_id = Some(cutter);
        crate::print::profiles::put(&pool, &owner, "prof-clone-1", &base).await.unwrap();

        // What else is asked for, and the copy's Cut offset down, blade depth, backs right and brightness.
        for (name, more, want) in [
            ("The same", json!({"paper": "Matte"}), (-0.6, 5.0, 0.2, 12.0)),
            ("Another cutter", json!({"paper": "Matte", "cutter": "New cutter"}), (0.0, 0.0, 0.2, 12.0)),
            ("Another mat", json!({"paper": "Matte", "cut_mat": "electrostatic"}), (0.0, 5.0, 0.2, 12.0)),
            ("Turned another way", json!({"paper": "Matte", "flip": "hand"}), (-0.6, 5.0, 0.0, 12.0)),
            ("Another paper", json!({"paper": "Glossy"}), (-0.6, 0.0, 0.0, 0.0)),
            ("Another printer", json!({"paper": "Matte", "printer": "Office printer"}), (-0.6, 5.0, 0.0, 0.0)),
            ("Measured there", json!({"paper": "Matte", "cutter": "New cutter", "cut_shift": {"cutShiftY": 0.1}}), (0.1, 0.0, 0.2, 12.0)),
            // One number of a group: the rest is as it is on the gear it goes to (just measured), or as copied.
            ("One of two there", json!({"paper": "Matte", "cutter": "New cutter", "cut_shift": {"cutShiftX": 0.3}}), (0.1, 0.0, 0.2, 12.0)),
            ("One of two here", json!({"paper": "Matte", "cut_shift": {"cutShiftX": 0.3}}), (-0.6, 5.0, 0.2, 12.0)),
        ] {
            let mut args = json!({"copy_from": "prof-clone-1", "name": name});
            args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            let (err, said) = call(&app, &key, "save_print_profile", args).await;
            assert!(!err, "{name}: {said}");
            let all = crate::print::profiles::list(&pool, &owner).await.unwrap();
            let s = &all.iter().find(|p| p["name"] == json!(name)).unwrap()["settings"];
            let n = |k: &str| s[k].as_f64().unwrap_or(0.0);
            assert_eq!((n("cutShiftY"), n("cutDepth"), n("backOffsetX"), n("brightness")), want, "{name}: {s}");
            // The one it was copied from, and its gear's numbers, stay as they were.
            let from = &all.iter().find(|p| p["id"] == json!("prof-clone-1")).unwrap()["settings"];
            assert_eq!((from["cutShiftY"].as_f64(), from["backOffsetX"].as_f64()), (Some(-0.6), Some(0.2)), "{name}");
        }
    }

    #[tokio::test]
    async fn a_copy_for_a_paper_of_another_size_is_laid_out_for_it_with_its_numbers() {
        let (app, pool) = app().await;
        let (owner, session) = power_user(&pool, "a4-mcp@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        for (tool, args) in [
            ("save_print_gear", json!({"kind": "cutter", "name": "Cameo"})),
            ("save_print_gear", json!({"kind": "paper", "name": "Black core", "page": "a4"})),
        ] {
            let (err, said) = call(&app, &key, tool, args).await;
            assert!(!err, "{said}");
        }
        let base = crate::print::profiles::Profile::from_json(&json!({
            "name": "Matte", "printer": "Photo printer", "paper": "Matte",
            "settings": {"page": "letter", "landscape": true, "columns": 4, "rows": 2, "bleed": 0.625, "gapX": 0, "gapY": 0, "registration": "scm", "scmMarks": 3,
                "flip": "hand-same", "cutMat": "electrostatic", "cutShiftX": -0.1, "cutShiftY": -0.2, "backOffsetY": 0.5}
        }))
        .unwrap();
        crate::print::profiles::put(&pool, &owner, "prof-letter-1", &base).await.unwrap();
        let (err, said) = call(&app, &key, "save_print_numbers", json!({"what": "backs", "printer": "Photo printer", "paper": "Black core", "flip": "hand-same", "landscape": true, "value": {"backOffsetY": 0.4}})).await;
        assert!(!err, "{said}");

        let (err, said) = call(&app, &key, "save_print_profile", json!({"copy_from": "Matte", "name": "Crown", "paper": "Black core"})).await;
        assert!(!err && said.contains("a4 landscape"), "{said}");
        let all = crate::print::profiles::list(&pool, &owner).await.unwrap();
        let s = &all.iter().find(|p| p["name"] == "Crown").unwrap()["settings"];
        assert_eq!((s["page"].as_str(), s["columns"].as_i64(), s["rows"].as_i64()), (Some("a4"), Some(4), Some(2)), "{s}");
        // The backs are that paper's, the cutter's offset the same as before.
        assert_eq!((s["backOffsetY"].as_f64(), s["cutShiftY"].as_f64()), (Some(0.4), Some(-0.2)), "{s}");

        // The same paper, once its size is known to be another whose sheet is the other way up: the
        // backs measured for the old turn don't come along as if measured for the new one.
        let (err, said) = call(&app, &key, "save_print_gear", json!({"kind": "paper", "gear": "Matte", "page": "tabloid"})).await;
        assert!(!err, "{said}");
        let (err, said) = call(&app, &key, "save_print_profile", json!({"copy_from": "Matte", "name": "Big", "paper": "Matte"})).await;
        assert!(!err, "{said}");
        let all = crate::print::profiles::list(&pool, &owner).await.unwrap();
        let s = &all.iter().find(|p| p["name"] == "Big").unwrap()["settings"];
        assert_eq!((s["page"].as_str(), s["landscape"].as_bool(), s["backOffsetY"].as_f64().unwrap_or(0.0)), (Some("tabloid"), Some(false), 0.0), "{s}");
        let from = &all.iter().find(|p| p["name"] == "Matte").unwrap()["settings"];
        assert_eq!(from["backOffsetY"].as_f64(), Some(0.5), "{from}");

        // A layout that can't be made for it is refused, and nothing is saved.
        let (err, said) = call(&app, &key, "save_print_profile", json!({"copy_from": "Matte", "name": "Tall", "paper": "Black core", "landscape": false})).await;
        assert!(err && said.contains("Add a paper"), "{said}");
        assert_eq!(crate::print::profiles::list(&pool, &owner).await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn a_project_changes_profile_and_a_logged_sheet_is_left_out_counted_or_removed() {
        let (app, pool) = app().await;
        let (owner, session) = power_user(&pool, "use-mcp@example.com").await;
        let (_, other_session) = power_user(&pool, "use-other@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        let other = super::super::tests::key(&app, &other_session, Some("mcp")).await;
        let ok = async |tool: &str, args: Value| {
            let (err, said) = call(&app, &key, tool, args).await;
            assert!(!err, "{tool}: {said}");
            said
        };
        for (id, name, page, down) in [("prof-letter-2", "Matte", "letter", 0.5), ("prof-a4-0002", "Crown", "a4", 0.4)] {
            let p = crate::print::profiles::Profile::from_json(&json!({"name": name, "printer": "Photo printer", "paper": name,
                "settings": {"page": page, "landscape": true, "flip": "hand-same", "backOffsetY": down, "sort": "name"}})).unwrap();
            crate::print::profiles::put(&pool, &owner, id, &p).await.unwrap();
        }
        let (doc, copies) = crate::print::clean_doc(&json!({"cards": [{"id": "line-1", "name": "Sol Ring", "qty": 1}], "settings": {"page": "letter", "sort": "added", "skip": [3], "profileId": "prof-letter-2"}})).unwrap();
        crate::print::save(&pool, &owner, "project-use1", "Reprints", &doc, copies, crate::print::Base::New, None).await.unwrap();

        let said = ok("update_print_project", json!({"project": "project-use1", "profile": "Crown"})).await;
        assert!(said.contains("now prints with profile \"Crown\""), "{said}");
        let p = crate::print::read(&pool, &owner, "project-use1").await.unwrap();
        let s = &p["doc"]["settings"];
        assert_eq!((&s["page"], &s["profileId"], &s["backOffsetY"], &s["liveBacks"]), (&json!("a4"), &json!("prof-a4-0002"), &json!(0.4), &json!(true)), "{s}");
        // Its own order and empty slots stay, and so do its cards.
        assert_eq!((&s["sort"], &s["skip"], &p["doc"]["cards"][0]["name"]), (&json!("added"), &json!([3]), &json!("Sol Ring")), "{s}");
        assert!(ok("update_print_project", json!({"project": "project-use1", "profile": "Crown"})).await.contains("already printed with"));
        assert_eq!(crate::print::read(&pool, &owner, "project-use1").await.unwrap()["version"], p["version"]);
        assert!(call(&app, &other, "update_print_project", json!({"project": "project-use1", "profile": "Crown"})).await.0);

        ok("record_print_calibration", json!({"profile": "Matte", "sheet": sheet("2026-12-29", 0.0, 0.2, -0.3)})).await;
        let log = async || crate::print::profiles::list(&pool, &owner).await.unwrap().iter().find(|p| p["name"] == "Matte").unwrap()["calibration_log"].as_array().cloned().unwrap_or_default();
        let id = log().await[0]["id"].clone();
        let change = |how: &str| json!({"profile": "Matte", "sheet": {"log": "backs", "id": id, "change": how}});
        ok("save_print_profile", change("leave_out")).await;
        assert_eq!(log().await[0]["skip"], json!(true));
        ok("save_print_profile", change("count")).await;
        assert_ne!(log().await[0]["skip"], json!(true));
        assert!(call(&app, &other, "save_print_profile", change("remove")).await.0);
        for bad in [json!({"profile": "Matte", "name": "New", "sheet": {"log": "backs", "id": id, "change": "remove"}}), json!({"profile": "Matte", "sheet": {"log": "cut", "id": id, "change": "remove"}})] {
            assert!(call(&app, &key, "save_print_profile", bad).await.0);
        }
        assert_eq!(log().await.len(), 1);
        ok("save_print_profile", change("remove")).await;
        assert!(log().await.is_empty());
    }

    #[tokio::test]
    async fn a_zero_said_for_a_new_profile_is_a_number_like_any_other() {
        let (app, pool) = app().await;
        let (owner, session) = power_user(&pool, "zero-mcp@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        let ok = async |tool: &str, args: Value| {
            let (err, said) = call(&app, &key, tool, args).await;
            assert!(!err, "{tool}: {said}");
            said
        };
        ok("save_print_gear", json!({"kind": "cutter", "name": "Cameo"})).await;
        ok("save_print_gear", json!({"kind": "cutter", "name": "Never tested"})).await;
        ok("save_print_profile", json!({"name": "Matte", "printer": "Photo printer", "paper": "Matte", "cutter": "Cameo", "cut_mat": "sticky"})).await;
        ok("save_print_numbers", json!({"what": "cut_offset", "cutter": "Cameo", "mat": "sticky", "value": {"cutShiftX": 0.4}})).await;
        ok("save_print_numbers", json!({"what": "backs", "printer": "Photo printer", "paper": "Matte", "flip": "long", "value": {"backOffsetX": 0.2}})).await;
        // On a cutter at 0.4 and 0: what is said, the copy's or a new one's Cut offset and how it has it, and its backs right.
        for (n, (more, want)) in [
            (json!({"cut_shift": {"cutShiftX": 0}}), (0.0, "ask", 0.2, "gear")),
            (json!({"cut_shift": {"cutShiftX": 0.1}}), (0.1, "ask", 0.2, "gear")),
            (json!({"back": {"backOffsetX": 0}}), (0.4, "gear", 0.0, "ask")),
            (json!({}), (0.4, "gear", 0.2, "gear")),
            (json!({"cut_shift": {"cutShiftY": 0}}), (0.4, "gear", 0.2, "gear")),
            // Where nothing is measured, a 0 said is measured.
            (json!({"cutter": "Never tested", "cut_shift": {"cutShiftX": 0}}), (0.0, "gear", 0.2, "gear")),
        ].into_iter().enumerate() {
            for (how, base) in [("copy", json!({"copy_from": "Matte", "paper": "Matte"})), ("new", json!({"printer": "Photo printer", "paper": "Matte", "cutter": "Cameo", "cut_mat": "sticky"}))] {
                let name = format!("{how} {n}");
                let mut args = json!({"name": name});
                for part in [&base, &more] {
                    args.as_object_mut().unwrap().extend(part.as_object().unwrap().clone());
                }
                if more.get("cutter").is_some() {
                    ok("save_print_numbers", json!({"what": "cut_offset", "cutter": "Never tested", "mat": "sticky", "clear": true})).await;
                }
                ok("save_print_profile", args).await;
                let all = crate::print::profiles::list(&pool, &owner).await.unwrap();
                let p = all.iter().find(|p| p["name"] == json!(name)).unwrap();
                let of = |k: &str| p["settings"][k].as_f64().unwrap_or(0.0);
                assert_eq!((of("cutShiftX"), p["numbers"]["cut_offset"].as_str().unwrap(), of("backOffsetX"), p["numbers"]["backs"].as_str().unwrap()), want, "{name}: {p}");
                assert_eq!(all.iter().find(|p| p["name"] == "Matte").unwrap()["settings"]["cutShiftX"], json!(0.4), "{name}");
                sqlx::query("DELETE FROM print_profiles WHERE owner_id = ? AND name = ?").bind(&owner).bind(&name).execute(&pool).await.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn a_sheet_sets_no_number_of_another_mat_turn_or_machine() {
        let (app, pool) = app().await;
        let (owner, session) = power_user(&pool, "other-mat-mcp@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        for (tool, args) in [
            ("save_print_gear", json!({"kind": "cutter", "name": "Cameo"})),
            ("save_print_gear", json!({"kind": "cutter", "name": "Old cutter"})),
            ("save_print_profile", json!({"name": "Matte", "printer": "Photo printer", "paper": "Matte", "cutter": "Cameo", "cut_mat": "electrostatic", "flip": "hand", "landscape": true})),
            ("save_print_profile", json!({"name": "Office", "printer": "Office printer", "paper": "Plain"})),
        ] {
            let (err, said) = call(&app, &key, tool, args).await;
            assert!(!err, "{said}");
        }
        let before = crate::print::gear::read(&pool, &owner).await.unwrap().to_json();
        let cut = |mat: &str| json!({"date": "2026-12-28", "mat": mat, "readings": {"1-left": 0.3, "1-top": 0.1}});
        let mut back = sheet("2026-12-28", 0.0, 0.2, -0.3);
        back["fed"] = json!({"flip": "long", "landscape": true});
        let set = json!({"backRotate": 0, "backOffsetX": 0.2, "backOffsetY": -0.3});
        for (tool, args, says) in [
            ("record_cut_check", json!({"profile": "Matte", "sheet": cut("sticky"), "set_cut_shift": {"cutShiftX": 0.3, "cutShiftY": 0.1}}), "cut on the other mat"),
            ("record_cut_check", json!({"profile": "Matte", "cutter": "Old cutter", "sheet": cut("electrostatic"), "use_average": true}), "its cutter is \"Cameo\" now"),
            ("record_print_calibration", json!({"profile": "Matte", "sheet": back, "set_back": set}), "turned another way"),
            ("record_print_calibration", json!({"profile": "Matte", "printer": "Office printer", "sheet": sheet("2026-12-28", 0.0, 0.2, -0.3), "set_back": set}), "its printer is \"Photo printer\" now"),
        ] {
            let (err, said) = call(&app, &key, tool, args).await;
            assert!(err && said.contains(says), "{said}");
        }
        assert_eq!(crate::print::gear::read(&pool, &owner).await.unwrap().to_json(), before, "nothing was saved");
        // Without a number to set, the sheet goes in the log under its own mat.
        let (err, said) = call(&app, &key, "record_cut_check", json!({"profile": "Matte", "cutter": "Cameo", "sheet": cut("sticky")})).await;
        assert!(!err, "{said}");
    }

    #[tokio::test]
    async fn mcp_reports_reprints_and_allows_append_after_reprint_only_log() {
        assert_eq!(super::last_sheet_printed(Some("reprint"), 2), 0);
        assert_eq!(super::last_sheet_printed(Some("reprint 1-2"), 2), 0);
        assert_eq!(super::last_sheet_printed(Some("1-5, 8"), 6), 8);

        let (app, pool) = app().await;
        let (owner, session) = power_user(&pool, "reprint-mcp@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        let (doc, copies) = crate::print::clean_doc(&json!({
            "cards": [
                {"id": "c1", "name": "Sol Ring", "count": 4, "reprints": ["0", "3"], "front": null},
                {"id": "c2", "name": "Clearwater Pathway // Murkwater Pathway", "backName": "Murkwater Pathway", "count": 2, "reprints": ["0:front", "1:two_sided"], "front": null, "back": null}
            ],
            "settings": {"dfcBacks": "both", "dfcOwnSheet": false}
        }))
        .unwrap();
        crate::print::save(&pool, &owner, "proj-reprint-01", "Reprint Test", &doc, copies, crate::print::Base::New, None).await.unwrap();
        crate::print::log::put(
            &pool,
            &owner,
            "log-reprint-01",
            &json!({"project_id": "proj-reprint-01", "mode": "fronts", "sheets": 1, "cards": 4, "pages": "reprint", "dpi": 1200}),
        )
        .await
        .unwrap();

        let (err, list_out) = call(&app, &key, "get_print_projects", json!({})).await;
        assert!(!err && list_out.contains("4 marked to reprint"), "{list_out}");

        let (err, detail_out) = call(&app, &key, "get_print_projects", json!({"project": "proj-reprint-01"})).await;
        assert!(!err, "{detail_out}");
        assert!(detail_out.contains("Marked for reprint: 4 cards in 2 lines (2 Sol Ring, Clearwater Pathway // Murkwater Pathway (1 deck front, 1 two-sided))."), "{detail_out}");
        assert!(detail_out.contains(", reprint, 1200 dpi"), "{detail_out}");

        // A partially-filled project with ONLY a reprint log is not deadlocked by the full-sheet watermark guard.
        let (err, append_out) = call(
            &app,
            &key,
            "add_to_print_project",
            json!({"project": "proj-reprint-01", "version": 1, "op_id": "reprint-append-001", "cards": [{"card": "Arcane Signet", "qty": 1}]}),
        )
        .await;
        assert!(!err && append_out.contains("Added 1 cards"), "{append_out}");
    }

    const MPC_SOL_THEMED: &str = "1ThemedSolRingDriveId00000000001";
    const MPC_DELVER_FRONT: &str = "1ThemedDelverFrontId000000000002";
    const MPC_DELVER_BACK: &str = "1ThemedDelverBackId0000000000003";
    const MPC_UNKNOWN: &str = "1UnknownDriveId00000000000000004";
    const MPC_NON_DRIVE: &str = "1NonDriveSourceId000000000000005";

    const ORACLE_DELVER: &str = "00000000-0000-4000-8000-00000000de1a";
    const PRINT_DELVER_ISD: &str = "22222222-2222-4222-8222-222222222222";
    const PRINT_SOL_ALT: &str = "33333333-3333-4333-8333-333333333333";
    const PRINT_SOL_NO_IMG: &str = "44444444-4444-4444-8444-444444444444";

    async fn seed_art_cards(pool: &sqlx::SqlitePool) {
        seed_sol(pool).await;
        sqlx::query("UPDATE printings SET image_normal = 'https://cards.scryfall.io/normal/front/1/1/sol-c21.jpg' WHERE scryfall_id = ?")
            .bind(PRINT_SOL)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, image_normal, released_at, updated_at)
             VALUES (?, ?, 'Sol Ring', 'ltc', 'Tales of Middle-earth Commander', '284', 'en', 'https://cards.scryfall.io/normal/front/3/3/sol-ltc.jpg', '2023-06-23', 'now')",
        )
        .bind(PRINT_SOL_ALT)
        .bind(ORACLE_SOL)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, image_normal, released_at, updated_at)
             VALUES (?, ?, 'Sol Ring', 'noimg', 'No Image Set', '1', 'en', NULL, '2023-06-23', 'now')",
        )
        .bind(PRINT_SOL_NO_IMG)
        .bind(ORACLE_SOL)
        .execute(pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO cards (oracle_id, name, type_line, default_printing, cmc, colors, back_image_normal, updated_at)
             VALUES (?, 'Delver of Secrets // Insectile Aberration', 'Creature — Human Wizard // Creature — Human Insect', ?, 1, 'U', 'https://cards.scryfall.io/normal/back/2/2/delver.jpg', 'now')",
        )
        .bind(ORACLE_DELVER)
        .bind(PRINT_DELVER_ISD)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Delver of Secrets // Insectile Aberration', ?), ('Delver of Secrets', ?)")
            .bind(ORACLE_DELVER)
            .bind(ORACLE_DELVER)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, image_normal, back_image_normal, released_at, updated_at)
             VALUES (?, ?, 'Delver of Secrets // Insectile Aberration', 'isd', 'Innistrad', '51', 'en', 'https://cards.scryfall.io/normal/front/2/2/delver.jpg', 'https://cards.scryfall.io/normal/back/2/2/delver.jpg', '2011-09-30', 'now')",
        )
        .bind(PRINT_DELVER_ISD)
        .bind(ORACLE_DELVER)
        .execute(pool)
        .await
        .unwrap();
    }

    fn plain_line(id: &str, name: &str, count: i64) -> Value {
        json!({"id": id, "name": name, "count": count, "front": null})
    }

    #[tokio::test]
    async fn removes_lines_and_changes_copies_once_leaving_the_rest() {
        let (app, pool) = app().await;
        let (a, session) = power_user(&pool, "trimmer@example.com").await;
        let (_, b_session) = power_user(&pool, "other@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        let other = super::super::tests::key(&app, &b_session, Some("mcp")).await;
        let back = json!({"src": "yama", "id": "proxy-back", "picked": true});
        let lines = json!([sol_line("sol", 4), plain_line("cs-1", "Counterspell", 1), plain_line("cs-2", "Counterspell", 1), plain_line("dd-1", "Deadly Dispute", 1), plain_line("arc", "Arcane Signet", 2)]);
        let (doc, copies) = crate::print::clean_doc(&json!({"cards": lines, "back": back, "settings": {"bleed": 0.5, "dfcBacks": "beside"}})).unwrap();
        crate::print::save(&pool, &a, "proj-trim-0001", "Trim me", &doc, copies, crate::print::Base::New, None).await.unwrap();
        let stored = || async { serde_json::from_str::<Value>(&sqlx::query_scalar::<_, String>("SELECT doc FROM print_projects WHERE id = 'proj-trim-0001'").fetch_one(&pool).await.unwrap()).unwrap() };
        let remove = |version: i64, op: &str, cards: Value| json!({"project": "proj-trim-0001", "version": version, "op_id": op, "cards": cards});

        // The read gives every line's id, so two lines of one card can be told apart.
        let (_, read) = call(&app, &key, "get_print_projects", json!({"project": "trim me"})).await;
        assert!(read.contains("1 Counterspell (line cs-1)") && read.contains("1 Counterspell (line cs-2)"), "{read}");
        // A name on two lines, a stale version, an unknown field, too many copies, a line named twice: refused, nothing changed.
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(1, "trim-0000001", json!([{"card": "Counterspell"}]))).await;
        assert!(err && said.contains("several lines match") && said.contains("cs-1") && said.contains("cs-2"), "{said}");
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(2, "trim-0000001", json!([{"card": "cs-1"}]))).await;
        assert!(err && said.contains("version 1, not 2"), "{said}");
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(1, "trim-0000001", json!([{"card": "cs-1", "qty": 1}]))).await;
        assert!(err && said.contains("unknown field"), "{said}");
        let (err, _) = call(&app, &key, "remove_from_print_project", remove(1, "trim-0000001", json!([{"card": "cs-1", "keep": 101}]))).await;
        assert!(err);
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(1, "trim-0000001", json!([{"card": "cs-1"}, {"card": "cs-1", "keep": 1}]))).await;
        assert!(err && said.contains("named twice"), "{said}");
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(1, "trim-0000001", json!([{"card": "Lightning Bolt"}]))).await;
        assert!(err && said.contains("isn't in this print project"), "{said}");
        assert_eq!(stored().await, doc);

        // Both Counterspells and Deadly Dispute out, Sol Ring down to 3, Arcane Signet up to 3.
        let cards = json!([{"card": "cs-1"}, {"card": "cs-2", "keep": 0}, {"card": "deadly dispute"}, {"card": "Sol Ring", "keep": 3}, {"card": "arc", "keep": 3}]);
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(1, "trim-0000001", cards.clone())).await;
        assert!(!err && said.contains("now version 2") && said.contains("took out 1 Counterspell") && said.contains("Sol Ring from 4 to 3") && said.contains("6 cards in 2 lines"), "{said}");
        let now = stored().await;
        assert_eq!(now["back"], doc["back"], "the card back as it was");
        assert_eq!(now["settings"], doc["settings"], "the settings as they were");
        assert_eq!(now["cards"].as_array().unwrap().iter().map(|c| (c["id"].as_str().unwrap(), c["count"].as_i64().unwrap())).collect::<Vec<_>>(), vec![("sol", 3), ("arc", 3)]);
        assert_eq!(now["cards"][0]["front"], doc["cards"][0]["front"], "the picture as it was");
        // The same call again (its answer lost): answered, nothing more changed.
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(1, "trim-0000001", cards)).await;
        assert!(!err && said.contains("already made with this op_id") && said.contains("version 2"), "{said}");
        assert_eq!(stored().await, now);
        // That op_id with other changes: refused, not taken for a retry.
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(2, "trim-0000001", json!([{"card": "sol"}]))).await;
        assert!(err && said.contains("already changed other cards"), "{said}");
        // A count it already has changes nothing.
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(2, "trim-0000002", json!([{"card": "sol", "keep": 3}]))).await;
        assert!(!err && said.contains("nothing was changed"), "{said}");
        // printed_sheets only for a project printed.
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(2, "trim-0000003", json!([{"card": "arc"}]))).await;
        assert!(!err, "{said}");
        let (err, said) = call(&app, &key, "remove_from_print_project", json!({"project": "proj-trim-0001", "version": 3, "op_id": "trim-0000004", "cards": [{"card": "sol", "keep": 1}], "printed_sheets": 1})).await;
        assert!(err && said.contains("hasn't been printed yet"), "{said}");

        // Someone else's, or done: nothing changed. Deleting the project takes its ops with it.
        let (err, _) = call(&app, &other, "remove_from_print_project", remove(3, "trim-0000005", json!([{"card": "sol"}]))).await;
        assert!(err);
        call(&app, &key, "update_print_project", json!({"project": "proj-trim-0001", "status": "done"})).await;
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(3, "trim-0000006", json!([{"card": "sol"}]))).await;
        assert!(err && said.contains("marked done"), "{said}");
        assert_eq!(stored().await["cards"].as_array().map(Vec::len), Some(1));
        let ops = || async { sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM print_project_ops WHERE project_id = 'proj-trim-0001'").fetch_one(&pool).await.unwrap() };
        assert_eq!(ops().await, 2);
        assert!(crate::print::delete(&pool, &a, "proj-trim-0001").await.unwrap());
        assert_eq!(ops().await, 0);
    }

    #[tokio::test]
    async fn a_printed_project_changes_only_after_its_printed_sheets() {
        let (app, pool) = app().await;
        let (a, session) = power_user(&pool, "printed@example.com").await;
        let key = super::super::tests::key(&app, &session, Some("mcp")).await;
        // Twelve lines of one copy on a 3 × 3 sheet: sheet 1 holds l0 to l8, sheet 2 l9 to l11.
        let lines: Vec<Value> = (0..12).map(|i| plain_line(&format!("l{i}"), &format!("Card {i}"), 1)).collect();
        let (doc, copies) = crate::print::clean_doc(&json!({"cards": lines, "settings": {"bleed": 0.5, "dfcBacks": "beside"}})).unwrap();
        crate::print::save(&pool, &a, "proj-print-0001", "Printed", &doc, copies, crate::print::Base::New, None).await.unwrap();
        sqlx::query("INSERT INTO print_log (id, owner_id, project_id, project_name, mode, sheets, pages, printed_at) VALUES ('log-p1', ?, 'proj-print-0001', 'Printed', 'fronts', 1, '1', 'now')").bind(&a).execute(&pool).await.unwrap();
        let remove = |version: i64, op: &str, cards: Value, extra: Value| {
            let mut a = json!({"project": "proj-print-0001", "version": version, "op_id": op, "cards": cards});
            for (k, v) in extra.as_object().unwrap() {
                a[k] = v.clone();
            }
            a
        };
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(1, "print-000001", json!([{"card": "l10"}]), json!({}))).await;
        assert!(err && said.contains("give printed_sheets") && said.contains("up to sheet 1"), "{said}");
        // A line on the printed sheet would move every card after it.
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(1, "print-000001", json!([{"card": "l2"}]), json!({"printed_sheets": 1}))).await;
        assert!(err && said.contains("would alter printed sheet 1 (slot 3 of 9)"), "{said}");
        // More copies of the last card on sheet 1 push sheet 2's first card along, which is fine...
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(1, "print-000001", json!([{"card": "l8", "keep": 2}]), json!({"printed_sheets": 1}))).await;
        assert!(!err, "{said}");
        // ...but not once sheet 2 is printed too.
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(2, "print-000002", json!([{"card": "l10"}]), json!({"printed_sheets": 2}))).await;
        assert!(err && said.contains("printed sheet 2"), "{said}");
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(2, "print-000002", json!([{"card": "l10"}, {"card": "l11"}]), json!({"printed_sheets": 1}))).await;
        assert!(!err && said.contains("now version 3"), "{said}");
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(3, "print-000003", json!([{"card": "l9"}]), json!({"printed_sheets": 0}))).await;
        assert!(err, "{said}");
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(3, "print-000003", json!([{"card": "l9"}]), json!({"printed_sheets": i64::MAX}))).await;
        assert!(err && said.contains("too large"), "{said}");
        // A log entry replaced while a change was checked (as many entries, another sheet printed): the save is refused.
        let doc_now = || async { serde_json::from_str::<Value>(&sqlx::query_scalar::<_, String>("SELECT doc FROM print_projects WHERE id = 'proj-print-0001'").fetch_one(&pool).await.unwrap()).unwrap() };
        let seen = crate::print::log_key(&crate::print::printed_rows(&pool, &a, "proj-print-0001").await.unwrap());
        sqlx::query("DELETE FROM print_log WHERE id = 'log-p1'").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO print_log (id, owner_id, project_id, project_name, mode, sheets, pages, printed_at) VALUES ('log-p2', ?, 'proj-print-0001', 'Printed', 'fronts', 2, '1-2', 'now')").bind(&a).execute(&pool).await.unwrap();
        let (doc3, copies3) = crate::print::clean_doc(&doc_now().await).unwrap();
        let op = crate::print::LinesOp { op_id: "print-race-01".into(), asked: "x".into(), summary: "x".into() };
        let raced = crate::print::save(&pool, &a, "proj-print-0001", "Printed", &doc3, copies3, crate::print::Base::Lines { version: 3, logs: seen, op }, None).await;
        assert!(matches!(raced, Err(crate::error::AppError::Conflict(_))), "{raced:?}");
        // Every slot left empty: nothing can be shown to stay where it was, so nothing changes.
        let mut skipped = doc_now().await;
        skipped["settings"]["skip"] = json!((0..9).collect::<Vec<i64>>());
        let (mut skipped, copies) = crate::print::clean_doc(&skipped).unwrap();
        assert_eq!(crate::print::sheet(&skipped["settings"]).slots, 0, "{}", skipped["settings"]);
        crate::print::save(&pool, &a, "proj-print-0001", "Printed", &skipped, copies, crate::print::Base::Version(3), None).await.unwrap();
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(4, "print-000003", json!([{"card": "l9"}]), json!({"printed_sheets": 2}))).await;
        assert!(err && said.contains("leaves no slot"), "{said}");
        skipped["settings"]["skip"] = json!([]);
        let (unskipped, copies) = crate::print::clean_doc(&skipped).unwrap();
        crate::print::save(&pool, &a, "proj-print-0001", "Printed", &unskipped, copies, crate::print::Base::Version(4), None).await.unwrap();
        // Sorted by name, a change would move printed cards.
        let mut sorted = serde_json::from_str::<Value>(&sqlx::query_scalar::<_, String>("SELECT doc FROM print_projects WHERE id = 'proj-print-0001'").fetch_one(&pool).await.unwrap()).unwrap();
        sorted["settings"]["sort"] = json!("name");
        let (sorted, copies) = crate::print::clean_doc(&sorted).unwrap();
        crate::print::save(&pool, &a, "proj-print-0001", "Printed", &sorted, copies, crate::print::Base::Version(5), None).await.unwrap();
        let (err, said) = call(&app, &key, "remove_from_print_project", remove(6, "print-000004", json!([{"card": "l9"}]), json!({"printed_sheets": 2}))).await;
        assert!(err && said.contains("sorts its cards by name"), "{said}");
    }

    #[test]
    fn lays_out_slots_as_the_page_does() {
        let line = |id: &str, count: i64, two_faced: bool| if two_faced { json!({"id": id, "count": count, "backName": "B"}) } else { json!({"id": id, "count": count}) };
        let cards = [line("a", 2, false), line("d", 1, true), line("b", 1, false)];
        let ids = |settings: Value| -> Vec<String> {
            super::placements(&crate::print::sheet(&settings), &cards)
                .into_iter()
                .map(|s| s.map_or("-".to_string(), |(id, copy, face, sleeve)| format!("{id}{copy}{}{}", &face[..1], if sleeve { "s" } else { "" })))
                .collect()
        };
        assert_eq!(ids(json!({"dfcBacks": "behind"})), ["a0f", "a1f", "d0f", "b0f"]);
        assert_eq!(ids(json!({"dfcBacks": "beside"})), ["a0f", "a1f", "d0f", "d0b", "b0f"]);
        assert_eq!(ids(json!({"dfcBacks": "both"})), ["a0f", "a1f", "d0fs", "d0f", "b0f"]);
        assert_eq!(ids(json!({"dfcBacks": "pair"})), ["a0f", "a1f", "d0fs", "d0f", "b0f"]);
        // Their own sheets: regular cards (and in "both" each double-faced card's sleeve copy), then a fresh sheet.
        let mut own = vec!["a0f", "a1f", "d0fs", "b0f"];
        own.extend(["-"; 5]);
        own.push("d0f");
        assert_eq!(ids(json!({"bleed": 0.5, "dfcBacks": "both", "dfcOwnSheet": true})), own);
        let mut own = vec!["a0f", "a1f", "b0f"];
        own.extend(["-"; 6]);
        own.extend(["d0f", "d0b"]);
        assert_eq!(ids(json!({"bleed": 0.5, "dfcBacks": "beside", "dfcOwnSheet": true})), own);
        // "pair": both two-sided copies are on the fresh sheet.
        own.truncate(9);
        own.extend(["d0fs", "d0f"]);
        assert_eq!(ids(json!({"bleed": 0.5, "dfcBacks": "pair", "dfcOwnSheet": true})), own);
    }

    #[tokio::test]
    async fn sets_a_projects_card_back_alone_or_with_art() {
        let (base, calls) = mock_mpcfill().await;
        let st = crate::testutil::state_with(crate::testutil::config(), crate::db::test_pool().await).await;
        let pool = st.pool.clone();
        seed_art_cards(&pool).await;
        let (owner_id, _) = power_user(&pool, "backs@example.com").await;
        let owner = crate::auth::User { id: owner_id.clone(), email: "backs@example.com".into(), display_name: "Owner".into(), is_admin: false, limited: false, power: true, guest: false };
        let ctx = super::Ctx { st: &st, user: &owner, via: &super::super::Via::Key, surface: crate::oauth::Surface::Full };
        let (doc, copies) = crate::print::clean_doc(&json!({"cards": [sol_line("sol-1", 1)], "back": {"src": "yama", "id": "magic-back", "picked": true}, "settings": {"dpi": 1200}})).unwrap();
        crate::print::save(&pool, &owner_id, "proj-back-0001", "Backs", &doc, copies, crate::print::Base::New, None).await.unwrap();
        let stored = || async { serde_json::from_str::<Value>(&sqlx::query_scalar::<_, String>("SELECT doc FROM print_projects WHERE id = 'proj-back-0001'").fetch_one(&pool).await.unwrap()).unwrap() };
        let set = |version: i64, extra: Value| {
            let mut a = json!({"project": "proj-back-0001", "version": version});
            for (k, v) in extra.as_object().unwrap() {
                a[k] = v.clone();
            }
            a
        };

        for bad in [json!({}), json!({"card_back": "a picture"}), json!({"card_back": 5})] {
            assert!(super::set_art_with_mpc_base(ctx, &set(1, bad.clone()), &base).await.is_err(), "{bad}");
        }
        let said = super::set_art_with_mpc_base(ctx, &set(1, json!({"card_back": "proxy-back"})), &base).await.unwrap();
        assert!(said.contains("version 2") && said.contains("Card back now: the Proxy: The Gathering card back"), "{said}");
        let now = stored().await;
        assert_eq!(now["back"], json!({"src": "yama", "id": "proxy-back", "picked": true}));
        assert_eq!(now["cards"], doc["cards"], "its cards as they were");
        assert_eq!(now["settings"], doc["settings"], "its settings as they were");
        let said = super::set_art_with_mpc_base(ctx, &set(2, json!({"card_back": "magic-scan"})), &base).await.unwrap();
        assert!(said.contains("scanned for Yama"), "{said}");
        assert_eq!(stored().await["back"]["id"], "magic-back");
        super::set_art_with_mpc_base(ctx, &set(3, json!({"card_back": "magic"})), &base).await.unwrap();
        assert_eq!(stored().await["back"]["id"], super::MAGIC_BACK_ID);
        // An MPC Autofill back, looked up with the art in one call.
        let said = super::set_art_with_mpc_base(ctx, &set(4, json!({"card_back": MPC_SOL_THEMED, "picks": [{"card": "Sol Ring", "mpc_id": MPC_DELVER_FRONT}]})), &base).await.unwrap();
        assert!(said.contains("Updated artwork for 1 face") && said.contains("Card back now:") && said.contains("1200 dpi"), "{said}");
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        let now = stored().await;
        assert_eq!((now["back"]["src"].as_str(), now["back"]["id"].as_str(), now["back"]["picked"].as_bool(), now["back"]["dpi"].as_u64()), (Some("mpc"), Some(MPC_SOL_THEMED), Some(true), Some(1200)));
        assert_eq!(now["cards"][0]["front"]["id"], MPC_DELVER_FRONT);
        let err = super::set_art_with_mpc_base(ctx, &set(5, json!({"card_back": MPC_UNKNOWN})), &base).await.unwrap_err();
        assert!(format!("{err:?}").contains("doesn't know"), "{err:?}");
        let said = super::set_art_with_mpc_base(ctx, &set(5, json!({"card_back": "none"})), &base).await.unwrap();
        assert!(said.contains("Card back now: none (fronts only)"), "{said}");
        assert!(stored().await["back"].is_null());
    }

    async fn mock_mpcfill() -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use axum::{Json, routing::post};
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            "/2/cards/",
            post(move |Json(b): Json<Value>| {
                let count = count.clone();
                async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    let mut results = serde_json::Map::new();
                    for id in b["cardIdentifiers"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                        match id {
                            MPC_SOL_THEMED => {
                                results.insert(
                                    id.into(),
                                    json!({"name": "Sol Ring (LotR Borderless).png", "sourceVerbose": "Chilli_Axe", "dpi": 1200, "size": 9876543, "extension": "png", "sourceType": "Google Drive", "tags": ["Borderless", "Extended-Art"]}),
                                );
                            }
                            MPC_DELVER_FRONT => {
                                results.insert(
                                    id.into(),
                                    json!({"name": "Delver of Secrets (Full Art).png", "sourceVerbose": "MrTeferi", "dpi": 1200, "size": 8765432, "extension": "png", "sourceType": "Google Drive"}),
                                );
                            }
                            MPC_DELVER_BACK => {
                                results.insert(
                                    id.into(),
                                    json!({"name": "Insectile Aberration (Full Art).png", "sourceVerbose": "MrTeferi", "dpi": 1200, "size": 8765431, "extension": "png", "sourceType": "Google Drive"}),
                                );
                            }
                            MPC_NON_DRIVE => {
                                results.insert(
                                    id.into(),
                                    json!({"name": "Bad Source.png", "sourceVerbose": "Other", "dpi": 1200, "sourceType": "Dropbox"}),
                                );
                            }
                            _ => {}
                        }
                    }
                    Json(json!({"results": results}))
                }
            }),
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (base, calls)
    }

    #[tokio::test]
    async fn sets_scryfall_art_enforces_version_status_dfc_and_owner_isolation() {
        let mut cfg = crate::testutil::config();
        cfg.offline = true;
        let st = crate::testutil::state_with(cfg, crate::db::test_pool().await).await;
        let pool = st.pool.clone();
        let app = crate::routes::app(st);
        seed_art_cards(&pool).await;
        let (a, a_session) = power_user(&pool, "art-owner@example.com").await;
        let (_, b_session) = power_user(&pool, "art-other@example.com").await;
        let a_key = super::super::tests::key(&app, &a_session, Some("mcp")).await;
        let b_key = super::super::tests::key(&app, &b_session, Some("mcp")).await;

        let back = json!({"src": "yama", "id": "proxy-back", "picked": true});
        let doc = json!({
            "cards": [
                {"id": "line-sol", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", "dpi": 1200, "auto": true}},
                {"id": "line-delver", "name": "Delver of Secrets // Insectile Aberration", "backName": "Insectile Aberration", "count": 2, "front": null, "back": null},
                {"id": "line-keep", "name": "Forest", "count": 3, "front": {"src": "mpc", "id": "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", "dpi": 1200}}
            ],
            "back": back,
            "settings": {"bleed": 1.5, "sort": "added"}
        });
        let (doc, copies) = crate::print::clean_doc(&doc).unwrap();
        crate::print::save(&pool, &a, "proj-art-0001", "SECRET art", &doc, copies, crate::print::Base::New, None).await.unwrap();
        let stored = || async { serde_json::from_str::<Value>(&sqlx::query_scalar::<_, String>("SELECT doc FROM print_projects WHERE id = 'proj-art-0001'").fetch_one(&pool).await.unwrap()).unwrap() };

        // Owner isolation: another account cannot modify or see SECRET.
        let (err, msg) = call(
            &app,
            &b_key,
            "set_print_project_art",
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "ltc", "number": "284"}]}),
        )
        .await;
        assert!(err && !msg.contains("SECRET"), "{msg}");

        // Stale version rejected with Conflict.
        let (err, msg) = call(
            &app,
            &a_key,
            "set_print_project_art",
            json!({"project": "proj-art-0001", "version": 9, "picks": [{"card": "Sol Ring", "set": "ltc", "number": "284"}]}),
        )
        .await;
        assert!(err && msg.contains("version 1, not 9"), "{msg}");

        // Offline refuses mpc_id cleanly.
        let (err, msg) = call(
            &app,
            &a_key,
            "set_print_project_art",
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "mpc_id": MPC_SOL_THEMED}]}),
        )
        .await;
        assert!(err && msg.contains("MPC Autofill"), "{msg}");

        // Invalid arguments refused cleanly.
        for bad in [
            json!({"project": "proj-art-0001", "version": 1, "picks": []}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "mpc_id": "too-short"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "mpc_id": MPC_SOL_THEMED, "set": "ltc", "number": "284"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "ltc"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "face": "back", "set": "ltc", "number": "284"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Missing Card", "set": "ltc", "number": "284"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "noimg", "number": "1"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "isd", "number": "51"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "ltc", "number": "284"}, {"card": "line-sol", "set": "c21", "number": "263"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "ltc", "number": "284", "extra": 1}]}),
            // More copies than the line prints, in one pick or several, or none left for the rest.
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "ltc", "number": "284", "copies": 0}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "ltc", "number": "284", "copies": 2}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "ltc", "number": "284", "copies": 1}, {"card": "line-sol", "set": "c21", "number": "263", "copies": 1}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "Sol Ring", "set": "ltc", "number": "284", "copies": 1}, {"card": "line-sol", "set": "c21", "number": "263"}]}),
            json!({"project": "proj-art-0001", "version": 1, "picks": [{"card": "delver of secrets", "face": "back", "set": "isd", "number": "51", "copies": 1}]}),
        ] {
            let (err, msg) = call(&app, &a_key, "set_print_project_art", bad.clone()).await;
            assert!(err, "expected error for {bad}: {msg}");
        }

        // Scryfall front + DFC back face pick (matching DFC by front-face name, resolving oracle_id via card_names fallback).
        let (err, ok) = call(
            &app,
            &a_key,
            "set_print_project_art",
            json!({
                "project": "secret art",
                "version": 1,
                "picks": [
                    {"card": "sol ring", "set": "LTC", "number": "284"},
                    {"card": "delver of secrets", "face": "front", "set": "isd", "number": "51"},
                    {"card": "delver of secrets", "face": "back", "set": "ISD", "number": "51"}
                ]
            }),
        )
        .await;
        assert!(!err && ok.contains("Updated artwork for 3 faces") && ok.contains("version 2") && ok.contains("/print/proj-art-0001"), "{ok}");
        assert!(ok.contains("Scryfall LTC 284") && ok.contains("back face Insectile Aberration") && ok.contains("Scryfall ISD 51"), "{ok}");

        let after = stored().await;
        assert_eq!(after["cards"][0]["id"], "line-sol");
        assert_eq!(after["cards"][0]["front"], json!({"src": "scryfall", "id": PRINT_SOL_ALT, "face": "front", "set": "ltc", "number": "284", "picked": true}));
        assert_eq!(after["cards"][1]["id"], "line-delver");
        assert_eq!(after["cards"][1]["front"], json!({"src": "scryfall", "id": PRINT_DELVER_ISD, "face": "front", "set": "isd", "number": "51", "picked": true}));
        assert_eq!(after["cards"][1]["back"], json!({"src": "scryfall", "id": PRINT_DELVER_ISD, "face": "back", "set": "isd", "number": "51", "picked": true}));
        // Untouched card, order, card back, and settings preserved.
        assert_eq!(after["cards"][2]["id"], "line-keep");
        assert_eq!(after["cards"][2]["count"], 3);
        assert_eq!(after["back"]["id"], "proxy-back");
        assert_eq!(after["settings"]["bleed"], 1.5);

        // Done project is refused.
        let (err, _) = call(&app, &a_key, "update_print_project", json!({"project": "proj-art-0001", "status": "done"})).await;
        assert!(!err);
        let (err, msg) = call(
            &app,
            &a_key,
            "set_print_project_art",
            json!({"project": "proj-art-0001", "version": 2, "picks": [{"card": "Sol Ring", "set": "c21", "number": "263"}]}),
        )
        .await;
        assert!(err && msg.contains("marked done"), "{msg}");
    }

    /// Bryan, 1 Jan 2027: "the ability to have multiple different arts for a card in a print".
    #[tokio::test]
    async fn gives_some_of_a_lines_copies_their_own_picture() {
        let (base, _) = mock_mpcfill().await;
        let st = crate::testutil::state_with(crate::testutil::config(), crate::db::test_pool().await).await;
        let pool = st.pool.clone();
        seed_art_cards(&pool).await;
        let (owner_id, _) = power_user(&pool, "mix-art@example.com").await;
        let owner = crate::auth::User { id: owner_id.clone(), email: "mix-art@example.com".into(), display_name: "Owner".into(), is_admin: false, limited: false, power: true, guest: false };
        let ctx = super::Ctx { st: &st, user: &owner, via: &super::super::Via::Key, surface: crate::oauth::Surface::Full };
        let doc = json!({
            "cards": [
                {"id": "sol", "name": "Sol Ring", "count": 4, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", "dpi": 1200, "auto": true}, "back": {"src": "yama", "id": "magic-back"}, "reprints": ["0", "3"]},
                {"id": "next", "name": "Forest", "count": 1, "front": null}
            ],
            "settings": {"dpi": 1200}
        });
        let (doc, copies) = crate::print::clean_doc(&doc).unwrap();
        crate::print::save(&pool, &owner_id, "proj-mix-0001", "Mixed", &doc, copies, crate::print::Base::New, None).await.unwrap();
        let stored = || async { serde_json::from_str::<Value>(&sqlx::query_scalar::<_, String>("SELECT doc FROM print_projects WHERE id = 'proj-mix-0001'").fetch_one(&pool).await.unwrap()).unwrap() };
        let lines = |doc: &Value| doc["cards"].as_array().unwrap().iter().map(|c| (c["name"].as_str().unwrap().to_string(), c["count"].as_i64().unwrap(), c["front"]["id"].as_str().unwrap_or("").to_string())).collect::<Vec<_>>();

        let out = super::set_art_with_mpc_base(
            ctx,
            &json!({"project": "Mixed", "version": 1, "picks": [
                {"card": "Sol Ring", "mpc_id": MPC_SOL_THEMED, "copies": 1},
                {"card": "sol", "set": "ltc", "number": "284", "copies": 2}
            ]}),
            &base,
        )
        .await
        .unwrap();
        let after = stored().await;
        assert_eq!(
            lines(&after),
            [
                ("Sol Ring".into(), 1, "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE".into()),
                ("Sol Ring".into(), 1, MPC_SOL_THEMED.into()),
                ("Sol Ring".into(), 2, PRINT_SOL_ALT.into()),
                ("Forest".into(), 1, String::new()),
            ]
        );
        // The line keeps its id and the mark on the copy it still has; the new ones have their own ids and its back.
        assert_eq!(after["cards"][0]["id"], "sol");
        assert_eq!(after["cards"][0]["reprints"], json!(["0"]));
        for i in [1, 2] {
            assert!(after["cards"][i].get("reprints").is_none());
            assert_eq!(after["cards"][i]["back"]["id"], "magic-back");
            assert!(out.contains(&format!("line {}", after["cards"][i]["id"].as_str().unwrap())), "{out}");
        }
        assert!(out.contains("1 reprint mark went with"), "{out}");
        assert!(out.contains("front, 1 copy, line") && out.contains("front, 2 copies, line"), "{out}");

        // Every copy of a line shared out: the first picture takes the line over, so none prints the old one.
        let line = after["cards"][2]["id"].as_str().unwrap().to_string();
        super::set_art_with_mpc_base(
            ctx,
            &json!({"project": "Mixed", "version": 2, "picks": [
                {"card": line, "mpc_id": MPC_DELVER_FRONT, "copies": 1},
                {"card": line, "mpc_id": MPC_DELVER_BACK, "copies": 1}
            ]}),
            &base,
        )
        .await
        .unwrap();
        let after = stored().await;
        assert_eq!(after["cards"].as_array().unwrap().len(), 5);
        assert_eq!((&after["cards"][2]["id"], &after["cards"][2]["front"]["id"]), (&json!(line), &json!(MPC_DELVER_FRONT)));
        assert_eq!(after["cards"][3]["front"]["id"], MPC_DELVER_BACK);
        assert_eq!(after["cards"][4]["id"], "next");
    }

    #[tokio::test]
    async fn sets_mpc_art_in_one_batch_and_disambiguates_duplicate_lines() {
        use std::sync::atomic::Ordering;

        let (base, calls) = mock_mpcfill().await;
        let st = crate::testutil::state_with(crate::testutil::config(), crate::db::test_pool().await).await;
        let pool = st.pool.clone();
        seed_art_cards(&pool).await;
        let (owner_id, _) = power_user(&pool, "mpc-art@example.com").await;
        let owner = crate::auth::User { id: owner_id.clone(), email: "mpc-art@example.com".into(), display_name: "Owner".into(), is_admin: false, limited: false, power: true, guest: false };
        let ctx = super::Ctx { st: &st, user: &owner, via: &super::super::Via::Key, surface: crate::oauth::Surface::Full };

        let doc = json!({
            "cards": [
                {"id": "sol-1", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE", "dpi": 1200, "auto": true}},
                {"id": "sol-2", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": null},
                {"id": "delver-1", "name": "Delver of Secrets // Insectile Aberration", "backName": "Insectile Aberration", "count": 1, "oracleId": ORACLE_DELVER, "front": null, "back": null}
            ],
            "back": {"src": "yama", "id": "magic-back", "picked": true},
            "settings": {"dpi": 1200}
        });
        let (doc, copies) = crate::print::clean_doc(&doc).unwrap();
        crate::print::save(&pool, &owner_id, "proj-mpc-art1", "Themed deck", &doc, copies, crate::print::Base::New, None).await.unwrap();

        // Ambiguous card name fails cleanly with line ids before calling MPC Autofill.
        let ambig = super::set_art_with_mpc_base(
            ctx,
            &json!({"project": "proj-mpc-art1", "version": 1, "picks": [{"card": "Sol Ring", "mpc_id": MPC_SOL_THEMED}]}),
            &base,
        )
        .await
        .unwrap_err();
        let ambig_msg = ambig.to_string();
        assert!(ambig_msg.contains("sol-1") && ambig_msg.contains("sol-2"), "{ambig_msg}");
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // Unknown MPC id fails cleanly without saving.
        let unknown = super::set_art_with_mpc_base(
            ctx,
            &json!({"project": "proj-mpc-art1", "version": 1, "picks": [{"card": "sol-1", "mpc_id": MPC_UNKNOWN}]}),
            &base,
        )
        .await
        .unwrap_err();
        assert!(unknown.to_string().contains(MPC_UNKNOWN), "{unknown}");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Non-Google-Drive sourceType is rejected as unknown.
        let non_drive = super::set_art_with_mpc_base(
            ctx,
            &json!({"project": "proj-mpc-art1", "version": 1, "picks": [{"card": "sol-1", "mpc_id": MPC_NON_DRIVE}]}),
            &base,
        )
        .await
        .unwrap_err();
        assert!(non_drive.to_string().contains(MPC_NON_DRIVE), "{non_drive}");
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Batch pick: 4 faces (reusing MPC_SOL_THEMED across sol-1 and sol-2, plus both Delver faces) in ONE /2/cards/ call!
        let out = super::set_art_with_mpc_base(
            ctx,
            &json!({
                "project": "Themed deck",
                "version": 1,
                "picks": [
                    {"card": "sol-1", "mpc_id": MPC_SOL_THEMED},
                    {"card": "sol-2", "mpc_id": MPC_SOL_THEMED},
                    {"card": "Delver of Secrets", "face": "front", "mpc_id": MPC_DELVER_FRONT},
                    {"card": "Delver of Secrets", "face": "back", "mpc_id": MPC_DELVER_BACK}
                ]
            }),
            &base,
        )
        .await
        .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3, "all distinct mpc_ids fetched in one batch");
        assert!(out.contains("Updated artwork for 4 faces") && out.contains("version 2") && out.contains("Chilli_Axe") && out.contains("MrTeferi"), "{out}");

        let stored: Value = serde_json::from_str(&sqlx::query_scalar::<_, String>("SELECT doc FROM print_projects WHERE id = 'proj-mpc-art1'").fetch_one(&pool).await.unwrap()).unwrap();
        assert_eq!(
            stored["cards"][0]["front"],
            json!({
                "src": "mpc",
                "id": MPC_SOL_THEMED,
                "name": "Sol Ring (LotR Borderless).png",
                "source": "Chilli_Axe",
                "dpi": 1200,
                "size": 9876543,
                "tags": ["Borderless", "Extended-Art"],
                "picked": true
            })
        );
        assert!(stored["cards"][0]["front"].get("auto").is_none());
        assert_eq!(stored["cards"][1]["front"]["id"], MPC_SOL_THEMED);
        assert_eq!(stored["cards"][2]["front"]["id"], MPC_DELVER_FRONT);
        assert_eq!(stored["cards"][2]["front"]["picked"], true);
        assert_eq!(stored["cards"][2]["back"]["id"], MPC_DELVER_BACK);
        assert_eq!(stored["cards"][2]["back"]["picked"], true);
        assert_eq!(stored["back"]["id"], "magic-back");

        // print_image_uses tracks the newly picked MPC images.
        let mut uses: Vec<String> = sqlx::query_scalar("SELECT image_id FROM print_image_uses WHERE project_id = 'proj-mpc-art1' ORDER BY image_id").fetch_all(&pool).await.unwrap();
        uses.sort();
        let mut expected = vec![MPC_SOL_THEMED.to_string(), MPC_DELVER_FRONT.to_string(), MPC_DELVER_BACK.to_string()];
        expected.sort();
        assert_eq!(uses, expected);

        // Stale version fails with 409 Conflict now that project is at version 2.
        let stale = super::set_art_with_mpc_base(
            ctx,
            &json!({"project": "proj-mpc-art1", "version": 1, "picks": [{"card": "sol-1", "mpc_id": MPC_SOL_THEMED}]}),
            &base,
        )
        .await
        .unwrap_err();
        assert!(matches!(stale, crate::error::AppError::Conflict(_)), "{stale:?}");
    }

    #[tokio::test]
    async fn set_art_handles_unicode_tokens_imageless_rows_null_mpc_and_in_progress_guard() {
        use axum::{Json, routing::post};

        const MPC_NULL: &str = "1NullResultDriveId00000000000006";
        const MPC_EMPTY: &str = "1EmptyObjDriveId0000000000000007";
        const ORACLE_EOWYN: &str = "00000000-0000-4000-8000-00000000e001";
        const PRINT_EOWYN_NOIMG_EN: &str = "55555555-5555-4555-8555-555555555551";
        const PRINT_EOWYN_IMG_FR: &str = "55555555-5555-4555-8555-555555555552";
        const ORACLE_ELF_CARD: &str = "00000000-0000-4000-8000-00000000e1f1";
        const ORACLE_ELF_TOKEN: &str = "00000000-0000-4000-8000-00000000e1f2";
        const PRINT_ELF_TOKEN: &str = "66666666-6666-4666-8666-666666666661";

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let mock = axum::Router::new().route(
            "/2/cards/",
            post(|Json(b): Json<Value>| async move {
                let mut results = serde_json::Map::new();
                for id in b["cardIdentifiers"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                    match id {
                        MPC_NULL => {
                            results.insert(id.into(), Value::Null);
                        }
                        MPC_EMPTY => {
                            results.insert(id.into(), json!({}));
                        }
                        MPC_SOL_THEMED => {
                            results.insert(
                                id.into(),
                                json!({"name": "Sol Ring.png", "sourceVerbose": "", "dpi": 1200, "size": 1234, "sourceType": "Google Drive"}),
                            );
                        }
                        _ => {}
                    }
                }
                Json(json!({"results": results}))
            }),
        );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let mut cfg = crate::testutil::config();
        cfg.scan_mpc = true;
        let st = crate::testutil::state_with(cfg, crate::db::test_pool().await).await;
        let pool = st.pool.clone();
        seed_art_cards(&pool).await;

        // Seed accented card with an imageless EN row and a valid Scryfall-imaged row for the same set+number.
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, cmc, colors, updated_at) VALUES (?, 'Éowyn, Shieldmaiden', 'Legendary Creature — Human Knight', 5, 'RWU', 'now')")
            .bind(ORACLE_EOWYN)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Éowyn, Shieldmaiden', ?)").bind(ORACLE_EOWYN).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, image_normal, updated_at) VALUES (?, ?, 'Éowyn, Shieldmaiden', 'ltc', 'LTC', '1', 'en', NULL, 'now')")
            .bind(PRINT_EOWYN_NOIMG_EN)
            .bind(ORACLE_EOWYN)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, image_normal, updated_at) VALUES (?, ?, 'Éowyn, Shieldmaiden', 'ltc', 'LTC', '1', 'fr', 'https://cards.scryfall.io/normal/front/5/5/eowyn.jpg', 'now')")
            .bind(PRINT_EOWYN_IMG_FR)
            .bind(ORACLE_EOWYN)
            .execute(&pool)
            .await
            .unwrap();

        // Seed colliding card + token of the same name.
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, cmc, colors, updated_at) VALUES (?, 'Llanowar Elves', 'Creature — Elf Druid', 1, 'G', 'now')")
            .bind(ORACLE_ELF_CARD)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, layout, cmc, colors, updated_at) VALUES (?, 'Llanowar Elves', 'Token Creature — Elf Druid', 'token', 0, 'G', 'now')")
            .bind(ORACLE_ELF_TOKEN)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Llanowar Elves', ?), ('Llanowar Elves', ?)")
            .bind(ORACLE_ELF_CARD)
            .bind(ORACLE_ELF_TOKEN)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, image_normal, updated_at) VALUES (?, ?, 'Llanowar Elves', 'tdmu', 'DMU Tokens', '12', 'en', 'https://cards.scryfall.io/normal/front/6/6/elf-token.jpg', 'now')")
            .bind(PRINT_ELF_TOKEN)
            .bind(ORACLE_ELF_TOKEN)
            .execute(&pool)
            .await
            .unwrap();

        let (owner_id, _) = power_user(&pool, "edge-owner@example.com").await;
        let (other_id, _) = power_user(&pool, "edge-other@example.com").await;
        let owner = crate::auth::User { id: owner_id.clone(), email: "edge-owner@example.com".into(), display_name: "Owner".into(), is_admin: false, limited: false, power: true, guest: false };
        let ctx = super::Ctx { st: &st, user: &owner, via: &super::super::Via::Key, surface: crate::oauth::Surface::Full };

        let doc = json!({
            "cards": [
                {"id": "eowyn-1", "name": "Éowyn, Shieldmaiden", "count": 1, "oracleId": ORACLE_EOWYN, "front": null},
                {"id": "tok-1", "name": "Llanowar Elves", "count": 1, "token": true, "front": null},
                {"id": "sol-1", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": null}
            ]
        });
        let (doc, copies) = crate::print::clean_doc(&doc).unwrap();
        crate::print::save(&pool, &owner_id, "proj-edge-001", "Edge Cases", &doc, copies, crate::print::Base::New, None).await.unwrap();

        // /2/cards/ returning null or {} for an id must be rejected as unknown.
        for bad_id in [MPC_NULL, MPC_EMPTY] {
            let err = super::set_art_with_mpc_base(
                ctx,
                &json!({"project": "proj-edge-001", "version": 1, "picks": [{"card": "sol-1", "mpc_id": bad_id}]}),
                &base,
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains(bad_id), "{bad_id}: {err}");
        }

        // Unicode case-folding, imageless-EN fallback to imaged row, token fallback without oracleId, empty MPC source formatting, and scan_mpc enqueue.
        let out = super::set_art_with_mpc_base(
            ctx,
            &json!({
                "project": "proj-edge-001",
                "version": 1,
                "picks": [
                    {"card": "éowyn, shieldmaiden", "set": "ltc", "number": "1"},
                    {"card": "llanowar elves", "set": "tdmu", "number": "12"},
                    {"card": "sol ring", "mpc_id": MPC_SOL_THEMED}
                ]
            }),
            &base,
        )
        .await
        .unwrap();
        assert!(out.contains("Updated artwork for 3 faces") && out.contains("MPC Autofill (unknown maker)"), "{out}");
        let stored: Value = serde_json::from_str(&sqlx::query_scalar::<_, String>("SELECT doc FROM print_projects WHERE id = 'proj-edge-001'").fetch_one(&pool).await.unwrap()).unwrap();
        assert_eq!(stored["cards"][0]["front"]["id"], PRINT_EOWYN_IMG_FR);
        assert_eq!(stored["cards"][1]["front"]["id"], PRINT_ELF_TOKEN);
        assert_eq!(stored["cards"][2]["front"]["id"], MPC_SOL_THEMED);

        let queued: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM mpc_embeddings WHERE drive_id = ?").bind(MPC_SOL_THEMED).fetch_one(&pool).await.unwrap();
        assert!(queued >= 1, "newly picked MPC image should be enqueued when scan_mpc is enabled");

        // Direct Base::InProgress transaction guards in print::save: stale version, wrong owner, and done status.
        assert!(matches!(
            crate::print::save(&pool, &owner_id, "proj-edge-001", "Edge Cases", &stored, copies, crate::print::Base::InProgress(1), None).await,
            Err(crate::error::AppError::Conflict(_))
        ));
        assert!(matches!(
            crate::print::save(&pool, &other_id, "proj-edge-001", "Edge Cases", &stored, copies, crate::print::Base::InProgress(2), None).await,
            Err(crate::error::AppError::NotFound(_))
        ));
        crate::print::set_status(&pool, &owner_id, "proj-edge-001", "done").await.unwrap();
        assert!(matches!(
            crate::print::save(&pool, &owner_id, "proj-edge-001", "Edge Cases", &stored, copies, crate::print::Base::InProgress(2), None).await,
            Err(crate::error::AppError::Conflict(_))
        ));
    }

}
