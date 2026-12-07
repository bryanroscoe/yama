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
    for s in [json!({"page": {"nested": 1}}), json!({"bad key": 1}), json!({"page": "x".repeat(40)}), json!({"skip": [1, 9999]}), json!("letter")] {
        let mut d = doc();
        d["settings"] = s.clone();
        assert!(clean_doc(&d).is_err(), "{s}");
    }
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
    d["cards"][2]["name"] = json!("Pat Smith - 123 Main Street");
    d["cards"][0]["front"]["source"] = json!("Buy at https://spam.example");
    d["back"]["name"] = json!("Back from https://spam.example");
    d["cards"][2]["nameFromFile"] = json!(true);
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
    assert_eq!(seen["doc"]["cards"][2]["front"]["key"], "a".repeat(64));
    assert!(seen.get("id").is_none() && seen.get("owner_id").is_none());

    // Public: listed on the profile, links taken out.
    let (_, shared) = testutil::send(&app, Method::POST, &format!("/api/print/projects/{PID}/share"), Some(&token), Some(json!({"visibility": "public"}))).await;
    assert_eq!(shared["share_token"], link.as_str(), "the same link");
    let (_, seen) = testutil::send(&app, Method::GET, &format!("/api/public/print/{link}"), None, None).await;
    assert!(!seen["name"].as_str().unwrap().contains("https://"), "{}", seen["name"]);
    assert!(!seen["doc"]["cards"][0]["name"].as_str().unwrap().contains("https://"));
    assert!(!seen["doc"]["cards"][0]["front"]["source"].as_str().unwrap().contains("https://"), "a picture's source is filtered too");
    assert!(!seen["doc"]["back"]["name"].as_str().unwrap().contains("https://"), "and the card back's file name");
    assert_eq!(seen["doc"]["cards"][0]["front"]["id"], SOL, "its id is untouched");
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
    assert_eq!(v["settings"], json!({"page": "a4", "bleed": 2}));
    let (s, _) = testutil::send(&app, Method::PUT, "/api/print/defaults", Some(&token), Some(json!({"settings": {"page": {"x": 1}}}))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    testutil::send(&app, Method::PUT, "/api/print/defaults", Some(&token), Some(json!({"settings": null}))).await;
    let (_, v) = testutil::send(&app, Method::GET, "/api/print/defaults", Some(&token), None).await;
    assert_eq!(v["settings"], Value::Null);
}
