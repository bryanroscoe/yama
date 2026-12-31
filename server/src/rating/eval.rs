//! `yama-server card-rating-eval [--lists DIR] [--cedh FILE] [--json]`: the card rating's checks
//! (docs/card-rating.md, "Measured"), so a change to the formula ships with its before and after.
//! It rates every card in memory from the database it is pointed at, as `refresh` would today,
//! and writes nothing. Like every server command it first brings that database up to the
//! current schema, so point it at a copy.
//!
//! - The plan's familiar cards, with the rating the plan quoted beside today's.
//! - Each check: two groups of cards where one should be better, and how often a score puts a
//!   card of the better group above one of the other (0.5 is a coin flip), for the EDHREC rank,
//!   the rating, price alone and the rating without its price term.
//!   - Game Changers against the rest of EDHREC's top 5,000 (always).
//!   - From `--lists DIR` (commander-decks' `decks/compare`, files `<deck>-<step>-<kind>.txt`,
//!     step 1 the stock list, 4 Bracket 4, 5 Bracket 3, 6 Bracket 2): cards the plans add against
//!     cards they cut; cards added only for Bracket 4 against those added only for Bracket 2;
//!     stock cards the plans keep against stock cards no list keeps, nonland.
//!   - From `--cedh FILE` (a JSON object of card name to the share of cEDH decks able to run it
//!     that do; Yama stores no cEDH data): cards in 10% or more, and in 3% or more, against
//!     nonland cards in EDHREC's top 8,000 in under 1%.

use super::*;
use anyhow::Context;
use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;
use std::path::Path;

/// The plan's familiar cards and the rating it quoted (23 Nov 2026 data).
pub const PLAN_TABLE: [(&str, f64); 12] = [
    ("Rhystic Study", 100.0),
    ("Eladamri's Call", 89.0),
    ("Sol Ring", 89.0),
    ("Assassin's Trophy", 85.0),
    ("Culling the Weak", 83.0),
    ("Cultivate", 78.0),
    ("Command Tower", 75.0),
    ("Path of Ancestry", 67.8),
    ("Commander's Sphere", 67.0),
    ("Murder", 62.0),
    ("The Tabernacle at Pendrell Vale", 58.0),
    ("Batterskull", 54.0),
];

/// The plan's checks and the figures it reported for the EDHREC rank and the rating.
const PLAN_CHECKS: [(&str, f64, f64); 6] = [
    ("adds against cuts", 0.76, 0.88),
    ("Bracket 4 adds against Bracket 2 adds", 0.69, 0.87),
    ("kept stock against cut stock, nonland", 0.59, 0.63),
    ("Game Changers against the rest of the top 5,000", 0.76, 0.89),
    ("cEDH 10% or more against under 1%", 0.91, 0.93),
    ("cEDH 3% or more against under 1%", 0.81, 0.83),
];

#[derive(Debug, Serialize)]
pub struct Familiar {
    pub name: String,
    pub edhrec_rank: Option<i64>,
    pub price_usd: Option<f64>,
    pub rating: Option<f64>,
    pub plan: f64,
    pub tier: Option<String>,
    pub why: String,
}

#[derive(Debug, Serialize)]
pub struct Check {
    pub name: String,
    pub better: usize,
    pub other: usize,
    pub edhrec_rank: f64,
    pub rating: f64,
    /// The better of a card's rating and what it rates in its theme's decks.
    pub with_theme: f64,
    pub price_alone: f64,
    pub without_price: f64,
    pub plan_edhrec_rank: Option<f64>,
    pub plan_rating: Option<f64>,
}

#[derive(Debug, Serialize)]
pub struct Report {
    pub method: &'static str,
    pub as_of: String,
    pub color_source: String,
    pub color_games: u64,
    pub rows: usize,
    pub rated: usize,
    pub top: usize,
    pub strong: usize,
    pub playable: usize,
    pub provisional: usize,
    pub no_price: usize,
    pub new_cards: usize,
    pub looks_playable: usize,
    pub unranked: usize,
    pub prerelease: usize,
    pub familiar: Vec<Familiar>,
    pub checks: Vec<Check>,
    /// Cards with Scryfall role tags, and the estimate's checks.
    pub tagged_cards: usize,
    pub estimates: Vec<EstimateCheck>,
}

/// One card as the checks read it.
struct Scored {
    rank: Option<i64>,
    index: Option<f64>,
    with_theme: Option<f64>,
    usd: Option<f64>,
    without_price: Option<f64>,
    land: bool,
}

/// How often a card from `better` scores above one from `other`; ties count half.
pub fn auc(better: &[f64], other: &[f64]) -> f64 {
    if better.is_empty() || other.is_empty() {
        return f64::NAN;
    }
    let mut all: Vec<(f64, bool)> = better.iter().map(|v| (*v, true)).chain(other.iter().map(|v| (*v, false))).collect();
    all.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut rank_sum = 0.0;
    let mut i = 0;
    while i < all.len() {
        let mut j = i;
        while j + 1 < all.len() && all[j + 1].0 == all[i].0 {
            j += 1;
        }
        let mid = (i + j) as f64 / 2.0 + 1.0;
        rank_sum += mid * all[i..=j].iter().filter(|x| x.1).count() as f64;
        i = j + 1;
    }
    let (n1, n0) = (better.len() as f64, other.len() as f64);
    (rank_sum - n1 * (n1 + 1.0) / 2.0) / (n1 * n0)
}

/// A reference list's card names (`4 Sol Ring`, `1x Sol Ring`).
pub fn read_list(path: &Path) -> anyhow::Result<HashSet<String>> {
    let text = std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    Ok(text
        .lines()
        .filter_map(|l| {
            let l = l.trim();
            let digits = l.find(|c: char| !c.is_ascii_digit())?;
            if digits == 0 {
                return None;
            }
            let rest = l[digits..].strip_prefix('x').unwrap_or(&l[digits..]);
            rest.starts_with(char::is_whitespace).then(|| rest.trim().to_string())
        })
        .collect())
}

/// A folder of the plans' lists, by deck and then by step (`<deck>-<step>-<kind>.txt`).
pub fn plan_lists(dir: &Path) -> anyhow::Result<BTreeMap<String, BTreeMap<String, HashSet<String>>>> {
    let mut decks: BTreeMap<String, BTreeMap<String, HashSet<String>>> = BTreeMap::new();
    for entry in std::fs::read_dir(dir).with_context(|| format!("reading {}", dir.display()))? {
        let path = entry?.path();
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()).filter(|_| path.extension().is_some_and(|e| e == "txt")) else { continue };
        // <deck>-<step>-<kind>
        let parts: Vec<&str> = stem.split('-').collect();
        let Some(pos) = parts.iter().position(|p| p.len() == 1 && p.chars().all(|c| c.is_ascii_digit())) else { continue };
        if pos == 0 || pos + 1 >= parts.len() {
            continue;
        }
        decks.entry(parts[..pos].join("-")).or_default().insert(parts[pos].to_string(), read_list(&path)?);
    }
    Ok(decks)
}

/// The three sets from the plans' lists, as `labels.py` and `labels2.py` built them.
fn list_sets(dir: &Path) -> anyhow::Result<Vec<(String, Vec<String>, Vec<String>)>> {
    let decks = plan_lists(dir)?;
    const BASIC: [&str; 6] = ["Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes"];
    let empty = HashSet::new();
    let (mut ins, mut outs) = (HashSet::new(), HashSet::new());
    let (mut only4, mut only2, mut kept, mut cut) = (HashSet::new(), HashSet::new(), HashSet::new(), HashSet::new());
    for v in decks.values() {
        let stock = v.get("1");
        if let (Some(s), Some(t)) = (stock, v.get("4").or(v.get("3"))) {
            ins.extend(t.difference(s).cloned());
            outs.extend(s.difference(t).cloned());
        }
        if let (Some(s), Some(b4), Some(b2)) = (stock, v.get("4"), v.get("6")) {
            only4.extend(b4.difference(b2).filter(|c| !s.contains(*c)).cloned());
            only2.extend(b2.difference(b4).filter(|c| !s.contains(*c)).cloned());
            kept.extend(s.intersection(b4).cloned());
            let b3 = v.get("5").unwrap_or(&empty);
            cut.extend(s.iter().filter(|c| !b4.contains(*c) && !b2.contains(*c) && !b3.contains(*c)).cloned());
        }
    }
    let minus = |a: &HashSet<String>, b: &HashSet<String>| -> Vec<String> {
        let mut v: Vec<String> = a.iter().filter(|c| !b.contains(*c) && !BASIC.contains(&c.as_str())).cloned().collect();
        v.sort();
        v
    };
    Ok(vec![
        ("adds against cuts".into(), minus(&ins, &outs), minus(&outs, &ins)),
        ("Bracket 4 adds against Bracket 2 adds".into(), minus(&only4, &only2), minus(&only2, &only4)),
        ("kept stock against cut stock, nonland".into(), minus(&kept, &cut), minus(&cut, &kept)),
    ])
}

pub async fn cli(pool: &SqlitePool, args: &[String]) -> anyhow::Result<()> {
    let flag = |name: &str| args.iter().position(|a| a == name).map(|i| args.get(i + 1).with_context(|| format!("{name} takes a value"))).transpose();
    let lists = flag("--lists")?.map(Path::new);
    let cedh: Option<HashMap<String, f64>> = match flag("--cedh")? {
        Some(f) => Some(serde_json::from_str(&std::fs::read_to_string(f).with_context(|| format!("reading {f}"))?)?),
        None => None,
    };
    let report = run(pool, lists, cedh.as_ref()).await?;
    if args.iter().any(|a| a == "--json") {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        print!("{}", text(&report));
    }
    Ok(())
}

pub async fn run(pool: &SqlitePool, lists: Option<&Path>, cedh: Option<&HashMap<String, f64>>) -> anyhow::Result<Report> {
    let today = chrono::Utc::now().date_naive();
    let facts = load_facts(pool).await?;
    let tags = load_tags(pool).await?;
    let shares = color_shares(pool).await;
    let rows = compute(&facts, &shares, &tags, today, &crate::util::now());
    let gc: HashSet<String> = sqlx::query_scalar("SELECT oracle_id FROM cards WHERE game_changer = 1").fetch_all(pool).await?.into_iter().collect();

    let by_id: HashMap<&str, &Row> = rows.iter().map(|r| (r.oracle_id.as_str(), r)).collect();
    let mut by_name: HashMap<String, Scored> = HashMap::new();
    for f in &facts {
        let row = by_id.get(f.oracle_id.as_str());
        let index = row.and_then(|r| Some(r.play_term? + r.price_term? + r.combo_term? + r.precon_term? + r.land_term?));
        // The theme rating is kept on the 0 to 100 scale; back onto the index it is compared with.
        let with_theme = index.map(|x| row.and_then(|r| r.theme_rating).map_or(x, |t| x.max((t - 94.0) / 20.0)));
        let without_price = row.and_then(|r| Some(r.play_term? + r.combo_term? + r.precon_term? + r.land_term?));
        let scored = || Scored { rank: f.rank, index, with_theme, usd: f.usd, without_price, land: f.is_land() };
        by_name.insert(f.name.clone(), scored());
        if let Some(front) = f.name.split(" // ").next().filter(|n| *n != f.name) {
            by_name.entry(front.to_string()).or_insert_with(scored);
        }
    }

    let mut sets: Vec<(String, Vec<String>, Vec<String>)> = Vec::new();
    if let Some(dir) = lists {
        sets.extend(list_sets(dir)?);
    }
    let legal: Vec<(&Facts, &Row)> = facts.iter().filter_map(|f| by_id.get(f.oracle_id.as_str()).map(|r| (f, *r))).filter(|(f, _)| f.rank.is_some()).collect();
    let names = |keep: &dyn Fn(&Facts) -> bool| -> Vec<String> { legal.iter().filter(|(f, _)| keep(f)).map(|(f, _)| f.name.clone()).collect() };
    sets.push((
        "Game Changers against the rest of the top 5,000".into(),
        names(&|f| gc.contains(&f.oracle_id)),
        names(&|f| !gc.contains(&f.oracle_id) && f.rank.is_some_and(|r| r <= 5000)),
    ));
    if let Some(cedh) = cedh {
        let share = |f: &Facts| cedh.get(&f.name).or_else(|| cedh.get(f.name.split(" // ").next().unwrap_or(""))).copied().unwrap_or(0.0);
        let rest = names(&|f| !f.is_land() && share(f) < 0.01 && f.rank.is_some_and(|r| r <= 8000));
        sets.push(("cEDH 10% or more against under 1%".into(), names(&|f| !f.is_land() && share(f) >= 0.10), rest.clone()));
        sets.push(("cEDH 3% or more against under 1%".into(), names(&|f| !f.is_land() && share(f) >= 0.03), rest));
    }

    let mut checks = Vec::new();
    for (name, better, other) in sets {
        let pick = |names: &[String], key: &dyn Fn(&Scored) -> f64| -> Vec<f64> { names.iter().filter_map(|n| by_name.get(n)).map(key).collect() };
        let nonland_only = name.ends_with("nonland");
        let keep = |names: &[String]| -> Vec<String> { names.iter().filter(|n| !nonland_only || by_name.get(*n).is_some_and(|s| !s.land)).cloned().collect() };
        let (better, other) = (keep(&better), keep(&other));
        let score = |key: &dyn Fn(&Scored) -> f64| auc(&pick(&better, key), &pick(&other, key));
        let plan = PLAN_CHECKS.iter().find(|(n, ..)| *n == name);
        checks.push(Check {
            better: pick(&better, &|_| 0.0).len(),
            other: pick(&other, &|_| 0.0).len(),
            edhrec_rank: score(&|s| s.rank.map_or(-1e9, |r| -(r as f64))),
            rating: score(&|s| s.index.unwrap_or(-9.0)),
            with_theme: score(&|s| s.with_theme.unwrap_or(-9.0)),
            price_alone: score(&|s| s.usd.unwrap_or(0.0)),
            without_price: score(&|s| s.without_price.unwrap_or(-9.0)),
            plan_edhrec_rank: plan.map(|p| p.1),
            plan_rating: plan.map(|p| p.2),
            name,
        });
    }

    let familiar = PLAN_TABLE
        .iter()
        .map(|(name, plan)| {
            let f = facts.iter().find(|f| f.name == *name);
            let row = f.and_then(|f| by_id.get(f.oracle_id.as_str()));
            Familiar {
                name: name.to_string(),
                edhrec_rank: f.and_then(|f| f.rank),
                price_usd: f.and_then(|f| f.usd),
                rating: row.and_then(|r| r.rating),
                plan: *plan,
                tier: row.and_then(|r| r.tier.clone()),
                why: row.map(|r| r.why.clone()).unwrap_or_default(),
            }
        })
        .collect();

    let estimates = estimate_checks(&facts, &rows, &tags, today);

    let count = |f: &dyn Fn(&Row) -> bool| rows.iter().filter(|r| f(r)).count();
    Ok(Report {
        method: METHOD,
        as_of: today.format("%Y-%m-%d").to_string(),
        color_games: shares.total(),
        color_source: shares.source.clone(),
        rows: rows.len(),
        rated: count(&|r| r.rating.is_some()),
        top: count(&|r| r.tier.as_deref() == Some("top")),
        strong: count(&|r| r.tier.as_deref() == Some("strong")),
        playable: count(&|r| r.tier.as_deref() == Some("playable")),
        provisional: count(&|r| r.provisional),
        no_price: count(&|r| r.rating.is_some() && r.price_usd.is_none()),
        new_cards: count(&|r| r.status == "new"),
        looks_playable: count(&|r| r.looks_playable),
        unranked: count(&|r| r.status == "unranked"),
        prerelease: count(&|r| r.status == "prerelease"),
        familiar,
        checks,
        tagged_cards: tags.len(),
        estimates,
    })
}

/// One check of the look-alike estimate: how its parts rank cards against their own rating
/// (Spearman), and how often a Playable card scores above one that isn't.
#[derive(Debug, Serialize)]
pub struct EstimateCheck {
    pub name: String,
    pub cards: usize,
    pub playable: usize,
    pub kind: (f64, f64),
    pub lookalikes: (f64, f64),
    pub estimate: (f64, f64),
}

/// Rank correlation, ties at their average rank.
pub fn spearman(xs: &[f64], ys: &[f64]) -> f64 {
    fn ranks(v: &[f64]) -> Vec<f64> {
        let mut o: Vec<usize> = (0..v.len()).collect();
        o.sort_by(|a, b| v[*a].total_cmp(&v[*b]));
        let mut r = vec![0.0; v.len()];
        let mut i = 0;
        while i < o.len() {
            let mut j = i;
            while j + 1 < o.len() && v[o[j + 1]] == v[o[i]] {
                j += 1;
            }
            for k in i..=j {
                r[o[k]] = (i + j) as f64 / 2.0;
            }
            i = j + 1;
        }
        r
    }
    let (a, b) = (ranks(xs), ranks(ys));
    let n = a.len() as f64;
    if n < 2.0 {
        return f64::NAN;
    }
    let (ma, mb) = (a.iter().sum::<f64>() / n, b.iter().sum::<f64>() / n);
    let cov: f64 = a.iter().zip(&b).map(|(x, y)| (x - ma) * (y - mb)).sum();
    let va: f64 = a.iter().map(|x| (x - ma).powi(2)).sum();
    let vb: f64 = b.iter().map(|y| (y - mb).powi(2)).sum();
    cov / (va * vb).sqrt()
}

/// The plan's two checks of the estimate ("The estimate", "Measured"), as of `today`:
/// A, every fourth established card (first printed two years or more ago) rated from the other
/// established cards; B, cards first printed 6 to 18 months ago, rated only from cards printed two
/// years or more ago, as on their release day. The answer is each card's own rating today.
fn estimate_checks(facts: &[Facts], rows: &[Row], tags: &HashMap<String, Vec<String>>, today: chrono::NaiveDate) -> Vec<EstimateCheck> {
    use super::estimate::{ESTABLISHED_DAYS, Kinds, NEIGHBOURS, estimate, lookalikes};
    let index: HashMap<&str, f64> = rows.iter().filter(|r| r.status == "rated").filter_map(|r| Some((r.oracle_id.as_str(), r.index()?))).collect();
    let pool: Vec<Facts> = facts.iter().filter(|f| index.contains_key(f.oracle_id.as_str()) && f.first.is_some()).cloned().collect();
    if pool.is_empty() {
        return vec![];
    }
    let ix: Vec<f64> = pool.iter().map(|f| index[f.oracle_id.as_str()]).collect();
    let est_by = today - chrono::Duration::days(ESTABLISHED_DAYS);
    let established: Vec<bool> = pool.iter().map(|f| f.first.is_some_and(|d| d <= est_by)).collect();
    let near = alike::Alike::new(&pool, tags);
    let Some(kinds) = Kinds::new(pool.iter().zip(&ix).zip(&established).filter(|(_, e)| **e).map(|((f, x), _)| (f, *x))) else { return vec![] };
    let mut a: Vec<usize> = (0..pool.len()).filter(|i| established[*i]).collect();
    a.sort_by(|x, y| pool[*x].oracle_id.cmp(&pool[*y].oracle_id));
    let a: Vec<usize> = a.into_iter().step_by(4).collect();
    let (from, to) = (today - chrono::Duration::days(548), today - chrono::Duration::days(183));
    let b: Vec<usize> = (0..pool.len()).filter(|i| pool[*i].first.is_some_and(|d| d >= from && d <= to)).collect();
    // A card in check A is established itself: its kind's average leaves it out, as its
    // look-alikes do, so it is rated only from the other established cards (the prototype's
    // check.py let it count in its kind, which flattered A a little).
    let run = |name: &str, targets: &[usize]| {
        let (mut k, mut l, mut e, mut y) = (vec![], vec![], vec![], vec![]);
        for &i in targets {
            let nb = near.closest(i, NEIGHBOURS, &|o| established[o]);
            let kind = if established[i] { kinds.without(&pool[i], ix[i]) } else { kinds.of(&pool[i]) };
            let get = |o: usize| ix[o];
            k.push(kind);
            l.push(lookalikes(&nb, &get, kind));
            e.push(estimate(&nb, &get, kind));
            y.push(ix[i]);
        }
        let playable: Vec<bool> = y.iter().map(|v| rating_of(*v) >= PLAYABLE).collect();
        let score = |xs: &[f64]| {
            let (pos, neg): (Vec<f64>, Vec<f64>) = (xs.iter().zip(&playable).filter(|(_, p)| **p).map(|(x, _)| *x).collect(), xs.iter().zip(&playable).filter(|(_, p)| !**p).map(|(x, _)| *x).collect());
            (spearman(xs, &y), auc(&pos, &neg))
        };
        EstimateCheck { name: name.into(), cards: targets.len(), playable: playable.iter().filter(|p| **p).count(), kind: score(&k), lookalikes: score(&l), estimate: score(&e) }
    };
    vec![
        run("A. every fourth established card, rated from the others", &a),
        run("B. first printed 6 to 18 months ago, rated from cards two years older", &b),
    ]
}

fn money(v: Option<f64>) -> String {
    v.map(|p| format!("${p:.2}")).unwrap_or_else(|| "no price".into())
}

pub fn text(r: &Report) -> String {
    let mut s = String::new();
    let _ = writeln!(
        s,
        "Card rating {}, as of {}: {} cards rated (Top {}, Strong {}, Playable {}); {} provisional (under six months); {} with no price.",
        r.method,
        r.as_of,
        thousands(r.rated as i64),
        thousands(r.top as i64),
        thousands(r.strong as i64),
        thousands(r.playable as i64),
        thousands(r.provisional as i64),
        r.no_price
    );
    let _ = writeln!(s, "New cards (under 16 weeks, rank read for its age): {}, {} Looks playable; {} out but unranked; {} not out yet.", r.new_cards, r.looks_playable, r.unranked, r.prerelease);
    let _ = writeln!(s, "Color share from {} ({} games).\n", r.color_source, thousands(r.color_games as i64));
    let _ = writeln!(s, "| Card | EDHREC rank | Price | Rating | Plan (23 Nov) | Tier | Why |\n|---|---|---|---|---|---|---|");
    for f in &r.familiar {
        let _ = writeln!(
            s,
            "| {} | {} | {} | {} | {} | {} | {} |",
            f.name,
            f.edhrec_rank.map(thousands).unwrap_or_else(|| "none".into()),
            money(f.price_usd),
            f.rating.map(|v| format!("{v:.1}")).unwrap_or_else(|| "none".into()),
            f.plan,
            f.tier.as_deref().unwrap_or("none"),
            f.why
        );
    }
    let _ = writeln!(s, "\nHow often a card from the better group scores above one from the other (0.5 is a coin flip):\n");
    let _ = writeln!(s, "| Check | Cards | EDHREC rank | Rating | With its theme | Price alone | Rating without price | Plan: rank, rating |\n|---|---|---|---|---|---|---|---|");
    for c in &r.checks {
        let plan = match (c.plan_edhrec_rank, c.plan_rating) {
            (Some(a), Some(b)) => format!("{a:.2}, {b:.2}"),
            _ => String::new(),
        };
        let _ = writeln!(s, "| {} | {} / {} | {:.3} | {:.3} | {:.3} | {:.3} | {:.3} | {plan} |", c.name, c.better, c.other, c.edhrec_rank, c.rating, c.with_theme, c.price_alone, c.without_price);
    }
    if !r.estimates.is_empty() {
        let _ = writeln!(
            s,
            "\nThe look-alike estimate ({} cards with role tags): rank correlation with each card's rating, then how often a Playable card scores above one that isn't. The plan's on B: kind 0.60, 0.80; look-alikes 0.64, 0.82; estimate 0.70, 0.85.\n",
            thousands(r.tagged_cards as i64)
        );
        let _ = writeln!(s, "| Check | Cards (Playable) | Its kind | Look-alikes | Estimate |\n|---|---|---|---|---|");
        for c in &r.estimates {
            let f = |(a, b): (f64, f64)| format!("{a:.2}, {b:.2}");
            let _ = writeln!(s, "| {} | {} ({}) | {} | {} | {} |", c.name, thousands(c.cards as i64), thousands(c.playable as i64), f(c.kind), f(c.lookalikes), f(c.estimate));
        }
    }
    if r.checks.len() < 4 {
        let _ = writeln!(s, "\n(Pass --lists DIR for the plans' checks and --cedh FILE for the cEDH ones.)");
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auc_counts_ties_as_half() {
        assert_eq!(auc(&[2.0, 3.0], &[1.0]), 1.0);
        assert_eq!(auc(&[1.0], &[2.0]), 0.0);
        assert_eq!(auc(&[1.0], &[1.0]), 0.5);
        assert_eq!(auc(&[1.0, 3.0], &[2.0]), 0.5);
    }

    #[test]
    fn reads_the_plans_lists() {
        let dir = std::env::temp_dir().join(format!("yama-rating-eval-{}", crate::util::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let write = |n: &str, cards: &[&str]| std::fs::write(dir.join(n), cards.iter().map(|c| format!("1 {c}\n")).collect::<String>()).unwrap();
        write("ahoy-mateys-1-stock.txt", &["Sol Ring", "Bad Card", "Kept Card", "Island", "Cut Land"]);
        write("ahoy-mateys-4-proposed-bracket-4.txt", &["Sol Ring", "Mana Drain", "Kept Card", "Island"]);
        write("ahoy-mateys-5-proposed-bracket-3.txt", &["Sol Ring", "Kept Card"]);
        write("ahoy-mateys-6-proposed-bracket-2.txt", &["Sol Ring", "Cultivate", "Kept Card"]);
        let sets = list_sets(&dir).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(sets[0].1, vec!["Mana Drain".to_string()]);
        assert_eq!(sets[0].2, vec!["Bad Card".to_string(), "Cut Land".to_string()]);
        assert_eq!(sets[1], ("Bracket 4 adds against Bracket 2 adds".into(), vec!["Mana Drain".into()], vec!["Cultivate".into()]));
        assert_eq!(sets[2].1, vec!["Kept Card".to_string(), "Sol Ring".to_string()]);
        assert_eq!(sets[2].2, vec!["Bad Card".to_string(), "Cut Land".to_string()]);
    }
}
