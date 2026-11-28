//! Online, version-checked corrections to recorded history. Gameplay events stay immutable.
use super::*;
use crate::auth::User;
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::collections::BTreeSet;

#[derive(Deserialize)]
pub(super) struct PreviewQuery {
    ids: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    op_id: String,
    games: Vec<Edit>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    id: String,
    expected: String,
    /// Empty string explicitly removes the group. Missing fields are refused.
    playgroup_id: String,
    #[serde(default)]
    players: Vec<Player>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Player {
    seat: i64,
    member_id: Option<String>,
    guest_name: Option<String>,
    expected_user_id: Option<String>,
    expected_guest_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expected_display_name: Option<String>,
}

pub(super) async fn allowed(pool: &SqlitePool, user: &str, game: &str) -> AppResult<bool> {
    Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM games WHERE id=? AND created_by=? AND mode='in_person' AND status='finished')")
        .bind(game).bind(user).fetch_one(pool).await?)
}

// One statement captures identities, ownership, membership names and correction counters together.
// A normal legacy save before the first correction also changes this fingerprint.
pub(crate) async fn snapshot(
    conn: &mut SqliteConnection,
    owner: &str,
    id: &str,
) -> AppResult<Value> {
    let raw: Option<String> = sqlx::query_scalar("SELECT json_object('id',g.id,'playgroup_id',g.playgroup_id,
        'revision',(SELECT COALESCE(SUM(revision),0) FROM history_correction_targets WHERE game_id=g.id),
        'players',json((SELECT json_group_array(json_object('seat',s.seat,'member_id',s.member_id,
            'user_id',COALESCE(s.user_id,m.user_id),'guest_name',s.guest_name,'ai_kind',s.ai_kind,
            'deck_version_id',s.deck_version_id,'display_name',COALESCE(u.display_name,s.guest_name,m.guest_name,s.ai_kind)))
            FROM (SELECT * FROM game_seats WHERE game_id=g.id ORDER BY seat) s
            LEFT JOIN playgroup_members m ON m.id=s.member_id LEFT JOIN users u ON u.id=COALESCE(s.user_id,m.user_id))))
        FROM games g WHERE g.id=? AND g.created_by=? AND g.mode='in_person' AND g.status='finished'")
        .bind(id).bind(owner).fetch_optional(&mut *conn).await?;
    serde_json::from_str(&raw.ok_or(AppError::NotFound("editable recorded game"))?)
        .map_err(|e| anyhow::Error::from(e).into())
}
pub(crate) fn token(value: &Value) -> String {
    crate::util::sha256_hex(&value.to_string())
}
pub(crate) fn distinct_ids(ids: &[String]) -> AppResult<()> {
    if ids.is_empty()
        || ids.len() > 50
        || ids.iter().any(|s| s.is_empty() || s.len() > 100)
        || ids.iter().collect::<BTreeSet<_>>().len() != ids.len()
    {
        return Err(AppError::bad("Choose 1 to 50 distinct games"));
    }
    Ok(())
}

pub(super) async fn preview(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Query(q): Query<PreviewQuery>,
) -> AppResult<Json<Value>> {
    let ids: Vec<String> = q.ids.split(',').map(str::to_string).collect();
    distinct_ids(&ids)?;
    let mut tx = st.pool.begin().await?;
    let mut games = Vec::new();
    for id in ids {
        let mut value = snapshot(&mut tx, &user.id, &id).await?;
        value["expected"] = json!(token(&value));
        games.push(value);
    }
    tx.commit().await?;
    Ok(Json(json!({"games":games})))
}

pub(super) async fn save(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Json(req): Json<Request>,
) -> AppResult<Json<Value>> {
    apply(st, user, req, "web").await.map(Json)
}

/// Shared atomic correction service for the online page and staged MCP approvals.
pub(crate) async fn apply(st: AppState, user: User, req: Request, actor: &str) -> AppResult<Value> {
    distinct_ids(&req.games.iter().map(|g| g.id.clone()).collect::<Vec<_>>())?;
    if req.op_id.is_empty() || req.op_id.len() > 100 {
        return Err(AppError::bad("A correction needs an operation id"));
    }
    let encoded = serde_json::to_string(&req).map_err(anyhow::Error::from)?;
    let audit_id = format!("history-edit-{}", req.op_id);
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let prior: Option<(String, String)> =
        sqlx::query_as("SELECT owner_id,request FROM history_corrections WHERE id=?")
            .bind(&audit_id)
            .fetch_optional(&mut *tx)
            .await?;
    if let Some((owner, request)) = prior {
        if owner != user.id || request != encoded {
            return Err(AppError::Conflict(
                "This operation id was already used".into(),
            ));
        }
        return Ok(json!({"saved":req.games.len()}));
    }
    st.limits.game_saves.check_user(&user)?;
    let mut changes = Vec::new();
    let mut subjects = BTreeSet::from([user.id.clone()]);
    for edit in &req.games {
        let before = snapshot(&mut tx, &user.id, &edit.id).await?;
        if token(&before) != edit.expected {
            return Err(AppError::Conflict(
                "A game changed. Reload it before saving.".into(),
            ));
        }
        let group = if edit.playgroup_id.is_empty() {
            None
        } else {
            Some(edit.playgroup_id.as_str())
        };
        if let Some(group) = group {
            if !is_member(&mut *tx, group, &user.id).await? {
                return Err(AppError::NotFound("playgroup"));
            }
        }
        let players = before["players"]
            .as_array()
            .ok_or_else(|| AppError::bad("Missing game seats"))?;
        let mut edited = BTreeSet::new();
        for p in &edit.players {
            if !edited.insert(p.seat)
                || !players
                    .iter()
                    .any(|s| s["seat"] == p.seat && s["ai_kind"].is_null())
            {
                return Err(AppError::bad("Choose each human seat once"));
            }
        }
        let mut identities = BTreeSet::new();
        for old in players {
            let seat = old["seat"].as_i64().unwrap();
            if !old["ai_kind"].is_null() {
                continue;
            }
            if let Some(u) = old["user_id"].as_str() {
                subjects.insert(u.to_string());
            }
            let chosen = edit.players.iter().find(|p| p.seat == seat);
            let mut account = old["user_id"].as_str().map(str::to_string);
            let mut name = old["guest_name"]
                .as_str()
                .or(old["display_name"].as_str())
                .map(str::to_string);
            let mut member = None;
            if let Some(chosen) = chosen {
                if let Some(id) = &chosen.member_id {
                    let group = group.ok_or_else(|| {
                        AppError::bad("Choose a playgroup before choosing its members")
                    })?;
                    let found: Option<(Option<String>,Option<String>,String)>=sqlx::query_as("SELECT m.user_id,m.guest_name,COALESCE(u.display_name,m.guest_name) FROM playgroup_members m LEFT JOIN users u ON u.id=m.user_id WHERE m.id=? AND m.playgroup_id=? AND (m.user_id IS NULL OR u.disabled_at IS NULL)")
                        .bind(id).bind(group).fetch_optional(&mut *tx).await?;
                    let (u, n, display) = found.ok_or_else(|| {
                        AppError::bad("Choose a current member of the selected playgroup")
                    })?;
                    if u != chosen.expected_user_id
                        || n != chosen.expected_guest_name
                        || chosen
                            .expected_display_name
                            .as_ref()
                            .is_some_and(|name| name != &display)
                    {
                        return Err(AppError::Conflict(
                            "A selected group member changed. Reload before saving.".into(),
                        ));
                    }
                    account = u;
                    name = n;
                    member = Some(id.clone());
                } else {
                    let n = chosen.guest_name.as_deref().unwrap_or("").trim();
                    if n.is_empty() || n.chars().count() > 60 {
                        return Err(AppError::bad("Enter a player name of 1 to 60 characters"));
                    }
                    account = None;
                    name = Some(n.into());
                }
            } else if let Some(group) = group {
                // Match accounts by identity only. A typed name is never silently linked to an account.
                if let Some(u) = &account {
                    member = sqlx::query_scalar(
                        "SELECT id FROM playgroup_members WHERE playgroup_id=? AND user_id=?",
                    )
                    .bind(group)
                    .bind(u)
                    .fetch_optional(&mut *tx)
                    .await?;
                } else if before["playgroup_id"].as_str() == Some(group) {
                    member = old["member_id"].as_str().map(str::to_string);
                }
            }
            if let Some(u) = &account {
                subjects.insert(u.clone());
            }
            let identity = account
                .as_ref()
                .map(|u| format!("user:{u}"))
                .or_else(|| member.as_ref().map(|m| format!("member:{m}")));
            if let Some(identity) = identity {
                if !identities.insert(identity) {
                    return Err(AppError::bad("The same player cannot occupy two seats"));
                }
            }
            let version = old["deck_version_id"].as_str();
            let version = if account.as_deref() == old["user_id"].as_str() {
                version
            } else {
                match version {
                    Some(v)=>sqlx::query_scalar::<_,String>("SELECT v.id FROM deck_versions v JOIN decks d ON d.id=v.deck_id WHERE v.id=? AND d.owner_id=?")
                        .bind(v).bind(account.as_deref().unwrap_or(&user.id)).fetch_optional(&mut *tx).await?.as_deref().map(|_|v),
                    None=>None,
                }
            };
            sqlx::query("UPDATE game_seats SET member_id=?,user_id=?,guest_name=?,deck_version_id=? WHERE game_id=? AND seat=?")
                .bind(member).bind(&account).bind(if account.is_some(){None}else{name}).bind(version).bind(&edit.id).bind(seat).execute(&mut *tx).await?;
            sqlx::query("INSERT INTO history_correction_targets(game_id,kind,seat,revision) VALUES(?,'player',?,1) ON CONFLICT(game_id,kind,seat) DO UPDATE SET revision=revision+1")
                .bind(&edit.id).bind(seat).execute(&mut *tx).await?;
        }
        sqlx::query("INSERT INTO history_correction_targets(game_id,kind,seat,revision) VALUES(?,'player',-1,1) ON CONFLICT(game_id,kind,seat) DO UPDATE SET revision=revision+1")
            .bind(&edit.id).execute(&mut *tx).await?;
        sqlx::query("UPDATE games SET playgroup_id=? WHERE id=?")
            .bind(group)
            .bind(&edit.id)
            .execute(&mut *tx)
            .await?;
        let after = snapshot(&mut tx, &user.id, &edit.id).await?;
        changes
            .push(json!({"kind":"history_edit","game_id":edit.id,"before":before,"after":after}));
    }
    sqlx::query("INSERT INTO history_corrections(id,owner_id,actor,reason,request,changes,subjects,created_at) VALUES(?,?,?,'Recorded game group/player edit',?,?,?,?)")
        .bind(audit_id).bind(&user.id).bind(actor).bind(encoded).bind(json!(changes).to_string()).bind(json!(subjects).to_string()).bind(now()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"saved":req.games.len()}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::send;
    use axum::http::{Method, StatusCode};

    async fn fixture() -> (AppState, String, String, String) {
        let st = crate::testutil::state().await;
        let (owner, token) = crate::testutil::user(&st.pool, "recorder@example.com").await;
        let (friend, other) = crate::testutil::user(&st.pool, "friend@example.com").await;
        sqlx::query("INSERT INTO playgroups(id,name,owner_id,join_code,created_at) VALUES('group','Friends',?,'CODE','now')").bind(&owner).execute(&st.pool).await.unwrap();
        sqlx::query("INSERT INTO playgroup_members(id,playgroup_id,user_id,created_at) VALUES('member','group',?,'now')").bind(&friend).execute(&st.pool).await.unwrap();
        for id in ["one", "two"] {
            sqlx::query("INSERT INTO games(id,mode,created_by,status,started_at,winner_seat,turns,note) VALUES(?,'in_person',?,'finished','day',1,9,'keep')").bind(id).bind(&owner).execute(&st.pool).await.unwrap();
            sqlx::query("INSERT INTO game_seats(game_id,seat,user_id,guest_name,final_life) VALUES(?,0,?,NULL,12),(?,1,NULL,'Guest',31)").bind(id).bind(&owner).bind(id).execute(&st.pool).await.unwrap();
            sqlx::query("INSERT INTO game_events(game_id,seq,kind,payload,created_at) VALUES(?,1,'finish','{}','day')").bind(id).execute(&st.pool).await.unwrap();
        }
        (st, token, other, friend)
    }
    async fn edits(st: &AppState, token: &str, ids: &str) -> Vec<Value> {
        let app = crate::routes::app(st.clone());
        let (status, p) = send(
            &app,
            Method::GET,
            &format!("/api/games/history/manage?ids={ids}"),
            Some(token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{p}");
        let friend: String =
            sqlx::query_scalar("SELECT user_id FROM playgroup_members WHERE id='member'")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        p["games"].as_array().unwrap().iter().map(|g|json!({"id":g["id"],"expected":g["expected"],"playgroup_id":"group","players":[{"seat":1,"member_id":"member","expected_user_id":friend}]})).collect()
    }
    async fn post(st: &AppState, token: &str, op: &str, games: Vec<Value>) -> (StatusCode, Value) {
        send(
            &crate::routes::app(st.clone()),
            Method::POST,
            "/api/games/history/manage",
            Some(token),
            Some(json!({"op_id":op,"games":games})),
        )
        .await
    }
    #[tokio::test]
    async fn assignment_and_player_edits_preserve_history_and_support_safe_repeat_edits() {
        let (st, token, _, friend) = fixture().await;
        let games = edits(&st, &token, "one,two").await;
        let (status, result) = post(&st, &token, "first", games.clone()).await;
        assert_eq!(status, StatusCode::OK, "{result}");
        assert_eq!(
            post(&st, &token, "first", games.clone()).await.0,
            StatusCode::OK
        );
        assert_eq!(
            post(&st, &token, "stale", games).await.0,
            StatusCode::CONFLICT
        );
        let rows: Vec<(String, i64, i64, String)> =
            sqlx::query_as("SELECT playgroup_id,winner_seat,turns,note FROM games ORDER BY id")
                .fetch_all(&st.pool)
                .await
                .unwrap();
        assert_eq!(rows, vec![("group".into(), 1, 9, "keep".into()); 2]);
        let ids: Vec<String> = sqlx::query_scalar("SELECT user_id FROM game_seats WHERE seat=1")
            .fetch_all(&st.pool)
            .await
            .unwrap();
        assert_eq!(ids, vec![friend; 2]);
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM game_events")
                .fetch_one(&st.pool)
                .await
                .unwrap(),
            2
        );
        assert!(
            super::super::check_history_write(&mut *st.pool.acquire().await.unwrap(), "one")
                .await
                .is_err()
        );
        // A fresh online correction is allowed even though original phone writes are fenced.
        let mut again = edits(&st, &token, "one").await;
        again[0]["playgroup_id"] = json!("");
        again[0]["players"] = json!([]);
        assert_eq!(post(&st, &token, "remove", again).await.0, StatusCode::OK);
        let seat: (Option<String>, String) = sqlx::query_as(
            "SELECT member_id,user_id FROM game_seats WHERE game_id='one' AND seat=1",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert!(seat.0.is_none());
    }
    #[tokio::test]
    async fn foreign_access_stale_snapshots_and_invalid_batch_members_do_not_write() {
        let (st, token, other, _) = fixture().await;
        let app = crate::routes::app(st.clone());
        assert_eq!(
            send(
                &app,
                Method::GET,
                "/api/games/history/manage?ids=one",
                Some(&other),
                None
            )
            .await
            .0,
            StatusCode::NOT_FOUND
        );
        let games = edits(&st, &token, "one,two").await;
        assert_eq!(
            post(&st, &other, "foreign", games.clone()).await.0,
            StatusCode::NOT_FOUND
        );
        let mut invalid = games.clone();
        invalid[1]["players"][0]["member_id"] = json!("foreign");
        assert_eq!(
            post(&st, &token, "invalid", invalid).await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM games WHERE playgroup_id IS NOT NULL"
            )
            .fetch_one(&st.pool)
            .await
            .unwrap(),
            0
        );
        // A legacy phone can still write before the first correction: its changed identity also invalidates the snapshot.
        sqlx::query("UPDATE game_seats SET guest_name='Changed' WHERE game_id='two' AND seat=1")
            .execute(&st.pool)
            .await
            .unwrap();
        assert_eq!(
            post(&st, &token, "stale", games).await.0,
            StatusCode::CONFLICT
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM history_corrections")
                .fetch_one(&st.pool)
                .await
                .unwrap(),
            0
        );
    }
    #[tokio::test]
    async fn a_failed_final_write_rolls_back_the_entire_batch() {
        let (st, token, _, _) = fixture().await;
        let games = edits(&st, &token, "one,two").await;
        sqlx::query("CREATE TRIGGER fail_last BEFORE UPDATE ON games WHEN NEW.id='two' BEGIN SELECT RAISE(ABORT,'injected'); END").execute(&st.pool).await.unwrap();
        assert!(
            post(&st, &token, "rollback", games.clone())
                .await
                .0
                .is_server_error()
        );
        for table in ["history_corrections", "history_correction_targets"] {
            assert_eq!(
                sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(format!(
                    "SELECT COUNT(*) FROM {table}"
                )))
                .fetch_one(&st.pool)
                .await
                .unwrap(),
                0
            );
        }
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM games WHERE playgroup_id IS NOT NULL"
            )
            .fetch_one(&st.pool)
            .await
            .unwrap(),
            0
        );
        sqlx::query("DROP TRIGGER fail_last")
            .execute(&st.pool)
            .await
            .unwrap();
        assert_eq!(post(&st, &token, "rollback", games).await.0, StatusCode::OK);
    }
    #[tokio::test]
    async fn member_identity_changes_invalidate_review_and_private_deck_links_are_not_transferred()
    {
        let (st, token, _, friend) = fixture().await;
        let games = edits(&st, &token, "one").await;
        sqlx::query("UPDATE playgroup_members SET user_id=NULL,guest_name='Former member' WHERE id='member'").execute(&st.pool).await.unwrap();
        assert_eq!(
            post(&st, &token, "changed-member", games).await.0,
            StatusCode::CONFLICT
        );
        sqlx::query("UPDATE playgroup_members SET user_id=?,guest_name=NULL WHERE id='member'")
            .bind(&friend)
            .execute(&st.pool)
            .await
            .unwrap();
        let owner: String = sqlx::query_scalar("SELECT created_by FROM games WHERE id='one'")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO decks(id,owner_id,name,created_at,updated_at) VALUES('lent',?,'Private lent deck','now','now')").bind(&owner).execute(&st.pool).await.unwrap();
        sqlx::query("INSERT INTO deck_versions(id,deck_id,cards,created_at) VALUES('version','lent','[]','now')").execute(&st.pool).await.unwrap();
        sqlx::query(
            "UPDATE game_seats SET deck_version_id='version' WHERE game_id='one' AND seat=1",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let games = edits(&st, &token, "one").await;
        assert_eq!(post(&st, &token, "link", games).await.0, StatusCode::OK);
        let version: Option<String> = sqlx::query_scalar(
            "SELECT deck_version_id FROM game_seats WHERE game_id='one' AND seat=1",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert!(version.is_none());
        let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        crate::admin::delete::delete_rows(&mut tx, &friend)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM history_corrections")
                .fetch_one(&st.pool)
                .await
                .unwrap(),
            0
        );
        assert!(
            super::super::check_history_write(&mut *st.pool.acquire().await.unwrap(), "one")
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn group_history_pages_past_two_hundred_including_other_recorders_without_edit_permission()
     {
        let (st, token, _, friend) = fixture().await;
        sqlx::query("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<201) INSERT INTO games(id,mode,created_by,status,started_at,playgroup_id) SELECT 'many-'||i,'in_person',?,'finished','day','group' FROM n").bind(friend).execute(&st.pool).await.unwrap();
        let (status, page) = send(
            &crate::routes::app(st.clone()),
            Method::GET,
            "/api/games/history?playgroup=group&offset=200",
            Some(&token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{page}");
        assert_eq!(page["games"].as_array().unwrap().len(), 1);
        assert_eq!(page["has_more"], false);
        assert_eq!(page["games"][0]["can_manage_history"], false);
        let (_, personal) = send(
            &crate::routes::app(st.clone()),
            Method::GET,
            "/api/games/history?filter=ungrouped",
            Some(&token),
            None,
        )
        .await;
        assert_eq!(personal["games"].as_array().unwrap().len(), 2);
        assert!(
            personal["games"]
                .as_array()
                .unwrap()
                .iter()
                .all(|g| g["can_manage_history"] == true)
        );
    }
}
