//! Tabletop rooms: zero-ceremony hybrid webcam + phone-camera QR + digital Yama-deck pods.

pub mod cards;
pub mod state;
#[cfg(test)]
mod tests;
pub mod ws;

use crate::auth::{CurrentUser, User};
use crate::error::{AppError, AppResult};
use crate::limits::{ClientAddress, address_key};
use crate::routes::AppState;
use crate::util::new_id;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;
use tokio::time::Instant;

use cards::{DeckSource, ResolvedCard, ScanCandidate, clean_short_text};
use state::{
    MAX_ROOMS, MAX_ROOMS_PER_CREATOR, MAX_SEATS, MAX_WS_BYTES, PeerRole, Room, SeatMode,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/tabletop", post(create_room))
        .route("/api/tabletop/{id}", get(get_room))
        .route("/api/tabletop/{id}/deck", post(load_deck))
        .route("/api/tabletop/{id}/scan-bundle", get(scan_bundle))
        .route("/api/tabletop/{id}/resolve-scan", post(resolve_scan))
        .route("/api/tabletop/{id}/ws", get(connect_ws))
}

#[cfg(test)]
pub(crate) struct DeckLoadHook {
    pub reached: tokio::sync::Notify,
    pub proceed: tokio::sync::Notify,
}

pub enum WsAuth {
    Player {
        key: String,
        seat: Option<usize>,
        seat_token: String,
    },
    Camera {
        seat: usize,
        cam_token: String,
    },
}

pub struct TabletopHub {
    pub rooms: Mutex<HashMap<String, Room>>,
    pub ended: broadcast::Sender<String>,
    #[cfg(test)]
    pub(crate) deck_load_hook: Mutex<Option<Arc<DeckLoadHook>>>,
    #[cfg(test)]
    pub(crate) ws_upgrade_hook: Mutex<Option<Arc<DeckLoadHook>>>,
}

impl Default for TabletopHub {
    fn default() -> Self {
        Self {
            rooms: Mutex::new(HashMap::new()),
            ended: broadcast::channel(256).0,
            #[cfg(test)]
            deck_load_hook: Mutex::new(None),
            #[cfg(test)]
            ws_upgrade_hook: Mutex::new(None),
        }
    }
}

impl TabletopHub {
    #[cfg(test)]
    async fn pause_on_hook(slot: &Mutex<Option<Arc<DeckLoadHook>>>) {
        let hook = slot.lock().unwrap().clone();
        if let Some(h) = hook {
            let notified = h.proceed.notified();
            h.reached.notify_one();
            notified.await;
        }
    }

    #[cfg(test)]
    async fn pause_after_deck_load(&self) {
        Self::pause_on_hook(&self.deck_load_hook).await;
    }

    #[cfg(test)]
    pub(crate) async fn pause_before_ws_register(&self) {
        Self::pause_on_hook(&self.ws_upgrade_hook).await;
    }

    pub fn sweep_expired(&self) {
        let now = Instant::now();
        let mut expired_ids = Vec::new();
        {
            let mut rooms = self.rooms.lock().unwrap();
            rooms.retain(|id, r| {
                if r.is_expired(now) {
                    expired_ids.push(id.clone());
                    false
                } else {
                    true
                }
            });
        }
        for id in expired_ids {
            let _ = self.ended.send(room_end(&id));
        }
    }

    pub fn room_remaining(&self, room_id: &str) -> Option<Duration> {
        self.rooms
            .lock()
            .unwrap()
            .get(room_id)
            .map(|r| r.remaining_lifetime(Instant::now()))
    }

    pub fn has_peer(&self, room_id: &str, peer_id: &str) -> bool {
        self.rooms
            .lock()
            .unwrap()
            .get(room_id)
            .is_some_and(|r| r.peers.iter().any(|p| p.peer_id == peer_id))
    }

    pub fn spawn_sweeper(hub: Arc<Self>) {
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(60));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                hub.sweep_expired();
            }
        });
    }

    pub fn end_for(&self, user_id: &str) {
        let _ = self.ended.send(user_id.to_string());
        let mut closed_rooms = Vec::new();
        let mut kicked_peers = Vec::new();
        {
            let mut rooms = self.rooms.lock().unwrap();
            rooms.retain(|id, room| {
                if room.host_user_id.as_deref() == Some(user_id) {
                    for p in &room.peers {
                        if matches!(p.role, PeerRole::Camera { .. }) {
                            let _ = p.tx.try_send(
                                serde_json::json!({
                                    "type": "camera_stopped",
                                    "reason": "This Tabletop room closed."
                                })
                                .to_string(),
                            );
                        }
                    }
                    closed_rooms.push(id.clone());
                    false
                } else {
                    let mut released_seats: HashSet<usize> = HashSet::new();
                    for seat in &room.seats {
                        if seat.user_id.as_deref() == Some(user_id)
                            || (seat.user_id.is_none() && seat.deck_owner_id.as_deref() == Some(user_id))
                        {
                            released_seats.insert(seat.seat);
                        }
                    }
                    for peer in &room.peers {
                        if peer.user_id.as_deref() == Some(user_id)
                            && let PeerRole::Player { seat: Some(s) } = peer.role
                        {
                            released_seats.insert(s);
                        }
                    }
                    for &s in &released_seats {
                        if let Some(seat) = room.seats.get_mut(s) {
                            seat.release(room.starting_life);
                        }
                    }
                    let mut cleared_decks = false;
                    for seat in &mut room.seats {
                        if !released_seats.contains(&seat.seat)
                            && seat.deck_owner_id.as_deref() == Some(user_id)
                        {
                            seat.clear_deck();
                            cleared_decks = true;
                        }
                    }
                    let before_peers = room.peers.len();
                    room.peers.retain(|p| {
                        let drop = p.user_id.as_deref() == Some(user_id)
                            || match p.role {
                                PeerRole::Player { seat: Some(s) } | PeerRole::Camera { seat: s } => {
                                    released_seats.contains(&s)
                                }
                                PeerRole::Player { seat: None } => false,
                            };
                        if drop {
                            if matches!(p.role, PeerRole::Camera { .. }) {
                                let _ = p.try_send_direct(
                                    serde_json::json!({
                                        "type": "camera_stopped",
                                        "reason": "This phone camera session ended."
                                    })
                                    .to_string(),
                                );
                            }
                            kicked_peers.push(peer_end(id, &p.peer_id));
                            false
                        } else {
                            true
                        }
                    });
                    if !released_seats.is_empty() {
                        room.on_active_seat_released();
                    }
                    if !released_seats.is_empty() || cleared_decks || room.peers.len() != before_peers {
                        room.broadcast_state_now();
                    }
                    true
                }
            });
        }
        for peer_tag in kicked_peers {
            let _ = self.ended.send(peer_tag);
        }
        for id in closed_rooms {
            let _ = self.ended.send(room_end(&id));
        }
    }

    pub fn flush_deferred_broadcast(self: &Arc<Self>, room_id: &str) {
        let next_delay = {
            let mut rooms = self.rooms.lock().unwrap();
            let Some(room) = rooms.get_mut(room_id) else {
                return;
            };
            room.broadcast_flush_scheduled = false;
            if !room.broadcast_dirty {
                return;
            }
            room.try_broadcast_or_defer(Instant::now())
        };
        if let Some(delay) = next_delay {
            let hub = Arc::downgrade(self);
            let rid = room_id.to_string();
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                if let Some(hub) = hub.upgrade() {
                    hub.flush_deferred_broadcast(&rid);
                }
            });
        }
    }
}

pub(crate) fn room_end(room_id: &str) -> String {
    format!("room:{room_id}")
}

pub(crate) fn peer_end(room_id: &str, peer_id: &str) -> String {
    format!("peer:{room_id}:{peer_id}")
}

/// Optional signed-in user extractor (`CurrentUser` does not implement `OptionalFromRequestParts`
/// in Axum 0.8).
pub(crate) struct MaybeUser(pub Option<User>);

impl FromRequestParts<AppState> for MaybeUser {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        match CurrentUser::from_request_parts(parts, state).await {
            Ok(CurrentUser(user)) => Ok(MaybeUser(Some(user))),
            Err(AppError::Unauthorized) => Ok(MaybeUser(None)),
            Err(other) => Err(other),
        }
    }
}

fn rate_key(user: Option<&User>, addr: &ClientAddress) -> String {
    match user {
        Some(u) => format!("u:{}", u.id),
        None => format!("ip:{}", address_key(addr.0)),
    }
}

#[derive(Deserialize, Default)]
struct CreateRoomReq {
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    starting_life: Option<i64>,
    #[serde(default)]
    seat_count: Option<usize>,
    #[serde(default)]
    player_name: Option<String>,
    #[serde(default)]
    mode: Option<SeatMode>,
    #[serde(flatten)]
    source: DeckSource,
}

#[derive(Serialize)]
struct CreateRoomRes {
    id: String,
    share_key: String,
    seat: usize,
    seat_token: String,
    cam_token: String,
    ice_servers: serde_json::Value,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unknown: Vec<String>,
}

fn require_guest_or_user(st: &AppState, user: Option<&crate::auth::User>) -> AppResult<()> {
    if user.is_none() && !st.cfg.guest_mode {
        return Err(AppError::Forbidden(
            "Playing without an account is off right now. Sign in to use Tabletop.".into(),
        ));
    }
    Ok(())
}

async fn ensure_account_live(pool: &sqlx::SqlitePool, user_id: &str) -> AppResult<bool> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL)",
    )
    .bind(user_id)
    .fetch_one(pool)
    .await?;
    Ok(exists)
}

fn check_not_ended(
    ended: &mut broadcast::Receiver<String>,
    caller_uid: Option<&str>,
    deck_owner_id: Option<&str>,
) -> AppResult<()> {
    loop {
        match ended.try_recv() {
            Ok(gone) => {
                if caller_uid == Some(gone.as_str()) {
                    return Err(AppError::Unauthorized);
                }
                if deck_owner_id == Some(gone.as_str()) {
                    return Err(AppError::NotFound("deck"));
                }
            }
            Err(broadcast::error::TryRecvError::Empty | broadcast::error::TryRecvError::Closed) => {
                return Ok(());
            }
            Err(broadcast::error::TryRecvError::Lagged(_)) => {
                return Err(AppError::Conflict("Please try again.".into()));
            }
        }
    }
}

async fn create_room(
    State(st): State<AppState>,
    MaybeUser(user): MaybeUser,
    addr: ClientAddress,
    Json(req): Json<CreateRoomReq>,
) -> AppResult<Json<CreateRoomRes>> {
    require_guest_or_user(&st, user.as_ref())?;
    if !user.as_ref().is_some_and(|u| u.is_admin) {
        st.limits.tabletop_rooms.check(&rate_key(user.as_ref(), &addr))?;
    }

    let format = match req.format.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some("constructed" | "standard" | "modern" | "60") => "constructed".to_string(),
        Some("limited" | "draft" | "sealed") => "limited".to_string(),
        Some("other") => "other".to_string(),
        _ => "commander".to_string(),
    };
    let default_life = if format == "commander" { 40 } else { 20 };
    let starting_life = req.starting_life.unwrap_or(default_life).clamp(1, 999);
    let seat_count = req.seat_count.unwrap_or(1).clamp(1, MAX_SEATS);

    let uid = user.as_ref().map(|u| u.id.clone());
    let host_name = req
        .player_name
        .as_deref()
        .map(|s| clean_short_text(s, 48))
        .filter(|s| !s.is_empty())
        .or_else(|| user.as_ref().map(|u| clean_short_text(&u.display_name, 48)).filter(|s| !s.is_empty()));

    let mut ended = st.tabletop.ended.subscribe();
    let is_commander = format == "commander";
    let mut unknown = Vec::new();
    let loaded_deck = if req.source.has_any() {
        let d = cards::load_deck_for_seat(&st.pool, uid.as_deref(), &req.source, is_commander).await?;
        unknown = d.unknown.clone();
        Some(d)
    } else {
        None
    };
    #[cfg(test)]
    if loaded_deck.is_some() {
        st.tabletop.pause_after_deck_load().await;
    }

    let deck_owner_id = loaded_deck.as_ref().and_then(|d| d.deck_owner_id.clone());
    if let Some(ref u) = uid
        && !ensure_account_live(&st.pool, u).await?
    {
        return Err(AppError::Unauthorized);
    }
    if let Some(ref owner) = deck_owner_id
        && Some(owner.as_str()) != uid.as_deref()
        && !ensure_account_live(&st.pool, owner).await?
    {
        return Err(AppError::NotFound("deck"));
    }

    st.tabletop.sweep_expired();
    let creator_key = uid.clone().unwrap_or_else(|| format!("ip:{}", address_key(addr.0)));

    let id = new_id();
    let mut room = Room::new(
        id.clone(),
        uid.clone(),
        creator_key.clone(),
        format,
        starting_life,
        seat_count,
        host_name,
    );
    room.attach_hub(&st.tabletop);
    if let Some(deck) = loaded_deck {
        let mode = req.mode.unwrap_or(SeatMode::Digital);
        let id_mint = &mut room.id_mint;
        let seat0 = &mut room.seats[0];
        let deck_name = deck.deck_name.clone();
        let hide_title = deck.deck_is_private;
        seat0.load_deck(deck, mode, id_mint);
        let who = seat0.name.clone();
        if hide_title {
            room.push_log(format!("{who} opened table with a deck"));
        } else {
            room.push_log(format!("{who} opened table with {deck_name}"));
        }
    } else {
        let who = room.seats[0].name.clone();
        room.push_log(format!("{who} opened the table"));
    }

    let share_key = room.share_key.clone();
    let seat_token = room.seats[0].seat_token.clone();
    let cam_token = room.seats[0].cam_token.clone();

    let mut rooms = st.tabletop.rooms.lock().unwrap();
    check_not_ended(&mut ended, uid.as_deref(), deck_owner_id.as_deref())?;
    let creator_rooms = rooms.values().filter(|r| r.creator_key == creator_key).count();
    if !user.as_ref().is_some_and(|u| u.is_admin) && creator_rooms >= MAX_ROOMS_PER_CREATOR {
        // A room nobody is in makes way, the one left longest first.
        let left = rooms
            .iter()
            .filter(|(_, r)| r.creator_key == creator_key && r.peers.is_empty())
            .min_by_key(|(_, r)| r.last_active)
            .map(|(id, _)| id.clone());
        let Some(left) = left else {
            return Err(AppError::Conflict(format!("You already have {creator_rooms} open tabletop rooms.")));
        };
        rooms.remove(&left);
        let _ = st.tabletop.ended.send(room_end(&left));
    }
    if rooms.len() >= MAX_ROOMS {
        return Err(AppError::Conflict("Too many active tabletop rooms right now. Try again shortly.".into()));
    }
    rooms.insert(id.clone(), room);

    Ok(Json(CreateRoomRes {
        id,
        share_key,
        seat: 0,
        seat_token,
        cam_token,
        ice_servers: st.cfg.ice_servers.clone(),
        unknown,
    }))
}

#[derive(Deserialize, Default)]
struct RoomKeyQuery {
    #[serde(default)]
    key: String,
}

#[derive(Serialize)]
struct RoomInfoRes {
    id: String,
    format: String,
    starting_life: i64,
    seat_count: usize,
    ice_servers: serde_json::Value,
}

async fn get_room(
    State(st): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path(id): Path<String>,
    Query(q): Query<RoomKeyQuery>,
) -> AppResult<Json<RoomInfoRes>> {
    require_guest_or_user(&st, user.as_ref())?;
    st.tabletop.sweep_expired();
    let rooms = st.tabletop.rooms.lock().unwrap();
    let room = rooms.get(&id).ok_or(AppError::NotFound("tabletop room"))?;
    if !room.has_access(user.as_ref().map(|u| u.id.as_str()), &q.key) {
        return Err(AppError::Forbidden("That room link isn't right or has expired.".into()));
    }
    Ok(Json(RoomInfoRes {
        id: room.id.clone(),
        format: room.format.clone(),
        starting_life: room.starting_life,
        seat_count: room.seats.len(),
        ice_servers: st.cfg.ice_servers.clone(),
    }))
}

#[derive(Deserialize)]
struct LoadDeckReq {
    #[serde(default)]
    key: String,
    seat: usize,
    seat_token: String,
    #[serde(default)]
    mode: Option<SeatMode>,
    #[serde(flatten)]
    source: DeckSource,
}

#[derive(Serialize)]
struct LoadDeckRes {
    ok: bool,
    deck_name: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unknown: Vec<String>,
}

async fn load_deck(
    State(st): State<AppState>,
    MaybeUser(user): MaybeUser,
    addr: ClientAddress,
    Path(id): Path<String>,
    Json(req): Json<LoadDeckReq>,
) -> AppResult<Json<LoadDeckRes>> {
    require_guest_or_user(&st, user.as_ref())?;
    if let Some(u) = &user {
        st.limits.deck_writes.check_user(u)?;
    } else {
        st.limits.public_deck_checks.check(&address_key(addr.0))?;
    }
    if !req.source.has_any() {
        return Err(AppError::bad("Choose a deck, precon, or paste a list."));
    }

    st.tabletop.sweep_expired();
    let room_format = {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&id).ok_or(AppError::NotFound("tabletop room"))?;
        if !room.has_access(user.as_ref().map(|u| u.id.as_str()), &req.key) {
            return Err(AppError::Forbidden("That room link isn't right or has expired.".into()));
        }
        let seat = room.seats.get(req.seat).ok_or(AppError::NotFound("seat"))?;
        if !seat.claimed || req.seat_token.is_empty() || seat.seat_token != req.seat_token {
            return Err(AppError::Forbidden("Take that seat first before loading a deck into it.".into()));
        }
        room.format.clone()
    };

    let mut ended = st.tabletop.ended.subscribe();
    let deck = cards::load_deck_for_seat(
        &st.pool,
        user.as_ref().map(|u| u.id.as_str()),
        &req.source,
        room_format == "commander",
    )
    .await?;
    #[cfg(test)]
    st.tabletop.pause_after_deck_load().await;

    if let Some(ref u) = user
        && !ensure_account_live(&st.pool, &u.id).await?
    {
        return Err(AppError::Unauthorized);
    }
    if let Some(ref owner) = deck.deck_owner_id
        && Some(owner.as_str()) != user.as_ref().map(|u| u.id.as_str())
        && !ensure_account_live(&st.pool, owner).await?
    {
        return Err(AppError::NotFound("deck"));
    }

    let deck_name = deck.deck_name.clone();
    let unknown = deck.unknown.clone();

    let mut rooms = st.tabletop.rooms.lock().unwrap();
    check_not_ended(
        &mut ended,
        user.as_ref().map(|u| u.id.as_str()),
        deck.deck_owner_id.as_deref(),
    )?;
    let room = rooms.get_mut(&id).ok_or(AppError::NotFound("tabletop room"))?;
    room.attach_hub(&st.tabletop);
    let id_mint = &mut room.id_mint;
    let seat = room.seats.get_mut(req.seat).ok_or(AppError::NotFound("seat"))?;
    if !seat.claimed || seat.seat_token != req.seat_token {
        return Err(AppError::Forbidden("That seat is no longer held by this device.".into()));
    }
    if let Some(ref existing_uid) = seat.user_id
        && user.as_ref().map(|u| u.id.as_str()) != Some(existing_uid.as_str())
    {
        return Err(AppError::Forbidden("That seat belongs to another signed-in player.".into()));
    }
    if seat.user_id.is_none() {
        seat.user_id = user.as_ref().map(|u| u.id.clone());
    }
    let mode = req.mode.unwrap_or(seat.mode);
    let hide_title = deck.deck_is_private;
    seat.load_deck(deck, mode, id_mint);
    let who = seat.name.clone();
    if hide_title {
        room.push_log(format!("{who} loaded a deck"));
    } else {
        room.push_log(format!("{who} loaded {deck_name}"));
    }
    ws::demote_unauthorized_seat_players(room, req.seat);
    room.touch();
    room.broadcast_state();

    Ok(Json(LoadDeckRes { ok: true, deck_name, unknown }))
}

#[derive(Deserialize, Default)]
struct ScanBundleQuery {
    #[serde(default)]
    key: String,
    #[serde(default)]
    can: Option<String>,
    #[serde(default)]
    seat: Option<usize>,
    #[serde(default)]
    cam: String,
}

async fn scan_bundle(
    State(st): State<AppState>,
    MaybeUser(user): MaybeUser,
    addr: ClientAddress,
    Path(id): Path<String>,
    Query(q): Query<ScanBundleQuery>,
) -> AppResult<Json<crate::scan::BundleInfo>> {
    if !user.as_ref().is_some_and(|u| u.is_admin) {
        st.limits.guest_search.check(&rate_key(user.as_ref(), &addr))?;
    }
    st.tabletop.sweep_expired();
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&id).ok_or(AppError::NotFound("tabletop room"))?;
        let cam_ok = q.seat.is_some_and(|s| {
            room.seats
                .get(s)
                .is_some_and(|st| st.claimed && !q.cam.is_empty() && st.cam_token == q.cam)
        });
        if !cam_ok {
            require_guest_or_user(&st, user.as_ref())?;
            if !room.has_access(user.as_ref().map(|u| u.id.as_str()), &q.key) {
                return Err(AppError::Forbidden("That room link isn't right or has expired.".into()));
            }
        }
    }
    Ok(Json(crate::scan::bundle_info_for(&st, q.can.as_deref(), user.is_some()).await?))
}

#[derive(Deserialize)]
struct ResolveScanReq {
    #[serde(default)]
    key: String,
    #[serde(default)]
    seat: Option<usize>,
    #[serde(default)]
    seat_token: String,
    #[serde(default)]
    candidates: Vec<ScanCandidate>,
    #[serde(default)]
    query: Option<String>,
}

#[derive(Serialize)]
struct ResolveScanRes {
    best: Option<ResolvedCard>,
    matches: Vec<ResolvedCard>,
}

async fn resolve_scan(
    State(st): State<AppState>,
    MaybeUser(user): MaybeUser,
    addr: ClientAddress,
    Path(id): Path<String>,
    Json(req): Json<ResolveScanReq>,
) -> AppResult<Json<ResolveScanRes>> {
    require_guest_or_user(&st, user.as_ref())?;
    if !user.as_ref().is_some_and(|u| u.is_admin) {
        st.limits.tabletop_scans.check(&rate_key(user.as_ref(), &addr))?;
    }
    st.tabletop.sweep_expired();
    let seat_oracles: Option<HashSet<String>> = {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&id).ok_or(AppError::NotFound("tabletop room"))?;
        if !room.has_access(user.as_ref().map(|u| u.id.as_str()), &req.key) {
            return Err(AppError::Forbidden("That room link isn't right or has expired.".into()));
        }
        let caller_uid = user.as_ref().map(|u| u.id.as_str());
        req.seat
            .and_then(|s| room.seats.get(s))
            .filter(|s| s.can_use_deck_prior(caller_uid, &req.seat_token))
            .map(|s| s.private_oracles.clone())
    };

    let (best, matches) = cards::resolve_scan(&st.pool, seat_oracles.as_ref(), &req.candidates, req.query.as_deref()).await?;
    Ok(Json(ResolveScanRes { best, matches }))
}

#[derive(Deserialize, Default)]
struct WsQuery {
    #[serde(default)]
    role: String,
    #[serde(default)]
    key: String,
    #[serde(default)]
    seat: Option<usize>,
    #[serde(default)]
    seat_token: String,
    #[serde(default)]
    cam: String,
}

async fn connect_ws(
    State(st): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path(id): Path<String>,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> AppResult<Response> {
    let mut ended = st.tabletop.ended.subscribe();
    if let Some(u) = &user
        && !ensure_account_live(&st.pool, &u.id).await?
    {
        return Err(AppError::Unauthorized);
    }

    st.tabletop.sweep_expired();
    let auth = {
        let rooms = st.tabletop.rooms.lock().unwrap();
        check_not_ended(&mut ended, user.as_ref().map(|u| u.id.as_str()), None)?;
        let room = rooms.get(&id).ok_or(AppError::NotFound("tabletop room"))?;
        if q.role == "camera" {
            let s = q.seat.ok_or_else(|| AppError::bad("missing seat for camera"))?;
            let seat = room.seats.get(s).ok_or(AppError::NotFound("seat"))?;
            if !seat.claimed || q.cam.is_empty() || seat.cam_token != q.cam {
                return Err(AppError::Forbidden("That phone camera code has expired. Open Phone camera again on your seat.".into()));
            }
            WsAuth::Camera { seat: s, cam_token: q.cam }
        } else {
            require_guest_or_user(&st, user.as_ref())?;
            if !room.has_access(user.as_ref().map(|u| u.id.as_str()), &q.key) {
                return Err(AppError::Forbidden("That room link isn't right or has expired.".into()));
            }
            WsAuth::Player {
                key: q.key,
                seat: q.seat,
                seat_token: q.seat_token,
            }
        }
    };

    let hub = st.tabletop.clone();
    let pool = st.pool.clone();
    let ice_servers = st.cfg.ice_servers.clone();
    let user_id = user.as_ref().map(|u| u.id.clone());
    let display_name = user.as_ref().map(|u| clean_short_text(&u.display_name, 48)).unwrap_or_default();

    Ok(ws.max_message_size(MAX_WS_BYTES).on_upgrade(move |socket| {
        ws::run_socket(hub, pool, id, auth, user_id, display_name, ice_servers, ended, socket)
    }))
}
