//! Printers, papers and cutters: what the migration makes of the profiles there were, whose number
//! a profile uses, which sheets count, and that nobody reaches another account's.

use super::gear::{self, Account, Group};
use super::*;
use crate::testutil;
use axum::http::{Method, StatusCode};

fn shift(x: f64, y: f64) -> Value {
    json!({"cutShiftX": x, "cutShiftY": y})
}

fn back(r: f64, x: f64, y: f64) -> Value {
    json!({"backRotate": r, "backOffsetX": x, "backOffsetY": y})
}

/// A cut sheet read as cut dead on with offset `says`.
fn cut(id: &str, date: &str, mat: &str, says: (f64, f64)) -> Value {
    json!({"id": id, "date": date, "mat": mat, "cutWith": shift(says.0, says.1), "readings": {"1-left": 0.0, "1-top": 0.0}, "says": shift(says.0, says.1), "turn": 0.0, "stretchX": 0.0, "stretchY": 0.0, "spread": 0.0})
}

fn sheet(id: &str, date: &str, says: Value, fed: Option<(&str, bool)>) -> Value {
    let mut v = json!({"id": id, "date": date, "printedWith": {"backRotate": 0.0, "backOffsetX": 0.0, "backOffsetY": 0.0, "corrected": true}, "readings": {}, "says": says, "spread": 0.1});
    if let Some((flip, landscape)) = fed {
        v["fed"] = json!({"flip": flip, "landscape": landscape});
    }
    v
}

/// A database as it was before gear, to fill and then migrate.
async fn old_db() -> (tempfile::TempDir, SqlitePool) {
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    let dir = tempfile::tempdir().unwrap();
    let opts = SqliteConnectOptions::new().filename(dir.path().join("old.db")).create_if_missing(true).foreign_keys(true);
    let pool = SqlitePoolOptions::new().max_connections(1).connect_with(opts).await.unwrap();
    let migrator = sqlx::migrate!("./migrations");
    let before = sqlx::migrate::Migrator { migrations: std::borrow::Cow::Owned(migrator.migrations.iter().filter(|m| m.version < 133).cloned().collect()), ..migrator };
    before.run(&pool).await.unwrap();
    (dir, pool)
}

struct Old<'a> {
    id: &'a str,
    printer: &'a str,
    paper: &'a str,
    settings: Value,
    backs: Vec<Value>,
    cuts: Vec<Value>,
}

async fn add_old(pool: &SqlitePool, owner: &str, p: Old<'_>) {
    sqlx::query("INSERT INTO print_profiles (id, owner_id, name, settings, printer, paper, notes, calibration_log, cut_log, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'Rear slot', ?, ?, ?, 't')")
        .bind(p.id)
        .bind(owner)
        .bind(format!("Profile {}", p.id))
        .bind(p.settings.to_string())
        .bind(p.printer)
        .bind(p.paper)
        .bind(Value::Array(p.backs).to_string())
        .bind(Value::Array(p.cuts).to_string())
        .bind(p.id)
        .execute(pool)
        .await
        .unwrap();
}

async fn migrate(pool: &SqlitePool) {
    sqlx::migrate!("./migrations").run(pool).await.unwrap();
}

fn state(p: &Value, what: &str) -> String {
    p["numbers"][what].as_str().unwrap().to_string()
}

fn find<'a>(all: &'a [Value], id: &str) -> &'a Value {
    all.iter().find(|p| p["id"] == id).unwrap()
}

fn ids(log: &Value) -> Vec<&str> {
    log.as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap_or("none")).collect()
}

const ES: &str = "electrostatic";

/// An account like the ones there were: several profiles on one cutter and printer that agree on
/// some numbers and not on others, one with nothing named, one with nothing measured.
#[tokio::test]
async fn the_migration_moves_nothing_that_prints_or_cuts() {
    let (_dir, pool) = old_db().await;
    let (a, _) = testutil::user(&pool, "gear-old@example.com").await;
    let (b, _) = testutil::user(&pool, "gear-old-b@example.com").await;
    let scm = |mat: &str, extra: Value| {
        let mut s = json!({"page": "letter", "registration": "scm", "cutMat": mat, "landscape": true, "flip": "hand-same"});
        s.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        s
    };
    let old: Vec<Old> = vec![
        // Measured: an offset, and backs on matte, with a sheet that says it was on another paper and one that says none.
        Old {
            id: "old-matte-1", printer: "Home inkjet", paper: "Matte", settings: scm(ES, json!({"cutShiftX": -0.1, "cutShiftY": -0.2, "backOffsetY": 0.4, "brightness": 5})),
            backs: vec![
                { let mut s = sheet("m1", "2026-12-20", back(0.0, 0.0, 0.4), Some(("hand-same", true))); s["paper"] = json!("matte"); s },
                { let mut s = sheet("m2", "2026-12-21", back(0.0, 0.0, -0.6), Some(("hand-same", true))); s["paper"] = json!("Satin"); s },
                sheet("m3", "2026-12-22", back(0.0, 0.0, 0.3), None),
            ],
            cuts: vec![cut("c1", "2026-12-27", ES, (0.0, -0.6))],
        },
        // The same cutter and mat with another offset: neither is chosen for them.
        Old { id: "old-gloss-1", printer: "Home inkjet", paper: "Gloss", settings: scm(ES, json!({"cutShiftX": 0, "cutShiftY": -0.2, "backOffsetY": -0.7, "flip": "hand"})), backs: vec![], cuts: vec![cut("c2", "2026-12-28", ES, (0.0, -0.2))] },
        // The other mat, no printer or paper named, nothing measured.
        Old { id: "old-blank-1", printer: "", paper: " ", settings: scm("sticky", json!({"backOffsetX": 1.5})), backs: vec![sheet("b1", "2026-12-19", back(0.0, 1.5, 0.0), None)], cuts: vec![] },
        // Matte again, turned the same way: never aligned (a zero that would move), its colour plain.
        Old { id: "old-matte-2", printer: "Home inkjet", paper: "Matte", settings: scm("sticky", json!({})), backs: vec![], cuts: vec![] },
        // No cutter, and names a byte apart from the others.
        Old { id: "old-other-1", printer: "Home inkjet", paper: "matte", settings: json!({"page": "a4", "backRotate": 0.5}), backs: vec![], cuts: vec![] },
    ];
    let before: Vec<(String, Value)> = old.iter().map(|p| (p.id.to_string(), p.settings.clone())).collect();
    for p in old {
        add_old(&pool, &a, p).await;
    }
    add_old(&pool, &b, Old { id: "old-theirs-1", printer: "Home inkjet", paper: "Matte", settings: scm(ES, json!({"cutShiftX": 0.5})), backs: vec![], cuts: vec![] }).await;
    // A row nothing should ever hold still migrates.
    sqlx::query("INSERT INTO print_profiles (id, owner_id, name, settings, calibration_log, cut_log, created_at, updated_at) VALUES ('old-broken-1', ?, 'Broken', 'not json', '{', 'null', 't', 't')").bind(&b).execute(&pool).await.unwrap();
    migrate(&pool).await;

    let all = profiles::list(&pool, &a).await.unwrap();
    assert_eq!(all.len(), 5);
    for (id, was) in &before {
        let p = find(&all, id);
        for (k, v) in was.as_object().unwrap() {
            assert_eq!(&p["settings"][k], v, "{id} {k}: what it prints and cuts with stays");
        }
        for k in p["settings"].as_object().unwrap().keys() {
            assert!(was.get(k).is_some(), "{id} gained {k}");
        }
        assert_eq!(p["notes"], "Rear slot");
    }
    let (matte, gloss, blank, matte2, other) = (find(&all, "old-matte-1"), find(&all, "old-gloss-1"), find(&all, "old-blank-1"), find(&all, "old-matte-2"), find(&all, "old-other-1"));
    // One cutter, one offset or the other: ask. Matte's backs are the printer and paper's; the
    // profile that never aligned them keeps its zero and asks.
    assert_eq!([state(matte, "cut_offset"), state(gloss, "cut_offset")], ["ask", "ask"]);
    assert_eq!([state(matte, "backs"), state(gloss, "backs"), state(matte2, "backs")], ["gear", "gear", "ask"]);
    assert_eq!([state(matte, "colour"), state(matte2, "colour"), state(gloss, "colour")], ["gear", "ask", "unset"]);
    // An offset of 0 with no cut sheet was never measured: no question about the standard mat.
    assert_eq!([state(blank, "cut_offset"), state(matte2, "cut_offset")], ["unset", "unset"]);
    // Blank names stay unnamed, and names merge only when they're the same to the letter.
    assert_eq!((state(blank, "backs"), blank["printer_id"].as_str(), blank["paper_id"].as_str()), ("free".into(), Some(""), Some("")));
    assert_eq!((matte["paper_id"] == matte2["paper_id"], matte["paper_id"] == other["paper_id"], matte["printer_id"] == other["printer_id"]), (true, false, true));
    assert_eq!(matte["cutter_id"], blank["cutter_id"]);
    assert_eq!((state(other, "cut_offset"), other["cutter_id"].as_str()), ("free".into(), Some("")));

    // The cutter has every cut; each calibration sheet is with its own paper, and one that never
    // said its paper stays with its profile's.
    assert_eq!(ids(&matte["cut_log"]), ["c1", "c2"]);
    assert_eq!(matte["cut_log"], gloss["cut_log"]);
    assert_eq!(ids(&matte["calibration_log"]), ["m1", "m3"]);
    assert_eq!((matte["calibration_log"][1].get("paper"), &matte["calibration_log"][1]["profilePaper"]), (None, &json!("Matte")));
    assert_eq!(ids(&blank["calibration_log"]), ["b1"]);
    assert!(blank["calibration_log"][0].get("profilePaper").is_none(), "nobody knows its paper: {blank}");
    let g = gear::read(&pool, &a).await.unwrap().to_json();
    let names = |k: &str| g[k].as_array().unwrap().iter().map(|i| i["name"].as_str().unwrap().to_string()).collect::<std::collections::BTreeSet<_>>();
    assert_eq!(names("papers"), ["Gloss", "Matte", "Satin", "matte"].map(String::from).into());
    assert_eq!((names("printers").len(), names("cutters")), (1, ["My cutter".to_string()].into()));
    let paper = |n: &str| g["papers"].as_array().unwrap().iter().find(|i| i["name"] == n).unwrap().clone();
    assert_eq!((&paper("Matte")["page"], &paper("matte")["page"], &paper("Satin")["page"]), (&json!("letter"), &json!("a4"), &Value::Null));
    let satin = g["setups"].as_array().unwrap().iter().find(|s| s["paper_id"] == paper("Satin")["id"]).unwrap();
    assert_eq!((ids(&satin["calibration_log"]), &satin["backs"]), (vec!["m2"], &json!({})));
    let question = g["questions"].as_array().unwrap().iter().find(|q| q["what"] == "cut_offset").unwrap();
    assert_eq!((&question["key"], &question["current"], question["choices"].as_array().unwrap().len()), (&json!(ES), &Value::Null, 2));

    // The other account's one profile is its cutter's number; its cutter is its own.
    let theirs = profiles::list(&pool, &b).await.unwrap();
    let theirs = find(&theirs, "old-theirs-1");
    assert_eq!((state(theirs, "cut_offset"), &theirs["settings"]["cutShiftX"]), ("gear".into(), &json!(0.5)));
    assert_ne!(theirs["cutter_id"], matte["cutter_id"]);
}

#[tokio::test]
async fn the_migration_keeps_the_saved_offset_and_fills_only_one_never_measured() {
    let (_dir, pool) = old_db().await;
    let (a, _) = testutil::user(&pool, "gear-unset@example.com").await;
    let s = |extra: Value| {
        let mut s = json!({"registration": "scm", "cutMat": ES});
        s.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        s
    };
    // The saved -0.2 stays, whatever the sheets average (-0.4).
    add_old(&pool, &a, Old { id: "unset-one-1", printer: "", paper: "", settings: s(json!({"cutShiftY": -0.2})), backs: vec![], cuts: vec![cut("c1", "2026-12-28", ES, (0.0, -0.6)), cut("c2", "2026-12-28", ES, (0.0, -0.2))] }).await;
    // 0 and no sheet: never measured, so no conflict; the cutter's offset is its offset.
    add_old(&pool, &a, Old { id: "unset-two-2", printer: "", paper: "", settings: s(json!({"cutShiftX": 0, "cutShiftY": 0.0})), backs: vec![], cuts: vec![] }).await;
    migrate(&pool).await;
    let all = profiles::list(&pool, &a).await.unwrap();
    for id in ["unset-one-1", "unset-two-2"] {
        let p = find(&all, id);
        assert_eq!((state(p, "cut_offset"), p["settings"]["cutShiftY"].as_f64()), ("gear".into(), Some(-0.2)), "{p}");
    }
    let (stored,): (String,) = sqlx::query_as("SELECT settings FROM print_profiles WHERE id = 'unset-two-2'").fetch_one(&pool).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&stored).unwrap()["cutShiftY"], -0.2, "stored too, for what reads the row");

    // A measured 0 is a number like any other.
    let (b, _) = testutil::user(&pool, "gear-zero@example.com").await;
    let (_dir, pool2) = old_db().await;
    let _ = b;
    let (b, _) = testutil::user(&pool2, "gear-zero@example.com").await;
    add_old(&pool2, &b, Old { id: "zero-one-1", printer: "", paper: "", settings: s(json!({"cutShiftY": -0.2})), backs: vec![], cuts: vec![] }).await;
    add_old(&pool2, &b, Old { id: "zero-two-2", printer: "", paper: "", settings: s(json!({})), backs: vec![], cuts: vec![cut("c", "2026-12-28", ES, (0.0, 0.0))] }).await;
    migrate(&pool2).await;
    let all = profiles::list(&pool2, &b).await.unwrap();
    assert_eq!([state(&all[0], "cut_offset"), state(&all[1], "cut_offset")], ["ask", "ask"]);
}

// ── against the API ─────────────────────────────────────────────────────────

struct Api {
    app: axum::Router,
    token: String,
}

impl Api {
    async fn send(&self, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        testutil::send(&self.app, method, &format!("/api/print/{path}"), Some(&self.token), (!body.is_null()).then_some(body)).await
    }
    async fn ok(&self, method: Method, path: &str, body: Value) -> Value {
        let (s, v) = self.send(method, path, body).await;
        assert_eq!(s, StatusCode::OK, "{path}: {v}");
        v
    }
    async fn put(&self, path: &str, body: Value) -> Value {
        self.ok(Method::PUT, path, body).await
    }
    async fn profile(&self, id: &str) -> Value {
        let all = self.ok(Method::GET, "profiles", Value::Null).await;
        find(all["profiles"].as_array().unwrap(), id).clone()
    }
    async fn gear(&self) -> Value {
        self.ok(Method::GET, "gear", Value::Null).await
    }
}

async fn api(email: &str) -> (Api, SqlitePool, String) {
    let (app, pool) = testutil::app().await;
    let (id, token) = testutil::user(&pool, email).await;
    (Api { app, token }, pool, id)
}

fn layout(extra: Value) -> Value {
    let mut s = json!({"page": "letter", "registration": "scm", "cutMat": ES, "flip": "hand-same", "landscape": true});
    s.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    s
}

/// A printer, two papers and a cutter, named by id, with an offset and matte's backs.
async fn bench(api: &Api) {
    for (id, kind, name) in [("printer-1", "printer", "Inkjet"), ("paper-matte", "paper", "Matte"), ("paper-gloss", "paper", "Gloss"), ("cutter-1", "cutter", "Cameo")] {
        api.put(&format!("gear/{id}"), json!({"kind": kind, "name": name})).await;
    }
    api.put("numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": shift(0.0, -0.2)})).await;
    api.put("numbers", json!({"what": "backs", "printer_id": "printer-1", "paper_id": "paper-matte", "key": "hand-same/landscape", "value": back(0.0, 0.0, 0.4)})).await;
}

fn named(name: &str, paper: &str, settings: Value) -> Value {
    json!({"name": name, "printer_id": "printer-1", "paper_id": paper, "cutter_id": "cutter-1", "settings": settings})
}

#[tokio::test]
async fn a_new_paper_gets_the_cutters_offset_and_never_another_papers_backs() {
    let (api, ..) = api("gear-new@example.com").await;
    bench(&api).await;
    // Numbers sent with the ids don't matter: they are the gear's.
    let matte = api.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({"backOffsetY": 9, "cutShiftX": 2})))).await;
    assert_eq!((&matte["settings"]["backOffsetY"], &matte["settings"]["cutShiftY"], &matte["settings"]["cutShiftX"]), (&json!(0.4), &json!(-0.2), &json!(0.0)));
    assert_eq!((&matte["printer"], &matte["paper"], &matte["cutter"]), (&json!("Inkjet"), &json!("Matte"), &json!("Cameo")));
    let gloss = api.put("profiles/profile-gloss", named("Gloss", "paper-gloss", layout(json!({"backOffsetY": 0.4})))).await;
    assert_eq!((state(&gloss, "backs"), state(&gloss, "cut_offset"), gloss["settings"]["backOffsetY"].as_f64()), ("unset".into(), "gear".into(), Some(0.0)));
    // The other way of turning the sheet is its own too.
    let turned = api.ok(Method::PATCH, "profiles/profile-matte", json!({"settings": {"flip": "hand"}})).await;
    assert_eq!((state(&turned, "backs"), turned["settings"]["backOffsetY"].as_f64()), ("unset".into(), Some(0.0)));
    api.ok(Method::PATCH, "profiles/profile-matte", json!({"settings": {"backOffsetY": -1}})).await;
    let back_again = api.ok(Method::PATCH, "profiles/profile-matte", json!({"settings": {"flip": "hand-same"}})).await;
    assert_eq!(back_again["settings"]["backOffsetY"], 0.4, "each way keeps its own");

    // Recalibrating the cutter reaches every profile on it, from one of them or the cutter itself.
    api.ok(Method::PATCH, "profiles/profile-matte", json!({"settings": {"cutShiftX": -0.1}})).await;
    let gloss = api.profile("profile-gloss").await;
    assert_eq!((&gloss["settings"]["cutShiftX"], &gloss["settings"]["cutShiftY"]), (&json!(-0.1), &json!(-0.2)));
    let d = api.put("profiles/profile-gloss", { let mut p = named("Gloss", "paper-gloss", layout(json!({}))); p["default"] = json!(true); p }).await;
    assert_eq!(d["default"], true);
    let defaults = api.ok(Method::GET, "defaults", Value::Null).await;
    assert_eq!(defaults["settings"]["cutShiftX"], -0.1, "a new project starts with them too");
    // Gear a profile names isn't there to delete, and what isn't there can't be named.
    assert_eq!(api.send(Method::DELETE, "gear/cutter-1", Value::Null).await.0, StatusCode::CONFLICT);
    assert_eq!(api.send(Method::PUT, "profiles/profile-x-1", named("X", "paper-none", layout(json!({})))).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(api.send(Method::PUT, "gear/paper-again", json!({"kind": "paper", "name": "Matte"})).await.0, StatusCode::CONFLICT);
}

#[tokio::test]
async fn copied_numbers_go_only_where_none_are_set() {
    let (api, _, _) = api("copy@example.com").await;
    bench(&api).await;
    api.put("gear/paper-crown", json!({"kind": "paper", "name": "Crown"})).await;
    let copy = |y: f64| json!({"what": "backs", "printer_id": "printer-1", "paper_id": "paper-crown", "key": "hand-same/landscape", "value": back(0.0, 0.0, y), "if_unset": true});
    let backs = |gear: &Value| gear["setups"].as_array().unwrap().iter().find(|s| s["paper_id"] == "paper-crown").unwrap()["backs"]["hand-same/landscape"].clone();
    assert_eq!(backs(&api.put("numbers", copy(0.5)).await), back(0.0, 0.0, 0.5));
    // Measured since, or copied twice: what's there stays, and the answer says it.
    assert_eq!(backs(&api.put("numbers", copy(0.9)).await), back(0.0, 0.0, 0.5));
}

fn nums(p: &Value, keys: &[&str]) -> Vec<f64> {
    keys.iter().map(|k| p["settings"][*k].as_f64().unwrap_or(0.0)).collect()
}
const SHIFT: [&str; 2] = ["cutShiftX", "cutShiftY"];
const BACK: [&str; 3] = ["backRotate", "backOffsetX", "backOffsetY"];

#[tokio::test]
async fn one_number_given_with_another_mat_or_turn_leaves_the_rest_as_measured_there() {
    let (api, ..) = api("gear-partial@example.com").await;
    bench(&api).await;
    let set = |what: &str, key: &str, paper: &str, value: Value| {
        let mut v = json!({"what": what, "key": key, "value": value});
        if what != "cut_offset" { v["paper_id"] = json!(paper); }
        if what == "cut_offset" || what == "cut_settings" { v["cutter_id"] = json!("cutter-1"); } else { v["printer_id"] = json!("printer-1"); }
        api.put("numbers", v)
    };
    let patch = |v: Value| api.ok(Method::PATCH, "profiles/profile-matte", v);
    let both = |v: Value| async { api.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({"cutMat": "sticky"})))).await; patch(v).await };
    api.put("profiles/profile-other", named("Other", "paper-gloss", layout(json!({})))).await;
    set("cut_offset", "sticky", "", shift(0.2, 0.8)).await;
    set("cut_offset", ES, "", shift(0.4, -0.6)).await;
    // The mat it goes to has its own: only what was given changes there, for every profile on it.
    let p = both(json!({"settings": {"cutMat": ES, "cutShiftX": 0.5}})).await;
    assert_eq!((nums(&p, &SHIFT), state(&p, "cut_offset")), (vec![0.5, -0.6], "gear".into()));
    assert_eq!(nums(&api.profile("profile-other").await, &SHIFT), [0.5, -0.6]);
    assert_eq!(p["gear_numbers"]["cut_offset"]["sticky"], shift(0.2, 0.8), "the mat it leaves keeps its own");
    // Not measured there: what wasn't given is 0, never the other mat's.
    api.put("numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": null})).await;
    assert_eq!(nums(&both(json!({"settings": {"cutMat": ES, "cutShiftX": 0.5}})).await, &SHIFT), [0.5, 0.0]);

    // Backs, by the turn and by the paper.
    set("backs", "hand-same/landscape", "paper-matte", back(0.1, 0.2, 0.3)).await;
    set("backs", "hand/landscape", "paper-matte", back(0.4, 0.5, 0.6)).await;
    set("backs", "hand-same/landscape", "paper-gloss", back(-0.1, -0.2, -0.3)).await;
    assert_eq!(nums(&both(json!({"settings": {"flip": "hand", "backOffsetX": 1}})).await, &BACK), [0.4, 1.0, 0.6]);
    assert_eq!(nums(&both(json!({"settings": {"flip": "long", "backOffsetX": 1}})).await, &BACK), [0.0, 1.0, 0.0]);
    assert_eq!(nums(&both(json!({"paper_id": "paper-gloss", "settings": {"backOffsetX": 1}})).await, &BACK), [-0.1, 1.0, -0.3]);
    api.put("gear/paper-new", json!({"kind": "paper", "name": "Never printed on"})).await;
    assert_eq!(nums(&both(json!({"paper_id": "paper-new", "settings": {"backOffsetX": 1}})).await, &BACK), [0.0, 1.0, 0.0]);
    assert_eq!(nums(&both(json!({"settings": {"backOffsetX": 1}})).await, &BACK), [0.1, 1.0, 0.3], "nothing else changed: the rest stays");

    // Colour and the cutting machine's settings, by the paper.
    set("colour", "", "paper-matte", json!({"brightness": 5, "gamma": 1.2})).await;
    set("colour", "", "paper-gloss", json!({"brightness": 9, "contrast": 7})).await;
    set("cut_settings", "", "paper-matte", json!({"cutDepth": 3, "cutForce": 20})).await;
    set("cut_settings", "", "paper-gloss", json!({"cutDepth": 7, "cutForce": 30, "cutSpeed": 2})).await;
    let p = both(json!({"paper_id": "paper-gloss", "settings": {"contrast": 1, "cutForce": 31, "cutSpeed": null}})).await;
    assert_eq!(nums(&p, &["brightness", "contrast", "gamma", "cutDepth", "cutForce"]), [9.0, 1.0, 1.0, 7.0, 31.0]);
    assert_eq!(p["settings"]["cutSpeed"], Value::Null, "one taken away is none");

    // On the gear itself too; and one that names nothing isn't a change.
    set("cut_offset", "sticky", "", json!({"cutShiftX": 0.1})).await;
    assert_eq!(api.gear().await["cutters"][0]["offsets"]["sticky"], shift(0.1, 0.8));
    for empty in [json!({}), json!({"brightness": 3})] {
        assert_eq!(api.send(Method::PUT, "numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": "sticky", "value": empty})).await.0, StatusCode::BAD_REQUEST);
    }
}

#[tokio::test]
async fn numbers_from_before_a_cutter_was_named_are_not_passed_off_as_another_mats() {
    let (api, ..) = api("gear-free@example.com").await;
    bench(&api).await;
    api.put("numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": null})).await;
    let mut p = named("Matte", "paper-matte", layout(json!({"cutMat": "sticky", "cutShiftX": 0.2, "cutShiftY": 0.8})));
    (p["cutter_id"], p["keep_numbers"]) = (json!(""), json!(true));
    let start = || async { api.send(Method::DELETE, "profiles/profile-free", Value::Null).await; assert_eq!(state(&api.put("profiles/profile-free", p.clone()).await, "cut_offset"), "free") };
    let patch = |v: Value| api.ok(Method::PATCH, "profiles/profile-free", v);
    start().await;
    let moved = patch(json!({"cutter_id": "cutter-1", "settings": {"cutMat": ES}})).await;
    assert_eq!((state(&moved, "cut_offset"), nums(&moved, &SHIFT)), ("ask".into(), vec![0.2, 0.8]), "kept, and asked about");
    start().await;
    let moved = patch(json!({"cutter_id": "cutter-1", "settings": {"cutMat": ES, "cutShiftX": 0.5}})).await;
    assert_eq!(nums(&moved, &SHIFT), [0.5, 0.0]);
    start().await;
    let named = patch(json!({"cutter_id": "cutter-1", "settings": {"cutShiftX": 0.5}})).await;
    assert_eq!((state(&named, "cut_offset"), nums(&named, &SHIFT)), ("gear".into(), vec![0.5, 0.8]), "the same mat: its own come with it");
}

#[tokio::test]
async fn numbers_read_for_gear_the_profile_no_longer_has_are_refused() {
    let (api, ..) = api("gear-moved@example.com").await;
    bench(&api).await;
    api.put("gear/cutter-2", json!({"kind": "cutter", "name": "Old cutter"})).await;
    let path = "profiles/profile-matte";
    let start = |mat: &'static str, cutter: &'static str| { let api = &api; async move {
        let mut p = named("Matte", "paper-matte", layout(json!({"cutMat": mat})));
        p["cutter_id"] = json!(cutter);
        api.put(path, p).await
    } };
    let (sticky, electro) = (json!({"cut_offset": {"cutter_id": "cutter-1", "key": "sticky"}}), json!({"cut_offset": {"cutter_id": "cutter-1", "key": ES}}));
    let backs = |paper: &str, key: &str| json!({"backs": {"printer_id": "printer-1", "paper_id": paper, "key": key}});
    // Read on the standard mat; meanwhile the profile was switched.
    start(ES, "cutter-1").await;
    let was = (api.gear().await, api.profile("profile-matte").await);
    for (at, settings, says) in [
        (&sticky, json!({"cutShiftX": 0.5}), "electrostatic mat now"),
        // Even one that sets the mat: it says where the page last saw it.
        (&sticky, json!({"cutShiftX": 0.5, "cutMat": "sticky"}), "electrostatic mat now"),
        (&json!({"cut_offset": {"cutter_id": "cutter-2", "key": ES}}), json!({"cutShiftX": 0.5}), "its cutter is \"Cameo\" now"),
        (&json!({"cut_offset": {"cutter_id": ""}}), json!({"cutShiftX": 0.5}), "its cutter is \"Cameo\" now"),
        (&backs("paper-gloss", "hand-same/landscape"), json!({"backOffsetX": 1}), "its paper is \"Matte\" now"),
        (&backs("paper-matte", "hand/landscape"), json!({"backOffsetX": 1}), "another way now"),
    ] {
        let (s, v) = api.send(Method::PATCH, path, json!({"settings": settings, "at": at})).await;
        assert_eq!(s, StatusCode::CONFLICT, "{v}");
        assert!(v["error"].as_str().unwrap().contains(says), "{v}");
    }
    assert_eq!((api.gear().await, api.profile("profile-matte").await), was, "nothing changed");
    // From where it is, a change of mat, turn, paper or cutter goes through, with its number.
    let p = api.ok(Method::PATCH, path, json!({"settings": {"cutMat": "sticky", "cutShiftX": 0.5}, "at": electro})).await;
    assert_eq!(p["gear_numbers"]["cut_offset"], json!({"sticky": {"cutShiftX": 0.5, "cutShiftY": 0}, ES: shift(0.0, -0.2)}));
    let p = api.ok(Method::PATCH, path, json!({"cutter_id": "cutter-2", "settings": {"cutShiftY": 0.3}, "at": sticky})).await;
    assert_eq!(p["gear_numbers"]["cut_offset"], json!({"sticky": {"cutShiftX": 0, "cutShiftY": 0.3}}));
    let p = api.ok(Method::PATCH, path, json!({"paper_id": "paper-gloss", "settings": {"flip": "hand", "backOffsetX": 1}, "at": backs("paper-matte", "hand-same/landscape")})).await;
    assert_eq!(p["gear_numbers"]["backs"], json!({"hand/landscape": {"backRotate": 0, "backOffsetX": 1, "backOffsetY": 0}}));
    // One that doesn't say saves as before, and one merged into another is that one.
    start(ES, "cutter-1").await;
    api.ok(Method::PATCH, path, json!({"settings": {"cutShiftX": 0.1}})).await;
    api.ok(Method::POST, "gear/cutter-1/merge", json!({"into": "cutter-2"})).await;
    api.ok(Method::PATCH, path, json!({"settings": {"cutShiftX": 0.2}, "at": electro})).await;
    for bad in [json!({"cut_offset": 1}), json!({"cutter": {}}), json!({"cut_offset": {"key": 1}}), json!([])] {
        assert_eq!(api.send(Method::PATCH, path, json!({"settings": {"cutShiftX": 0.5}, "at": bad})).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }

    // The logs too: a sheet goes in no log of gear the page didn't show, and sets nothing of another mat or turn.
    api.put("gear/cutter-3", json!({"kind": "cutter", "name": "Third"})).await;
    start(ES, "cutter-3").await;
    let logs = |p: &Value| (used(&p["cut_log"]).len(), p["calibration_log"].as_array().unwrap().len());
    let was = (api.gear().await, logs(&api.profile("profile-matte").await));
    let (c, s) = (cut("c1", "2026-12-28", ES, (0.0, -0.4)), sheet("s1", "2026-12-28", back(0.0, 0.0, 0.7), Some(("hand-same", true))));
    let other = (cut("c2", "2026-12-28", "sticky", (0.0, -0.4)), sheet("s2", "2026-12-28", back(0.0, 0.0, 0.7), Some(("hand", true))));
    for (to, body) in [
        ("cuts", json!({"record": c, "at": {"cut_offset": {"cutter_id": "cutter-2"}}})),
        ("cuts", json!({"record": c, "shift": shift(0.0, -0.4), "at": {"cut_offset": {"cutter_id": "cutter-3", "key": "sticky"}}})),
        ("cuts", json!({"record": other.0, "shift": shift(0.0, -0.4)})),
        ("calibration", json!({"record": s, "at": {"backs": {"printer_id": "printer-1", "paper_id": "paper-gloss"}}})),
        ("calibration", json!({"record": other.1, "back": back(0.0, 0.0, 0.7)})),
    ] {
        let (code, v) = api.send(Method::POST, &format!("{path}/{to}"), body.clone()).await;
        assert_eq!(code, StatusCode::CONFLICT, "{body}: {v}");
    }
    assert_eq!((api.gear().await, logs(&api.profile("profile-matte").await)), was);
    // Where it is, it goes in; sent again after the profile moved, it's already there.
    let first = json!({"record": c, "shift": shift(0.0, -0.4), "at": {"cut_offset": {"cutter_id": "cutter-3", "key": ES}}});
    assert_eq!(nums(&api.ok(Method::POST, &format!("{path}/cuts"), first.clone()).await, &SHIFT), [0.0, -0.4]);
    api.ok(Method::PATCH, path, json!({"cutter_id": "cutter-2"})).await;
    assert_eq!(api.send(Method::POST, &format!("{path}/cuts"), first).await.0, StatusCode::OK);
    api.ok(Method::POST, &format!("{path}/cuts"), json!({"record": other.0})).await;
}

#[tokio::test]
async fn an_old_copy_saved_whole_never_replaces_a_newer_measured_number() {
    let (api, ..) = api("gear-stale@example.com").await;
    let old = |settings: &Value| json!({"name": "Matte", "printer": "Inkjet", "paper": "Matte", "notes": "", "default": true, "settings": settings});
    let read = api.put("profiles/legacy-matte", old(&layout(json!({"backOffsetY": 0.4, "cutShiftY": -0.2})))).await;
    // Measured again on another device; then the first saves its whole profile, as it read it.
    let measure = || async { api.ok(Method::PATCH, "profiles/legacy-matte", json!({"settings": {"cutShiftY": -0.5, "backOffsetY": 0.9}})).await };
    let gear_has = |p: &Value| (p["gear_numbers"]["cut_offset"][ES]["cutShiftY"].as_f64(), p["gear_numbers"]["backs"]["hand-same/landscape"]["backOffsetY"].as_f64());
    let follow = || async { api.ok(Method::PATCH, "profiles/legacy-matte", json!({"own": {"cut_offset": "follow", "backs": "follow"}})).await };
    measure().await;
    let p = api.put("profiles/legacy-matte", old(&read["settings"])).await;
    assert_eq!(gear_has(&p), (Some(-0.5), Some(0.9)), "the newer numbers stay the cutter's and the paper's");
    assert_eq!((state(&p, "cut_offset"), state(&p, "backs"), p["settings"]["cutShiftY"].as_f64()), ("ask".into(), "ask".into(), Some(-0.2)));
    assert_eq!(api.gear().await["questions"].as_array().unwrap().len(), 2);
    // Answered, it is as it was; the same save by the page's own first save, sent again late, asks too.
    assert_eq!(nums(&follow().await, &["cutShiftY", "backOffsetY"]), [-0.5, 0.9]);
    let mut late = old(&read["settings"]);
    for (k, v) in [("printer_id", &read["printer_id"]), ("paper_id", &read["paper_id"]), ("cutter_id", &read["cutter_id"]), ("keep_numbers", &json!(true))] {
        late[k] = v.clone();
    }
    let p = api.put("profiles/legacy-matte", late).await;
    assert_eq!((gear_has(&p), state(&p, "cut_offset")), ((Some(-0.5), Some(0.9)), "ask".into()));
    follow().await;
    // The old way to save defaults writes the default profile whole.
    api.put("defaults", json!({"settings": read["settings"]})).await;
    let p = api.profile("legacy-matte").await;
    assert_eq!((gear_has(&p), state(&p, "cut_offset"), p["settings"]["cutShiftY"].as_f64()), ((Some(-0.5), Some(0.9)), "ask".into(), Some(-0.2)));
    follow().await;
    // Nothing of its own changed: a new name, whole, asks nothing. Sheets it logs, and numbers it sets by name, land as before.
    let now = api.profile("legacy-matte").await;
    let p = api.put("profiles/legacy-matte", old(&now["settings"])).await;
    assert_eq!((state(&p, "cut_offset"), state(&p, "backs")), ("gear".into(), "gear".into()));
    let p = api.ok(Method::POST, "profiles/legacy-matte/cuts", json!({"record": cut("late", "2026-12-28", ES, (0.0, -0.4))})).await;
    assert_eq!((used(&p["cut_log"]), gear_has(&p)), (vec!["late"], (Some(-0.5), Some(0.9))));
    let p = api.ok(Method::POST, "profiles/legacy-matte/calibration", json!({"record": sheet("s1", "2026-12-28", back(0.0, 0.0, 0.7), Some(("hand-same", true))), "back": back(0.0, 0.0, 0.7)})).await;
    assert_eq!((gear_has(&p), state(&p, "backs")), ((Some(-0.5), Some(0.7)), "gear".into()));
    let p = api.ok(Method::PATCH, "profiles/legacy-matte", json!({"settings": {"cutShiftY": -0.4}})).await;
    assert_eq!((gear_has(&p).0, state(&p, "cut_offset")), (Some(-0.4), "gear".into()));
}

#[tokio::test]
async fn an_app_that_knows_no_gear_still_saves_profiles() {
    let (api, ..) = api("gear-legacy@example.com").await;
    let old = |name: &str, paper: &str, settings: Value| json!({"name": name, "printer": "Inkjet", "paper": paper, "notes": "", "default": false, "settings": settings});
    let first = api.put("profiles/legacy-matte", old("Matte", "Matte", layout(json!({"backOffsetY": 0.4, "cutShiftY": -0.2})))).await;
    assert_eq!((state(&first, "backs"), state(&first, "cut_offset"), &first["cutter"]), ("gear".into(), "gear".into(), &json!("My cutter")));
    // Sent again as it was read, whole: nothing changes.
    let again = api.put("profiles/legacy-matte", old("Matte", "Matte", first["settings"].clone())).await;
    assert_eq!((&again["settings"], &again["numbers"]), (&first["settings"], &first["numbers"]));
    // A copy for another paper brings matte's alignment along: kept, but asked about, never passed off as measured.
    let gloss = api.put("profiles/legacy-gloss", old("Gloss", "Gloss", first["settings"].clone())).await;
    assert_eq!((state(&gloss, "backs"), gloss["settings"]["backOffsetY"].as_f64(), state(&gloss, "cut_offset")), ("ask".into(), Some(0.4), "gear".into()));
    // Saving other numbers into one of two profiles on a cutter doesn't move the other.
    let mut s = gloss["settings"].clone();
    s["cutShiftY"] = json!(-0.5);
    let gloss = api.put("profiles/legacy-gloss", old("Gloss", "Gloss", s)).await;
    assert_eq!((state(&gloss, "cut_offset"), gloss["settings"]["cutShiftY"].as_f64()), ("ask".into(), Some(-0.5)));
    assert_eq!(api.profile("legacy-matte").await["settings"]["cutShiftY"], -0.2);
    // Correcting a paper's name keeps its numbers and sheets.
    api.ok(Method::POST, "profiles/legacy-matte/calibration", json!({"record": sheet("s1", "2026-12-28", back(0.0, 0.0, 0.4), Some(("hand-same", true)))})).await;
    let renamed = api.put("profiles/legacy-matte", old("Matte", "Koala matte", first["settings"].clone())).await;
    assert_eq!((renamed["paper_id"] == first["paper_id"], state(&renamed, "backs"), ids(&renamed["calibration_log"])), (true, "gear".into(), vec!["s1"]));
    // Its details alone, as the Calibrate page sends them: the paper corrected, or left as it is.
    let patch = |id: &str, body: Value| { let path = format!("profiles/{id}"); let api = &api; async move { api.ok(Method::PATCH, &path, body).await } };
    let p = patch("legacy-matte", json!({"name": "Matte", "printer": "Inkjet", "paper": "Koala matte 250", "notes": "Rear", "default": false})).await;
    assert_eq!((p["paper_id"] == first["paper_id"], state(&p, "backs"), &p["settings"], &p["notes"]), (true, "gear".into(), &first["settings"], &json!("Rear")));
    // Another paper named while a second profile still uses the first: its backs stay as they were, and are asked about.
    api.put("profiles/legacy-second", old("Second", "Koala matte 250", first["settings"].clone())).await;
    let p = patch("legacy-second", json!({"paper": "Plain matte"})).await;
    assert_eq!((state(&p, "backs"), p["settings"]["backOffsetY"].as_f64(), p["paper_id"] == first["paper_id"]), ("ask".into(), Some(0.4), false));
    // Naming one there is by id takes that paper's numbers; ids win over words.
    let p = patch("legacy-second", json!({"paper": "Plain matte", "paper_id": first["paper_id"]})).await;
    assert_eq!((state(&p, "backs"), &p["paper"]), ("gear".into(), &json!("Koala matte 250")));
    // Numbers saved before the printer and paper were named go with them once they are.
    let mut free = old("Later", "", json!({"backOffsetX": 0.7}));
    free["printer"] = json!("");
    assert_eq!(state(&api.put("profiles/legacy-later", free).await, "backs"), "free");
    api.ok(Method::POST, "profiles/legacy-later/calibration", json!({"record": sheet("s2", "2026-12-28", back(0.0, 0.7, 0.0), None)})).await;
    let later = api.put("profiles/legacy-later", old("Later", "Plain", json!({"backOffsetX": 0.7}))).await;
    assert_eq!((state(&later, "backs"), later["settings"]["backOffsetX"].as_f64(), ids(&later["calibration_log"])), ("gear".into(), Some(0.7), vec!["s2"]));
}

#[tokio::test]
async fn answering_which_offset_is_right_settles_it_for_every_profile() {
    let (api, pool, owner) = api("gear-question@example.com").await;
    bench(&api).await;
    for (id, paper) in [("profile-matte", "paper-matte"), ("profile-gloss", "paper-gloss")] {
        api.put(&format!("profiles/{id}"), named(id, paper, layout(json!({})))).await;
    }
    // As the migration leaves two that differ.
    sqlx::query("DELETE FROM print_numbers WHERE what = 'cut_offset'").execute(&pool).await.unwrap();
    for (id, x) in [("profile-matte", -0.1), ("profile-gloss", 0.0)] {
        sqlx::query("UPDATE print_profiles SET own = '{\"cut_offset\":\"ask\"}', settings = json_set(settings, '$.cutShiftX', ?, '$.cutShiftY', -0.2) WHERE id = ?").bind(x).bind(id).execute(&pool).await.unwrap();
    }
    let g = api.gear().await;
    assert_eq!(g["questions"][0]["choices"].as_array().unwrap().len(), 2, "{g}");
    // Changing one of them by name while it's open changes that one only.
    let p = api.ok(Method::PATCH, "profiles/profile-gloss", json!({"settings": {"cutShiftX": 0.05}})).await;
    assert_eq!((state(&p, "cut_offset"), p["settings"]["cutShiftX"].as_f64()), ("ask".into(), Some(0.05)));
    assert_eq!(api.profile("profile-matte").await["settings"]["cutShiftX"], -0.1);
    // Keeping its own is an answer too.
    let p = api.ok(Method::PATCH, "profiles/profile-gloss", json!({"own": {"cut_offset": "keep"}})).await;
    assert_eq!(state(&p, "cut_offset"), "own");
    let g = api.put("numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": shift(-0.1, -0.2)})).await;
    assert_eq!(g["questions"], json!([]), "matte's own is the cutter's now, and gloss chose its own");
    assert_eq!((state(&api.profile("profile-matte").await, "cut_offset"), state(&api.profile("profile-gloss").await, "cut_offset")), ("gear".into(), "own".into()));
    api.put("numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": shift(-0.1, -0.2), "everyone": true})).await;
    let p = api.profile("profile-gloss").await;
    assert_eq!((state(&p, "cut_offset"), p["settings"]["cutShiftX"].as_f64()), ("gear".into(), Some(-0.1)));
    let kept = gear::read(&pool, &owner).await.unwrap();
    assert!(kept.profiles.iter().all(|p| p.own == "{}"));
    for wrong in [json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": "cork", "value": shift(0.0, 0.0)}), json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": shift(9.0, 0.0)}), json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES}), json!({"what": "weight"})] {
        assert_eq!(api.send(Method::PUT, "numbers", wrong).await.0, StatusCode::BAD_REQUEST);
    }
}

fn used<'a>(log: &'a Value) -> Vec<&'a str> {
    log.as_array().unwrap().iter().filter(|r| r["skip"] != true).map(|r| r["id"].as_str().unwrap()).collect()
}

#[tokio::test]
async fn cuts_from_before_a_studio_calibration_leave_the_average() {
    let (api, ..) = api("gear-studio@example.com").await;
    bench(&api).await;
    api.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({})))).await;
    let add = |v: Value| api.ok(Method::POST, "profiles/profile-matte/cuts", json!({"record": v}));
    add(cut("yesterday", "2026-12-27", ES, (0.0, -0.5))).await;
    add(cut("morning", "2026-12-28", ES, (0.0, -0.6))).await;
    add(cut("evening", "2026-12-28", ES, (0.0, -0.2))).await;
    let mut timed = cut("timed-early", "2026-12-28", ES, (0.1, -0.6));
    timed["time"] = json!("09:30");
    add(timed).await;
    // The day, the time where a sheet has one, and the owner's word for the rest of that day's.
    let change = json!({"id": "studio-0001", "date": "2026-12-28", "time": "15:17", "after": ["evening"]});
    let g = api.ok(Method::POST, "gear/cutter-1/studio", change.clone()).await;
    assert_eq!(used(&g["cutters"][0]["cut_log"]), ["evening"]);
    assert_eq!(g["cutters"][0]["offsets"][ES], shift(0.0, -0.2), "the offset stays: only the average changes");
    assert_eq!(g["cutters"][0]["needs_test"], json!([]));
    assert_eq!(api.ok(Method::POST, "gear/cutter-1/studio", change).await["cutters"][0]["studio"].as_array().unwrap().len(), 1, "a retry notes it once");
    let p = api.profile("profile-matte").await;
    assert_eq!((used(&p["cut_log"]), &p["cut_log"][1]["beforeStudio"]), (vec!["evening"], &json!(true)));
    assert_eq!(p["cut_log"].as_array().unwrap().len(), 4, "every sheet is kept");
    // Logged since, that day: after it, unless its time says otherwise.
    add(cut("later", "2026-12-28", ES, (0.0, -0.3))).await;
    let mut noon = cut("noon", "2026-12-28", ES, (0.0, -0.7));
    noon["time"] = json!("12:00");
    let p = add(noon).await;
    assert_eq!(used(&p["cut_log"]), ["evening", "later"]);
    // Changed again: nothing counts, and a new test is due on that mat, not on one never used.
    let g = api.ok(Method::POST, "gear/cutter-1/studio", json!({"id": "studio-0002", "date": "2026-12-29"})).await;
    assert_eq!((used(&g["cutters"][0]["cut_log"]), &g["cutters"][0]["needs_test"]), (vec![], &json!([ES])));
    let g = api.ok(Method::DELETE, "gear/cutter-1/studio/studio-0002", Value::Null).await;
    assert_eq!(used(&g["cutters"][0]["cut_log"]), ["evening", "later"]);
    let mut bad = cut("bad-time", "2026-12-28", ES, (0.0, 0.0));
    bad["time"] = json!("25:00");
    assert_eq!(api.send(Method::POST, "profiles/profile-matte/cuts", json!({"record": bad})).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn two_sheets_that_read_the_same_at_other_times_are_two() {
    let (api, ..) = api("gear-studio-times@example.com").await;
    bench(&api).await;
    api.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({})))).await;
    let at = |id: &str, time: Option<&str>| {
        let mut v = cut(id, "2026-12-28", ES, (0.0, -0.4));
        if let Some(t) = time { v["time"] = json!(t); }
        v
    };
    let add = |v: Value| api.ok(Method::POST, "profiles/profile-matte/cuts", json!({"record": v}));
    let flags = |p: &Value| -> Vec<(String, bool, bool)> { p["cut_log"].as_array().unwrap().iter().map(|r| (r["id"].as_str().unwrap().into(), r["beforeStudio"] == true, r["copy"] == true)).collect() };
    let row = |id: &str, before: bool, copy: bool| (id.to_string(), before, copy);
    add(at("morning", Some("09:00"))).await;
    let p = add(at("afternoon", Some("16:00"))).await;
    assert_eq!(used(&p["cut_log"]), ["morning", "afternoon"]);
    api.ok(Method::POST, "gear/cutter-1/studio", json!({"id": "studio-0001", "date": "2026-12-28", "time": "12:00"})).await;
    let p = api.profile("profile-matte").await;
    assert_eq!(flags(&p), [row("morning", true, false), row("afternoon", false, false)]);
    // One with no time is a copy of the first it matches. It joins no two that differ, and doesn't
    // move that sheet over the change though it was logged after it.
    add(at("untimed", None)).await;
    let p = add(at("afternoon-2", Some("16:00"))).await;
    assert_eq!(flags(&p), [row("morning", true, false), row("afternoon", false, false), row("untimed", true, true), row("afternoon-2", false, true)]);
    assert_eq!(used(&p["cut_log"]), ["afternoon"]);
    // Leaving one out leaves the other in, both ways.
    let skip = |id: &str, on: bool| { let path = format!("profiles/profile-matte/cuts/{id}"); let api = &api; async move { api.put(&path, json!({"skip": on})).await } };
    assert_eq!(used(&skip("morning", true).await["cut_log"]), ["afternoon"]);
    assert_eq!(used(&skip("afternoon", true).await["cut_log"]), Vec::<&str>::new());
    skip("morning", false).await;
    api.ok(Method::DELETE, "gear/cutter-1/studio/studio-0001", Value::Null).await;
    assert_eq!(used(&api.profile("profile-matte").await["cut_log"]), ["morning"], "the afternoon's stays left out");
}

#[tokio::test]
async fn each_studio_calibration_of_a_day_is_judged_on_its_own() {
    let at = |id: &str, time: Option<&str>| {
        let mut v = cut(id, "2026-12-28", ES, (0.0, -0.4));
        if let Some(t) = time { v["time"] = json!(t); }
        v
    };
    // A sheet logged twice, with its time and without; then calibrations as (time, what the owner says was after).
    for (n, (first, second, changes, before)) in [
        // The clock puts it before the first; nothing said of the second changes that, either way round.
        (("timed", Some("10:00")), ("plain", None), vec![(Some("12:00"), vec![]), (None, vec!["plain"])], true),
        (("timed", Some("10:00")), ("plain", None), vec![(None, vec!["plain"]), (Some("12:00"), vec![])], true),
        // After the first by the clock. The second has no time, so the log's order puts it before that one.
        (("timed", Some("16:00")), ("plain", None), vec![(Some("12:00"), vec![]), (None, vec![])], true),
        // The owner's word for the second, said of the copy with no time: not undone by the first's clock.
        (("timed", Some("16:00")), ("plain", None), vec![(Some("12:00"), vec![]), (None, vec!["plain"])], false),
        (("plain", None), ("timed", Some("16:00")), vec![(None, vec!["plain"]), (Some("12:00"), vec![])], false),
        // Nor by the same one's clock, whichever record it's said of.
        (("timed", Some("10:00")), ("plain", None), vec![(Some("12:00"), vec!["plain"])], false),
        (("timed", Some("10:00")), ("plain", None), vec![(Some("12:00"), vec!["timed"])], false),
        (("timed", Some("10:00")), ("plain", None), vec![(Some("12:00"), vec!["plain"]), (Some("13:00"), vec![])], true),
    ].into_iter().enumerate() {
        let (api, ..) = api(&format!("gear-studio-many-{n}@example.com")).await;
        bench(&api).await;
        api.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({})))).await;
        for (id, time) in [first, second] {
            api.ok(Method::POST, "profiles/profile-matte/cuts", json!({"record": at(id, time)})).await;
        }
        for (k, (time, after)) in changes.iter().enumerate() {
            let mut v = json!({"id": format!("studio-000{k}"), "date": "2026-12-28", "after": after});
            if let Some(t) = time { v["time"] = json!(t); }
            api.ok(Method::POST, "gear/cutter-1/studio", v).await;
        }
        let p = api.profile("profile-matte").await;
        let said: Vec<bool> = p["cut_log"].as_array().unwrap().iter().map(|r| r["beforeStudio"] == true).collect();
        assert_eq!(said, [before, before], "{n}: {}", p["cut_log"]);
    }
}

#[tokio::test]
async fn a_cut_logged_after_a_studio_calibration_counts_though_the_newest_before_it_was_deleted() {
    let (api, ..) = api("gear-studio-deleted@example.com").await;
    bench(&api).await;
    api.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({})))).await;
    let add = |v: Value| api.ok(Method::POST, "profiles/profile-matte/cuts", json!({"record": v}));
    add(cut("first", "2026-12-28", ES, (0.0, -0.6))).await;
    add(cut("newest", "2026-12-28", ES, (0.0, -0.6))).await;
    api.ok(Method::POST, "gear/cutter-1/studio", json!({"id": "studio-0001", "date": "2026-12-28"})).await;
    api.ok(Method::DELETE, "profiles/profile-matte/cuts/newest", Value::Null).await;
    let p = add(cut("after", "2026-12-28", ES, (0.0, -0.2))).await;
    assert_eq!(used(&p["cut_log"]), ["after"], "as it is logged");
    assert_eq!(used(&api.profile("profile-matte").await["cut_log"]), ["after"], "and as it is kept");
}

#[tokio::test]
async fn a_sheet_logged_on_two_profiles_counts_once() {
    let (_dir, pool) = old_db().await;
    let (a, _) = testutil::user(&pool, "gear-copies@example.com").await;
    let s = layout(json!({"cutShiftY": -0.2}));
    let copy = |id: &str, v: &Value| {
        let mut v = v.clone();
        v["id"] = json!(id);
        v
    };
    let (one, near) = (cut("one", "2026-12-28", ES, (0.0, -0.2)), cut("near", "2026-12-28", ES, (0.0, -0.21)));
    let mut whole = copy("one-copied", &one);
    whole["readings"] = json!({"1-left": 0, "1-top": 0});
    let mut elsewhere = copy("one-elsewhere", &one);
    elsewhere["paper"] = json!("Plain");
    let mut said = one.clone();
    said["paper"] = json!("Gloss");
    let calibration = sheet("cal", "2026-12-28", back(0.25, 0.0, -0.6), Some(("hand-same", true)));
    add_old(&pool, &a, Old { id: "copies-one-1", printer: "Inkjet", paper: "Gloss", settings: s.clone(), backs: vec![calibration.clone()], cuts: vec![said, near] }).await;
    add_old(&pool, &a, Old { id: "copies-two-2", printer: "Inkjet", paper: "Gloss", settings: s, backs: vec![copy("cal-copied", &calibration)], cuts: vec![whole, elsewhere] }).await;
    migrate(&pool).await;
    let p = profiles::list(&pool, &a).await.unwrap()[0].clone();
    // Kept, marked and left out; one a hair different, or on another paper, is its own sheet.
    assert_eq!(ids(&p["cut_log"]), ["one", "near", "one-copied", "one-elsewhere"]);
    assert_eq!(used(&p["cut_log"]), ["one", "near", "one-elsewhere"]);
    assert_eq!((&p["cut_log"][2]["copy"], used(&p["calibration_log"])), (&json!(true), vec!["cal"]));
    for r in p["cut_log"].as_array().unwrap() {
        assert!(r["cutWith"].is_object(), "what it was cut with is always kept: {r}");
    }
    assert!(p["calibration_log"].as_array().unwrap().iter().all(|r| r["printedWith"].is_object()));
    // Leaving the sheet out leaves out its copy too, and putting it back counts it once.
    let p = profiles::change_cut(&pool, &a, "copies-one-1", "one", Some(true)).await.unwrap();
    assert_eq!(used(&p["cut_log"]), ["near", "one-elsewhere"]);
    let p = profiles::change_cut(&pool, &a, "copies-two-2", "one-copied", Some(false)).await.unwrap();
    assert_eq!(used(&p["cut_log"]), ["one", "near", "one-elsewhere"]);
    // Cut after a Studio change: said of the sheet, whichever of its records was named.
    let (_, account) = gear::write(&pool, &a, |g| {
        let cutter = g.of("cutter").next().unwrap().id.clone();
        g.add_studio(&cutter, &json!({"id": "studio-copy", "date": "2026-12-28", "after": ["one-copied"]}))
    })
    .await
    .unwrap();
    assert_eq!(used(&account.to_json()["cutters"][0]["cut_log"]), ["one"]);
}

#[tokio::test]
async fn a_sheets_own_paper_and_turn_decide_what_it_is_for() {
    let (api, ..) = api("gear-paper@example.com").await;
    bench(&api).await;
    api.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({})))).await;
    api.put("profiles/profile-gloss", named("Gloss", "paper-gloss", layout(json!({})))).await;
    // Printed from the matte profile on gloss: gloss's sheet, and gloss's alignment.
    let mut s = sheet("on-gloss", "2026-12-28", back(0.2, 0.0, -0.6), Some(("hand-same", true)));
    s["paper"] = json!("Gloss");
    let matte = api.ok(Method::POST, "profiles/profile-matte/calibration", json!({"record": s, "back": back(0.2, 0.0, -0.6)})).await;
    assert_eq!((ids(&matte["calibration_log"]), matte["settings"]["backOffsetY"].as_f64()), (vec![], Some(0.4)));
    let gloss = api.profile("profile-gloss").await;
    assert_eq!((ids(&gloss["calibration_log"]), gloss["settings"]["backOffsetY"].as_f64(), state(&gloss, "backs")), (vec!["on-gloss"], Some(-0.6), "gear".into()));
    // Sent again, it is there already and sets nothing.
    let mut wrong = s.clone();
    wrong["note"] = json!("retry");
    api.ok(Method::POST, "profiles/profile-matte/calibration", json!({"record": wrong, "back": back(1.0, 1.0, 1.0)})).await;
    assert_eq!(api.profile("profile-gloss").await["settings"]["backOffsetY"], -0.6);
    // Without `fed` it counts for every way but same end first.
    let old = sheet("s", "2026-12-14", back(0.0, 0.0, 1.0), None);
    let counts = |flip: &str| profiles::fed_like(&old, &json!({"flip": flip, "landscape": true}));
    assert_eq!([counts("long"), counts("short"), counts("hand"), counts("hand-same")], [true, true, true, false]);
    assert!(!profiles::fed_like(&s, &json!({"flip": "hand-same", "landscape": false})));
    // Deleting a profile leaves its gear's sheets with the gear.
    api.ok(Method::DELETE, "profiles/profile-gloss", Value::Null).await;
    let g = api.gear().await;
    let setup = g["setups"].as_array().unwrap().iter().find(|s| s["paper_id"] == "paper-gloss").unwrap();
    assert_eq!(ids(&setup["calibration_log"]), ["on-gloss"]);
    let g = api.ok(Method::DELETE, "gear/paper-gloss", Value::Null).await;
    assert!(g["setups"].as_array().unwrap().iter().all(|s| s["paper_id"] != "paper-gloss"));
}

#[tokio::test]
async fn merging_two_papers_keeps_the_ones_numbers_and_every_sheet() {
    let (api, pool, owner) = api("gear-merge@example.com").await;
    bench(&api).await;
    api.put("gear/paper-same", json!({"kind": "paper", "name": "Matte 250"})).await;
    for (id, paper) in [("profile-matte", "paper-matte"), ("profile-same", "paper-same")] {
        api.put(&format!("profiles/{id}"), named(id, paper, layout(json!({})))).await;
        api.ok(Method::POST, &format!("profiles/{id}/calibration"), json!({"record": sheet(&format!("sheet-{paper}"), "2026-12-28", back(0.0, 0.1, 0.1), None)})).await;
    }
    api.put("numbers", json!({"what": "backs", "printer_id": "printer-1", "paper_id": "paper-same", "key": "hand-same/landscape", "value": back(0.0, 0.0, 0.9)})).await;
    api.put("numbers", json!({"what": "colour", "printer_id": "printer-1", "paper_id": "paper-same", "value": {"brightness": 10}})).await;
    for (id, paper) in [("preset-matte", "paper-matte"), ("preset-same", "paper-same")] {
        api.put(&format!("presets/{id}"), json!({"printer_id": "printer-1", "paper_id": paper, "name": id})).await;
    }
    api.ok(Method::POST, "gear/paper-same/merge", json!({"into": "paper-matte"})).await;
    let g = api.ok(Method::POST, "gear/paper-same/merge", json!({"into": "paper-matte"})).await;
    assert_eq!(g["papers"].as_array().unwrap().len(), 2, "a retry merges once: {g}");
    let (matte, same) = (api.profile("profile-matte").await, api.profile("profile-same").await);
    assert_eq!((&same["paper"], &same["paper_id"]), (&json!("Matte"), &json!("paper-matte")));
    assert_eq!((matte["settings"]["backOffsetY"].as_f64(), same["settings"]["backOffsetY"].as_f64()), (Some(0.4), Some(0.9)), "neither moves");
    assert_eq!((state(&same, "backs"), state(&same, "colour"), matte["settings"]["brightness"].as_i64()), ("ask".into(), "gear".into(), Some(10)));
    assert_eq!(ids(&matte["calibration_log"]).len(), 2);
    let papers = |p: &Value| -> Vec<(Value, Value)> { p["calibration_log"].as_array().unwrap().iter().map(|r| (r["paper"].clone(), r["paperWas"].clone())).collect() };
    assert_eq!(papers(&matte)[1], (json!("Matte"), json!("Matte 250")), "one paper now, and the name it was logged under is kept");
    // A sheet labelled with the merged one's name is this paper's, not a new paper's.
    let mut old_label = sheet("sheet-old-label", "2026-12-29", back(0.0, 0.1, 0.2), None);
    old_label["paper"] = json!("Matte 250");
    let p = api.ok(Method::POST, "profiles/profile-matte/calibration", json!({"record": old_label})).await;
    assert_eq!(papers(&p).last().unwrap(), &(json!("Matte"), json!("Matte 250")));
    assert_eq!(api.ok(Method::GET, "gear", Value::Null).await["papers"].as_array().unwrap().len(), 2);
    // Renamed, a sheet that names it goes along.
    api.put("gear/paper-matte", json!({"kind": "paper", "name": "Matte 250g"})).await;
    assert_eq!(papers(&api.profile("profile-matte").await)[1], (json!("Matte 250g"), json!("Matte 250")));
    let setup = g["setups"].as_array().unwrap().iter().find(|s| s["paper_id"] == "paper-matte").unwrap();
    let chosen: Vec<_> = setup["presets"].as_array().unwrap().iter().map(|p| (p["id"].as_str().unwrap(), p["chosen"].as_bool().unwrap())).collect();
    assert_eq!(chosen, [("preset-matte", true), ("preset-same", false)]);
    // What still names the merged one finds the one it became.
    assert_eq!(gear::read(&pool, &owner).await.unwrap().item("paper", "paper-same").unwrap().id, "paper-matte");
    assert_eq!(api.send(Method::POST, "gear/paper-matte/merge", json!({"into": "paper-matte"})).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(api.send(Method::POST, "gear/paper-matte/merge", json!({"into": "printer-1"})).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn keeps_printer_settings_with_one_to_use() {
    let (api, ..) = api("gear-presets@example.com").await;
    bench(&api).await;
    api.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({})))).await;
    let at = |v: Value| {
        let mut v = v;
        (v["printer_id"], v["paper_id"]) = (json!("printer-1"), json!("paper-matte"));
        v
    };
    let first = at(json!({"name": "Matte 250g (Letter)", "computer": "Laptop", "media": "Premium matte", "icc": "matte.icc", "quality": "Best", "feed": "Rear slot", "thick": true, "drying": "10 seconds", "colour_management": "ColorSync, printer's own off", "scale": "100%", "notes": "One sheet\nat a time", "junk": 1}));
    api.put("presets/preset-0001", first.clone()).await;
    api.put("presets/preset-0001", first).await;
    api.put("presets/preset-0002", at(json!({"name": "Draft"}))).await;
    let p = api.profile("profile-matte").await;
    assert_eq!((&p["preset"]["name"], &p["preset"]["thick"], p["preset"].get("junk"), &p["preset"]["notes"]), (&json!("Matte 250g (Letter)"), &json!(true), None, &json!("One sheet\nat a time")));
    // Only what's sent changes; one is the one to use.
    let g = api.put("presets/preset-0002", json!({"chosen": true, "quality": "Fast"})).await;
    let setup = g["setups"].as_array().unwrap().iter().find(|s| s["paper_id"] == "paper-matte").unwrap();
    let all: Vec<_> = setup["presets"].as_array().unwrap().iter().map(|p| (p["name"].as_str().unwrap(), p["chosen"].as_bool().unwrap())).collect();
    assert_eq!(all, [("Matte 250g (Letter)", false), ("Draft", true)]);
    api.ok(Method::DELETE, "presets/preset-0002", Value::Null).await;
    assert_eq!(api.profile("profile-matte").await["preset"], Value::Null, "none is chosen for them");
    assert_eq!(api.send(Method::PUT, "presets/preset-0003", at(json!({}))).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(api.send(Method::PUT, "presets/preset-0003", at(json!({"thick": "yes"}))).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn nobody_reaches_another_accounts_gear() {
    let (a, pool, owner) = api("gear-mine@example.com").await;
    let (_, token) = testutil::user(&pool, "gear-theirs@example.com").await;
    let b = Api { app: a.app.clone(), token };
    bench(&a).await;
    a.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({})))).await;
    a.ok(Method::POST, "profiles/profile-matte/cuts", json!({"record": cut("c1", "2026-12-28", ES, (0.0, 0.0))})).await;
    a.put("presets/preset-0001", json!({"printer_id": "printer-1", "paper_id": "paper-matte", "name": "Mine"})).await;
    a.ok(Method::POST, "gear/cutter-1/studio", json!({"id": "studio-0001", "date": "2026-12-20"})).await;
    let mine = a.gear().await;
    let empty = b.gear().await;
    assert_eq!((&empty["printers"], &empty["papers"], &empty["cutters"], &empty["setups"]), (&json!([]), &json!([]), &json!([]), &json!([])));
    // B has gear of its own, so a refusal is about whose A's is.
    for (id, kind) in [("printer-b", "printer"), ("paper-b-1", "paper"), ("cutter-b", "cutter")] {
        b.put(&format!("gear/{id}"), json!({"kind": kind, "name": "Theirs"})).await;
    }
    let tries = [
        (Method::PUT, "gear/paper-matte", json!({"kind": "paper", "name": "Stolen"})),
        (Method::DELETE, "gear/paper-matte", Value::Null),
        (Method::POST, "gear/paper-matte/merge", json!({"into": "paper-b-1"})),
        (Method::POST, "gear/paper-b-1/merge", json!({"into": "paper-matte"})),
        (Method::POST, "gear/cutter-1/studio", json!({"id": "studio-0009", "date": "2026-12-28"})),
        (Method::POST, "gear/cutter-b/studio", json!({"id": "studio-0001", "date": "2026-12-28"})),
        (Method::DELETE, "gear/cutter-1/studio/studio-0001", Value::Null),
        (Method::PUT, "numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": shift(1.0, 1.0)})),
        (Method::PUT, "presets/preset-0001", json!({"printer_id": "printer-b", "paper_id": "paper-b-1", "name": "Stolen"})),
        (Method::PUT, "presets/preset-0002", json!({"printer_id": "printer-1", "paper_id": "paper-matte", "name": "Theirs"})),
        (Method::DELETE, "presets/preset-0001", Value::Null),
        (Method::PATCH, "profiles/profile-matte", json!({"own": {"backs": "keep"}})),
        (Method::PUT, "profiles/profile-matte", json!({"name": "Stolen", "settings": {}})),
        (Method::PUT, "profiles/profile-b-01", named("Theirs", "paper-matte", json!({}))),
    ];
    for (method, path, body) in tries {
        let (s, said) = b.send(method.clone(), path, body).await;
        assert!([StatusCode::NOT_FOUND, StatusCode::BAD_REQUEST].contains(&s), "{method} {path}: {s} {said}");
        assert!(!said.to_string().contains("Matte"), "{said}");
    }
    assert_eq!(a.gear().await, mine, "nothing of A's changed");
    for (method, path) in [(Method::GET, "gear"), (Method::PUT, "gear/paper-matte"), (Method::PUT, "numbers"), (Method::PUT, "presets/preset-0001")] {
        let (s, _) = testutil::send(&a.app, method, &format!("/api/print/{path}"), None, Some(json!({}))).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{path}");
    }

    // The account goes, and all of it with it.
    let mut tx = pool.begin().await.unwrap();
    crate::admin::delete::delete_rows(&mut tx, &owner).await.unwrap();
    tx.commit().await.unwrap();
    for table in ["print_gear", "print_numbers", "print_readings", "print_studio_changes", "print_presets", "print_profiles"] {
        let (n,): (i64,) = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT COUNT(*) FROM {table} WHERE owner_id = ?"))).bind(&owner).fetch_one(&pool).await.unwrap();
        assert_eq!(n, 0, "{table}");
    }
    assert_eq!(b.gear().await["papers"].as_array().unwrap().len(), 1);
}

const PID: &str = "project-0001";

fn project(settings: Value, version: i64) -> Value {
    json!({"name": "Blue", "version": version, "doc": {"cards": [{"id": "l1", "name": "Island", "count": 1, "front": null}], "back": null, "settings": settings}})
}

const LIVE: [&str; 4] = ["liveBacks", "liveColour", "liveCutOffset", "liveCutSettings"];

#[tokio::test]
async fn a_project_follows_its_gear_only_once_it_says_so() {
    let (api, pool, owner) = api("gear-project@example.com").await;
    bench(&api).await;
    api.put("profiles/profile-matte", { let mut p = named("Matte", "paper-matte", layout(json!({}))); p["default"] = json!(true); p }).await;
    let read = || api.ok(Method::GET, "projects/project-0001", Value::Null);
    // One made before: a copy of its numbers, whatever the cutter does since.
    api.put("projects/project-0001", project(layout(json!({"profileId": "profile-matte", "cutShiftY": -0.6, "backOffsetY": 0.4})), 0)).await;
    api.put("numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": shift(-0.1, -0.25)})).await;
    let p = read().await;
    assert_eq!((&p["doc"]["settings"]["cutShiftY"], p["doc"]["settings"].get("cutShiftX")), (&json!(-0.6), None));
    // Asked to: as they are now, and again after the next change, on the mat and turn it has itself.
    assert!(use_current_numbers(&pool, &owner, PID).await.unwrap());
    assert!(!use_current_numbers(&pool, &owner, PID).await.unwrap(), "a retry changes nothing");
    let p = read().await;
    assert_eq!((&p["doc"]["settings"]["cutShiftX"], &p["doc"]["settings"]["cutShiftY"], &p["version"]), (&json!(-0.1), &json!(-0.25), &json!(2)));
    api.put("numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": shift(0.3, 0.0)})).await;
    assert_eq!(read().await["doc"]["settings"]["cutShiftX"], 0.3);
    let mut s = read().await["doc"]["settings"].clone();
    (s["cutMat"], s["flip"]) = (json!("sticky"), json!("hand"));
    api.put("projects/project-0001", project(s, 2)).await;
    let s = read().await["doc"]["settings"].clone();
    assert_eq!((s["cutShiftX"].as_f64(), s["backOffsetY"].as_f64()), (Some(0.0), Some(0.0)), "never the other mat's or the other turn's: {s}");
    // One group of its own stays its own.
    let mut s = s;
    (s["liveBacks"], s["backOffsetY"], s["cutMat"]) = (json!(false), json!(0.9), json!(ES));
    api.put("projects/project-0001", project(s, 3)).await;
    let s = read().await["doc"]["settings"].clone();
    assert_eq!((s["backOffsetY"].as_f64(), s["cutShiftX"].as_f64()), (Some(0.9), Some(0.3)));
    // A profile keeping its own number gives that one.
    api.ok(Method::PATCH, "profiles/profile-matte", json!({"own": {"cut_offset": "keep"}})).await;
    api.ok(Method::PATCH, "profiles/profile-matte", json!({"settings": {"cutShiftX": 1.0}})).await;
    assert_eq!(read().await["doc"]["settings"]["cutShiftX"], 1.0);
    // New ones follow; a profile never holds the marks that say so; one whose profile goes keeps what it has.
    let d = api.ok(Method::GET, "defaults", Value::Null).await;
    assert!(LIVE.iter().all(|k| d["settings"][k] == true), "{d}");
    api.put("defaults", json!({"settings": d["settings"]})).await;
    let p = api.profile("profile-matte").await;
    assert!(LIVE.iter().all(|k| p["settings"].get(k).is_none()), "{p}");
    api.ok(Method::DELETE, "profiles/profile-matte", Value::Null).await;
    assert_eq!(read().await["doc"]["settings"]["backOffsetY"], 0.9);
    assert!(use_current_numbers(&pool, &owner, PID).await.is_err());
}

#[tokio::test]
async fn a_shared_project_says_nothing_of_the_gear() {
    let (api, ..) = api("gear-shared@example.com").await;
    bench(&api).await;
    api.put("gear/printer-1", json!({"notes": "SECRET"})).await;
    api.put("presets/preset-0001", json!({"printer_id": "printer-1", "paper_id": "paper-matte", "name": "SECRET", "computer": "SECRET"})).await;
    api.put("profiles/profile-matte", { let mut p = named("SECRET", "paper-matte", layout(json!({}))); p["default"] = json!(true); p["notes"] = json!("SECRET"); p }).await;
    let d = api.ok(Method::GET, "defaults", Value::Null).await;
    api.put("projects/project-0001", project(d["settings"].clone(), 0)).await;
    let made = api.ok(Method::POST, "projects/project-0001/share", json!({"visibility": "public"})).await;
    let (s, seen) = testutil::send(&api.app, Method::GET, &format!("/api/public/print/{}", made["share_token"].as_str().unwrap()), None, None).await;
    assert_eq!(s, StatusCode::OK, "{seen}");
    let text = seen.to_string();
    for word in ["SECRET", "paper-matte", "printer-1", "cutter-1", "profile-matte", "live"] {
        assert!(!text.contains(word), "{word}: {text}");
    }
    for k in gear::GROUPS.iter().flat_map(|g| g.keys()) {
        assert!(seen["doc"]["settings"].get(k).is_none(), "{k}");
    }
    assert_eq!(seen["doc"]["settings"]["cutMat"], ES, "the layout is what's shared");
}

#[tokio::test]
async fn says_when_a_cut_file_has_an_old_offset() {
    let (api, pool, _) = api("gear-cutfile@example.com").await;
    let (_, other) = testutil::user(&pool, "gear-cutfile-b@example.com").await;
    bench(&api).await;
    api.put("profiles/profile-matte", named("Matte", "paper-matte", layout(json!({})))).await;
    api.put("projects/project-0001", project(layout(json!({"profileId": "profile-matte"})), 0)).await;
    let file = |mat: &str, x: f64, y: f64| json!({"project_id": PID, "profile_id": "profile-matte", "mat": mat, "offset": shift(x, y), "format": "studio3"});
    let old = || async { api.ok(Method::GET, "log", Value::Null).await["old_cut_files"].clone() };
    api.put("cut-files/cutfile-01", file(ES, 0.0, -0.2)).await;
    // Never measured on that mat: nothing to say it is wrong.
    api.put("cut-files/cutfile-02", file("sticky", 0.0, 0.0)).await;
    assert_eq!(old().await, json!([]));
    api.put("numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": shift(-0.1, -0.2)})).await;
    let said = old().await;
    assert_eq!(said.as_array().unwrap().len(), 1, "{said}");
    assert_eq!(said[0]["own_offset"], true, "the project has a copy of its own, so the same old file would be made again");
    api.put("projects/project-0001", project(layout(json!({"profileId": "profile-matte", "liveCutOffset": true})), 1)).await;
    assert_eq!(old().await[0]["own_offset"], false, "it follows the cutter now");
    assert_eq!((&said[0]["id"], &said[0]["offset"], &said[0]["now"], &said[0]["cutter"], &said[0]["project_name"]), (&json!("cutfile-01"), &shift(0.0, -0.2), &shift(-0.1, -0.2), &json!("Cameo"), &json!("Blue")));
    // Sent again, the first stays; downloaded again, the notice goes.
    api.put("cut-files/cutfile-01", file(ES, -0.1, -0.2)).await;
    assert_eq!(old().await.as_array().unwrap().len(), 1);
    api.put("cut-files/cutfile-03", file(ES, -0.1, -0.2)).await;
    assert_eq!(old().await, json!([]));
    api.put("numbers", json!({"what": "cut_offset", "cutter_id": "cutter-1", "key": ES, "value": shift(0.5, 0.0)})).await;
    // Another account can't note one for this project, or take a notice away; its owner can.
    let b = Api { app: api.app.clone(), token: other };
    assert_eq!(b.send(Method::PUT, "cut-files/cutfile-09", file(ES, 0.0, 0.0)).await.0, StatusCode::NOT_FOUND);
    assert_eq!(b.send(Method::DELETE, "cut-files/cutfile-03", Value::Null).await.0, StatusCode::NOT_FOUND);
    assert_eq!(b.ok(Method::GET, "log", Value::Null).await["old_cut_files"], json!([]));
    assert_eq!(old().await.as_array().unwrap().len(), 1);
    api.ok(Method::DELETE, "cut-files/cutfile-03", Value::Null).await;
    assert_eq!(old().await, json!([]), "and the older file isn't brought up instead");
    for wrong in [json!({"mat": "cork"}), json!({"format": "exe"}), json!({"offset": {"cutShiftX": 9}})] {
        let mut f = file(ES, 0.0, 0.0);
        f.as_object_mut().unwrap().extend(wrong.as_object().unwrap().clone());
        assert_eq!(api.send(Method::PUT, "cut-files/cutfile-10", f).await.0, StatusCode::BAD_REQUEST);
    }
}

#[tokio::test]
async fn a_first_profile_keeps_the_numbers_its_project_was_measured_with() {
    let (api, ..) = api("gear-first@example.com").await;
    for (id, kind, name) in [("printer-1", "printer", "Inkjet"), ("paper-matte", "paper", "Matte"), ("paper-gloss", "paper", "Gloss"), ("cutter-1", "cutter", "Cameo")] {
        api.put(&format!("gear/{id}"), json!({"kind": kind, "name": name})).await;
    }
    let mut p = named("Matte", "paper-matte", layout(json!({"backOffsetY": 0.4, "cutShiftY": -0.2})));
    p["keep_numbers"] = json!(true);
    let p = api.put("profiles/profile-matte", p).await;
    assert_eq!((state(&p, "backs"), p["settings"]["backOffsetY"].as_f64(), p["settings"]["cutShiftY"].as_f64()), ("gear".into(), Some(0.4), Some(-0.2)));
    assert_eq!(p["gear_numbers"]["cut_offset"][ES]["cutShiftY"], -0.2);
    assert_eq!(p["gear_numbers"]["backs"]["hand-same/landscape"]["backOffsetY"], 0.4);
}

#[test]
fn a_group_is_every_setting_that_moves_with_it() {
    let mut all: Vec<&str> = gear::GROUPS.iter().flat_map(|g| g.keys().iter().copied()).collect();
    assert!(all.iter().all(|k| SETTINGS.contains(k)));
    all.sort_unstable();
    all.dedup();
    assert_eq!(all.len(), 14);
    assert_eq!(Group::from_name("cut_offset"), Some(Group::CutOffset));
    let _ = Account::default();
}
