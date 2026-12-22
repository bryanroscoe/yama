//! In-memory room state, caps, hidden-information projection, and sandbox mechanics for Tabletop.

use super::cards::{CardSnap, LoadedSeatDeck, clean_short_text};
use crate::cards::Ruling;
use crate::util::{random_token, sha256_hex};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use uuid::Uuid;

const ID_HALF_BITS: u32 = 26;
const ID_HALF_MASK: u64 = (1u64 << ID_HALF_BITS) - 1;
const ID_DOMAIN_MASK: u64 = (1u64 << (ID_HALF_BITS * 2)) - 1;

fn mix64(mut z: u64) -> u64 {
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// Keyed 52-bit pseudorandom permutation generating unique, JS-safe, non-sequential card IDs.
pub struct InstanceIdMint {
    seq: u64,
    k0: u64,
    k1: u64,
}

impl Default for InstanceIdMint {
    fn default() -> Self {
        Self::new()
    }
}

impl InstanceIdMint {
    pub fn new() -> Self {
        let bytes = Uuid::new_v4().into_bytes();
        let k0 = u64::from_le_bytes(bytes[..8].try_into().unwrap());
        let k1 = u64::from_le_bytes(bytes[8..16].try_into().unwrap());
        Self { seq: 1, k0, k1 }
    }

    pub fn next(&mut self) -> u64 {
        loop {
            let x = self.seq & ID_DOMAIN_MASK;
            self.seq = self.seq.wrapping_add(1);
            let mut l = x & ID_HALF_MASK;
            let mut r = (x >> ID_HALF_BITS) & ID_HALF_MASK;
            for round in 0..6u64 {
                let rk = self.k0.wrapping_add(round.wrapping_mul(0x9e37_79b9_7f4a_7c15));
                let f = mix64(r ^ rk ^ self.k1.rotate_left((round as u32) * 11)) & ID_HALF_MASK;
                let next_l = r;
                let next_r = l ^ f;
                l = next_l;
                r = next_r;
            }
            let out = (r << ID_HALF_BITS) | l;
            if out != 0 {
                return out;
            }
        }
    }
}

pub const MAX_ROOMS: usize = 64;
pub const MAX_ROOMS_PER_CREATOR: usize = 4;
pub const MAX_SEATS: usize = 6;
pub const MAX_PEERS_PER_ROOM: usize = 24;
pub const MAX_MARKERS_PER_SEAT: usize = 40;
pub const MAX_COMMANDER_DAMAGE_ENTRIES: usize = 32;
pub const MAX_BATTLEFIELD_PER_SEAT: usize = 250;
pub const MAX_SPOTLIGHT: usize = 40;
pub const MAX_LOG_ENTRIES: usize = 120;
pub const MAX_WS_BYTES: usize = 64 * 1024;
/// Holds the offers and candidates of a full room arriving at once (`MAX_PEER_QUEUED_BYTES` bounds the memory).
pub const PEER_QUEUE: usize = 128;
pub const MAX_PEER_QUEUED_BYTES: usize = 256 * 1024;
pub const MIN_BROADCAST_INTERVAL: Duration = Duration::from_millis(50);
pub const ROOM_BROADCAST_BYTE_BURST: f64 = 2.0 * 1024.0 * 1024.0;
pub const MAX_ROOM_BROADCAST_BYTES_PER_SEC: f64 = 2.0 * 1024.0 * 1024.0;
pub const ROOM_CMD_BURST: f64 = 40.0;
pub const ROOM_CMD_PER_SEC: f64 = 20.0;
/// A dropped offer or answer leaves a black video, so these fit six seats, each with a laptop and
/// a phone, reconnecting together: 132 one-way links of about five messages.
pub const ROOM_RTC_BURST: f64 = 1000.0;
pub const ROOM_RTC_PER_SEC: f64 = 200.0;
/// A signaling message counts once per this many bytes. An offer is under 16 KB.
const RTC_BYTES_PER_TOKEN: usize = 16 * 1024;
pub const ROOM_IDLE_TTL: Duration = Duration::from_secs(3 * 3600);
/// How long a room with nobody connected waits for someone to come back.
pub const EMPTY_ROOM_TTL: Duration = Duration::from_secs(10 * 60);
pub const ROOM_MAX_AGE: Duration = Duration::from_secs(24 * 3600);

pub struct TokenBucket {
    tokens: f64,
    burst: f64,
    per_sec: f64,
    at: Instant,
}

impl TokenBucket {
    pub fn new(burst: f64, per_sec: f64) -> Self {
        Self { tokens: burst, burst, per_sec, at: Instant::now() }
    }

    pub fn allow(&mut self) -> bool {
        self.take(1.0)
    }

    fn take(&mut self, cost: f64) -> bool {
        let now = Instant::now();
        let elapsed = now.saturating_duration_since(self.at).as_secs_f64();
        self.at = now;
        self.tokens = (self.tokens + elapsed * self.per_sec).min(self.burst);
        if self.tokens < cost {
            return false;
        }
        self.tokens -= cost;
        true
    }
}

/// Shared per-room WebSocket command and WebRTC signaling rate limiter across all room sockets.
pub struct RoomWsBudget {
    commands: std::sync::Mutex<TokenBucket>,
    signaling: std::sync::Mutex<TokenBucket>,
    /// People without a seat share their own budgets, so they can't crowd out the players.
    spectator_commands: std::sync::Mutex<TokenBucket>,
    spectator_signaling: std::sync::Mutex<TokenBucket>,
}

impl Default for RoomWsBudget {
    fn default() -> Self {
        Self {
            commands: std::sync::Mutex::new(TokenBucket::new(ROOM_CMD_BURST, ROOM_CMD_PER_SEC)),
            spectator_commands: std::sync::Mutex::new(TokenBucket::new(ROOM_CMD_BURST, ROOM_CMD_PER_SEC)),
            signaling: std::sync::Mutex::new(TokenBucket::new(ROOM_RTC_BURST, ROOM_RTC_PER_SEC)),
            spectator_signaling: std::sync::Mutex::new(TokenBucket::new(ROOM_RTC_BURST, ROOM_RTC_PER_SEC)),
        }
    }
}

impl RoomWsBudget {
    pub fn allow_command(&self, seated: bool) -> bool {
        let budget = if seated { &self.commands } else { &self.spectator_commands };
        budget.lock().unwrap().allow()
    }

    pub fn allow_signaling(&self, seated: bool, bytes: usize) -> bool {
        let budget = if seated { &self.signaling } else { &self.spectator_signaling };
        budget.lock().unwrap().take(bytes.div_ceil(RTC_BYTES_PER_TOKEN).max(1) as f64)
    }
}

pub fn short_token() -> String {
    sha256_hex(&random_token())[..32].to_string()
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn shuffle_vec<T>(items: &mut [T]) {
    let n = items.len();
    for i in (1..n).rev() {
        let range = (i + 1) as u64;
        let limit = u64::MAX - (u64::MAX % range);
        let r = loop {
            let bytes = uuid::Uuid::new_v4().into_bytes();
            let v = u64::from_le_bytes(bytes[..8].try_into().unwrap());
            if v < limit {
                break (v % range) as usize;
            }
        };
        items.swap(i, r);
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SeatMode {
    #[serde(alias = "physical")]
    Video,
    Digital,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Zone {
    Library,
    Hand,
    Battlefield,
    Graveyard,
    Exile,
    Command,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CardInstance {
    pub id: u64,
    pub card: CardSnap,
    #[serde(default)]
    pub is_token: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BattlefieldCard {
    pub id: u64,
    pub card: CardSnap,
    pub is_token: bool,
    pub x: f32,
    pub y: f32,
    pub tapped: bool,
    pub face_down: bool,
    pub transformed: bool,
    pub counters: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BattlefieldCardView {
    pub id: u64,
    pub card: CardSnap,
    pub is_token: bool,
    pub x: f32,
    pub y: f32,
    pub tapped: bool,
    pub face_down: bool,
    pub hidden: bool,
    pub transformed: bool,
    pub counters: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MatMarker {
    pub id: String,
    pub x: f32,
    pub y: f32,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oracle_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SpotlightEntry {
    pub id: String,
    pub seat: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_seat: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quad: Option<[[f32; 2]; 4]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_peer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_video_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_rotated: Option<bool>,
    pub actor_name: String,
    pub card: CardSnap,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rulings: Option<Vec<Ruling>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LogEntry {
    pub seq: u64,
    pub text: String,
    pub at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerRole {
    Player { seat: Option<usize> },
    Camera { seat: usize },
}

pub struct PeerConn {
    pub peer_id: String,
    pub user_id: Option<String>,
    pub display_name: String,
    pub role: PeerRole,
    pub has_video: bool,
    pub has_audio: bool,
    pub video_seq: u64,
    pub tx: mpsc::Sender<String>,
    pub state_tx: Option<watch::Sender<Option<Arc<String>>>>,
    pub queued_bytes: Arc<AtomicUsize>,
}

impl PeerConn {
    /// Enqueue a direct message only when the peer's unread direct queue stays within
    /// `MAX_PEER_QUEUED_BYTES`, bounding memory held for stalled sockets.
    pub fn try_send_direct(&self, msg: String) -> bool {
        let len = msg.len();
        let prev = self.queued_bytes.fetch_add(len, Ordering::AcqRel);
        if prev.saturating_add(len) > MAX_PEER_QUEUED_BYTES {
            self.queued_bytes.fetch_sub(len, Ordering::AcqRel);
            return false;
        }
        if self.tx.try_send(msg).is_err() {
            self.queued_bytes.fetch_sub(len, Ordering::AcqRel);
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct PeerSummary {
    pub peer_id: String,
    pub seat: Option<usize>,
    pub kind: &'static str,
    pub has_video: bool,
    pub has_audio: bool,
}

pub struct SeatState {
    pub seat: usize,
    pub claimed: bool,
    pub seat_token: String,
    pub cam_token: String,
    pub user_id: Option<String>,
    pub name: String,
    pub mode: SeatMode,
    pub life: i64,
    pub poison: i64,
    pub commander_tax: i64,
    pub commander_damage: BTreeMap<String, i64>,
    pub eliminated: bool,
    pub camera_rotated: bool,
    pub seat_video_seq: u64,
    pub last_effective_video_key: Option<(String, u64, bool)>,
    pub markers: Vec<MatMarker>,
    pub deck_owner_id: Option<String>,
    pub deck_is_private: bool,
    pub deck_id: Option<String>,
    pub deck_version_id: Option<String>,
    pub deck_name: Option<String>,
    pub commander_names: Vec<String>,
    pub commander_art: Option<String>,
    pub commander_artist: Option<String>,
    pub color_identity: String,
    /// Server-only: never serialized to any peer so private deck lists stay private.
    pub private_oracles: HashSet<String>,
    pub commander_ids: HashSet<u64>,
    pub library: Vec<CardInstance>,
    pub hand: Vec<CardInstance>,
    pub command_zone: Vec<CardInstance>,
    pub battlefield: Vec<BattlefieldCard>,
    pub graveyard: Vec<CardInstance>,
    pub exile: Vec<CardInstance>,
    pub mulligans: u32,
    pub top_revealed: bool,
    pub library_epoch: u64,
    pub library_rev: u64,
}

impl SeatState {
    pub fn new(seat: usize, starting_life: i64, claimed: bool) -> Self {
        Self {
            seat,
            claimed,
            seat_token: short_token(),
            cam_token: short_token(),
            user_id: None,
            name: format!("Seat {}", seat + 1),
            mode: SeatMode::Video,
            life: starting_life,
            poison: 0,
            commander_tax: 0,
            commander_damage: BTreeMap::new(),
            eliminated: false,
            camera_rotated: false,
            seat_video_seq: 0,
            last_effective_video_key: None,
            markers: Vec::new(),
            deck_owner_id: None,
            deck_is_private: false,
            deck_id: None,
            deck_version_id: None,
            deck_name: None,
            commander_names: Vec::new(),
            commander_art: None,
            commander_artist: None,
            color_identity: String::new(),
            private_oracles: HashSet::new(),
            commander_ids: HashSet::new(),
            library: Vec::new(),
            hand: Vec::new(),
            command_zone: Vec::new(),
            battlefield: Vec::new(),
            graveyard: Vec::new(),
            exile: Vec::new(),
            mulligans: 0,
            top_revealed: false,
            library_epoch: 0,
            library_rev: 0,
        }
    }

    pub fn bump_library_rev(&mut self) {
        self.library_rev = self.library_rev.saturating_add(1);
    }

    pub fn bump_library_epoch(&mut self) {
        self.library_epoch = self.library_epoch.saturating_add(1);
        self.library_rev = self.library_rev.saturating_add(1);
    }

    /// Clear all deck cards, metadata, and private priors while preserving seat identity/claims.
    pub fn clear_deck(&mut self) {
        self.mode = SeatMode::Video;
        self.deck_owner_id = None;
        self.deck_is_private = false;
        self.deck_id = None;
        self.deck_version_id = None;
        self.deck_name = None;
        self.commander_names.clear();
        self.commander_art = None;
        self.commander_artist = None;
        self.color_identity.clear();
        self.private_oracles.clear();
        self.commander_ids.clear();
        self.library.clear();
        self.hand.clear();
        self.command_zone.clear();
        self.battlefield.clear();
        self.graveyard.clear();
        self.exile.clear();
        self.mulligans = 0;
        self.top_revealed = false;
        self.commander_tax = 0;
        self.bump_library_epoch();
    }

    /// Fully reset a vacated seat so the next player never inherits cards, life, or decklist priors.
    pub fn release(&mut self, starting_life: i64) {
        let next_epoch = self.library_epoch.saturating_add(1);
        let next_rev = self.library_rev.saturating_add(1);
        *self = Self::new(self.seat, starting_life, false);
        self.library_epoch = next_epoch;
        self.library_rev = next_rev;
    }

    /// Remint a card's instance ID across hidden transitions while keeping commander tracking in sync.
    pub fn remint_card_id(&mut self, old_id: u64, id_mint: &mut InstanceIdMint) -> u64 {
        let new_id = id_mint.next();
        if self.commander_ids.remove(&old_id) {
            self.commander_ids.insert(new_id);
        }
        new_id
    }

    pub fn load_deck(&mut self, deck: LoadedSeatDeck, mode: SeatMode, id_mint: &mut InstanceIdMint) {
        self.clear_deck();
        self.deck_owner_id = deck.deck_owner_id;
        self.deck_is_private = deck.deck_is_private;
        self.deck_id = deck.deck_id;
        self.deck_version_id = deck.deck_version_id;
        self.deck_name = Some(deck.deck_name);
        self.commander_names = deck.commander_names;
        self.commander_art = deck.commander_art;
        self.commander_artist = deck.commander_artist;
        self.color_identity = deck.color_identity;
        self.private_oracles = deck.private_oracles;
        self.mode = mode;

        let mut commanders = deck.commanders;
        shuffle_vec(&mut commanders);
        for card in commanders {
            let id = id_mint.next();
            self.commander_ids.insert(id);
            self.command_zone.push(CardInstance { id, card, is_token: false });
        }
        let mut main = deck.main;
        shuffle_vec(&mut main);
        for card in main {
            let id = id_mint.next();
            self.library.push(CardInstance { id, card, is_token: false });
        }
        self.draw_n(7);
    }

    pub fn draw_n(&mut self, count: usize) -> usize {
        let n = count.min(self.library.len());
        let drawn: Vec<CardInstance> = self.library.drain(..n).collect();
        let actual = drawn.len();
        self.hand.extend(drawn);
        if actual > 0 {
            self.bump_library_rev();
        }
        actual
    }

    pub fn mulligan(&mut self, id_mint: &mut InstanceIdMint) {
        let back: Vec<CardInstance> = self.hand.drain(..).collect();
        self.library.extend(back);
        self.shuffle_library(id_mint);
        self.draw_n(7);
        self.mulligans = self.mulligans.saturating_add(1);
    }

    pub fn shuffle_library(&mut self, id_mint: &mut InstanceIdMint) {
        shuffle_vec(&mut self.library);
        let len = self.library.len();
        for idx in 0..len {
            let old_id = self.library[idx].id;
            let new_id = self.remint_card_id(old_id, id_mint);
            self.library[idx].id = new_id;
        }
        self.bump_library_epoch();
    }

    pub fn untap_all(&mut self) {
        for card in &mut self.battlefield {
            card.tapped = false;
        }
    }

    pub fn mill_n(&mut self, count: usize) -> Vec<CardInstance> {
        let n = count.min(self.library.len());
        let milled: Vec<CardInstance> = self.library.drain(..n).collect();
        for c in milled.iter().cloned() {
            self.graveyard.insert(0, c);
        }
        if !milled.is_empty() {
            self.bump_library_rev();
        }
        milled
    }

    #[allow(clippy::too_many_arguments)]
    pub fn move_card(
        &mut self,
        instance_id: u64,
        from: Zone,
        to: Zone,
        to_bottom: bool,
        x: Option<f32>,
        y: Option<f32>,
        face_down: Option<bool>,
        id_mint: &mut InstanceIdMint,
    ) -> Result<(u64, CardSnap, bool), &'static str> {
        let projected_bf = if from == Zone::Battlefield {
            self.battlefield.len().saturating_sub(1)
        } else {
            self.battlefield.len()
        };
        if to == Zone::Battlefield && projected_bf >= MAX_BATTLEFIELD_PER_SEAT {
            return Err("battlefield limit reached");
        }

        let (mut inst, was_tapped, was_face_down, was_transformed, prev_counters, prev_note, prev_pos) = match from {
            Zone::Library => {
                let pos = self.library.iter().position(|c| c.id == instance_id).ok_or("card not in library")?;
                (self.library.remove(pos), false, false, false, 0, None, None)
            }
            Zone::Hand => {
                let pos = self.hand.iter().position(|c| c.id == instance_id).ok_or("card not in hand")?;
                (self.hand.remove(pos), false, false, false, 0, None, None)
            }
            Zone::Graveyard => {
                let pos = self.graveyard.iter().position(|c| c.id == instance_id).ok_or("card not in graveyard")?;
                (self.graveyard.remove(pos), false, false, false, 0, None, None)
            }
            Zone::Exile => {
                let pos = self.exile.iter().position(|c| c.id == instance_id).ok_or("card not in exile")?;
                (self.exile.remove(pos), false, false, false, 0, None, None)
            }
            Zone::Command => {
                let pos = self.command_zone.iter().position(|c| c.id == instance_id).ok_or("card not in command zone")?;
                (self.command_zone.remove(pos), false, false, false, 0, None, None)
            }
            Zone::Battlefield => {
                let pos = self.battlefield.iter().position(|c| c.id == instance_id).ok_or("card not on battlefield")?;
                let bf = self.battlefield.remove(pos);
                let inst = CardInstance { id: bf.id, card: bf.card, is_token: bf.is_token };
                (inst, bf.tapped, bf.face_down, bf.transformed, bf.counters, bf.note, Some((bf.x, bf.y)))
            }
        };

        let snap = inst.card.clone();

        // Tokens cease to exist outside the battlefield.
        if inst.is_token && to != Zone::Battlefield {
            if from == Zone::Library {
                self.bump_library_rev();
            }
            return Ok((inst.id, snap, false));
        }

        let mut result_face_down = false;
        let result_id = match to {
            Zone::Library => {
                if from != Zone::Library {
                    inst.id = self.remint_card_id(inst.id, id_mint);
                }
                let id = inst.id;
                if to_bottom {
                    self.library.push(inst);
                } else {
                    self.library.insert(0, inst);
                }
                id
            }
            Zone::Hand => {
                inst.id = self.remint_card_id(inst.id, id_mint);
                let id = inst.id;
                self.hand.push(inst);
                id
            }
            Zone::Graveyard => {
                let id = inst.id;
                self.graveyard.insert(0, inst);
                id
            }
            Zone::Exile => {
                let id = inst.id;
                self.exile.insert(0, inst);
                id
            }
            Zone::Command => {
                let id = inst.id;
                self.command_zone.push(inst);
                id
            }
            Zone::Battlefield => {
                let same_battlefield = from == Zone::Battlefield;
                let next_face_down =
                    face_down.unwrap_or(if same_battlefield { was_face_down } else { false });
                if next_face_down && (!same_battlefield || !was_face_down) {
                    inst.id = self.remint_card_id(inst.id, id_mint);
                }
                let id = inst.id;
                result_face_down = next_face_down;
                let idx = self.battlefield.len();
                let default_x = prev_pos.map_or_else(|| 0.14 + ((idx % 6) as f32) * 0.14, |(px, _)| px);
                let is_land = !next_face_down && inst.card.type_line.to_ascii_lowercase().contains("land");
                let default_y = prev_pos.map_or_else(
                    || if is_land { 0.72 } else { 0.30 + (((idx / 6) % 2) as f32) * 0.18 },
                    |(_, py)| py,
                );
                self.battlefield.push(BattlefieldCard {
                    id,
                    card: inst.card,
                    is_token: inst.is_token,
                    x: x.unwrap_or(default_x).clamp(0.05, 0.95),
                    y: y.unwrap_or(default_y).clamp(0.06, 0.94),
                    tapped: if same_battlefield { was_tapped } else { false },
                    face_down: next_face_down,
                    transformed: if same_battlefield && !next_face_down { was_transformed } else { false },
                    counters: if same_battlefield { prev_counters } else { 0 },
                    note: if same_battlefield { prev_note } else { None },
                });
                id
            }
        };
        if from == Zone::Library || to == Zone::Library {
            self.bump_library_rev();
        }
        Ok((result_id, snap, result_face_down))
    }

    /// The newest connection wins: after a reconnect, the old socket can linger until it times out.
    pub fn active_video_peer<'a>(&self, peers: &'a [PeerConn]) -> Option<&'a PeerConn> {
        let phone_cam = peers.iter().rev().find(|p| matches!(p.role, PeerRole::Camera { seat } if seat == self.seat && p.has_video));
        let player_cam = peers.iter().rev().find(|p| matches!(p.role, PeerRole::Player { seat: Some(s) } if s == self.seat && p.has_video));
        phone_cam.or(player_cam)
    }

    pub fn matches_video_source(
        &self,
        peers: &[PeerConn],
        peer_id: &str,
        video_seq: u64,
        rotated: bool,
    ) -> bool {
        self.claimed
            && self.mode == SeatMode::Video
            && self.camera_rotated == rotated
            && !peer_id.is_empty()
            && video_seq > 0
            && self.seat_video_seq == video_seq
            && self
                .active_video_peer(peers)
                .is_some_and(|p| p.peer_id == peer_id)
    }

    /// Check whether a caller/peer account is permitted to hold this seat (fencing private decks and bound seats).
    pub fn can_hold_player_seat(&self, caller_user_id: Option<&str>) -> bool {
        if !self.claimed {
            return false;
        }
        if self.deck_is_private
            && (self.deck_owner_id.is_none() || caller_user_id != self.deck_owner_id.as_deref())
        {
            return false;
        }
        if let Some(ref owner_uid) = self.user_id
            && caller_user_id != Some(owner_uid.as_str())
        {
            return false;
        }
        true
    }

    /// Check whether a reconnecting WebSocket player can restore this seat via `seat_token`.
    pub fn can_restore_player_session(&self, caller_user_id: Option<&str>, req_seat_token: &str) -> bool {
        !req_seat_token.is_empty()
            && self.seat_token == req_seat_token
            && self.can_hold_player_seat(caller_user_id)
    }

    /// Authorize using this seat's loaded decklist prior when disambiguating `/resolve-scan`.
    pub fn can_use_deck_prior(&self, caller_user_id: Option<&str>, req_seat_token: &str) -> bool {
        !self.private_oracles.is_empty()
            && self.can_restore_player_session(caller_user_id, req_seat_token)
    }

    pub fn view_for(&self, viewer_seat: Option<usize>, peers: &[PeerConn]) -> SeatView {
        let is_owner = viewer_seat == Some(self.seat);
        let hide_deck_meta = self.deck_is_private && !is_owner;
        let audio_peer = peers.iter().rev().find(|p| matches!(p.role, PeerRole::Player { seat: Some(s) } if s == self.seat && p.has_audio));
        let phone_camera_connected = peers.iter().any(|p| matches!(p.role, PeerRole::Camera { seat } if seat == self.seat));

        let battlefield = self
            .battlefield
            .iter()
            .map(|bf| {
                let hidden = bf.face_down && !is_owner;
                BattlefieldCardView {
                    id: bf.id,
                    card: if hidden { CardSnap::face_down_redacted() } else { bf.card.clone() },
                    is_token: if hidden { false } else { bf.is_token },
                    x: bf.x,
                    y: bf.y,
                    tapped: bf.tapped,
                    face_down: bf.face_down,
                    hidden,
                    transformed: if hidden { false } else { bf.transformed },
                    counters: bf.counters,
                    note: if hidden { None } else { bf.note.clone() },
                }
            })
            .collect();

        let active_cam = self.active_video_peer(peers);
        SeatView {
            seat: self.seat,
            claimed: self.claimed,
            name: self.name.clone(),
            mode: self.mode,
            life: self.life,
            poison: self.poison,
            commander_tax: self.commander_tax,
            commander_damage: self.commander_damage.clone(),
            eliminated: self.eliminated,
            camera_rotated: self.camera_rotated,
            markers: self.markers.clone(),
            deck_id: if hide_deck_meta { None } else { self.deck_id.clone() },
            deck_version_id: if hide_deck_meta { None } else { self.deck_version_id.clone() },
            deck_name: if hide_deck_meta { None } else { self.deck_name.clone() },
            commander_names: self.commander_names.clone(),
            commander_art: self.commander_art.clone(),
            commander_artist: self.commander_artist.clone(),
            color_identity: self.color_identity.clone(),
            has_deck: !self.private_oracles.is_empty(),
            library_count: self.library.len(),
            hand_count: self.hand.len(),
            hand: if is_owner { Some(self.hand.clone()) } else { None },
            top_revealed: self.top_revealed,
            top_card: if self.top_revealed { self.library.first().map(|c| c.card.clone()) } else { None },
            command_zone: self.command_zone.clone(),
            battlefield,
            graveyard: self.graveyard.clone(),
            exile: self.exile.clone(),
            mulligans: self.mulligans,
            library_epoch: if is_owner { Some(self.library_epoch) } else { None },
            library_rev: if is_owner { Some(self.library_rev) } else { None },
            video_peer_id: active_cam.map(|p| p.peer_id.clone()),
            video_seq: self.seat_video_seq,
            audio_peer_id: audio_peer.map(|p| p.peer_id.clone()),
            phone_camera_connected,
        }
    }
}

/// Returns disambiguated per-commander slot names for tracking individual commander damage.
pub fn seat_commander_slots(commander_names: &[String]) -> Vec<String> {
    let mut totals: HashMap<&str, usize> = HashMap::new();
    for raw in commander_names {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            *totals.entry(trimmed).or_insert(0) += 1;
        }
    }
    let mut seen: HashMap<&str, usize> = HashMap::new();
    let mut out = Vec::new();
    for raw in commander_names {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if totals.get(trimmed).copied().unwrap_or(0) > 1 {
            let n = seen.entry(trimmed).or_insert(0);
            *n += 1;
            out.push(format!("{trimmed} #{n}"));
        } else {
            out.push(trimmed.to_string());
        }
    }
    out
}

pub fn commander_damage_key(from_seat: usize, commander: &str) -> String {
    let trimmed = commander.trim();
    if trimmed.is_empty() {
        from_seat.to_string()
    } else {
        format!("{from_seat}:{trimmed}")
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SeatView {
    pub seat: usize,
    pub claimed: bool,
    pub name: String,
    pub mode: SeatMode,
    pub life: i64,
    pub poison: i64,
    pub commander_tax: i64,
    pub commander_damage: BTreeMap<String, i64>,
    pub eliminated: bool,
    pub camera_rotated: bool,
    pub markers: Vec<MatMarker>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deck_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deck_version_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deck_name: Option<String>,
    pub commander_names: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commander_art: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commander_artist: Option<String>,
    pub color_identity: String,
    pub has_deck: bool,
    pub library_count: usize,
    pub hand_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hand: Option<Vec<CardInstance>>,
    pub top_revealed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_card: Option<CardSnap>,
    pub command_zone: Vec<CardInstance>,
    pub battlefield: Vec<BattlefieldCardView>,
    pub graveyard: Vec<CardInstance>,
    pub exile: Vec<CardInstance>,
    pub mulligans: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub library_epoch: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub library_rev: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_peer_id: Option<String>,
    pub video_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_peer_id: Option<String>,
    pub phone_camera_connected: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RoomView {
    pub id: String,
    pub format: String,
    pub starting_life: i64,
    pub active_seat: usize,
    pub turn: u32,
    pub seats: Vec<SeatView>,
    pub spotlight: Vec<SpotlightEntry>,
    pub log: Vec<LogEntry>,
    pub peers: Vec<PeerSummary>,
}

pub struct Room {
    pub id: String,
    pub share_key: String,
    pub host_user_id: Option<String>,
    pub creator_key: String,
    pub created_at: Instant,
    pub last_active: Instant,
    pub idle_ttl: Duration,
    pub format: String,
    pub starting_life: i64,
    pub active_seat: usize,
    pub turn: u32,
    pub id_mint: InstanceIdMint,
    pub next_peer_num: u64,
    pub next_video_seq: u64,
    pub next_log_seq: u64,
    pub seats: Vec<SeatState>,
    pub spotlight: Vec<SpotlightEntry>,
    pub log: Vec<LogEntry>,
    pub peers: Vec<PeerConn>,
    pub ws_budget: Arc<RoomWsBudget>,
    pub hub_weak: Option<std::sync::Weak<super::TabletopHub>>,
    pub min_broadcast_interval: Duration,
    pub last_broadcast_at: Option<Instant>,
    pub broadcast_budget_at: Instant,
    pub broadcast_byte_tokens: f64,
    pub broadcast_dirty: bool,
    pub broadcast_flush_scheduled: bool,
    pub broadcast_serializations: u64,
}

impl Room {
    pub fn new(
        id: String,
        host_user_id: Option<String>,
        creator_key: String,
        format: String,
        starting_life: i64,
        seat_count: usize,
        host_name: Option<String>,
    ) -> Self {
        let now = Instant::now();
        let count = seat_count.clamp(1, MAX_SEATS);
        let mut seats: Vec<SeatState> = (0..count).map(|i| SeatState::new(i, starting_life, i == 0)).collect();
        seats[0].user_id = host_user_id.clone();
        if let Some(name) = host_name.as_deref().map(|s| clean_short_text(s, 48)).filter(|s| !s.is_empty()) {
            seats[0].name = name;
        }
        Self {
            id,
            share_key: short_token(),
            host_user_id,
            creator_key,
            created_at: now,
            last_active: now,
            idle_ttl: ROOM_IDLE_TTL,
            format,
            starting_life,
            active_seat: 0,
            turn: 1,
            id_mint: InstanceIdMint::new(),
            next_peer_num: 1,
            next_video_seq: 1,
            next_log_seq: 1,
            seats,
            spotlight: Vec::new(),
            log: Vec::new(),
            peers: Vec::new(),
            ws_budget: Arc::new(RoomWsBudget::default()),
            hub_weak: None,
            min_broadcast_interval: MIN_BROADCAST_INTERVAL,
            last_broadcast_at: None,
            broadcast_budget_at: now,
            broadcast_byte_tokens: ROOM_BROADCAST_BYTE_BURST,
            broadcast_dirty: false,
            broadcast_flush_scheduled: false,
            broadcast_serializations: 0,
        }
    }

    pub fn attach_hub(&mut self, hub: &Arc<super::TabletopHub>) {
        if self.hub_weak.is_none() {
            self.hub_weak = Some(Arc::downgrade(hub));
        }
    }

    pub fn touch(&mut self) {
        self.last_active = Instant::now();
    }

    pub fn is_expired(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.last_active) >= self.current_idle_ttl()
            || now.saturating_duration_since(self.created_at) >= ROOM_MAX_AGE
    }

    fn current_idle_ttl(&self) -> Duration {
        if self.peers.is_empty() { self.idle_ttl.min(EMPTY_ROOM_TTL) } else { self.idle_ttl }
    }

    pub fn remaining_lifetime(&self, now: Instant) -> Duration {
        let idle_rem = self.current_idle_ttl().saturating_sub(now.saturating_duration_since(self.last_active));
        let age_rem = ROOM_MAX_AGE.saturating_sub(now.saturating_duration_since(self.created_at));
        idle_rem.min(age_rem)
    }

    pub fn has_access(&self, user_id: Option<&str>, key: &str) -> bool {
        (!key.is_empty() && key == self.share_key)
            || (user_id.is_some() && self.host_user_id.as_deref() == user_id)
    }

    pub fn push_log(&mut self, text: impl Into<String>) {
        let seq = self.next_log_seq;
        self.next_log_seq += 1;
        self.log.push(LogEntry { seq, text: text.into(), at_ms: now_ms() });
        if self.log.len() > MAX_LOG_ENTRIES {
            let extra = self.log.len() - MAX_LOG_ENTRIES;
            self.log.drain(..extra);
        }
    }

    pub fn push_spotlight(&mut self, entry: SpotlightEntry) {
        self.spotlight.insert(0, entry);
        if self.spotlight.len() > MAX_SPOTLIGHT {
            self.spotlight.truncate(MAX_SPOTLIGHT);
        }
    }

    /// Find the next claimed seat strictly after `from` (wrapping around), or `Some((from, true))`
    /// when `from` is the sole claimed seat, or `None` when no seat is claimed.
    pub fn next_claimed_seat(&self, from: usize) -> Option<(usize, bool)> {
        let n = self.seats.len();
        if n == 0 {
            return None;
        }
        let start = if from < n { from } else { 0 };
        for offset in 1..=n {
            let cand = (start + offset) % n;
            if self.seats[cand].claimed {
                let wrapped = cand <= start;
                return Some((cand, wrapped));
            }
        }
        None
    }

    pub fn first_claimed_seat(&self) -> usize {
        self.seats.iter().position(|s| s.claimed).unwrap_or(0)
    }

    /// Advance to the next claimed seat after `self.active_seat`, incrementing `self.turn` on
    /// wraparound, untapping the successor's battlefield, and logging the turn transition.
    pub fn advance_turn(&mut self) -> Option<usize> {
        let (next, wrapped) = self.next_claimed_seat(self.active_seat)?;
        if wrapped {
            self.turn = self.turn.saturating_add(1);
        }
        self.active_seat = next;
        if let Some(active) = self.seats.get_mut(next) {
            active.untap_all();
        }
        let active_name = self.seats.get(next).map(|s| s.name.clone()).unwrap_or_default();
        self.push_log(format!("Turn {} — {active_name}", self.turn));
        Some(next)
    }

    /// When a seat release vacates `self.active_seat`, pass the turn (with wraparound and untap) to
    /// the next remaining claimed seat, or reset `active_seat = 0` when the table becomes empty.
    pub fn on_active_seat_released(&mut self) {
        if !self.seats.get(self.active_seat).is_some_and(|s| s.claimed)
            && self.advance_turn().is_none()
        {
            self.active_seat = 0;
        }
    }

    /// Ensure `self.active_seat` points to a claimed seat (e.g. when rejoining an empty table on a
    /// non-zero seat).
    pub fn ensure_active_seat_claimed(&mut self) {
        if !self.seats.get(self.active_seat).is_some_and(|s| s.claimed) {
            self.active_seat = self.first_claimed_seat();
        }
    }

    /// The seat this account already holds, for a tab that lost its seat token.
    pub fn seat_of_account(&self, user_id: &str) -> Option<usize> {
        self.seats
            .iter()
            .position(|s| s.user_id.as_deref() == Some(user_id) && s.can_hold_player_seat(Some(user_id)))
    }

    pub fn can_claim_seat(&self, wanted: Option<usize>) -> bool {
        match wanted {
            Some(i) if i < self.seats.len() => !self.seats[i].claimed,
            Some(i) => i == self.seats.len() && self.seats.len() < MAX_SEATS,
            None => self.seats.iter().any(|s| !s.claimed) || self.seats.len() < MAX_SEATS,
        }
    }

    pub fn claim_seat(
        &mut self,
        wanted: Option<usize>,
        name: Option<&str>,
        user_id: Option<String>,
    ) -> Result<(usize, String, String), &'static str> {
        let idx = match wanted {
            Some(i) if i < self.seats.len() => {
                if self.seats[i].claimed {
                    return Err("That seat is already taken.");
                }
                i
            }
            Some(i) if i == self.seats.len() && self.seats.len() < MAX_SEATS => {
                self.seats.push(SeatState::new(i, self.starting_life, false));
                i
            }
            Some(_) => return Err("That seat isn't open."),
            None => {
                if let Some(open) = self.seats.iter().position(|s| !s.claimed) {
                    open
                } else if self.seats.len() < MAX_SEATS {
                    let i = self.seats.len();
                    self.seats.push(SeatState::new(i, self.starting_life, false));
                    i
                } else {
                    return Err("All 6 seats are taken.");
                }
            }
        };

        let seat = &mut self.seats[idx];
        seat.claimed = true;
        seat.seat_token = short_token();
        seat.cam_token = short_token();
        seat.user_id = user_id;
        if let Some(n) = name.map(|s| clean_short_text(s, 48)).filter(|s| !s.is_empty()) {
            seat.name = n;
        }
        Ok((idx, seat.seat_token.clone(), seat.cam_token.clone()))
    }

    pub fn view_for(&self, viewer_seat: Option<usize>) -> RoomView {
        let peers = self
            .peers
            .iter()
            .map(|p| PeerSummary {
                peer_id: p.peer_id.clone(),
                seat: match p.role {
                    PeerRole::Player { seat } => seat,
                    PeerRole::Camera { seat } => Some(seat),
                },
                kind: match p.role {
                    PeerRole::Player { .. } => "player",
                    PeerRole::Camera { .. } => "camera",
                },
                has_video: p.has_video,
                has_audio: p.has_audio,
            })
            .collect();
        RoomView {
            id: self.id.clone(),
            format: self.format.clone(),
            starting_life: self.starting_life,
            active_seat: self.active_seat,
            turn: self.turn,
            seats: self.seats.iter().map(|s| s.view_for(viewer_seat, &self.peers)).collect(),
            spotlight: self.spotlight.clone(),
            log: self.log.clone(),
            peers,
        }
    }

    /// Recompute each seat's effective video source `(active_peer_id, peer_video_seq, camera_rotated)`
    /// when claimed and in `SeatMode::Video`, advancing `seat_video_seq` monotonically on every
    /// effective source, rotation, or mode transition.
    pub fn refresh_video_sequences(&mut self) {
        for idx in 0..self.seats.len() {
            let effective_key = {
                let seat = &self.seats[idx];
                if seat.claimed && seat.mode == SeatMode::Video {
                    seat.active_video_peer(&self.peers)
                        .map(|p| (p.peer_id.clone(), p.video_seq, seat.camera_rotated))
                } else {
                    None
                }
            };
            if self.seats[idx].last_effective_video_key != effective_key {
                self.seats[idx].last_effective_video_key = effective_key;
                if self.seats[idx].last_effective_video_key.is_some() {
                    let seq = self.next_video_seq;
                    self.next_video_seq += 1;
                    self.seats[idx].seat_video_seq = seq;
                } else {
                    self.seats[idx].seat_video_seq = 0;
                }
            }
        }
    }

    fn refill_broadcast_budget(&mut self, now: Instant) {
        let elapsed = now.saturating_duration_since(self.broadcast_budget_at).as_secs_f64();
        self.broadcast_budget_at = now;
        self.broadcast_byte_tokens =
            (self.broadcast_byte_tokens + elapsed * MAX_ROOM_BROADCAST_BYTES_PER_SEC).min(ROOM_BROADCAST_BYTE_BURST);
    }

    fn serialize_and_send_state(&mut self) -> usize {
        self.broadcast_serializations += 1;
        let state_seq = self.broadcast_serializations;
        let mut by_viewer: HashMap<Option<usize>, Arc<String>> = HashMap::new();
        let mut unique_bytes = 0usize;
        let mut fanout_bytes = 0usize;
        for peer in &self.peers {
            let viewer_seat = match peer.role {
                PeerRole::Player { seat } => seat,
                // Phone cameras only stream video; they never receive anyone's private hand.
                PeerRole::Camera { .. } => None,
            };
            let msg = by_viewer
                .entry(viewer_seat)
                .or_insert_with(|| {
                    let s = serde_json::json!({
                        "type": "state",
                        "state_seq": state_seq,
                        "room": self.view_for(viewer_seat),
                    })
                    .to_string();
                    unique_bytes = unique_bytes.saturating_add(s.len());
                    Arc::new(s)
                })
                .clone();
            fanout_bytes = fanout_bytes.saturating_add(msg.len());
            if let Some(ref stx) = peer.state_tx {
                let _ = stx.send(Some(msg));
            } else {
                let _ = peer.try_send_direct((*msg).clone());
            }
        }
        unique_bytes.saturating_add(fanout_bytes / 4)
    }

    /// Broadcast a personalized room snapshot immediately (used on security-sensitive transitions
    /// such as account deletion and synchronous tests), updating cadence & byte budget state.
    pub fn broadcast_state_now(&mut self) {
        self.refresh_video_sequences();
        let now = Instant::now();
        self.refill_broadcast_budget(now);
        self.broadcast_dirty = false;
        if self.peers.is_empty() {
            return;
        }
        let work_bytes = self.serialize_and_send_state();
        self.broadcast_byte_tokens = (self.broadcast_byte_tokens - work_bytes as f64)
            .max(-8.0 * ROOM_BROADCAST_BYTE_BURST);
        self.last_broadcast_at = Some(now);
    }

    /// Try to serialize and emit a personalized room snapshot right away, or coalesce behind a
    /// bounded delay when within `min_broadcast_interval` or over the per-room serialized byte budget.
    pub fn try_broadcast_or_defer(&mut self, now: Instant) -> Option<Duration> {
        self.refresh_video_sequences();
        self.refill_broadcast_budget(now);
        if self.peers.is_empty() {
            self.broadcast_dirty = false;
            return None;
        }
        let cadence_wait = self.last_broadcast_at.map_or(Duration::ZERO, |last| {
            let elapsed = now.saturating_duration_since(last);
            self.min_broadcast_interval.saturating_sub(elapsed)
        });
        let budget_wait = if self.broadcast_byte_tokens > 0.0 {
            Duration::ZERO
        } else {
            let deficit = (1.0 - self.broadcast_byte_tokens).max(1.0);
            Duration::from_secs_f64((deficit / MAX_ROOM_BROADCAST_BYTES_PER_SEC).clamp(0.05, 10.0))
        };
        let wait = cadence_wait.max(budget_wait);
        if wait.is_zero() || self.hub_weak.is_none() {
            let work_bytes = self.serialize_and_send_state();
            self.broadcast_byte_tokens = (self.broadcast_byte_tokens - work_bytes as f64)
                .max(-8.0 * ROOM_BROADCAST_BYTE_BURST);
            self.last_broadcast_at = Some(now);
            self.broadcast_dirty = false;
            return None;
        }
        self.broadcast_dirty = true;
        if self.broadcast_flush_scheduled {
            return None;
        }
        self.broadcast_flush_scheduled = true;
        Some(wait)
    }

    /// Broadcast a personalized room snapshot to every connected peer (hiding hands and face-down
    /// cards per seat), coalescing rapid bursts and large snapshots behind a bounded room timer.
    pub fn broadcast_state(&mut self) {
        if let Some(delay) = self.try_broadcast_or_defer(Instant::now())
            && let Some(hub) = self.hub_weak.clone()
        {
            let room_id = self.id.clone();
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                if let Some(hub) = hub.upgrade() {
                    hub.flush_deferred_broadcast(&room_id);
                }
            });
        }
    }
}
