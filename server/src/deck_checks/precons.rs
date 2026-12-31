//! Commander Spellbook's answer for each public stock precon list (`precon_checks`).
//!
//! A stock list is public catalog data, so asking Spellbook about one sends nothing of anyone's.
//! These rows are apart from people's deck checks in both directions: a person's check is never
//! read for a stock list, and a stock check never answers for a person's deck.
//!
//! The deck-check worker asks about one stock list at a time when no person's deck is due,
//! through the same pacer, so people's checks always go first. Each list is asked about once:
//! Spellbook's terms (30 Dec 2026) rule out running its tools in bulk, which asking about every
//! stock list again each month would be. What goes stale is Wizards' Game Changers list, and
//! Yama's own card data has that ([`refresh_game_changers`]).
use super::*;

/// How long a list rests after [`MAX_ATTEMPTS`] failures before the tries start over.
const REST_DAYS: i64 = 30;

/// What is kept of an answer (`precon_checks.result`).
#[derive(Serialize, Deserialize)]
struct Stored {
    bracket_tag: String,
    game_changers: Vec<String>,
    mld: Vec<String>,
    extra_turns: Vec<String>,
    combos: Vec<Combo>,
    unrecognized: Vec<String>,
}

impl Stored {
    /// Ready the tag for the list's Game Changers being `now`: a 3 Spellbook gave for ones Wizards
    /// has since taken off its list says nothing any more. A tag that may stand for something else
    /// (a combo close to two cards, land denial, extra turns, more than the Game Changers ask for)
    /// stays as it is.
    fn without_changers(&mut self, now: &[String]) {
        let floor = |names: &[String]| crate::brackets::rules_floor(names, &[], &[], &[]);
        let theirs = floor(&self.game_changers);
        let other = !self.mld.is_empty() || self.extra_turns.len() > 1 || self.combos.iter().any(|c| c.arguably_two_card || !c.flags.is_empty());
        if floor(now) < theirs && !other && bracket_of_tag(&self.bracket_tag).1.is_some_and(|b| b <= theirs) {
            self.bracket_tag = "E".into();
        }
    }

    fn result(self, checked_at: String) -> CheckResult {
        let (bracket_label, bracket) = suggested_bracket(&self.bracket_tag, &self.game_changers, &self.mld, &self.extra_turns, &self.combos);
        CheckResult {
            checked_at,
            bracket_tag: self.bracket_tag,
            bracket_label,
            bracket,
            game_changers: self.game_changers,
            mld: self.mld,
            extra_turns: self.extra_turns,
            combos: self.combos,
            unrecognized: self.unrecognized,
        }
    }
}

/// Every stored answer, by the hash of the list it was asked about ([`list_hash`]).
pub async fn results(pool: &SqlitePool) -> sqlx::Result<HashMap<String, CheckResult>> {
    let rows: Vec<(String, String, String)> =
        sqlx::query_as("SELECT list_hash, checked_at, result FROM precon_checks WHERE source = ? AND checked_at IS NOT NULL AND result IS NOT NULL")
            .bind(SPELLBOOK)
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().filter_map(|(hash, at, json)| Some((hash, serde_json::from_str::<Stored>(&json).ok()?.result(at)))).collect())
}

/// The stored answer for one list, by its hash ([`list_hash`]): [`results`] for a single page.
pub async fn result(pool: &SqlitePool, hash: &str) -> sqlx::Result<Option<CheckResult>> {
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT checked_at, result FROM precon_checks WHERE source = ? AND list_hash = ? AND checked_at IS NOT NULL AND result IS NOT NULL")
            .bind(SPELLBOOK)
            .bind(hash)
            .fetch_optional(pool)
            .await?;
    Ok(row.and_then(|(at, json)| Some(serde_json::from_str::<Stored>(&json).ok()?.result(at))))
}

/// Whether a list with this stored state is due a request now: never answered, and no failed try
/// still waiting out its pause. After [`MAX_ATTEMPTS`] failures it rests for [`REST_DAYS`] and
/// then starts over.
fn due(state: Option<&(Option<String>, i64, Option<String>)>, now: DateTime<Utc>) -> bool {
    let Some((checked_at, attempts, last_attempt_at)) = state else { return true };
    if checked_at.is_some() {
        return false;
    }
    if *attempts >= MAX_ATTEMPTS {
        let rested = stamp_of(now - chrono::Duration::days(REST_DAYS));
        return last_attempt_at.as_ref().is_none_or(|t| *t < rested);
    }
    due_at(*attempts, last_attempt_at.as_deref(), now) <= now
}

/// Give each stored answer the Game Changers its list holds now, by Yama's card data. An answer
/// is asked for once, and Wizards changes that list (14 Dec 2026, after most of these). Leaves an
/// answer alone while any card of its list has no flag. Returns how many answers changed.
async fn refresh_game_changers(pool: &SqlitePool, lists: &[(String, Vec<DeckCard>)]) -> anyhow::Result<usize> {
    let stored: HashMap<String, String> = sqlx::query_as("SELECT list_hash, result FROM precon_checks WHERE source = ? AND checked_at IS NOT NULL AND result IS NOT NULL")
        .bind(SPELLBOOK)
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();
    let flags: HashMap<String, bool> = sqlx::query_as("SELECT oracle_id, game_changer FROM cards WHERE game_changer IS NOT NULL").fetch_all(pool).await?.into_iter().collect();
    let mut changed = 0;
    for (_, cards) in lists {
        let hash = list_hash(cards);
        let Some(mut kept) = stored.get(&hash).and_then(|raw| serde_json::from_str::<Stored>(raw).ok()) else { continue };
        let played = || cards.iter().filter(|c| c.board != Board::Side && c.qty > 0);
        if played().any(|c| !flags.contains_key(&c.oracle_id)) {
            continue;
        }
        let mut now: Vec<String> = played().filter(|c| flags[&c.oracle_id]).map(|c| c.name.clone()).collect();
        now.sort();
        now.dedup();
        if now != kept.game_changers {
            kept.without_changers(&now);
            kept.game_changers = now;
            sqlx::query("UPDATE precon_checks SET result = ? WHERE source = ? AND list_hash = ?").bind(json(&kept)).bind(SPELLBOOK).bind(&hash).execute(pool).await?;
            changed += 1;
        }
    }
    Ok(changed)
}

/// The next stock list to ask about: its precon, its hash and its cards.
async fn next(pool: &SqlitePool) -> anyhow::Result<Option<(String, String, Vec<DeckCard>)>> {
    let state: HashMap<String, (Option<String>, i64, Option<String>)> =
        sqlx::query_as::<_, (String, Option<String>, i64, Option<String>)>("SELECT list_hash, checked_at, attempts, last_attempt_at FROM precon_checks WHERE source = ?")
            .bind(SPELLBOOK)
            .fetch_all(pool)
            .await?
            .into_iter()
            .map(|(hash, at, attempts, last)| (hash, (at, attempts, last)))
            .collect();
    let now = Utc::now();
    let lists = crate::public_precons::stock_lists(pool).await?;
    let changed = refresh_game_changers(pool, &lists).await?;
    if changed > 0 {
        tracing::info!(changed, "brought stock lists' Game Changers up to date");
    }
    for (id, cards) in lists {
        // Spellbook takes oracle ids: a list with none Yama knows has nothing to ask about.
        if !cards.iter().any(|c| c.board != Board::Side && c.qty > 0 && !c.oracle_id.is_empty()) {
            continue;
        }
        let hash = list_hash(&cards);
        if due(state.get(&hash), now) {
            return Ok(Some((id, hash, cards)));
        }
    }
    Ok(None)
}

/// What a stock list's turn did.
#[derive(Debug, PartialEq)]
pub(super) enum Turn {
    /// Asked Spellbook and stored the answer.
    Asked,
    /// A person's deck fell due while this waited for its turn: theirs goes first.
    Yielded,
    /// No stock list is due.
    Idle,
}

/// Ask Spellbook about one stock list that is due, and store the answer or the failure. With
/// `pacer`, the request waits for Spellbook's shared turn and a 429 holds everyone off, as for a
/// person's deck ([`run_one`]). That wait can be long, so a person's deck that fell due meanwhile
/// takes the turn instead.
pub(super) async fn run_next(pool: &SqlitePool, http: &reqwest::Client, api: &str, pacer: Option<&Research>) -> Result<Turn, CheckError> {
    let failed = |what: &str, e: &dyn std::fmt::Display| CheckError::Failed(format!("couldn't {what}: {e}"));
    let Some((id, hash, cards)) = next(pool).await.map_err(|e| failed("read the stock lists", &e))? else {
        return Ok(Turn::Idle);
    };
    if let Some(pacer) = pacer {
        pacer.pace(Provider::Spellbook).await;
        if matches!(next_pending(pool).await, Ok(Next::Due(_))) {
            return Ok(Turn::Yielded);
        }
    }
    let started = stamp();
    // Spellbook takes oracle ids; a card Yama's data doesn't know has none to send.
    let known: Vec<DeckCard> = cards.into_iter().filter(|c| !c.oracle_id.is_empty()).collect();
    let outcome = fetch(pool, http, api, &known, Asking::Stock(&id), &started, pacer).await;
    if let (Some(pacer), Err(CheckError::RateLimited(wait))) = (pacer, &outcome) {
        pacer.hold_off(Provider::Spellbook, *wait);
    }
    let stored = match &outcome {
        // Only a person's deck stops being wanted.
        Ok(None) => return Ok(Turn::Yielded),
        Ok(Some((r, _))) => {
            let kept = Stored {
                bracket_tag: r.bracket_tag.clone(),
                game_changers: r.game_changers.clone(),
                mld: r.mld.clone(),
                extra_turns: r.extra_turns.clone(),
                combos: r.combos.clone(),
                unrecognized: r.unrecognized.clone(),
            };
            let saved = sqlx::query(
                "INSERT INTO precon_checks (list_hash, source, precon_id, checked_at, result, attempts, last_attempt_at, error) VALUES (?, ?, ?, ?, ?, 0, ?, NULL)
                 ON CONFLICT (list_hash, source) DO UPDATE SET precon_id = excluded.precon_id, checked_at = excluded.checked_at, result = excluded.result,
                    attempts = 0, last_attempt_at = excluded.last_attempt_at, error = NULL",
            )
            .bind(&hash)
            .bind(SPELLBOOK)
            .bind(&id)
            .bind(&r.checked_at)
            .bind(json(&kept))
            .bind(&r.checked_at)
            .execute(pool)
            .await;
            // Answers for lists this precon no longer has are never read again.
            match saved {
                Ok(_) => sqlx::query("DELETE FROM precon_checks WHERE precon_id = ? AND source = ? AND list_hash != ?").bind(&id).bind(SPELLBOOK).bind(&hash).execute(pool).await,
                Err(e) => Err(e),
            }
        }
        Err(e) => {
            sqlx::query(
                "INSERT INTO precon_checks (list_hash, source, precon_id, attempts, last_attempt_at, error) VALUES (?, ?, ?, 1, ?, ?)
                 ON CONFLICT (list_hash, source) DO UPDATE SET
                    attempts = CASE WHEN precon_checks.attempts >= ? THEN 1 ELSE precon_checks.attempts + 1 END,
                    last_attempt_at = excluded.last_attempt_at, error = excluded.error",
            )
            .bind(&hash)
            .bind(SPELLBOOK)
            .bind(&id)
            // The pause runs from the failure, not from the first of the check's requests.
            .bind(stamp())
            .bind(e.to_string())
            // A row at the limit is only tried again after its long rest ([`due`]): a failure
            // then starts a new round of tries, not another month's wait.
            .bind(MAX_ATTEMPTS)
            .execute(pool)
            .await
        }
    };
    stored.map_err(|e| failed("save a stock list's check", &e))?;
    outcome.map(|_| Turn::Asked)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROHAN: &str = "98a2a642-a30a-43e7-b47f-4776c22d1cb0";

    async fn precon(pool: &SqlitePool, id: &str, cards: serde_json::Value) {
        sqlx::query(
            "INSERT INTO precons (id, lab_id, name, set_code, commanders, cards, source, content_sha256, imported_at) VALUES (?, ?, ?, 'LTC', '[]', ?, 'test', 'hash', '2026-11-11T00:00:00Z')",
        )
        .bind(id)
        .bind(format!("precons/{id}"))
        .bind(id)
        .bind(cards.to_string())
        .execute(pool)
        .await
        .unwrap();
    }

    fn rohan() -> serde_json::Value {
        serde_json::json!([
            { "name": "Éowyn, Shieldmaiden", "oracle_id": ROHAN, "qty": 1, "board": "commander" },
            { "name": "Rhystic Study", "oracle_id": "53236dd7-845a-444c-96d5-f41ed7325d8f", "qty": 1, "board": "main" },
            { "name": "Not in the card data", "oracle_id": null, "qty": 1, "board": "main" },
        ])
    }

    #[tokio::test]
    async fn a_stock_list_is_asked_once_and_its_answer_is_read_by_its_hash() {
        let pool = crate::db::test_pool().await;
        precon(&pool, "riders-of-rohan", rohan()).await;
        let url = super::super::tests::fake_spellbook(200).await;
        let http = crate::routes::http_client();
        assert_eq!(run_next(&pool, &http, &url, None).await.unwrap(), Turn::Asked);
        // Answered: nothing is due until the answer is old.
        assert_eq!(run_next(&pool, &http, &url, None).await.unwrap(), Turn::Idle);

        let lists = crate::public_precons::stock_lists(&pool).await.unwrap();
        let found = results(&pool).await.unwrap();
        let r = &found[&list_hash(&lists[0].1)];
        assert_eq!((r.bracket_tag.as_str(), r.bracket), ("3", Some(3)));
        assert!(r.game_changers.iter().any(|g| g == "Rhystic Study"), "{:?}", r.game_changers);
        // One list's page reads the same answer on its own.
        assert_eq!(result(&pool, &list_hash(&lists[0].1)).await.unwrap().as_ref(), Some(r));
        assert_eq!(result(&pool, "no-such-list").await.unwrap(), None);

        // A corrected stock list is a different list: it is asked about, and reads its own answer.
        sqlx::query("UPDATE precons SET cards = ? WHERE id = 'riders-of-rohan'")
            .bind(serde_json::json!([{ "name": "Éowyn, Shieldmaiden", "oracle_id": ROHAN, "qty": 1, "board": "commander" }]).to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(run_next(&pool, &http, &url, None).await.unwrap(), Turn::Asked);
        // The answer for the list it no longer has is gone.
        let now = crate::public_precons::stock_lists(&pool).await.unwrap();
        let kept = results(&pool).await.unwrap();
        assert_eq!(kept.keys().collect::<Vec<_>>(), [&list_hash(&now[0].1)]);

        // No person's deck check was made or read.
        let people: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM deck_version_checks").fetch_one(&pool).await.unwrap();
        assert_eq!(people, 0);
    }

    #[tokio::test]
    async fn an_answered_list_is_not_asked_again_but_its_game_changers_stay_current() {
        let pool = crate::db::test_pool().await;
        precon(&pool, "riders-of-rohan", rohan()).await;
        let http = crate::routes::http_client();
        let good = super::super::tests::fake_spellbook(200).await;
        assert_eq!(run_next(&pool, &http, &good, None).await.unwrap(), Turn::Asked);
        sqlx::query("UPDATE precon_checks SET checked_at = '2026-01-01T00:00:00.000Z'").execute(&pool).await.unwrap();
        // However old, an answer isn't asked for again: this "Spellbook" would fail.
        let down = super::super::tests::fake_spellbook(500).await;
        assert_eq!(run_next(&pool, &http, &down, None).await.unwrap(), Turn::Idle);
        let changers = async || results(&pool).await.unwrap().into_values().next().unwrap().game_changers;
        // Spellbook's two names; the second isn't on this list and the card data has no flags yet.
        assert_eq!(changers().await, ["Rhystic Study", "The One Ring"]);
        // The card data arrives with one of the list's cards unknown: a guess, so left alone.
        for (id, name, flag) in [(ROHAN, "Éowyn, Shieldmaiden", false), ("53236dd7-845a-444c-96d5-f41ed7325d8f", "Rhystic Study", true)] {
            sqlx::query("INSERT INTO cards (oracle_id, name, type_line, oracle_text, game_changer, updated_at) VALUES (?, ?, 'Card', '', ?, '2026-12-31T00:00:00Z')")
                .bind(id).bind(name).bind(flag).execute(&pool).await.unwrap();
        }
        run_next(&pool, &http, &down, None).await.unwrap();
        assert_eq!(changers().await, ["Rhystic Study", "The One Ring"]);
        // Every card known: the list's own Game Changers, and again when Wizards drops one.
        sqlx::query("UPDATE precons SET cards = json_remove(cards, '$[2]')").execute(&pool).await.unwrap();
        let hash = list_hash(&crate::public_precons::stock_lists(&pool).await.unwrap()[0].1);
        sqlx::query("UPDATE precon_checks SET list_hash = ?").bind(&hash).execute(&pool).await.unwrap();
        run_next(&pool, &http, &down, None).await.unwrap();
        assert_eq!(changers().await, ["Rhystic Study"]);
        sqlx::query("UPDATE cards SET game_changer = 0").execute(&pool).await.unwrap();
        // Its combos (one arguably two cards) could be why Spellbook said 3, so the 3 stays.
        run_next(&pool, &http, &down, None).await.unwrap();
        assert!(changers().await.is_empty());
        assert_eq!(results(&pool).await.unwrap().into_values().next().unwrap().bracket, Some(3));
        let checked: String = sqlx::query_scalar("SELECT checked_at FROM precon_checks").fetch_one(&pool).await.unwrap();
        assert!(checked.starts_with("2026-01-01"), "the answer keeps its own date");
    }

    #[test]
    fn a_tag_given_for_a_dropped_game_changer_goes_with_it() {
        let names = |n: &[&str]| n.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let stored = |tag: &str, changers: &[&str], mld: &[&str]| Stored {
            bracket_tag: tag.into(),
            game_changers: names(changers),
            mld: names(mld),
            extra_turns: vec![],
            combos: vec![],
            unrecognized: vec![],
        };
        let after = |mut s: Stored, now: &[&str]| {
            s.without_changers(&names(now));
            s.bracket_tag
        };
        assert_eq!(after(stored("3", &["Farewell"], &[]), &[]), "E");
        assert_eq!(after(stored("P", &["Farewell"], &[]), &[]), "E", "one from before 30 Dec 2026");
        // Still one left, one new, more than the Game Changers asked for, or another reason.
        assert_eq!(after(stored("3", &["Farewell", "Rhystic Study"], &[]), &["Rhystic Study"]), "3");
        assert_eq!(after(stored("E", &[], &[]), &["Farewell"]), "E");
        assert_eq!(after(stored("4", &["Farewell"], &[]), &[]), "4");
        assert_eq!(after(stored("3", &["Farewell"], &["Armageddon"]), &[]), "3");
        assert_eq!(after(stored("B", &["Farewell"], &[]), &[]), "B");
    }

    #[tokio::test]
    async fn a_failure_after_the_long_rest_starts_a_new_round_of_tries() {
        let pool = crate::db::test_pool().await;
        precon(&pool, "riders-of-rohan", rohan()).await;
        let http = crate::routes::http_client();
        let down = super::super::tests::fake_spellbook(500).await;
        assert!(run_next(&pool, &http, &down, None).await.is_err());
        // Given up a month ago.
        sqlx::query("UPDATE precon_checks SET attempts = ?, last_attempt_at = '2026-01-01T00:00:00.000Z'").bind(MAX_ATTEMPTS).execute(&pool).await.unwrap();
        assert!(run_next(&pool, &http, &down, None).await.is_err());
        let attempts: i64 = sqlx::query_scalar("SELECT attempts FROM precon_checks").fetch_one(&pool).await.unwrap();
        assert_eq!(attempts, 1);
        // So the next try waits a minute, not another month.
        assert_eq!(run_next(&pool, &http, &down, None).await.unwrap(), Turn::Idle);
        sqlx::query("UPDATE precon_checks SET last_attempt_at = '2026-01-01T00:00:00.000Z'").execute(&pool).await.unwrap();
        assert!(run_next(&pool, &http, &down, None).await.is_err());
    }

    #[tokio::test]
    async fn a_persons_deck_that_fell_due_takes_the_turn() {
        let pool = crate::db::test_pool().await;
        precon(&pool, "riders-of-rohan", rohan()).await;
        sqlx::query("INSERT INTO users (id, email, display_name, created_at) VALUES ('u1', 'a@example.com', 'A', '2026-10-19T00:00:00Z')").execute(&pool).await.unwrap();
        let cards = vec![DeckCard { oracle_id: ROHAN.into(), name: "Éowyn, Shieldmaiden".into(), qty: 1, board: Board::Commander }];
        crate::decks::create_deck_with_cards(&pool, "u1", "Rohan", None, cards).await.unwrap();
        assert!(matches!(next_pending(&pool).await.unwrap(), Next::Due(_)));
        let pacer = Research::new(false, pool.clone());
        let url = super::super::tests::fake_spellbook(200).await;
        assert_eq!(run_next(&pool, &crate::routes::http_client(), &url, Some(&pacer)).await.unwrap(), Turn::Yielded);
        // Nothing was asked about the stock list, and the person's check still waits its turn.
        let stock: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM precon_checks").fetch_one(&pool).await.unwrap();
        assert_eq!(stock, 0);
        assert!(matches!(next_pending(&pool).await.unwrap(), Next::Due(_)));
    }

    #[tokio::test]
    async fn a_list_with_no_known_card_is_never_asked_about() {
        let pool = crate::db::test_pool().await;
        precon(&pool, "unknown", serde_json::json!([{ "name": "Not in the card data", "oracle_id": null, "qty": 1, "board": "commander" }])).await;
        let url = super::super::tests::fake_spellbook(200).await;
        assert_eq!(run_next(&pool, &crate::routes::http_client(), &url, None).await.unwrap(), Turn::Idle);
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM precon_checks").fetch_one(&pool).await.unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn due_follows_failures_and_the_long_rest() {
        let now = Utc::now();
        let days = |n: i64| Some(stamp_of(now - chrono::Duration::days(n)));
        assert!(due(None, now));
        assert!(!due(Some(&(days(1), 0, days(1))), now));
        // An answer stands, however old.
        assert!(!due(Some(&(days(400), 0, days(400))), now));
        // One failure a minute ago waits; one from an hour ago is due.
        assert!(!due(Some(&(None, 1, Some(stamp_of(now - chrono::Duration::seconds(10))))), now));
        assert!(due(Some(&(None, 1, Some(stamp_of(now - chrono::Duration::hours(1))))), now));
        // Given up: rests a month, then starts over.
        assert!(!due(Some(&(None, MAX_ATTEMPTS, days(2))), now));
        assert!(due(Some(&(None, MAX_ATTEMPTS, days(31))), now));
    }
}
