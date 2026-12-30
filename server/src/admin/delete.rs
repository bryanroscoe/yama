//! Deleting an account and everything it owns (admin area, People). The public privacy policy
//! (`web/public/privacy/index.html`) promises this on request.
//!
//! **What goes.** Every row the account owns: sessions and the Yama builds its devices reported, script keys, OAuth connections (grants,
//! their tokens and codes), its invite, decks and their
//! versions and checks, the collection and containers, synced ops, plans (every `plan_*` table),
//! lab runs, experiments and usage, scan photos (and their crops' files), scanner diagnostics (files and timings), advisor keys, settings, conversations, usage and its shared-key grant, online-play settings, calendar
//! watches, its Archidekt sign-in and links, bug reports, swap and sort checklists, print projects, records of table games it deleted, "View as" sessions of it or by it (the audit rows go too), and the account itself. Its watched games stop, any live online game it is in
//! ends, and its shared-table sockets close (tables it hosts end for their guests).
//!
//! **What stays, anonymised, because other people's records depend on it:**
//! - A playgroup it owns passes to the longest-standing other account member. A playgroup with no
//!   other account member is deleted (its guest members with it); games in it stay if they are
//!   kept for another reason, without the group.
//! - Its membership in other people's playgroups becomes a guest member named "Former member", so
//!   the group's game history and stats still add up.
//! - A game it logged stays when another account sat in it or it belongs to a playgroup that
//!   lives on; the game passes to that other account (else the group's owner). Other games it
//!   logged are deleted; one handed to another account's device at a table passes to that account
//!   first. A game handed to its own device at a table goes back to whoever started it.
//! - In every game that stays, its seat loses the account and its name ("Former player", or
//!   "Former member" for a member seat), the history's "player" events on its seats lose their tie
//!   to it and every name it went by there, and seats lose links to its deck versions (the
//!   commander name stays).
//! - Online games it hosted or sat in lose their lobby, replay and log (`online_games`); a game
//!   kept for others that was still going is marked abandoned.
//! - Invites it sent stay, without its name on them; so do shared-key grants it made as an admin,
//!   and the reports it resolved and decks it took down as one (`moderation.rs`). Reports about
//!   its own pages and takedowns of its own decks go with it.
//!
//! Every column that can hold an account id is listed in [`USER_COLUMNS`]; a test compares that
//! list with the schema (foreign keys to `users` plus owner-like column names), so a new table
//! that forgets this fails the build's tests. `online_games.seats` (JSON) holds account ids too and
//! is handled by hand. With foreign keys on, the final `DELETE FROM users` also fails, rolling the
//! whole transaction back, if anything still points at the account.

use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use serde::Serialize;
use sqlx::{Sqlite, Transaction};

/// Every (table, column) that can hold an account id. Keep this in step with [`delete_rows`].
pub const USER_COLUMNS: &[(&str, &str)] = &[
    ("advisor_conversations", "owner_id"),
    ("advisor_keys", "user_id"),
    ("advisor_messages", "owner_id"),
    ("advisor_settings", "user_id"),
    ("advisor_shared_access", "granted_by"),
    ("advisor_shared_access", "user_id"),
    ("advisor_usage", "owner_id"),
    ("api_tokens", "owner_id"),
    ("applied_ops", "owner_id"),
    ("archidekt_accounts", "user_id"),
    ("archidekt_decks", "user_id"),
    ("assistant_changes", "owner_id"),
    ("bug_reports", "owner_id"),
    ("history_corrections", "owner_id"),
    ("calendar_watches", "user_id"),
    ("checklist_steps", "owner_id"),
    ("checklists", "owner_id"),
    ("client_builds", "user_id"),
    ("custom_cards", "owner_id"),
    ("print_batches", "owner_id"),
    ("custom_scan_embeddings", "owner_id"),
    ("print_gear", "owner_id"),
    ("print_log", "owner_id"),
    ("print_numbers", "owner_id"),
    ("print_presets", "owner_id"),
    ("print_cut_files", "owner_id"),
    ("print_profiles", "owner_id"),
    ("print_project_ops", "owner_id"),
    ("print_projects", "owner_id"),
    ("print_readings", "owner_id"),
    ("print_studio_changes", "owner_id"),
    ("collection_items", "owner_id"),
    ("commander_evidence_sources", "owner_id"),
    ("containers", "owner_id"),
    ("content_reports", "owner_id"),
    ("content_reports", "resolved_by"),
    ("deck_takedowns", "admin_id"),
    ("deck_spare_swaps", "owner_id"),
    ("deck_takedowns", "owner_id"),
    ("decks", "owner_id"),
    ("deleted_games", "deleted_by"),
    ("evidence_datasets", "owner_id"),
    ("game_seats", "user_id"),
    ("games", "created_by"),
    ("games", "kept_by"),
    ("invites", "invited_by"),
    ("item_aliases", "owner_id"),
    ("lab_execution_runs", "owner_id"),
    ("lab_experiments", "owner_id"),
    ("lab_runs", "owner_id"),
    ("lab_usage", "owner_id"),
    ("lab_worker_instances", "owner_id"),
    ("mythic_game_notes", "owner_id"),
    ("mythic_imports", "owner_id"),
    ("mythic_links", "owner_id"),
    ("mythic_pushes", "owner_id"),
    ("oauth_codes", "user_id"),
    ("oauth_grants", "user_id"),
    ("online_games", "host_id"),
    ("plan_decks", "owner_id"),
    ("plan_history", "owner_id"),
    ("plan_imports", "owner_id"),
    ("plan_inputs", "owner_id"),
    ("plan_key_aliases", "owner_id"),
    ("plan_marks", "owner_id"),
    ("plan_meta", "owner_id"),
    ("plan_order_items", "owner_id"),
    ("plan_orders", "owner_id"),
    ("plan_quotes", "owner_id"),
    ("plan_reviews", "owner_id"),
    ("plan_settings", "owner_id"),
    ("plan_states", "owner_id"),
    ("plan_store_prefs", "owner_id"),
    ("plan_stores", "owner_id"),
    ("plan_swaps", "owner_id"),
    ("plan_versions", "owner_id"),
    ("play_prefs", "user_id"),
    ("playgroup_members", "user_id"),
    ("playgroups", "owner_id"),
    ("precon_evidence_sources", "owner_id"),
    ("precon_evidence_simulation", "owner_id"),
    ("research_reports", "owner_id"),
    ("research_review_ops", "owner_id"),
    ("research_reviews", "owner_id"),
    ("scan_clears", "owner_id"),
    ("scan_diagnostics", "owner_id"),
    ("scan_samples", "owner_id"),
    ("scan_speed_tests", "owner_id"),
    ("scan_timings", "owner_id"),
    ("sealed_quote_ids", "owner_id"),
    ("sealed_quotes", "owner_id"),
    ("sell_offers", "owner_id"),
    ("sessions", "user_id"),
    ("shopping_wants", "owner_id"),
    ("store_listings", "owner_id"),
    ("store_snapshots", "owner_id"),
    ("view_sessions", "admin_id"),
    ("view_sessions", "target_id"),
];

/// Tables the account's own rows are simply deleted from, children before parents. Tables that
/// need more than a delete (games, playgroups, online games, invites) are handled before these.
const OWNED_DELETES: &[(&str, &str)] = &[
    // The account stops feeding shared precon evidence along with its datasets.
    ("precon_evidence_sources", "owner_id"),
    // and its chosen simulation, whose tournaments go with it.
    ("precon_evidence_simulation", "owner_id"),
    // and the public commander ranking.
    ("commander_evidence_sources", "owner_id"),
    ("evidence_datasets", "owner_id"),
    ("research_reviews", "owner_id"),
    ("research_review_ops", "owner_id"),
    ("research_reports", "owner_id"),
    ("sessions", "user_id"),
    // Which Yama build its devices ran (client_builds.rs).
    ("client_builds", "user_id"),
    // "View as" sessions it started or that viewed it, and so their audit rows.
    ("view_sessions", "admin_id"),
    ("view_sessions", "target_id"),
    // Worker jobs reference instances; remove runs (and their jobs) before instances and keys.
    ("lab_execution_runs", "owner_id"),
    ("lab_worker_instances", "owner_id"),
    ("api_tokens", "owner_id"),
    // OAuth: codes, then grants (their tokens go with them). Registered clients hold no account.
    ("oauth_codes", "user_id"),
    ("oauth_grants", "user_id"),
    ("calendar_watches", "user_id"),
    ("deleted_games", "deleted_by"),
    // Bug reports it sent.
    ("bug_reports", "owner_id"),
    // Its swap and sort checklists (checklists.rs): steps before their checklists.
    ("checklist_steps", "owner_id"),
    ("checklists", "owner_id"),
    // Its print projects (print.rs); their share links end with them, and the images they used
    // (print_image_uses) go with them. Its custom cards, custom scanner embeddings, print profiles,
    // print log and the finished batches it recorded in its collection.
    ("custom_scan_embeddings", "owner_id"),
    ("custom_cards", "owner_id"),
    ("print_project_ops", "owner_id"),
    ("print_projects", "owner_id"),
    ("print_profiles", "owner_id"),
    // Its printers, papers and cutters, with their numbers, sheets and presets (print/gear.rs).
    ("print_readings", "owner_id"),
    ("print_studio_changes", "owner_id"),
    ("print_numbers", "owner_id"),
    ("print_presets", "owner_id"),
    ("print_cut_files", "owner_id"),
    ("print_gear", "owner_id"),
    ("print_log", "owner_id"),
    ("print_batches", "owner_id"),
    // Scan photos it kept for improving the scanner, and its scanner diagnostics.
    ("scan_diagnostics", "owner_id"),
    ("scan_samples", "owner_id"),
    ("scan_timings", "owner_id"),
    // and its scanner speed tests (scan_speed.rs).
    ("scan_speed_tests", "owner_id"),
    ("scan_clears", "owner_id"),
    // Online play: saved stops and full control.
    ("play_prefs", "user_id"),
    ("assistant_changes", "owner_id"),
    ("history_corrections", "owner_id"),
    ("advisor_messages", "owner_id"),
    ("advisor_conversations", "owner_id"),
    ("advisor_usage", "owner_id"),
    ("advisor_keys", "user_id"),
    ("advisor_settings", "user_id"),
    ("advisor_shared_access", "user_id"),
    // Shopping: listings point at their snapshots, sealed prices at wants.
    ("sealed_quote_ids", "owner_id"),
    ("sealed_quotes", "owner_id"),
    ("sell_offers", "owner_id"),
    ("store_listings", "owner_id"),
    ("store_snapshots", "owner_id"),
    ("shopping_wants", "owner_id"),
    // Plans: quotes point at swaps and stores; swaps at decks, orders and items; items at orders;
    // states at decks; plan decks at the account's decks.
    ("plan_quotes", "owner_id"),
    ("plan_inputs", "owner_id"),
    ("plan_reviews", "owner_id"),
    ("plan_marks", "owner_id"),
    ("plan_key_aliases", "owner_id"),
    ("plan_history", "owner_id"),
    ("plan_versions", "owner_id"),
    ("plan_swaps", "owner_id"),
    ("plan_states", "owner_id"),
    ("plan_order_items", "owner_id"),
    ("plan_orders", "owner_id"),
    ("plan_store_prefs", "owner_id"),
    ("plan_stores", "owner_id"),
    ("plan_decks", "owner_id"),
    ("plan_settings", "owner_id"),
    ("plan_imports", "owner_id"),
    ("plan_meta", "owner_id"),
    // The lab: experiment games and run ratings go with their parents.
    ("lab_experiments", "owner_id"),
    ("lab_usage", "owner_id"),
    ("lab_runs", "owner_id"),
    // Collection and decks (versions and their checks go with the deck).
    ("collection_items", "owner_id"),
    ("containers", "owner_id"),
    ("item_aliases", "owner_id"),
    ("applied_ops", "owner_id"),
    ("deck_spare_swaps", "owner_id"),
    // The Mythic Tools bridge: its links, and Mythic's notes kept for this account alone.
    ("mythic_game_notes", "owner_id"),
    ("mythic_links", "owner_id"),
    ("mythic_imports", "owner_id"),
    // Archidekt links: its sign-in token and which of its decks went where (archidekt.rs).
    ("archidekt_decks", "user_id"),
    ("archidekt_accounts", "user_id"),
    ("mythic_pushes", "owner_id"),
    // Reports about its pages and takedowns of its decks (`moderation.rs`), before the decks.
    ("content_reports", "owner_id"),
    ("deck_takedowns", "owner_id"),
    ("decks", "owner_id"),
];

/// What a deletion did, for the admin's confirmation and the server log.
#[derive(Debug, Default, Serialize, PartialEq, Eq)]
pub struct DeleteReport {
    pub email: String,
    /// Playgroups handed to another member.
    pub playgroups_passed_on: u64,
    /// Playgroups deleted (nobody else with an account was in them).
    pub playgroups_deleted: u64,
    /// Games logged by the account that stay for other people, under another account.
    pub games_kept: u64,
    /// Games logged by the account that were deleted.
    pub games_deleted: u64,
    /// Seats in other people's games that no longer name the account.
    pub seats_anonymised: u64,
    /// Online games whose lobby, replay and log were removed.
    pub online_games_removed: u64,
    /// Rows deleted from the account's own tables, all tables together.
    pub rows_deleted: u64,
}

/// Delete the account `id` and everything it owns, in one transaction. In-memory games (watched,
/// and live online games it is in) are stopped first. "Not found" when there's no such account.
pub async fn delete_account(st: &AppState, id: &str) -> AppResult<DeleteReport> {
    let email: String = sqlx::query_scalar("SELECT email FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.pool)
        .await?
        .ok_or(AppError::NotFound("account"))?;
    st.watch.remove_owner(id);
    for game in online_games_of(&st.pool, id).await? {
        st.play.stop(&game);
    }
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut report = delete_rows(&mut tx, id).await?;
    tx.commit().await?;
    // After the commit, so a table socket that subscribes too late to hear this finds the account
    // gone instead (`table_rooms::connect`).
    st.rooms.end_for(id);
    st.tabletop.end_for(id);
    // Scanner diagnostics keep their images as files (scan_diagnostics.rs), and scan photos their
    // full-resolution crops (scan_samples.rs): they go too.
    crate::scan_diagnostics::remove_owner_files(&st.cfg.data_dir, id);
    crate::scan_samples::remove_owner_files(&st.cfg.data_dir, id);
    report.email = email;
    Ok(report)
}

/// The name a deleted account's seat goes by in the games that stay.
const FORMER_PLAYER: &str = "Former player";

/// In the games that stay, the history's "player" events (someone took a seat, or changed name)
/// stop naming the account, only while it held the seat: walking each seat's events in order, one
/// that seats it loses the tie and its name, and one that takes the seat from it (`was.userId`,
/// recorded by the table since 2026-11-02, or following an event that seated it) loses the old
/// name. Anyone else keeps their name, even someone who shares its name, before or after it.
async fn scrub_game_history(tx: &mut Transaction<'_, Sqlite>, id: &str) -> AppResult<()> {
    let games: Vec<String> = sqlx::query_scalar(
        "SELECT game_id FROM game_events
          WHERE kind = 'player' AND (json_extract(payload, '$.userId') = ?1 OR json_extract(payload, '$.was.userId') = ?1)",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?;
    let games: std::collections::BTreeSet<String> = games.into_iter().collect();
    for game in games {
        let events: Vec<(i64, String)> =
            sqlx::query_as("SELECT seq, payload FROM game_events WHERE game_id = ? AND kind = 'player' ORDER BY seq").bind(&game).fetch_all(&mut **tx).await?;
        // Whether it holds each seat as the history reaches each event.
        let mut holds: std::collections::HashMap<i64, bool> = std::collections::HashMap::new();
        for (seq, payload) in events {
            let Ok(mut e) = serde_json::from_str::<serde_json::Value>(&payload) else { continue };
            let Some(seat) = e.get("seat").and_then(|v| v.as_i64()) else { continue };
            let Some(obj) = e.as_object_mut() else { continue };
            let arrives = obj.get("userId").and_then(|v| v.as_str()) == Some(id);
            let leaves = match obj.get("was").and_then(|w| w.get("userId")).and_then(|v| v.as_str()) {
                Some(user) => user == id,
                None => holds.get(&seat).copied().unwrap_or(false),
            };
            let mut changed = false;
            if arrives {
                obj.remove("userId");
                obj.remove("handle");
                obj.insert("name".into(), FORMER_PLAYER.into());
                changed = true;
            }
            if leaves && let Some(was) = obj.get_mut("was").and_then(|w| w.as_object_mut()) {
                was.remove("userId");
                was.insert("name".into(), FORMER_PLAYER.into());
                changed = true;
            }
            holds.insert(seat, arrives);
            if changed {
                sqlx::query("UPDATE game_events SET payload = ? WHERE game_id = ? AND seq = ?")
                    .bind(e.to_string())
                    .bind(&game)
                    .bind(seq)
                    .execute(&mut **tx)
                    .await?;
            }
        }
    }
    // Mid-game "seat" events referencing this account's decks lose the deck version id and power reading.
    let seat_events: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT e.game_id, e.seq, e.payload
           FROM game_events e
          WHERE e.kind = 'seat'
            AND json_extract(e.payload, '$.deckVersionId') IN (
                SELECT v.id FROM deck_versions v JOIN decks d ON d.id = v.deck_id WHERE d.owner_id = ?
            )",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?;
    for (game, seq, payload) in seat_events {
        let Ok(mut e) = serde_json::from_str::<serde_json::Value>(&payload) else { continue };
        if scrub_deleted_deck(&mut e) {
            sqlx::query("UPDATE game_events SET payload = ? WHERE game_id = ? AND seq = ?")
                .bind(e.to_string())
                .bind(&game)
                .bind(seq)
                .execute(&mut **tx)
                .await?;
        }
    }
    Ok(())
}

/// Remove a deleted deck version's id and power reading from one "seat" event (`scrub_game_history`
/// and late-arriving offline uploads in `games::insert_events`). Returns whether anything changed.
pub fn scrub_deleted_deck(payload: &mut serde_json::Value) -> bool {
    let Some(obj) = payload.as_object_mut() else { return false };
    let v = obj.remove("deckVersionId").is_some();
    let p = obj.remove("deckPower").is_some();
    v || p
}

/// Whether `stored` is the "seat" event `sent` after a deck/account deletion scrubbed its
/// `deckVersionId` and `deckPower` (`scrub_game_history`). Caller must first verify that `sent`'s
/// `deckVersionId` no longer exists; every other field must match `stored` exactly.
pub fn is_scrubbed_seat_event(stored: &serde_json::Value, sent: &serde_json::Value) -> bool {
    let mut normalized = sent.clone();
    scrub_deleted_deck(&mut normalized) && &normalized == stored
}

/// Take deleted accounts out of one "player" event: one it seats (`userId`) loses the tie and its
/// name, one it says left the seat (`was.userId`) loses the old name. For events that arrive after
/// the deletion (`games::insert_events`). Returns whether anything changed.
pub fn scrub_departed(payload: &mut serde_json::Value, deleted: &dyn Fn(&str) -> bool) -> bool {
    let Some(obj) = payload.as_object_mut() else { return false };
    let mut changed = false;
    if obj.get("userId").and_then(|v| v.as_str()).is_some_and(deleted) {
        obj.remove("userId");
        obj.remove("handle");
        obj.insert("name".into(), FORMER_PLAYER.into());
        changed = true;
    }
    if let Some(was) = obj.get_mut("was").and_then(|w| w.as_object_mut())
        && was.get("userId").and_then(|v| v.as_str()).is_some_and(deleted)
    {
        was.remove("userId");
        was.insert("name".into(), FORMER_PLAYER.into());
        changed = true;
    }
    changed
}

/// Whether `stored` is the "player" event `sent` after a deletion scrubbed it (`scrub_game_history`):
/// a phone retrying an upload whose answer was lost still holds the original, and that's the same
/// event, not another device's. Only an account `deleted` says is gone (the one `sent` names, or the
/// one it says left the seat) may have been taken out; anything else must match exactly.
pub fn is_scrubbed_player_event(stored: &serde_json::Value, sent: &serde_json::Value, deleted: &dyn Fn(&str) -> bool) -> bool {
    let former = |v: Option<&serde_json::Value>| v.and_then(|n| n.as_str()) == Some(FORMER_PLAYER);
    let gone = |pointer: &str| sent.pointer(pointer).and_then(|v| v.as_str()).is_some_and(deleted);
    let (self_gone, was_gone) = (gone("/userId"), gone("/was/userId"));
    if !self_gone && !was_gone {
        return false;
    }
    let mut sent = sent.clone();
    let Some(obj) = sent.as_object_mut() else { return false };
    if self_gone {
        obj.insert("name".into(), FORMER_PLAYER.into());
        obj.remove("userId");
        obj.remove("handle");
    }
    if let Some(was) = obj.get_mut("was").and_then(|w| w.as_object_mut()) {
        if was_gone {
            was.remove("userId");
        }
        if former(stored.pointer("/was/name")) && !was.contains_key("userId") {
            was.insert("name".into(), FORMER_PLAYER.into());
        }
    }
    &sent == stored
}

/// Online games the account hosts or has a seat in.
async fn online_games_of(pool: &sqlx::SqlitePool, id: &str) -> AppResult<Vec<String>> {
    Ok(sqlx::query_scalar(
        "SELECT o.game_id FROM online_games o
          WHERE o.host_id = ?1 OR EXISTS (SELECT 1 FROM json_each(o.seats) j WHERE json_extract(j.value, '$.user_id') = ?1)",
    )
    .bind(id)
    .fetch_all(pool)
    .await?)
}

/// The deletion itself, inside the caller's transaction (tests call it directly).
pub async fn delete_rows(tx: &mut Transaction<'_, Sqlite>, id: &str) -> AppResult<DeleteReport> {
    let mut r = DeleteReport::default();
    let email: String = sqlx::query_scalar("SELECT email FROM users WHERE id = ?").bind(id).fetch_one(&mut **tx).await?;

    // Import approvals retain exported names, member mappings and candidate names. Purge every
    // status before membership anonymization. Only declared subjects establish dependency.
    sqlx::query("DELETE FROM assistant_changes WHERE kind = 'import_mythic_game' AND EXISTS (
        SELECT 1 FROM json_each(assistant_changes.payload, '$.subjects') j
        WHERE j.type = 'text' AND j.value = ?1)")
        .bind(id).execute(&mut **tx).await?;
    // Game assignment/split proposals retain private player text, even after apply/discard.
    // Remove the whole proposal when any selected subject leaves, before anonymizing rows.
    r.rows_deleted += sqlx::query("DELETE FROM assistant_changes WHERE kind IN ('split_playgroup','assign_games_to_playgroup') AND EXISTS (SELECT 1 FROM json_each(assistant_changes.payload, '$.subjects') WHERE type='text' AND value=?)")
        .bind(id).execute(&mut **tx).await?.rows_affected();

    // ── playgroups ─────────────────────────────────────────────────────────
    // Its own: pass each to the longest-standing other account member, or delete it.
    let owned: Vec<String> = sqlx::query_scalar("SELECT id FROM playgroups WHERE owner_id = ?").bind(id).fetch_all(&mut **tx).await?;
    for pg in owned {
        let heir = crate::playgroups::heir(&mut **tx, &pg, id, false).await?;
        if let Some(heir) = heir {
            sqlx::query("UPDATE playgroups SET owner_id = ? WHERE id = ?").bind(&heir).bind(&pg).execute(&mut **tx).await?;
            r.playgroups_passed_on += 1;
        } else {
            // Its games leave the group, and seats leave its member rows (a guest member's name
            // stays on the seat). The members go with the group. The same as its owner deleting it.
            crate::playgroups::delete_rows(&mut **tx, &pg).await?;
            r.playgroups_deleted += 1;
        }
    }
    // Its membership elsewhere becomes a guest member, so other people's history still adds up.
    sqlx::query("UPDATE playgroup_members SET user_id = NULL, guest_name = 'Former member' WHERE user_id = ?")
        .bind(id)
        .execute(&mut **tx)
        .await?;

    // ── games handed to its device at a table ──────────────────────────────
    // They go back to whoever started them.
    sqlx::query("UPDATE games SET kept_by = NULL WHERE kept_by = ?").bind(id).execute(&mut **tx).await?;

    // ── games it logged ────────────────────────────────────────────────────
    // Kept for others: another account's device keeps it (handed over at the table), another
    // account sat in it (directly or as a member), or it belongs to a playgroup that lives on.
    // It passes to that account, else to the group's owner.
    let logged: Vec<(String, Option<String>, Option<String>)> =
        sqlx::query_as("SELECT id, playgroup_id, kept_by FROM games WHERE created_by = ?").bind(id).fetch_all(&mut **tx).await?;
    for (game, playgroup, keeper) in logged {
        let other_seat: Option<String> = sqlx::query_scalar(
            "SELECT COALESCE(s.user_id, m.user_id) FROM game_seats s LEFT JOIN playgroup_members m ON m.id = s.member_id
              WHERE s.game_id = ?1 AND COALESCE(s.user_id, m.user_id) IS NOT NULL AND COALESCE(s.user_id, m.user_id) != ?2
              ORDER BY s.seat LIMIT 1",
        )
        .bind(&game)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?;
        let group_owner: Option<String> = match &playgroup {
            Some(pg) => sqlx::query_scalar("SELECT owner_id FROM playgroups WHERE id = ? AND owner_id != ?")
                .bind(pg)
                .bind(id)
                .fetch_optional(&mut **tx)
                .await?,
            None => None,
        };
        // A keeper's next save would otherwise bring a deleted game back as its own.
        match keeper.or(other_seat).or(group_owner) {
            Some(heir) => {
                // An heir whose own device keeps it now simply writes it as its owner.
                sqlx::query("UPDATE games SET created_by = ?1, kept_by = CASE WHEN kept_by = ?1 THEN NULL ELSE kept_by END WHERE id = ?2")
                    .bind(&heir)
                    .bind(&game)
                    .execute(&mut **tx)
                    .await?;
                r.games_kept += 1;
            }
            None => {
                // Seats, events and the online game go with it.
                sqlx::query("DELETE FROM games WHERE id = ?").bind(&game).execute(&mut **tx).await?;
                r.games_deleted += 1;
            }
        }
    }

    // ── seats and online games in the games that stay ──────────────────────
    scrub_game_history(tx, id).await?;
    // Its own seats lose its name too, even one typed in when the game was logged.
    r.seats_anonymised = sqlx::query(
        "UPDATE game_seats SET guest_name = CASE WHEN member_id IS NULL THEN 'Former player' WHEN guest_name IS NULL THEN NULL ELSE 'Former member' END,
                user_id = NULL
          WHERE user_id = ?",
    )
    .bind(id)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    sqlx::query(
        "UPDATE game_seats SET deck_version_id = NULL
          WHERE deck_version_id IN (SELECT v.id FROM deck_versions v JOIN decks d ON d.id = v.deck_id WHERE d.owner_id = ?)",
    )
    .bind(id)
    .execute(&mut **tx)
    .await?;
    let online: Vec<(String, String)> = sqlx::query_as(
        "SELECT o.game_id, o.stage FROM online_games o
          WHERE o.host_id = ?1 OR EXISTS (SELECT 1 FROM json_each(o.seats) j WHERE json_extract(j.value, '$.user_id') = ?1)",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?;
    for (game, stage) in online {
        sqlx::query("DELETE FROM online_games WHERE game_id = ?").bind(&game).execute(&mut **tx).await?;
        if stage != "over" {
            sqlx::query("UPDATE games SET status = 'abandoned', ended_at = COALESCE(ended_at, ?) WHERE id = ? AND status = 'in_progress'")
                .bind(crate::util::now())
                .bind(&game)
                .execute(&mut **tx)
                .await?;
        }
        r.online_games_removed += 1;
    }

    // ── invites ────────────────────────────────────────────────────────────
    sqlx::query("UPDATE invites SET invited_by = NULL WHERE invited_by = ?").bind(id).execute(&mut **tx).await?;
    // What it decided as an admin stays on record, without it (`moderation.rs`).
    sqlx::query("UPDATE content_reports SET resolved_by = NULL WHERE resolved_by = ?").bind(id).execute(&mut **tx).await?;
    sqlx::query("UPDATE deck_takedowns SET admin_id = NULL WHERE admin_id = ?").bind(id).execute(&mut **tx).await?;
    // Shared-key grants it made stay for the people it granted.
    sqlx::query("UPDATE advisor_shared_access SET granted_by = NULL WHERE granted_by = ?").bind(id).execute(&mut **tx).await?;
    r.rows_deleted += sqlx::query("DELETE FROM invites WHERE email = ?").bind(&email).execute(&mut **tx).await?.rows_affected();

    // ── everything it owns ─────────────────────────────────────────────────
    for (table, column) in OWNED_DELETES {
        // Table and column names come from the constant above, never from a request.
        let sql = format!("DELETE FROM {table} WHERE {column} = ?");
        r.rows_deleted += sqlx::query(sqlx::AssertSqlSafe(sql)).bind(id).execute(&mut **tx).await?.rows_affected();
    }
    // MPC proxy vectors only its print projects named (scan_mpc.rs): catalog rows and rows another
    // account's projects still name stay.
    r.rows_deleted += crate::scan_mpc::prune_unreferenced(&mut **tx).await?;
    // Nothing may still name the account, whatever the foreign keys allow.
    for (table, column) in USER_COLUMNS {
        let sql = format!("SELECT COUNT(*) FROM {table} WHERE {column} = ?");
        let left: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sql)).bind(id).fetch_one(&mut **tx).await?;
        if left > 0 {
            return Err(AppError::Other(anyhow::anyhow!("deleting an account left {left} rows in {table}.{column}")));
        }
    }
    let gone = sqlx::query("DELETE FROM users WHERE id = ?").bind(id).execute(&mut **tx).await?.rows_affected();
    if gone == 0 {
        return Err(AppError::NotFound("account"));
    }
    Ok(r)
}
