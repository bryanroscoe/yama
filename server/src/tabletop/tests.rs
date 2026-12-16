use super::cards::{CardSnap, DeckSource, ScanCandidate, load_deck_for_seat, resolve_scan};
use super::state::{PeerConn, PeerRole, Room, SeatMode, Zone};
use super::ws::handle_text;
use super::{TabletopHub, room_end};
use crate::testutil::{app, config, deck, send, state_with, user};
use axum::http::{Method, StatusCode};
use serde_json::json;
use sqlx::SqlitePool;
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::mpsc;

async fn seed_card(pool: &SqlitePool, oid: &str, name: &str, type_line: &str, layout: &str) {
    sqlx::query(
        "INSERT OR REPLACE INTO cards (oracle_id, name, mana_cost, cmc, type_line, oracle_text, colors, color_identity, power, toughness, loyalty, layout, image_normal, image_small, image_art_crop, updated_at)
         VALUES (?, ?, '{1}', 1.0, ?, 'Tap: Add {C}.', '', '', NULL, NULL, NULL, ?, ?, ?, ?, '2026-12-16T00:00:00Z')",
    )
    .bind(oid)
    .bind(name)
    .bind(type_line)
    .bind(layout)
    .bind(format!("https://cards.scryfall.io/normal/{oid}.jpg"))
    .bind(format!("https://cards.scryfall.io/small/{oid}.jpg"))
    .bind(format!("https://cards.scryfall.io/art_crop/{oid}.jpg"))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT OR REPLACE INTO card_names (name, oracle_id) VALUES (?, ?)")
        .bind(name)
        .bind(oid)
        .execute(pool)
        .await
        .unwrap();
}

async fn seed_printing(pool: &SqlitePool, sid: &str, oid: &str, name: &str, artist: &str) {
    sqlx::query(
        "INSERT OR REPLACE INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, image_normal, image_small, artist, updated_at)
         VALUES (?, ?, ?, 'cmm', 'Commander Masters', '410', 'en', ?, ?, ?, '2026-12-16T00:00:00Z')",
    )
    .bind(sid)
    .bind(oid)
    .bind(name)
    .bind(format!("https://cards.scryfall.io/normal/p/{sid}.jpg"))
    .bind(format!("https://cards.scryfall.io/small/p/{sid}.jpg"))
    .bind(artist)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn room_creation_requires_valid_key_to_read_and_load_decks() {
    let (app, pool) = app().await;
    seed_card(&pool, "o-cmd", "Atraxa, Praetors' Voice", "Legendary Creature", "normal").await;
    seed_card(&pool, "o-sol", "Sol Ring", "Artifact", "normal").await;
    let (alice, alice_tok) = user(&pool, "alice@example.com").await;
    let (_, bob_tok) = user(&pool, "bob@example.com").await;

    // Seed a private deck for Alice.
    let private_deck_id = crate::decks::create_deck_with_cards(
        &pool,
        &alice,
        "Alice Private",
        Some("private"),
        vec![
            crate::decks::DeckCard { oracle_id: "o-cmd".into(), name: "Atraxa, Praetors' Voice".into(), qty: 1, board: crate::decks::Board::Commander },
            crate::decks::DeckCard { oracle_id: "o-sol".into(), name: "Sol Ring".into(), qty: 10, board: crate::decks::Board::Main },
        ],
    )
    .await
    .unwrap();

    // Guest can create a room with a raw list without signing in.
    let (st, created) = send(
        &app,
        Method::POST,
        "/api/tabletop",
        None,
        Some(json!({ "raw_list": "1 Atraxa, Praetors' Voice\n10 Sol Ring\n", "player_name": "GuestOne" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{created}");
    let room_id = created["id"].as_str().unwrap();
    let key = created["share_key"].as_str().unwrap();
    let seat_token = created["seat_token"].as_str().unwrap();
    assert!(!created["cam_token"].as_str().unwrap().is_empty());
    assert!(created["ice_servers"].is_array());

    // Wrong key gets 403; valid key gets room info.
    assert_eq!(send(&app, Method::GET, &format!("/api/tabletop/{room_id}?key=wrong"), None, None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(send(&app, Method::GET, &format!("/api/tabletop/{room_id}?key={key}"), None, None).await.0, StatusCode::OK);

    // Bob cannot load Alice's private deck into his seat, nor can anyone without seat_token.
    let (st, _) = send(
        &app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/deck"),
        Some(&bob_tok),
        Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "deck_id": private_deck_id })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Alice can load her own private deck with seat_token.
    let (st, res) = send(
        &app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/deck"),
        Some(&alice_tok),
        Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "deck_id": private_deck_id, "mode": "digital" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{res}");
    assert_eq!(res["deck_name"], "Alice Private");
}

#[tokio::test]
async fn hidden_information_is_redacted_per_seat_and_face_down() {
    let pool = crate::db::test_pool().await;
    seed_card(&pool, "o-cmd", "Kraum, Ludevic's Opus", "Legendary Creature", "normal").await;
    seed_card(&pool, "o-secret", "Force of Will", "Instant", "normal").await;
    let (alice, _) = user(&pool, "alice@example.com").await;
    let deck_id = crate::decks::create_deck_with_cards(
        &pool,
        &alice,
        "Deck",
        Some("public"),
        vec![
            crate::decks::DeckCard { oracle_id: "o-cmd".into(), name: "Kraum, Ludevic's Opus".into(), qty: 1, board: crate::decks::Board::Commander },
            crate::decks::DeckCard { oracle_id: "o-secret".into(), name: "Force of Will".into(), qty: 12, board: crate::decks::Board::Main },
        ],
    )
    .await
    .unwrap();
    let loaded = load_deck_for_seat(
        &pool,
        Some(&alice),
        &DeckSource { deck_id: Some(deck_id), ..Default::default() },
        true,
    )
    .await
    .unwrap();

    let mut room = Room::new("r1".into(), Some(alice.clone()), alice, "commander".into(), 40, 2, Some("Alice".into()));
    room.seats[0].load_deck(loaded, SeatMode::Digital, &mut room.next_instance_id);
    assert_eq!(room.seats[0].hand.len(), 7);
    assert_eq!(room.seats[0].library.len(), 5);

    // Put one card from Seat 0's hand face-down onto the battlefield.
    let inst_id = room.seats[0].hand[0].id;
    room.seats[0]
        .move_card(inst_id, Zone::Hand, Zone::Battlefield, false, Some(0.5), Some(0.5), Some(true))
        .unwrap();

    // Seat 0 sees their own hand and the real face-down card.
    let view0 = room.view_for(Some(0));
    assert_eq!(view0.seats[0].hand.as_ref().unwrap().len(), 6);
    assert_eq!(view0.seats[0].battlefield[0].card.name, "Force of Will");
    assert!(!view0.seats[0].battlefield[0].hidden);

    // Seat 1 and spectators NEVER see Seat 0's hand or face-down card identity.
    for viewer in [Some(1), None] {
        let view = room.view_for(viewer);
        assert!(view.seats[0].hand.is_none());
        assert_eq!(view.seats[0].hand_count, 6);
        assert_eq!(view.seats[0].library_count, 5);
        assert_eq!(view.seats[0].battlefield[0].card, CardSnap::face_down_redacted());
        assert!(view.seats[0].battlefield[0].hidden);
        let serialized = serde_json::to_string(&view).unwrap();
        assert!(!serialized.contains(&room.seats[0].seat_token));
        assert!(!serialized.contains(&room.seats[0].cam_token));
        assert!(!serialized.contains("Force of Will"));
    }
}

#[tokio::test]
async fn resolve_scan_prefers_seat_deck_without_leaking_decklist() {
    let pool = crate::db::test_pool().await;
    seed_card(&pool, "o-other", "Lightning Strike", "Instant", "normal").await;
    seed_card(&pool, "o-mine", "Lightning Bolt", "Instant", "normal").await;
    seed_printing(&pool, "sid-other", "o-other", "Lightning Strike", "Adam Paquette").await;
    seed_printing(&pool, "sid-mine", "o-mine", "Lightning Bolt", "Christopher Moeller").await;

    let mut seat_oracles = HashSet::new();
    seat_oracles.insert("o-mine".to_string());

    // Close visual tie: non-deck card scored slightly higher (0.68 vs 0.62) -> deck prior wins!
    let (best, matches) = resolve_scan(
        &pool,
        Some(&seat_oracles),
        &[
            ScanCandidate { scryfall_id: Some("sid-other".into()), name: Some("Lightning Strike".into()), score: 0.68 },
            ScanCandidate { scryfall_id: Some("sid-mine-1".into()), name: Some("Lightning Bolt".into()), score: 0.62 },
        ],
        None,
    )
    .await
    .unwrap();
    let best = best.unwrap();
    assert_eq!(best.card.oracle_id, "o-mine");
    let serialized = serde_json::to_string(&best).unwrap();
    assert!(!serialized.contains("in_seat_deck"));
    assert!(!serialized.contains("matched_seat_deck"));
    assert_eq!(best.card.artist.as_deref(), Some("Christopher Moeller"));
    assert_eq!(matches.len(), 2);

    // Wide gap (0.85 vs 0.55) does NOT override a high-confidence match.
    let (best_far, _) = resolve_scan(
        &pool,
        Some(&seat_oracles),
        &[
            ScanCandidate { scryfall_id: Some("sid-other".into()), name: Some("Lightning Strike".into()), score: 0.85 },
            ScanCandidate { scryfall_id: Some("sid-mine".into()), name: Some("Lightning Bolt".into()), score: 0.55 },
        ],
        None,
    )
    .await
    .unwrap();
    assert_eq!(best_far.unwrap().card.oracle_id, "o-other");

    // Manual text query finds card matches by name.
    let (best_q, list_q) = resolve_scan(&pool, Some(&seat_oracles), &[], Some("Bolt")).await.unwrap();
    assert_eq!(best_q.unwrap().card.name, "Lightning Bolt");
    assert_eq!(list_q.len(), 1);
}

#[tokio::test]
async fn websocket_commands_handle_seating_webrtc_relay_tokens_and_sandbox() {
    let pool = crate::db::test_pool().await;
    seed_card(&pool, "o-forest", "Forest", "Basic Land — Forest", "normal").await;
    seed_card(&pool, "o-bear", "Grizzly Bears", "Creature — Bear", "normal").await;

    let hub = Arc::new(TabletopHub::default());
    let (tx0, mut rx0) = mpsc::channel(64);
    let (tx1, mut rx1) = mpsc::channel(64);
    let (tx2, mut rx2) = mpsc::channel(64);

    let mut room = Room::new("r-ws".into(), None, "guest".into(), "commander".into(), 40, 1, Some("Pat".into()));
    let loaded = load_deck_for_seat(
        &pool,
        None,
        &DeckSource { raw_list: Some("10 Forest\n2 Grizzly Bears\n".into()), ..Default::default() },
        true,
    )
    .await
    .unwrap();
    room.seats[0].load_deck(loaded, SeatMode::Digital, &mut room.next_instance_id);
    room.peers.push(PeerConn {
        peer_id: "p1".into(),
        user_id: None,
        display_name: "Pat".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: false,
        has_audio: false,
        tx: tx0.clone(),
    });
    room.peers.push(PeerConn {
        peer_id: "p2".into(),
        user_id: None,
        display_name: "Sam".into(),
        role: PeerRole::Player { seat: None },
        has_video: false,
        has_audio: false,
        tx: tx1.clone(),
    });
    room.peers.push(PeerConn {
        peer_id: "p3".into(),
        user_id: None,
        display_name: "Watch".into(),
        role: PeerRole::Player { seat: None },
        has_video: false,
        has_audio: false,
        tx: tx2.clone(),
    });
    hub.rooms.lock().unwrap().insert("r-ws".into(), room);

    // Spectator p2 claims Seat 2 -> receives private credentials.
    handle_text(&hub, &pool, "r-ws", "p2", &tx1, r#"{"type":"claim_seat","name":"Sam"}"#).await;
    let cred_msg = rx1.try_recv().unwrap();
    assert!(cred_msg.contains(r#""type":"credentials""#));
    assert!(cred_msg.contains(r#""seat":1"#));
    // Drain broadcast state messages.
    while rx0.try_recv().is_ok() {}
    while rx1.try_recv().is_ok() {}
    while rx2.try_recv().is_ok() {}

    // WebRTC SDP signaling goes strictly to target peer `p2`, never `p3`.
    handle_text(&hub, &pool, "r-ws", "p1", &tx0, r#"{"type":"rtc_sdp","to":"p2","description":{"type":"offer"}}"#).await;
    let sdp = rx1.try_recv().unwrap();
    assert!(sdp.contains(r#""from":"p1""#));
    assert!(rx2.try_recv().is_err());

    // Private peek_top only goes to Seat 0 (`rx0`), never Seat 1 (`rx1`).
    handle_text(&hub, &pool, "r-ws", "p1", &tx0, r#"{"type":"peek_top","count":3}"#).await;
    let peek = rx0.try_recv().unwrap();
    assert!(peek.contains(r#""type":"peek_result""#));
    assert!(rx1.try_recv().is_err());

    // Create a token on Seat 0, then move it to graveyard -> token vanishes cleanly.
    handle_text(&hub, &pool, "r-ws", "p1", &tx0, r#"{"type":"create_token","name":"Beast","pt":"3/3","x":0.4,"y":0.4}"#).await;
    let token_id = {
        let rooms = hub.rooms.lock().unwrap();
        let r = rooms.get("r-ws").unwrap();
        assert_eq!(r.seats[0].battlefield.len(), 1);
        assert!(r.seats[0].battlefield[0].is_token);
        r.seats[0].battlefield[0].id
    };
    handle_text(
        &hub,
        &pool,
        "r-ws",
        "p1",
        &tx0,
        &json!({ "type": "move_card", "instance_id": token_id, "from": "battlefield", "to": "graveyard" }).to_string(),
    )
    .await;
    {
        let rooms = hub.rooms.lock().unwrap();
        let r = rooms.get("r-ws").unwrap();
        assert!(r.seats[0].battlefield.is_empty());
        assert!(r.seats[0].graveyard.is_empty());
    }

    // Rotate phone camera token -> disconnects active phone camera peer on Seat 0.
    let old_cam = hub.rooms.lock().unwrap().get("r-ws").unwrap().seats[0].cam_token.clone();
    {
        let mut rooms = hub.rooms.lock().unwrap();
        let r = rooms.get_mut("r-ws").unwrap();
        r.peers.push(PeerConn {
            peer_id: "p99".into(),
            user_id: None,
            display_name: "Phone".into(),
            role: PeerRole::Camera { seat: 0 },
            has_video: true,
            has_audio: false,
            tx: mpsc::channel(4).0,
        });
    }
    handle_text(&hub, &pool, "r-ws", "p1", &tx0, r#"{"type":"rotate_cam_token"}"#).await;
    {
        let rooms = hub.rooms.lock().unwrap();
        let r = rooms.get("r-ws").unwrap();
        assert_ne!(r.seats[0].cam_token, old_cam);
        assert!(!r.peers.iter().any(|p| matches!(p.role, PeerRole::Camera { seat: 0 })));
    }
}

#[tokio::test]
async fn phone_camera_qr_websocket_enforces_cam_token_and_account_deletion_closes_rooms() {
    let st = state_with(config(), crate::db::test_pool().await).await;
    let (host, host_tok) = user(&st.pool, "host@example.com").await;
    let (guest, _) = user(&st.pool, "guest@example.com").await;
    let _ = deck(&st.pool, &host, "Host deck").await;

    let hub = st.tabletop.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = crate::routes::app(st.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    // Create a room via HTTP.
    let client = reqwest::Client::new();
    let created: serde_json::Value = client
        .post(format!("http://{addr}/api/tabletop"))
        .bearer_auth(&host_tok)
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = created["id"].as_str().unwrap().to_string();
    let cam_token = created["cam_token"].as_str().unwrap().to_string();

    // Phone camera without cam_token gets 403; with valid cam_token upgrades to 101.
    let bad_ws = client
        .get(format!("http://{addr}/api/tabletop/{id}/ws?role=camera&seat=0&cam=wrong"))
        .header("Connection", "upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_ws.status(), reqwest::StatusCode::FORBIDDEN);

    let good_ws = client
        .get(format!("http://{addr}/api/tabletop/{id}/ws?role=camera&seat=0&cam={cam_token}"))
        .header("Connection", "upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
        .send()
        .await
        .unwrap();
    assert_eq!(good_ws.status(), reqwest::StatusCode::SWITCHING_PROTOCOLS);

    // Account deletion removes host's room and anonymizes seats held in another room.
    let mut other_room = Room::new("other".into(), Some("someone-else".into()), "someone-else".into(), "commander".into(), 40, 2, None);
    other_room.seats[1].claimed = true;
    other_room.seats[1].user_id = Some(guest.clone());
    other_room.seats[1].name = "GuestUser".into();
    hub.rooms.lock().unwrap().insert("other".into(), other_room);

    let mut ended_rx = hub.ended.subscribe();
    hub.end_for(&host);
    assert!(!hub.rooms.lock().unwrap().contains_key(&id));
    let e1 = ended_rx.try_recv().unwrap();
    let e2 = ended_rx.try_recv().unwrap();
    assert!([e1.as_str(), e2.as_str()].contains(&host.as_str()));
    assert!([e1.as_str(), e2.as_str()].contains(&room_end(&id).as_str()));

    drop(bad_ws);
    drop(good_ws);
    hub.end_for(&guest);
    {
        let rooms = hub.rooms.lock().unwrap();
        let other = rooms.get("other").unwrap();
        assert_eq!(other.seats[1].name, "Former player");
        assert!(other.seats[1].user_id.is_none());
    }

    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn guest_mode_off_forbids_unauthenticated_rooms_but_allows_phone_camera() {
    let mut cfg = config();
    cfg.guest_mode = false;
    let st = state_with(cfg, crate::db::test_pool().await).await;
    let (_, host_tok) = user(&st.pool, "host@example.com").await;
    let app = crate::routes::app(st.clone());

    let (status, _) = send(&app, Method::POST, "/api/tabletop", None, Some(json!({}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, created) = send(&app, Method::POST, "/api/tabletop", Some(&host_tok), Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let id = created["id"].as_str().unwrap();
    let key = created["share_key"].as_str().unwrap();
    let cam_token = created["cam_token"].as_str().unwrap();

    let (status, _) = send(&app, Method::GET, &format!("/api/tabletop/{id}?key={key}"), None, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let cam_ws = reqwest::Client::new()
        .get(format!("http://{addr}/api/tabletop/{id}/ws?role=camera&seat=0&cam={cam_token}"))
        .header("Connection", "upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
        .send()
        .await
        .unwrap();
    assert_eq!(cam_ws.status(), reqwest::StatusCode::SWITCHING_PROTOCOLS);
    drop(cam_ws);

    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn video_mode_resolve_scan_constructed_seating_and_reset_keep_commander() {
    let (app, pool) = app().await;
    seed_card(&pool, "o-cmd", "Kraum, Ludevic's Opus", "Legendary Creature", "normal").await;
    seed_card(&pool, "o-sol", "Sol Ring", "Artifact", "normal").await;
    seed_printing(&pool, "sid-sol", "o-sol", "Sol Ring", "Mark Tedin").await;

    // 1. Default video mode & resolve-scan HTTP contract work cleanly together.
    let (st, created) = send(
        &app,
        Method::POST,
        "/api/tabletop",
        None,
        Some(json!({ "mode": "video", "raw_list": "1 Sol Ring\n10 Kraum, Ludevic's Opus\n", "format": "constructed" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{created}");
    let id = created["id"].as_str().unwrap();
    let key = created["share_key"].as_str().unwrap();

    let (st, scan_res) = send(
        &app,
        Method::POST,
        &format!("/api/tabletop/{id}/resolve-scan"),
        None,
        Some(json!({ "key": key, "seat": 0, "candidates": [{ "scryfall_id": "sid-sol", "name": "Sol Ring", "score": 0.9 }] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{scan_res}");
    assert_eq!(scan_res["best"]["card"]["oracle_id"], "o-sol");

    // 2. Constructed format raw_list keeps singleton first line in library, not command zone.
    let loaded_constructed = load_deck_for_seat(
        &pool,
        None,
        &DeckSource { raw_list: Some("1 Sol Ring\n4 Kraum, Ludevic's Opus\n".into()), ..Default::default() },
        false,
    )
    .await
    .unwrap();
    assert!(loaded_constructed.commanders.is_empty());
    assert_eq!(loaded_constructed.main.len(), 5);

    // 3. AddSeat opens seat without moving player; ClaimSeat releases old seat; ResetGame preserves commanders.
    let hub = Arc::new(TabletopHub::default());
    let (tx0, _rx0) = mpsc::channel(64);
    let mut room = Room::new("r-reset".into(), None, "guest".into(), "commander".into(), 40, 1, Some("Pat".into()));
    let cmd_deck = load_deck_for_seat(
        &pool,
        None,
        &DeckSource { raw_list: Some("1 Kraum, Ludevic's Opus\n10 Sol Ring\n".into()), ..Default::default() },
        true,
    )
    .await
    .unwrap();
    room.seats[0].load_deck(cmd_deck, SeatMode::Digital, &mut room.next_instance_id);
    let cmd_id = room.seats[0].command_zone[0].id;
    // Tucking the commander into the library must still return it to command zone on reset.
    room.seats[0].move_card(cmd_id, Zone::Command, Zone::Library, true, None, None, None).unwrap();
    room.peers.push(PeerConn {
        peer_id: "p1".into(),
        user_id: None,
        display_name: "Pat".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: false,
        has_audio: false,
        tx: tx0.clone(),
    });
    hub.rooms.lock().unwrap().insert("r-reset".into(), room);

    handle_text(&hub, &pool, "r-reset", "p1", &tx0, r#"{"type":"reset_game","starting_life":30}"#).await;
    handle_text(&hub, &pool, "r-reset", "p1", &tx0, r#"{"type":"add_seat"}"#).await;
    {
        let rooms = hub.rooms.lock().unwrap();
        let r = rooms.get("r-reset").unwrap();
        assert_eq!(r.seats.len(), 2);
        assert!(!r.seats[1].claimed);
        assert_eq!(r.seats[0].command_zone.len(), 1);
        assert_eq!(r.seats[0].command_zone[0].id, cmd_id);
        assert!(!r.seats[0].library.iter().any(|c| c.id == cmd_id));
        assert!(r.seats[0].battlefield.is_empty());
        assert_eq!(r.seats[0].life, 30);
    }

    // Moving seats wipes the old seat's hand, library, and decklist prior completely.
    handle_text(&hub, &pool, "r-reset", "p1", &tx0, r#"{"type":"claim_seat","seat":1}"#).await;
    {
        let rooms = hub.rooms.lock().unwrap();
        let r = rooms.get("r-reset").unwrap();
        assert!(!r.seats[0].claimed);
        assert!(r.seats[0].hand.is_empty());
        assert!(r.seats[0].library.is_empty());
        assert!(r.seats[0].command_zone.is_empty());
        assert!(r.seats[0].private_oracles.is_empty());
        assert!(r.seats[1].claimed);
        assert_eq!(r.peers[0].role, PeerRole::Player { seat: Some(1) });
    }

    // sweep_expired notifies ended sockets when purging an expired room.
    let mut expired_rx = hub.ended.subscribe();
    {
        let mut rooms = hub.rooms.lock().unwrap();
        let r = rooms.get_mut("r-reset").unwrap();
        r.peers.clear();
        r.last_active = std::time::Instant::now() - std::time::Duration::from_secs(4 * 3600);
    }
    hub.sweep_expired();
    assert!(!hub.rooms.lock().unwrap().contains_key("r-reset"));
    assert_eq!(expired_rx.try_recv().unwrap(), room_end("r-reset"));
}
