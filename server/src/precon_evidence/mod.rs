//! Shared precon evidence derived from imported datasets (ARCHITECTURE.md, "Precon evidence").
//!
//! An operator chooses which owners' datasets, by source name, feed the shared precon pages
//! (`precon_evidence_sources`). Everything else is derived on read from those datasets' active
//! revisions, so uploading a new revision, or another dataset from the same source, updates every
//! precon with nothing copied by hand: the link from each catalog precon to the source's entity,
//! its dated snapshots, the implied rates between them, the recent rate and the trend. Operator
//! corrections to the automatic match live in `precon_evidence_links`.
//!
//! Only derived per-precon figures leave the datasets, with the source's name, attribution,
//! licence and dataset revisions. The datasets themselves stay private to their owner.
pub mod calibration;
pub mod history;
#[cfg(test)]
mod tests;

use crate::admin::AdminUser;
use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{Path, Query, State};
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use history::{History, Snapshot};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

/// The accepted recency default for dataset evidence (Bryan, 28 Oct 2026).
pub const HALF_LIFE_DAYS: u32 = 180;
pub const METHOD: &str = "Implied rate between dated cumulative snapshots, (n2*r2 - n1*r1) / (n2 - n1), pooled to at least 40 new games, \
weighted by games and a 180-day recency half-life at each interval's midpoint. The source reports a normalised 4-player rate rather \
than raw wins, so these are approximations without binomial intervals.";
pub const COMMANDER_NOTE: &str = "Every list recorded under this commander: stock and upgraded lists, pod sizes and power levels mixed. \
Not a rating of this precon's list and never part of its real-game rate.";
pub const ALL_LISTS_NOTE: &str = "Wins over every game the source recorded under this commander: stock and upgraded lists, every pod size \
and power level. Not a rating of this precon's list. It counts toward rating v2 only for a precon without stock games, \
released since the oldest precon it could be tested on, and only while it passes that leave-one-out test (the estimate's \
commander_source names it then).";
const PRECON_PREFIX: &str = "playgroup:precon:";
const COMMANDER_PREFIX: &str = "playgroup:commander:";
/// Commander windows to show, in order of preference.
const COMMANDER_WINDOWS: [u32; 3] = [180, 365, 90];

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/admin/precon-evidence", get(report_route))
        .route(
            "/api/admin/precon-evidence/sources/{source}",
            put(enable_route).delete(disable_route),
        )
        .route("/api/admin/precon-calibration", get(calibration_route))
        .route("/api/precons/rating-v2", get(rating_v2_route))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DatasetLabel {
    pub id: String,
    pub revision: i64,
    pub imported_at: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SourceLabel {
    pub name: String,
    pub attribution: String,
    pub license: String,
    pub datasets: Vec<DatasetLabel>,
}

/// A precon's real-game history from one source.
#[derive(Debug, Clone, Serialize)]
pub struct RealHistory {
    pub source: SourceLabel,
    pub entity: String,
    pub entity_name: String,
    pub url: Option<String>,
    /// How the catalog precon was linked: manual, url, name or slug.
    pub matched_by: &'static str,
    pub cohort: String,
    /// The newest snapshot used: the source's all-time figure.
    pub latest: Snapshot,
    #[serde(flatten)]
    pub history: History,
    /// The entity's other cohorts as of the same date, for calibration across a cohort change.
    #[serde(skip)]
    pub other_cohorts: Vec<(String, History)>,
    pub as_of: DateTime<Utc>,
    pub method: &'static str,
}

/// The commander's own figure, for precons the source doesn't rate as a stock list.
#[derive(Debug, Clone, Serialize)]
pub struct CommanderObservation {
    pub source: SourceLabel,
    pub entity: String,
    pub name: String,
    pub url: Option<String>,
    pub window_days: u32,
    pub rate: f64,
    pub games: u64,
    pub as_of: DateTime<Utc>,
    pub note: &'static str,
}

/// A source's figure for every list under the precon's commanders, from its per-commander records
/// (Mythic Tools' are the reason it exists). Shown for each source that doesn't rate the stock list
/// itself. It never enters the precon's real-game rate; rating v2 reads it only for precons without
/// stock games, once it passes the leave-one-out test (`commander_model`).
#[derive(Debug, Clone, Serialize)]
pub struct CommanderLists {
    pub source: SourceLabel,
    pub name: String,
    /// Wins over all reported games, percent. Pod sizes are mixed, so 25% isn't the even share.
    pub rate: f64,
    pub games: u64,
    /// Decks or pilots behind the games, when the source reports them.
    pub decks: Option<u64>,
    pub note: &'static str,
}

impl PreconEvidence {
    /// The same evidence without each history's snapshots, intervals and notes, for lists.
    pub fn summary(mut self) -> Self {
        for r in self.real.iter_mut().chain(self.also.iter_mut()) {
            r.history.snapshots.clear();
            r.history.intervals.clear();
            r.history.notes.clear();
            r.other_cohorts.clear();
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct PreconEvidence {
    /// The source with the newest snapshot; any other enabled source's history is in `also`.
    pub real: Option<RealHistory>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub also: Vec<RealHistory>,
    pub commander: Option<CommanderObservation>,
    /// Each other source's figure for every list under the commander, most games first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub all_lists: Vec<CommanderLists>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Unmatched {
    pub source: String,
    pub entity: String,
    pub name: String,
    pub url: Option<String>,
    /// Why: no catalog precon matched, or several did.
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Report {
    pub sources: Vec<Value>,
    /// One per enabled source name, each with its own datasets, attribution and licence.
    pub source_labels: Vec<SourceLabel>,
    pub entities: usize,
    /// Catalog precon → (source, entity, rule) for each source that links it.
    pub matched: BTreeMap<String, Vec<(String, String, &'static str)>>,
    pub unmatched: Vec<Unmatched>,
    pub catalog_precons: usize,
    pub catalog_without_real_games: usize,
}

#[derive(Debug, Clone, Default)]
pub struct Evidence {
    pub by_precon: HashMap<String, PreconEvidence>,
    pub report: Report,
}

#[derive(Deserialize)]
struct Period {
    kind: String,
    lookback_days: Option<u32>,
    source_as_of: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
struct Observation {
    entity_id: String,
    entity_kind: String,
    #[serde(default)]
    entity_name: Option<String>,
    metric: String,
    value: f64,
    source_reported_games: u64,
    cohort: String,
    observation_period: Period,
    #[serde(default)]
    source_entity_url: Option<String>,
    #[serde(default)]
    quality_flags: Vec<String>,
}

#[derive(Default)]
struct Entity {
    name: String,
    url: Option<String>,
    /// Snapshots by cohort.
    cohorts: BTreeMap<String, Vec<Snapshot>>,
}

struct CatalogPrecon {
    id: String,
    name: String,
    playgroup_name: Option<String>,
    playgroup_url: Option<String>,
    playgroup_id: Option<i64>,
    reference_matches: bool,
    /// The commanders' sorted Oracle ids joined by `+`, as commander records are keyed.
    commander_key: Option<String>,
}

fn norm_url(u: &str) -> String {
    let u = u.trim().to_ascii_lowercase();
    let u = u.strip_prefix("https://").or_else(|| u.strip_prefix("http://")).unwrap_or(&u);
    let u = u.strip_prefix("www.").unwrap_or(u);
    u.trim_end_matches('/').to_string()
}

fn norm_name(n: &str) -> String {
    n.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// Is this a 4-player win-rate figure a precon history can use?
fn usable_rate(o: &Observation) -> bool {
    o.metric.contains("4p_win_rate") && o.value.is_finite() && (0.0..=100.0).contains(&o.value) && o.quality_flags.is_empty()
}

/// Which owners' datasets feed the shared evidence, with each one's active revision.
struct Enabled {
    revision_id: String,
    dataset: String,
    revision: i64,
    imported_at: String,
    metadata: Value,
}

async fn enabled_revisions(pool: &SqlitePool) -> AppResult<Vec<Enabled>> {
    let rows: Vec<(String, String, i64, String, String)> = sqlx::query_as(
        "SELECT r.id, d.external_id, r.revision, r.imported_at, r.metadata FROM precon_evidence_sources s
         JOIN evidence_datasets d ON d.owner_id = s.owner_id
         JOIN evidence_dataset_revisions r ON r.id = d.current_revision_id
         WHERE json_extract(r.metadata, '$.source.name') = s.source_name
         ORDER BY d.external_id, s.owner_id",
    )
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|(revision_id, dataset, revision, imported_at, meta)| {
            Ok(Enabled {
                revision_id,
                dataset,
                revision,
                imported_at,
                metadata: serde_json::from_str(&meta).map_err(anyhow::Error::from)?,
            })
        })
        .collect()
}

/// Everything the shared precon pages show from datasets, as of `as_of`.
pub async fn load(pool: &SqlitePool, as_of: DateTime<Utc>) -> AppResult<Evidence> {
    load_with(pool, as_of, true).await
}

/// [`load`], optionally without the per-commander figures (the time-split test never reads them).
async fn load_with(pool: &SqlitePool, as_of: DateTime<Utc>, commander_figures: bool) -> AppResult<Evidence> {
    let revisions = enabled_revisions(pool).await?;
    let sources: Vec<Value> = sqlx::query_as::<_, (String, String, String)>(
        "SELECT u.email, s.source_name, s.enabled_at FROM precon_evidence_sources s JOIN users u ON u.id = s.owner_id ORDER BY s.source_name, u.email",
    )
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|(email, source, at)| json!({"owner": email, "source_name": source, "enabled_at": at}))
    .collect();
    let catalog: Vec<CatalogPrecon> = sqlx::query_as::<_, (String, String, Option<String>, Option<String>, Option<i64>, String)>(
        "SELECT id, name, playgroup_name, json_extract(playgroup, '$.url'), playgroup_id, cards FROM precons ORDER BY id",
    )
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|(id, name, playgroup_name, playgroup_url, playgroup_id, cards)| {
        let cards = serde_json::from_str::<Vec<crate::lab::PreconCard>>(&cards).ok();
        let reference_matches = cards.as_ref().is_some_and(|c| crate::upgradeability::allows_reference_results(&id, c));
        // A commander Yama's card data doesn't know leaves no key, so a partner pair never reads as one card.
        let commanders: Option<std::collections::BTreeSet<&str>> = cards
            .iter()
            .flatten()
            .filter(|c| c.board == crate::decks::Board::Commander)
            .map(|c| c.oracle_id.as_deref())
            .collect();
        let commander_key = commanders
            .filter(|c| !c.is_empty())
            .map(|c| c.into_iter().collect::<Vec<_>>().join("+"));
        CatalogPrecon {
            id,
            name,
            playgroup_name,
            playgroup_url,
            playgroup_id,
            reference_matches,
            commander_key,
        }
    })
    .collect();
    let mut report = Report {
        sources,
        catalog_precons: catalog.len(),
        ..Default::default()
    };
    if revisions.is_empty() {
        report.catalog_without_real_games = catalog.len();
        return Ok(Evidence {
            by_precon: HashMap::new(),
            report,
        });
    }

    // (source, precon, entity); an empty source applies to every source.
    let links: Vec<(String, String, String, String)> =
        sqlx::query_as("SELECT source_name, precon_id, entity, rule FROM precon_evidence_links")
            .fetch_all(pool)
            .await?;
    let manual: HashSet<(&str, &str, &str)> = links
        .iter()
        .filter(|l| l.3 == "manual")
        .map(|l| (l.0.as_str(), l.1.as_str(), l.2.as_str()))
        .collect();
    let excluded: HashSet<(&str, &str, &str)> = links
        .iter()
        .filter(|l| l.3 == "exclude")
        .map(|l| (l.0.as_str(), l.1.as_str(), l.2.as_str()))
        .collect();
    let has = |set: &HashSet<(&str, &str, &str)>, source: &str, precon: &str, entity: &str| {
        set.contains(&("", precon, entity)) || set.contains(&(source, precon, entity))
    };
    let commander_entities: Vec<String> = catalog
        .iter()
        .filter_map(|p| p.playgroup_id)
        .map(|id| format!("{COMMANDER_PREFIX}{id}"))
        .collect();
    let commander_json = serde_json::to_string(&commander_entities).map_err(anyhow::Error::from)?;
    // Each source name is derived on its own: its datasets merge, other sources never do.
    let mut groups: BTreeMap<String, Vec<&Enabled>> = BTreeMap::new();
    for r in &revisions {
        groups
            .entry(r.metadata["source"]["name"].as_str().unwrap_or_default().to_string())
            .or_default()
            .push(r);
    }
    let mut by_precon: HashMap<String, PreconEvidence> = HashMap::new();
    for revisions in groups.values() {
        // One label per source: the datasets feeding it, newest import first.
        let first = &revisions[0].metadata["source"];
        let mut datasets: Vec<DatasetLabel> = revisions
            .iter()
            .map(|r| DatasetLabel {
                id: r.dataset.clone(),
                revision: r.revision,
                imported_at: r.imported_at.clone(),
            })
            .collect();
        datasets.sort_by(|a, b| b.imported_at.cmp(&a.imported_at).then(a.id.cmp(&b.id)));
        // Every distinct attribution and licence the merged datasets declare, in dataset order.
        let distinct = |key: &str| {
            let mut seen: Vec<&str> = Vec::new();
            for r in revisions {
                let v = r.metadata["source"][key].as_str().unwrap_or_default().trim();
                if !v.is_empty() && !seen.contains(&v) {
                    seen.push(v);
                }
            }
            seen.join("; ")
        };
        let label = SourceLabel {
            name: first["name"].as_str().unwrap_or_default().into(),
            attribution: distinct("attribution"),
            license: distinct("license"),
            datasets,
        };

        let mut entities: BTreeMap<String, Entity> = BTreeMap::new();
        // Commander entity → window → (as_of, rate, games, name, url), newest per window.
        type Window = (DateTime<Utc>, f64, u64, String, Option<String>);
        // Every observation per commander and window; the newest undisputed one is chosen below.
        let mut observed: HashMap<String, HashMap<u32, Vec<Window>>> = HashMap::new();
        for r in revisions {
            let partial: HashSet<&str> = r.metadata["sources"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|s| s["flags"].as_array().is_some_and(|f| !f.is_empty()))
                .filter_map(|s| s["sha256"].as_str())
                .collect();
            let rows: Vec<String> = sqlx::query_scalar(
                "SELECT document FROM evidence_dataset_records WHERE revision_id = ? AND kind = 'performance'
               AND (json_extract(document, '$.data.entity_kind') = 'precon' OR entity IN (SELECT value FROM json_each(?)))
             ORDER BY id",
            )
            .bind(&r.revision_id)
            .bind(&commander_json)
            .fetch_all(pool)
            .await?;
            for row in rows {
                let record: Value = serde_json::from_str(&row).map_err(anyhow::Error::from)?;
                if record["sources"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .any(|s| partial.contains(s))
                {
                    continue;
                }
                let Ok(o) = serde_json::from_value::<Observation>(record["data"].clone()) else {
                    continue;
                };
                if !usable_rate(&o) {
                    continue;
                }
                let Some(at) = o.observation_period.source_as_of else { continue };
                let name = o.entity_name.clone().unwrap_or_else(|| o.entity_id.clone());
                match (o.entity_kind.as_str(), o.observation_period.kind.as_str()) {
                    ("precon", "cumulative_snapshot") => {
                        let e = entities.entry(o.entity_id.clone()).or_default();
                        e.name = name;
                        if o.source_entity_url.is_some() {
                            e.url = o.source_entity_url.clone();
                        }
                        e.cohorts.entry(o.cohort.clone()).or_default().push(Snapshot {
                            as_of: at,
                            games: o.source_reported_games,
                            rate: o.value,
                        });
                    }
                    ("commander", "rolling_window") => {
                        let Some(days) = o.observation_period.lookback_days.filter(|d| COMMANDER_WINDOWS.contains(d)) else {
                            continue;
                        };
                        if at > as_of || o.source_reported_games == 0 {
                            continue;
                        }
                        observed.entry(o.entity_id.clone()).or_default().entry(days).or_default().push((
                            at,
                            o.value,
                            o.source_reported_games,
                            name,
                            o.source_entity_url.clone(),
                        ));
                    }
                    _ => {}
                }
            }
        }
        // Per window: the newest date whose observations agree. Disagreeing datasets set that date
        // aside, like conflicting snapshots, and an earlier agreed figure stands instead.
        let mut commanders: HashMap<String, HashMap<u32, Window>> = HashMap::new();
        for (entity, windows) in observed {
            for (days, mut obs) in windows {
                obs.sort_by(|a, b| b.0.cmp(&a.0));
                let chosen = obs
                    .chunk_by(|a, b| a.0 == b.0)
                    .find(|same| same.iter().all(|w| (w.1 - same[0].1).abs() < 0.005 && w.2 == same[0].2));
                if let Some(same) = chosen {
                    commanders.entry(entity.clone()).or_default().insert(days, same[0].clone());
                }
            }
        }
        report.entities += entities.len();
        report.source_labels.push(label.clone());

        // Each entity's best rule and the precons it names; then each precon keeps its best entity.
        let rules: [&'static str; 4] = ["manual", "url", "name", "slug"];
        let mut claims: HashMap<&str, Vec<(usize, &str)>> = HashMap::new();
        for (entity_id, e) in &entities {
            let slug = entity_id.strip_prefix(PRECON_PREFIX).unwrap_or(entity_id);
            let test = |rule: &str, p: &CatalogPrecon| match rule {
                "manual" => has(&manual, &label.name, &p.id, entity_id),
                "url" => matches!((&p.playgroup_url, &e.url), (Some(a), Some(b)) if norm_url(a) == norm_url(b)),
                "name" => !e.name.is_empty() && norm_name(p.playgroup_name.as_deref().unwrap_or(&p.name)) == norm_name(&e.name),
                _ => p.id == slug,
            };
            let mut found = false;
            for (priority, rule) in rules.iter().enumerate() {
                let hits: Vec<&CatalogPrecon> = catalog
                    .iter()
                    .filter(|p| !has(&excluded, &label.name, &p.id, entity_id) && test(rule, p))
                    .collect();
                if hits.is_empty() {
                    continue;
                }
                // A name or slug that fits several precons is ambiguous; a shared link or manual choice isn't.
                if hits.len() > 1 && priority >= 2 {
                    report.unmatched.push(Unmatched {
                        source: label.name.clone(),
                        entity: entity_id.clone(),
                        name: e.name.clone(),
                        url: e.url.clone(),
                        reason: format!(
                            "its {rule} fits {} catalog precons: {}",
                            hits.len(),
                            hits.iter().map(|p| p.id.as_str()).collect::<Vec<_>>().join(", ")
                        ),
                    });
                    found = true;
                    break;
                }
                for p in hits {
                    claims.entry(p.id.as_str()).or_default().push((priority, entity_id.as_str()));
                }
                found = true;
                break;
            }
            if !found {
                report.unmatched.push(Unmatched {
                    source: label.name.clone(),
                    entity: entity_id.clone(),
                    name: e.name.clone(),
                    url: e.url.clone(),
                    reason: "no catalog precon matched".into(),
                });
            }
        }
        for p in &catalog {
            let mut ev = PreconEvidence::default();
            if let Some(c) = claims.get(p.id.as_str()) {
                let best = c.iter().map(|x| x.0).min().unwrap();
                let top: Vec<&str> = c.iter().filter(|x| x.0 == best).map(|x| x.1).collect();
                if top.len() > 1 {
                    for entity in &top {
                        let e = &entities[*entity];
                        report.unmatched.push(Unmatched {
                            source: label.name.clone(),
                            entity: entity.to_string(),
                            name: e.name.clone(),
                            url: e.url.clone(),
                            reason: format!(
                                "{} is also claimed by {}",
                                p.id,
                                top.iter().filter(|x| x != &entity).copied().collect::<Vec<_>>().join(", ")
                            ),
                        });
                    }
                } else if p.reference_matches {
                    let entity_id = top[0];
                    let e = &entities[entity_id];
                    report
                        .matched
                        .entry(p.id.clone())
                        .or_default()
                        .push((label.name.clone(), entity_id.to_string(), rules[best]));
                    // Each cohort is read as of the evaluation date; the one with the newest usable
                    // snapshot then speaks for the precon.
                    let mut readable: Vec<(DateTime<Utc>, String, History)> = e
                        .cohorts
                        .iter()
                        .map(|(c, s)| (c.clone(), history::history(s.clone(), as_of, HALF_LIFE_DAYS)))
                        .filter_map(|(c, h)| Some((h.snapshots.last()?.as_of, c, h)))
                        .collect();
                    readable.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
                    let mut readable = readable.into_iter();
                    if let Some((_, cohort, h)) = readable.next() {
                        let other_cohorts = readable.map(|(_, c, h)| (c, h)).collect();
                        let latest = *h.snapshots.last().unwrap();
                        ev.real = Some(RealHistory {
                            source: label.clone(),
                            entity: entity_id.to_string(),
                            entity_name: e.name.clone(),
                            url: e.url.clone(),
                            matched_by: rules[best],
                            cohort,
                            latest,
                            history: h,
                            other_cohorts,
                            as_of,
                            method: METHOD,
                        });
                    }
                }
            }
            if ev.real.is_none() && p.reference_matches {
                let entity = p.playgroup_id.map(|id| format!("{COMMANDER_PREFIX}{id}"));
                if let Some((entity, windows)) = entity.as_ref().and_then(|e| commanders.get(e).map(|w| (e, w))) {
                    if let Some((days, w)) = COMMANDER_WINDOWS.iter().find_map(|d| windows.get(d).map(|w| (*d, w))) {
                        ev.commander = Some(CommanderObservation {
                            source: label.clone(),
                            entity: entity.clone(),
                            name: w.3.clone(),
                            url: w.4.clone(),
                            window_days: days,
                            rate: w.1,
                            games: w.2,
                            as_of: w.0,
                            note: COMMANDER_NOTE,
                        });
                    }
                }
            }
            if ev.real.is_none() && ev.commander.is_none() {
                continue;
            }
            let merged = by_precon.entry(p.id.clone()).or_default();
            if let Some(real) = ev.real {
                match merged.real.take() {
                    Some(old) if old.latest.as_of >= real.latest.as_of => {
                        merged.real = Some(old);
                        merged.also.push(real);
                    }
                    Some(old) => {
                        merged.also.push(old);
                        merged.real = Some(real);
                    }
                    None => merged.real = Some(real),
                }
            }
            // The newest commander figure across sources stands in.
            if let Some(c) = ev.commander {
                if merged.commander.as_ref().is_none_or(|m| c.as_of > m.as_of) {
                    merged.commander = Some(c);
                }
            }
        }
    }
    // A commander's figure only stands in when no source rates the precon itself.
    for ev in by_precon.values_mut() {
        if ev.real.is_some() {
            ev.commander = None;
        }
    }
    // Every list under the commander, from each source that rates no stock list (Mythic Tools): a
    // source that rates stock lists already speaks for its precons, or stands in by commander above.
    let stock_sources: HashSet<String> = by_precon
        .values()
        .flat_map(|ev| ev.real.iter().chain(ev.also.iter()))
        .map(|r| r.source.name.clone())
        .collect();
    let figures = if commander_figures {
        crate::public_commanders::precon_source_figures(pool).await?
    } else {
        BTreeMap::new()
    };
    let labels: HashMap<&str, &SourceLabel> = report.source_labels.iter().map(|l| (l.name.as_str(), l)).collect();
    for p in &catalog {
        let Some(key) = &p.commander_key else { continue };
        for (source, by_key) in figures.iter().filter(|(s, _)| !stock_sources.contains(*s)) {
            let (Some(f), Some(label)) = (by_key.get(key), labels.get(source.as_str())) else {
                continue;
            };
            if !(f.win_rate.is_finite() && (0.0..=1.0).contains(&f.win_rate)) {
                continue;
            }
            let ev = by_precon.entry(p.id.clone()).or_default();
            ev.all_lists.push(CommanderLists {
                source: (*label).clone(),
                name: f.name.clone(),
                rate: 100.0 * f.win_rate,
                games: f.games,
                decks: f.decks,
                note: ALL_LISTS_NOTE,
            });
        }
    }
    for ev in by_precon.values_mut() {
        ev.all_lists.sort_by(|a, b| b.games.cmp(&a.games).then_with(|| a.source.name.cmp(&b.source.name)));
    }
    report.catalog_without_real_games = catalog
        .iter()
        .filter(|p| by_precon.get(&p.id).is_none_or(|e| e.real.is_none()))
        .count();
    report.unmatched.sort_by(|a, b| (&a.source, &a.entity).cmp(&(&b.source, &b.entity)));
    report.unmatched.dedup();
    Ok(Evidence { by_precon, report })
}

/// A simulation source the calibration scores.
#[derive(Debug, Clone, Serialize)]
pub struct SimSource {
    /// "global run" (an imported precon-ratings run) or "tournament" (the caller's own experiment).
    pub kind: &'static str,
    pub id: String,
    pub name: String,
    pub engine: String,
    pub status: String,
    /// When its results existed: a global run's analysis date (else its schedule date), a tournament's creation.
    pub created_at: String,
    /// Catalog precons it gives a strength.
    pub precons: usize,
    /// Simulated strength by catalog precon.
    #[serde(skip)]
    pub strengths: HashMap<String, f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SourceCalibration {
    pub source: SimSource,
    /// Whether the source was made before the split. One made later could reflect what was learnt
    /// after it, so it's scored for description but can't pass the gate.
    pub predates_split: bool,
    pub evaluation: calibration::Evaluation,
    /// Descriptive: rank correlation with today's all-time real rates, over every precon with both.
    pub spearman_all_time: Option<f64>,
    pub all_time_precons: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct CalibrationReport {
    pub split: DateTime<Utc>,
    pub as_of: DateTime<Utc>,
    pub real_sources: Vec<SourceLabel>,
    /// Precons with a pre-split real rate and enough games after the split.
    pub precons_with_holdout: usize,
    pub sources: Vec<SourceCalibration>,
    pub method: &'static str,
}

pub const CALIBRATION_METHOD: &str = "Everything known at the split date predicts each precon's implied rate on the games played after it. \
Real games only uses the whole record up to the split. Simulation only maps the source's log strength to a rate with a \
regression fitted on pre-split real rates. Meta rank v1 adds the two percentile ranks (ranks only). Rating v2 weights the real rate and \
the mapped simulation by their precision. Scores: rank correlation with the held-out rates (90% bootstrap interval over precons) and \
the held-out error weighted by held-out games. Rating v2 passes only if its error beats real games alone with an interval clear of zero.";

/// Strengths from the newest global precon-ratings runs and the caller's own tournaments. With a
/// `cutoff`, a tournament counts only the games finished by then, so its strengths are frozen there.
pub async fn sim_sources(pool: &SqlitePool, owner: Option<&str>, cutoff: Option<DateTime<Utc>>) -> AppResult<Vec<SimSource>> {
    let catalog: Vec<(String, String, String)> = sqlx::query_as("SELECT id, lab_id, cards FROM precons").fetch_all(pool).await?;
    // Only stock lists the catalog still matches take a stock list's simulated result.
    let mut by_lab: HashMap<&str, &str> = HashMap::new();
    let mut by_sha: HashMap<String, Vec<String>> = HashMap::new();
    for (id, lab, cards) in &catalog {
        if let Ok(cards) = serde_json::from_str::<Vec<crate::lab::PreconCard>>(cards) {
            if crate::upgradeability::allows_reference_results(id, &cards) {
                by_lab.insert(lab.as_str(), id.as_str());
                by_sha
                    .entry(crate::lab::experiments::precon_list_sha(cards))
                    .or_default()
                    .push(id.clone());
            }
        }
    }
    let mut out = Vec::new();
    // The engine label carries the card data, as tournament partitions do, so each build is named exactly.
    type RunRow = (String, String, Option<String>, Option<String>, Option<String>, String);
    let runs: Vec<RunRow> = sqlx::query_as(
        "SELECT id, name, engine, card_data, difficulty, COALESCE(analysed_at, created_at) FROM lab_runs WHERE owner_id IS NULL AND kind = 'precon-ratings'
         ORDER BY created_at DESC LIMIT 10",
    )
    .fetch_all(pool)
    .await?;
    for (id, name, engine, card_data, difficulty, created_at) in runs {
        let engine = format!(
            "{}, card data {}, {} AI",
            engine.as_deref().unwrap_or("unknown"),
            card_data.as_deref().map(|c| c.get(..16).unwrap_or(c)).unwrap_or("unknown"),
            difficulty.as_deref().unwrap_or("unknown")
        );
        let strengths: HashMap<String, f64> = crate::lab::ratings_for(pool, &id)
            .await?
            .into_iter()
            .filter_map(|(deck, r)| Some((by_lab.get(deck.as_str())?.to_string(), r.strength.filter(|s| *s > 0.0)?)))
            .collect();
        out.push(SimSource {
            kind: "global run",
            id,
            name,
            engine,
            status: "done".into(),
            created_at,
            precons: strengths.len(),
            strengths,
        });
    }
    if let Some(owner) = owner {
        let rows: Vec<Tournament> = sqlx::query_as(
            "SELECT id, name, status, created_at, spec FROM lab_experiments
             WHERE owner_id = ? AND json_extract(spec, '$.mode') = 'tournament' ORDER BY created_at DESC LIMIT 20",
        )
        .bind(owner)
        .fetch_all(pool)
        .await?;
        for row in rows {
            out.extend(tournament_sources(pool, &by_sha, row, cutoff).await?);
        }
    }
    Ok(out)
}

/// A tournament's id, name, status, creation and spec.
type Tournament = (String, String, String, String, String);

/// One tournament's strengths: one source per engine and exact build (engine version and card
/// data), so a run that spans a deployment never pools two builds' games into one strength.
/// `cutoff` limits it to the games finished by then.
async fn tournament_sources(
    pool: &SqlitePool,
    by_sha: &HashMap<String, Vec<String>>,
    (id, name, status, created_at, spec): Tournament,
    cutoff: Option<DateTime<Utc>>,
) -> AppResult<Vec<SimSource>> {
    let spec: crate::lab::experiments::ExperimentSpec = serde_json::from_str(&spec).map_err(anyhow::Error::from)?;
    let entrants: Vec<(String, String)> = spec.entrants.iter().map(|l| (l.id.clone(), l.label.clone())).collect();
    // Summarised afresh, so runs stored before fitted strengths existed still count.
    let cutoff = cutoff.map(|c| c.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
    let games: Vec<(String, Option<String>, String)> = sqlx::query_as(
        "SELECT spec, result, engine || ' ' || IFNULL(json_extract(result, '$.engine'), 'unknown') || ', card data ' || IFNULL(substr(json_extract(result, '$.card_data'), 1, 16), 'unknown')
         FROM lab_experiment_games
         WHERE experiment_id = ? AND result IS NOT NULL AND (? IS NULL OR finished_at <= ?) ORDER BY ord",
    )
    .bind(&id)
    .bind(&cutoff)
    .bind(&cutoff)
    .fetch_all(pool)
    .await?;
    let builds: BTreeMap<&str, Vec<(String, Option<String>)>> = games.iter().fold(BTreeMap::new(), |mut m, (g, r, e)| {
        m.entry(e.as_str()).or_insert_with(Vec::new).push((g.clone(), r.clone()));
        m
    });
    let mut out = Vec::new();
    for (label, part) in builds {
        let summary = crate::lab::stats::summarize_versus(&part, &entrants, spec.pod, true);
        let label = format!("{label}, {} AI", spec.difficulty);
        let Some(v) = summary.versus else { continue };
        let mut strengths = HashMap::new();
        for e in &v.entrants {
            let (Some(list), Some(f)) = (spec.entrants.iter().find(|l| l.id == e.id), e.strength) else {
                continue;
            };
            for precon in by_sha.get(&list.sha256).into_iter().flatten() {
                strengths.insert(precon.clone(), f.strength);
            }
        }
        if !strengths.is_empty() {
            out.push(SimSource {
                kind: "tournament",
                id: id.clone(),
                name: name.clone(),
                engine: label,
                status: status.clone(),
                created_at: created_at.clone(),
                precons: strengths.len(),
                strengths,
            });
        }
    }
    Ok(out)
}

/// Every catalog list's hash, and the precons by hash still allowed a stock list's simulated result.
async fn catalog_by_sha(pool: &SqlitePool) -> AppResult<(HashSet<String>, HashMap<String, Vec<String>>)> {
    let catalog: Vec<(String, String)> = sqlx::query_as("SELECT id, cards FROM precons").fetch_all(pool).await?;
    let mut all = HashSet::new();
    let mut allowed: HashMap<String, Vec<String>> = HashMap::new();
    for (id, cards) in catalog {
        if let Ok(cards) = serde_json::from_str::<Vec<crate::lab::PreconCard>>(&cards) {
            let allows = crate::upgradeability::allows_reference_results(&id, &cards);
            let sha = crate::lab::experiments::precon_list_sha(cards);
            if allows {
                allowed.entry(sha.clone()).or_default().push(id);
            }
            all.insert(sha);
        }
    }
    Ok((all, allowed))
}

/// `owner`'s tournament, refused unless it is a four-player tournament with no other opponents.
async fn tournament_spec(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<(String, String, crate::lab::experiments::ExperimentSpec)> {
    let row: Option<(String, String, String)> =
        sqlx::query_as("SELECT status, created_at, spec FROM lab_experiments WHERE id = ? AND owner_id = ?")
            .bind(id)
            .bind(owner)
            .fetch_optional(pool)
        .await?;
    let (status, created_at, spec) = row.ok_or(AppError::NotFound("experiment"))?;
    let spec: crate::lab::experiments::ExperimentSpec = serde_json::from_str(&spec).map_err(anyhow::Error::from)?;
    if spec.mode != crate::lab::experiments::Mode::Tournament || !spec.opponents.is_empty() || spec.pod != 4 {
        return Err(AppError::bad("a simulation must be a four-player tournament with no other opponents"));
    }
    Ok((status, created_at, spec))
}

/// The AI setting `engine`'s seats played in a tournament: Forge's profile, else Phase's difficulty.
fn ai_setting(spec: &crate::lab::experiments::ExperimentSpec, engine: &str) -> String {
    match engine {
        "forge" => spec.engines.forge_ai.clone().unwrap_or_else(|| "Default".into()),
        _ => spec.difficulty.clone(),
    }
}

/// The operator's chosen simulation (`precon-evidence simulate`): one engine's games from the chosen
/// tournaments, pooled into one fit, re-read as they play. Only pods whose four lists are all current
/// catalog stock lists count, so nobody's own list shapes a strength, and only games from builds
/// sharing the chosen engine version (`build`, a prefix such as "forge 2.0.16-745401a4"), so
/// harness-only changes pool but an engine upgrade doesn't. `None` when nothing is chosen or played.
pub async fn chosen_simulation(pool: &SqlitePool) -> AppResult<Option<SimSource>> {
    chosen_simulation_at(pool, None).await
}

/// The id every chosen simulation carries: the experiments behind it are their owner's.
pub const CHOSEN_SIMULATION_ID: &str = "chosen-simulation";

/// The chosen simulation from the games finished by `cutoff`, or all of them.
pub(crate) async fn chosen_simulation_at(pool: &SqlitePool, cutoff: Option<DateTime<Utc>>) -> AppResult<Option<SimSource>> {
    let cutoff = cutoff.map(|c| c.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    let chosen: Vec<(String, String, String, String, String, String, bool)> =
        sqlx::query_as("SELECT experiment_id, owner_id, engine, build, card_data, chosen_at, loops FROM precon_evidence_simulation ORDER BY experiment_id")
            .fetch_all(pool)
            .await?;
    let Some((_, owner, engine, build, card_data, chosen_at, loops)) = chosen.first().cloned() else { return Ok(None) };
    let (all, allowed) = catalog_by_sha(pool).await?;
    let mut labels: BTreeMap<String, String> = BTreeMap::new();
    let mut rows: Vec<(String, Option<String>)> = Vec::new();
    let (mut newest, mut done) = (String::new(), true);
    let mut ai: Option<String> = None;
    for (id, ..) in &chosen {
        let (status, created_at, spec) = tournament_spec(pool, &owner, id).await?;
        // One AI setting: games at another difficulty would pool unlike strengths.
        let setting = ai_setting(&spec, &engine);
        if ai.get_or_insert_with(|| setting.clone()) != &setting {
            return Err(AppError::bad("the chosen tournaments played different AI settings"));
        }
        done &= status == "done";
        newest = newest.max(created_at);
        let sha: HashMap<&str, &str> = spec.entrants.iter().map(|l| (l.id.as_str(), l.sha256.as_str())).collect();
        let games: Vec<(String, String)> = sqlx::query_as(
            "SELECT spec, result FROM lab_experiment_games
             WHERE experiment_id = ? AND result IS NOT NULL AND engine = ? AND substr(IFNULL(json_extract(result, '$.engine'), ''), 1, length(?)) = ?
               AND substr(IFNULL(json_extract(result, '$.card_data'), ''), 1, length(?)) = ?
               AND (? IS NULL OR finished_at <= ?)
               AND (instr(IFNULL(json_extract(result, '$.engine'), ''), '+loops') > 0) = ?
             ORDER BY ord",
        )
        .bind(id)
        .bind(&engine)
        .bind(&build)
        .bind(&build)
        .bind(&card_data)
        .bind(&card_data)
        .bind(&cutoff)
        .bind(&cutoff)
        // Games played with and without loop detection share an engine version, and never pool.
        .bind(loops)
        .fetch_all(pool)
        .await?;
        for (g, r) in games {
            // Seats by list hash, so one stock list is one entrant across tournaments.
            let Ok(mut g) = serde_json::from_str::<Value>(&g) else { continue };
            let Some(decks) = g.get("decks").and_then(Value::as_array) else { continue };
            let lists: Option<Vec<String>> = decks
                .iter()
                .map(|d| sha.get(d.as_str()?).filter(|s| all.contains(**s)).map(|s| s.to_string()))
                .collect();
            let Some(lists) = lists else { continue };
            for (d, l) in decks.iter().zip(&lists) {
                if let Some(e) = spec.entrants.iter().find(|e| Some(e.id.as_str()) == d.as_str()) {
                    labels.entry(l.clone()).or_insert_with(|| e.label.clone());
                }
            }
            g["decks"] = json!(lists);
            rows.push((g.to_string(), Some(r)));
        }
    }
    let entrants: Vec<(String, String)> = labels.into_iter().collect();
    let summary = crate::lab::stats::summarize_versus(&rows, &entrants, 4, true);
    let Some(v) = summary.versus else { return Ok(None) };
    let strengths: HashMap<String, f64> = v
        .entrants
        .iter()
        .filter_map(|e| Some((e.id.as_str(), e.strength.as_ref()?.strength)))
        .flat_map(|(sha, f)| allowed.get(sha).into_iter().flatten().map(move |p| (p.clone(), f)))
        .collect();
    if strengths.is_empty() {
        return Ok(None);
    }
    // Written as the public pages write a count and a date: "11,364 … (tournaments to Oct 30, 2026)".
    let day = crate::public_page::when(&newest);
    let name = format!(
        "{} stock-precon tournament games, {build} ({}{day}{})",
        crate::public_page::count(i64::from(v.games)),
        if chosen.len() > 1 { "tournaments to " } else { "" },
        if done { "" } else { ", still playing" }
    );
    Ok(Some(SimSource {
        kind: "tournament",
        id: CHOSEN_SIMULATION_ID.into(),
        name,
        engine: format!("{build}, card data {card_data}, {} AI", ai.unwrap_or_default()),
        status: if done { "done" } else { "running" }.into(),
        // The choice was made knowing what came before it, so the source dates from the later of the
        // choice and the newest tournament's start; the time-split test only credits one older than the split.
        created_at: newest.max(chosen_at),
        precons: strengths.len(),
        strengths,
    }))
}

/// Choose `engine`'s games from `experiments` as the simulation rating v2 reads, replacing any
/// earlier choice. `build` defaults to the engine version of the newest such game, without the
/// harness suffix after `+`; the card data pooled is that game's, likewise.
pub async fn choose_simulation(
    pool: &SqlitePool,
    owner: &str,
    experiments: &[String],
    engine: &str,
    build: Option<&str>,
) -> AppResult<String> {
    if !matches!(engine, "phase" | "forge") {
        return Err(AppError::bad("engine must be phase or forge"));
    }
    if experiments.is_empty() || experiments.len() > 20 {
        return Err(AppError::bad("choose 1–20 tournaments"));
    }
    // All the operator's own tournaments, at one AI setting.
    let mut settings = HashSet::new();
    for id in experiments {
        let (_, _, spec) = tournament_spec(pool, owner, id).await?;
        settings.insert(ai_setting(&spec, engine));
    }
    if settings.len() > 1 {
        return Err(AppError::bad("the tournaments played different AI settings; choose ones that match"));
    }
    // The newest game of that engine (and build, when given) names the build and card data pooled.
    let given = build.map(|b| b.trim().to_string());
    let mut newest: Option<(String, String, String)> = None;
    for id in experiments {
        let row: Option<(String, String, String)> = sqlx::query_as(
            "SELECT finished_at, json_extract(result, '$.engine'), IFNULL(json_extract(result, '$.card_data'), '') FROM lab_experiment_games
             WHERE experiment_id = ? AND engine = ? AND result IS NOT NULL AND json_extract(result, '$.engine') IS NOT NULL
               AND (? IS NULL OR substr(json_extract(result, '$.engine'), 1, length(?)) = ?)
             ORDER BY finished_at DESC LIMIT 1",
        )
        .bind(id)
        .bind(engine)
        .bind(&given)
        .bind(&given)
        .bind(&given)
        .fetch_optional(pool)
        .await?;
        if row.as_ref().is_some_and(|r| newest.as_ref().is_none_or(|n| r.0 > n.0)) {
            newest = row;
        }
    }
    let (_, label, card_data) = newest.ok_or_else(|| AppError::bad("no games from that engine and build yet"))?;
    let stem = |s: &str| s.split('+').next().unwrap_or(s).trim().to_string();
    // Whether that game played with loop detection (the lab's label for it, `lab::LOOPS_SUFFIX`):
    // only games that played the same way pool with it.
    let loops = label.contains(yama_play::lab::LOOPS_SUFFIX);
    let build = given.unwrap_or_else(|| stem(&label));
    // Card data likewise without a harness suffix: Forge's names its version, Phase's is a hash.
    let card_data = stem(&card_data);
    if build.is_empty() || build.len() > 120 {
        return Err(AppError::bad("build must be 1–120 bytes"));
    }
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM precon_evidence_simulation").execute(&mut *tx).await?;
    let at = now();
    for id in experiments {
        sqlx::query(
            "INSERT INTO precon_evidence_simulation(experiment_id, owner_id, engine, build, card_data, chosen_at, loops) VALUES (?,?,?,?,?,?,?)",
        )
        .bind(id)
        .bind(owner)
        .bind(engine)
        .bind(&build)
        .bind(&card_data)
        .bind(&at)
        .bind(loops)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(build)
}

pub async fn clear_simulation(pool: &SqlitePool) -> AppResult<()> {
    sqlx::query("DELETE FROM precon_evidence_simulation").execute(pool).await?;
    Ok(())
}

/// The time-split test for every simulation source, as of `as_of` with the split at `split`.
pub async fn calibrate(pool: &SqlitePool, owner: Option<&str>, split: DateTime<Utc>, as_of: DateTime<Utc>) -> AppResult<CalibrationReport> {
    if split >= as_of {
        return Err(AppError::bad("the split must be before the evaluation date"));
    }
    let after = load(pool, as_of).await?;
    let sims = sim_sources(pool, owner, Some(split)).await?;
    calibrate_with(pool, split, as_of, &after, sims).await
}

/// The time-split test with today's evidence and the simulation sources already loaded.
async fn calibrate_with(
    pool: &SqlitePool,
    split: DateTime<Utc>,
    as_of: DateTime<Utc>,
    after: &Evidence,
    sims: Vec<SimSource>,
) -> AppResult<CalibrationReport> {
    let before = load_with(pool, split, false).await?.by_precon;
    let mut cases: Vec<calibration::Case> = Vec::new();
    let mut all_time: HashMap<String, f64> = HashMap::new();
    for (id, ev) in &after.by_precon {
        let Some(primary) = &ev.real else { continue };
        all_time.insert(id.clone(), primary.latest.rate);
        // Train and held-out games come from one source: the first of today's histories (newest
        // first) that the split also had from the same source and entity.
        // Every (source, entity, cohort) history on each side, so a chain is found whichever cohort
        // each side happened to show first.
        let cohorts = |e: &'_ PreconEvidence| -> Vec<(String, String, String, History)> {
            e.real
                .iter()
                .chain(e.also.iter())
                .flat_map(|r| {
                    std::iter::once((r.source.name.clone(), r.entity.clone(), r.cohort.clone(), r.history.clone())).chain(
                        r.other_cohorts
                            .iter()
                            .map(|(c, h)| (r.source.name.clone(), r.entity.clone(), c.clone(), h.clone())),
                    )
                })
                .filter(|c| !c.3.snapshots.is_empty())
                .collect()
        };
        let earlier = before.get(id).map(cohorts).unwrap_or_default();
        let today = cohorts(ev);
        let matches: Vec<(&History, &History)> = today
            .iter()
            .filter_map(|(s, e, c, h)| earlier.iter().find(|t| &t.0 == s && &t.1 == e && &t.2 == c).map(|t| (h, &t.3)))
            .collect();
        // Prefer a chain that runs unbroken across the split with later games on it.
        // The newest snapshot on today's chain through the split's newest snapshot, if later games
        // followed it. A count that fell after the split ended that chain; it's kept for this.
        let after_split = |now: &'_ History, then: &History| -> Option<Snapshot> {
            let split_latest = then.snapshots.last()?;
            std::iter::once(&now.snapshots)
                .chain(now.earlier_chains.iter())
                .find(|chain| chain.contains(split_latest))
                .and_then(|chain| chain.last().copied())
                .filter(|last| last.games > split_latest.games)
        };
        let spans = |now: &History, then: &History| after_split(now, then).is_some();
        let pair = matches.iter().find(|(h, t)| spans(h, t)).or_else(|| matches.first()).copied();
        let (now, then): (&History, Option<&History>) = match pair {
            Some((h, t)) => (h, Some(t)),
            None => (&primary.history, None),
        };
        // Every history here has a snapshot (the cohorts are filtered to those that do).
        let train = then.and_then(|t| t.snapshots.last().map(record));
        // Held out: the games after the split's newest snapshot, on the same unbroken chain.
        let holdout = then.and_then(|t| {
            let (first, last) = (t.snapshots.last()?, after_split(now, t)?);
            let rate = history::implied(first, &last);
            (0.0..=100.0).contains(&rate).then_some((rate, last.games - first.games))
        });
        cases.push(calibration::Case {
            precon: id.clone(),
            train,
            holdout,
            sim: None,
        });
    }
    cases.sort_by(|a, b| a.precon.cmp(&b.precon));
    let precons_with_holdout = cases
        .iter()
        .filter(|c| c.train.is_some() && c.holdout.is_some_and(|h| h.1 >= calibration::MIN_HOLDOUT_GAMES))
        .count();
    let mut sources = Vec::new();
    for source in sims {
        let with: Vec<calibration::Case> = cases
            .iter()
            .map(|c| calibration::Case {
                sim: source.strengths.get(&c.precon).copied(),
                ..c.clone()
            })
            .collect();
        let pairs: Vec<(f64, f64)> = source
            .strengths
            .iter()
            .filter_map(|(p, s)| Some((s.ln(), *all_time.get(p)?)))
            .collect();
        let (xs, ys): (Vec<f64>, Vec<f64>) = pairs.iter().copied().unzip();
        let predates_split = DateTime::parse_from_rfc3339(&source.created_at).is_ok_and(|t| t.with_timezone(&Utc) <= split);
        let mut evaluation = calibration::evaluate(&with);
        if !predates_split {
            evaluation.gate_passed = false;
            evaluation.verdict = format!(
                "Made after the split ({}), so this is descriptive only and can't pass the gate. {}",
                source.created_at.get(..10).unwrap_or(&source.created_at),
                evaluation.verdict
            );
        }
        sources.push(SourceCalibration {
            predates_split,
            evaluation,
            spearman_all_time: calibration::spearman(&xs, &ys),
            all_time_precons: pairs.len(),
            source,
        });
    }
    Ok(CalibrationReport {
        split,
        as_of,
        real_sources: after.report.source_labels.clone(),
        precons_with_holdout,
        sources,
        method: CALIBRATION_METHOD,
    })
}

#[derive(Deserialize)]
struct CalibrationQuery {
    split: Option<NaiveDate>,
}

/// Six weeks before `as_of`: the default split.
fn default_split(as_of: DateTime<Utc>) -> DateTime<Utc> {
    as_of - Duration::days(42)
}

async fn calibration_route(
    State(st): State<AppState>,
    AdminUser(user): AdminUser,
    Query(q): Query<CalibrationQuery>,
) -> AppResult<Json<CalibrationReport>> {
    let as_of = Utc::now();
    let split = q
        .split
        .map(|d| d.and_hms_opt(23, 59, 59).unwrap().and_utc())
        .unwrap_or_else(|| default_split(as_of));
    Ok(Json(calibrate(&st.pool, Some(&user.id), split, as_of).await?))
}

pub const V2_METHOD: &str = "evidence-weighted-v2.1";

/// One precon's combined estimate.
#[derive(Debug, Clone, Serialize)]
pub struct V2Estimate {
    pub precon: String,
    /// Estimated 4-player win rate, percent, with a 90% interval.
    pub rate: f64,
    pub lo: f64,
    pub hi: f64,
    /// Share of the estimate's precision that comes from real games (0–1).
    pub real_share: f64,
    /// The commander-only source (Mythic Tools) whose figure the estimate used, for a precon without stock games.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commander_source: Option<String>,
    /// What the simulation alone would say, percent, on the same scale; None when it didn't play the list.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sim_rate: Option<f64>,
    /// Among the precons with at least [`calibration::MIN_STANDING_GAMES`] recorded stock games. None:
    /// the rate is an estimate for a list hardly anyone has recorded playing, so it isn't ranked.
    pub rank: Option<usize>,
    /// 90% range of the rank, by simulation from each estimate's uncertainty.
    pub rank_lo: Option<usize>,
    pub rank_hi: Option<usize>,
    /// Where its whole record of stock games puts it against the average precon; None without
    /// stock games or without a field to place it in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub standing: Option<calibration::Standing>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RatingV2 {
    pub method: &'static str,
    pub as_of: DateTime<Utc>,
    /// The simulation source it uses: the newest global precon-ratings run.
    pub simulation: Option<SimSource>,
    pub mapping: Option<calibration::Mapping>,
    /// Whether the simulation earned a place beside real games in the time-split test.
    pub gate_passed: bool,
    pub calibration: Option<calibration::Evaluation>,
    /// The commander-only source's leave-one-out test, when there is one.
    pub commander: Option<CommanderTest>,
    pub split: DateTime<Utc>,
    /// Precons with a rank, and those with only an estimate.
    pub ranked: usize,
    pub estimated: usize,
    /// The precons with enough recorded stock games to place, their average and spread.
    pub field: Option<calibration::Field>,
    pub precons: Vec<V2Estimate>,
    pub note: &'static str,
}

const V2_NOTE: &str = "Experimental. A precon is ranked on its stock list's whole record of real games, pulled toward what the \
simulation expects by how few games it has; the simulation counts only if it passed the time-split test, and by the error it has \
actually shown. Precons with fewer than 40 recorded stock games get an estimate and no rank: the simulation, joined by a \
commander-only source's figure (Mythic Tools' games under the same commander) when that predicts the precons with stock games \
better, and only for precons released since the oldest one it was tested on. Ranked by the low end of each 90% interval, so thin \
evidence can't top the list. Not a forecast for any particular table.";

/// Whether a commander-only source earns a place in rating v2, for precons without stock games.
#[derive(Debug, Clone, Serialize)]
pub struct CommanderTest {
    pub source: String,
    /// Precons with stock games, the source's figure and (with a simulation) a strength: the test cases.
    pub precons: usize,
    /// Leave-one-out error in squared points, without the figure (the simulation alone, or the
    /// average without one) and with it.
    pub error_without: Option<f64>,
    pub error_with: Option<f64>,
    pub used: bool,
    /// The release date of the oldest precon it was tested on. Older ones don't use the figure: their
    /// commanders' games are mostly people's own decks, and nothing shows it still says anything about
    /// the stock list (it put 2013's Nature of the Beast first, near the bottom of both simulations).
    pub oldest_release: Option<String>,
}

/// A commander-only source fitted onto the stock-list scale.
struct CommanderModel {
    /// Its figure (percent) by catalog precon.
    figures: HashMap<String, f64>,
    /// The tested fit: rate on (log strength, figure) with a simulation, else on the figure alone.
    /// Its variance is the larger of the fit's own and the leave-one-out error beyond sampling noise.
    fit: Option<calibration::Fit>,
    with_sim: bool,
    /// Precons released before the oldest tested one, or with no release date.
    untested: HashSet<String>,
    test: CommanderTest,
}

impl CommanderModel {
    /// The estimate and its variance for a precon without stock games, when the figure passed its test.
    fn estimate(&self, id: &str, sim: Option<f64>) -> Option<(f64, f64, String)> {
        if !self.test.used || self.untested.contains(id) {
            return None;
        }
        let c = *self.figures.get(id)?;
        let f = self.fit.as_ref()?;
        // Only the predictors that were tested: with a simulation, a precon it doesn't rate isn't estimated.
        let rate = match (self.with_sim, sim) {
            (true, Some(s)) => f.rate(&[s.ln(), c]),
            (true, None) => return None,
            (false, _) => f.rate(&[c]),
        };
        Some((rate, f.variance, self.test.source.clone()))
    }
}

/// The commander-only source covering the most precons with stock games, fitted beside the
/// simulation on those precons and tested by leaving each out in turn. It never touches a precon
/// with stock games, and it has one snapshot, so the time-split test can't judge it.
fn commander_model(
    evidence: &HashMap<String, PreconEvidence>,
    reals: &BTreeMap<&str, calibration::Real>,
    simulation: Option<&SimSource>,
    released: &HashMap<String, String>,
) -> Option<CommanderModel> {
    let mut coverage: BTreeMap<&str, usize> = BTreeMap::new();
    for (id, ev) in evidence {
        for f in &ev.all_lists {
            *coverage.entry(f.source.name.as_str()).or_default() += usize::from(reals.contains_key(id.as_str()));
        }
    }
    let source = coverage.iter().max_by(|a, b| a.1.cmp(b.1).then(b.0.cmp(a.0)))?.0.to_string();
    let figures: HashMap<String, f64> = evidence
        .iter()
        .filter_map(|(id, ev)| Some((id.clone(), ev.all_lists.iter().find(|f| f.source.name == source)?.rate)))
        .collect();
    let strength = |id: &str| simulation.and_then(|s| s.strengths.get(id).copied()).filter(|s| *s > 0.0);
    let mut cases: Vec<(&str, f64, Option<f64>, calibration::Real)> = reals
        .iter()
        .filter_map(|(id, r)| Some((*id, *figures.get(*id)?, strength(id), *r)))
        .collect();
    cases.sort_by(|a, b| a.0.cmp(b.0));
    let with_sim = simulation.is_some();
    // The candidate and its baseline on the same precons: the simulation alone with one, the average without.
    let (with, without): (Vec<(Vec<f64>, calibration::Real)>, Vec<(Vec<f64>, calibration::Real)>) = if with_sim {
        cases.iter().filter_map(|c| Some(((vec![c.2?.ln(), c.1], c.3), (vec![c.2?.ln()], c.3)))).unzip()
    } else {
        cases.iter().map(|c| ((vec![c.1], c.3), (Vec::new(), c.3))).unzip()
    };
    let (error_without, error_with) = (calibration::loo_error(&without), calibration::loo_error(&with));
    let oldest_release = cases.iter().filter(|c| !with_sim || c.2.is_some()).filter_map(|c| released.get(c.0)).min().cloned();
    let untested = figures
        .keys()
        .filter(|id| oldest_release.as_ref().is_none_or(|oldest| released.get(*id).is_none_or(|r| r < oldest)))
        .cloned()
        .collect();
    // With no tested precon dated, nothing says which releases the test speaks for.
    let used = oldest_release.is_some() && matches!((error_without, error_with), (Some(a), Some(b)) if b < a);
    let fit = calibration::fit(&with).zip(calibration::loo_variance(&with)).map(|(mut f, variance)| {
        f.variance = f.variance.max(variance);
        f
    });
    Some(CommanderModel {
        figures,
        fit,
        with_sim,
        untested,
        test: CommanderTest { source, precons: with.len(), error_without, error_with, used, oldest_release },
    })
}

/// Normal deviates from a deterministic stream (Box–Muller on xorshift).
struct Normal(u64);
impl Normal {
    fn uniform(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        ((self.0 >> 11) as f64 + 0.5) / (1u64 << 53) as f64
    }
    fn next(&mut self) -> f64 {
        (-2.0 * self.uniform().ln()).sqrt() * (std::f64::consts::TAU * self.uniform()).cos()
    }
}

/// What real games say about a precon, for the rating, its standing and the time-split test: the
/// source's whole record, every game at full weight. A stock list never changes, so its old games
/// still describe it. Until 29 Dec 2026 the rating read only the games between snapshots, weighted
/// toward recent ones; frozen at five dates from August to December and scored on the games played
/// after each, the whole record predicted them better every time (docs/public-precons.md).
fn record(latest: &Snapshot) -> calibration::Real {
    calibration::Real { rate: latest.rate, effective_games: latest.games as f64 }
}

/// Shared dataset evidence kept in memory until its inputs change (keyed by
/// `public_precons::v2::key`), so per-precon routes, MCP `get_precon`, and catalog rebuilds don't
/// rescan `evidence_dataset_records` on every call.
static CACHED_EVIDENCE: crate::derived::Kept<Evidence> = crate::derived::Kept::new("precon evidence rebuild");
static CACHED_RATING_V2: crate::derived::Kept<RatingV2> = crate::derived::Kept::new("precon rating v2 rebuild");

/// Shared precon evidence as of today, kept until its inputs change (derived.rs).
pub async fn cached_load(pool: &SqlitePool) -> AppResult<Arc<Evidence>> {
    let key = crate::public_precons::v2::key(pool).await?;
    CACHED_EVIDENCE.get(pool, key, |pool| async move { load(&pool, Utc::now()).await }).await
}

/// Shared precon evidence guaranteed to match `key` (awaited rather than stale-while-revalidate),
/// for dependent caches (`CACHED_RATING_V2`, `public_precons::v2`, `lab::PRECON_LIST`) so they
/// never store output computed from an older revision under a new key.
pub(crate) async fn cached_load_exact(pool: &SqlitePool, key: String) -> AppResult<Arc<Evidence>> {
    CACHED_EVIDENCE.get_exact(pool, key, |pool| async move { load(&pool, Utc::now()).await }).await
}

/// Rating v2 as of today, kept until its inputs change (derived.rs).
pub async fn cached_rating_v2(pool: &SqlitePool) -> AppResult<Arc<RatingV2>> {
    let key = crate::public_precons::v2::key(pool).await?;
    let ev_key = key.clone();
    CACHED_RATING_V2
        .get(pool, key, |pool| async move {
            let loaded = cached_load_exact(&pool, ev_key).await?;
            rating_v2_with(&pool, Utc::now(), (*loaded).clone()).await
        })
        .await
}

/// Build the cached evidence and rating v2 now if their inputs changed (derived.rs).
pub async fn prewarm(pool: &SqlitePool) -> AppResult<()> {
    let key = crate::public_precons::v2::key(pool).await?;
    CACHED_EVIDENCE.refresh(pool, key.clone(), |pool| async move { load(&pool, Utc::now()).await }).await?;
    let ev_key = key.clone();
    CACHED_RATING_V2
        .refresh(pool, key, |pool| async move {
            let loaded = cached_load_exact(&pool, ev_key).await?;
            rating_v2_with(&pool, Utc::now(), (*loaded).clone()).await
        })
        .await
}

/// Rating v2 for every catalog precon with evidence, from the newest global run and the datasets.
pub async fn rating_v2(pool: &SqlitePool, as_of: DateTime<Utc>) -> AppResult<RatingV2> {
    let loaded = load(pool, as_of).await?;
    rating_v2_with(pool, as_of, loaded).await
}

/// Rating v2 from evidence already loaded as of `as_of`.
pub async fn rating_v2_with(pool: &SqlitePool, as_of: DateTime<Utc>, loaded: Evidence) -> AppResult<RatingV2> {
    // The operator's chosen simulation, else the newest global run.
    let chosen = chosen_simulation(pool).await.unwrap_or_else(|e| {
        tracing::warn!(error = ?e, "chosen precon simulation unusable; using the newest global run");
        None
    });
    let simulation = match chosen {
        Some(s) => Some(s),
        None => sim_sources(pool, None, None).await?.into_iter().next(),
    };
    rating_v2_from(pool, as_of, loaded, simulation).await
}

/// Rating v2 with a chosen simulation source, or none. The public pages pass the operator's chosen tournament.
pub async fn rating_v2_from(
    pool: &SqlitePool,
    as_of: DateTime<Utc>,
    loaded: Evidence,
    simulation: Option<SimSource>,
) -> AppResult<RatingV2> {
    let split = default_split(as_of);
    // A chosen tournament keeps playing: the time-split test sees only the games finished by the split.
    let at_split = match &simulation {
        Some(s) if s.id == CHOSEN_SIMULATION_ID => chosen_simulation_at(pool, Some(split)).await.unwrap_or(None),
        s => s.clone(),
    };
    let sims: Vec<SimSource> = at_split.into_iter().collect();
    let report = calibrate_with(pool, split, as_of, &loaded, sims).await?;
    let evidence = loaded.by_precon;
    let calibration = simulation
        .as_ref()
        .and_then(|s| report.sources.iter().find(|c| c.source.id == s.id))
        .map(|c| c.evaluation.clone());
    let gate_passed = calibration.as_ref().is_some_and(|c| c.gate_passed);
    // The mapping for today's estimates is fitted on today's real rates.
    let current: Vec<calibration::Case> = evidence
        .iter()
        .filter_map(|(id, ev)| {
            Some(calibration::Case {
                precon: id.clone(),
                train: Some(record(&ev.real.as_ref()?.latest)),
                holdout: None,
                sim: simulation.as_ref().and_then(|s| s.strengths.get(id).copied()),
            })
        })
        .collect();
    let mapping = calibration::mapping(&current);
    let reals: BTreeMap<&str, calibration::Real> = current.iter().filter_map(|c| Some((c.precon.as_str(), c.train?))).collect();
    let field = calibration::field(&reals.values().copied().collect::<Vec<_>>());
    let released: HashMap<String, String> = sqlx::query_as::<_, (String, String)>("SELECT id, released FROM precons WHERE released IS NOT NULL")
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();
    let commander = commander_model(&evidence, &reals, simulation.as_ref(), &released);
    let mut ids: Vec<&str> = reals.keys().copied().collect();
    if let Some(s) = &simulation {
        ids.extend(s.strengths.keys().map(String::as_str).filter(|id| !reals.contains_key(id)));
    }
    if let Some(c) = commander.as_ref().filter(|c| c.test.used) {
        ids.extend(c.figures.keys().map(String::as_str).filter(|id| !reals.contains_key(id)));
    }
    ids.sort();
    ids.dedup();
    let z = 1.644_853_626_951_472_2;
    let low = |rate: f64, var: f64| (rate - z * var.sqrt()).max(0.0);
    // The ranked ones with their variance, which the rank ranges redraw.
    let mut ranked: Vec<(V2Estimate, f64)> = Vec::new();
    let mut estimated: Vec<V2Estimate> = Vec::new();
    for id in ids {
        let real = reals.get(id).copied();
        let sim = simulation.as_ref().and_then(|s| s.strengths.get(id).copied()).filter(|s| *s > 0.0);
        // Without stock games, a commander figure that passed its test joins the simulation.
        let by_commander = if real.is_none() { commander.as_ref().and_then(|c| c.estimate(id, sim)) } else { None };
        // Without a passed gate, the simulation only speaks for precons real games don't cover.
        let counted = if gate_passed || real.is_none() { sim } else { None };
        let (rate, var, commander_source) = match by_commander {
            Some((rate, var, source)) => (rate, var, Some(source)),
            None => match calibration::combine(real, counted, mapping.as_ref()) {
                Some((rate, var)) => (rate, var, None),
                None => continue,
            },
        };
        let real_share = match (real, counted.is_some() && mapping.is_some()) {
            (Some(r), true) => (1.0 / r.variance()) / (1.0 / var),
            (Some(_), false) => 1.0,
            (None, _) => 0.0,
        };
        let estimate = V2Estimate {
            precon: id.to_string(),
            rate,
            lo: low(rate, var),
            hi: (rate + z * var.sqrt()).min(100.0),
            real_share,
            commander_source,
            sim_rate: sim.zip(mapping.as_ref()).map(|(s, m)| m.rate(s)),
            rank: None,
            rank_lo: None,
            rank_hi: None,
            standing: field.as_ref().zip(real).map(|(f, r)| calibration::standing(r, f)),
        };
        // A rank is for lists people have recorded playing; anything less is an estimate.
        if real.is_some_and(|r| r.effective_games >= calibration::MIN_STANDING_GAMES) {
            ranked.push((estimate, var));
        } else {
            estimated.push(estimate);
        }
    }
    // Rank ranges: redraw every ranked rate from its uncertainty and rank again by the same low end.
    let mut draws: Vec<Vec<usize>> = vec![Vec::with_capacity(1000); ranked.len()];
    let mut rng = Normal(0x9e37_79b9_7f4a_7c15);
    for _ in 0..1000 {
        let sample: Vec<f64> = ranked.iter().map(|(e, var)| low(e.rate + var.sqrt() * rng.next(), *var)).collect();
        for (i, d) in draws.iter_mut().enumerate() {
            d.push(1 + sample.iter().filter(|x| **x > sample[i]).count());
        }
    }
    let lows: Vec<f64> = ranked.iter().map(|(e, _)| e.lo).collect();
    let mut precons: Vec<V2Estimate> = ranked
        .into_iter()
        .zip(draws)
        .map(|((mut e, _), mut d)| {
            d.sort_unstable();
            // Ranked by the low end of the 90% interval, so a few lucky games can't top the list.
            e.rank = Some(1 + lows.iter().filter(|l| **l > e.lo + 1e-9).count());
            e.rank_lo = Some(d[d.len() / 20]);
            e.rank_hi = Some(d[d.len() - 1 - d.len() / 20]);
            e
        })
        .collect();
    precons.sort_by(|a, b| a.rank.cmp(&b.rank).then(a.precon.cmp(&b.precon)));
    estimated.sort_by(|a, b| b.lo.total_cmp(&a.lo).then(a.precon.cmp(&b.precon)));
    let (ranked, estimates) = (precons.len(), estimated.len());
    precons.append(&mut estimated);
    Ok(RatingV2 {
        method: V2_METHOD,
        as_of,
        simulation,
        mapping,
        gate_passed,
        calibration,
        commander: commander.map(|c| c.test),
        split,
        ranked,
        estimated: estimates,
        field,
        precons,
        note: V2_NOTE,
    })
}

/// Let `owner`'s datasets from `source_name` feed the shared precon pages.
pub async fn enable(pool: &SqlitePool, owner: &str, source_name: &str) -> AppResult<()> {
    let name = source_name.trim();
    if name.is_empty() || name.len() > 240 {
        return Err(AppError::bad("source name must be 1–240 bytes"));
    }
    sqlx::query("INSERT INTO precon_evidence_sources(owner_id, source_name, enabled_at) VALUES (?,?,?) ON CONFLICT DO NOTHING")
        .bind(owner)
        .bind(name)
        .bind(now())
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn disable(pool: &SqlitePool, owner: &str, source_name: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM precon_evidence_sources WHERE owner_id = ? AND source_name = ?")
        .bind(owner)
        .bind(source_name.trim())
        .execute(pool)
        .await?;
    Ok(())
}

/// Record an operator's correction: `manual` links a precon to an entity, `exclude` forbids the pair.
/// `source` limits it to one source name; `None` applies it to every source.
pub async fn set_link(
    pool: &SqlitePool,
    source: Option<&str>,
    precon: &str,
    entity: &str,
    rule: Option<&str>,
    note: Option<&str>,
) -> AppResult<()> {
    let source = source.map(str::trim).unwrap_or_default();
    if source.len() > 240 {
        return Err(AppError::bad("source name must be at most 240 bytes"));
    }
    let known: Option<String> = sqlx::query_scalar("SELECT id FROM precons WHERE id = ?")
        .bind(precon)
        .fetch_optional(pool)
        .await?;
    if known.is_none() {
        return Err(AppError::NotFound("precon"));
    }
    if entity.is_empty() || entity.len() > 160 {
        return Err(AppError::bad("entity must be 1–160 bytes"));
    }
    match rule {
        None => {
            sqlx::query("DELETE FROM precon_evidence_links WHERE source_name = ? AND precon_id = ? AND entity = ?")
                .bind(source)
                .bind(precon)
                .bind(entity)
                .execute(pool)
                .await?;
        }
        Some(rule @ ("manual" | "exclude")) => {
            sqlx::query(
                "INSERT INTO precon_evidence_links(source_name, precon_id, entity, rule, note, created_at) VALUES (?,?,?,?,?,?)
                 ON CONFLICT(source_name, precon_id, entity) DO UPDATE SET rule = excluded.rule, note = excluded.note, created_at = excluded.created_at",
            )
            .bind(source)
            .bind(precon)
            .bind(entity)
            .bind(rule)
            .bind(note)
            .bind(now())
            .execute(pool)
            .await?;
        }
        Some(_) => return Err(AppError::bad("rule must be manual or exclude")),
    }
    Ok(())
}

async fn rating_v2_route(State(st): State<AppState>, _u: CurrentUser) -> AppResult<Json<RatingV2>> {
    Ok(Json((*cached_rating_v2(&st.pool).await?).clone()))
}

async fn report_route(State(st): State<AppState>, _a: AdminUser) -> AppResult<Json<Report>> {
    Ok(Json(load(&st.pool, Utc::now()).await?.report))
}

async fn enable_route(State(st): State<AppState>, AdminUser(user): AdminUser, Path(source): Path<String>) -> AppResult<Json<Report>> {
    enable(&st.pool, &user.id, &source).await?;
    crate::derived::nudge();
    Ok(Json(load(&st.pool, Utc::now()).await?.report))
}

async fn disable_route(State(st): State<AppState>, AdminUser(user): AdminUser, Path(source): Path<String>) -> AppResult<Json<Report>> {
    disable(&st.pool, &user.id, &source).await?;
    crate::derived::nudge();
    Ok(Json(load(&st.pool, Utc::now()).await?.report))
}

/// `yama-server precon-evidence report | use SOURCE --owner EMAIL | stop SOURCE --owner EMAIL |
/// simulate EXPERIMENT... --owner EMAIL [--engine forge|phase] [--build PREFIX] | simulate --none |
/// link PRECON ENTITY [--source NAME] [--note TEXT] | exclude PRECON ENTITY [--source NAME] [--note TEXT] | unlink PRECON ENTITY [--source NAME]`
pub async fn cli(pool: &SqlitePool, args: &[String]) -> anyhow::Result<()> {
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let positional: Vec<&String> = {
        let mut out = Vec::new();
        let mut skip = false;
        for a in args.iter().skip(1) {
            if skip {
                skip = false;
            } else if a.starts_with("--") {
                skip = true;
            } else {
                out.push(a);
            }
        }
        out
    };
    let err = |e: AppError| anyhow::anyhow!("{e}");
    const USAGE: &str = "usage: yama-server precon-evidence report | calibrate [--split YYYY-MM-DD] [--owner EMAIL] | use SOURCE --owner EMAIL | stop SOURCE --owner EMAIL | simulate EXPERIMENT... --owner EMAIL [--engine forge|phase] [--build PREFIX] | simulate --none | link PRECON ENTITY [--source NAME] [--note TEXT] | exclude PRECON ENTITY [--source NAME] [--note TEXT] | unlink PRECON ENTITY [--source NAME]";
    match (args.first().map(String::as_str), positional.as_slice()) {
        (Some("report"), []) => {}
        (Some("calibrate"), []) => {
            let owner = match flag("--owner") {
                Some(email) => Some(crate::decks::cli::owner_id(pool, &email).await?),
                None => None,
            };
            let as_of = Utc::now();
            let split = match flag("--split") {
                Some(d) => d.parse::<NaiveDate>()?.and_hms_opt(23, 59, 59).unwrap().and_utc(),
                None => default_split(as_of),
            };
            let report = calibrate(pool, owner.as_deref(), split, as_of).await.map_err(err)?;
            println!("{}", serde_json::to_string_pretty(&report)?);
            return Ok(());
        }
        (Some(cmd @ ("use" | "stop")), [source]) => {
            let email = flag("--owner").ok_or_else(|| anyhow::anyhow!("--owner EMAIL is required"))?;
            let owner = crate::decks::cli::owner_id(pool, &email).await?;
            if cmd == "use" {
                enable(pool, &owner, source).await
            } else {
                disable(pool, &owner, source).await
            }
            .map_err(err)?;
        }
        (Some("simulate"), experiments) if !experiments.is_empty() => {
            let email = flag("--owner").ok_or_else(|| anyhow::anyhow!("--owner EMAIL is required"))?;
            let owner = crate::decks::cli::owner_id(pool, &email).await?;
            let engine = flag("--engine").unwrap_or_else(|| "forge".into());
            let experiments: Vec<String> = experiments.iter().map(|e| e.to_string()).collect();
            choose_simulation(pool, &owner, &experiments, &engine, flag("--build").as_deref()).await.map_err(err)?;
            let chosen = chosen_simulation(pool).await.map_err(err)?;
            println!("{}", serde_json::to_string_pretty(&chosen)?);
            return Ok(());
        }
        (Some("simulate"), []) if args.iter().any(|a| a == "--none") => {
            clear_simulation(pool).await.map_err(err)?;
            println!("No simulation: rating v2 ranks with real games alone on the public pages.");
            return Ok(());
        }
        (Some(cmd @ ("link" | "exclude" | "unlink")), [precon, entity]) => {
            let rule = match cmd {
                "link" => Some("manual"),
                "exclude" => Some("exclude"),
                _ => None,
            };
            set_link(pool, flag("--source").as_deref(), precon, entity, rule, flag("--note").as_deref())
                .await
                .map_err(err)?;
        }
        _ => anyhow::bail!(USAGE),
    }
    let report = load(pool, Utc::now()).await.map_err(err)?.report;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}
