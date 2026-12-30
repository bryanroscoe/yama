//! Printers, papers and cutters, and the numbers that belong to them (Bryan, 28 Dec 2026: "Can we
//! save these different offsets to the concept of a printer, cutter, and/or paper"; ARCHITECTURE.md,
//! "Printers, papers and cutters"). A print profile names one of each and adds its sheet layout:
//!
//! - **cutter**: the Cut offset, for each mat, and every cut sheet read ([`Group::CutOffset`]);
//! - **printer and paper**: the back alignment, for each way the sheet is turned, with its
//!   calibration sheets ([`Group::Backs`]); colour ([`Group::Colour`]); what to choose in the
//!   computer's print dialog (presets);
//! - **paper and cutter**: the cutting machine's settings ([`Group::CutSettings`]).
//!
//! A number that was never set is missing, never 0, and is never taken from another paper. A profile
//! can keep a number of its own (`own`): `ask` while the owner hasn't said which is right (two
//! profiles sharing a cutter had different offsets), `keep` once they chose to.
//!
//! An account has little of this, so every change loads all of it ([`Account`]), changes it in
//! memory and writes back what differs, inside one `BEGIN IMMEDIATE` transaction. A profile's stored
//! `settings` always hold the numbers it uses, so everything that reads them (new projects, the MCP,
//! an older app) needs to know nothing of gear.

use super::profiles::{CUT_MATS, SHEET_TURNS};
use super::{bad, text};
use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{Path, State};
use axum::{Json, Router};
use serde_json::{Map, Value, json};
use sqlx::{SqliteConnection, SqlitePool};

/// Printers, papers and cutters one account may keep, of each.
pub const MAX_ITEMS: usize = 60;
/// Print dialog presets one account may keep.
pub const MAX_PRESETS: usize = 200;
/// Studio calibrations kept for one cutter.
const MAX_STUDIO: usize = 50;
/// Sheets kept in one log; the oldest go. Answers carry the newest [`LOG_SHOWN`], as the page keeps.
const LOG_KEPT: usize = 300;
const LOG_SHOWN: usize = super::profiles::MAX_CALIBRATION_LOG;
const NAME_MAX: usize = 120;
const NOTES_MAX: usize = 2000;

pub fn router() -> Router<AppState> {
    use axum::routing::{delete, get, post, put};
    Router::new()
        .route("/api/print/gear", get(gear_route))
        .route("/api/print/gear/{id}", put(put_item_route).delete(delete_item_route))
        .route("/api/print/gear/{id}/merge", post(merge_route))
        .route("/api/print/gear/{id}/studio", post(studio_route))
        .route("/api/print/gear/{id}/studio/{change}", delete(remove_studio_route))
        .route("/api/print/numbers", put(numbers_route))
        .route("/api/print/presets/{id}", put(put_preset_route).delete(delete_preset_route))
}

// ── what belongs to what ────────────────────────────────────────────────────

/// The settings that move together, and what they belong to.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Group {
    Backs,
    Colour,
    CutOffset,
    CutSettings,
}

pub const GROUPS: [Group; 4] = [Group::Backs, Group::Colour, Group::CutOffset, Group::CutSettings];

impl Group {
    pub fn name(self) -> &'static str {
        match self {
            Self::Backs => "backs",
            Self::Colour => "colour",
            Self::CutOffset => "cut_offset",
            Self::CutSettings => "cut_settings",
        }
    }

    pub fn words(self) -> &'static str {
        match self {
            Self::Backs => "back alignment",
            Self::Colour => "colour",
            Self::CutOffset => "Cut offset",
            Self::CutSettings => "cutter settings",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        GROUPS.into_iter().find(|g| g.name() == name)
    }

    /// What its numbers belong to.
    fn gear(self) -> &'static [&'static str] {
        match self {
            Self::Backs | Self::Colour => &["printer", "paper"],
            Self::CutOffset => &["cutter"],
            Self::CutSettings => &["paper", "cutter"],
        }
    }

    /// Its settings (packages/core types.ts `PrintSettings`).
    pub fn keys(self) -> &'static [&'static str] {
        match self {
            Self::Backs => &["backRotate", "backOffsetX", "backOffsetY"],
            Self::Colour => &["brightness", "contrast", "saturation", "gamma"],
            Self::CutOffset => &["cutShiftX", "cutShiftY"],
            Self::CutSettings => &["cutMaterial", "cutDepth", "cutForce", "cutSpeed", "cutPasses"],
        }
    }
}

/// Says a project uses a group's numbers as they are now rather than a copy of its own (types.ts
/// `LIVE_KEYS`). They are a project's settings, never a profile's.
pub const LIVE_KEYS: [(Group, &str); 4] = [(Group::Backs, "liveBacks"), (Group::Colour, "liveColour"), (Group::CutOffset, "liveCutOffset"), (Group::CutSettings, "liveCutSettings")];

/// What a setting is when nobody set it (types.ts `DEFAULT_SETTINGS`).
fn unset(key: &str) -> Value {
    match key {
        "gamma" => json!(1),
        "cutMaterial" => json!(""),
        "cutDepth" | "cutForce" | "cutSpeed" | "cutPasses" => Value::Null,
        _ => json!(0),
    }
}

fn same(a: &Value, b: &Value) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(a), Some(b)) => (a - b).abs() < 1e-9,
        _ => a == b,
    }
}

fn same_numbers(group: Group, a: &Value, b: &Value) -> bool {
    group.keys().iter().all(|k| same(&a[*k], &b[*k]))
}

/// A group's settings, whole: what isn't there is as nobody set it.
pub fn pick(group: Group, settings: &Value) -> Value {
    Value::Object(group.keys().iter().map(|k| (k.to_string(), settings.get(*k).filter(|v| !v.is_null()).cloned().unwrap_or_else(|| unset(k)))).collect())
}

/// Whether two Cut offsets are one.
pub fn same_offset(a: &Value, b: &Value) -> bool {
    same_numbers(Group::CutOffset, a, b)
}

fn is_unset(group: Group, numbers: &Value) -> bool {
    group.keys().iter().all(|k| same(&numbers[*k], &unset(k)))
}

/// Puts a group's numbers into settings, leaving out one that is as nobody set it and wasn't there.
fn put_numbers(group: Group, settings: &mut Map<String, Value>, numbers: &Value) {
    for k in group.keys() {
        if settings.contains_key(*k) || !same(&numbers[*k], &unset(k)) {
            settings.insert(k.to_string(), numbers[*k].clone());
        }
    }
}

/// How a sheet is turned for its backs, as the back alignment is keyed: "hand-same/landscape".
pub fn turn(settings: &Value) -> String {
    let flip = settings["flip"].as_str().filter(|f| SHEET_TURNS.contains(f)).unwrap_or("long");
    format!("{flip}/{}", if settings["landscape"] == true { "landscape" } else { "portrait" })
}

pub fn mat(settings: &Value) -> &'static str {
    if settings["cutMat"] == "electrostatic" { "electrostatic" } else { "sticky" }
}

/// What a group is kept apart by on its gear: the mat, or how the sheet is turned.
fn key(group: Group, settings: &Value) -> String {
    match group {
        Group::CutOffset => mat(settings).into(),
        Group::Backs => turn(settings),
        _ => String::new(),
    }
}

/// `base` with the numbers `given` names laid over it: one it doesn't name stays as it is there.
fn over(group: Group, base: &Value, given: &Value) -> Value {
    Value::Object(group.keys().iter().map(|k| (k.to_string(), match given.get(*k) {
        None => base[*k].clone(),
        Some(Value::Null) => unset(k),
        Some(v) => v.clone(),
    })).collect())
}

/// Printer, paper and cutter ids; "" for one not named.
#[derive(Clone, Default, PartialEq, Eq, Debug)]
pub struct Ids {
    pub printer: String,
    pub paper: String,
    pub cutter: String,
}

impl Ids {
    fn of(&self, kind: &str) -> &str {
        match kind {
            "printer" => &self.printer,
            "paper" => &self.paper,
            _ => &self.cutter,
        }
    }
}

/// What one set of numbers belongs to.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Target {
    pub what: String,
    pub ids: Ids,
    pub key: String,
}

/// The gear a group's numbers belong to, of what a profile names ("" for one it doesn't), and their key.
fn place(group: Group, ids: &Ids, settings: &Value) -> Target {
    let ids = match group {
        Group::CutOffset => Ids { cutter: ids.cutter.clone(), ..Ids::default() },
        Group::Backs | Group::Colour => Ids { cutter: String::new(), ..ids.clone() },
        Group::CutSettings => Ids { printer: String::new(), ..ids.clone() },
    };
    Target { what: group.name().into(), ids, key: key(group, settings) }
}

/// Where a profile's numbers live, or None when it doesn't name the gear they belong to: then they
/// are the profile's alone.
fn target(group: Group, ids: &Ids, settings: &Value) -> Option<Target> {
    let t = place(group, ids, settings);
    group.gear().iter().all(|kind| !t.ids.of(kind).is_empty()).then_some(t)
}

/// Whether settings are for a cutting machine, so the profile has a cutter.
fn cuts(settings: &Value) -> bool {
    matches!(settings["registration"].as_str(), Some("scm" | "silhouette")) || mat(settings) == "electrostatic" || !is_unset(Group::CutOffset, &pick(Group::CutOffset, settings))
}

// ── an account's gear, whole ────────────────────────────────────────────────

#[derive(sqlx::FromRow, Clone, PartialEq)]
pub struct Item {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub notes: String,
    pub page: Option<String>,
    pub page_w: Option<f64>,
    pub page_h: Option<f64>,
    pub merged_into: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(sqlx::FromRow, Clone, PartialEq)]
struct Number {
    what: String,
    printer_id: String,
    paper_id: String,
    cutter_id: String,
    key: String,
    value: String,
    updated_at: String,
}

impl Number {
    fn is(&self, t: &Target) -> bool {
        self.what == t.what && self.printer_id == t.ids.printer && self.paper_id == t.ids.paper && self.cutter_id == t.ids.cutter && self.key == t.key
    }
    fn json(&self) -> Value {
        parse(&self.value)
    }
}

#[derive(sqlx::FromRow, Clone, PartialEq)]
struct Reading {
    seq: i64,
    kind: String,
    printer_id: String,
    paper_id: String,
    cutter_id: String,
    profile_id: String,
    record: String,
}

#[derive(sqlx::FromRow, Clone, PartialEq)]
struct Studio {
    id: String,
    cutter_id: String,
    date: String,
    time: Option<String>,
    note: String,
    upto: i64,
    after: String,
    created_at: String,
}

#[derive(sqlx::FromRow, Clone, PartialEq)]
struct Preset {
    id: String,
    printer_id: String,
    paper_id: String,
    doc: String,
    chosen: bool,
    created_at: String,
    updated_at: String,
}

#[derive(sqlx::FromRow, Clone, PartialEq)]
pub struct ProfileRow {
    pub id: String,
    pub name: String,
    pub settings: String,
    pub printer: String,
    pub paper: String,
    pub notes: String,
    pub is_default: bool,
    pub printer_id: String,
    pub paper_id: String,
    pub cutter_id: String,
    pub own: String,
    pub created_at: String,
    pub updated_at: String,
}

impl ProfileRow {
    fn ids(&self) -> Ids {
        Ids { printer: self.printer_id.clone(), paper: self.paper_id.clone(), cutter: self.cutter_id.clone() }
    }
    fn own(&self) -> Map<String, Value> {
        parse(&self.own).as_object().cloned().unwrap_or_default()
    }
    fn set_own(&mut self, group: Group, how: Option<&str>) {
        let mut own = self.own();
        match how {
            Some(how) => own.insert(group.name().into(), json!(how)),
            None => own.remove(group.name()),
        };
        self.own = Value::Object(own).to_string();
    }
    fn stored(&self) -> Map<String, Value> {
        parse(&self.settings).as_object().cloned().unwrap_or_default()
    }
}

/// How sent settings are read.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Sent<'a> {
    /// A whole profile from an app that knows no gear: a number that differs from the one it was
    /// shown is a change.
    Whole,
    /// A whole profile naming its gear: its numbers are the gear's.
    Named,
    /// These settings, asked for by name.
    Only(&'a Map<String, Value>),
}

/// A sheet added to a log.
pub struct Added {
    pub new: bool,
    /// The numbers the sheet's log set, before and after; None when nothing was asked to be set.
    pub set: Option<(Value, Value)>,
    /// The paper it was logged on when that isn't the profile's.
    pub elsewhere: Option<String>,
}

#[derive(Clone, Default)]
pub struct Account {
    owner: String,
    pub items: Vec<Item>,
    numbers: Vec<Number>,
    readings: Vec<Reading>,
    studio: Vec<Studio>,
    presets: Vec<Preset>,
    pub profiles: Vec<ProfileRow>,
}

fn parse(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or(Value::Null)
}

fn is_id(id: &str) -> bool {
    (8..=32).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn kind_words(kind: &str) -> &'static str {
    match kind {
        "printer" => "printer",
        "paper" => "paper",
        _ => "cutter",
    }
}

impl Account {
    pub async fn load(conn: &mut SqliteConnection, owner: &str) -> AppResult<Self> {
        Ok(Self {
            owner: owner.into(),
            items: sqlx::query_as("SELECT id, kind, name, notes, page, page_w, page_h, merged_into, created_at, updated_at FROM print_gear WHERE owner_id = ? ORDER BY name COLLATE NOCASE, id").bind(owner).fetch_all(&mut *conn).await?,
            numbers: sqlx::query_as("SELECT what, printer_id, paper_id, cutter_id, key, value, updated_at FROM print_numbers WHERE owner_id = ?").bind(owner).fetch_all(&mut *conn).await?,
            readings: sqlx::query_as("SELECT seq, kind, printer_id, paper_id, cutter_id, profile_id, record FROM print_readings WHERE owner_id = ? ORDER BY seq").bind(owner).fetch_all(&mut *conn).await?,
            studio: sqlx::query_as("SELECT id, cutter_id, date, time, note, upto, after, created_at FROM print_studio_changes WHERE owner_id = ? ORDER BY date, COALESCE(time, ''), created_at, id").bind(owner).fetch_all(&mut *conn).await?,
            presets: sqlx::query_as("SELECT id, printer_id, paper_id, doc, chosen, created_at, updated_at FROM print_presets WHERE owner_id = ? ORDER BY chosen DESC, created_at, id").bind(owner).fetch_all(&mut *conn).await?,
            profiles: sqlx::query_as("SELECT id, name, settings, printer, paper, notes, is_default, printer_id, paper_id, cutter_id, own, created_at, updated_at FROM print_profiles WHERE owner_id = ? ORDER BY is_default DESC, name COLLATE NOCASE, id").bind(owner).fetch_all(&mut *conn).await?,
        })
    }

    /// Writes back what differs from `was`. Every statement binds the owner, and a row made here
    /// whose id is another account's is refused by the primary key.
    async fn save(&self, conn: &mut SqliteConnection, was: &Self) -> AppResult<()> {
        let owner = &self.owner;
        // Names are unique among an account's gear: what goes or gives up a name goes first.
        for i in was.items.iter().filter(|i| !self.items.iter().any(|n| n.id == i.id)) {
            sqlx::query("DELETE FROM print_gear WHERE id = ? AND owner_id = ?").bind(&i.id).bind(owner).execute(&mut *conn).await?;
        }
        let mut changed: Vec<&Item> = self.items.iter().filter(|i| !was.items.contains(i)).collect();
        changed.sort_by_key(|i| i.merged_into.is_none());
        for i in changed {
            let sql = if was.items.iter().any(|w| w.id == i.id) {
                "UPDATE print_gear SET kind = ?, name = ?, notes = ?, page = ?, page_w = ?, page_h = ?, merged_into = ?, created_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?"
            } else {
                "INSERT INTO print_gear (kind, name, notes, page, page_w, page_h, merged_into, created_at, updated_at, id, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            };
            sqlx::query(sql).bind(&i.kind).bind(&i.name).bind(&i.notes).bind(&i.page).bind(i.page_w).bind(i.page_h).bind(&i.merged_into).bind(&i.created_at).bind(&i.updated_at).bind(&i.id).bind(owner).execute(&mut *conn).await?;
        }
        for n in was.numbers.iter().filter(|n| !self.numbers.contains(n)) {
            sqlx::query("DELETE FROM print_numbers WHERE owner_id = ? AND what = ? AND printer_id = ? AND paper_id = ? AND cutter_id = ? AND key = ?")
                .bind(owner).bind(&n.what).bind(&n.printer_id).bind(&n.paper_id).bind(&n.cutter_id).bind(&n.key).execute(&mut *conn).await?;
        }
        for n in self.numbers.iter().filter(|n| !was.numbers.contains(n)) {
            sqlx::query("INSERT INTO print_numbers (owner_id, what, printer_id, paper_id, cutter_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
                .bind(owner).bind(&n.what).bind(&n.printer_id).bind(&n.paper_id).bind(&n.cutter_id).bind(&n.key).bind(&n.value).bind(&n.updated_at).execute(&mut *conn).await?;
        }
        for r in was.readings.iter().filter(|r| !self.readings.iter().any(|n| n.seq == r.seq)) {
            sqlx::query("DELETE FROM print_readings WHERE seq = ? AND owner_id = ?").bind(r.seq).bind(owner).execute(&mut *conn).await?;
        }
        for r in self.readings.iter().filter(|r| !was.readings.contains(r)) {
            let sql = if was.readings.iter().any(|w| w.seq == r.seq) {
                "UPDATE print_readings SET kind = ?, printer_id = ?, paper_id = ?, cutter_id = ?, profile_id = ?, record = ? WHERE seq = ? AND owner_id = ?"
            } else {
                // The id is the table's to give: another account may have taken the next one.
                "INSERT INTO print_readings (kind, printer_id, paper_id, cutter_id, profile_id, record, seq, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            };
            let new = !was.readings.iter().any(|w| w.seq == r.seq);
            sqlx::query(sql).bind(&r.kind).bind(&r.printer_id).bind(&r.paper_id).bind(&r.cutter_id).bind(&r.profile_id).bind(&r.record).bind((!new).then_some(r.seq)).bind(owner).execute(&mut *conn).await?;
        }
        for s in was.studio.iter().filter(|s| !self.studio.contains(s)) {
            sqlx::query("DELETE FROM print_studio_changes WHERE id = ? AND owner_id = ?").bind(&s.id).bind(owner).execute(&mut *conn).await?;
        }
        for s in self.studio.iter().filter(|s| !was.studio.contains(s)) {
            sqlx::query("INSERT INTO print_studio_changes (id, owner_id, cutter_id, date, time, note, upto, after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
                .bind(&s.id).bind(owner).bind(&s.cutter_id).bind(&s.date).bind(&s.time).bind(&s.note).bind(s.upto).bind(&s.after).bind(&s.created_at).execute(&mut *conn).await?;
        }
        for p in was.presets.iter().filter(|p| !self.presets.contains(p)) {
            sqlx::query("DELETE FROM print_presets WHERE id = ? AND owner_id = ?").bind(&p.id).bind(owner).execute(&mut *conn).await?;
        }
        for p in self.presets.iter().filter(|p| !was.presets.contains(p)) {
            sqlx::query("INSERT INTO print_presets (id, owner_id, printer_id, paper_id, doc, chosen, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
                .bind(&p.id).bind(owner).bind(&p.printer_id).bind(&p.paper_id).bind(&p.doc).bind(p.chosen).bind(&p.created_at).bind(&p.updated_at).execute(&mut *conn).await?;
        }
        for p in was.profiles.iter().filter(|p| !self.profiles.iter().any(|n| n.id == p.id)) {
            sqlx::query("DELETE FROM print_profiles WHERE id = ? AND owner_id = ?").bind(&p.id).bind(owner).execute(&mut *conn).await?;
        }
        // One default an account: the one that stops being it goes first.
        let mut changed: Vec<&ProfileRow> = self.profiles.iter().filter(|p| !was.profiles.contains(p)).collect();
        changed.sort_by_key(|p| p.is_default);
        for p in changed {
            let sql = if was.profiles.iter().any(|w| w.id == p.id) {
                "UPDATE print_profiles SET name = ?, settings = ?, printer = ?, paper = ?, notes = ?, is_default = ?, printer_id = ?, paper_id = ?, cutter_id = ?, own = ?, created_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?"
            } else {
                "INSERT INTO print_profiles (name, settings, printer, paper, notes, is_default, printer_id, paper_id, cutter_id, own, created_at, updated_at, id, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            };
            sqlx::query(sql).bind(&p.name).bind(&p.settings).bind(&p.printer).bind(&p.paper).bind(&p.notes).bind(p.is_default).bind(&p.printer_id).bind(&p.paper_id).bind(&p.cutter_id).bind(&p.own).bind(&p.created_at).bind(&p.updated_at).bind(&p.id).bind(owner).execute(&mut *conn).await?;
        }
        Ok(())
    }

    // ── printers, papers and cutters ──

    /// The gear with this id, following one that was merged into another.
    pub fn item(&self, kind: &str, id: &str) -> Option<&Item> {
        let mut found = self.items.iter().find(|i| i.id == id && i.kind == kind)?;
        for _ in 0..MAX_ITEMS {
            match &found.merged_into {
                None => return Some(found),
                Some(into) => found = self.items.iter().find(|i| i.id == *into && i.kind == kind)?,
            }
        }
        None
    }

    pub fn of(&self, kind: &str) -> impl Iterator<Item = &Item> {
        let kind = kind.to_string();
        self.items.iter().filter(move |i| i.kind == kind && i.merged_into.is_none())
    }

    fn named(&self, kind: &str, name: &str) -> Option<&Item> {
        self.of(kind).find(|i| i.name == name)
    }

    fn name_of(&self, kind: &str, id: &str) -> String {
        self.item(kind, id).map(|i| i.name.clone()).unwrap_or_default()
    }

    fn add_item(&mut self, kind: &str, name: &str) -> AppResult<String> {
        self.room(kind)?;
        let (id, at) = (new_id(), now());
        self.items.push(Item { id: id.clone(), kind: kind.into(), name: name.into(), notes: String::new(), page: None, page_w: None, page_h: None, merged_into: None, created_at: at.clone(), updated_at: at });
        Ok(id)
    }

    fn room(&self, kind: &str) -> AppResult<()> {
        if self.of(kind).count() >= MAX_ITEMS {
            return Err(bad(format!("You have {MAX_ITEMS} {}s, the most an account keeps. Delete one first.", kind_words(kind))));
        }
        Ok(())
    }

    fn uses(&self, id: &str) -> impl Iterator<Item = &ProfileRow> {
        let id = id.to_string();
        self.profiles.iter().filter(move |p| p.printer_id == id || p.paper_id == id || p.cutter_id == id)
    }

    /// Make or change one: only what `v` has changes. Its id is the client's, so a retry makes it once.
    pub fn put_item(&mut self, id: &str, v: &Value) -> AppResult<()> {
        if !is_id(id) {
            return Err(bad("id: 8 to 32 letters, digits, - or _"));
        }
        let at = now();
        let known = self.items.iter().position(|i| i.id == id && i.merged_into.is_none());
        let kind = match known {
            Some(n) => self.items[n].kind.clone(),
            None => v["kind"].as_str().filter(|k| ["printer", "paper", "cutter"].contains(k)).ok_or_else(|| bad("kind: printer, paper or cutter"))?.to_string(),
        };
        let name = match v.get("name").filter(|n| !n.is_null()) {
            Some(n) => Some(text(n, NAME_MAX).ok_or_else(|| bad(format!("Give the {} a name.", kind_words(&kind))))?),
            None if known.is_none() => return Err(bad(format!("Give the {} a name.", kind_words(&kind)))),
            None => None,
        };
        if let Some(name) = &name
            && let Some(other) = self.named(&kind, name)
            && other.id != id
        {
            return Err(AppError::Conflict(format!("You already have a {} called \"{name}\".", kind_words(&kind))));
        }
        let page = match v.get("page") {
            None => None,
            Some(Value::Null) => Some((None, None, None)),
            Some(p) => {
                let name = p.as_str().filter(|p| ["letter", "legal", "tabloid", "superb", "a4", "a3", "archb", "custom"].contains(p)).ok_or_else(|| bad("page: a page size Yama prints"))?;
                let side = |k: &str| v[k].as_f64().filter(|n| (50.0..=1500.0).contains(n)).ok_or_else(|| bad(format!("{k}: 50 to 1500 mm")));
                Some(if name == "custom" { (Some("custom".to_string()), Some(side("page_w")?), Some(side("page_h")?)) } else { (Some(name.to_string()), None, None) })
            }
        };
        let n = match known {
            Some(n) => n,
            None => {
                self.room(&kind)?;
                self.items.push(Item { id: id.into(), kind: kind.clone(), name: String::new(), notes: String::new(), page: None, page_w: None, page_h: None, merged_into: None, created_at: at.clone(), updated_at: at.clone() });
                self.items.len() - 1
            }
        };
        let item = &mut self.items[n];
        let was = item.clone();
        if let Some(name) = name {
            item.name = name;
        }
        if let Some(notes) = v.get("notes").and_then(Value::as_str) {
            item.notes = long_text(notes);
        }
        if let Some((page, w, h)) = page.filter(|_| kind == "paper") {
            (item.page, item.page_w, item.page_h) = (page, w, h);
        }
        if *item != was {
            item.updated_at = at;
        }
        self.settle_all();
        Ok(())
    }

    /// Takes one away, with its numbers, sheets and presets. One a profile still names stays.
    pub fn delete_item(&mut self, id: &str) -> AppResult<()> {
        let item = self.items.iter().find(|i| i.id == id && i.merged_into.is_none()).ok_or(AppError::NotFound("printer, paper or cutter"))?;
        let kind = kind_words(&item.kind);
        if let Some(p) = self.uses(id).next() {
            return Err(AppError::Conflict(format!("\"{}\" uses this {kind}. Choose another there, or delete that profile, first.", p.name)));
        }
        let here = |a: &str, b: &str, c: &str| a == id || b == id || c == id;
        self.numbers.retain(|n| !here(&n.printer_id, &n.paper_id, &n.cutter_id));
        self.presets.retain(|p| !here(&p.printer_id, &p.paper_id, ""));
        self.studio.retain(|s| s.cutter_id != id);
        // A cut sheet is the cutter's: deleting the paper it was cut on only forgets which that was.
        self.readings.retain(|r| if r.kind == "cut" { r.cutter_id != id } else { !here(&r.printer_id, &r.paper_id, "") });
        for r in self.readings.iter_mut().filter(|r| r.paper_id == id) {
            r.paper_id = String::new();
        }
        self.items.retain(|i| i.id != id && i.merged_into.as_deref() != Some(id));
        Ok(())
    }

    /// Makes two of a kind one: `into` keeps its own numbers and takes the other's where it has
    /// none, with every sheet and preset. A profile whose number would change keeps its own and asks.
    pub fn merge(&mut self, id: &str, into: &str) -> AppResult<()> {
        let missing = || AppError::NotFound("printer, paper or cutter");
        let kind = self.items.iter().find(|i| i.id == id).ok_or_else(missing)?.kind.clone();
        let (from, to) = (self.item(&kind, id).ok_or_else(missing)?.id.clone(), self.item(&kind, into).ok_or_else(missing)?.id.clone());
        if from == to {
            // Sent again: they are one already.
            return if id == into { Err(bad("Choose two different ones to merge.")) } else { Ok(()) };
        }
        let before: Vec<(String, Value, Vec<(Group, &str)>)> = self.profiles.iter().map(|p| (p.id.clone(), Value::Object(self.settings(p)), self.states(p))).collect();
        let move_id = |x: &mut String| {
            if *x == from {
                *x = to.clone();
            }
        };
        let (moved, mut kept): (Vec<Number>, Vec<Number>) = std::mem::take(&mut self.numbers).into_iter().partition(|n| [&n.printer_id, &n.paper_id, &n.cutter_id].contains(&&from));
        for mut n in moved {
            move_id(&mut n.printer_id);
            move_id(&mut n.paper_id);
            move_id(&mut n.cutter_id);
            if !kept.iter().any(|k| (&k.what, &k.printer_id, &k.paper_id, &k.cutter_id, &k.key) == (&n.what, &n.printer_id, &n.paper_id, &n.cutter_id, &n.key)) {
                kept.push(n);
            }
        }
        self.numbers = kept;
        for r in &mut self.readings {
            // A sheet that never said its paper keeps the name it was logged under.
            if kind == "paper" && r.paper_id == from {
                let mut record = parse(&r.record);
                if record["paper"].as_str().is_none_or(str::is_empty) {
                    record["paper"] = json!(self.items.iter().find(|i| i.id == from).map(|i| i.name.clone()));
                    r.record = record.to_string();
                }
            }
            move_id(&mut r.printer_id);
            move_id(&mut r.paper_id);
            move_id(&mut r.cutter_id);
        }
        for s in &mut self.studio {
            move_id(&mut s.cutter_id);
        }
        let taken: Vec<(String, String)> = self.presets.iter().filter(|p| p.chosen && p.printer_id != from && p.paper_id != from).map(|p| (p.printer_id.clone(), p.paper_id.clone())).collect();
        for p in &mut self.presets {
            let mine = p.printer_id == from || p.paper_id == from;
            move_id(&mut p.printer_id);
            move_id(&mut p.paper_id);
            if mine && taken.contains(&(p.printer_id.clone(), p.paper_id.clone())) {
                p.chosen = false;
            }
        }
        let at = now();
        for p in &mut self.profiles {
            move_id(&mut p.printer_id);
            move_id(&mut p.paper_id);
            move_id(&mut p.cutter_id);
        }
        if let Some(i) = self.items.iter_mut().find(|i| i.id == from) {
            i.merged_into = Some(to.clone());
            i.updated_at = at;
        }
        for (id, was, states) in before {
            let Some(n) = self.profiles.iter().position(|p| p.id == id) else { continue };
            for (group, state) in states {
                let Some(t) = target(group, &self.profiles[n].ids(), &was).filter(|_| !["ask", "own"].contains(&state)) else { continue };
                let had = pick(group, &was);
                let now = self.number(&t);
                // Never set and now set: the other's sheets speak for it. Set to something else: ask.
                if state == "gear" && now.is_some_and(|v| !same_numbers(group, &v, &had)) {
                    self.keep_own(n, group, &had, "ask");
                }
            }
        }
        self.settle_all();
        Ok(())
    }

    // ── numbers ──

    pub fn number(&self, t: &Target) -> Option<Value> {
        self.numbers.iter().find(|n| n.is(t)).map(Number::json)
    }

    /// A cutter's Cut offset for a mat, if it has one.
    pub fn cut_offset(&self, cutter: &str, mat: &str) -> Option<Value> {
        let cutter = self.item("cutter", cutter)?.id.clone();
        self.number(&Target { what: Group::CutOffset.name().into(), ids: Ids { cutter, ..Ids::default() }, key: mat.into() })
    }

    fn set_number(&mut self, t: &Target, value: Option<&Value>) {
        let had = self.number(t);
        if had.as_ref() == value {
            return;
        }
        self.numbers.retain(|n| !n.is(t));
        if let Some(v) = value {
            self.numbers.push(Number { what: t.what.clone(), printer_id: t.ids.printer.clone(), paper_id: t.ids.paper.clone(), cutter_id: t.ids.cutter.clone(), key: t.key.clone(), value: v.to_string(), updated_at: now() });
        }
    }

    /// How a profile gets each of its numbers: `gear` (its printer, paper or cutter has it), `unset`
    /// (they don't yet: not calibrated), `ask` (its own, until the owner says which is right), `own`
    /// (its own, as they chose) or `free` (it names no gear for them, so they are its own).
    pub fn states(&self, p: &ProfileRow) -> Vec<(Group, &'static str)> {
        let (own, stored) = (p.own(), parse(&p.settings));
        GROUPS
            .into_iter()
            .map(|g| {
                let state = match (target(g, &p.ids(), &stored), own.get(g.name()).and_then(Value::as_str)) {
                    (None, _) => "free",
                    (Some(_), Some("keep")) => "own",
                    (Some(_), Some(_)) => "ask",
                    (Some(t), None) => {
                        if self.number(&t).is_some() { "gear" } else { "unset" }
                    }
                };
                (g, state)
            })
            .collect()
    }

    /// A profile's settings with the numbers it uses.
    pub fn settings(&self, p: &ProfileRow) -> Map<String, Value> {
        let mut out = p.stored();
        let stored = Value::Object(out.clone());
        for (g, state) in self.states(p) {
            match state {
                "gear" => {
                    if let Some(v) = target(g, &p.ids(), &stored).and_then(|t| self.number(&t)) {
                        put_numbers(g, &mut out, &v);
                    }
                }
                "unset" => put_numbers(g, &mut out, &pick(g, &Value::Null)),
                _ => {}
            }
        }
        out
    }

    /// The numbers a group's settings have now for a project on this profile, and how (`states`).
    /// They follow the project's own mat and turn, which needn't be the profile's (core `currentNumbers`).
    pub fn current(&self, p: &ProfileRow, group: Group, settings: &Value) -> (Value, &'static str) {
        let stored = parse(&p.settings);
        let state = self.states(p).into_iter().find(|(g, _)| *g == group).map_or("unset", |(_, s)| s);
        let (here, there) = (target(group, &p.ids(), settings), target(group, &p.ids(), &stored));
        match (state, here) {
            ("free", _) | (_, None) => (pick(group, &stored), "free"),
            ("ask" | "own", here) if here == there => (pick(group, &stored), state),
            (_, Some(t)) => match self.number(&t) {
                Some(v) => (v, "gear"),
                None => (pick(group, &Value::Null), "unset"),
            },
        }
    }

    /// Puts the numbers a project follows into its settings, as they are now. One whose profile is
    /// gone keeps the copy it was last saved with.
    pub fn bring_up_to_date(&self, settings: &mut Map<String, Value>) {
        let Some(p) = settings.get("profileId").and_then(Value::as_str).and_then(|id| self.profiles.iter().find(|p| p.id == id)) else { return };
        for (group, key) in LIVE_KEYS {
            if settings.get(key) == Some(&json!(true)) {
                let (v, _) = self.current(p, group, &Value::Object(settings.clone()));
                put_numbers(group, settings, &v);
            }
        }
    }

    /// Writes the numbers each profile uses, and its gear's names, into the profile.
    fn settle_all(&mut self) {
        for n in 0..self.profiles.len() {
            let p = &self.profiles[n];
            let settings = self.settings(p);
            let (printer, paper) = (self.name_of("printer", &p.printer_id), self.name_of("paper", &p.paper_id));
            let p = &mut self.profiles[n];
            let was = p.clone();
            if settings != p.stored() {
                p.settings = Value::Object(settings).to_string();
            }
            if !p.printer_id.is_empty() {
                p.printer = printer;
            }
            if !p.paper_id.is_empty() {
                p.paper = paper;
            }
            if *p != was {
                p.updated_at = now();
            }
        }
    }

    fn keep_own(&mut self, n: usize, group: Group, value: &Value, how: &str) {
        let p = &mut self.profiles[n];
        let mut settings = p.stored();
        put_numbers(group, &mut settings, value);
        p.settings = Value::Object(settings).to_string();
        p.set_own(group, Some(how));
    }

    /// Sets a profile's numbers as asked for by name: its gear's, or its own when it keeps its own.
    fn set_for(&mut self, n: usize, group: Group, value: &Value) {
        let p = &self.profiles[n];
        let t = target(group, &p.ids(), &parse(&p.settings)).filter(|_| !p.own().contains_key(group.name()));
        match t {
            Some(t) => self.set_number(&t, Some(value)),
            None => {
                let p = &mut self.profiles[n];
                let mut settings = p.stored();
                put_numbers(group, &mut settings, value);
                p.settings = Value::Object(settings).to_string();
            }
        }
    }

    /// Sets numbers on the gear itself. With `everyone`, that settles the question: every profile
    /// with this gear uses them from now on. One `value` doesn't name stays as it is on the gear, or
    /// is as nobody set it when the gear has none. Returns the numbers it has now.
    pub fn set_gear_number(&mut self, group: Group, t: &Target, value: Option<&Value>, everyone: bool) -> AppResult<Option<Value>> {
        for (kind, id) in [("printer", &t.ids.printer), ("paper", &t.ids.paper), ("cutter", &t.ids.cutter)] {
            if !id.is_empty() && self.item(kind, id).is_none_or(|i| i.id != *id) {
                return Err(AppError::NotFound("printer, paper or cutter"));
            }
        }
        let value = value.map(|v| over(group, &self.number(t).unwrap_or_else(|| pick(group, &Value::Null)), v));
        self.set_number(t, value.as_ref());
        for n in 0..self.profiles.len() {
            let p = &self.profiles[n];
            let stored = parse(&p.settings);
            if target(group, &p.ids(), &stored).as_ref() == Some(t) && (everyone || value.as_ref().is_some_and(|v| p.own().get(group.name()) == Some(&json!("ask")) && same_numbers(group, v, &pick(group, &stored)))) {
                self.profiles[n].set_own(group, None);
            }
        }
        self.settle_all();
        Ok(value)
    }

    // ── profiles ──

    fn profile(&self, id: &str) -> AppResult<usize> {
        self.profiles.iter().position(|p| p.id == id).ok_or(AppError::NotFound("print profile"))
    }

    /// Refuses a change meant for gear, a mat or a turn that isn't the profile's any more: it was read or
    /// typed on a page showing the profile as it was. `at` says where, for each group ("cut_offset":
    /// {"cutter_id", "key"}); what it leaves out isn't compared, so an app that sends none saves as before.
    fn still_at(&self, n: usize, at: &Map<String, Value>) -> AppResult<()> {
        let p = &self.profiles[n];
        for (what, said) in at {
            let group = Group::from_name(what).ok_or_else(|| bad(format!("at.{what}: backs, colour, cut_offset or cut_settings")))?;
            let said = said.as_object().ok_or_else(|| bad(format!("at.{what}: the ids and key the numbers are for")))?;
            let word = |k: &str| said.get(k).map(|v| v.as_str().ok_or_else(|| bad(format!("at.{what}.{k}: text")))).transpose();
            let now = place(group, &p.ids(), &parse(&p.settings));
            for kind in group.gear() {
                // One merged into another since is that one.
                let id = word(&format!("{kind}_id"))?.map(|id| self.item(kind, id).map_or(id, |i| &i.id));
                if id.is_some_and(|id| id != now.ids.of(kind)) {
                    let name = self.name_of(kind, now.ids.of(kind));
                    return Err(moved(&if name.is_empty() { format!("it names no {} now", kind_words(kind)) } else { format!("its {} is \"{name}\" now", kind_words(kind)) }));
                }
            }
            if word("key")?.is_some_and(|k| k != now.key) {
                return Err(moved(&match group {
                    Group::CutOffset => format!("it cuts on the {} mat now", if now.key == "sticky" { "standard" } else { "electrostatic" }),
                    _ => "it turns the sheet another way now".into(),
                }));
            }
        }
        Ok(())
    }

    /// The gear a profile's words name. A new name renames the gear when no other profile uses it
    /// and the name is free (a paper's name corrected keeps its numbers and sheets), else it's another.
    fn link(&mut self, kind: &str, n: Option<usize>, name: &str) -> AppResult<String> {
        let current = n.map(|n| if kind == "printer" { self.profiles[n].printer_id.clone() } else { self.profiles[n].paper_id.clone() }).unwrap_or_default();
        if name.is_empty() {
            return Ok(String::new());
        }
        if let Some(i) = self.named(kind, name) {
            return Ok(i.id.clone());
        }
        if !current.is_empty() && self.uses(&current).count() == 1 {
            if let Some(i) = self.items.iter_mut().find(|i| i.id == current) {
                i.name = name.into();
                i.updated_at = now();
            }
            return Ok(current);
        }
        self.add_item(kind, name)
    }

    /// The cutter a profile that cuts has when nobody named one: the account's only one. With
    /// several, none: nobody can tell which.
    fn only_cutter(&mut self) -> AppResult<String> {
        let all: Vec<String> = self.of("cutter").map(|i| i.id.clone()).collect();
        match all.as_slice() {
            [] => self.add_item("cutter", "My cutter"),
            [one] => Ok(one.clone()),
            _ => Ok(String::new()),
        }
    }

    /// Makes or replaces a profile's words, layout and gear, and says where its numbers go.
    pub fn put_profile(&mut self, id: &str, p: &super::profiles::Profile) -> AppResult<()> {
        self.write_profile(id, p, if p.gear.is_some() && !p.keep_numbers { Sent::Named } else { Sent::Whole })
    }

    fn write_profile(&mut self, id: &str, p: &super::profiles::Profile, sent: Sent<'_>) -> AppResult<()> {
        let at = now();
        let old = self.profiles.iter().position(|x| x.id == id);
        // What the profile was, as the sender last saw it.
        let was = old.map(|n| {
            let r = &self.profiles[n];
            (r.ids(), Value::Object(self.settings(r)), r.own(), r.name.clone())
        });
        let mut ids = match &p.gear {
            Some(g) => {
                let known = |kind: &str, id: &str| match id {
                    "" => Ok(String::new()),
                    id => self.item(kind, id).map(|i| i.id.clone()).ok_or_else(|| bad(format!("You have no such {}.", kind_words(kind)))),
                };
                Ids { printer: known("printer", &g.printer)?, paper: known("paper", &g.paper)?, cutter: known("cutter", &g.cutter)? }
            }
            None => Ids {
                printer: self.link("printer", old, &p.printer)?,
                paper: self.link("paper", old, &p.paper)?,
                cutter: p.cutter_id.clone().or_else(|| was.as_ref().map(|w| w.0.cutter.clone())).unwrap_or_default(),
            },
        };
        if p.gear.is_none() && ids.cutter.is_empty() && cuts(&p.settings) {
            ids.cutter = self.only_cutter()?;
        }
        let mut settings = p.settings.as_object().cloned().unwrap_or_default();
        // A profile is the settings, never a pointer to a profile (a project's settings name theirs).
        settings.remove("profileId");
        for (_, k) in LIVE_KEYS {
            settings.remove(k);
        }
        if p.default {
            for x in &mut self.profiles {
                x.is_default = false;
            }
        }
        let n = match old {
            Some(n) => n,
            None => {
                self.profiles.push(ProfileRow {
                    id: id.into(), name: String::new(), settings: "{}".into(), printer: String::new(), paper: String::new(), notes: String::new(), is_default: false,
                    printer_id: String::new(), paper_id: String::new(), cutter_id: String::new(), own: "{}".into(), created_at: at.clone(), updated_at: at.clone(),
                });
                self.profiles.len() - 1
            }
        };
        let given = Value::Object(settings);
        let row = &mut self.profiles[n];
        (row.name, row.notes, row.is_default) = (p.name.clone(), p.notes.clone(), p.default);
        // With gear these are its names (settle_all), kept for an app that only knows the words.
        (row.printer, row.paper) = match &p.gear {
            Some(_) => (String::new(), String::new()),
            None => (p.printer.clone(), p.paper.clone()),
        };
        (row.printer_id, row.paper_id, row.cutter_id) = (ids.printer.clone(), ids.paper.clone(), ids.cutter.clone());
        (row.settings, row.updated_at) = (given.to_string(), at);
        self.rehome(id, &ids);
        for g in GROUPS {
            let Some(t) = target(g, &ids, &given) else {
                self.profiles[n].set_own(g, None);
                continue;
            };
            let sent_numbers = if p.partial.contains(&g) { over(g, &self.number(&t).unwrap_or_else(|| pick(g, &Value::Null)), &given) } else { pick(g, &given) };
            let shown = was.as_ref().map(|w| pick(g, &w.1));
            let was_at = was.as_ref().and_then(|w| target(g, &w.0, &w.1));
            let how = was.as_ref().and_then(|w| w.2.get(g.name()).and_then(Value::as_str)).filter(|_| was_at.as_ref() == Some(&t)).map(String::from);
            // New to this gear: a new profile, or one that now names other gear or turns the sheet another way.
            let fresh = was_at.as_ref() != Some(&t);
            // Numbers that are its own come with it to gear it now names, for the mat and turn they were for.
            let comes = was.as_ref().is_some_and(|w| was_at.is_none() && key(g, &w.1) == t.key);
            if let Sent::Only(only) = sent
                && g.keys().iter().any(|k| only.contains_key(*k))
            {
                // What isn't given stays as it is where these go, never as it was on the gear, mat or turn it leaves.
                let base = if fresh { self.number(&t).or_else(|| shown.clone().filter(|_| comes)) } else { shown };
                let only = Value::Object(only.clone());
                let sent_numbers = over(g, &base.unwrap_or_else(|| pick(g, &Value::Null)), &only);
                match how {
                    Some(how) => self.keep_own(n, g, &sent_numbers, &how),
                    None => {
                        self.profiles[n].set_own(g, None);
                        self.set_number(&t, Some(&sent_numbers));
                    }
                }
                continue;
            }
            // Numbers of its own, brought to gear it now names; or changed by an app that knows no gear.
            // Another paper or printer named in words, with no numbers yet: that app can't show "not
            // calibrated", so its backs don't quietly go to 0. They stay, and are asked about.
            let renamed = p.gear.is_none() && fresh && was.as_ref().is_some_and(|w| w.0 != ids) && self.number(&t).is_none() && !is_unset(g, &sent_numbers);
            let free = was.is_some() && was_at.is_none();
            let brought = free || renamed;
            let changed = sent == Sent::Whole && shown.as_ref().is_none_or(|o| !same_numbers(g, o, &sent_numbers));
            if !(brought || changed) {
                match (how, shown) {
                    (Some(how), Some(own)) => self.keep_own(n, g, &own, &how),
                    _ => self.profiles[n].set_own(g, None),
                }
                continue;
            }
            let gear = self.number(&t);
            if gear.as_ref().is_some_and(|v| same_numbers(g, v, &sent_numbers)) || (fresh && is_unset(g, &sent_numbers) && !p.given.contains(&g)) {
                self.profiles[n].set_own(g, None);
            } else if let Some(how) = how {
                self.keep_own(n, g, &sent_numbers, &how);
            } else {
                let others = (0..self.profiles.len()).any(|m| m != n && target(g, &self.profiles[m].ids(), &parse(&self.profiles[m].settings)).as_ref() == Some(&t));
                // Another paper's numbers, copied along with its profile: nobody measured them here.
                let borrowed = fresh && g != Group::CutOffset && self.numbers.iter().any(|x| x.what == t.what && !x.is(&t) && same_numbers(g, &x.json(), &sent_numbers));
                // Its own from before it named gear, for a mat or turn it leaves in the same change.
                let moved = free && !comes && !changed;
                // A number the gear has is never replaced by a whole save: it may be an old copy, sent by an
                // app that hasn't seen the newer one.
                if borrowed || moved || gear.is_some() || (others && self.asks(g, &t)) {
                    self.keep_own(n, g, &sent_numbers, "ask");
                } else {
                    self.profiles[n].set_own(g, None);
                    self.set_number(&t, Some(&sent_numbers));
                }
            }
        }
        self.settle_all();
        Ok(())
    }

    /// Whether profiles with this gear are waiting for the owner to say whose number is right.
    fn asks(&self, group: Group, t: &Target) -> bool {
        self.profiles.iter().any(|p| p.own().get(group.name()) == Some(&json!("ask")) && target(group, &p.ids(), &parse(&p.settings)).as_ref() == Some(t))
    }

    /// Changes only what's given: words, gear, settings by name, and which numbers it keeps as its own.
    pub fn patch_profile(&mut self, id: &str, p: &super::profiles::ProfilePatch) -> AppResult<()> {
        let n = self.profile(id)?;
        self.still_at(n, &p.at)?;
        let row = &self.profiles[n];
        let mut settings = self.settings(row);
        for (k, v) in &p.settings {
            settings.insert(k.clone(), v.clone());
        }
        let mut merged = super::profiles::Profile::from_json(&json!({
            "name": p.name.as_deref().unwrap_or(&row.name),
            "printer": p.printer.as_deref().unwrap_or(&row.printer),
            "paper": p.paper.as_deref().unwrap_or(&row.paper),
            "notes": p.notes.as_deref().unwrap_or(&row.notes),
            "default": p.default.unwrap_or(row.is_default),
            "settings": Value::Object(settings),
        }))?;
        // Named in words (without ids): found or made, as an app that knows no gear names them.
        let words = p.printer_id.is_none() && p.paper_id.is_none() && (p.printer.is_some() || p.paper.is_some());
        if words {
            merged.cutter_id = p.cutter_id.clone().filter(|c| c.is_empty() || self.item("cutter", c).is_some());
        } else if p.printer_id.is_some() || p.paper_id.is_some() || p.cutter_id.is_some() {
            let ids = row.ids();
            merged.gear = Some(Ids { printer: p.printer_id.clone().unwrap_or(ids.printer), paper: p.paper_id.clone().unwrap_or(ids.paper), cutter: p.cutter_id.clone().unwrap_or(ids.cutter) });
        }
        let changes: Map<String, Value> = p.settings.clone();
        self.write_profile(id, &merged, Sent::Only(&changes))?;
        for (what, how) in &p.own {
            let group = Group::from_name(what).ok_or_else(|| bad(format!("own.{what}: backs, colour, cut_offset or cut_settings")))?;
            let numbers = pick(group, &parse(&self.profiles[n].settings));
            match how.as_str() {
                Some("keep") if target(group, &self.profiles[n].ids(), &parse(&self.profiles[n].settings)).is_some() => self.keep_own(n, group, &numbers, "keep"),
                Some("keep") => {}
                Some("follow") => self.profiles[n].set_own(group, None),
                _ => return Err(bad(format!("own.{what}: keep or follow"))),
            }
        }
        self.settle_all();
        Ok(())
    }

    /// Answers how many sheets went with it.
    pub fn delete_profile(&mut self, id: &str) -> AppResult<usize> {
        let n = self.profile(id)?;
        self.profiles.remove(n);
        let had = self.readings.len();
        // Its gear keeps its sheets; those that were only ever the profile's go with it.
        self.readings.retain(|r| !(r.profile_id == id && if r.kind == "cut" { r.cutter_id.is_empty() } else { r.printer_id.is_empty() }));
        Ok(had - self.readings.len())
    }

    // ── the sheets read ──

    /// A profile's own sheets go to the gear it now names, each to its own paper.
    fn rehome(&mut self, profile: &str, ids: &Ids) {
        let paper_name = self.name_of("paper", &ids.paper);
        let mut moves: Vec<(usize, String)> = vec![];
        for (n, r) in self.readings.iter().enumerate().filter(|(_, r)| r.profile_id == profile) {
            if r.kind == "cut" && r.cutter_id.is_empty() && !ids.cutter.is_empty() {
                moves.push((n, ids.paper.clone()));
            } else if r.kind == "back" && r.printer_id.is_empty() && !ids.printer.is_empty() && !ids.paper.is_empty() {
                moves.push((n, own_paper(&parse(&r.record), &paper_name).unwrap_or_default()));
            }
        }
        for (n, name) in moves {
            if self.readings[n].kind == "cut" {
                (self.readings[n].cutter_id, self.readings[n].paper_id) = (ids.cutter.clone(), name);
                continue;
            }
            // Past the most papers an account keeps, it stays the profile's.
            let paper = if name.is_empty() { Some(ids.paper.clone()) } else { self.paper_called(&name).ok() };
            if let Some(paper) = paper {
                (self.readings[n].printer_id, self.readings[n].paper_id) = (ids.printer.clone(), paper);
            }
        }
    }

    fn paper_called(&mut self, name: &str) -> AppResult<String> {
        match self.named("paper", name) {
            Some(i) => Ok(i.id.clone()),
            // One merged into another is that one, not a new paper.
            None => match self.items.iter().find(|i| i.kind == "paper" && i.name == name).and_then(|i| self.item("paper", &i.id)) {
                Some(i) => Ok(i.id.clone()),
                None => self.add_item("paper", name),
            },
        }
    }

    /// Whose log a sheet of this profile is in, as (printer, paper, cutter): all empty for its own.
    fn log_of(p: &ProfileRow, kind: &str) -> (String, String, String) {
        match kind {
            "cut" => (String::new(), String::new(), p.cutter_id.clone()),
            _ if p.printer_id.is_empty() || p.paper_id.is_empty() => Default::default(),
            _ => (p.printer_id.clone(), p.paper_id.clone(), String::new()),
        }
    }

    fn in_log(r: &Reading, kind: &str, log: &(String, String, String), profile: &str) -> bool {
        r.kind == kind
            && match kind {
                "cut" => r.cutter_id == log.2 && (!log.2.is_empty() || r.profile_id == profile),
                _ => r.printer_id == log.0 && r.paper_id == log.1 && (!log.0.is_empty() || r.profile_id == profile),
            }
    }

    /// A sheet's record, with its paper under the name that paper has now: a sheet that named one
    /// since renamed or merged into another is of the same paper as the rest. `paperWas` is the
    /// name it was logged under, which the record keeps.
    fn record_now(&self, r: &Reading) -> Value {
        let mut v = parse(&r.record);
        let Some(was) = v["paper"].as_str().map(str::trim).filter(|p| !p.is_empty()).map(String::from) else {
            return v;
        };
        let name = match r.kind.as_str() {
            "back" if !r.printer_id.is_empty() => self.name_of("paper", &r.paper_id),
            // A cutter's log has cuts of every paper, and one may name another than its profile's.
            "cut" if self.named("paper", &was).is_none() => self.items.iter().find(|i| i.kind == "paper" && i.name == was).map(|i| self.name_of("paper", &i.id)).unwrap_or_default(),
            _ => String::new(),
        };
        if !name.is_empty() && !name.eq_ignore_ascii_case(&was) {
            (v["paper"], v["paperWas"]) = (json!(name), json!(was));
        }
        v
    }

    /// A log's sheets, oldest first, as they count: `copy` for one already counted (the same sheet
    /// logged on two profiles), `beforeStudio` for a cut from before the cutter was calibrated in
    /// Studio. Both also say `skip`, so every average leaves them out. `profilePaper` names the
    /// paper of the profile it was logged on, for a sheet that doesn't say its own.
    fn sheets(&self, kind: &str, log: &(String, String, String), profile: &str) -> Vec<Value> {
        let mut found: Vec<(&Reading, Value)> = self.readings.iter().filter(|r| Self::in_log(r, kind, log, profile)).map(|r| (r, self.record_now(r))).collect();
        found.sort_by(|a, b| a.1["date"].as_str().cmp(&b.1["date"].as_str()));
        // Of one sheet's records, the first that isn't left out is the one that counts.
        let sheets = by_sheet(found.iter().map(|(_, v)| v));
        let same_sheet = |a: usize, b: usize| sheets[a] == sheets[b];
        let copy: Vec<bool> = (0..found.len())
            .map(|n| {
                let left_out = |m: usize| found[m].1["skip"] == true;
                (0..found.len()).any(|m| m != n && same_sheet(m, n) && if left_out(m) == left_out(n) { m < n } else { left_out(n) })
            })
            .collect();
        // Cut before a Studio calibration: said of a sheet, by all its records together.
        let before: Vec<bool> = (0..found.len())
            .map(|n| {
                let of: Vec<&(&Reading, Value)> = (0..found.len()).filter(|m| same_sheet(*m, n)).map(|m| &found[m]).collect();
                kind == "cut" && self.studio.iter().any(|s| s.cutter_id == found[n].0.cutter_id && before_studio(s, &of))
            })
            .collect();
        let mut out: Vec<Value> = found
            .iter()
            .zip(copy)
            .zip(before)
            .map(|(((r, v), copy), before)| {
                let mut v = v.clone();
                let paper = self.name_of("paper", &r.paper_id);
                if let Some(o) = v.as_object_mut() {
                    if !paper.is_empty() && o.get("paper").and_then(Value::as_str).is_none_or(str::is_empty) {
                        o.insert("profilePaper".into(), json!(paper));
                    }
                    for (flag, on) in [("copy", copy), ("beforeStudio", before)] {
                        if on {
                            o.insert(flag.into(), json!(true));
                            o.insert("skip".into(), json!(true));
                        }
                    }
                }
                v
            })
            .collect();
        out.drain(..out.len().saturating_sub(LOG_SHOWN));
        out
    }

    /// Adds a sheet to its log (once: a record already there changes nothing). `choose` picks the
    /// numbers to set from the log with the sheet in it. A calibration sheet of another paper goes
    /// in that paper's log, and what it sets is that paper's. `at` is where the profile was when the
    /// sheet was read (`still_at`).
    pub fn add_reading(&mut self, id: &str, kind: &str, record: &Value, at: &Map<String, Value>, choose: impl FnOnce(&[Value], &Value) -> AppResult<Option<Value>>) -> AppResult<Added> {
        let n = self.profile(id)?;
        let p = self.profiles[n].clone();
        let mut log = Self::log_of(&p, kind);
        if self.readings.iter().any(|r| r.kind == kind && parse(&r.record)["id"] == record["id"] && record["id"].is_string() && (r.profile_id == id || Self::in_log(r, kind, &log, id))) {
            // A retry: whatever it set the first time may have been changed since, so nothing is set again.
            return Ok(Added { new: false, set: None, elsewhere: None });
        }
        self.still_at(n, at)?;
        if kind == "cut" && log.2.is_empty() {
            let cutter = self.only_cutter()?;
            if !cutter.is_empty() {
                let ids = Ids { cutter, ..p.ids() };
                self.link_cutter(n, &ids);
                log = Self::log_of(&self.profiles[n], kind);
            }
        }
        let mut elsewhere = None;
        let mut paper_id = p.paper_id.clone();
        if kind == "back"
            && !log.0.is_empty()
            && let Some(name) = own_paper(record, &p.paper)
        {
            paper_id = self.paper_called(&name)?;
            log.1 = paper_id.clone();
            elsewhere = (paper_id != p.paper_id).then_some(name);
        }
        // Past every reading a Studio calibration has counted, though the newest may be deleted since
        // (the table never reuses one either: AUTOINCREMENT).
        let seq = self.readings.iter().map(|r| r.seq).chain(self.studio.iter().map(|s| s.upto)).max().unwrap_or(0) + 1;
        self.readings.push(Reading {
            seq, kind: kind.into(), printer_id: log.0.clone(), paper_id: if kind == "back" && log.0.is_empty() { String::new() } else { paper_id }, cutter_id: log.2.clone(), profile_id: id.into(), record: record.to_string(),
        });
        let kept: Vec<i64> = self.readings.iter().filter(|r| Self::in_log(r, kind, &log, id)).map(|r| r.seq).collect();
        if let Some(cutoff) = kept.len().checked_sub(LOG_KEPT).filter(|n| *n > 0).map(|n| kept[n]) {
            self.readings.retain(|r| r.seq >= cutoff || !Self::in_log(r, kind, &log, id));
        }
        let group = if kind == "cut" { Group::CutOffset } else { Group::Backs };
        let mut settings = self.settings(&self.profiles[n]);
        // For a sheet of another paper, the numbers it is compared with are that paper's.
        let other = elsewhere.as_ref().and_then(|_| target(group, &Ids { paper: log.1.clone(), ..p.ids() }, &Value::Object(settings.clone())));
        if let Some(t) = &other {
            let numbers = self.number(t).unwrap_or_else(|| pick(group, &Value::Null));
            for k in group.keys() {
                settings.insert(k.to_string(), numbers[*k].clone());
            }
        }
        let settings = Value::Object(settings);
        let before = pick(group, &settings);
        let set = choose(&self.sheets(kind, &log, id), &settings)?;
        if let Some(value) = &set {
            match &other {
                Some(t) => self.set_number(t, Some(value)),
                None => {
                    // Said in full, a 0 too.
                    let mut said = self.profiles[n].stored();
                    said.extend(group.keys().iter().map(|k| (k.to_string(), value[*k].clone())));
                    self.set_for(n, group, value);
                    self.profiles[n].settings = Value::Object(said).to_string();
                }
            }
        }
        self.profiles[n].updated_at = now();
        self.settle_all();
        Ok(Added { new: true, set: set.map(|v| (before, v)), elsewhere })
    }

    /// A profile that had no cutter gets one, bringing its Cut offset as `write_profile` would.
    fn link_cutter(&mut self, n: usize, ids: &Ids) {
        let settings = parse(&self.profiles[n].settings);
        self.profiles[n].cutter_id = ids.cutter.clone();
        for g in [Group::CutOffset, Group::CutSettings] {
            let Some(t) = target(g, ids, &settings) else { continue };
            let numbers = pick(g, &settings);
            match self.number(&t) {
                _ if is_unset(g, &numbers) => {}
                Some(v) if same_numbers(g, &v, &numbers) => {}
                None if !self.asks(g, &t) => self.set_number(&t, Some(&numbers)),
                _ => self.keep_own(n, g, &numbers, "ask"),
            }
        }
        let id = self.profiles[n].id.clone();
        self.rehome(&id, ids);
    }

    /// Leaves one sheet out of the average (or puts it back), with any copy of it, or takes it away.
    pub fn change_reading(&mut self, id: &str, kind: &str, record: &str, skip: Option<bool>) -> AppResult<()> {
        let n = self.profile(id)?;
        let log = Self::log_of(&self.profiles[n], kind);
        let mine: Vec<&Reading> = self.readings.iter().filter(|r| r.kind == kind && (r.profile_id == id || Self::in_log(r, kind, &log, id))).collect();
        let all: Vec<(i64, Value)> = mine.iter().map(|r| (r.seq, parse(&r.record))).collect();
        let sheets: Vec<Value> = mine.iter().map(|r| self.record_now(r)).collect();
        let sheets = by_sheet(sheets.iter());
        let named = |v: &Value| v["id"].as_str() == Some(record);
        let found = all.iter().position(|(_, v)| named(v)).ok_or(AppError::NotFound(if kind == "cut" { "cut sheet" } else { "calibration sheet" }))?;
        match skip {
            None => self.readings.retain(|r| !all.iter().any(|(seq, v)| *seq == r.seq && named(v))),
            Some(skip) => {
                for ((seq, v), _) in all.iter().zip(&sheets).filter(|(_, sheet)| **sheet == sheets[found]) {
                    let mut v = v.clone();
                    if let Some(r) = self.readings.iter_mut().find(|r| r.seq == *seq)
                        && let Some(o) = v.as_object_mut()
                    {
                        if skip {
                            o.insert("skip".into(), json!(true));
                        } else {
                            o.remove("skip");
                        }
                        r.record = v.to_string();
                    }
                }
            }
        }
        self.profiles[n].updated_at = now();
        Ok(())
    }

    // ── the cutter's own calibration, in Studio ──

    /// Notes that the owner changed the cutter's Print & Cut calibration in Studio. `after` names
    /// that day's sheets cut after the change; its others were cut before it.
    pub fn add_studio(&mut self, cutter: &str, v: &Value) -> AppResult<()> {
        let cutter = self.item("cutter", cutter).ok_or(AppError::NotFound("cutter"))?.id.clone();
        let id = v["id"].as_str().filter(|i| is_id(i)).ok_or_else(|| bad("id: 8 to 32 letters, digits, - or _"))?;
        if self.studio.iter().any(|s| s.id == id) {
            return Ok(());
        }
        let date = v["date"].as_str().filter(|d| super::profiles::is_date(d)).ok_or_else(|| bad("date: YYYY-MM-DD"))?;
        let time = super::profiles::clean_time(v.get("time"))?;
        let after: Vec<&str> = v["after"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|s| s.len() <= 64).take(LOG_SHOWN).collect();
        if self.studio.iter().filter(|s| s.cutter_id == cutter).count() >= MAX_STUDIO {
            return Err(bad(format!("At most {MAX_STUDIO} calibrations a cutter: remove an old one first.")));
        }
        self.studio.push(Studio {
            id: id.into(), cutter_id: cutter, date: date.into(), time, note: v["note"].as_str().map(|n| long_text(n).chars().take(500).collect()).unwrap_or_default(),
            upto: self.readings.iter().map(|r| r.seq).max().unwrap_or(0), after: json!(after).to_string(), created_at: now(),
        });
        Ok(())
    }

    pub fn remove_studio(&mut self, cutter: &str, change: &str) -> AppResult<()> {
        let had = self.studio.len();
        self.studio.retain(|s| !(s.id == change && s.cutter_id == cutter));
        if self.studio.len() == had { Err(AppError::NotFound("calibration")) } else { Ok(()) }
    }

    // ── what to choose in the print dialog ──

    pub fn put_preset(&mut self, id: &str, v: &Value) -> AppResult<()> {
        if !is_id(id) {
            return Err(bad("id: 8 to 32 letters, digits, - or _"));
        }
        let at = now();
        let known = self.presets.iter().position(|p| p.id == id);
        let find = |kind: &str, key: &str| v[key].as_str().and_then(|i| self.item(kind, i)).map(|i| i.id.clone());
        let (printer, paper) = match known {
            Some(n) => (self.presets[n].printer_id.clone(), self.presets[n].paper_id.clone()),
            None => (find("printer", "printer_id").ok_or(AppError::NotFound("printer"))?, find("paper", "paper_id").ok_or(AppError::NotFound("paper"))?),
        };
        let mut doc = known.map(|n| parse(&self.presets[n].doc)).and_then(|d| d.as_object().cloned()).unwrap_or_default();
        for (k, max) in PRESET_WORDS {
            match v.get(k) {
                None => {}
                Some(Value::Null) => drop(doc.remove(k)),
                Some(Value::String(s)) => {
                    let said: String = if k == "notes" { long_text(s) } else { s.chars().filter(|c| !c.is_control()).take(max).collect::<String>().trim().to_string() };
                    if said.is_empty() { drop(doc.remove(k)) } else { drop(doc.insert(k.into(), json!(said))) }
                }
                Some(_) => return Err(bad(format!("{k}: text"))),
            }
        }
        match v.get("thick") {
            None => {}
            Some(Value::Null) => drop(doc.remove("thick")),
            Some(Value::Bool(b)) => drop(doc.insert("thick".into(), json!(b))),
            Some(_) => return Err(bad("thick: true or false")),
        }
        if doc.is_empty() {
            return Err(bad("Give at least one thing to choose when printing."));
        }
        let here = |p: &Preset| p.printer_id == printer && p.paper_id == paper;
        // The first is the one to use unless they say otherwise.
        let chosen = v.get("chosen").and_then(Value::as_bool).unwrap_or(match known {
            Some(n) => self.presets[n].chosen,
            None => !self.presets.iter().any(|p| here(p) && p.chosen),
        });
        if chosen {
            for p in self.presets.iter_mut().filter(|p| p.id != id && p.printer_id == printer && p.paper_id == paper && p.chosen) {
                p.chosen = false;
            }
        }
        let doc = Value::Object(doc).to_string();
        match known {
            Some(n) => {
                let p = &mut self.presets[n];
                if p.doc != doc || p.chosen != chosen {
                    (p.doc, p.chosen, p.updated_at) = (doc, chosen, at);
                }
            }
            None if self.presets.len() >= MAX_PRESETS => return Err(bad(format!("You have {MAX_PRESETS} printer presets, the most an account keeps. Delete one first."))),
            None => self.presets.push(Preset { id: id.into(), printer_id: printer, paper_id: paper, doc, chosen, created_at: at.clone(), updated_at: at }),
        }
        Ok(())
    }

    pub fn delete_preset(&mut self, id: &str) -> AppResult<()> {
        let had = self.presets.len();
        self.presets.retain(|p| p.id != id);
        if self.presets.len() == had { Err(AppError::NotFound("printer preset")) } else { Ok(()) }
    }

    // ── what the page and the MCP read ──

    /// A profile as the API gives it: its numbers and logs are its gear's, in the shape they had
    /// before gear, with which gear and how it gets each number.
    pub fn profile_json(&self, p: &ProfileRow) -> Value {
        json!({
            "id": p.id, "name": p.name, "printer": p.printer, "paper": p.paper, "notes": p.notes,
            "default": p.is_default, "created_at": p.created_at, "updated_at": p.updated_at,
            "settings": self.settings(p),
            "calibration_log": self.sheets("back", &Self::log_of(p, "back"), &p.id),
            "cut_log": self.sheets("cut", &Self::log_of(p, "cut"), &p.id),
            "printer_id": p.printer_id, "paper_id": p.paper_id, "cutter_id": p.cutter_id,
            "cutter": self.name_of("cutter", &p.cutter_id),
            // What to choose in the computer's print dialog.
            "preset": self.presets.iter().find(|x| x.chosen && x.printer_id == p.printer_id && x.paper_id == p.paper_id).map(preset_json),
            "numbers": Value::Object(self.states(p).into_iter().map(|(g, s)| (g.name().to_string(), json!(s))).collect()),
            // Its gear's numbers for every mat and turn, for a project set up another way than the profile.
            "gear_numbers": Value::Object(GROUPS.into_iter().map(|g| {
                let of = target(g, &p.ids(), &Value::Null);
                let all: Map<String, Value> = self.numbers.iter().filter(|n| of.as_ref().is_some_and(|t| n.what == t.what && n.printer_id == t.ids.printer && n.paper_id == t.ids.paper && n.cutter_id == t.ids.cutter)).map(|n| (n.key.clone(), n.json())).collect();
                (g.name().to_string(), Value::Object(all))
            }).collect()),
        })
    }

    pub fn profile_by_id(&self, id: &str) -> AppResult<Value> {
        Ok(self.profile_json(&self.profiles[self.profile(id)?]))
    }

    /// The mats a cutter needs a new cut test on: used before it was last calibrated in Studio,
    /// with no sheet that counts since.
    fn needs_test(&self, cutter: &str, sheets: &[Value]) -> Vec<&'static str> {
        if !self.studio.iter().any(|s| s.cutter_id == cutter) {
            return vec![];
        }
        CUT_MATS
            .into_iter()
            .filter(|m| {
                let used = sheets.iter().any(|r| r["mat"] == *m) || self.numbers.iter().any(|n| n.what == "cut_offset" && n.cutter_id == cutter && n.key == *m) || self.profiles.iter().any(|p| p.cutter_id == cutter && mat(&parse(&p.settings)) == *m && !is_unset(Group::CutOffset, &pick(Group::CutOffset, &parse(&p.settings))));
                used && !sheets.iter().any(|r| r["mat"] == *m && r["skip"] != true)
            })
            .collect()
    }

    /// Numbers two or more profiles disagree on, or one brought from another paper: what the gear
    /// says now (null for nothing) and what each says.
    fn questions(&self) -> Vec<Value> {
        let mut seen: Vec<(Target, Vec<(Value, Vec<Value>)>)> = vec![];
        for p in &self.profiles {
            let stored = parse(&p.settings);
            for (g, state) in self.states(p) {
                let Some(t) = target(g, &p.ids(), &stored).filter(|_| state == "ask") else { continue };
                let (value, who) = (pick(g, &stored), json!({"id": p.id, "name": p.name}));
                let at = seen.iter().position(|(x, _)| *x == t).unwrap_or_else(|| {
                    seen.push((t, vec![]));
                    seen.len() - 1
                });
                match seen[at].1.iter_mut().find(|(v, _)| same_numbers(g, v, &value)) {
                    Some((_, names)) => names.push(who),
                    None => seen[at].1.push((value, vec![who])),
                }
            }
        }
        seen.into_iter()
            .map(|(t, choices)| {
                json!({"what": t.what, "printer_id": t.ids.printer, "paper_id": t.ids.paper, "cutter_id": t.ids.cutter, "key": t.key, "current": self.number(&t),
                       "choices": choices.into_iter().map(|(value, profiles)| json!({"value": value, "profiles": profiles})).collect::<Vec<_>>()})
            })
            .collect()
    }

    pub fn to_json(&self) -> Value {
        let base = |i: &Item| json!({"id": i.id, "name": i.name, "notes": i.notes, "profiles": self.uses(&i.id).map(|p| json!({"id": p.id, "name": p.name})).collect::<Vec<_>>()});
        let numbers = |what: &str, f: &dyn Fn(&Number) -> bool| -> Map<String, Value> { self.numbers.iter().filter(|n| n.what == what && f(n)).map(|n| (n.key.clone(), n.json())).collect() };
        let papers: Vec<Value> = self
            .of("paper")
            .map(|i| {
                let mut v = base(i);
                (v["page"], v["page_w"], v["page_h"]) = (json!(i.page), json!(i.page_w), json!(i.page_h));
                v
            })
            .collect();
        let cutters: Vec<Value> = self
            .of("cutter")
            .map(|i| {
                let mut v = base(i);
                let sheets = self.sheets("cut", &(String::new(), String::new(), i.id.clone()), "");
                v["needs_test"] = json!(self.needs_test(&i.id, &sheets));
                v["offsets"] = Value::Object(numbers("cut_offset", &|n| n.cutter_id == i.id));
                v["cut_log"] = json!(sheets);
                v["studio"] = self.studio.iter().filter(|s| s.cutter_id == i.id).map(|s| json!({"id": s.id, "date": s.date, "time": s.time, "note": s.note, "after": parse(&s.after)})).collect();
                v
            })
            .collect();
        let mut pairs: Vec<(String, String)> = vec![];
        let all = self.profiles.iter().map(|p| (&p.printer_id, &p.paper_id)).chain(self.numbers.iter().map(|n| (&n.printer_id, &n.paper_id))).chain(self.readings.iter().filter(|r| r.kind == "back").map(|r| (&r.printer_id, &r.paper_id))).chain(self.presets.iter().map(|p| (&p.printer_id, &p.paper_id)));
        for (a, b) in all {
            if !a.is_empty() && !b.is_empty() && !pairs.iter().any(|(x, y)| x == a && y == b) {
                pairs.push((a.clone(), b.clone()));
            }
        }
        let setups: Vec<Value> = pairs
            .into_iter()
            .map(|(printer, paper)| {
                let at = |n: &Number| n.printer_id == printer && n.paper_id == paper;
                json!({
                    "printer_id": printer, "paper_id": paper,
                    "backs": numbers("backs", &at), "colour": numbers("colour", &at).get("").cloned(),
                    "calibration_log": self.sheets("back", &(printer.clone(), paper.clone(), String::new()), ""),
                    "presets": self.presets.iter().filter(|p| p.printer_id == printer && p.paper_id == paper).map(preset_json).collect::<Vec<_>>(),
                })
            })
            .collect();
        json!({
            "printers": self.of("printer").map(base).collect::<Vec<_>>(), "papers": papers, "cutters": cutters, "setups": setups,
            "cut_settings": self.numbers.iter().filter(|n| n.what == "cut_settings").map(|n| json!({"paper_id": n.paper_id, "cutter_id": n.cutter_id, "value": n.json()})).collect::<Vec<_>>(),
            "questions": self.questions(), "max": MAX_ITEMS,
        })
    }
}

fn moved(how: &str) -> AppError {
    AppError::Conflict(format!("This profile was changed somewhere else: {how}, so this wasn't saved. Check it, then try again."))
}

/// What a preset may say, in the owner's words, and how much of it.
const PRESET_WORDS: [(&str, usize); 10] = [("name", 120), ("computer", 80), ("media", 120), ("icc", 160), ("quality", 80), ("feed", 80), ("drying", 80), ("colour_management", 160), ("scale", 40), ("notes", NOTES_MAX)];

fn preset_json(p: &Preset) -> Value {
    let mut v = parse(&p.doc);
    (v["id"], v["chosen"]) = (json!(p.id), json!(p.chosen));
    v
}

fn long_text(s: &str) -> String {
    s.chars().filter(|c| *c == '\n' || !c.is_control()).take(NOTES_MAX).collect::<String>().trim().to_string()
}

/// The paper a sheet says it was on, when that isn't the profile's.
fn own_paper(record: &Value, profile_paper: &str) -> Option<String> {
    record["paper"].as_str().map(str::trim).filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case(profile_paper.trim())).map(String::from)
}

/// What makes two records the same sheet: the day, the readings, what it was printed or cut with,
/// how it was fed, the mat, and what it says. Ids don't: one sheet logged on two profiles has two.
fn fingerprint(v: &Value) -> String {
    fn plain(v: &Value) -> Value {
        match v {
            // 0.0, 0 and −0 are one reading.
            Value::Number(n) => json!(((n.as_f64().unwrap_or(0.0) * 1e6).round() + 0.0) as i64),
            Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), plain(v))).collect()),
            v => v.clone(),
        }
    }
    Value::Array(["date", "readings", "printedWith", "cutWith", "fed", "mat", "says"].iter().map(|k| plain(&v[*k])).collect()).to_string()
}

/// Two records that each name a different paper, or each say another time, are two sheets.
fn may_be_one(a: &Value, b: &Value) -> bool {
    let agree = |k: &str| {
        let said = |v: &Value| v[k].as_str().map(|p| p.trim().to_lowercase()).filter(|p| !p.is_empty());
        said(a).zip(said(b)).is_none_or(|(a, b)| a == b)
    };
    agree("paper") && agree("time")
}

/// Which sheet each record is of, numbered in the order given. A record that names no paper or time
/// goes with the first it matches, never joining two that name different ones.
fn by_sheet<'a>(records: impl Iterator<Item = &'a Value>) -> Vec<usize> {
    let mut sheets: Vec<(String, Vec<&Value>)> = vec![];
    records
        .map(|v| {
            let print = fingerprint(v);
            match sheets.iter().position(|(p, of)| *p == print && of.iter().all(|x| may_be_one(x, v))) {
                Some(n) => {
                    sheets[n].1.push(v);
                    n
                }
                None => {
                    sheets.push((print, vec![v]));
                    sheets.len() - 1
                }
            }
        })
        .collect()
}

/// Whether a cut sheet was cut before one Studio calibration, going by all of its records (they are of
/// one day). On another day, by the day. On the same day the owner's word that it was after comes
/// first, on any of them; then the clock, when both say a time; then, logged before the change was
/// noted, it came before it.
fn before_studio(s: &Studio, sheet: &[&(&Reading, Value)]) -> bool {
    let date = sheet.iter().find_map(|(_, v)| v["date"].as_str()).unwrap_or("");
    if date != s.date {
        return date < s.date.as_str();
    }
    let after = parse(&s.after);
    if sheet.iter().any(|(_, v)| after.as_array().is_some_and(|a| a.contains(&v["id"]))) {
        return false;
    }
    match (sheet.iter().find_map(|(_, v)| v["time"].as_str()), s.time.as_deref()) {
        (Some(cut), Some(changed)) => cut < changed,
        _ => sheet.iter().any(|(r, _)| r.seq <= s.upto),
    }
}

// ── reading and writing it ──────────────────────────────────────────────────

pub async fn read(pool: &SqlitePool, owner: &str) -> AppResult<Account> {
    let mut tx = pool.begin().await?;
    let found = Account::load(&mut tx, owner).await?;
    tx.commit().await?;
    Ok(found)
}

/// Loads the account's gear, changes it and saves what changed, in one write transaction. Returns
/// what `change` does and the gear as stored.
pub async fn write<T>(pool: &SqlitePool, owner: &str, change: impl FnOnce(&mut Account) -> AppResult<T>) -> AppResult<(T, Account)> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let done = write_in(&mut tx, owner, change).await?;
    tx.commit().await?;
    Ok(done)
}

/// [`write`] inside the caller's own write transaction.
pub async fn write_in<T>(conn: &mut SqliteConnection, owner: &str, change: impl FnOnce(&mut Account) -> AppResult<T>) -> AppResult<(T, Account)> {
    let mut account = Account::load(conn, owner).await?;
    let was = account.clone();
    let out = change(&mut account)?;
    account.save(conn, &was).await.map_err(|e| match e {
        // An id that is another account's: as if it weren't there.
        AppError::Db(sqlx::Error::Database(d)) if d.is_unique_violation() => AppError::NotFound("that id"),
        e => e,
    })?;
    Ok((out, account))
}

/// A group's numbers as sent, whole: one that isn't there is as nobody set it.
pub fn clean_numbers(group: Group, v: &Value) -> AppResult<Value> {
    Ok(over(group, &pick(group, &Value::Null), &clean_given(group, v)?))
}

/// The numbers of a group that are sent, checked as the settings are.
pub fn clean_given(group: Group, v: &Value) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("value: the numbers to set"))?;
    let mut out = Map::new();
    for k in group.keys() {
        let Some(v) = o.get(*k).cloned() else { continue };
        let range = |lo: f64, hi: f64| v.as_f64().filter(|n| (lo..=hi).contains(n)).map(|_| v.clone()).ok_or_else(|| bad(format!("value.{k}: a number from {lo} to {hi}")));
        let or_none = |hi: f64| if v.is_null() { Ok(Value::Null) } else { range(1.0, hi) };
        let clean = match *k {
            "cutMaterial" => json!(v.as_str().ok_or_else(|| bad("value.cutMaterial: text"))?.chars().filter(|c| !c.is_control()).take(32).collect::<String>()),
            "cutDepth" | "cutPasses" => or_none(10.0)?,
            "cutForce" => or_none(50.0)?,
            "cutSpeed" => or_none(30.0)?,
            "gamma" => range(0.5, 2.0)?,
            "brightness" | "contrast" => range(-40.0, 40.0)?,
            "saturation" => range(-60.0, 60.0)?,
            "backRotate" | "cutShiftX" | "cutShiftY" => range(-3.0, 3.0)?,
            _ => range(-50.0, 50.0)?,
        };
        out.insert(k.to_string(), clean);
    }
    Ok(Value::Object(out))
}

/// As [`clean_given`], for a change: it names at least one.
pub fn some_given(group: Group, v: &Value) -> AppResult<Value> {
    let given = clean_given(group, v)?;
    if given.as_object().is_some_and(Map::is_empty) {
        return Err(bad(format!("value: at least one of {}", group.keys().join(", "))));
    }
    Ok(given)
}

/// The gear and key a request names, checked for what the group belongs to.
pub fn clean_target(group: Group, v: &Value) -> AppResult<Target> {
    let id = |k: &str| v[k].as_str().filter(|i| !i.is_empty()).map(String::from).ok_or_else(|| bad(format!("{k}: which one the numbers are for")));
    let (mut ids, mut key) = (Ids::default(), String::new());
    match group {
        Group::CutOffset => {
            ids.cutter = id("cutter_id")?;
            key = v["key"].as_str().filter(|k| CUT_MATS.contains(k)).ok_or_else(|| bad("key: the mat, sticky or electrostatic"))?.into();
        }
        Group::Backs => {
            (ids.printer, ids.paper) = (id("printer_id")?, id("paper_id")?);
            key = v["key"].as_str().filter(|k| k.split_once('/').is_some_and(|(f, w)| SHEET_TURNS.contains(&f) && ["portrait", "landscape"].contains(&w))).ok_or_else(|| bad("key: how the sheet is turned, like hand-same/landscape"))?.into();
        }
        Group::Colour => (ids.printer, ids.paper) = (id("printer_id")?, id("paper_id")?),
        Group::CutSettings => (ids.paper, ids.cutter) = (id("paper_id")?, id("cutter_id")?),
    }
    Ok(Target { what: group.name().into(), ids, key })
}

async fn gear_route(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Value>> {
    Ok(Json(read(&st.pool, &user.id).await?.to_json()))
}

async fn put_item_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(write(&st.pool, &user.id, |a| a.put_item(&id, &body)).await?.1.to_json()))
}

async fn delete_item_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(write(&st.pool, &user.id, |a| a.delete_item(&id)).await?.1.to_json()))
}

async fn merge_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let into = body["into"].as_str().ok_or_else(|| bad("into: the one to keep"))?;
    Ok(Json(write(&st.pool, &user.id, |a| a.merge(&id, into)).await?.1.to_json()))
}

async fn studio_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(write(&st.pool, &user.id, |a| a.add_studio(&id, &body)).await?.1.to_json()))
}

async fn remove_studio_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path((id, change)): Path<(String, String)>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(write(&st.pool, &user.id, |a| a.remove_studio(&id, &change)).await?.1.to_json()))
}

/// Sets numbers on a printer, paper or cutter, or takes them away (`value` null); with `everyone`,
/// every profile with that gear uses them, which answers the question of whose is right. With
/// `if_unset`, numbers there already stay: copied ones never replace what was measured meanwhile.
async fn numbers_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let group = body["what"].as_str().and_then(Group::from_name).ok_or_else(|| bad("what: backs, colour, cut_offset or cut_settings"))?;
    let t = clean_target(group, &body)?;
    let value = match body.get("value") {
        None => return Err(bad("value: the numbers to set, or null for none")),
        Some(Value::Null) => None,
        Some(v) => Some(some_given(group, v)?),
    };
    let everyone = body["everyone"] == true;
    let if_unset = body["if_unset"] == true;
    Ok(Json(write(&st.pool, &user.id, |a| if if_unset && a.number(&t).is_some() { Ok(None) } else { a.set_gear_number(group, &t, value.as_ref(), everyone) }).await?.1.to_json()))
}

async fn put_preset_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(write(&st.pool, &user.id, |a| a.put_preset(&id, &body)).await?.1.to_json()))
}

async fn delete_preset_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(write(&st.pool, &user.id, |a| a.delete_preset(&id)).await?.1.to_json()))
}
