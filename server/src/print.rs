//! Print projects: proxy sheets printed at home (ARCHITECTURE.md, "Printing proxies at home";
//! docs/features.md, "Print proxies").
//!
//! Bryan, 6 Dec 2026: "a tool that's like Proxxied but uses the high-quality cards from MPC ...
//! The data will be attached to your user account but it can be publicly available too."
//!
//! A project is a list of cards, the picture chosen for each face, a card back and the sheet's
//! layout, kept as one JSON document (`doc`) in the shape `packages/core/src/print/types.ts`
//! writes. The server checks it ([`clean_doc`]: known fields only, every picture named the way
//! Yama accepts, sizes bounded) and keeps it; the browser lays out the sheets and builds the PDF.
//!
//! - **No images.** A picture is named, never stored: an MPC Autofill scan by its Google Drive
//!   id (it loads from MPC Autofill's image service when the PDF is made), a Scryfall printing by
//!   its id, and an upload by the SHA-256 of its bytes, which stay in its owner's browser.
//! - **Owner only, unless shared.** Every query binds the owner. Shared by link or publicly, the
//!   project reads at `/api/public/print/<token>` (no account), its name, card names and every
//!   picture's words (file name, source, set, number) through the public text filter, upload file names left out (and a card named after one shows as a
//!   custom card); public ones are listed on the owner's
//!   profile, whose Report link covers them. They go with the account (admin/delete.rs).
//! - **No lost work.** Each save names the version it was made from; a save from a stale copy is
//!   refused (409) instead of overwriting newer work. A project's id is made by the client, so a
//!   retried first save makes it once.

pub mod batch;
pub mod custom;
pub mod cut_files;
pub mod gear;
#[cfg(test)]
mod gear_tests;
pub mod log;
pub mod paper_size;
pub mod profiles;
#[cfg(test)]
mod tests;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::limits::{ClientAddress, address_key};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{Sqlite, SqlitePool, Transaction};
use std::collections::{HashMap, HashSet};

/// Card lines a project may hold.
pub const MAX_CARDS: usize = 1000;
/// Copies of one line.
pub const MAX_COPIES: i64 = 100;
/// A card's name.
pub const MAX_NAME: usize = 150;
/// A project's name.
pub const MAX_TITLE: usize = 200;
/// Projects one account may keep.
pub const MAX_PROJECTS: i64 = 200;
/// A stored document: 1,000 lines with every picture named is about 400 KB.
pub const MAX_DOC: usize = 600 * 1024;
/// Settings, as JSON.
const MAX_SETTINGS: usize = 8 * 1024;
/// Names one lookup may ask about.
pub const MAX_RESOLVE: usize = MAX_CARDS;
const MAX_BODY: usize = 1 << 20;
/// Most projects saved together in one request.
const MAX_TOGETHER: usize = 50;

pub fn router() -> Router<AppState> {
    Router::new()
        // Several documents in one body (reprints moved between projects).
        .route("/api/print/projects", get(list_route).put(put_several_route).layer(DefaultBodyLimit::max(8 * MAX_BODY)))
        .route("/api/print/projects/{id}", get(get_route).put(put_route).delete(delete_route))
        .route("/api/print/projects/{id}/share", post(share_route))
        .route("/api/print/projects/{id}/status", post(status_route))
        .route("/api/print/projects/{id}/batches", get(batches_route).post(record_batch_route))
        .route("/api/print/defaults", get(get_defaults).put(put_defaults))
        .route("/api/print/resolve", post(resolve_route))
        .route("/api/print/printings/{oracle_id}", get(printings_route))
        .route("/api/public/print/{token}", get(shared_route))
        .merge(custom::router())
        .merge(profiles::router())
        .merge(gear::router())
        .merge(cut_files::router())
        .merge(log::router())
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

fn bad(msg: impl Into<String>) -> AppError {
    AppError::bad(msg)
}

// ── what a project holds ────────────────────────────────────────────────────

/// Yama's own scan of the Magic card back, as a picture's id (types.ts `YAMA_PICTURES`).
pub const SCANNED_MAGIC_BACK: &str = "magic-back";
/// Yama's "Proxy: The Gathering" / "PROXYMASTER" card back, derived from the 1200 dpi scan (types.ts `YAMA_PICTURES`).
pub const PROXY_MAGIC_BACK: &str = "proxy-back";
/// Every picture id Yama serves itself (types.ts `YAMA_PICTURES`; server-sync.test.ts keeps them in step).
pub const YAMA_PICTURES: &[&str] = &[
    "magic-back",
    "proxy-back",
    "proxy-back-bleed",
    "magic-back-bleed",
    "mana-compass-bleed",
    "arcane-filigree-tile",
    "celestial-weave-tile",
    "dark-leather-tile",
];
/// Double-faced card reprint parts (types.ts `REPRINT_PARTS`; server-sync.test.ts keeps them in step).
pub const REPRINT_PARTS: &[&str] = &["front", "back", "two_sided"];

pub(crate) fn is_drive_id(s: &str) -> bool {
    (20..=80).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub(crate) fn is_scryfall_id(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| if [8, 13, 18, 23].contains(&i) { b == b'-' } else { b.is_ascii_digit() || (b'a'..=b'f').contains(&b) })
}

pub(crate) fn is_upload_key(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_line_id(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A project id: made by the client (a UUID), so a retried first save makes it once.
pub fn is_project_id(s: &str) -> bool {
    (8..=64).contains(&s.len()) && is_line_id(s)
}

/// Text cut to `max` characters, without control characters.
fn text(v: &Value, max: usize) -> Option<String> {
    let s: String = v.as_str()?.chars().filter(|c| !c.is_control()).take(max).collect();
    let s = s.trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// MPC Autofill's tags on an image ("Upscaled Scan", "Extended-Art"): at most 12, each short.
fn clean_tags(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in v.and_then(Value::as_array).into_iter().flatten() {
        if let Some(t) = text(t, 40)
            && !out.contains(&t)
            && out.len() < 12
        {
            out.push(t);
        }
    }
    out
}

/// A picture as stored, or None when it isn't one Yama accepts.
pub fn clean_image(v: &Value) -> Option<Value> {
    let o = v.as_object()?;
    let id = o.get("id").and_then(Value::as_str).unwrap_or("");
    let mut out = Map::new();
    match o.get("src").and_then(Value::as_str)? {
        "mpc" if is_drive_id(id) => {
            out.insert("src".into(), json!("mpc"));
            out.insert("id".into(), json!(id));
            if let Some(n) = o.get("name").and_then(|n| text(n, 300)) {
                out.insert("name".into(), json!(n));
            }
            if let Some(s) = o.get("source").and_then(|s| text(s, 200)) {
                out.insert("source".into(), json!(s));
            }
            if let Some(d) = o.get("dpi").and_then(Value::as_u64).filter(|d| (1..=10_000).contains(d)) {
                out.insert("dpi".into(), json!(d));
            }
            if let Some(n) = o.get("size").and_then(Value::as_u64).filter(|n| *n < 1 << 40) {
                out.insert("size".into(), json!(n));
            }
            let tags = clean_tags(o.get("tags"));
            if !tags.is_empty() {
                out.insert("tags".into(), json!(tags));
            }
            // Whether it has a holo stamp, once the browser has looked (stamp.ts).
            if let Some(b) = o.get("stamp").and_then(Value::as_bool) {
                out.insert("stamp".into(), json!(b));
            }
            if o.get("picked").and_then(Value::as_bool) == Some(true) {
                out.insert("picked".into(), json!(true));
            } else if o.get("auto").and_then(Value::as_bool) == Some(true) {
                // Picked by Yama's ranking: the holo stamp pass may swap it.
                out.insert("auto".into(), json!(true));
            }
        }
        "scryfall" if is_scryfall_id(id) => {
            out.insert("src".into(), json!("scryfall"));
            out.insert("id".into(), json!(id));
            let face = if o.get("face").and_then(Value::as_str) == Some("back") { "back" } else { "front" };
            out.insert("face".into(), json!(face));
            if let Some(s) = o.get("set").and_then(|s| text(s, 10)) {
                out.insert("set".into(), json!(s));
            }
            if let Some(n) = o.get("number").and_then(|n| text(n, 20)) {
                out.insert("number".into(), json!(n));
            }
            if o.get("picked").and_then(Value::as_bool) == Some(true) {
                out.insert("picked".into(), json!(true));
            }
        }
        // A picture Yama serves itself (types.ts YAMA_PICTURES).
        "yama" if YAMA_PICTURES.contains(&id) => {
            out.insert("src".into(), json!("yama"));
            out.insert("id".into(), json!(id));
            if o.get("picked").and_then(Value::as_bool) == Some(true) {
                out.insert("picked".into(), json!(true));
            }
        }
        "upload" => {
            let key = o.get("key").and_then(Value::as_str).filter(|k| is_upload_key(k))?;
            out.insert("src".into(), json!("upload"));
            out.insert("key".into(), json!(key));
            if let Some(n) = o.get("name").and_then(|n| text(n, 300)) {
                out.insert("name".into(), json!(n));
            }
            if let Some(d) = o.get("dpi").and_then(Value::as_u64).filter(|d| (1..=10_000).contains(d)) {
                out.insert("dpi".into(), json!(d));
            }
        }
        "custom" if is_line_id(id) => {
            out.insert("src".into(), json!("custom"));
            out.insert("id".into(), json!(id));
            if let Some(r) = o.get("rev").and_then(Value::as_u64).filter(|r| *r <= 1_000_000_000) {
                out.insert("rev".into(), json!(r));
            }
            if let Some(n) = o.get("name").and_then(|n| text(n, MAX_NAME)) {
                out.insert("name".into(), json!(n));
            }
        }
        _ => return None,
    }
    Some(Value::Object(out))
}

fn parse_reprint_key(raw: &str, is_dfc: bool) -> Option<(i64, Option<&'static str>)> {
    let (copy_str, part_str) = match raw.split_once(':') {
        Some((c, p)) => (c, Some(p)),
        None => (raw, None),
    };
    if copy_str.is_empty() || (copy_str.len() > 1 && copy_str.starts_with('0')) || !copy_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let copy: i64 = copy_str.parse().ok()?;
    if !(0..MAX_COPIES).contains(&copy) {
        return None;
    }
    match (is_dfc, part_str) {
        (false, None) => Some((copy, None)),
        (true, Some(p)) => REPRINT_PARTS.iter().copied().find(|k| *k == p).map(|p| (copy, Some(p))),
        _ => None,
    }
}

fn clean_reprints(v: Option<&Value>, is_dfc: bool, count: i64) -> Vec<String> {
    let cap = count.clamp(1, MAX_COPIES);
    let part_rank = |p: Option<&str>| match p {
        None => 0u8,
        Some("front") => 1,
        Some("two_sided") => 2,
        Some("back") => 3,
        Some(_) => 4,
    };
    let mut parsed: Vec<(i64, Option<&'static str>)> = Vec::new();
    for item in v.and_then(Value::as_array).into_iter().flatten() {
        let Some(key) = item.as_str().and_then(|s| parse_reprint_key(s, is_dfc)).filter(|(copy, _)| *copy < cap) else { continue };
        if !parsed.contains(&key) {
            parsed.push(key);
            if parsed.len() >= (cap as usize) * 2 {
                break;
            }
        }
    }
    parsed.sort_by_key(|&(copy, part)| (copy, part_rank(part)));
    parsed
        .into_iter()
        .map(|(copy, part)| match part {
            Some(p) => format!("{copy}:{p}"),
            None => copy.to_string(),
        })
        .collect()
}

fn clean_card(v: &Value, at: usize) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad(format!("cards[{at}] is not a card")))?;
    let id = o.get("id").and_then(Value::as_str).filter(|s| is_line_id(s)).ok_or_else(|| bad(format!("cards[{at}].id: 1 to 64 letters, digits, - or _")))?;
    let name = o.get("name").and_then(|n| text(n, MAX_NAME)).ok_or_else(|| bad(format!("cards[{at}].name is empty")))?;
    let count = o.get("count").and_then(Value::as_i64).unwrap_or(1);
    if !(1..=MAX_COPIES).contains(&count) {
        return Err(bad(format!("cards[{at}].count: 1 to {MAX_COPIES}")));
    }
    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("name".into(), json!(name));
    out.insert("count".into(), json!(count));
    out.insert("front".into(), o.get("front").and_then(clean_image).unwrap_or(Value::Null));
    if let Some(oracle) = o.get("oracleId").and_then(Value::as_str).filter(|s| s.len() <= 64 && is_scryfall_id(s)) {
        out.insert("oracleId".into(), json!(oracle));
    }
    if let Some(b) = o.get("backName").and_then(|n| text(n, MAX_NAME)) {
        out.insert("backName".into(), json!(b));
    }
    if let Some(b) = o.get("back") {
        out.insert("back".into(), clean_image(b).unwrap_or(Value::Null));
    }
    if o.get("token").and_then(Value::as_bool) == Some(true) {
        out.insert("token".into(), json!(true));
    }
    // Named after an uploaded file: a shared project doesn't show that name.
    if o.get("nameFromFile").and_then(Value::as_bool) == Some(true) {
        out.insert("nameFromFile".into(), json!(true));
    }
    if let Some(b) = o.get("bleed").and_then(Value::as_f64).filter(|b| b.is_finite()) {
        out.insert("bleed".into(), json!(b.clamp(0.0, 5.0)));
    }
    if let Some(t) = o.get("type").and_then(|t| text(t, 200)) {
        out.insert("type".into(), json!(t));
    }
    if let Some(mv) = o.get("mv").and_then(Value::as_f64).filter(|m| m.is_finite() && (0.0..=1_000_000.0).contains(m)) {
        out.insert("mv".into(), json!(mv));
    }
    if let Some(c) = o.get("colors").and_then(Value::as_str) {
        let c: String = c.chars().filter(|ch| "WUBRGC".contains(*ch)).take(6).collect();
        out.insert("colors".into(), json!(c));
    }
    let reprints = clean_reprints(o.get("reprints"), out.contains_key("backName"), count);
    if !reprints.is_empty() {
        out.insert("reprints".into(), json!(reprints));
    }
    // In a reprint project, the name of the project the card was marked in.
    if let Some(from) = o.get("from").and_then(|f| text(f, MAX_TITLE)) {
        out.insert("from".into(), json!(from));
    }
    Ok(Value::Object(out))
}

/// Every setting a project, a profile or the defaults may hold: `PrintSettings` in
/// packages/core/src/print/types.ts (a test there checks the two lists agree). Others are dropped.
pub const SETTINGS: &[&str] = &[
    "page", "pageW", "pageH", "landscape", "card", "cardW", "cardH", "columns", "rows", "gapX", "gapY", "offsetX", "offsetY", "backOffsetX", "backOffsetY",
    "bleed", "bleedFill", "guides", "marginMarks", "guideStyle", "guideColor", "guideWidth", "guideLength", "guidesOnBacks", "backMarginGuides", "registration", "scmMarks", "scmBorderless", "scmClearCorners",
    "registrationInset", "registrationLength", "cutMat", "cutShiftX", "cutShiftY", "flip", "backRotate", "calibrationCorrected", "backOuterBleed", "cutMaterial", "cutDepth", "cutForce", "cutSpeed", "cutPasses", "dfcBacks", "dfcOwnSheet", "dpi", "upscale",
    "prefer", "imageOrder", "avoidStamp", "coverStamp", "brightness", "contrast", "saturation", "gamma", "pictureQuality", "profileId", "sort", "skip",
    "roundCorners", "cornerRadius", "pageLabels", "feedNotes", "cardBack", "liveBacks", "liveColour", "liveCutOffset", "liveCutSettings",
];

/// Settings as stored: Yama's own settings only, each flat, short and plain (numbers, booleans,
/// short words, the list of slots left empty). The web reads them back through its own
/// `cleanSettings`, which puts each in range and fills in the rest.
pub fn clean_settings(v: Option<&Value>) -> AppResult<Value> {
    let Some(v) = v.filter(|v| !v.is_null()) else { return Ok(json!({})) };
    let o = v.as_object().ok_or_else(|| bad("settings is not an object"))?;
    if o.len() > 128 {
        return Err(bad("settings has too many fields"));
    }
    let mut out = Map::new();
    for (k, val) in o {
        if !SETTINGS.contains(&k.as_str()) {
            continue;
        }
        let ok = match val {
            Value::Null | Value::Bool(_) => true,
            Value::Number(n) => n.as_f64().is_some_and(f64::is_finite),
            // The default card back is a Drive id (up to 80 characters), "magic" (Scryfall's), "magic-scan" (Yama's scan), or any id in YAMA_PICTURES.
            Value::String(s) if k == "cardBack" => s == "magic" || s == "magic-scan" || YAMA_PICTURES.contains(&s.as_str()) || is_drive_id(s),
            Value::String(s) => s.chars().count() <= 32,
            Value::Array(a) => a.len() <= 400 && a.iter().all(|x| x.as_u64().is_some_and(|n| n < 400)),
            Value::Object(_) => false,
        };
        if !ok {
            return Err(bad(format!("settings.{k}: not a value a setting takes")));
        }
        // Canonicalize the raw Yama picture id "magic-back" to its setting alias "magic-scan".
        let stored = if k == "cardBack" && val.as_str() == Some(SCANNED_MAGIC_BACK) {
            json!("magic-scan")
        } else {
            val.clone()
        };
        out.insert(k.clone(), stored);
    }
    let out = Value::Object(out);
    if out.to_string().len() > MAX_SETTINGS {
        return Err(bad("settings is too large"));
    }
    Ok(out)
}

/// A project's document as stored, and the copies it prints. Refuses anything malformed rather
/// than guessing: the page and the MCP both write it from Yama's own shape.
pub fn clean_doc(v: &Value) -> AppResult<(Value, i64)> {
    let o = v.as_object().ok_or_else(|| bad("doc is not an object"))?;
    let cards = match o.get("cards") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(a)) => a.clone(),
        Some(_) => return Err(bad("cards is not a list")),
    };
    if cards.len() > MAX_CARDS {
        return Err(bad(format!("At most {MAX_CARDS} card lines in a project.")));
    }
    let mut seen = HashSet::new();
    let mut clean = Vec::with_capacity(cards.len());
    let mut copies = 0;
    for (i, c) in cards.iter().enumerate() {
        let c = clean_card(c, i)?;
        if !seen.insert(c["id"].as_str().unwrap_or_default().to_string()) {
            return Err(bad(format!("cards[{i}].id is used twice")));
        }
        copies += c["count"].as_i64().unwrap_or(1);
        clean.push(c);
    }
    let back = o.get("back").and_then(clean_image).unwrap_or(Value::Null);
    let mut doc = json!({"v": 1, "cards": clean, "back": back, "settings": clean_settings(o.get("settings"))?});
    // Made to collect cards marked to reprint in other projects (reprint.ts).
    if o.get("forReprints").and_then(Value::as_bool) == Some(true) {
        doc["forReprints"] = json!(true);
    }
    if doc.to_string().len() > MAX_DOC {
        return Err(bad("The project is too large."));
    }
    Ok((doc, copies))
}

/// How double-faced cards are laid out on sheets (`types.ts` `PrintSettings.dfcBacks`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DfcBacks {
    Behind,
    Both,
    /// Two two-sided cards a copy: one for the deck, one for the deck box.
    Pair,
    Beside,
}

/// A sheet as a project's settings lay it out: the grid, the slots it fills (past those left
/// empty), how double-faced cards print, and whether they start on their own sheets. Worked out
/// as packages/core layout.ts `grid` and types.ts `cleanSettings` do (a test there and one here
/// check the same cases).
#[derive(Debug, PartialEq)]
pub struct Sheet {
    pub cols: i64,
    pub rows: i64,
    pub slots: i64,
    pub dfc_backs: DfcBacks,
    pub dfc_own_sheet: bool,
    /// The page's width and height as laid out, mm.
    pub page: (f64, f64),
    /// From one card's middle to the next, across and down, mm.
    pub pitch: (f64, f64),
}

impl DfcBacks {
    /// The cards printed for one copy of a double-faced card.
    pub fn cards(self) -> i64 {
        if self == DfcBacks::Behind { 1 } else { 2 }
    }
}

/// The page's margin each side, in mm (layout.ts `MARGIN`).
const SHEET_MARGIN: f64 = 3.0;

/// Yama's pages and cards by name, in mm (types.ts `PAGE_SIZES` and `CARD_SIZES`).
const PAGES: &[(&str, f64, f64)] = &[("letter", 215.9, 279.4), ("legal", 215.9, 355.6), ("tabloid", 279.4, 431.8), ("superb", 330.2, 482.6), ("a4", 210.0, 297.0), ("a3", 297.0, 420.0), ("archb", 304.8, 457.2)];
const CARDS: &[(&str, f64, f64)] = &[("standard", 63.0, 88.0), ("poker", 63.5, 88.9), ("japanese", 59.0, 86.0)];

pub fn sheet(settings: &Value) -> Sheet {
    let s = settings.as_object().cloned().unwrap_or_default();
    let num = |k: &str, lo: f64, hi: f64, d: f64| s.get(k).and_then(Value::as_f64).filter(|v| v.is_finite()).map_or(d, |v| v.clamp(lo, hi));
    let preset = |table: &[(&str, f64, f64)], k: &str, d: &str| -> Option<(f64, f64)> {
        let name = s.get(k).and_then(Value::as_str).unwrap_or(d);
        if name == "custom" { None } else { Some(table.iter().find(|(n, ..)| *n == name).or_else(|| table.iter().find(|(n, ..)| *n == d)).map(|(_, w, h)| (*w, *h)).unwrap_or((0.0, 0.0))) }
    };
    let (pw, ph) = preset(PAGES, "page", "letter").unwrap_or_else(|| (num("pageW", 50.0, 1500.0, 215.9), num("pageH", 50.0, 1500.0, 279.4)));
    let (cw, ch) = preset(CARDS, "card", "standard").unwrap_or_else(|| (num("cardW", 20.0, 300.0, 63.0), num("cardH", 20.0, 300.0, 88.0)));
    let (short, long) = (pw.min(ph), pw.max(ph));
    let (page_w, page_h) = if s.get("landscape") == Some(&Value::Bool(true)) { (long, short) } else { (short, long) };
    let bleed = num("bleed", 0.0, 5.0, 1.0);
    let (gap_x, gap_y) = (num("gapX", 0.0, 50.0, 0.0), num("gapY", 0.0, 50.0, 0.0));
    let fit = |room: f64, cell: f64, gap: f64| ((room - 2.0 * SHEET_MARGIN + gap) / (cell + gap)).floor().max(0.0) as i64;
    // A whole number, as JavaScript's Number.isInteger sees it (4.0 is 4).
    let whole = |v: &Value| v.as_f64().filter(|n| n.fract() == 0.0).map(|n| n as i64);
    let given = |k: &str| s.get(k).and_then(whole).filter(|n| (1..=20).contains(n));
    let cols = given("columns").unwrap_or_else(|| fit(page_w, cw + 2.0 * bleed, gap_x));
    let rows = given("rows").unwrap_or_else(|| fit(page_h, ch + 2.0 * bleed, gap_y));
    let per = cols * rows;
    let mut skipped: Vec<i64> = s.get("skip").and_then(Value::as_array).into_iter().flatten().filter_map(whole).filter(|i| (0..per).contains(i)).collect();
    skipped.sort_unstable();
    skipped.dedup();
    // Existing saved projects/profiles that omitted `dfcBacks` or `dfcOwnSheet` keep the legacy
    // fallbacks (`Behind`, `false`) so saved layouts never shift. New projects/profiles explicitly
    // initialize `dfcBacks: "pair"` and `dfcOwnSheet: true` on creation.
    let dfc_backs = match s.get("dfcBacks").and_then(Value::as_str) {
        Some("beside") => DfcBacks::Beside,
        Some("both") => DfcBacks::Both,
        Some("pair") => DfcBacks::Pair,
        _ => DfcBacks::Behind,
    };
    let dfc_own_sheet = s.get("dfcOwnSheet") == Some(&Value::Bool(true));
    Sheet { cols, rows, slots: (per - skipped.len() as i64).max(0), dfc_backs, dfc_own_sheet, page: (page_w, page_h), pitch: (cw + 2.0 * bleed + gap_x, ch + 2.0 * bleed + gap_y) }
}

fn clean_title(v: Option<&Value>) -> String {
    v.and_then(|n| text(n, MAX_TITLE)).unwrap_or_else(|| "Untitled proxies".into())
}

// ── storing ─────────────────────────────────────────────────────────────────

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    name: String,
    doc: String,
    copies: i64,
    version: i64,
    visibility: String,
    share_token: Option<String>,
    deck_id: Option<String>,
    status: String,
    done_at: Option<String>,
    created_at: String,
    updated_at: String,
}

impl Row {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id, "name": self.name, "copies": self.copies, "version": self.version,
            "visibility": self.visibility, "share_token": self.share_token, "deck_id": self.deck_id,
            "status": self.status, "done_at": self.done_at,
            "created_at": self.created_at, "updated_at": self.updated_at,
            "doc": serde_json::from_str::<Value>(&self.doc).unwrap_or_else(|_| json!({})),
        })
    }
}

const COLUMNS: &str = "id, name, doc, copies, version, visibility, share_token, deck_id, status, done_at, created_at, updated_at";

/// Where a project stands.
pub const STATUSES: &[&str] = &["in_progress", "done"];

async fn row(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Option<Row>> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_projects WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_optional(pool).await?)
}

#[derive(sqlx::FromRow)]
struct ListRow {
    id: String,
    name: String,
    copies: i64,
    version: i64,
    visibility: String,
    share_token: Option<String>,
    deck_id: Option<String>,
    status: String,
    done_at: Option<String>,
    created_at: String,
    updated_at: String,
    lines: i64,
    reprints: i64,
    for_reprints: bool,
    cover: Option<String>,
    printed: i64,
    last_printed: Option<String>,
}

/// The account's projects, newest first, without their documents: each one's line count and its
/// first picture (for the tile) come from SQLite, so a long list doesn't parse every document here.
pub async fn list(pool: &SqlitePool, owner: &str) -> AppResult<Vec<Value>> {
    let rows: Vec<ListRow> = sqlx::query_as(
        "SELECT p.id, p.name, p.copies, p.version, p.visibility, p.share_token, p.deck_id, p.status, p.done_at, p.created_at, p.updated_at,
                COALESCE(json_array_length(p.doc, '$.cards'), 0) AS lines,
                COALESCE((
                    SELECT SUM(
                        CASE
                            WHEN json_type(c.value, '$.reprints') IS NOT 'array' THEN 0
                            WHEN json_type(c.value, '$.backName') IS NOT 'text' THEN json_array_length(c.value, '$.reprints')
                            WHEN json_extract(p.doc, '$.settings.dfcBacks') IN ('both', 'pair') THEN (
                                SELECT COUNT(DISTINCT CASE WHEN instr(r.value, ':') > 0 THEN substr(r.value, 1, instr(r.value, ':') - 1) ELSE r.value END)
                                FROM json_each(c.value, '$.reprints') r
                                WHERE instr(r.value, ':') = 0 OR r.value LIKE '%:front'
                            ) + (
                                SELECT COUNT(DISTINCT CASE WHEN instr(r.value, ':') > 0 THEN substr(r.value, 1, instr(r.value, ':') - 1) ELSE r.value END)
                                FROM json_each(c.value, '$.reprints') r
                                WHERE instr(r.value, ':') = 0 OR r.value LIKE '%:two_sided' OR r.value LIKE '%:back'
                            )
                            WHEN json_extract(p.doc, '$.settings.dfcBacks') = 'beside' THEN (
                                SELECT COUNT(DISTINCT CASE WHEN instr(r.value, ':') > 0 THEN substr(r.value, 1, instr(r.value, ':') - 1) ELSE r.value END)
                                FROM json_each(c.value, '$.reprints') r
                                WHERE instr(r.value, ':') = 0 OR r.value LIKE '%:front' OR r.value LIKE '%:two_sided'
                            ) + (
                                SELECT COUNT(DISTINCT CASE WHEN instr(r.value, ':') > 0 THEN substr(r.value, 1, instr(r.value, ':') - 1) ELSE r.value END)
                                FROM json_each(c.value, '$.reprints') r
                                WHERE instr(r.value, ':') = 0 OR r.value LIKE '%:back' OR r.value LIKE '%:two_sided'
                            )
                            ELSE (
                                SELECT COUNT(DISTINCT CASE WHEN instr(r.value, ':') > 0 THEN substr(r.value, 1, instr(r.value, ':') - 1) ELSE r.value END)
                                FROM json_each(c.value, '$.reprints') r
                            )
                        END
                    )
                    FROM json_each(p.doc, '$.cards') c
                ), 0) AS reprints,
                json_type(p.doc, '$.forReprints') IS 'true' AS for_reprints,
                (SELECT json_object('name', json_extract(value, '$.name'), 'front', json(json_extract(value, '$.front')))
                 FROM json_each(p.doc, '$.cards') WHERE json_type(value, '$.front') = 'object' ORDER BY key LIMIT 1) AS cover,
                (SELECT COUNT(*) FROM print_log l WHERE l.owner_id = p.owner_id AND l.project_id = p.id AND l.mode != 'alignment') AS printed,
                (SELECT MAX(printed_at) FROM print_log l WHERE l.owner_id = p.owner_id AND l.project_id = p.id AND l.mode != 'alignment') AS last_printed
         FROM print_projects p WHERE p.owner_id = ? ORDER BY p.updated_at DESC, p.id",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id, "name": r.name, "copies": r.copies, "version": r.version, "visibility": r.visibility,
                "share_token": r.share_token, "deck_id": r.deck_id, "status": r.status, "done_at": r.done_at,
                "created_at": r.created_at, "updated_at": r.updated_at,
                "lines": r.lines, "reprints": r.reprints, "for_reprints": r.for_reprints, "cover": r.cover.and_then(|c| serde_json::from_str::<Value>(&c).ok()).unwrap_or(Value::Null),
                "printed": r.printed, "last_printed": r.last_printed,
            })
        })
        .collect())
}

/// Mark a project in progress or done.
pub async fn set_status(pool: &SqlitePool, owner: &str, id: &str, status: &str) -> AppResult<Value> {
    if !STATUSES.contains(&status) {
        return Err(bad("status: in_progress or done"));
    }
    let done_at = (status == "done").then(now);
    let changed = sqlx::query("UPDATE print_projects SET status = ?, done_at = CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(done_at, ?) END WHERE id = ? AND owner_id = ?")
        .bind(status)
        .bind(&done_at)
        .bind(&done_at)
        .bind(id)
        .bind(owner)
        .execute(pool)
        .await?
        .rows_affected();
    if changed == 0 {
        return Err(AppError::NotFound("print project"));
    }
    let (status, done_at): (String, Option<String>) = sqlx::query_as("SELECT status, done_at FROM print_projects WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_one(pool).await?;
    Ok(json!({"status": status, "done_at": done_at}))
}

/// The MPC Autofill images a document names (fronts, backs, the card back), once each.
fn mpc_images(doc: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |img: &Value| {
        if img["src"] == "mpc"
            && let Some(id) = img["id"].as_str()
            && !out.iter().any(|x| x == id)
        {
            out.push(id.to_string());
        }
    };
    for c in doc["cards"].as_array().into_iter().flatten() {
        add(&c["front"]);
        add(&c["back"]);
    }
    add(&doc["back"]);
    out
}

/// How many accounts use each of `ids` in a project: "most picked" for the picker.
pub async fn picks(pool: &SqlitePool, ids: &[String]) -> AppResult<std::collections::HashMap<String, i64>> {
    if ids.is_empty() {
        return Ok(Default::default());
    }
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT u.image_id, COUNT(DISTINCT p.owner_id) FROM print_image_uses u JOIN print_projects p ON p.id = u.project_id
         WHERE u.image_id IN (SELECT value FROM json_each(?)) GROUP BY u.image_id",
    )
    .bind(json!(ids).to_string())
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().collect())
}

/// One project with its document, the numbers it follows as they are now (gear.rs).
pub async fn read(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Value> {
    let mut p = row(pool, owner, id).await?.ok_or(AppError::NotFound("print project"))?.to_json();
    if let Some(settings) = p["doc"]["settings"].as_object_mut()
        && gear::LIVE_KEYS.iter().any(|(_, k)| settings.get(*k) == Some(&json!(true)))
    {
        gear::read(pool, owner).await?.bring_up_to_date(settings);
    }
    Ok(p)
}

/// Makes a project use its profile's printer, paper and cutter numbers as they are now, instead of
/// the copy it was made with. False when it did already.
pub async fn use_current_numbers(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<bool> {
    let p = read(pool, owner, id).await?;
    let mut doc = p["doc"].clone();
    let account = gear::read(pool, owner).await?;
    let settings = doc["settings"].as_object_mut().ok_or_else(|| bad("This project has no settings."))?;
    if !settings.get("profileId").and_then(Value::as_str).is_some_and(|id| account.profiles.iter().any(|p| p.id == id)) {
        return Err(bad("This project uses no print profile: they choose one in its Layout, Profiles."));
    }
    if gear::LIVE_KEYS.iter().all(|(_, k)| settings.get(*k) == Some(&json!(true))) {
        return Ok(false);
    }
    for (_, k) in gear::LIVE_KEYS {
        settings.insert(k.into(), json!(true));
    }
    account.bring_up_to_date(settings);
    save(pool, owner, id, p["name"].as_str().unwrap_or("Proxies"), &doc, p["copies"].as_i64().unwrap_or(0), Base::Version(p["version"].as_i64().unwrap_or(0)), None).await?;
    Ok(true)
}

/// Prints a project with this profile, as Use does in its Layout (LayoutPanel.tsx `onProfile`): the
/// profile's settings and its numbers as they are now, keeping the order the cards print in, the
/// slots left empty and whether calibration sheets print corrected. False when it did already.
pub async fn use_profile(pool: &SqlitePool, owner: &str, id: &str, profile: &str) -> AppResult<bool> {
    let p = read(pool, owner, id).await?;
    let mut doc = p["doc"].clone();
    let account = gear::read(pool, owner).await?;
    let from = account.profiles.iter().find(|x| x.id == profile).ok_or(AppError::NotFound("print profile"))?;
    if from.id.len() > 32 {
        return Err(bad("A project can't name that profile: they choose it in its Layout, Profiles."));
    }
    let mut next = account.settings(from);
    for k in ["sort", "skip", "calibrationCorrected"] {
        match doc["settings"].get(k) {
            Some(v) => next.insert(k.into(), v.clone()),
            None => next.remove(k),
        };
    }
    next.insert("profileId".into(), json!(from.id));
    for (_, k) in gear::LIVE_KEYS {
        next.insert(k.into(), json!(true));
    }
    account.bring_up_to_date(&mut next);
    doc["settings"] = Value::Object(next);
    let (doc, copies) = clean_doc(&doc)?;
    if doc["settings"] == p["doc"]["settings"] {
        return Ok(false);
    }
    save(pool, owner, id, p["name"].as_str().unwrap_or("Proxies"), &doc, copies, Base::Version(p["version"].as_i64().unwrap_or(0)), None).await?;
    Ok(true)
}

/// What a save says it was made from.
pub enum Base {
    /// A new project with this id (made by the client); sent again with the same content, it
    /// answers with the project as it is.
    New,
    /// An edit of this version.
    Version(i64),
    /// An edit of this version that also requires the project to still be `in_progress` inside
    /// the write transaction (used by MCP's `set_print_project_art`).
    InProgress(i64),
    /// Cards added at the end of this version (the MCP's add_to_print_project): also refused when
    /// the project was marked done or printed since the caller checked, when its print log (test
    /// sheets aside) is no longer `logs` ([`log_key`]).
    Append { version: i64, logs: String },
    /// Card lines taken out or their counts changed at this version (the MCP's
    /// remove_from_print_project): refused, as `Append`, when the project was marked done or
    /// printed since the caller checked; the op is recorded with the save, so a retry finds it.
    Lines { version: i64, logs: String, op: LinesOp },
}

/// The op a `Base::Lines` save records in `print_project_ops`.
pub struct LinesOp {
    pub op_id: String,
    pub asked: String,
    pub summary: String,
}

/// Refused (a conflict saying `refusal`) when the project is no longer in progress, or has another
/// number of print log entries (test sheets aside) than the caller saw.
async fn check_unchanged(tx: &mut Transaction<'_, Sqlite>, owner: &str, id: &str, logs: &str, refusal: &str) -> AppResult<()> {
    let status: String = sqlx::query_scalar("SELECT status FROM print_projects WHERE id = ? AND owner_id = ?")
        .bind(id)
        .bind(owner)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(AppError::NotFound("print project"))?;
    if status != "in_progress" || log_key(&printed_rows(&mut **tx, owner, id).await?) != logs {
        return Err(AppError::Conflict(refusal.into()));
    }
    Ok(())
}

/// A project's print log entries (test sheets aside): id, page range and sheets, by id.
pub async fn printed_rows<'e, E: sqlx::SqliteExecutor<'e>>(e: E, owner: &str, id: &str) -> AppResult<Vec<(String, Option<String>, i64)>> {
    Ok(sqlx::query_as("SELECT id, pages, sheets FROM print_log WHERE owner_id = ? AND project_id = ? AND mode != 'alignment' ORDER BY id").bind(owner).bind(id).fetch_all(e).await?)
}

/// The print log as a caller saw it: an entry added, removed or replaced since (the same number
/// of entries, another sheet printed) is a change.
pub fn log_key(rows: &[(String, Option<String>, i64)]) -> String {
    rows.iter().map(|(id, pages, sheets)| format!("{id}\u{1f}{}\u{1f}{sheets}", pages.as_deref().unwrap_or(""))).collect::<Vec<_>>().join("\u{1e}")
}

/// Save a project: make it, or replace its name and document. Returns it as stored.
pub async fn save(pool: &SqlitePool, owner: &str, id: &str, name: &str, doc: &Value, copies: i64, base: Base, deck_id: Option<&str>) -> AppResult<Value> {
    // The write lock from the start: the version check and the write can't interleave with another
    // save (a deferred transaction that read first would fail with SQLITE_BUSY_SNAPSHOT instead).
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let saved = save_in(&mut tx, owner, id, name, doc, copies, base, deck_id).await?;
    crate::scan_mpc::prune_unreferenced(&mut *tx).await?;
    tx.commit().await?;
    Ok(saved)
}

/// [`save`] inside a transaction that holds the write lock. An error leaves the transaction to be
/// dropped, never committed; before committing, the caller prunes images no project uses any more.
#[allow(clippy::too_many_arguments)]
async fn save_in(tx: &mut Transaction<'_, Sqlite>, owner: &str, id: &str, name: &str, doc: &Value, copies: i64, base: Base, deck_id: Option<&str>) -> AppResult<Value> {
    if !is_project_id(id) {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    let at = now();
    let text = doc.to_string();
    let current: Option<(String, i64, String, String)> =
        sqlx::query_as("SELECT owner_id, version, name, doc FROM print_projects WHERE id = ?").bind(id).fetch_optional(&mut **tx).await?;
    let mut op_record = None;
    let base = match base {
        Base::InProgress(version) => {
            let status: Option<String> = sqlx::query_scalar("SELECT status FROM print_projects WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut **tx).await?;
            let status = status.ok_or(AppError::NotFound("print project"))?;
            if status != "in_progress" {
                return Err(AppError::Conflict("This project was marked done while artwork was being looked up. Nothing was changed; read it again first.".into()));
            }
            Base::Version(version)
        }
        Base::Lines { version, logs, op } => {
            op_record = Some(op);
            check_unchanged(tx, owner, id, &logs, "This project was marked done or printed while the change was being checked. Nothing was changed; read it again and decide again.").await?;
            Base::Version(version)
        }
        Base::Append { version, logs } => {
            check_unchanged(tx, owner, id, &logs, "This project was marked done or printed while the cards were being looked up. Nothing was added; read it again and decide again.").await?;
            Base::Version(version)
        }
        b => b,
    };
    match (current, base) {
        (Some((o, ..)), _) if o != owner => return Err(AppError::NotFound("print project")),
        // A first save sent again (its answer was lost) finds its project as it left it: nothing to
        // make or change. Anything else under that id is another project.
        (Some((_, _, was_name, was_doc)), Base::New) => {
            if was_name != name || was_doc != text {
                return Err(AppError::Conflict("A project with this id already exists.".into()));
            }
        }
        (Some((_, version, ..)), Base::Version(v)) if v != version => {
            return Err(AppError::Conflict(format!("This project was changed somewhere else (it is at version {version}, this copy is version {v}). Load it again to keep working.")));
        }
        (Some(_), Base::Version(v)) => {
            sqlx::query("UPDATE print_projects SET name = ?, doc = ?, copies = ?, version = version + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND version = ?")
                .bind(name)
                .bind(&text)
                .bind(copies)
                .bind(&at)
                .bind(id)
                .bind(owner)
                .bind(v)
                .execute(&mut **tx)
                .await?;
        }
        (None, Base::Version(_)) => return Err(AppError::NotFound("print project")),
        (_, Base::InProgress(_) | Base::Append { .. } | Base::Lines { .. }) => unreachable!("InProgress, Append and Lines are Version by here"),
        (None, Base::New) => {
            let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM print_projects WHERE owner_id = ?").bind(owner).fetch_one(&mut **tx).await?;
            if n >= MAX_PROJECTS {
                return Err(bad(format!("You have {MAX_PROJECTS} print projects, the most an account keeps. Delete one first.")));
            }
            sqlx::query("INSERT INTO print_projects (id, owner_id, name, doc, copies, deck_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
                .bind(id)
                .bind(owner)
                .bind(name)
                .bind(&text)
                .bind(copies)
                .bind(deck_id)
                .bind(&at)
                .bind(&at)
                .execute(&mut **tx)
                .await?;
        }
    }
    // The images it uses, for "most picked".
    sqlx::query("DELETE FROM print_image_uses WHERE project_id = ?").bind(id).execute(&mut **tx).await?;
    for image in mpc_images(doc) {
        sqlx::query("INSERT OR IGNORE INTO print_image_uses (project_id, image_id) VALUES (?, ?)").bind(id).bind(image).execute(&mut **tx).await?;
    }
    // Read back inside the transaction: the answer is this save, not one made just after it.
    let saved: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_projects WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut **tx).await?;
    if let Some(op) = op_record {
        // The same op_id saved meanwhile by another call: that call's change stands, this one goes.
        let made = sqlx::query("INSERT INTO print_project_ops (owner_id, op_id, project_id, asked, version, summary, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
            .bind(owner)
            .bind(&op.op_id)
            .bind(id)
            .bind(&op.asked)
            .bind(saved.version)
            .bind(&op.summary)
            .bind(&at)
            .execute(&mut **tx)
            .await?
            .rows_affected();
        if made == 0 {
            return Err(AppError::Conflict("That op_id was saved by another call meanwhile. Nothing was changed; read it again.".into()));
        }
    }
    Ok(saved.to_json())
}

pub async fn delete(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<bool> {
    let mut tx = pool.begin().await?;
    let deleted = sqlx::query("DELETE FROM print_projects WHERE id = ? AND owner_id = ?").bind(id).bind(owner).execute(&mut *tx).await?.rows_affected() > 0;
    if deleted {
        sqlx::query("DELETE FROM print_project_ops WHERE project_id = ? AND owner_id = ?").bind(id).bind(owner).execute(&mut *tx).await?;
        crate::scan_mpc::prune_unreferenced(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(deleted)
}

async fn list_route(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Value>> {
    Ok(Json(json!({"projects": list(&st.pool, &user.id).await?, "max": MAX_PROJECTS})))
}

async fn get_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    Ok(Json(read(&st.pool, &user.id, &id).await?))
}

#[derive(Deserialize)]
struct PutBody {
    name: Option<Value>,
    doc: Value,
    /// The version this copy was made from; 0 for a new project.
    version: i64,
    #[serde(default)]
    deck_id: Option<String>,
}

async fn put_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<PutBody>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let (doc, copies) = clean_doc(&body.doc)?;
    let name = clean_title(body.name.as_ref());
    let base = if body.version <= 0 { Base::New } else { Base::Version(body.version) };
    let deck = body.deck_id.filter(|d| d.len() <= 64);
    let saved = save(&st.pool, &user.id, &id, &name, &doc, copies, base, deck.as_deref()).await?;
    queue_images(&st, &user.id, &id).await;
    Ok(Json(saved))
}

/// A saved project's MPC images, for the scanner to know these proxies by their art (scan_mpc.rs).
/// Best effort: the project is saved whatever happens here.
async fn queue_images(st: &AppState, owner: &str, id: &str) {
    if !st.cfg.scan_mpc {
        return;
    }
    // Read from the project as stored, in one statement: a row is made only while the project
    // (and its account) is still there.
    match crate::scan_mpc::enqueue_project(&st.pool, owner, id).await {
        Ok(0) => {}
        Ok(_) => crate::scan_mpc::nudge(),
        Err(e) => tracing::warn!(error = %format!("{e:#}"), "couldn't queue a print project's MPC images for the scanner"),
    }
}

#[derive(Deserialize)]
struct PutSeveralBody {
    projects: Vec<SeveralProject>,
}

#[derive(Deserialize)]
struct SeveralProject {
    id: String,
    name: Option<Value>,
    doc: Value,
    /// As [`PutBody`]: 0 for a new project.
    version: i64,
    /// Refuse when it's done or has been printed: cards added now would change a sheet on paper.
    #[serde(default)]
    unprinted: bool,
}

/// Save several projects together, or none of them: cards marked to reprint go into one project
/// as their marks come off the others, so a card is never in both and never in neither. Each names
/// the version it was made from, as a save of one does; any that has changed refuses them all.
async fn put_several_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<PutSeveralBody>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    if body.projects.is_empty() || body.projects.len() > MAX_TOGETHER {
        return Err(bad(format!("projects: 1 to {MAX_TOGETHER} at a time")));
    }
    let mut clean = Vec::with_capacity(body.projects.len());
    for p in &body.projects {
        let (doc, copies) = clean_doc(&p.doc)?;
        clean.push((p, clean_title(p.name.as_ref()), doc, copies));
    }
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut saved = Vec::with_capacity(clean.len());
    for (p, name, doc, copies) in &clean {
        let base = if p.version <= 0 { Base::New } else { Base::Version(p.version) };
        if p.unprinted && p.version > 0 {
            check_unchanged(&mut tx, &user.id, &p.id, "", "That project was marked done or printed meanwhile. Nothing was changed; pick another one.").await?;
        }
        saved.push(save_in(&mut tx, &user.id, &p.id, name, doc, *copies, base, None).await?);
    }
    crate::scan_mpc::prune_unreferenced(&mut *tx).await?;
    tx.commit().await?;
    for p in &body.projects {
        queue_images(&st, &user.id, &p.id).await;
    }
    Ok(Json(json!({"projects": saved})))
}

async fn delete_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    if !delete(&st.pool, &user.id, &id).await? {
        return Err(AppError::NotFound("print project"));
    }
    Ok(Json(json!({"deleted": id})))
}

// ── sharing ─────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ShareBody {
    visibility: String,
    #[serde(default)]
    reset_link: bool,
    /// The version the sharer is looking at: sharing an older one than is saved, or a newer one
    /// not yet saved, is refused (409), so what's published is what they saw.
    #[serde(default)]
    version: Option<i64>,
}

fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Share a project (or stop): its visibility, and a new link when asked (the old one ends). With
/// `version`, only that saved version may be shared. The token is read and written in one write
/// transaction, so a share racing a reset can't bring back the link the reset ended.
pub async fn share(pool: &SqlitePool, owner: &str, id: &str, visibility: &str, reset_link: bool, version: Option<i64>) -> AppResult<Value> {
    if !["private", "link", "public"].contains(&visibility) {
        return Err(bad("visibility: private, link or public"));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let found: Option<(Option<String>, i64)> =
        sqlx::query_as("SELECT share_token, version FROM print_projects WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *tx).await?;
    let (current, at) = found.ok_or(AppError::NotFound("print project"))?;
    if let Some(v) = version
        && v != at
        && visibility != "private"
    {
        return Err(AppError::Conflict(format!("This project has changes not saved yet (saved version {at}, this copy {v}). Let it save, then share it.")));
    }
    let token = match (current, reset_link) {
        (Some(t), false) => Some(t),
        (None, false) if visibility == "private" => None,
        _ => Some(new_token()),
    };
    sqlx::query("UPDATE print_projects SET visibility = ?, share_token = ? WHERE id = ? AND owner_id = ?").bind(visibility).bind(&token).bind(id).bind(owner).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"visibility": visibility, "share_token": token}))
}

async fn share_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<ShareBody>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(share(&st.pool, &user.id, &id, &body.visibility, body.reset_link, body.version).await?))
}

#[derive(Deserialize)]
struct StatusBody {
    status: String,
}

async fn status_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<StatusBody>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(set_status(&st.pool, &user.id, &id, &body.status).await?))
}

#[derive(Deserialize)]
struct BatchesQuery {
    #[serde(default)]
    sets: Option<i64>,
}

/// The batches recorded from a project, and what `sets` more (default one) would add.
async fn batches_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, axum::extract::Query(q): axum::extract::Query<BatchesQuery>) -> AppResult<Json<Value>> {
    let preview = batch::preview(&st.pool, &user.id, &id, q.sets.unwrap_or(1), &[], None).await?;
    Ok(Json(json!({"batches": batch::list(&st.pool, &user.id, &id).await?, "preview": preview})))
}

#[derive(Deserialize)]
struct BatchBody {
    batch_id: String,
    sets: i64,
    #[serde(default)]
    container_id: Option<String>,
    /// The saved version the person checked: a project changed since is refused (409).
    version: i64,
    /// The batches already recorded that the person saw: one recorded since is refused (409).
    seen: i64,
}

async fn record_batch_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<BatchBody>) -> AppResult<Json<Value>> {
    st.limits.collection_writes.check_user(&user)?;
    let (receipt, replayed) = batch::record(&st.pool, &user.id, &id, &body.batch_id, body.sets, body.container_id.as_deref(), Some(body.version), body.seen, &[]).await?;
    Ok(Json(json!({"batch": receipt, "replayed": replayed})))
}

fn has_custom_face(card: &Value) -> bool {
    card["front"]["src"] == "custom" || card["back"]["src"] == "custom"
}

/// Whether a line's word is the card's own: its catalog name or type, whole or one part's
/// ("Delver of Secrets" of "Delver of Secrets // Insectile Aberration").
fn is_catalogs(word: &str, catalog: &str) -> bool {
    word.eq_ignore_ascii_case(catalog) || catalog.split(" // ").any(|part| word.eq_ignore_ascii_case(part))
}

/// A real card's own words, for a line whose saved ones may be its owner's.
struct CatalogWords {
    name: String,
    type_line: String,
    back_name: Option<String>,
}

/// The real card behind each line, by oracle id.
async fn catalog_words(pool: &SqlitePool, doc: &Value) -> AppResult<HashMap<String, CatalogWords>> {
    let ids: Vec<&str> = doc["cards"].as_array().into_iter().flatten().filter_map(|c| c["oracleId"].as_str()).collect();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(String, String, String, Option<String>)> =
        sqlx::query_as("SELECT oracle_id, name, type_line, json_extract(faces, '$[1].name') FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")
            .bind(json!(ids).to_string())
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().map(|(id, name, type_line, back_name)| (id, CatalogWords { name, type_line, back_name })).collect())
}

/// A shared project as anyone may read it: names through the public text filter (links out of
/// a public one), upload file names left out (they can say more than the owner meant), the
/// owner by handle only. A private project, a disabled owner or an unknown token is a 404.
pub async fn shared(pool: &SqlitePool, token: &str) -> AppResult<Value> {
    if token.is_empty() || token.len() > 64 || !token.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::NotFound("print project"));
    }
    let found: Option<(String, String, String, i64, String, Option<String>)> = sqlx::query_as(
        "SELECT p.name, p.doc, p.visibility, p.copies, p.updated_at, u.handle FROM print_projects p JOIN users u ON u.id = p.owner_id
         WHERE p.share_token = ? AND p.visibility IN ('link', 'public') AND u.disabled_at IS NULL",
    )
    .bind(token)
    .fetch_optional(pool)
    .await?;
    let (name, doc, visibility, copies, updated_at, handle) = found.ok_or(AppError::NotFound("print project"))?;
    let links = visibility == "public";
    let shown = |s: &str| crate::moderation::text::public(s, links);
    let mut doc: Value = serde_json::from_str(&doc).unwrap_or_else(|_| json!({}));
    // A picture's words are the owner's too (MPC Autofill's file name and source, a printing's set
    // and number are saved as sent): each goes through the filter, and an upload's file name goes.
    // An upload or custom card isn't shared at all: its key or private spec belongs to the owner,
    // so the face shows as the owner's own picture.
    let filter_image = |img: &mut Value| -> bool {
        if img["src"] == "upload" || img["src"] == "custom" {
            *img = Value::Null;
            return true;
        }
        if let Some(o) = img.as_object_mut() {
            for key in ["name", "source", "set", "number"] {
                if let Some(t) = o.get(key).and_then(Value::as_str).map(shown) {
                    o.insert(key.into(), json!(t));
                }
            }
            if let Some(tags) = o.get("tags").and_then(Value::as_array) {
                let tags: Vec<Value> = tags.iter().filter_map(Value::as_str).map(|t| json!(shown(t))).collect();
                o.insert("tags".into(), json!(tags));
            }
        }
        false
    };
    let catalog = catalog_words(pool, &doc).await?;
    if let Some(cards) = doc["cards"].as_array_mut() {
        for c in cards {
            // Private reprint progress belongs only to the owner and never leaks on shared links.
            if let Some(o) = c.as_object_mut() {
                o.remove("reprints");
                o.remove("reprint");
                o.remove("reprintPart");
                o.remove("besideFace");
                o.remove("from");
            }
            // A card named after an uploaded file, or a custom card, may hold private text that
            // should not leak through a shared project. A reskin's line carries the title and type
            // its owner typed, and keeps them when another picture replaces the custom one. Words
            // that aren't the real card's show as the real card's; naming none, as "Custom card".
            if let Some(real) = c["oracleId"].as_str().and_then(|id| catalog.get(id)) {
                if !c["name"].as_str().is_some_and(|n| is_catalogs(n, &real.name)) {
                    c["name"] = json!(real.name);
                }
                if c["type"].as_str().is_some_and(|t| !is_catalogs(t, &real.type_line)) {
                    c["type"] = json!(real.type_line);
                }
                if c["backName"].as_str().is_some_and(|n| !is_catalogs(n, &real.name)) {
                    c["backName"] = json!(real.back_name);
                }
            } else if has_custom_face(c) || c["nameFromFile"] == true {
                c["name"] = json!("Custom card");
                if let Some(o) = c.as_object_mut() {
                    o.remove("backName");
                    o.remove("type");
                }
            }
            for key in ["name", "backName", "type"] {
                if let Some(n) = c[key].as_str().map(shown) {
                    c[key] = json!(n);
                }
            }
            let mut hidden = Vec::new();
            if filter_image(&mut c["front"]) {
                hidden.push("front");
            }
            if c.get("back").is_some() && filter_image(&mut c["back"]) {
                hidden.push("back");
            }
            if !hidden.is_empty() {
                c["ownPicture"] = json!(hidden);
            }
        }
    }
    filter_image(&mut doc["back"]);
    if let Some(o) = doc.as_object_mut() {
        o.remove("forReprints");
    }
    // Yama's own settings only (an older document may hold others), words through the filter.
    if let Some(settings) = doc.get_mut("settings").and_then(Value::as_object_mut) {
        // The owner's print profile is theirs: its id would tie their shared projects together. So
        // are the numbers measured on their printer, paper and cutter: another's need their own.
        let theirs = |k: &str| k == "profileId" || gear::LIVE_KEYS.iter().any(|(g, live)| k == *live || g.keys().contains(&k));
        settings.retain(|k, _| SETTINGS.contains(&k.as_str()) && !theirs(k));
        for v in settings.values_mut() {
            if let Some(t) = v.as_str().map(shown) {
                *v = json!(t);
            }
        }
    }
    Ok(json!({"name": shown(&name), "doc": doc, "visibility": visibility, "copies": copies, "updated_at": updated_at, "handle": handle}))
}

async fn shared_route(State(st): State<AppState>, address: ClientAddress, Path(token): Path<String>) -> AppResult<Json<Value>> {
    st.limits.public_precons.check(&address_key(address.0))?;
    Ok(Json(shared(&st.pool, &token).await?))
}

/// The owner's public projects, for their profile: (token, name, copies, updated_at, cover).
pub async fn profile_projects(pool: &SqlitePool, owner: &str) -> AppResult<Vec<(String, String, i64, String)>> {
    Ok(sqlx::query_as(
        "SELECT share_token, name, copies, updated_at FROM print_projects
         WHERE owner_id = ? AND visibility = 'public' AND share_token IS NOT NULL ORDER BY updated_at DESC, id LIMIT 50",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?)
}

// ── the account's defaults: its default print profile ───────────────────────

/// What new projects start with: the default print profile's settings (profiles.rs), or null for Yama's.
async fn get_defaults(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Value>> {
    Ok(Json(json!({"settings": profiles::default_settings(&st.pool, &user.id).await?})))
}

#[derive(Deserialize)]
struct DefaultsBody {
    settings: Option<Value>,
}

async fn put_defaults(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<DefaultsBody>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let settings = match body.settings.filter(|s| !s.is_null()) {
        Some(s) => Some(clean_settings(Some(&s))?),
        None => None,
    };
    Ok(Json(json!({"settings": profiles::set_defaults(&st.pool, &user.id, settings).await?})))
}

// ── card lookups for the builder ────────────────────────────────────────────

/// One name to look up, with the printing it was written with, if any.
#[derive(Deserialize, Clone)]
pub struct Wanted {
    pub name: String,
    #[serde(default)]
    pub set: Option<String>,
    #[serde(default)]
    pub number: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Found {
    oracle_id: String,
    name: String,
    type_line: String,
    cmc: f64,
    colors: String,
    layout: Option<String>,
    back_name: Option<String>,
    has_back: bool,
    default_printing: Option<String>,
}

/// What Yama knows about each name: its card (real cards before tokens of the same name), the
/// back face of a card with two pictures, and the printing the line named (else Scryfall's own
/// pick). Unknown names come back with `found: false`; they can still print from an upload or an
/// MPC Autofill scan of a custom card.
pub async fn resolve(pool: &SqlitePool, wanted: &[Wanted]) -> AppResult<Vec<Value>> {
    let mut out = Vec::with_capacity(wanted.len());
    for w in wanted {
        let name = w.name.trim();
        let front = name.split(" // ").next().unwrap_or(name).trim();
        let found: Option<Found> = if name.is_empty() || name.chars().count() > MAX_NAME {
            None
        } else {
            sqlx::query_as(
                "SELECT c.oracle_id, c.name, c.type_line, c.cmc, c.colors, c.layout,
                        json_extract(c.faces, '$[1].name') AS back_name, c.back_image_normal IS NOT NULL AS has_back, c.default_printing
                 FROM card_names n JOIN cards c ON c.oracle_id = n.oracle_id
                 WHERE n.name = ? OR n.name = ?
                 ORDER BY c.type_line LIKE 'Token%', c.name = ? DESC, json_extract(c.legalities, '$.commander') IS NOT 'legal'
                 LIMIT 1",
            )
            .bind(name)
            .bind(front)
            .bind(name)
            .fetch_optional(pool)
            .await?
        };
        let Some(f) = found else {
            out.push(json!({"name": name, "found": false}));
            continue;
        };
        // The printing the line named, in English, else Scryfall's pick for the card.
        let mut printing: Option<(String, String, String)> = None;
        if let (Some(set), Some(number)) = (w.set.as_deref(), w.number.as_deref()) {
            printing = sqlx::query_as(
                "SELECT scryfall_id, set_code, collector_number FROM printings WHERE oracle_id = ? AND set_code = ? AND collector_number = ? ORDER BY lang = 'en' DESC LIMIT 1",
            )
            .bind(&f.oracle_id)
            .bind(set.to_lowercase())
            .bind(number)
            .fetch_optional(pool)
            .await?;
        }
        if printing.is_none()
            && let Some(id) = &f.default_printing
        {
            printing = sqlx::query_as("SELECT scryfall_id, set_code, collector_number FROM printings WHERE scryfall_id = ?").bind(id).fetch_optional(pool).await?;
        }
        let token = f.type_line.starts_with("Token") || matches!(f.layout.as_deref(), Some("token" | "double_faced_token" | "emblem"));
        // Two pictures: a transforming or modal card, a double-faced token, a reversible card.
        let back = f.has_back.then_some(f.back_name).flatten();
        out.push(json!({
            "name": name, "found": true, "oracle_id": f.oracle_id, "card": f.name, "type": f.type_line, "mv": f.cmc,
            "colors": f.colors, "layout": f.layout, "token": token, "back_name": back,
            "printing": printing.map(|(id, set, number)| json!({"id": id, "set": set, "number": number})),
        }));
    }
    Ok(out)
}

#[derive(Deserialize)]
struct ResolveBody {
    cards: Vec<Wanted>,
}

async fn resolve_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<ResolveBody>) -> AppResult<Json<Value>> {
    if body.cards.len() > MAX_RESOLVE {
        return Err(bad(format!("At most {MAX_RESOLVE} names at once.")));
    }
    st.limits.print_lookups.check_user(&user)?;
    Ok(Json(json!({"cards": resolve(&st.pool, &body.cards).await?})))
}

/// A card's printings in English, newest first, for the picture picker: what each looks like
/// (frame, border, promo) so a plain one and a special one are told apart.
pub async fn printings(pool: &SqlitePool, oracle_id: &str) -> AppResult<Vec<Value>> {
    type P = (String, String, String, String, Option<String>, Option<String>, Option<String>, Option<i64>, Option<String>, Option<String>, Option<String>, Option<i64>);
    let rows: Vec<P> = sqlx::query_as(
        "SELECT scryfall_id, set_code, set_name, collector_number, released_at, image_normal, back_image_normal, digital,
                promo_types, frame_effects, border_color, full_art
         FROM printings WHERE oracle_id = ? AND lang = 'en' ORDER BY released_at DESC, set_code, collector_number LIMIT 400",
    )
    .bind(oracle_id)
    .fetch_all(pool)
    .await?;
    let list = |s: Option<String>| s.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or_else(|| json!([]));
    Ok(rows
        .into_iter()
        .map(|(id, set, set_name, number, released, image, back, digital, promo, frame, border, full_art)| {
            json!({
                "id": id, "set": set, "set_name": set_name, "number": number, "released": released,
                "image": image.filter(|u| u.starts_with("https://cards.scryfall.io/")),
                "back_image": back.filter(|u| u.starts_with("https://cards.scryfall.io/")),
                "digital": digital == Some(1), "promo_types": list(promo), "frame_effects": list(frame),
                "border": border, "full_art": full_art == Some(1),
            })
        })
        .collect())
}

async fn printings_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(oracle_id): Path<String>) -> AppResult<Json<Value>> {
    if !is_scryfall_id(&oracle_id) {
        return Err(AppError::NotFound("card"));
    }
    st.limits.print_lookups.check_user(&user)?;
    Ok(Json(json!({"printings": printings(&st.pool, &oracle_id).await?})))
}
