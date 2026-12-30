//! Sharing: a handle for a profile (`/u/<handle>`), decks shared by link (`/d/<token>`) or on the
//! profile, research notes shared the same way (`/r/<token>`, `sharing/research.rs`), and the
//! collection's card list, and the shopping list's cards as "looking for" (`sharing/wants.rs`), with a
//! signed-in comparison against them. Everything starts private; only what its owner shares
//! is served, and only through the projections here. They never carry prices paid, notes,
//! containers, proxies, ownership counts, plans, games, playgroups or account details (the Google
//! display name and email included). A deck's description is the exception its owner writes for
//! exactly this: it shows on the deck's page, escaped, and nowhere else. A deck's printings are
//! the ones the deck names (an import's), else a paper printing; the owner's own copies name
//! one only when they share their collection on a profile, and a proxy never does. A deck
//! page also shows what's worked out from the list (legality, the stored bracket check, stats,
//! market value) and, when the owner turns it on, its plan's simulated win rates for the lists
//! it and its listed configurations stand for, nothing else from the plan.
pub(crate) mod browse;
#[cfg(test)]
mod browse_tests;
pub(crate) mod cli;
mod html;
mod pages;
mod people;
mod report;
mod want_sources;
mod research;
pub(crate) mod wants;
#[cfg(test)]
mod tests;

use crate::auth::CurrentUser;
use crate::decks::{Board, DeckCard, PrintRef};
use crate::error::{AppError, AppResult};
use crate::limits::{ClientAddress, address_key};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::collections::HashMap;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/me/sharing", get(get_sharing).put(put_sharing))
        .route("/api/me/sharing/decks", post(share_all))
        .route("/api/me/sharing/public-default", post(answer_public_default))
        .route("/api/public/decks/{token}", get(api_deck))
        // The deck's and the profile's pages in the app, and the people Browse lists.
        .route("/api/public/decks/{token}/page", get(pages::deck))
        .route("/api/public/people", get(people::list))
        .route("/api/public/people/{handle}", get(pages::profile))
        .route("/api/public/browse", get(browse::list))
        .route("/u", get(lookup))
        .route("/u/{handle}", get(html::profile))
        .route("/u/{handle}/collection", get(html::collection))
        .route("/u/{handle}/collection.txt", get(collection_text))
        .route("/u/{handle}/collection.csv", get(collection_csv))
        .route("/u/{handle}/wants", get(wants::page))
        .route("/u/{handle}/wants.txt", get(wants::download))
        .route("/api/sharing/wants/{handle}/owned", get(wants::owned_route))
        .route("/api/sharing/wants/{handle}/pending", axum::routing::put(wants::pending_route))
        .route("/api/sharing/compare/{handle}", get(wants::compare_route))
        .route("/d/{token}", get(html::deck))
        // Before the downloads: a fixed part of a path wins over `{file}`.
        .route("/d/{token}/report", get(report::deck_form))
        .route("/u/{handle}/report", get(report::profile_form))
        .route("/print/s/{token}/report", get(report::print_form))
        .route("/report", post(report::submit).layer(axum::extract::DefaultBodyLimit::max(16 * 1024)))
        .route("/d/{token}/{file}", get(download))
        .route("/r/{token}", get(research::note))
        .route("/r/{token}/{deck}", get(research::deck))
        .route("/r/{token}/{deck}/{file}", get(research::download))
        // The owner's note pages in the app, from the same computations as `/r/`.
        .route("/api/research/{id}/view", get(research::owner_note))
        .route("/api/research/{id}/view/{deck}", get(research::owner_deck))
        .route("/api/research-plans", get(research::owner_plans))
}

/// Only these GET APIs bypass view-as resolution: their output has no account context.
pub fn is_public_api(path: &str) -> bool {
    path == "/api/public/browse"
        || path == "/api/public/people"
        || path.strip_prefix("/api/public/people/").is_some_and(|h| !h.is_empty() && !h.contains('/'))
        || path.strip_prefix("/api/public/decks/").is_some_and(|t| valid_token(t.strip_suffix("/page").unwrap_or(t)))
        // A shared print project (print.rs `shared`): its token is 32 hex digits.
        || path.strip_prefix("/api/public/print/").is_some_and(|t| (1..=64).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// A deck's share token: 24 hex digits of a random UUID (about 92 random bits; the migration's
/// tokens for existing decks are 20 random hex digits, 80 bits).
pub fn new_token() -> String {
    crate::util::random_token()[..24].to_string()
}

pub(crate) fn valid_token(s: &str) -> bool {
    (16..=40).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub(crate) use crate::moderation::text::public as public_text;

pub const VISIBILITIES: [&str; 3] = ["private", "link", "public"];

pub fn visibility(v: &str) -> AppResult<&str> {
    VISIBILITIES.iter().copied().find(|x| *x == v).ok_or_else(|| AppError::bad("visibility is private, link or public"))
}

/// SQL that is true for a deck `d` and its owner `u` when the deck is **listed publicly**: shown
/// in Browse and on its commander's and precon's pages, in the sitemap, and open to search
/// engines. Every listing and every "may this be indexed" question goes through this one
/// condition (or [`deck_listed`], which is the same thing for one deck), so they cannot disagree.
///
/// A listed deck is public, live, not taken down by an admin (`moderation.rs`) and has its
/// share token; its owner's account is not turned
/// off, has a handle (a listing names its builder, and until an account has one its public decks
/// are public by link only), and has taken on the new meaning of "public"
/// (`users.public_listed_at`, migration 0083): accounts made since public-by-default have it from
/// sign-up, older accounts once their owner answers the prompt. Without it a public deck keeps
/// the old meaning: on its owner's profile, by its link, `noindex`, and nowhere else.
pub(crate) const LISTED: &str = "d.visibility = 'public' AND d.archived = 0 AND d.share_token IS NOT NULL AND d.taken_down_at IS NULL \
     AND u.disabled_at IS NULL AND u.guest = 0 AND u.handle IS NOT NULL AND u.public_listed_at IS NOT NULL";

/// Whether this deck is listed publicly ([`LISTED`]). An unknown deck is not.
pub(crate) async fn deck_listed(pool: &SqlitePool, deck_id: &str) -> AppResult<bool> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT EXISTS(SELECT 1 FROM decks d JOIN users u ON u.id = d.owner_id WHERE d.id = ? AND {LISTED})")))
        .bind(deck_id)
        .fetch_one(pool)
        .await?)
}

/// The account takes on the new meaning of "public" from now: its public decks are listed
/// ([`LISTED`]). Kept if already set, so the first time stays on record. For an account's owner
/// answering the one-time prompt; new accounts get it at sign-up (`auth.rs`).
#[allow(dead_code)] // The prompt that calls this is its own change.
pub(crate) async fn list_publicly(pool: &SqlitePool, user: &str) -> AppResult<()> {
    sqlx::query("UPDATE users SET public_listed_at = COALESCE(public_listed_at, ?) WHERE id = ?").bind(now()).bind(user).execute(pool).await?;
    Ok(())
}

/// What an account's new decks start as, whether its public decks are listed publicly
/// ([`LISTED`]'s `public_listed_at`), and whether it has a handle (and so a profile).
pub(crate) async fn new_deck_visibility(db: impl sqlx::SqliteExecutor<'_>, user: &str) -> AppResult<(String, bool, bool)> {
    Ok(sqlx::query_as("SELECT new_deck_visibility, public_listed_at IS NOT NULL, handle IS NOT NULL FROM users WHERE id = ?").bind(user).fetch_one(db).await?)
}

/// The less visible of two visibilities (private, then link, then public).
pub(crate) fn less_visible<'a>(a: &'a str, b: &'a str) -> &'a str {
    let rank = |v: &str| VISIBILITIES.iter().position(|x| *x == v).unwrap_or(0);
    if rank(b) < rank(a) { b } else { a }
}

/// A visibility in words, mid-sentence: "public", "link only", "private".
pub(crate) fn visibility_words(v: &str) -> &'static str {
    match v {
        "public" => "public",
        "link" => "link only",
        _ => "private",
    }
}

/// One sentence on who can see a deck of this visibility, for text that stages or reports a new
/// deck (an assistant's `save_deck`). For a public deck it says the most it can be seen: the
/// profile only for an account with a handle, and Browse and search engines, as what can happen,
/// only for an account whose public decks are listed.
pub(crate) fn who_can_see(visibility: &str, listed: bool, handle: bool) -> &'static str {
    match (visibility, listed, handle) {
        ("public", true, true) => "Public. Anyone can see it: it is on your profile, and can be listed in Browse and found by search engines.",
        ("public", true, false) => "Public. Anyone with its link can see it; once you pick a handle it is on your profile, and can be listed in Browse and found by search engines.",
        ("public", false, true) => "Public. Anyone with its link can see it, and it is listed on your profile.",
        ("public", false, false) => "Public. Anyone with its link can see it; once you pick a handle it is listed on your profile.",
        ("link", ..) => "Link only. Anyone who has its link can see it, and it isn't listed anywhere.",
        _ => "Private. Only you can see it.",
    }
}

/// Handles that would read as Yama itself, or as a page.
const RESERVED: [&str; 20] = [
    "admin", "administrator", "api", "about", "help", "support", "yama", "official", "staff", "moderator", "mod", "me", "new",
    "settings", "precons", "privacy", "tos", "terms", "null", "undefined",
];

/// A handle as typed: an optional leading @, then 3 to 30 of a-z, 0-9, - and _, starting with a
/// letter and not ending in - or _. Stored lowercase.
pub fn parse_handle(raw: &str) -> AppResult<String> {
    let h = raw.trim().trim_start_matches('@').to_ascii_lowercase();
    let shape = (3..=30).contains(&h.len())
        && h.starts_with(|c: char| c.is_ascii_lowercase())
        && !h.ends_with(['-', '_'])
        && h.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_');
    if !shape {
        return Err(AppError::bad("a handle is 3 to 30 letters, digits, - or _, starting with a letter"));
    }
    if RESERVED.contains(&h.as_str()) {
        return Err(AppError::bad("that handle is reserved; pick another"));
    }
    Ok(h)
}

// ── the owner's settings ───────────────────────────────────────────────────

#[derive(Serialize, Default)]
struct DeckCounts {
    private: i64,
    link: i64,
    public: i64,
}

#[derive(Serialize)]
struct Sharing {
    handle: Option<String>,
    new_deck_visibility: String,
    collection_public: bool,
    /// The shopping list's cards on the profile, as "looking for" (`/u/<handle>/wants`).
    wants_public: bool,
    wants_include_pending: bool,
    /// Shared decks show their plan's simulated win rates.
    share_lab_results: bool,
    /// When the account's public decks became listed publicly ([`LISTED`]); null for an account
    /// from before public-by-default whose owner hasn't answered the prompt.
    public_listed_at: Option<String>,
    /// Live decks by visibility.
    decks: DeckCounts,
}

async fn sharing(pool: &SqlitePool, user: &str) -> AppResult<Sharing> {
    let (handle, new_deck_visibility, collection_public, wants_public, wants_include_pending, share_lab_results, public_listed_at): (Option<String>, String, bool, bool, bool, bool, Option<String>) =
        sqlx::query_as("SELECT handle, new_deck_visibility, collection_public, wants_public, wants_include_pending, share_lab_results, public_listed_at FROM users WHERE id = ?")
            .bind(user)
            .fetch_one(pool)
            .await?;
    let mut decks = DeckCounts::default();
    let rows: Vec<(String, i64)> =
        sqlx::query_as("SELECT visibility, COUNT(*) FROM decks WHERE owner_id = ? AND archived = 0 GROUP BY visibility")
            .bind(user)
            .fetch_all(pool)
            .await?;
    for (v, n) in rows {
        match v.as_str() {
            "link" => decks.link = n,
            "public" => decks.public = n,
            _ => decks.private = n,
        }
    }
    Ok(Sharing { handle, new_deck_visibility, collection_public, wants_public, wants_include_pending, share_lab_results, public_listed_at, decks })
}

async fn get_sharing(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Sharing>> {
    Ok(Json(sharing(&st.pool, &user.id).await?))
}

#[derive(Deserialize)]
struct SharingUpdate {
    /// A new handle; null removes it (and with it the profile).
    #[serde(default, deserialize_with = "crate::util::double_option")]
    handle: Option<Option<String>>,
    new_deck_visibility: Option<String>,
    collection_public: Option<bool>,
    wants_public: Option<bool>,
    wants_include_pending: Option<bool>,
    share_lab_results: Option<bool>,
}

/// Give `user` the handle they chose, as typed, or with none take theirs away (and with it the
/// profile). Refuses one that is badly shaped, reserved, filtered or someone else's.
async fn set_handle(conn: &mut sqlx::SqliteConnection, user: &str, chosen: Option<&str>) -> AppResult<()> {
    let handle = chosen.map(parse_handle).transpose()?;
    if let Some(h) = &handle {
        // The public text filter's words (`moderation/text.rs`): a handle is public by
        // nature. Checked when one is chosen, not when one is looked up (`parse_handle`), so
        // a handle someone already has keeps working and they can keep it.
        let mine: Option<String> = sqlx::query_scalar("SELECT handle FROM users WHERE id = ?").bind(user).fetch_one(&mut *conn).await?;
        if mine.as_deref() != Some(h.as_str()) && !crate::moderation::text::handle_ok(h) {
            return Err(AppError::bad("that handle can't be used; pick another"));
        }
        let taken: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE handle = ? AND id <> ?").bind(h).bind(user).fetch_optional(&mut *conn).await?;
        if taken.is_some() {
            return Err(AppError::Conflict("That handle is taken. Pick another.".into()));
        }
    }
    let res = sqlx::query("UPDATE users SET handle = ? WHERE id = ?").bind(&handle).bind(user).execute(&mut *conn).await;
    if let Err(sqlx::Error::Database(e)) = &res
        && e.is_unique_violation()
    {
        return Err(AppError::Conflict("That handle is taken. Pick another.".into()));
    }
    res?;
    Ok(())
}

async fn put_sharing(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<SharingUpdate>) -> AppResult<Json<Sharing>> {
    if let Some(v) = &body.new_deck_visibility {
        visibility(v)?;
    }
    if let Some(h) = &body.handle {
        let mut conn = st.pool.acquire().await?;
        set_handle(&mut conn, &user.id, h.as_deref().map(str::trim).filter(|h| !h.is_empty())).await?;
    }
    if let Some(v) = &body.new_deck_visibility {
        sqlx::query("UPDATE users SET new_deck_visibility = ? WHERE id = ?").bind(v).bind(&user.id).execute(&st.pool).await?;
    }
    if let Some(c) = body.share_lab_results {
        sqlx::query("UPDATE users SET share_lab_results = ? WHERE id = ?").bind(c).bind(&user.id).execute(&st.pool).await?;
    }
    if let Some(c) = body.collection_public {
        sqlx::query("UPDATE users SET collection_public = ? WHERE id = ?").bind(c).bind(&user.id).execute(&st.pool).await?;
    }
    if let Some(c) = body.wants_public {
        sqlx::query("UPDATE users SET wants_public = ? WHERE id = ?").bind(c).bind(&user.id).execute(&st.pool).await?;
    }
    if let Some(c) = body.wants_include_pending {
        sqlx::query("UPDATE users SET wants_include_pending = ? WHERE id = ?").bind(c).bind(&user.id).execute(&st.pool).await?;
    }
    Ok(Json(sharing(&st.pool, &user.id).await?))
}

#[derive(Deserialize)]
struct ShareAll {
    visibility: String,
}

/// Every live deck at once, e.g. "Make all my decks public".
async fn share_all(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<ShareAll>) -> AppResult<Json<Sharing>> {
    let v = visibility(&body.visibility)?;
    let mut tx = st.pool.begin().await?;
    set_live_decks(&mut tx, &user.id, v).await?;
    tx.commit().await?;
    Ok(Json(sharing(&st.pool, &user.id).await?))
}

/// One deck to a visibility, with a share token if it has none. The caller checks whose deck it
/// is. A deck an admin took down stays private until an admin restores it (`moderation.rs`).
pub(crate) async fn set_deck(conn: &mut sqlx::SqliteConnection, id: &str, v: &str) -> AppResult<()> {
    if v != "private" {
        crate::moderation::refuse_if_taken_down(&mut *conn, id).await?;
    }
    sqlx::query("UPDATE decks SET visibility = ?, share_token = COALESCE(share_token, ?), updated_at = ? WHERE id = ?")
        .bind(v)
        .bind(new_token())
        .bind(now())
        .bind(id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Every live deck of `owner` to one visibility, each with a share token of its own.
async fn set_live_decks(conn: &mut sqlx::SqliteConnection, owner: &str, v: &str) -> AppResult<()> {
    // A deck an admin took down stays private (`moderation.rs`). The token is worked out for each
    // row, as the migration that added tokens did: 24 hex digits, like `new_token`.
    sqlx::query("UPDATE decks SET visibility = ?, share_token = COALESCE(share_token, lower(hex(randomblob(12)))), updated_at = ? WHERE owner_id = ? AND archived = 0 AND taken_down_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM decks m WHERE m.id = decks.parent_id AND m.taken_down_at IS NOT NULL)")
        .bind(v)
        .bind(now())
        .bind(owner)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

#[derive(Deserialize)]
struct PublicDefaultAnswer {
    /// What the account's new decks start as from now on: private, link or public.
    new_decks: String,
    /// What happens to the decks it already has: "keep" changes none of them, "public" makes
    /// every live deck public (only with `new_decks` public: the tick under "yes"), "link" turns
    /// its public decks into link-only ones so none of them is listed. Required: keeping lists
    /// the account's public decks, so it has to be said, never assumed.
    existing: String,
    /// How many live public decks the person was shown when they answered. If the account has
    /// another number by now (a deck shared on another device meanwhile), the answer is refused
    /// rather than applied to decks they weren't told about.
    public_decks: i64,
}

/// The answer to the one-time question "Yama decks are now public by default. Make yours
/// public?", asked of accounts from before public-by-default (`public_listed_at` NULL).
///
/// Whatever the answer, the account takes on the new meaning of "public" from now ([`LISTED`]):
/// the question explained it and offered link only. The answer sets what new decks start as.
/// Existing decks change only when the answer says so in `existing`; without it none does.
/// Asked once: when the account has already answered (or was made after the change) this
/// changes nothing and says so (409), so a request sent again, or a second device answering
/// later, can't undo what the owner has chosen since, and isn't told its answer was taken.
async fn answer_public_default(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<PublicDefaultAnswer>) -> AppResult<Json<Sharing>> {
    let new_decks = visibility(&body.new_decks)?;
    let existing = match body.existing.as_str() {
        "keep" => "keep",
        "link" => "link",
        "public" if new_decks == "public" => "public",
        "public" => return Err(AppError::bad("existing decks become public only when new decks are public")),
        _ => return Err(AppError::bad("existing is keep, public or link")),
    };
    // Immediate, so two answers at once can't both find the question open.
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let asked = sqlx::query("UPDATE users SET new_deck_visibility = ?, public_listed_at = ? WHERE id = ? AND public_listed_at IS NULL")
        .bind(new_decks)
        .bind(now())
        .bind(&user.id)
        .execute(&mut *tx)
        .await?
        .rows_affected()
        == 1;
    if !asked {
        return Err(AppError::Conflict("You've already answered this, perhaps on another device. Sharing settings show what your decks start as now.".into()));
    }
    let public_now: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM decks WHERE owner_id = ? AND archived = 0 AND visibility = 'public'")
        .bind(&user.id)
        .fetch_one(&mut *tx)
        .await?;
    if public_now != body.public_decks {
        // Dropping the transaction leaves the question open.
        return Err(AppError::Conflict("Your decks changed since this question opened. Open it again to see them as they are now.".into()));
    }
    match existing {
        "public" => set_live_decks(&mut tx, &user.id, "public").await?,
        // The live decks the question counted. A deleted deck is never shared or listed and
        // nothing brings one back, so it is left as it was.
        "link" => {
            sqlx::query("UPDATE decks SET visibility = 'link', updated_at = ? WHERE owner_id = ? AND archived = 0 AND visibility = 'public'")
                .bind(now())
                .bind(&user.id)
                .execute(&mut *tx)
                .await?;
        }
        _ => {}
    }
    tx.commit().await?;
    Ok(Json(sharing(&st.pool, &user.id).await?))
}

// ── public projections ─────────────────────────────────────────────────────

#[derive(Deserialize)]
struct Lookup {
    #[serde(default)]
    handle: String,
}

/// The landing page's "look up a profile" form without JavaScript: `/u?handle=@saget`.
async fn lookup(axum::extract::Query(q): axum::extract::Query<Lookup>) -> axum::response::Redirect {
    match parse_handle(&q.handle) {
        Ok(h) => axum::response::Redirect::to(&format!("/u/{h}")),
        Err(_) => axum::response::Redirect::to("/"),
    }
}

fn limit(st: &AppState, address: &ClientAddress) -> AppResult<()> {
    st.limits.public_precons.check(&address_key(address.0))
}

/// A sharer, as the public sees them: their handle, if they picked one. Disabled accounts share
/// nothing.
#[derive(sqlx::FromRow, Clone)]
pub(crate) struct Sharer {
    id: String,
    pub(crate) handle: Option<String>,
    collection_public: bool,
    wants_public: bool,
    wants_include_pending: bool,
}

async fn sharer_by_handle(pool: &SqlitePool, handle: &str) -> AppResult<Sharer> {
    let Ok(handle) = parse_handle(handle) else { return Err(AppError::NotFound("profile")) };
    sqlx::query_as("SELECT id, handle, collection_public, wants_public, wants_include_pending FROM users WHERE handle = ? AND disabled_at IS NULL")
        .bind(handle)
        .fetch_optional(pool)
        .await?
        .ok_or(AppError::NotFound("profile"))
}

#[derive(Serialize, Clone)]
pub(crate) struct SharedCard {
    pub(crate) name: String,
    pub(crate) qty: i64,
    pub(crate) board: Board,
    pub(crate) type_line: Option<String>,
    pub(crate) cmc: f64,
    #[serde(skip)]
    pub(crate) layout: Option<String>,
    pub(crate) image: Option<String>,
    pub(crate) printing: Option<PrintRef>,
    /// The copies at printings of their own, for the deck's market value at these printings: the
    /// printing the list names, else the owner's real copies when their collection is shared
    /// (`decks::line_pieces`); the rest count at the cheapest printing. Never sent.
    #[serde(skip)]
    pub(crate) pieces: Vec<crate::deck_prices::Piece>,
}

/// One of a deck's shared configurations, for the switcher on its page.
#[derive(Serialize, Clone)]
pub(crate) struct SharedLink {
    pub(crate) token: String,
    pub(crate) label: String,
    pub(crate) current: bool,
}

#[derive(Clone)]
pub(crate) struct SharedDeck {
    /// Listed publicly ([`LISTED`]): its page may be indexed by search engines and is in the
    /// sitemap. A deck shared by link, and a public deck of an account that hasn't taken on the
    /// new meaning of "public", is not.
    pub(crate) listed: bool,
    pub(crate) sharer: Sharer,
    pub(crate) name: String,
    pub(crate) token: String,
    pub(crate) bracket: Option<i64>,
    /// What the owner wrote about the deck, for anyone who can see it. The one piece of free
    /// text a shared deck carries besides its name; a version's note never is.
    pub(crate) description: Option<String>,
    pub(crate) updated_at: String,
    pub(crate) commanders: Vec<String>,
    pub(crate) color_identity: String,
    pub(crate) art: Option<(String, Option<String>, String)>,
    pub(crate) cards: Vec<SharedCard>,
    /// This deck and the public decks in its configuration group, main deck first.
    pub(crate) configurations: Vec<SharedLink>,
    /// The main deck of its configuration group: this deck, or the one it's a configuration of.
    pub(crate) main_id: String,
    pub(crate) version_id: Option<String>,
    pub(crate) list: Vec<DeckCard>,
    /// The plan states this deck and its listed configurations stand for, with each deck's id,
    /// this deck's first: only their simulated results can be shown.
    pub(crate) states: Vec<(String, String)>,
}

/// What the deck page says about a shared deck beyond its list, as the app's deck page does:
/// legality, Game Changers, the stored bracket check, stats, market value and the plan's newest
/// paired lab run. All of it read from what's stored; viewing never starts a check or a run.
pub(crate) struct SharedDetails {
    pub(crate) validation: crate::decks::Validation,
    pub(crate) game_changers: Option<Vec<String>>,
    pub(crate) reserved_list: Option<Vec<String>>,
    pub(crate) check: Option<crate::deck_checks::CheckResult>,
    /// The deck analysis (power level, vectors, themes) from the list and its stored check, as
    /// the deck page shows it; None only for an empty list.
    pub(crate) analysis: Option<crate::analysis::DeckAnalysis>,
    /// The commander's public record over every list recorded under it (/commanders).
    pub(crate) commander: Option<crate::public_commanders::Record>,
    pub(crate) stats: crate::deck_stats::DeckStats,
    /// The list at the cheapest printings, and at the printings this page shows for its cards
    /// (basis "shared": nothing the page doesn't already show).
    pub(crate) singles: crate::deck_prices::SinglesValue,
    pub(crate) printings: crate::deck_prices::PrintingsValue,
    /// Each card's facts, the mana it makes, its cheapest printing and the prices of the
    /// printings shown, for the page's lines.
    pub(crate) info: HashMap<String, crate::cards::Card>,
    pub(crate) produced: HashMap<String, Option<String>>,
    pub(crate) cheapest: HashMap<String, crate::deck_prices::Cheapest>,
    pub(crate) shown_prices: crate::deck_prices::PrintingPrices,
    /// The run and the plan's key, when the plan has a paired run with a list this deck or a
    /// listed configuration stands for.
    pub(crate) sim: Option<(crate::lab::RunListItem, String)>,
    /// This deck's cards are the plan's current list for the state it stands for, so its result
    /// may be called "this list". A label alone doesn't make it so.
    pub(crate) sim_matches: bool,
    /// The states whose deck (this one or a listed configuration) has the plan's current list
    /// for it: the only results shown, in `states` order.
    pub(crate) sim_states: Vec<String>,
    /// The state this deck stands for in that plan.
    pub(crate) sim_current: Option<String>,
}

/// Commander and main deck as (name, is commander, copies), sorted, for comparing a deck with a
/// plan list: the same cards with a different commander are a different list.
fn list_key<'a>(cards: impl Iterator<Item = (&'a str, i64, &'a str)>) -> Vec<(String, bool, i64)> {
    let mut m: HashMap<(String, bool), i64> = HashMap::new();
    for (name, qty, board) in cards {
        if board != "side" {
            *m.entry((name.to_lowercase(), board == "commander")).or_default() += qty;
        }
    }
    let mut v: Vec<_> = m.into_iter().map(|((n, c), q)| (n, c, q)).collect();
    v.sort();
    v
}

/// The plan state a deck stands for: a main deck is "now"; a configuration labelled "stock" is
/// "stock", "after prints" is "after", and another label the state of the same name.
fn plan_state(configuration: Option<&str>) -> String {
    match configuration.map(|c| c.trim().to_lowercase()) {
        None => "now".into(),
        Some(c) if c == "after prints" || c == "after" => "after".into(),
        // "now" is the main deck's alone: a configuration labelled so never stands for it.
        Some(c) if c == "now" => "configuration-now".into(),
        Some(c) => c.split_whitespace().collect::<Vec<_>>().join("-"),
    }
}

pub(crate) async fn shared_details(pool: &SqlitePool, d: &SharedDeck) -> AppResult<SharedDetails> {
    let info = crate::decks::card_info(pool, &d.list).await?;
    let check = match &d.version_id {
        Some(v) => crate::deck_checks::view(pool, Some(v), false).await?.result,
        None => None,
    };
    let cheapest = crate::deck_prices::cheapest_for(pool, &d.list.iter().map(|c| c.oracle_id.as_str()).collect::<Vec<_>>()).await?;
    let prices = crate::deck_prices::as_prices(&cheapest);
    // `cards` is `list` as the page shows it, card for card.
    let want = crate::deck_prices::wanted(d.list.iter().zip(&d.cards).map(|(l, c)| (l.oracle_id.as_str(), c.pieces.as_slice())));
    let shown = crate::deck_prices::printing_prices(pool, &want).await?;
    let printings = crate::deck_prices::at_printings(d.list.iter().zip(&d.cards).map(|(l, c)| (c.qty, &c.board, l.oracle_id.as_str(), c.pieces.as_slice())), &shown, &prices, "shared");
    // Only when the owner chose to show them (Sharing).
    let shares_lab: bool = sqlx::query_scalar("SELECT share_lab_results FROM users WHERE id = ?").bind(&d.sharer.id).fetch_one(pool).await?;
    // A deck's own plan comes first: a configuration linked to its own plan is that plan's "now"
    // list, and its siblings (lists of the main deck's plan) have no part in it. Otherwise the
    // main deck's plan, with this deck and its listed configurations as its states.
    let this_id = d.states.first().map(|s| s.1.clone()).unwrap_or_else(|| d.main_id.clone());
    let plan_of = |deck: String| async move {
        if !shares_lab {
            return Ok::<Option<String>, sqlx::Error>(None);
        }
        sqlx::query_scalar("SELECT key FROM plan_decks WHERE owner_id = ? AND deck_id = ? AND status <> 'archived' ORDER BY sort LIMIT 1")
            .bind(&d.sharer.id)
            .bind(deck)
            .fetch_optional(pool)
            .await
    };
    let own = if this_id != d.main_id { plan_of(this_id.clone()).await? } else { None };
    let (key, states): (Option<String>, Vec<(String, String)>) = match own {
        Some(k) => (Some(k), vec![("now".into(), this_id.clone())]),
        None => (plan_of(d.main_id.clone()).await?, d.states.clone()),
    };
    // Each listed deck's result shows only when its cards are the plan's current list for the
    // state it stands for.
    // The plan's newest paired run, then each listed deck's result only when its cards are the
    // plan's current list for its state and that list was current when the run was made: runs
    // don't keep their inputs, so a list changed or brought back since never borrows the numbers.
    let run = match &key {
        Some(key) => crate::lab::paired_for_plan(pool, &d.sharer.id, key).await?,
        None => None,
    };
    let mut sim_states = Vec::new();
    // Whether this deck (the first of `states`) matched, not just some deck with its label.
    let mut sim_matches = false;
    if let (Some(key), Some(run)) = (&key, &run) {
        let board = |b: &Board| match b {
            Board::Commander => "commander",
            Board::Main => "main",
            Board::Side => "side",
        };
        for (i, (state, deck_id)) in states.iter().enumerate() {
            // Two listed decks standing for the same list can't both be it: show neither.
            if states.iter().filter(|(s, _)| s == state).count() > 1 {
                continue;
            }
            let plan_list: Option<(String, String)> = sqlx::query_as(
                // updated_at: when this list last became current or changed (import.rs).
                "SELECT s.cards, s.updated_at FROM plan_states s JOIN plan_decks p ON p.id = s.plan_deck_id
                 WHERE p.owner_id = ? AND p.key = ? AND s.state = ? AND s.current = 1",
            )
            .bind(&d.sharer.id)
            .bind(key)
            .bind(state)
            .fetch_optional(pool)
            .await?;
            let Some((cards, since)) = plan_list else { continue };
            // The runner writes its own timestamp format; an unreadable one proves nothing.
            let at = |t: &str| {
                chrono::DateTime::parse_from_rfc3339(t)
                    .map(|d| d.to_utc())
                    .or_else(|_| chrono::NaiveDateTime::parse_from_str(t, "%Y-%m-%dT%H:%M:%S%.f").map(|n| n.and_utc()))
                    .ok()
            };
            if !matches!((at(&since), at(&run.run.created_at)), (Some(a), Some(b)) if a <= b) {
                continue;
            }
            let Ok(cards) = serde_json::from_str::<Vec<serde_json::Value>>(&cards) else { continue };
            let theirs = list_key(cards.iter().map(|c| {
                (c["name"].as_str().unwrap_or(""), c["qty"].as_i64().unwrap_or(1), c["board"].as_str().unwrap_or("main"))
            }));
            // This deck's cards are loaded already; a listed configuration's are its current list.
            let list = if *deck_id == this_id {
                d.list.clone()
            } else {
                let version: Option<String> = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(deck_id).fetch_optional(pool).await?.flatten();
                match version {
                    Some(v) => crate::decks::load_version_cards(pool, &v).await?,
                    None => vec![],
                }
            };
            if !theirs.is_empty() && theirs == list_key(list.iter().map(|c| (c.name.as_str(), c.qty, board(&c.board)))) {
                sim_states.push(state.clone());
                sim_matches |= i == 0;
            }
        }
    }
    let sim = match (key, run) {
        (Some(key), Some(run)) => run
            .paired
            .as_ref()
            .is_some_and(|p| p.variants.iter().any(|v| crate::lab::variant_state(&v.id, &key).is_some_and(|s| sim_states.contains(&s))))
            .then_some((run, key)),
        _ => None,
    };
    let reserved_list = crate::decks::reserved_list(&d.list, &info);
    let produced = crate::decks::produced_mana(pool, &d.list.iter().map(|c| c.oracle_id.as_str()).collect::<Vec<_>>()).await?;
    let facts = crate::analysis::facts_for(&d.list, &info, &produced);
    let entries: Vec<crate::analysis::Entry> = d.list.iter().map(|c| crate::analysis::Entry { card: c, facts: facts.get(&c.oracle_id) }).collect();
    let analysis = d.list.iter().any(|c| c.qty > 0).then(|| crate::analysis::analyze(&entries, check.as_ref(), &mut crate::analysis::Cache::default()));
    Ok(SharedDetails {
        validation: crate::decks::validate(&d.list, &info),
        game_changers: crate::decks::game_changers(&d.list, &info),
        reserved_list,
        check,
        analysis,
        commander: crate::public_commanders::record_for(pool, &d.list).await,
        stats: crate::deck_stats::stats(pool, &d.list, &info).await?,
        singles: crate::deck_prices::singles(&serde_json::to_value(&d.list).map_err(anyhow::Error::from)?, &prices),
        printings,
        info,
        produced,
        cheapest,
        shown_prices: shown,
        sim,
        sim_matches,
        sim_current: states.first().map(|s| s.0.clone()),
        sim_states,
    })
}

#[derive(sqlx::FromRow)]
struct DeckRow {
    id: String,
    owner_id: String,
    name: String,
    bracket: Option<i64>,
    description: Option<String>,
    updated_at: String,
    current_version_id: Option<String>,
    parent_id: Option<String>,
    visibility: String,
}

/// Whether a printing a deck names is fit to show on a public page or write into a download as
/// it stands. `deck_prints` holds what a client sent with the list, trimmed but never checked
/// against Yama's printings, and its owner may have sent anything: a line break or a comma there
/// would add rows to a download, and a leading `=` would be a formula in a spreadsheet. So only
/// a set code of letters and digits, a collector number without spaces, control characters or
/// the characters the list formats and CSV give meaning, and a finish Yama knows are used. A
/// printing that isn't is left out, and the card names the printing Yama would pick.
fn plain_print(p: &crate::deck_import::DeckPrint) -> bool {
    let plain_number = |n: &str| {
        !n.is_empty() && n.chars().all(|c| !c.is_control() && !c.is_whitespace() && !matches!(c, ',' | '"' | '(' | ')' | '[' | ']' | '*' | '^' | '<' | '>' | '&' | '=' | '+' | '@'))
    };
    !p.set_code.is_empty()
        && p.set_code.chars().all(|c| c.is_ascii_alphanumeric())
        && p.collector_number.as_deref().is_none_or(plain_number)
        && matches!(p.finish.as_str(), "nonfoil" | "foil" | "etched")
}

/// A deck shared by link or on a profile, by its token. Private, archived and unknown decks,
/// decks an admin took down and decks of disabled accounts are all the same "not found".
///
/// What its owner typed (the name, the description, configuration labels) comes back through
/// the public text filter (`moderation/text.rs`): its short list of slurs masked, and for a
/// public deck links taken out. A deck shared by link keeps its links.
pub(crate) async fn shared_deck(pool: &SqlitePool, token: &str) -> AppResult<SharedDeck> {
    if !valid_token(token) {
        return Err(AppError::NotFound("deck"));
    }
    let row: DeckRow = sqlx::query_as(
        "SELECT d.id, d.owner_id, d.name, d.bracket, d.description,
                COALESCE((SELECT v.created_at FROM deck_versions v WHERE v.id = d.current_version_id), d.created_at) AS updated_at,
                d.current_version_id, d.parent_id, d.visibility
         FROM decks d JOIN users u ON u.id = d.owner_id
         WHERE d.share_token = ? AND d.visibility IN ('link', 'public') AND d.archived = 0 AND d.taken_down_at IS NULL AND u.disabled_at IS NULL",
    )
    .bind(token)
    .fetch_optional(pool)
    .await?
    .ok_or(AppError::NotFound("deck"))?;
    let sharer: Sharer =
        sqlx::query_as("SELECT id, handle, collection_public, wants_public, wants_include_pending FROM users WHERE id = ?").bind(&row.owner_id).fetch_one(pool).await?;
    let mut list: Vec<DeckCard> = match &row.current_version_id {
        Some(v) => crate::decks::load_version_cards(pool, v).await?,
        None => vec![],
    };
    // A shared page names each card as Yama's card data does, by its oracle id, like everything
    // else it shows about the card. Saves check this now (`decks::checked_cards`); this covers a
    // list stored before they did. A card Yama's data no longer has keeps its stored name.
    let ids: Vec<&str> = list.iter().map(|c| c.oracle_id.as_str()).collect();
    let canonical: HashMap<String, String> = sqlx::query_as("SELECT oracle_id, name FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")
        .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();
    for c in &mut list {
        if let Some(name) = canonical.get(&c.oracle_id) {
            c.name.clone_from(name);
        }
    }
    let chosen = crate::deck_import::deck_prints(pool, &row.id).await?;
    // The owner's copies of just these cards (for the printing their exports name), each card's
    // facts, and the printings of cards with neither: one query each, however long the list.
    //
    // Which printing of a card someone owns is collection data, and the collection is shared
    // only when its owner turns that on and has a profile to show it on
    // (`users.collection_public` and a handle, as the collection page needs). Decks are public
    // by default now, so without that a shared deck is read as if its owner owned none of its
    // cards: the printing the deck names, else a paper printing. With it, their real copies
    // name the printing, as the shared collection page shows them; a proxy never does (sharing
    // never shows proxies), and neither does where a copy is filed: the copy is picked in one
    // fixed order, not by the deck's box. The owner's own deck page and exports (`decks.rs`)
    // are not this.
    let ids: Vec<&str> = list.iter().map(|c| c.oracle_id.as_str()).collect();
    let mut items: Vec<crate::collection::Item> = if sharer.collection_public && sharer.handle.is_some() {
        crate::collection::items_for_cards(pool, &row.owner_id, &ids).await?.into_iter().filter(|i| !i.proxy).collect()
    } else {
        vec![]
    };
    items.sort_by(|a, b| (&a.set_code, &a.collector_number, &a.finish).cmp(&(&b.set_code, &b.collector_number, &b.finish)));
    let mut by_oracle: HashMap<&str, Vec<&crate::collection::Item>> = HashMap::new();
    for i in &items {
        if let Some(o) = i.oracle_id.as_deref() {
            by_oracle.entry(o).or_default().push(i);
        }
    }
    type Info = (Option<String>, f64, Option<String>, Option<String>, String, Option<String>, Option<String>);
    let infos: HashMap<String, Info> = sqlx::query_as::<_, (String, Option<String>, f64, Option<String>, Option<String>, String, Option<String>, Option<String>)>(
        "SELECT oracle_id, type_line, cmc, layout, image_normal, color_identity, image_art_crop, artist FROM cards
          WHERE oracle_id IN (SELECT value FROM json_each(?))",
    )
    .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|(id, t, cmc, layout, image, ci, art, artist)| (id, (t, cmc, layout, image, ci, art, artist)))
    .collect();
    // A printing the deck names for a proxy isn't shown either.
    let has_chosen = |c: &DeckCard| chosen.get(&c.oracle_id).filter(|p| plain_print(p) && !p.proxy).and_then(|p| p.collector_number.as_ref()).is_some();
    let unprinted: Vec<&str> = list
        .iter()
        .filter(|c| !has_chosen(c) && crate::decks::owned_printing(by_oracle.get(c.oracle_id.as_str()).map(Vec::as_slice).unwrap_or_default(), None).is_none())
        .map(|c| c.oracle_id.as_str())
        .collect();
    let choices = crate::decks::printing_choices_for(pool, &unprinted).await?;
    let mut cards = Vec::new();
    let (mut commanders, mut identity, mut art) = (vec![], String::new(), None);
    // Each real copy counts once across the deck's lines.
    let mut used = HashMap::new();
    for c in list.iter().cloned() {
        let (type_line, cmc, layout, image, ci, art_crop, artist) = infos.get(&c.oracle_id).cloned().unwrap_or((None, 0.0, None, None, String::new(), None, None));
        if c.board == Board::Commander {
            commanders.push(c.name.clone());
            identity.push_str(&ci);
            if art.is_none()
                && let Some(url) = art_crop.filter(|u| u.starts_with("https://cards.scryfall.io/"))
                && artist.is_some()
            {
                art = Some((url, artist, c.name.clone()));
            }
        }
        // The printing the deck names, then (only when the collection is shared, above) a real
        // copy of the owner's, else a paper printing.
        let mine: &[&crate::collection::Item] = by_oracle.get(c.oracle_id.as_str()).map(Vec::as_slice).unwrap_or_default();
        let chosen_print = chosen.get(&c.oracle_id).filter(|p| plain_print(p) && !p.proxy).and_then(|p| {
            p.collector_number.clone().map(|n| PrintRef { set_code: p.set_code.clone(), collector_number: n, finish: p.finish.clone(), from: "chosen" })
        });
        let pieces = match &chosen_print {
            Some(p) if c.board != Board::Side && c.qty > 0 => vec![crate::deck_prices::Piece { qty: c.qty, print: p.clone() }],
            Some(_) => vec![],
            None => crate::decks::line_pieces(&c, mine, None, None, &mut used),
        };
        let printing = match chosen_print.or_else(|| crate::decks::owned_printing(mine, None)) {
            Some(p) => Some(p),
            None => crate::decks::paper_printing(choices.get(&c.oracle_id).map(Vec::as_slice).unwrap_or_default()),
        };
        cards.push(SharedCard {
            name: c.name,
            qty: c.qty,
            board: c.board,
            type_line,
            cmc,
            layout,
            image: image.filter(|u| u.starts_with("https://cards.scryfall.io/")),
            printing,
            pieces,
        });
    }
    let public = row.visibility == "public";
    let group = crate::decks::configuration_group(pool, &row.owner_id, &row.id).await?;
    let listed: Vec<_> = group
        .iter()
        // A link-only configuration is never listed elsewhere, only this deck and public ones.
        .filter(|g| g.id == row.id || g.visibility == "public")
        .collect();
    let state_of = |g: &crate::decks::ConfigurationRef| plan_state(if g.id == group[0].id { None } else { Some(g.configuration.as_deref().unwrap_or(&g.name)) });
    let mut states: Vec<(String, String)> = listed.iter().filter(|g| g.id == row.id).map(|g| (state_of(g), g.id.clone())).collect();
    states.extend(listed.iter().filter(|g| g.id != row.id).map(|g| (state_of(g), g.id.clone())));
    let configurations = listed
        .into_iter()
        .filter_map(|g| {
            Some(SharedLink {
                token: g.share_token.clone()?,
                label: public_text(&display_configuration(g.configuration.as_deref(), &g.name, g.id == group[0].id), public),
                current: g.id == row.id,
            })
        })
        .collect();
    Ok(SharedDeck {
        listed: deck_listed(pool, &row.id).await?,
        sharer,
        name: public_text(&row.name, public),
        token: token.to_string(),
        bracket: row.bracket,
        description: row.description.map(|d| public_text(&d, public)),
        updated_at: row.updated_at,
        commanders,
        color_identity: "WUBRG".chars().filter(|c| identity.contains(*c)).collect(),
        art,
        cards,
        configurations,
        main_id: row.parent_id.clone().unwrap_or_else(|| row.id.clone()),
        version_id: row.current_version_id,
        list,
        states,
    })
}

/// What a deck list shows on its tile: its commanders, their colors, the first commander's art
/// crop (only Scryfall's, and only with its artist) and the cards outside the sideboard.
pub(crate) struct DeckFace {
    pub(crate) commanders: Vec<String>,
    pub(crate) color_identity: String,
    pub(crate) art: Option<(String, Option<String>, String)>,
    pub(crate) card_count: i64,
}

pub(crate) async fn deck_face(pool: &SqlitePool, version: Option<&str>) -> AppResult<DeckFace> {
    let cards = match version {
        Some(v) => crate::decks::load_version_cards(pool, v).await?,
        None => vec![],
    };
    let (mut commanders, mut identity, mut art) = (vec![], String::new(), None);
    for c in cards.iter().filter(|c| c.board == Board::Commander) {
        let row: Option<(String, String, Option<String>, Option<String>)> =
            sqlx::query_as("SELECT name, color_identity, image_art_crop, artist FROM cards WHERE oracle_id = ?").bind(&c.oracle_id).fetch_optional(pool).await?;
        // Named from card data by its id, as the deck's own page is (`shared_deck`); a card
        // that data no longer has keeps its stored name.
        let name = row.as_ref().map_or_else(|| c.name.clone(), |r| r.0.clone());
        commanders.push(name.clone());
        if let Some((_, ci, crop, artist)) = row {
            identity.push_str(&ci);
            if art.is_none()
                && let Some(url) = crop.filter(|u| u.starts_with("https://cards.scryfall.io/"))
                && artist.is_some()
            {
                art = Some((url, artist, name));
            }
        }
    }
    Ok(DeckFace {
        commanders,
        color_identity: "WUBRG".chars().filter(|c| identity.contains(*c)).collect(),
        art,
        card_count: cards.iter().filter(|c| c.board != Board::Side).map(|c| c.qty).sum(),
    })
}

/// A profile's public decks: each main deck with its public configurations, and any public
/// configuration whose main deck isn't public on its own.
pub(crate) struct ProfileDeck {
    pub(crate) token: String,
    pub(crate) name: String,
    pub(crate) commanders: Vec<String>,
    pub(crate) color_identity: String,
    pub(crate) art: Option<(String, Option<String>, String)>,
    pub(crate) card_count: i64,
    /// The bracket its owner declares.
    pub(crate) bracket: Option<i64>,
    /// When its current list was saved.
    pub(crate) updated_at: String,
    /// The main list's own label ("Main" unless it has one), as its page names it.
    pub(crate) label: String,
    pub(crate) configurations: Vec<(String, String)>,
}

#[derive(sqlx::FromRow)]
struct PublicRow {
    id: String,
    name: String,
    share_token: String,
    parent_id: Option<String>,
    configuration: Option<String>,
    current_version_id: Option<String>,
    bracket: Option<i64>,
    updated_at: String,
}

fn display_configuration(label: Option<&str>, name: &str, main: bool) -> String {
    if !main && let Some(s) = label.map(str::trim)
        && s.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("bracket "))
    {
        let (number, suffix) = s[8..].split_once(' ').unwrap_or((&s[8..], ""));
        if matches!(number, "1" | "2" | "3" | "4" | "5") {
            let suffix = suffix.trim_start_matches([' ', '—', ':', '-']);
            return format!("[{number}]{}", if suffix.is_empty() { String::new() } else { format!(" {suffix}") });
        }
    }
    match label.map(str::trim).filter(|s| !s.is_empty()) {
        None => if main { "Current".into() } else { name.into() },
        Some(s) if main && matches!(s.to_lowercase().as_str(), "main" | "current") => "Current".into(),
        Some(s) if !main && matches!(s.to_lowercase().as_str(), "stock" | "original") => "Stock".into(),
        Some(s) => s.into(),
    }
}

fn legacy_configuration(label: &str) -> bool {
    let lower = label.trim().to_lowercase();
    matches!(lower.as_str(), "now" | "after prints" | "after-prints") || lower == "legacy" || lower.starts_with("legacy:") || lower.starts_with("legacy ")
}

pub(crate) async fn profile_decks(pool: &SqlitePool, owner: &str) -> AppResult<Vec<ProfileDeck>> {
    let rows: Vec<PublicRow> = sqlx::query_as(
        "SELECT id, name, share_token, parent_id, configuration, current_version_id, bracket,
                COALESCE((SELECT v.created_at FROM deck_versions v WHERE v.id = decks.current_version_id), created_at) AS updated_at
         FROM decks
         WHERE owner_id = ? AND archived = 0 AND visibility = 'public' AND taken_down_at IS NULL AND share_token IS NOT NULL
         ORDER BY lower(name)",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?;
    let shown: std::collections::HashSet<&str> = rows.iter().map(|r| r.id.as_str()).collect();
    let mut out = Vec::new();
    for r in rows.iter().filter(|r| r.parent_id.as_deref().is_none_or(|p| !shown.contains(p))) {
        let mut configurations: Vec<(String, String)> = rows
            .iter()
            .filter(|c| c.parent_id.as_deref() == Some(r.id.as_str()))
            .map(|c| (c.share_token.clone(), public_text(&display_configuration(c.configuration.as_deref(), &c.name, false), true)))
            .collect();
        configurations.sort_by_key(|c| (c.1 != "Stock", c.1.to_lowercase()));
        let face = deck_face(pool, r.current_version_id.as_deref()).await?;
        // A configuration listed on its own (its main deck isn't public) keeps its full name.
        out.push(ProfileDeck {
            token: r.share_token.clone(),
            name: public_text(&r.name, true),
            commanders: face.commanders,
            color_identity: face.color_identity,
            art: face.art,
            card_count: face.card_count,
            bracket: r.bracket,
            updated_at: r.updated_at.clone(),
            label: public_text(&display_configuration(r.configuration.as_deref(), &r.name, r.parent_id.is_none()), true),
            configurations,
        });
    }
    Ok(out)
}

/// One line of a shared collection: real copies only, grouped by printing, finish, language and
/// condition. No prices paid, notes, containers or proxies.
#[derive(Serialize, sqlx::FromRow, Clone)]
pub(crate) struct CollectionLine {
    pub(crate) name: String,
    pub(crate) set_code: String,
    pub(crate) set_name: Option<String>,
    pub(crate) collector_number: String,
    pub(crate) finish: String,
    pub(crate) lang: String,
    pub(crate) condition: String,
    pub(crate) qty: i64,
    pub(crate) image: Option<String>,
    pub(crate) type_line: Option<String>,
}

pub(crate) async fn shared_collection(pool: &SqlitePool, handle: &str) -> AppResult<(Sharer, Vec<CollectionLine>)> {
    let sharer = sharer_by_handle(pool, handle).await?;
    if !sharer.collection_public {
        return Err(AppError::NotFound("collection"));
    }
    let lines = sqlx::query_as(
        "SELECT c.name, p.set_code, p.set_name, p.collector_number, i.finish, i.lang, i.condition, SUM(i.qty) AS qty,
                c.image_normal AS image, c.type_line
         FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id JOIN cards c ON c.oracle_id = p.oracle_id
         WHERE i.owner_id = ? AND i.proxy = 0 AND i.qty > 0
         GROUP BY c.name, p.set_code, p.collector_number, i.finish, i.lang, i.condition
         ORDER BY c.name, p.set_code, p.collector_number, i.finish",
    )
    .bind(&sharer.id)
    .fetch_all(pool)
    .await?;
    Ok((sharer, lines))
}

/// One page of a shared collection, searched and cut by the database. The page is public and
/// its visitors needn't sign in, so a visit no longer brings every line of a large collection
/// into the server to show 200 of them: the database still reads the owner's rows to group and
/// count them, but only one page of lines is decoded, held and rendered. (The downloads still
/// take all of it: that is what they are for.)
pub(crate) struct CollectionPage {
    pub(crate) lines: Vec<CollectionLine>,
    /// The page shown, from 0: the one asked for, or the last there is.
    pub(crate) page: usize,
    pub(crate) pages: usize,
    /// Real copies in the whole collection, whatever the search.
    pub(crate) copies: i64,
}

/// `search` matches anywhere in a card's name, ignoring case, as the page always has.
pub(crate) async fn shared_collection_page(pool: &SqlitePool, handle: &str, search: &str, page: usize, per_page: usize) -> AppResult<(Sharer, CollectionPage)> {
    let sharer = sharer_by_handle(pool, handle).await?;
    if !sharer.collection_public {
        return Err(AppError::NotFound("collection"));
    }
    let search = search.trim();
    // An ASCII search is the database's own LIKE, which ignores ASCII case: the same answer as
    // lower-casing both sides, for every card name there is. (Two characters outside ASCII
    // lower-case into it, the Kelvin sign and the dotted capital I; no card is named with
    // either.) SQLite's LIKE doesn't fold other letters ("éowyn" wouldn't find "Éowyn,
    // Shieldmaiden"), and stops reading its pattern at a NUL, so a search with either is
    // matched here against the names of the cards in the collection (one short column, not
    // its lines), and the names that match are handed to the same queries.
    let (like, names): (Option<String>, Option<String>) = if search.is_ascii() && !search.contains('\0') {
        (Some(format!("%{}%", search.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))), None)
    } else {
        let needle = search.to_lowercase();
        let owned: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT c.name
             FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id JOIN cards c ON c.oracle_id = p.oracle_id
             WHERE i.owner_id = ? AND i.proxy = 0 AND i.qty > 0",
        )
        .bind(&sharer.id)
        .fetch_all(pool)
        .await?;
        let matching: Vec<String> = owned.into_iter().filter(|n| n.to_lowercase().contains(&needle)).collect();
        (None, Some(serde_json::to_string(&matching).map_err(anyhow::Error::from)?))
    };
    let copies: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(i.qty), 0)
         FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id JOIN cards c ON c.oracle_id = p.oracle_id
         WHERE i.owner_id = ? AND i.proxy = 0 AND i.qty > 0",
    )
    .bind(&sharer.id)
    .fetch_one(pool)
    .await?;
    let matching: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM (
           SELECT 1
           FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id JOIN cards c ON c.oracle_id = p.oracle_id
           WHERE i.owner_id = ?1 AND i.proxy = 0 AND i.qty > 0
             AND (?2 IS NULL OR c.name LIKE ?2 ESCAPE '\\')
             AND (?3 IS NULL OR c.name IN (SELECT value FROM json_each(?3)))
           GROUP BY c.name, p.set_code, p.collector_number, i.finish, i.lang, i.condition)",
    )
    .bind(&sharer.id)
    .bind(&like)
    .bind(&names)
    .fetch_one(pool)
    .await?;
    let per_page = per_page.max(1);
    let pages = usize::try_from(matching).unwrap_or(0).div_ceil(per_page).max(1);
    let page = page.min(pages - 1);
    // The same lines and order as `shared_collection`, with language and condition added to the
    // order so that pages never overlap.
    let lines = sqlx::query_as(
        "SELECT c.name, p.set_code, p.set_name, p.collector_number, i.finish, i.lang, i.condition, SUM(i.qty) AS qty,
                c.image_normal AS image, c.type_line
         FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id JOIN cards c ON c.oracle_id = p.oracle_id
         WHERE i.owner_id = ?1 AND i.proxy = 0 AND i.qty > 0
           AND (?2 IS NULL OR c.name LIKE ?2 ESCAPE '\\')
           AND (?3 IS NULL OR c.name IN (SELECT value FROM json_each(?3)))
         GROUP BY c.name, p.set_code, p.collector_number, i.finish, i.lang, i.condition
         ORDER BY c.name, p.set_code, p.collector_number, i.finish, i.lang, i.condition
         LIMIT ?4 OFFSET ?5",
    )
    .bind(&sharer.id)
    .bind(&like)
    .bind(&names)
    .bind(per_page as i64)
    .bind((page * per_page) as i64)
    .fetch_all(pool)
    .await?;
    Ok((sharer, CollectionPage { lines, page, pages, copies }))
}

// ── exports ────────────────────────────────────────────────────────────────

/// The three text formats of the deck page's Export (packages/core/src/deckExport.ts) that a
/// shared page offers as buttons; [`FILE_FORMATS`] has the rest.
pub(crate) const FORMATS: [(&str, &str); 3] = [("names", "Names only"), ("moxfield", "Moxfield"), ("arena", "MTG Arena")];

const FRONT_FACE_ONLY: [&str; 6] = ["transform", "modal_dfc", "adventure", "flip", "meld", "reversible_card"];

pub(crate) fn export(cards: &[SharedCard], format: &str) -> String {
    let mut sections = vec![("Commander", Board::Commander), ("Deck", Board::Main)];
    if format != "names" {
        sections.push(("Sideboard", Board::Side));
    }
    let mut out = String::new();
    for (title, board) in sections {
        let mut rows: Vec<&SharedCard> = cards.iter().filter(|c| c.board == board && c.qty > 0).collect();
        if rows.is_empty() {
            continue;
        }
        rows.sort_by(|a, b| a.name.cmp(&b.name));
        out.push_str(title);
        out.push('\n');
        for c in rows {
            let line = match (format, &c.printing) {
                ("arena", _) => {
                    let front = c.layout.as_deref().is_some_and(|l| FRONT_FACE_ONLY.contains(&l));
                    format!("{} {}", c.qty, if front { c.name.split(" // ").next().unwrap_or(&c.name) } else { &c.name })
                }
                ("moxfield", Some(p)) => {
                    let mark = match p.finish.as_str() {
                        "foil" => " *F*",
                        "etched" => " *E*",
                        _ => "",
                    };
                    format!("{} {} ({}) {}{mark}", c.qty, c.name, p.set_code.to_uppercase(), p.collector_number)
                }
                _ => format!("{} {}", c.qty, c.name),
            };
            out.push_str(&line);
            out.push('\n');
        }
        out.push('\n');
    }
    format!("{}\n", out.trim_end())
}

/// The deck page's other formats (packages/core/src/deckExport.ts): another site's text, or a
/// file for another program. Each is (format, label, file ending, media type); a shared deck
/// serves it at `/d/<token>/<format>.<ending>`.
pub(crate) const FILE_FORMATS: [(&str, &str, &str, &str); 4] = [
    ("archidekt", "Archidekt", "txt", "text/plain; charset=utf-8"),
    ("mtgo", "Magic Online (.dek)", "dek", "application/xml; charset=utf-8"),
    ("cockatrice", "Cockatrice (.cod)", "cod", "application/xml; charset=utf-8"),
    ("csv", "CSV", "csv", "text/csv; charset=utf-8"),
];

/// One board's cards that have copies, A to Z.
fn board_cards(cards: &[SharedCard], board: Board) -> Vec<&SharedCard> {
    let mut rows: Vec<&SharedCard> = cards.iter().filter(|c| c.board == board && c.qty > 0).collect();
    rows.sort_by(|a, b| a.name.cmp(&b.name));
    rows
}

/// A card's name as programs that go by the front face write it: double-faced and adventure
/// cards by their front, split cards whole.
fn front_name(c: &SharedCard) -> &str {
    if c.layout.as_deref().is_some_and(|l| FRONT_FACE_ONLY.contains(&l)) { c.name.split(" // ").next().unwrap_or(c.name.as_str()) } else { c.name.as_str() }
}

/// Text for an XML attribute or element.
fn xml(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// A shared deck in one of [`FILE_FORMATS`], written as the deck page's export writes it (the
/// same lines; within a board the order is by code point here and by the browser's collation
/// there, as in [`export`]). The commander goes in the sideboard of a Magic Online or
/// Cockatrice file, where those programs keep it, and the deck's own sideboard is left out of
/// them. Cards go by name: Yama has no Magic Online catalog numbers. Any other format is
/// [`export`]'s.
pub(crate) fn export_file(cards: &[SharedCard], format: &str, deck_name: &str) -> String {
    let mut out = String::new();
    match format {
        "archidekt" => {
            for (board, category) in [(Board::Commander, " [Commander{top}]"), (Board::Main, ""), (Board::Side, " [Sideboard{noDeck}{noPrice}]")] {
                for c in board_cards(cards, board) {
                    let printing = c.printing.as_ref().map(|p| format!(" ({}) {}{}", p.set_code.to_lowercase(), p.collector_number, finish_mark(&p.finish))).unwrap_or_default();
                    out.push_str(&format!("{}x {}{printing}{category}\n", c.qty, c.name));
                }
            }
        }
        "mtgo" => {
            out.push_str("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n");
            out.push_str("<Deck xmlns:xsd=\"http://www.w3.org/2001/XMLSchema\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">\n");
            out.push_str("  <NetDeckID>0</NetDeckID>\n  <PreconstructedDeckID>0</PreconstructedDeckID>\n");
            for (board, side) in [(Board::Main, false), (Board::Commander, true)] {
                for c in board_cards(cards, board) {
                    out.push_str(&format!("  <Cards CatID=\"0\" Quantity=\"{}\" Sideboard=\"{side}\" Name=\"{}\" Annotation=\"0\" />\n", c.qty, xml(front_name(c))));
                }
            }
            out.push_str("</Deck>\n");
        }
        "cockatrice" => {
            out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<cockatrice_deck version=\"1\">\n");
            out.push_str(&format!("    <deckname>{}</deckname>\n    <comments></comments>\n", xml(deck_name)));
            for (zone, board) in [("main", Board::Main), ("side", Board::Commander)] {
                let rows = board_cards(cards, board);
                if rows.is_empty() {
                    continue;
                }
                out.push_str(&format!("    <zone name=\"{zone}\">\n"));
                for c in rows {
                    out.push_str(&format!("        <card number=\"{}\" name=\"{}\"/>\n", c.qty, xml(front_name(c))));
                }
                out.push_str("    </zone>\n");
            }
            out.push_str("</cockatrice_deck>\n");
        }
        "csv" => {
            out.push_str("Quantity,Name,Board,Set code,Collector number,Finish\n");
            for (board, label) in [(Board::Commander, "Commander"), (Board::Main, "Main"), (Board::Side, "Sideboard")] {
                for c in board_cards(cards, board) {
                    let (set, number, finish) = match &c.printing {
                        // Card data, or a printing `plain_print` let through; a spreadsheet still never
                        // gets a cell it would run (a collector number may start with a minus sign).
                        Some(p) => (csv_field(&crate::game_export::cell(&p.set_code.to_uppercase())), csv_field(&crate::game_export::cell(&p.collector_number)), p.finish.as_str()),
                        None => (String::new(), String::new(), ""),
                    };
                    out.push_str(&format!("{},{},{label},{set},{number},{finish}\n", c.qty, csv_field(&c.name)));
                }
            }
        }
        _ => return export(cards, format),
    }
    out
}

/// "Riders of Rohan" + "cockatrice" → "riders-of-rohan.cod"; a text format keeps [`file_name`]'s
/// "riders-of-rohan-archidekt.txt".
pub(crate) fn export_file_name(name: &str, format: &str) -> String {
    match FILE_FORMATS.iter().find(|(f, ..)| *f == format) {
        Some((_, _, ending, _)) if *ending != "txt" => {
            let named = file_name(name, format);
            // file_name's "<slug>-<format>.txt" without its last two parts.
            format!("{}.{ending}", named.strip_suffix(&format!("-{format}.txt")).unwrap_or("deck"))
        }
        _ => file_name(name, format),
    }
}

/// "Riders of Rohan (stock)" + "moxfield" → "riders-of-rohan-stock-moxfield.txt"
pub(crate) fn file_name(name: &str, format: &str) -> String {
    let mut slug = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches('-');
    format!("{}-{format}.txt", if slug.is_empty() { "deck" } else { slug })
}

/// Account-specific public bodies: revalidated every time, so turning sharing off takes effect at
/// once, and never stored by a shared cache.
pub(crate) fn fresh(headers: &HeaderMap, body: String, content_type: &'static str) -> Response {
    let etag = format!("\"{}\"", crate::util::sha256_hex(&body));
    let unchanged = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()).is_some_and(|v| v.split(',').any(|t| t.trim() == etag));
    let mut res = if unchanged { StatusCode::NOT_MODIFIED.into_response() } else { body.into_response() };
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
    h.insert(header::ETAG, HeaderValue::from_str(&etag).expect("hex etag"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert("x-robots-tag", HeaderValue::from_static("noindex"));
    res
}

fn attachment(mut res: Response, name: &str) -> Response {
    if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename=\"{name}\"")) {
        res.headers_mut().insert(header::CONTENT_DISPOSITION, v);
    }
    res
}

async fn download(
    State(st): State<AppState>,
    address: ClientAddress,
    headers: HeaderMap,
    Path((token, file)): Path<(String, String)>,
) -> AppResult<Response> {
    limit(&st, &address)?;
    // "<format>.txt" for the three text formats, "<format>.<its ending>" for the others.
    let (format, content_type) = match file.strip_suffix(".txt").filter(|f| FORMATS.iter().any(|(x, _)| x == f)) {
        Some(format) => (format, "text/plain; charset=utf-8"),
        None => FILE_FORMATS
            .iter()
            .find(|(format, _, ending, _)| file.strip_suffix(ending).and_then(|f| f.strip_suffix('.')) == Some(*format))
            .map(|(format, _, _, content_type)| (*format, *content_type))
            .ok_or(AppError::NotFound("export"))?,
    };
    let deck = shared_deck(&st.pool, &token).await?;
    let res = fresh(&headers, export_file(&deck.cards, format, &deck.name), content_type);
    Ok(attachment(res, &export_file_name(&deck.name, format)))
}

#[derive(Serialize)]
struct PublicDeck {
    name: String,
    handle: Option<String>,
    commanders: Vec<String>,
    /// The Moxfield export: what "Save a copy in Yama" imports.
    text: String,
}

/// For "Save a copy in Yama": the import page reads the list from here.
async fn api_deck(State(st): State<AppState>, address: ClientAddress, headers: HeaderMap, Path(token): Path<String>) -> AppResult<Response> {
    limit(&st, &address)?;
    let deck = shared_deck(&st.pool, &token).await?;
    let body = PublicDeck { text: export(&deck.cards, "moxfield"), name: deck.name, handle: deck.sharer.handle, commanders: deck.commanders };
    Ok(fresh(&headers, serde_json::to_string(&body).map_err(anyhow::Error::from)?, "application/json"))
}

fn finish_mark(finish: &str) -> &'static str {
    match finish {
        "foil" => " *F*",
        "etched" => " *E*",
        _ => "",
    }
}

async fn collection_text(State(st): State<AppState>, address: ClientAddress, headers: HeaderMap, Path(handle): Path<String>) -> AppResult<Response> {
    limit(&st, &address)?;
    let (sharer, lines) = shared_collection(&st.pool, &handle).await?;
    let mut merged: Vec<(String, i64)> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for l in &lines {
        let key = format!("{} ({}) {}{}", l.name, l.set_code.to_uppercase(), l.collector_number, finish_mark(&l.finish));
        match at.get(&key) {
            Some(&i) => merged[i].1 += l.qty,
            None => {
                at.insert(key.clone(), merged.len());
                merged.push((key, l.qty));
            }
        }
    }
    let body: String = merged.iter().map(|(k, n)| format!("{n} {k}\n")).collect();
    let res = fresh(&headers, body, "text/plain; charset=utf-8");
    Ok(attachment(res, &format!("{}-collection.txt", sharer.handle.unwrap_or_default())))
}

fn csv_field(s: &str) -> String {
    if s.contains([',', '"', '\n', '\r']) { format!("\"{}\"", s.replace('"', "\"\"")) } else { s.to_string() }
}

async fn collection_csv(State(st): State<AppState>, address: ClientAddress, headers: HeaderMap, Path(handle): Path<String>) -> AppResult<Response> {
    limit(&st, &address)?;
    let (sharer, lines) = shared_collection(&st.pool, &handle).await?;
    let mut body = String::from("Count,Name,Edition,Collector Number,Foil,Condition,Language\n");
    for l in &lines {
        let foil = match l.finish.as_str() {
            "foil" => "foil",
            "etched" => "etched",
            _ => "",
        };
        body.push_str(&format!(
            "{},{},{},{},{},{},{}\n",
            l.qty,
            csv_field(&l.name),
            csv_field(&l.set_code),
            csv_field(&l.collector_number),
            foil,
            // Condition and language are what the owner's client or file stored. Ops are checked
            // against Yama's lists now; an older row or an imported file can still hold anything,
            // so text a spreadsheet would run as a formula is defused, as the game export does.
            // The name, set and number come from card data and are written as they are.
            csv_field(&crate::game_export::cell(&l.condition)),
            csv_field(&crate::game_export::cell(&l.lang))
        ));
    }
    let res = fresh(&headers, body, "text/csv; charset=utf-8");
    Ok(attachment(res, &format!("{}-collection.csv", sharer.handle.unwrap_or_default())))
}
