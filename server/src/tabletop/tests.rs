use super::cards::{CardSnap, DeckSource, ScanCandidate, load_deck_for_seat, resolve_scan};
use super::state::{MAX_PEER_QUEUED_BYTES, PeerConn, PeerRole, Room, SeatMode, Zone};
use super::ws::handle_text;
use super::{TabletopHub, peer_end, room_end};
use crate::testutil::{app, config, deck, send, state_with, user};
use axum::http::{Method, StatusCode};
use serde_json::json;
use sqlx::SqlitePool;
use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use tokio::sync::{mpsc, watch};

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
    let st = state_with(config(), crate::db::test_pool().await).await;
    let pool = st.pool.clone();
    let app = crate::routes::app(st.clone());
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
    let (status, created) = send(
        &app,
        Method::POST,
        "/api/tabletop",
        None,
        Some(json!({ "raw_list": "1 Atraxa, Praetors' Voice\n10 Sol Ring\n", "player_name": "GuestOne" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let room_id = created["id"].as_str().unwrap();
    let key = created["share_key"].as_str().unwrap();
    let seat_token = created["seat_token"].as_str().unwrap();
    assert!(!created["cam_token"].as_str().unwrap().is_empty());
    assert!(created["ice_servers"].is_array());

    // Wrong key gets 403; valid key gets room info.
    assert_eq!(send(&app, Method::GET, &format!("/api/tabletop/{room_id}?key=wrong"), None, None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(send(&app, Method::GET, &format!("/api/tabletop/{room_id}?key={key}"), None, None).await.0, StatusCode::OK);

    // Bob cannot load Alice's private deck into his seat, nor can anyone without seat_token.
    let (status, _) = send(
        &app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/deck"),
        Some(&bob_tok),
        Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "deck_id": private_deck_id })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Alice can load her own private deck with seat_token into a guest-created seat.
    let (status, res) = send(
        &app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/deck"),
        Some(&alice_tok),
        Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "deck_id": private_deck_id, "mode": "digital" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{res}");
    assert_eq!(res["deck_name"], "Alice Private");

    // Seed a public deck with a historical v1 and current v2 version to test non-owner version gating.
    seed_card(&pool, "o-hist", "Force of Will", "Instant", "normal").await;
    let public_deck_id = crate::decks::create_deck_with_cards(
        &pool,
        &alice,
        "Alice Public",
        None,
        vec![
            crate::decks::DeckCard { oracle_id: "o-cmd".into(), name: "Atraxa, Praetors' Voice".into(), qty: 1, board: crate::decks::Board::Commander },
            crate::decks::DeckCard { oracle_id: "o-hist".into(), name: "Force of Will".into(), qty: 1, board: crate::decks::Board::Main },
        ],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE decks SET visibility = 'public' WHERE id = ?")
        .bind(&public_deck_id)
        .execute(&pool)
        .await
        .unwrap();
    let v1_id: String = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?")
        .bind(&public_deck_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let v2_id = crate::decks::insert_version(
        &pool,
        &public_deck_id,
        &[
            crate::decks::DeckCard { oracle_id: "o-cmd".into(), name: "Atraxa, Praetors' Voice".into(), qty: 1, board: crate::decks::Board::Commander },
            crate::decks::DeckCard { oracle_id: "o-sol".into(), name: "Sol Ring".into(), qty: 10, board: crate::decks::Board::Main },
        ],
        Some("v2 public"),
    )
    .await
    .unwrap();

    // Non-owners (Bob and guests) cannot load historical v1 of a public deck via room creation or deck loading.
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/tabletop",
        Some(&bob_tok),
        Some(json!({ "deck_id": public_deck_id, "version_id": v1_id })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/tabletop",
        None,
        Some(json!({ "deck_id": public_deck_id, "version_id": v1_id })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Non-owners CAN load the current version (v2) of the public deck.
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/tabletop",
        Some(&bob_tok),
        Some(json!({ "deck_id": public_deck_id, "version_id": v2_id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Owner CAN load historical v1, which marks seat deck metadata private for non-owners.
    let alice_hist = load_deck_for_seat(
        &pool,
        Some(&alice),
        &DeckSource { deck_id: Some(public_deck_id.clone()), version_id: Some(v1_id.clone()), ..Default::default() },
        true,
    )
    .await
    .unwrap();
    assert!(alice_hist.deck_is_private);
    assert!(alice_hist.private_oracles.contains("o-hist"));

    // Deleting Alice's account releases the seat and drops her private cards even with no active WS.
    st.tabletop.end_for(&alice);
    let rooms = st.tabletop.rooms.lock().unwrap();
    let seat0 = &rooms.get(room_id).unwrap().seats[0];
    assert!(!seat0.claimed);
    assert!(seat0.user_id.is_none());
    assert!(seat0.deck_owner_id.is_none());
    assert!(seat0.deck_id.is_none());
    assert!(seat0.hand.is_empty());
    assert!(seat0.library.is_empty());
    assert!(seat0.command_zone.is_empty());
    assert!(seat0.private_oracles.is_empty());
    assert_ne!(seat0.seat_token, seat_token);
}

#[tokio::test]
async fn hidden_information_is_redacted_per_seat_and_face_down() {
    let pool = crate::db::test_pool().await;
    seed_card(&pool, "o-cmd", "Kraum, Ludevic's Opus", "Legendary Creature", "normal").await;
    seed_card(&pool, "o-secret", "Force of Will", "Instant", "normal").await;
    seed_card(&pool, "o-land", "Island", "Basic Land — Island", "normal").await;
    let land_snap = super::cards::lookup_card_snap(&pool, "o-land").await.unwrap();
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
    room.seats[0].load_deck(loaded, SeatMode::Digital, &mut room.id_mint);
    assert_eq!(room.seats[0].hand.len(), 7);
    assert_eq!(room.seats[0].library.len(), 5);

    // Put both a non-land and a basic land from Seat 0's hand face-down onto the battlefield without explicit coordinates.
    let inst_id = room.seats[0].hand[0].id;
    let land_id = room.id_mint.next();
    room.seats[0].hand.push(super::state::CardInstance {
        id: land_id,
        card: land_snap,
        is_token: false,
    });
    let (fd_inst_id, _, _) = room.seats[0]
        .move_card(inst_id, Zone::Hand, Zone::Battlefield, false, None, None, Some(true), &mut room.id_mint)
        .unwrap();
    let (fd_land_id, _, _) = room.seats[0]
        .move_card(land_id, Zone::Hand, Zone::Battlefield, false, None, None, Some(true), &mut room.id_mint)
        .unwrap();
    assert_ne!(fd_inst_id, inst_id, "playing a card face down must remint its public instance ID");
    assert_ne!(fd_land_id, land_id);
    if let Some(bf) = room.seats[0].battlefield.iter_mut().find(|c| c.id == fd_inst_id) {
        bf.counters = 3;
        bf.note = Some("Morph".into());
    }

    // Seat 0 sees their own hand and the real face-down cards.
    let view0 = room.view_for(Some(0));
    assert_eq!(view0.seats[0].hand.as_ref().unwrap().len(), 6);
    assert_eq!(view0.seats[0].battlefield[0].card.name, "Force of Will");
    assert_eq!(view0.seats[0].battlefield[1].card.name, "Island");
    assert!(!view0.seats[0].battlefield[0].hidden);

    // Seat 1 and spectators NEVER see Seat 0's hand, face-down identity, or land-specific default row.
    for viewer in [Some(1), None] {
        let view = room.view_for(viewer);
        assert!(view.seats[0].hand.is_none());
        assert_eq!(view.seats[0].hand_count, 6);
        assert_eq!(view.seats[0].library_count, 5);
        assert_eq!(view.seats[0].battlefield.len(), 2);
        for bf in &view.seats[0].battlefield {
            assert_eq!(bf.card, CardSnap::face_down_redacted());
            assert!(bf.hidden);
            assert!(!bf.transformed);
            assert!(!bf.is_token);
            assert!(
                (bf.y - 0.30).abs() < 1e-6,
                "face-down card must use type-independent creature row 0.30, got {}",
                bf.y
            );
        }
        let serialized = serde_json::to_string(&view).unwrap();
        assert!(!serialized.contains(&room.seats[0].seat_token));
        assert!(!serialized.contains(&room.seats[0].cam_token));
        assert!(!serialized.contains("Force of Will"));
        assert!(!serialized.contains("Island"));
    }

    // Repositioning an already face-down card on the battlefield without `face_down` keeps it face down
    // and never logs its card name.
    let hub = Arc::new(TabletopHub::default());
    let (tx0, _rx0) = mpsc::channel(16);
    room.peers.push(PeerConn {
        peer_id: "p0".into(),
        user_id: Some(room.host_user_id.clone().unwrap()),
        display_name: "Alice".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx0.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    hub.rooms.lock().unwrap().insert("r1".into(), room);
    handle_text(
        &hub,
        &pool,
        "r1",
        "p0",
        &tx0,
        &json!({ "type": "move_card", "instance_id": fd_inst_id, "from": "battlefield", "to": "battlefield", "x": 0.4, "y": 0.4 }).to_string(),
    )
    .await;
    let mut room = hub.rooms.lock().unwrap().remove("r1").unwrap();
    let moved = room.seats[0].battlefield.iter().find(|c| c.id == fd_inst_id).unwrap();
    assert!(moved.face_down);
    assert!((moved.y - 0.4).abs() < 1e-6);
    assert_eq!(moved.counters, 3, "repositioning on battlefield must preserve counters");
    assert_eq!(moved.note.as_deref(), Some("Morph"), "repositioning on battlefield must preserve note");
    assert!(!room.log.iter().any(|l| l.text.contains("Force of Will")));
    for viewer in [Some(1), None] {
        let view = room.view_for(viewer);
        assert!(view.seats[0].battlefield.iter().all(|bf| bf.hidden && bf.card == CardSnap::face_down_redacted()));
        let serialized = serde_json::to_string(&view).unwrap();
        assert!(!serialized.contains("Force of Will"));
        assert!(!serialized.contains("Island"));
    }

    // Returning a battlefield card to hand and replaying it face down remints IDs at each hidden transition.
    let (hand_id, _, _) = room.seats[0]
        .move_card(fd_inst_id, Zone::Battlefield, Zone::Hand, false, None, None, None, &mut room.id_mint)
        .unwrap();
    assert_ne!(hand_id, fd_inst_id);
    let (replayed_fd_id, _, replayed_fd) = room.seats[0]
        .move_card(hand_id, Zone::Hand, Zone::Battlefield, false, None, None, Some(true), &mut room.id_mint)
        .unwrap();
    assert!(replayed_fd);
    assert_ne!(replayed_fd_id, hand_id);
    assert_ne!(replayed_fd_id, fd_inst_id);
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

    // HTTP /resolve-scan only applies private deck priors when authorized by the seat owner.
    let st = state_with(config(), pool.clone()).await;
    let http_app = crate::routes::app(st.clone());
    let (alice, alice_tok) = user(&pool, "alice-prior@example.com").await;
    let (_, bob_tok) = user(&pool, "bob-prior@example.com").await;
    let alice_priv_deck = crate::decks::create_deck_with_cards(
        &pool,
        &alice,
        "Secret Storm",
        Some("private"),
        vec![crate::decks::DeckCard { oracle_id: "o-mine".into(), name: "Lightning Bolt".into(), qty: 4, board: crate::decks::Board::Main }],
    )
    .await
    .unwrap();
    let (status, created) = send(
        &http_app,
        Method::POST,
        "/api/tabletop",
        Some(&alice_tok),
        Some(json!({ "format": "constructed", "deck_id": alice_priv_deck })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let room_id = created["id"].as_str().unwrap();
    let key = created["share_key"].as_str().unwrap();
    let seat_token = created["seat_token"].as_str().unwrap();

    // Opponent/spectator RoomView must not leak private deck metadata or deck title in logs.
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let opp_view = rooms.get(room_id).unwrap().view_for(Some(1));
        assert!(opp_view.seats[0].deck_id.is_none());
        assert!(opp_view.seats[0].deck_version_id.is_none());
        assert!(opp_view.seats[0].deck_name.is_none());
        let json_opp = serde_json::to_string(&opp_view).unwrap();
        assert!(!json_opp.contains("Secret Storm"));
        assert!(!json_opp.contains(&alice_priv_deck));
    }

    let tie_candidates = json!([
        { "scryfall_id": "sid-other", "name": "Lightning Strike", "score": 0.68 },
        { "scryfall_id": "sid-mine-1", "name": "Lightning Bolt", "score": 0.62 }
    ]);
    // 1. Spectator without token gets deck-independent ordering ("o-other").
    let (st_spec, res_spec) = send(
        &http_app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/resolve-scan"),
        None,
        Some(json!({ "key": key, "seat": 0, "candidates": tie_candidates })),
    )
    .await;
    assert_eq!(st_spec, StatusCode::OK, "{res_spec}");
    assert_eq!(res_spec["best"]["card"]["oracle_id"], "o-other");

    // 2. Signed-in opponent without owner auth/token gets deck-independent ordering ("o-other").
    let (st_bob, res_bob) = send(
        &http_app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/resolve-scan"),
        Some(&bob_tok),
        Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "candidates": tie_candidates })),
    )
    .await;
    assert_eq!(st_bob, StatusCode::OK, "{res_bob}");
    assert_eq!(res_bob["best"]["card"]["oracle_id"], "o-other");

    // 3. Unauthenticated caller even with stolen seat_token gets deck-independent ordering ("o-other").
    let (st_anon_tok, res_anon_tok) = send(
        &http_app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/resolve-scan"),
        None,
        Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "candidates": tie_candidates })),
    )
    .await;
    assert_eq!(st_anon_tok, StatusCode::OK, "{res_anon_tok}");
    assert_eq!(res_anon_tok["best"]["card"]["oracle_id"], "o-other");

    // 4. Seat owner Alice with her auth token and seat_token receives her private deck prior ("o-mine").
    let (st_own, res_own) = send(
        &http_app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/resolve-scan"),
        Some(&alice_tok),
        Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "candidates": tie_candidates })),
    )
    .await;
    assert_eq!(st_own, StatusCode::OK, "{res_own}");
    assert_eq!(res_own["best"]["card"]["oracle_id"], "o-mine");

    // 5. WebSocket seat restoration enforces private-deck ownership and demotes unauthorized tabs on deck load.
    let (st_g, g_created) = send(&http_app, Method::POST, "/api/tabletop", None, Some(json!({}))).await;
    assert_eq!(st_g, StatusCode::OK, "{g_created}");
    let gid = g_created["id"].as_str().unwrap().to_string();
    let gkey = g_created["share_key"].as_str().unwrap().to_string();
    let g_seat_tok = g_created["seat_token"].as_str().unwrap().to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_srv = tokio::spawn(async move { axum::serve(listener, http_app).await.unwrap() });
    let http_client = reqwest::Client::new();

    // Guest WebSocket initially holds Seat 0 before Alice loads her private deck.
    let (_guest_ws, g_welcome) = connect_ws_and_read_welcome(
        addr,
        &format!("/api/tabletop/{gid}/ws?role=player&key={gkey}&seat=0&seat_token={g_seat_tok}"),
    )
    .await;
    assert_eq!(g_welcome["seat"], 0);

    // Alice loads her private deck into Seat 0 -> guest sibling tab is demoted to spectator (`seat: None`).
    let load_res = http_client
        .post(format!("http://{addr}/api/tabletop/{gid}/deck"))
        .bearer_auth(&alice_tok)
        .json(&json!({ "key": gkey, "seat": 0, "seat_token": g_seat_tok, "deck_id": alice_priv_deck, "mode": "digital" }))
        .send()
        .await
        .unwrap();
    assert_eq!(load_res.status(), StatusCode::OK);
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let p = &rooms.get(&gid).unwrap().peers[0];
        assert!(matches!(p.role, PeerRole::Player { seat: None }));
    }

    // Reconnecting without auth or as Bob using Seat 0's seat_token downgrades to spectator; Alice restores Seat 0.
    let (_anon_ws, anon_welcome) = connect_ws_and_read_welcome(
        addr,
        &format!("/api/tabletop/{gid}/ws?role=player&key={gkey}&seat=0&seat_token={g_seat_tok}"),
    )
    .await;
    assert!(anon_welcome["seat"].is_null());
    let (_bob_ws, bob_welcome) = connect_ws_and_read_welcome(
        addr,
        &format!("/api/tabletop/{gid}/ws?role=player&key={gkey}&seat=0&seat_token={g_seat_tok}&token={bob_tok}"),
    )
    .await;
    assert!(bob_welcome["seat"].is_null());
    let (_alice_ws, alice_welcome) = connect_ws_and_read_welcome(
        addr,
        &format!("/api/tabletop/{gid}/ws?role=player&key={gkey}&seat=0&seat_token={g_seat_tok}&token={alice_tok}"),
    )
    .await;
    assert_eq!(alice_welcome["seat"], 0);
    ws_srv.abort();
    let _ = ws_srv.await;

    // 6. Initial load and shuffle assign non-monotonic opaque IDs while keeping commander_ids synced.
    let mut seq_seat = super::state::SeatState::new(0, 40, true);
    let mut id_mint = super::state::InstanceIdMint::new();
    let cmd_snap = super::cards::lookup_card_snap(&pool, "o-mine").await.unwrap();
    let other_snap = super::cards::lookup_card_snap(&pool, "o-other").await.unwrap();
    let mut deck_main = Vec::new();
    for i in 0..32 {
        deck_main.push(if i == 0 { cmd_snap.clone() } else { other_snap.clone() });
    }
    seq_seat.load_deck(
        super::cards::LoadedSeatDeck {
            deck_owner_id: None,
            deck_is_private: false,
            deck_id: None,
            deck_version_id: None,
            deck_name: "ShuffleCheck".into(),
            commander_names: vec!["Lightning Bolt".into()],
            commander_art: None,
            commander_artist: None,
            color_identity: "R".into(),
            private_oracles: HashSet::new(),
            commanders: vec![cmd_snap],
            main: deck_main,
            unknown: Vec::new(),
        },
        SeatMode::Digital,
        &mut id_mint,
    );
    let lib_ids_before: Vec<u64> = seq_seat.library.iter().map(|c| c.id).collect();
    assert_eq!(lib_ids_before.len(), 25);
    assert!(lib_ids_before.iter().all(|&id| id > 0 && id < (1u64 << 52)));
    assert_eq!(lib_ids_before.iter().copied().collect::<HashSet<_>>().len(), lib_ids_before.len());
    assert!(
        !lib_ids_before.windows(2).all(|w| w[0] < w[1])
            && !lib_ids_before.windows(2).all(|w| w[0] > w[1]),
        "library IDs must not increase/decrease monotonically with draw order: {lib_ids_before:?}"
    );
    let orig_cmd_id = seq_seat.command_zone[0].id;
    let (lib_cmd_id, _, _) = seq_seat
        .move_card(orig_cmd_id, Zone::Command, Zone::Library, false, None, None, None, &mut id_mint)
        .unwrap();
    assert_ne!(lib_cmd_id, orig_cmd_id);
    seq_seat.shuffle_library(&mut id_mint);
    let lib_ids_after: Vec<u64> = seq_seat.library.iter().map(|c| c.id).collect();
    assert!(lib_ids_before.iter().all(|id| !lib_ids_after.contains(id)));
    assert!(!lib_ids_after.contains(&orig_cmd_id));
    assert!(!lib_ids_after.contains(&lib_cmd_id));
    assert!(
        !lib_ids_after.windows(2).all(|w| w[0] < w[1])
            && !lib_ids_after.windows(2).all(|w| w[0] > w[1]),
        "shuffled library IDs must not leak draw order"
    );
    assert!(!seq_seat.commander_ids.contains(&orig_cmd_id));
    assert!(!seq_seat.commander_ids.contains(&lib_cmd_id));
    let shuffled_cmd_id = *seq_seat
        .commander_ids
        .iter()
        .find(|id| lib_ids_after.contains(id))
        .expect("commander_ids must stay synced through shuffle");
    let (hand_cmd_id, _, _) = seq_seat
        .move_card(shuffled_cmd_id, Zone::Library, Zone::Hand, false, None, None, None, &mut id_mint)
        .unwrap();
    assert_ne!(hand_cmd_id, shuffled_cmd_id);
    assert!(seq_seat.commander_ids.contains(&hand_cmd_id));
    let (fd_cmd_id, _, _) = seq_seat
        .move_card(hand_cmd_id, Zone::Hand, Zone::Battlefield, false, None, None, Some(true), &mut id_mint)
        .unwrap();
    assert_ne!(fd_cmd_id, hand_cmd_id);
    assert!(seq_seat.commander_ids.contains(&fd_cmd_id));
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
    room.seats[0].load_deck(loaded, SeatMode::Digital, &mut room.id_mint);
    room.peers.push(PeerConn {
        peer_id: "p1".into(),
        user_id: None,
        display_name: "Pat".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx0.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    let (p2_stx, p2_srx) = tokio::sync::watch::channel(Some(Arc::new(r#"{"type":"state","state_seq":0}"#.to_string())));
    room.peers.push(PeerConn {
        peer_id: "p2".into(),
        user_id: None,
        display_name: "Sam".into(),
        role: PeerRole::Player { seat: None },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx1.clone(),
        state_tx: Some(p2_stx),
        queued_bytes: Default::default(),
    });
    room.peers.push(PeerConn {
        peer_id: "p3".into(),
        user_id: None,
        display_name: "Watch".into(),
        role: PeerRole::Player { seat: None },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx2.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    hub.rooms.lock().unwrap().insert("r-ws".into(), room);

    // Spectator p2 claims Seat 2 -> receives private credentials with min_state_seq matching the new state broadcast.
    handle_text(&hub, &pool, "r-ws", "p2", &tx1, r#"{"type":"claim_seat","name":"Sam"}"#).await;
    let cred_msg = rx1.try_recv().unwrap();
    let cred_json: serde_json::Value = serde_json::from_str(&cred_msg).unwrap();
    assert_eq!(cred_json["type"], "credentials");
    assert_eq!(cred_json["seat"], 1);
    let min_seq = cred_json["min_state_seq"].as_u64().expect("min_state_seq on credentials");
    let pushed_state: serde_json::Value = p2_srx
        .borrow()
        .as_ref()
        .map(|s| serde_json::from_str(s).unwrap())
        .expect("fresh state broadcast after claim");
    assert_eq!(pushed_state["type"], "state");
    assert!(pushed_state["state_seq"].as_u64().unwrap() >= min_seq);
    assert!(pushed_state["room"]["seats"][1]["hand"].is_array());
    // Drain broadcast state messages.
    while rx0.try_recv().is_ok() {}
    while rx1.try_recv().is_ok() {}
    while rx2.try_recv().is_ok() {}

    // WebRTC SDP signaling goes strictly to target peer `p2`, never `p3`.
    handle_text(&hub, &pool, "r-ws", "p1", &tx0, r#"{"type":"rtc_sdp","to":"p2","description":{"type":"offer"}}"#).await;
    let sdp = rx1.try_recv().unwrap();
    assert!(sdp.contains(r#""from":"p1""#));
    assert!(rx2.try_recv().is_err());

    // Private peek_top only goes to Seat 0 (`rx0`), never Seat 1 (`rx1`), and echoes `req_id`.
    handle_text(&hub, &pool, "r-ws", "p1", &tx0, r#"{"type":"peek_top","count":3,"req_id":7}"#).await;
    let peek = rx0.try_recv().unwrap();
    assert!(peek.contains(r#""type":"peek_result""#));
    assert!(peek.contains(r#""req_id":7"#));
    assert!(rx1.try_recv().is_err());

    // Private search_library echoes `req_id` and goes strictly to Seat 0.
    handle_text(&hub, &pool, "r-ws", "p1", &tx0, r#"{"type":"search_library","query":"","req_id":8}"#).await;
    let srch = rx0.try_recv().unwrap();
    assert!(srch.contains(r#""type":"library_search_result""#));
    assert!(srch.contains(r#""req_id":8"#));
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
            video_seq: 1,
            tx: mpsc::channel(4).0,
            state_tx: None,
            queued_bytes: Default::default(),
        });
    }
    handle_text(&hub, &pool, "r-ws", "p1", &tx0, r#"{"type":"rotate_cam_token"}"#).await;
    {
        let mut rooms = hub.rooms.lock().unwrap();
        let r = rooms.get_mut("r-ws").unwrap();
        assert_ne!(r.seats[0].cam_token, old_cam);
        assert!(!r.peers.iter().any(|p| matches!(p.role, PeerRole::Camera { seat: 0 })));

        // At MAX_BATTLEFIELD_PER_SEAT, move_card rejects without removing from the source zone or moving into hand.
        let id_mint = &mut r.id_mint;
        let seat = &mut r.seats[0];
        let orig_gy_id = seat.library[0].id;
        let (gy_id, _, _) = seat
            .move_card(orig_gy_id, super::state::Zone::Library, super::state::Zone::Graveyard, false, None, None, None, id_mint)
            .unwrap();
        for i in 0..super::state::MAX_BATTLEFIELD_PER_SEAT {
            seat.battlefield.push(super::state::BattlefieldCard {
                id: 90_000 + i as u64,
                card: super::cards::CardSnap::custom_token("Pest".into(), Some("1/1")),
                is_token: true,
                x: 0.5,
                y: 0.5,
                tapped: false,
                face_down: false,
                transformed: false,
                counters: 0,
                note: None,
            });
        }
        let gy_before = seat.graveyard.clone();
        let hand_before = seat.hand.len();
        let err = seat
            .move_card(gy_id, super::state::Zone::Graveyard, super::state::Zone::Battlefield, false, None, None, None, id_mint)
            .unwrap_err();
        assert_eq!(err, "battlefield limit reached");
        assert_eq!(seat.graveyard, gy_before);
        assert_eq!(seat.hand.len(), hand_before);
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

    // Account deletion removes host's room and fully releases claimed seats (and their cameras/cards) in other rooms.
    let mut other_room = Room::new("other".into(), Some("someone-else".into()), "someone-else".into(), "commander".into(), 40, 2, None);
    other_room.seats[1].claimed = true;
    other_room.seats[1].user_id = Some(guest.clone());
    other_room.seats[1].name = "GuestUser".into();
    let old_seat_token = other_room.seats[1].seat_token.clone();
    let old_cam_token = other_room.seats[1].cam_token.clone();
    other_room.seats[1].private_oracles.insert("o-secret".into());
    other_room.seats[1].deck_name = Some("Secret Deck".into());
    other_room.seats[1].hand.push(super::state::CardInstance {
        id: 99,
        card: super::cards::CardSnap::custom_token("Secret Card".into(), None),
        is_token: false,
    });
    let (tx_g, _rx_g) = mpsc::channel(16);
    let (tx_c, _rx_c) = mpsc::channel(16);
    other_room.peers.push(PeerConn {
        peer_id: "p-guest".into(),
        user_id: Some(guest.clone()),
        display_name: "GuestUser".into(),
        role: PeerRole::Player { seat: Some(1) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx_g,
        state_tx: None,
        queued_bytes: Default::default(),
    });
    other_room.peers.push(PeerConn {
        peer_id: "cam-guest".into(),
        user_id: None,
        display_name: "PhoneCam".into(),
        role: PeerRole::Camera { seat: 1 },
        has_video: true,
        has_audio: false,
        video_seq: 1,
        tx: tx_c,
        state_tx: None,
        queued_bytes: Default::default(),
    });
    hub.rooms.lock().unwrap().insert("other".into(), other_room);

    let mut ended_rx = hub.ended.subscribe();
    hub.end_for(&host);
    assert!(!hub.rooms.lock().unwrap().contains_key(&id));
    let mut end_tags = Vec::new();
    while let Ok(t) = ended_rx.try_recv() {
        end_tags.push(t);
    }
    assert!(end_tags.contains(&host));
    assert!(end_tags.contains(&room_end(&id)));

    drop(bad_ws);
    drop(good_ws);
    hub.end_for(&guest);
    {
        let rooms = hub.rooms.lock().unwrap();
        let other = rooms.get("other").unwrap();
        assert!(!other.seats[1].claimed);
        assert_eq!(other.seats[1].name, "Seat 2");
        assert!(other.seats[1].user_id.is_none());
        assert!(other.seats[1].hand.is_empty());
        assert!(other.seats[1].library.is_empty());
        assert!(other.seats[1].command_zone.is_empty());
        assert!(other.seats[1].private_oracles.is_empty());
        assert!(other.seats[1].deck_name.is_none());
        assert_ne!(other.seats[1].seat_token, old_seat_token);
        assert_ne!(other.seats[1].cam_token, old_cam_token);
        assert!(other.peers.is_empty());
    }
    let mut guest_tags = Vec::new();
    while let Ok(t) = ended_rx.try_recv() {
        guest_tags.push(t);
    }
    assert!(guest_tags.contains(&guest));
    assert!(guest_tags.contains(&peer_end("other", "p-guest")));
    assert!(guest_tags.contains(&peer_end("other", "cam-guest")));

    server.abort();
    let _ = server.await;
}

async fn read_ws_frame(stream: &mut tokio::net::TcpStream, buf: &mut Vec<u8>) -> Option<(u8, Vec<u8>)> {
    use tokio::io::AsyncReadExt;
    while buf.len() < 2 {
        let mut tmp = [0u8; 1024];
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let opcode = buf[0] & 0x0f;
    let len_code = (buf[1] & 0x7f) as usize;
    let (hdr_len, payload_len) = if len_code == 126 {
        while buf.len() < 4 {
            let mut tmp = [0u8; 1024];
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        (4usize, u16::from_be_bytes([buf[2], buf[3]]) as usize)
    } else if len_code == 127 {
        while buf.len() < 10 {
            let mut tmp = [0u8; 1024];
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        (10usize, u64::from_be_bytes(buf[2..10].try_into().unwrap()) as usize)
    } else {
        (2usize, len_code)
    };
    while buf.len() < hdr_len + payload_len {
        let mut tmp = [0u8; 1024];
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let payload = buf[hdr_len..hdr_len + payload_len].to_vec();
    buf.drain(..hdr_len + payload_len);
    Some((opcode, payload))
}

async fn connect_ws_with_buf(
    addr: std::net::SocketAddr,
    path: &str,
) -> (tokio::net::TcpStream, Vec<u8>, serde_json::Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let hdr_end = loop {
        let mut tmp = [0u8; 1024];
        let n = stream.read(&mut tmp).await.unwrap();
        assert!(n > 0, "unexpected EOF before HTTP headers");
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let hdr_text = std::str::from_utf8(&buf[..hdr_end]).unwrap();
    assert!(hdr_text.starts_with("HTTP/1.1 101"), "{hdr_text}");
    buf.drain(..hdr_end);
    let (_opcode, payload) = read_ws_frame(&mut stream, &mut buf).await.expect("welcome frame");
    let val: serde_json::Value = serde_json::from_slice(&payload).unwrap();
    (stream, buf, val)
}

async fn connect_ws_and_read_welcome(addr: std::net::SocketAddr, path: &str) -> (tokio::net::TcpStream, serde_json::Value) {
    let (stream, _buf, val) = connect_ws_with_buf(addr, path).await;
    (stream, val)
}

#[tokio::test]
async fn guest_mode_off_forbids_unauthenticated_rooms_but_allows_phone_camera() {
    let mut cfg = config();
    cfg.guest_mode = false;
    cfg.ice_servers = json!([{ "urls": "turns:turn.example.com:5349" }]);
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

    // Phone camera with valid cam_token can fetch scan-bundle even when guest_mode is off.
    let (status, _) = send(&app, Method::GET, &format!("/api/tabletop/{id}/scan-bundle?seat=0&cam=wrong"), None, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = send(&app, Method::GET, &format!("/api/tabletop/{id}/scan-bundle?seat=0&cam={cam_token}"), None, None).await;
    assert_eq!(status, StatusCode::OK);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (cam_stream, welcome) = connect_ws_and_read_welcome(
        addr,
        &format!("/api/tabletop/{id}/ws?role=camera&seat=0&cam={cam_token}"),
    )
    .await;
    assert_eq!(welcome["type"], "welcome");
    assert_eq!(welcome["role"], "camera");
    assert_eq!(welcome["ice_servers"], st.cfg.ice_servers);
    drop(cam_stream);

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
    room.seats[0].load_deck(cmd_deck, SeatMode::Digital, &mut room.id_mint);
    let epoch_after_load = room.seats[0].library_epoch;
    let rev_after_load = room.seats[0].library_rev;
    assert!(epoch_after_load > 0);
    assert!(rev_after_load >= epoch_after_load);
    let own_view = room.view_for(Some(0));
    assert_eq!(own_view.seats[0].library_epoch, Some(epoch_after_load));
    assert_eq!(own_view.seats[0].library_rev, Some(rev_after_load));
    assert!(room.view_for(None).seats[0].library_epoch.is_none());
    assert!(room.view_for(None).seats[0].library_rev.is_none());
    let cmd_id = room.seats[0].command_zone[0].id;
    // Tucking the commander into the library must still return it to command zone on reset with a freshly reminted ID.
    let (tucked_cmd_id, _, _) = room.seats[0]
        .move_card(cmd_id, Zone::Command, Zone::Library, true, None, None, None, &mut room.id_mint)
        .unwrap();
    assert!(room.seats[0].library_rev > rev_after_load);
    room.peers.push(PeerConn {
        peer_id: "p1".into(),
        user_id: None,
        display_name: "Pat".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx0.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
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
        assert_ne!(r.seats[0].command_zone[0].id, cmd_id);
        assert_ne!(r.seats[0].command_zone[0].id, tucked_cmd_id);
        assert!(r.seats[0].commander_ids.contains(&r.seats[0].command_zone[0].id));
        assert!(!r.seats[0].library.iter().any(|c| c.id == r.seats[0].command_zone[0].id));
        assert!(r.seats[0].library_epoch > epoch_after_load);
        assert!(r.seats[0].library_rev > rev_after_load);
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

    // sweep_expired notifies ended sockets when purging an expired room even with connected peers.
    let mut expired_rx = hub.ended.subscribe();
    {
        let mut rooms = hub.rooms.lock().unwrap();
        let r = rooms.get_mut("r-reset").unwrap();
        assert!(!r.peers.is_empty());
        r.last_active = tokio::time::Instant::now() - std::time::Duration::from_secs(4 * 3600);
    }
    hub.sweep_expired();
    assert!(!hub.rooms.lock().unwrap().contains_key("r-reset"));
    assert_eq!(expired_rx.try_recv().unwrap(), room_end("r-reset"));
}

#[tokio::test]
async fn connected_socket_expires_room_without_http_requests() {
    use tokio::io::AsyncReadExt;

    let st = crate::testutil::state().await;
    let (_, host_tok) = user(&st.pool, "timer-host@example.com").await;
    let hub = st.tabletop.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = crate::routes::app(st.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let created: serde_json::Value = reqwest::Client::new()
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
    {
        let mut rooms = hub.rooms.lock().unwrap();
        rooms.get_mut(&id).unwrap().idle_ttl = std::time::Duration::from_millis(60);
    }

    let (mut cam_stream, welcome) = connect_ws_and_read_welcome(
        addr,
        &format!("/api/tabletop/{id}/ws?role=camera&seat=0&cam={cam_token}"),
    )
    .await;
    assert_eq!(welcome["type"], "welcome");
    assert!(hub.rooms.lock().unwrap().contains_key(&id));

    let mut eof_buf = [0u8; 64];
    let closed = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            match cam_stream.read(&mut eof_buf).await {
                Ok(0) | Err(_) => break true,
                Ok(_) if (eof_buf[0] & 0x0f) == 0x8 => break true,
                Ok(_) => continue,
            }
        }
    })
    .await
    .unwrap_or(false);
    assert!(closed, "socket should close when idle TTL elapses");
    assert!(!hub.rooms.lock().unwrap().contains_key(&id));

    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn replaced_phone_camera_receives_camera_stopped_and_close_code_4000() {
    let st = crate::testutil::state().await;
    let (_, host_tok) = user(&st.pool, "cam-host@example.com").await;
    let hub = st.tabletop.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = crate::routes::app(st.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let created: serde_json::Value = reqwest::Client::new()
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
    let cam_path = format!("/api/tabletop/{id}/ws?role=camera&seat=0&cam={cam_token}");

    let (mut cam_a, mut buf_a, welcome_a) = connect_ws_with_buf(addr, &cam_path).await;
    let peer_a = welcome_a["peer_id"].as_str().unwrap().to_string();

    let (_cam_b, welcome_b) = connect_ws_and_read_welcome(addr, &cam_path).await;
    let peer_b = welcome_b["peer_id"].as_str().unwrap().to_string();
    assert_ne!(peer_a, peer_b);

    let mut saw_stopped = false;
    let mut saw_close_4000 = false;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while let Some((opcode, payload)) = read_ws_frame(&mut cam_a, &mut buf_a).await {
            if opcode == 0x1
                && let Ok(v) = serde_json::from_slice::<serde_json::Value>(&payload)
                && v["type"] == "camera_stopped"
            {
                saw_stopped = true;
            } else if opcode == 0x8 {
                if payload.len() >= 2 && u16::from_be_bytes([payload[0], payload[1]]) == 4000 {
                    saw_close_4000 = true;
                }
                break;
            }
        }
    })
    .await;

    assert!(saw_stopped, "replaced camera should receive camera_stopped");
    assert!(saw_close_4000, "replaced camera should close with code 4000");
    {
        let rooms = hub.rooms.lock().unwrap();
        let peers = &rooms.get(&id).unwrap().peers;
        let active_cam = peers.iter().find(|p| p.peer_id == peer_b).expect("replacement camera registered");
        assert!(!active_cam.has_video && active_cam.video_seq == 0, "camera must wait for confirmed media_state before advertising video");
        assert!(!peers.iter().any(|p| p.peer_id == peer_a));
    }

    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn account_deletion_fences_inflight_loads_and_restores_video_mode_on_retained_seats() {
    let st = state_with(config(), crate::db::test_pool().await).await;
    let pool = st.pool.clone();
    let app = crate::routes::app(st.clone());
    seed_card(&pool, "o-cmd", "Atraxa, Praetors' Voice", "Legendary Creature", "normal").await;
    seed_card(&pool, "o-sol", "Sol Ring", "Artifact", "normal").await;

    let (alice, alice_tok) = user(&pool, "alice-race@example.com").await;
    let alice_deck = crate::decks::create_deck_with_cards(
        &pool,
        &alice,
        "Alice Secret",
        Some("private"),
        vec![
            crate::decks::DeckCard { oracle_id: "o-cmd".into(), name: "Atraxa, Praetors' Voice".into(), qty: 1, board: crate::decks::Board::Commander },
            crate::decks::DeckCard { oracle_id: "o-sol".into(), name: "Sol Ring".into(), qty: 10, board: crate::decks::Board::Main },
        ],
    )
    .await
    .unwrap();

    // 1. In-flight load_deck onto an unbound guest seat is fenced when the caller's account is deleted mid-flight.
    let (status, created) = send(&app, Method::POST, "/api/tabletop", None, Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let room_id = created["id"].as_str().unwrap().to_string();
    let key = created["share_key"].as_str().unwrap().to_string();
    let seat_token = created["seat_token"].as_str().unwrap().to_string();

    let hook = Arc::new(super::DeckLoadHook {
        reached: tokio::sync::Notify::new(),
        proceed: tokio::sync::Notify::new(),
    });
    *st.tabletop.deck_load_hook.lock().unwrap() = Some(hook.clone());

    let app_load = app.clone();
    let load_path = format!("/api/tabletop/{room_id}/deck");
    let alice_tok_c = alice_tok.clone();
    let load_task = tokio::spawn(async move {
        send(
            &app_load,
            Method::POST,
            &load_path,
            Some(&alice_tok_c),
            Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "deck_id": alice_deck, "mode": "digital" })),
        )
        .await
    });

    hook.reached.notified().await;
    crate::admin::delete::delete_account(&st, &alice).await.unwrap();
    *st.tabletop.deck_load_hook.lock().unwrap() = None;
    hook.proceed.notify_one();

    let (load_status, _) = load_task.await.unwrap();
    assert_eq!(load_status, StatusCode::UNAUTHORIZED);
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let seat0 = &rooms.get(&room_id).unwrap().seats[0];
        assert!(seat0.deck_id.is_none());
        assert!(seat0.deck_owner_id.is_none());
        assert!(seat0.user_id.is_none());
        assert!(seat0.hand.is_empty());
        assert!(seat0.private_oracles.is_empty());
    }

    // 2. In-flight create_room with a deck is also fenced if the host account is deleted mid-flight.
    let (carol, carol_tok) = user(&pool, "carol-race@example.com").await;
    let carol_deck = crate::decks::create_deck_with_cards(
        &pool,
        &carol,
        "Carol Secret",
        Some("private"),
        vec![
            crate::decks::DeckCard { oracle_id: "o-cmd".into(), name: "Atraxa, Praetors' Voice".into(), qty: 1, board: crate::decks::Board::Commander },
            crate::decks::DeckCard { oracle_id: "o-sol".into(), name: "Sol Ring".into(), qty: 10, board: crate::decks::Board::Main },
        ],
    )
    .await
    .unwrap();

    let hook2 = Arc::new(super::DeckLoadHook {
        reached: tokio::sync::Notify::new(),
        proceed: tokio::sync::Notify::new(),
    });
    *st.tabletop.deck_load_hook.lock().unwrap() = Some(hook2.clone());

    let app_create = app.clone();
    let create_task = tokio::spawn(async move {
        send(
            &app_create,
            Method::POST,
            "/api/tabletop",
            Some(&carol_tok),
            Some(json!({ "deck_id": carol_deck })),
        )
        .await
    });

    hook2.reached.notified().await;
    crate::admin::delete::delete_account(&st, &carol).await.unwrap();
    *st.tabletop.deck_load_hook.lock().unwrap() = None;
    hook2.proceed.notify_waiters();

    let (create_status, _) = create_task.await.unwrap();
    assert_eq!(create_status, StatusCode::UNAUTHORIZED);
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        assert!(!rooms.values().any(|r| r.host_user_id.as_deref() == Some(carol.as_str())));
    }

    // 3. Deleting another deck owner's account clears the deck from a retained digital seat and restores video mode.
    let (dana, _) = user(&pool, "dana-pub@example.com").await;
    let (eli, _) = user(&pool, "eli-seat@example.com").await;
    let dana_pub_deck = crate::decks::create_deck_with_cards(
        &pool,
        &dana,
        "Dana Public",
        None,
        vec![
            crate::decks::DeckCard { oracle_id: "o-cmd".into(), name: "Atraxa, Praetors' Voice".into(), qty: 1, board: crate::decks::Board::Commander },
            crate::decks::DeckCard { oracle_id: "o-sol".into(), name: "Sol Ring".into(), qty: 10, board: crate::decks::Board::Main },
        ],
    )
    .await
    .unwrap();
    sqlx::query("UPDATE decks SET visibility = 'public' WHERE id = ?")
        .bind(&dana_pub_deck)
        .execute(&pool)
        .await
        .unwrap();
    let loaded_dana = load_deck_for_seat(
        &pool,
        Some(&eli),
        &DeckSource { deck_id: Some(dana_pub_deck), ..Default::default() },
        true,
    )
    .await
    .unwrap();
    let mut shared_room = Room::new("r-retained".into(), Some(eli.clone()), eli.clone(), "commander".into(), 40, 2, Some("Eli".into()));
    shared_room.seats[1].claimed = true;
    shared_room.seats[1].user_id = Some(eli.clone());
    shared_room.seats[1].load_deck(loaded_dana, SeatMode::Digital, &mut shared_room.id_mint);
    st.tabletop.rooms.lock().unwrap().insert("r-retained".into(), shared_room);

    st.tabletop.end_for(&dana);
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let seat1 = &rooms.get("r-retained").unwrap().seats[1];
        assert!(seat1.claimed);
        assert_eq!(seat1.user_id.as_deref(), Some(eli.as_str()));
        assert!(seat1.deck_id.is_none());
        assert!(seat1.deck_owner_id.is_none());
        assert!(seat1.hand.is_empty());
        assert!(seat1.private_oracles.is_empty());
        assert_eq!(seat1.mode, SeatMode::Video);
    }
}

#[tokio::test]
async fn websocket_upgrade_fences_concurrent_account_deletion_and_bumps_video_seq() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let st = state_with(config(), crate::db::test_pool().await).await;
    let pool = st.pool.clone();
    let (frank, frank_tok) = user(&pool, "frank-ws@example.com").await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = crate::routes::app(st.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    // Guest creates an unbound room (seat 0 has user_id = None).
    let created: serde_json::Value = reqwest::Client::new()
        .post(format!("http://{addr}/api/tabletop"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let room_id = created["id"].as_str().unwrap().to_string();
    let key = created["share_key"].as_str().unwrap().to_string();
    let seat_token = created["seat_token"].as_str().unwrap().to_string();

    // Pause ws::run_socket after HTTP 101 upgrade, right before acquiring hub.rooms lock.
    let hook = Arc::new(super::DeckLoadHook {
        reached: tokio::sync::Notify::new(),
        proceed: tokio::sync::Notify::new(),
    });
    *st.tabletop.ws_upgrade_hook.lock().unwrap() = Some(hook.clone());

    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let path = format!("/api/tabletop/{room_id}/ws?role=player&key={key}&seat=0&seat_token={seat_token}");
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {frank_tok}\r\nConnection: upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.unwrap();

    let mut buf = Vec::new();
    let hdr_end = loop {
        let mut tmp = [0u8; 1024];
        let n = stream.read(&mut tmp).await.unwrap();
        assert!(n > 0);
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let hdr_text = std::str::from_utf8(&buf[..hdr_end]).unwrap();
    assert!(hdr_text.starts_with("HTTP/1.1 101"), "{hdr_text}");
    buf.drain(..hdr_end);

    hook.reached.notified().await;
    crate::admin::delete::delete_account(&st, &frank).await.unwrap();
    *st.tabletop.ws_upgrade_hook.lock().unwrap() = None;
    hook.proceed.notify_one();

    let mut saw_text = false;
    let mut saw_close_4000 = false;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while let Some((opcode, payload)) = read_ws_frame(&mut stream, &mut buf).await {
            if opcode == 0x1 {
                saw_text = true;
            } else if opcode == 0x8 {
                if payload.len() >= 2 && u16::from_be_bytes([payload[0], payload[1]]) == 4000 {
                    saw_close_4000 = true;
                }
                break;
            }
        }
    })
    .await;

    assert!(!saw_text, "deleted user socket must not receive welcome/state after upgrade fence");
    assert!(saw_close_4000, "fenced socket should close with code 4000");
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert!(room.peers.is_empty());
        assert!(room.seats[0].user_id.is_none());
    }

    // Verify media_state advances video_seq monotonically even for back-to-back video=true updates.
    let (tx_cam, mut _rx_cam) = mpsc::channel(16);
    {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get_mut(&room_id).unwrap();
        let seq = room.next_video_seq;
        room.next_video_seq += 1;
        room.peers.push(PeerConn {
            peer_id: "p-cam".into(),
            user_id: None,
            display_name: "Cam".into(),
            role: PeerRole::Camera { seat: 0 },
            has_video: true,
            has_audio: false,
            video_seq: seq,
            tx: tx_cam.clone(),
            state_tx: None,
            queued_bytes: Default::default(),
        });
    }
    handle_text(&st.tabletop, &pool, &room_id, "p-cam", &tx_cam, r#"{"type":"media_state","has_video":true,"has_audio":false}"#).await;
    let seq_after_one = {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let seq = rooms.get(&room_id).unwrap().view_for(Some(0)).seats[0].video_seq;
        assert!(seq > 1, "expected video_seq > 1, got {seq}");
        seq
    };
    handle_text(&st.tabletop, &pool, &room_id, "p-cam", &tx_cam, r#"{"type":"media_state","has_video":true,"has_audio":false}"#).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let seq_after_two = rooms.get(&room_id).unwrap().view_for(Some(0)).seats[0].video_seq;
        assert!(seq_after_two > seq_after_one);
    }

    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn spotlight_validates_video_source_under_lock_and_preserves_history() {
    let st = state_with(config(), crate::db::test_pool().await).await;
    let pool = st.pool.clone();
    seed_card(&pool, "o-sol", "Sol Ring", "Artifact", "normal").await;
    seed_card(&pool, "o-bolt", "Lightning Bolt", "Instant", "normal").await;

    let room_id = "r-spot-src".to_string();
    let mut room = Room::new(room_id.clone(), None, "Host".into(), "commander".into(), 40, 2, Some("Player 1".into()));
    let (tx_player, mut _rx_player) = mpsc::channel(16);
    room.peers.push(PeerConn {
        peer_id: "p-host".into(),
        user_id: None,
        display_name: "Player 1".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx_player.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    let (tx_cam, mut _rx_cam) = mpsc::channel(16);
    let peer_seq = room.next_video_seq;
    room.next_video_seq += 1;
    room.peers.push(PeerConn {
        peer_id: "p-cam".into(),
        user_id: None,
        display_name: "Cam".into(),
        role: PeerRole::Camera { seat: 0 },
        has_video: true,
        has_audio: false,
        video_seq: peer_seq,
        tx: tx_cam.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    room.refresh_video_sequences();
    let seq1 = room.seats[0].seat_video_seq;
    st.tabletop.rooms.lock().unwrap().insert(room_id.clone(), room);

    // 1. Matching source publishes quad + source identity.
    let valid_spot = json!({
        "type": "spotlight",
        "oracle_id": "o-sol",
        "target_seat": 0,
        "quad": [[0.1, 0.2], [0.4, 0.2], [0.4, 0.6], [0.1, 0.6]],
        "source_peer_id": "p-cam",
        "source_video_seq": seq1,
        "source_rotated": false
    })
    .to_string();
    handle_text(&st.tabletop, &pool, &room_id, "p-host", &tx_player, &valid_spot).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let view = rooms.get(&room_id).unwrap().view_for(Some(0));
        assert_eq!(view.spotlight.len(), 1);
        assert!(view.spotlight[0].quad.is_some());
        assert_eq!(view.spotlight[0].source_peer_id.as_deref(), Some("p-cam"));
        assert_eq!(view.spotlight[0].source_video_seq, Some(seq1));
        assert_eq!(view.spotlight[0].source_rotated, Some(false));
    }

    // 2. Switching camera (media_state with has_video=true) bumps video_seq; old spotlight stays in history,
    //    while a stale scan carrying seq1 is rejected.
    handle_text(&st.tabletop, &pool, &room_id, "p-cam", &tx_cam, r#"{"type":"media_state","has_video":true,"has_audio":false}"#).await;
    let seq2 = {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let s = rooms.get(&room_id).unwrap().view_for(Some(0)).seats[0].video_seq;
        assert!(s > seq1);
        s
    };
    let stale_spot = json!({
        "type": "spotlight",
        "oracle_id": "o-bolt",
        "target_seat": 0,
        "quad": [[0.2, 0.2], [0.5, 0.2], [0.5, 0.6], [0.2, 0.6]],
        "source_peer_id": "p-cam",
        "source_video_seq": seq1,
        "source_rotated": false
    })
    .to_string();
    handle_text(&st.tabletop, &pool, &room_id, "p-host", &tx_player, &stale_spot).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let view = rooms.get(&room_id).unwrap().view_for(Some(0));
        assert_eq!(view.spotlight.len(), 1, "stale spotlight must not be published after camera switch");
        assert_eq!(view.spotlight[0].card.oracle_id, "o-sol");
    }

    // 3. Rotation toggle round-trip advances video_seq so pre-rotation seq2 is also rejected even back at rotated=false.
    handle_text(&st.tabletop, &pool, &room_id, "p-host", &tx_player, r#"{"type":"set_camera_rotated","rotated":true}"#).await;
    handle_text(&st.tabletop, &pool, &room_id, "p-host", &tx_player, r#"{"type":"set_camera_rotated","rotated":false}"#).await;
    let stale_rotated = json!({
        "type": "spotlight",
        "oracle_id": "o-bolt",
        "target_seat": 0,
        "quad": [[0.2, 0.2], [0.5, 0.2], [0.5, 0.6], [0.2, 0.6]],
        "source_peer_id": "p-cam",
        "source_video_seq": seq2,
        "source_rotated": false
    })
    .to_string();
    handle_text(&st.tabletop, &pool, &room_id, "p-host", &tx_player, &stale_rotated).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let view = rooms.get(&room_id).unwrap().view_for(Some(0));
        assert!(view.seats[0].video_seq > seq2);
        assert_eq!(view.spotlight.len(), 1);
    }

    // 4. Manual card-only spotlight without source metadata drops any quad but still records the card in history.
    let manual_spot = json!({
        "type": "spotlight",
        "oracle_id": "o-bolt",
        "target_seat": 0,
        "quad": [[0.1, 0.1], [0.2, 0.2], [0.3, 0.3], [0.4, 0.4]]
    })
    .to_string();
    handle_text(&st.tabletop, &pool, &room_id, "p-host", &tx_player, &manual_spot).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let view = rooms.get(&room_id).unwrap().view_for(Some(0));
        assert_eq!(view.spotlight.len(), 2);
        assert_eq!(view.spotlight[0].card.oracle_id, "o-bolt");
        assert!(view.spotlight[0].quad.is_none());
        assert!(view.spotlight[0].source_video_seq.is_none());
    }
}

#[tokio::test]
async fn seat_video_seq_advances_across_webcam_phone_and_load_deck_round_trips_but_not_mic_toggle() {
    let st = state_with(config(), crate::db::test_pool().await).await;
    let pool = st.pool.clone();
    let app = crate::routes::app(st.clone());
    seed_card(&pool, "o-cmd", "Atraxa, Praetors' Voice", "Legendary Creature", "normal").await;
    seed_card(&pool, "o-sol", "Sol Ring", "Artifact", "normal").await;

    let (status, created) = send(&app, Method::POST, "/api/tabletop", None, Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let room_id = created["id"].as_str().unwrap().to_string();
    let key = created["share_key"].as_str().unwrap().to_string();
    let seat_token = created["seat_token"].as_str().unwrap().to_string();

    let (tx_host, mut _rx_host) = mpsc::channel(16);
    {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get_mut(&room_id).unwrap();
        room.peers.push(PeerConn {
            peer_id: "p-host".into(),
            user_id: None,
            display_name: "Host".into(),
            role: PeerRole::Player { seat: Some(0) },
            has_video: false,
            has_audio: false,
            video_seq: 0,
            tx: tx_host.clone(),
            state_tx: None,
            queued_bytes: Default::default(),
        });
    }

    // 1. Turn webcam on -> capture seat video_seq -> toggling mic preserves seat video_seq and highlight match.
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-host",
        &tx_host,
        r#"{"type":"media_state","has_video":true,"has_audio":false,"video_changed":true}"#,
    )
    .await;
    let webcam_seq1 = {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        let seq = room.view_for(Some(0)).seats[0].video_seq;
        assert!(seq > 0);
        assert!(room.seats[0].matches_video_source(&room.peers, "p-host", seq, false));
        seq
    };

    // Audio-only toggle (explicit video_changed=false and omitted video_changed when flipping has_audio) keeps webcam_seq1.
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-host",
        &tx_host,
        r#"{"type":"media_state","has_video":true,"has_audio":true,"video_changed":false}"#,
    )
    .await;
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-host",
        &tx_host,
        r#"{"type":"media_state","has_video":true,"has_audio":false}"#,
    )
    .await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert_eq!(room.view_for(Some(0)).seats[0].video_seq, webcam_seq1);
        assert!(room.seats[0].matches_video_source(&room.peers, "p-host", webcam_seq1, false));
    }

    // 2. Webcam -> phone -> webcam round-trip: phone prioritizes over webcam, then pausing/leaving phone
    //    advances seat video_seq strictly past webcam_seq1 so old webcam highlights stay suppressed.
    let (tx_phone, mut _rx_phone) = mpsc::channel(16);
    {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get_mut(&room_id).unwrap();
        let p_seq = room.next_video_seq;
        room.next_video_seq += 1;
        room.peers.push(PeerConn {
            peer_id: "p-phone".into(),
            user_id: None,
            display_name: "Phone".into(),
            role: PeerRole::Camera { seat: 0 },
            has_video: true,
            has_audio: false,
            video_seq: p_seq,
            tx: tx_phone.clone(),
            state_tx: None,
            queued_bytes: Default::default(),
        });
        room.broadcast_state_now();
    }
    let phone_seq = {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let seat = &rooms.get(&room_id).unwrap().view_for(Some(0)).seats[0];
        assert_eq!(seat.video_peer_id.as_deref(), Some("p-phone"));
        assert!(seat.video_seq > webcam_seq1);
        seat.video_seq
    };
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-phone",
        &tx_phone,
        r#"{"type":"media_state","has_video":false,"has_audio":false,"video_changed":true}"#,
    )
    .await;
    let webcam_seq2 = {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        let seat = &room.view_for(Some(0)).seats[0];
        assert_eq!(seat.video_peer_id.as_deref(), Some("p-host"));
        assert!(seat.video_seq > phone_seq);
        assert!(!room.seats[0].matches_video_source(&room.peers, "p-host", webcam_seq1, false));
        seat.video_seq
    };

    // 3. load_deck with digital -> video round-trip advances seat video_seq strictly past webcam_seq2.
    let raw_deck = "1 Atraxa, Praetors' Voice\n10 Sol Ring\n";
    let (load_dig_status, _) = send(
        &app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/deck"),
        None,
        Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "raw_list": raw_deck, "mode": "digital" })),
    )
    .await;
    assert_eq!(load_dig_status, StatusCode::OK);
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let seat = &rooms.get(&room_id).unwrap().view_for(Some(0)).seats[0];
        assert_eq!(seat.mode, SeatMode::Digital);
        assert_eq!(seat.video_seq, 0);
    }

    let (load_vid_status, _) = send(
        &app,
        Method::POST,
        &format!("/api/tabletop/{room_id}/deck"),
        None,
        Some(json!({ "key": key, "seat": 0, "seat_token": seat_token, "raw_list": raw_deck, "mode": "video" })),
    )
    .await;
    assert_eq!(load_vid_status, StatusCode::OK);
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        let seat = &room.view_for(Some(0)).seats[0];
        assert_eq!(seat.mode, SeatMode::Video);
        assert!(seat.video_seq > webcam_seq2);
        assert!(!room.seats[0].matches_video_source(&room.peers, "p-host", webcam_seq2, false));
    }
}

#[tokio::test]
async fn multi_tab_seat_release_revokes_all_tabs_and_pass_turn_skips_unclaimed_seats() {
    let st = state_with(config(), crate::db::test_pool().await).await;
    let pool = st.pool.clone();
    seed_card(&pool, "o-sol", "Sol Ring", "Artifact", "normal").await;

    let room_id = "r-multi-tab".to_string();
    let mut room = Room::new(room_id.clone(), None, "Host".into(), "commander".into(), 40, 4, Some("Player 1".into()));
    room.seats[2].claimed = true;
    room.seats[2].name = "Player 3".into();

    let (tx1, mut rx1) = mpsc::channel(32);
    let (tx2, mut rx2) = mpsc::channel(32);
    let (tx3, mut _rx3) = mpsc::channel(32);
    let (tx_spec, mut _rx_spec) = mpsc::channel(32);

    room.peers.push(PeerConn {
        peer_id: "p-tab1".into(),
        user_id: None,
        display_name: "Tab1".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: true,
        has_audio: true,
        video_seq: 1,
        tx: tx1.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    room.peers.push(PeerConn {
        peer_id: "p-tab2".into(),
        user_id: None,
        display_name: "Tab2".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx2.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    room.peers.push(PeerConn {
        peer_id: "p-seat2".into(),
        user_id: None,
        display_name: "Seat3".into(),
        role: PeerRole::Player { seat: Some(2) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx3.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    room.peers.push(PeerConn {
        peer_id: "p-bob".into(),
        user_id: None,
        display_name: "Bob".into(),
        role: PeerRole::Player { seat: None },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx_spec.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    st.tabletop.rooms.lock().unwrap().insert(room_id.clone(), room);

    // 1. PassTurn skips unclaimed seats 1 and 3 and wraps the turn counter only on wrap-around.
    handle_text(&st.tabletop, &pool, &room_id, "p-tab1", &tx1, r#"{"type":"pass_turn"}"#).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert_eq!(room.active_seat, 2, "must skip unclaimed seat 1");
        assert_eq!(room.turn, 1);
    }
    handle_text(&st.tabletop, &pool, &room_id, "p-seat2", &tx3, r#"{"type":"pass_turn"}"#).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert_eq!(room.active_seat, 0, "must skip unclaimed seat 3 and wrap to seat 0");
        assert_eq!(room.turn, 2);
    }

    while rx1.try_recv().is_ok() {}
    while rx2.try_recv().is_ok() {}

    // 2. LeaveSeat from tab1 revokes BOTH tab1 and sibling tab2, advancing active_seat off the released seat.
    handle_text(&st.tabletop, &pool, &room_id, "p-tab1", &tx1, r#"{"type":"leave_seat"}"#).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert!(!room.seats[0].claimed);
        assert_eq!(room.active_seat, 2, "released active seat must advance to next claimed seat");
        assert_eq!(
            room.peers.iter().find(|p| p.peer_id == "p-tab1").unwrap().role,
            PeerRole::Player { seat: None }
        );
        let tab2 = room.peers.iter().find(|p| p.peer_id == "p-tab2").unwrap();
        assert_eq!(tab2.role, PeerRole::Player { seat: None });
        assert!(!tab2.has_video && !tab2.has_audio);
    }
    let saw_cred_clear = |rx: &mut mpsc::Receiver<String>| -> bool {
        let mut ok = false;
        while let Ok(msg) = rx.try_recv() {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&msg)
                && v["type"] == "credentials"
                && v["seat"].is_null()
            {
                ok = true;
            }
        }
        ok
    };
    assert!(saw_cred_clear(&mut rx1));
    assert!(saw_cred_clear(&mut rx2));

    // 3. Another player claims seat 0 with private cards; revoked tab2 receives redacted state and cannot draw.
    handle_text(&st.tabletop, &pool, &room_id, "p-bob", &tx_spec, r#"{"type":"claim_seat","seat":0,"name":"Bob"}"#).await;
    let loaded = load_deck_for_seat(
        &pool,
        None,
        &DeckSource { raw_list: Some("10 Sol Ring\n".into()), ..Default::default() },
        false,
    )
    .await
    .unwrap();
    {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get_mut(&room_id).unwrap();
        room.seats[0].load_deck(loaded, SeatMode::Digital, &mut room.id_mint);
        // Attach a second tab for Bob before broadcasting so both tabs start bound to Seat 0.
        let (tx_bob2, mut _rx_bob2) = mpsc::channel(16);
        room.peers.push(PeerConn {
            peer_id: "p-bob2".into(),
            user_id: None,
            display_name: "Bob2".into(),
            role: PeerRole::Player { seat: Some(0) },
            has_video: false,
            has_audio: false,
            video_seq: 0,
            tx: tx_bob2,
            state_tx: None,
            queued_bytes: Default::default(),
        });
        room.broadcast_state_now();
    }
    let mut tab2_saw_hand = false;
    while let Ok(msg) = rx2.try_recv() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&msg)
            && v["type"] == "state"
            && v["room"]["seats"][0].get("hand").is_some_and(|h| !h.is_null())
        {
            tab2_saw_hand = true;
        }
    }
    assert!(!tab2_saw_hand, "revoked sibling tab must never receive the new occupant's private hand");

    let before_hand = st.tabletop.rooms.lock().unwrap().get(&room_id).unwrap().seats[0].hand.len();
    handle_text(&st.tabletop, &pool, &room_id, "p-tab2", &tx2, r#"{"type":"draw","count":2}"#).await;
    assert_eq!(
        st.tabletop.rooms.lock().unwrap().get(&room_id).unwrap().seats[0].hand.len(),
        before_hand
    );

    // 4. Switching seats via ClaimSeat also demotes sibling tabs still attached to the previous seat.
    handle_text(&st.tabletop, &pool, &room_id, "p-bob", &tx_spec, r#"{"type":"claim_seat","seat":1,"name":"Bob"}"#).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert!(!room.seats[0].claimed);
        assert!(room.seats[1].claimed);
        assert_eq!(
            room.peers.iter().find(|p| p.peer_id == "p-bob").unwrap().role,
            PeerRole::Player { seat: Some(1) }
        );
        assert_eq!(
            room.peers.iter().find(|p| p.peer_id == "p-bob2").unwrap().role,
            PeerRole::Player { seat: None }
        );
    }

    // 5. Releasing the active seat untaps the successor and increments turn on wraparound;
    //    rejoining an empty table on Seat 3 (idx 2) immediately sets active_seat = 2.
    let tap_turn = {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get_mut(&room_id).unwrap();
        room.active_seat = 2;
        room.seats[1].battlefield.push(super::state::BattlefieldCard {
            id: 777,
            card: CardSnap::custom_token("Tapped Elk".into(), Some("3/3")),
            is_token: true,
            x: 0.5,
            y: 0.5,
            tapped: true,
            face_down: false,
            transformed: false,
            counters: 0,
            note: None,
        });
        room.turn
    };
    handle_text(&st.tabletop, &pool, &room_id, "p-seat2", &tx3, r#"{"type":"leave_seat"}"#).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert_eq!(room.active_seat, 1, "wraparound departure must pass turn to Seat 1");
        assert_eq!(room.turn, tap_turn + 1, "wraparound departure must increment turn counter");
        assert!(!room.seats[1].battlefield[0].tapped, "successor battlefield must untap on active departure");
    }

    // Last player leaves -> empty table, then joining Seat 2 assigns active_seat = 2.
    handle_text(&st.tabletop, &pool, &room_id, "p-bob", &tx_spec, r#"{"type":"leave_seat"}"#).await;
    handle_text(&st.tabletop, &pool, &room_id, "p-bob", &tx_spec, r#"{"type":"claim_seat","seat":2,"name":"Rejoin3"}"#).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert_eq!(room.active_seat, 2, "rejoining an empty table on Seat 3 must make Seat 3 active");
    }
}

#[tokio::test]
async fn marker_fields_and_slow_peer_outbox_bytes_are_strictly_bounded() {
    let st = state_with(config(), crate::db::test_pool().await).await;
    let pool = st.pool.clone();

    let room_id = "r-bounds".to_string();
    let mut room = Room::new(room_id.clone(), None, "Host".into(), "commander".into(), 40, 2, Some("Player 1".into()));

    let (tx_fast, mut _rx_fast) = mpsc::channel(16);
    room.peers.push(PeerConn {
        peer_id: "p-fast".into(),
        user_id: None,
        display_name: "Fast".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx_fast.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });

    // Stalled peer with watch-based state coalescing and an unread direct queue.
    let (tx_slow, mut rx_slow) = mpsc::channel(64);
    let (state_tx_slow, mut state_rx_slow) = watch::channel(None);
    room.peers.push(PeerConn {
        peer_id: "p-slow".into(),
        user_id: None,
        display_name: "Slow".into(),
        role: PeerRole::Player { seat: Some(1) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx_slow,
        state_tx: Some(state_tx_slow),
        queued_bytes: Default::default(),
    });
    st.tabletop.rooms.lock().unwrap().insert(room_id.clone(), room);

    // 1. Oversized marker fields are clamped before storing/broadcasting.
    let giant_id = "x".repeat(40_000);
    let giant_oracle = "y".repeat(40_000);
    let giant_label = "z".repeat(1_000);
    let put_msg = json!({
        "type": "marker_put",
        "id": giant_id,
        "x": 0.5,
        "y": 0.5,
        "label": giant_label,
        "count": 9_999_999_i64,
        "oracle_id": giant_oracle,
    })
    .to_string();
    handle_text(&st.tabletop, &pool, &room_id, "p-fast", &tx_fast, &put_msg).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let m = &rooms.get(&room_id).unwrap().seats[0].markers[0];
        assert!(m.id.chars().count() <= 48, "marker id must be bounded");
        assert!(m.label.chars().count() <= 48, "marker label must be bounded");
        assert!(m.oracle_id.as_deref().unwrap().chars().count() <= 64, "marker oracle_id must be bounded");
        assert_eq!(m.count, Some(9999));
    }

    // 2. Repeated state updates coalesce within the 50 ms room cadence and flush via timer,
    //    without growing p-slow's unread direct queue.
    for _ in 0..50 {
        handle_text(&st.tabletop, &pool, &room_id, "p-fast", &tx_fast, r#"{"type":"life_delta","target_seat":0,"delta":-1}"#).await;
    }
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert_eq!(room.broadcast_serializations, 1, "50 rapid mutations must coalesce behind the initial MarkerPut broadcast");
        assert!(room.broadcast_dirty);
        let slow = room.peers.iter().find(|p| p.peer_id == "p-slow").unwrap();
        assert_eq!(slow.queued_bytes.load(Ordering::Acquire), 0);
    }
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert_eq!(room.broadcast_serializations, 2, "deferred trailing flush should serialize once");
        assert!(!room.broadcast_dirty);
        let latest = state_rx_slow.borrow_and_update().clone().unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&latest).unwrap();
        assert_eq!(parsed["room"]["seats"][0]["life"], -10);
    }

    // 3. Per-room WS command budget caps 24-socket bursts to ROOM_CMD_BURST while leaving WebRTC signaling available.
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        let mut admitted_cmds = 0usize;
        for _ in 0..24 {
            for _ in 0..25 {
                if room.ws_budget.allow_command(true) {
                    admitted_cmds += 1;
                }
            }
        }
        assert!(
            admitted_cmds <= super::state::ROOM_CMD_BURST as usize + 1,
            "600 multi-socket command burst must be capped by shared room budget (got {admitted_cmds})"
        );
        assert!(room.ws_budget.allow_signaling(true, 100), "WebRTC signaling budget stays independent of command flood");
        // Someone without a seat uses up their signaling, counted by size; the players' is untouched.
        let large = (0..1000).filter(|_| room.ws_budget.allow_signaling(false, 64 * 1024)).count();
        assert!((250..260).contains(&large), "{large}");
        assert!(room.ws_budget.allow_signaling(true, 100));
    }

    // 4. Serialized byte-budget deficit defers broadcasts even past the 50 ms cadence until byte tokens refill.
    let ser_before_deficit = {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get_mut(&room_id).unwrap();
        room.broadcast_byte_tokens = -400_000.0;
        room.broadcast_budget_at = tokio::time::Instant::now();
        room.broadcast_serializations
    };
    handle_text(&st.tabletop, &pool, &room_id, "p-fast", &tx_fast, r#"{"type":"life_delta","target_seat":0,"delta":1}"#).await;
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert_eq!(room.broadcast_serializations, ser_before_deficit, "negative byte budget must delay flush past 50 ms cadence");
        assert!(room.broadcast_dirty);
    }
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let room = rooms.get(&room_id).unwrap();
        assert_eq!(room.broadcast_serializations, ser_before_deficit + 1, "deferred flush should emit once byte budget refills");
        assert!(!room.broadcast_dirty);
    }

    // 5. Direct message floods against a stalled peer are bounded by MAX_PEER_QUEUED_BYTES.
    let big_sdp = json!({
        "type": "rtc_sdp",
        "to": "p-slow",
        "description": { "sdp": "a".repeat(32_000) }
    })
    .to_string();
    for _ in 0..16 {
        handle_text(&st.tabletop, &pool, &room_id, "p-fast", &tx_fast, &big_sdp).await;
    }
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let slow = rooms.get(&room_id).unwrap().peers.iter().find(|p| p.peer_id == "p-slow").unwrap();
        assert!(slow.queued_bytes.load(Ordering::Acquire) <= MAX_PEER_QUEUED_BYTES);
    }
    while rx_slow.try_recv().is_ok() {}
}

#[tokio::test]
async fn commander_damage_tracks_partners_independently_and_rejects_unknown_keys() {
    let st = state_with(config(), crate::db::test_pool().await).await;
    let pool = st.pool.clone();
    let room_id = "r-partner-cmd".to_string();
    let mut room = Room::new(room_id.clone(), None, "Host".into(), "commander".into(), 40, 3, Some("Alice".into()));
    room.seats[1].claimed = true;
    room.seats[1].name = "Carol".into();
    room.seats[1].commander_names = vec!["Tymna the Weaver".into(), "Kraum, Ludevic's Opus".into()];
    room.seats[2].claimed = true;
    room.seats[2].name = "Dave".into();

    let (tx, _rx) = mpsc::channel(32);
    room.peers.push(PeerConn {
        peer_id: "p-alice".into(),
        user_id: None,
        display_name: "Alice".into(),
        role: PeerRole::Player { seat: Some(0) },
        has_video: false,
        has_audio: false,
        video_seq: 0,
        tx: tx.clone(),
        state_tx: None,
        queued_bytes: Default::default(),
    });
    st.tabletop.rooms.lock().unwrap().insert(room_id.clone(), room);

    // Separate partner commanders accumulate independently (11 + 11 != 22 lethal).
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":1,"commander":"Tymna the Weaver","delta":11}"#,
    )
    .await;
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":1,"commander":"Kraum, Ludevic's Opus","delta":11}"#,
    )
    .await;
    // Unknown commander name and ambiguous omitted commander on a 2-commander seat must be rejected.
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":1,"commander":"Fake Commander","delta":5}"#,
    )
    .await;
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":1,"delta":5}"#,
    )
    .await;
    // Deckless seat supports default key ("2") and Partner 2 ("2:#2").
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":2,"delta":3}"#,
    )
    .await;
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":2,"commander":" #2 ","delta":4}"#,
    )
    .await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let alice = &rooms.get(&room_id).unwrap().seats[0];
        assert_eq!(alice.commander_damage.get("1:Tymna the Weaver"), Some(&11));
        assert_eq!(alice.commander_damage.get("1:Kraum, Ludevic's Opus"), Some(&11));
        assert_eq!(alice.commander_damage.get("2"), Some(&3));
        assert_eq!(alice.commander_damage.get("2:#2"), Some(&4));
        assert!(!alice.commander_damage.contains_key("1:Fake Commander"));
        assert!(!alice.commander_damage.contains_key("1"));
        assert_eq!(alice.commander_damage.len(), 4);
        assert_eq!(alice.life, 40 - 11 - 11 - 3 - 4);
    }

    // Duplicate commanders (e.g. twin Brothers Yamazaki) disambiguate cleanly, and reducing historical damage to 0 removes it.
    {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        rooms.get_mut(&room_id).unwrap().seats[1].commander_names =
            vec!["Brothers Yamazaki".into(), "Brothers Yamazaki".into()];
    }
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":1,"commander":"Brothers Yamazaki #1","delta":5}"#,
    )
    .await;
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":1,"commander":"Tymna the Weaver","delta":-11}"#,
    )
    .await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let alice = &rooms.get(&room_id).unwrap().seats[0];
        assert_eq!(alice.commander_damage.get("1:Brothers Yamazaki #1"), Some(&5));
        assert!(!alice.commander_damage.contains_key("1:Tymna the Weaver"));
        assert_eq!(alice.life, 40 - 11 - 3 - 4 - 5);
    }

    // After deckless Seat 2 ("Dave") loads a single commander ("Kenrith"), explicit commander=""
    // still decrements & clears historical numeric key "2" independently without touching "2:Kenrith".
    {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        rooms.get_mut(&room_id).unwrap().seats[2].commander_names = vec!["Kenrith".into()];
    }
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":2,"commander":"","delta":-2}"#,
    )
    .await;
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":2,"commander":"Kenrith","delta":6}"#,
    )
    .await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let alice = &rooms.get(&room_id).unwrap().seats[0];
        assert_eq!(alice.commander_damage.get("2"), Some(&1));
        assert_eq!(alice.commander_damage.get("2:Kenrith"), Some(&6));
        assert_eq!(alice.life, 40 - 11 - 1 - 4 - 5 - 6);
    }
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":2,"commander":"","delta":-1}"#,
    )
    .await;
    // Once "2" is cleared to 0, creating a new legacy "" entry while "Kenrith" is loaded is rejected.
    handle_text(
        &st.tabletop,
        &pool,
        &room_id,
        "p-alice",
        &tx,
        r#"{"type":"commander_damage","target_seat":0,"from_seat":2,"commander":"","delta":2}"#,
    )
    .await;
    {
        let rooms = st.tabletop.rooms.lock().unwrap();
        let alice = &rooms.get(&room_id).unwrap().seats[0];
        assert!(!alice.commander_damage.contains_key("2"));
        assert_eq!(alice.commander_damage.get("2:Kenrith"), Some(&6));
        assert_eq!(alice.life, 40 - 11 - 4 - 5 - 6);
    }
}

async fn serve(st: &crate::routes::AppState) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = crate::routes::app(st.clone());
    (addr, tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }))
}

async fn send_ws_text(stream: &mut tokio::net::TcpStream, text: &str) {
    use tokio::io::AsyncWriteExt;
    let mut frame = vec![0x81];
    match text.len() {
        n if n < 126 => frame.push(0x80 | n as u8),
        n => {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(n as u16).to_be_bytes());
        }
    }
    // An all-zero mask leaves the payload as it is.
    frame.extend_from_slice(&[0; 4]);
    frame.extend_from_slice(text.as_bytes());
    stream.write_all(&frame).await.unwrap();
}

#[tokio::test]
async fn a_full_table_reconnecting_together_loses_no_signaling() {
    let st = crate::testutil::state().await;
    let (addr, server) = serve(&st).await;
    let app = crate::routes::app(st.clone());
    let (_, created) = send(&app, Method::POST, "/api/tabletop", None, Some(json!({}))).await;
    let path = format!(
        "/api/tabletop/{}/ws?role=player&key={}",
        created["id"].as_str().unwrap(),
        created["share_key"].as_str().unwrap()
    );

    let mut sockets = Vec::new();
    for _ in 0..8 {
        let (stream, buf, welcome) = connect_ws_with_buf(addr, &path).await;
        sockets.push((stream, buf, welcome["peer_id"].as_str().unwrap().to_string()));
    }
    let ids: Vec<String> = sockets.iter().map(|s| s.2.clone()).collect();
    let sdp = "v".repeat(6000);
    for (stream, _, me) in &mut sockets {
        for to in ids.iter().filter(|id| *id != me) {
            for kind in ["offer", "answer"] {
                let msg = json!({ "type": "rtc_sdp", "to": to, "description": { "type": kind, "sdp": sdp } });
                send_ws_text(stream, &msg.to_string()).await;
            }
            for n in 0..8 {
                let msg = json!({ "type": "rtc_ice", "to": to, "candidate": { "candidate": format!("candidate:{n}") } });
                send_ws_text(stream, &msg.to_string()).await;
            }
        }
    }

    for (stream, buf, me) in &mut sockets {
        let (mut sdps, mut ice) = (0, 0);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while (sdps, ice) != (14, 56) {
                let (_, payload) = read_ws_frame(stream, buf).await.unwrap();
                let msg: serde_json::Value = serde_json::from_slice(&payload).unwrap_or_default();
                sdps += usize::from(msg["type"] == "rtc_sdp");
                ice += usize::from(msg["type"] == "rtc_ice");
            }
        })
        .await;
        assert_eq!((sdps, ice), (14, 56), "signaling that reached {me}");
    }
    server.abort();
}

#[tokio::test]
async fn people_without_a_seat_cannot_use_up_the_players_commands() {
    let st = crate::testutil::state().await;
    let (addr, server) = serve(&st).await;
    let app = crate::routes::app(st.clone());
    let (_, created) = send(&app, Method::POST, "/api/tabletop", None, Some(json!({}))).await;
    let id = created["id"].as_str().unwrap();
    let path = format!("/api/tabletop/{id}/ws?role=player&key={}", created["share_key"].as_str().unwrap());
    let seat_path = format!("{path}&seat=0&seat_token={}", created["seat_token"].as_str().unwrap());
    let (mut player, _) = connect_ws_and_read_welcome(addr, &seat_path).await;

    let mut watchers = Vec::new();
    for _ in 0..4 {
        let (mut stream, _) = connect_ws_and_read_welcome(addr, &path).await;
        for _ in 0..40 {
            send_ws_text(&mut stream, r#"{"type":"roll_die","sides":6}"#).await;
        }
        watchers.push(stream);
    }
    // The flood has been read once its share of the rolls is in the log.
    let rolled = || {
        let rooms = st.tabletop.rooms.lock().unwrap();
        rooms[id].log.iter().filter(|l| l.text.contains("rolled")).count()
    };
    for _ in 0..100 {
        if rolled() >= 40 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    for _ in 0..10 {
        send_ws_text(&mut player, r#"{"type":"life_delta","target_seat":0,"delta":-1}"#).await;
    }
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(st.tabletop.rooms.lock().unwrap()[id].seats[0].life, 30);
    server.abort();
}

#[tokio::test]
async fn a_signed_in_player_without_a_seat_token_gets_only_their_own_seat_back() {
    let st = crate::testutil::state().await;
    let (_, host_tok) = user(&st.pool, "seat-host@example.com").await;
    let (_, other_tok) = user(&st.pool, "seat-other@example.com").await;
    let (addr, server) = serve(&st).await;
    let app = crate::routes::app(st.clone());
    let (_, created) = send(&app, Method::POST, "/api/tabletop", Some(&host_tok), Some(json!({ "seat_count": 2 }))).await;
    let id = created["id"].as_str().unwrap();
    // A guest holds the second seat.
    st.tabletop.rooms.lock().unwrap().get_mut(id).unwrap().claim_seat(Some(1), Some("Guest"), None).unwrap();
    let path = format!("/api/tabletop/{id}/ws?role=player&key={}", created["share_key"].as_str().unwrap());

    let (_host, back) = connect_ws_and_read_welcome(addr, &format!("{path}&token={host_tok}")).await;
    assert_eq!(back["seat"], 0);
    assert_eq!(back["seat_token"], created["seat_token"]);

    for who in ["".to_string(), format!("&token={other_tok}")] {
        for seat in 0..2 {
            let (_stream, welcome) = connect_ws_and_read_welcome(addr, &format!("{path}&seat={seat}{who}")).await;
            assert!(welcome["seat"].is_null() && welcome["seat_token"].is_null(), "{welcome}");
        }
    }
    server.abort();
}

#[test]
fn the_newest_connection_carries_a_seats_video_and_audio() {
    let mut room = Room::new("r-new".into(), None, "host".into(), "commander".into(), 40, 1, None);
    let mut connect = |peer_id: &str, role: PeerRole| {
        room.peers.push(PeerConn {
            peer_id: peer_id.into(),
            user_id: None,
            display_name: String::new(),
            role,
            has_video: true,
            has_audio: true,
            video_seq: 1,
            tx: mpsc::channel(1).0,
            state_tx: None,
            queued_bytes: Default::default(),
        });
        let seat = &room.view_for(None).seats[0];
        (seat.video_peer_id.clone().unwrap(), seat.audio_peer_id.clone())
    };
    connect("old-laptop", PeerRole::Player { seat: Some(0) });
    assert_eq!(connect("laptop", PeerRole::Player { seat: Some(0) }), ("laptop".into(), Some("laptop".into())));
    connect("old-phone", PeerRole::Camera { seat: 0 });
    assert_eq!(connect("phone", PeerRole::Camera { seat: 0 }), ("phone".into(), Some("laptop".into())));
}

#[tokio::test]
async fn empty_rooms_do_not_lock_out_their_host_and_expire_after_ten_minutes() {
    let st = crate::testutil::state().await;
    let (_, tok) = user(&st.pool, "rooms-host@example.com").await;
    let app = crate::routes::app(st.clone());
    let mut ids = Vec::new();
    for _ in 0..5 {
        let (status, created) = send(&app, Method::POST, "/api/tabletop", Some(&tok), Some(json!({}))).await;
        assert_eq!(status, StatusCode::OK, "{created}");
        ids.push(created["id"].as_str().unwrap().to_string());
    }
    // The fifth took the place of the one left longest.
    assert!(!st.tabletop.rooms.lock().unwrap().contains_key(&ids.remove(0)));
    assert_eq!(st.tabletop.rooms.lock().unwrap().len(), 4);

    let ago = |minutes: u64| tokio::time::Instant::now() - std::time::Duration::from_secs(minutes * 60);
    let occupy = |room: &mut Room| {
        room.peers.push(PeerConn {
            peer_id: "p1".into(),
            user_id: None,
            display_name: String::new(),
            role: PeerRole::Player { seat: Some(0) },
            has_video: false,
            has_audio: false,
            video_seq: 0,
            tx: mpsc::channel(1).0,
            state_tx: None,
            queued_bytes: Default::default(),
        });
    };
    {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        rooms.get_mut(&ids[0]).unwrap().last_active = ago(11);
        rooms.get_mut(&ids[1]).unwrap().last_active = ago(9);
        let quiet = rooms.get_mut(&ids[2]).unwrap();
        quiet.last_active = ago(11);
        occupy(quiet);
    }
    st.tabletop.sweep_expired();
    {
        let mut rooms = st.tabletop.rooms.lock().unwrap();
        assert!(!rooms.contains_key(&ids[0]), "empty for 11 minutes");
        assert!(rooms.contains_key(&ids[1]) && rooms.contains_key(&ids[2]));
    }
    let (status, _) = send(&app, Method::POST, "/api/tabletop", Some(&tok), Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK);
    st.tabletop.rooms.lock().unwrap().values_mut().for_each(occupy);
    let (status, _) = send(&app, Method::POST, "/api/tabletop", Some(&tok), Some(json!({}))).await;
    assert_eq!(status, StatusCode::CONFLICT, "four occupied rooms are still the limit");
}
