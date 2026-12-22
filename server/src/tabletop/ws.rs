//! WebSocket room connection, WebRTC signaling, rate limiting, and state mutations for Tabletop.

use super::{TabletopHub, WsAuth};
use super::cards::{CardSnap, clean_short_text, lookup_card_snap};
use super::state::{
    MAX_BATTLEFIELD_PER_SEAT, MAX_MARKERS_PER_SEAT, MAX_PEERS_PER_ROOM, MAX_SEATS, MAX_WS_BYTES, MatMarker, PEER_QUEUE,
    PeerConn, PeerRole, Room, SeatState, SpotlightEntry, TokenBucket, Zone, now_ms, short_token,
};
use crate::cards::rulings_for;
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use sqlx::SqlitePool;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, watch};
use tokio::time::Instant;

const WS_BURST: f64 = 40.0;
const WS_PER_SEC: f64 = 15.0;
/// Every message counts here before it is parsed. Commands then have the smaller budget above;
/// the rest is for WebRTC signaling with each of the room's other 23 peers.
const WS_MESSAGE_BURST: f64 = 200.0;
const WS_MESSAGE_PER_SEC: f64 = 50.0;

/// Browsers answer pings on their own, so a socket silent through three of them is dead.
const PING_EVERY: Duration = Duration::from_secs(25);
const SILENT_AFTER: Duration = Duration::from_secs(80);

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMsg {
    ClaimSeat {
        seat: Option<usize>,
        name: Option<String>,
    },
    AddSeat,
    LeaveSeat,
    SetName {
        name: String,
    },
    SetMode {
        mode: super::state::SeatMode,
    },
    SetCameraRotated {
        rotated: bool,
    },
    RotateCamToken,
    MediaState {
        has_video: bool,
        has_audio: bool,
        #[serde(default)]
        video_changed: Option<bool>,
    },
    RtcSdp {
        to: String,
        description: serde_json::Value,
    },
    RtcIce {
        to: String,
        candidate: serde_json::Value,
    },
    Spotlight {
        oracle_id: String,
        note: Option<String>,
        #[serde(default)]
        target_seat: Option<usize>,
        #[serde(default)]
        quad: Option<[[f32; 2]; 4]>,
        #[serde(default)]
        source_peer_id: Option<String>,
        #[serde(default)]
        source_video_seq: Option<u64>,
        #[serde(default)]
        source_rotated: Option<bool>,
    },
    PingMat {
        target_seat: usize,
        x: f32,
        y: f32,
    },
    AssistScan {
        target_seat: usize,
        req_id: String,
        norm_x: f32,
        norm_y: f32,
    },
    AssistScanResult {
        to: String,
        req_id: String,
        result: serde_json::Value,
    },
    MarkerPut {
        #[serde(default)]
        id: Option<String>,
        x: f32,
        y: f32,
        label: String,
        #[serde(default)]
        count: Option<i64>,
        #[serde(default)]
        oracle_id: Option<String>,
    },
    MarkerRemove {
        id: String,
    },
    MarkersClear,
    LifeDelta {
        target_seat: usize,
        delta: i64,
    },
    SetLife {
        target_seat: usize,
        life: i64,
    },
    CounterDelta {
        target_seat: usize,
        kind: String,
        delta: i64,
    },
    CommanderDamage {
        target_seat: usize,
        from_seat: usize,
        #[serde(default)]
        commander: Option<String>,
        delta: i64,
    },
    PassTurn,
    ResetGame {
        #[serde(default)]
        starting_life: Option<i64>,
    },
    RollDie {
        sides: u32,
    },
    Draw {
        count: usize,
    },
    Mulligan,
    UntapAll,
    Shuffle,
    SetTopRevealed {
        revealed: bool,
    },
    PeekTop {
        count: usize,
        #[serde(default)]
        req_id: Option<u64>,
    },
    SearchLibrary {
        query: String,
        #[serde(default)]
        req_id: Option<u64>,
    },
    Mill {
        count: usize,
    },
    MoveCard {
        instance_id: u64,
        from: Zone,
        to: Zone,
        #[serde(default)]
        to_bottom: bool,
        x: Option<f32>,
        y: Option<f32>,
        face_down: Option<bool>,
    },
    MoveOnMat {
        instance_id: u64,
        x: f32,
        y: f32,
    },
    TapCard {
        instance_id: u64,
        tapped: bool,
    },
    CardCounter {
        instance_id: u64,
        delta: i64,
    },
    CardNote {
        instance_id: u64,
        note: Option<String>,
    },
    FlipCard {
        instance_id: u64,
        face_down: Option<bool>,
        transformed: Option<bool>,
    },
    CreateToken {
        oracle_id: Option<String>,
        name: Option<String>,
        pt: Option<String>,
        x: f32,
        y: f32,
    },
}

enum EndAction {
    Ignore,
    Break,
    CheckPeer,
}

fn ended_action(gone: Result<String, broadcast::error::RecvError>, ids: &[&str]) -> EndAction {
    match gone {
        Ok(id) => {
            if ids.contains(&id.as_str()) {
                EndAction::Break
            } else {
                EndAction::Ignore
            }
        }
        Err(broadcast::error::RecvError::Lagged(_)) => EndAction::CheckPeer,
        Err(broadcast::error::RecvError::Closed) => EndAction::Break,
    }
}

fn remove_peer(room: &mut Room, peer_id: &str) {
    room.peers.retain(|p| p.peer_id != peer_id);
}

fn send_to_peer(room: &Room, target_id: &str, msg: String) {
    if let Some(target) = room.peers.iter().find(|p| p.peer_id == target_id) {
        let _ = target.try_send_direct(msg);
    }
}

fn demote_seat_players(room: &mut Room, target_seat: usize, skip_peer_id: Option<&str>) {
    let min_state_seq = room.broadcast_serializations + 1;
    let cleared = serde_json::json!({
        "type": "credentials",
        "seat": null,
        "min_state_seq": min_state_seq,
    })
    .to_string();
    for p in &mut room.peers {
        if skip_peer_id == Some(p.peer_id.as_str()) {
            continue;
        }
        if matches!(p.role, PeerRole::Player { seat: Some(s) } if s == target_seat) {
            p.role = PeerRole::Player { seat: None };
            p.has_video = false;
            p.has_audio = false;
            p.video_seq = 0;
            if let Some(ref stx) = p.state_tx {
                let _ = stx.send(None);
            }
            let _ = p.try_send_direct(cleared.clone());
        }
    }
}

pub(super) fn demote_unauthorized_seat_players(room: &mut Room, target_seat: usize) {
    let min_state_seq = room.broadcast_serializations + 1;
    let cleared = serde_json::json!({
        "type": "credentials",
        "seat": null,
        "min_state_seq": min_state_seq,
    })
    .to_string();
    for p in &mut room.peers {
        let allowed = room
            .seats
            .get(target_seat)
            .is_some_and(|st| st.can_hold_player_seat(p.user_id.as_deref()));
        if matches!(p.role, PeerRole::Player { seat: Some(s) } if s == target_seat) && !allowed {
            p.role = PeerRole::Player { seat: None };
            p.has_video = false;
            p.has_audio = false;
            p.video_seq = 0;
            if let Some(ref stx) = p.state_tx {
                let _ = stx.send(None);
            }
            let _ = p.try_send_direct(cleared.clone());
        }
    }
}

fn eject_seat_cameras(room: &mut Room, target_seat: usize, reason: &str, ejected: &mut Vec<String>) {
    let notice = serde_json::json!({
        "type": "camera_stopped",
        "reason": reason,
    })
    .to_string();
    room.peers.retain(|p| {
        if matches!(p.role, PeerRole::Camera { seat } if seat == target_seat) {
            let _ = p.try_send_direct(notice.clone());
            ejected.push(p.peer_id.clone());
            false
        } else {
            true
        }
    });
}

fn ended_before_register(
    ended: &mut broadcast::Receiver<String>,
    user_id: Option<&str>,
    room_end_tag: &str,
) -> bool {
    loop {
        match ended.try_recv() {
            Ok(gone) => {
                if user_id == Some(gone.as_str()) || gone == room_end_tag {
                    return true;
                }
            }
            Err(broadcast::error::TryRecvError::Empty) => return false,
            Err(broadcast::error::TryRecvError::Lagged(_) | broadcast::error::TryRecvError::Closed) => {
                return true;
            }
        }
    }
}

async fn reject_ws_upgrade(mut sink: futures_util::stream::SplitSink<WebSocket, Message>, reason: &'static str) {
    let _ = sink
        .send(Message::Close(Some(CloseFrame {
            code: 4000,
            reason: reason.into(),
        })))
        .await;
}

#[allow(clippy::too_many_arguments)]
pub async fn run_socket(
    hub: Arc<TabletopHub>,
    pool: SqlitePool,
    room_id: String,
    auth: WsAuth,
    user_id: Option<String>,
    display_name: String,
    ice_servers: serde_json::Value,
    mut ended: broadcast::Receiver<String>,
    socket: WebSocket,
) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::channel::<String>(PEER_QUEUE);
    let (state_tx, mut state_rx) = watch::channel::<Option<Arc<String>>>(None);
    let queued_bytes = Arc::new(AtomicUsize::new(0));
    let room_end_tag = super::room_end(&room_id);

    #[cfg(test)]
    hub.pause_before_ws_register().await;

    let reg = {
        let mut rooms = hub.rooms.lock().unwrap();
        if ended_before_register(&mut ended, user_id.as_deref(), &room_end_tag) {
            Err("session ended")
        } else {
            match rooms.get_mut(&room_id) {
                None => Err("session ended"),
                Some(room) if room.peers.len() >= MAX_PEERS_PER_ROOM => Err("session ended"),
                Some(room) => {
                    let role_res = match &auth {
                        WsAuth::Camera { seat, cam_token } => {
                            let valid = room
                                .seats
                                .get(*seat)
                                .is_some_and(|st| st.claimed && !cam_token.is_empty() && st.cam_token == *cam_token);
                            if valid {
                                Ok(PeerRole::Camera { seat: *seat })
                            } else {
                                Err("camera expired")
                            }
                        }
                        WsAuth::Player { key, seat, seat_token } => {
                            if !room.has_access(user_id.as_deref(), key) {
                                Err("session ended")
                            } else {
                                let resolved_seat = seat.and_then(|s| {
                                    room.seats.get_mut(s).and_then(|st| {
                                        if st.can_restore_player_session(user_id.as_deref(), seat_token) {
                                            if st.user_id.is_none()
                                                && let Some(ref uid) = user_id
                                            {
                                                st.user_id = Some(uid.clone());
                                            }
                                            Some(s)
                                        } else {
                                            None
                                        }
                                    })
                                });
                                let resolved_seat = resolved_seat
                                    .or_else(|| user_id.as_deref().and_then(|uid| room.seat_of_account(uid)));
                                if let Some(s) = resolved_seat {
                                    demote_unauthorized_seat_players(room, s);
                                }
                                Ok(PeerRole::Player { seat: resolved_seat })
                            }
                        }
                    };
                    match role_res {
                        Err(reason) => Err(reason),
                        Ok(role) => {
                            room.attach_hub(&hub);
                            room.touch();
                            let room_budget = room.ws_budget.clone();
                            let mut replaced_cams = Vec::new();
                            if let PeerRole::Camera { seat } = role {
                                eject_seat_cameras(
                                    room,
                                    seat,
                                    "Another phone camera connected to this seat.",
                                    &mut replaced_cams,
                                );
                            }

                            let peer_id = format!("p{}", room.next_peer_num);
                            room.next_peer_num += 1;

                            room.peers.push(PeerConn {
                                peer_id: peer_id.clone(),
                                user_id: user_id.clone(),
                                display_name: display_name.clone(),
                                role: role.clone(),
                                has_video: false,
                                has_audio: false,
                                video_seq: 0,
                                tx: tx.clone(),
                                state_tx: Some(state_tx),
                                queued_bytes: queued_bytes.clone(),
                            });

                            let credentials = match role {
                                PeerRole::Player { seat: Some(s) } => room
                                    .seats
                                    .get(s)
                                    .map(|st| (Some(s), Some(st.seat_token.clone()), Some(st.cam_token.clone()))),
                                PeerRole::Player { seat: None } => Some((None, None, None)),
                                PeerRole::Camera { seat } => Some((Some(seat), None, None)),
                            };

                            let min_state_seq = room.broadcast_serializations + 1;
                            let welcome = serde_json::json!({
                                "type": "welcome",
                                "peer_id": peer_id,
                                "role": match role { PeerRole::Player { .. } => "player", PeerRole::Camera { .. } => "camera" },
                                "seat": credentials.as_ref().and_then(|c| c.0),
                                "seat_token": credentials.as_ref().and_then(|c| c.1.as_ref()),
                                "cam_token": credentials.as_ref().and_then(|c| c.2.as_ref()),
                                "min_state_seq": min_state_seq,
                                "ice_servers": ice_servers,
                            })
                            .to_string();

                            send_to_peer(room, &peer_id, welcome);
                            room.broadcast_state();
                            Ok((peer_id, replaced_cams, room_budget))
                        }
                    }
                }
            }
        }
    };
    let (peer_id, replaced_cams, room_budget) = match reg {
        Ok(triple) => triple,
        Err(reason) => {
            reject_ws_upgrade(sink, reason).await;
            return;
        }
    };
    for old_id in replaced_cams {
        let _ = hub.ended.send(super::peer_end(&room_id, &old_id));
    }
    let peer_end_tag = super::peer_end(&room_id, &peer_id);
    let (close_tx, mut close_rx) = tokio::sync::oneshot::channel::<&'static str>();
    let forward_bytes = queued_bytes.clone();
    let mut forward = tokio::spawn(async move {
        let mut state_closed = false;
        let mut ping = tokio::time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
        loop {
            tokio::select! {
                biased;
                direct = rx.recv() => {
                    match direct {
                        Some(msg) => {
                            forward_bytes.fetch_sub(msg.len(), Ordering::AcqRel);
                            if sink.send(Message::Text(msg.into())).await.is_err() {
                                return;
                            }
                        }
                        None => break,
                    }
                }
                changed = state_rx.changed(), if !state_closed => {
                    if changed.is_err() {
                        state_closed = true;
                        continue;
                    }
                    let latest = state_rx.borrow_and_update().clone();
                    if let Some(arc_msg) = latest
                        && sink.send(Message::Text((*arc_msg).clone().into())).await.is_err()
                    {
                        return;
                    }
                }
                _ = ping.tick() => {
                    if sink.send(Message::Ping(Default::default())).await.is_err() {
                        return;
                    }
                }
            }
        }
        if let Ok(reason) = close_rx.try_recv() {
            let _ = sink
                .send(Message::Close(Some(CloseFrame {
                    code: 4000,
                    reason: reason.into(),
                })))
                .await;
        }
    });

    let mut messages = TokenBucket::new(WS_MESSAGE_BURST, WS_MESSAGE_PER_SEC);
    let mut commands = TokenBucket::new(WS_BURST, WS_PER_SEC);
    let mut last_heard = Instant::now();
    let mut terminal_close: Option<&'static str> = None;

    loop {
        let Some(wait) = hub.room_remaining(&room_id) else {
            terminal_close = Some("session ended");
            break;
        };
        if wait.is_zero() {
            hub.sweep_expired();
            terminal_close = Some("room expired");
            break;
        }
        let msg = tokio::select! {
            msg = stream.next() => msg,
            _ = &mut forward => break,
            _ = tokio::time::sleep_until(last_heard + SILENT_AFTER) => break,
            _ = tokio::time::sleep(wait) => {
                hub.sweep_expired();
                if !hub.has_peer(&room_id, &peer_id) {
                    terminal_close = Some("room expired");
                    break;
                }
                continue;
            }
            gone = ended.recv() => {
                let match_uid = user_id.as_deref().unwrap_or("");
                let two = [room_end_tag.as_str(), peer_end_tag.as_str()];
                let three = [match_uid, room_end_tag.as_str(), peer_end_tag.as_str()];
                let tags: &[&str] = if match_uid.is_empty() { &two } else { &three };
                match ended_action(gone, tags) {
                    EndAction::Break => {
                        terminal_close = Some("session ended");
                        break;
                    }
                    EndAction::CheckPeer => {
                        if !hub.has_peer(&room_id, &peer_id) {
                            terminal_close = Some("session ended");
                            break;
                        }
                        continue;
                    }
                    EndAction::Ignore => continue,
                }
            }
        };
        let Some(Ok(msg)) = msg else { break };
        last_heard = Instant::now();
        match msg {
            Message::Text(raw) => {
                if raw.len() > MAX_WS_BYTES {
                    break;
                }
                if !messages.allow() {
                    continue;
                }
                let Ok(cmd) = serde_json::from_str::<ClientMsg>(&raw) else {
                    continue;
                };
                let allowed = match &cmd {
                    ClientMsg::RtcSdp { .. } | ClientMsg::RtcIce { .. } => room_budget.allow_signaling(),
                    _ => commands.allow() && room_allows_command(&hub, &room_id, &peer_id),
                };
                if !allowed {
                    continue;
                }
                handle_command(&hub, &pool, &room_id, &peer_id, &tx, cmd).await;
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    {
        let mut rooms = hub.rooms.lock().unwrap();
        if let Some(room) = rooms.get_mut(&room_id)
            && room.peers.iter().any(|p| p.peer_id == peer_id)
        {
            room.attach_hub(&hub);
            remove_peer(room, &peer_id);
            room.touch();
            room.broadcast_state();
        }
    }
    if let Some(reason) = terminal_close {
        let _ = close_tx.send(reason);
        drop(tx);
        let _ = tokio::time::timeout(std::time::Duration::from_millis(250), &mut forward).await;
    }
    forward.abort();
}

fn room_allows_command(hub: &TabletopHub, room_id: &str, peer_id: &str) -> bool {
    let rooms = hub.rooms.lock().unwrap();
    let Some(room) = rooms.get(room_id) else { return false };
    if actor_seat(room, peer_id).is_some() {
        room.ws_budget.allow_command()
    } else {
        room.ws_budget.allow_spectator_command()
    }
}

pub(super) async fn handle_text(
    hub: &Arc<TabletopHub>,
    pool: &SqlitePool,
    room_id: &str,
    peer_id: &str,
    tx: &mpsc::Sender<String>,
    raw: &str,
) {
    let Ok(cmd) = serde_json::from_str::<ClientMsg>(raw) else {
        return;
    };
    handle_command(hub, pool, room_id, peer_id, tx, cmd).await;
}

async fn handle_command(
    hub: &Arc<TabletopHub>,
    pool: &SqlitePool,
    room_id: &str,
    peer_id: &str,
    _tx: &mpsc::Sender<String>,
    cmd: ClientMsg,
) {
    // Handle commands that perform async database lookups without holding the room mutex.
    match cmd {
        ClientMsg::Spotlight {
            oracle_id,
            note,
            target_seat,
            quad,
            source_peer_id,
            source_video_seq,
            source_rotated,
        } => {
            let oid = oracle_id.trim().to_string();
            if oid.is_empty() || oid.len() > 64 {
                return;
            }
            let clean_quad = quad.and_then(|q| {
                if q.iter().flatten().all(|v| v.is_finite()) {
                    Some(q.map(|p| [p[0].clamp(0.0, 1.0), p[1].clamp(0.0, 1.0)]))
                } else {
                    None
                }
            });
            let src_peer = source_peer_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 32)
                .map(ToString::to_string);
            let has_source = source_peer_id.is_some() || source_video_seq.is_some() || source_rotated.is_some();
            if has_source && (src_peer.is_none() || source_video_seq.is_none() || source_rotated.is_none() || target_seat.is_none()) {
                return;
            }
            let Ok(card) = lookup_card_snap(pool, &oid).await else {
                return;
            };
            let rulings = match crate::cards::import::current_import_date(pool, "rulings").await {
                Ok(Some(_)) => rulings_for(pool, &oid).await.ok(),
                _ => None,
            };
            let mut rooms = hub.rooms.lock().unwrap();
            let Some(room) = rooms.get_mut(room_id) else {
                return;
            };
            room.attach_hub(hub);
            room.refresh_video_sequences();
            let Some((seat_opt, actor_name)) = peer_actor(room, peer_id) else {
                return;
            };
            let valid_target_seat = target_seat.filter(|&s| s < room.seats.len());
            let (entry_quad, entry_src_peer, entry_src_seq, entry_src_rot) = if has_source {
                let (Some(s_idx), Some(peer_str), Some(seq), Some(rot)) =
                    (valid_target_seat, src_peer.as_deref(), source_video_seq, source_rotated)
                else {
                    return;
                };
                if !room.seats[s_idx].matches_video_source(&room.peers, peer_str, seq, rot) {
                    return;
                }
                (clean_quad, src_peer, Some(seq), Some(rot))
            } else {
                // Only video-validated spotlights carry highlight quads onto the table feed.
                (None, None, None, None)
            };
            let clean_note = note.as_deref().map(|n| clean_short_text(n, 160)).filter(|n| !n.is_empty());
            room.push_spotlight(SpotlightEntry {
                id: short_token(),
                seat: seat_opt,
                target_seat: valid_target_seat,
                quad: entry_quad,
                source_peer_id: entry_src_peer,
                source_video_seq: entry_src_seq,
                source_rotated: entry_src_rot,
                actor_name: actor_name.clone(),
                card: card.clone(),
                rulings,
                note: clean_note,
                created_at_ms: now_ms(),
            });
            room.push_log(format!("{actor_name} showed {}", card.name));
            room.touch();
            room.broadcast_state();
            return;
        }
        ClientMsg::CreateToken { oracle_id, name, pt, x, y } => {
            let clean_name = name.as_deref().map(|s| clean_short_text(s, 60)).filter(|s| !s.is_empty());
            let snap = if let Some(oid) = oracle_id.as_deref().map(str::trim).filter(|s| !s.is_empty() && s.len() <= 64) {
                match lookup_card_snap(pool, oid).await {
                    Ok(c) => c,
                    Err(_) => CardSnap::custom_token(clean_name.unwrap_or_else(|| "Token".into()), pt.as_deref()),
                }
            } else {
                CardSnap::custom_token(clean_name.unwrap_or_else(|| "Token".into()), pt.as_deref())
            };
            let mut rooms = hub.rooms.lock().unwrap();
            let Some(room) = rooms.get_mut(room_id) else {
                return;
            };
            room.attach_hub(hub);
            room.refresh_video_sequences();
            let Some(seat_idx) = player_seat(room, peer_id) else {
                return;
            };
            let next_id = room.id_mint.next();
            let Some(seat) = room.seats.get_mut(seat_idx) else {
                return;
            };
            if seat.battlefield.len() >= MAX_BATTLEFIELD_PER_SEAT {
                return;
            }
            seat.battlefield.push(super::state::BattlefieldCard {
                id: next_id,
                card: snap.clone(),
                is_token: true,
                x: x.clamp(0.05, 0.95),
                y: y.clamp(0.06, 0.94),
                tapped: false,
                face_down: false,
                transformed: false,
                counters: 0,
                note: None,
            });
            let seat_name = seat.name.clone();
            room.push_log(format!("{seat_name} created {} token", snap.name));
            room.touch();
            room.broadcast_state();
            return;
        }
        _ => {}
    }

    let mut kicked_cams: Vec<String> = Vec::new();
    {
        let mut rooms = hub.rooms.lock().unwrap();
        let Some(room) = rooms.get_mut(room_id) else {
            return;
        };
        room.attach_hub(hub);
        room.touch();

        match cmd {
        ClientMsg::ClaimSeat { seat, name } => {
            let Some(peer_idx) = room.peers.iter().position(|p| p.peer_id == peer_id) else {
                return;
            };
            let prev_seat = match room.peers[peer_idx].role {
                PeerRole::Player { seat: s } => s,
                PeerRole::Camera { .. } => return,
            };
            if let Some(prev) = prev_seat
                && seat == Some(prev)
            {
                return;
            }
            if !room.can_claim_seat(seat) {
                send_to_peer(room, peer_id, serde_json::json!({ "type": "notice", "error": "Seat could not be claimed." }).to_string());
                return;
            }
            if let Some(prev) = prev_seat {
                let starting = room.starting_life;
                if let Some(old_seat) = room.seats.get_mut(prev) {
                    old_seat.release(starting);
                }
                demote_seat_players(room, prev, Some(peer_id));
                if room.active_seat == prev && room.seats.iter().any(|s| s.claimed) {
                    room.on_active_seat_released();
                }
                eject_seat_cameras(
                    room,
                    prev,
                    "This phone camera session ended. Scan the seat's QR code again to reconnect.",
                    &mut kicked_cams,
                );
            }
            let uid = room.peers.iter().find(|p| p.peer_id == peer_id).and_then(|p| p.user_id.clone());
            let fallback_name = room.peers.iter().find(|p| p.peer_id == peer_id).map(|p| p.display_name.clone()).unwrap_or_default();
            let desired_name = name.or_else(|| (!fallback_name.is_empty()).then_some(fallback_name));
            let Ok((idx, seat_token, cam_token)) = room.claim_seat(seat, desired_name.as_deref(), uid) else {
                send_to_peer(room, peer_id, serde_json::json!({ "type": "notice", "error": "Seat could not be claimed." }).to_string());
                return;
            };
            room.ensure_active_seat_claimed();
            if let Some(peer) = room.peers.iter_mut().find(|p| p.peer_id == peer_id) {
                peer.role = PeerRole::Player { seat: Some(idx) };
                if let Some(ref stx) = peer.state_tx {
                    let _ = stx.send(None);
                }
            }
            let min_state_seq = room.broadcast_serializations + 1;
            send_to_peer(
                room,
                peer_id,
                serde_json::json!({
                    "type": "credentials",
                    "seat": idx,
                    "seat_token": seat_token,
                    "cam_token": cam_token,
                    "min_state_seq": min_state_seq,
                })
                .to_string(),
            );
            let who = room.seats[idx].name.clone();
            room.push_log(format!("{who} joined Seat {}", idx + 1));
            room.broadcast_state();
        }
        ClientMsg::AddSeat => {
            if player_seat(room, peer_id).is_none() || room.seats.len() >= MAX_SEATS {
                return;
            }
            let idx = room.seats.len();
            room.seats.push(SeatState::new(idx, room.starting_life, false));
            room.push_log(format!("Opened Seat {}", idx + 1));
            room.broadcast_state();
        }
        ClientMsg::LeaveSeat => {
            let Some(peer_idx) = room.peers.iter().position(|p| p.peer_id == peer_id) else {
                return;
            };
            let PeerRole::Player { seat: Some(s) } = room.peers[peer_idx].role else {
                return;
            };
            let starting = room.starting_life;
            if let Some(seat) = room.seats.get_mut(s) {
                seat.release(starting);
            }
            demote_seat_players(room, s, None);
            room.on_active_seat_released();
            eject_seat_cameras(
                room,
                s,
                "This phone camera session ended. Scan the seat's QR code again to reconnect.",
                &mut kicked_cams,
            );
            room.push_log(format!("Seat {} left the table", s + 1));
            room.broadcast_state();
        }
        ClientMsg::SetName { name } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let clean = clean_short_text(&name, 48);
            if clean.is_empty() {
                return;
            }
            if let Some(seat) = room.seats.get_mut(s) {
                seat.name = clean;
            }
            room.broadcast_state();
        }
        ClientMsg::SetMode { mode } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            if let Some(seat) = room.seats.get_mut(s) {
                seat.mode = mode;
            }
            room.broadcast_state();
        }
        ClientMsg::SetCameraRotated { rotated } => {
            let Some(s) = actor_seat(room, peer_id) else { return };
            if let Some(seat) = room.seats.get_mut(s) {
                seat.camera_rotated = rotated;
            }
            room.broadcast_state();
        }
        ClientMsg::RotateCamToken => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let (seat_token, cam_token) = if let Some(seat) = room.seats.get_mut(s) {
                seat.cam_token = short_token();
                (seat.seat_token.clone(), seat.cam_token.clone())
            } else {
                return;
            };
            eject_seat_cameras(
                room,
                s,
                "This phone camera session ended. Scan the seat's QR code again to reconnect.",
                &mut kicked_cams,
            );
            let min_state_seq = room.broadcast_serializations + 1;
            send_to_peer(
                room,
                peer_id,
                serde_json::json!({
                    "type": "credentials",
                    "seat": s,
                    "seat_token": seat_token,
                    "cam_token": cam_token,
                    "min_state_seq": min_state_seq,
                })
                .to_string(),
            );
            room.broadcast_state();
        }
        ClientMsg::MediaState {
            has_video,
            has_audio,
            video_changed,
        } => {
            let Some(peer_idx) = room.peers.iter().position(|p| p.peer_id == peer_id) else {
                return;
            };
            let next_seq = if !has_video {
                0
            } else {
                let prev = &room.peers[peer_idx];
                let effective_has_audio = if matches!(prev.role, PeerRole::Camera { .. }) {
                    false
                } else {
                    has_audio
                };
                let should_bump = match video_changed {
                    Some(true) => true,
                    Some(false) => !prev.has_video || prev.video_seq == 0,
                    None => !prev.has_video || prev.video_seq == 0 || prev.has_audio == effective_has_audio,
                };
                if should_bump {
                    let s = room.next_video_seq;
                    room.next_video_seq += 1;
                    s
                } else {
                    prev.video_seq
                }
            };
            let peer = &mut room.peers[peer_idx];
            if matches!(peer.role, PeerRole::Camera { .. }) {
                peer.has_video = has_video;
                peer.has_audio = false;
                peer.video_seq = next_seq;
            } else {
                peer.has_video = has_video;
                peer.has_audio = has_audio;
                peer.video_seq = next_seq;
            }
            room.broadcast_state();
        }
        ClientMsg::RtcSdp { to, description } => {
            send_to_peer(
                room,
                &to,
                serde_json::json!({
                    "type": "rtc_sdp",
                    "from": peer_id,
                    "description": description,
                })
                .to_string(),
            );
        }
        ClientMsg::RtcIce { to, candidate } => {
            send_to_peer(
                room,
                &to,
                serde_json::json!({
                    "type": "rtc_ice",
                    "from": peer_id,
                    "candidate": candidate,
                })
                .to_string(),
            );
        }
        ClientMsg::PingMat { target_seat, x, y } => {
            let Some((_, actor_name)) = peer_actor(room, peer_id) else { return };
            if target_seat >= room.seats.len() {
                return;
            }
            let msg = serde_json::json!({
                "type": "mat_ping",
                "seat": target_seat,
                "x": x.clamp(0.0, 1.0),
                "y": y.clamp(0.0, 1.0),
                "from": peer_id,
                "name": actor_name,
            })
            .to_string();
            for p in &room.peers {
                let _ = p.try_send_direct(msg.clone());
            }
        }
        ClientMsg::AssistScan { target_seat, req_id, norm_x, norm_y } => {
            if let Some(target) = room.seats.get(target_seat).and_then(|s| s.active_video_peer(&room.peers)) {
                let msg = serde_json::json!({
                    "type": "assist_scan",
                    "from": peer_id,
                    "target_seat": target_seat,
                    "req_id": clean_short_text(&req_id, 48),
                    "norm_x": norm_x.clamp(0.0, 1.0),
                    "norm_y": norm_y.clamp(0.0, 1.0),
                })
                .to_string();
                let _ = target.try_send_direct(msg);
            }
        }
        ClientMsg::AssistScanResult { to, req_id, result } => {
            send_to_peer(
                room,
                &to,
                serde_json::json!({
                    "type": "assist_scan_result",
                    "from": peer_id,
                    "req_id": clean_short_text(&req_id, 48),
                    "result": result,
                })
                .to_string(),
            );
        }
        ClientMsg::MarkerPut { id, x, y, label, count, oracle_id } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let Some(seat) = room.seats.get_mut(s) else { return };
            let clean_label = clean_short_text(&label, 48);
            if clean_label.is_empty() {
                return;
            }
            let clean_id = id.as_deref().map(|s| clean_short_text(s, 48)).filter(|s| !s.is_empty());
            let clean_oracle = oracle_id
                .as_deref()
                .map(|s| clean_short_text(s, 64))
                .filter(|s| !s.is_empty());
            let clean_count = count.map(|c| c.clamp(-9999, 9999));
            let x = x.clamp(0.03, 0.97);
            let y = y.clamp(0.03, 0.97);
            if let Some(ref mid) = clean_id
                && let Some(existing) = seat.markers.iter_mut().find(|m| m.id == *mid)
            {
                existing.x = x;
                existing.y = y;
                existing.label = clean_label;
                existing.count = clean_count;
                existing.oracle_id = clean_oracle;
            } else {
                if seat.markers.len() >= MAX_MARKERS_PER_SEAT {
                    return;
                }
                seat.markers.push(MatMarker {
                    id: clean_id.unwrap_or_else(short_token),
                    x,
                    y,
                    label: clean_label,
                    count: clean_count,
                    oracle_id: clean_oracle,
                });
            }
            room.broadcast_state();
        }
        ClientMsg::MarkerRemove { id } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let clean_id = clean_short_text(&id, 48);
            if clean_id.is_empty() {
                return;
            }
            if let Some(seat) = room.seats.get_mut(s) {
                seat.markers.retain(|m| m.id != clean_id);
            }
            room.broadcast_state();
        }
        ClientMsg::MarkersClear => {
            let Some(s) = player_seat(room, peer_id) else { return };
            if let Some(seat) = room.seats.get_mut(s) {
                seat.markers.clear();
            }
            room.broadcast_state();
        }
        ClientMsg::LifeDelta { target_seat, delta } => {
            if player_seat(room, peer_id).is_none() {
                return;
            }
            let delta = delta.clamp(-1000, 1000);
            let Some(seat) = room.seats.get_mut(target_seat) else { return };
            seat.life = (seat.life + delta).clamp(-9999, 9999);
            room.broadcast_state();
        }
        ClientMsg::SetLife { target_seat, life } => {
            if player_seat(room, peer_id).is_none() {
                return;
            }
            let Some(seat) = room.seats.get_mut(target_seat) else { return };
            seat.life = life.clamp(-9999, 9999);
            room.broadcast_state();
        }
        ClientMsg::CounterDelta { target_seat, kind, delta } => {
            if player_seat(room, peer_id).is_none() {
                return;
            }
            let delta = delta.clamp(-100, 100);
            let Some(seat) = room.seats.get_mut(target_seat) else { return };
            match kind.as_str() {
                "poison" => seat.poison = (seat.poison + delta).clamp(0, 999),
                "tax" => seat.commander_tax = (seat.commander_tax + delta).clamp(0, 99),
                _ => return,
            }
            room.broadcast_state();
        }
        ClientMsg::CommanderDamage {
            target_seat,
            from_seat,
            commander,
            delta,
        } => {
            if player_seat(room, peer_id).is_none()
                || from_seat >= room.seats.len()
                || target_seat >= room.seats.len()
            {
                return;
            }
            let slots = super::state::seat_commander_slots(&room.seats[from_seat].commander_names);
            let legacy_key = super::state::commander_damage_key(from_seat, "");
            let has_legacy = room.seats[target_seat].commander_damage.contains_key(&legacy_key);
            let cmd_id = match commander.as_deref().map(str::trim) {
                Some(explicit) => explicit.to_string(),
                None => {
                    if slots.is_empty() {
                        String::new()
                    } else if slots.len() == 1 {
                        let single_key = super::state::commander_damage_key(from_seat, &slots[0]);
                        if delta < 0
                            && has_legacy
                            && !room.seats[target_seat].commander_damage.contains_key(&single_key)
                        {
                            String::new()
                        } else {
                            slots[0].clone()
                        }
                    } else if has_legacy {
                        String::new()
                    } else {
                        return;
                    }
                }
            };
            let key = super::state::commander_damage_key(from_seat, &cmd_id);
            let exists = room.seats[target_seat].commander_damage.contains_key(&key);
            let active_valid = if slots.is_empty() {
                cmd_id.is_empty() || cmd_id == "#2"
            } else {
                slots.iter().any(|s| s == &cmd_id)
            };
            if !exists
                && (!active_valid
                    || room.seats[target_seat].commander_damage.len()
                        >= super::state::MAX_COMMANDER_DAMAGE_ENTRIES)
            {
                return;
            }
            let delta = delta.clamp(-100, 100);
            let seat = &mut room.seats[target_seat];
            let prev = seat.commander_damage.get(&key).copied().unwrap_or(0);
            let next = (prev + delta).clamp(0, 999);
            let applied = next - prev;
            if next == 0 {
                if !exists {
                    return;
                }
                seat.commander_damage.remove(&key);
            } else {
                seat.commander_damage.insert(key, next);
            }
            seat.life = (seat.life - applied).clamp(-9999, 9999);
            room.broadcast_state();
        }
        ClientMsg::PassTurn => {
            if player_seat(room, peer_id).is_none() || room.seats.is_empty() {
                return;
            }
            if room.advance_turn().is_some() {
                room.broadcast_state();
            }
        }
        ClientMsg::ResetGame { starting_life } => {
            if player_seat(room, peer_id).is_none() {
                return;
            }
            if let Some(life) = starting_life {
                room.starting_life = life.clamp(1, 999);
            }
            let starting = room.starting_life;
            let id_mint = &mut room.id_mint;
            for seat in &mut room.seats {
                seat.life = starting;
                seat.poison = 0;
                seat.commander_tax = 0;
                seat.commander_damage.clear();
                seat.eliminated = false;
                seat.markers.clear();
                // Return digital cards back to command zone / library and draw 7.
                let mut pool_cards = Vec::new();
                for inst in seat
                    .library
                    .drain(..)
                    .chain(seat.hand.drain(..))
                    .chain(seat.graveyard.drain(..))
                    .chain(seat.exile.drain(..))
                {
                    if seat.commander_ids.contains(&inst.id) {
                        if !seat.command_zone.iter().any(|c| c.id == inst.id) {
                            seat.command_zone.push(inst);
                        }
                    } else {
                        pool_cards.push(inst);
                    }
                }
                for bf in seat.battlefield.drain(..) {
                    if !bf.is_token {
                        let inst = super::state::CardInstance { id: bf.id, card: bf.card, is_token: false };
                        if seat.commander_ids.contains(&inst.id) {
                            if !seat.command_zone.iter().any(|c| c.id == inst.id) {
                                seat.command_zone.push(inst);
                            }
                        } else {
                            pool_cards.push(inst);
                        }
                    }
                }
                for idx in 0..seat.command_zone.len() {
                    let old_id = seat.command_zone[idx].id;
                    let new_id = seat.remint_card_id(old_id, id_mint);
                    seat.command_zone[idx].id = new_id;
                }
                if !pool_cards.is_empty() {
                    seat.library.extend(pool_cards);
                    seat.shuffle_library(id_mint);
                    seat.mulligans = 0;
                    seat.top_revealed = false;
                    seat.draw_n(7);
                } else {
                    seat.bump_library_epoch();
                    seat.mulligans = 0;
                    seat.top_revealed = false;
                }
            }
            room.active_seat = room.first_claimed_seat();
            room.turn = 1;
            room.push_log("Reset table");
            room.broadcast_state();
        }
        ClientMsg::RollDie { sides } => {
            let Some((_, actor_name)) = peer_actor(room, peer_id) else { return };
            let sides = sides.clamp(2, 100);
            let bytes = uuid::Uuid::new_v4().into_bytes();
            let v = u32::from_le_bytes(bytes[..4].try_into().unwrap());
            let roll = (v % sides) + 1;
            room.push_log(format!("{actor_name} rolled d{sides}: {roll}"));
            room.broadcast_state();
        }
        ClientMsg::Draw { count } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let count = count.clamp(1, 20);
            let Some(seat) = room.seats.get_mut(s) else { return };
            let drawn = seat.draw_n(count);
            if drawn > 0 {
                let who = seat.name.clone();
                room.push_log(format!("{who} drew {drawn}"));
            }
            room.broadcast_state();
        }
        ClientMsg::Mulligan => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let id_mint = &mut room.id_mint;
            let Some(seat) = room.seats.get_mut(s) else { return };
            seat.mulligan(id_mint);
            let who = seat.name.clone();
            let m = seat.mulligans;
            room.push_log(format!("{who} took a mulligan ({m})"));
            room.broadcast_state();
        }
        ClientMsg::UntapAll => {
            let Some(s) = player_seat(room, peer_id) else { return };
            if let Some(seat) = room.seats.get_mut(s) {
                seat.untap_all();
            }
            room.broadcast_state();
        }
        ClientMsg::Shuffle => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let id_mint = &mut room.id_mint;
            let Some(seat) = room.seats.get_mut(s) else { return };
            seat.shuffle_library(id_mint);
            let who = seat.name.clone();
            room.push_log(format!("{who} shuffled their library"));
            room.broadcast_state();
        }
        ClientMsg::SetTopRevealed { revealed } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            if let Some(seat) = room.seats.get_mut(s) {
                seat.top_revealed = revealed;
            }
            room.broadcast_state();
        }
        ClientMsg::PeekTop { count, req_id } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let Some(seat) = room.seats.get(s) else { return };
            let n = count.clamp(1, 20).min(seat.library.len());
            let cards = &seat.library[..n];
            send_to_peer(
                room,
                peer_id,
                serde_json::json!({
                    "type": "peek_result",
                    "req_id": req_id,
                    "cards": cards,
                    "library_epoch": seat.library_epoch,
                    "library_rev": seat.library_rev,
                })
                .to_string(),
            );
        }
        ClientMsg::SearchLibrary { query, req_id } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let Some(seat) = room.seats.get(s) else { return };
            let q = clean_short_text(&query, 80).to_ascii_lowercase();
            let mut matched: Vec<_> = seat
                .library
                .iter()
                .filter(|c| q.is_empty() || c.card.name.to_ascii_lowercase().contains(&q) || c.card.type_line.to_ascii_lowercase().contains(&q))
                .cloned()
                .collect();
            matched.sort_by(|a, b| a.card.name.cmp(&b.card.name));
            let total = matched.len();
            matched.truncate(120);
            send_to_peer(
                room,
                peer_id,
                serde_json::json!({
                    "type": "library_search_result",
                    "req_id": req_id,
                    "query": q,
                    "cards": matched,
                    "total": total,
                    "library_epoch": seat.library_epoch,
                    "library_rev": seat.library_rev,
                })
                .to_string(),
            );
        }
        ClientMsg::Mill { count } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let Some(seat) = room.seats.get_mut(s) else { return };
            let milled = seat.mill_n(count.clamp(1, 20));
            if !milled.is_empty() {
                let who = seat.name.clone();
                let n = milled.len();
                room.push_log(format!("{who} milled {n}"));
            }
            room.broadcast_state();
        }
        ClientMsg::MoveCard { instance_id, from, to, to_bottom, x, y, face_down } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let id_mint = &mut room.id_mint;
            let Some(seat) = room.seats.get_mut(s) else { return };
            let Ok((_, snap, result_face_down)) = seat.move_card(instance_id, from, to, to_bottom, x, y, face_down, id_mint) else {
                return;
            };
            let who = seat.name.clone();
            if to == Zone::Battlefield && from != Zone::Battlefield {
                if result_face_down {
                    room.push_log(format!("{who} put a card face down"));
                } else {
                    room.push_log(format!("{who} played {}", snap.name));
                }
            } else if to == Zone::Graveyard && from == Zone::Battlefield {
                room.push_log(format!("{who} put {} into graveyard", snap.name));
            }
            room.broadcast_state();
        }
        ClientMsg::MoveOnMat { instance_id, x, y } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let Some(seat) = room.seats.get_mut(s) else { return };
            if let Some(bf) = seat.battlefield.iter_mut().find(|c| c.id == instance_id) {
                bf.x = x.clamp(0.05, 0.95);
                bf.y = y.clamp(0.06, 0.94);
                room.broadcast_state();
            }
        }
        ClientMsg::TapCard { instance_id, tapped } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let Some(seat) = room.seats.get_mut(s) else { return };
            if let Some(bf) = seat.battlefield.iter_mut().find(|c| c.id == instance_id) {
                bf.tapped = tapped;
                room.broadcast_state();
            }
        }
        ClientMsg::CardCounter { instance_id, delta } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let Some(seat) = room.seats.get_mut(s) else { return };
            if let Some(bf) = seat.battlefield.iter_mut().find(|c| c.id == instance_id) {
                bf.counters = (bf.counters + delta.clamp(-100, 100)).clamp(-999, 999);
                room.broadcast_state();
            }
        }
        ClientMsg::CardNote { instance_id, note } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let Some(seat) = room.seats.get_mut(s) else { return };
            if let Some(bf) = seat.battlefield.iter_mut().find(|c| c.id == instance_id) {
                bf.note = note.as_deref().map(|t| clean_short_text(t, 48)).filter(|t| !t.is_empty());
                room.broadcast_state();
            }
        }
        ClientMsg::FlipCard { instance_id, face_down, transformed } => {
            let Some(s) = player_seat(room, peer_id) else { return };
            let id_mint = &mut room.id_mint;
            let Some(seat) = room.seats.get_mut(s) else { return };
            if let Some(pos) = seat.battlefield.iter().position(|c| c.id == instance_id) {
                let was_face_down = seat.battlefield[pos].face_down;
                if let Some(fd) = face_down {
                    seat.battlefield[pos].face_down = fd;
                    if fd {
                        seat.battlefield[pos].transformed = false;
                        if !was_face_down {
                            let old_id = seat.battlefield[pos].id;
                            let new_id = seat.remint_card_id(old_id, id_mint);
                            seat.battlefield[pos].id = new_id;
                        }
                    }
                }
                if let Some(tr) = transformed
                    && !seat.battlefield[pos].face_down
                {
                    seat.battlefield[pos].transformed = tr;
                }
                room.broadcast_state();
            }
        }
        ClientMsg::Spotlight { .. } | ClientMsg::CreateToken { .. } => {}
        }
    }
    for old_id in kicked_cams {
        let _ = hub.ended.send(super::peer_end(room_id, &old_id));
    }
}

fn player_seat(room: &Room, peer_id: &str) -> Option<usize> {
    room.peers.iter().find(|p| p.peer_id == peer_id).and_then(|p| match p.role {
        PeerRole::Player { seat } => seat,
        PeerRole::Camera { .. } => None,
    })
}

fn actor_seat(room: &Room, peer_id: &str) -> Option<usize> {
    room.peers.iter().find(|p| p.peer_id == peer_id).and_then(|p| match p.role {
        PeerRole::Player { seat } => seat,
        PeerRole::Camera { seat } => Some(seat),
    })
}

fn peer_actor(room: &Room, peer_id: &str) -> Option<(Option<usize>, String)> {
    let p = room.peers.iter().find(|p| p.peer_id == peer_id)?;
    match p.role {
        PeerRole::Player { seat } => {
            let name = seat
                .and_then(|s| room.seats.get(s))
                .map(|s| s.name.clone())
                .unwrap_or_else(|| {
                    if p.display_name.is_empty() {
                        "Spectator".into()
                    } else {
                        p.display_name.clone()
                    }
                });
            Some((seat, name))
        }
        PeerRole::Camera { seat } => {
            let name = room.seats.get(seat).map(|s| s.name.clone()).unwrap_or_else(|| format!("Seat {}", seat + 1));
            Some((Some(seat), name))
        }
    }
}
