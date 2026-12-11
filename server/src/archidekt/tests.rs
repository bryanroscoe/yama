use super::*;
use crate::config::Config;
use crate::testutil::{config, send, user};
use axum::http::{Method, StatusCode};
use axum::routing::patch;
use std::sync::{Arc, Mutex};

const SECRET: &str = "0123456789abcdef0123456789abcdef";

/// What the stand-in Archidekt saw and holds.
#[derive(Default)]
struct Fake {
    logins: Vec<Value>,
    refreshes: usize,
    lookups: Vec<String>,
    created: Vec<Value>,
    categories: Vec<Value>,
    patches: Vec<(i64, Value)>,
    renames: Vec<(i64, Value)>,
    /// Deck id → relation ids it holds.
    decks: HashMap<i64, Vec<i64>>,
    /// Refresh tokens it still takes.
    live_refresh: HashSet<String>,
}

type Shared = Arc<Mutex<Fake>>;

/// Archidekt's card ids, by Scryfall id: it lacks "sol-unknown", and has "sol-old".
fn archidekt_card(uid: &str) -> Option<i64> {
    match uid {
        "cmdr-1" => Some(101),
        "sol-old" => Some(202),
        "forest-1" => Some(303),
        "bolt-1" => Some(404),
        _ => None,
    }
}

fn authed(headers: &axum::http::HeaderMap) -> bool {
    headers.get("authorization").and_then(|v| v.to_str().ok()) == Some("JWT access-1")
}

async fn fake() -> (String, Shared) {
    let shared: Shared = Arc::default();
    shared.lock().unwrap().live_refresh.insert("refresh-1".into());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let s = shared.clone();
    let app = axum::Router::new()
        .route(
            "/rest-auth/login/",
            post({
                let s = s.clone();
                move |Json(b): Json<Value>| {
                    let s = s.clone();
                    async move {
                    s.lock().unwrap().logins.push(b.clone());
                    if b["password"] == "right" {
                        (StatusCode::OK, Json(json!({"access_token": "access-1", "refresh_token": "refresh-1", "user": {"id": 9, "username": "bryan"}})))
                    } else {
                        (StatusCode::BAD_REQUEST, Json(json!({"non_field_errors": ["Unable to log in with provided credentials."]})))
                    }
                    }
                }
            }),
        )
        .route(
            "/rest-auth/token/refresh/",
            post({
                let s = s.clone();
                move |Json(b): Json<Value>| {
                    let s = s.clone();
                    async move {
                    let mut f = s.lock().unwrap();
                    f.refreshes += 1;
                    if f.live_refresh.contains(b["refresh"].as_str().unwrap_or("")) {
                        (StatusCode::OK, Json(json!({"access": "access-1"})))
                    } else {
                        (StatusCode::UNAUTHORIZED, Json(json!({"detail": "Token is invalid or expired"})))
                    }
                    }
                }
            }),
        )
        .route(
            "/cards/v2/",
            get({
                let s = s.clone();
                move |headers: axum::http::HeaderMap, axum::extract::Query(q): axum::extract::Query<HashMap<String, String>>| {
                    let s = s.clone();
                    async move {
                    assert!(authed(&headers));
                    let uids = q.get("uids").cloned().unwrap_or_default();
                    s.lock().unwrap().lookups.push(uids.clone());
                    let results: Vec<Value> = uids.split(',').filter_map(|u| archidekt_card(u).map(|id| json!({"id": id, "uid": u}))).collect();
                    Json(json!({"count": results.len(), "next": null, "results": results}))
                    }
                }
            }),
        )
        .route(
            "/decks/v2/",
            post({
                let s = s.clone();
                move |headers: axum::http::HeaderMap, Json(b): Json<Value>| {
                    let s = s.clone();
                    async move {
                    assert!(authed(&headers));
                    let mut f = s.lock().unwrap();
                    f.created.push(b);
                    let id = 5000 + f.created.len() as i64;
                    f.decks.insert(id, vec![]);
                    (StatusCode::CREATED, Json(json!({"id": id})))
                    }
                }
            }),
        )
        .route(
            "/decks/{id}/",
            get({
                let s = s.clone();
                move |headers: axum::http::HeaderMap, Path(id): Path<i64>| {
                    let s = s.clone();
                    async move {
                    assert!(authed(&headers));
                    let f = s.lock().unwrap();
                    match f.decks.get(&id) {
                        Some(rels) => (
                            StatusCode::OK,
                            Json(json!({
                                "id": id,
                                "cards": rels.iter().map(|r| json!({"id": r, "quantity": 1})).collect::<Vec<_>>(),
                                "categories": [{"name": "Maybeboard", "isPremier": false, "includedInDeck": false}],
                            })),
                        ),
                        None => (StatusCode::NOT_FOUND, Json(json!({"detail": "Not found."}))),
                    }
                    }
                }
            }),
        )
        .route(
            "/decks/createCategory/",
            post({
                let s = s.clone();
                move |Json(b): Json<Value>| {
                    let s = s.clone();
                    async move {
                    s.lock().unwrap().categories.push(b);
                    Json(json!({"id": 1}))
                    }
                }
            }),
        )
        .route(
            "/decks/{id}/modifyCards/v2/",
            patch({
                let s = s.clone();
                move |headers: axum::http::HeaderMap, Path(id): Path<i64>, Json(b): Json<Value>| {
                    let s = s.clone();
                    async move {
                    assert!(authed(&headers));
                    let mut f = s.lock().unwrap();
                    let mut rels = f.decks.get(&id).cloned().unwrap_or_default();
                    for c in b["cards"].as_array().unwrap() {
                        match c["action"].as_str().unwrap() {
                            "remove" => rels.retain(|r| Some(*r) != c["deckRelationId"].as_i64()),
                            "add" => rels.push(c["cardid"].as_i64().unwrap() * 10),
                            other => panic!("unexpected action {other}"),
                        }
                    }
                    f.decks.insert(id, rels);
                    f.patches.push((id, b));
                    Json(json!({"add": [], "createdCategories": []}))
                    }
                }
            }),
        )
        .route(
            "/decks/{id}/update/",
            patch({
                let s = s.clone();
                move |Path(id): Path<i64>, Json(b): Json<Value>| {
                    let s = s.clone();
                    async move {
                    s.lock().unwrap().renames.push((id, b));
                    Json(json!({}))
                    }
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, shared)
}

async fn app_with(api: Option<String>, secret: bool) -> (axum::Router, SqlitePool) {
    let mut cfg: Config = config();
    cfg.archidekt_api = api;
    if secret {
        cfg.advisor.key_secret = Some(SECRET.into());
    }
    let st = crate::testutil::state_with(cfg, crate::db::test_pool().await).await;
    let pool = st.pool.clone();
    (crate::routes::app(st), pool)
}

async fn card(pool: &SqlitePool, oracle: &str, name: &str, type_line: &str, printings: &[(&str, &str, &str, &str)]) {
    sqlx::query("INSERT INTO cards (oracle_id, name, type_line, updated_at) VALUES (?, ?, ?, 'now')").bind(oracle).bind(name).bind(type_line).execute(pool).await.unwrap();
    for (id, set, number, released) in printings {
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, updated_at) VALUES (?, ?, ?, ?, 'Set', ?, 'en', ?, 'now')",
        )
        .bind(id)
        .bind(oracle)
        .bind(name)
        .bind(set)
        .bind(number)
        .bind(released)
        .execute(pool)
        .await
        .unwrap();
    }
}

/// A deck: a commander, Sol Ring at a printing Archidekt lacks, a Forest and an unknown card.
async fn deck(pool: &SqlitePool, owner: &str) -> String {
    card(pool, "o-cmdr", "Test Commander", "Legendary Creature — Elf", &[("cmdr-1", "cmd", "1", "2020-01-01")]).await;
    card(pool, "o-sol", "Sol Ring", "Artifact", &[("sol-unknown", "new", "7", "2026-01-01"), ("sol-old", "c13", "259", "2013-01-01")]).await;
    card(pool, "o-forest", "Forest", "Basic Land — Forest", &[("forest-1", "dmu", "281", "2022-01-01")]).await;
    card(pool, "o-mystery", "Mystery Card", "Instant", &[("mystery-1", "zzz", "1", "2022-01-01")]).await;
    let cards = vec![
        crate::decks::DeckCard { oracle_id: "o-cmdr".into(), name: "Test Commander".into(), qty: 1, board: Board::Commander },
        crate::decks::DeckCard { oracle_id: "o-sol".into(), name: "Sol Ring".into(), qty: 1, board: Board::Main },
        crate::decks::DeckCard { oracle_id: "o-forest".into(), name: "Forest".into(), qty: 30, board: Board::Main },
        crate::decks::DeckCard { oracle_id: "o-mystery".into(), name: "Mystery Card".into(), qty: 1, board: Board::Main },
    ];
    crate::decks::create_deck_with_cards(pool, owner, "Elves", None, cards).await.unwrap()
}

fn hints() -> Value {
    json!({"cards": [
        {"name": "Sol Ring", "board": "main", "set_code": "new", "collector_number": "7", "finish": "foil"},
        {"name": "Forest", "board": "main", "set_code": "DMU", "collector_number": "281", "finish": "nonfoil"},
    ]})
}

#[test]
fn a_sign_in_decrypts_only_for_its_own_account_and_secret() {
    let (ct, nonce) = encrypt(SECRET, "user-a", "refresh-1").unwrap();
    assert!(!ct.windows(9).any(|w| w == b"refresh-1"));
    assert_eq!(decrypt(SECRET, "user-a", &ct, &nonce).as_deref(), Some("refresh-1"));
    assert_eq!(decrypt(SECRET, "user-b", &ct, &nonce), None);
    assert_eq!(decrypt("another secret that is long enough!!", "user-a", &ct, &nonce), None);
    // Not the advisor's key: a ciphertext from there doesn't open here.
    let (advisor_ct, advisor_nonce) = crate::advisor::keys::encrypt(SECRET, "user-a", "refresh-1").unwrap();
    assert_eq!(decrypt(SECRET, "user-a", &advisor_ct, &advisor_nonce), None);
}

#[test]
fn main_deck_cards_go_by_their_main_type() {
    assert_eq!(type_category("Legendary Artifact Creature — Golem"), "Creature");
    assert_eq!(type_category("Basic Land — Forest"), "Land");
    assert_eq!(type_category("Artifact"), "Artifact");
    assert_eq!(type_category("Instant // Sorcery"), "Instant");
    assert_eq!(type_category("Kindred Enchantment — Elf"), "Enchantment");
    assert_eq!(type_category(""), "Other");
    assert_eq!(modifier(Some("foil")), "Foil");
    assert_eq!(modifier(Some("etched")), "Etched");
    assert_eq!(modifier(None), "Normal");
}

#[tokio::test]
async fn off_without_the_api_or_the_secret() {
    for (api, secret) in [(None, true), (Some("http://127.0.0.1:9".to_string()), false)] {
        let (app, pool) = app_with(api, secret).await;
        let (_, token) = user(&pool, "bryan@example.com").await;
        let (status, body) = send(&app, Method::GET, "/api/archidekt", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, json!({"available": false, "username": null}));
        let (status, _) = send(&app, Method::PUT, "/api/archidekt/account", Some(&token), Some(json!({"login": "a", "password": "b"}))).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }
    let (app, _) = app_with(None, true).await;
    let (status, _) = send(&app, Method::GET, "/api/archidekt", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn sign_in_send_update_and_sign_out() {
    let (base, fake) = fake().await;
    let (app, pool) = app_with(Some(base), true).await;
    let (me, token) = user(&pool, "bryan@example.com").await;
    let deck_id = deck(&pool, &me).await;
    let path = format!("/api/decks/{deck_id}/archidekt");

    // Not signed in to Archidekt yet.
    let (status, body) = send(&app, Method::POST, &path, Some(&token), Some(hints())).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");

    // A wrong password is refused, and nothing is kept.
    let (status, body) = send(&app, Method::PUT, "/api/archidekt/account", Some(&token), Some(json!({"login": "me@example.com", "password": "wrong"}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"].as_str().unwrap().contains("didn't accept"));
    assert_eq!(fake.lock().unwrap().logins[0]["email"], "me@example.com");
    let (status, body) = send(&app, Method::PUT, "/api/archidekt/account", Some(&token), Some(json!({"login": "bryan", "password": "right"}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"available": true, "username": "bryan"}));
    assert_eq!(fake.lock().unwrap().logins[1]["username"], "bryan");
    // The password isn't kept, and the token only encrypted.
    let (ct, nonce): (Vec<u8>, Vec<u8>) = sqlx::query_as("SELECT ciphertext, nonce FROM archidekt_accounts WHERE user_id = ?").bind(&me).fetch_one(&pool).await.unwrap();
    assert!(!ct.windows(5).any(|w| w == b"right") && !ct.windows(9).any(|w| w == b"refresh-1"));
    assert_eq!(decrypt(SECRET, &me, &ct, &nonce).as_deref(), Some("refresh-1"));

    // First send: a new unlisted Commander deck, with every card Archidekt has.
    let (status, body) = send(&app, Method::POST, &path, Some(&token), Some(hints())).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["result"], "created");
    assert_eq!(body["url"], "https://archidekt.com/decks/5001");
    assert_eq!(body["missing"], json!(["Mystery Card"]));
    {
        let f = fake.lock().unwrap();
        assert_eq!(f.created.len(), 1);
        assert_eq!(f.created[0]["name"], "Elves");
        assert_eq!(f.created[0]["deckFormat"], 3);
        assert_eq!((f.created[0]["private"].clone(), f.created[0]["unlisted"].clone()), (json!(false), json!(true)));
        // Sol Ring's own printing first; the older one only once Archidekt lacked it.
        assert!(f.lookups[0].contains("sol-unknown") && !f.lookups[0].contains("sol-old"), "{:?}", f.lookups);
        assert!(f.lookups[1].contains("sol-old"), "{:?}", f.lookups);
        // The commander's category is the command zone; no sideboard, so no Sideboard category.
        assert_eq!(f.categories.len(), 1);
        assert_eq!((f.categories[0]["name"].clone(), f.categories[0]["isPremier"].clone(), f.categories[0]["deck"].clone()), (json!("Commander"), json!(true), json!(5001)));
        let (id, patch) = &f.patches[0];
        assert_eq!(*id, 5001);
        let adds: Vec<(i64, i64, Value, String)> = patch["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| (c["cardid"].as_i64().unwrap(), c["modifications"]["quantity"].as_i64().unwrap(), c["categories"].clone(), c["modifications"]["modifier"].as_str().unwrap().to_string()))
            .collect();
        assert_eq!(
            adds,
            vec![
                (202, 1, json!(["Artifact"]), "Foil".to_string()),
                (101, 1, json!(["Commander"]), "Normal".to_string()),
                (303, 30, json!(["Land"]), "Normal".to_string()),
            ]
        );
    }

    // Unchanged: the same link, without asking Archidekt.
    let calls = fake.lock().unwrap().refreshes;
    let (status, body) = send(&app, Method::POST, &path, Some(&token), Some(hints())).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((body["result"].clone(), body["url"].clone()), (json!("unchanged"), json!("https://archidekt.com/decks/5001")));
    assert_eq!(fake.lock().unwrap().refreshes, calls);
    // Still says what Archidekt lacked.
    assert_eq!(body["missing"], json!(["Mystery Card"]));
    // A second send of the same deck while one is under way waits its turn.
    {
        let _first = Sending::start(&deck_id).unwrap();
        let (status, body) = send(&app, Method::POST, &path, Some(&token), Some(json!({"force": true}))).await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert!(Sending::start(&deck_id).is_err());
    }
    assert!(Sending::start(&deck_id).is_ok());

    // Changed (a printing): the same Archidekt deck, its old cards swapped for the new list.
    let mut changed = hints();
    changed["cards"][1]["finish"] = json!("foil");
    let (status, body) = send(&app, Method::POST, &path, Some(&token), Some(changed)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((body["result"].clone(), body["url"].clone()), (json!("updated"), json!("https://archidekt.com/decks/5001")));
    {
        let f = fake.lock().unwrap();
        assert_eq!(f.created.len(), 1);
        assert_eq!(f.renames, vec![(5001, json!({"name": "Elves"}))]);
        let (_, patch) = f.patches.last().unwrap();
        let removes = patch["cards"].as_array().unwrap().iter().filter(|c| c["action"] == "remove").count();
        assert_eq!(removes, 3);
        assert_eq!(f.decks[&5001].len(), 3);
    }

    // Deleted on Archidekt: the next send makes a new deck.
    fake.lock().unwrap().decks.clear();
    let (status, body) = send(&app, Method::POST, &path, Some(&token), Some(json!({"cards": [], "force": true}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((body["result"].clone(), body["url"].clone()), (json!("created"), json!("https://archidekt.com/decks/5002")));

    // Someone else's deck isn't theirs to send.
    let (other, other_token) = user(&pool, "friend@example.com").await;
    let (status, _) = send(&app, Method::POST, &path, Some(&other_token), Some(hints())).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM archidekt_decks WHERE user_id = ?").bind(&other).fetch_one(&pool).await.unwrap(), 0);

    // An expired sign-in is dropped, and the page asks again.
    fake.lock().unwrap().live_refresh.clear();
    let (status, body) = send(&app, Method::POST, &path, Some(&token), Some(json!({"force": true}))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(body["error"].as_str().unwrap().contains("Sign in to Archidekt again"));
    let (_, body) = send(&app, Method::GET, "/api/archidekt", Some(&token), None).await;
    assert_eq!(body["username"], Value::Null);

    // Signing in to the same Archidekt account again keeps the link: the same deck is updated.
    fake.lock().unwrap().live_refresh.insert("refresh-1".into());
    let (status, _) = send(&app, Method::PUT, "/api/archidekt/account", Some(&token), Some(json!({"login": "bryan", "password": "right"}))).await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = send(&app, Method::POST, &path, Some(&token), Some(json!({"force": true}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((body["result"].clone(), body["url"].clone()), (json!("updated"), json!("https://archidekt.com/decks/5002")));
    assert_eq!(fake.lock().unwrap().created.len(), 2);

    // Another Archidekt account's decks aren't reused: its sign-in drops them.
    sqlx::query("UPDATE archidekt_decks SET archidekt_uid = 'someone-else' WHERE user_id = ?").bind(&me).execute(&pool).await.unwrap();
    send(&app, Method::PUT, "/api/archidekt/account", Some(&token), Some(json!({"login": "bryan", "password": "right"}))).await;
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM archidekt_decks WHERE user_id = ?").bind(&me).fetch_one(&pool).await.unwrap(), 0);

    // Disconnecting removes the sign-in.
    let (status, body) = send(&app, Method::DELETE, "/api/archidekt/account", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["username"], Value::Null);
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM archidekt_accounts").fetch_one(&pool).await.unwrap(), 0);
}
