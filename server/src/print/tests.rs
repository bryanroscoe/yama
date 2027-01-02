use super::*;
use crate::testutil;
use axum::http::{Method, StatusCode};
use serde_json::json;

const SOL: &str = "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE";
const BACK: &str = "1LrVX0pUcye9n_0RtaDNVl2xPrQgn7CYf";
const PID: &str = "6f1c1a2e-0000-4000-8000-000000000001";
const ORACLE_SOL: &str = "00000000-0000-4000-8000-00000000501a";
const ORACLE_DELVER: &str = "00000000-0000-4000-8000-0000000de1e7";
const ORACLE_TREASURE: &str = "00000000-0000-4000-8000-00000000743a";
const PRINT_SOL: &str = "11111111-1111-4111-8111-111111111111";
const PRINT_SOL_C19: &str = "22222222-2222-4222-8222-222222222222";

fn doc() -> Value {
    json!({
        "cards": [
            {"id": "a", "name": "Sol Ring", "count": 4, "front": {"src": "mpc", "id": SOL, "name": "Sol Ring.png", "source": "Chilli", "dpi": 1200}},
            {"id": "b", "name": "Delver of Secrets", "count": 1, "backName": "Insectile Aberration", "front": {"src": "scryfall", "id": PRINT_SOL, "face": "front", "set": "tst", "number": "1"}, "back": null},
            {"id": "c", "name": "My Own Card", "count": 2, "front": {"src": "upload", "key": "a".repeat(64), "name": "IMG_2041 (my house).jpg"}, "bleed": 0}
        ],
        "back": {"src": "mpc", "id": BACK},
        "settings": {"page": "a4", "bleed": 1.5, "skip": [4], "guideColor": "#ff00aa"}
    })
}

async fn put(app: &axum::Router, token: &str, id: &str, body: Value) -> (StatusCode, Value) {
    testutil::send(app, Method::PUT, &format!("/api/print/projects/{id}"), Some(token), Some(body)).await
}

async fn share_req(app: &axum::Router, token: &str, body: Value) -> (StatusCode, Value) {
    testutil::send(app, Method::POST, &format!("/api/print/projects/{PID}/share"), Some(token), Some(body)).await
}

async fn profile_req(app: &axum::Router, token: &str, id: &str, body: Value) -> (StatusCode, Value) {
    testutil::send(app, Method::PUT, &format!("/api/print/profiles/{id}"), Some(token), Some(body)).await
}

#[test]
fn a_document_keeps_only_what_a_project_may_hold() {
    let mut d = doc();
    d["cards"][0]["extra"] = json!("dropped");
    d["cards"][0]["front"]["url"] = json!("https://evil.example/x.png");
    d["cards"][1]["colors"] = json!("G<script>U");
    d["cards"][1]["mv"] = json!(2.0);
    d["extra"] = json!(true);
    let (clean, copies) = clean_doc(&d).unwrap();
    assert_eq!(copies, 7);
    assert_eq!(clean["cards"][0], json!({"id": "a", "name": "Sol Ring", "count": 4, "front": {"src": "mpc", "id": SOL, "name": "Sol Ring.png", "source": "Chilli", "dpi": 1200}}));
    assert_eq!(clean["cards"][1]["colors"], "GU");
    assert_eq!(clean["cards"][1]["back"], Value::Null);
    assert_eq!(clean["cards"][2]["bleed"], 0.0);
    assert!(clean.get("extra").is_none());
    assert_eq!(clean["settings"]["skip"], json!([4]));

    // A picture Yama doesn't accept is dropped, not stored.
    for bad_image in [json!({"src": "mpc", "id": "short"}), json!({"src": "url", "id": "https://x"}), json!({"src": "upload", "key": "../etc"}), json!({"src": "scryfall", "id": "not-a-uuid"})] {
        let mut d = doc();
        d["cards"][0]["front"] = bad_image;
        assert_eq!(clean_doc(&d).unwrap().0["cards"][0]["front"], Value::Null);
    }
    // Malformed lines and settings are refused.
    for (path, v) in [
        ("count", json!(0)),
        ("count", json!(101)),
        ("name", json!("  ")),
        ("id", json!("has space")),
    ] {
        let mut d = doc();
        d["cards"][0][path] = v;
        assert!(clean_doc(&d).is_err(), "{path}");
    }
    let mut d = doc();
    d["cards"][1]["id"] = json!("a");
    assert!(clean_doc(&d).is_err(), "a line id used twice");
    for s in [json!({"page": {"nested": 1}}), json!({"page": "x".repeat(40)}), json!({"skip": [1, 9999]}), json!("letter")] {
        let mut d = doc();
        d["settings"] = s.clone();
        assert!(clean_doc(&d).is_err(), "{s}");
    }
    // Only Yama's own settings are kept: anything else (free text a public page would show) goes.
    let mut d = doc();
    d["settings"] = json!({"page": "a4", "bad key": 1, "ad": "https://spam.example", "dpi": 1200, "upscale": "ai"});
    assert_eq!(clean_doc(&d).unwrap().0["settings"], json!({"page": "a4", "dpi": 1200, "upscale": "ai"}));
    // A picture's quality facts, its holo stamp and whether it was picked by hand are kept.
    let mut d = doc();
    d["cards"][0]["front"] = json!({"src": "mpc", "id": SOL, "dpi": 800, "size": 1234, "tags": ["Upscaled Scan", "Upscaled Scan", "x".repeat(41)], "stamp": false, "picked": true});
    d["cards"][2]["front"]["dpi"] = json!(420);
    let clean = clean_doc(&d).unwrap().0;
    // Tags once each, each cut to 40 characters (as cleanTags in types.ts does).
    assert_eq!(clean["cards"][0]["front"], json!({"src": "mpc", "id": SOL, "dpi": 800, "size": 1234, "tags": ["Upscaled Scan", "x".repeat(40)], "stamp": false, "picked": true}));
    assert_eq!(clean["cards"][2]["front"]["dpi"], 420);
    let many: Vec<Value> = (0..=MAX_CARDS).map(|i| json!({"id": format!("c{i}"), "name": "Island", "count": 1})).collect();
    assert!(clean_doc(&json!({"cards": many})).is_err());
}

#[tokio::test]
async fn saves_reads_and_refuses_a_stale_copy() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "print@example.com").await;

    let (s, made) = put(&app, &token, PID, json!({"name": "  Sol Rings  ", "doc": doc(), "version": 0})).await;
    assert_eq!(s, StatusCode::OK, "{made}");
    assert_eq!(made["name"], "Sol Rings");
    assert_eq!(made["version"], 1);
    assert_eq!(made["copies"], 7);
    assert_eq!(made["visibility"], "private");
    assert_eq!(made["doc"]["cards"][0]["front"]["id"], SOL);

    // A retried first save makes it once and changes nothing; a different one under its id is refused.
    let (s, again) = put(&app, &token, PID, json!({"name": "Sol Rings", "doc": doc(), "version": 0})).await;
    assert_eq!(s, StatusCode::OK, "{again}");
    assert_eq!(again["version"], 1, "the replay finds the project as it was");
    let (s, other_first) = put(&app, &token, PID, json!({"name": "Something else", "doc": doc(), "version": 0})).await;
    assert_eq!(s, StatusCode::CONFLICT, "{other_first}");
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"].as_array().unwrap().len(), 1);
    assert_eq!(listed["projects"][0]["lines"], 3);
    assert_eq!(listed["projects"][0]["cover"]["name"], "Sol Ring");
    assert!(listed["projects"][0].get("doc").is_none(), "the list leaves the documents out");
    let version = again["version"].as_i64().unwrap();

    // An edit of the current version goes in; one made from an older copy is refused.
    let mut d = doc();
    d["cards"][0]["count"] = json!(1);
    let (s, saved) = put(&app, &token, PID, json!({"name": "Sol Rings", "doc": d, "version": version})).await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    assert_eq!(saved["version"], version + 1);
    assert_eq!(saved["copies"], 4);
    let (s, stale) = put(&app, &token, PID, json!({"name": "Old", "doc": doc(), "version": version})).await;
    assert_eq!(s, StatusCode::CONFLICT, "{stale}");
    let (_, now) = testutil::send(&app, Method::GET, &format!("/api/print/projects/{PID}"), Some(&token), None).await;
    assert_eq!(now["name"], "Sol Rings", "the newer work stands");

    // Someone else can't read, overwrite or delete it.
    let (_, other) = testutil::user(&pool, "other@example.com").await;
    let (s, _) = testutil::send(&app, Method::GET, &format!("/api/print/projects/{PID}"), Some(&other), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = put(&app, &other, PID, json!({"name": "Mine now", "doc": doc(), "version": 0})).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::DELETE, &format!("/api/print/projects/{PID}"), Some(&other), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = put(&app, &token, "short", json!({"doc": doc(), "version": 0})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    let (s, _) = testutil::send(&app, Method::DELETE, &format!("/api/print/projects/{PID}"), Some(&token), None).await;
    assert_eq!(s, StatusCode::OK);
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"], json!([]));
}

#[tokio::test]
async fn shares_by_link_and_publicly_without_saying_too_much() {
    let (app, pool) = testutil::app().await;
    let (owner, token) = testutil::user(&pool, "sharer@example.com").await;
    sqlx::query("UPDATE users SET handle = 'proxyfan' WHERE id = ?").bind(&owner).execute(&pool).await.unwrap();
    let mut d = doc();
    d["cards"][0]["name"] = json!("Sol Ring https://spam.example");
    d["cards"][0]["type"] = json!("Artifact https://spam.example");
    d["cards"][2]["name"] = json!("Pat Smith - 123 Main Street");
    d["cards"][0]["front"]["source"] = json!("Buy at https://spam.example");
    d["back"]["name"] = json!("Back from https://spam.example");
    d["cards"][2]["nameFromFile"] = json!(true);
    d["settings"]["profileId"] = json!("profile-home-1");
    let (s, _) = put(&app, &token, PID, json!({"name": "Visit https://spam.example now", "doc": d, "version": 0})).await;
    assert_eq!(s, StatusCode::OK);

    // Private: no link works.
    let (s, shared) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/share"), Some(&token), Some(json!({"visibility": "private"}))).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(shared["share_token"], Value::Null);

    let (_, shared) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/share"), Some(&token), Some(json!({"visibility": "link"}))).await;
    let link = shared["share_token"].as_str().unwrap().to_string();
    let (s, seen) = testutil::send(&app, Method::GET, &format!("/api/public/print/{link}"), None, None).await;
    assert_eq!(s, StatusCode::OK, "{seen}");
    assert_eq!(seen["handle"], "proxyfan");
    assert_eq!(seen["name"], "Visit https://spam.example now", "a link share keeps its links for the friends it was sent to");
    assert!(seen["doc"]["cards"][2]["front"].get("name").is_none(), "an upload's file name isn't shown");
    assert_eq!(seen["doc"]["cards"][2]["name"], "Custom card", "nor a card named after it");
    assert_eq!(seen["doc"]["cards"][2]["front"], Value::Null, "an upload isn't shared at all: its key would find it in another account's browser");
    assert_eq!(seen["doc"]["cards"][2]["ownPicture"], json!(["front"]));
    assert!(seen.get("id").is_none() && seen.get("owner_id").is_none());
    assert_eq!(seen["doc"]["settings"]["page"], "a4", "the sheet's settings are shared");
    assert!(seen["doc"]["settings"].get("profileId").is_none(), "the owner's profile isn't: its id would tie their shares together");

    // Public: listed on the profile, links taken out.
    let (_, shared) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/share"), Some(&token), Some(json!({"visibility": "public"}))).await;
    assert_eq!(shared["share_token"], link.as_str(), "the same link");
    let (_, seen) = testutil::send(&app, Method::GET, &format!("/api/public/print/{link}"), None, None).await;
    assert!(!seen["name"].as_str().unwrap().contains("https://"), "{}", seen["name"]);
    assert!(!seen["doc"]["cards"][0]["name"].as_str().unwrap().contains("https://"));
    assert!(!seen["doc"]["cards"][0]["front"]["source"].as_str().unwrap().contains("https://"), "a picture's source is filtered too");
    assert!(!seen["doc"]["back"]["name"].as_str().unwrap().contains("https://"), "and the card back's file name");
    assert_eq!(seen["doc"]["cards"][0]["front"]["id"], SOL, "its id is untouched");
    assert!(!seen["doc"]["cards"][0]["type"].as_str().unwrap().contains("https://"), "a card's type line is filtered too");
    assert_eq!(profile_projects(&pool, &owner).await.unwrap().len(), 1);

    // A new link ends the old one; private ends both.
    let (_, reset) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/share"), Some(&token), Some(json!({"visibility": "link", "reset_link": true}))).await;
    assert_ne!(reset["share_token"], link.as_str());
    let (s, _) = testutil::send(&app, Method::GET, &format!("/api/public/print/{link}"), None, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert!(profile_projects(&pool, &owner).await.unwrap().is_empty(), "a link share isn't listed");
    let new_link = reset["share_token"].as_str().unwrap().to_string();
    testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/share"), Some(&token), Some(json!({"visibility": "private"}))).await;
    let (s, _) = testutil::send(&app, Method::GET, &format!("/api/public/print/{new_link}"), None, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // A disabled account shares nothing.
    testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/share"), Some(&token), Some(json!({"visibility": "link"}))).await;
    sqlx::query("UPDATE users SET disabled_at = 'now' WHERE id = ?").bind(&owner).execute(&pool).await.unwrap();
    let (s, _) = testutil::send(&app, Method::GET, &format!("/api/public/print/{new_link}"), None, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::GET, "/api/public/print/..%2Fx", None, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

async fn seed_cards(pool: &SqlitePool) {
    for (oracle, name, type_line, layout, faces, back, default) in [
        (ORACLE_SOL, "Sol Ring", "Artifact", "normal", None, None, Some(PRINT_SOL)),
        (
            ORACLE_DELVER,
            "Delver of Secrets // Insectile Aberration",
            "Creature — Human Wizard // Creature — Human Insect",
            "transform",
            Some(r#"[{"name":"Delver of Secrets"},{"name":"Insectile Aberration"}]"#),
            Some("https://cards.scryfall.io/normal/back/x.jpg"),
            None,
        ),
        (ORACLE_TREASURE, "Treasure", "Token Artifact — Treasure", "token", None, None, None),
    ] {
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, layout, faces, back_image_normal, default_printing, cmc, colors, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'U', 'now')")
            .bind(oracle)
            .bind(name)
            .bind(type_line)
            .bind(layout)
            .bind(faces)
            .bind(back)
            .bind(default)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES (?, ?)").bind(name).bind(oracle).execute(pool).await.unwrap();
    }
    sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Delver of Secrets', ?), ('Insectile Aberration', ?)").bind(ORACLE_DELVER).bind(ORACLE_DELVER).execute(pool).await.unwrap();
    for (id, set, number, lang, image) in [
        (PRINT_SOL, "tst", "1", "en", "https://cards.scryfall.io/normal/front/1/1/sol.jpg"),
        (PRINT_SOL_C19, "c19", "221", "en", "https://evil.example/sol.jpg"),
        ("33333333-3333-4333-8333-333333333333", "c19", "221", "ja", "https://cards.scryfall.io/normal/front/3/3/ja.jpg"),
    ] {
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, image_normal, released_at, updated_at)
             VALUES (?, ?, 'Sol Ring', ?, 'Set', ?, ?, ?, '2020-01-01', 'now')",
        )
        .bind(id)
        .bind(ORACLE_SOL)
        .bind(set)
        .bind(number)
        .bind(lang)
        .bind(image)
        .execute(pool)
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn looks_up_cards_their_back_faces_tokens_and_printings() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "lookup@example.com").await;
    seed_cards(&pool).await;
    let body = json!({"cards": [
        {"name": "sol ring"},
        {"name": "Sol Ring", "set": "C19", "number": "221"},
        {"name": "Delver of Secrets"},
        {"name": "Treasure"},
        {"name": "Not A Card"}
    ]});
    let (s, v) = testutil::send(&app, Method::POST, "/api/print/resolve", Some(&token), Some(body)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let c = &v["cards"];
    assert_eq!(c[0]["card"], "Sol Ring");
    assert_eq!(c[0]["printing"]["id"], PRINT_SOL, "Scryfall's own pick");
    assert_eq!(c[1]["printing"]["id"], PRINT_SOL_C19, "the printing the line named, in English");
    assert_eq!(c[2]["back_name"], "Insectile Aberration");
    assert_eq!(c[2]["card"], "Delver of Secrets // Insectile Aberration");
    assert_eq!(c[3]["token"], true);
    assert_eq!(c[0]["token"], false);
    assert_eq!(c[4]["found"], false);

    let (s, v) = testutil::send(&app, Method::GET, &format!("/api/print/printings/{ORACLE_SOL}"), Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let p = v["printings"].as_array().unwrap();
    assert_eq!(p.len(), 2, "English only");
    let c19 = p.iter().find(|x| x["id"] == PRINT_SOL_C19).unwrap();
    assert_eq!(c19["image"], Value::Null, "only Scryfall's own image addresses");
    let (s, _) = testutil::send(&app, Method::GET, "/api/print/printings/not-an-id", Some(&token), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::POST, "/api/print/resolve", None, Some(json!({"cards": []}))).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn keeps_the_accounts_layout_defaults() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "defaults@example.com").await;
    let (_, v) = testutil::send(&app, Method::GET, "/api/print/defaults", Some(&token), None).await;
    assert_eq!(v["settings"], Value::Null);
    let (s, v) = testutil::send(&app, Method::PUT, "/api/print/defaults", Some(&token), Some(json!({"settings": {"page": "a4", "bleed": 2}}))).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, v) = testutil::send(&app, Method::GET, "/api/print/defaults", Some(&token), None).await;
    assert_eq!((&v["settings"]["page"], &v["settings"]["bleed"]), (&json!("a4"), &json!(2)), "{v}");
    assert!(v["settings"]["profileId"].as_str().is_some_and(|id| id.len() <= 32), "they're the default profile's, naming it: {v}");
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/defaults", Some(&token), Some(json!({"settings": {"page": {"x": 1}}}))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    testutil::send(&app, Method::PUT, "/api/print/defaults", Some(&token), Some(json!({"settings": null}))).await;
    let (_, v) = testutil::send(&app, Method::GET, "/api/print/defaults", Some(&token), None).await;
    assert_eq!(v["settings"], Value::Null);
}

#[tokio::test]
async fn sharing_publishes_only_what_was_saved_and_a_reset_link_stays_ended() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "careful@example.com").await;
    let (_, made) = put(&app, &token, PID, json!({"name": "Mine", "doc": doc(), "version": 0})).await;
    let version = made["version"].as_i64().unwrap();
    let share = |body: Value| share_req(&app, &token, body);
    // A copy with changes not saved yet (or an older one) can't be shared.
    let (s, _) = share(json!({"visibility": "link", "version": version + 1})).await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, shared) = share(json!({"visibility": "link", "version": version})).await;
    assert_eq!(s, StatusCode::OK, "{shared}");
    let first = shared["share_token"].as_str().unwrap().to_string();
    let (_, reset) = share(json!({"visibility": "link", "reset_link": true})).await;
    // A share after the reset keeps the new link: the old one never comes back.
    let (_, again) = share(json!({"visibility": "public"})).await;
    assert_eq!(again["share_token"], reset["share_token"]);
    assert_ne!(again["share_token"], first.as_str());
    // Going private needs no version.
    let (s, _) = share(json!({"visibility": "private", "version": 1})).await;
    assert_eq!(s, StatusCode::OK);
}

#[tokio::test]
async fn marks_projects_done_and_counts_the_images_accounts_pick() {
    let (app, pool) = testutil::app().await;
    let (a, token) = testutil::user(&pool, "status@example.com").await;
    let (_, other) = testutil::user(&pool, "status-other@example.com").await;
    put(&app, &token, PID, json!({"name": "Mine", "doc": doc(), "version": 0})).await;
    let (s, v) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/status"), Some(&token), Some(json!({"status": "done"}))).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status"], "done");
    assert!(v["done_at"].is_string());
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"][0]["status"], "done");
    let (s, _) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/status"), Some(&token), Some(json!({"status": "lost"}))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/status"), Some(&other), Some(json!({"status": "in_progress"}))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (_, v) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/status"), Some(&token), Some(json!({"status": "in_progress"}))).await;
    assert_eq!(v["done_at"], Value::Null);

    // Two accounts using Sol Ring's image: two picks; the card back's, one. Deleting a project takes its picks.
    put(&app, &other, "6f1c1a2e-0000-4000-8000-000000000002", json!({"name": "Theirs", "doc": doc(), "version": 0})).await;
    put(&app, &token, "6f1c1a2e-0000-4000-8000-000000000003", json!({"name": "Mine too", "doc": doc(), "version": 0})).await;
    let picks = picks(&pool, &[SOL.to_string(), BACK.to_string(), "1unknownxxxxxxxxxxxxxxxxxxx".to_string()]).await.unwrap();
    assert_eq!((picks.get(SOL), picks.get(BACK), picks.len()), (Some(&2), Some(&2), 2));
    testutil::send(&app, Method::DELETE, "/api/print/projects/6f1c1a2e-0000-4000-8000-000000000002", Some(&other), None).await;
    let picks = super::picks(&pool, &[SOL.to_string()]).await.unwrap();
    assert_eq!(picks.get(SOL), Some(&1));
    let _ = a;
}

#[tokio::test]
async fn keeps_print_profiles_with_one_default() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "profiles@example.com").await;
    let (_, other) = testutil::user(&pool, "profiles-other@example.com").await;
    let put_profile = |id: &'static str, body: Value| profile_req(&app, &token, id, body);
    let (s, home) = put_profile("profile-home-1", json!({"name": "Home Epson", "printer": "Epson ET-8550", "paper": "Matte 110 lb", "notes": "Best quality\nBorderless off", "settings": {"page": "letter", "backOffsetX": 0.8, "ad": "x"}, "default": true})).await;
    assert_eq!(s, StatusCode::OK, "{home}");
    assert_eq!(home["settings"], json!({"page": "letter", "backOffsetX": 0.8}));
    assert_eq!(home["default"], true);
    let (_, d) = testutil::send(&app, Method::GET, "/api/print/defaults", Some(&token), None).await;
    assert_eq!(d["settings"]["backOffsetX"], 0.8, "the default profile is what new projects start with");
    assert_eq!(d["settings"]["profileId"], "profile-home-1", "naming it, for the print log");
    let (_, work) = put_profile("profile-work-2", json!({"name": "Office laser", "settings": {"page": "a4"}, "default": true})).await;
    assert_eq!(work["default"], true);
    let (_, list) = testutil::send(&app, Method::GET, "/api/print/profiles", Some(&token), None).await;
    let names: Vec<(&str, bool)> = list["profiles"].as_array().unwrap().iter().map(|p| (p["name"].as_str().unwrap(), p["default"].as_bool().unwrap())).collect();
    assert_eq!(names, vec![("Office laser", true), ("Home Epson", false)], "one default, listed first");
    // The old "Save as my defaults" updates the default profile.
    testutil::send(&app, Method::PUT, "/api/print/defaults", Some(&token), Some(json!({"settings": {"page": "a3"}}))).await;
    let (_, list) = testutil::send(&app, Method::GET, "/api/print/profiles", Some(&token), None).await;
    assert_eq!(list["profiles"][0]["settings"], json!({"page": "a3"}));
    assert_eq!(list["profiles"].as_array().unwrap().len(), 2);
    // Someone else can't see, change or delete them.
    let (_, theirs) = testutil::send(&app, Method::GET, "/api/print/profiles", Some(&other), None).await;
    assert_eq!(theirs["profiles"], json!([]));
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/profiles/profile-home-1", Some(&other), Some(json!({"name": "Mine now"}))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::DELETE, "/api/print/profiles/profile-home-1", Some(&other), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = put_profile("profile-noname", json!({"name": " "})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = testutil::send(&app, Method::DELETE, "/api/print/profiles/profile-home-1", Some(&token), None).await;
    assert_eq!(s, StatusCode::OK);
}

#[tokio::test]
async fn patches_only_what_is_sent_on_the_owners_profile() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "patch@example.com").await;
    let (_, other) = testutil::user(&pool, "patch-other@example.com").await;
    profile_req(&app, &token, "profile-epson-1", json!({"name": "Epson", "printer": "ET-8550", "paper": "Matte", "notes": "Rear slot", "default": true, "settings": {"page": "letter", "brightness": 20, "backOffsetX": 0.1}})).await;
    let patch = |id: &str, who: &str, body: Value| {
        let (app, path, who) = (app.clone(), format!("/api/print/profiles/{id}"), who.to_string());
        async move { testutil::send(&app, Method::PATCH, &path, Some(&who), Some(body)).await }
    };
    let (s, p) = patch("profile-epson-1", &token, json!({"settings": {"backOffsetX": 0.3, "cutMat": "electrostatic"}})).await;
    assert_eq!(s, StatusCode::OK, "{p}");
    assert_eq!(p["settings"], json!({"page": "letter", "brightness": 20, "backOffsetX": 0.3, "cutMat": "electrostatic"}));
    assert_eq!((p["name"].as_str(), p["printer"].as_str(), p["paper"].as_str(), p["notes"].as_str(), p["default"].as_bool()), (Some("Epson"), Some("ET-8550"), Some("Matte"), Some("Rear slot"), Some(true)));
    // Its words alone: the settings another device just saved stay, and so does the rest.
    let (s, p) = patch("profile-epson-1", &token, json!({"paper": "Koala matte"})).await;
    assert_eq!(s, StatusCode::OK, "{p}");
    assert_eq!(p["settings"]["backOffsetX"], 0.3);
    assert_eq!((p["name"].as_str(), p["paper"].as_str(), p["notes"].as_str(), p["default"].as_bool()), (Some("Epson"), Some("Koala matte"), Some("Rear slot"), Some(true)));
    assert_eq!(patch("profile-epson-1", &other, json!({"settings": {"backOffsetX": 9}})).await.0, StatusCode::NOT_FOUND);
    assert_eq!(patch("profile-epson-1", &other, json!({"paper": "Theirs"})).await.0, StatusCode::NOT_FOUND);
    assert_eq!(patch("profile-missing", &token, json!({"settings": {"backOffsetX": 1}})).await.0, StatusCode::NOT_FOUND);
    for wrong in [json!({}), json!({"settings": {}}), json!({"settings": {"backOffsetX": {"a": 1}}}), json!({"name": " "}), json!({"paper": 3}), json!({"default": "yes"})] {
        assert_eq!(patch("profile-epson-1", &token, wrong).await.0, StatusCode::BAD_REQUEST);
    }
}

#[tokio::test]
async fn keeps_a_calibration_log_on_the_profile_through_saves_and_out_of_shared_projects() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "calibration@example.com").await;
    let (_, other) = testutil::user(&pool, "calibration-other@example.com").await;
    let (_, made) = profile_req(&app, &token, "profile-epson-1", json!({"name": "Epson", "settings": {"page": "letter", "flip": "hand"}, "default": true})).await;
    assert_eq!(made["calibration_log"], json!([]));
    let sheet = |id: &str| {
        json!({"id": id, "date": "2026-12-14", "printedWith": {"backRotate": 0.35, "backOffsetX": 0, "backOffsetY": -0.9, "corrected": true},
               "readings": {"1-top": 0.25, "2-left": if id == "sheet-1" { -0.4 } else { -0.3 }}, "says": {"backRotate": 0.22, "backOffsetX": 0.16, "backOffsetY": -1.44}, "spread": 0.04, "note": "Photos 872-873."})
    };
    let add = |body: Value| testutil::send(&app, Method::POST, "/api/print/profiles/profile-epson-1/calibration", Some(&token), Some(body));
    let (s, p) = add(json!({"record": sheet("sheet-1")})).await;
    assert_eq!(s, StatusCode::OK, "{p}");
    assert_eq!(p["calibration_log"][0]["says"]["backOffsetY"], -1.44);
    assert_eq!(p["settings"], json!({"page": "letter", "flip": "hand"}), "a sheet alone leaves the alignment as it is");
    // Sent again (a retry), it stays one sheet; with back, the alignment is set too.
    add(json!({"record": sheet("sheet-1")})).await;
    let (_, p) = add(json!({"record": sheet("sheet-2"), "back": {"backRotate": 0.35, "backOffsetX": 0, "backOffsetY": -0.9}})).await;
    assert_eq!(p["calibration_log"].as_array().unwrap().len(), 2);
    assert_eq!((p["settings"]["backRotate"].as_f64(), p["settings"]["backOffsetY"].as_f64()), (Some(0.35), Some(-0.9)));
    // Saving the profile's settings (the page's Save into profile, or My defaults) keeps its log.
    profile_req(&app, &token, "profile-epson-1", json!({"name": "Epson", "settings": {"page": "letter", "backRotate": 0.4}, "default": true})).await;
    testutil::send(&app, Method::PUT, "/api/print/defaults", Some(&token), Some(json!({"settings": {"page": "letter"}}))).await;
    let (_, list) = testutil::send(&app, Method::GET, "/api/print/profiles", Some(&token), None).await;
    assert_eq!(list["profiles"][0]["calibration_log"].as_array().unwrap().len(), 2);
    // A new project starts with the profile's settings, never its log, and a shared one shows none.
    let (_, d) = testutil::send(&app, Method::GET, "/api/print/defaults", Some(&token), None).await;
    assert!(d["settings"].get("calibrationLog").is_none() && d["settings"].get("calibration_log").is_none(), "{d}");
    let mut with_log = doc();
    with_log["settings"]["calibrationLog"] = json!([sheet("sheet-3")]);
    let (s, saved) = put(&app, &token, PID, json!({"name": "Blue", "doc": with_log, "version": 0})).await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    let (_, read) = testutil::send(&app, Method::GET, &format!("/api/print/projects/{PID}"), Some(&token), None).await;
    assert!(read["doc"]["settings"].get("calibrationLog").is_none(), "a project holds no log");
    // One sheet left out of the average, then put back; one taken away; an unknown one not found.
    let mut fed = sheet("sheet-2");
    fed["fed"] = json!({"flip": "hand-same", "landscape": true, "junk": 1});
    let clean = crate::print::profiles::clean_calibration_record(&fed).unwrap();
    assert_eq!(clean["fed"], json!({"flip": "hand-same", "landscape": true}));
    for bad in [json!({"flip": "sideways", "landscape": true}), json!({"flip": "hand"}), json!("hand")] {
        fed["fed"] = bad;
        assert!(crate::print::profiles::clean_calibration_record(&fed).is_err());
    }
    let sheet_url = |r: &str| format!("/api/print/profiles/profile-epson-1/calibration/{r}");
    let (s, p) = testutil::send(&app, Method::PUT, &sheet_url("sheet-1"), Some(&token), Some(json!({"skip": true}))).await;
    assert_eq!(s, StatusCode::OK, "{p}");
    assert_eq!((p["calibration_log"][0]["skip"].as_bool(), p["calibration_log"][1].get("skip")), (Some(true), None));
    let (_, p) = testutil::send(&app, Method::PUT, &sheet_url("sheet-1"), Some(&token), Some(json!({"skip": false}))).await;
    assert!(p["calibration_log"][0].get("skip").is_none(), "{p}");
    let (_, p) = testutil::send(&app, Method::DELETE, &sheet_url("sheet-2"), Some(&token), None).await;
    assert_eq!(p["calibration_log"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>(), ["sheet-1"]);
    let (s, _) = testutil::send(&app, Method::DELETE, &sheet_url("sheet-9"), Some(&token), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // Malformed sheets are refused; someone else's profile is not found.
    for bad in [
        json!({"record": {"date": "14 Dec", "printedWith": {"backRotate": 0, "backOffsetX": 0, "backOffsetY": 0}, "says": {"backRotate": 0, "backOffsetX": 0, "backOffsetY": 0}, "spread": 0}}),
        json!({"record": {"date": "2026-12-14", "printedWith": {"backRotate": 0, "backOffsetX": 0, "backOffsetY": 0}, "says": {"backRotate": 0, "backOffsetX": 0}, "spread": 0}}),
        json!({"record": {"date": "2026-12-14", "printedWith": {"backRotate": 0, "backOffsetX": 0, "backOffsetY": 0}, "says": {"backRotate": 0, "backOffsetX": 0, "backOffsetY": 0}, "spread": 0, "readings": {"0-top-cm": 0.2}}}),
        json!({"record": sheet("sheet-4"), "back": {"backRotate": 5, "backOffsetX": 0, "backOffsetY": 0}}),
        json!({"record": {"date": "2026-12-14", "printedWith": {"backRotate": 0, "backOffsetX": 0, "backOffsetY": 0}, "says": {"backRotate": 0, "backOffsetX": 0, "backOffsetY": 0}, "spread": -0.1}}),
    ] {
        let (s, said) = add(bad).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{said}");
    }
    let (s, _) = testutil::send(&app, Method::POST, "/api/print/profiles/profile-epson-1/calibration", Some(&other), Some(json!({"record": sheet("sheet-5")}))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::DELETE, "/api/print/profiles/profile-epson-1/calibration/sheet-1", Some(&other), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/profiles/profile-epson-1/calibration/sheet-1", Some(&other), Some(json!({"skip": true}))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn logs_prints_once_each_with_notes_afterwards() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "log@example.com").await;
    let (_, other) = testutil::user(&pool, "log-other@example.com").await;
    put(&app, &token, PID, json!({"name": "Blue", "doc": doc(), "version": 0})).await;
    let entry = json!({"project_id": PID, "mode": "duplex", "sheets": 3, "cards": 27, "dpi": 1200, "profile_name": "Home Epson", "pages": "1-3"});
    let (s, made) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(entry.clone())).await;
    assert_eq!(s, StatusCode::OK, "{made}");
    assert_eq!((made["project_name"].as_str(), made["sheets"].as_i64(), made["mode"].as_str()), (Some("Blue"), Some(3), Some("duplex")));
    // Sent again (a retry), it stays one entry; a note and verdict change only those.
    testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(entry.clone())).await;
    let (_, noted) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(json!({"note": "Backs 1 mm low", "outcome": "reprint", "sheets": 99}))).await;
    assert_eq!((noted["note"].as_str(), noted["outcome"].as_str(), noted["sheets"].as_i64()), (Some("Backs 1 mm low"), Some("reprint"), Some(3)));
    let (_, log) = testutil::send(&app, Method::GET, &format!("/api/print/log?project={PID}"), Some(&token), None).await;
    assert_eq!(log["entries"].as_array().unwrap().len(), 1);
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"][0]["printed"], 1);
    // Not someone else's project, entry or log.
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0002", Some(&other), Some(entry)).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&other), Some(json!({"note": "mine"}))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (_, theirs) = testutil::send(&app, Method::GET, "/api/print/log", Some(&other), None).await;
    assert_eq!(theirs["entries"], json!([]));
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0003", Some(&token), Some(json!({"mode": "sideways"}))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    // Cuts tried on it (8 Dec 2026): each kept with its settings and result, a retry in its own
    // place, one taken away by its id; settings out of Studio's range refused.
    let cut = json!({"cut": {"id": "cut-try-0001", "result": "partly", "depth": 4, "force": 25, "speed": 4, "note": "Not dry"}});
    let (s, tried) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(cut.clone())).await;
    assert_eq!(s, StatusCode::OK, "{tried}");
    testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(cut)).await;
    let second = json!({"cut": {"id": "cut-try-0002", "result": "through", "speed": 3, "passes": 2}});
    let (_, tried) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(second)).await;
    let cuts = tried["cuts"].as_array().unwrap();
    assert_eq!(cuts.iter().map(|c| c["result"].as_str().unwrap()).collect::<Vec<_>>(), ["partly", "through"]);
    assert_eq!((cuts[0]["force"].as_i64(), cuts[0]["passes"].as_i64(), cuts[0]["note"].as_str()), (Some(25), None, Some("Not dry")));
    assert_eq!(tried["note"], "Backs 1 mm low", "a cut leaves the note alone");
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(json!({"cut": {"id": "cut-try-0003", "result": "through", "force": 50}}))).await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(json!({"cut": {"id": "cut-try-0003", "result": "through", "force": 55}}))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(json!({"cut": {"id": "cut-try-0003", "result": "maybe"}}))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&other), Some(json!({"cut": {"id": "cut-try-0004", "result": "through"}}))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (_, left) = testutil::send(&app, Method::PUT, "/api/print/log/log-entry-0001", Some(&token), Some(json!({"remove_cut": "cut-try-0001"}))).await;
    assert_eq!(left["cuts"].as_array().unwrap().len(), 2);
    // The entry outlives its project, with the name it had.
    testutil::send(&app, Method::DELETE, &format!("/api/print/projects/{PID}"), Some(&token), None).await;
    let (_, log) = testutil::send(&app, Method::GET, "/api/print/log", Some(&token), None).await;
    assert_eq!(log["entries"][0]["project_name"], "Blue");
}

#[test]
fn yamas_built_in_card_backs_are_kept_and_no_other_yama_picture() {
    for id in YAMA_PICTURES {
        let pic = json!({"src": "yama", "id": id, "picked": true});
        assert_eq!(clean_image(&pic), Some(pic));
        assert_eq!(clean_image(&json!({"src": "yama", "id": id, "dpi": 4800})), Some(json!({"src": "yama", "id": id})));
        let expected_setting = if *id == SCANNED_MAGIC_BACK { "magic-scan" } else { *id };
        assert_eq!(clean_settings(Some(&json!({"cardBack": id}))).unwrap()["cardBack"], expected_setting);
    }
    assert_eq!(clean_image(&json!({"src": "yama", "id": "../etc/passwd"})), None);
    assert_eq!(clean_image(&json!({"src": "yama"})), None);
    assert_eq!(clean_settings(Some(&json!({"cardBack": "magic-scan"}))).unwrap()["cardBack"], "magic-scan");
    let cutter = clean_settings(Some(&json!({"cutMat": "electrostatic", "cutShiftX": 0.5, "cutShiftY": -0.25, "registrationLength": 12, "backMarginGuides": true}))).unwrap();
    assert_eq!((cutter["cutMat"].as_str(), cutter["cutShiftX"].as_f64(), cutter["cutShiftY"].as_f64(), cutter["registrationLength"].as_f64(), cutter["backMarginGuides"].as_bool()), (Some("electrostatic"), Some(0.5), Some(-0.25), Some(12.0), Some(true)));
    // Legacy backGauges setting is silently dropped so saved projects stop printing in-bleed bars.
    let legacy = clean_settings(Some(&json!({"backGauges": true, "flip": "hand"}))).unwrap();
    assert_eq!(legacy.get("backGauges"), None);
    assert_eq!(legacy["flip"], "hand");
}

#[test]
fn the_default_card_back_is_magics_own_or_a_drive_id_and_nothing_else() {
    // A Drive id is longer than other settings' 32-character words.
    assert_eq!(clean_settings(Some(&json!({"cardBack": BACK}))).unwrap()["cardBack"], BACK);
    assert_eq!(clean_settings(Some(&json!({"cardBack": "magic"}))).unwrap()["cardBack"], "magic");
    assert_eq!(clean_settings(Some(&json!({"cardBack": null}))).unwrap()["cardBack"], Value::Null);
    assert!(clean_settings(Some(&json!({"cardBack": "https://example.com/back.png"}))).is_err());
    assert!(clean_settings(Some(&json!({"cardBack": "short"}))).is_err());
    // Other settings keep their limit.
    assert!(clean_settings(Some(&json!({"page": BACK}))).is_err());
}

#[tokio::test]
async fn custom_cards_crud_isolation_batch_seed_and_shared_redaction() {
    const BUSTER_ID: &str = "5e060d58-4d6e-425c-b7d4-727669fcce5b";
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "custom-owner@example.com").await;
    let (_, other) = testutil::user(&pool, "custom-other@example.com").await;

    // Seed a real card for card-seed lookup.
    sqlx::query(
        "INSERT INTO cards (oracle_id, name, mana_cost, cmc, type_line, oracle_text, colors, color_identity, rarity, default_printing, artist, updated_at)
         VALUES (?1, 'Buster Sword', '{3}', 3.0, 'Artifact — Equipment', 'Equipped creature gets +3/+2.\nEquip {2}', '', '', 'mythic', ?2, 'Artist', '2026-12-14')",
    )
    .bind(BUSTER_ID)
    .bind(BUSTER_ID)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Buster Sword', ?1)").bind(BUSTER_ID).execute(&pool).await.unwrap();

    // Seed lookup works by oracle_id and by name.
    let (s, seed) = testutil::send(&app, Method::GET, &format!("/api/print/card-seed/{BUSTER_ID}"), Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{seed}");
    assert_eq!(seed["name"], "Buster Sword");
    let (s, by_name) = testutil::send(&app, Method::GET, "/api/print/card-seed-by-name?name=Buster%20Sword", Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{by_name}");
    assert_eq!(by_name["oracle_id"], BUSTER_ID);

    // A card whose parts share one side keeps them all; one with two sides offers each on its own.
    for (id, name, layout, faces) in [
        (
            "aaaaaaaa-0000-4000-8000-000000000001",
            "Bonecrusher Giant // Stomp",
            "adventure",
            json!([
                {"name": "Bonecrusher Giant", "mana_cost": "{2}{R}", "type_line": "Creature — Giant", "oracle_text": "Deals 2 damage.", "power": "4", "toughness": "3"},
                {"name": "Stomp", "mana_cost": "{1}{R}", "type_line": "Instant — Adventure", "oracle_text": "Stomp deals 2 damage to any target."},
            ]),
        ),
        (
            "aaaaaaaa-0000-4000-8000-000000000002",
            "Delver of Secrets // Insectile Aberration",
            "transform",
            json!([
                {"name": "Delver of Secrets", "mana_cost": "{U}", "type_line": "Creature — Human Wizard", "oracle_text": "Look at the top card.", "power": "1", "toughness": "1"},
                {"name": "Insectile Aberration", "mana_cost": "", "type_line": "Creature — Human Insect", "oracle_text": "Flying", "power": "3", "toughness": "2"},
            ]),
        ),
    ] {
        sqlx::query("INSERT INTO cards (oracle_id, name, cmc, type_line, oracle_text, colors, color_identity, layout, faces, updated_at) VALUES (?, ?, 1.0, '', '', '', '', ?, ?, 'now')")
            .bind(id)
            .bind(name)
            .bind(layout)
            .bind(faces.to_string())
            .execute(&pool)
            .await
            .unwrap();
    }
    let (_, giant) = testutil::send(&app, Method::GET, "/api/print/card-seed/aaaaaaaa-0000-4000-8000-000000000001", Some(&token), None).await;
    assert_eq!((&giant["name"], &giant["mana_cost"], &giant["power"]), (&json!("Bonecrusher Giant"), &json!("{2}{R}"), &json!("4")));
    assert_eq!(giant["oracle_text"], "Deals 2 damage.\nStomp {1}{R} (Instant — Adventure)\nStomp deals 2 damage to any target.");
    assert_eq!(giant["faces"], json!([]));
    let (_, delver) = testutil::send(&app, Method::GET, "/api/print/card-seed/aaaaaaaa-0000-4000-8000-000000000002", Some(&token), None).await;
    assert_eq!(delver["faces"][1]["name"], "Insectile Aberration");

    // Create a custom card; retried identical creation is idempotent, conflicting payload returns 409.
    let spec = json!({
        "name": "Dragonslayer",
        "realName": "Buster Sword",
        "oracleId": BUSTER_ID,
        "manaCost": "{3}",
        "typeLine": "Artifact — Equipment",
        "rulesText": "Equipped creature gets +3/+2.\nEquip {2}",
        "flavorText": "A heap of raw iron.",
        "frame": "borderless",
        "color": "artifact",
        "rarity": "mythic",
        "group": "Berserk"
    });
    let (s, created) = testutil::send(&app, Method::PUT, "/api/print/custom-cards/berserk-sword-01", Some(&token), Some(json!({"spec": spec, "version": 0}))).await;
    assert_eq!(s, StatusCode::OK, "{created}");
    assert_eq!(created["version"], 1);
    assert_eq!(created["real_name"], "Buster Sword");
    let (s, retry) = testutil::send(&app, Method::PUT, "/api/print/custom-cards/berserk-sword-01", Some(&token), Some(json!({"spec": spec, "version": 0}))).await;
    assert_eq!(s, StatusCode::OK, "{retry}");
    assert_eq!(retry["version"], 1);

    // Update increments version; stale version returns 409.
    let mut updated_spec = spec.clone();
    updated_spec["frame"] = json!("showcase");
    let (s, updated) = testutil::send(&app, Method::PUT, "/api/print/custom-cards/berserk-sword-01", Some(&token), Some(json!({"spec": updated_spec, "version": 1}))).await;
    assert_eq!(s, StatusCode::OK, "{updated}");
    assert_eq!(updated["version"], 2);
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/custom-cards/berserk-sword-01", Some(&token), Some(json!({"spec": updated_spec, "version": 1}))).await;
    assert_eq!(s, StatusCode::CONFLICT);

    // Owner isolation: other account cannot read, update, or delete owner's custom card.
    let (s, _) = testutil::send(&app, Method::GET, "/api/print/custom-cards/berserk-sword-01", Some(&other), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/custom-cards/berserk-sword-01", Some(&other), Some(json!({"spec": spec, "version": 1}))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::DELETE, "/api/print/custom-cards/berserk-sword-01", Some(&other), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (_, other_list) = testutil::send(&app, Method::GET, "/api/print/custom-cards", Some(&other), None).await;
    assert_eq!(other_list["cards"], json!([]));

    // Batch import preserves newer local edits (kept: 1) while importing new cards (imported: 1),
    // and updates when a pack explicitly carries a newer source version.
    let (s, batch) = testutil::send(
        &app,
        Method::POST,
        "/api/print/custom-cards/batch",
        Some(&token),
        Some(json!({"cards": [
            {"id": "berserk-sword-01", "spec": spec, "version": 1},
            {"id": "berserk-eclipse-1", "spec": {"name": "The Eclipse", "realName": "Damn", "typeLine": "Sorcery", "group": "Berserk"}}
        ]})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{batch}");
    assert_eq!(batch["cards"].as_array().unwrap().len(), 2);
    assert_eq!((batch["imported"].as_u64(), batch["kept"].as_u64()), (Some(1), Some(1)));
    assert_eq!(batch["cards"][0]["spec"]["frame"], "showcase", "re-importing older pack must not revert local edit");

    // Another account can import the exact same shared starter pack IDs (even exported at version 7)
    // into its own library without colliding with the first owner; subsequent local edits stay above
    // version 7 so re-importing the same pack keeps them untouched.
    let (s, other_batch) = testutil::send(
        &app,
        Method::POST,
        "/api/print/custom-cards/batch",
        Some(&other),
        Some(json!({"cards": [
            {"id": "berserk-sword-01", "spec": spec, "version": 7},
            {"id": "berserk-eclipse-1", "spec": {"name": "The Eclipse", "realName": "Damn", "typeLine": "Sorcery", "group": "Berserk"}}
        ]})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{other_batch}");
    assert_eq!((other_batch["imported"].as_u64(), other_batch["kept"].as_u64()), (Some(2), Some(0)));
    assert_eq!(other_batch["cards"][0]["version"], 7);
    let mut other_edited = spec.clone();
    other_edited["frame"] = json!("modern");
    let (s, other_v8) = testutil::send(&app, Method::PUT, "/api/print/custom-cards/berserk-sword-01", Some(&other), Some(json!({"spec": other_edited, "version": 7}))).await;
    assert_eq!(s, StatusCode::OK, "{other_v8}");
    assert_eq!(other_v8["version"], 8);
    let (s, reimport) = testutil::send(
        &app,
        Method::POST,
        "/api/print/custom-cards/batch",
        Some(&other),
        Some(json!({"cards": [{"id": "berserk-sword-01", "spec": spec, "version": 7}]})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{reimport}");
    assert_eq!((reimport["imported"].as_u64(), reimport["kept"].as_u64()), (Some(0), Some(1)));
    assert_eq!(reimport["cards"][0]["spec"]["frame"], "modern", "re-importing a v7 starter pack must not overwrite local v8 edits");
    let (_, owner_still) = testutil::send(&app, Method::GET, "/api/print/custom-cards/berserk-sword-01", Some(&token), None).await;
    assert_eq!(owner_still["spec"]["frame"], "showcase");

    // Print project accepts {src:"custom"}; shared projection strips custom images AND redacts
    // private title/type on standalone custom cards (no oracleId) and on renamed reskins, which show
    // as the real card they name.
    let pdoc = json!({"cards": [
        {"id": "c1", "name": "Buster Sword", "oracleId": BUSTER_ID, "type": "Artifact — Equipment", "count": 1, "front": {"src": "custom", "id": "berserk-sword-01", "rev": 3, "name": "Dragonslayer"}},
        {"id": "c2", "name": "Secret OC Card", "type": "Legendary Secret Creature", "count": 1, "front": {"src": "custom", "id": "berserk-eclipse-1", "rev": 1, "name": "Secret OC Card"}},
        {"id": "c3", "name": "Private joke", "oracleId": BUSTER_ID, "type": "Artifact — Private words", "count": 1, "front": {"src": "custom", "id": "berserk-sword-01", "rev": 3, "name": "Private joke"}},
        {"id": "c4", "name": "Unknown joke", "oracleId": "00000000-0000-4000-8000-000000000000", "type": "Private words", "count": 1, "front": {"src": "custom", "id": "berserk-sword-01", "rev": 3, "name": "Unknown joke"}},
        {"id": "c5", "name": "Swapped joke", "oracleId": BUSTER_ID, "type": "Private words", "count": 1, "front": {"src": "scryfall", "id": "374d7383-a1a7-4eea-91f7-290180e14cc9", "face": "front"}}
    ]});
    let (s, proj) = testutil::send(&app, Method::PUT, &format!("/api/print/projects/{PID}"), Some(&token), Some(json!({"name": "Berserk", "doc": pdoc, "version": 0}))).await;
    assert_eq!(s, StatusCode::OK, "{proj}");
    assert_eq!(proj["doc"]["cards"][0]["front"]["src"], "custom");
    let (s, shared_res) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/share"), Some(&token), Some(json!({"visibility": "link", "version": 1}))).await;
    assert_eq!(s, StatusCode::OK, "{shared_res}");
    let share_token = shared_res["share_token"].as_str().unwrap();
    let (s, pub_view) = testutil::send(&app, Method::GET, &format!("/api/public/print/{share_token}"), None, None).await;
    assert_eq!(s, StatusCode::OK, "{pub_view}");
    assert!(pub_view["doc"]["cards"][0]["front"].is_null());
    assert_eq!(pub_view["doc"]["cards"][0]["ownPicture"], json!(["front"]));
    assert_eq!(pub_view["doc"]["cards"][0]["name"], "Buster Sword");
    assert_eq!(pub_view["doc"]["cards"][1]["name"], "Custom card");
    assert!(pub_view["doc"]["cards"][1].get("type").is_none());
    assert_eq!(pub_view["doc"]["cards"][1]["ownPicture"], json!(["front"]));
    assert_eq!(pub_view["doc"]["cards"][2]["name"], "Buster Sword");
    assert_eq!(pub_view["doc"]["cards"][2]["type"], "Artifact — Equipment");
    assert_eq!(pub_view["doc"]["cards"][3]["name"], "Custom card");
    // The custom picture replaced by the card's own: the typed words still don't go out.
    assert_eq!(pub_view["doc"]["cards"][4]["name"], "Buster Sword");
    assert_eq!(pub_view["doc"]["cards"][4]["type"], "Artifact — Equipment");
    assert!(!pub_view.to_string().to_lowercase().contains("joke") && !pub_view.to_string().contains("Private words"), "{pub_view}");

    // Atomic batch rollback: duplicate ids in a batch reject cleanly with zero writes committed.
    let (s, _) = testutil::send(
        &app,
        Method::POST,
        "/api/print/custom-cards/batch",
        Some(&token),
        Some(json!({"cards": [
            {"id": "dup-custom-id-01", "spec": {"name": "First"}},
            {"id": "dup-custom-id-01", "spec": {"name": "Second"}}
        ]})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = testutil::send(&app, Method::GET, "/api/print/custom-cards/dup-custom-id-01", Some(&token), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Delete removes the owner's custom card.
    let (s, _) = testutil::send(&app, Method::DELETE, "/api/print/custom-cards/berserk-eclipse-1", Some(&token), None).await;
    assert_eq!(s, StatusCode::OK);
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/custom-cards?group=berserk", Some(&token), None).await;
    assert_eq!(listed["cards"].as_array().unwrap().len(), 1);
}

#[test]
fn a_sheets_slots_are_worked_out_as_the_page_does() {
    let shape = |settings: &Value| {
        let s = sheet(settings);
        (s.cols, s.rows, s.slots, s.dfc_backs, s.dfc_own_sheet)
    };
    // The same cases as packages/core print.test.ts "sheet slots" (legacy omitted dfcBacks/dfcOwnSheet stay Behind/false).
    assert_eq!(shape(&json!({})), (3, 3, 9, DfcBacks::Behind, false));
    assert_eq!(shape(&json!({"page": "a4", "bleed": 1.5, "skip": [4, 4, 40]})), (3, 3, 8, DfcBacks::Behind, false));
    assert_eq!(shape(&json!({"page": "letter", "landscape": true, "bleed": 0, "dfcBacks": "beside"})), (4, 2, 8, DfcBacks::Beside, false));
    assert_eq!(shape(&json!({"page": "letter", "landscape": true, "bleed": 0, "dfcBacks": "both"})), (4, 2, 8, DfcBacks::Both, false));
    assert_eq!(shape(&json!({"page": "letter", "landscape": true, "bleed": 0, "dfcBacks": "both", "dfcOwnSheet": true})), (4, 2, 8, DfcBacks::Both, true));
    assert_eq!(shape(&json!({"page": "letter", "landscape": true, "bleed": 0, "dfcBacks": "pair", "dfcOwnSheet": true})), (4, 2, 8, DfcBacks::Pair, true));
    assert_eq!(shape(&json!({"columns": 2, "rows": 5, "dfcBacks": "behind", "dfcOwnSheet": true})), (2, 5, 10, DfcBacks::Behind, true));
    assert_eq!(shape(&json!({"columns": 4.0, "rows": 2.0, "dfcBacks": "behind"})), (4, 2, 8, DfcBacks::Behind, false), "4.0 is a whole number, as in JavaScript");
    assert_eq!(shape(&json!({"page": "custom", "pageW": 100, "pageH": 100, "dfcBacks": "nonsense"})), (1, 1, 1, DfcBacks::Behind, false));
    // The page as laid out, and how far apart its cards are.
    let s = sheet(&json!({"page": "a4", "landscape": true, "bleed": 0.625, "columns": 4, "rows": 2}));
    assert_eq!((s.page, s.pitch), ((297.0, 210.0), (64.25, 89.25)));
}

/// A real cut sheet of 30 December 2026: what its eight cards showed by hand, and how the cards of
/// a page land whichever way it is turned.
#[test]
fn a_cut_sheet_says_what_its_backs_need() {
    use super::profiles::fit_cut_backs;
    let near = |says: &Value, want: [f64; 3], within: f64| {
        for (k, w) in ["backRotate", "backOffsetX", "backOffsetY"].into_iter().zip(want) {
            assert!((says[k].as_f64().unwrap() - w).abs() < within, "{k}: {says}, not {want:?}");
        }
    };
    let a4 = |flip: &str, landscape: bool| json!({"page": "a4", "landscape": landscape, "flip": flip, "bleed": 0.625, "columns": if landscape { 4 } else { 2 }, "rows": if landscape { 2 } else { 3 }});
    let down = [-0.75, 0.05, 0.47, 0.85, -0.93, -0.34, 0.11, 0.30];
    let right = [0.90, 0.70, 0.53, 0.28, -0.05, -0.18, -0.30, -0.48];
    let cards: serde_json::Map<String, Value> = (0..8).map(|i| ((i + 1).to_string(), json!({"right": right[i], "down": down[i]}))).collect();
    let base = json!({"backRotate": 0, "backOffsetX": 0, "backOffsetY": -1.9});
    let fit = fit_cut_backs(&a4("hand-same", true), &base, &Value::Object(cards), None, false).unwrap();
    near(&fit.says, [0.45, 0.17, -1.93], 0.06);
    assert!((0.1..0.3).contains(&fit.spread) && fit.worst.1 > fit.spread, "{} {:?}", fit.spread, fit.worst);

    // The fronts' own miss, seen from the back: turned about the page's upright middle line it
    // reads the other way across; about the level one, the other way down.
    let level = json!({"1": {"right": 0, "down": 0}, "6": {"right": 0, "down": 0}});
    let zero = json!({"backRotate": 0, "backOffsetX": 0, "backOffsetY": 0});
    let fronts = json!({"right": 0.2, "down": 0.3});
    for (flip, landscape, want) in [("hand-same", true, [0.0, -0.2, 0.3]), ("long", true, [0.0, -0.2, 0.3]), ("hand-same", false, [0.0, 0.2, -0.3]), ("short", true, [0.0, 0.2, -0.3]), ("hand", false, [0.0, -0.2, 0.3])] {
        near(&fit_cut_backs(&a4(flip, landscape), &zero, &level, Some(&fronts), false).unwrap().says, want, 1e-9);
    }

    // Four across don't fit a portrait page, Letter's 6 mm more included.
    for page in ["a4", "letter"] {
        let sheet = json!({"page": page, "landscape": false, "flip": "hand-same", "bleed": 0.625, "columns": 4, "rows": 2});
        assert!(fit_cut_backs(&sheet, &zero, &level, None, false).is_err(), "{page}");
        let sheet = json!({"page": page, "landscape": true, "flip": "hand-same", "bleed": 0.625, "columns": 4, "rows": 2});
        assert_eq!(fit_cut_backs(&sheet, &zero, &level, None, false).unwrap().worst.0, 1, "{page}");
    }

    // A profile that leaves places empty can't place a card by its number.
    let mut skipping = a4("hand-same", true);
    skipping["skip"] = json!([0]);
    assert!(fit_cut_backs(&skipping, &zero, &level, None, false).is_err());
}

const PRINT_DELVER: &str = "44444444-4444-4444-8444-444444444444";

fn batch_doc() -> Value {
    json!({
        "cards": [
            {"id": "a", "name": "Sol Ring", "count": 2, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": SOL, "dpi": 1200}},
            {"id": "b", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": {"src": "scryfall", "id": PRINT_SOL_C19, "face": "front", "set": "c19", "number": "221"}},
            {"id": "c", "name": "Delver of Secrets", "count": 1, "oracleId": ORACLE_DELVER, "backName": "Insectile Aberration", "front": {"src": "mpc", "id": SOL}, "back": {"src": "mpc", "id": BACK}},
            {"id": "d", "name": "My Own Card", "count": 3, "front": {"src": "upload", "key": "a".repeat(64)}}
        ],
        "settings": {}
    })
}

#[tokio::test]
async fn records_a_finished_batch_as_proxies_once_and_only_when_asked() {
    let (app, pool) = testutil::app().await;
    seed_cards(&pool).await;
    sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, updated_at) VALUES (?, ?, 'Delver of Secrets', 'isd', 'Innistrad', '51', 'en', '2011-09-30', 'now')")
        .bind(PRINT_DELVER)
        .bind(ORACLE_DELVER)
        .execute(&pool)
        .await
        .unwrap();
    let (a, token) = testutil::user(&pool, "batch@example.com").await;
    let (b, other) = testutil::user(&pool, "batch-other@example.com").await;
    for (id, owner) in [("proxy-box", &a), ("their-box", &b)] {
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES (?, ?, 'box', 'Proxies', 'now')").bind(id).bind(owner).execute(&pool).await.unwrap();
    }
    let (s, saved) = put(&app, &token, PID, json!({"name": "Blue", "doc": batch_doc(), "version": 0})).await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    let at = format!("/api/print/projects/{PID}/batches");
    let proxies = || async {
        sqlx::query_as::<_, (String, Option<String>, i64, bool)>("SELECT scryfall_id, container_id, qty, proxy FROM collection_items WHERE owner_id = ? ORDER BY scryfall_id")
            .bind(&a)
            .fetch_all(&pool)
            .await
            .unwrap()
    };

    // The preview: one set; the pictured printing kept apart from the reference one, a double-faced card once, the upload left out.
    let (s, v) = testutil::send(&app, Method::GET, &at, Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!((v["preview"]["copies"].as_i64(), v["preview"]["status"].as_str(), v["batches"].as_array().map(Vec::len)), (Some(4), Some("in_progress"), Some(0)));
    let line = |id: &str| v["preview"]["lines"].as_array().unwrap().iter().find(|l| l["scryfall_id"] == id).cloned().unwrap();
    assert_eq!((line(PRINT_SOL)["qty"].as_i64(), line(PRINT_SOL)["exact"].as_bool()), (Some(2), Some(false)));
    assert_eq!((line(PRINT_SOL_C19)["qty"].as_i64(), line(PRINT_SOL_C19)["exact"].as_bool()), (Some(1), Some(true)));
    assert_eq!(line(PRINT_DELVER)["qty"].as_i64(), Some(1));
    assert_eq!(v["preview"]["skipped"], json!([{"name": "My Own Card", "qty": 3}]));

    // Not done yet: nothing recorded.
    let body = |sets: i64, container: Option<&str>, version: i64| json!({"batch_id": "batch-0001", "sets": sets, "container_id": container, "version": version, "seen": 0});
    let (s, _) = testutil::send(&app, Method::POST, &at, Some(&token), Some(body(2, Some("proxy-box"), 1))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/status"), Some(&token), Some(json!({"status": "done"}))).await;
    assert!(proxies().await.is_empty(), "marking done records nothing");
    // A stale copy, bad sets, someone else's box: refused.
    for (req, want) in [(body(2, Some("proxy-box"), 7), StatusCode::CONFLICT), (body(0, None, 1), StatusCode::BAD_REQUEST), (body(101, None, 1), StatusCode::BAD_REQUEST), (body(1, Some("their-box"), 1), StatusCode::NOT_FOUND)] {
        let (s, v) = testutil::send(&app, Method::POST, &at, Some(&token), Some(req)).await;
        assert_eq!(s, want, "{v}");
    }
    let (s, v) = testutil::send(&app, Method::POST, &at, Some(&token), Some(json!({"batch_id": "batch-0001", "sets": 1.5, "version": 1}))).await;
    assert!(s.is_client_error(), "{v}");
    assert!(proxies().await.is_empty());

    let (s, v) = testutil::send(&app, Method::POST, &at, Some(&token), Some(body(2, Some("proxy-box"), 1))).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!((v["replayed"].as_bool(), v["batch"]["copies"].as_i64(), v["batch"]["sets"].as_i64(), v["batch"]["container_name"].as_str()), (Some(false), Some(8), Some(2), Some("Proxies")));
    let box_ = Some("proxy-box".to_string());
    let mut want = vec![(PRINT_SOL_C19.to_string(), box_.clone(), 2, true), (PRINT_SOL.to_string(), box_.clone(), 4, true), (PRINT_DELVER.to_string(), box_.clone(), 2, true)];
    want.sort();
    assert_eq!(proxies().await, want);

    // Sent again (a retry, a double click, a refreshed page with the same id): nothing more.
    let (s, v) = testutil::send(&app, Method::POST, &at, Some(&token), Some(body(2, Some("proxy-box"), 1))).await;
    assert_eq!((s, v["replayed"].as_bool()), (StatusCode::OK, Some(true)));
    let (s, _) = testutil::send(&app, Method::POST, &at, Some(&token), Some(body(3, Some("proxy-box"), 1))).await;
    assert_eq!(s, StatusCode::CONFLICT, "the same id for a different batch");
    // Done to in progress and back records nothing either.
    for status in ["in_progress", "done"] {
        testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/status"), Some(&token), Some(json!({"status": status}))).await;
    }
    assert_eq!(proxies().await, want);
    let (_, v) = testutil::send(&app, Method::GET, &at, Some(&token), None).await;
    assert_eq!(v["batches"].as_array().map(Vec::len), Some(1));
    assert_eq!(v["batches"][0]["skipped"], json!([{"name": "My Own Card", "qty": 6}]));
    // A new batch asked for by someone who hadn't seen that one (a stale tab): refused.
    let (s, _) = testutil::send(&app, Method::POST, &at, Some(&token), Some(json!({"batch_id": "batch-0002", "sets": 1, "version": 1, "seen": 0}))).await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(proxies().await, want);

    // Another account sees and records nothing of it; its own id can't meet this one's.
    let (s, _) = testutil::send(&app, Method::GET, &at, Some(&other), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::POST, &at, Some(&other), Some(body(2, None, 1))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM print_batches WHERE owner_id = ?").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(n, 1);
}

#[tokio::test]
async fn migration_0127_preserves_beside_on_legacy_empty_settings_dfc_projects() {
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use std::str::FromStr;

    let dir = tempfile::tempdir().unwrap();
    let url = format!("sqlite://{}", dir.path().join("legacy-print.db").display());
    let opts = SqliteConnectOptions::from_str(&url).unwrap().create_if_missing(true).foreign_keys(true);
    let pool = SqlitePoolOptions::new().max_connections(1).connect_with(opts).await.unwrap();
    let migrator = sqlx::migrate!("./migrations");
    let before_0127 = sqlx::migrate::Migrator {
        migrations: std::borrow::Cow::Owned(migrator.migrations.iter().filter(|m| m.version < 127).cloned().collect()),
        ..migrator
    };
    before_0127.run(&pool).await.unwrap();

    let (u, _) = testutil::user(&pool, "legacy-print@example.com").await;
    let insert = |id: &'static str, doc: Value, created_at: &'static str| {
        let pool = pool.clone();
        let u = u.clone();
        async move {
            sqlx::query("INSERT INTO print_projects (id, owner_id, name, doc, copies, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
                .bind(id)
                .bind(&u)
                .bind(id)
                .bind(doc.to_string())
                .bind(created_at)
                .bind(created_at)
                .execute(&pool)
                .await
                .unwrap();
        }
    };
    let dfc = json!({"id": "c1", "name": "Clearwater Pathway // Murkwater Pathway", "count": 1, "backName": "Murkwater Pathway"});
    let single = json!({"id": "c2", "name": "Sol Ring", "count": 1});

    // Empty settings + DFC created in the 7–16 Dec 2026 "beside" window -> pinned to "beside".
    insert("empty-dfc", json!({"cards": [&dfc], "settings": {}}), "2026-12-10T12:00:00Z").await;
    // Missing settings key + DFC in the same window -> pinned to "beside".
    insert("no-settings-dfc", json!({"cards": [&dfc]}), "2026-12-12T12:00:00Z").await;
    // Pre-Dec-7 empty settings + DFC -> untouched (remains "behind").
    insert("pre-dec7-dfc", json!({"cards": [&dfc], "settings": {}}), "2026-12-06T23:59:59Z").await;
    // Non-empty settings without dfcBacks + DFC -> untouched (already defaulted to "behind").
    insert("partial-dfc", json!({"cards": [&dfc], "settings": {"page": "a4"}}), "2026-12-10T12:00:00Z").await;
    // Explicit "behind" -> untouched.
    insert("explicit-behind", json!({"cards": [&dfc], "settings": {"dfcBacks": "behind"}}), "2026-12-10T12:00:00Z").await;
    // Empty settings without any DFC -> untouched (new DFCs added later print two-sided).
    insert("empty-single", json!({"cards": [&single], "settings": {}}), "2026-12-10T12:00:00Z").await;

    sqlx::migrate!("./migrations").run(&pool).await.unwrap();

    let read_dfc_beside = |id: &'static str| {
        let pool = pool.clone();
        async move {
            let raw: String = sqlx::query_scalar("SELECT doc FROM print_projects WHERE id = ?").bind(id).fetch_one(&pool).await.unwrap();
            let doc: Value = serde_json::from_str(&raw).unwrap();
            (doc["settings"]["dfcBacks"].as_str().map(str::to_string), sheet(&doc["settings"]).dfc_backs == DfcBacks::Beside)
        }
    };
    assert_eq!(read_dfc_beside("empty-dfc").await, (Some("beside".into()), true));
    assert_eq!(read_dfc_beside("no-settings-dfc").await, (Some("beside".into()), true));
    assert_eq!(read_dfc_beside("pre-dec7-dfc").await, (None, false));
    assert_eq!(read_dfc_beside("partial-dfc").await, (None, false));
    assert_eq!(read_dfc_beside("explicit-behind").await, (Some("behind".into()), false));
    assert_eq!(read_dfc_beside("empty-single").await, (None, false));
}

#[tokio::test]
async fn keeps_reprint_marks_privately_and_counts_them_in_list() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "reprints@example.com").await;

    let mut d = doc();
    d["cards"][0]["reprints"] = json!(["3", "0", "3", "4", "0:front", "01", "100"]); // count=4 -> keeps ["0", "3"]
    d["cards"][1]["count"] = json!(2);
    d["cards"][1]["reprints"] = json!(["1:two_sided", "0:front", "2:front", "0", "bad"]); // count=2 -> keeps ["0:front", "1:two_sided"]
    d["cards"][2]["reprints"] = json!(["0:front"]); // dropped (non-DFC)
    d["settings"]["dfcBacks"] = json!("both");

    let (s, saved) = put(&app, &token, PID, json!({"name": "Reprint Deck", "doc": d, "version": 0})).await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    assert_eq!(saved["copies"], 8, "reprint marks do not alter deck copy totals");
    assert_eq!(saved["doc"]["cards"][0]["reprints"], json!(["0", "3"]));
    assert_eq!(saved["doc"]["cards"][1]["reprints"], json!(["0:front", "1:two_sided"]));
    assert!(saved["doc"]["cards"][2].get("reprints").is_none());

    // Project list summarizes exact mode-aware reprint slots across dfcBacks modes:
    // "both": 2 Sol Ring + 1 sleeve + 1 two-sided = 4.
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"][0]["reprints"], json!(4));

    // "pair" counts the deck's and the deck box's copies the same way.
    sqlx::query("UPDATE print_projects SET doc = json_set(doc, '$.settings.dfcBacks', 'pair') WHERE id = ?").bind(PID).execute(&pool).await.unwrap();
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"][0]["reprints"], json!(4));

    // Switch to "beside": 1:two_sided expands to front+back (2) + 0:front (1) + 2 Sol Ring = 5!
    d["settings"]["dfcBacks"] = json!("beside");
    let (s, _) = put(&app, &token, PID, json!({"name": "Reprint Deck", "doc": d, "version": 1})).await;
    assert_eq!(s, StatusCode::OK);
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"][0]["reprints"], json!(5));

    // Switch to "behind" with both parts on copy 0: collapses 0:front + 0:two_sided into 1 slot (+ 2 Sol Ring = 3)!
    d["settings"]["dfcBacks"] = json!("behind");
    d["cards"][1]["reprints"] = json!(["0:front", "0:two_sided"]);
    let (s, _) = put(&app, &token, PID, json!({"name": "Reprint Deck", "doc": d, "version": 2})).await;
    assert_eq!(s, StatusCode::OK);
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"][0]["reprints"], json!(3));

    // Legacy project omitting dfcBacks keeps "behind" fallback: 0:front + 0:two_sided stays 1 slot (+ 2 Sol Ring = 3).
    d["settings"].as_object_mut().unwrap().remove("dfcBacks");
    let (s, _) = put(&app, &token, PID, json!({"name": "Reprint Deck", "doc": d, "version": 3})).await;
    assert_eq!(s, StatusCode::OK);
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"][0]["reprints"], json!(3));

    // Shared link never leaks private reprint marks.
    let (_, shared) = share_req(&app, &token, json!({"visibility": "link"})).await;
    let link = shared["share_token"].as_str().unwrap();
    let (s, seen) = testutil::send(&app, Method::GET, &format!("/api/public/print/{link}"), None, None).await;
    assert_eq!(s, StatusCode::OK, "{seen}");
    for c in seen["doc"]["cards"].as_array().unwrap() {
        assert!(c.get("reprints").is_none(), "shared project leaked reprints: {c}");
    }
}

#[tokio::test]
async fn keeps_a_reprint_project_and_where_its_cards_came_from_privately() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "combine@example.com").await;
    let mut d = doc();
    d["forReprints"] = json!(true);
    d["cards"][0]["from"] = json!("  Finish 02 ");
    d["cards"][1]["from"] = json!("");
    let (s, saved) = put(&app, &token, PID, json!({"name": "Reprint 03", "doc": d, "version": 0})).await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    assert_eq!(saved["doc"]["forReprints"], json!(true));
    assert_eq!(saved["doc"]["cards"][0]["from"], json!("Finish 02"));
    assert!(saved["doc"]["cards"][1].get("from").is_none());
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"][0]["for_reprints"], json!(true));

    let (_, shared) = share_req(&app, &token, json!({"visibility": "link"})).await;
    let link = shared["share_token"].as_str().unwrap();
    let (_, seen) = testutil::send(&app, Method::GET, &format!("/api/public/print/{link}"), None, None).await;
    assert!(seen["doc"].get("forReprints").is_none(), "{seen}");
    assert!(seen["doc"]["cards"].as_array().unwrap().iter().all(|c| c.get("from").is_none()), "{seen}");

    // Anything but true isn't the mark, and an ordinary project has none.
    d["forReprints"] = json!("yes");
    let (_, saved) = put(&app, &token, PID, json!({"name": "Reprint 03", "doc": d, "version": 1})).await;
    assert!(saved["doc"].get("forReprints").is_none());
    let (_, listed) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&token), None).await;
    assert_eq!(listed["projects"][0]["for_reprints"], json!(false));
}

#[tokio::test]
async fn saves_several_projects_together_or_none_of_them() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "together@example.com").await;
    let (_, other) = testutil::user(&pool, "together-other@example.com").await;
    let several = |token: String, body: Value| {
        let app = app.clone();
        async move { testutil::send(&app, Method::PUT, "/api/print/projects", Some(&token), Some(body)).await }
    };
    let read = |id: &'static str| {
        let (app, token) = (app.clone(), token.clone());
        async move { testutil::send(&app, Method::GET, &format!("/api/print/projects/{id}"), Some(&token), None).await }
    };
    put(&app, &token, PID, json!({"name": "Blue", "doc": doc(), "version": 0})).await;
    put(&app, &token, "proj-red-01", json!({"name": "Red", "doc": doc(), "version": 0})).await;
    let item = |id: &str, name: &str, version: i64| json!({"id": id, "name": name, "doc": doc(), "version": version});

    // One new project and two edits, answered as stored.
    let body = json!({"projects": [item("reprint-0003", "Reprint 03", 0), item(PID, "Blue 2", 1), item("proj-red-01", "Red 2", 1)]});
    let (s, saved) = several(token.clone(), body.clone()).await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    assert_eq!(saved["projects"].as_array().unwrap().iter().map(|p| (p["name"].as_str().unwrap(), p["version"].as_i64().unwrap())).collect::<Vec<_>>(), [("Reprint 03", 1), ("Blue 2", 2), ("Red 2", 2)]);

    // Sent again (its answer was lost), or with one stale or missing: nothing is made or changed.
    let (s, _) = several(token.clone(), body).await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, _) = several(token.clone(), json!({"projects": [item("reprint-0004", "Reprint 04", 0), item(PID, "Blue 3", 2), item("proj-red-01", "Red 3", 1)]})).await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, _) = several(token.clone(), json!({"projects": [item(PID, "Blue 3", 2), item("gone-project", "Gone", 1)]})).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(read("reprint-0004").await.0, StatusCode::NOT_FOUND);
    assert_eq!(read(PID).await.1["name"], json!("Blue 2"));

    // Another account's project can't be written, nor take its own down with it.
    let (s, _) = several(other.clone(), json!({"projects": [item("their-project", "Theirs", 0), item(PID, "Taken", 2)]})).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(read(PID).await.1["name"], json!("Blue 2"));
    let (_, theirs) = testutil::send(&app, Method::GET, "/api/print/projects", Some(&other), None).await;
    assert_eq!(theirs["projects"], json!([]));

    // One marked done since isn't added to.
    let (s, _) = testutil::send(&app, Method::POST, "/api/print/projects/reprint-0003/status", Some(&token), Some(json!({"status": "done"}))).await;
    assert_eq!(s, StatusCode::OK);
    let mut into = item("reprint-0003", "Reprint 03", 1);
    into["unprinted"] = json!(true);
    let (s, _) = several(token.clone(), json!({"projects": [into, item(PID, "Blue 3", 2)]})).await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(read(PID).await.1["version"], json!(2));
    let (s, _) = several(token.clone(), json!({"projects": []})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn keeps_a_cut_log_on_the_profile_by_mat() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "cuts@example.com").await;
    let (_, other) = testutil::user(&pool, "cuts-other@example.com").await;
    let (_, made) = profile_req(&app, &token, "profile-cameo-1", json!({"name": "Cameo", "settings": {"page": "letter", "cutMat": "electrostatic"}, "default": true})).await;
    assert_eq!(made["cut_log"], json!([]));
    let sheet = |id: &str| {
        json!({"id": id, "date": "2026-12-27", "mat": "electrostatic", "cutWith": {"cutShiftX": 0, "cutShiftY": -0.6},
               "readings": {"1-left": 0.1, "1-top": -0.05}, "says": {"cutShiftX": 0.1, "cutShiftY": -0.65}, "turn": 0.02, "stretchX": 0.1, "stretchY": -0.05, "spread": 0.06,
               "gauges": {"A": 4.1}, "paper": "Plain paper"})
    };
    let add = |body: Value| testutil::send(&app, Method::POST, "/api/print/profiles/profile-cameo-1/cuts", Some(&token), Some(body));
    let (s, p) = add(json!({"record": sheet("cut-1")})).await;
    assert_eq!(s, StatusCode::OK, "{p}");
    assert!((p["cut_log"][0]["says"]["cutShiftY"].as_f64().unwrap() + 0.65).abs() < 1e-9, "{p}");
    assert_eq!(p["cut_log"][0]["gauges"], json!({"A": 4.1}));
    assert_eq!(p["settings"], json!({"page": "letter", "cutMat": "electrostatic"}), "a sheet alone leaves the offset as it is");
    // A retry stays one sheet; with shift, the offset is set too; the calibration log is untouched.
    add(json!({"record": sheet("cut-1")})).await;
    let (_, p) = add(json!({"record": sheet("cut-2"), "shift": {"cutShiftX": 0.1, "cutShiftY": -0.65}})).await;
    assert_eq!(p["cut_log"].as_array().unwrap().len(), 2);
    assert_eq!((p["settings"]["cutShiftX"].as_f64(), p["settings"]["cutShiftY"].as_f64()), (Some(0.1), Some(-0.65)));
    assert_eq!(p["calibration_log"], json!([]));
    // Saving the profile's settings keeps its cut log.
    profile_req(&app, &token, "profile-cameo-1", json!({"name": "Cameo", "settings": {"page": "letter"}, "default": true})).await;
    let (_, list) = testutil::send(&app, Method::GET, "/api/print/profiles", Some(&token), None).await;
    assert_eq!(list["profiles"][0]["cut_log"].as_array().unwrap().len(), 2);
    // Readings alone: says and spread are worked out as one shift.
    let worked = crate::print::profiles::clean_cut_record(&json!({"date": "2026-12-27", "mat": "sticky", "cutWith": {"cutShiftX": 0.5, "cutShiftY": 0}, "readings": {"1-left": 0.2, "1-right": 0.4, "2-top": -0.3}})).unwrap();
    assert!((worked["says"]["cutShiftX"].as_f64().unwrap() - 0.8).abs() < 1e-9 && (worked["says"]["cutShiftY"].as_f64().unwrap() + 0.3).abs() < 1e-9, "{worked}");
    assert!((worked["spread"].as_f64().unwrap() - (0.02f64 / 3.0).sqrt()).abs() < 1e-9, "{worked}");
    assert_eq!((worked["turn"].as_f64(), worked["stretchX"].as_f64()), (Some(0.0), Some(0.0)));
    // The sheet says what its readings do, whatever a caller claims, and a retry sets nothing.
    let mut claims = sheet("cut-1");
    claims["says"] = json!({"cutShiftX": 3, "cutShiftY": 3});
    let (_, p) = add(json!({"record": claims, "shift": {"cutShiftX": 2, "cutShiftY": 2}})).await;
    assert_eq!(p["cut_log"].as_array().unwrap().len(), 2);
    assert!(p["settings"].get("cutShiftX").is_none(), "{p}");
    let claimed = crate::print::profiles::clean_cut_record(&claims).unwrap();
    assert!((claimed["says"]["cutShiftX"].as_f64().unwrap() - 0.1).abs() < 1e-9 && (claimed["says"]["cutShiftY"].as_f64().unwrap() + 0.65).abs() < 1e-9, "{claimed}");
    // Skip, put back, remove; an unknown sheet not found.
    let cut_url = |r: &str| format!("/api/print/profiles/profile-cameo-1/cuts/{r}");
    let (_, p) = testutil::send(&app, Method::PUT, &cut_url("cut-1"), Some(&token), Some(json!({"skip": true}))).await;
    assert_eq!(p["cut_log"][0]["skip"], true);
    let (_, p) = testutil::send(&app, Method::PUT, &cut_url("cut-1"), Some(&token), Some(json!({"skip": false}))).await;
    assert!(p["cut_log"][0].get("skip").is_none(), "{p}");
    let (_, p) = testutil::send(&app, Method::DELETE, &cut_url("cut-2"), Some(&token), None).await;
    assert_eq!(p["cut_log"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>(), ["cut-1"]);
    let (s, _) = testutil::send(&app, Method::DELETE, &cut_url("cut-9"), Some(&token), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // Malformed sheets are refused.
    let mut no_mat = sheet("cut-3");
    no_mat["mat"] = json!("cork");
    let mut far = sheet("cut-3");
    far["turn"] = json!(2.5);
    let mut off_scale = sheet("cut-3");
    off_scale["readings"]["1-left"] = json!(3);
    let mut one_axis = sheet("cut-3");
    one_axis["readings"] = json!({"1-left": 0.1});
    let mut wide = sheet("cut-3");
    wide["cutWith"]["cutShiftX"] = json!(3.5);
    let mut bad_key = sheet("cut-3");
    bad_key["readings"] = json!({"top-1": 0.1});
    let mut bad_gauge = sheet("cut-3");
    bad_gauge["gauges"] = json!({"a": 4.0});
    for bad in [json!({"record": no_mat}), json!({"record": far}), json!({"record": off_scale}), json!({"record": one_axis}), json!({"record": wide}), json!({"record": bad_key}), json!({"record": bad_gauge}), json!({"record": sheet("cut-3"), "shift": {"cutShiftX": 3.5, "cutShiftY": 0}})] {
        let (s, said) = add(bad).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{said}");
    }
    // Someone else's profile is not found.
    let (s, _) = testutil::send(&app, Method::POST, "/api/print/profiles/profile-cameo-1/cuts", Some(&other), Some(json!({"record": sheet("cut-4")}))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::PUT, &cut_url("cut-1"), Some(&other), Some(json!({"skip": true}))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = testutil::send(&app, Method::DELETE, &cut_url("cut-1"), Some(&other), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}
