use super::{Question, QuestionToken};
use crate::testutil::{app, deck, power_user, send, user};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;

pub(super) async fn key(app: &Router, session: &str, scope: Option<&str>) -> String {
    let mut body = json!({"name": "Claude Code on the Mac"});
    if let Some(s) = scope {
        body["scope"] = json!(s);
    }
    let (status, made) = send(app, Method::POST, "/api/me/tokens", Some(session), Some(body)).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    made["token"].as_str().unwrap().to_string()
}

pub(super) fn rpc(method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
}

pub(super) async fn call(app: &Router, token: &str, tool: &str, args: Value) -> (bool, String) {
    let (status, r) = send(app, Method::POST, "/mcp", Some(token), Some(rpc("tools/call", json!({"name": tool, "arguments": args})))).await;
    assert_eq!(status, StatusCode::OK, "{r}");
    (r["result"]["isError"].as_bool().unwrap(), r["result"]["content"][0]["text"].as_str().unwrap().to_string())
}

#[tokio::test]
async fn only_an_mcp_key_or_a_question_token_gets_in() {
    let (app, pool) = app().await;
    let (id, session) = user(&pool, "bryan@example.com").await;
    let init = rpc("initialize", json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}));

    let (status, _) = send(&app, Method::POST, "/mcp", None, Some(init.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = send(&app, Method::POST, "/mcp", Some(&session), Some(init.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "a session isn't a credential for the tools");
    let sync = key(&app, &session, None).await;
    let (status, _) = send(&app, Method::POST, "/mcp", Some(&sync), Some(init.clone())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "a plan:sync key can't use the tools");
    let (status, _) = send(&app, Method::GET, "/api/plan/head", Some(&key(&app, &session, Some("mcp")).await), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "and an mcp key can't sync plans");

    let mcp = key(&app, &session, Some("mcp")).await;
    let (status, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(init.clone())).await;
    assert_eq!(status, StatusCode::OK, "{r}");
    assert_eq!(r["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(r["result"]["serverInfo"]["name"], "yama");
    assert!(r["result"]["capabilities"]["tools"].is_object());

    let (status, _) = send(&app, Method::POST, "/api/me/tokens", Some(&session), Some(json!({"name": "x", "scope": "admin"}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // A question token works while its answer lasts, and not after.
    let q = QuestionToken::mint(&id, Question::default());
    let (status, _) = send(&app, Method::POST, "/mcp", Some(&q.token), Some(init.clone())).await;
    assert_eq!(status, StatusCode::OK);
    let t = q.token.clone();
    drop(q);
    let (status, _) = send(&app, Method::POST, "/mcp", Some(&t), Some(init)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// Every account may start a short simulation a day (12 Nov 2026), so every account's assistant
/// is listed the tools that start one, before it has a run. Until then only power users were.
#[tokio::test]
async fn every_account_gets_the_tools_that_start_simulations() {
    let (app, pool) = app().await;
    let (_, session) = user(&pool, "friend@example.com").await;
    let mcp = key(&app, &session, Some("mcp")).await;
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("tools/list", json!({})))).await;
    let names: Vec<&str> = r["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    for n in ["start_lab_run", "add_lab_games", "rerun_lab_run", "get_overview", "list_lab_runs", "get_lab_run", "list_lab_games", "cancel_lab_run", "get_precon"] {
        assert!(names.contains(&n), "{n} missing from {names:?}");
    }
    // By their names and by the names they had before the renames: a call reaches the tool, which
    // answers about its arguments (none here), not that there is no such tool.
    for n in ["start_lab_run", "add_lab_games", "rerun_lab_run", "more_lab_games", "run_lab_again"] {
        let (status, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("tools/call", json!({"name": n, "arguments": {}})))).await;
        assert_eq!(status, StatusCode::OK, "{r}");
        assert!(r.get("error").is_none() && !r.to_string().contains("unknown tool"), "{n}: {r}");
        assert_eq!(r["result"]["isError"], true, "{n} with no arguments: {r}");
    }
}

#[tokio::test]
async fn the_protocol_basics() {
    let (app, pool) = app().await;
    let (id, session) = power_user(&pool, "bryan@example.com").await;
    // The store tools are listed for an account that has a store.
    sqlx::query("INSERT INTO plan_stores (id, owner_id, key, name, kind, origin, created_at, updated_at) VALUES ('s1', ?, 'pats', 'Pat''s Games', 'local', 'yama', 't', 't')").bind(&id).execute(&pool).await.unwrap();
    let mcp = key(&app, &session, Some("mcp")).await;

    let (status, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("tools/list", json!({})))).await;
    assert_eq!(status, StatusCode::OK);
    let names: Vec<&str> = r["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    for n in ["get_overview", "get_deck", "get_plan", "get_review_queue", "get_shopping_trip", "get_shopping_settings", "search_cards", "get_cards", "check_deck_list", "list_lab_runs", "get_lab_run", "list_lab_games", "get_precon", "start_lab_run", "add_lab_games", "rerun_lab_run", "cancel_lab_run", "set_condition"] {
        assert!(names.contains(&n), "{n} missing from {names:?}");
    }
    let start = r["result"]["tools"].as_array().unwrap().iter().find(|t| t["name"] == "start_lab_run").unwrap();
    assert!(start["inputSchema"]["properties"]["mode"]["enum"].as_array().unwrap().contains(&json!("tournament")));
    assert_eq!(start["inputSchema"]["properties"]["entrants"]["maxItems"], 256);
    for t in r["result"]["tools"].as_array().unwrap() {
        assert_eq!(t["inputSchema"]["type"], "object", "{}", t["name"]);
    }

    let note = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
    let (status, _) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(note)).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("ping", json!({})))).await;
    assert_eq!(r["result"], json!({}));
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("resources/list", json!({})))).await;
    assert!(r["result"]["resources"].as_array().is_some());
    assert!(r["result"]["resources"].as_array().unwrap().iter().any(|v| v["uri"] == "yama://shopping/workflow"));
    let (status, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("resources/read", json!({"uri":"yama://shopping/workflow"})))).await;
    assert_eq!(status, StatusCode::OK);
    let content = &r["result"]["contents"][0];
    assert_eq!(content["mimeType"], "text/markdown");
    assert_eq!(content["text"], include_str!("../../../docs/local-shopping-workflow.md"));
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("unknown/method", json!({})))).await;
    assert_eq!(r["error"]["code"], -32601);
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("tools/call", json!({"name": "rm_rf"})))).await;
    assert_eq!(r["error"]["code"], -32602);
    let (status, _) = send(&app, Method::GET, "/mcp", Some(&mcp), None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);

    // A page on another site can't call the tools, even with a key.
    let req = Request::builder()
        .method(Method::POST)
        .uri("/mcp")
        .header(header::AUTHORIZATION, format!("Bearer {mcp}"))
        .header(header::ORIGIN, "https://evil.example")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(rpc("ping", json!({})).to_string()))
        .unwrap();
    assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn tools_read_only_the_callers_own_data() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (_, b_session) = user(&pool, "someone@example.com").await;
    let (deck_id, _) = deck(&pool, &a, "Lorehold Spirit").await;
    let a_key = key(&app, &a_session, Some("mcp")).await;
    let b_key = key(&app, &b_session, Some("mcp")).await;

    let (err, text) = call(&app, &a_key, "overview", json!({})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Lorehold Spirit"), "{text}");
    let (err, text) = call(&app, &a_key, "deck", json!({"deck": "lorehold"})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Lorehold Spirit") && text.contains(&deck_id), "{text}");

    let (_, text) = call(&app, &b_key, "overview", json!({})).await;
    assert!(!text.contains("Lorehold"), "{text}");
    for wanted in [deck_id.as_str(), "Lorehold Spirit"] {
        let (err, text) = call(&app, &b_key, "deck", json!({"deck": wanted})).await;
        assert!(err);
        assert_eq!(text, "deck not found");
    }
    let (err, text) = call(&app, &b_key, "deck", json!({})).await;
    assert!(err);
    assert!(text.contains("deck is missing"), "{text}");
}

/// `browse_public_decks` is the Browse page's list: only decks that are listed publicly, and
/// nothing of anyone's account but a handle.
#[tokio::test]
async fn browse_public_decks_lists_what_the_browse_page_lists() {
    let (app, pool) = app().await;
    let (owner, owner_session) = user(&pool, "builder@example.com").await;
    let (_, reader_session) = user(&pool, "reader@example.com").await;
    send(&app, Method::PUT, "/api/me/sharing", Some(&owner_session), Some(json!({ "handle": "builder" }))).await;
    crate::sharing::list_publicly(&pool, &owner).await.unwrap();
    let (listed, _) = deck(&pool, &owner, "Listed deck").await;
    let (by_link, _) = deck(&pool, &owner, "Deck by link").await;
    deck(&pool, &owner, "Private deck").await;
    for (id, visibility) in [(&listed, "public"), (&by_link, "link")] {
        let (status, _) = send(&app, Method::PATCH, &format!("/api/decks/{id}"), Some(&owner_session), Some(json!({ "visibility": visibility }))).await;
        assert_eq!(status, StatusCode::OK);
    }
    let token: String = sqlx::query_scalar("SELECT share_token FROM decks WHERE id = ?").bind(&listed).fetch_one(&pool).await.unwrap();
    let reader = key(&app, &reader_session, Some("mcp")).await;

    let (err, text) = call(&app, &reader, "browse_public_decks", json!({})).await;
    assert!(!err, "{text}");
    assert!(text.contains("\"total\":1") && text.contains("Listed deck") && text.contains("\"by\":\"@builder\"") && text.contains(&format!("/d/{token}")), "{text}");
    assert!(text.contains("Test Commander") && text.contains("\"colors\":\"colorless\"") && text.contains("\"cards\":1"), "{text}");
    for private in ["Deck by link", "Private deck", owner.as_str(), listed.as_str(), "builder@example.com"] {
        assert!(!text.contains(private), "the list must not carry {private}: {text}");
    }
    // The filters are the page's.
    let (err, text) = call(&app, &reader, "browse_public_decks", json!({"search": "listed", "commander": "test"})).await;
    assert!(!err && text.contains("\"total\":1"), "{text}");
    let (err, text) = call(&app, &reader, "browse_public_decks", json!({"search": "nothing like it"})).await;
    assert!(!err && text.contains("\"total\":0") && text.contains("\"decks\":[]"), "{text}");
    let (err, text) = call(&app, &reader, "browse_public_decks", json!({"precon": "any"})).await;
    assert!(!err && text.contains("\"total\":0"), "{text}");
    // What makes no sense is refused in words.
    for (args, says) in [(json!({"bracket": 9}), "bracket"), (json!({"colors": "XYZ"}), "WUBRG"), (json!({"cursor": "not-a-cursor"}), "cursor")] {
        let (err, text) = call(&app, &reader, "browse_public_decks", args.clone()).await;
        assert!(err && text.contains(says), "{args}: {text}");
    }
    // Made private, it is gone on the next call.
    send(&app, Method::PATCH, &format!("/api/decks/{listed}"), Some(&owner_session), Some(json!({ "visibility": "private" }))).await;
    let (_, text) = call(&app, &reader, "browse_public_decks", json!({})).await;
    assert!(text.contains("\"total\":0") && !text.contains("Listed deck"), "{text}");
}

#[tokio::test]
async fn game_history_reads_only_the_callers_games() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (_, b_session) = user(&pool, "someone@example.com").await;
    sqlx::query("INSERT INTO games(id,mode,created_by,status,started_at,turns,winner_seat) VALUES ('g-1','in_person',?,'finished','2026-11-01',9,0)")
        .bind(&a).execute(&pool).await.unwrap();
    let (friend, _) = user(&pool, "friend@example.com").await;
    sqlx::query("INSERT INTO game_seats(game_id,seat,guest_name,commander_name,user_id) VALUES ('g-1',0,'Kelly','Atraxa, Praetors'' Voice',NULL),('g-1',1,NULL,'Krenko, Mob Boss',?)")
        .bind(&friend).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO game_events(game_id,seq,actor_seat,kind,payload,created_at) VALUES ('g-1',1,0,'life','{\"seat\":1,\"delta\":-7}','2026-11-01T20:00:00Z')")
        .execute(&pool).await.unwrap();
    let a_key = key(&app, &a_session, Some("mcp")).await;
    let b_key = key(&app, &b_session, Some("mcp")).await;

    let (err, text) = call(&app, &a_key, "games", json!({"search": "krenko"})).await;
    assert!(!err, "{text}");
    let page: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(page["games"][0]["id"], "g-1", "{text}");
    assert_eq!(page["games"][0]["seats"].as_array().unwrap().len(), 2);
    assert!(!text.contains(&friend) && !text.contains(&a), "no account ids: {text}");
    let (err, text) = call(&app, &a_key, "games", json!({"filter": "sideways"})).await;
    assert!(err, "{text}");

    let (err, text) = call(&app, &a_key, "game", json!({"id": "g-1"})).await;
    assert!(!err, "{text}");
    let game: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(game["event_count"], 1);
    assert!(!text.contains(&friend), "no account ids: {text}");
    assert!(game.get("events").is_none(), "events only when asked");
    let (_, text) = call(&app, &a_key, "game", json!({"id": "g-1", "events": true})).await;
    let game: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(game["events"][0]["kind"], "life");

    let (_, text) = call(&app, &b_key, "games", json!({})).await;
    assert!(!text.contains("g-1"), "{text}");
    let (err, text) = call(&app, &b_key, "game", json!({"id": "g-1"})).await;
    assert!(err);
    assert_eq!(text, "game not found");
}

#[tokio::test]
async fn collection_summary_counts_only_the_callers_containers() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (b, b_session) = user(&pool, "someone@example.com").await;
    for (id, owner, name) in [("c-a", &a, "Trade binder"), ("c-b", &b, "Secret box")] {
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES (?,?,'binder',?,'t')")
            .bind(id).bind(owner).bind(name).execute(&pool).await.unwrap();
    }
    let a_key = key(&app, &a_session, Some("mcp")).await;
    let b_key = key(&app, &b_session, Some("mcp")).await;
    let (err, text) = call(&app, &a_key, "collection_summary", json!({})).await;
    assert!(!err, "{text}");
    let out: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(out["totals"]["copies"], 0);
    assert_eq!(out["containers"][0]["name"], "Trade binder");
    assert!(out["containers"][0].get("art").is_none());
    assert!(!text.contains("Secret box"), "{text}");
    let (_, text) = call(&app, &b_key, "collection_summary", json!({})).await;
    assert!(text.contains("Secret box") && !text.contains("Trade binder"), "{text}");
}

#[tokio::test]
async fn playgroups_show_only_groups_the_caller_is_in() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (_, b_session) = user(&pool, "someone@example.com").await;
    sqlx::query("INSERT INTO playgroups(id,name,owner_id,join_code,created_at) VALUES ('pg-1','Friday night',?,'SECRET','t')")
        .bind(&a).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO playgroup_members(id,playgroup_id,user_id,guest_name,created_at) VALUES ('m-1','pg-1',?,NULL,'t'),('m-2','pg-1',NULL,'Kelly','t')")
        .bind(&a).execute(&pool).await.unwrap();
    let a_key = key(&app, &a_session, Some("mcp")).await;
    let b_key = key(&app, &b_session, Some("mcp")).await;

    let (err, text) = call(&app, &a_key, "playgroups", json!({})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Friday night") && text.contains("Kelly"), "{text}");
    assert!(!text.contains("SECRET") && !text.contains(&a) && !text.contains("m-1"), "no join code, account or member ids: {text}");
    sqlx::query("INSERT INTO games(id,mode,playgroup_id,created_by,status,started_at,ended_at,turns,winner_seat) VALUES ('g-pg','in_person','pg-1',?,'finished','2026-11-01T19:00:00Z','2026-11-01T20:00:00Z',8,0)")
        .bind(&a).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO game_seats(game_id,seat,user_id,member_id,guest_name,commander_name) VALUES ('g-pg',0,?,'m-1',NULL,'Atraxa'),('g-pg',1,NULL,'m-2','Kelly','Krenko')")
        .bind(&a).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &a_key, "playgroups", json!({"id": "pg-1"})).await;
    assert!(!err, "{text}");
    assert!(text.contains("\"games\":1") && text.contains("Kelly"), "{text}");
    assert!(!text.contains(&a) && !text.contains("m-2"), "no account or member ids in stats: {text}");

    let (_, text) = call(&app, &b_key, "playgroups", json!({})).await;
    assert!(!text.contains("Friday night"), "{text}");
    let (err, text) = call(&app, &b_key, "playgroups", json!({"id": "pg-1"})).await;
    assert!(err);
    assert_eq!(text, "playgroup not found");
}

// ── staged changes (slice 2) ────────────────────────────────────────────────

pub(super) async fn seed_cards(pool: &sqlx::SqlitePool) {
    for (id, name, type_line, ci) in [
        ("o-cmd", "Test Commander", "Legendary Creature — Elf", "G"),
        ("o-sol", "Sol Ring", "Artifact", ""),
        ("o-sig", "Arcane Signet", "Artifact", ""),
        ("o-forest", "Forest", "Basic Land — Forest", "G"),
    ] {
        sqlx::query(
            "INSERT INTO cards (oracle_id, name, type_line, color_identity, legalities, default_printing, updated_at)
             VALUES (?, ?, ?, ?, '{\"commander\":\"legal\"}', ?, 'now')",
        )
        .bind(id)
        .bind(name)
        .bind(type_line)
        .bind(ci)
        .bind(format!("p-{id}"))
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES (?, ?)").bind(name).bind(id).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at)
             VALUES (?, ?, ?, 'tst', 'Test Set', '1', 'en', 'now')",
        )
        .bind(format!("p-{id}"))
        .bind(id)
        .bind(name)
        .execute(pool)
        .await
        .unwrap();
    }
}

async fn my_deck(pool: &sqlx::SqlitePool, owner: &str) -> String {
    use crate::decks::{Board, DeckCard};
    let card = |id: &str, name: &str, board| DeckCard { oracle_id: id.into(), name: name.into(), qty: 1, board };
    let cards = vec![card("o-cmd", "Test Commander", Board::Commander), card("o-sol", "Sol Ring", Board::Main), card("o-forest", "Forest", Board::Main)];
    crate::decks::create_deck_with_cards(pool, owner, "Elf Ball", None, cards).await.unwrap()
}

async fn current_cards(pool: &sqlx::SqlitePool, deck: &str) -> (Vec<String>, Option<String>) {
    let (v, note): (String, Option<String>) = sqlx::query_as("SELECT v.id, v.note FROM decks d JOIN deck_versions v ON v.id = d.current_version_id WHERE d.id = ?")
        .bind(deck)
        .fetch_one(pool)
        .await
        .unwrap();
    let mut names: Vec<String> = crate::decks::load_version_cards(pool, &v).await.unwrap().into_iter().map(|c| c.name).collect();
    names.sort();
    (names, note)
}

pub(super) fn change_id(text: &str) -> String {
    text.lines().find_map(|l| l.strip_prefix("Change id: ")).expect("a change id").trim().to_string()
}

#[tokio::test]
async fn ask_claude_stages_but_cannot_apply() {
    let (app, pool) = app().await;
    let (id, _) = user(&pool, "bryan@example.com").await;
    let q = QuestionToken::mint(&id, Question { conversation_id: "conv-1".into(), message_id: "msg-1".into() });
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&q.token), Some(rpc("tools/list", json!({})))).await;
    let names: Vec<&str> = r["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"edit_deck") && names.contains(&"list_changes"), "{names:?}");
    assert!(!names.contains(&"apply_change") && !names.contains(&"discard_change"), "{names:?}");
    let edit = r["result"]["tools"].as_array().unwrap().iter().find(|t| t["name"] == "edit_deck").unwrap();
    assert_eq!(edit["annotations"]["readOnlyHint"], false);
    assert_eq!(edit["annotations"]["destructiveHint"], false);
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&q.token), Some(rpc("tools/call", json!({"name": "apply_change", "arguments": {"id": "x"}})))).await;
    assert_eq!(r["error"]["code"], -32602);
}

#[tokio::test]
async fn a_deck_edit_waits_for_review_then_applies_once() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (_, b_session) = user(&pool, "someone@example.com").await;
    let deck_id = my_deck(&pool, &a).await;
    let before = current_cards(&pool, &deck_id).await.0;

    // Through Ask Claude: staged under the answer, nothing changes.
    let q = QuestionToken::mint(&a, Question { conversation_id: "conv-1".into(), message_id: "msg-1".into() });
    let (err, text) = call(&app, &q.token, "edit_deck", json!({"deck": "elf", "add": ["arcane signet"], "remove": ["Sol Ring"], "note": "Cheaper ramp test"})).await;
    assert!(!err, "{text}");
    assert!(text.contains("nothing has changed") && text.contains("Elf Ball: +Arcane Signet, \u{2212}Sol Ring"), "{text}");
    assert!(text.contains("never say it's done"), "{text}");
    let first = change_id(&text);
    assert_eq!(current_cards(&pool, &deck_id).await.0, before, "staging changes nothing");

    let (status, list) = send(&app, Method::GET, "/api/assistant/changes?conversation=conv-1", Some(&a_session), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list[0]["id"], first.as_str());
    assert_eq!(list[0]["message_id"], "msg-1");
    assert_eq!(list[0]["via"], "question");
    assert_eq!(list[0]["status"], "pending");
    assert_eq!(list[0]["preview"]["kind"], "deck_edit");
    assert_eq!(list[0]["preview"]["target"], "Elf Ball");
    assert_eq!(list[0]["preview"]["add"][0]["name"], "Arcane Signet");
    assert_eq!(list[0]["preview"]["add"][0]["qty"], 1);
    assert_eq!(list[0]["preview"]["add"][0]["type_line"], "Artifact");
    assert_eq!(list[0]["preview"]["remove"][0]["name"], "Sol Ring");
    assert_eq!(list[0]["preview"]["explanation"], "Cheaper ramp test");
    assert!(list[0].get("payload").is_none(), "execution payload stays private");

    // Someone else can neither see nor apply it.
    let (_, theirs) = send(&app, Method::GET, "/api/assistant/changes", Some(&b_session), None).await;
    assert_eq!(theirs, json!([]));
    let (status, _) = send(&app, Method::POST, &format!("/api/assistant/changes/{first}/apply"), Some(&b_session), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Mistakes are refused before anything is staged.
    let (err, text) = call(&app, &q.token, "edit_deck", json!({"deck": "Elf Ball", "add": ["Ring"]})).await;
    assert!(err && text.contains("doesn't know") && text.contains("Sol Ring"), "{text}");
    let (err, text) = call(&app, &q.token, "edit_deck", json!({"deck": "Elf Ball", "remove": ["Test Commander"]})).await;
    assert!(err && text.contains("is the commander"), "{text}");
    let (err, text) = call(&app, &q.token, "edit_deck", json!({"deck": "Elf Ball", "remove": ["Arcane Signet"]})).await;
    assert!(err && text.contains("isn't in Elf Ball"), "{text}");
    let (err, text) = call(&app, &q.token, "edit_deck", json!({"deck": "Elf Ball", "add": ["Sol Ring"]})).await;
    assert!(err && text.contains("would break the deck") && text.contains("singleton"), "{text}");

    // The owner applies it: a new version with Claude's note. A second apply is refused.
    let (status, applied) = send(&app, Method::POST, &format!("/api/assistant/changes/{first}/apply"), Some(&a_session), None).await;
    assert_eq!(status, StatusCode::OK, "{applied}");
    assert_eq!(applied["status"], "applied", "{applied}");
    assert_eq!(applied["result"]["link"], format!("/decks/{deck_id}"));
    let (cards, note) = current_cards(&pool, &deck_id).await;
    assert_eq!(cards, ["Arcane Signet", "Forest", "Test Commander"]);
    assert_eq!(note.as_deref(), Some("Suggested change: Cheaper ramp test"));
    let (status, _) = send(&app, Method::POST, &format!("/api/assistant/changes/{first}/apply"), Some(&a_session), None).await;
    assert_eq!(status, StatusCode::CONFLICT);

    // A change made against an older list fails with the reason and stays pending.
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let (_, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Elf Ball", "add": ["Sol Ring"]})).await;
    assert!(text.contains("apply_change"), "an outside client hears it may apply after a yes: {text}");
    let stale = change_id(&text);
    let (status, _) = send(&app, Method::PUT, &format!("/api/decks/{deck_id}"), Some(&a_session), Some(json!({"cards": [{"oracle_id": "o-cmd", "name": "Test Commander", "qty": 1, "board": "commander"}]}))).await;
    assert_eq!(status, StatusCode::OK);
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": stale})).await;
    assert!(err && text.contains("changed after this was suggested"), "{text}");
    let (_, waiting) = call(&app, &mcp, "changes", json!({})).await;
    assert!(waiting.contains(&stale) && waiting.contains("failed"), "{waiting}");
    let (err, text) = call(&app, &mcp, "discard_change", json!({"id": stale})).await;
    assert!(!err, "{text}");
    let (_, waiting) = call(&app, &mcp, "changes", json!({})).await;
    assert_eq!(waiting.split_once('\n').map(|(_, body)| body), Some("No changes are waiting for their review."));
    let (status, all) = send(&app, Method::GET, "/api/assistant/changes?status=all", Some(&a_session), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(all.as_array().unwrap().len(), 2);
}

/// An oversized list may shrink, but going under 100 still has to be asked for.
#[tokio::test]
async fn an_oversized_list_does_not_slip_under_100() {
    use crate::decks::{Board, DeckCard};
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let card = |id: &str, name: &str, qty, board| DeckCard { oracle_id: id.into(), name: name.into(), qty, board };
    let cards = vec![card("o-cmd", "Test Commander", 1, Board::Commander), card("o-forest", "Forest", 101, Board::Main)];
    crate::decks::create_deck_with_cards(&pool, &a, "Too Many", None, cards).await.unwrap();
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let (err, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Too Many", "remove": ["Forest"]})).await;
    assert!(!err, "102 to 101: {text}");
    let (err, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Too Many", "remove": ["Forest", "Forest", "Forest"]})).await;
    assert!(err && text.contains("99 cards") && text.contains("open_slots true"), "{text}");
}

/// The box has 99 cards and what goes in isn't settled: the list can say so when asked, never by
/// accident, and never over 100 or with another problem.
#[tokio::test]
async fn a_deck_edit_can_leave_a_slot_open() {
    use crate::decks::{Board, DeckCard};
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let card = |id: &str, name: &str, qty, board| DeckCard { oracle_id: id.into(), name: name.into(), qty, board };
    let cards = vec![card("o-cmd", "Test Commander", 1, Board::Commander), card("o-sol", "Sol Ring", 1, Board::Main), card("o-forest", "Forest", 98, Board::Main)];
    let deck_id = crate::decks::create_deck_with_cards(&pool, &a, "Full Elves", None, cards).await.unwrap();
    let mcp = key(&app, &a_session, Some("mcp")).await;

    let (err, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Full Elves", "remove": ["Sol Ring"]})).await;
    assert!(err && text.contains("99 cards") && text.contains("open_slots true"), "{text}");
    // Too many cards, or a second Sol Ring, is refused with or without it, and isn't sent that way.
    for args in [
        json!({"deck": "Full Elves", "add": ["Forest"], "open_slots": true}),
        json!({"deck": "Full Elves", "add": ["Forest"]}),
        json!({"deck": "Full Elves", "add": ["Sol Ring"], "remove": ["Forest", "Forest"], "open_slots": true}),
    ] {
        let (err, text) = call(&app, &mcp, "edit_deck", args).await;
        assert!(err && text.contains("would break the deck") && !text.contains("open_slots"), "{text}");
    }

    let (err, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Full Elves", "remove": ["Sol Ring"], "open_slots": true})).await;
    assert!(!err && text.contains("99 cards"), "the change says the list is short: {text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{text}");
    assert_eq!(current_cards(&pool, &deck_id).await.0, ["Forest", "Test Commander"]);

    // One open slot isn't room for two cards. Filling it is an ordinary edit.
    for open in [false, true] {
        let (err, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Full Elves", "add": ["Arcane Signet", "Forest"], "open_slots": open})).await;
        assert!(err && text.contains("101 cards"), "{text}");
    }
    let (err, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Full Elves", "add": ["Arcane Signet"]})).await;
    assert!(!err, "{text}");
}

#[tokio::test]
async fn plan_and_collection_changes_apply_through_their_own_ops() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    sqlx::query(
        "INSERT INTO plan_decks (id, owner_id, key, name, source, commander, created_at, updated_at) VALUES ('pd1', ?, 'elf-ball', 'Elf Ball', 'import', '[\"Test Commander\"]', 'now', 'now')",
    )
    .bind(&a)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO plan_swaps (id, owner_id, plan_deck_id, ext_key, stage, role, src, in_name, out_name, created_at, updated_at)
         VALUES ('s1', ?, 'pd1', 'plan|Elf Ball|Arcane Signet|Sol Ring', 'proposed', 'swap', 'buy', 'Arcane Signet', 'Sol Ring', 'now', 'now')",
    )
    .bind(&a)
    .execute(&pool)
    .await
    .unwrap();
    let mcp = key(&app, &a_session, Some("mcp")).await;

    let (err, text) = call(&app, &mcp, "propose_swap", json!({"plan": "Elf Ball", "card_in": "Forest", "card_out": "Sol Ring", "why": "More lands"})).await;
    assert!(!err, "{text}");
    let idea = change_id(&text);
    let (err, text) = call(&app, &mcp, "answer_review", json!({"plan": "elf-ball", "card_in": "arcane signet", "decision": "want", "note": "Yes"})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Review, Elf Ball: Want for Arcane Signet for Sol Ring"), "{text}");
    let review = change_id(&text);
    let (err, text) = call(&app, &mcp, "mark_bought", json!({"plan": "elf-ball", "card_in": "Arcane Signet", "on": "2026-10-20", "price_paid": 1.5, "store": "Pat's"})).await;
    assert!(!err, "{text}");
    let bought = change_id(&text);
    let (err, text) = call(&app, &mcp, "answer_review", json!({"plan": "elf-ball", "card_in": "Forest", "decision": "want"})).await;
    assert!(err && text.contains("no swap putting in Forest"), "{text}");
    let inputs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM plan_inputs").fetch_one(&pool).await.unwrap();
    assert_eq!(inputs, 0, "nothing reaches the planner before it's applied");

    for id in [&idea, &review, &bought] {
        let (err, text) = call(&app, &mcp, "apply_change", json!({"id": id})).await;
        assert!(!err, "{text}");
    }
    // The answer also settles the deck's first version (`versions::settle`), which records its own ops.
    let ops: Vec<(String, String, String)> =
        sqlx::query_as("SELECT kind, op_id, status FROM plan_inputs WHERE op_id NOT LIKE '!settle-%' ORDER BY seq").fetch_all(&pool).await.unwrap();
    assert_eq!(ops.len(), 3);
    assert!(ops.iter().all(|(_, op, status)| op.starts_with("claude-") && status == "applied"), "{ops:?}");
    let decision: String = sqlx::query_scalar("SELECT decision FROM plan_reviews WHERE swap_key = 'plan|Elf Ball|Arcane Signet|Sol Ring'").fetch_one(&pool).await.unwrap();
    assert_eq!(decision, "want");
    let mark: String = sqlx::query_scalar("SELECT payload FROM plan_marks WHERE kind = 'bought'").fetch_one(&pool).await.unwrap();
    assert!(mark.contains("2026-10-20") && mark.contains("Pat's"), "{mark}");

    // Collection: add three to a binder, then move two to a deck box.
    for (kind, name) in [("binder", "Trade Binder"), ("deck", "Elf Ball Box")] {
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES (?, ?, ?, ?, 'now')").bind(name).bind(&a).bind(kind).bind(name).execute(&pool).await.unwrap();
    }
    let (err, text) = call(&app, &mcp, "add_to_collection", json!({"card": "Sol Ring", "qty": 3, "container": "trade binder"})).await;
    assert!(!err, "{text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{text}");
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "qty": 5, "from": "Trade Binder", "to": "Elf Ball Box"})).await;
    assert!(err && text.contains("holds 3"), "{text}");
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "qty": 2, "from": "Trade Binder", "to": "Elf Ball Box"})).await;
    assert!(!err, "{text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{text}");
    let held: Vec<(Option<String>, i64)> =
        sqlx::query_as("SELECT container_id, qty FROM collection_items WHERE owner_id = ? ORDER BY container_id").bind(&a).fetch_all(&pool).await.unwrap();
    assert_eq!(held, [(Some("Elf Ball Box".to_string()), 2), (Some("Trade Binder".to_string()), 1)]);

    // Condition: grade everything in the binder, leaving the deck box near mint.
    let (err, text) = call(&app, &mcp, "set_condition", json!({"container": "Trade Binder", "condition": "XX"})).await;
    assert!(err && text.contains("NM, LP"), "{text}");
    let (err, text) = call(&app, &mcp, "set_condition", json!({"container": "Trade Binder", "condition": "lp"})).await;
    assert!(!err && text.contains("Mark 1 cards in Trade Binder lightly played"), "{text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{text}");
    let graded: Vec<(Option<String>, String)> =
        sqlx::query_as("SELECT container_id, condition FROM collection_items WHERE owner_id = ? ORDER BY container_id").bind(&a).fetch_all(&pool).await.unwrap();
    assert_eq!(graded, [(Some("Elf Ball Box".to_string()), "NM".to_string()), (Some("Trade Binder".to_string()), "LP".to_string())]);
    let (err, text) = call(&app, &mcp, "set_condition", json!({"container": "Trade Binder", "card": "Sol Ring", "condition": "LP"})).await;
    assert!(err && text.contains("already lightly played"), "{text}");
}

#[tokio::test]
async fn tournament_pasted_lists_are_frozen_without_creating_decks_or_starting_games() {
    let (app, pool) = app().await;
    let (owner, session) = power_user(&pool, "commander-test@example.com").await;
    let token = key(&app, &session, Some("mcp")).await;
    let a = "Commander\n1 Commander A\nDeck\n99 Island\n";
    let b = "Commander\n1 Commander B\nDeck\n99 Island\n";
    let (error, text) = call(&app, &token, "start_lab_run", json!({"mode":"tournament","games":100,"entrant_lists":[{"label":"A","list":a},{"label":"B","list":b}]})).await;
    assert!(!error, "{text}");
    let payload: String = sqlx::query_scalar("SELECT payload FROM assistant_changes WHERE owner_id=? AND kind='start_lab_run'").bind(&owner).fetch_one(&pool).await.unwrap();
    let p: Value = serde_json::from_str(&payload).unwrap();
    assert_eq!(p["entrants"][0]["text"], a.trim());
    assert_eq!(p["entrants"][1]["text"], b.trim());
    assert!(p.get("field").is_none());
    let runs: i64 = sqlx::query_scalar("SELECT count(*) FROM lab_experiments").fetch_one(&pool).await.unwrap();
    let decks: i64 = sqlx::query_scalar("SELECT count(*) FROM decks WHERE owner_id=?").bind(&owner).fetch_one(&pool).await.unwrap();
    assert_eq!((runs, decks), (0, 0));
    for bad in [json!([{"label":"A"}]),json!([{"label":"","list":a}]),json!([{"label":"A","list":""}])] {
        assert!(call(&app, &token, "start_lab_run", json!({"mode":"tournament","entrant_lists":bad})).await.0);
    }
}

#[tokio::test]
async fn shopping_rules_and_store_preferences_are_staged_then_applied() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    for (id, key, name, sort) in [("st1", "black-castle", "Black Castle Gamez", 1), ("st2", "pats", "Pat's Games", 2)] {
        sqlx::query(
            "INSERT INTO plan_stores (id, owner_id, key, name, kind, sort, origin, created_at, updated_at) VALUES (?, ?, ?, ?, 'local', ?, 'import', 'now', 'now')",
        )
        .bind(id)
        .bind(&a)
        .bind(key)
        .bind(name)
        .bind(sort)
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO plan_settings (owner_id, effective_from, rules, note, origin, created_at) VALUES (?, '2026-10-28', ?, 'Imported', 'import', 'now')")
        .bind(&a)
        .bind(json!({"currency": "USD", "ceiling_other_usd": 2.0, "max_over_market_pct": 100, "proxy_cost_usd": 0.3}).to_string())
        .execute(&pool)
        .await
        .unwrap();
    let mcp = key(&app, &a_session, Some("mcp")).await;

    let (err, text) = call(&app, &mcp, "shopping_settings", json!({})).await;
    assert!(!err, "{text}");
    assert!(text.contains("the set from 2026-10-28 (from their plan import)"), "{text}");
    assert!(text.contains("Sealed precons: no limit set."), "{text}");
    assert!(text.contains("- Black Castle Gamez (key black-castle): fine to go, not placed in their order"), "{text}");

    // Bryan's rule, with the sealed cap; parts left out would keep the rule in force.
    let (err, text) = call(
        &app,
        &mcp,
        "set_shopping_rules",
        json!({"max_usd": 2, "always_ok_usd": 0.5, "tiers": [{"market_under": 1, "max_multiple": 2}, {"market_under": null, "max_multiple": 1.5}], "sealed_max_usd": 51}),
    )
    .await;
    assert!(!err, "{text}");
    assert!(text.contains("at most 1.5× market when market is $1.00 or more") && text.contains("at most $51.00 a deck"), "{text}");
    let rules = change_id(&text);
    let (err, text) = call(&app, &mcp, "set_shopping_rules", json!({"always_ok_usd": 5})).await;
    assert!(err && text.contains("can't be above the most a card may cost"), "{text}");

    let (err, text) = call(&app, &mcp, "set_store_preference", json!({"store": "black castle gamez", "preference": "favorite", "hassle": 1, "premium_usd": 0.25})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Black Castle Gamez: their favourite, to support"), "{text}");
    let pref = change_id(&text);
    let (err, text) = call(&app, &mcp, "set_store_preference", json!({"store": "Nowhere"})).await;
    assert!(err && text.contains("Their stores: Black Castle Gamez (black-castle), Pat's Games (pats)"), "{text}");
    let (err, _) = call(&app, &mcp, "set_store_preference", json!({"store": "pats", "hassle": 0})).await;
    assert!(err);

    let sets: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM plan_settings WHERE owner_id = ?").bind(&a).fetch_one(&pool).await.unwrap();
    let prefs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM plan_store_prefs").fetch_one(&pool).await.unwrap();
    assert_eq!((sets, prefs), (1, 0), "nothing changes before it's applied");

    for id in [&rules, &pref] {
        let (err, text) = call(&app, &mcp, "apply_change", json!({"id": id})).await;
        assert!(!err, "{text}");
    }
    let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let (origin, rules): (String, String) = sqlx::query_as("SELECT origin, rules FROM plan_settings WHERE owner_id = ? AND effective_from = ?")
        .bind(&a)
        .bind(&today)
        .fetch_one(&pool)
        .await
        .unwrap();
    let rules: Value = serde_json::from_str(&rules).unwrap();
    assert_eq!(origin, "yama");
    assert_eq!(rules["proxy_cost_usd"], 0.3, "a copy of the set in force");
    assert_eq!(rules["sealed_max_usd"], 51.0);
    assert_eq!(rules["local_buy"]["tiers"][1], json!({"market_under": null, "max_multiple": 1.5}));
    let row: (String, Option<i64>, Option<f64>) = sqlx::query_as("SELECT preference, hassle, premium_usd FROM plan_store_prefs WHERE owner_id = ? AND store_key = 'black-castle'")
        .bind(&a)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(row, ("favorite".into(), Some(1), Some(0.25)));

    // Another store to first place: the others move down, no two share a place.
    let (err, text) = call(&app, &mcp, "set_store_preference", json!({"store": "pats", "hassle": 1})).await;
    assert!(!err, "{text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{text}");
    let places: Vec<(String, Option<i64>)> = sqlx::query_as("SELECT store_key, hassle FROM plan_store_prefs WHERE owner_id = ? ORDER BY store_key")
        .bind(&a)
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(places, [("black-castle".to_string(), Some(2)), ("pats".to_string(), Some(1))]);

    // A staged change applies only what it names, over edits made since it was staged.
    let (err, text) = call(&app, &mcp, "set_store_preference", json!({"store": "pats", "premium_usd": 0.1})).await;
    assert!(!err, "{text}");
    let staged = change_id(&text);
    let (status, _) = send(&app, Method::PUT, "/api/plan/stores/pats/preference", Some(&a_session), Some(json!({"preference": "maybe", "note": "Far", "hassle": 1}))).await;
    assert_eq!(status, StatusCode::OK);
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": staged})).await;
    assert!(!err, "{text}");
    let pats: (String, Option<String>, Option<f64>) = sqlx::query_as("SELECT preference, note, premium_usd FROM plan_store_prefs WHERE owner_id = ? AND store_key = 'pats'")
        .bind(&a)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(pats, ("maybe".into(), Some("Far".into()), Some(0.1)));
    // An order naming one store renumbers the rest after it.
    let (status, _) = send(&app, Method::PUT, "/api/plan/store-order", Some(&a_session), Some(json!({"keys": ["black-castle"]}))).await;
    assert_eq!(status, StatusCode::OK);
    let places: Vec<(String, Option<i64>)> = sqlx::query_as("SELECT store_key, hassle FROM plan_store_prefs WHERE owner_id = ? ORDER BY store_key")
        .bind(&a)
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(places, [("black-castle".to_string(), Some(1)), ("pats".to_string(), Some(2))]);
    let (err, text) = call(&app, &mcp, "shopping_trip", json!({"stores": ["black-castle", "nowhere"]})).await;
    assert!(err && text.contains("No store with key \"nowhere\". Their store keys: black-castle, pats."), "{text}");

    let (_, text) = call(&app, &mcp, "shopping_settings", json!({})).await;
    assert!(text.contains(&format!("the set from {today} (made in Yama)")), "{text}");
    assert!(text.contains("- Black Castle Gamez (key black-castle): their favourite, to support, up to $0.25 more a card here\n"), "{text}");

}

#[tokio::test]
async fn store_stock_reads_snapshots_and_check_stores_only_stages() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    for (id, key, name, homepage, sort) in [("st1", "pats", "Pat's Games", Some("https://patsgames.com"), 1), ("st2", "card-gurus", "Card Gurus", None, 2)] {
        sqlx::query("INSERT INTO plan_stores (id, owner_id, key, name, kind, homepage, sort, origin, created_at, updated_at) VALUES (?, ?, ?, ?, 'local', ?, ?, 'import', 'now', 'now')")
            .bind(id)
            .bind(&a)
            .bind(key)
            .bind(name)
            .bind(homepage)
            .bind(sort)
            .execute(&pool)
            .await
            .unwrap();
    }
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let (err, text) = call(&app, &mcp, "store_stock", json!({"store": "pats", "cards": ["Sol Ring"]})).await;
    assert!(!err, "{text}");
    assert!(text.contains("No stock snapshot of Pat's Games yet") && text.contains("- Sol Ring: no answer"), "{text}");

    let file = json!({
        "format": "yama-store-snapshot/1", "store": "pats", "fetched_at": "2026-11-01T16:24:00Z", "cards": ["Sol Ring", "Mana Vault"],
        "listings": [{"card": "Sol Ring", "title": "Sol Ring [C21 - 263]", "condition": "Near Mint", "finish": "nonfoil", "price": 1.0, "available": true, "qty": 2, "url": "https://patsgames.com/products/sol-ring", "variant": "123456"}],
    });
    let (s, v) = send(&app, Method::POST, "/api/plan/stock/import", Some(&a_session), Some(file)).await;
    assert!(s.is_success(), "{v}");
    let (err, text) = call(&app, &mcp, "store_stock", json!({"store": "Pat's Games", "cards": ["Sol Ring", "Mana Vault"]})).await;
    assert!(!err, "{text}");
    assert!(text.contains("- Sol Ring: $1.00, Sol Ring [C21 - 263] (Near Mint, non-foil, 2 in stock)"), "{text}");
    assert!(text.contains("- Mana Vault: Not found in stock"), "{text}");
    assert!(text.contains("Listing: https://patsgames.com/products/sol-ring"), "{text}");
    assert!(text.contains("Cart variant: 123456"), "{text}");
    // A listing that didn't say whether it's available is said to be unknown, with its price.
    let quiet = json!({
        "format": "yama-store-snapshot/1", "store": "pats", "fetched_at": "2026-11-01T17:00:00Z", "cards": ["Sol Ring"],
        "listings": [{"card": "Sol Ring", "title": "Sol Ring [C21 - 263]", "price": 0.9}],
    });
    assert!(send(&app, Method::POST, "/api/plan/stock/import", Some(&a_session), Some(quiet)).await.0.is_success());
    let (_, text) = call(&app, &mcp, "store_stock", json!({"store": "pats", "cards": ["Sol Ring"]})).await;
    assert!(text.contains("- Sol Ring: $0.90, Sol Ring [C21 - 263]; the listing didn't say whether it's in stock, so ask the store"), "{text}");

    // A store Yama can't read is refused at once; a readable one is only staged.
    // With no stores named, one they'll go to must be readable: Pat's is, unless they won't go.
    sqlx::query("INSERT INTO plan_store_prefs (owner_id, store_key, preference, updated_at) VALUES (?, 'pats', 'never', 'now')").bind(&a).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "check_stores", json!({"cards": ["Sol Ring"]})).await;
    assert!(err && text.contains("can't read any of their stores"), "{text}");
    sqlx::query("DELETE FROM plan_store_prefs WHERE owner_id = ?").bind(&a).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "check_stores", json!({"stores": ["card gurus"], "cards": ["Sol Ring"]})).await;
    assert!(err && text.contains("can't read Card Gurus's stock") && text.contains("Nothing was staged"), "{text}");
    // With no cards named and none on the trip, a card search reads nothing: refused.
    let (err, text) = call(&app, &mcp, "check_stores", json!({"stores": ["pats"]})).await;
    assert!(err && text.contains("Nothing to read"), "{text}");
    // Up to 300 cards, as the tool says.
    let many: Vec<String> = (0..250).map(|i| format!("Card {i}")).collect();
    let (err, text) = call(&app, &mcp, "check_stores", json!({"stores": ["pats"], "cards": many})).await;
    assert!(!err, "{text}");
    sqlx::query("DELETE FROM assistant_changes WHERE owner_id = ? AND kind = 'check_stores'").bind(&a).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "check_stores", json!({"stores": ["pats"], "cards": ["Sol Ring"]})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Staged for their review") && text.contains("Check stock: Pat's Games"), "{text}");
    let running: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM store_snapshots WHERE owner_id = ? AND source != 'import'").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(running, 0, "nothing is fetched until they apply it");
    let payload: String = sqlx::query_scalar("SELECT payload FROM assistant_changes WHERE owner_id = ? AND kind = 'check_stores'").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&payload).unwrap(), json!({"stores": ["pats"], "cards": ["Sol Ring"], "yestcg": false, "refresh_catalog":false}));
}

#[tokio::test]
async fn catalog_refresh_keeps_empty_card_scope_instead_of_expanding_the_trip() {
    let (app,pool)=app().await;
    let (owner,session)=user(&pool,"reader@example.com").await;
    sqlx::query("INSERT INTO plan_stores(id,owner_id,key,name,kind,homepage,sort,origin,created_at,updated_at) VALUES('catalog-store',?,'pats','Local Store','local','https://patsgames.com',1,'import','now','now')")
        .bind(&owner).execute(&pool).await.unwrap();
    sqlx::query("WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<301) INSERT INTO shopping_wants(id,owner_id,kind,name,qty,priority,source,added_at) SELECT 'want-'||x,?,'card','Card '||x,1,'need','page','now' FROM n")
        .bind(&owner).execute(&pool).await.unwrap();
    let mcp=key(&app,&session,Some("mcp")).await;
    let (err,text)=call(&app,&mcp,"check_stores",json!({"stores":["pats"],"refresh_catalog":true})).await;
    assert!(!err,"{text}");
    let payload:String=sqlx::query_scalar("SELECT payload FROM assistant_changes WHERE owner_id=? AND kind='check_stores'").bind(&owner).fetch_one(&pool).await.unwrap();
    let payload:Value=serde_json::from_str(&payload).unwrap();
    assert_eq!(payload["cards"],json!([]));
    assert_eq!(payload["refresh_catalog"],true);
}

#[tokio::test]
async fn add_wish_is_staged_then_on_the_shopping_list() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    sqlx::query("INSERT INTO cards (oracle_id, name, type_line, updated_at) VALUES ('o-sol', 'Sol Ring', 'Artifact', 'now')").execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Sol Ring', 'o-sol')").execute(&pool).await.unwrap();
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let (err, text) = call(&app, &mcp, "add_wish", json!({"name": "sol ring", "deck": "Kraum & Tymna (cEDH)", "why": "One of the four local buys"})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Add Sol Ring to their shopping list") && text.contains("not a Yama deck; kept as a label"), "{text}");
    // Two decks with one name: refused, so the wish can't land on the wrong one.
    deck(&pool, &a, "Twins").await;
    deck(&pool, &a, "Twins").await;
    let (err, text) = call(&app, &mcp, "add_wish", json!({"name": "Sol Ring", "deck": "twins"})).await;
    assert!(err && text.contains("2 decks are called") && text.contains("Nothing was staged"), "{text}");
    let (err, text) = call(&app, &mcp, "add_wish", json!({"name": "Not A Card"})).await;
    assert!(err && text.contains("doesn't know a card"), "{text}");
    let (_, text) = call(&app, &mcp, "shopping_list", json!({})).await;
    assert!(text.contains("To buy (these decide the stores): 0"), "staged, not applied: {text}");

    let id: String = sqlx::query_scalar("SELECT id FROM assistant_changes WHERE owner_id = ? AND kind = 'add_wish'").bind(&a).fetch_one(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": id})).await;
    assert!(!err, "{text}");
    let (_, text) = call(&app, &mcp, "shopping_list", json!({})).await;
    assert!(text.contains("- Sol Ring (added to their list, for Kraum & Tymna (cEDH)): not on the trip: no store check recorded"), "{text}");
    let source: String = sqlx::query_scalar("SELECT source FROM shopping_wants WHERE owner_id = ?").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(source, "assistant");
    // Applying it again (a crash between the want and the change's status) adds nothing.
    let w = crate::plan::wants::NewWant { name: "Sol Ring".into(), ..Default::default() };
    crate::plan::wants::add(&pool, &a, &w, "assistant", Some(&id)).await.unwrap();
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM shopping_wants WHERE owner_id = ?").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(n, 1);
}

#[tokio::test]
async fn deleting_a_deck_or_a_configuration_waits_for_review() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, session) = user(&pool, "bryan@example.com").await;
    let main = my_deck(&pool, &a).await;
    let mut configs = Vec::new();
    for (label, op) in [("Stock", "cfg-1"), ("Budget", "cfg-2")] {
        let (s, made) = send(&app, Method::POST, &format!("/api/decks/{main}/configurations"), Some(&session), Some(json!({"configuration": label, "op_id": op}))).await;
        assert_eq!(s, StatusCode::OK, "{made}");
        configs.push(made["id"].as_str().unwrap().to_string());
    }
    let archived = |id: String| {
        let pool = pool.clone();
        async move { sqlx::query_scalar::<_, bool>("SELECT archived FROM decks WHERE id = ?").bind(id).fetch_one(&pool).await.unwrap() }
    };
    let mcp = key(&app, &session, Some("mcp")).await;
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("tools/list", json!({})))).await;
    assert!(r["result"]["tools"].as_array().unwrap().iter().any(|t| t["name"] == "delete_deck"), "{r}");

    // One configuration: staged, then applied; the main deck and the other configuration stay.
    let (err, text) = call(&app, &mcp, "delete_deck", json!({"deck": configs[1]})).await;
    assert!(!err && text.contains("Delete the Budget configuration of Elf Ball"), "{text}");
    assert!(!archived(configs[1].clone()).await, "staging deletes nothing");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err && text.contains("Deleted"), "{text}");
    assert!(archived(configs[1].clone()).await && !archived(main.clone()).await && !archived(configs[0].clone()).await);

    // The main deck with its configurations, pinned to the ones named when it was staged.
    let (err, text) = call(&app, &mcp, "delete_deck", json!({"deck": "Elf Ball", "configurations": true})).await;
    assert!(!err && text.contains("Delete Elf Ball and its 1 configuration") && text.contains("Stock"), "{text}");
    let pinned = change_id(&text);
    let (s, _) = send(&app, Method::POST, &format!("/api/decks/{main}/configurations"), Some(&session), Some(json!({"configuration": "Late", "op_id": "cfg-3"}))).await;
    assert_eq!(s, StatusCode::OK);
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": pinned})).await;
    assert!(err && text.contains("configurations changed"), "{text}");
    assert!(!archived(main.clone()).await);
    call(&app, &mcp, "discard_change", json!({"id": pinned})).await;

    // Without configurations: the main deck goes and its configurations become decks of their own.
    let (_, text) = call(&app, &mcp, "delete_deck", json!({"deck": main})).await;
    assert!(text.contains("stay as decks of their own"), "{text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err && text.contains("its 2 configurations are now decks of their own"), "{text}");
    assert!(archived(main.clone()).await && !archived(configs[0].clone()).await);
    let parent: Option<String> = sqlx::query_scalar("SELECT parent_id FROM decks WHERE id = ?").bind(&configs[0]).fetch_one(&pool).await.unwrap();
    assert_eq!(parent, None);

    // A deck that's gone can't be deleted again, and someone else's is never found.
    let (err, _) = call(&app, &mcp, "delete_deck", json!({"deck": main})).await;
    assert!(err);
    let (_, other) = user(&pool, "sam@example.com").await;
    let theirs = key(&app, &other, Some("mcp")).await;
    let (err, _) = call(&app, &theirs, "delete_deck", json!({"deck": configs[0]})).await;
    assert!(err, "another account's deck isn't found");
}

/// The deck page's New configuration, staged (2026-12-03: an assistant couldn't save a deck's
/// Bracket 2, 3 and 4 builds as configurations). It copies the version that was reviewed, or a
/// list of its own, and shows under its deck in get_overview.
#[tokio::test]
async fn a_new_configuration_waits_for_review_then_shows_under_its_deck() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, session) = user(&pool, "bryan@example.com").await;
    let main = my_deck(&pool, &a).await;
    sqlx::query("UPDATE decks SET visibility = 'link', folder = 'Elves' WHERE id = ?").bind(&main).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO deck_prints (deck_id, oracle_id, set_code, collector_number, finish, proxy) VALUES (?, 'o-sol', 'tst', '1', 'foil', 0)")
        .bind(&main)
        .execute(&pool)
        .await
        .unwrap();
    let mcp = key(&app, &session, Some("mcp")).await;
    let row = |name: &'static str| {
        let pool = pool.clone();
        async move {
            sqlx::query_as::<_, (String, Option<String>, Option<String>, String, Option<String>, Option<i64>)>(
                "SELECT id, parent_id, configuration, visibility, folder, bracket FROM decks WHERE name = ? AND archived = 0",
            )
            .bind(name)
            .fetch_optional(&pool)
            .await
            .unwrap()
        }
    };

    // A copy of the deck's list: staged, nothing made until applied.
    let (err, text) = call(&app, &mcp, "new_configuration", json!({"deck": "Elf Ball", "configuration": " Bracket 3 ", "bracket": 3, "reason": "The B3 build", "op_id": "cfg-b3-0001"})).await;
    assert!(!err && text.contains("New configuration of Elf Ball: Bracket 3") && text.contains("Elf Ball (Bracket 3)") && text.contains("copy of Elf Ball's list"), "{text}");
    assert!(text.contains("declared Bracket 3") && text.contains("link only"), "{text}");
    assert!(row("Elf Ball (Bracket 3)").await.is_none(), "staging makes nothing");
    // A retry with the op id stages nothing new.
    let (_, again) = call(&app, &mcp, "new_configuration", json!({"deck": "Elf Ball", "configuration": " Bracket 3 ", "bracket": 3, "reason": "The B3 build", "op_id": "cfg-b3-0001"})).await;
    assert!(again.contains("Already staged") && change_id(&again) == change_id(&text), "{again}");
    // The deck changes before it is applied: the reviewed version is what gets copied.
    let (_, edit) = call(&app, &mcp, "edit_deck", json!({"deck": main, "add": ["Arcane Signet"]})).await;
    call(&app, &mcp, "apply_change", json!({"id": change_id(&edit)})).await;
    let (err, applied) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err && applied.contains("Made Elf Ball (Bracket 3)"), "{applied}");
    let (b3, parent, label, visibility, folder, bracket) = row("Elf Ball (Bracket 3)").await.expect("made");
    assert_eq!((parent.as_deref(), label.as_deref(), visibility.as_str(), folder.as_deref(), bracket), (Some(main.as_str()), Some("Bracket 3"), "link", Some("Elves"), Some(3)));
    assert_eq!(current_cards(&pool, &b3).await, (vec!["Forest".into(), "Sol Ring".into(), "Test Commander".into()], Some("Suggested change: The B3 build".into())));
    let finish: String = sqlx::query_scalar("SELECT finish FROM deck_prints WHERE deck_id = ? AND oracle_id = 'o-sol'").bind(&b3).fetch_one(&pool).await.unwrap();
    assert_eq!(finish, "foil", "the deck's chosen printings come with it");

    // The same label again is refused, whatever its case; save_deck changes that one's list.
    let (err, text) = call(&app, &mcp, "new_configuration", json!({"deck": main, "configuration": "bracket 3"})).await;
    assert!(err && text.contains("already has a configuration called bracket 3") && text.contains("save_deck"), "{text}");

    // A list of its own, started from a configuration: it still belongs to the main deck.
    let list = "Commander\n1 Test Commander\nDeck\n1 Sol Ring\n1 Arcane Signet\n97 Forest";
    let (err, text) = call(&app, &mcp, "new_configuration", json!({"deck": b3, "configuration": "Bracket 4", "list": list})).await;
    assert!(!err && text.contains("Elf Ball (Bracket 4)") && text.contains("Commander checks: no problems found."), "{text}");
    let (err, applied) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{applied}");
    let (b4, parent, ..) = row("Elf Ball (Bracket 4)").await.expect("made");
    assert_eq!(parent.as_deref(), Some(main.as_str()));
    let cards = crate::decks::load_version_cards(&pool, &sqlx::query_scalar::<_, String>("SELECT current_version_id FROM decks WHERE id = ?").bind(&b4).fetch_one(&pool).await.unwrap())
        .await
        .unwrap();
    assert_eq!(cards.iter().map(|c| c.qty).sum::<i64>(), 100);
    // A list that isn't a legal deck is refused before anything is staged.
    let (err, text) = call(&app, &mcp, "new_configuration", json!({"deck": main, "configuration": "Broken", "list": "Commander\n1 Test Commander\nDeck\n1 Sol Ring"})).await;
    assert!(err && text.contains("not validated") && text.contains("Nothing was staged"), "{text}");
    let (err, text) = call(&app, &mcp, "new_configuration", json!({"deck": main, "configuration": "  "})).await;
    assert!(err && text.contains("Name the configuration"), "{text}");

    // Two staged with one label: the second can't apply once the first is made.
    let (_, first) = call(&app, &mcp, "new_configuration", json!({"deck": main, "configuration": "Bracket 2"})).await;
    let (_, second) = call(&app, &mcp, "new_configuration", json!({"deck": main, "configuration": "Bracket 2", "reason": "again"})).await;
    let (err, _) = call(&app, &mcp, "apply_change", json!({"id": change_id(&first)})).await;
    assert!(!err);
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&second)})).await;
    assert!(err && text.contains("was made since"), "{text}");
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM decks WHERE parent_id = ? AND archived = 0").bind(&main).fetch_one(&pool).await.unwrap();
    assert_eq!(n, 3);

    // The main deck's own label counts too.
    sqlx::query("UPDATE decks SET configuration = 'Main build' WHERE id = ?").bind(&main).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "new_configuration", json!({"deck": main, "configuration": "main build"})).await;
    assert!(err && text.contains("already has a configuration called main build"), "{text}");

    // Never more visible than what was reviewed: staged from a private deck that is public by
    // the time it's applied, it stays private.
    sqlx::query("UPDATE decks SET visibility = 'private' WHERE id = ?").bind(&main).execute(&pool).await.unwrap();
    let (_, text) = call(&app, &mcp, "new_configuration", json!({"deck": main, "configuration": "Quiet"})).await;
    assert!(text.contains("as Elf Ball is now (private)"), "{text}");
    sqlx::query("UPDATE decks SET visibility = 'public' WHERE id = ?").bind(&main).execute(&pool).await.unwrap();
    let (err, applied) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{applied}");
    assert_eq!(row("Elf Ball (Quiet)").await.expect("made").3, "private");

    // A configuration carrying a takedown of its own (moved under another deck since) isn't
    // copied: refused when staged, and when applied if it was taken down in between, through the
    // deck page too. One its whole family shares is copied, with the family's mark, and private.
    let (_, staged_first) = call(&app, &mcp, "new_configuration", json!({"deck": b4, "configuration": "From B4"})).await;
    sqlx::query("UPDATE decks SET taken_down_at = '2026-12-01T00:00:00Z' WHERE id = ?").bind(&b4).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "new_configuration", json!({"deck": b4, "configuration": "From B4", "reason": "again"})).await;
    assert!(err && text.contains("taken down by Yama's moderators"), "{text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&staged_first)})).await;
    assert!(err && text.contains("taken down by Yama's moderators"), "{text}");
    call(&app, &mcp, "discard_change", json!({"id": change_id(&staged_first)})).await;
    let (s, _) = send(&app, Method::POST, &format!("/api/decks/{b4}/configurations"), Some(&session), Some(json!({"configuration": "Web copy", "op_id": "cfg-web-down"}))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    sqlx::query("UPDATE decks SET taken_down_at = '2026-12-01T00:00:00Z' WHERE id = ? OR parent_id = ?").bind(&main).bind(&main).execute(&pool).await.unwrap();
    let (_, text) = call(&app, &mcp, "new_configuration", json!({"deck": b4, "configuration": "From B4"})).await;
    let (err, applied) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{applied}");
    let (down, visibility): (Option<String>, String) =
        sqlx::query_as("SELECT taken_down_at, visibility FROM decks WHERE name = 'Elf Ball (From B4)'").fetch_one(&pool).await.unwrap();
    assert_eq!((down.as_deref(), visibility.as_str()), (Some("2026-12-01T00:00:00Z"), "private"), "the copy carries the family's takedown, and starts private");

    // get_overview lists them under their deck.
    let (_, overview) = call(&app, &mcp, "get_overview", json!({})).await;
    assert!(overview.contains("5 configurations: Bracket 2, Bracket 3, Bracket 4, From B4, Quiet"), "{overview}");

    // Someone else's deck is never found.
    let (_, other) = user(&pool, "sam@example.com").await;
    let theirs = key(&app, &other, Some("mcp")).await;
    let (err, _) = call(&app, &theirs, "new_configuration", json!({"deck": main, "configuration": "Mine"})).await;
    assert!(err, "another account's deck isn't found");
}

// ── safety (2026-11-11) ─────────────────────────────────────────────────────

/// A new deck an assistant stages starts as the account's setting for new decks. What is staged
/// says who can see it. Applying never makes the deck more visible than the person reviewed, nor
/// more visible than their setting is by then. Replacing a deck's list never touches who can see it.
#[tokio::test]
async fn save_deck_says_who_can_see_a_new_deck_and_never_makes_it_more_visible() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let existing = my_deck(&pool, &a).await;
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let list = "Commander\n1 Test Commander\nDeck\n1 Sol Ring\n98 Forest";
    let staged = |id: String| {
        let (pool, a) = (pool.clone(), a.clone());
        async move {
            let c = super::changes::list(&pool, &a, true, None).await.unwrap().into_iter().find(|c| c.id == id).unwrap();
            (c.summary, c.detail.unwrap())
        }
    };
    let made = |name: &'static str| {
        let (pool, a) = (pool.clone(), a.clone());
        async move { sqlx::query_scalar::<_, String>("SELECT visibility FROM decks WHERE owner_id = ? AND name = ? AND archived = 0").bind(a).bind(name).fetch_one(&pool).await.unwrap() }
    };
    let set = |sql: &'static str| {
        let (pool, a) = (pool.clone(), a.clone());
        async move {
            sqlx::query(sql).bind(a).execute(&pool).await.unwrap();
        }
    };
    let stage = |name: &'static str| {
        let (app, mcp) = (app.clone(), mcp.clone());
        async move {
            let (err, text) = call(&app, &mcp, "save_deck", json!({"name": name, "list": list})).await;
            assert!(!err, "{text}");
            change_id(&text)
        }
    };
    let apply = |id: String| {
        let (app, mcp) = (app.clone(), mcp.clone());
        async move {
            let (err, text) = call(&app, &mcp, "apply_change", json!({"id": id})).await;
            assert!(!err, "{text}");
            text
        }
    };

    // The account's setting is private: the staged deck says so, in its summary too.
    let quiet = stage("Quiet Elves").await;
    let (summary, detail) = staged(quiet.clone()).await;
    assert!(summary.ends_with("; it starts private"), "{summary}");
    assert!(detail.contains("Who can see it: Private. Only you can see it. That is your setting for new decks now"), "{detail}");

    // Public, for an account whose public decks are listed but which has no handle yet: by its
    // link until there is a profile, and it says so.
    set("UPDATE users SET new_deck_visibility = 'public', public_listed_at = '2026-11-12T00:00:00Z' WHERE id = ?").await;
    let linked = stage("Linked Elves").await;
    let (summary, detail) = staged(linked.clone()).await;
    assert!(summary.ends_with("; it starts public"), "{summary}");
    assert!(detail.contains("Who can see it: Public. Anyone with its link can see it; once you pick a handle it is on your profile, and can be listed in Browse and found by search engines."), "{detail}");
    // With a handle: it says where the deck will show.
    set("UPDATE users SET handle = 'elves' WHERE id = ?").await;
    let loud = stage("Loud Elves").await;
    assert!(staged(loud.clone()).await.1.contains("Who can see it: Public. Anyone can see it: it is on your profile, and can be listed in Browse and found by search engines."));
    // An account from before public by default that hasn't answered: the profile only.
    set("UPDATE users SET public_listed_at = NULL WHERE id = ?").await;
    let old = stage("Old Elves").await;
    assert!(staged(old.clone()).await.1.contains("Who can see it: Public. Anyone with its link can see it, and it is listed on your profile."));

    // The person tightens their setting to link only before applying. A deck staged public
    // follows the setting, not the old proposal; a deck staged private stays private.
    set("UPDATE users SET new_deck_visibility = 'link' WHERE id = ?").await;
    assert!(apply(loud).await.contains("Loud Elves saved as link only"));
    assert_eq!(made("Loud Elves").await, "link");
    assert!(apply(quiet).await.contains("Quiet Elves saved as private"));
    assert_eq!(made("Quiet Elves").await, "private");
    // Loosening the setting doesn't loosen what was reviewed either: staged link only, applied
    // after the setting became public, is link only.
    let between = stage("Between Elves").await;
    set("UPDATE users SET new_deck_visibility = 'public' WHERE id = ?").await;
    apply(between).await;
    assert_eq!(made("Between Elves").await, "link");
    // Unchanged setting: made as staged.
    apply(linked).await;
    assert_eq!(made("Linked Elves").await, "public");

    // A change staged before the visibility was recorded has none: it starts as the setting.
    let legacy = stage("Legacy Elves").await;
    sqlx::query("UPDATE assistant_changes SET payload = json_remove(payload, '$.visibility') WHERE id = ?").bind(&legacy).execute(&pool).await.unwrap();
    set("UPDATE users SET new_deck_visibility = 'private' WHERE id = ?").await;
    apply(legacy).await;
    assert_eq!(made("Legacy Elves").await, "private");
    apply(old).await;
    assert_eq!(made("Old Elves").await, "private");

    // A complete list for a deck that exists says nothing about visibility and leaves it alone.
    sqlx::query("UPDATE decks SET visibility = 'link' WHERE id = ?").bind(&existing).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "save_deck", json!({"deck": "Elf Ball", "list": list})).await;
    assert!(!err, "{text}");
    let replace = change_id(&text);
    let (summary, detail) = staged(replace.clone()).await;
    assert!(!detail.contains("Who can see it") && !summary.contains("it starts"), "{summary}\n{detail}");
    let said = apply(replace).await;
    assert!(!said.contains("saved as"), "{said}");
    assert_eq!(made("Elf Ball").await, "link");
}

#[tokio::test]
async fn a_staging_call_repeated_with_its_op_id_stages_once() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (_, b_session) = user(&pool, "someone@example.com").await;
    my_deck(&pool, &a).await;
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let other = key(&app, &b_session, Some("mcp")).await;
    let staged = || async { sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM assistant_changes WHERE owner_id = ?").bind(&a).fetch_one(&pool).await.unwrap() };
    let op = "0f8fad5b-d9cb-469f-a165-70867728950e";
    let edit = json!({"deck": "Elf Ball", "add": ["Arcane Signet"], "remove": ["Sol Ring"], "op_id": op});

    let (err, first) = call(&app, &mcp, "edit_deck", edit.clone()).await;
    assert!(!err && first.starts_with("Staged for their review"), "{first}");
    let (err, again) = call(&app, &mcp, "edit_deck", edit.clone()).await;
    assert!(!err && again.starts_with("Already staged with this op_id"), "{again}");
    assert_eq!(change_id(&again), change_id(&first));
    assert!(again.contains("apply_change"), "a pending change still says what happens next: {again}");
    assert_eq!(staged().await, 1, "the retry staged nothing");

    // Without an op id, a repeat is a second change, as before.
    let (err, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Elf Ball", "add": ["Arcane Signet"], "remove": ["Sol Ring"]})).await;
    assert!(!err && text.starts_with("Staged for their review"), "{text}");
    assert_eq!(staged().await, 2);

    // The id names one request of one account. Reused for another tool, or for the same tool
    // with other arguments, it is refused: answering with the first change would tell the caller
    // its new change was staged, and a yes to it would apply the wrong one.
    let (err, text) = call(&app, &mcp, "add_to_collection", json!({"card": "Sol Ring", "op_id": op})).await;
    assert!(err && text.contains("was already used for a different request") && text.contains(&change_id(&first)), "{text}");
    let (err, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Elf Ball", "remove": ["Forest"], "op_id": op})).await;
    assert!(err && text.contains("was already used for a different request"), "{text}");
    // save_deck stores the same kind of change as edit_deck; it is still another request.
    let (err, text) = call(&app, &mcp, "save_deck", json!({"deck": "Elf Ball", "list": "Commander\n1 Test Commander\nDeck\n1 Sol Ring\n98 Forest", "op_id": op})).await;
    assert!(err && text.contains("was already used for a different request"), "{text}");
    let (err, text) = call(&app, &other, "add_to_collection", json!({"card": "Sol Ring", "op_id": op})).await;
    assert!(!err && text.starts_with("Staged for their review"), "{text}");
    let (err, text) = call(&app, &mcp, "edit_deck", json!({"deck": "Elf Ball", "add": ["Arcane Signet"], "op_id": "short"})).await;
    assert!(err && text.contains("op_id must be"), "{text}");
    assert_eq!(staged().await, 2);

    // Once applied, the retry still answers with that change instead of failing on the new list.
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&first)})).await;
    assert!(!err, "{text}");
    let (err, again) = call(&app, &mcp, "edit_deck", edit).await;
    assert!(!err && again.contains("It was applied since. To stage the same change again, use a new op_id."), "{again}");
    assert_eq!(change_id(&again), change_id(&first));
    assert_eq!(staged().await, 2);

    // Two calls at once with one op id (a client that sends twice): one change, the same answer.
    let twice = json!({"deck": "Elf Ball", "add": ["Forest"], "op_id": "sent-twice-at-once"});
    let ((err_a, a_text), (err_b, b_text)) = tokio::join!(call(&app, &mcp, "edit_deck", twice.clone()), call(&app, &mcp, "edit_deck", twice.clone()));
    assert!(!err_a && !err_b, "{a_text}\n{b_text}");
    assert_eq!(change_id(&a_text), change_id(&b_text));
    assert_eq!(staged().await, 3);

    // Every staging tool takes op_id, and says so in its schema. Any account may start a short
    // simulation a day, so one with no stores or lab runs is listed the lab's four (`Has::load`)
    // and none for stores.
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("tools/list", json!({})))).await;
    let with_lab = [
        "import_mythic_game", "record_print_batch", "add_wish", "assign_games_to_playgroup", "split_playgroup", "edit_deck", "delete_deck", "new_configuration", "propose_swap", "answer_review", "mark_bought", "swap_in_prints",
        "mark_installed", "start_lab_run", "add_lab_games", "rerun_lab_run", "cancel_lab_run", "add_to_collection", "collect_deck", "move_cards", "set_condition",
        "update_deck", "remove_wish", "create_container", "update_container", "delete_container", "remove_from_collection", "edit_copies", "change_printing", "save_deck",
    ];
    assert_eq!(staging_names(&r), with_lab, "staging tools listed for an account with no stores or runs");
    // A power user is listed the same tools: the difference is the allowance, not the catalog.
    let (_, power_session) = power_user(&pool, "power@example.com").await;
    let power = key(&app, &power_session, Some("mcp")).await;
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&power), Some(rpc("tools/list", json!({})))).await;
    assert_eq!(staging_names(&r), with_lab, "staging tools listed for a power user with no stores");
}

/// The staging tools in a `tools/list` answer, by name and in its order, each checked to take
/// `op_id`. By name, so a failure says which tool came or went.
fn staging_names(listed: &Value) -> Vec<String> {
    let mut names = Vec::new();
    for t in listed["result"]["tools"].as_array().unwrap() {
        if t["annotations"]["readOnlyHint"] == false && t["annotations"]["idempotentHint"] == false {
            assert_eq!(t["inputSchema"]["properties"]["op_id"]["type"], "string", "{} has no op_id", t["name"]);
            names.push(t["name"].as_str().unwrap().to_string());
        }
    }
    names
}

#[test]
fn tool_calls_are_counted_per_account() {
    use crate::auth::User;
    use crate::limits::{Limits, MCP_CALLS_PER_DAY, MCP_CALLS_PER_MINUTE, RateLimiter};
    let who = |id: &str, limited: bool, admin: bool| User { id: id.into(), email: format!("{id}@example.com"), display_name: id.into(), is_admin: admin, limited, power: admin, guest: false };
    let limits = Limits::default();
    let invited = who("invited", false, false);
    for _ in 0..MCP_CALLS_PER_MINUTE {
        super::count_call(&limits, &invited).unwrap();
    }
    let refused = super::count_call(&limits, &invited).unwrap_err().to_string();
    assert!(refused.contains("Too many tool calls. Try again in"), "{refused}");
    super::count_call(&limits, &who("someone-else", false, false)).expect("each account has its own count");
    for _ in 0..MCP_CALLS_PER_MINUTE * 3 {
        super::count_call(&limits, &who("admin", false, true)).expect("admins aren't counted");
    }

    // The day's count is only for accounts that joined through open sign-up.
    let roomy = Limits { mcp_calls: RateLimiter::new("tool calls", 100_000, std::time::Duration::from_secs(60)), ..Limits::default() };
    let open = who("open", true, false);
    for _ in 0..MCP_CALLS_PER_DAY {
        super::count_call(&roomy, &open).unwrap();
    }
    let refused = super::count_call(&roomy, &open).unwrap_err().to_string();
    assert!(refused.contains("Too many tool calls today") && refused.ends_with("Try again in 24 hours."), "{refused}");
    for _ in 0..MCP_CALLS_PER_DAY + 50 {
        super::count_call(&roomy, &invited).expect("an invited account has no daily count");
    }

    // A call the minute's limit refuses doesn't use up the day's.
    let tight = Limits { mcp_calls: RateLimiter::new("tool calls", 1, std::time::Duration::from_secs(60)), ..Limits::default() };
    super::count_call(&tight, &open).unwrap();
    for _ in 0..MCP_CALLS_PER_DAY * 2 {
        assert!(super::count_call(&tight, &open).is_err());
    }
    assert!(tight.mcp_calls_daily.allows(&open.id).is_ok(), "refused calls weren't counted toward the day");
}

#[tokio::test]
async fn a_flood_of_tool_calls_is_refused_as_a_tool_error() {
    let (app, pool) = app().await;
    let (_, a_session) = user(&pool, "bryan@example.com").await;
    let (_, b_session) = user(&pool, "someone@example.com").await;
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let other = key(&app, &b_session, Some("mcp")).await;
    for n in 0..crate::limits::MCP_CALLS_PER_MINUTE {
        let (err, text) = call(&app, &mcp, "changes", json!({})).await;
        assert!(!err, "call {n}: {text}");
    }
    // The answer is a tool result the assistant can read, not an HTTP error its client retries.
    let (err, text) = call(&app, &mcp, "changes", json!({})).await;
    assert!(err && text.starts_with("Too many tool calls"), "{text}");
    // Reading a resource runs a tool, so it is counted too.
    let (_, r) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("resources/read", json!({"uri": "yama://research/sources"})))).await;
    assert!(r["error"]["message"].as_str().is_some_and(|m| m.starts_with("Too many tool calls")), "{r}");
    // Listing tools and other accounts go on.
    let (status, _) = send(&app, Method::POST, "/mcp", Some(&mcp), Some(rpc("tools/list", json!({})))).await;
    assert_eq!(status, StatusCode::OK);
    let (err, text) = call(&app, &other, "changes", json!({})).await;
    assert!(!err, "{text}");
}

#[tokio::test]
async fn a_retired_store_is_not_one_of_their_stores_for_any_tool() {
    let (app, pool) = app().await;
    let (a, session) = user(&pool, "bryan@example.com").await;
    for (id, store, name, retired) in [("s1", "pats", "Pat's Games", None), ("s2", "gone", "Gone Games", Some("2026-11-01T00:00:00Z"))] {
        sqlx::query("INSERT INTO plan_stores (id, owner_id, key, name, kind, origin, retired_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'local', 'yama', ?, 't', 't')")
            .bind(id)
            .bind(&a)
            .bind(store)
            .bind(name)
            .bind(retired)
            .execute(&pool)
            .await
            .unwrap();
    }
    let mcp = key(&app, &session, Some("mcp")).await;
    let (err, text) = call(&app, &mcp, "store_stock", json!({"store": "pats", "cards": ["Sol Ring"]})).await;
    assert!(!err && text.contains("Pat's Games"), "{text}");
    // store_stock had its own copy of the store lookup, without the retired check: it still found
    // a store their plan no longer has. Every store tool now uses the one lookup.
    for (tool, args) in [("store_stock", json!({"store": "gone", "cards": ["Sol Ring"]})), ("set_store_preference", json!({"store": "gone", "preference": "never"}))] {
        let (err, text) = call(&app, &mcp, tool, args).await;
        assert!(err && text.contains("No store \"gone\"") && !text.contains("Gone Games"), "{tool}: {text}");
    }
}

#[tokio::test]
async fn an_online_games_log_is_read_as_each_player_saw_it() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (b, b_session) = user(&pool, "friend@example.com").await;
    let (_, c_session) = user(&pool, "stranger@example.com").await;
    sqlx::query("INSERT INTO games (id, mode, created_by, status, started_at, turns, winner_seat) VALUES ('online-1', 'online', ?, 'finished', '2026-11-01T20:00:00Z', 7, 0)").bind(&a).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO game_seats (game_id, seat, user_id, commander_name) VALUES ('online-1', 0, ?, 'Atraxa'), ('online-1', 1, ?, 'Krenko')").bind(&a).bind(&b).execute(&pool).await.unwrap();
    let seats = json!([{"seat": 0, "kind": "human", "user_id": a, "name": "Bryan"}, {"seat": 1, "kind": "human", "user_id": b, "name": "Friend"}]);
    let log = json!([
        {"turn": 1, "text": "Bryan plays Forest."},
        {"turn": 1, "text": "Yama passed priority for you.", "seat": 0, "auto": "pass"},
        {"turn": 2, "text": "Friend keeps a card only they saw.", "seat": 1},
        {"turn": 7, "text": "Bryan wins."}
    ]);
    sqlx::query("INSERT INTO online_games (game_id, code, host_id, stage, seats, log, created_at, updated_at) VALUES ('online-1', 'ABCDEF', ?, 'over', ?, ?, 't', 't')")
        .bind(&a)
        .bind(seats.to_string())
        .bind(log.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let a_key = key(&app, &a_session, Some("mcp")).await;
    let b_key = key(&app, &b_session, Some("mcp")).await;
    let c_key = key(&app, &c_session, Some("mcp")).await;

    // Without events: only how long the log is. The game had no life-counter events at all.
    let (err, text) = call(&app, &a_key, "game", json!({"id": "online-1"})).await;
    assert!(!err, "{text}");
    let game: Value = serde_json::from_str(&text).unwrap();
    assert_eq!((game["event_count"].as_u64(), game["log_lines"].as_u64()), (Some(0), Some(3)), "{text}");
    assert!(game.get("log").is_none(), "{text}");

    // With events: the lines everyone saw, and the caller's own.
    let (_, text) = call(&app, &a_key, "game", json!({"id": "online-1", "events": true})).await;
    let game: Value = serde_json::from_str(&text).unwrap();
    let lines: Vec<&str> = game["log"].as_array().unwrap().iter().map(|l| l["text"].as_str().unwrap()).collect();
    assert_eq!(lines, ["Bryan plays Forest.", "Yama passed priority for you.", "Bryan wins."]);
    assert_eq!(game["log"][0]["turn"], 1);
    assert!(!text.contains("only they saw") && !text.contains("auto"), "{text}");
    let (_, text) = call(&app, &b_key, "game", json!({"id": "online-1", "events": true})).await;
    assert!(text.contains("only they saw") && !text.contains("passed priority for you"), "the other player's own lines: {text}");
    assert!(!text.contains(&a) && !text.contains(&b), "no account ids: {text}");

    // Someone who wasn't in the game sees none of it.
    let (err, text) = call(&app, &c_key, "game", json!({"id": "online-1", "events": true})).await;
    assert!(err && text == "game not found", "{text}");
}

// ── what the app does that had no tool ──────────────────────────────────────

#[tokio::test]
async fn a_deck_is_renamed_and_its_bracket_declared_only_when_applied() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (_, b_session) = user(&pool, "someone@example.com").await;
    let (deck_id, _) = deck(&pool, &a, "Elf Ball").await;
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let other = key(&app, &b_session, Some("mcp")).await;
    let saved = || async { sqlx::query_as::<_, (String, Option<i64>)>("SELECT name, bracket FROM decks WHERE id = ?").bind(&deck_id).fetch_one(&pool).await.unwrap() };

    let (err, text) = call(&app, &mcp, "update_deck", json!({"deck": "Elf Ball"})).await;
    assert!(err && text.contains("Nothing was staged"), "{text}");
    let (err, text) = call(&app, &mcp, "update_deck", json!({"deck": "Elf Ball", "bracket": 6})).await;
    assert!(err && text.contains("1 to 5"), "{text}");
    let (err, text) = call(&app, &mcp, "update_deck", json!({"deck": "Elf Ball", "name": "two\nlines"})).await;
    assert!(err && text.contains("line breaks"), "{text}");
    // Someone else's deck isn't found, by name or by id.
    for wanted in ["Elf Ball", deck_id.as_str()] {
        let (err, text) = call(&app, &other, "update_deck", json!({"deck": wanted, "name": "Mine now"})).await;
        assert!(err && text.contains("not found"), "{text}");
    }

    let (err, text) = call(&app, &mcp, "update_deck", json!({"deck": "Elf Ball", "name": "Elf Ball Deluxe", "bracket": 3})).await;
    assert!(!err && text.contains("Rename Elf Ball to Elf Ball Deluxe and declare it Bracket 3"), "{text}");
    assert_eq!(saved().await, ("Elf Ball".to_string(), None), "staged, not applied");
    let id = change_id(&text);
    let (err, text) = call(&app, &other, "apply_change", json!({"id": id})).await;
    assert!(err, "another account applied it: {text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": id})).await;
    assert!(!err, "{text}");
    assert_eq!(saved().await, ("Elf Ball Deluxe".to_string(), Some(3)));

    // Clearing the bracket leaves the name alone.
    let (err, text) = call(&app, &mcp, "update_deck", json!({"deck": deck_id, "bracket": null})).await;
    assert!(!err && text.contains("Clear Elf Ball Deluxe's declared bracket"), "{text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{text}");
    assert_eq!(saved().await, ("Elf Ball Deluxe".to_string(), None));
}

#[tokio::test]
async fn change_printing_files_copies_under_another_printing() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (_, b_session) = user(&pool, "someone@example.com").await;
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let other = key(&app, &b_session, Some("mcp")).await;
    for (id, oracle, name, set, number, lang) in [
        ("p-sol-old", "o-sol", "Sol Ring", "lea", "270", "en"),
        ("p-sol-old-fr", "o-sol", "Sol Ring", "lea", "270", "fr"),
        ("p-o-sol-2", "o-sol", "Sol Ring", "tst", "2", "en"),
        ("p-sig-2", "o-sig", "Arcane Signet", "cmm", "9", "en"),
    ] {
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at) VALUES (?, ?, ?, ?, 'Old Set', ?, ?, 'now')")
            .bind(id)
            .bind(oracle)
            .bind(name)
            .bind(set)
            .bind(number)
            .bind(lang)
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('proxy-box', ?, 'box', 'Proxy', 't')").bind(&a).execute(&pool).await.unwrap();
    for (id, printing, qty, proxy, note) in [("i-sol", "p-o-sol", 3, true, Some("from a pack")), ("i-sig", "p-o-sig", 1, true, None), ("i-real", "p-o-sol", 1, false, None)] {
        sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, container_id, proxy, note, finish, created_at, updated_at) VALUES (?, ?, ?, ?, 'proxy-box', ?, ?, 'foil', 't', 't')")
            .bind(id)
            .bind(&a)
            .bind(printing)
            .bind(qty)
            .bind(proxy)
            .bind(note)
            .execute(&pool)
            .await
            .unwrap();
    }
    let rows = || async {
        sqlx::query_as::<_, (String, i64, bool, String, Option<String>)>(
            "SELECT scryfall_id, qty, proxy, finish, note FROM collection_items WHERE owner_id = ? AND qty > 0 ORDER BY scryfall_id, proxy",
        )
        .bind(&a)
        .fetch_all(&pool)
        .await
        .unwrap()
    };
    let before = rows().await;

    // What's refused, with nothing staged.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy"})).await;
    assert!(err && text.contains("to_set") && text.contains("Nothing was staged"), "{text}");
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "to_set": "zzz", "to_number": "1"})).await;
    assert!(err && text.contains("no printing ZZZ #1"), "{text}");
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "to_set": "cmm", "to_number": "9"})).await;
    assert!(err && text.contains("CMM #9 isn't a printing of Sol Ring"), "{text}");
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "to_set": "tst", "to_number": "1"})).await;
    assert!(err && text.contains("holds no Sol Ring that isn't TST #1 already"), "{text}");
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": true, "qty": 4, "to_set": "lea", "to_number": "270"})).await;
    assert!(err && text.contains("holds 3 Sol Ring proxies that this would change, not 4"), "{text}");
    let (err, text) = call(&app, &other, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "to_set": "lea", "to_number": "270"})).await;
    assert!(err && text.contains("no binder, deck box or list called"), "another account's box: {text}");
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "to_set": "lea", "to_number": "270", "corrections": []})).await;
    assert!(err && text.contains("not both"), "{text}");

    // One: two of the three proxies, by the printing they're under now; the English printing of LEA #270.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "set": "TST", "number": "1", "proxy": true, "qty": 2, "to_set": "LEA", "to_number": "270"})).await;
    assert!(!err && text.contains("Change the printing of 2 Sol Ring proxies (TST #1) in Proxy: TST #1 to LEA #270"), "{text}");
    assert_eq!(rows().await, before, "staged, not applied");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{text}");
    let proxy = |id: &str, qty: i64, proxy: bool, note: Option<&str>| (id.to_string(), qty, proxy, "foil".to_string(), note.map(String::from));
    assert_eq!(
        rows().await,
        [proxy("p-o-sig", 1, true, None), proxy("p-o-sol", 1, false, None), proxy("p-o-sol", 1, true, Some("from a pack")), proxy("p-sol-old", 2, true, Some("from a pack"))],
        "split off with the note, finish and proxy mark kept"
    );

    // Several, all or none: a later correction takes a copy an earlier one changed.
    let batch = json!({"corrections": [
        {"card": "Sol Ring", "container": "Proxy", "proxy": true, "set": "tst", "number": "1", "to_set": "lea", "to_number": "270"},
        {"card": "Sol Ring", "container": "Proxy", "proxy": true, "set": "lea", "number": "270", "qty": 3, "to_set": "tst", "to_number": "2"},
        {"card": "Arcane Signet", "container": "Proxy", "to_set": "cmm", "to_number": "9"},
    ]});
    let (err, text) = call(&app, &mcp, "change_printing", batch).await;
    assert!(!err && text.contains("Change the printing of 5 cards in 3 corrections"), "{text}");
    let id = change_id(&text);
    let too_many = json!({"corrections": [
        {"card": "Sol Ring", "container": "Proxy", "proxy": true, "to_set": "lea", "to_number": "270"},
        {"card": "Sol Ring", "container": "Proxy", "proxy": true, "set": "lea", "number": "270", "qty": 4, "to_set": "tst", "to_number": "2"},
    ]});
    let (err, text) = call(&app, &mcp, "change_printing", too_many).await;
    assert!(err && text.contains("Correction 2: Proxy holds 3 Sol Ring proxies (LEA #270)") && text.contains("not 4"), "{text}");
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": id})).await;
    assert!(!err, "{text}");
    assert_eq!(rows().await, [proxy("p-o-sol", 1, false, None), proxy("p-o-sol-2", 3, true, Some("from a pack")), proxy("p-sig-2", 1, true, None)]);
    // Applied again after a crash between the collection's commit and the change's own status: nothing more changes.
    sqlx::query("UPDATE assistant_changes SET status = 'pending', decided_at = NULL WHERE id = ?").bind(&id).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": id})).await;
    assert!(!err, "{text}");
    assert_eq!(rows().await.len(), 3, "the retry changed nothing");
    // Copies that changed since it was staged: refused, and nothing in the change is applied.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"corrections": [
        {"card": "Arcane Signet", "container": "Proxy", "to_set": "tst", "to_number": "1"},
        {"card": "Sol Ring", "container": "Proxy", "proxy": false, "to_set": "lea", "to_number": "270"},
    ]}))
    .await;
    assert!(!err, "{text}");
    sqlx::query("UPDATE collection_items SET qty = 0 WHERE owner_id = ? AND proxy = 0").bind(&a).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(err && text.contains("changed after this was suggested"), "{text}");
    assert!(rows().await.iter().any(|r| r.0 == "p-sig-2"), "the first correction was rolled back with the second");
}

/// The review of 29 Nov 2026: fields beside `corrections`, a collector number's case, a real copy's
/// finish and language, and which copies the apply changes.
#[tokio::test]
async fn change_printing_changes_only_the_copies_staged_and_only_as_they_can_be() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let mcp = key(&app, &a_session, Some("mcp")).await;
    for (id, set, number, lang, finishes) in [
        ("p-sol-up", "tst", "12A", "en", "[]"),
        ("p-sol-plain", "lea", "270", "en", "[\"nonfoil\"]"),
        ("p-sol-3", "tst", "3", "en", "[]"),
        ("p-sol-ja", "j21", "5", "ja", "[\"nonfoil\",\"foil\"]"),
    ] {
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at) VALUES (?, 'o-sol', 'Sol Ring', ?, 'Old Set', ?, ?, ?, 'now')")
            .bind(id)
            .bind(set)
            .bind(number)
            .bind(lang)
            .bind(finishes)
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('proxy-box', ?, 'box', 'Proxy', 't')").bind(&a).execute(&pool).await.unwrap();
    let put = |id: &'static str, printing: &'static str, qty: i64, proxy: bool, finish: &'static str| {
        let (pool, a) = (pool.clone(), a.clone());
        async move {
            sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, container_id, proxy, finish, lang, created_at, updated_at) VALUES (?, ?, ?, ?, 'proxy-box', ?, ?, 'en', 't', 't')")
                .bind(id)
                .bind(&a)
                .bind(printing)
                .bind(qty)
                .bind(proxy)
                .bind(finish)
                .execute(&pool)
                .await
                .unwrap();
        }
    };
    put("i-foil", "p-o-sol", 1, false, "foil").await;
    put("i-px", "p-o-sol", 2, true, "foil").await;
    put("i-up", "p-sol-up", 1, false, "nonfoil").await;
    let rows = || async {
        sqlx::query_as::<_, (String, i64, bool, String, String)>(
            "SELECT scryfall_id, qty, proxy, finish, lang FROM collection_items WHERE owner_id = ? AND qty > 0 ORDER BY scryfall_id, proxy",
        )
        .bind(&a)
        .fetch_all(&pool)
        .await
        .unwrap()
    };
    let row = |id: &str, qty: i64, proxy: bool, finish: &str, lang: &str| (id.to_string(), qty, proxy, finish.to_string(), lang.to_string());
    let apply = |text: String| {
        let (app, mcp) = (app.clone(), mcp.clone());
        async move { call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await }
    };

    // A field of one correction beside corrections is refused, not ignored.
    for extra in [json!({"qty": 1}), json!({"proxy": true}), json!({"set": "tst"}), json!({"number": "1"}), json!({"finish": "foil"})] {
        let mut args = json!({"corrections": [{"card": "Sol Ring", "container": "Proxy", "to_set": "tst", "to_number": "3"}]});
        for (k, v) in extra.as_object().unwrap() {
            args[k] = v.clone();
        }
        let (err, text) = call(&app, &mcp, "change_printing", args).await;
        assert!(err && text.contains("go inside each correction") && text.contains("Nothing was staged"), "{extra}: {text}");
    }

    // A collector number matches in any case, as to_number does.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "set": "TST", "number": "12a", "to_set": "tst", "to_number": "3"})).await;
    assert!(!err && text.contains("in Proxy: TST #12A to TST #3"), "{text}");
    let (err, text) = apply(text).await;
    assert!(!err, "{text}");
    assert!(rows().await.contains(&row("p-sol-3", 1, false, "nonfoil", "en")));

    // A real foil copy doesn't go to a printing that comes only regular; a regular one and a proxy do.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": false, "to_set": "lea", "to_number": "270"})).await;
    assert!(err && text.contains("LEA #270 doesn't come in foil") && text.contains("Nothing was staged"), "{text}");
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": false, "finish": "nonfoil", "to_set": "lea", "to_number": "270"})).await;
    assert!(!err, "{text}");
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": true, "qty": 1, "to_set": "lea", "to_number": "270"})).await;
    assert!(!err, "a proxy can be any finish: {text}");
    // And at the apply, with the printing's finishes as they are then.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": false, "finish": "foil", "to_set": "tst", "to_number": "3"})).await;
    assert!(!err, "{text}");
    sqlx::query("UPDATE printings SET finishes = '[\"nonfoil\"]' WHERE scryfall_id = 'p-sol-3'").execute(&pool).await.unwrap();
    let before = rows().await;
    let (err, text) = apply(text).await;
    assert!(err && text.contains("TST #3 doesn't come in foil now"), "{text}");
    assert_eq!(rows().await, before);
    sqlx::query("UPDATE printings SET finishes = '[]' WHERE scryfall_id = 'p-sol-3'").execute(&pool).await.unwrap();

    // A printing only in Japanese makes a real copy Japanese; a proxy keeps its language.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": false, "finish": "foil", "to_set": "j21", "to_number": "5"})).await;
    assert!(!err, "{text}");
    let (err, text) = apply(text).await;
    assert!(!err, "{text}");
    assert!(rows().await.contains(&row("p-sol-ja", 1, false, "foil", "ja")), "{:?}", rows().await);

    // The apply changes the copies the summary names: proxies added there meanwhile, under another
    // printing and in a bigger row (which a move would take first), stay as they are.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": true, "qty": 1, "to_set": "j21", "to_number": "5"})).await;
    assert!(!err && text.contains("in Proxy: TST #1 to J21 #5"), "{text}");
    put("i-new", "p-sol-3", 5, true, "foil").await;
    let (err, text) = apply(text).await;
    assert!(!err, "{text}");
    assert_eq!(
        rows().await,
        [
            row("p-o-sol", 1, true, "foil", "en"),
            row("p-sol-3", 1, false, "nonfoil", "en"),
            row("p-sol-3", 5, true, "foil", "en"),
            row("p-sol-ja", 1, false, "foil", "ja"),
            row("p-sol-ja", 1, true, "foil", "en"),
        ]
    );
    // Those copies gone, it's refused, even with others there it could have taken.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": true, "qty": 1, "to_set": "j21", "to_number": "5"})).await;
    assert!(!err && text.contains("TST #3 to J21 #5"), "{text}");
    sqlx::query("UPDATE collection_items SET qty = 0 WHERE id = 'i-new'").execute(&pool).await.unwrap();
    let (err, text) = apply(text).await;
    assert!(err && text.contains("changed after this was suggested"), "{text}");

    // A correction that takes copies an earlier one split off still applies: they're picked by
    // printing, not by row (the split is a new row when it's applied).
    sqlx::query("UPDATE collection_items SET qty = 4 WHERE id = 'i-new'").execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "change_printing", json!({"corrections": [
        {"card": "Sol Ring", "container": "Proxy", "proxy": true, "set": "tst", "number": "3", "qty": 2, "to_set": "lea", "to_number": "270"},
        {"card": "Sol Ring", "container": "Proxy", "proxy": true, "set": "lea", "number": "270", "qty": 2, "to_set": "j21", "to_number": "5"},
    ]}))
    .await;
    assert!(!err, "{text}");
    let (err, text) = apply(text).await;
    assert!(!err, "{text}");
    assert_eq!(
        rows().await,
        [
            row("p-o-sol", 1, true, "foil", "en"),
            row("p-sol-3", 1, false, "nonfoil", "en"),
            row("p-sol-3", 2, true, "foil", "en"),
            row("p-sol-ja", 1, false, "foil", "ja"),
            row("p-sol-ja", 3, true, "foil", "en"),
        ]
    );

    // A real copy that was Japanese only for its Japanese-only printing is English again under an English one.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": false, "finish": "foil", "to_set": "tst", "to_number": "1"})).await;
    assert!(!err, "{text}");
    let (err, text) = apply(text).await;
    assert!(!err, "{text}");
    let copy = |id: &'static str| {
        let pool = pool.clone();
        async move {
            sqlx::query_as::<_, (String, i64, String, String)>("SELECT scryfall_id, qty, condition, lang FROM collection_items WHERE id = ?").bind(id).fetch_one(&pool).await.unwrap()
        }
    };
    assert_eq!(copy("i-foil").await, ("p-o-sol".into(), 1, "NM".into(), "en".into()));

    // The copies staged are picked by their whole kind: a bigger row of the same printing and
    // finish in another condition, added meanwhile, stays as it is.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": false, "finish": "foil", "qty": 1, "to_set": "tst", "to_number": "3"})).await;
    assert!(!err, "{text}");
    sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, container_id, proxy, finish, lang, condition, created_at, updated_at) VALUES ('i-lp', ?, 'p-o-sol', 3, 'proxy-box', 0, 'foil', 'en', 'LP', 't', 't')")
        .bind(&a)
        .execute(&pool)
        .await
        .unwrap();
    let (err, text) = apply(text).await;
    assert!(!err, "{text}");
    assert_eq!((copy("i-foil").await, copy("i-lp").await), (("p-sol-3".into(), 1, "NM".into(), "en".into()), ("p-o-sol".into(), 3, "LP".into(), "en".into())));

    // A change staged before copies were pinned (no `from`) applies as it did: any copies that
    // match, and every copy keeps its language.
    let (err, text) = call(&app, &mcp, "change_printing", json!({"card": "Sol Ring", "container": "Proxy", "proxy": false, "set": "tst", "number": "3", "finish": "foil", "to_set": "j21", "to_number": "5"})).await;
    assert!(!err, "{text}");
    sqlx::query("UPDATE assistant_changes SET payload = json_remove(payload, '$.from') WHERE id = ?").bind(change_id(&text)).execute(&pool).await.unwrap();
    let (err, text) = apply(text).await;
    assert!(!err, "{text}");
    assert_eq!(copy("i-foil").await, ("p-sol-ja".into(), 1, "NM".into(), "en".into()));
}

#[tokio::test]
async fn wishes_containers_and_copies_change_only_when_applied() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (b, b_session) = user(&pool, "someone@example.com").await;
    let mcp = key(&app, &a_session, Some("mcp")).await;
    let other = key(&app, &b_session, Some("mcp")).await;
    let apply = |text: String| {
        let (app, mcp) = (app.clone(), mcp.clone());
        async move {
            let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
            assert!(!err, "{text}");
        }
    };

    // A binder, made when they apply it.
    let (err, text) = call(&app, &mcp, "create_container", json!({"name": "Trade Binder", "kind": "shelf"})).await;
    assert!(err && text.contains("binder, deck, box or list"), "{text}");
    let (err, text) = call(&app, &mcp, "create_container", json!({"name": "Trade Binder", "kind": "binder"})).await;
    assert!(!err && text.contains("Make a binder called Trade Binder"), "{text}");
    let containers = |owner: String| {
        let pool = pool.clone();
        async move { sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM containers WHERE owner_id = ?").bind(owner).fetch_one(&pool).await.unwrap() }
    };
    assert_eq!(containers(a.clone()).await, 0, "staged, not applied");
    apply(text).await;
    assert_eq!((containers(a.clone()).await, containers(b.clone()).await), (1, 0));
    let (err, text) = call(&app, &mcp, "create_container", json!({"name": "Trade Binder", "kind": "binder"})).await;
    assert!(err && text.contains("already have a binder called Trade Binder"), "{text}");

    // Three copies in it; one is marked a proxy with a note and a price, the others stay.
    let (err, text) = call(&app, &mcp, "add_to_collection", json!({"card": "Sol Ring", "qty": 3, "container": "Trade Binder"})).await;
    assert!(!err, "{text}");
    apply(text).await;
    let (err, text) = call(&app, &mcp, "edit_copies", json!({"card": "Sol Ring", "container": "Trade Binder"})).await;
    assert!(err && text.contains("Give what to change"), "{text}");
    let (err, text) = call(&app, &mcp, "edit_copies", json!({"card": "Sol Ring", "container": "Trade Binder", "finish": "shiny"})).await;
    assert!(err && text.contains("nonfoil, foil or etched"), "{text}");
    let (err, text) = call(&app, &other, "edit_copies", json!({"card": "Sol Ring", "container": "Trade Binder", "proxy": true})).await;
    assert!(err && text.contains("no binder, deck box or list called"), "{text}");
    // A note or a price is for all the copies; a finish or proxy mark may be for some.
    let (err, text) = call(&app, &mcp, "edit_copies", json!({"card": "Sol Ring", "container": "Trade Binder", "qty": 1, "note": "playtest"})).await;
    assert!(err && text.contains("can't be set on only some") && text.contains("all 3 Sol Ring"), "{text}");
    let (err, text) = call(&app, &mcp, "edit_copies", json!({"card": "Sol Ring", "container": "Trade Binder", "qty": 1, "proxy": true})).await;
    assert!(!err && text.contains("Mark 1 Sol Ring (TST #1) in Trade Binder: a proxy") && text.contains("the other 2 stay"), "{text}");
    apply(text).await;
    let copies = || async {
        sqlx::query_as::<_, (i64, bool, Option<String>, Option<f64>)>("SELECT qty, proxy, note, purchase_price FROM collection_items WHERE owner_id = ? ORDER BY proxy").bind(&a).fetch_all(&pool).await.unwrap()
    };
    assert_eq!(copies().await, [(2, false, None, None), (1, true, None, None)]);
    // Only the copies an edit would change count: one proxy can become a real card, not three.
    let (err, text) = call(&app, &mcp, "edit_copies", json!({"card": "Sol Ring", "container": "Trade Binder", "qty": 3, "proxy": false})).await;
    assert!(err && text.contains("holds 1 Sol Ring that this would change, not 3"), "{text}");
    let (err, text) = call(&app, &mcp, "edit_copies", json!({"card": "Sol Ring", "container": "Trade Binder", "finish": "nonfoil"})).await;
    assert!(err && text.contains("is already nonfoil"), "{text}");
    let (err, text) = call(&app, &mcp, "edit_copies", json!({"card": "Sol Ring", "container": "Trade Binder", "note": "playtest", "price_paid": 0.25})).await;
    assert!(!err && text.contains("Mark 3 Sol Ring (TST #1) in Trade Binder: note \"playtest\", paid 0.25 each"), "{text}");
    apply(text).await;
    let noted = (Some("playtest".to_string()), Some(0.25));
    assert_eq!(copies().await, [(2, false, noted.0.clone(), noted.1), (1, true, noted.0.clone(), noted.1)]);

    // A copy leaves for good.
    let (err, text) = call(&app, &mcp, "remove_from_collection", json!({"card": "Sol Ring", "qty": 5, "from": "Trade Binder"})).await;
    assert!(err && text.contains("holds 3"), "{text}");
    let (err, text) = call(&app, &other, "remove_from_collection", json!({"card": "Sol Ring", "from": "Trade Binder"})).await;
    assert!(err && text.contains("no binder, deck box or list called"), "{text}");
    // A real copy and a proxy are there: which one goes has to be said, and the change names it.
    let (err, text) = call(&app, &mcp, "remove_from_collection", json!({"card": "Sol Ring", "qty": 1, "from": "Trade Binder"})).await;
    assert!(err && text.contains("are not all alike: 2 × TST #1, nonfoil, NM; 1 × TST #1, nonfoil, NM, proxy") && text.contains("Nothing was staged"), "{text}");
    let (err, text) = call(&app, &mcp, "remove_from_collection", json!({"card": "Sol Ring", "qty": 2, "from": "Trade Binder", "proxy": true})).await;
    assert!(err && text.contains("holds 1 Sol Ring like that, not 2"), "{text}");
    let (err, text) = call(&app, &mcp, "remove_from_collection", json!({"card": "Sol Ring", "qty": 1, "from": "Trade Binder", "proxy": false})).await;
    assert!(!err && text.contains("Remove 1 Sol Ring from Trade Binder") && text.contains("1 × TST #1, nonfoil, NM. 2 of the 3 Sol Ring there stay"), "{text}");
    assert_eq!(copies().await.len(), 2, "staged, not applied");
    let removal = change_id(&text);
    apply(text).await;
    assert_eq!(copies().await, [(1, false, noted.0.clone(), noted.1), (1, true, noted.0.clone(), noted.1)]);
    // Applied again after a crash between the collection's commit and the change's own status:
    // nothing more leaves, though another copy is there to take.
    sqlx::query("UPDATE assistant_changes SET status = 'pending', decided_at = NULL WHERE id = ?").bind(&removal).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": removal})).await;
    assert!(!err, "{text}");
    assert_eq!(copies().await.iter().map(|c| c.0).sum::<i64>(), 2, "the retry removed nothing");
    // The rows a removal names are the ones it takes from: once they have changed it is refused.
    let (err, text) = call(&app, &mcp, "remove_from_collection", json!({"card": "Sol Ring", "from": "Trade Binder", "proxy": true})).await;
    assert!(!err, "{text}");
    sqlx::query("UPDATE collection_items SET qty = 0 WHERE owner_id = ? AND proxy = 1").bind(&a).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(err && text.contains("changed after this was suggested, so nothing was removed"), "{text}");
    sqlx::query("UPDATE collection_items SET qty = 1 WHERE owner_id = ? AND proxy = 1").bind(&a).execute(&pool).await.unwrap();

    // Copies in no binder or box are "Loose": a loose copy can be moved and removed like any other.
    let loose = || async {
        sqlx::query_scalar::<_, i64>("SELECT COALESCE(SUM(qty), 0) FROM collection_items WHERE owner_id = ? AND container_id IS NULL").bind(&a).fetch_one(&pool).await.unwrap()
    };
    let (err, text) = call(&app, &mcp, "add_to_collection", json!({"card": "Sol Ring", "qty": 2, "container": "Loose"})).await;
    assert!(!err && text.contains("the collection (not in a binder or box)"), "{text}");
    apply(text).await;
    assert_eq!(loose().await, 2);
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "qty": 1, "from": "loose", "to": "Trade Binder"})).await;
    assert!(!err && text.contains("Move 1 Sol Ring from Loose (in no binder or box) to Trade Binder"), "{text}");
    apply(text).await;
    assert_eq!(loose().await, 1);
    let (err, text) = call(&app, &mcp, "remove_from_collection", json!({"card": "Sol Ring", "qty": 2, "from": "Loose"})).await;
    assert!(err && text.contains("holds 1 Sol Ring like that, not 2"), "{text}");
    let (err, text) = call(&app, &mcp, "remove_from_collection", json!({"card": "Sol Ring", "qty": 1, "from": "Loose"})).await;
    assert!(!err && text.contains("Remove 1 Sol Ring from Loose (in no binder or box)"), "{text}");
    apply(text).await;
    assert_eq!(loose().await, 0);
    // Moving into Loose takes copies out of their box; the box's other copies stay.
    let in_box = || async {
        sqlx::query_scalar::<_, i64>("SELECT COALESCE(SUM(qty), 0) FROM collection_items WHERE owner_id = ? AND container_id IS NOT NULL").bind(&a).fetch_one(&pool).await.unwrap()
    };
    let boxed = in_box().await;
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "qty": 1, "from": "Trade Binder", "to": "Loose"})).await;
    assert!(!err, "{text}");
    apply(text).await;
    assert_eq!((loose().await, in_box().await), (1, boxed - 1));
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "qty": 1, "from": "Loose", "to": "Trade Binder"})).await;
    assert!(!err, "{text}");
    apply(text).await;
    assert_eq!((loose().await, in_box().await), (0, boxed));

    // Two wishes with one name: the name alone is refused, the id takes one off.
    let wish = crate::plan::wants::NewWant { name: "Sol Ring".into(), ..Default::default() };
    let first = crate::plan::wants::add(&pool, &a, &wish, "page", None).await.unwrap();
    crate::plan::wants::add(&pool, &a, &wish, "page", None).await.unwrap();
    let (err, text) = call(&app, &mcp, "remove_wish", json!({"wish": "sol ring"})).await;
    assert!(err && text.contains("2 wishes are called") && text.contains("Nothing was staged"), "{text}");
    let (err, text) = call(&app, &other, "remove_wish", json!({"wish": first["id"]})).await;
    assert!(err && text.contains("Nothing they added"), "{text}");
    let (err, text) = call(&app, &mcp, "remove_wish", json!({"wish": first["id"]})).await;
    assert!(!err && text.contains("Take Sol Ring off their shopping list"), "{text}");
    let wishes = || async { sqlx::query_scalar::<_, String>("SELECT id FROM shopping_wants WHERE owner_id = ? AND retired_at IS NULL").bind(&a).fetch_all(&pool).await.unwrap() };
    assert_eq!(wishes().await.len(), 2, "staged, not applied");
    apply(text).await;
    let left = wishes().await;
    assert!(left.len() == 1 && Some(left[0].as_str()) != first["id"].as_str(), "{left:?}");
    // The one left is found by its name now.
    let (err, text) = call(&app, &mcp, "remove_wish", json!({"wish": "Sol Ring"})).await;
    assert!(!err, "{text}");
}

#[tokio::test]
async fn a_playgroups_games_are_listed_for_its_members_only() {
    let (app, pool) = app().await;
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let (_, b_session) = user(&pool, "someone@example.com").await;
    let (friend, _) = user(&pool, "friend@example.com").await;
    sqlx::query("INSERT INTO playgroups (id, name, owner_id, join_code, created_at) VALUES ('pg-1', 'Friday night', ?, 'JOIN1', 't')").bind(&friend).execute(&pool).await.unwrap();
    for (id, member) in [("m-a", &a), ("m-f", &friend)] {
        sqlx::query("INSERT INTO playgroup_members (id, playgroup_id, user_id, guest_name, created_at) VALUES (?, 'pg-1', ?, NULL, 't')").bind(id).bind(member).execute(&pool).await.unwrap();
    }
    // One game the friend recorded in the playgroup (the caller wasn't in it), one of the caller's own outside it.
    sqlx::query("INSERT INTO games (id, mode, created_by, status, started_at, turns, winner_seat, playgroup_id) VALUES ('g-group', 'in_person', ?, 'finished', '2026-11-02', 7, 0, 'pg-1')").bind(&friend).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO games (id, mode, created_by, status, started_at, turns, winner_seat) VALUES ('g-own', 'in_person', ?, 'finished', '2026-11-01', 9, 0)").bind(&a).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO game_seats (game_id, seat, guest_name, commander_name) VALUES ('g-group', 0, 'Kelly', 'Atraxa'), ('g-own', 0, 'Sam', 'Krenko')").execute(&pool).await.unwrap();
    let a_key = key(&app, &a_session, Some("mcp")).await;
    let b_key = key(&app, &b_session, Some("mcp")).await;

    let (err, text) = call(&app, &a_key, "list_games", json!({})).await;
    assert!(!err && text.contains("g-own") && !text.contains("g-group"), "their own history has only their games: {text}");
    for args in [json!({"playgroup": "friday night"}), json!({"playgroup": "pg-1"}), json!({"playgroup": "pg-1", "query": "kelly"})] {
        let (err, text) = call(&app, &a_key, "list_games", args.clone()).await;
        assert!(!err && text.contains("g-group") && !text.contains("g-own"), "{args}: {text}");
    }
    let (err, text) = call(&app, &a_key, "list_games", json!({"playgroup": "Nope"})).await;
    assert!(err && text.contains("Friday night"), "{text}");
    let (err, text) = call(&app, &a_key, "list_games", json!({"playgroup": "pg-1", "query": "nobody"})).await;
    assert!(!err && !text.contains("g-group"), "the search still narrows a playgroup's games: {text}");
    // Someone who isn't in the playgroup gets nothing from it, by name or by id.
    for wanted in ["Friday night", "pg-1"] {
        let (err, text) = call(&app, &b_key, "list_games", json!({"playgroup": wanted})).await;
        assert!(err && text.contains("no playgroup called") && !text.contains("g-group"), "{text}");
    }
    // The route under the tool takes a playgroup's id from anyone: the rule is in its query.
    let history = |session: String| {
        let app = app.clone();
        async move { send(&app, Method::GET, "/api/games/history?playgroup=pg-1", Some(&session), None).await.1["games"].to_string() }
    };
    assert!(history(a_session.clone()).await.contains("g-group"), "a member");
    assert!(!history(b_session.clone()).await.contains("g-group"), "someone who isn't in it");
    // An owner from before owners had member rows is in it too, as everywhere else in the app.
    sqlx::query("INSERT INTO playgroups (id, name, owner_id, join_code, created_at) VALUES ('pg-2', 'Old group', ?, 'JOIN2', 't')").bind(&a).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO games (id, mode, created_by, status, started_at, turns, winner_seat, playgroup_id) VALUES ('g-old', 'in_person', ?, 'finished', '2026-10-01', 5, 0, 'pg-2')").bind(&friend).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &a_key, "list_games", json!({"playgroup": "Old group"})).await;
    assert!(!err && text.contains("g-old"), "{text}");
    // Someone who has left sees none of the games they weren't in.
    sqlx::query("DELETE FROM playgroup_members WHERE id = 'm-a'").execute(&pool).await.unwrap();
    assert!(!history(a_session.clone()).await.contains("g-group"), "after leaving");
    let (err, text) = call(&app, &a_key, "list_games", json!({"playgroup": "pg-1"})).await;
    assert!(err && !text.contains("g-group"), "{text}");
}

/// A stored change is applied for the account it belongs to, whatever its payload names: every
/// applier binds the owner again, so ids of someone else's rows find nothing.
#[tokio::test]
async fn a_change_naming_another_accounts_rows_changes_nothing_when_applied() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, _) = user(&pool, "bryan@example.com").await;
    let (b, b_session) = user(&pool, "someone@example.com").await;
    let (deck_id, _) = deck(&pool, &a, "Elf Ball").await;
    sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('box-a', ?, 'binder', 'Box A', 't')").bind(&a).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, container_id, created_at, updated_at) VALUES ('item-a', ?, 'p-o-sol', 3, 'box-a', 't', 't')").bind(&a).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('box-empty', ?, 'box', 'Empty', 't')").bind(&a).execute(&pool).await.unwrap();
    let wish = crate::plan::wants::add(&pool, &a, &crate::plan::wants::NewWant { name: "Sol Ring".into(), ..Default::default() }, "page", None).await.unwrap();
    let other = key(&app, &b_session, Some("mcp")).await;
    let (own_deck, _) = deck(&pool, &b, "Their own").await;
    let forged = [
        ("update_deck", json!({"deck_id": deck_id, "deck": "Elf Ball", "name": "Taken", "set_bracket": true, "bracket": 5})),
        ("update_deck", json!({"deck_id": deck_id, "deck": "Elf Ball", "set_box": true, "box_id": "box-a", "box": "Box A", "box_was": null})),
        ("update_deck", json!({"deck_id": own_deck, "deck": "Their own", "set_box": true, "box_id": "box-a", "box": "Box A", "box_was": null})),
        ("collect_deck", json!({"deck_id": deck_id, "deck": "Elf Ball", "same": "move", "copies": null, "plan": {}})),
        ("remove_wish", json!({"want_id": wish["id"], "name": "Sol Ring"})),
        ("remove_from_collection", json!({"name": "Sol Ring", "qty": 1, "from_id": "box-a", "from": "Box A", "rows": [{"id": "item-a", "qty": 1}]})),
        ("edit_copies", json!({"oracle_id": "o-sol", "name": "Sol Ring", "qty": 3, "container_id": "box-a", "container": "Box A", "proxy": true, "set_note": false, "set_price": false})),
        ("move_cards", json!({"oracle_id": "o-sol", "name": "Sol Ring", "qty": 1, "from_id": "box-a", "from": "Box A", "to_id": "box-a", "to": "Box A"})),
        ("delete_container", json!({"id": "box-empty", "was": "Empty", "said": "box"})),
    ];
    for (n, (kind, payload)) in forged.iter().enumerate() {
        let id = format!("forged-{n}");
        sqlx::query("INSERT INTO assistant_changes (id, owner_id, kind, summary, payload, via, created_at) VALUES (?, ?, ?, 'forged', ?, 'key', 'now')")
            .bind(&id)
            .bind(&b)
            .bind(*kind)
            .bind(payload.to_string())
            .execute(&pool)
            .await
            .unwrap();
        let (err, text) = call(&app, &other, "apply_change", json!({"id": id})).await;
        assert!(err && text.contains("Not applied"), "{kind} was applied to another account's rows: {text}");
    }
    let deck_now: (String, Option<i64>, Option<String>) = sqlx::query_as("SELECT name, bracket, container_id FROM decks WHERE id = ?").bind(&deck_id).fetch_one(&pool).await.unwrap();
    assert_eq!(deck_now, ("Elf Ball".to_string(), None, None));
    let linked: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM decks WHERE container_id IS NOT NULL").fetch_one(&pool).await.unwrap();
    assert_eq!(linked, 0, "no deck was linked to a box");
    let copies: Vec<(i64, bool, Option<String>)> = sqlx::query_as("SELECT qty, proxy, container_id FROM collection_items WHERE owner_id = ?").bind(&a).fetch_all(&pool).await.unwrap();
    assert_eq!(copies, [(3, false, Some("box-a".to_string()))]);
    let boxes: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM containers WHERE owner_id = ?").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(boxes, 2, "an empty box of theirs stays");
    let wishes: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM shopping_wants WHERE owner_id = ? AND retired_at IS NULL").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(wishes, 1);
}

#[tokio::test]
async fn proxies_move_on_their_own_and_tokens_that_share_a_name_are_found() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    // Two different Soldier tokens: the name resolves to the vigilance one, but the vanilla one's
    // printing (tmsh 3) is still a Soldier.
    for (oid, text, rank, pid, set) in [("o-soldier-v", "Vigilance", 1, "p-twar-3", "twar"), ("o-soldier", "", 50, "p-tmsh-3", "tmsh")] {
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, oracle_text, layout, edhrec_rank, default_printing, updated_at) VALUES (?, 'Soldier', 'Token Creature — Soldier', ?, 'token', ?, ?, 'now')")
            .bind(oid)
            .bind(text)
            .bind(rank)
            .bind(pid)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Soldier', ?)").bind(oid).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at) VALUES (?, ?, 'Soldier', ?, 'Tokens', '3', 'en', 'now')")
            .bind(pid)
            .bind(oid)
            .bind(set)
            .execute(&pool)
            .await
            .unwrap();
    }
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let mcp = key(&app, &a_session, Some("mcp")).await;
    sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('deck-box', ?, 'box', 'Deck Box', 'now')").bind(&a).execute(&pool).await.unwrap();
    let apply = |text: String| {
        let (app, mcp) = (app.clone(), mcp.clone());
        async move {
            let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
            assert!(!err, "{text}");
        }
    };
    let held = |card: &'static str| {
        let (pool, a) = (pool.clone(), a.clone());
        async move {
            sqlx::query_as::<_, (Option<String>, bool, i64)>(
                "SELECT i.container_id, i.proxy, SUM(i.qty) FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id
                 WHERE i.owner_id = ? AND p.name = ? GROUP BY 1, 2 ORDER BY 1, 2",
            )
            .bind(a)
            .bind(card)
            .fetch_all(&pool)
            .await
            .unwrap()
        }
    };

    // The vanilla Soldier's printing, by set and number, though the name means the other one.
    let (err, text) = call(&app, &mcp, "add_to_collection", json!({"card": "Soldier", "set": "tmsh", "number": "3"})).await;
    assert!(!err && text.contains("Tokens #3"), "{text}");
    apply(text).await;
    let soldier: String = sqlx::query_scalar("SELECT scryfall_id FROM collection_items WHERE owner_id = ?").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(soldier, "p-tmsh-3");
    let (err, text) = call(&app, &mcp, "list_card_printings", json!({"card": "Soldier"})).await;
    assert!(!err, "{text}");
    let listed: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(listed["total_printings"], 2, "{listed}");
    assert_eq!(listed["same_name_cards"].as_array().unwrap().len(), 2, "{listed}");
    assert_eq!(listed["owned_real"], 1, "{listed}");
    let (_, text) = call(&app, &mcp, "list_card_printings", json!({"card": "Sol Ring"})).await;
    assert!(!text.contains("same_name_cards"), "only when a name is shared: {text}");
    // And moved by name out of Loose.
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Soldier", "from": "Loose", "to": "Deck Box"})).await;
    assert!(!err && text.contains("from Loose (in no binder or box) to Deck Box"), "{text}");
    apply(text).await;
    assert_eq!(held("Soldier").await, [(Some("deck-box".to_string()), false, 1)]);
    let (err, text) = call(&app, &mcp, "set_condition", json!({"container": "Deck Box", "card": "Soldier", "condition": "LP"})).await;
    assert!(!err && text.contains("Mark 1 Soldier in Deck Box lightly played"), "{text}");

    // A loose real Sol Ring and a loose proxy: real copies go first, unless proxy picks.
    for proxy in [false, true] {
        let (err, text) = call(&app, &mcp, "add_to_collection", json!({"card": "Sol Ring", "proxy": proxy})).await;
        assert!(!err, "{text}");
        apply(text).await;
    }
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "qty": 2, "proxy": false, "from": "Loose", "to": "Deck Box"})).await;
    assert!(err && text.contains("holds 1 Sol Ring like that, not 2. It holds: 1 × TST #1, nonfoil, NM; 1 × TST #1, nonfoil, NM, proxy."), "{text}");
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "proxy": "yes", "from": "Loose", "to": "Deck Box"})).await;
    assert!(err && text.contains("proxy must be true"), "{text}");
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "proxy": true, "from": "Loose", "to": "Deck Box"})).await;
    assert!(!err && text.contains("Move 1 Sol Ring proxy from Loose"), "{text}");
    let staged_proxy = text;
    // Without proxy, the real copy goes first (staged now, applied after the proxy's move).
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "from": "Loose", "to": "Deck Box"})).await;
    assert!(!err && text.contains("Move 1 Sol Ring from Loose"), "{text}");
    let staged_any = text;
    apply(staged_proxy).await;
    assert_eq!(held("Sol Ring").await, [(None, false, 1), (Some("deck-box".to_string()), true, 1)], "the proxy moved, the real copy stayed");
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "proxy": true, "from": "Loose", "to": "Deck Box"})).await;
    assert!(err && text.contains("holds 0 Sol Ring like that, not 1. It holds: 1 × TST #1, nonfoil, NM."), "{text}");
    apply(staged_any).await;
    assert_eq!(held("Sol Ring").await, [(Some("deck-box".to_string()), false, 1), (Some("deck-box".to_string()), true, 1)]);

    // Part of a row moves as the same copies: what was paid, its currency, note and date added.
    sqlx::query(
        "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, purchase_price, purchase_currency, note, created_at, updated_at)
         SELECT 'item-paid', owner_id, scryfall_id, 3, 'LP', 2.5, 'EUR', 'from Ann', '2026-10-18T20:00:00Z', 't' FROM collection_items
          WHERE owner_id = ? AND proxy = 1",
    )
    .bind(&a)
    .execute(&pool)
    .await
    .unwrap();
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Sol Ring", "from": "Loose", "to": "Deck Box"})).await;
    assert!(!err, "{text}");
    apply(text).await;
    let paid: Vec<(Option<String>, i64, f64, String, String, String)> = sqlx::query_as(
        "SELECT container_id, qty, purchase_price, purchase_currency, note, created_at FROM collection_items WHERE owner_id = ? AND condition = 'LP' AND purchase_price IS NOT NULL ORDER BY 1",
    )
    .bind(&a)
    .fetch_all(&pool)
    .await
    .unwrap();
    let same = |container: Option<&str>, qty| (container.map(String::from), qty, 2.5, "EUR".to_string(), "from Ann".to_string(), "2026-10-18T20:00:00Z".to_string());
    assert_eq!(paid, [same(None, 2), same(Some("deck-box"), 1)]);
    sqlx::query("DELETE FROM collection_items WHERE purchase_price IS NOT NULL").execute(&pool).await.unwrap();

    // A move staged before same-named cards counted together still moves only its own card,
    // though the box holds more of another Soldier.
    // (The box already holds one near-mint vanilla Soldier; these ten are played.)
    for (id, pid, qty, condition) in [("item-vigilance", "p-twar-3", 1, "NM"), ("item-vanilla", "p-tmsh-3", 10, "MP")] {
        sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, container_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'deck-box', 't', 't')")
            .bind(id)
            .bind(&a)
            .bind(pid)
            .bind(qty)
            .bind(condition)
            .execute(&pool)
            .await
            .unwrap();
    }
    let old = json!({"oracle_id": "o-soldier-v", "name": "Soldier", "qty": 1, "from_id": "deck-box", "from": "Deck Box", "to_id": "", "to": "Loose (in no binder or box)"});
    sqlx::query("INSERT INTO assistant_changes (id, owner_id, kind, summary, payload, via, created_at) VALUES ('old-move', ?, 'move_cards', 'Move 1 Soldier', ?, 'key', 'now')")
        .bind(&a)
        .bind(old.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let (err, text) = call(&app, &mcp, "apply_change", json!({"id": "old-move"})).await;
    assert!(!err, "{text}");
    let loose: Vec<(String, i64)> =
        sqlx::query_as("SELECT scryfall_id, qty FROM collection_items WHERE owner_id = ? AND container_id IS NULL AND scryfall_id LIKE 'p-t%'").bind(&a).fetch_all(&pool).await.unwrap();
    assert_eq!(loose, [("p-twar-3".to_string(), 1)], "the vigilance Soldier it was staged for");

    // A playable card and a token with its name stay apart (Tarmogoyf and the Tarmogoyf token):
    // the token is added by its set and number, but taking "Goyf" out never touches the token.
    for (oid, layout, pid, set) in [("o-goyf", "normal", "p-goyf", "fra"), ("o-goyf-token", "token", "p-goyf-token", "tm3c")] {
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, layout, default_printing, updated_at) VALUES (?, 'Goyf', 'Creature — Lhurgoyf', ?, ?, 'now')")
            .bind(oid)
            .bind(layout)
            .bind(pid)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Goyf', ?)").bind(oid).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at) VALUES (?, ?, 'Goyf', ?, 'Set', '22', 'en', 'now')")
            .bind(pid)
            .bind(oid)
            .bind(set)
            .execute(&pool)
            .await
            .unwrap();
    }
    let (err, text) = call(&app, &mcp, "add_to_collection", json!({"card": "Goyf", "set": "tm3c", "number": "22", "container": "Deck Box"})).await;
    assert!(!err, "{text}");
    apply(text).await;
    let (err, text) = call(&app, &mcp, "remove_from_collection", json!({"card": "Goyf", "from": "Deck Box"})).await;
    assert!(err && text.contains("holds no Goyf"), "{text}");
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Goyf", "from": "Deck Box", "to": "Loose"})).await;
    assert!(err && text.contains("holds 0 Goyf"), "{text}");
    let (_, text) = call(&app, &mcp, "list_card_printings", json!({"card": "Goyf"})).await;
    let listed: Value = serde_json::from_str(&text).unwrap();
    assert_eq!((listed["total_printings"].as_i64(), listed["owned_real"].as_i64()), (Some(2), Some(0)), "the token isn't a Goyf owned: {listed}");
}

#[tokio::test]
async fn a_device_reports_its_build_and_only_its_owner_reads_it() {
    let (app, pool) = app().await;
    let (_, phone) = user(&pool, "bryan@example.com").await;
    let (other_id, other) = user(&pool, "other@example.com").await;
    let pixel = "Mozilla/5.0 (Linux; Android 16; Pixel 10 Pro Build/BD1A.250805.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/141.0.0.0 Mobile Safari/537.36";
    let req = Request::builder()
        .uri("/api/me")
        .header(header::AUTHORIZATION, format!("Bearer {phone}"))
        .header(header::USER_AGENT, pixel)
        .header(crate::client_builds::HEADER, "android/0.2.100 (100) web/638954329799 native/0123456789abcdef")
        .body(Body::empty())
        .unwrap();
    assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::OK);
    // A request with no session reports nothing, whatever it sends.
    let req = Request::builder().uri("/api/health").header(crate::client_builds::HEADER, "web/abc").body(Body::empty()).unwrap();
    app.clone().oneshot(req).await.unwrap();
    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM client_builds").fetch_one(&pool).await.unwrap();
    assert_eq!(rows, 1);

    let mcp = key(&app, &phone, Some("mcp")).await;
    let (err, text) = call(&app, &mcp, "list_devices", json!({})).await;
    assert!(!err, "{text}");
    let got: Value = serde_json::from_str(&text).unwrap();
    let d = &got["devices"][0];
    assert_eq!(
        (d["device"].as_str(), d["app"].as_str(), d["app_version"].as_str(), d["version_code"].as_i64(), d["web_build"].as_str(), d["native"].as_str()),
        (Some("Pixel 10 Pro (Android 16)"), Some("android"), Some("0.2.100"), Some(100), Some("638954329799"), Some("0123456789abcdef")),
        "{got}"
    );
    assert!(d["last_seen"].is_string() && d["build_since"].is_string(), "{got}");

    // Another account sees none of it.
    let theirs = key(&app, &other, Some("mcp")).await;
    let (err, text) = call(&app, &theirs, "list_devices", json!({})).await;
    assert!(!err && !text.contains("Pixel") && !text.contains("0.2.100"), "{text}");

    // An admin sees each account's latest on People.
    sqlx::query("UPDATE users SET is_admin = 1 WHERE id = ?").bind(&other_id).execute(&pool).await.unwrap();
    let (status, list) = send(&app, Method::GET, "/api/admin/users", Some(&other), None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let row = list.as_array().unwrap().iter().find(|u| u["email"] == "bryan@example.com").unwrap();
    assert_eq!((row["last_client"].as_str(), row["last_client_device"].as_str()), (Some("android/0.2.100 (100) web/638954329799 native/0123456789abcdef"), Some("Pixel 10 Pro (Android 16)")), "{row}");
    let mine = list.as_array().unwrap().iter().find(|u| u["email"] == "other@example.com").unwrap();
    assert!(mine["last_client"].is_null(), "{mine}");
}

/// Special printings through `add_to_collection` (Codex review of #146): a surge-foil-only
/// printing is foil unless said, a real regular copy of it is refused, and a proxy of it may be
/// regular, as the scanner files a regular proxy.
#[tokio::test]
async fn add_to_collection_follows_a_printings_finishes_but_not_for_proxies() {
    let (app, pool) = app().await;
    sqlx::query("INSERT INTO cards (oracle_id, name, type_line, default_printing, updated_at) VALUES ('o-crypt', 'Blood Crypt', 'Land', 'p-trk-489', 'now')").execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Blood Crypt', 'o-crypt')").execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, promo_types, frame_effects, border_color, full_art, updated_at)
         VALUES ('p-trk-489', 'o-crypt', 'Blood Crypt', 'trk', 'Star Trek', '489', 'en', '[\"foil\"]', '[\"surgefoil\",\"universesbeyond\"]', '[\"showcase\"]', 'black', 1, 'now')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (a, a_session) = user(&pool, "bryan@example.com").await;
    let mcp = key(&app, &a_session, Some("mcp")).await;
    // No finish: its only one, foil, named as the special printing it is.
    let (err, text) = call(&app, &mcp, "add_to_collection", json!({"card": "Blood Crypt", "set": "trk", "number": "489"})).await;
    assert!(!err && text.contains("Star Trek #489, foil, Surge foil, Showcase, Full art"), "{text}");
    // A real regular copy of a foil-only printing doesn't exist.
    let (err, text) = call(&app, &mcp, "add_to_collection", json!({"card": "Blood Crypt", "set": "trk", "number": "489", "finish": "nonfoil"})).await;
    assert!(err && text.contains("doesn't come in nonfoil; it comes in foil"), "{text}");
    // A proxy of it can be regular, said or not.
    for args in [json!({"card": "Blood Crypt", "set": "trk", "number": "489", "proxy": true, "finish": "nonfoil"}), json!({"card": "Blood Crypt", "set": "trk", "number": "489", "proxy": true})] {
        let (err, text) = call(&app, &mcp, "add_to_collection", args).await;
        assert!(!err && text.contains("Add 1 Blood Crypt proxy (Star Trek #489"), "{text}");
        let (err, text) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
        assert!(!err, "{text}");
    }
    let rows: Vec<(String, bool, i64)> = sqlx::query_as("SELECT finish, proxy, qty FROM collection_items WHERE owner_id = ?").bind(&a).fetch_all(&pool).await.unwrap();
    assert_eq!(rows, vec![("nonfoil".to_string(), true, 2)]);
}

/// A deck's swappable spares through the MCP: `move_cards` with `to_deck_spares` stages, the
/// apply makes and links the deck's box for them and keeps what the card swaps for, `get_deck`
/// lists them apart from the list, and `list_collection_cards` marks the copies.
#[tokio::test]
async fn move_cards_puts_a_card_in_a_decks_swappable_spares() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, session) = user(&pool, "bryan@example.com").await;
    let deck = my_deck(&pool, &a).await;
    sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('binder', ?, 'binder', 'Trade Binder', 'now')").bind(&a).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, container_id, created_at, updated_at) VALUES ('sig', ?, 'p-o-sig', 2, 'binder', 'now', 'now')")
        .bind(&a)
        .execute(&pool)
        .await
        .unwrap();
    let mcp = key(&app, &session, Some("mcp")).await;

    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Arcane Signet", "from": "Trade Binder", "to": "Trade Binder", "to_deck_spares": "Elf Ball"})).await;
    assert!(err && text.contains("not both"), "{text}");
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Arcane Signet", "from": "Trade Binder", "to": "Loose", "swaps_for": "Sol Ring"})).await;
    assert!(err && text.contains("go with to_deck_spares"), "{text}");
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Arcane Signet", "from_deck_spares": "Elf Ball", "to": "Loose"})).await;
    assert!(err && text.contains("has no swappable spares yet"), "{text}");
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Arcane Signet", "from": "Trade Binder", "to_deck_spares": "elf ball", "swaps_for": "sol ring", "bracket": 4})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Move 1 Arcane Signet from Trade Binder to Elf Ball's swappable spares (a new box, Elf Ball swap bag, linked to the deck), to come in for Sol Ring at Bracket 4"), "{text}");
    let linked: Option<String> = sqlx::query_scalar("SELECT spares_container_id FROM decks WHERE id = ?").bind(&deck).fetch_one(&pool).await.unwrap();
    assert_eq!(linked, None, "nothing changes before it's applied");
    let (err, applied) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{applied}");

    let spares: String = sqlx::query_scalar("SELECT spares_container_id FROM decks WHERE id = ?").bind(&deck).fetch_one(&pool).await.unwrap();
    let held: Vec<(String, i64)> = sqlx::query_as("SELECT container_id, qty FROM collection_items WHERE owner_id = ? ORDER BY container_id = 'binder'").bind(&a).fetch_all(&pool).await.unwrap();
    assert_eq!(held, [(spares.clone(), 1), ("binder".to_string(), 1)]);
    let (err, text) = call(&app, &mcp, "get_deck", json!({"deck": "Elf Ball"})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Cards (commander and main): 3."), "the spare isn't in the list: {text}");
    assert!(text.contains("Swappable spares (in the deck box, outside the 100; not counted in the list or its checks): 1 copies, kept as \"Elf Ball swap bag\":"), "{text}");
    assert!(text.contains("- 1 Arcane Signet: for Sol Ring at Bracket 4 [their note]"), "{text}");
    let (err, text) = call(&app, &mcp, "list_collection_cards", json!({"query": "signet", "detail": "summary"})).await;
    assert!(!err, "{text}");
    let rows: Value = serde_json::from_str(&text).unwrap();
    let marks: Vec<Value> = rows["items"].as_array().unwrap().iter().map(|r| r["spares_of_deck"].clone()).collect();
    assert_eq!(marks, [json!("Elf Ball"), Value::Null], "{rows}");
    let (_, outside) = call(&app, &mcp, "list_collection_cards", json!({"query": "signet", "outside_decks": true})).await;
    let outside: Value = serde_json::from_str(&outside).unwrap();
    assert_eq!(outside["total_rows"], 1, "{outside}");

    // A second move goes to the same box; taking one back out works by the deck's name.
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Arcane Signet", "from": "Trade Binder", "to_deck_spares": "Elf Ball"})).await;
    assert!(!err && text.contains("to Elf Ball's swappable spares (Elf Ball swap bag, in its deck box)"), "{text}");
    let (err, applied) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{applied}");
    // Staged out of the spares, then the deck keeps its spares elsewhere: the apply refuses.
    let (err, stale) = call(&app, &mcp, "move_cards", json!({"card": "Arcane Signet", "from_deck_spares": "Elf Ball", "to": "Trade Binder"})).await;
    assert!(!err, "{stale}");
    sqlx::query("UPDATE decks SET spares_container_id = 'binder' WHERE id = ?").bind(&deck).execute(&pool).await.unwrap();
    let (err, refused) = call(&app, &mcp, "apply_change", json!({"id": change_id(&stale)})).await;
    assert!(err && refused.contains("kept somewhere else now"), "{refused}");
    sqlx::query("UPDATE decks SET spares_container_id = ? WHERE id = ?").bind(&spares).bind(&deck).execute(&pool).await.unwrap();
    let (err, text) = call(&app, &mcp, "move_cards", json!({"card": "Arcane Signet", "from_deck_spares": "Elf Ball", "to": "Trade Binder"})).await;
    assert!(!err, "{text}");
    let (err, applied) = call(&app, &mcp, "apply_change", json!({"id": change_id(&text)})).await;
    assert!(!err, "{applied}");
    let in_spares: i64 = sqlx::query_scalar("SELECT SUM(qty) FROM collection_items WHERE container_id = ?").bind(&spares).fetch_one(&pool).await.unwrap();
    assert_eq!(in_spares, 1);
    let boxes: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM containers WHERE owner_id = ?").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(boxes, 2, "one spares box, made once");
}

#[tokio::test]
async fn scan_diagnostics_are_read_by_their_owner_with_images() {
    use base64::Engine as _;
    let (app, pool) = app().await;
    let (me, session) = user(&pool, "bryan@example.com").await;
    let (_, other) = user(&pool, "other@example.com").await;
    let jpeg: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 16, b'J', b'F', b'I', b'F', 0, 1, 2, 3, 0xFF, 0xD9];
    let b64 = base64::engine::general_purpose::STANDARD.encode(jpeg);
    let body = json!({"outcome": "picked", "card_name": "Arcane Signet", "engine": "mlkit",
        "camera": {"label": "camera2 0, facing back", "width": 2160, "height": 3840},
        "detail": {"reasons": ["picked"]},
        "images": [{"name": "strip", "image": b64, "width": 9, "height": 2}]});
    let (status, made) = send(&app, Method::POST, "/api/scan/diagnostics", Some(&session), Some(body)).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let id = made["id"].as_str().unwrap();

    let mine = key(&app, &session, Some("mcp")).await;
    let (err, listed) = call(&app, &mine, "list_scan_diagnostics", json!({})).await;
    assert!(!err, "{listed}");
    let listed: Value = serde_json::from_str(&listed).unwrap();
    assert_eq!(listed["count"], 1);
    assert_eq!(listed["items"][0]["id"], id);
    assert_eq!(listed["items"][0]["images"], json!(["strip"]));

    let (err, one) = call(&app, &mine, "get_scan_diagnostic", json!({"id": id})).await;
    assert!(!err, "{one}");
    let one: Value = serde_json::from_str(&one).unwrap();
    assert_eq!(one["camera"]["label"], "camera2 0, facing back");
    assert_eq!(one["images"][0]["name"], "strip");

    // The image comes back as MCP image content, or as base64 text.
    let (status, r) = send(&app, Method::POST, "/mcp", Some(&mine), Some(rpc("tools/call", json!({"name": "get_scan_diagnostic", "arguments": {"id": id, "image": "strip"}})))).await;
    assert_eq!(status, StatusCode::OK, "{r}");
    assert_eq!(r["result"]["isError"], false);
    assert_eq!(r["result"]["content"][1]["type"], "image");
    assert_eq!(r["result"]["content"][1]["mimeType"], "image/jpeg");
    assert_eq!(base64::engine::general_purpose::STANDARD.decode(r["result"]["content"][1]["data"].as_str().unwrap()).unwrap(), jpeg);
    let (err, text) = call(&app, &mine, "get_scan_diagnostic", json!({"id": id, "image": "strip", "encoding": "base64"})).await;
    assert!(!err, "{text}");
    let text: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(base64::engine::general_purpose::STANDARD.decode(text["base64"].as_str().unwrap()).unwrap(), jpeg);
    let (err, _) = call(&app, &mine, "get_scan_diagnostic", json!({"id": id, "image": "card"})).await;
    assert!(err, "an image the record doesn't have");

    // Someone else's tools see none of it.
    let theirs = key(&app, &other, Some("mcp")).await;
    let (_, listed) = call(&app, &theirs, "list_scan_diagnostics", json!({})).await;
    assert_eq!(serde_json::from_str::<Value>(&listed).unwrap()["count"], 0);
    let (err, _) = call(&app, &theirs, "get_scan_diagnostic", json!({"id": id})).await;
    assert!(err);
    let (err, _) = call(&app, &theirs, "get_scan_diagnostic", json!({"id": id, "image": "strip"})).await;
    assert!(err);
    crate::scan_diagnostics::remove_owner_files(&std::env::temp_dir(), &me);
}

#[tokio::test]
async fn scan_timings_are_summarised_for_their_owner_only() {
    let (app, pool) = app().await;
    let (_, session) = user(&pool, "bryan@example.com").await;
    let (_, other) = user(&pool, "other@example.com").await;
    for (rule, ms, mode) in [("leads", 700, "printing"), ("sure", 300, "printing"), ("title", 2100, "identity")] {
        let body = json!({"outcome": "filed", "rule": rule, "mode": mode, "ms": ms, "frames": 2, "top": 0.71, "lead": 0.12,
            "printing": if mode == "printing" { json!("collector") } else { Value::Null }, "printing_ms": 800, "camera": "2160×3840", "embed": "none"});
        let (status, made) = send(&app, Method::POST, "/api/scan/diagnostics/timings", Some(&session), Some(body)).await;
        assert_eq!(status, StatusCode::OK, "{made}");
    }
    let mine = key(&app, &session, Some("mcp")).await;
    let (err, text) = call(&app, &mine, "get_scan_timings", json!({})).await;
    assert!(!err, "{text}");
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["count"], 3);
    assert_eq!(s["settled"]["median_ms"], 700);
    assert_eq!(s["rules"].as_array().unwrap().len(), 3);
    assert_eq!(s["printings"][0]["printing"], "collector");
    assert_eq!(s["printings"][0]["count"], 2);
    assert_eq!(s["items"].as_array().unwrap().len(), 3);
    assert!(s["next_cursor"].is_null());
    // The list of struggle records counts them too.
    let (_, listed) = call(&app, &mine, "list_scan_diagnostics", json!({})).await;
    assert_eq!(serde_json::from_str::<Value>(&listed).unwrap()["timings"], 3);
    // Filtered, and paged.
    let (_, text) = call(&app, &mine, "get_scan_timings", json!({"mode": "identity"})).await;
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["count"], 1);
    assert_eq!(s["rules"][0]["rule"], "title");
    let (_, text) = call(&app, &mine, "get_scan_timings", json!({"limit": 2})).await;
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["items"].as_array().unwrap().len(), 2);
    let (_, text) = call(&app, &mine, "get_scan_timings", json!({"limit": 2, "cursor": s["next_cursor"]})).await;
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["items"].as_array().unwrap().len(), 1);
    let (err, _) = call(&app, &mine, "get_scan_timings", json!({"mode": "deck"})).await;
    assert!(err);

    // Someone else's tools see none of it.
    let theirs = key(&app, &other, Some("mcp")).await;
    let (err, text) = call(&app, &theirs, "get_scan_timings", json!({})).await;
    assert!(!err, "{text}");
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["count"], 0);
    assert_eq!(s["kept"], 0);
}

#[tokio::test]
async fn scan_photos_are_described_to_their_owner_only() {
    let (app, pool) = app().await;
    let (me, session) = user(&pool, "bryan@example.com").await;
    let (_, other) = user(&pool, "other@example.com").await;
    let jpeg = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [0xFF, 0xD8, 0xFF, 0xD9]);
    for (kind, source) in [("unconfirmed", "native"), ("unconfirmed", "native"), ("added", "browser")] {
        let body = json!({"image": jpeg, "kind": kind, "guess_name": "Sol Ring", "method": "art", "score": 0.8, "rule": "leads", "lead": 0.12, "source": source, "mode": "printing",
            "crops": [{"name": "card", "image": jpeg, "width": 786, "height": 1100}], "shared": true});
        let (status, made) = send(&app, Method::POST, "/api/scan/samples", Some(&session), Some(body)).await;
        assert_eq!(status, StatusCode::OK, "{made}");
    }
    let mine = key(&app, &session, Some("mcp")).await;
    let (err, text) = call(&app, &mine, "get_scan_photos", json!({})).await;
    assert!(!err, "{text}");
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["count"], 3);
    assert_eq!(s["kinds"][0], json!({"name": "unconfirmed", "photos": 2, "bytes": 16}));
    assert_eq!(s["sources"][0]["name"], "native");
    assert_eq!(s["crops"][0], json!({"name": "card", "photos": 3, "bytes": 12}));
    assert_eq!(s["keep"], crate::scan_samples::INVITED.photos);
    assert_eq!(s["newest"].as_array().unwrap().len(), 3);
    assert_eq!(s["newest"][0]["rule"], "leads");
    assert!(s["newest"][0].get("image").is_none());
    let (_, text) = call(&app, &mine, "get_scan_photos", json!({"newest": 1})).await;
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["newest"].as_array().unwrap().len(), 1);
    let (err, _) = call(&app, &mine, "get_scan_photos", json!({"newest": 50})).await;
    assert!(err);

    // Someone else's tools see none of them.
    let theirs = key(&app, &other, Some("mcp")).await;
    let (err, text) = call(&app, &theirs, "get_scan_photos", json!({})).await;
    assert!(!err, "{text}");
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["count"], 0);
    assert_eq!(s["newest"], json!([]));
    crate::scan_samples::remove_owner_files(&std::env::temp_dir(), &me);
}

#[tokio::test]
async fn scan_speed_tests_are_read_by_their_owner_only() {
    let (app, pool) = app().await;
    let (_, session) = user(&pool, "bryan@example.com").await;
    let (_, other) = user(&pool, "other@example.com").await;
    for (yours, faster) in [(150.0, Some(50.0)), (140.0, None), (130.0, Some(45.0))] {
        let (status, made) = send(&app, Method::POST, "/api/scan/speed-tests", Some(&session), Some(crate::scan_speed::tests::report(yours, faster))).await;
        assert_eq!(status, StatusCode::OK, "{made}");
    }
    let mine = key(&app, &session, Some("mcp")).await;
    let (err, text) = call(&app, &mine, "get_scan_speed_tests", json!({})).await;
    assert!(!err, "{text}");
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["count"], 3);
    let items = s["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["frame_ms"], 130.0, "newest first");
    assert_eq!(items[0]["fast_ms"], 45.0);
    assert_eq!(items[0]["device"], "Pixel 10 Pro, Android 16, Chrome 142");
    assert_eq!(items[0]["report"]["configs"][0]["stats"]["tracked"]["p90"], 150.0);
    assert_eq!(items[0]["report"]["env"]["webgpu"]["f16"], true);
    // The per-frame times only when asked.
    assert!(items[0]["report"]["configs"][0].get("frames").is_none());
    assert!(s["next_cursor"].is_null());
    let (_, text) = call(&app, &mine, "get_scan_speed_tests", json!({"frames": true, "limit": 1})).await;
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["items"][0]["report"]["configs"][0]["frames"][0]["fresh"], true);
    // Paged.
    let (_, text) = call(&app, &mine, "get_scan_speed_tests", json!({"limit": 2})).await;
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["items"].as_array().unwrap().len(), 2);
    let (_, text) = call(&app, &mine, "get_scan_speed_tests", json!({"limit": 2, "cursor": s["next_cursor"]})).await;
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["items"].as_array().unwrap().len(), 1);
    assert_eq!(s["items"][0]["frame_ms"], 150.0);
    let (err, _) = call(&app, &mine, "get_scan_speed_tests", json!({"limit": 50})).await;
    assert!(err);

    // Someone else's tools see none of them.
    let theirs = key(&app, &other, Some("mcp")).await;
    let (err, text) = call(&app, &theirs, "get_scan_speed_tests", json!({})).await;
    assert!(!err, "{text}");
    let s: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(s["count"], 0);
    assert_eq!(s["items"], json!([]));
}

#[tokio::test]
async fn mythic_import_stages_only_then_applies_with_owner_isolation() {
    let (app, pool) = app().await;
    let (owner, session) = user(&pool, "importer@example.com").await;
    let token = key(&app, &session, Some("mcp")).await;
    let request = json!({"export":{"me":{"id":1},"games":[{
        "id":123,"formatid":6,"started_at":"2026-10-01T12:00:00Z","ended_at":"2026-10-01T13:00:00Z",
        "winner":1,"players":[{"id":1,"firstname":"Importer","lifetotal":40}]
    }]}});
    let (err, preview) = call(&app, &token, "import_mythic_game", json!({"request":request,"preview_only":true})).await;
    assert!(!err && preview.contains("new"), "{preview}");
    let (err, answer) = call(&app, &token, "import_mythic_game", json!({"request":request,"op_id":"import-game-123"})).await;
    assert!(!err, "{answer}");
    let (err, again) = call(&app, &token, "import_mythic_game", json!({"request":request,"op_id":"import-game-123"})).await;
    assert!(!err && again.contains("Already staged"), "{again}");
    let change: String = sqlx::query_scalar("SELECT id FROM assistant_changes WHERE owner_id=?").bind(&owner).fetch_one(&pool).await.unwrap();
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM games").fetch_one(&pool).await.unwrap(), 0);
    let (_, other_session) = user(&pool, "other@example.com").await;
    let other = key(&app, &other_session, Some("mcp")).await;
    assert!(call(&app, &other, "apply_change", json!({"id":change})).await.0);
    let (err, result) = call(&app, &token, "apply_change", json!({"id":change})).await;
    assert!(!err, "{result}");
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM games WHERE created_by=?").bind(&owner).fetch_one(&pool).await.unwrap(), 1);
}

/// Whether a card will be printed again (8 Dec 2026): `get_cards`, `search_cards` and
/// `list_collection_cards` say whether it is on the Reserve List and give its printing history
/// (paper printings for play, first, last and announced), and the collection listing filters by
/// the Reserve List once the flags are loaded.
#[tokio::test]
async fn card_tools_say_the_reserve_list_and_the_printing_history() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    let (a, session) = user(&pool, "bryan@example.com").await;
    sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, created_at, updated_at) VALUES ('sol', ?1, 'p-o-sol', 1, 'now', 'now'), ('sig', ?1, 'p-o-sig', 1, 'now', 'now')")
        .bind(&a)
        .execute(&pool)
        .await
        .unwrap();
    let mcp = key(&app, &session, Some("mcp")).await;
    // Before an oracle import has read the flags, a filter by them can't be answered.
    let (err, text) = call(&app, &mcp, "list_collection_cards", json!({"reserved": true})).await;
    assert!(err && text.contains("isn't loaded"), "{text}");
    let (err, text) = call(&app, &mcp, "get_cards", json!({"names": ["Arcane Signet"]})).await;
    assert!(!err && text.contains("Reserve List: not loaded on this server yet."), "{text}");

    sqlx::query("INSERT INTO import_runs (id, kind, started_at, finished_at, rows, importer_version) VALUES ('r', 'oracle_cards', '2026-12-01T00:00:00Z', '2026-12-01T00:00:01Z', 4, 4)")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE cards SET reserved = (oracle_id = 'o-sol')").execute(&pool).await.unwrap();
    sqlx::query("UPDATE printings SET released_at = '2023-08-04', set_type = 'masters', digital = 0 WHERE scryfall_id = 'p-o-sol'").execute(&pool).await.unwrap();
    for (id, set, name, set_type, day, digital) in [
        ("p-sol-lea", "lea", "Limited Edition Alpha", "core", "1993-08-05", false),
        ("p-sol-next", "fdn", "Foundations", "expansion", "2099-01-01", false),
        ("p-sol-arena", "ha1", "Historic Anthology", "alchemy", "2025-01-01", true),
    ] {
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, set_type, digital, updated_at)
             VALUES (?, 'o-sol', 'Sol Ring', ?, ?, '1', 'en', ?, ?, ?, 'now')",
        )
        .bind(id)
        .bind(set)
        .bind(name)
        .bind(day)
        .bind(set_type)
        .bind(digital)
        .execute(&pool)
        .await
        .unwrap();
    }

    let (err, text) = call(&app, &mcp, "get_cards", json!({"names": ["Sol Ring", "Arcane Signet"]})).await;
    assert!(!err, "{text}");
    assert!(text.contains("Reserve List: yes. Wizards has promised never to reprint it."), "{text}");
    assert!(
        text.contains("Printings (paper, made for play): 2 paper printings in 2 sets; first Limited Edition Alpha (1993-08-05); last Test Set (2023-08-04); announced: Foundations (2099-01-01)."),
        "{text}"
    );
    assert!(text.contains("Reserve List: no."), "{text}");

    let (err, text) = call(&app, &mcp, "search_cards", json!({"query": "is:reserved"})).await;
    assert!(!err, "{text}");
    let found: Value = serde_json::from_str(&text).unwrap();
    let sol = &found["cards"][0];
    assert_eq!((sol["name"].as_str(), sol["reserved"].as_bool()), (Some("Sol Ring"), Some(true)), "{found}");
    assert_eq!(sol["printing_history"]["printings"], 2, "{found}");
    assert_eq!(sol["printing_history"]["first"]["set_code"], "lea", "{found}");
    assert_eq!(sol["printing_history"]["next"], json!({"set_code": "fdn", "set_name": "Foundations", "released_at": "2099-01-01"}), "{found}");

    let rows = |text: &str| -> Vec<(String, Value)> {
        let v: Value = serde_json::from_str(text).unwrap();
        v["items"].as_array().unwrap().iter().map(|r| (r["name"].as_str().unwrap_or("").to_string(), r["reserved"].clone())).collect()
    };
    let (err, text) = call(&app, &mcp, "list_collection_cards", json!({"reserved": true})).await;
    assert!(!err, "{text}");
    assert_eq!(rows(&text), [("Sol Ring".to_string(), json!(true))]);
    let full: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(full["items"][0]["printing_history"]["last"]["set_name"], "Test Set", "{full}");
    let (_, text) = call(&app, &mcp, "list_collection_cards", json!({"reserved": false})).await;
    assert_eq!(rows(&text), [("Arcane Signet".to_string(), json!(false))]);
    // A summary keeps the flag and leaves the history out.
    let (_, text) = call(&app, &mcp, "list_collection_cards", json!({"detail": "summary"})).await;
    let summary: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(summary["total_rows"], 2, "{summary}");
    assert!(summary["items"].as_array().unwrap().iter().all(|r| r.get("reserved").is_some() && r.get("printing_history").is_none()), "{summary}");
    let (err, text) = call(&app, &mcp, "list_collection_cards", json!({"reserved": "yes"})).await;
    assert!(err && text.contains("true or false"), "{text}");
}

/// `find_similar_cards` (28 Dec 2026): stand-ins for a card, for a deck, or cards that fit one,
/// with what they have free apart.
#[tokio::test]
async fn similar_cards_are_found_for_a_card_and_for_a_deck() {
    let (app, pool) = app().await;
    seed_cards(&pool).await;
    for (id, name) in [("o-llanowar", "Llanowar Elves"), ("o-mystic", "Elvish Mystic"), ("o-visionary", "Fyndhorn Elves")] {
        sqlx::query(
            "INSERT INTO cards (oracle_id, name, mana_cost, cmc, type_line, oracle_text, color_identity, power, toughness, legalities, default_printing, updated_at)
             VALUES (?1, ?2, '{G}', 1, 'Creature — Elf Druid', '{T}: Add {G}.', 'G', '1', '1', '{\"commander\":\"legal\"}', 'p-' || ?1, 'now')",
        )
        .bind(id)
        .bind(name)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES (?, ?)").bind(name).bind(id).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at) VALUES ('p-' || ?1, ?1, ?2, 'tst', 'Test Set', '2', 'en', 'now')")
            .bind(id)
            .bind(name)
            .execute(&pool)
            .await
            .unwrap();
    }
    let (a, session) = user(&pool, "bryan@example.com").await;
    let deck = my_deck(&pool, &a).await;
    let added = json!([{"oracle_id": "o-cmd", "name": "Test Commander", "qty": 1, "board": "commander"}, {"oracle_id": "o-llanowar", "name": "Llanowar Elves", "qty": 1, "board": "main"}]);
    sqlx::query("UPDATE deck_versions SET cards = ? WHERE deck_id = ?").bind(added.to_string()).bind(&deck).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, created_at, updated_at) VALUES ('m', ?, 'p-o-mystic', 1, 'now', 'now')").bind(&a).execute(&pool).await.unwrap();
    let mcp = key(&app, &session, Some("mcp")).await;
    let names = |rows: &Value| -> Vec<String> { rows.as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect() };

    let (err, text) = call(&app, &mcp, "find_similar_cards", json!({"card": "Llanowar Elves"})).await;
    assert!(!err, "{text}");
    let r: Value = serde_json::from_str(&text).unwrap();
    assert_eq!((names(&r["yours"]), names(&r["others"])[0].as_str()), (vec!["Elvish Mystic".to_string()], "Fyndhorn Elves"), "{r}");
    assert_eq!((r["yours"][0]["same_card"].as_bool(), r["yours"][0]["free"].as_i64(), r["yours"][0].get("printing_history")), (Some(true), Some(1), None), "{r}");

    // For the deck, what it already has is left out; on its own, the deck says what it is like.
    let (err, text) = call(&app, &mcp, "find_similar_cards", json!({"card": "Elvish Mystic", "deck": "Elf Ball"})).await;
    let r: Value = serde_json::from_str(&text).unwrap();
    assert!(!err && names(&r["yours"]).is_empty() && names(&r["others"]) == ["Fyndhorn Elves"], "{r}");
    let (err, text) = call(&app, &mcp, "find_similar_cards", json!({"deck": "Elf Ball"})).await;
    let r: Value = serde_json::from_str(&text).unwrap();
    assert!(!err && r["deck"] == "Elf Ball" && names(&r["yours"]) == ["Elvish Mystic"], "{r}");
    assert_eq!(r["yours"][0]["most_like"][0], "Llanowar Elves", "{r}");
    assert_eq!((r["bracket"].as_i64(), r["no_game_changers"].as_bool(), r["staples"].is_array()), (Some(2), Some(true), true), "{r}");
    assert_eq!((r["jobs"][1]["job"].as_str(), r["jobs"][1]["count"].as_i64(), r["whole_deck"].as_bool()), (Some("ramp"), Some(1), Some(false)), "{r}");
    assert_eq!(r["could_come_out"], json!([]), "too few cards to cut any: {r}");
    let (err, text) = call(&app, &mcp, "find_similar_cards", json!({"deck": "Elf Ball", "max_usd": 1})).await;
    let r: Value = serde_json::from_str(&text).unwrap();
    assert!(!err && names(&r["yours"]) == ["Elvish Mystic"] && names(&r["others"]).is_empty(), "no price to tell by: {r}");

    for (args, says) in [(json!({}), "a card, a deck"), (json!({"card": "Llanowar Elvs"}), "doesn't know"), (json!({"deck": "Nobody's"}), "not found"), (json!({"deck": "Elf Ball", "max_usd": 0}), "more than zero"), (json!({"card": "Llanowar Elves", "max_usd": 5}), "for a deck")] {
        let (err, text) = call(&app, &mcp, "find_similar_cards", args).await;
        assert!(err && text.contains(says), "{text}");
    }
}
