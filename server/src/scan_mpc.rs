//! The scanner's MPC proxy vectors (docs/plans/proxy-scanning.md, "MPC proxies"; docs/scanner.md).
//! A proxy printed from an MPC Autofill image often has art no printing has, a made-up collector
//! line or none: the art match can't name it from the bundle's gallery. The images a person put in
//! their own print projects, and MPC Autofill's card backs, are embedded here so the scanner knows
//! them by their art.
//!
//! - **Which images:** tier 1, every MPC Autofill image an account's own print projects name (each
//!   card's face and back face, and the project's card back); tier 2, every card back in MPC
//!   Autofill's catalog (mpc.rs `cardbacks`, 487 on 8 Dec 2026).
//! - **How:** MPC Autofill's small thumbnail (`img.mpcautofill.com/<drive id>-small-google_drive`),
//!   decoded in memory; its bleed taken off by its shape (packages/core `detectBleedPx`); the art box
//!   of its frame cut out (a modern frame's, or the full width for an image tagged Extended-Art) and
//!   resized to 128 × 128 with OpenCV's `INTER_AREA` rule; then the same embedding half of the bundle's
//!   `embed.onnx` the art supplement uses (scan_art.rs `Embedder`), so a row scores like a gallery row
//!   against the phone's query of that frame. The bytes are dropped once embedded: **no image is ever
//!   kept**, only the 128 numbers (float16), the Drive id and MPC Autofill's words for it.
//! - **Kept** in `mpc_embeddings` by Drive id, `model_version` (the bundle and its embed graph) and
//!   frame: a new bundle gets its own rows, so a later model swaps in cleanly, and the same image cut
//!   in two frames (one account's extended-art tag, another's none, or the catalog's) keeps a vector
//!   of each. A row the catalog doesn't list is only made while a print project names its image in
//!   its frame (`enqueue_project`, `enqueue_owner`, one statement each that reads the projects), and
//!   goes once none does (`prune_unreferenced`, and the worker checks again before each image).
//! - **Private:** tier 1 is served only to the account whose own projects name the image
//!   (`GET /api/scan/mpc-supplement`, the owner bound in the query, never on a public route). The
//!   vectors themselves are of public images, shared between accounts that use the same one; what an
//!   account printed is only ever read from its own projects. Tier 2 is the public catalog
//!   (`GET /api/scan/mpc-backs`, named with its hash in `GET /api/scan/bundle`): only rows the
//!   catalog sync marked `in_catalog`, never a card back that only some account's project names.
//! - **MPC Autofill:** its image host only, no redirects followed, the body read in chunks up to
//!   `MAX_BYTES` whatever `Content-Length` says, and decoded under `image::Limits`; one image request at a time, each 150 ms after the last ended, with Yama's
//!   User-Agent; a 429, a 5xx or a network failure backs off and stops the run after four in a row,
//!   charging nothing. A missing (404, 410), refused or undecodable image counts against it and is
//!   tried again only after a wait that doubles with each failure (an hour, two, four ...), up to
//!   five tries, so a deleted Drive file isn't asked for again and again.
//! - **When:** the background job (with `YAMA_AUTO_IMPORT`) refreshes the card backs daily, embeds
//!   what's waiting at start, every six hours, and soon after a print project naming a new image is
//!   saved or a scanner asks for an account's images not made yet (`nudge`). `yama-server
//!   scan-mpc-backs` runs the card backs by hand. Off with `YAMA_SCAN_MPC=0`.

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::mpc::Image;
use crate::routes::AppState;
use crate::scan::{BUNDLE_VERSION, bundle_dir, is_ready};
use crate::scan_art::{Embed, Fetch, Fetched, INPUT, classify, resize_area};
use crate::util::now;
use anyhow::{Context, bail};
use axum::extract::{DefaultBodyLimit, Path as ExtractPath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, put};
use axum::{Json, Router};
use base64::Engine;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::Notify;

/// Numbers per vector.
pub const DIM: usize = 128;
/// Pointer file inside `data/scan-bundle/<BUNDLE_VERSION>/` naming the active global MPC Fill gallery.
pub const GLOBAL_GALLERY_CURRENT: &str = "mpc-gallery.current";
/// Maximum browser-computed custom proxy card embeddings one account may keep per model version.
pub const MAX_CUSTOM_EMBEDDINGS: i64 = 1000;
const MAX_CUSTOM_BATCH: usize = 200;
const MAX_CUSTOM_BODY: usize = 512 * 1024;
/// MPC Autofill's image service: the only host this fetches from.
pub const IMAGE_HOST: &str = "img.mpcautofill.com";
/// Gap between image requests.
const PAUSE: Duration = Duration::from_millis(150);
/// After MPC Autofill is unavailable: wait this long, doubling each time in a row (scan_art.rs `backoff`).
const BACKOFF: Duration = Duration::from_secs(2);
/// A failed image is tried at most this many times.
pub const MAX_TRIES: i64 = 5;
/// The wait after the first failure, doubling with each one after, up to `RETRY_CAP_HOURS`.
const RETRY_HOURS: i64 = 1;
const RETRY_CAP_HOURS: i64 = 7 * 24;
/// At most this many images per run; the next run goes on.
const PER_RUN: usize = 600;
/// At most this many images of one account's projects are offered (a project holds 1,000 lines).
pub const MAX_PERSONAL: usize = 3000;
/// The advisory lock that keeps runs one at a time across processes, in `data/scan-bundle/`.
const LOCK: &str = "scan-mpc.lock";
/// How often the card back catalog is asked for again.
const BACKS_EVERY: Duration = Duration::from_secs(24 * 3600);
/// Largest image accepted (MPC Autofill's small thumbnails are well under 1 MB).
const MAX_BYTES: usize = 8_000_000;
/// A card's size in mm, for its bleed.
const CARD_W: f64 = 63.0;
const CARD_H: f64 = 88.0;
/// The art box of a modern frame as shares of the card (left, top, right, bottom), matching
/// `CardWarp.java` `CUT_BOXES["modern"]`.
pub const MODERN_ART: [f64; 4] = [0.080, 0.1143, 0.920, 0.5514];
/// Retro / pre-8th-edition frame art box (`CardWarp.java` `CUT_BOXES["old"]`).
pub const OLD_ART: [f64; 4] = [0.120, 0.100, 0.880, 0.5371];
/// An extended-art / borderless card's art runs the card's full width (`CardWarp.java` `CUT_BOXES["extended"]`).
pub const EXTENDED_ART: [f64; 4] = [0.0, 0.120, 1.0, 0.560];

/// The embedding model rows are kept under: the pinned bundle's own embed graph.
pub fn model_version() -> String {
    format!("{BUNDLE_VERSION}/embed")
}

/// MPC Autofill's small image of a Drive id.
pub fn image_url(drive_id: &str) -> String {
    format!("https://{IMAGE_HOST}/{drive_id}-small-google_drive")
}

/// A Google Drive id as print projects accept one (print.rs).
pub fn is_drive_id(s: &str) -> bool {
    crate::print::is_drive_id(s)
}

/// The frame a project image is scored in, in SQL, reading both its JSON `tags` array and its
/// `label` (MPC file/slot name): extended/borderless/full-art -> `extended`; retro/old frame -> `old`;
/// otherwise `modern`.
fn frame_sql(tags: &str, label: &str) -> String {
    let tag_has = |needle: &str| {
        format!(
            "EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid({tags}) AND json_type({tags}) = 'array' THEN {tags} ELSE '[]' END) ft
                     WHERE ft.type = 'text' AND instr(lower(ft.value), '{needle}') > 0)"
        )
    };
    let lbl = format!("lower(IFNULL({label}, ''))");
    let ext = format!(
        "({} OR {} OR {} OR {} OR instr({lbl}, 'extended') > 0 OR instr({lbl}, 'borderless') > 0 OR instr({lbl}, 'full art') > 0 OR instr({lbl}, 'full-art') > 0)",
        tag_has("extended"),
        tag_has("borderless"),
        tag_has("full art"),
        tag_has("full-art"),
    );
    let old = format!(
        "({} OR {} OR {} OR instr({lbl}, 'retro frame') > 0 OR instr({lbl}, 'retro border') > 0 OR instr({lbl}, '(retro') > 0 OR instr({lbl}, ' retro)') > 0 OR instr({lbl}, 'old border') > 0 OR instr({lbl}, 'old frame') > 0)",
        tag_has("retro"),
        tag_has("old border"),
        tag_has("old frame"),
    );
    format!("CASE WHEN {ext} THEN 'extended' WHEN {old} THEN 'old' ELSE 'modern' END")
}

/// Every MPC image print projects name, a row per use, with the frame it's cut in:
/// `(owner_id, project_id, drive_id, kind, frame, name, oracle_id, source, tags, back_face, at, k)`,
/// only of projects matching `filter` (a constant condition on `p`, never a value). The one place
/// project images are read in SQL, so queueing, serving and pruning agree on (drive id, frame).
fn project_images(filter: &str) -> String {
    let uses = format!(
        "SELECT p.owner_id AS owner_id, p.id AS project_id, json_extract(c.value, '$.front.id') AS drive_id, 'card' AS kind,
                json_extract(c.value, '$.front.tags') AS tags,
                json_extract(c.value, '$.front.name') AS label,
                json_extract(c.value, '$.name') AS name, json_extract(c.value, '$.oracleId') AS oracle_id,
                json_extract(c.value, '$.front.source') AS source, 0 AS back_face, p.updated_at AS at, c.key AS k
           FROM print_projects p, json_each(p.doc, '$.cards') c
          WHERE ({filter}) AND json_extract(c.value, '$.front.src') = 'mpc'
         UNION ALL
         SELECT p.owner_id, p.id, json_extract(c.value, '$.back.id'), CASE WHEN json_extract(c.value, '$.backName') IS NULL THEN 'back' ELSE 'card' END,
                json_extract(c.value, '$.back.tags'),
                json_extract(c.value, '$.back.name'),
                COALESCE(json_extract(c.value, '$.backName'), json_extract(c.value, '$.back.name')), json_extract(c.value, '$.oracleId'),
                json_extract(c.value, '$.back.source'), CASE WHEN json_extract(c.value, '$.backName') IS NULL THEN 0 ELSE 1 END, p.updated_at, c.key
           FROM print_projects p, json_each(p.doc, '$.cards') c
          WHERE ({filter}) AND json_extract(c.value, '$.back.src') = 'mpc'
         UNION ALL
         SELECT p.owner_id, p.id, json_extract(p.doc, '$.back.id'), 'back', json_extract(p.doc, '$.back.tags'),
                json_extract(p.doc, '$.back.name'), json_extract(p.doc, '$.back.name'), NULL,
                json_extract(p.doc, '$.back.source'), 0, p.updated_at, -1
           FROM print_projects p
          WHERE ({filter}) AND json_extract(p.doc, '$.back.src') = 'mpc'"
    );
    format!(
        "SELECT owner_id, project_id, drive_id, kind, {frame} AS frame, name, oracle_id, source, tags, back_face, at, k FROM ({uses}) WHERE drive_id IS NOT NULL",
        frame = frame_sql("tags", "label")
    )
}

/// The bleed an image carries around its card, in its own pixels, from its shape alone (packages/core
/// `detectBleedPx`): MPC Autofill's scans carry about 3 mm a side. Under 1% of the width is none.
pub fn bleed_px(w: f64, h: f64) -> f64 {
    let b = (CARD_H * w - CARD_W * h) / (2.0 * (CARD_H - CARD_W));
    if b > w * 0.01 && 2.0 * b < w.min(h) / 2.0 { b } else { 0.0 }
}

/// The largest image side decoded, and the most the decoder may allocate.
pub const MAX_SIDE: u32 = 6000;
const MAX_ALLOC: u64 = 160 * 1024 * 1024;

/// Decodes an MPC image under limits checked from its header, before any pixels are allocated.
pub fn decode_limited(image: &[u8]) -> anyhow::Result<image::DynamicImage> {
    let mut reader = image::ImageReader::new(std::io::Cursor::new(image)).with_guessed_format().context("reading the MPC image")?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_ALLOC);
    reader.limits(limits);
    reader.decode().context("decoding the MPC image")
}

/// An MPC image (JPEG, PNG or WebP) as the embedder's 128 × 128 RGB input: its bleed off, the art box
/// of `frame` cut out and resized as the gallery's art crops are.
pub fn art_input(image: &[u8], frame: &str) -> anyhow::Result<Vec<u8>> {
    let img = decode_limited(image)?.to_rgb8();
    let (w, h) = (img.width() as usize, img.height() as usize);
    anyhow::ensure!((32..=6000).contains(&w) && (32..=6000).contains(&h), "the MPC image is {w} × {h}");
    let b = bleed_px(w as f64, h as f64);
    let (cw, ch) = (w as f64 - 2.0 * b, h as f64 - 2.0 * b);
    let bx = match frame {
        "extended" => EXTENDED_ART,
        "old" => OLD_ART,
        _ => MODERN_ART,
    };
    let px = |share: f64, len: f64, max: usize| ((b + share * len).round().max(0.0) as usize).min(max);
    let (x0, x1) = (px(bx[0], cw, w), px(bx[2], cw, w));
    let (y0, y1) = (px(bx[1], ch, h), px(bx[3], ch, h));
    anyhow::ensure!(x1 >= x0 + 8 && y1 >= y0 + 8, "the MPC image's art box is too small");
    let raw = img.as_raw();
    let mut crop = Vec::with_capacity((x1 - x0) * (y1 - y0) * 3);
    for y in y0..y1 {
        crop.extend_from_slice(&raw[(y * w + x0) * 3..(y * w + x1) * 3]);
    }
    Ok(resize_area(&crop, x1 - x0, y1 - y0, INPUT, INPUT))
}

/// The client for MPC Autofill's images: Yama's User-Agent, and no redirect followed, so a
/// response can only ever come from the host `mpc_fetch` checked.
pub fn mpc_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(concat!("Yama/", env!("CARGO_PKG_VERSION"), " (private Magic app)"))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("http client")
}

/// A response's body, read chunk by chunk and refused past `max` bytes, whatever `Content-Length`
/// says or whether it says anything. Err(None) is too large; Err(Some) is the network failing.
pub async fn read_capped(mut res: reqwest::Response, max: usize) -> Result<Vec<u8>, Option<reqwest::Error>> {
    if res.content_length().is_some_and(|n| n > max as u64) {
        return Err(None);
    }
    let mut out = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(Some)? {
        if out.len() + chunk.len() > max {
            return Err(None);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// One image request: same outcomes as scan_art.rs `scryfall_fetch`, the body capped at `max`.
pub async fn fetch_capped(http: &reqwest::Client, url: &str, max: usize) -> anyhow::Result<Fetched> {
    let unavailable = |e: reqwest::Error| Fetched::Unavailable { retry_after: None, why: format!("{e}") };
    let res = match http.get(url).send().await {
        Ok(res) => res,
        Err(e) => return Ok(unavailable(e)),
    };
    let retry_after = res.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()).map(String::from);
    if let Some(outcome) = classify(res.status().as_u16(), retry_after.as_deref()) {
        return outcome;
    }
    match read_capped(res, max).await {
        Ok(bytes) => Ok(Fetched::Image(bytes)),
        Err(None) => bail!("{url} is too large"),
        Err(Some(e)) => Ok(unavailable(e)),
    }
}

/// Fetches from MPC Autofill's image service only, with `mpc_client`'s no-redirect rule.
pub fn mpc_fetch(http: reqwest::Client) -> Fetch {
    Arc::new(move |url: String| {
        let http = http.clone();
        Box::pin(async move {
            let parsed = url::Url::parse(&url)?;
            if parsed.scheme() != "https" || parsed.host_str() != Some(IMAGE_HOST) {
                bail!("not an MPC Autofill image: {url}");
            }
            fetch_capped(&http, &url, MAX_BYTES).await
        })
    })
}

/// One request at a time to MPC Autofill's image service, each `pause` after the last ended.
async fn paced<T>(pause: Duration, request: impl std::future::Future<Output = T>) -> T {
    static LAST: OnceLock<tokio::sync::Mutex<Option<tokio::time::Instant>>> = OnceLock::new();
    let mut last = LAST.get_or_init(|| tokio::sync::Mutex::new(None)).lock().await;
    if let Some(at) = *last {
        tokio::time::sleep_until(at + pause).await;
    }
    let out = request.await;
    *last = Some(tokio::time::Instant::now());
    out
}

/// How long after its `tries`-th failure an image is tried again.
pub fn retry_wait(tries: i64) -> chrono::Duration {
    let hours = RETRY_HOURS.saturating_mul(1i64 << (tries - 1).clamp(0, 16)).min(RETRY_CAP_HOURS);
    chrono::Duration::hours(hours)
}

/// Whether a failed image is due again at `at`.
fn due_at(tries: i64, failed_at: Option<&str>, at: chrono::DateTime<chrono::Utc>) -> bool {
    if tries >= MAX_TRIES {
        return false;
    }
    let Some(failed) = failed_at.and_then(|f| chrono::DateTime::parse_from_rfc3339(f).ok()) else { return true };
    at >= failed.with_timezone(&chrono::Utc) + retry_wait(tries)
}

// ── what is kept ────────────────────────────────────────────────────────────

/// Writes change what's served: the card backs' answer is made again after one.
static GENERATION: AtomicU64 = AtomicU64::new(0);

fn changed() {
    GENERATION.fetch_add(1, Ordering::Relaxed);
}

/// An image to keep a vector of.
#[derive(Clone, Debug, PartialEq)]
pub struct Use {
    pub drive_id: String,
    /// "card" (a face) or "back" (a card back).
    pub kind: &'static str,
    /// The card's name (a face's own, for a back face), or the image's name for a card back.
    pub name: String,
    pub oracle_id: Option<String>,
    /// The back face of a double-faced card.
    pub back_face: bool,
    pub source: String,
    pub tags: Vec<String>,
    /// The frame it's cut in (`frame_sql` of its tags).
    pub frame: &'static str,
}

fn tags_of(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|t| t.as_str().map(|s| s.chars().take(40).collect::<String>())).take(12).collect()
}

fn text_of(v: &Value, max: usize) -> String {
    v.as_str().unwrap_or("").chars().filter(|c| !c.is_control()).take(max).collect::<String>().trim().to_string()
}

/// Rows for the images of the projects matching `filter` (bound to `?1` and `?2`) not kept yet,
/// waiting to be embedded; returns how many were new. One statement that reads the projects as it
/// writes, so a row is only ever made for an image a project names *now* in that frame: an account
/// deleted, or a project changed, a moment before makes nothing. A row already kept is left as it
/// is: a project never rewrites the catalog's words or marks a row `in_catalog`. A project's own
/// words for an image (its name, source and tags) are never kept on the shared, ownerless row: they
/// stay in the project, and `supplement` reads them from the asking account's own projects. Only
/// the frame (from the tags) is kept, since the vector depends on it.
async fn enqueue_where(pool: &SqlitePool, filter: &str, a: &str, b: Option<&str>) -> anyhow::Result<u64> {
    let sql = format!(
        "INSERT OR IGNORE INTO mpc_embeddings (drive_id, model_version, kind, frame, created_at)
         SELECT drive_id, ?3, MAX(kind), frame, ?4 FROM ({images}) GROUP BY drive_id, frame",
        images = project_images(filter)
    );
    Ok(sqlx::query(sqlx::AssertSqlSafe(sql)).bind(a).bind(b).bind(model_version()).bind(now()).execute(pool).await?.rows_affected())
}

/// One saved print project's MPC images, queued to be embedded (print.rs `put_route`, after its
/// save). Read from the stored project, never from what was sent. Returns how many were new.
pub async fn enqueue_project(pool: &SqlitePool, owner: &str, project: &str) -> anyhow::Result<u64> {
    enqueue_where(pool, "p.owner_id = ?1 AND p.id = ?2", owner, Some(project)).await
}

/// All of `owner`'s print projects' MPC images, queued to be embedded (`supplement`).
pub async fn enqueue_owner(pool: &SqlitePool, owner: &str) -> anyhow::Result<u64> {
    enqueue_where(pool, "p.owner_id = ?1 AND ?2 IS NULL", owner, None).await
}

/// MPC Autofill's card backs, kept as rows to embed (or already embedded) in the catalog's frame
/// (modern): their words updated. A row a project queued in that frame becomes the catalog's (its
/// vector kept, made in the same frame); a project's row of the image in another frame stays its own
/// row, untouched. A catalog row of the image in any other frame (from an older catalog) stops being
/// the catalog's, and goes if no project names it.
pub async fn upsert_backs(pool: &SqlitePool, backs: &[Image]) -> anyhow::Result<usize> {
    let (mv, at) = (model_version(), now());
    let mut tx = pool.begin().await?;
    let mut n = 0;
    for b in backs.iter().filter(|b| is_drive_id(&b.id)) {
        sqlx::query(
            "INSERT INTO mpc_embeddings (drive_id, model_version, kind, card_name, source, tags, frame, in_catalog, created_at) VALUES (?1, ?2, 'back', ?3, ?4, ?5, ?6, 1, ?7)
             ON CONFLICT (drive_id, model_version, frame) DO UPDATE SET kind = 'back', in_catalog = 1, card_name = excluded.card_name, source = excluded.source, tags = excluded.tags",
        )
        .bind(&b.id)
        .bind(&mv)
        .bind(b.name.chars().take(300).collect::<String>())
        .bind(b.source.chars().take(200).collect::<String>())
        .bind(serde_json::to_string(&b.tags.iter().take(12).collect::<Vec<_>>())?)
        .bind(CATALOG_FRAME)
        .bind(&at)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE mpc_embeddings SET in_catalog = 0 WHERE drive_id = ? AND model_version = ? AND frame <> ? AND in_catalog = 1")
            .bind(&b.id)
            .bind(&mv)
            .bind(CATALOG_FRAME)
            .execute(&mut *tx)
            .await?;
        n += 1;
    }
    prune_unreferenced(&mut *tx).await?;
    tx.commit().await?;
    changed();
    Ok(n)
}

/// The frame catalog card backs are cut in.
pub const CATALOG_FRAME: &str = "modern";

/// Ask MPC Autofill for its card backs and keep them as rows.
pub async fn refresh_backs(pool: &SqlitePool, http: &reqwest::Client, base: &str) -> anyhow::Result<usize> {
    let backs = crate::mpc::cardbacks(http, base).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    upsert_backs(pool, &backs).await
}

// ── embedding ───────────────────────────────────────────────────────────────

/// Options for one run.
#[derive(Clone, Default)]
pub struct Options {
    /// Only this kind ("card" or "back"); both when None (faces first).
    pub kind: Option<&'static str>,
    /// At most this many images (default `PER_RUN`).
    pub limit: Option<usize>,
    /// Gap between image requests and the first backoff; tests shorten them.
    pub pause: Option<Duration>,
    pub backoff: Option<Duration>,
    /// The clock for failure backoff (tests).
    pub now: Option<chrono::DateTime<chrono::Utc>>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub embedded: usize,
    pub failed: usize,
    /// Another run held the lock, so this one did nothing.
    pub busy: bool,
    /// MPC Autofill was unavailable and the run stopped early (why); the next run resumes.
    pub stopped: Option<String>,
    /// More were due than this run took.
    pub more: bool,
}

#[derive(sqlx::FromRow)]
struct Waiting {
    drive_id: String,
    frame: String,
    tries: i64,
    failed_at: Option<String>,
}

/// Images to embed now: not embedded, not given up on, not failed too recently. Faces first.
async fn due(pool: &SqlitePool, opts: &Options) -> anyhow::Result<(Vec<Waiting>, bool)> {
    let rows: Vec<Waiting> = sqlx::query_as(
        "SELECT drive_id, frame, tries, failed_at FROM mpc_embeddings
          WHERE model_version = ?1 AND vec IS NULL AND tries < ?2 AND (?3 IS NULL OR kind = ?3)
          ORDER BY kind = 'back', created_at, drive_id",
    )
    .bind(model_version())
    .bind(MAX_TRIES)
    .bind(opts.kind)
    .fetch_all(pool)
    .await?;
    let at = opts.now.unwrap_or_else(chrono::Utc::now);
    let limit = opts.limit.unwrap_or(PER_RUN);
    let mut due: Vec<Waiting> = rows.into_iter().filter(|w| due_at(w.tries, w.failed_at.as_deref(), at)).collect();
    let more = due.len() > limit;
    due.truncate(limit);
    Ok((due, more))
}

enum Problem {
    Unavailable { retry_after: Option<Duration>, why: String },
    Content(anyhow::Error),
}

async fn embed_one(w: &Waiting, fetch: &Fetch, embedder: &Arc<dyn Embed>, pause: Duration) -> Result<Vec<f32>, Problem> {
    let bytes = match paced(pause, fetch(image_url(&w.drive_id))).await {
        Ok(Fetched::Image(b)) => b,
        Ok(Fetched::Missing) => return Err(Problem::Content(anyhow::anyhow!("MPC Autofill has no such image"))),
        Ok(Fetched::Unavailable { retry_after, why }) => return Err(Problem::Unavailable { retry_after, why }),
        Err(e) => return Err(Problem::Content(e)),
    };
    let (embedder, frame) = (embedder.clone(), w.frame.clone());
    tokio::task::spawn_blocking(move || {
        let rgb = art_input(&bytes, &frame)?;
        // The bytes go here, with the decoded image: nothing of the picture is kept.
        drop(bytes);
        let v = embedder.embed(&rgb)?;
        anyhow::ensure!(v.len() == DIM && v.iter().all(|x| x.is_finite()), "the embedding isn't {DIM} numbers");
        Ok(v)
    })
    .await
    .map_err(|e| Problem::Content(e.into()))?
    .map_err(Problem::Content)
}

/// The bundle's embedding graph, loaded once.
fn bundle_embedder(data_dir: &Path) -> anyhow::Result<Arc<dyn Embed>> {
    static LOADED: OnceLock<Mutex<Option<Arc<dyn Embed>>>> = OnceLock::new();
    let slot = LOADED.get_or_init(Mutex::default);
    if let Some(e) = slot.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return Ok(e);
    }
    let dir = bundle_dir(data_dir);
    anyhow::ensure!(is_ready(&dir), "the scanner bundle {BUNDLE_VERSION} isn't downloaded yet");
    let e: Arc<dyn Embed> = Arc::new(crate::scan_art::Embedder::load(&dir.join("embed.onnx"))?);
    *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(e.clone());
    Ok(e)
}

/// One run: embed what's due. One at a time in this process and across processes.
pub async fn run(pool: &SqlitePool, data_dir: &Path, fetch: Fetch, embedder: Option<Arc<dyn Embed>>, opts: &Options) -> anyhow::Result<Report> {
    static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let Ok(_turn) = RUNNING.try_lock() else { return Ok(Report { busy: true, ..Report::default() }) };
    let lock = {
        let data_dir = data_dir.to_path_buf();
        tokio::task::spawn_blocking(move || crate::scan_art::lock_named(&data_dir, LOCK)).await??
    };
    let Some(_lock) = lock else { return Ok(Report { busy: true, ..Report::default() }) };
    let (todo, more) = due(pool, opts).await?;
    let mut report = Report { more, ..Report::default() };
    if todo.is_empty() {
        return Ok(report);
    }
    let embedder = match embedder {
        Some(e) => e,
        None => {
            let dir = data_dir.to_path_buf();
            tokio::task::spawn_blocking(move || bundle_embedder(&dir)).await??
        }
    };
    let (pause, base, mv) = (opts.pause.unwrap_or(PAUSE), opts.backoff.unwrap_or(BACKOFF), model_version());
    let mut streak = 0u32;
    'images: for w in &todo {
        // Still wanted? A row no project names any more (its account deleted, its project changed)
        // and the catalog doesn't list goes instead of being fetched; one embedded or gone meanwhile
        // is skipped.
        if !still_wanted(pool, &w.drive_id, &mv, &w.frame).await? {
            continue;
        }
        let outcome = loop {
            match embed_one(w, &fetch, &embedder, pause).await {
                Err(Problem::Unavailable { retry_after, why }) => {
                    streak += 1;
                    match crate::scan_art::backoff(streak, retry_after, base) {
                        Some(wait) => tokio::time::sleep(wait).await,
                        None => {
                            tracing::warn!(why, "MPC proxy vectors: MPC Autofill unavailable; stopping until the next run");
                            report.stopped = Some(why);
                            break 'images;
                        }
                    }
                }
                other => {
                    streak = 0;
                    break other;
                }
            }
        };
        match outcome {
            Ok(v) => {
                let blob: Vec<u8> = v.iter().flat_map(|x| half::f16::from_f32(*x).to_bits().to_le_bytes()).collect();
                // Only the row of the frame it was made in, and only while it's there: one pruned
                // meanwhile (its account deleted) isn't made again.
                sqlx::query("UPDATE mpc_embeddings SET vec = ?, embedded_at = ?, error = NULL, failed_at = NULL WHERE drive_id = ? AND model_version = ? AND frame = ?")
                    .bind(blob)
                    .bind(now())
                    .bind(&w.drive_id)
                    .bind(&mv)
                    .bind(&w.frame)
                    .execute(pool)
                    .await?;
                report.embedded += 1;
            }
            Err(Problem::Content(e)) => {
                tracing::debug!(drive_id = %w.drive_id, error = %format!("{e:#}"), "couldn't embed an MPC image");
                let at = opts.now.map_or_else(now, |t| t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
                // Only the row of the frame that failed: never another frame's row of the image (the
                // catalog's, made meanwhile), and never one already embedded.
                sqlx::query("UPDATE mpc_embeddings SET tries = tries + 1, error = ?, failed_at = ? WHERE drive_id = ? AND model_version = ? AND frame = ? AND vec IS NULL")
                    .bind(format!("{e:#}").chars().take(300).collect::<String>())
                    .bind(at)
                    .bind(&w.drive_id)
                    .bind(&mv)
                    .bind(&w.frame)
                    .execute(pool)
                    .await?;
                report.failed += 1;
            }
            Err(Problem::Unavailable { .. }) => unreachable!("handled above"),
        }
    }
    if report.embedded > 0 {
        changed();
    }
    if report.embedded + report.failed > 0 || report.stopped.is_some() {
        tracing::info!(embedded = report.embedded, failed = report.failed, stopped = ?report.stopped, "MPC proxy vectors updated");
    }
    Ok(report)
}

/// Whether a row is still to be embedded: there, without a vector, and in the catalog or named in
/// its frame by some print project. A row that isn't is dropped here.
async fn still_wanted(pool: &SqlitePool, drive_id: &str, mv: &str, frame: &str) -> anyhow::Result<bool> {
    let sql = format!(
        "DELETE FROM mpc_embeddings WHERE drive_id = ?1 AND model_version = ?2 AND frame = ?3 AND in_catalog = 0
            AND NOT EXISTS (SELECT 1 FROM ({images}) WHERE drive_id = ?1 AND frame = ?3)",
        // (Only projects whose text holds the id are read through.)
        images = project_images("instr(p.doc, ?1) > 0")
    );
    sqlx::query(sqlx::AssertSqlSafe(sql)).bind(drive_id).bind(mv).bind(frame).execute(pool).await?;
    let left: Option<i64> = sqlx::query_scalar("SELECT 1 FROM mpc_embeddings WHERE drive_id = ? AND model_version = ? AND frame = ? AND vec IS NULL")
        .bind(drive_id)
        .bind(mv)
        .bind(frame)
        .fetch_optional(pool)
        .await?;
    Ok(left.is_some())
}

// ── serving ─────────────────────────────────────────────────────────────────

/// An answer, made once per change.
#[derive(Clone)]
pub struct Served {
    /// The first 16 hex digits of its SHA-256: its ETag, and its name in the bundle info.
    pub hash: String,
    pub body: Arc<Vec<u8>>,
    pub rows: usize,
    /// Images named but not embedded yet (and not given up on).
    pub pending: usize,
}

fn served(body: Value, rows: usize, pending: usize) -> anyhow::Result<Served> {
    use sha2::Digest;
    let body = serde_json::to_vec(&body)?;
    let hash = hex::encode(sha2::Sha256::digest(&body))[..16].to_string();
    Ok(Served { hash, body: Arc::new(body), rows, pending })
}

fn vectors_b64(vecs: &[Vec<u8>]) -> String {
    base64::engine::general_purpose::STANDARD.encode(vecs.concat())
}

#[derive(sqlx::FromRow)]
struct BackRow {
    drive_id: String,
    card_name: String,
    source: String,
    frame: String,
    vec: Vec<u8>,
}

/// MPC Autofill's catalog card backs that are embedded (`in_catalog` only: never a back that only an
/// account's own project names): `{model, dim, columns, rows, frames, vectors}`
/// (vectors float16, base64, a row each). None when there are none yet.
pub async fn backs(pool: &SqlitePool) -> anyhow::Result<Option<Served>> {
    static CACHE: Mutex<Option<(u64, String, Option<Served>)>> = Mutex::new(None);
    let (generation, mv) = (GENERATION.load(Ordering::Relaxed), model_version());
    // (Not in tests: each has its own database, and they run side by side.)
    if let Some((g, m, s)) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        && !cfg!(test)
        && *g == generation
        && *m == mv
    {
        return Ok(s.clone());
    }
    let rows: Vec<BackRow> = sqlx::query_as(
        "SELECT drive_id, card_name, source, frame, vec FROM mpc_embeddings
          WHERE model_version = ? AND kind = 'back' AND in_catalog = 1 AND vec IS NOT NULL ORDER BY drive_id",
    )
    .bind(&mv)
    .fetch_all(pool)
    .await?;
    let rows: Vec<BackRow> = rows.into_iter().filter(|r| r.vec.len() == DIM * 2).collect();
    let out = if rows.is_empty() {
        None
    } else {
        Some(served(
            json!({
                "model": mv,
                "dim": DIM,
                "columns": ["drive_id", "name", "source"],
                "rows": rows.iter().map(|r| json!([r.drive_id, r.card_name, r.source])).collect::<Vec<_>>(),
                "frames": rows.iter().map(|r| r.frame.as_str()).collect::<Vec<_>>(),
                "vectors": vectors_b64(&rows.iter().map(|r| r.vec.clone()).collect::<Vec<_>>()),
            }),
            rows.len(),
            0,
        )?)
    };
    *CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some((generation, mv, out.clone()));
    Ok(out)
}

/// What `GET /api/scan/bundle` says of the card backs: their URL (named by hash, so the phone's
/// cache keeps one answer per change), size and rows. None while none is embedded.
pub async fn backs_info(pool: &SqlitePool) -> Option<(String, u64, usize)> {
    match backs(pool).await {
        Ok(Some(s)) => Some((format!("/api/scan/mpc-backs?v={}", s.hash), s.body.len() as u64, s.rows)),
        Ok(None) => None,
        Err(e) => {
            tracing::warn!(error = %format!("{e:#}"), "MPC card backs unavailable");
            None
        }
    }
}

#[derive(sqlx::FromRow)]
struct UseRow {
    drive_id: Option<String>,
    frame: String,
    name: Option<String>,
    oracle_id: Option<String>,
    source: Option<String>,
    tags: Option<String>,
    kind: String,
    back_face: i64,
}

/// The MPC Autofill images `owner`'s own print projects name, each once per frame (newest project
/// first), with the frame `project_images` gives it.
pub async fn owner_uses(pool: &SqlitePool, owner: &str) -> anyhow::Result<Vec<Use>> {
    let sql = format!("SELECT drive_id, frame, name, oracle_id, source, tags, kind, back_face FROM ({}) ORDER BY at DESC, k", project_images("p.owner_id = ?1"));
    let rows: Vec<UseRow> = sqlx::query_as(sqlx::AssertSqlSafe(sql)).bind(owner).fetch_all(pool).await?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in rows {
        let Some(id) = r.drive_id.filter(|id| is_drive_id(id)) else { continue };
        if !seen.insert((id.clone(), r.frame.clone())) {
            continue;
        }
        let tags = r.tags.and_then(|t| serde_json::from_str::<Value>(&t).ok()).map(|t| tags_of(&t)).unwrap_or_default();
        let kind = if r.kind == "back" { "back" } else { "card" };
        out.push(Use {
            drive_id: id,
            kind,
            name: text_of(&Value::from(r.name.unwrap_or_default()), 150),
            oracle_id: r.oracle_id,
            back_face: r.back_face != 0,
            source: text_of(&Value::from(r.source.unwrap_or_default()), 200),
            tags,
            frame: match r.frame.as_str() {
                "extended" => "extended",
                "old" => "old",
                _ => "modern",
            },
        });
        if out.len() >= MAX_PERSONAL {
            break;
        }
    }
    Ok(out)
}

/// The printing a proxy of this card is filed as when its art alone names it: an ordinary,
/// black-bordered English paper printing of the card ahead of memorabilia (`30a`, `olgc`), promos
/// (`pw26`), and reprint-list sets (`plst`, `mb2`), newest first (by its Oracle id, else its name).
/// (scryfall id, set, number)
async fn printing_for(pool: &SqlitePool, oracle: Option<&str>, name: &str) -> anyhow::Result<Option<(String, String, String)>> {
    let oracle = match oracle {
        Some(o) => Some(o.to_string()),
        None if name.is_empty() => None,
        None => sqlx::query_scalar(
            "SELECT oracle_id FROM cards WHERE name = ?1 COLLATE NOCASE
             UNION ALL SELECT oracle_id FROM card_names WHERE name = lower(?1) LIMIT 1",
        )
        .bind(name)
        .fetch_optional(pool)
        .await?,
    };
    let Some(oracle) = oracle else { return Ok(None) };
    Ok(sqlx::query_as(
        "SELECT scryfall_id, set_code, collector_number FROM printings
          WHERE oracle_id = ? AND lang = 'en' AND IFNULL(digital, 0) = 0
          ORDER BY
            CASE
              WHEN set_type IN ('expansion', 'core', 'commander', 'draft_innovation', 'masters', 'starter', 'box', 'duel_deck', 'from_the_vault', 'spellbook', 'arsenal')
                   AND set_code NOT IN ('plst', 'plist', 'mb1', 'mb2')
                   AND (promo_types IS NULL OR promo_types = '' OR promo_types = '[]') THEN 0
              WHEN (set_type IS NULL OR set_type = '')
                   AND set_code NOT IN ('plst', 'plist', 'mb1', 'mb2')
                   AND (promo_types IS NULL OR promo_types = '' OR promo_types = '[]') THEN 1
              WHEN IFNULL(set_type, '') NOT IN ('memorabilia', 'promo', 'token', 'minigame', 'funny') THEN 2
              WHEN set_type = 'promo' THEN 3
              ELSE 4
            END,
            CASE
              WHEN border_color = 'black' THEN 0
              WHEN border_color IS NULL OR border_color = '' THEN 1
              ELSE 2
            END,
            IFNULL(released_at, '') DESC,
            set_code,
            collector_number
          LIMIT 1",
    )
    .bind(oracle)
    .fetch_optional(pool)
    .await?)
}

#[derive(sqlx::FromRow)]
struct Kept {
    drive_id: String,
    frame: String,
    vec: Option<Vec<u8>>,
    tries: i64,
}

#[derive(sqlx::FromRow)]
struct CustomEmbeddingRow {
    card_key: String,
    frame: String,
    card_name: String,
    display_name: String,
    oracle_id: Option<String>,
    vec: Vec<u8>,
}

/// Canonical card name and preferred ordinary English paper printing for an oracle ID or name.
async fn canonical_and_printing(
    pool: &SqlitePool,
    oracle: Option<&str>,
    name: &str,
) -> anyhow::Result<Option<(String, String, String, String)>> {
    let resolved: Option<(String, String)> = match oracle {
        Some(o) => match sqlx::query_scalar::<_, String>("SELECT name FROM cards WHERE oracle_id = ?").bind(o).fetch_optional(pool).await? {
            Some(cname) => Some((o.to_string(), cname)),
            None => None,
        },
        None => None,
    };
    let resolved = match resolved {
        Some(r) => Some(r),
        None if name.trim().is_empty() => None,
        None => {
            sqlx::query_as(
                "SELECT oracle_id, name FROM cards WHERE name = ?1 COLLATE NOCASE
                 UNION ALL
                 SELECT c.oracle_id, c.name FROM card_names n JOIN cards c ON c.oracle_id = n.oracle_id WHERE n.name = lower(?1)
                 LIMIT 1",
            )
            .bind(name.trim())
            .fetch_optional(pool)
            .await?
        }
    };
    let Some((oid, cname)) = resolved else { return Ok(None) };
    let Some((id, set, number)) = printing_for(pool, Some(&oid), &cname).await? else { return Ok(None) };
    Ok(Some((cname, id, set, number)))
}

/// `owner`'s own MPC images and custom card vectors that are embedded, as `{model, dim, columns,
/// rows, frames, vectors, pending}`: each a card face with the printing it's filed as (`id`, a back
/// face's ending in `-1`, as the scanner names back faces), or a card back. Images not kept yet are queued.
pub async fn supplement(pool: &SqlitePool, owner: &str) -> anyhow::Result<Served> {
    // Queued from the stored projects themselves (one statement), never from the list read here: a
    // project changed, or the account deleted, meanwhile leaves no row behind.
    enqueue_owner(pool, owner).await?;
    let uses = owner_uses(pool, owner).await?;
    let ids: Vec<&str> = uses.iter().map(|u| u.drive_id.as_str()).collect();
    let kept: HashMap<(String, String), Kept> = sqlx::query_as::<_, Kept>(
        "SELECT drive_id, frame, vec, tries FROM mpc_embeddings WHERE model_version = ? AND drive_id IN (SELECT value FROM json_each(?))",
    )
    .bind(model_version())
    .bind(serde_json::to_string(&ids)?)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|k| ((k.drive_id.clone(), k.frame.clone()), k))
    .collect();
    let mut printings: HashMap<(Option<String>, String), Option<(String, String, String)>> = HashMap::new();
    let (mut rows, mut frames, mut vecs) = (Vec::new(), Vec::new(), Vec::new());
    let mut pending = 0;
    for u in &uses {
        // This account's own cut of the image: the row of the frame its project gives it.
        let Some(k) = kept.get(&(u.drive_id.clone(), u.frame.to_string())) else { continue };
        let Some(vec) = k.vec.as_ref().filter(|v| v.len() == DIM * 2) else {
            if k.tries < MAX_TRIES {
                pending += 1;
            }
            continue;
        };
        let (id, set, number) = if u.kind == "card" {
            let key = (u.oracle_id.clone(), u.name.to_lowercase());
            let p = match printings.get(&key) {
                Some(p) => p.clone(),
                None => {
                    let p = printing_for(pool, u.oracle_id.as_deref(), &u.name).await?;
                    printings.insert(key, p.clone());
                    p
                }
            };
            // A card Yama doesn't know (a custom card): nothing to file it as.
            let Some((id, set, number)) = p else { continue };
            (Some(if u.back_face { format!("{id}-1") } else { id }), Some(set), Some(number))
        } else {
            (None, None, None)
        };
        rows.push(json!([u.drive_id, u.name, u.source, u.tags, u.kind, id, set, number]));
        frames.push(k.frame.clone());
        vecs.push(vec.clone());
    }
    // Also merge owner's browser-computed custom proxy card / upload vectors (zero images on server).
    let custom_rows: Vec<CustomEmbeddingRow> = sqlx::query_as(
        "SELECT card_key, frame, card_name, display_name, oracle_id, vec
           FROM custom_scan_embeddings
          WHERE owner_id = ? AND model_version = ?
          ORDER BY updated_at DESC, card_key",
    )
    .bind(owner)
    .bind(model_version())
    .fetch_all(pool)
    .await?;
    let mut custom_cache: HashMap<(Option<String>, String), Option<(String, String, String, String)>> = HashMap::new();
    for c in custom_rows {
        if c.vec.len() != DIM * 2 {
            continue;
        }
        let key = (c.oracle_id.clone(), c.card_name.to_lowercase());
        let resolved = match custom_cache.get(&key) {
            Some(r) => r.clone(),
            None => {
                let r = canonical_and_printing(pool, c.oracle_id.as_deref(), &c.card_name).await?;
                custom_cache.insert(key, r.clone());
                r
            }
        };
        let Some((cname, id, set, number)) = resolved else { continue };
        let source = if !c.display_name.is_empty() && !c.display_name.eq_ignore_ascii_case(&cname) {
            c.display_name
        } else {
            "Custom proxy".to_string()
        };
        rows.push(json!([c.card_key, cname, source, ["Custom"], "card", id, set, number]));
        frames.push(c.frame);
        vecs.push(c.vec);
    }
    let n = rows.len();
    served(
        json!({
            "model": model_version(),
            "dim": DIM,
            "columns": ["drive_id", "name", "source", "tags", "kind", "id", "set", "number"],
            "rows": rows,
            "frames": frames,
            "vectors": vectors_b64(&vecs),
            "pending": pending,
        }),
        n,
        pending,
    )
}

/// Drops the rows no print project names any more in their frame and the catalog doesn't list (an
/// account's deletion, admin/delete.rs; a catalog sync): a vector of an image only a deleted account
/// used isn't kept. Catalog rows and rows another account's projects still name in that frame stay.
pub async fn prune_unreferenced(conn: &mut sqlx::SqliteConnection) -> sqlx::Result<u64> {
    let sql = format!(
        "DELETE FROM mpc_embeddings WHERE in_catalog = 0 AND (drive_id, frame) NOT IN (SELECT drive_id, frame FROM ({images}))",
        images = project_images("1")
    );
    Ok(sqlx::query(sqlx::AssertSqlSafe(sql)).execute(conn).await?.rows_affected())
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/scan/mpc-supplement", get(supplement_route))
        .route("/api/scan/mpc-backs", get(backs_route))
        .route("/api/scan/aliases", get(aliases_route))
        .route(
            "/api/scan/custom-embeddings",
            put(put_custom_embeddings_route).layer(DefaultBodyLimit::max(MAX_CUSTOM_BODY)),
        )
        .route("/api/scan/custom-embeddings/{card_key}", delete(delete_custom_embedding_route))
}

fn is_custom_card_key(s: &str) -> bool {
    if let Some(id) = s.strip_prefix("custom:") {
        crate::print::is_project_id(id)
    } else if let Some(key) = s.strip_prefix("upload:") {
        crate::print::is_upload_key(key)
    } else {
        false
    }
}

#[derive(Deserialize)]
struct CustomEmbeddingsBody {
    model: String,
    items: Vec<CustomEmbeddingInput>,
}

#[derive(Deserialize)]
struct CustomEmbeddingInput {
    card_key: String,
    frame: String,
    card_name: String,
    display_name: Option<String>,
    oracle_id: Option<String>,
    #[serde(default)]
    card_version: Option<i64>,
    vector: String,
}

fn parse_unit_f16_vec(b64: &str) -> Result<Vec<u8>, &'static str> {
    let raw = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|_| "vector must be valid base64")?;
    if raw.len() != DIM * 2 {
        return Err("vector must be 128 LE float16 values (256 bytes)");
    }
    let mut floats = Vec::with_capacity(DIM);
    let mut norm_sq = 0.0f64;
    for chunk in raw.chunks_exact(2) {
        let v = half::f16::from_le_bytes([chunk[0], chunk[1]]).to_f32();
        if !v.is_finite() {
            return Err("vector contains non-finite values");
        }
        norm_sq += (v as f64) * (v as f64);
        floats.push(v);
    }
    let norm = norm_sq.sqrt();
    if !(0.95..=1.05).contains(&norm) {
        return Err("vector must be L2-normalised");
    }
    let inv = (1.0 / norm) as f32;
    let mut out = Vec::with_capacity(DIM * 2);
    for v in floats {
        out.extend_from_slice(&half::f16::from_f32(v * inv).to_bits().to_le_bytes());
    }
    Ok(out)
}

/// `PUT /api/scan/custom-embeddings`: stores browser-computed 128-d vectors for an account's
/// custom proxy cards or uploaded artwork. Zero images leave the browser.
struct CleanCustomEmbedding {
    card_key: String,
    frame: String,
    card_name: String,
    display_name: String,
    oracle_id: Option<String>,
    card_version: Option<i64>,
    vec: Vec<u8>,
}

async fn put_custom_embeddings_route(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Json(body): Json<CustomEmbeddingsBody>,
) -> AppResult<Json<Value>> {
    st.limits.custom_scan_writes.check_user(&user)?;
    let mv = model_version();
    if body.model != mv {
        return Err(AppError::bad(format!("model must be {mv}")));
    }
    if body.items.len() > MAX_CUSTOM_BATCH {
        return Err(AppError::bad(format!("at most {MAX_CUSTOM_BATCH} items per batch")));
    }
    let mut clean = Vec::with_capacity(body.items.len());
    for item in body.items {
        if !is_custom_card_key(&item.card_key) {
            return Err(AppError::bad("invalid custom card_key"));
        }
        if !matches!(item.frame.as_str(), "modern" | "old" | "extended") {
            return Err(AppError::bad("frame must be modern, old, or extended"));
        }
        if item.card_key.starts_with("custom:") && item.card_version.is_none_or(|v| v < 1) {
            return Err(AppError::bad("custom cards require card_version >= 1"));
        }
        let card_name = text_of(&Value::from(item.card_name), 150);
        if card_name.is_empty() {
            return Err(AppError::bad("card_name must not be empty"));
        }
        let display_name = item.display_name.map(|s| text_of(&Value::from(s), 150)).unwrap_or_default();
        let oracle_id = match item.oracle_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(oid) if crate::print::is_scryfall_id(oid) => Some(oid.to_string()),
            Some(_) => return Err(AppError::bad("invalid oracle_id")),
            None => None,
        };
        let vec = parse_unit_f16_vec(&item.vector).map_err(AppError::bad)?;
        clean.push(CleanCustomEmbedding {
            card_key: item.card_key,
            frame: item.frame,
            card_name,
            display_name,
            oracle_id,
            card_version: item.card_version,
            vec,
        });
    }
    let at = now();
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut stored = 0usize;
    let mut skipped = 0usize;
    let mut replaced_frames: HashSet<String> = HashSet::new();
    for item in &clean {
        if let Some(custom_id) = item.card_key.strip_prefix("custom:") {
            let expected_version = item.card_version.expect("validated above");
            let current_version: Option<i64> = sqlx::query_scalar("SELECT version FROM custom_cards WHERE id = ? AND owner_id = ?")
                .bind(custom_id)
                .bind(&user.id)
                .fetch_optional(&mut *tx)
                .await?;
            if current_version != Some(expected_version) {
                skipped += 1;
                continue;
            }
        }
        // Remove any prior frame vectors for this accepted card_key once per batch before inserting
        // its current frames so switching modern/old/extended never leaves duplicate stale frames.
        if replaced_frames.insert(item.card_key.clone()) {
            sqlx::query("DELETE FROM custom_scan_embeddings WHERE owner_id = ? AND card_key = ? AND model_version = ?")
                .bind(&user.id)
                .bind(&item.card_key)
                .bind(&mv)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query(
            "INSERT INTO custom_scan_embeddings (owner_id, card_key, model_version, frame, card_name, display_name, oracle_id, vec, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (owner_id, card_key, model_version, frame) DO UPDATE SET
               card_name = excluded.card_name,
               display_name = excluded.display_name,
               oracle_id = excluded.oracle_id,
               vec = excluded.vec,
               updated_at = excluded.updated_at",
        )
        .bind(&user.id)
        .bind(&item.card_key)
        .bind(&mv)
        .bind(&item.frame)
        .bind(&item.card_name)
        .bind(&item.display_name)
        .bind(&item.oracle_id)
        .bind(&item.vec)
        .bind(&at)
        .execute(&mut *tx)
        .await?;
        stored += 1;
    }
    let (total,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM custom_scan_embeddings WHERE owner_id = ? AND model_version = ?")
        .bind(&user.id)
        .bind(&mv)
        .fetch_one(&mut *tx)
        .await?;
    if total > MAX_CUSTOM_EMBEDDINGS {
        return Err(AppError::bad(format!("at most {MAX_CUSTOM_EMBEDDINGS} custom scanner embeddings per account")));
    }
    tx.commit().await?;
    Ok(Json(json!({ "stored": stored, "skipped": skipped, "total": total })))
}

async fn delete_custom_embedding_route(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    ExtractPath(card_key): ExtractPath<String>,
) -> AppResult<Json<Value>> {
    st.limits.custom_scan_writes.check_user(&user)?;
    if !is_custom_card_key(&card_key) {
        return Err(AppError::bad("invalid custom card_key"));
    }
    let deleted = sqlx::query("DELETE FROM custom_scan_embeddings WHERE owner_id = ? AND card_key = ?")
        .bind(&user.id)
        .bind(&card_key)
        .execute(&st.pool)
        .await?
        .rows_affected();
    Ok(Json(json!({ "deleted": deleted })))
}

async fn printed_aliases_cached(
    pool: &SqlitePool,
    cache: &Mutex<Option<(String, Vec<(String, String)>)>>,
    use_cache: bool,
) -> AppResult<Vec<(String, String)>> {
    let gen_key: String = if use_cache {
        sqlx::query_scalar(
            "SELECT COALESCE(
                (SELECT id || '@' || finished_at
                   FROM import_runs
                  WHERE kind IN ('oracle_cards', 'default_cards') AND finished_at IS NOT NULL AND error IS NULL
                  ORDER BY finished_at DESC, rowid DESC
                  LIMIT 1),
                ''
            )",
        )
        .fetch_one(pool)
        .await?
    } else {
        String::new()
    };
    if use_cache
        && !gen_key.is_empty()
        && let Some((cached_gen, cached_rows)) = cache.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        && *cached_gen == gen_key
    {
        return Ok(cached_rows.clone());
    }
    let printed: Vec<(String, String)> = sqlx::query_as(
        "SELECT DISTINCT p.printed_name, c.name
           FROM printings p
           JOIN cards c ON c.oracle_id = p.oracle_id
          WHERE p.lang = 'en'
            AND p.printed_name IS NOT NULL
            AND p.printed_name <> ''
            AND lower(p.printed_name) <> lower(c.name)
          ORDER BY p.printed_name, c.name",
    )
    .fetch_all(pool)
    .await?;
    if use_cache && !gen_key.is_empty() {
        *cache.lock().unwrap_or_else(|e| e.into_inner()) = Some((gen_key, printed.clone()));
    }
    Ok(printed)
}

/// `GET /api/scan/aliases`: printed/flavor name aliases (Universes Beyond / Godzilla / Secret Lair)
/// plus the owner's custom card reskin aliases, so title OCR maps alternate titles directly to canonical card names.
async fn aliases_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, headers: HeaderMap) -> AppResult<Response> {
    static PRINTED_CACHE: OnceLock<Mutex<Option<(String, Vec<(String, String)>)>>> = OnceLock::new();
    let custom: Vec<(String, String)> = sqlx::query_as(
        "SELECT cc.name, COALESCE(c.name, cc.real_name) AS canonical
           FROM custom_cards cc
           LEFT JOIN cards c ON c.oracle_id = cc.oracle_id
          WHERE cc.owner_id = ?
            AND COALESCE(c.name, cc.real_name) IS NOT NULL
            AND COALESCE(c.name, cc.real_name) <> ''
            AND lower(cc.name) <> lower(COALESCE(c.name, cc.real_name))
          ORDER BY cc.updated_at DESC, cc.name",
    )
    .bind(&user.id)
    .fetch_all(&st.pool)
    .await?;

    let printed = printed_aliases_cached(&st.pool, PRINTED_CACHE.get_or_init(Mutex::default), !cfg!(test)).await?;

    let mut pairs: Vec<[String; 2]> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push = |alias_raw: &str, canonical_raw: &str| {
        let alias = alias_raw.trim();
        let canonical = canonical_raw.trim();
        if alias.is_empty() || canonical.is_empty() || alias.eq_ignore_ascii_case(canonical) {
            return;
        }
        if seen.insert(alias.to_lowercase()) {
            pairs.push([alias.to_string(), canonical.to_string()]);
        }
        if alias.contains(" // ") {
            for face in alias.split(" // ").map(str::trim) {
                if !face.is_empty() && !face.eq_ignore_ascii_case(canonical) && seen.insert(face.to_lowercase()) {
                    pairs.push([face.to_string(), canonical.to_string()]);
                }
            }
        }
    };
    for (alias, canonical) in &custom {
        push(alias, canonical);
    }
    for (alias, canonical) in &printed {
        push(alias, canonical);
    }
    let s = served(json!({ "owner_id": user.id, "aliases": pairs }), pairs.len(), 0)?;
    Ok(respond(&headers, &s, "private, no-cache"))
}

/// Active global MPC Fill `.ympc` gallery summary exposed in `GET /api/scan/bundle`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GlobalGalleryInfo {
    pub file: String,
    pub bytes: u64,
    pub sha256: String,
    pub rows: usize,
}

const MAX_GALLERY_BYTES: usize = 192 * 1024 * 1024;
const MAX_GALLERY_HEADER_BYTES: usize = 64 * 1024 * 1024;
const MAX_GALLERY_FRAMES: usize = 16;
const MAX_GALLERY_N_PROBE: usize = 256;
const MAX_GALLERY_K: usize = 4096;
const MAX_GALLERY_SCALE: f32 = 0.02;
const MIN_GALLERY_PENALTY: f32 = 0.0;
const MAX_GALLERY_PENALTY: f32 = 0.50;

#[derive(Deserialize)]
struct YmpcHeader {
    version: u32,
    model: String,
    dim: usize,
    count: usize,
    #[serde(default)]
    frame_names: Vec<String>,
    #[serde(default)]
    n_probe: usize,
    #[serde(default)]
    cards: Vec<[String; 4]>,
    #[serde(default)]
    ivf: Vec<YmpcBlock>,
}

#[derive(Deserialize)]
struct YmpcBlock {
    frame: usize,
    k: usize,
    rows: usize,
}

fn gallery_filename_digest(name: &str) -> Option<&str> {
    let hex = name.strip_prefix("mpc-gallery-")?.strip_suffix(".ympc")?;
    (hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).then_some(hex)
}

fn is_valid_gallery_filename(name: &str) -> bool {
    gallery_filename_digest(name).is_some()
}

fn read_u32_le(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap())
}

fn read_f32_le(bytes: &[u8], off: usize) -> f32 {
    f32::from_le_bytes(bytes[off..off + 4].try_into().unwrap())
}

fn read_verified_gallery(path: &Path, expected_model: &str) -> anyhow::Result<(u64, String, usize)> {
    use sha2::Digest;
    let fname = path.file_name().and_then(|s| s.to_str()).context("YMPC path missing filename")?;
    let expected_digest = gallery_filename_digest(fname).context("invalid YMPC gallery filename")?;
    let meta = std::fs::metadata(path)?;
    anyhow::ensure!(meta.len() <= MAX_GALLERY_BYTES as u64, "YMPC gallery exceeds size limit");
    let bytes = std::fs::read(path)?;
    anyhow::ensure!(bytes.len() >= 8 && bytes.len() <= MAX_GALLERY_BYTES && &bytes[0..4] == b"YMPC", "not a YMPC gallery");
    let head_len = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    anyhow::ensure!((2..=MAX_GALLERY_HEADER_BYTES).contains(&head_len) && 8 + head_len <= bytes.len(), "bad YMPC header length");
    let head: YmpcHeader = serde_json::from_slice(&bytes[8..8 + head_len]).context("parsing YMPC header")?;
    anyhow::ensure!(
        head.version == 1
            && head.model == expected_model
            && head.dim == DIM
            && head.count > 0
            && (1..=MAX_GALLERY_N_PROBE).contains(&head.n_probe)
            && !head.frame_names.is_empty()
            && head.frame_names.len() <= MAX_GALLERY_FRAMES
            && head.frame_names.iter().all(|f| !f.trim().is_empty())
            && !head.cards.is_empty()
            && head.cards.iter().all(|c| !c[0].trim().is_empty() && !c[1].trim().is_empty())
            && !head.ivf.is_empty()
            && head.ivf.len() <= head.frame_names.len(),
        "YMPC metadata mismatch"
    );
    let mut p = 8 + head_len;
    p += (4 - (p % 4)) % 4;
    anyhow::ensure!(p <= bytes.len(), "YMPC header padding out of bounds");
    let mut total_rows = 0usize;
    let mut seen_frames = HashSet::with_capacity(head.ivf.len());
    for b in &head.ivf {
        anyhow::ensure!(b.frame < head.frame_names.len() && seen_frames.insert(b.frame), "invalid or duplicate YMPC frame");
        anyhow::ensure!((1..=MAX_GALLERY_K).contains(&b.k) && b.rows > 0, "invalid IVF centroid or row count");
        let centroids_bytes = b.k.checked_mul(head.dim).and_then(|x| x.checked_mul(4)).context("YMPC centroid size overflow")?;
        let offsets_bytes = (b.k + 1).checked_mul(4).context("YMPC offsets size overflow")?;
        let card_idx_bytes = b.rows.checked_mul(4).context("YMPC card_idx size overflow")?;
        let scale_bytes = b.rows.checked_mul(4).context("YMPC scale size overflow")?;
        let penalty_bytes = b.rows.checked_mul(4).context("YMPC penalty size overflow")?;
        let q_bytes = b.rows.checked_mul(head.dim).context("YMPC q size overflow")?;
        let block_bytes = centroids_bytes
            .checked_add(offsets_bytes)
            .and_then(|x| x.checked_add(card_idx_bytes))
            .and_then(|x| x.checked_add(scale_bytes))
            .and_then(|x| x.checked_add(penalty_bytes))
            .and_then(|x| x.checked_add(q_bytes))
            .context("YMPC size overflow")?;
        let block_end = p.checked_add(block_bytes).context("YMPC offset overflow")?;
        anyhow::ensure!(block_end <= bytes.len(), "YMPC block extends past end of file");

        // Validate centroids: finite components and near-unit L2 norm.
        for c in 0..b.k {
            let base = p + c * head.dim * 4;
            let mut norm_sq = 0.0f64;
            for j in 0..head.dim {
                let v = read_f32_le(&bytes, base + j * 4);
                anyhow::ensure!(v.is_finite(), "non-finite YMPC centroid");
                norm_sq += (v as f64) * (v as f64);
            }
            let norm = norm_sq.sqrt();
            anyhow::ensure!((0.90..=1.10).contains(&norm), "YMPC centroid norm out of bounds");
        }
        p += centroids_bytes;

        // Validate offsets: starts at 0, monotonic, ends at b.rows.
        let mut prev_off = read_u32_le(&bytes, p);
        anyhow::ensure!(prev_off == 0, "YMPC offsets must start at 0");
        for i in 1..=b.k {
            let cur = read_u32_le(&bytes, p + i * 4);
            anyhow::ensure!(cur >= prev_off, "YMPC offsets must be monotonic");
            prev_off = cur;
        }
        anyhow::ensure!(prev_off as usize == b.rows, "YMPC offsets must end at block row count");
        p += offsets_bytes;

        // Validate card_idx bounds.
        for i in 0..b.rows {
            let cid = read_u32_le(&bytes, p + i * 4) as usize;
            anyhow::ensure!(cid < head.cards.len(), "YMPC card_idx out of bounds");
        }
        p += card_idx_bytes;

        // Validate scales & penalties, keeping scales to verify reconstructed int8 row norms.
        let scales_off = p;
        for i in 0..b.rows {
            let sc = read_f32_le(&bytes, scales_off + i * 4);
            anyhow::ensure!(sc.is_finite() && (0.0..=MAX_GALLERY_SCALE).contains(&sc), "YMPC scale out of bounds");
        }
        p += scale_bytes;
        for i in 0..b.rows {
            let pen = read_f32_le(&bytes, p + i * 4);
            anyhow::ensure!(pen.is_finite() && (MIN_GALLERY_PENALTY..=MAX_GALLERY_PENALTY).contains(&pen), "YMPC penalty out of bounds");
        }
        p += penalty_bytes;

        for i in 0..b.rows {
            let sc = read_f32_le(&bytes, scales_off + i * 4) as f64;
            let row_off = p + i * head.dim;
            let mut norm_sq = 0.0f64;
            for j in 0..head.dim {
                let qv = (bytes[row_off + j] as i8) as f64 * sc;
                norm_sq += qv * qv;
            }
            anyhow::ensure!(norm_sq.is_finite() && (0.75..=1.25).contains(&norm_sq), "YMPC row vector norm out of bounds");
        }
        p += q_bytes;
        p += (4 - (p % 4)) % 4;
        anyhow::ensure!(p <= bytes.len(), "YMPC block padding out of bounds");
        total_rows += b.rows;
    }
    anyhow::ensure!(total_rows == head.count && p == bytes.len(), "YMPC length or row count mismatch");
    let sha256 = hex::encode(sha2::Sha256::digest(&bytes));
    anyhow::ensure!(sha256.starts_with(expected_digest), "YMPC filename digest mismatch");
    Ok((bytes.len() as u64, sha256, head.count))
}

/// Active global MPC Fill `.ympc` gallery in `data/scan-bundle/<BUNDLE_VERSION>/`, named by
/// `mpc-gallery.current`. Cached by filename outside unit tests; returns None when absent or invalid.
pub async fn global_gallery_info(data_dir: &Path) -> Option<GlobalGalleryInfo> {
    static CACHE: OnceLock<Mutex<Option<(String, GlobalGalleryInfo)>>> = OnceLock::new();
    let dir = bundle_dir(data_dir);
    let raw = tokio::fs::read_to_string(dir.join(GLOBAL_GALLERY_CURRENT)).await.ok()?;
    let file = raw.trim().to_string();
    if !is_valid_gallery_filename(&file) {
        return None;
    }
    if !cfg!(test)
        && let Some((cached_file, info)) = CACHE.get_or_init(Mutex::default).lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        && *cached_file == file
    {
        return Some(info.clone());
    }
    let full_path = dir.join(&file);
    let mv = model_version();
    let verified = tokio::task::spawn_blocking(move || read_verified_gallery(&full_path, &mv)).await.ok()?.ok()?;
    let info = GlobalGalleryInfo { file: file.clone(), bytes: verified.0, sha256: verified.1, rows: verified.2 };
    if !cfg!(test) {
        *CACHE.get_or_init(Mutex::default).lock().unwrap_or_else(|e| e.into_inner()) = Some((file, info.clone()));
    }
    Some(info)
}

/// The answer, or 304 when the phone has it already (`If-None-Match`).
fn respond(headers: &HeaderMap, s: &Served, cache: &str) -> Response {
    let etag = format!("\"{}\"", s.hash);
    let fresh = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()).is_some_and(|v| v.split(',').any(|t| t.trim() == etag));
    let heads = [(header::ETAG, etag), (header::CACHE_CONTROL, cache.to_string()), (header::CONTENT_TYPE, "application/json".to_string())];
    if fresh { (StatusCode::NOT_MODIFIED, heads).into_response() } else { (StatusCode::OK, heads, s.body.to_vec()).into_response() }
}

/// `GET /api/scan/mpc-supplement`: the account's own MPC images (tier 1), owner only.
async fn supplement_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, headers: HeaderMap) -> AppResult<Response> {
    let s = supplement(&st.pool, &user.id).await?;
    if s.pending > 0 && st.cfg.scan_mpc {
        nudge();
    }
    Ok(respond(&headers, &s, "private, no-cache"))
}

/// `GET /api/scan/mpc-backs`: MPC Autofill's card backs (tier 2), the same for everyone. Like the
/// bundle's files it needs no account: it holds nothing but MPC Autofill's public catalog, and the
/// art worker fetches it as it does them (the Android app sends no cookie there).
async fn backs_route(State(st): State<AppState>, headers: HeaderMap) -> AppResult<Response> {
    let s = match backs(&st.pool).await? {
        Some(s) => s,
        None => served(json!({"model": model_version(), "dim": DIM, "columns": ["drive_id", "name", "source"], "rows": [], "frames": [], "vectors": ""}), 0, 0)?,
    };
    Ok(respond(&headers, &s, "public, max-age=3600"))
}

// ── the background job ──────────────────────────────────────────────────────

fn wake() -> &'static Notify {
    static WAKE: OnceLock<Notify> = OnceLock::new();
    WAKE.get_or_init(Notify::new)
}

static SPAWNED: AtomicBool = AtomicBool::new(false);

/// New images are waiting: run soon (a no-op when the background job isn't running).
pub fn nudge() {
    if SPAWNED.load(Ordering::Relaxed) {
        wake().notify_one();
    }
}

/// The background job: once the bundle is here, the card backs daily and whatever is waiting, at
/// start, on `nudge` and every six hours (sooner while more is waiting).
pub fn spawn(pool: SqlitePool, data_dir: PathBuf, http: reqwest::Client) {
    SPAWNED.store(true, Ordering::Relaxed);
    let images = mpc_client();
    tokio::spawn(async move {
        let mut backs_at: Option<std::time::Instant> = None;
        loop {
            if !is_ready(&bundle_dir(&data_dir)) {
                tokio::time::sleep(Duration::from_secs(5 * 60)).await;
                continue;
            }
            if backs_at.is_none_or(|t| t.elapsed() >= BACKS_EVERY) {
                match refresh_backs(&pool, &http, crate::mpc::MPCFILL).await {
                    Ok(n) => {
                        tracing::info!(backs = n, "MPC proxy vectors: card back catalog read");
                        backs_at = Some(std::time::Instant::now());
                    }
                    Err(e) => {
                        tracing::warn!(error = %format!("{e:#}"), "MPC proxy vectors: card back catalog unavailable");
                        // Again in an hour.
                        backs_at = std::time::Instant::now().checked_sub(BACKS_EVERY - Duration::from_secs(3600));
                    }
                }
            }
            let more = match run(&pool, &data_dir, mpc_fetch(images.clone()), None, &Options::default()).await {
                Ok(r) => r.more && r.stopped.is_none(),
                Err(e) => {
                    tracing::warn!(error = %format!("{e:#}"), "MPC proxy vectors failed");
                    false
                }
            };
            let wait = if more { Duration::from_secs(5) } else { Duration::from_secs(6 * 3600) };
            let _ = tokio::time::timeout(wait, wake().notified()).await;
        }
    });
}

/// `yama-server scan-mpc-backs [--limit N]`: read MPC Autofill's card backs and embed them.
pub async fn cli(pool: &SqlitePool, data_dir: &Path, args: &[String]) -> anyhow::Result<()> {
    let limit: Option<usize> = args.iter().position(|a| a == "--limit").and_then(|i| args.get(i + 1)).map(|n| n.parse()).transpose().context("--limit takes a number")?;
    let http = crate::routes::http_client();
    let dir = bundle_dir(data_dir);
    if !is_ready(&dir) {
        println!("downloading the scanner bundle {BUNDLE_VERSION} …");
        crate::scan::download(&http, &dir).await?;
    }
    let n = refresh_backs(pool, &http, crate::mpc::MPCFILL).await?;
    println!("MPC Autofill lists {n} card backs");
    let (mut embedded, mut failed) = (0, 0);
    loop {
        let opts = Options { kind: Some("back"), limit: limit.map(|l| l.saturating_sub(embedded + failed)), ..Options::default() };
        let r = run(pool, data_dir, mpc_fetch(mpc_client()), None, &opts).await?;
        if r.busy {
            println!("another run is going (the server's); it embeds them");
            return Ok(());
        }
        embedded += r.embedded;
        failed += r.failed;
        if let Some(why) = &r.stopped {
            println!("stopped early: MPC Autofill is unavailable ({why}); the next run picks up where this one left off");
            break;
        }
        if !r.more || limit.is_some_and(|l| embedded + failed >= l) {
            break;
        }
    }
    let served = backs(pool).await?.map_or(0, |s| s.rows);
    println!("embedded {embedded}, failed {failed}; {served} card backs served");
    Ok(())
}

#[cfg(test)]
mod tests;
