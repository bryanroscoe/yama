//! Print-ready card images for a MakePlayingCards order (ARCHITECTURE.md, "Printing with
//! MakePlayingCards"). MPC Autofill (mpcfill.com) indexes community scans kept in Google Drive;
//! this asks its public search which images it has for each card name and returns their Drive
//! ids and what the index says about them. Yama stores no image: the web shows MPC Autofill's
//! own thumbnails, and Yama's Chrome extension downloads the full image from MPC Autofill's image
//! service into the person's own MakePlayingCards tab. Only card names are sent, never who asks.
//! mpcfill.com's API sends no CORS headers, which is why this goes through the server.

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

pub const MPCFILL: &str = "https://mpcfill.com";

/// MPC Autofill takes at most 300 queries in one search, and 1,000 cards in one lookup.
const MAX_QUERIES: usize = 300;
const MAX_LOOKUP: usize = 1000;
/// Images offered for each card, best first by MPC Autofill's own ranking. It ranks by source,
/// so the first dozen or so are often one maker's; 40 reaches the next makers' versions too.
const PER_CARD: usize = 40;
/// Images offered for one card when every printing is wanted (the picker's "Show all", Bryan, 8
/// Dec 2026: "a way to search for a particular printing with MPC autofill"): a staple has hundreds.
pub const WIDE_PER_CARD: usize = 400;
/// Card backs offered: all MPC Autofill has (487 on 8 Dec 2026). Taking only the first 40, as for a
/// card, left out whole makers' backs, Proxy the Gathering among them (Bryan, 8 Dec 2026: "We're
/// missing a bunch of the backs from MPC autofill ... including the one that I like to use").
const MAX_BACKS: usize = MAX_LOOKUP;
/// How long an answer is reused. The index changes slowly; a day keeps repeat visits off mpcfill.com.
const KEEP: Duration = Duration::from_secs(24 * 3600);
/// Cached card names before the oldest go.
const CACHE_MAX: usize = 5000;
const NAME_MAX: usize = 150;
/// A full 612-card project with a different back face on every card.
pub const MAX_NAMES: usize = 2 * 612;

pub fn router() -> Router<AppState> {
    // Card names only: 2 × 1,224 names of up to 150 characters fit well inside 512 KB.
    Router::new().route("/api/mpc/images", post(images_route).layer(axum::extract::DefaultBodyLimit::max(512 * 1024)))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Image {
    /// The Google Drive file id, which MPC Autofill uses as the image's id.
    pub id: String,
    pub name: String,
    pub source: String,
    pub dpi: Option<u32>,
    pub size: Option<u64>,
    pub ext: Option<String>,
    /// MPC Autofill's tags ("Upscaled Scan", "Extended-Art", "AI Art", ...).
    #[serde(default)]
    pub tags: Vec<String>,
}

/// MPC Autofill's tag for a scan of a printed card blown up to print size (quality.ts `UPSCALED_TAG`).
pub const UPSCALED_TAG: &str = "Upscaled Scan";

/// Tags of an image that isn't the card as printed: other art, another name, no text. An
/// automatic pick puts them after the rest (quality.ts `ODD_TAGS`; keep the two in step).
pub const ODD_TAGS: &[&str] = &[
    "Altered Art", "Pixel Art", "Pop-Out Art", "Sketch Art", "Custom Art", "AI Art", "AI Remaster", "Artist Art", "Switched Art",
    "Alternate Name", "Nickname", "Textless", "NSFW",
];

/// Words in an image's file name that mean other art, since makers tag few images (quality.ts
/// `ODD_WORDS`; keep the two in step). Whole words, any case.
pub const ODD_WORDS: &[&str] = &["sketch", "sketchified", "gundam", "anime", "manga", "chibi", "cartoon", "pixel", "pixelated", "textless", "altered", "custom", "midjourney", "godzilla", "popout", "pop-out", "fanart"];

impl Image {
    /// The resolution it ranks by: its dpi up to 1200, an upscaled scan as 600 (quality.ts `qualityScore`).
    pub fn score(&self) -> u32 {
        let dpi = self.dpi.unwrap_or(0).min(1200);
        if self.tags.iter().any(|t| t == UPSCALED_TAG) { dpi.min(600) } else { dpi }
    }

    pub fn odd(&self) -> bool {
        let name = self.name.to_lowercase();
        let words: Vec<&str> = name.split(|c: char| !(c.is_ascii_alphabetic() || c == '-')).filter(|w| !w.is_empty()).collect();
        self.tags.iter().any(|t| ODD_TAGS.contains(&t.as_str())) || words.iter().any(|w| ODD_WORDS.contains(w))
    }
}

/// A card's images, the one an automatic pick takes first: the card as printed before other art,
/// then the sharpest, then MPC Autofill's order (quality.ts `rankImages`, "quality"; holo stamps
/// are the browser's to judge).
pub fn best_first(images: &[Image]) -> Vec<&Image> {
    let mut v: Vec<(usize, &Image)> = images.iter().enumerate().collect();
    v.sort_by(|(i, a), (j, b)| a.odd().cmp(&b.odd()).then(b.score().cmp(&a.score())).then(i.cmp(j)));
    v.into_iter().map(|(_, img)| img).collect()
}

#[derive(Deserialize)]
struct ImagesBody {
    cards: Vec<String>,
    /// One name, with every image MPC Autofill has of it (up to `WIDE_PER_CARD`), not its first 40.
    #[serde(default)]
    wide: bool,
    /// Token names: MPC Autofill files tokens apart from cards (the print builder's tokens).
    #[serde(default)]
    tokens: Vec<String>,
    #[serde(default)]
    cardbacks: bool,
}

/// MPC Autofill's search key for a card name, as `mpcQuery` in packages/core makes it.
fn query(card: &str) -> String {
    card.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

#[derive(Default)]
struct Cache {
    cards: HashMap<String, (Instant, Vec<Image>)>,
    sources: HashMap<String, (Instant, Vec<i64>)>,
    cardbacks: HashMap<String, (Instant, Vec<Image>)>,
}

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Mutex::default);
static UPSTREAM: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/// How many names a search for `cards` and `tokens` would ask mpcfill.com about, as `answer`
/// asks (a split card's first half too), that aren't kept: what it would cost.
pub fn uncached(base: &str, cards: &[String], tokens: &[String]) -> usize {
    let cache = lock();
    let mut seen = std::collections::HashSet::new();
    let asked = cards.iter().map(|c| ("CARD", c.clone())).chain(cards.iter().filter_map(|c| first_half(c)).map(|h| ("CARD", h))).chain(tokens.iter().map(|t| ("TOKEN", t.clone())));
    asked.map(|(kind, c)| (kind, query(&c))).filter(|(kind, q)| seen.insert(format!("{kind}\n{q}")) && fresh(&cache.cards, &format!("{base}\n{kind}\n{q}")).is_none()).count()
}

/// What a search costs against the account's allowance: one, and one more for every 100 names not kept.
pub fn search_cost(base: &str, cards: &[String], tokens: &[String]) -> usize {
    1 + uncached(base, cards, tokens) / 100
}

/// How long one search may take, the whole of it, whoever asks.
pub const DEADLINE: Duration = Duration::from_secs(150);

/// `answer`, given up after `DEADLINE`.
pub async fn answer_in_time(http: &reqwest::Client, base: &str, cards: &[String], tokens: &[String], want_backs: bool) -> AppResult<Value> {
    tokio::time::timeout(DEADLINE, answer(http, base, cards, tokens, want_backs)).await.map_err(|_| upstream("image search", "took too long"))?
}

fn fresh<T: Clone>(m: &HashMap<String, (Instant, T)>, key: &str) -> Option<T> {
    m.get(key).filter(|(at, _)| at.elapsed() < KEEP).map(|(_, v)| v.clone())
}

fn keep<T>(m: &mut HashMap<String, (Instant, T)>, key: String, v: T) {
    if m.len() >= CACHE_MAX {
        m.retain(|_, (at, _)| at.elapsed() < KEEP);
        if m.len() >= CACHE_MAX {
            if let Some(oldest) = m.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) {
                m.remove(&oldest);
            }
        }
    }
    m.insert(key, (Instant::now(), v));
}

fn lock() -> std::sync::MutexGuard<'static, Cache> {
    CACHE.lock().unwrap_or_else(|e| e.into_inner())
}

fn upstream(what: &str, e: impl std::fmt::Display) -> AppError {
    tracing::warn!("MPC Autofill {what}: {e}");
    AppError::Unavailable(format!("MPC Autofill (mpcfill.com) didn't answer the {what}. Try again in a minute."))
}

/// mpcfill.com's largest answers (1,000 cards' details) are a few hundred KB.
const ANSWER_MAX: usize = 8 << 20;

async fn read_json(res: reqwest::Response, what: &str) -> AppResult<Value> {
    let mut res = res.error_for_status().map_err(|e| upstream(what, e))?;
    if res.content_length().is_some_and(|n| n > ANSWER_MAX as u64) {
        return Err(upstream(what, "answer too large"));
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| upstream(what, e))? {
        body.extend_from_slice(&chunk);
        if body.len() > ANSWER_MAX {
            return Err(upstream(what, "answer too large"));
        }
    }
    serde_json::from_slice(&body).map_err(|e| upstream(what, e))
}

async fn get_json(http: &reqwest::Client, url: String, what: &str) -> AppResult<Value> {
    let res = http.get(&url).header("accept", "application/json").timeout(Duration::from_secs(30)).send().await.map_err(|e| upstream(what, e))?;
    read_json(res, what).await
}

async fn post_json(http: &reqwest::Client, url: String, body: &Value, what: &str) -> AppResult<Value> {
    let res = http.post(&url).header("accept", "application/json").json(body).timeout(Duration::from_secs(60)).send().await.map_err(|e| upstream(what, e))?;
    read_json(res, what).await
}

/// Every source in MPC Autofill's own default order (by its key), all switched on, as its editor starts.
async fn sources(http: &reqwest::Client, base: &str) -> AppResult<Vec<i64>> {
    if let Some(s) = fresh(&lock().sources, base) {
        return Ok(s);
    }
    let v = get_json(http, format!("{base}/2/sources/"), "list of sources").await?;
    let mut pks: Vec<i64> = v["results"].as_object().map(|m| m.values().filter_map(|s| s["pk"].as_i64()).collect()).unwrap_or_default();
    pks.sort_unstable();
    pks.dedup();
    if pks.is_empty() {
        return Err(upstream("list of sources", "no sources"));
    }
    keep(&mut lock().sources, base.to_string(), pks.clone());
    Ok(pks)
}

/// MPC Autofill's default search settings: every source, any DPI, up to 30 MB, no NSFW, and
/// English (another language's card isn't the card for an English deck list).
fn settings(sources: &[i64]) -> Value {
    json!({
        "filterSettings": {"excludesTags": ["NSFW"], "includesTags": [], "languages": ["EN"], "maximumDPI": 1500, "maximumSize": 30, "minimumDPI": 0},
        "searchTypeSettings": {"filterCardbacks": false, "fuzzySearch": false},
        "sourceSettings": {"sources": sources.iter().map(|pk| json!([pk, true])).collect::<Vec<_>>()},
    })
}

fn image(id: &str, v: &Value) -> Option<Image> {
    let o = v.as_object()?;
    if o.is_empty() {
        return None;
    }
    let s = |k: &str| o.get(k).and_then(Value::as_str).map(str::to_string);
    // A Google Drive file id, as `isDriveId` in packages/core and the helper accept.
    let valid = (20..=80).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    (valid && o.get("sourceType").and_then(Value::as_str).is_none_or(|t| t == "Google Drive")).then(|| Image {
        id: id.to_string(),
        name: s("name").unwrap_or_default(),
        source: s("sourceVerbose").or_else(|| s("sourceName")).or_else(|| s("source")).unwrap_or_default(),
        dpi: o.get("dpi").and_then(Value::as_u64).and_then(|d| u32::try_from(d).ok()),
        size: o.get("size").and_then(Value::as_u64),
        ext: s("extension"),
        tags: o
            .get("tags")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).filter(|t| !t.is_empty() && t.len() <= 40).take(12).map(str::to_string).collect())
            .unwrap_or_default(),
    })
}

/// What the index says about each of `ids`, in the order given; ids it doesn't know are left out.
async fn details(http: &reqwest::Client, base: &str, ids: &[String]) -> AppResult<HashMap<String, Image>> {
    let mut out = HashMap::new();
    for chunk in ids.chunks(MAX_LOOKUP) {
        let v = post_json(http, format!("{base}/2/cards/"), &json!({"cardIdentifiers": chunk}), "image lookup").await?;
        if let Some(m) = v["results"].as_object() {
            for (id, c) in m {
                if let Some(img) = image(id, c) {
                    out.insert(id.clone(), img);
                }
            }
        }
    }
    Ok(out)
}

/// Look up MPC Autofill metadata for each of `ids`, serialized behind the upstream gate and
/// bounded by `DEADLINE`. Unknown or non-Google-Drive ids are omitted from the returned map.
pub(crate) async fn lookup_in_time(http: &reqwest::Client, base: &str, ids: &[String]) -> AppResult<HashMap<String, Image>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    tokio::time::timeout(DEADLINE, async {
        let mut out = HashMap::new();
        for chunk in ids.chunks(MAX_LOOKUP) {
            let _turn = UPSTREAM.acquire().await.map_err(|e| upstream("image lookup", e))?;
            out.extend(details(http, base, chunk).await?);
        }
        Ok(out)
    })
    .await
    .map_err(|_| upstream("image lookup", "took too long"))?
}

/// The images MPC Autofill has for each card name (by its search key), best first. `kind` is
/// its card type: "CARD", or "TOKEN" for tokens, which it indexes apart.
pub async fn search(http: &reqwest::Client, base: &str, cards: &[String], kind: &str) -> AppResult<HashMap<String, Vec<Image>>> {
    search_n(http, base, cards, kind, PER_CARD).await
}

/// The cache key of a name's images, `per` at most (the usual 40 keep their old key).
fn card_key(base: &str, kind: &str, q: &str, per: usize) -> String {
    if per == PER_CARD { format!("{base}\n{kind}\n{q}") } else { format!("{base}\n{kind}\n{per}\n{q}") }
}

/// `search`, with up to `per` images a name.
async fn search_n(http: &reqwest::Client, base: &str, cards: &[String], kind: &str, per: usize) -> AppResult<HashMap<String, Vec<Image>>> {
    let mut found = HashMap::new();
    let mut wanted = Vec::new();
    let look = |found: &mut HashMap<String, Vec<Image>>, wanted: &mut Vec<String>| {
        wanted.clear();
        let cache = lock();
        for q in cards.iter().map(|c| query(c)) {
            if found.contains_key(&q) || wanted.contains(&q) {
                continue;
            }
            match fresh(&cache.cards, &card_key(base, kind, &q, per)) {
                Some(hit) => {
                    found.insert(q, hit);
                }
                None => wanted.push(q),
            }
        }
    };
    look(&mut found, &mut wanted);
    if wanted.is_empty() {
        return Ok(found);
    }
    // One batch goes to mpcfill.com at a time, server-wide: polite to it, and a second ask for the
    // same names (another tab) waits and then finds them kept, instead of searching again. The
    // turn is taken a batch at a time, so a small search isn't stuck behind a whole large one.
    for batch in wanted.chunks(MAX_QUERIES) {
        let _turn = UPSTREAM.acquire().await.map_err(|e| upstream("image search", e))?;
        let chunk: Vec<String> = {
            let cache = lock();
            let mut left = Vec::new();
            for q in batch {
                match fresh(&cache.cards, &card_key(base, kind, &q, per)) {
                    Some(hit) => {
                        found.insert(q.clone(), hit);
                    }
                    None => left.push(q.clone()),
                }
            }
            left
        };
        if chunk.is_empty() {
            continue;
        }
        // Its list of sources too, inside the turn (kept for a day after the first).
        let settings = settings(&sources(http, base).await?);
        let queries: Vec<Value> = chunk.iter().map(|q| json!({"query": q, "cardType": kind})).collect();
        let v = post_json(http, format!("{base}/2/editorSearch/"), &json!({"queries": queries, "searchSettings": settings}), "image search").await?;
        let mut ids: BTreeMap<&str, Vec<String>> = BTreeMap::new();
        for q in &chunk {
            let hits = v["results"][q.as_str()][kind].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).take(per).collect()).unwrap_or_default();
            ids.insert(q, hits);
        }
        let all: Vec<String> = ids.values().flatten().cloned().collect();
        let known = details(http, base, &all).await?;
        let mut cache = lock();
        for (q, hits) in ids {
            let imgs: Vec<Image> = hits.iter().filter_map(|id| known.get(id).cloned()).collect();
            // "Nothing" isn't kept: a name MPC Autofill adds later, or a short answer, shows next time.
            if !imgs.is_empty() {
                keep(&mut cache.cards, card_key(base, kind, q, per), imgs.clone());
            }
            found.insert(q.to_string(), imgs);
        }
    }
    Ok(found)
}

/// Every image of one name (up to `WIDE_PER_CARD`), a split or adventure card's first half's
/// when MPC Autofill files it only by that, as `answer` does.
async fn wide(http: &reqwest::Client, base: &str, name: &str, kind: &str) -> AppResult<Vec<Image>> {
    let mut asked = vec![name.to_string()];
    if kind == "CARD" {
        asked.extend(first_half(name));
    }
    let found = search_n(http, base, &asked, kind, WIDE_PER_CARD).await?;
    let whole = found.get(&query(name)).filter(|v| !v.is_empty());
    let half = first_half(name).and_then(|h| found.get(&query(&h)).cloned());
    Ok(whole.cloned().or(half).unwrap_or_default())
}

/// Card backs MPC Autofill offers, its own order.
pub async fn cardbacks(http: &reqwest::Client, base: &str) -> AppResult<Vec<Image>> {
    if let Some(c) = fresh(&lock().cardbacks, base) {
        return Ok(c);
    }
    let _turn = UPSTREAM.acquire().await.map_err(|e| upstream("card back search", e))?;
    if let Some(c) = fresh(&lock().cardbacks, base) {
        return Ok(c);
    }
    let settings = settings(&sources(http, base).await?);
    let v = post_json(http, format!("{base}/2/cardbacks/"), &json!({"searchSettings": settings}), "card back search").await?;
    let ids: Vec<String> = v["cardbacks"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).take(MAX_BACKS).collect()).unwrap_or_default();
    let known = details(http, base, &ids).await?;
    let backs: Vec<Image> = ids.iter().filter_map(|id| known.get(id).cloned()).collect();
    if !backs.is_empty() {
        keep(&mut lock().cardbacks, base.to_string(), backs.clone());
    }
    Ok(backs)
}

fn first_half(name: &str) -> Option<String> {
    name.split_once(" // ").map(|(a, _)| a.trim().to_string()).filter(|a| !a.is_empty())
}

/// Each name of `body` once, trimmed and checked, in the order given.
fn distinct(body: &[String]) -> AppResult<Vec<String>> {
    let too_many = || AppError::BadRequest(format!("At most {MAX_NAMES} different cards at once."));
    if body.len() > 2 * MAX_NAMES {
        return Err(too_many());
    }
    let mut names: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for c in body {
        let c = c.trim();
        if c.is_empty() || c.chars().count() > NAME_MAX {
            return Err(AppError::BadRequest(format!("Card names are 1 to {NAME_MAX} characters.")));
        }
        if seen.insert(c.to_string()) {
            names.push(c.to_string());
            if names.len() > MAX_NAMES {
                return Err(too_many());
            }
        }
    }
    Ok(names)
}

/// The answer for `cards` (each name as sent), `tokens` (searched as tokens) and, when asked,
/// the card backs.
pub async fn answer(http: &reqwest::Client, base: &str, body_cards: &[String], body_tokens: &[String], want_backs: bool) -> AppResult<Value> {
    let names = distinct(body_cards)?;
    let tokens = distinct(body_tokens)?;
    if names.len() + tokens.len() > MAX_NAMES {
        return Err(AppError::BadRequest(format!("At most {MAX_NAMES} different cards at once.")));
    }
    // A split or adventure card ("Fire // Ice") may be indexed by its first half alone.
    let mut asked = names.clone();
    asked.extend(names.iter().filter_map(|n| first_half(n)));
    let found = if names.is_empty() { HashMap::new() } else { search(http, base, &asked, "CARD").await? };
    let found_tokens = if tokens.is_empty() { HashMap::new() } else { search(http, base, &tokens, "TOKEN").await? };
    let none = Vec::new();
    let cards: BTreeMap<&str, &Vec<Image>> = names
        .iter()
        .map(|n| {
            let whole = found.get(&query(n)).filter(|v| !v.is_empty());
            let half = first_half(n).and_then(|h| found.get(&query(&h)));
            (n.as_str(), whole.or(half).unwrap_or(&none))
        })
        .collect();
    let token_images: BTreeMap<&str, &Vec<Image>> = tokens.iter().map(|n| (n.as_str(), found_tokens.get(&query(n)).unwrap_or(&none))).collect();
    let backs = if want_backs { cardbacks(http, base).await? } else { Vec::new() };
    Ok(json!({
        "cards": cards,
        "tokens": token_images,
        "cardbacks": backs,
        "source": "MPC Autofill (mpcfill.com)",
        "fetched_at": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    }))
}

/// `POST /api/mpc/images` `{cards: [name], tokens?: [name], cardbacks?: bool}`: MPC Autofill's images for each name.
async fn images_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<ImagesBody>) -> AppResult<Json<Value>> {
    if st.cfg.offline {
        return Err(crate::error::offline("MPC Autofill"));
    }
    // A search costs by what mpcfill.com must be asked: one, and one more for every 100 names not kept.
    // A bad request is refused before it costs anything.
    let (cards, tokens) = (distinct(&body.cards)?, distinct(&body.tokens)?);
    if cards.len() + tokens.len() > MAX_NAMES {
        return Err(AppError::BadRequest(format!("At most {MAX_NAMES} different cards at once.")));
    }
    if body.wide {
        // Every image of one name (the picker's Show all): one search, kept apart from the usual 40.
        let (name, kind) = match (cards.as_slice(), tokens.as_slice()) {
            ([c], []) => (c.clone(), "CARD"),
            ([], [t]) => (t.clone(), "TOKEN"),
            _ => return Err(AppError::BadRequest("Show all takes one card's name.".into())),
        };
        st.limits.mpc_images.check_user_n(&user, 1)?;
        let list = tokio::time::timeout(DEADLINE, wide(&st.http, MPCFILL, &name, kind)).await.map_err(|_| upstream("image search", "took too long"))??;
        let group = if kind == "CARD" { "cards" } else { "tokens" };
        let mut v = json!({"cards": {}, "tokens": {}, "cardbacks": [], "source": "MPC Autofill (mpcfill.com)", "fetched_at": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)});
        v[group][&name] = json!(list);
        add_picks(&st.pool, &mut v).await?;
        return Ok(Json(v));
    }
    st.limits.mpc_images.check_user_n(&user, search_cost(MPCFILL, &body.cards, &body.tokens))?;
    let mut v = answer_in_time(&st.http, MPCFILL, &body.cards, &body.tokens, body.cardbacks).await?;
    add_picks(&st.pool, &mut v).await?;
    Ok(Json(v))
}

/// Each image's `picks`: how many Yama accounts use it in a project (print.rs), for "most picked".
async fn add_picks(pool: &sqlx::SqlitePool, v: &mut Value) -> AppResult<()> {
    let mut ids: Vec<String> = Vec::new();
    for group in ["cards", "tokens"] {
        for list in v[group].as_object().into_iter().flat_map(|m| m.values()) {
            ids.extend(list.as_array().into_iter().flatten().filter_map(|i| i["id"].as_str().map(str::to_string)));
        }
    }
    ids.extend(v["cardbacks"].as_array().into_iter().flatten().filter_map(|i| i["id"].as_str().map(str::to_string)));
    ids.sort();
    ids.dedup();
    let picks = crate::print::picks(pool, &ids).await?;
    let mut mark = |list: &mut Value| {
        for img in list.as_array_mut().into_iter().flatten() {
            let n = img["id"].as_str().and_then(|id| picks.get(id)).copied().unwrap_or(0);
            img["picks"] = json!(n);
        }
    };
    for group in ["cards", "tokens"] {
        if let Some(m) = v[group].as_object_mut() {
            m.values_mut().for_each(&mut mark);
        }
    }
    mark(&mut v["cardbacks"]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get as axum_get;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const SOL: &str = "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE";
    const SOL2: &str = "1OL6SMZsPWYv3z-9P29HOrW1F0dqOUwVC";
    const BACK: &str = "1LrVX0pUcye9n_0RtaDNVl2xPrQgn7CYf";

    /// A local stand-in for mpcfill.com that counts searches.
    async fn fake() -> (String, Arc<AtomicUsize>) {
        let searches = Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let count = searches.clone();
        let app = axum::Router::new()
            .route("/2/sources/", axum_get(|| async { Json(json!({"results": {"2": {"pk": 2}, "1": {"pk": 1}}})) }))
            .route(
                "/2/editorSearch/",
                post(move |Json(b): Json<Value>| {
                    let count = count.clone();
                    async move {
                        count.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(b["searchSettings"]["sourceSettings"]["sources"], json!([[1, true], [2, true]]));
                        assert_eq!(b["searchSettings"]["filterSettings"]["excludesTags"], json!(["NSFW"]));
                        let mut results = serde_json::Map::new();
                        for q in b["queries"].as_array().unwrap() {
                            let kind = q["cardType"].as_str().unwrap();
                            let q = q["query"].as_str().unwrap();
                            let hits = match (kind, q) {
                                ("CARD", "sol ring") => json!([SOL, SOL2, "not/an id"]),
                                ("CARD", "fire") => json!([SOL2]),
                                ("TOKEN", "treasure") => json!([SOL2]),
                                _ => json!([]),
                            };
                            results.insert(q.to_string(), json!({ kind: hits }));
                        }
                        Json(json!({"results": results}))
                    }
                }),
            )
            .route(
                "/2/cards/",
                post(|Json(b): Json<Value>| async move {
                    let mut results = serde_json::Map::new();
                    for id in b["cardIdentifiers"].as_array().unwrap() {
                        let id = id.as_str().unwrap();
                        let name = match id {
                            SOL => "Sol Ring (Dom).png",
                            SOL2 => "Sol Ring.jpg",
                            BACK => "Cardback.png",
                            _ => "Junk",
                        };
                        results.insert(id.into(), json!({"name": name, "sourceVerbose": "MrTeferi", "dpi": 1200, "size": 12652704, "extension": "png", "sourceType": "Google Drive"}));
                    }
                    Json(json!({"results": results}))
                }),
            )
            .route("/2/cardbacks/", post(|| async { Json(json!({"cardbacks": [BACK]})) }));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (base, searches)
    }

    #[tokio::test]
    async fn a_wide_search_keeps_every_image_of_one_name_apart_from_the_usual_forty() {
        let ids: Vec<String> = (0..90).map(|i| format!("1WideWideWideWideWide{i:04}")).collect();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let listed = ids.clone();
        let app = axum::Router::new()
            .route("/2/sources/", axum_get(|| async { Json(json!({"results": {"1": {"pk": 1}}})) }))
            .route("/2/editorSearch/", post(move || async move { Json(json!({"results": {"arcane signet": {"CARD": listed}}})) }))
            .route(
                "/2/cards/",
                post(|Json(b): Json<Value>| async move {
                    let mut results = serde_json::Map::new();
                    for id in b["cardIdentifiers"].as_array().unwrap() {
                        results.insert(id.as_str().unwrap().into(), json!({"name": "Arcane Signet (C21).png", "sourceVerbose": "Maker", "dpi": 1200, "sourceType": "Google Drive"}));
                    }
                    Json(json!({"results": results}))
                }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let http = crate::routes::http_client();
        let names = vec!["Arcane Signet".to_string()];
        assert_eq!(search(&http, &base, &names, "CARD").await.unwrap()["arcane signet"].len(), PER_CARD);
        assert_eq!(search_n(&http, &base, &names, "CARD", WIDE_PER_CARD).await.unwrap()["arcane signet"].len(), 90);
        // The usual search still answers 40 from its own key.
        assert_eq!(search(&http, &base, &names, "CARD").await.unwrap()["arcane signet"].len(), PER_CARD);
        // A split card found by its first half, as the usual search finds it.
        assert_eq!(wide(&http, &base, "Arcane Signet // Something Else", "CARD").await.unwrap().len(), 90);
    }

    #[tokio::test]
    async fn offers_every_card_back_not_just_the_first_forty() {
        // 60 backs, each a Drive-shaped id: all come back, in MPC Autofill's order.
        let ids: Vec<String> = (0..60).map(|i| format!("1BackBackBackBackBack{i:04}")).collect();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let listed = ids.clone();
        let app = axum::Router::new()
            .route("/2/sources/", axum_get(|| async { Json(json!({"results": {"1": {"pk": 1}}})) }))
            .route("/2/cardbacks/", post(move || async move { Json(json!({ "cardbacks": listed })) }))
            .route(
                "/2/cards/",
                post(|Json(b): Json<Value>| async move {
                    let mut results = serde_json::Map::new();
                    for id in b["cardIdentifiers"].as_array().unwrap() {
                        results.insert(id.as_str().unwrap().into(), json!({"name": "Proxy The Gathering", "sourceVerbose": "JuxT Cardbacks", "dpi": 1210, "sourceType": "Google Drive"}));
                    }
                    Json(json!({"results": results}))
                }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let backs = cardbacks(&crate::routes::http_client(), &base).await.unwrap();
        assert_eq!(backs.len(), 60);
        assert_eq!(backs.iter().map(|b| b.id.clone()).collect::<Vec<_>>(), ids);
    }

    #[tokio::test]
    async fn finds_images_by_name_ranks_them_and_caches_the_answer() {
        let (base, searches) = fake().await;
        let http = crate::routes::http_client();
        let cards = vec!["Sol Ring".to_string(), "  sol   RING ".to_string(), "Unknown Card".to_string(), "Fire // Ice".to_string()];
        let v = answer(&http, &base, &cards, &["Treasure".to_string(), "Sol Ring".to_string()], true).await.unwrap();
        let sol = v["cards"]["Sol Ring"].as_array().unwrap();
        assert_eq!(sol.iter().map(|i| i["id"].as_str().unwrap()).collect::<Vec<_>>(), [SOL, SOL2], "ranked as mpcfill gave them; a bad id is dropped");
        assert_eq!(sol[0]["name"], "Sol Ring (Dom).png");
        assert_eq!(sol[0]["source"], "MrTeferi");
        assert_eq!(sol[0]["dpi"], 1200);
        assert_eq!(v["cards"]["sol   RING"].as_array().unwrap().len(), 2, "the same search key answers both spellings");
        assert_eq!(v["cards"]["Unknown Card"], json!([]));
        assert_eq!(v["cards"]["Fire // Ice"][0]["id"], SOL2, "a split card falls back to its first half");
        assert_eq!(v["cardbacks"][0]["id"], BACK);
        assert_eq!(v["tokens"]["Treasure"][0]["id"], SOL2, "a token is searched as a token");
        assert_eq!(v["tokens"]["Sol Ring"], json!([]), "a card's name finds no token");
        assert_eq!(v["source"], "MPC Autofill (mpcfill.com)");
        assert_eq!(searches.load(Ordering::SeqCst), 2, "one search for the cards, one for the tokens");
        answer(&http, &base, &cards[..2], &["Treasure".to_string()], false).await.unwrap();
        assert_eq!(searches.load(Ordering::SeqCst), 2, "a repeat comes from the cache");
        answer(&http, &base, &cards[2..3], &[], false).await.unwrap();
        assert_eq!(searches.load(Ordering::SeqCst), 3, "no image isn't kept: it's asked again");
    }

    #[test]
    fn an_automatic_pick_is_the_sharpest_card_as_printed_in_mpc_autofills_order() {
        let img = |id: &str, name: &str, dpi: u32, tags: &[&str]| Image {
            id: id.into(),
            name: name.into(),
            source: "s".into(),
            dpi: Some(dpi),
            size: Some(if name.contains("Gundam") { 99 } else { 1 }),
            ext: None,
            tags: tags.iter().map(|t| t.to_string()).collect(),
        };
        let list = vec![
            img("a", "Treasure (Gundam)", 1210, &[]),
            img("b", "Treasure (Scan)", 1200, &[UPSCALED_TAG]),
            img("c", "Treasure (Rachta Lin)", 800, &[]),
            img("d", "Treasure (Andrew Mar)", 1200, &[]),
            img("e", "Treasure (Mark Behm)", 1200, &[]),
            img("f", "Treasure", 1200, &["AI Art"]),
        ];
        let order: Vec<&str> = best_first(&list).iter().map(|i| i.id.as_str()).collect();
        assert_eq!(order, ["d", "e", "c", "b", "a", "f"], "sharpest first in MPC Autofill's order, an upscaled scan as 600, other art last");
        assert!(!img("x", "Customs Depot", 1200, &[]).odd());
    }

    #[tokio::test]
    async fn refuses_bad_names() {
        let http = crate::routes::http_client();
        let long = "x".repeat(NAME_MAX + 1);
        assert!(matches!(answer(&http, "http://127.0.0.1:9", &[long], &[], false).await, Err(AppError::BadRequest(_))));
        assert!(matches!(answer(&http, "http://127.0.0.1:9", &[" ".into()], &[], false).await, Err(AppError::BadRequest(_))));
        let many: Vec<String> = (0..=MAX_NAMES).map(|i| format!("Card {i}")).collect();
        assert!(matches!(answer(&http, "http://127.0.0.1:9", &many, &[], false).await, Err(AppError::BadRequest(_))), "refused before any request");
        let repeats = vec!["Card".to_string(); 2 * MAX_NAMES + 1];
        assert!(matches!(answer(&http, "http://127.0.0.1:9", &repeats, &[], false).await, Err(AppError::BadRequest(_))));
        let (half_cards, half_tokens): (Vec<String>, Vec<String>) = ((0..MAX_NAMES / 2 + 1).map(|i| format!("Card {i}")).collect(), (0..MAX_NAMES / 2 + 1).map(|i| format!("Token {i}")).collect());
        assert!(matches!(answer(&http, "http://127.0.0.1:9", &half_cards, &half_tokens, false).await, Err(AppError::BadRequest(_))), "cards and tokens count together");
    }
}
