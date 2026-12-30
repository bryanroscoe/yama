//! The admin area: who may reach it, deleting an account completely, last-seen times, global lab
//! runs, and the usage and server pages.

use super::delete::{USER_COLUMNS, delete_rows};
use crate::testutil::{app, deck, send, user};
use crate::util::now;
use axum::http::{Method, StatusCode};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicUsize, Ordering};

async fn admin(pool: &SqlitePool, email: &str) -> (String, String) {
    let (id, token) = user(pool, email).await;
    sqlx::query("UPDATE users SET is_admin = 1 WHERE id = ?").bind(&id).execute(pool).await.unwrap();
    (id, token)
}

/// Every admin route, with a body where it takes one.
fn admin_routes() -> Vec<(Method, &'static str, Option<Value>)> {
    vec![
        (Method::GET, "/api/admin/users", None),
        (Method::POST, "/api/admin/users/someone/disable", None),
        (Method::POST, "/api/admin/users/someone/enable", None),
        (Method::DELETE, "/api/admin/users/someone", Some(json!({"confirm_email": "x@example.com"}))),
        (Method::POST, "/api/admin/users/someone/invite", None),
        (Method::DELETE, "/api/admin/users/someone/invite", None),
        (Method::POST, "/api/admin/users/someone/power", None),
        (Method::DELETE, "/api/admin/users/someone/power", None),
        (Method::GET, "/api/admin/usage", None),
        (Method::GET, "/api/admin/server", None),
        (Method::GET, "/api/admin/perf", None),
        (Method::POST, "/api/admin/watch/some-game/stop", None),
        (Method::GET, "/api/admin/lab-runs", None),
        (Method::PATCH, "/api/admin/lab-runs/some-run", Some(json!({"name": "x"}))),
        (Method::DELETE, "/api/admin/lab-runs/some-run", None),
        (Method::GET, "/api/invites", None),
        (Method::POST, "/api/invites", Some(json!({"email": "friend@example.com"}))),
        (Method::DELETE, "/api/invites/friend@example.com", None),
        (Method::POST, "/api/admin/users/someone/view", None),
        (Method::GET, "/api/admin/views", None),
        (Method::GET, "/api/admin/advisor-shared", None),
        (Method::PUT, "/api/admin/users/someone/advisor-shared", Some(json!({"daily_limit": null}))),
        (Method::DELETE, "/api/admin/users/someone/advisor-shared", None),
    ]
}

#[tokio::test]
async fn admin_routes_look_like_unknown_routes_to_everyone_else() {
    let (app, pool) = app().await;
    let (_, token) = user(&pool, "pat@example.com").await;
    for (method, path, body) in admin_routes() {
        let (status, answer) = send(&app, method.clone(), path, Some(&token), body.clone()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
        assert_eq!(answer["error"], "API route not found", "{method} {path}");
        let (status, _) = send(&app, method.clone(), path, None, body).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path} signed out");
    }
    // Nothing changed on the way.
    let invites: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invites").fetch_one(&pool).await.unwrap();
    assert_eq!(invites, 0);
    let grants: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM advisor_shared_access").fetch_one(&pool).await.unwrap();
    assert_eq!(grants, 0);
}

#[tokio::test]
async fn admins_reach_the_pages() {
    let (app, pool) = app().await;
    let (_, token) = admin(&pool, "bryan@example.com").await;
    let (_, _) = user(&pool, "pat@example.com").await;
    let (status, usage) = send(&app, Method::GET, "/api/admin/usage", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{usage}");
    assert_eq!(usage["totals"]["accounts"], 2);
    let pat = usage["accounts"].as_array().unwrap().iter().find(|a| a["email"] == "pat@example.com").unwrap();
    assert_eq!(pat["limits"]["advisor_per_day"], crate::advisor::DAILY_INVITED);
    assert_eq!(pat["advisor_reason"], "off", "no advisor on a test server");
    let me = usage["accounts"].as_array().unwrap().iter().find(|a| a["email"] == "bryan@example.com").unwrap();
    assert!(me["limits"]["advisor_per_day"].is_null(), "admins have no limits");

    let (status, server) = send(&app, Method::GET, "/api/admin/server", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK, "{server}");
    assert_eq!(server["engine"]["label"], yama_play::lab::ENGINE);
    assert!(!server["version"].as_str().unwrap().is_empty());
    assert_eq!(server["advisor"]["enabled"], false);
    assert!(server["advisor"]["reachable"].is_null());

    let (status, _) = send(&app, Method::GET, "/api/admin/lab-runs", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(&app, Method::POST, "/api/admin/watch/no-such-game/stop", Some(&token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

// ── last seen ──────────────────────────────────────────────────────────────

async fn last_seen(pool: &SqlitePool, id: &str) -> Option<String> {
    sqlx::query_scalar("SELECT last_seen_at FROM users WHERE id = ?").bind(id).fetch_one(pool).await.unwrap()
}

async fn set_last_seen(pool: &SqlitePool, id: &str, minutes_ago: i64) -> String {
    let t = (chrono::Utc::now() - chrono::Duration::minutes(minutes_ago)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    sqlx::query("UPDATE users SET last_seen_at = ? WHERE id = ?").bind(&t).bind(id).execute(pool).await.unwrap();
    t
}

#[tokio::test]
async fn last_seen_is_written_at_most_once_an_hour() {
    let (app, pool) = app().await;
    let (id, token) = user(&pool, "pat@example.com").await;
    assert_eq!(last_seen(&pool, &id).await, None);
    assert_eq!(send(&app, Method::GET, "/api/me", Some(&token), None).await.0, StatusCode::OK);
    assert!(last_seen(&pool, &id).await.is_some());

    let recent = set_last_seen(&pool, &id, 30).await;
    send(&app, Method::GET, "/api/decks", Some(&token), None).await;
    assert_eq!(last_seen(&pool, &id).await, Some(recent), "within the hour: no write");

    let old = set_last_seen(&pool, &id, 61).await;
    send(&app, Method::GET, "/api/decks", Some(&token), None).await;
    let now_seen = last_seen(&pool, &id).await.unwrap();
    assert!(now_seen > old, "{now_seen} should be after {old}");

    // The admin list carries it.
    let (_, token_admin) = admin(&pool, "bryan@example.com").await;
    let (_, list) = send(&app, Method::GET, "/api/admin/users", Some(&token_admin), None).await;
    let row = list.as_array().unwrap().iter().find(|u| u["email"] == "pat@example.com").unwrap();
    assert_eq!(row["last_seen_at"], json!(now_seen));
}

// ── global lab runs ────────────────────────────────────────────────────────

async fn lab_run(pool: &SqlitePool, owner: Option<&str>, name: &str) -> String {
    let id = crate::util::new_id();
    sqlx::query(
        "INSERT INTO lab_runs (id, owner_id, name, kind, games, created_at, imported_at, summary, summary_sha256)
         VALUES (?, ?, ?, 'precon-ratings', 10, ?, ?, '{}', 'x')",
    )
    .bind(&id)
    .bind(owner)
    .bind(name)
    .bind(now())
    .bind(now())
    .execute(pool)
    .await
    .unwrap();
    id
}

#[tokio::test]
async fn admins_rename_and_delete_global_runs_only() {
    let (app, pool) = app().await;
    let (_, token) = admin(&pool, "bryan@example.com").await;
    let (pat, _) = user(&pool, "pat@example.com").await;
    let a = lab_run(&pool, None, "precons-1").await;
    let b = lab_run(&pool, None, "precons-2").await;
    let mine = lab_run(&pool, Some(&pat), "pat-run").await;

    let (_, list) = send(&app, Method::GET, "/api/admin/lab-runs", Some(&token), None).await;
    let names: Vec<&str> = list.as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
    assert_eq!(names.len(), 2, "{list}");
    assert!(!names.contains(&"pat-run"));

    let rename = |id: &str| format!("/api/admin/lab-runs/{id}");
    assert_eq!(send(&app, Method::PATCH, &rename(&a), Some(&token), Some(json!({"name": "precons-2"}))).await.0, StatusCode::CONFLICT);
    assert_eq!(send(&app, Method::PATCH, &rename(&a), Some(&token), Some(json!({"name": "  "}))).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(send(&app, Method::PATCH, &rename(&a), Some(&token), Some(json!({"name": "precons-1 (old engine)"}))).await.0, StatusCode::NO_CONTENT);
    let name: String = sqlx::query_scalar("SELECT name FROM lab_runs WHERE id = ?").bind(&a).fetch_one(&pool).await.unwrap();
    assert_eq!(name, "precons-1 (old engine)");
    // Someone's own run isn't the admin's to rename or delete here.
    assert_eq!(send(&app, Method::PATCH, &rename(&mine), Some(&token), Some(json!({"name": "x"}))).await.0, StatusCode::NOT_FOUND);
    assert_eq!(send(&app, Method::DELETE, &rename(&mine), Some(&token), None).await.0, StatusCode::NOT_FOUND);
    assert_eq!(send(&app, Method::DELETE, &rename(&b), Some(&token), None).await.0, StatusCode::NO_CONTENT);
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM lab_runs").fetch_one(&pool).await.unwrap();
    assert_eq!(left, 2);
}

// ── invites by account ─────────────────────────────────────────────────────

#[tokio::test]
async fn admins_invite_and_uninvite_an_account() {
    let (app, pool) = app().await;
    let (_, token) = admin(&pool, "bryan@example.com").await;
    let (pat, pat_token) = user(&pool, "Pat@Example.com").await;
    let path = format!("/api/admin/users/{pat}/invite");
    assert_eq!(send(&app, Method::POST, &path, Some(&token), None).await.0, StatusCode::NO_CONTENT);
    let invited: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invites WHERE email = 'pat@example.com'").fetch_one(&pool).await.unwrap();
    assert_eq!(invited, 1);
    assert_eq!(send(&app, Method::DELETE, &path, Some(&token), None).await.0, StatusCode::NO_CONTENT);
    let invited: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invites").fetch_one(&pool).await.unwrap();
    assert_eq!(invited, 0);
    // Withdrawing an invite signs the person out, as it always has.
    assert_eq!(send(&app, Method::GET, "/api/me", Some(&pat_token), None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(send(&app, Method::POST, "/api/admin/users/no-such-id/invite", Some(&token), None).await.0, StatusCode::NOT_FOUND);
}

// ── power users ────────────────────────────────────────────────────────────

#[tokio::test]
async fn admins_make_an_account_a_power_user_and_take_it_back() {
    let (app, pool) = app().await;
    let (bryan, token) = admin(&pool, "bryan@example.com").await;
    let (pat, pat_token) = user(&pool, "pat@example.com").await;
    let power = |me: &Value| me["power"].as_bool().unwrap();
    let (_, me) = send(&app, Method::GET, "/api/me", Some(&pat_token), None).await;
    assert!(!power(&me), "nobody is a power user until an admin says so: {me}");
    let (_, me) = send(&app, Method::GET, "/api/me", Some(&token), None).await;
    assert!(power(&me), "an admin always is: {me}");

    let path = format!("/api/admin/users/{pat}/power");
    assert_eq!(send(&app, Method::POST, &path, Some(&token), None).await.0, StatusCode::NO_CONTENT);
    let (_, me) = send(&app, Method::GET, "/api/me", Some(&pat_token), None).await;
    assert!(power(&me), "{me}");
    let (_, list) = send(&app, Method::GET, "/api/admin/users", Some(&token), None).await;
    let row = list.as_array().unwrap().iter().find(|a| a["id"] == pat.as_str()).unwrap();
    assert_eq!(row["power_user"], true);
    let (_, usage) = send(&app, Method::GET, "/api/admin/usage", Some(&token), None).await;
    let row = usage["accounts"].as_array().unwrap().iter().find(|a| a["id"] == pat.as_str()).unwrap();
    assert_eq!((row["power"].as_bool(), row["power_user"].as_bool()), (Some(true), Some(true)));

    assert_eq!(send(&app, Method::DELETE, &path, Some(&token), None).await.0, StatusCode::NO_CONTENT);
    let (_, me) = send(&app, Method::GET, "/api/me", Some(&pat_token), None).await;
    assert!(!power(&me), "{me}");
    // Admins are power users anyway, and an unknown account is not found.
    let (status, _) = send(&app, Method::POST, &format!("/api/admin/users/{bryan}/power"), Some(&token), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(send(&app, Method::POST, "/api/admin/users/no-such-id/power", Some(&token), None).await.0, StatusCode::NOT_FOUND);
}

// ── deleting an account ────────────────────────────────────────────────────

#[tokio::test]
async fn the_delete_route_needs_the_email_and_spares_admins() {
    let (app, pool) = app().await;
    let (me, token) = admin(&pool, "bryan@example.com").await;
    let (other_admin, _) = admin(&pool, "second@example.com").await;
    let (pat, pat_token) = user(&pool, "pat@example.com").await;
    let del = |id: &str| format!("/api/admin/users/{id}");

    let (status, _) = send(&app, Method::DELETE, &del(&me), Some(&token), Some(json!({"confirm_email": "bryan@example.com"}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "not yourself");
    let (status, _) = send(&app, Method::DELETE, &del(&other_admin), Some(&token), Some(json!({"confirm_email": "second@example.com"}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "not another admin");
    let (status, _) = send(&app, Method::DELETE, &del(&pat), Some(&token), Some(json!({"confirm_email": "pat@exampel.com"}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "a typo doesn't delete");
    assert_eq!(send(&app, Method::GET, "/api/me", Some(&pat_token), None).await.0, StatusCode::OK);

    let (status, report) = send(&app, Method::DELETE, &del(&pat), Some(&token), Some(json!({"confirm_email": " PAT@example.com "}))).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(report["email"], "pat@example.com");
    assert_eq!(send(&app, Method::GET, "/api/me", Some(&pat_token), None).await.0, StatusCode::UNAUTHORIZED);
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id = ?").bind(&pat).fetch_one(&pool).await.unwrap();
    assert_eq!(left, 0);
    let (status, _) = send(&app, Method::DELETE, &del(&pat), Some(&token), Some(json!({"confirm_email": "pat@example.com"}))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn people_delete_their_own_account_with_their_email_but_admins_cannot() {
    let (app, pool) = app().await;
    let (_, admin_token) = admin(&pool, "bryan@example.com").await;
    let (pat, pat_token) = user(&pool, "pat@example.com").await;
    let (_, sam_token) = user(&pool, "sam@example.com").await;
    deck(&pool, &pat, "Pat's deck").await;

    let (status, _) = send(&app, Method::DELETE, "/api/me", None, Some(json!({"confirm_email": "pat@example.com"}))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "signed out");
    let (status, _) = send(&app, Method::DELETE, "/api/me", Some(&admin_token), Some(json!({"confirm_email": "bryan@example.com"}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin comes back from YAMA_ADMIN_EMAILS");
    let (status, _) = send(&app, Method::DELETE, "/api/me", Some(&sam_token), Some(json!({"confirm_email": "pat@example.com"}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "only your own email confirms");
    let (status, _) = send(&app, Method::DELETE, "/api/me", Some(&pat_token), Some(json!({"confirm_email": "pat@exampel.com"}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "a typo doesn't delete");
    assert_eq!(send(&app, Method::GET, "/api/me", Some(&pat_token), None).await.0, StatusCode::OK);

    let (status, report) = send(&app, Method::DELETE, "/api/me", Some(&pat_token), Some(json!({"confirm_email": " PAT@example.com "}))).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(report["email"], "pat@example.com");
    assert_eq!(send(&app, Method::GET, "/api/me", Some(&pat_token), None).await.0, StatusCode::UNAUTHORIZED);
    let left: i64 = sqlx::query_scalar("SELECT (SELECT COUNT(*) FROM users WHERE id = ?1) + (SELECT COUNT(*) FROM decks WHERE owner_id = ?1)")
        .bind(&pat)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0, "the account and its decks are gone");
    assert_eq!(send(&app, Method::GET, "/api/me", Some(&sam_token), None).await.0, StatusCode::OK, "nobody else is touched");
}

#[tokio::test]
async fn behind_cloudflare_access_only_an_admin_deletes_accounts() {
    let pool = crate::db::test_pool().await;
    let mut cfg = crate::testutil::config();
    cfg.cf_access_team = Some("team".into());
    let app = crate::routes::app(crate::testutil::state_with(cfg, pool.clone()).await);
    let (_, token) = user(&pool, "pat@example.com").await;
    let (status, _) = send(&app, Method::DELETE, "/api/me", Some(&token), Some(json!({"confirm_email": "pat@example.com"}))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "Access would sign the account straight back in");
    assert_eq!(send(&app, Method::GET, "/api/me", Some(&token), None).await.0, StatusCode::OK);
}

/// Every column in the schema that can hold an account id: foreign keys to `users`, and columns
/// whose names say they hold one.
async fn schema_user_columns(pool: &SqlitePool) -> BTreeSet<(String, String)> {
    let fks: Vec<(String, String)> = sqlx::query_as(
        "SELECT m.name, p.\"from\" FROM sqlite_master m, pragma_foreign_key_list(m.name) p
          WHERE m.type = 'table' AND p.\"table\" = 'users'",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let named: Vec<(String, String)> = sqlx::query_as(
        "SELECT m.name, p.name FROM sqlite_master m, pragma_table_info(m.name) p
          WHERE m.type = 'table' AND m.name NOT IN ('users', '_sqlx_migrations') AND m.name NOT LIKE 'sqlite_%'
            AND (p.name IN ('user_id', 'owner_id', 'created_by', 'host_id', 'invited_by', 'account_id')
                 OR p.name LIKE '%\\_user\\_id' ESCAPE '\\' OR p.name LIKE '%\\_owner\\_id' ESCAPE '\\')",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    fks.into_iter().chain(named).collect()
}

#[tokio::test]
async fn every_column_that_can_hold_an_account_is_handled_by_deletion() {
    let pool = crate::db::test_pool().await;
    let schema = schema_user_columns(&pool).await;
    let listed: BTreeSet<(String, String)> = USER_COLUMNS.iter().map(|(t, c)| (t.to_string(), c.to_string())).collect();
    let missing: Vec<_> = schema.difference(&listed).collect();
    let stale: Vec<_> = listed.difference(&schema).collect();
    assert!(
        missing.is_empty() && stale.is_empty(),
        "server/src/admin/delete.rs must handle every column that can hold an account id.\n\
         In the schema but not in USER_COLUMNS (decide what deleting an account does to it, handle it, list it, \
         and add a row for it to the fixture in deleting_an_account_leaves_nothing_of_it): {missing:?}\n\
         In USER_COLUMNS but not in the schema: {stale:?}"
    );
}

// A generic row writer for the deletion fixture: it fills every NOT NULL column without a default
// with a placeholder (the first value of a `CHECK (col IN (...))` list, a number, or a unique
// string), so a new column doesn't break the fixture; columns given in `set` win.

#[derive(Clone)]
enum V {
    T(String),
    I(i64),
    B(Vec<u8>),
    Null,
}

fn t(s: impl Into<String>) -> V {
    V::T(s.into())
}

static SERIAL: AtomicUsize = AtomicUsize::new(0);

/// The first value of `CHECK (col IN ('a', ...))` in a table's SQL, if there is one.
fn check_value(table_sql: &str, col: &str) -> Option<String> {
    let flat: String = table_sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let needle = format!("CHECK ({col} IN ('");
    let at = flat.find(&needle)? + needle.len();
    Some(flat[at..].split('\'').next()?.to_string())
}

/// Insert one row; returns its `id` column when it has one.
async fn fill(pool: &SqlitePool, table: &str, set: &[(&str, V)]) -> String {
    let sql: String = sqlx::query_scalar("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(table).fetch_one(pool).await.unwrap();
    let cols: Vec<(String, String, bool, Option<String>, i64)> =
        sqlx::query_as("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info(?)").bind(table).fetch_all(pool).await.unwrap();
    let mut names = Vec::new();
    let mut values = Vec::new();
    let mut id = String::new();
    for (name, ty, notnull, default, pk) in cols {
        let value = if let Some((_, v)) = set.iter().find(|(c, _)| *c == name) {
            v.clone()
        } else if (notnull && default.is_none() && !(pk == 1 && ty.eq_ignore_ascii_case("INTEGER"))) || (name == "id" && ty.eq_ignore_ascii_case("TEXT")) {
            let n = SERIAL.fetch_add(1, Ordering::SeqCst);
            let upper = ty.to_ascii_uppercase();
            if let Some(v) = check_value(&sql, &name) {
                t(v)
            } else if upper.contains("INT") || upper.contains("REAL") {
                V::I(1)
            } else if upper.contains("BLOB") {
                V::B(vec![0])
            } else if name.ends_with("_at") || name == "at" {
                t(now())
            } else {
                t(format!("{table}-{name}-{n}"))
            }
        } else {
            continue;
        };
        if name == "id"
            && let V::T(s) = &value
        {
            id = s.clone();
        }
        names.push(name);
        values.push(value);
    }
    let marks = vec!["?"; names.len()].join(", ");
    let insert = format!("INSERT INTO {table} ({}) VALUES ({marks})", names.join(", "));
    let mut q = sqlx::query(sqlx::AssertSqlSafe(insert.clone()));
    for v in values {
        q = match v {
            V::T(s) => q.bind(s),
            V::I(i) => q.bind(i),
            V::B(b) => q.bind(b),
            V::Null => q.bind(None::<String>),
        };
    }
    q.execute(pool).await.unwrap_or_else(|e| panic!("{insert}: {e}"));
    id
}

async fn count(pool: &SqlitePool, table: &str, column: &str, id: &str) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT COUNT(*) FROM {table} WHERE {column} = ?"))).bind(id).fetch_one(pool).await.unwrap()
}

async fn scalar(pool: &SqlitePool, sql: &str, bind: &str) -> Option<String> {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.to_string())).bind(bind).fetch_optional(pool).await.unwrap().flatten()
}

fn seat_json(seat: u8, user: &str, name: &str) -> Value {
    json!({"seat": seat, "kind": "human", "user_id": user, "name": name, "deck_id": null, "deck_version_id": null,
           "deck_name": null, "color_identity": "", "commander": null, "difficulty": null})
}

#[tokio::test]
async fn games_that_stay_keep_no_name_of_the_deleted_account_in_their_history() {
    let pool = crate::db::test_pool().await;
    let (v, _) = user(&pool, "victim@example.com").await;
    let (b, _) = user(&pool, "bystander@example.com").await;
    let g = fill(&pool, "games", &[("created_by", t(&b)), ("mode", t("in_person")), ("status", t("finished"))]).await;
    // Seat 0 was the victim's, logged under a typed name; seat 1 is a bystander who happens to share
    // the victim's display name; seat 2 was the victim's ("Vix") until Pat, a guest, took it.
    fill(&pool, "game_seats", &[("game_id", t(&g)), ("seat", V::I(0)), ("user_id", t(&v)), ("guest_name", t("Vic T"))]).await;
    fill(&pool, "game_seats", &[("game_id", t(&g)), ("seat", V::I(1)), ("user_id", t(&b)), ("guest_name", t("victim"))]).await;
    fill(&pool, "game_seats", &[("game_id", t(&g)), ("seat", V::I(2)), ("guest_name", t("Pat"))]).await;
    let event = |seq: i64, seat: i64, payload: Value| {
        let pool = pool.clone();
        let g = g.clone();
        async move {
            sqlx::query("INSERT INTO game_events (game_id, seq, actor_seat, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, '2026-11-01T00:00:00Z')")
                .bind(&g)
                .bind(seq)
                .bind(seat)
                .bind(payload["type"].as_str().unwrap_or("life"))
                .bind(payload.to_string())
                .execute(&pool)
                .await
                .unwrap();
        }
    };
    event(1, 0, json!({"type": "player", "seat": 0, "name": "Vee", "userId": v, "was": {"name": "Seat 1"}})).await;
    event(2, 0, json!({"type": "player", "seat": 0, "name": "Vic T", "userId": v, "was": {"name": "Vee"}})).await;
    event(3, 1, json!({"type": "player", "seat": 1, "name": "victim", "userId": b})).await;
    event(4, 0, json!({"type": "life", "seat": 0, "delta": -3})).await;
    event(5, 2, json!({"type": "player", "seat": 2, "name": "Pat", "was": {"name": "Vix", "userId": v}})).await;
    // Later the bystander, also called Vix, took that seat: their name is theirs.
    event(6, 2, json!({"type": "player", "seat": 2, "name": "Vix", "userId": b, "was": {"name": "Pat"}})).await;
    // And a guest who happens to be called Vee took seat 0 from the victim.
    event(7, 0, json!({"type": "player", "seat": 0, "name": "Vee", "was": {"name": "Vic T", "userId": v}})).await;

    let mut tx = pool.begin().await.unwrap();
    delete_rows(&mut tx, &v).await.unwrap();
    tx.commit().await.unwrap();

    let payload = |seq: i64| {
        let pool = pool.clone();
        let g = g.clone();
        async move {
            let p: String = sqlx::query_scalar("SELECT payload FROM game_events WHERE game_id = ? AND seq = ?").bind(&g).bind(seq).fetch_one(&pool).await.unwrap();
            serde_json::from_str::<Value>(&p).unwrap()
        }
    };
    assert_eq!(payload(1).await, json!({"type": "player", "seat": 0, "name": "Former player", "was": {"name": "Seat 1"}}));
    assert_eq!(payload(2).await, json!({"type": "player", "seat": 0, "name": "Former player", "was": {"name": "Former player"}}));
    assert_eq!(payload(3).await, json!({"type": "player", "seat": 1, "name": "victim", "userId": b}), "another seat keeps its name");
    assert_eq!(payload(4).await, json!({"type": "life", "seat": 0, "delta": -3}));
    assert_eq!(payload(5).await, json!({"type": "player", "seat": 2, "name": "Pat", "was": {"name": "Former player"}}), "a seat it left");
    assert_eq!(payload(6).await, json!({"type": "player", "seat": 2, "name": "Vix", "userId": b, "was": {"name": "Pat"}}), "a namesake keeps their name");
    assert_eq!(payload(7).await, json!({"type": "player", "seat": 0, "name": "Vee", "was": {"name": "Former player"}}), "so does a guest after it");
    // A phone retrying an upload whose answer was lost still holds the original events.
    use super::delete::is_scrubbed_player_event;
    let sent2 = json!({"type": "player", "seat": 0, "name": "Vic T", "userId": v, "was": {"name": "Vee"}});
    let deleted = |u: &str| u == v;
    assert!(is_scrubbed_player_event(&payload(2).await, &sent2, &deleted));
    let sent5 = json!({"type": "player", "seat": 2, "name": "Pat", "was": {"name": "Vix", "userId": v}});
    assert!(is_scrubbed_player_event(&payload(5).await, &sent5, &deleted));
    let other = json!({"type": "player", "seat": 0, "name": "Somebody", "userId": v, "was": {"name": "Vee"}});
    assert!(!is_scrubbed_player_event(&payload(3).await, &other, &deleted), "an unscrubbed event matches only exactly");
    let moved = json!({"type": "player", "seat": 1, "name": "Vic T", "userId": v, "was": {"name": "Vee"}});
    assert!(!is_scrubbed_player_event(&payload(2).await, &moved, &deleted), "another seat is another event");
    // Another device's change under the same number names a living account: never a retry.
    let elsewhere = json!({"type": "player", "seat": 0, "name": "Bo", "userId": b, "was": {"name": "Vee"}});
    assert!(!is_scrubbed_player_event(&payload(2).await, &elsewhere, &deleted));
    assert!(!is_scrubbed_player_event(&payload(2).await, &sent2, &|_: &str| false), "only a deleted account may be missing");
    // An event the phone recorded before the deletion and uploads after is stored scrubbed, and its
    // retry still matches.
    let mut late = json!({"type": "player", "seat": 0, "name": "Vic T", "userId": v, "was": {"name": "Seat 1"}});
    let original = late.clone();
    assert!(super::delete::scrub_departed(&mut late, &deleted));
    assert_eq!(late, json!({"type": "player", "seat": 0, "name": "Former player", "was": {"name": "Seat 1"}}));
    assert!(is_scrubbed_player_event(&late, &original, &deleted));
    let mut alive = json!({"type": "player", "seat": 1, "name": "victim", "userId": b});
    assert!(!super::delete::scrub_departed(&mut alive, &deleted), "a living account is left alone");
    let seat = |n: i64| {
        let pool = pool.clone();
        let g = g.clone();
        async move {
            sqlx::query_scalar::<_, Option<String>>("SELECT guest_name FROM game_seats WHERE game_id = ? AND seat = ?").bind(&g).bind(n).fetch_one(&pool).await.unwrap()
        }
    };
    assert_eq!(seat(0).await.as_deref(), Some("Former player"), "even a name typed in when it was logged");
    assert_eq!(seat(1).await.as_deref(), Some("victim"));
    assert_eq!(seat(2).await.as_deref(), Some("Pat"));
    let leaks: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM game_events WHERE payload LIKE '%' || ? || '%' OR payload LIKE '%Vic T%' OR (payload LIKE '%Vee%' AND seq <> 7) OR (payload LIKE '%Vix%' AND seq <> 6)")
        .bind(&v)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(leaks, 0);
}

#[tokio::test]
async fn deleting_an_account_leaves_nothing_of_it() {
    let pool = crate::db::test_pool().await;
    let (v, _) = user(&pool, "victim@example.com").await;
    let (b, _) = user(&pool, "bystander@example.com").await;
    let later = "2099-01-01T00:00:00Z";

    // Invites: its own (removed with it), and one it sent (kept, without its name).
    fill(&pool, "invites", &[("email", t("victim@example.com")), ("invited_by", V::Null)]).await;
    fill(&pool, "invites", &[("email", t("friend@example.com")), ("invited_by", t(&v))]).await;

    // Decks, collection, synced ops.
    let (v_deck, v_version) = deck(&pool, &v, "Victim's deck").await;
    let (b_deck, b_version) = deck(&pool, &b, "Bystander's deck").await;
    fill(&pool, "deck_version_checks", &[("version_id", t(&v_version))]).await;
    // Moderation: a report about its deck and one about its profile, a takedown of its deck,
    // and what it decided as an admin about someone else's (kept, without it).
    fill(&pool, "content_reports", &[("kind", t("deck")), ("owner_id", t(&v)), ("deck_id", t(&v_deck))]).await;
    fill(&pool, "content_reports", &[("kind", t("profile")), ("owner_id", t(&v))]).await;
    fill(&pool, "deck_takedowns", &[("deck_id", t(&v_deck)), ("owner_id", t(&v)), ("admin_id", t(&b))]).await;
    fill(&pool, "content_reports", &[("kind", t("deck")), ("owner_id", t(&b)), ("deck_id", t(&b_deck)), ("resolved_by", t(&v))]).await;
    fill(&pool, "deck_takedowns", &[("deck_id", t(&b_deck)), ("owner_id", t(&b)), ("admin_id", t(&v))]).await;
    let container = fill(&pool, "containers", &[("owner_id", t(&v))]).await;
    fill(&pool, "deck_spare_swaps", &[("owner_id", t(&v)), ("deck_id", t(&v_deck))]).await;
    fill(&pool, "collection_items", &[("owner_id", t(&v)), ("container_id", t(&container))]).await;
    fill(&pool, "applied_ops", &[("owner_id", t(&v))]).await;
    fill(&pool, "item_aliases", &[("owner_id", t(&v))]).await;
    fill(&pool, "mythic_imports", &[("owner_id", t(&v))]).await;
    fill(&pool, "sell_offers", &[("owner_id", t(&v)), ("scryfall_id", t("printing")), ("finish", t("nonfoil")), ("condition", t("NM")), ("checked_at", t(later)), ("observation", t("{}"))]).await;
    fill(&pool, "play_prefs", &[("user_id", t(&v))]).await;
    fill(&pool, "scan_samples", &[("owner_id", t(&v)), ("kind", t("added"))]).await;
    let b_sample = fill(&pool, "scan_samples", &[("owner_id", t(&b)), ("kind", t("wrong"))]).await;
    let v_diag = fill(&pool, "scan_diagnostics", &[("owner_id", t(&v)), ("outcome", t("picked")), ("detail", t("{}")), ("images", t("[]"))]).await;
    let b_diag = fill(&pool, "scan_diagnostics", &[("owner_id", t(&b)), ("outcome", t("wrong")), ("detail", t("{}")), ("images", t("[]"))]).await;
    let v_timing = fill(&pool, "scan_timings", &[("owner_id", t(&v))]).await;
    let b_timing = fill(&pool, "scan_timings", &[("owner_id", t(&b))]).await;
    let v_speed = fill(&pool, "scan_speed_tests", &[("owner_id", t(&v))]).await;
    let b_speed = fill(&pool, "scan_speed_tests", &[("owner_id", t(&b))]).await;
    // Swap and sort checklists and their steps (checklists.rs).
    let v_checklist = fill(&pool, "checklists", &[("owner_id", t(&v))]).await;
    fill(&pool, "checklist_steps", &[("owner_id", t(&v)), ("checklist_id", t(&v_checklist))]).await;
    let b_checklist = fill(&pool, "checklists", &[("owner_id", t(&b))]).await;
    fill(&pool, "checklist_steps", &[("owner_id", t(&b)), ("checklist_id", t(&b_checklist))]).await;
    // Print projects (print.rs), one shared by link: its link ends with the account.
    let v_print = fill(&pool, "print_projects", &[("owner_id", t(&v)), ("doc", t("{}")), ("visibility", t("link")), ("share_token", t("victimprinttoken"))]).await;
    let b_print = fill(&pool, "print_projects", &[("owner_id", t(&b)), ("doc", t("{}"))]).await;
    let v_profile = fill(&pool, "print_profiles", &[("owner_id", t(&v)), ("settings", t("{}"))]).await;
    let b_profile = fill(&pool, "print_profiles", &[("owner_id", t(&b)), ("settings", t("{}"))]).await;
    // Printers, papers and cutters, their numbers, sheets and presets.
    for owner in [&v, &b] {
        let g = fill(&pool, "print_gear", &[("owner_id", t(owner)), ("kind", t("cutter"))]).await;
        fill(&pool, "print_numbers", &[("owner_id", t(owner)), ("cutter_id", t(&g)), ("value", t("{}"))]).await;
        fill(&pool, "print_readings", &[("owner_id", t(owner)), ("cutter_id", t(&g)), ("record", t("{}"))]).await;
        fill(&pool, "print_studio_changes", &[("owner_id", t(owner)), ("cutter_id", t(&g))]).await;
        fill(&pool, "print_presets", &[("owner_id", t(owner)), ("doc", t("{}"))]).await;
        fill(&pool, "print_cut_files", &[("owner_id", t(owner)), ("mat", t("sticky"))]).await;
    }
    let v_log = fill(&pool, "print_log", &[("owner_id", t(&v)), ("project_id", t(&v_print)), ("mode", t("fronts"))]).await;
    fill(&pool, "print_project_ops", &[("owner_id", t(&v)), ("project_id", t(&v_print))]).await;
    fill(&pool, "print_project_ops", &[("owner_id", t(&b)), ("project_id", t(&b_print))]).await;
    let v_batch = fill(&pool, "print_batches", &[("owner_id", t(&v)), ("project_id", t(&v_print)), ("lines", t("[]"))]).await;
    let b_batch = fill(&pool, "print_batches", &[("owner_id", t(&b)), ("project_id", t(&b_print)), ("lines", t("[]"))]).await;
    let v_use = fill(&pool, "print_image_uses", &[("project_id", t(&v_print)), ("image_id", t("1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE"))]).await;
    // When each last used "Delete them" (scan_clears.rs).
    fill(&pool, "scan_clears", &[("owner_id", t(&v)), ("kind", t("samples"))]).await;
    fill(&pool, "scan_clears", &[("owner_id", t(&b)), ("kind", t("samples"))]).await;

    // Playgroups: one it owns with the bystander in it (passes on), one with only a guest
    // (deleted), and the bystander's with the victim in it (membership becomes a guest).
    let pg_shared = fill(&pool, "playgroups", &[("owner_id", t(&v))]).await;
    let m_v_shared = fill(&pool, "playgroup_members", &[("playgroup_id", t(&pg_shared)), ("user_id", t(&v)), ("created_at", t("2026-01-01T00:00:00Z"))]).await;
    fill(&pool, "playgroup_members", &[("playgroup_id", t(&pg_shared)), ("user_id", t(&b)), ("created_at", t(later))]).await;
    let pg_solo = fill(&pool, "playgroups", &[("owner_id", t(&v))]).await;
    let guest = fill(&pool, "playgroup_members", &[("playgroup_id", t(&pg_solo)), ("guest_name", t("Sam"))]).await;
    let pg_b = fill(&pool, "playgroups", &[("owner_id", t(&b))]).await;
    let m_v_in_b = fill(&pool, "playgroup_members", &[("playgroup_id", t(&pg_b)), ("user_id", t(&v))]).await;

    // Games. g1: logged by the victim in the shared group with the bystander seated (kept).
    let game = |created_by: &str, mode: &str, status: &str| {
        vec![("created_by", t(created_by)), ("mode", t(mode)), ("status", t(status))]
    };
    let mut g1_cols = game(&v, "in_person", "finished");
    g1_cols.push(("playgroup_id", t(&pg_shared)));
    let g1 = fill(&pool, "games", &g1_cols).await;
    fill(&pool, "game_seats", &[("game_id", t(&g1)), ("seat", V::I(0)), ("user_id", t(&v)), ("member_id", t(&m_v_shared)), ("deck_version_id", t(&v_version))]).await;
    fill(&pool, "game_seats", &[("game_id", t(&g1)), ("seat", V::I(1)), ("user_id", t(&b)), ("deck_version_id", t(&b_version))]).await;
    // g2: logged by the victim, nobody else with an account (deleted, with its events).
    let g2 = fill(&pool, "games", &game(&v, "in_person", "finished")).await;
    fill(&pool, "game_seats", &[("game_id", t(&g2)), ("seat", V::I(0)), ("user_id", t(&v))]).await;
    fill(&pool, "game_seats", &[("game_id", t(&g2)), ("seat", V::I(1)), ("guest_name", t("Alex"))]).await;
    fill(&pool, "game_events", &[("game_id", t(&g2))]).await;
    // g3: logged by the bystander with the victim seated on its own deck (kept, seat anonymised).
    let g3 = fill(&pool, "games", &game(&b, "in_person", "finished")).await;
    fill(&pool, "game_seats", &[("game_id", t(&g3)), ("seat", V::I(0)), ("user_id", t(&v)), ("deck_version_id", t(&v_version)), ("commander_name", t("Test Commander"))]).await;
    fill(&pool, "game_seats", &[("game_id", t(&g3)), ("seat", V::I(1)), ("user_id", t(&b))]).await;
    // g4: logged by the victim in the guest-only group (deleted with the group).
    let mut g4_cols = game(&v, "in_person", "finished");
    g4_cols.push(("playgroup_id", t(&pg_solo)));
    let g4 = fill(&pool, "games", &g4_cols).await;
    fill(&pool, "game_seats", &[("game_id", t(&g4)), ("seat", V::I(0)), ("member_id", t(&guest))]).await;
    fill(&pool, "game_seats", &[("game_id", t(&g4)), ("seat", V::I(1)), ("user_id", t(&v))]).await;
    // g5: an online game the victim hosts, live, with the bystander seated (kept, abandoned).
    let g5 = fill(&pool, "games", &game(&v, "online", "in_progress")).await;
    fill(&pool, "game_seats", &[("game_id", t(&g5)), ("seat", V::I(0)), ("user_id", t(&v))]).await;
    fill(&pool, "game_seats", &[("game_id", t(&g5)), ("seat", V::I(1)), ("user_id", t(&b))]).await;
    let seats5 = json!([seat_json(0, &v, "victim"), seat_json(1, &b, "bystander")]).to_string();
    fill(&pool, "online_games", &[("game_id", t(&g5)), ("host_id", t(&v)), ("stage", t("live")), ("seats", t(seats5))]).await;
    // g6: the bystander's finished online game with the victim seated (kept, replay removed).
    let g6 = fill(&pool, "games", &game(&b, "online", "finished")).await;
    fill(&pool, "game_seats", &[("game_id", t(&g6)), ("seat", V::I(0)), ("user_id", t(&b))]).await;
    fill(&pool, "game_seats", &[("game_id", t(&g6)), ("seat", V::I(1)), ("user_id", t(&v))]).await;
    let seats6 = json!([seat_json(0, &b, "bystander"), seat_json(1, &v, "victim")]).to_string();
    fill(&pool, "online_games", &[("game_id", t(&g6)), ("host_id", t(&b)), ("stage", t("over")), ("seats", t(seats6))]).await;
    // g7: the bystander's table game, still going, handed to the victim's device (back to the bystander).
    let mut g7_cols = game(&b, "in_person", "in_progress");
    g7_cols.push(("kept_by", t(&v)));
    let g7 = fill(&pool, "games", &g7_cols).await;
    fill(&pool, "game_seats", &[("game_id", t(&g7)), ("seat", V::I(0)), ("user_id", t(&b))]).await;
    // g8: the victim's table game, nobody else seated, handed to the bystander's device (passes to the bystander).
    let mut g8_cols = game(&v, "in_person", "in_progress");
    g8_cols.push(("kept_by", t(&b)));
    let g8 = fill(&pool, "games", &g8_cols).await;
    fill(&pool, "game_seats", &[("game_id", t(&g8)), ("seat", V::I(0)), ("guest_name", t("Alex"))]).await;
    // The Mythic Tools bridge: the victim's links and its Mythic notes go, also on games that stay
    // (its own g1, the bystander's g3); the bystander's own note and link on g1 stay.
    fill(&pool, "mythic_game_notes", &[("owner_id", t(&v)), ("game_id", t(&g1))]).await;
    fill(&pool, "mythic_game_notes", &[("owner_id", t(&v)), ("game_id", t(&g3))]).await;
    fill(&pool, "mythic_game_notes", &[("owner_id", t(&b)), ("game_id", t(&g1))]).await;
    fill(&pool, "mythic_links", &[("owner_id", t(&v)), ("kind", t("game")), ("yama_id", t(&g1))]).await;
    fill(&pool, "mythic_links", &[("owner_id", t(&b)), ("kind", t("game")), ("yama_id", t(&g1))]).await;
    fill(&pool, "mythic_links", &[("owner_id", t(&v)), ("kind", t("deck")), ("yama_id", t(&v_deck))]).await;
    fill(&pool, "mythic_pushes", &[("owner_id", t(&v)), ("deck_id", t(&v_deck)), ("version_id", t(&v_version))]).await;
    fill(&pool, "archidekt_accounts", &[("user_id", t(&v))]).await;
    fill(&pool, "archidekt_accounts", &[("user_id", t(&b))]).await;
    fill(&pool, "archidekt_decks", &[("user_id", t(&v)), ("deck_id", t(&v_deck))]).await;

    // Plans.
    fill(&pool, "plan_meta", &[("owner_id", t(&v))]).await;
    fill(&pool, "plan_imports", &[("owner_id", t(&v))]).await;
    fill(&pool, "plan_settings", &[("owner_id", t(&v))]).await;
    let store = fill(&pool, "plan_stores", &[("owner_id", t(&v))]).await;
    let plan_deck = fill(&pool, "plan_decks", &[("owner_id", t(&v)), ("deck_id", t(&v_deck)), ("base_version_id", t(&v_version))]).await;
    fill(&pool, "plan_states", &[("owner_id", t(&v)), ("plan_deck_id", t(&plan_deck))]).await;
    fill(&pool, "plan_versions", &[("owner_id", t(&v)), ("plan_deck_id", t(&plan_deck))]).await;
    fill(&pool, "plan_history", &[("owner_id", t(&v)), ("plan_deck_id", t(&plan_deck))]).await;
    let order = fill(&pool, "plan_orders", &[("owner_id", t(&v)), ("store_id", t(&store))]).await;
    let item = fill(&pool, "plan_order_items", &[("owner_id", t(&v)), ("order_id", t(&order))]).await;
    let swap = fill(
        &pool,
        "plan_swaps",
        &[("owner_id", t(&v)), ("plan_deck_id", t(&plan_deck)), ("order_item_id", t(&item)), ("print_order_id", t(&order))],
    )
    .await;
    fill(&pool, "plan_quotes", &[("owner_id", t(&v)), ("swap_id", t(&swap)), ("store_id", t(&store))]).await;
    fill(&pool, "plan_key_aliases", &[("owner_id", t(&v))]).await;
    fill(&pool, "plan_inputs", &[("owner_id", t(&v))]).await;
    fill(&pool, "plan_reviews", &[("owner_id", t(&v))]).await;
    fill(&pool, "plan_marks", &[("owner_id", t(&v))]).await;
    fill(&pool, "plan_store_prefs", &[("owner_id", t(&v))]).await;
    // Store stock snapshots with a listing, and a hand-added want.
    let snap = fill(&pool, "store_snapshots", &[("owner_id", t(&v))]).await;
    fill(&pool, "store_listings", &[("owner_id", t(&v)), ("snapshot_id", t(&snap))]).await;
    let want = fill(&pool, "shopping_wants", &[("owner_id", t(&v))]).await;
    fill(&pool, "sealed_quotes", &[("owner_id", t(&v)), ("want_id", t(&want))]).await;
    fill(&pool, "sealed_quote_ids", &[("owner_id", t(&v))]).await;
    fill(&pool, "plan_meta", &[("owner_id", t(&b))]).await;

    // Keys, watches, the lab and the advisor.
    let worker_key = fill(&pool, "api_tokens", &[("owner_id", t(&v))]).await;
    let client = fill(&pool, "oauth_clients", &[]).await;
    let grant = fill(&pool, "oauth_grants", &[("user_id", t(&v)), ("client_id", t(&client))]).await;
    fill(&pool, "oauth_tokens", &[("grant_id", t(&grant))]).await;
    fill(&pool, "oauth_codes", &[("user_id", t(&v)), ("client_id", t(&client)), ("grant_id", t(&grant))]).await;
    fill(&pool, "calendar_watches", &[("user_id", t(&v))]).await;
    for owner in [&v, &b] {
        fill(&pool, "client_builds", &[("user_id", t(owner)), ("client", t("android/0.2.100 (100) web/abc"))]).await;
    }
    fill(&pool, "deleted_games", &[("deleted_by", t(&v))]).await;
    fill(&pool, "deleted_games", &[("deleted_by", t(&b))]).await;
    let run = fill(&pool, "lab_runs", &[("owner_id", t(&v))]).await;
    fill(&pool, "lab_ratings", &[("run_id", t(&run))]).await;
    let global_run = fill(&pool, "lab_runs", &[("owner_id", V::Null)]).await;
    let experiment = fill(&pool, "lab_experiments", &[("owner_id", t(&v))]).await;
    fill(&pool, "precon_evidence_simulation", &[("owner_id", t(&v)), ("experiment_id", t(&experiment)), ("engine", t("forge"))]).await;
    fill(&pool, "lab_experiment_games", &[("experiment_id", t(&experiment))]).await;
    fill(&pool, "lab_usage", &[("owner_id", t(&v)), ("experiment_id", t(&experiment))]).await;
    let execution = fill(&pool, "lab_execution_runs", &[("owner_id", t(&v)), ("experiment_id", t(&experiment)), ("target", t("laptop"))]).await;
    let worker = fill(&pool, "lab_worker_instances", &[("owner_id", t(&v)), ("token_id", t(&worker_key)), ("target", t("laptop"))]).await;
    fill(&pool, "lab_worker_jobs", &[("run_id", t(&execution)), ("worker_id", t(&worker)), ("target", t("laptop"))]).await;
    fill(&pool, "advisor_keys", &[("user_id", t(&v))]).await;
    fill(&pool, "advisor_settings", &[("user_id", t(&v))]).await;
    let conversation = fill(&pool, "advisor_conversations", &[("owner_id", t(&v))]).await;
    fill(&pool, "advisor_messages", &[("owner_id", t(&v)), ("conversation_id", t(&conversation))]).await;
    fill(&pool, "advisor_usage", &[("owner_id", t(&v))]).await;
    fill(&pool, "assistant_changes", &[("owner_id", t(&v)), ("conversation_id", t(&conversation))]).await;
    // The operator audit belongs to its recorder; deleting one account spares other logs.
    for owner in [&v, &b] {
        fill(&pool, "history_corrections", &[
            ("owner_id", t(owner)), ("request", t("{}")), ("changes", t("[]")), ("subjects", t("[]")),
        ]).await;
    }
    // Research documents, answers and idempotency receipts are private account data too.
    for owner in [&v,&b] {
        fill(&pool,"evidence_datasets",&[("owner_id",t(owner))]).await;
        fill(&pool,"precon_evidence_sources",&[("owner_id",t(owner))]).await;
        fill(&pool,"commander_evidence_sources",&[("owner_id",t(owner))]).await;
        let report=crate::util::new_id();
        fill(&pool,"research_reports",&[("owner_id",t(owner)),("id",t(&report)),("document",t("{}"))]).await;
        fill(&pool,"research_reviews",&[("owner_id",t(owner)),("report_id",t(&report)),("version",V::I(1))]).await;
        fill(&pool,"research_review_ops",&[("owner_id",t(owner)),("receipt",t("{}"))]).await;
    }
    // Custom proxy cards and browser-synced scanner embeddings belong privately to their owner.
    let v_custom = fill(&pool, "custom_cards", &[("owner_id", t(&v)), ("name", t("Dragonslayer")), ("spec", t("{}"))]).await;
    let b_custom = fill(&pool, "custom_cards", &[("owner_id", t(&b)), ("name", t("Bystander Blade")), ("spec", t("{}"))]).await;
    fill(&pool, "custom_scan_embeddings", &[("owner_id", t(&v)), ("card_key", t(format!("custom:{v_custom}"))), ("vec", V::B(vec![0u8; 256]))]).await;
    fill(&pool, "custom_scan_embeddings", &[("owner_id", t(&b)), ("card_key", t(format!("custom:{b_custom}"))), ("vec", V::B(vec![0u8; 256]))]).await;
    // Bug reports each sent: the victim's go, the bystander's stay.
    for owner in [&v, &b] {
        fill(&pool, "bug_reports", &[("owner_id", t(owner)), ("page", t("/decks")), ("message", t("broken"))]).await;
    }
    // The victim's own shared-key grant (goes), and one it made for the bystander (stays, unsigned).
    fill(&pool, "advisor_shared_access", &[("user_id", t(&v)), ("granted_by", V::Null)]).await;
    fill(&pool, "advisor_shared_access", &[("user_id", t(&b)), ("granted_by", t(&v))]).await;
    // "View as": the bystander (an admin here) viewed the victim, and the victim viewed the bystander.
    fill(&pool, "view_sessions", &[("admin_id", t(&b)), ("target_id", t(&v))]).await;
    fill(&pool, "view_sessions", &[("admin_id", t(&v)), ("target_id", t(&b))]).await;

    // The fixture must reach every column the deletion handles, or this test proves nothing for it.
    let mut bystander_before = Vec::new();
    for (table, column) in USER_COLUMNS {
        assert!(count(&pool, table, column, &v).await > 0, "the fixture has no {table}.{column} row for the victim; add one");
        bystander_before.push(count(&pool, table, column, &b).await);
    }

    let mut tx = pool.begin().await.unwrap();
    let report = delete_rows(&mut tx, &v).await.unwrap();
    tx.commit().await.unwrap();

    // Nothing of the victim's is left anywhere.
    for (table, column) in USER_COLUMNS {
        assert_eq!(count(&pool, table, column, &v).await, 0, "{table}.{column} still names the deleted account");
    }
    let in_seats: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM online_games o, json_each(o.seats) j WHERE json_extract(j.value, '$.user_id') = ?",
    )
    .bind(&v)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(in_seats, 0);
    assert_eq!(count(&pool, "users", "id", &v).await, 0);
    assert_eq!(count(&pool, "invites", "email", "victim@example.com").await, 0);
    assert_eq!(count(&pool, "decks", "id", &v_deck).await, 0);
    assert_eq!(count(&pool, "deck_versions", "id", &v_version).await, 0);
    assert_eq!(count(&pool, "content_reports", "owner_id", &v).await, 0);
    assert_eq!(count(&pool, "deck_takedowns", "owner_id", &v).await, 0);
    assert_eq!(count(&pool, "archidekt_accounts", "user_id", &v).await, 0);
    assert_eq!(count(&pool, "archidekt_decks", "user_id", &v).await, 0);
    assert_eq!(count(&pool, "archidekt_accounts", "user_id", &b).await, 1);
    assert_eq!(count(&pool, "content_reports", "owner_id", &b).await, 1);
    assert_eq!(scalar(&pool, "SELECT resolved_by FROM content_reports WHERE owner_id = ?", &b).await, None);
    assert_eq!(count(&pool, "deck_takedowns", "owner_id", &b).await, 1);
    assert_eq!(scalar(&pool, "SELECT admin_id FROM deck_takedowns WHERE owner_id = ?", &b).await, None);
    let seats_on_its_deck: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM game_seats WHERE deck_version_id = ?").bind(&v_version).fetch_one(&pool).await.unwrap();
    assert_eq!(seats_on_its_deck, 0);
    let names: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM game_seats WHERE guest_name LIKE '%victim%'").fetch_one(&pool).await.unwrap();
    assert_eq!(names, 0);

    // Other people's records still add up.
    assert_eq!(scalar(&pool, "SELECT invited_by FROM invites WHERE email = ?", "friend@example.com").await, None);
    assert_eq!(count(&pool, "invites", "email", "friend@example.com").await, 1);
    assert_eq!(scalar(&pool, "SELECT granted_by FROM advisor_shared_access WHERE user_id = ?", &b).await, None);
    assert_eq!(count(&pool, "advisor_shared_access", "user_id", &b).await, 1);
    assert_eq!(scalar(&pool, "SELECT owner_id FROM playgroups WHERE id = ?", &pg_shared).await, Some(b.clone()));
    assert_eq!(count(&pool, "playgroups", "id", &pg_solo).await, 0);
    assert_eq!(count(&pool, "playgroup_members", "id", &guest).await, 0);
    assert_eq!(scalar(&pool, "SELECT guest_name FROM playgroup_members WHERE id = ?", &m_v_in_b).await.as_deref(), Some("Former member"));
    assert_eq!(scalar(&pool, "SELECT guest_name FROM playgroup_members WHERE id = ?", &m_v_shared).await.as_deref(), Some("Former member"));

    assert_eq!(scalar(&pool, "SELECT created_by FROM games WHERE id = ?", &g1).await, Some(b.clone()));
    assert_eq!(scalar(&pool, "SELECT member_id FROM game_seats WHERE game_id = ? AND seat = 0", &g1).await, Some(m_v_shared.clone()));
    assert_eq!(scalar(&pool, "SELECT deck_version_id FROM game_seats WHERE game_id = ? AND seat = 1", &g1).await, Some(b_version.clone()));
    assert_eq!(count(&pool, "games", "id", &g2).await, 0);
    assert_eq!(count(&pool, "game_events", "game_id", &g2).await, 0);
    assert_eq!(scalar(&pool, "SELECT guest_name FROM game_seats WHERE game_id = ? AND seat = 0", &g3).await.as_deref(), Some("Former player"));
    assert_eq!(scalar(&pool, "SELECT commander_name FROM game_seats WHERE game_id = ? AND seat = 0", &g3).await.as_deref(), Some("Test Commander"));
    assert_eq!(count(&pool, "games", "id", &g4).await, 0);
    assert_eq!(scalar(&pool, "SELECT created_by FROM games WHERE id = ?", &g5).await, Some(b.clone()));
    assert_eq!(scalar(&pool, "SELECT status FROM games WHERE id = ?", &g5).await.as_deref(), Some("abandoned"));
    assert_eq!(count(&pool, "online_games", "game_id", &g5).await, 0);
    assert_eq!(scalar(&pool, "SELECT status FROM games WHERE id = ?", &g6).await.as_deref(), Some("finished"));
    assert_eq!(count(&pool, "online_games", "game_id", &g6).await, 0);
    assert_eq!(scalar(&pool, "SELECT COALESCE(kept_by, created_by) FROM games WHERE id = ?", &g7).await, Some(b.clone()), "the handed game goes back to its creator");
    assert_eq!(scalar(&pool, "SELECT created_by FROM games WHERE id = ?", &g8).await, Some(b.clone()), "a game the bystander's device keeps passes to it");
    assert_eq!(scalar(&pool, "SELECT kept_by FROM games WHERE id = ?", &g8).await, None);
    assert_eq!(count(&pool, "decks", "id", &b_deck).await, 1);
    assert_eq!(count(&pool, "scan_samples", "id", &b_sample).await, 1);
    assert_eq!(count(&pool, "scan_diagnostics", "id", &v_diag).await, 0);
    assert_eq!(count(&pool, "scan_diagnostics", "id", &b_diag).await, 1);
    assert_eq!(count(&pool, "scan_timings", "id", &v_timing).await, 0);
    assert_eq!(count(&pool, "scan_timings", "id", &b_timing).await, 1);
    assert_eq!(count(&pool, "scan_speed_tests", "id", &v_speed).await, 0);
    assert_eq!(count(&pool, "scan_speed_tests", "id", &b_speed).await, 1);
    assert_eq!(count(&pool, "checklists", "id", &v_checklist).await, 0);
    assert_eq!(count(&pool, "checklist_steps", "checklist_id", &v_checklist).await, 0);
    assert_eq!(count(&pool, "checklists", "id", &b_checklist).await, 1);
    assert_eq!(count(&pool, "checklist_steps", "checklist_id", &b_checklist).await, 1);
    assert_eq!(count(&pool, "print_projects", "id", &v_print).await, 0);
    assert_eq!(count(&pool, "print_projects", "id", &b_print).await, 1);
    assert_eq!(count(&pool, "print_profiles", "id", &v_profile).await, 0);
    assert_eq!(count(&pool, "print_profiles", "id", &b_profile).await, 1);
    assert_eq!(count(&pool, "custom_cards", "id", &v_custom).await, 0);
    assert_eq!(count(&pool, "custom_cards", "id", &b_custom).await, 1);
    assert_eq!(count(&pool, "print_log", "id", &v_log).await, 0);
    assert_eq!(count(&pool, "print_batches", "id", &v_batch).await, 0);
    assert_eq!(count(&pool, "print_batches", "id", &b_batch).await, 1);
    assert_eq!(count(&pool, "print_image_uses", "project_id", &v_print).await, 0);
    let _ = v_use;
    assert_eq!(count(&pool, "lab_runs", "id", &global_run).await, 1);
    assert_eq!(count(&pool, "lab_worker_jobs", "run_id", &execution).await, 0);
    for ((table, column), before) in USER_COLUMNS.iter().zip(bystander_before) {
        let after = count(&pool, table, column, &b).await;
        // The one deliberate loss: the bystander's online game the victim sat in loses its replay
        // and log (they name the victim); the game's result stays (g6 above).
        // Likewise the audit rows of views between the two accounts go with the victim.
        let expected = match (*table, *column) {
            ("online_games", "host_id") | ("view_sessions", "admin_id") | ("view_sessions", "target_id") => before - 1,
            // The takedown the bystander made of the victim's deck goes with that deck.
            ("deck_takedowns", "admin_id") => before - 1,
            // The game the bystander's device kept is the bystander's own now (g8): no keeper.
            ("games", "kept_by") => before - 1,
            _ => before,
        };
        assert!(after >= expected, "the bystander lost {table}.{column} rows ({before} before, {after} after)");
    }

    assert_eq!(report.playgroups_passed_on, 1);
    assert_eq!(report.playgroups_deleted, 1);
    assert_eq!(report.games_kept, 3, "{report:?}");
    assert_eq!(report.games_deleted, 2, "{report:?}");
    assert_eq!(report.online_games_removed, 2, "{report:?}");
    assert!(report.rows_deleted >= 25, "{report:?}");
}

#[tokio::test]
async fn response_times_name_route_templates_never_paths_queries_or_people() {
    let (app, pool) = app().await;
    let (_, token) = admin(&pool, "boss@example.com").await;
    // An id in the path and a share token in the query string.
    let (status, _) = send(&app, Method::GET, "/api/decks/not-a-real-deck?token=secret-share-token", Some(&token), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, perf) = send(&app, Method::GET, "/api/admin/perf", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    let text = perf.to_string();
    for private in ["not-a-real-deck", "secret-share-token", "boss@example.com"] {
        assert!(!text.contains(private), "{private} in {text}");
    }
    let routes = perf["routes"].as_array().unwrap();
    assert!(routes.iter().any(|r| r["method"] == "GET" && r["route"] == "/api/decks/{id}" && r["count"].as_u64() >= Some(1)), "{routes:?}");
    assert_eq!(perf["slow_request_ms"], 500);
    assert_eq!(perf["window_minutes"], 60);
}
