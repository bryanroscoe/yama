//! People with public decks (Bryan, 30 Dec 2026: "there needs to be an easier way to browse
//! public decks and to browse public users and find decks"): Browse's People list.
//!
//! Someone is listed here exactly when Browse lists a deck of theirs ([`LISTED`]): it names no
//! one Browse doesn't already name, and leaves with their last listed deck. It says their handle,
//! how many decks, when the newest was saved and a few of its commanders, nothing else about the
//! account.

use super::browse::Art;
use super::pages::art;
use super::*;

/// People on one page.
const PER_PAGE: i64 = 24;
/// Decks shown on a person's tile.
const DECKS_SHOWN: i64 = 4;

#[derive(Deserialize, Default)]
pub(super) struct Filter {
    /// Part of a handle, with or without the @.
    #[serde(default)]
    q: String,
    /// "decks" (most decks first), "name", or the newest deck first.
    #[serde(default)]
    sort: String,
    /// From 0.
    #[serde(default)]
    page: i64,
}

#[derive(Serialize)]
struct PersonDeck {
    token: String,
    name: String,
    commanders: Vec<String>,
    art: Option<Art>,
}

#[derive(Serialize)]
struct Person {
    handle: String,
    decks: i64,
    updated_at: String,
    newest: Vec<PersonDeck>,
}

#[derive(Serialize)]
struct People {
    people: Vec<Person>,
    page: i64,
    pages: i64,
    total: i64,
}

/// `GET /api/public/people`: no account is asked for or read.
pub(super) async fn list(State(st): State<AppState>, address: ClientAddress, headers: HeaderMap, axum::extract::Query(filter): axum::extract::Query<Filter>) -> AppResult<Response> {
    limit(&st, &address)?;
    Ok(fresh(&headers, serde_json::to_string(&people(&st.pool, &filter).await?).map_err(anyhow::Error::from)?, "application/json"))
}

async fn people(pool: &SqlitePool, filter: &Filter) -> AppResult<People> {
    browse::keep_faces(pool).await;
    // A handle is lower-case letters, digits, - and _ (`parse_handle`): `instr` needs no escaping.
    let q: String = filter.q.trim().trim_start_matches('@').to_lowercase().chars().take(30).collect();
    // Every part of this SQL is a constant; the search is bound.
    let from = format!(
        "FROM decks d JOIN users u ON u.id = d.owner_id JOIN deck_versions v ON v.id = d.current_version_id
           JOIN deck_version_faces f ON f.version_id = d.current_version_id
          WHERE {} AND (?1 = '' OR instr(u.handle, ?1) > 0)",
        browse::on_its_own()
    );
    let total: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT COUNT(DISTINCT u.id) {from}"))).bind(&q).fetch_one(pool).await?;
    let pages = ((total + PER_PAGE - 1) / PER_PAGE).max(1);
    let page = filter.page.clamp(0, pages - 1);
    let order = match filter.sort.as_str() {
        "decks" => "decks DESC, updated_at DESC, u.handle",
        "name" => "u.handle",
        _ => "updated_at DESC, u.handle",
    };
    let rows: Vec<(String, String, i64, String)> =
        sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT u.id, u.handle, COUNT(*) AS decks, MAX(v.created_at) AS updated_at {from} GROUP BY u.id ORDER BY {order} LIMIT ?2 OFFSET ?3")))
            .bind(&q)
            .bind(PER_PAGE)
            .bind(page * PER_PAGE)
            .fetch_all(pool)
            .await?;
    // The newest few decks of everyone on the page, in one query.
    type Newest = (String, String, String, String, Option<String>, Option<String>, Option<String>);
    let ids: Vec<&str> = rows.iter().map(|r| r.0.as_str()).collect();
    let newest: Vec<Newest> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT owner, token, name, commanders, art_url, art_artist, art_card FROM (
           SELECT u.id AS owner, d.share_token AS token, d.name, f.commanders, f.art_url, f.art_artist, f.art_card,
                  ROW_NUMBER() OVER (PARTITION BY u.id ORDER BY v.created_at DESC, d.id) AS nth
           {from} AND u.id IN (SELECT value FROM json_each(?2)))
          WHERE nth <= ?3 ORDER BY owner, nth"
    )))
    .bind("")
    .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
    .bind(DECKS_SHOWN)
    .fetch_all(pool)
    .await?;
    let mut shown: HashMap<String, Vec<PersonDeck>> = HashMap::new();
    for (owner, token, name, commanders, url, artist, card) in newest {
        shown.entry(owner).or_default().push(PersonDeck {
            token,
            name: public_text(&name, true),
            commanders: serde_json::from_str(&commanders).unwrap_or_default(),
            art: url.zip(card).and_then(|(url, card)| art(Some((url, artist, card)))),
        });
    }
    let people = rows.into_iter().map(|(id, handle, decks, updated_at)| Person { handle, decks, updated_at, newest: shown.remove(&id).unwrap_or_default() }).collect();
    Ok(People { people, page, pages, total })
}
