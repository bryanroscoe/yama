//! A shared deck's page and a profile as the app draws them (Bryan, 30 Dec 2026: "I really want
//! the public commander pages to look a lot more like the private commander pages").
//!
//! The addresses stay `/d/<token>` and `/u/<handle>`, and the server still answers them
//! (`html.rs`): with the app's own page, whose head names the deck or the person (title,
//! description, link preview, canonical address or `noindex`) and which carries the page the
//! server writes itself in `<noscript>`, for a visitor or a crawler without JavaScript
//! ([`in_app`]). The app then asks for what the page shows from the two routes here.
//!
//! What they send is what the server's own pages show and no more: a deck's list, what is worked
//! out from it, and the text its owner wrote for it. Nothing here says what its owner owns, paid
//! or played: a printing taken from a shared collection reads as one the list names.

use super::browse::Art;
use super::*;
use crate::list_check::Printing;
use crate::public_page::e;
use std::path::Path as FilePath;

pub(super) fn art(a: Option<(String, Option<String>, String)>) -> Option<Art> {
    // An art crop is shown only with its artist.
    a.and_then(|(url, artist, card)| Some(Art { url, artist: artist?, card }))
}

#[derive(Serialize)]
struct Configuration {
    token: String,
    label: String,
    current: bool,
    /// An old snapshot ("Now", "After prints"): listed apart from the deck's configurations.
    legacy: bool,
}

/// One card, shaped like the deck page's entry without anything of an account's.
#[derive(Serialize)]
struct Entry {
    #[serde(flatten)]
    entry: DeckCard,
    card: Option<crate::cards::Card>,
    cheapest_usd: Option<f64>,
    cheapest_printing: Option<Printing>,
    printing: Option<PrintRef>,
    at_printings: Option<crate::deck_prices::LinePrice>,
    produced_mana: Option<String>,
}

#[derive(Serialize)]
struct DeckPage {
    token: String,
    name: String,
    /// Whose deck it is, when they picked a handle.
    handle: Option<String>,
    /// Listed publicly: in Browse and open to search engines ([`LISTED`]).
    listed: bool,
    /// As its owner declares it.
    bracket: Option<i64>,
    description: Option<String>,
    updated_at: String,
    configurations: Vec<Configuration>,
    cards: Vec<Entry>,
    validation: crate::decks::Validation,
    game_changers: Option<Vec<String>>,
    game_changers_as_of: Option<String>,
    reserved_list: Option<Vec<String>>,
    reserved_list_as_of: Option<String>,
    singles_value: crate::deck_prices::SinglesValue,
    printings_value: crate::deck_prices::PrintingsValue,
    /// The stored Commander Spellbook check; a visit never starts one.
    check: Option<crate::deck_checks::CheckResult>,
    analysis: Option<crate::analysis::DeckAnalysis>,
    commander_record: Option<crate::public_commanders::Record>,
    /// The deck's simulated games, when its owner shares them.
    simulated: Option<crate::public_page::SimView>,
}

/// A printing as this page may name it. "owned" is said to nobody but the owner.
fn unowned(mut p: PrintRef) -> PrintRef {
    if p.from == "owned" {
        p.from = "chosen";
    }
    p
}

/// `GET /api/public/decks/{token}/page`: everything a shared deck's page shows.
pub(super) async fn deck(State(st): State<AppState>, address: ClientAddress, headers: HeaderMap, Path(token): Path<String>) -> AppResult<Response> {
    limit(&st, &address)?;
    let d = shared_deck(&st.pool, &token).await?;
    let mut x = shared_details(&st.pool, &d).await?;
    let prices = crate::deck_prices::as_prices(&x.cheapest);
    let cards = d
        .list
        .iter()
        .zip(&d.cards)
        .map(|(line, shown)| {
            let id = &line.oracle_id;
            // The sideboard is outside the deck's value, as on the deck page.
            let price = x.cheapest.get(id).filter(|_| line.board != Board::Side);
            let mut at_printings = crate::deck_prices::line_price(line.qty, &line.board, id, &shown.pieces, &x.shown_prices, &prices);
            for p in at_printings.iter_mut().flat_map(|a| &mut a.printings) {
                p.piece.print = unowned(p.piece.print.clone());
            }
            Entry {
                entry: line.clone(),
                card: x.info.get(id).cloned(),
                cheapest_usd: price.map(|p| p.usd),
                cheapest_printing: price.map(Printing::from),
                printing: shown.printing.clone().map(unowned),
                at_printings,
                produced_mana: x.produced.get(id).cloned().flatten(),
            }
        })
        .collect();
    x.printings.listed_copies += std::mem::take(&mut x.printings.own_copies);
    let body = DeckPage {
        token: d.token,
        name: d.name,
        handle: d.sharer.handle,
        listed: d.listed,
        bracket: d.bracket,
        description: d.description,
        updated_at: d.updated_at,
        configurations: d.configurations.into_iter().map(|c| Configuration { legacy: !c.current && legacy_configuration(&c.label), token: c.token, label: c.label, current: c.current }).collect(),
        cards,
        validation: x.validation,
        game_changers: x.game_changers,
        game_changers_as_of: crate::cards::import::game_changers_date(&st.pool).await?,
        reserved_list: x.reserved_list,
        reserved_list_as_of: crate::cards::import::reserved_list_date(&st.pool).await?,
        singles_value: x.singles,
        printings_value: x.printings,
        check: x.check,
        analysis: x.analysis,
        commander_record: x.commander,
        simulated: x.sim.and_then(|(run, key)| crate::public_page::sim_view(&run, &key, &x.sim_states, x.sim_matches)),
    };
    Ok(fresh(&headers, serde_json::to_string(&body).map_err(anyhow::Error::from)?, "application/json"))
}

#[derive(Serialize)]
struct ProfileTile {
    token: String,
    name: String,
    commanders: Vec<String>,
    color_identity: String,
    art: Option<Art>,
    bracket: Option<i64>,
    card_count: i64,
    updated_at: String,
    /// What the main list is called among its configurations.
    label: String,
    configurations: Vec<Configuration>,
}

#[derive(Serialize)]
struct ProfilePlan {
    token: String,
    title: String,
    decks: i64,
    saved_at: String,
    art: Vec<Art>,
}

#[derive(Serialize)]
struct ProfileSheet {
    token: String,
    name: String,
    copies: i64,
    saved_at: String,
}

#[derive(Serialize)]
struct Profile {
    handle: String,
    decks: Vec<ProfileTile>,
    /// Their collection is shared (`/u/<handle>/collection`).
    collection: bool,
    /// They share the cards they are looking for (`/u/<handle>/wants`).
    wants: bool,
    plans: Vec<ProfilePlan>,
    proxy_sheets: Vec<ProfileSheet>,
}

/// `GET /api/public/people/{handle}`: everything a profile shows.
pub(super) async fn profile(State(st): State<AppState>, address: ClientAddress, headers: HeaderMap, Path(handle): Path<String>) -> AppResult<Response> {
    limit(&st, &address)?;
    let sharer = sharer_by_handle(&st.pool, &handle).await?;
    let decks = profile_decks(&st.pool, &sharer.id)
        .await?
        .into_iter()
        .map(|d| ProfileTile {
            token: d.token,
            name: d.name,
            commanders: d.commanders,
            color_identity: d.color_identity,
            art: art(d.art),
            bracket: d.bracket,
            card_count: d.card_count,
            updated_at: d.updated_at,
            label: d.label,
            configurations: d.configurations.into_iter().map(|(token, label)| Configuration { legacy: legacy_configuration(&label), token, label, current: false }).collect(),
        })
        .collect();
    let plans = super::research::public_plans(&st.pool, &sharer.id)
        .await?
        .into_iter()
        .map(|p| ProfilePlan { token: p.token, title: p.title, decks: p.decks, saved_at: p.saved, art: p.art.into_iter().filter_map(|a| art(Some(a))).collect() })
        .collect();
    let proxy_sheets = crate::print::profile_projects(&st.pool, &sharer.id)
        .await?
        .into_iter()
        .map(|(token, name, copies, saved_at)| ProfileSheet { token, name: public_text(&name, true), copies, saved_at })
        .collect();
    let body = Profile { handle: sharer.handle.unwrap_or_default(), decks, collection: sharer.collection_public, wants: sharer.wants_public, plans, proxy_sheets };
    Ok(fresh(&headers, serde_json::to_string(&body).map_err(anyhow::Error::from)?, "application/json"))
}

// ── the app's page at a shared address ─────────────────────────────────────

/// What a shared page says about itself in its head and without JavaScript.
pub(super) struct Shared<'a> {
    pub(super) path: &'a str,
    pub(super) title: &'a str,
    pub(super) description: &'a str,
    pub(super) image: Option<&'a str>,
    /// Search engines may index it: a deck that is listed publicly.
    pub(super) index: bool,
    /// The page the server writes, without the frame around it.
    pub(super) body: &'a str,
}

/// The built app's page for a shared address, or `None` where this server has no web build (the
/// API alone, tests), which answers with the server's own page instead. Read from disk each
/// time, like every other shell (`web_files.rs`).
pub(super) async fn in_app(st: &AppState, shared: &Shared<'_>) -> Option<String> {
    let dist = st.cfg.web_dist.as_deref()?;
    let index = read_index(dist).await?;
    Some(shell(&index, st.cfg.public_url.as_deref(), shared))
}

async fn read_index(dist: &FilePath) -> Option<String> {
    match tokio::fs::read_to_string(dist.join("index.html")).await {
        Ok(s) => Some(s),
        Err(err) => {
            tracing::warn!(error = %err, "the web app's page could not be read; answering with the server's own");
            None
        }
    }
}

/// The app's `index.html` with this page's title, description and link preview in its head and
/// the server's own page in `<noscript>`. Everything written in is escaped (`body` by whoever
/// built it), so none of it can end the element it is in.
fn shell(index: &str, public_url: Option<&str>, s: &Shared<'_>) -> String {
    let base = public_url.map(|b| b.trim_end_matches('/'));
    let mut head = format!("<title>{} | Yama</title><meta name=\"description\" content=\"{}\">", e(s.title), e(s.description));
    match (s.index, base) {
        (false, _) => head.push_str("<meta name=\"robots\" content=\"noindex\">"),
        (true, Some(b)) => head.push_str(&format!("<link rel=\"canonical\" href=\"{}{}\">", e(b), e(s.path))),
        (true, None) => {}
    }
    head.push_str(&format!("<meta property=\"og:title\" content=\"{}\"><meta property=\"og:description\" content=\"{}\"><meta property=\"og:type\" content=\"website\">", e(s.title), e(s.description)));
    if let Some(b) = base {
        head.push_str(&format!("<meta property=\"og:url\" content=\"{}{}\">", e(b), e(s.path)));
    }
    if let Some(i) = s.image {
        head.push_str(&format!("<meta property=\"og:image\" content=\"{}\">", e(i)));
    }
    let index = without(&without(index, "<title>", "</title>"), "<meta name=\"description\"", ">");
    let noscript = format!(
        "<noscript><link rel=\"stylesheet\" href=\"{}\"><div class=\"public-precons public-shared\">{}<main id=\"content\">{}</main>{}</div></noscript>",
        crate::public_precons::html::stylesheet().1,
        crate::public_page::site_header(s.path),
        s.body,
        crate::public_page::site_footer(s.path),
    );
    index.replacen("</head>", &format!("{head}</head>"), 1).replacen("<div id=\"root\"></div>", &format!("<div id=\"root\"></div>{noscript}"), 1)
}

/// `text` without its first `from … to`.
fn without(text: &str, from: &str, to: &str) -> String {
    let Some(start) = text.find(from) else { return text.to_string() };
    let Some(end) = text[start..].find(to) else { return text.to_string() };
    format!("{}{}", &text[..start], &text[start + end + to.len()..])
}

#[cfg(test)]
mod tests {
    use super::*;

    const INDEX: &str = "<!doctype html><html><head><title>Yama</title><meta name=\"description\" content=\"A free app\" /><script type=\"module\" src=\"/assets/a.js\"></script></head><body><div id=\"root\"></div></body></html>";

    fn shared(index: bool) -> Shared<'static> {
        Shared { path: "/d/abc", title: "Krenko </title><script>", description: "\"Goblins\"", image: Some("https://cards.scryfall.io/a.jpg"), index, body: "<h1>Krenko</h1>" }
    }

    #[test]
    fn the_app_page_names_the_deck_and_keeps_the_server_page_for_no_script() {
        let html = shell(INDEX, Some("https://yama.test/"), &shared(true));
        assert_eq!(html.matches("<title>").count(), 1, "{html}");
        assert!(html.contains("<title>Krenko &lt;/title&gt;&lt;script&gt; | Yama</title>"), "{html}");
        assert_eq!(html.matches("name=\"description\"").count(), 1, "{html}");
        assert!(html.contains("content=\"&quot;Goblins&quot;\""));
        assert!(html.contains("<link rel=\"canonical\" href=\"https://yama.test/d/abc\">"));
        assert!(html.contains("og:image"));
        assert!(!html.contains("noindex"));
        assert!(html.contains("src=\"/assets/a.js\""), "the app still loads");
        let (_, after) = html.split_once("<div id=\"root\"></div><noscript>").unwrap();
        assert!(after.contains("<main id=\"content\"><h1>Krenko</h1></main>"));
    }

    #[test]
    fn a_page_that_is_not_listed_asks_not_to_be_indexed() {
        let html = shell(INDEX, Some("https://yama.test"), &shared(false));
        assert!(html.contains("<meta name=\"robots\" content=\"noindex\">"));
        assert!(!html.contains("canonical"));
    }
}
