use super::*;
use crate::testutil;
use axum::http::{Method, StatusCode};
use serde_json::json;

const PATH: &str = "/api/checklists";

/// Cards with images: Sol Ring with two printings (C21 263 has its own image), and Forest.
async fn seed(pool: &SqlitePool) {
    for (oracle, name, image) in [("o-sol", "Sol Ring", "https://img/sol-default.jpg"), ("o-forest", "Forest", "https://img/forest-default.jpg")] {
        sqlx::query("INSERT INTO cards (oracle_id, name, default_printing, image_small, updated_at) VALUES (?, ?, ?, ?, 'now')")
            .bind(oracle)
            .bind(name)
            .bind(format!("p-{oracle}"))
            .bind(image)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES (?, ?)").bind(name).bind(oracle).execute(pool).await.unwrap();
    }
    for (id, oracle, set, number, lang, image) in [
        ("p-sol-c21", "o-sol", "c21", "263", "en", "https://img/sol-c21.jpg"),
        ("p-sol-c21-ja", "o-sol", "c21", "263", "ja", "https://img/sol-c21-ja.jpg"),
        ("p-forest-tst", "o-forest", "tst", "1", "en", "https://img/forest-tst.jpg"),
    ] {
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, image_small, updated_at)
             VALUES (?, ?, 'x', ?, 'Set', ?, ?, ?, 'now')",
        )
        .bind(id)
        .bind(oracle)
        .bind(set)
        .bind(number)
        .bind(lang)
        .bind(image)
        .execute(pool)
        .await
        .unwrap();
    }
}

fn sheet() -> Value {
    json!({
        "op_id": "op-make-1",
        "title": "Proxy swaps",
        "intro": "Pull the real copies first.",
        "work": "docs/collection/proxy-swaps.md",
        "source": "swap_sheet",
        "steps": [
            {"id": "a", "section": "Ahoy Mateys", "why": "The real one is in the binder", "cards": [
                {"role": "out", "card": "Sol Ring", "set": "C21", "number": "263", "finish": "foil", "frame": "borderless", "proxy": true, "from": "Ahoy Mateys", "to": "Proxy box"},
                {"role": "in", "card": "sol ring", "printed": "Sol Ring", "from": "Binder", "to": "Ahoy Mateys", "qty": 1}]},
            {"cards": [{"card": "Forest", "set": "TST", "number": "99", "qty": 3, "from": "Bulk", "to": "Lands"}]},
            {"cards": [{"card": "Not A Card", "set": "tst", "number": "1"}]},
            {"cards": [{"card": "Sol Ring", "set": "tst", "number": "1"}]},
            {"cards": [{"card": "Mystery", "set": "zzz", "number": "1"}]}
        ]
    })
}

async fn make(app: &axum::Router, token: &str, body: Value) -> Value {
    let (status, made) = testutil::send(app, Method::POST, PATH, Some(token), Some(body)).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    made
}

/// A reply's step marks without their `uid`s, to compare the marks themselves.
fn marks_only(v: &Value) -> Value {
    match v {
        Value::Array(list) => Value::Array(list.iter().map(marks_only).collect()),
        Value::Object(map) => Value::Object(map.iter().filter(|(k, _)| k.as_str() != "uid").map(|(k, v)| (k.clone(), v.clone())).collect()),
        other => other.clone(),
    }
}

fn mark(op: &str, step: &str, status: &str, note: &str, at: &str) -> Value {
    json!({"op_id": op, "step": step, "status": status, "note": note, "at": at})
}

#[tokio::test]
async fn made_once_by_op_id_and_read_with_oracle_ids_and_images() {
    let (app, pool) = testutil::app().await;
    seed(&pool).await;
    let (_, token) = testutil::user(&pool, "me@example.com").await;
    let made = make(&app, &token, sheet()).await;
    let id = made["id"].as_str().unwrap().to_string();
    assert_eq!(made["title"], "Proxy swaps");
    assert_eq!(made["intro"], "Pull the real copies first.");
    assert_eq!(made["source"], "swap_sheet");
    assert_eq!(made["work"], "docs/collection/proxy-swaps.md");
    assert_eq!(made["archived_at"], Value::Null);
    assert_eq!(made["version"], 1);
    let steps = made["steps"].as_array().unwrap();
    // Ids: the given one, then each step's place.
    let ids: Vec<&str> = steps.iter().map(|s| s["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["a", "2", "3", "4", "5"]);
    assert_eq!(steps[0]["pos"], 0);
    assert_eq!(steps[0]["section"], "Ahoy Mateys");
    assert_eq!(steps[0]["status"], "open");
    assert_eq!(steps[0]["note"], "");
    assert_eq!(steps[0]["marked_at"], Value::Null);

    let out = &steps[0]["cards"][0];
    assert_eq!(out["role"], "out");
    assert_eq!(out["set"], "C21");
    assert_eq!(out["finish"], "foil");
    assert_eq!(out["frame"], "borderless");
    assert_eq!(out["color"], "C", "a colorless card's pile");
    assert_eq!(out["proxy"], true);
    assert_eq!(out["qty"], 1);
    assert_eq!(out["oracle_id"], "o-sol");
    assert_eq!(out["image"], "https://img/sol-c21.jpg", "that printing's image, English first");
    let into = &steps[0]["cards"][1];
    assert_eq!(into["oracle_id"], "o-sol", "any case");
    assert_eq!(into["image"], "https://img/sol-default.jpg", "no printing: the card's own image");
    assert_eq!(into["printed"], Value::Null, "a printed name that is the card's name isn't kept");
    assert_eq!(into["role"], "in");
    // A number Yama doesn't have: the card's own image.
    let forest = &steps[1]["cards"][0];
    assert_eq!(forest["role"], "move", "a lone card moves");
    assert_eq!((forest["oracle_id"].as_str(), forest["image"].as_str(), forest["qty"].as_i64()), (Some("o-forest"), Some("https://img/forest-default.jpg"), Some(3)));
    // An unknown name with a known printing: that printing.
    assert_eq!((steps[2]["cards"][0]["oracle_id"].as_str(), steps[2]["cards"][0]["image"].as_str()), (Some("o-forest"), Some("https://img/forest-tst.jpg")));
    // A printing of another card: the named card's own image.
    assert_eq!((steps[3]["cards"][0]["oracle_id"].as_str(), steps[3]["cards"][0]["image"].as_str()), (Some("o-sol"), Some("https://img/sol-default.jpg")));
    // Nothing known.
    assert_eq!((&steps[4]["cards"][0]["oracle_id"], &steps[4]["cards"][0]["image"], &steps[4]["cards"][0]["color"]), (&Value::Null, &Value::Null, &Value::Null));

    // The same op again is the same checklist.
    let again = make(&app, &token, sheet()).await;
    assert_eq!(again["id"], made["id"]);
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM checklists").fetch_one(&pool).await.unwrap();
    assert_eq!(n, 1);

    let (status, read) = testutil::send(&app, Method::GET, &format!("{PATH}/{id}"), Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(read, made);

    let (_, list) = testutil::send(&app, Method::GET, PATH, Some(&token), None).await;
    let list = list["checklists"].as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["id"], made["id"]);
    assert_eq!(list[0]["counts"], json!({"total": 5, "open": 5, "done": 0, "skipped": 0, "missing": 0}));
    assert_eq!(list[0]["version"], 1);
    assert!(list[0].get("steps").is_none());

    let (status, _) = testutil::send(&app, Method::GET, PATH, None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn marks_are_last_writer_wins_and_report_duplicates_stale_and_unknown_steps() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "me@example.com").await;
    let made = make(&app, &token, json!({"title": "Sort", "steps": [{"cards": [{"card": "Sol Ring"}]}, {"cards": [{"card": "Forest"}]}]})).await;
    let id = made["id"].as_str().unwrap();
    let path = format!("{PATH}/{id}/marks");
    let before: String = sqlx::query_scalar("SELECT updated_at FROM checklists").fetch_one(&pool).await.unwrap();
    sqlx::query("UPDATE checklists SET updated_at = '2000-01-01T00:00:00Z'").execute(&pool).await.unwrap();

    let send = |ops: Value| {
        let app = app.clone();
        let token = token.clone();
        let path = path.clone();
        async move { testutil::send(&app, Method::POST, &path, Some(&token), Some(json!({"ops": ops}))).await }
    };
    let (status, r) = send(json!([
        mark("op-b", "1", "done", "in the binder", "2026-12-04T10:00:00Z"),
        mark("op-x", "9", "done", "", "2026-12-04T10:00:00Z"),
        mark("op-y", "2", "lost", "", "2026-12-04T10:00:00Z"),
        mark("op-c", "2", "missing", "not in bulk", "2026-12-04T10:00:00Z"),
    ]))
    .await;
    assert_eq!(status, StatusCode::OK, "{r}");
    let statuses: Vec<&str> = r["results"].as_array().unwrap().iter().map(|x| x["status"].as_str().unwrap()).collect();
    assert_eq!(statuses, ["applied", "rejected", "rejected", "applied"]);
    assert_eq!(r["results"][1]["error"], "this checklist has no step 9");
    assert_eq!(r["results"][2]["error"], "status is open, done, skipped or missing");
    assert!(r["results"][0].get("error").is_none());
    // Each step's mark comes back with the step's uid, so a page applies it only to the same action.
    assert_eq!(r["steps"][0]["uid"], made["steps"][0]["uid"]);
    assert_eq!(marks_only(&r["steps"]), json!([
        {"id": "1", "status": "done", "note": "in the binder", "marked_at": "2026-12-04T10:00:00.000Z"},
        {"id": "2", "status": "missing", "note": "not in bulk", "marked_at": "2026-12-04T10:00:00.000Z"},
    ]));
    let after: String = sqlx::query_scalar("SELECT updated_at FROM checklists").fetch_one(&pool).await.unwrap();
    assert!(after >= before, "a mark bumps the checklist");

    // The same op again; an older one; a tie the greater op id wins and one it loses; a newer one.
    let (_, r) = send(json!([
        mark("op-b", "1", "done", "in the binder", "2026-12-04T10:00:00Z"),
        mark("op-a", "1", "skipped", "", "2026-12-04T09:00:00Z"),
        mark("op-a2", "2", "open", "", "2026-12-04T10:00:00Z"),
        mark("op-d", "2", "skipped", "nah", "2026-12-04T10:00:00Z"),
        mark("op-e", "1", "open", "", "2026-12-04T10:30:00+01:00"),
    ]))
    .await;
    let statuses: Vec<&str> = r["results"].as_array().unwrap().iter().map(|x| x["status"].as_str().unwrap()).collect();
    assert_eq!(statuses, ["duplicate", "stale", "stale", "applied", "stale"], "{r}");
    assert_eq!(marks_only(&r["steps"][1]), json!({"id": "2", "status": "skipped", "note": "nah", "marked_at": "2026-12-04T10:00:00.000Z"}));

    // Back to open, clearing the note; a time far ahead counts as now.
    let (_, r) = send(json!([mark("op-f", "1", "open", "", "2026-12-04T10:00:01Z"), mark("op-g", "2", "done", "", "2999-01-01T00:00:00Z")])).await;
    assert_eq!(marks_only(&r["steps"][0]), json!({"id": "1", "status": "open", "note": "", "marked_at": "2026-12-04T10:00:01.000Z"}));
    let future = r["steps"][1]["marked_at"].as_str().unwrap();
    assert!(future < "2100" && future > "2026", "{future}");

    // A whole request that isn't marks is refused; so is an empty or too long one.
    let (status, _) = testutil::send(&app, Method::POST, &path, Some(&token), Some(json!({"ops": "done"}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = send(json!([])).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let many: Vec<Value> = (0..=MAX_MARKS).map(|i| mark(&format!("op-{i}"), "1", "done", "", "2026-12-04T10:00:00Z")).collect();
    let (status, r) = send(json!(many)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{r}");
    // A note that's too long, or a time that isn't one, is that op's refusal.
    let (_, r) = send(json!([mark("op-h", "1", "done", &"n".repeat(MAX_NOTE + 1), "2026-12-04T12:00:00Z"), mark("op-i", "1", "done", "", "yesterday")])).await;
    assert_eq!(r["results"][0]["status"], "rejected");
    assert_eq!(r["results"][0]["error"], "note is too long: at most 500 characters");
    assert_eq!(r["results"][1]["status"], "rejected");

    let (_, list) = testutil::send(&app, Method::GET, PATH, Some(&token), None).await;
    assert_eq!(list["checklists"][0]["counts"], json!({"total": 2, "open": 1, "done": 1, "skipped": 0, "missing": 0}));

    // A tick from a clock far ahead counted as now; another device's newer tick then wins; the
    // first one sent again (its reply was lost) is the same op, not a new now, so it can't win back.
    let soon = (Utc::now() + Duration::minutes(1)).to_rfc3339_opts(SecondsFormat::Millis, true);
    let (_, r) = send(json!([mark("op-fast", "1", "done", "", "2999-01-01T00:00:00Z")])).await;
    assert_eq!(r["results"][0]["status"], "applied");
    let (_, r) = send(json!([mark("op-other", "1", "missing", "", &soon)])).await;
    assert_eq!(r["results"][0]["status"], "applied", "{r}");
    let (_, r) = send(json!([mark("op-fast", "1", "done", "", "2999-01-01T00:00:00Z")])).await;
    assert_eq!(r["results"][0]["status"], "duplicate");
    assert_eq!(r["steps"][0]["status"], "missing");
    // Times compare to the millisecond, as stored: a later-sent finer time in the same
    // millisecond is a tie the op id settles, the same way on every read.
    // (Two minutes ahead: newer than step 2's last mark, inside the five minutes a clock may lead.)
    let second = (Utc::now() + Duration::minutes(2)).format("%Y-%m-%dT%H:%M:%S").to_string();
    let (_, r) = send(json!([
        mark("op-z", "2", "skipped", "", &format!("{second}.123900Z")),
        mark("op-y", "2", "done", "", &format!("{second}.123100Z")),
    ]))
    .await;
    let statuses: Vec<&str> = r["results"].as_array().unwrap().iter().map(|x| x["status"].as_str().unwrap()).collect();
    assert_eq!(statuses, ["applied", "stale"], "{r}");
    assert_eq!(r["steps"][0]["marked_at"], format!("{second}.123Z"));

    // A step remembers only its last few ops: ticks can't grow the database past the checklist.
    let flood: Vec<Value> = (0..40).map(|i| mark(&format!("flood-{i}"), "2", "done", "", "2026-12-04T09:00:00Z")).collect();
    let (_, r) = send(json!(flood)).await;
    assert!(r["results"].as_array().unwrap().iter().all(|x| x["status"] == "stale"), "{r}");
    let recent: String = sqlx::query_scalar("SELECT recent_ops FROM checklist_steps WHERE id = '2'").fetch_one(&pool).await.unwrap();
    assert_eq!(serde_json::from_str::<Vec<String>>(&recent).unwrap().len(), RECENT_OPS);
    let tombstones: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM applied_ops").fetch_one(&pool).await.unwrap();
    assert_eq!(tombstones, 0);
}

#[tokio::test]
async fn a_tick_is_for_the_step_it_was_made_on() {
    let (app, pool) = testutil::app().await;
    let (owner, token) = testutil::user(&pool, "me@example.com").await;
    let step = |card: &str, to: &str| json!({"id": "1", "cards": [{"card": card, "from": "Playables", "to": to}]});
    let made = make(&app, &token, json!({"title": "Pull", "steps": [step("Sol Ring", "Elves spares"), {"id": "2", "cards": [{"card": "Forest"}]}]})).await;
    let id = made["id"].as_str().unwrap().to_string();
    let first = made["steps"][0]["uid"].as_str().unwrap().to_string();
    let path = format!("{PATH}/{id}/marks");
    let tick = |op: &str, uid: &str| json!({"ops": [{"op_id": op, "step": "1", "uid": uid, "status": "done", "note": "", "at": "2026-12-04T10:00:00Z"}]});
    let (_, r) = testutil::send(&app, Method::POST, &path, Some(&token), Some(tick("op-1", &first))).await;
    assert_eq!(r["results"][0]["status"], "applied", "{r}");

    // Said differently (a reason, a printed name): the same action keeps its uid and its tick.
    let new = |card: &str, to: &str, why: &str| parse_new(&json!({"title": "Pull", "steps": [{"id": "1", "why": why, "cards": [{"card": card, "printed": "Ring", "from": "Playables", "to": to}]}]})).unwrap();
    assert_eq!(replace(&pool, &owner, &id, &new("Sol Ring", "Elves spares", "Ramp")).await.unwrap(), 1);
    let read1 = read(&pool, &owner, &id).await.unwrap();
    assert_eq!((read1["steps"][0]["uid"].as_str(), read1["steps"][0]["status"].as_str(), read1["version"].as_i64()), (Some(first.as_str()), Some("done"), Some(2)));

    // Going somewhere else is another action: a new uid, open, and a tick made before is refused.
    assert_eq!(replace(&pool, &owner, &id, &new("Sol Ring", "Bulk Colorless", "Ramp")).await.unwrap(), 0);
    let read2 = read(&pool, &owner, &id).await.unwrap();
    let second = read2["steps"][0]["uid"].as_str().unwrap();
    assert_ne!(second, first);
    assert_eq!(read2["steps"][0]["status"], "open");
    let (_, r) = testutil::send(&app, Method::POST, &path, Some(&token), Some(tick("op-2", &first))).await;
    assert_eq!(r["results"][0]["status"], "rejected");
    assert_eq!(r["results"][0]["error"], "step 1 changed since it was ticked: tick it again");
    assert_eq!(r["steps"][0]["status"], "open");
    let (_, r) = testutil::send(&app, Method::POST, &path, Some(&token), Some(tick("op-3", second))).await;
    assert_eq!(r["results"][0]["status"], "applied");
}

#[tokio::test]
async fn only_the_owner_reads_marks_archives_or_deletes_one() {
    let (app, pool) = testutil::app().await;
    let (_, mine) = testutil::user(&pool, "me@example.com").await;
    let (_, theirs) = testutil::user(&pool, "them@example.com").await;
    let made = make(&app, &mine, json!({"op_id": "same-op", "title": "Mine", "steps": [{"cards": [{"card": "Sol Ring"}]}]})).await;
    let id = made["id"].as_str().unwrap();
    let one = format!("{PATH}/{id}");

    // Someone else: nothing listed, and a 404 for every route.
    let (_, list) = testutil::send(&app, Method::GET, PATH, Some(&theirs), None).await;
    assert_eq!(list, json!({"checklists": []}));
    for (method, path, body) in [
        (Method::GET, one.clone(), None),
        (Method::PATCH, one.clone(), Some(json!({"archived": true}))),
        (Method::DELETE, one.clone(), None),
        (Method::POST, format!("{one}/marks"), Some(json!({"ops": [mark("op-1", "1", "done", "", "2026-12-04T10:00:00Z")]}))),
    ] {
        let (status, r) = testutil::send(&app, method.clone(), &path, Some(&theirs), body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}: {r}");
    }
    // Their own op id doesn't find mine: it makes theirs.
    let their = make(&app, &theirs, json!({"op_id": "same-op", "title": "Theirs", "steps": [{"cards": [{"card": "Forest"}]}]})).await;
    assert_ne!(their["id"], made["id"]);
    let (_, r) = testutil::send(&app, Method::GET, &one, Some(&mine), None).await;
    assert_eq!(r["steps"][0]["status"], "open");
    assert_eq!(r["title"], "Mine");

    // The owner renames, archives, brings back and deletes it.
    let (status, s) = testutil::send(&app, Method::PATCH, &one, Some(&mine), Some(json!({"title": "Renamed", "archived": true}))).await;
    assert_eq!(status, StatusCode::OK, "{s}");
    assert_eq!(s["title"], "Renamed");
    assert!(s["archived_at"].is_string());
    assert_eq!(s["counts"]["total"], 1);
    let (_, s) = testutil::send(&app, Method::PATCH, &one, Some(&mine), Some(json!({"archived": false}))).await;
    assert_eq!(s["archived_at"], Value::Null);
    assert_eq!(s["title"], "Renamed");
    let (status, _) = testutil::send(&app, Method::PATCH, &one, Some(&mine), Some(json!({"title": " "}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, r) = testutil::send(&app, Method::DELETE, &one, Some(&mine), None).await;
    assert_eq!((status, r), (StatusCode::OK, json!({"ok": true})));
    let (status, _) = testutil::send(&app, Method::GET, &one, Some(&mine), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let steps: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM checklist_steps WHERE checklist_id = ?").bind(id).fetch_one(&pool).await.unwrap();
    assert_eq!(steps, 0);
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM checklists").fetch_one(&pool).await.unwrap();
    assert_eq!(left, 1, "theirs stays");
}

#[tokio::test]
async fn refuses_what_isnt_a_checklist_in_plain_words() {
    let (app, pool) = testutil::app().await;
    let (me, token) = testutil::user(&pool, "me@example.com").await;
    let refused = |body: Value| {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (status, r) = testutil::send(&app, Method::POST, PATH, Some(&token), Some(body)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{r}");
            r["error"].as_str().unwrap().to_string()
        }
    };
    let card = json!({"card": "Sol Ring"});
    let step = json!({"cards": [card]});
    assert_eq!(refused(json!({"steps": [step]})).await, "title is missing: a checklist needs a title");
    assert_eq!(refused(json!({"title": "x".repeat(MAX_TITLE + 1), "steps": [step]})).await, "title is too long: at most 200 characters");
    assert_eq!(refused(json!({"title": "T", "steps": []})).await, "a checklist needs at least one step");
    assert_eq!(refused(json!({"title": "T", "steps": [step], "source": "assistant"})).await, "source is app or swap_sheet");
    assert_eq!(refused(json!({"title": "T", "steps": [{"cards": []}]})).await, "step 1: a step has one card (moving) or two (one out, one in)");
    assert_eq!(
        refused(json!({"title": "T", "steps": [{"cards": [{"card": "A", "role": "out"}, {"card": "B", "role": "out"}]}]})).await,
        "step 1: a step with two cards is a swap: one card with role out and one with role in"
    );
    assert_eq!(refused(json!({"title": "T", "steps": [step, {"cards": [{"role": "in"}]}]})).await, "step 2, card 1: card (the card's Oracle name) is missing");
    assert_eq!(refused(json!({"title": "T", "steps": [{"cards": [{"card": "A", "set": "TOOLONGSETCODE"}]}]})).await, "step 1, card 1: set is too long: at most 10 characters");
    assert_eq!(refused(json!({"title": "T", "steps": [{"cards": [{"card": "A", "qty": 0}]}]})).await, "step 1, card 1: qty must be a whole number from 1 to 100");
    assert_eq!(refused(json!({"title": "T", "steps": [{"cards": [{"card": "A", "finish": "shiny"}]}]})).await, "step 1, card 1: finish is nonfoil, foil or etched");
    assert_eq!(refused(json!({"title": "T", "steps": [{"id": "x", "cards": [card]}, {"id": "x", "cards": [card]}]})).await, "step id x is used twice; each step's id is its own");
    let too_many: Vec<Value> = (0..=MAX_STEPS).map(|_| step.clone()).collect();
    assert!(refused(json!({"title": "T", "steps": too_many})).await.starts_with("a checklist has at most 2000 steps"));

    // Ids not given take their place, or the next free one.
    let r = make(&app, &token, json!({"title": "T", "steps": [{"id": "2", "cards": [card]}, step, {"id": 7, "cards": [card]}]})).await;
    let ids: Vec<&str> = r["steps"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["2", "2-2", "7"]);
    // 2,000 steps fit in one request.
    let full: Vec<Value> = (0..MAX_STEPS)
        .map(|i| json!({"section": "A deck with a long name", "why": "Because the binder copy is the real one", "cards": [
            {"role": "out", "card": "Sol Ring", "set": "C21", "number": "263", "from": "The deck", "to": "Proxy box/Pack A"},
            {"role": "in", "card": format!("Card {i}"), "printed": "Printed name", "from": "Binder", "to": "The deck"}]}))
        .collect();
    let r = make(&app, &token, json!({"title": "Big", "steps": full})).await;
    assert_eq!(r["steps"].as_array().unwrap().len(), MAX_STEPS);

    // The account's cap.
    for i in 0..MAX_CHECKLISTS - 2 {
        sqlx::query("INSERT INTO checklists (id, owner_id, title, source, created_at, updated_at) VALUES (?, ?, 'old', 'app', 't', 't')")
            .bind(format!("old-{i}"))
            .bind(&me)
            .execute(&pool)
            .await
            .unwrap();
    }
    assert!(refused(json!({"title": "One too many", "steps": [step]})).await.starts_with("There are already 200 checklists"));
}

#[tokio::test]
async fn go_with_the_account() {
    let (app, pool) = testutil::app().await;
    let (pat, token) = testutil::user(&pool, "pat@example.com").await;
    let made = make(&app, &token, json!({"title": "Sort", "steps": [{"cards": [{"card": "Sol Ring"}]}]})).await;
    let (_, r) = testutil::send(&app, Method::POST, &format!("{PATH}/{}/marks", made["id"].as_str().unwrap()), Some(&token), Some(json!({"ops": [mark("op-1", "1", "done", "", "2026-12-04T10:00:00Z")]}))).await;
    assert_eq!(r["results"][0]["status"], "applied");
    let (status, r) = testutil::send(&app, Method::DELETE, "/api/me", Some(&token), Some(json!({"confirm_email": "pat@example.com"}))).await;
    assert_eq!(status, StatusCode::OK, "{r}");
    for table in ["checklists", "checklist_steps"] {
        let n: i64 = sqlx::query_scalar(AssertSqlSafe(format!("SELECT COUNT(*) FROM {table} WHERE owner_id = ?"))).bind(&pat).fetch_one(&pool).await.unwrap();
        assert_eq!(n, 0, "{table}");
    }
}

#[test]
fn a_card_sorts_to_its_color_pile_as_bryans_sheets_say_it() {
    assert_eq!(pile_color("Artifact", "", ""), "C");
    assert_eq!(pile_color("Instant", "U", "U"), "U");
    assert_eq!(pile_color("Legendary Creature — Elf", "GBU", "BGU"), "U/B/G", "WUBRG order");
    assert_eq!(pile_color("Land", "", ""), "Land");
    assert_eq!(pile_color("Land — Island Swamp", "", "UB"), "Land (U/B)");
    assert_eq!(pile_color("Snow Land", "", "G"), "Land (G)");
    // A double-faced card: the front face decides; no colors of its own means its identity.
    assert_eq!(pile_color("Creature — Human Wizard // Creature — Human Insect", "", "U"), "U");
    assert_eq!(pile_color("Sorcery // Land", "", "R"), "R", "a modal spell with a land back is a spell");
    assert_eq!(pile_color("Creature — Elf Warrior // Land", "", "G"), "G");
    assert_eq!(pile_color("Enchantment Creature — Island Lands", "W", "W"), "W", "only the word Land, not a type that contains it");
}

#[tokio::test]
async fn an_account_keeps_at_most_ten_thousand_steps() {
    let (app, pool) = testutil::app().await;
    let (owner, token) = testutil::user(&pool, "me@example.com").await;
    let sheet = |n: usize| json!({"title": "Big", "steps": (0..n).map(|i| json!({"cards": [{"card": format!("Card {i}")}]})).collect::<Vec<_>>()});
    for _ in 0..5 {
        make(&app, &token, sheet(MAX_STEPS)).await;
    }
    // Full: another step is refused in plain words, and nothing is made.
    let (status, body) = testutil::send(&app, Method::POST, PATH, Some(&token), Some(sheet(1))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"].as_str().unwrap().contains("at most 10000"), "{body}");
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM checklists").fetch_one(&pool).await.unwrap();
    assert_eq!(n, 5);
    // Replacing one counts its own steps out first: the same size fits, a bigger one doesn't.
    let id: String = sqlx::query_scalar("SELECT id FROM checklists LIMIT 1").fetch_one(&pool).await.unwrap();
    replace(&pool, &owner, &id, &parse_new(&sheet(MAX_STEPS)).unwrap()).await.unwrap();
    // Another account has its own room.
    let (_, theirs) = testutil::user(&pool, "them@example.com").await;
    make(&app, &theirs, sheet(1)).await;
}

#[tokio::test]
async fn an_assistant_closes_out_a_sheet_longer_than_one_batch_of_ticks() {
    let (_, pool) = testutil::app().await;
    let (owner, _) = testutil::user(&pool, "me@example.com").await;
    let steps: Vec<Value> = (0..MAX_MARKS + 100).map(|i| json!({"cards": [{"card": format!("Card {i}"), "from": "Box A", "to": "Box B"}]})).collect();
    let new = parse_new(&json!({"title": "Big sort", "steps": steps})).unwrap();
    let (id, _) = create(&pool, &owner, &new, "assistant", None).await.unwrap();
    let marked = assistant_marks(&pool, &owner, &id, Chosen::AllOpen, "done", None).await.unwrap();
    assert_eq!((marked.applied.len(), marked.unchanged.len(), marked.kept.len()), (MAX_MARKS + 100, 0, 0));
    let s = summary(&pool, &owner, &id).await.unwrap().unwrap();
    assert_eq!((s.done, s.open), ((MAX_MARKS + 100) as i64, 0));
    let by: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM checklist_steps WHERE checklist_id = ? AND marked_by = 'assistant'").bind(&id).fetch_one(&pool).await.unwrap();
    assert_eq!(by, (MAX_MARKS + 100) as i64);
    // Another account's id is not found, and nothing of it changes.
    let (other, _) = testutil::user(&pool, "them@example.com").await;
    let err = assistant_marks(&pool, &other, &id, Chosen::AllOpen, "open", None).await.unwrap_err();
    assert!(matches!(err, AppError::NotFound(_)), "{err}");
}
