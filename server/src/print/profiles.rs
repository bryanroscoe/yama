//! Print profiles: named sheet settings for a printer and its paper, with the printer's own
//! settings in the owner's words (Bryan, 7 Dec 2026: "store and save printing profiles ... guides
//! and settings that I can save for prints ... as well as printer settings"). One may be the
//! account's default, which new projects start with; the defaults saved before profiles became
//! "My defaults" (migration 0112). Its numbers belong to the printer, paper and cutter it names
//! (gear.rs, 28 Dec 2026): this reads and writes them through the profile, in the shape profiles
//! had before, and checks the sheets that go in their logs.

use super::gear::{self, Account, Added, Ids};
use super::{bad, clean_settings, text};
use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{Path, State};
use axum::{Json, Router};
use serde_json::{Map, Value, json};
use sqlx::SqlitePool;

/// Profiles one account may keep.
pub const MAX_PROFILES: usize = 50;
const NAME_MAX: usize = 80;
const PRINTER_MAX: usize = 120;
const NOTES_MAX: usize = 2000;

pub fn router() -> Router<AppState> {
    use axum::routing::get;
    Router::new()
        .route("/api/print/profiles", get(list_route))
        .route("/api/print/profiles/{id}", axum::routing::put(put_route).patch(patch_route).delete(delete_route))
        .route("/api/print/profiles/{id}/calibration", axum::routing::post(add_calibration_route))
        .route("/api/print/profiles/{id}/calibration/{record}", axum::routing::put(skip_calibration_route).delete(remove_calibration_route))
        .route("/api/print/profiles/{id}/cuts", axum::routing::post(add_cut_route))
        .route("/api/print/profiles/{id}/cuts/{record}", axum::routing::put(skip_cut_route).delete(remove_cut_route))
}

/// The account's profiles, the default first, then by name, each with the numbers and logs of the
/// printer, paper and cutter it names (gear.rs).
pub async fn list(pool: &SqlitePool, owner: &str) -> AppResult<Vec<Value>> {
    let gear = gear::read(pool, owner).await?;
    Ok(gear.profiles.iter().map(|p| gear.profile_json(p)).collect())
}

/// The settings a new project starts with: the default profile's, naming it (`profileId`, so the
/// print log names the profile even if another later has the same settings), else none (Yama's own).
pub async fn default_settings(pool: &SqlitePool, owner: &str) -> AppResult<Option<Value>> {
    let gear = gear::read(pool, owner).await?;
    Ok(gear.profiles.iter().find(|p| p.is_default).map(|p| {
        let mut settings = gear.settings(p);
        if p.id.len() <= 32 {
            settings.insert("profileId".into(), json!(p.id));
            // A project made from it uses its numbers as they are when it's printed.
            for (_, k) in gear::LIVE_KEYS {
                settings.insert(k.into(), json!(true));
            }
        }
        Value::Object(settings)
    }))
}

/// A profile as sent.
pub struct Profile {
    pub name: String,
    pub settings: Value,
    pub printer: String,
    pub paper: String,
    pub notes: String,
    pub default: bool,
    /// The printer, paper and cutter it names, by id; None from an app that only knows `printer`
    /// and `paper` as words.
    pub gear: Option<Ids>,
    /// The cutter, by id, when the others come as words (the MCP); None leaves it as it is.
    pub cutter_id: Option<String>,
    /// With `gear`: the settings' own numbers count, as measured with it; without this they are the gear's.
    pub keep_numbers: bool,
    /// Groups its settings name only some numbers of: the others are as they are on its gear.
    pub partial: Vec<gear::Group>,
    /// Groups asked for by name: their numbers count as measured, a 0 too. In any other, all 0 is as if not said.
    pub given: Vec<gear::Group>,
}

fn words(v: Option<&Value>, max: usize) -> String {
    v.and_then(|v| text(v, max)).unwrap_or_default()
}

impl Profile {
    pub fn from_json(v: &Value) -> AppResult<Self> {
        let name = v.get("name").and_then(|n| text(n, NAME_MAX)).ok_or_else(|| bad("A profile needs a name."))?;
        let notes: String = v.get("notes").and_then(Value::as_str).unwrap_or("").chars().filter(|c| *c == '\n' || !c.is_control()).take(NOTES_MAX).collect();
        Ok(Self {
            name,
            settings: clean_settings(v.get("settings"))?,
            printer: words(v.get("printer"), PRINTER_MAX),
            paper: words(v.get("paper"), PRINTER_MAX),
            notes: notes.trim().to_string(),
            default: v.get("default").and_then(Value::as_bool).unwrap_or(false),
            gear: ["printer_id", "paper_id", "cutter_id"].iter().any(|k| v.get(k).is_some_and(Value::is_string)).then(|| {
                let id = |k: &str| v[k].as_str().unwrap_or("").to_string();
                Ids { printer: id("printer_id"), paper: id("paper_id"), cutter: id("cutter_id") }
            }),
            cutter_id: None,
            keep_numbers: v["keep_numbers"] == true,
            partial: vec![],
            given: vec![],
        })
    }
}

fn is_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

const OP_KIND: &str = "print_profile.create";

fn op_key(op_id: &str) -> String {
    format!("print_profile:{op_id}")
}

/// Check if an MCP create `op_id` was already applied for `owner`. Returns `Ok(Some(profile))`
/// (the current stored row, or the recorded snapshot if deleted) when `request_hash` matches,
/// or `Conflict` if reused for a different call.
pub async fn check_op_receipt(pool: &SqlitePool, owner: &str, id: &str, op_id: &str, request_hash: &str) -> AppResult<Option<Value>> {
    let key = op_key(op_id);
    let done: Option<(String, String)> = sqlx::query_as("SELECT kind, payload FROM applied_ops WHERE owner_id = ? AND op_id = ?")
        .bind(owner)
        .bind(&key)
        .fetch_optional(pool)
        .await?;
    let Some((kind, payload)) = done else { return Ok(None) };
    let rec: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
    if kind != OP_KIND || rec["hash"].as_str() != Some(request_hash) {
        return Err(AppError::Conflict("That op_id was already used for a different print profile.".into()));
    }
    Ok(Some(gear::read(pool, owner).await?.profile_by_id(id).unwrap_or_else(|_| rec["saved"].clone())))
}

/// Make or replace a profile (its id is the client's). Making one the default takes that from any other.
pub async fn put(pool: &SqlitePool, owner: &str, id: &str, p: &Profile) -> AppResult<Value> {
    put_with_op(pool, owner, id, p, None, "").await.map(|(saved, _)| saved)
}

/// Make or replace a profile with an optional idempotency receipt recorded in `applied_ops` inside
/// the same transaction. Returns `(profile_json, replayed)`. Reusing `op_id` for a different
/// `request_hash` returns `Conflict`; an identical retry returns the current stored profile (or the
/// recorded snapshot if deleted) without overwriting later edits.
pub async fn put_with_op(pool: &SqlitePool, owner: &str, id: &str, p: &Profile, op_id: Option<&str>, request_hash: &str) -> AppResult<(Value, bool)> {
    if !is_id(id) {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(op) = op_id {
        let key = op_key(op);
        let done: Option<(String, String)> = sqlx::query_as("SELECT kind, payload FROM applied_ops WHERE owner_id = ? AND op_id = ?")
            .bind(owner)
            .bind(&key)
            .fetch_optional(&mut *tx)
            .await?;
        if let Some((kind, payload)) = done {
            let rec: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
            if kind != OP_KIND || rec["hash"].as_str() != Some(request_hash) {
                return Err(AppError::Conflict("That op_id was already used for a different print profile.".into()));
            }
            return Ok((Account::load(&mut tx, owner).await?.profile_by_id(id).unwrap_or_else(|_| rec["saved"].clone()), true));
        }
    }
    let ((), account) = gear::write_in(&mut tx, owner, |a| {
        if !a.profiles.iter().any(|x| x.id == id) && a.profiles.len() >= MAX_PROFILES {
            return Err(bad(format!("You have {MAX_PROFILES} print profiles, the most an account keeps. Delete one first.")));
        }
        a.put_profile(id, p)
    })
    .await?;
    let saved = account.profile_by_id(id)?;
    if let Some(op) = op_id {
        let key = op_key(op);
        let payload = json!({"hash": request_hash, "saved": saved});
        sqlx::query("INSERT INTO applied_ops (owner_id, op_id, device_id, kind, payload, applied_at) VALUES (?, ?, NULL, ?, ?, ?)")
            .bind(owner)
            .bind(&key)
            .bind(OP_KIND)
            .bind(payload.to_string())
            .bind(now())
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok((saved, false))
}

/// Partial updates to apply atomically to an existing profile inside `BEGIN IMMEDIATE`.
#[derive(Default)]
pub struct ProfilePatch {
    pub name: Option<String>,
    pub printer: Option<String>,
    pub paper: Option<String>,
    pub notes: Option<String>,
    pub default: Option<bool>,
    pub settings: Map<String, Value>,
    /// The gear it names, by id; "" for none.
    pub printer_id: Option<String>,
    pub paper_id: Option<String>,
    pub cutter_id: Option<String>,
    /// Which numbers it keeps as its own: a group's name to "keep" or "follow" (gear.rs).
    pub own: Map<String, Value>,
    /// Where the profile was for each group of numbers when they were read or typed (gear.rs
    /// `still_at`): refused if it has other gear, another mat or another turn now.
    pub at: Map<String, Value>,
}

impl ProfilePatch {
    /// What a page changes: any of the profile's words, its default, its settings, the gear it names
    /// and which numbers it keeps as its own; the rest stays as it is.
    fn from_json(body: &Value) -> AppResult<Self> {
        let words = |key: &str| match body.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => v.as_str().map(|s| Some(s.to_string())).ok_or_else(|| bad(format!("{key}: text"))),
        };
        let default = match body.get("default") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_bool().ok_or_else(|| bad("default: true or false"))?),
        };
        let object = |key: &str| match body.get(key) {
            None | Some(Value::Null) => Ok(Map::new()),
            Some(v) => v.as_object().cloned().ok_or_else(|| bad(format!("{key}: the ones to change"))),
        };
        let p = ProfilePatch {
            name: words("name")?, printer: words("printer")?, paper: words("paper")?, notes: words("notes")?, default, settings: object("settings")?,
            printer_id: words("printer_id")?, paper_id: words("paper_id")?, cutter_id: words("cutter_id")?, own: object("own")?, at: object("at")?,
        };
        let said = [&p.name, &p.printer, &p.paper, &p.notes, &p.printer_id, &p.paper_id, &p.cutter_id];
        if said.iter().all(|w| w.is_none()) && p.default.is_none() && p.settings.is_empty() && p.own.is_empty() {
            return Err(bad("Nothing to change: give a name, printer, paper, notes, default or settings"));
        }
        Ok(p)
    }
}

/// Change an existing profile, reading and writing in one `BEGIN IMMEDIATE` transaction so
/// concurrent saves (such as `record_print_calibration`) are never overwritten by a stale read.
/// Numbers go where they belong: the cutter's, or the printer and paper's.
pub async fn patch(pool: &SqlitePool, owner: &str, id: &str, p: &ProfilePatch) -> AppResult<Value> {
    if !is_id(id) {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    gear::write(pool, owner, |a| a.patch_profile(id, p)).await?.1.profile_by_id(id)
}

pub async fn delete(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<bool> {
    match gear::write(pool, owner, |a| a.delete_profile(id)).await {
        Ok(_) => Ok(true),
        Err(AppError::NotFound(_)) => Ok(false),
        Err(e) => Err(e),
    }
}

/// The old "Save as my defaults": the default profile's settings, made as "My defaults" when
/// there is none; `None` leaves the account with no default.
pub async fn set_defaults(pool: &SqlitePool, owner: &str, settings: Option<Value>) -> AppResult<Option<Value>> {
    let Some(settings) = settings else {
        sqlx::query("UPDATE print_profiles SET is_default = 0 WHERE owner_id = ?").bind(owner).execute(pool).await?;
        return Ok(None);
    };
    let current: Option<(String, String, String, String, String)> =
        sqlx::query_as("SELECT id, name, printer, paper, notes FROM print_profiles WHERE owner_id = ? AND is_default = 1").bind(owner).fetch_optional(pool).await?;
    let (id, name, printer, paper, notes) = current.unwrap_or_else(|| (uuid::Uuid::new_v4().simple().to_string(), "My defaults".into(), String::new(), String::new(), String::new()));
    let saved = put(pool, owner, &id, &Profile { name, settings, printer, paper, notes, default: true, gear: None, cutter_id: None, keep_numbers: false, partial: vec![], given: vec![] }).await?;
    Ok(Some(saved["settings"].clone()))
}

// ── the calibration log: every calibration sheet read for this printer and paper ──

/// Sheets one log shows: the newest (packages/core types.ts `MAX_CALIBRATION_LOG`).
pub const MAX_CALIBRATION_LOG: usize = 100;
const CALIBRATION_NOTE_MAX: usize = 500;
const CALIBRATION_PAPER_MAX: usize = 120;
/// Four scales a card, for the most cards a sheet lays out (a project's empty slots stop at 400).
const READINGS_MAX: usize = 1600;

/// How a sheet is turned over for its backs (packages/core backFit.ts `SHEET_TURNS`).
pub const SHEET_TURNS: [&str; 4] = ["long", "short", "hand", "hand-same"];

/// Whether a sheet was fed the way a profile's settings feed, so its reading applies (core
/// `fedLike`). One that doesn't say was read before same end first existed, so it counts for every
/// other way. A setting the profile doesn't hold is Yama's default.
pub fn fed_like(record: &Value, settings: &Value) -> bool {
    let flip = settings["flip"].as_str().unwrap_or("long");
    match record.get("fed").filter(|f| !f.is_null()) {
        Some(fed) => fed["flip"].as_str() == Some(flip) && fed["landscape"] == json!(settings["landscape"] == true),
        None => flip != "hand-same",
    }
}

/// A number in range, or a refusal naming the field.
fn number(v: Option<&Value>, what: &str, limit: f64) -> AppResult<f64> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite() && n.abs() <= limit).ok_or_else(|| bad(format!("{what}: a number from -{limit} to {limit}")))
}

/// Turn the backs, Backs right and Backs down as a record holds them. A sheet's own reading may
/// say more than the settings allow (±3°, ±50 mm), so it is checked against wider bounds.
fn back_fit(v: Option<&Value>, what: &str) -> AppResult<Value> {
    let o = v.and_then(Value::as_object).ok_or_else(|| bad(format!("{what}: an object with backRotate, backOffsetX and backOffsetY")))?;
    Ok(json!({
        "backRotate": number(o.get("backRotate"), &format!("{what}.backRotate"), 10.0)?,
        "backOffsetX": number(o.get("backOffsetX"), &format!("{what}.backOffsetX"), 100.0)?,
        "backOffsetY": number(o.get("backOffsetY"), &format!("{what}.backOffsetY"), 100.0)?,
    }))
}

pub fn is_date(date: &str) -> bool {
    let b = date.as_bytes();
    b.len() == 10 && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() })
}

/// A time of day, "HH:MM", if one is given.
pub fn clean_time(v: Option<&Value>) -> AppResult<Option<String>> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let t = v.as_str().unwrap_or("");
            let ok = t.len() == 5 && t.split_once(':').is_some_and(|(h, m)| [h, m].iter().all(|x| x.len() == 2 && x.bytes().all(|c| c.is_ascii_digit())) && h < "24" && m < "60");
            if ok { Ok(Some(t.into())) } else { Err(bad("time: HH:MM")) }
        }
    }
}

fn is_record_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// One calibration sheet's record as stored (packages/core types.ts `CalibrationRecord`). Refuses
/// anything malformed rather than guessing: the page and the MCP both write Yama's own shape.
pub fn clean_calibration_record(v: &Value) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("a calibration record is an object"))?;
    let date = o.get("date").and_then(Value::as_str).unwrap_or("");
    if !is_date(date) {
        return Err(bad("date: YYYY-MM-DD"));
    }
    let mut printed = back_fit(o.get("printedWith"), "printedWith")?;
    let corrected = match o.get("printedWith").and_then(|p| p.get("corrected")) {
        None | Some(Value::Null) => true,
        Some(Value::Bool(c)) => *c,
        Some(_) => return Err(bad("printedWith.corrected: true or false")),
    };
    printed["corrected"] = json!(corrected);
    let mut readings = Map::new();
    match o.get("readings") {
        None | Some(Value::Null) => {}
        Some(Value::Object(r)) if r.len() <= READINGS_MAX => {
            for (k, val) in r {
                let ok_key = k.split_once('-').is_some_and(|(card, edge)| (1..=3).contains(&card.len()) && card.bytes().all(|c| c.is_ascii_digit()) && ["top", "bottom", "left", "right"].contains(&edge));
                if !ok_key {
                    return Err(bad(format!("readings.{k}: Yama's scales are named <card>-<edge>, like 1-top")));
                }
                readings.insert(k.clone(), json!(number(Some(val), &format!("readings.{k}"), 100.0)?));
            }
        }
        Some(_) => return Err(bad(format!("readings: an object of at most {READINGS_MAX} scale readings"))),
    }
    let spread = number(o.get("spread"), "spread", 100.0)?;
    if spread < 0.0 {
        return Err(bad("spread: a number from 0 to 100"));
    }
    let mut out = json!({"date": date, "printedWith": printed, "readings": readings, "says": back_fit(o.get("says"), "says")?, "spread": spread});
    if let Some(fed) = o.get("fed").filter(|f| !f.is_null()) {
        let flip = fed["flip"].as_str().filter(|f| SHEET_TURNS.contains(f)).ok_or_else(|| bad("fed.flip: long, short, hand or hand-same"))?;
        let landscape = fed["landscape"].as_bool().ok_or_else(|| bad("fed.landscape: true or false"))?;
        out["fed"] = json!({"flip": flip, "landscape": landscape});
    }
    match o.get("id") {
        None | Some(Value::Null) => {}
        Some(Value::String(id)) if is_record_id(id) => out["id"] = json!(id),
        Some(_) => return Err(bad("id: 1 to 64 letters, digits, - or _")),
    }
    match o.get("skip") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => out["skip"] = json!(true),
        Some(_) => return Err(bad("skip: true or false")),
    }
    if let Some(paper) = o.get("paper").filter(|p| !p.is_null()) {
        let paper = paper.as_str().ok_or_else(|| bad("paper: text"))?;
        let paper: String = paper.chars().filter(|c| !c.is_control()).take(CALIBRATION_PAPER_MAX).collect();
        if !paper.trim().is_empty() {
            out["paper"] = json!(paper.trim());
        }
    }
    if let Some(note) = o.get("note").filter(|n| !n.is_null()) {
        let note = note.as_str().ok_or_else(|| bad("note: text"))?;
        let note: String = note.chars().filter(|c| *c == '\n' || !c.is_control()).take(CALIBRATION_NOTE_MAX).collect();
        if !note.trim().is_empty() {
            out["note"] = json!(note.trim());
        }
    }
    Ok(out)
}

/// A profile's sheet as its backs print: where each card's middle sits from the page's, mm, by the
/// number the calibration sheet prints on its back, and whether the turn mirrors the page side to
/// side (layout.ts `grid`, `backCell`; the Backs settings left out).
struct BackPage {
    middles: Vec<(f64, f64)>,
    mirrors_columns: bool,
}

fn back_page(settings: &Value) -> BackPage {
    let sheet = super::sheet(settings);
    let num = |k: &str| settings[k].as_f64().filter(|v| v.is_finite()).unwrap_or(0.0);
    let same_end = matches!(settings["flip"].as_str().unwrap_or("long"), "long" | "hand-same");
    let mirrors_columns = same_end == (sheet.page.0 <= sheet.page.1);
    let (ox, oy) = (num("offsetX").clamp(-80.0, 80.0), num("offsetY").clamp(-80.0, 80.0));
    let (ox, oy) = if mirrors_columns { (-ox, oy) } else { (ox, -oy) };
    let middles = (0..sheet.cols * sheet.rows)
        .map(|i| {
            let (c, r) = ((i % sheet.cols) as f64, (i / sheet.cols) as f64);
            ((c - (sheet.cols - 1) as f64 / 2.0) * sheet.pitch.0 + ox, (r - (sheet.rows - 1) as f64 / 2.0) * sheet.pitch.1 + oy)
        })
        .collect();
    BackPage { middles, mirrors_columns }
}

/// Cards on a cut sheet that must be this far apart to tell a turn from a move, mm.
const APART_MIN: f64 = 50.0;
/// Further from the picture than this, a card was misread, mm.
const CUT_BACK_MAX: f64 = 10.0;

/// What `fit_cut_backs` works out: the back settings to use, how far the cards miss that one move
/// (RMS, mm), and the card furthest from it.
pub struct CutBackFit {
    pub says: Value,
    pub spread: f64,
    pub worst: (usize, f64),
}

/// The back settings a cut sheet says are right: core backFit.ts `fitBackPage` on each card's middle. `cards` says where each card's cut sits
/// from what is printed on its back, by the number on the calibration sheet's backs, and `fronts`
/// where the same cut sits from the fronts on average: the cutter's own miss, which the backs must
/// not make up for (calibration.ts `readBackEdges`). `upside_down`: read with the picture upright,
/// when it prints upside down on the page; the numbers are the back page's either way.
pub fn fit_cut_backs(settings: &Value, printed_with: &Value, cards: &Value, fronts: Option<&Value>, upside_down: bool) -> AppResult<CutBackFit> {
    let base = back_fit(Some(printed_with), "printed_with")?;
    if settings["skip"].as_array().is_some_and(|s| !s.is_empty()) {
        return Err(bad("cut_backs: this profile leaves places on the sheet empty, so its cards can't be placed by number. Work the numbers out and give says and spread."));
    }
    if printed_with["corrected"] == json!(false) && ["backRotate", "backOffsetX", "backOffsetY"].iter().any(|k| base[*k] != json!(0.0)) {
        return Err(bad("printed_with: a sheet printed without the corrections has 0 for all three, or its numbers would count twice."));
    }
    let laid = super::sheet(settings);
    // As core's `grid` refuses it: a layout that can't print was not this sheet's.
    let gap = |k: &str| settings[k].as_f64().filter(|v| v.is_finite()).unwrap_or(0.0).clamp(0.0, 50.0);
    let over = |cards: i64, pitch: f64, gap: f64, paper: f64| cards as f64 * pitch - gap > paper + 0.01;
    if laid.cols < 1 || laid.rows < 1 || over(laid.cols, laid.pitch.0, gap("gapX"), laid.page.0) || over(laid.rows, laid.pitch.1, gap("gapY"), laid.page.1) {
        return Err(bad(format!("cut_backs: {} by {} cards don't fit this page {}. Check fed.landscape against the sheet.", laid.cols, laid.rows, if laid.page.0 > laid.page.1 { "landscape" } else { "portrait" })));
    }
    let page = back_page(settings);
    let pair = |v: &Value, what: &str| -> AppResult<(f64, f64)> { Ok((number(v.get("right"), &format!("{what}.right"), CUT_BACK_MAX)?, number(v.get("down"), &format!("{what}.down"), CUT_BACK_MAX)?)) };
    let (front_x, front_y) = match fronts.filter(|v| !v.is_null()) {
        Some(v) => pair(v, "cut_fronts")?,
        None => (0.0, 0.0),
    };
    // Seen from the back, the way across the turn runs the other way.
    let (miss_x, miss_y) = if page.mirrors_columns { (-front_x, front_y) } else { (front_x, -front_y) };
    let mut read: Vec<((f64, f64), (f64, f64))> = Vec::new();
    let mut numbers = Vec::new();
    for (k, v) in cards.as_object().ok_or_else(|| bad("cut_backs: an object of cards by their number, like {\"1\": {\"right\": 0.2, \"down\": -0.5}}"))? {
        let at = k.parse::<usize>().ok().and_then(|n| page.middles.get(n.checked_sub(1)?)).ok_or_else(|| bad(format!("cut_backs.{k}: this profile's sheet numbers its cards 1 to {}", page.middles.len())))?;
        let (x, y) = pair(v, &format!("cut_backs.{k}"))?;
        let (x, y) = if upside_down { (-x, -y) } else { (x, y) };
        read.push((*at, (x - miss_x, y - miss_y)));
        numbers.push(k.parse::<usize>().unwrap_or(0));
    }
    let n = read.len() as f64;
    let mean = |f: &dyn Fn(&((f64, f64), (f64, f64))) -> f64| read.iter().map(f).sum::<f64>() / n;
    let apart = read.iter().flat_map(|a| read.iter().map(move |b| (a.0.0 - b.0.0).hypot(a.0.1 - b.0.1))).fold(0.0, f64::max);
    if apart < APART_MIN {
        return Err(bad("cut_backs: read at least two cards well apart on the sheet: one card can't tell a turn from a move."));
    }
    // One move of the whole page: a shift, and a small turn `a` about its middle, which moves a
    // point (x, y) from there by a·(−y, x).
    let (px, py, vx, vy) = (mean(&|r| r.0.0), mean(&|r| r.0.1), mean(&|r| r.1.0), mean(&|r| r.1.1));
    let across: f64 = read.iter().map(|(p, v)| (p.0 - px) * (v.1 - vy) - (p.1 - py) * (v.0 - vx)).sum();
    let about: f64 = read.iter().map(|(p, _)| (p.0 - px).powi(2) + (p.1 - py).powi(2)).sum();
    let a = across / about;
    let (x, y) = (vx + a * py, vy - a * px);
    let miss = |(p, v): &((f64, f64), (f64, f64))| (v.0 - x + a * p.1).hypot(v.1 - y - a * p.0);
    let spread = (mean(&|r| miss(r).powi(2)) / 2.0).sqrt();
    let worst = numbers.into_iter().zip(read.iter().map(miss)).reduce(|w, r| if r.1 > w.1 { r } else { w }).unwrap_or((0, 0.0));
    // The old offsets turned back by the correction, then the shift added.
    let (sin, cos) = (-a).sin_cos();
    let was = |k: &str| base[k].as_f64().unwrap_or(0.0);
    let says = json!({
        "backRotate": was("backRotate") + a.to_degrees(),
        "backOffsetX": was("backOffsetX") * cos - was("backOffsetY") * sin + x,
        "backOffsetY": was("backOffsetX") * sin + was("backOffsetY") * cos + y,
    });
    Ok(CutBackFit { says, spread, worst })
}

/// The back alignment to set with a sheet, checked as the settings are (±3°, ±50 mm).
pub fn clean_back(v: &Value) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("back: an object with backRotate, backOffsetX and backOffsetY"))?;
    Ok(json!({
        "backRotate": number(o.get("backRotate"), "back.backRotate", 3.0)?,
        "backOffsetX": number(o.get("backOffsetX"), "back.backOffsetX", 50.0)?,
        "backOffsetY": number(o.get("backOffsetY"), "back.backOffsetY", 50.0)?,
    }))
}

/// Where the profile was when a sheet was read, if the page says (gear.rs `still_at`).
fn read_at(body: &Value) -> AppResult<Map<String, Value>> {
    match body.get("at") {
        None | Some(Value::Null) => Ok(Map::new()),
        Some(v) => v.as_object().cloned().ok_or_else(|| bad("at: where the numbers are for")),
    }
}

/// Refuses numbers a sheet sets when it was cut on another mat, or turned another way, than the
/// profile does now: they'd be saved as that one's.
pub fn set_from(record: &Value, settings: &Value, value: Option<Value>) -> AppResult<Option<Value>> {
    let other = match record["mat"].as_str() {
        Some(mat) => mat != gear::mat(settings),
        None => !record["fed"].is_null() && !fed_like(record, settings),
    };
    if value.is_some() && other {
        let how = if record["mat"].is_string() { "cut on the other mat than this profile cuts on" } else { "turned another way than this profile turns it" };
        return Err(AppError::Conflict(format!("This sheet was {how} now, so its numbers aren't for it. Nothing was saved. Add the sheet without setting numbers, or change the profile first.")));
    }
    Ok(value)
}

/// Adds a sheet to the log of a profile's printer and paper (once: with a record whose id is
/// already there, nothing at all changes) and sets the back alignment `back` picks from the log
/// with the sheet in it and the settings, if any, in one transaction. A sheet that says it was
/// printed on another paper goes to that paper's log.
pub async fn add_calibration(pool: &SqlitePool, owner: &str, id: &str, record: &Value, at: &Map<String, Value>, back: impl FnOnce(&[Value], &Value) -> AppResult<Option<Value>>) -> AppResult<(Value, Added)> {
    let (added, account) = gear::write(pool, owner, |a| a.add_reading(id, "back", record, at, back)).await?;
    Ok((account.profile_by_id(id)?, added))
}

/// Leaves one sheet out of the average (or puts it back), or takes it away, by its id: one sheet at
/// a time, so a sheet added meanwhile (by an assistant, or the page's own add in flight) is kept.
pub async fn change_calibration(pool: &SqlitePool, owner: &str, id: &str, record: &str, skip: Option<bool>) -> AppResult<Value> {
    gear::write(pool, owner, |a| a.change_reading(id, "back", record, skip)).await?.1.profile_by_id(id)
}

// ── the cut log: every cut test sheet cut for this profile, on whichever mat ──

/// The mats a cut sheet may say it was cut on (packages/core studio3Writer.ts `CUT_MATS`).
pub const CUT_MATS: [&str; 2] = ["sticky", "electrostatic"];
/// Gauges one sheet may list: two along each edge, with room to spare.
const GAUGES_MAX: usize = 64;

/// The furthest a cut can be read, mm: the sheet's scales reach 2.5 (packages/core sheet.ts `CUT_TEST_REACH`), and a
/// little past the end can be judged. With the turn and stretch below, the bounds of core's `cutRecordFits`: a sheet
/// beyond them was misread, and would drag the average.
const CUT_READING_MAX: f64 = 2.75;
const CUT_TURN_MAX: f64 = 2.0;
const CUT_STRETCH_MAX: f64 = 3.0;
/// The furthest a paper gauge can be read from the paper's edge, mm.
const GAUGE_MAX: f64 = 20.0;

/// The Cut offset a sheet's cut file had, within what the setting allows (±3 mm).
fn cut_fit(v: Option<&Value>, what: &str) -> AppResult<Value> {
    let o = v.and_then(Value::as_object).ok_or_else(|| bad(format!("{what}: an object with cutShiftX and cutShiftY")))?;
    Ok(json!({
        "cutShiftX": number(o.get("cutShiftX"), &format!("{what}.cutShiftX"), 3.0)?,
        "cutShiftY": number(o.get("cutShiftY"), &format!("{what}.cutShiftY"), 3.0)?,
    }))
}

/// A number that may be left out (then 0), else in range.
fn number_or_zero(v: Option<&Value>, what: &str, limit: f64) -> AppResult<f64> {
    match v {
        None | Some(Value::Null) => Ok(0.0),
        some => number(some, what, limit),
    }
}

/// Whether a key names a scale on Yama's sheets: `<card>-<edge>`, like 1-top.
fn is_scale_key(k: &str) -> bool {
    k.split_once('-').is_some_and(|(card, edge)| (1..=3).contains(&card.len()) && card.bytes().all(|c| c.is_ascii_digit()) && ["top", "bottom", "left", "right"].contains(&edge))
}

/// One cut test sheet's record as stored (packages/core shared/cutFit.ts `CutRecord`). `says` is
/// always worked out here, as core's fitCut does (the offset it was cut with plus the average side
/// and top-and-bottom readings), so the log's average can only come from readings. `spread` may be
/// left out: then it is how far they miss that one shift, so an assistant reading a photo needs
/// nothing but the readings. Refuses anything malformed or past what the sheet can read.
pub fn clean_cut_record(v: &Value) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("a cut record is an object"))?;
    let date = o.get("date").and_then(Value::as_str).unwrap_or("");
    if !is_date(date) {
        return Err(bad("date: YYYY-MM-DD"));
    }
    let mat = o.get("mat").and_then(Value::as_str).filter(|m| CUT_MATS.contains(m)).ok_or_else(|| bad("mat: sticky or electrostatic, the mat it was cut on"))?;
    let cut_with = cut_fit(o.get("cutWith"), "cutWith")?;
    let mut readings = Map::new();
    match o.get("readings") {
        Some(Value::Object(r)) if r.len() <= READINGS_MAX => {
            for (k, val) in r {
                if !is_scale_key(k) {
                    return Err(bad(format!("readings.{k}: Yama's scales are named <card>-<edge>, like 1-left")));
                }
                readings.insert(k.clone(), json!(number(Some(val), &format!("readings.{k}"), CUT_READING_MAX)?));
            }
        }
        _ => return Err(bad(format!("readings: an object of at most {READINGS_MAX} scale readings, like {{\"1-left\": 0.3}}"))),
    }
    // A card's sides read R or L (across), its top and bottom D or U (down).
    let across: Vec<f64> = readings.iter().filter(|(k, _)| k.ends_with("-left") || k.ends_with("-right")).filter_map(|(_, v)| v.as_f64()).collect();
    let down: Vec<f64> = readings.iter().filter(|(k, _)| k.ends_with("-top") || k.ends_with("-bottom")).filter_map(|(_, v)| v.as_f64()).collect();
    if across.is_empty() || down.is_empty() {
        return Err(bad("readings: at least one on a card's side (left or right) and one on its top or bottom, to say where the cut landed"));
    }
    let mean = |xs: &[f64]| xs.iter().sum::<f64>() / xs.len() as f64;
    let (sx, sy) = (mean(&across), mean(&down));
    let says = json!({"cutShiftX": cut_with["cutShiftX"].as_f64().unwrap_or(0.0) + sx, "cutShiftY": cut_with["cutShiftY"].as_f64().unwrap_or(0.0) + sy});
    let spread = match o.get("spread") {
        None | Some(Value::Null) => {
            let misses: Vec<f64> = across.iter().map(|v| v - sx).chain(down.iter().map(|v| v - sy)).collect();
            (misses.iter().map(|m| m * m).sum::<f64>() / misses.len() as f64).sqrt()
        }
        some => {
            let spread = number(some, "spread", 100.0)?;
            if spread < 0.0 {
                return Err(bad("spread: a number from 0 to 100"));
            }
            spread
        }
    };
    let mut out = json!({
        "date": date, "mat": mat, "cutWith": cut_with, "readings": readings, "says": says,
        "turn": number_or_zero(o.get("turn"), "turn", CUT_TURN_MAX)?,
        "stretchX": number_or_zero(o.get("stretchX"), "stretchX", CUT_STRETCH_MAX)?,
        "stretchY": number_or_zero(o.get("stretchY"), "stretchY", CUT_STRETCH_MAX)?,
        "spread": spread,
    });
    // When it was cut, to tell it from a calibration in Studio the same day.
    if let Some(time) = clean_time(o.get("time"))? {
        out["time"] = json!(time);
    }
    match o.get("gauges") {
        None | Some(Value::Null) => {}
        Some(Value::Object(g)) if g.len() <= GAUGES_MAX => {
            let mut gauges = Map::new();
            for (k, val) in g {
                if !(1..=2).contains(&k.len()) || !k.bytes().all(|c| c.is_ascii_uppercase()) {
                    return Err(bad(format!("gauges.{k}: the cut test sheet letters its paper gauges A, B, C ...")));
                }
                gauges.insert(k.clone(), json!(number(Some(val), &format!("gauges.{k}"), GAUGE_MAX)?));
            }
            if !gauges.is_empty() {
                out["gauges"] = Value::Object(gauges);
            }
        }
        Some(_) => return Err(bad(format!("gauges: an object of at most {GAUGES_MAX} gauge readings, like {{\"A\": 4.2}}"))),
    }
    match o.get("id") {
        None | Some(Value::Null) => {}
        Some(Value::String(id)) if is_record_id(id) => out["id"] = json!(id),
        Some(_) => return Err(bad("id: 1 to 64 letters, digits, - or _")),
    }
    match o.get("skip") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => out["skip"] = json!(true),
        Some(_) => return Err(bad("skip: true or false")),
    }
    if let Some(paper) = o.get("paper").filter(|p| !p.is_null()) {
        let paper = paper.as_str().ok_or_else(|| bad("paper: text"))?;
        let paper: String = paper.chars().filter(|c| !c.is_control()).take(CALIBRATION_PAPER_MAX).collect();
        if !paper.trim().is_empty() {
            out["paper"] = json!(paper.trim());
        }
    }
    if let Some(note) = o.get("note").filter(|n| !n.is_null()) {
        let note = note.as_str().ok_or_else(|| bad("note: text"))?;
        let note: String = note.chars().filter(|c| *c == '\n' || !c.is_control()).take(CALIBRATION_NOTE_MAX).collect();
        if !note.trim().is_empty() {
            out["note"] = json!(note.trim());
        }
    }
    Ok(out)
}

/// The Cut offset to set with a sheet, checked as the settings are (±3 mm).
pub fn clean_cut_shift(v: &Value) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("shift: an object with cutShiftX and cutShiftY"))?;
    Ok(json!({
        "cutShiftX": number(o.get("cutShiftX"), "shift.cutShiftX", 3.0)?,
        "cutShiftY": number(o.get("cutShiftY"), "shift.cutShiftY", 3.0)?,
    }))
}

/// Adds a cut sheet to the log of a profile's cutter, as [`add_calibration`] does, and sets the Cut
/// offset `shift` picks, if any.
pub async fn add_cut(pool: &SqlitePool, owner: &str, id: &str, record: &Value, at: &Map<String, Value>, shift: impl FnOnce(&[Value], &Value) -> AppResult<Option<Value>>) -> AppResult<(Value, Added)> {
    let (added, account) = gear::write(pool, owner, |a| a.add_reading(id, "cut", record, at, shift)).await?;
    Ok((account.profile_by_id(id)?, added))
}

/// Leaves one cut sheet out of the average (or puts it back), or takes it away, by its id.
pub async fn change_cut(pool: &SqlitePool, owner: &str, id: &str, record: &str, skip: Option<bool>) -> AppResult<Value> {
    gear::write(pool, owner, |a| a.change_reading(id, "cut", record, skip)).await?.1.profile_by_id(id)
}

async fn add_cut_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let mut record = clean_cut_record(body.get("record").ok_or_else(|| bad("record: the cut sheet to add"))?)?;
    if record.get("id").is_none() {
        record["id"] = json!(uuid::Uuid::new_v4().simple().to_string());
    }
    let shift = body.get("shift").filter(|b| !b.is_null()).map(clean_cut_shift).transpose()?;
    Ok(Json(add_cut(&st.pool, &user.id, &id, &record, &read_at(&body)?, |_, settings| set_from(&record, settings, shift)).await?.0))
}

async fn skip_cut_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path((id, record)): Path<(String, String)>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let skip = body.get("skip").and_then(Value::as_bool).ok_or_else(|| bad("skip: true or false"))?;
    Ok(Json(change_cut(&st.pool, &user.id, &id, &record, Some(skip)).await?))
}

async fn remove_cut_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path((id, record)): Path<(String, String)>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(change_cut(&st.pool, &user.id, &id, &record, None).await?))
}

async fn add_calibration_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let mut record = clean_calibration_record(body.get("record").ok_or_else(|| bad("record: the sheet to add"))?)?;
    if record.get("id").is_none() {
        record["id"] = json!(uuid::Uuid::new_v4().simple().to_string());
    }
    let back = body.get("back").filter(|b| !b.is_null()).map(clean_back).transpose()?;
    Ok(Json(add_calibration(&st.pool, &user.id, &id, &record, &read_at(&body)?, |_, settings| set_from(&record, settings, back)).await?.0))
}

async fn skip_calibration_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path((id, record)): Path<(String, String)>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let skip = body.get("skip").and_then(Value::as_bool).ok_or_else(|| bad("skip: true or false"))?;
    Ok(Json(change_calibration(&st.pool, &user.id, &id, &record, Some(skip)).await?))
}

async fn remove_calibration_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path((id, record)): Path<(String, String)>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(change_calibration(&st.pool, &user.id, &id, &record, None).await?))
}

async fn list_route(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Value>> {
    Ok(Json(json!({"profiles": list(&st.pool, &user.id).await?, "max": MAX_PROFILES})))
}

async fn put_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let p = Profile::from_json(&body)?;
    Ok(Json(put(&st.pool, &user.id, &id, &p).await?))
}

/// Changes what is sent and nothing else, inside one transaction: the Calibrate page's numbers and details.
async fn patch_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let p = ProfilePatch::from_json(&body)?;
    Ok(Json(patch(&st.pool, &user.id, &id, &p).await?))
}

async fn delete_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    if !delete(&st.pool, &user.id, &id).await? {
        return Err(AppError::NotFound("print profile"));
    }
    Ok(Json(json!({"deleted": id})))
}
