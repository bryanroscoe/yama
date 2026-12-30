//! Shared decks, profiles and collections, rendered without loading the private application.
//! Same stylesheet, notice and Content-Security-Policy as the public precon reference.
use super::pages::Shared;
use super::*;
use crate::public_page::{bracket_name, card_item, count, e, identity as pips, secure, stack_card, when};
use crate::public_precons::html::stylesheet;
use axum::extract::Query;
use std::fmt::Write;

/// A shared page that asks search engines not to index it: every shared page but a listed deck's.
pub(super) fn page(st: &AppState, path: &str, title: &str, description: &str, image: Option<&str>, body: &str) -> String {
    page_for(st, path, title, description, image, body, false)
}

/// With `index`, a page search engines may index: a deck that is listed publicly
/// (`sharing::LISTED`). It names its own address as the canonical one.
fn page_for(st: &AppState, path: &str, title: &str, description: &str, image: Option<&str>, body: &str, index: bool) -> String {
    let base = st.cfg.public_url.as_deref().map(|b| b.trim_end_matches('/'));
    let robots = match (index, base) {
        (false, _) => "<meta name=\"robots\" content=\"noindex\">".to_string(),
        (true, Some(b)) => format!("<link rel=\"canonical\" href=\"{}{}\">", e(b), e(path)),
        (true, None) => String::new(),
    };
    let url = base.map(|b| format!("<meta property=\"og:url\" content=\"{}{}\">", e(b), e(path))).unwrap_or_default();
    let og_image = image.map(|i| format!("<meta property=\"og:image\" content=\"{}\">", e(i))).unwrap_or_default();
    format!(
        r##"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#0b0c0e">{robots}<title>{title} | Yama</title><meta name="description" content="{description}"><meta property="og:title" content="{title}"><meta property="og:description" content="{description}"><meta property="og:type" content="website">{url}{og_image}<link rel="icon" href="/icon.svg"><link rel="preload" href="/precon-fonts/big-shoulders-display-latin-800-normal.woff2" as="font" type="font/woff2" crossorigin><link rel="stylesheet" href="{css}"><script defer src="/card-preview-v1.js"></script><script defer src="/share-copy-v1.js"></script></head><body class="public-precons public-shared">{header}<main id="content">{body}</main>{footer}</body></html>"##,
        title = e(title),
        description = e(description),
        css = stylesheet().1,
        header = crate::public_page::site_header(path),
        footer = crate::public_page::site_footer(path),
    )
}

pub(super) fn response(headers: &HeaderMap, body: String) -> Response {
    let mut res = fresh(headers, body, "text/html; charset=utf-8");
    secure(&mut res);
    res
}

pub(super) fn not_found(st: &AppState, what: &str) -> Response {
    let body = format!(
        "<section class=\"empty-state\"><h1>{what} not found</h1><p>It may be private now, or the link was reset. Ask whoever sent it for a new one.</p><p><a href=\"/\">Go to Yama</a></p></section>"
    );
    let mut res = (StatusCode::NOT_FOUND, axum::response::Html(page(st, "/", &format!("{what} not found"), "Nothing is shared here.", None, &body))).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res.headers_mut().insert("x-robots-tag", HeaderValue::from_static("noindex"));
    res
}

pub(super) fn credit(art: &Option<(String, Option<String>, String)>) -> String {
    art.as_ref()
        .map(|(_, artist, card)| format!("{}. Art by {}, © Wizards of the Coast.", e(card), e(artist.as_deref().unwrap_or("unknown"))))
        .unwrap_or_default()
}

/// The groups the deck page uses (packages/core/src/decklist.ts): the first matching type wins,
/// lands that are creatures read as lands, the front face decides.
fn group(c: &SharedCard) -> &'static str {
    match c.board {
        Board::Commander => return "Commander",
        Board::Side => return "Sideboard",
        Board::Main => {}
    }
    let t = c.type_line.as_deref().unwrap_or("").split(" // ").next().unwrap_or("");
    if t.contains("Land") {
        return "Lands";
    }
    for (g, word) in [
        ("Creatures", "Creature"),
        ("Planeswalkers", "Planeswalker"),
        ("Instants", "Instant"),
        ("Sorceries", "Sorcery"),
        ("Artifacts", "Artifact"),
        ("Enchantments", "Enchantment"),
        ("Battles", "Battle"),
    ] {
        if t.contains(word) {
            return g;
        }
    }
    "Other"
}
const GROUP_ORDER: [&str; 11] =
    ["Commander", "Creatures", "Planeswalkers", "Instants", "Sorceries", "Artifacts", "Enchantments", "Battles", "Lands", "Other", "Sideboard"];

pub(super) fn scryfall(name: &str) -> String {
    let mut u = url::Url::parse("https://scryfall.com/search").expect("constant URL");
    u.query_pairs_mut().append_pair("q", &format!("!\"{}\"", name.replace('"', "")));
    u.into()
}

fn by(sharer: &Sharer) -> String {
    match &sharer.handle {
        Some(h) => format!("Shared by <a href=\"/u/{0}\">@{0}</a>", e(h)),
        None => "Shared on Yama".into(),
    }
}

pub(super) async fn deck(State(st): State<AppState>, address: ClientAddress, headers: HeaderMap, Path(token): Path<String>) -> AppResult<Response> {
    limit(&st, &address)?;
    let d = match shared_deck(&st.pool, &token).await {
        Ok(d) => d,
        Err(AppError::NotFound(_)) => return Ok(not_found(&st, "Deck")),
        Err(err) => return Err(err),
    };
    let x = shared_details(&st.pool, &d).await?;
    let size: i64 = d.cards.iter().filter(|c| c.board != Board::Side).map(|c| c.qty).sum();
    let mut body = String::new();
    if let Some(h) = &d.sharer.handle {
        write!(body, "<a class=\"back-link\" href=\"/u/{0}\">← @{0}'s decks</a>", e(h)).unwrap();
    }
    body.push_str("<section class=\"public-art\">");
    if let Some((url, _, _)) = &d.art {
        write!(body, "<img src=\"{}\" alt=\"\" fetchpriority=\"high\"><div class=\"art-wash\"></div>", e(url)).unwrap();
    }
    write!(
        body,
        "<div class=\"art-heading\"><p class=\"eyebrow\">{}</p><h1>{}</h1><p>{}</p><div class=\"deck-meta\">{}<span>{size} cards</span>{}<span>Updated {}</span></div></div><p class=\"art-credit\">{}</p></section>",
        by(&d.sharer),
        e(&d.name),
        e(&if d.commanders.is_empty() { "No commander set".to_string() } else { d.commanders.join(" and ") }),
        pips(&d.color_identity),
        d.bracket.map(|b| format!("<span>Bracket {b}, {}, as its owner declares it</span>", bracket_name(b))).unwrap_or_default(),
        when(&d.updated_at),
        credit(&d.art),
    )
    .unwrap();
    if let Some(text) = &d.description {
        write!(body, "<section class=\"share-about\" aria-labelledby=\"about-head\"><h2 id=\"about-head\">About this deck</h2>{}</section>", description_html(text)).unwrap();
    }
    if d.configurations.len() > 1 {
        body.push_str("<nav class=\"share-configs\" aria-label=\"Configurations of this deck\"><span class=\"dim\">Configurations</span><ul>");
        for c in d.configurations.iter().filter(|c| c.current || !legacy_configuration(&c.label)) {
            if c.current {
                write!(body, "<li><a aria-current=\"page\" href=\"/d/{}\">{}</a></li>", e(&c.token), e(&c.label)).unwrap();
            } else {
                write!(body, "<li><a href=\"/d/{}\">{}</a></li>", e(&c.token), e(&c.label)).unwrap();
            }
        }
        body.push_str("</ul></nav>");
        let older: Vec<_> = d.configurations.iter().filter(|c| !c.current && legacy_configuration(&c.label)).collect();
        if !older.is_empty() {
            body.push_str("<details><summary>Older snapshots</summary><ul>");
            for c in older {
                write!(body, "<li><a href=\"/d/{}\">{}</a></li>", e(&c.token), e(&c.label)).unwrap();
            }
            body.push_str("</ul></details>");
        }
    }
    body.push_str("<div class=\"public-actions\">");
    for (i, (format, label)) in FORMATS.iter().enumerate() {
        write!(
            body,
            "<a class=\"button{}\" href=\"/d/{}/{format}.txt\" download>{}</a>",
            if i == 1 { " primary" } else { "" },
            e(&d.token),
            if *format == "names" { "Download names only".to_string() } else { format!("Download for {label}") }
        )
        .unwrap();
    }
    write!(body, "<a class=\"text-action\" href=\"/decks/import?shared={}\">Save a copy in Yama ↗</a></div>", e(&d.token)).unwrap();
    // The deck page's other export formats, folded away under the three most used.
    body.push_str("<details class=\"more-formats\"><summary>More formats</summary><p class=\"public-actions\">");
    for (format, label, ending, _) in FILE_FORMATS {
        write!(body, "<a class=\"button\" href=\"/d/{}/{format}.{ending}\" download>{label}</a>", e(&d.token)).unwrap();
    }
    body.push_str("</p></details>");

    // The status row, as on the deck page: legality, then the declared and suggested brackets.
    body.push_str("<div class=\"share-status\">");
    body.push_str(&crate::public_page::legality(&x.validation));
    if let Some(b) = d.bracket {
        write!(body, "<span class=\"pill\">Bracket {b} declared</span>").unwrap();
    }
    if let Some(r) = &x.check {
        let (value, _, _) = crate::public_page::suggestion(r);
        write!(body, "<a class=\"pill dashed\" href=\"#bracket-head\">Suggested {}</a>", e(&value.to_lowercase())).unwrap();
    }
    if let Some((run, key)) = &x.sim
        && x.sim_matches
        && let Some(v) = run.paired.as_ref().and_then(|p| p.variants.iter().find(|v| crate::lab::variant_state(&v.id, key) == x.sim_current))
    {
        write!(body, "<a class=\"pill\" href=\"#sim-head\">Simulated win rate {}</a>", crate::public_page::pct(v.win_rate)).unwrap();
    }
    body.push_str("</div>");

    // The list: stacks of card images or a list with thumbnails. The choice is two radio
    // buttons and CSS, so it works without script.
    write!(body, "<section class=\"list-section\"><div class=\"section-heading\"><div><p class=\"eyebrow\">{size} cards</p><h2>Decklist</h2></div></div>").unwrap();
    body.push_str(&card_views(&d.cards));
    write!(
        body,
        "<details><summary>Select the list to copy</summary><textarea readonly rows=\"14\" aria-label=\"Decklist, Moxfield format\">{}</textarea></details></section>",
        e(&export(&d.cards, "moxfield"))
    )
    .unwrap();

    // Everything else about the deck, under the cards, as on the deck page.
    body.push_str("<div class=\"share-more\">");
    body.push_str(&crate::public_page::bracket_panel(crate::public_page::Declared::Owner(d.bracket), x.check.as_ref(), x.game_changers.as_deref(), x.analysis.as_ref()));
    if let Some(a) = &x.analysis {
        body.push_str(&crate::public_page::analysis_panel(a));
    }
    if let Some(r) = &x.commander {
        body.push_str(&crate::public_page::commander_panel(r, ""));
    }
    body.push_str(&crate::public_page::reserved_panel(x.reserved_list.as_deref()));
    if let Some((run, key)) = &x.sim {
        body.push_str(&crate::public_page::sim_panel(run, key, &x.sim_states, x.sim_matches));
    }
    body.push_str(&crate::public_page::stats_panel(&x.stats));
    body.push_str(&crate::public_page::singles_panel(&x.printings, &x.singles));
    body.push_str("</div>");
    write!(body, "<p class=\"report-link\"><a href=\"/d/{}/report\" rel=\"nofollow\">Report this deck</a></p>", e(&d.token)).unwrap();
    let description = format!("{}{}, a Commander deck shared on Yama.", d.name, if d.commanders.is_empty() { String::new() } else { format!(" ({})", d.commanders.join(" and ")) });
    // A deck that is listed publicly may be indexed; every other shared deck asks not to be.
    let shared = Shared { path: &format!("/d/{token}"), title: &d.name, description: &description, image: d.art.as_ref().map(|a| a.0.as_str()), index: d.listed, body: &body };
    Ok(shared_response(&st, &headers, &shared).await)
}

/// A deck's page or a profile: the app's, with this page inside it for a visitor without
/// JavaScript (`pages.rs`), or this page alone from a server with no web build.
async fn shared_response(st: &AppState, headers: &HeaderMap, s: &Shared<'_>) -> Response {
    let mut res = match super::pages::in_app(st, s).await {
        Some(app) => {
            let mut res = fresh(headers, app, "text/html; charset=utf-8");
            // The app needs what the server's own pages do without (its Scryfall images, its
            // API, Google's sign-in), so only who may frame it is said here.
            res.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("frame-ancestors 'none'"));
            res.headers_mut().insert(header::REFERRER_POLICY, HeaderValue::from_static("strict-origin-when-cross-origin"));
            res
        }
        None => response(headers, page_for(st, s.path, s.title, s.description, s.image, s.body, s.index)),
    };
    if s.index {
        res.headers_mut().remove("x-robots-tag");
    }
    res
}

/// A deck's description as paragraphs: a blank line starts a new one, a single line break stays
/// a line break. Everything the owner typed is escaped first, so none of it is markup.
pub(super) fn description_html(text: &str) -> String {
    let mut out = String::new();
    for paragraph in text.split("\n\n").map(str::trim).filter(|p| !p.is_empty()) {
        out.push_str("<p>");
        out.push_str(&e(paragraph).replace('\n', "<br>"));
        out.push_str("</p>");
    }
    out
}

/// A list as the deck page shows it: stacks of card images or a list with thumbnails, picked with
/// two radio buttons and CSS, so it works without script. One per page (the radios have ids).
pub(super) fn card_views(cards: &[SharedCard]) -> String {
    let mut s = String::new();
    s.push_str("<input class=\"layout-pick\" type=\"radio\" name=\"layout\" id=\"layout-stacks\" checked><input class=\"layout-pick\" type=\"radio\" name=\"layout\" id=\"layout-list\"><div class=\"layout-toggle\" role=\"group\" aria-label=\"View\"><label for=\"layout-stacks\">Stacks</label><label for=\"layout-list\">List</label></div>");
    let groups: Vec<(&str, Vec<&SharedCard>)> = GROUP_ORDER
        .iter()
        .filter_map(|g| {
            let mut cards: Vec<&SharedCard> = cards.iter().filter(|c| group(c) == *g).collect();
            cards.sort_by(|a, b| a.cmc.total_cmp(&b.cmc).then_with(|| a.name.cmp(&b.name)));
            (!cards.is_empty()).then_some((*g, cards))
        })
        .collect();
    s.push_str("<div class=\"public-stacks\">");
    for (g, cards) in &groups {
        write!(s, "<section class=\"public-stack\" aria-label=\"{g}\"><h3>{g} <span class=\"dim\">{}</span></h3><div class=\"public-stack-cards\">", cards.iter().map(|c| c.qty).sum::<i64>()).unwrap();
        for c in cards {
            s.push_str(&stack_card(&c.name, c.image.as_deref(), &scryfall(&c.name), c.qty));
        }
        s.push_str("</div></section>");
    }
    s.push_str("</div><div class=\"public-list\">");
    for (g, cards) in &groups {
        write!(s, "<h3>{g} <span class=\"dim\">{}</span></h3><ul class=\"public-card-list\">", cards.iter().map(|c| c.qty).sum::<i64>()).unwrap();
        for c in cards {
            let printing = c
                .printing
                .as_ref()
                .map(|p| {
                    let finish = match p.finish.as_str() {
                        "foil" => ", foil",
                        "etched" => ", etched",
                        _ => "",
                    };
                    format!("{} {}{finish}", p.set_code.to_uppercase(), p.collector_number)
                })
                .unwrap_or_default();
            let small = match (c.type_line.as_deref(), printing.is_empty()) {
                (Some(t), false) => format!("{}. {}", e(t), e(&printing)),
                (Some(t), true) => e(t),
                (None, false) => e(&printing),
                (None, true) => "Card details on Scryfall".into(),
            };
            s.push_str(&card_item(&c.name, c.image.as_deref(), &scryfall(&c.name), c.qty, &small));
        }
        s.push_str("</ul>");
    }
    s.push_str("</div><p class=\"dim\">Images and card details from Scryfall.</p>");
    s
}

pub(super) async fn profile(State(st): State<AppState>, address: ClientAddress, headers: HeaderMap, Path(handle): Path<String>) -> AppResult<Response> {
    limit(&st, &address)?;
    let sharer = match sharer_by_handle(&st.pool, &handle).await {
        Ok(s) => s,
        Err(AppError::NotFound(_)) => return Ok(not_found(&st, "Profile")),
        Err(err) => return Err(err),
    };
    let h = sharer.handle.clone().unwrap_or_default();
    let decks = profile_decks(&st.pool, &sharer.id).await?;
    let mut body = format!(
        "<section class=\"share-profile-head\"><p class=\"eyebrow\">Commander decks on Yama</p><h1>@{}</h1><p class=\"dim\">{}</p></section>",
        e(&h),
        match decks.len() {
            0 => "No public decks yet.".to_string(),
            1 => "1 public deck.".to_string(),
            n => format!("{n} public decks."),
        }
    );
    if sharer.collection_public || sharer.wants_public {
        body.push_str("<div class=\"public-actions\">");
        if sharer.wants_public {
            write!(body, "<a class=\"button\" href=\"/u/{0}/wants\">What @{0} is looking for</a>", e(&h)).unwrap();
        }
        if sharer.collection_public {
            write!(body, "<a class=\"button\" href=\"/u/{0}/collection\">Browse @{0}'s collection</a>", e(&h)).unwrap();
        }
        write!(body, "<a class=\"text-action\" href=\"/sharing/compare/{}\">Compare with your collection ↗</a></div>", e(&h)).unwrap();
    }
    if !decks.is_empty() {
        body.push_str("<ul class=\"share-decks\">");
        for d in &decks {
            body.push_str("<li class=\"share-deck\">");
            write!(body, "<a class=\"share-deck-main\" href=\"/d/{}\">", e(&d.token)).unwrap();
            if let Some((url, _, _)) = &d.art {
                write!(body, "<img src=\"{}\" alt=\"\" loading=\"lazy\"><div class=\"art-wash\"></div>", e(url)).unwrap();
            }
            write!(
                body,
                "<span class=\"share-deck-copy\">{}<b>{}</b><span>{}</span><small>{} cards</small></span></a>",
                pips(&d.color_identity),
                e(&d.name),
                e(&if d.commanders.is_empty() { "No commander set".to_string() } else { d.commanders.join(" and ") }),
                d.card_count
            )
            .unwrap();
            if !d.configurations.is_empty() {
                // Every configuration in view, the main list first, as on the app's deck list.
                write!(body, "<nav class=\"share-deck-configs\" aria-label=\"Configurations of {}\"><ul><li><a href=\"/d/{}\">{}</a></li>", e(&d.name), e(&d.token), e(&d.label)).unwrap();
                for (token, label) in d.configurations.iter().filter(|(_, label)| !legacy_configuration(label)) {
                    write!(body, "<li><a href=\"/d/{}\">{}</a></li>", e(token), e(label)).unwrap();
                }
                body.push_str("</ul></nav>");
                let older: Vec<_> = d.configurations.iter().filter(|(_, label)| legacy_configuration(label)).collect();
                if !older.is_empty() {
                    body.push_str("<details class=\"share-older\"><summary>Older snapshots</summary><ul>");
                    for (token, label) in older {
                        write!(body, "<li><a href=\"/d/{}\">{}</a></li>", e(token), e(label)).unwrap();
                    }
                    body.push_str("</ul></details>");
                }
            }
            body.push_str("</li>");
        }
        body.push_str("</ul>");
        let credits: Vec<String> = decks.iter().filter(|d| d.art.is_some()).map(|d| credit(&d.art)).collect();
        if !credits.is_empty() {
            write!(body, "<details class=\"art-credits dim\"><summary>Art credits</summary><p>{}</p></details>", credits.join(" ")).unwrap();
        }
    }
    body.push_str(&super::research::profile_plans(&st.pool, &sharer.id).await?);
    body.push_str(&profile_prints(&st.pool, &sharer.id).await?);
    write!(body, "<p class=\"report-link\"><a href=\"/u/{}/report\" rel=\"nofollow\">Report this profile</a></p>", e(&h)).unwrap();
    let description = format!("@{h}'s Commander decks on Yama.");
    let image = decks.iter().find_map(|d| d.art.as_ref().map(|a| a.0.clone()));
    let shared = Shared { path: &format!("/u/{h}"), title: &format!("@{h}"), description: &description, image: image.as_deref(), index: false, body: &body };
    Ok(shared_response(&st, &headers, &shared).await)
}

/// The profile's public proxy sheets (print.rs): each opens in the app's print page, which
/// anyone may read and make a PDF from.
async fn profile_prints(pool: &SqlitePool, owner: &str) -> AppResult<String> {
    let rows = crate::print::profile_projects(pool, owner).await?;
    if rows.is_empty() {
        return Ok(String::new());
    }
    let mut s = String::from("<section class=\"share-notes\" aria-labelledby=\"prints-head\"><h2 id=\"prints-head\">Proxy sheets</h2><ul class=\"share-decks share-plans\">");
    for (token, name, copies, saved) in rows {
        write!(
            s,
            "<li class=\"share-deck\"><a class=\"share-deck-main\" href=\"/print/s/{}\"><span class=\"share-deck-copy\"><b>{}</b><span>{copies} {}</span><small>Saved {}</small></span></a></li>",
            e(&token),
            e(&public_text(&name, true)),
            if copies == 1 { "card" } else { "cards" },
            when(&saved)
        )
        .unwrap();
    }
    s.push_str("</ul></section>");
    Ok(s)
}

#[derive(Deserialize, Default)]
pub(super) struct CollectionQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    page: usize,
}

const PAGE: usize = 200;

pub(super) async fn collection(
    State(st): State<AppState>,
    address: ClientAddress,
    headers: HeaderMap,
    Path(handle): Path<String>,
    Query(query): Query<CollectionQuery>,
) -> AppResult<Response> {
    limit(&st, &address)?;
    // The search as the form allows it (200 characters), whatever the address says.
    let q: String = query.q.chars().take(200).collect();
    let (sharer, found) = match shared_collection_page(&st.pool, &handle, &q, query.page, PAGE).await {
        Ok(x) => x,
        Err(AppError::NotFound(_)) => return Ok(not_found(&st, "Collection")),
        Err(err) => return Err(err),
    };
    let h = sharer.handle.clone().unwrap_or_default();
    let (hits, copies, pages, at) = (&found.lines, found.copies, found.pages, found.page);
    let mut body = format!(
        "<a class=\"back-link\" href=\"/u/{0}\">← @{0}</a><section class=\"share-profile-head\"><p class=\"eyebrow\">Collection</p><h1>@{0}'s cards</h1><p class=\"dim\">{1} copies. Real cards only; proxies aren't listed.</p></section><div class=\"public-actions\"><a class=\"button primary\" href=\"/u/{0}/collection.txt\" download>Download as a list</a><a class=\"button\" href=\"/u/{0}/collection.csv\" download>Download CSV</a></div>",
        e(&h),
        count(copies)
    );
    write!(
        body,
        "<form class=\"public-filters\" method=\"get\" action=\"/u/{}/collection\" aria-label=\"Search the collection\"><label class=\"search\"><span class=\"sr-only\">Search</span><input type=\"search\" name=\"q\" value=\"{}\" maxlength=\"200\" placeholder=\"Search card names\"></label><button type=\"submit\" class=\"primary\">Search</button></form>",
        e(&h),
        e(&q)
    )
    .unwrap();
    if hits.is_empty() {
        body.push_str("<p class=\"dim\">No cards match.</p>");
    } else {
        // Phones drop the Finish and Condition columns; the finish then shows under the printing.
        body.push_str("<table class=\"share-collection share-owned\"><thead><tr><th scope=\"col\">Card</th><th scope=\"col\">Printing</th><th scope=\"col\">Finish</th><th scope=\"col\">Condition</th><th scope=\"col\" class=\"num\">Copies</th></tr></thead><tbody>");
        for l in hits {
            let finish = match l.finish.as_str() {
                "foil" => "Foil",
                "etched" => "Etched",
                _ => "Nonfoil",
            };
            let lang = if l.lang == "en" { String::new() } else { format!(", {}", e(&l.lang)) };
            write!(
                body,
                "<tr><td><a class=\"public-card-ref\" data-card-name=\"{0}\" data-card-image=\"{1}\" href=\"{2}\">{0}</a></td><td>{3} {4}<small class=\"dim\"> {5}</small><small class=\"share-finish\">{finish}{lang}</small></td><td>{finish}{lang}</td><td>{6}</td><td class=\"num\">{7}</td></tr>",
                e(&l.name),
                e(l.image.as_deref().filter(|u| u.starts_with("https://cards.scryfall.io/")).unwrap_or("")),
                e(&scryfall(&l.name)),
                e(&l.set_code.to_uppercase()),
                e(&l.collector_number),
                e(l.set_name.as_deref().unwrap_or("")),
                e(&l.condition),
                l.qty
            )
            .unwrap();
        }
        body.push_str("</tbody></table>");
        if pages > 1 {
            let link = |p: usize| {
                let mut u = format!("/u/{}/collection?page={p}", e(&h));
                if !q.is_empty() {
                    let enc: String = url::form_urlencoded::byte_serialize(q.as_bytes()).collect();
                    u.push_str(&format!("&amp;q={enc}"));
                }
                u
            };
            body.push_str("<nav class=\"pager\" aria-label=\"Pages\">");
            if at > 0 {
                write!(body, "<a href=\"{}\">Previous</a>", link(at - 1)).unwrap();
            }
            write!(body, "<span>Page {} of {pages}</span>", at + 1).unwrap();
            if at + 1 < pages {
                write!(body, "<a href=\"{}\">Next</a>", link(at + 1)).unwrap();
            }
            body.push_str("</nav>");
        }
    }
    let description = format!("@{h}'s Magic collection on Yama.");
    Ok(response(&headers, page(&st, &format!("/u/{h}/collection"), &format!("@{h}'s collection"), &description, None, &body)))
}
