//! Archidekt links: a deck sent to its owner's own Archidekt account, so the deck page can hand
//! over an `archidekt.com/decks/<id>` link to paste into sites that take one (Bryan, 11 Dec 2026:
//! "a deck link creator for Archidekt … so I can get a URL for it quickly", to paste into Convoke
//! and other game sites; he chose a button in Yama over a local script).
//!
//! Archidekt has no public API and no link that opens a list, so this uses the requests its own
//! site makes (docs/archidekt.md): sign in for a token, look cards up by Scryfall id, make a deck,
//! and set its cards. Its terms frown on automated requests, so it stays small: only on a person's
//! press, for their own account, within [`crate::limits::Limits::archidekt`] and a server-wide cap,
//! and `YAMA_ARCHIDEKT=0` turns it off.
//!
//! **Sign-in.** The person gives their Archidekt email or username and password once. Yama sends
//! them to Archidekt, keeps only the refresh token Archidekt answers with (encrypted like advisor
//! keys, with YAMA_ADVISOR_KEY_SECRET and the account id as associated data) and forgets the
//! password. Every send trades the refresh token for an access token. When Archidekt refuses the
//! refresh token the sign-in is dropped and the page asks again. Disconnecting removes the sign-in;
//! which Yama deck went to which Archidekt deck is kept with the Archidekt account's id, so signing
//! in to the same account again keeps every link, and signing in to another one drops them.
//! Deleting the Yama account removes both.
//!
//! **Sending.** The list is the deck's saved list on the server; the page only suggests each
//! line's printing (the one its export names). A line's Scryfall printing comes from Yama's card
//! data, and Archidekt's card id from Archidekt by that Scryfall id (its `uid`), falling back to
//! another English printing of the card when Archidekt doesn't have that one. Lines Archidekt has
//! no card for are left out and named, then and whenever the unchanged link is handed back. Two
//! sends of one deck never run at once, and a send that outlives a switch to another Archidekt
//! account records nothing. The first send makes an unlisted deck (anyone with the link
//! can see it); later sends replace that deck's cards, so the link stays the same. A list that
//! hasn't changed since the last send returns the link without asking Archidekt at all.

use crate::auth::CurrentUser;
use crate::decks::Board;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use axum::extract::{Path, State};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chacha20poly1305::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use std::collections::{BTreeMap, HashMap, HashSet};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/archidekt", get(status_route))
        .route("/api/archidekt/account", put(connect_route).delete(disconnect_route))
        .route("/api/decks/{id}/archidekt", post(send_route))
}

/// Where a deck's link points, whatever API address the server was given.
pub const DECK_URL: &str = "https://archidekt.com/decks/";
/// Archidekt's code for Commander / EDH.
const COMMANDER_FORMAT: i64 = 3;
/// Scryfall ids asked for in one card lookup.
const UIDS_PER_LOOKUP: usize = 50;

// ── the sign-in, encrypted ──────────────────────────────────────────────────

fn cipher(secret: &str) -> ChaCha20Poly1305 {
    let mut h = Sha256::new();
    h.update(b"yama-archidekt-token-v1:");
    h.update(secret.as_bytes());
    let digest = h.finalize();
    ChaCha20Poly1305::new_from_slice(digest.as_slice()).expect("SHA-256 is 32 bytes, the key size")
}

/// (ciphertext, nonce)
fn encrypt(secret: &str, user_id: &str, token: &str) -> AppResult<(Vec<u8>, Vec<u8>)> {
    let nonce = ChaCha20Poly1305::generate_nonce(&mut OsRng);
    let ct = cipher(secret)
        .encrypt(&nonce, Payload { msg: token.as_bytes(), aad: user_id.as_bytes() })
        .map_err(|_| AppError::Other(anyhow::anyhow!("couldn't encrypt the Archidekt sign-in")))?;
    Ok((ct, nonce.to_vec()))
}

fn decrypt(secret: &str, user_id: &str, ciphertext: &[u8], nonce: &[u8]) -> Option<String> {
    let nonce: [u8; 12] = nonce.try_into().ok()?;
    let pt = cipher(secret).decrypt(&Nonce::from(nonce), Payload { msg: ciphertext, aad: user_id.as_bytes() }).ok()?;
    String::from_utf8(pt).ok()
}

/// The server's encryption secret, when Archidekt links are on and it may reach Archidekt.
fn ready(st: &AppState) -> AppResult<(&str, &str)> {
    if st.cfg.offline {
        return Err(crate::error::offline("Archidekt"));
    }
    match (st.cfg.archidekt_api.as_deref(), st.cfg.advisor.key_secret.as_deref()) {
        (Some(api), Some(secret)) => Ok((api, secret)),
        _ => Err(AppError::Unavailable("This Yama server can't send decks to Archidekt.".into())),
    }
}

/// Drop the saved sign-in. The record of which decks went where stays, tied to that Archidekt account.
async fn forget(pool: &SqlitePool, user_id: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM archidekt_accounts WHERE user_id = ?").bind(user_id).execute(pool).await?;
    Ok(())
}

/// Drop the sign-in `ct` only: a newer sign-in that replaced it stays.
async fn drop_sign_in(pool: &SqlitePool, user_id: &str, ct: &[u8]) -> AppResult<()> {
    sqlx::query("DELETE FROM archidekt_accounts WHERE user_id = ? AND ciphertext = ?").bind(user_id).bind(ct).execute(pool).await?;
    Ok(())
}

// ── status, sign in, disconnect ─────────────────────────────────────────────

#[derive(Serialize, Debug)]
pub struct Status {
    /// The server can send decks to Archidekt.
    available: bool,
    /// The Archidekt account this one signed in to.
    username: Option<String>,
}

async fn status_for(st: &AppState, user_id: &str) -> AppResult<Status> {
    let username: Option<String> = sqlx::query_scalar("SELECT archidekt_user FROM archidekt_accounts WHERE user_id = ?").bind(user_id).fetch_optional(&st.pool).await?;
    Ok(Status { available: ready(st).is_ok(), username })
}

async fn status_route(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Status>> {
    Ok(Json(status_for(&st, &user.id).await?))
}

#[derive(Deserialize)]
struct SignIn {
    login: String,
    password: String,
}

/// Archidekt's answer that isn't a success, in words for the page.
fn refused(status: reqwest::StatusCode, what: &str) -> AppError {
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        AppError::Unavailable("Archidekt is busy just now. Try again in a minute.".into())
    } else {
        AppError::Unavailable(format!("Archidekt didn't {what} (it answered {}). Try again later.", status.as_u16()))
    }
}

fn unreachable(e: reqwest::Error) -> AppError {
    tracing::warn!(error = %e, "Archidekt request failed");
    AppError::Unavailable("Yama couldn't reach Archidekt. Try again later.".into())
}

/// The first of `keys` that is a non-empty string in `v`.
fn text_at(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| v.get(*k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string))
}

async fn connect_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<SignIn>) -> AppResult<Json<Status>> {
    let (api, secret) = ready(&st)?;
    let login = body.login.trim();
    if login.is_empty() || login.len() > 254 || body.password.is_empty() || body.password.len() > 1024 {
        return Err(AppError::BadRequest("Give your Archidekt email or username and password.".into()));
    }
    st.limits.archidekt.check_user(&user)?;
    st.limits.archidekt_all.check("all")?;
    // Archidekt signs in by email or by username, under those names.
    let field = if login.contains('@') { "email" } else { "username" };
    let mut sign_in = serde_json::Map::new();
    sign_in.insert(field.into(), Value::from(login));
    sign_in.insert("password".into(), Value::from(body.password.as_str()));
    let res = st.http.post(format!("{api}/rest-auth/login/")).json(&sign_in).send().await.map_err(unreachable)?;
    let status = res.status();
    if status == reqwest::StatusCode::BAD_REQUEST || status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(AppError::BadRequest("Archidekt didn't accept that email or username and password.".into()));
    }
    if !status.is_success() {
        return Err(refused(status, "sign you in"));
    }
    let answer: Value = res.json().await.map_err(unreachable)?;
    let refresh = text_at(&answer, &["refresh_token", "refresh"]).ok_or_else(|| AppError::Unavailable("Archidekt signed you in but gave Yama no token to keep. Try again later.".into()))?;
    let account = answer.get("user");
    let username = account.and_then(|u| text_at(u, &["username"])).unwrap_or_else(|| login.to_string());
    let uid = match account.and_then(|u| u.get("id")) {
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => format!("user:{}", username.to_lowercase()),
    };
    let (ct, nonce) = encrypt(secret, &user.id, &refresh)?;
    let mut tx = st.pool.begin().await?;
    // Another Archidekt account's decks aren't this one's to update; the same account's stay.
    sqlx::query("DELETE FROM archidekt_decks WHERE user_id = ? AND archidekt_uid <> ?").bind(&user.id).bind(&uid).execute(&mut *tx).await?;
    sqlx::query(
        "INSERT INTO archidekt_accounts (user_id, archidekt_user, archidekt_uid, ciphertext, nonce, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET archidekt_user = excluded.archidekt_user, archidekt_uid = excluded.archidekt_uid,
           ciphertext = excluded.ciphertext, nonce = excluded.nonce, created_at = excluded.created_at",
    )
    .bind(&user.id)
    .bind(&username)
    .bind(&uid)
    .bind(ct)
    .bind(nonce)
    .bind(crate::util::now())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(status_for(&st, &user.id).await?))
}

async fn disconnect_route(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Status>> {
    forget(&st.pool, &user.id).await?;
    Ok(Json(status_for(&st, &user.id).await?))
}

/// A fresh access token for the account's saved sign-in, with the Archidekt account it belongs to.
/// A refused refresh token is dropped, so the page asks them to sign in again. Every write here is
/// fenced on the exact sign-in read: one that a new sign-in replaced meanwhile is left alone.
async fn access_token(st: &AppState, api: &str, secret: &str, user_id: &str) -> AppResult<(String, String)> {
    let row: Option<(Vec<u8>, Vec<u8>, String)> =
        sqlx::query_as("SELECT ciphertext, nonce, archidekt_uid FROM archidekt_accounts WHERE user_id = ?").bind(user_id).fetch_optional(&st.pool).await?;
    let signed_out = || AppError::Conflict("Sign in to Archidekt again: Yama's sign-in there has expired.".into());
    let Some((ct, nonce, uid)) = row else { return Err(AppError::Conflict("Sign in to Archidekt first.".into())) };
    let Some(refresh) = decrypt(secret, user_id, &ct, &nonce) else {
        drop_sign_in(&st.pool, user_id, &ct).await?;
        return Err(signed_out());
    };
    let res = st.http.post(format!("{api}/rest-auth/token/refresh/")).json(&json!({ "refresh": refresh })).send().await.map_err(unreachable)?;
    let status = res.status();
    if status == reqwest::StatusCode::BAD_REQUEST || status == reqwest::StatusCode::UNAUTHORIZED {
        drop_sign_in(&st.pool, user_id, &ct).await?;
        return Err(signed_out());
    }
    if !status.is_success() {
        return Err(refused(status, "take Yama's sign-in"));
    }
    let answer: Value = res.json().await.map_err(unreachable)?;
    // A refresh token Archidekt replaces is kept in its place, unless a new sign-in replaced it first.
    if let Some(rotated) = text_at(&answer, &["refresh_token", "refresh"]).filter(|r| *r != refresh) {
        let (new_ct, new_nonce) = encrypt(secret, user_id, &rotated)?;
        sqlx::query("UPDATE archidekt_accounts SET ciphertext = ?, nonce = ? WHERE user_id = ? AND ciphertext = ?")
            .bind(new_ct)
            .bind(new_nonce)
            .bind(user_id)
            .bind(&ct)
            .execute(&st.pool)
            .await?;
    }
    let access = text_at(&answer, &["access", "access_token", "token"]).ok_or_else(|| AppError::Unavailable("Archidekt didn't give Yama an access token. Try again later.".into()))?;
    Ok((access, uid))
}

// ── the deck's lines ────────────────────────────────────────────────────────

/// The printing the page names for a line (its export's).
#[derive(Deserialize, Default)]
struct Hint {
    name: String,
    board: Option<Board>,
    set_code: Option<String>,
    collector_number: Option<String>,
    finish: Option<String>,
}

#[derive(Deserialize, Default)]
struct SendBody {
    #[serde(default)]
    cards: Vec<Hint>,
    /// Send even when the list hasn't changed since the last send.
    #[serde(default)]
    force: bool,
}

/// One line as it goes to Archidekt.
#[derive(Serialize, Debug, Clone, PartialEq)]
struct Line {
    name: String,
    qty: i64,
    categories: Vec<String>,
    /// "Normal", "Foil" or "Etched".
    modifier: &'static str,
    /// Scryfall ids to try, the line's own printing first.
    uids: Vec<String>,
}

fn modifier(finish: Option<&str>) -> &'static str {
    match finish {
        Some("foil") => "Foil",
        Some("etched") => "Etched",
        _ => "Normal",
    }
}

/// The category Archidekt's own import gives a main-deck card: its main type, creatures first.
fn type_category(type_line: &str) -> String {
    let front = type_line.split(" // ").next().unwrap_or(type_line);
    let front = front.split(" — ").next().unwrap_or(front);
    for t in ["Creature", "Land", "Planeswalker", "Battle", "Artifact", "Enchantment", "Instant", "Sorcery"] {
        if front.split_whitespace().any(|w| w == t) {
            return t.to_string();
        }
    }
    "Other".to_string()
}

async fn lines_for(pool: &SqlitePool, version_id: &str, hints: &[Hint]) -> AppResult<Vec<Line>> {
    let cards = crate::decks::load_version_cards(pool, version_id).await?;
    let mut out = Vec::new();
    for c in cards.iter().filter(|c| c.qty > 0) {
        let hint = hints.iter().find(|h| h.name == c.name && h.board.as_ref().is_none_or(|b| *b == c.board));
        let mut uids: Vec<String> = Vec::new();
        if let Some(h) = hint
            && let (Some(set), Some(number)) = (h.set_code.as_deref(), h.collector_number.as_deref())
        {
            let own: Option<String> = sqlx::query_scalar(
                "SELECT scryfall_id FROM printings WHERE oracle_id = ? AND lower(set_code) = lower(?) AND collector_number = ?
                 ORDER BY lang = 'en' DESC LIMIT 1",
            )
            .bind(&c.oracle_id)
            .bind(set)
            .bind(number)
            .fetch_optional(pool)
            .await?;
            uids.extend(own);
        }
        let others: Vec<String> = sqlx::query_scalar("SELECT scryfall_id FROM printings WHERE oracle_id = ? AND lang = 'en' ORDER BY digital, released_at DESC LIMIT 4")
            .bind(&c.oracle_id)
            .fetch_all(pool)
            .await?;
        for u in others {
            if !uids.contains(&u) {
                uids.push(u);
            }
        }
        let categories = match c.board {
            Board::Commander => vec!["Commander".to_string()],
            Board::Side => vec!["Sideboard".to_string()],
            Board::Main => {
                let type_line: Option<String> = sqlx::query_scalar("SELECT type_line FROM cards WHERE oracle_id = ?").bind(&c.oracle_id).fetch_optional(pool).await?;
                vec![type_category(type_line.as_deref().unwrap_or(""))]
            }
        };
        out.push(Line { name: c.name.clone(), qty: c.qty, categories, modifier: modifier(hint.and_then(|h| h.finish.as_deref())), uids });
    }
    out.sort_by(|a, b| a.categories.cmp(&b.categories).then(a.name.cmp(&b.name)));
    Ok(out)
}

/// What was sent, so an unchanged deck needn't be sent again: each line's name, count, category,
/// finish and own printing (not the fallbacks, which change whenever a new printing comes out).
fn list_hash(name: &str, lines: &[Line]) -> String {
    let lines: Vec<Value> = lines.iter().map(|l| json!([l.name, l.qty, l.categories, l.modifier, l.uids.first()])).collect();
    hex::encode(Sha256::digest(serde_json::to_vec(&json!({ "name": name, "lines": lines })).unwrap_or_default()))
}

// ── Archidekt's side ────────────────────────────────────────────────────────

struct Client<'a> {
    http: &'a reqwest::Client,
    api: &'a str,
    token: String,
}

impl Client<'_> {
    fn req(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.http.request(method, format!("{}{path}", self.api)).header(reqwest::header::AUTHORIZATION, format!("JWT {}", self.token))
    }

    async fn json(&self, rb: reqwest::RequestBuilder, what: &str) -> AppResult<Value> {
        let res = rb.send().await.map_err(unreachable)?;
        let status = res.status();
        if !status.is_success() {
            let body = res.text().await.unwrap_or_default();
            tracing::warn!(status = status.as_u16(), body = %body.chars().take(300).collect::<String>(), "Archidekt refused: {what}");
            return Err(refused(status, what));
        }
        if status == reqwest::StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        let text = res.text().await.map_err(unreachable)?;
        Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    /// Archidekt's card id for each Scryfall id it has. Scryfall ids are UUIDs (Yama's card data),
    /// so they go in the query string as they are.
    async fn card_ids(&self, uids: &[String]) -> AppResult<HashMap<String, i64>> {
        let mut found = HashMap::new();
        for chunk in uids.chunks(UIDS_PER_LOOKUP) {
            let answer = self.json(self.req(reqwest::Method::GET, &format!("/cards/v2/?uids={}&pageSize={UIDS_PER_LOOKUP}", chunk.join(","))), "look the cards up").await?;
            for r in answer.get("results").and_then(Value::as_array).into_iter().flatten() {
                if let (Some(uid), Some(id)) = (r.get("uid").and_then(Value::as_str), r.get("id").and_then(Value::as_i64)) {
                    found.insert(uid.to_string(), id);
                }
            }
        }
        Ok(found)
    }

    /// The deck's card relations (to remove) and its categories by name, or `None` when the deck
    /// is gone or isn't this account's to see.
    async fn deck(&self, id: i64) -> AppResult<Option<(Vec<i64>, HashMap<String, Value>)>> {
        let res = self.req(reqwest::Method::GET, &format!("/decks/{id}/")).send().await.map_err(unreachable)?;
        let status = res.status();
        if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::UNAUTHORIZED {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(refused(status, "show the deck"));
        }
        let deck: Value = res.json().await.map_err(unreachable)?;
        let relations = deck.get("cards").and_then(Value::as_array).into_iter().flatten().filter_map(|c| c.get("id").and_then(Value::as_i64)).collect();
        let categories = deck
            .get("categories")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|c| Some((c.get("name")?.as_str()?.to_string(), c.clone())))
            .collect();
        Ok(Some((relations, categories)))
    }

    async fn create(&self, name: &str) -> AppResult<i64> {
        let body = json!({
            "name": name,
            "deckFormat": COMMANDER_FORMAT,
            "edhBracket": null,
            "description": "",
            "private": false,
            "unlisted": true,
            "theorycrafted": false,
            "game": null,
            "parentFolder": null,
            "cardPackage": null,
            "extras": {"decksToInclude": [], "commandersToAdd": [], "forceCardsToSingleton": false, "ignoreCardsOutOfCommanderIdentity": false},
        });
        let answer = self.json(self.req(reqwest::Method::POST, "/decks/v2/").json(&body), "make the deck").await?;
        answer.get("id").and_then(Value::as_i64).ok_or_else(|| AppError::Unavailable("Archidekt made no deck. Try again later.".into()))
    }

    /// The commander's category is the deck's command zone, and the sideboard is out of the deck.
    /// Made when the deck lacks them; a failure here leaves Archidekt's own defaults.
    async fn ensure_category(&self, deck: i64, have: &HashMap<String, Value>, name: &str, in_deck: bool, premier: bool) {
        let ok = have.get(name).is_some_and(|c| c.get("isPremier").and_then(Value::as_bool).unwrap_or(false) == premier);
        if ok {
            return;
        }
        if have.contains_key(name) {
            // There already, set its own way: leave the person's choice alone.
            return;
        }
        let body = json!({"name": name, "includedInDeck": in_deck, "includedInPrice": in_deck, "isPremier": premier, "id": null, "deck": deck});
        if let Err(e) = self.json(self.req(reqwest::Method::POST, "/decks/createCategory/").json(&body), "add a category").await {
            tracing::warn!(error = %e, category = name, "Archidekt category not made");
        }
    }

    async fn set_cards(&self, deck: i64, remove: &[i64], add: &[(i64, &Line)]) -> AppResult<()> {
        let mut cards: Vec<Value> = remove.iter().enumerate().map(|(i, rid)| json!({"action": "remove", "deckRelationId": rid, "patchId": format!("r{i}")})).collect();
        for (i, (cardid, line)) in add.iter().enumerate() {
            cards.push(json!({
                "action": "add",
                "cardid": cardid,
                "categories": line.categories,
                "patchId": format!("a{i}"),
                "modifications": {"quantity": line.qty, "modifier": line.modifier, "customCmc": null, "companion": false, "flippedDefault": false, "label": ",#656565"},
            }));
        }
        self.json(self.req(reqwest::Method::PATCH, &format!("/decks/{deck}/modifyCards/v2/")).json(&json!({ "cards": cards })), "save the cards").await?;
        Ok(())
    }

    async fn rename(&self, deck: i64, name: &str) -> AppResult<()> {
        self.json(self.req(reqwest::Method::PATCH, &format!("/decks/{deck}/update/")).json(&json!({"name": name})), "rename the deck").await?;
        Ok(())
    }
}

// ── sending ─────────────────────────────────────────────────────────────────

#[derive(Serialize, Debug)]
struct Sent {
    url: String,
    /// "created", "updated" or "unchanged".
    result: &'static str,
    /// Lines Archidekt has no card for, left out.
    missing: Vec<String>,
}

/// Record where the deck went, only while the account is still signed in to the Archidekt account
/// the send used: a send that outlived a switch to another account writes nothing.
async fn remember(pool: &SqlitePool, deck_id: &str, user_id: &str, uid: &str, archidekt_id: i64, hash: &str, missing: &[String]) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO archidekt_decks (deck_id, user_id, archidekt_uid, archidekt_id, list_hash, missing, sent_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM archidekt_accounts WHERE user_id = ? AND archidekt_uid = ?)
         ON CONFLICT(deck_id) DO UPDATE SET user_id = excluded.user_id, archidekt_uid = excluded.archidekt_uid,
           archidekt_id = excluded.archidekt_id, list_hash = excluded.list_hash, missing = excluded.missing, sent_at = excluded.sent_at",
    )
    .bind(deck_id)
    .bind(user_id)
    .bind(uid)
    .bind(archidekt_id)
    .bind(hash)
    .bind(serde_json::to_string(missing).unwrap_or_else(|_| "[]".into()))
    .bind(crate::util::now())
    .bind(user_id)
    .bind(uid)
    .execute(pool)
    .await?;
    Ok(())
}

/// Decks being sent now: a second send of the same deck (two tabs, a dialog opened again) waits
/// its turn instead of making a second Archidekt deck. One server process, so this is enough.
static SENDING: std::sync::LazyLock<std::sync::Mutex<HashSet<String>>> = std::sync::LazyLock::new(Default::default);

struct Sending(String);

impl Sending {
    fn start(deck_id: &str) -> AppResult<Self> {
        let mut sending = SENDING.lock().unwrap_or_else(|e| e.into_inner());
        if !sending.insert(deck_id.to_string()) {
            return Err(AppError::Conflict("This deck is already on its way to Archidekt. Try again in a moment.".into()));
        }
        Ok(Self(deck_id.to_string()))
    }
}

impl Drop for Sending {
    fn drop(&mut self) {
        SENDING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

async fn send_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<SendBody>) -> AppResult<Json<Sent>> {
    let (api, secret) = ready(&st)?;
    let (name, version_id, _) = crate::decks::owned_deck(&st.pool, &user.id, &id).await?;
    let version_id = version_id.ok_or_else(|| AppError::BadRequest("This deck has no cards to send yet.".into()))?;
    if body.cards.len() > 500 {
        return Err(AppError::BadRequest("Too many lines.".into()));
    }
    let lines = lines_for(&st.pool, &version_id, &body.cards).await?;
    if lines.is_empty() {
        return Err(AppError::BadRequest("This deck has no cards to send yet.".into()));
    }
    let hash = list_hash(&name, &lines);
    // The Archidekt account signed in now; a deck sent from another one isn't reused.
    let uid: Option<String> = sqlx::query_scalar("SELECT archidekt_uid FROM archidekt_accounts WHERE user_id = ?").bind(&user.id).fetch_optional(&st.pool).await?;
    let Some(uid) = uid else { return Err(AppError::Conflict("Sign in to Archidekt first.".into())) };
    let _sending = Sending::start(&id)?;
    let before: Option<(i64, String, String)> = sqlx::query_as("SELECT archidekt_id, list_hash, missing FROM archidekt_decks WHERE deck_id = ? AND user_id = ? AND archidekt_uid = ?")
        .bind(&id)
        .bind(&user.id)
        .bind(&uid)
        .fetch_optional(&st.pool)
        .await?;
    if let Some((archidekt_id, sent, missing)) = &before
        && *sent == hash
        && !body.force
    {
        let missing = serde_json::from_str(missing).unwrap_or_default();
        return Ok(Json(Sent { url: format!("{DECK_URL}{archidekt_id}"), result: "unchanged", missing }));
    }
    st.limits.archidekt.check_user(&user)?;
    st.limits.archidekt_all.check("all")?;

    let (token, token_uid) = access_token(&st, api, secret, &user.id).await?;
    if token_uid != uid {
        return Err(AppError::Conflict("You signed in to another Archidekt account meanwhile. Try again.".into()));
    }
    let client = Client { http: &st.http, api, token };
    // Each line's own printing first; other printings only for lines Archidekt lacked.
    let firsts: Vec<String> = lines.iter().filter_map(|l| l.uids.first().cloned()).collect();
    let mut ids = client.card_ids(&firsts).await?;
    let rest: Vec<String> = lines
        .iter()
        .filter(|l| !l.uids.iter().any(|u| ids.contains_key(u)))
        .flat_map(|l| l.uids.iter().skip(1).cloned())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if !rest.is_empty() {
        ids.extend(client.card_ids(&rest).await?);
    }
    let mut add = Vec::new();
    let mut missing = Vec::new();
    for l in &lines {
        match l.uids.iter().find_map(|u| ids.get(u)) {
            Some(cardid) => add.push((*cardid, l)),
            None => missing.push(l.name.clone()),
        }
    }
    if add.is_empty() {
        return Err(AppError::Unavailable("Archidekt has none of this deck's cards.".into()));
    }

    let existing = match &before {
        Some((archidekt_id, ..)) => client.deck(*archidekt_id).await?.map(|d| (*archidekt_id, d)),
        None => None,
    };
    let (archidekt_id, relations, categories, result) = match existing {
        Some((archidekt_id, (relations, categories))) => {
            client.rename(archidekt_id, &name).await?;
            (archidekt_id, relations, categories, "updated")
        }
        None => {
            let archidekt_id = client.create(&name).await?;
            // Kept at once, so a failure below updates this deck next time instead of making another.
            remember(&st.pool, &id, &user.id, &uid, archidekt_id, "", &[]).await?;
            let categories = client.deck(archidekt_id).await?.map(|(_, c)| c).unwrap_or_default();
            (archidekt_id, vec![], categories, "created")
        }
    };
    let boards: BTreeMap<&str, bool> = add.iter().flat_map(|(_, l)| l.categories.iter().map(|c| (c.as_str(), true))).collect();
    if boards.contains_key("Commander") {
        client.ensure_category(archidekt_id, &categories, "Commander", true, true).await;
    }
    if boards.contains_key("Sideboard") {
        client.ensure_category(archidekt_id, &categories, "Sideboard", false, false).await;
    }
    client.set_cards(archidekt_id, &relations, &add).await?;
    remember(&st.pool, &id, &user.id, &uid, archidekt_id, &hash, &missing).await?;
    Ok(Json(Sent { url: format!("{DECK_URL}{archidekt_id}"), result, missing }))
}

#[cfg(test)]
mod tests;
