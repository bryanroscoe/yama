//! Deck commands for the server's command line (`main.rs`): `import-decks` and `deck archive` /
//! `deck rename` / `deck configure`. They fix up someone's decks from the server, so
//! they match deck names the way people type them (any case) and refuse a name that fits two decks.

use super::{Board, ConfigurationStart, DeckCard, create_deck_with_cards, find_by_name, insert_version, load_version_cards};
use crate::deck_import::{DeckPrint, ReadList, read_list, save_prints, save_prints_in};
use anyhow::{Context, bail};
use sqlx::SqlitePool;
use std::collections::{BTreeMap, HashMap};
use std::fmt::Write;

/// The account for `email`, which must have signed in once.
pub async fn owner_id(db: impl sqlx::SqliteExecutor<'_>, email: &str) -> anyhow::Result<String> {
    let id: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE email = lower(trim(?))").bind(email).fetch_optional(db).await?;
    id.with_context(|| format!("no user {email}; sign in once first"))
}

/// The live deck called `name` (any case), or a message saying why there isn't exactly one.
pub async fn deck_id(db: impl sqlx::SqliteExecutor<'_>, owner: &str, name: &str) -> anyhow::Result<(String, String)> {
    match find_by_name(db, owner, name).await.map_err(|e| anyhow::anyhow!("{e}"))? {
        Some(hit) => Ok(hit),
        None => bail!("no deck called {name:?} (archived decks don't count)"),
    }
}

/// What `import-decks` did with one file.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Created { cards: i64 },
    /// `--update`: a new version of `deck` (its name as saved). `printings` counts the printings
    /// saved with it.
    Updated { deck: String, added: i64, removed: i64, printings: usize },
    /// `--update`: the same cards as the deck's current version (no new version). Printings the
    /// file names are still kept.
    Unchanged { deck: String, printings: usize },
    /// Without `--update`, a live deck already has exactly this name.
    Skipped,
    /// `--update`, and two live decks have the name (any case).
    Ambiguous(String),
    Empty,
}

/// `import-decks DIR --owner EMAIL [--update]`: every `.txt` list in `dir`, named after its file
/// (`Riders_of_Rohan.txt` is "Riders of Rohan"). Lists are read as the web import reads them, with
/// the printings they name (`deck_import::read_list`).
///
/// Without `update` a file whose name is already a live deck's (exactly, as before 2026-10-23) is
/// skipped. With `update` a file whose name matches a live deck's in any case becomes a new
/// version of it, unless the cards are the same; a file matching none makes a new deck.
pub async fn import_dir(pool: &SqlitePool, dir: &std::path::Path, owner_email: &str, update: bool) -> anyhow::Result<Vec<(String, Outcome)>> {
    let owner = owner_id(pool, owner_email).await?;
    let mut paths: Vec<_> = std::fs::read_dir(dir)?.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.extension().is_some_and(|x| x == "txt")).collect();
    paths.sort();
    let mut out = Vec::new();
    for path in paths {
        let name = path.file_stem().unwrap().to_string_lossy().replace('_', " ");
        let text = std::fs::read_to_string(&path)?;
        let file_name = path.file_name().map(|f| f.to_string_lossy().to_string());
        let outcome = import_one(pool, &owner, &name, &text, file_name.as_deref(), update).await?;
        print_outcome(&name, &outcome);
        out.push((name, outcome));
    }
    Ok(out)
}

async fn import_one(pool: &SqlitePool, owner: &str, name: &str, text: &str, file_name: Option<&str>, update: bool) -> anyhow::Result<Outcome> {
    let target = if update {
        match find_by_name(pool, owner, name).await {
            Ok(hit) => hit,
            Err(e) => return Ok(Outcome::Ambiguous(e.to_string())),
        }
    } else {
        let exists: Option<String> = sqlx::query_scalar("SELECT id FROM decks WHERE owner_id = ? AND name = ? AND archived = 0")
            .bind(owner)
            .bind(name)
            .fetch_optional(pool)
            .await?;
        if exists.is_some() {
            return Ok(Outcome::Skipped);
        }
        None
    };
    let Some(list) = read_list(pool, text, file_name).await.map_err(|e| anyhow::anyhow!("{e}"))?.into_iter().next() else {
        return Ok(Outcome::Empty);
    };
    if list.cards.is_empty() {
        return Ok(Outcome::Empty);
    }
    if !list.unknown.is_empty() {
        println!("  {name}: no card matches {} (left out)", list.unknown.join(", "));
    }
    let Some((deck_id, deck)) = target else {
        let cards = list.cards.iter().map(|c| c.qty).sum();
        let id = create_deck_with_cards(pool, owner, name, Some("commander-decks"), list.cards).await.map_err(|e| anyhow::anyhow!("{e}"))?;
        save_prints(pool, &id, &list.prints).await.map_err(|e| anyhow::anyhow!("{e}"))?;
        return Ok(Outcome::Created { cards });
    };
    let current: Option<String> = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&deck_id).fetch_one(pool).await?;
    let old = match &current {
        Some(v) => load_version_cards(pool, v).await.map_err(|e| anyhow::anyhow!("{e}"))?,
        None => vec![],
    };
    let (added, removed) = changes(&old, &list.cards);
    save_prints(pool, &deck_id, &list.prints).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    if added == 0 && removed == 0 && current.is_some() {
        return Ok(Outcome::Unchanged { deck, printings: list.prints.len() });
    }
    let note = format!("updated from {}", file_name.unwrap_or("a file"));
    insert_version(pool, &deck_id, &list.cards, Some(&note)).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    Ok(Outcome::Updated { deck, added, removed, printings: list.prints.len() })
}

/// Copies going in and out between two lists, by card and board (a new commander counts).
pub fn changes(old: &[DeckCard], new: &[DeckCard]) -> (i64, i64) {
    let tally = |cards: &[DeckCard]| {
        let mut m: BTreeMap<(String, String), i64> = BTreeMap::new();
        for c in cards {
            let board = match c.board {
                Board::Commander => "commander",
                Board::Main => "main",
                Board::Side => "side",
            };
            *m.entry((board.to_string(), c.oracle_id.clone())).or_insert(0) += c.qty;
        }
        m
    };
    let (before, after) = (tally(old), tally(new));
    let added = after.iter().map(|(k, n)| (n - before.get(k).copied().unwrap_or(0)).max(0)).sum();
    let removed = before.iter().map(|(k, n)| (n - after.get(k).copied().unwrap_or(0)).max(0)).sum();
    (added, removed)
}

fn print_outcome(name: &str, o: &Outcome) {
    match o {
        Outcome::Created { cards } => println!("imported {name}: {cards} cards"),
        Outcome::Updated { deck, added, removed, printings } => {
            println!("updated {deck} (from {name}): new version, {added} in, {removed} out, {printings} printings kept")
        }
        Outcome::Unchanged { deck, printings } => println!("unchanged {deck} (from {name}): same cards, no new version ({printings} printings kept)"),
        Outcome::Skipped => println!("skip {name}: already imported (--update makes a new version)"),
        Outcome::Ambiguous(why) => println!("skip {name}: {why}"),
        Outcome::Empty => println!("skip {name}: no cards in the file"),
    }
}

/// `deck archive --owner EMAIL --deck NAME`.
pub async fn archive(pool: &SqlitePool, owner_email: &str, deck: &str) -> anyhow::Result<String> {
    let owner = owner_id(pool, owner_email).await?;
    let (id, name) = deck_id(pool, &owner, deck).await?;
    super::archive(pool, &owner, &id).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    Ok(format!("archived {name} ({id}); its versions and games stay"))
}

/// `deck rename --owner EMAIL --deck NAME --to NEW`. Refuses a new name another live deck has,
/// so later commands can still tell them apart.
pub async fn rename(pool: &SqlitePool, owner_email: &str, deck: &str, to: &str) -> anyhow::Result<String> {
    let owner = owner_id(pool, owner_email).await?;
    let (id, name) = deck_id(pool, &owner, deck).await?;
    if let Some((other, other_name)) = find_by_name(pool, &owner, to).await.map_err(|e| anyhow::anyhow!("{e}"))?
        && other != id
    {
        bail!("another deck is already called {other_name:?} ({other})");
    }
    super::rename(pool, &owner, &id, to).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    Ok(format!("renamed {name} to {} ({id})", to.trim()))
}

/// A command's arguments, read strictly: anything unknown, repeated or without its value is
/// refused, so a mistyped `--dry-run` can't become a real run.
pub struct Flags {
    values: HashMap<String, String>,
    switches: Vec<String>,
}

impl Flags {
    /// `usage` is what `command` takes, for the message: `values` are followed by a value and
    /// `switches` stand alone.
    pub fn parse(command: &str, usage: &str, values: &[&str], switches: &[&str], args: &[String]) -> anyhow::Result<Flags> {
        let mut flags = Flags { values: HashMap::new(), switches: vec![] };
        let mut args = args.iter();
        while let Some(flag) = args.next() {
            if switches.contains(&flag.as_str()) {
                flags.switches.push(flag.clone());
                continue;
            }
            if !values.contains(&flag.as_str()) {
                bail!("{command} doesn't take {flag:?}; it takes {usage}");
            }
            let given = args.next().filter(|v| !v.starts_with("--")).with_context(|| format!("{flag} needs a value"))?;
            if flags.values.insert(flag.clone(), given.clone()).is_some() {
                bail!("{flag} is given twice");
            }
        }
        Ok(flags)
    }

    pub fn take(&mut self, flag: &str) -> Option<String> {
        self.values.remove(flag)
    }

    /// The value of a flag the command can't do without; `what` names it ("EMAIL").
    pub fn need(&mut self, flag: &str, what: &str) -> anyhow::Result<String> {
        self.take(flag).with_context(|| format!("{flag} {what} is required"))
    }

    pub fn on(&self, switch: &str) -> bool {
        self.switches.iter().any(|s| s == switch)
    }
}

/// What `deck configure` was asked for.
#[derive(Debug, PartialEq)]
pub struct Configure {
    pub owner_email: String,
    pub deck: String,
    pub label: String,
    pub list: std::path::PathBuf,
    pub dry_run: bool,
}

impl Configure {
    /// The arguments after `deck configure`.
    pub fn parse(args: &[String]) -> anyhow::Result<Configure> {
        let usage = "--owner EMAIL --deck NAME --name LABEL --list FILE [--dry-run]";
        let mut flags = Flags::parse("deck configure", usage, &["--owner", "--deck", "--name", "--list"], &["--dry-run"], args)?;
        Ok(Configure {
            owner_email: flags.need("--owner", "EMAIL")?,
            deck: flags.need("--deck", "NAME")?,
            label: flags.need("--name", "LABEL")?,
            list: flags.need("--list", "FILE")?.into(),
            dry_run: flags.on("--dry-run"),
        })
    }
}

/// `deck configure --owner EMAIL --deck NAME --name LABEL --list FILE [--dry-run]`: a new
/// configuration of the deck's main deck, made as the deck page and the assistant make one
/// (`create_configuration_in`), with the one list in `file` and the printings and proxy marks it
/// names. A card whose line names neither keeps the printing the deck has for it. The deck itself
/// doesn't change. Returns what it did, the cards in and out against the main deck included.
///
/// A list with an unknown card, or that isn't a legal 100, is refused, and so is a label the
/// deck's lists already have, so running it twice makes one configuration. With `dry_run` it does
/// all of it and rolls back, so whatever would refuse the real run refuses this one.
pub async fn configure(pool: &SqlitePool, asked: &Configure) -> anyhow::Result<String> {
    let Configure { owner_email, deck, label, list: file, dry_run } = asked;
    let dry_run = *dry_run;
    let label = super::configuration_label(Some(label)).map_err(|e| anyhow::anyhow!("{e}"))?.context("the configuration needs a name (--name LABEL)")?;
    let owner = owner_id(pool, owner_email).await?;
    let (from, _) = deck_id(pool, &owner, deck).await?;

    let text = std::fs::read_to_string(file).with_context(|| format!("reading {}", file.display()))?;
    let file_name = file.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
    let mut lists = read_list(pool, &text, Some(&file_name)).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    if lists.len() > 1 {
        bail!("{file_name} has {} lists; give a file with one", lists.len());
    }
    let Some(list) = lists.pop() else { bail!("no cards in {file_name}") };
    if !list.unknown.is_empty() {
        bail!("no card matches {}", list.unknown.join(", "));
    }
    if list.cards.is_empty() {
        bail!("no cards in {file_name}");
    }
    super::within_caps(&list.cards).map_err(|e| anyhow::anyhow!("{file_name}: {e}"))?;
    let info = super::card_info(pool, &list.cards).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    let v = super::validate(&list.cards, &info);
    if !v.errors.is_empty() || !v.warnings.is_empty() {
        bail!("{file_name} isn't a legal Commander deck: {}", [v.errors, v.warnings].concat().join("; "));
    }

    // Immediate, as the deck page's: the label check, the main deck's list and the new deck are
    // one write. The name is checked again too, in case a deck was renamed or added meanwhile.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let called: Vec<String> = sqlx::query_scalar("SELECT id FROM decks WHERE owner_id = ? AND archived = 0 AND lower(trim(name)) = lower(trim(?))")
        .bind(&owner)
        .bind(deck)
        .fetch_all(&mut *tx)
        .await?;
    if called != [from.clone()] {
        bail!("the decks called {deck:?} changed just now; run it again");
    }
    let family: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT p.id, p.name, v.cards FROM decks d JOIN decks p ON p.id = COALESCE(d.parent_id, d.id)
           LEFT JOIN deck_versions v ON v.id = p.current_version_id
          WHERE d.id = ? AND d.owner_id = ? AND d.archived = 0 AND p.archived = 0",
    )
    .bind(&from)
    .bind(&owner)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((root, root_name, current)) = family else { bail!("no deck called {deck:?} any more") };
    let old: Vec<DeckCard> = current.as_deref().map(serde_json::from_str).transpose()?.unwrap_or_default();
    // The main deck's own label counts. Compared here, as SQLite's lower() only knows A to Z;
    // through upper case first, so "Straße" and "STRASSE" are one label.
    let any_case = |l: &str| l.trim().to_uppercase().to_lowercase();
    let lists: Vec<(String, String, String)> =
        sqlx::query_as("SELECT id, name, configuration FROM decks WHERE owner_id = ?1 AND (parent_id = ?2 OR id = ?2) AND archived = 0 AND configuration IS NOT NULL")
            .bind(&owner)
            .bind(&root)
            .fetch_all(&mut *tx)
            .await?;
    if let Some((id, name, _)) = lists.iter().find(|(_, _, l)| any_case(l) == any_case(&label)) {
        bail!("{root_name} already has a list called {label:?}: {name} ({id})");
    }
    let note = format!("new configuration from {file_name}");
    let new = super::create_configuration_in(&mut tx, &owner, &from, &label, ConfigurationStart::List(&list.cards), &note).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    save_prints_in(&mut tx, &new, &list.prints).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    let kept: Vec<DeckPrint> = sqlx::query_as("SELECT oracle_id, set_code, collector_number, finish, proxy FROM deck_prints WHERE deck_id = ?").bind(&new).fetch_all(&mut *tx).await?;
    let name: String = sqlx::query_scalar("SELECT name FROM decks WHERE id = ?").bind(&new).fetch_one(&mut *tx).await?;
    if dry_run {
        tx.rollback().await?;
    } else {
        tx.commit().await?;
        crate::deck_checks::wake();
    }

    let (added, removed) = cards_changed(&old, &list.cards);
    let mut out = format!("{} {name}, the {label:?} configuration of {root_name}: {} cards\n", if dry_run { "would make" } else { "made" }, v.total);
    let (was, leads) = (commanders(&old), commanders(&list.cards));
    let _ = writeln!(out, "  commander: {leads}{}", if was == leads || was.is_empty() { String::new() } else { format!(" (the main deck's: {was})") });
    let _ = writeln!(out, "  {} in: {}", added.iter().map(|(_, n)| n).sum::<i64>(), named(&added));
    let _ = writeln!(out, "  {} out: {}", removed.iter().map(|(_, n)| n).sum::<i64>(), named(&removed));
    let _ = writeln!(out, "  printings from the file: {}, {} of them proxies", list.prints.len(), list.prints.iter().filter(|p| p.proxy).count());
    let missing: Vec<String> = list.copies.iter().filter(|c| c.print_missing).filter_map(|c| Some(format!("{} ({})", c.name, c.printing()?))).collect();
    if !missing.is_empty() {
        let _ = writeln!(out, "  Yama has no such printing, so it isn't kept: {}", missing.join(", "));
    }
    let dropped = dropped(&list, &kept);
    if !dropped.is_empty() {
        let _ = writeln!(out, "  not kept (a deck has one printing and one proxy mark per card, and a new finish needs a printing): {}", dropped.join(", "));
    }
    for p in &v.prerelease {
        let _ = writeln!(out, "  prerelease: {p}");
    }
    out.push_str(&if dry_run { "dry run: nothing was written".to_string() } else { format!("its id is {new}") });
    Ok(out)
}

/// The lines whose printing, finish or proxy mark isn't what the new deck has (`saved`), as a deck
/// keeps one of each per card, the first the list names. A line that says none of the three agrees
/// with whatever the card has from the main deck. Printings Yama doesn't have are named separately.
fn dropped(list: &ReadList, saved: &[DeckPrint]) -> Vec<String> {
    let mut out = Vec::new();
    for c in list.copies.iter().filter(|c| !c.maybe) {
        let from_file = list.prints.iter().any(|p| p.oracle_id == c.oracle_id);
        if !from_file && c.set_code.is_none() && c.finish.is_none() {
            continue;
        }
        let has = saved.iter().find(|p| p.oracle_id == c.oracle_id);
        let proxy = has.is_some_and(|h| h.proxy);
        let printing = c.print_missing
            || match &c.set_code {
                Some(set) => has.is_some_and(|h| h.set_code == *set && h.collector_number == c.collector_number && h.finish == c.finish.as_deref().unwrap_or("nonfoil")),
                None => c.finish.as_ref().is_none_or(|f| has.is_some_and(|h| h.finish == *f)),
            };
        if printing && c.proxy == proxy {
            continue;
        }
        let mut said: Vec<String> = c.printing().into_iter().chain(c.finish.clone()).collect();
        if c.proxy != proxy {
            said.push(if c.proxy { "proxy" } else { "not a proxy" }.into());
        }
        out.push(format!("{} {} ({})", c.qty, c.name, said.join(", ")));
    }
    out
}

/// The commanders' names, A to Z.
fn commanders(cards: &[DeckCard]) -> String {
    let mut names: Vec<&str> = cards.iter().filter(|c| c.board == Board::Commander).map(|c| c.name.as_str()).collect();
    names.sort_unstable();
    names.join(" and ")
}

/// Which cards go in and out between two decks, each with its copies, A to Z. Only the 100 count:
/// not the sideboard, and not a card moving between the commander and the main deck.
fn cards_changed(old: &[DeckCard], new: &[DeckCard]) -> (Vec<(String, i64)>, Vec<(String, i64)>) {
    let mut change: HashMap<&str, (&str, i64)> = HashMap::new();
    for (cards, sign) in [(old, -1), (new, 1)] {
        for c in cards.iter().filter(|c| c.board != Board::Side) {
            change.entry(c.oracle_id.as_str()).or_insert((c.name.as_str(), 0)).1 += sign * c.qty;
        }
    }
    let mut all: Vec<(&str, i64)> = change.into_values().collect();
    all.sort_unstable();
    let side = |sign: i64| -> Vec<(String, i64)> { all.iter().filter(|(_, n)| n * sign > 0).map(|(name, n)| (name.to_string(), n * sign)).collect() };
    (side(1), side(-1))
}

/// "Arcane Signet, 2 Forest", or "none".
fn named(cards: &[(String, i64)]) -> String {
    if cards.is_empty() {
        return "none".into();
    }
    cards.iter().map(|(name, n)| if *n == 1 { name.clone() } else { format!("{n} {name}") }).collect::<Vec<_>>().join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deck_import::deck_prints;

    async fn seed(pool: &SqlitePool) -> String {
        sqlx::query("INSERT INTO users (id, email, display_name, created_at) VALUES ('u1','bryan@example.com','Bryan','now')").execute(pool).await.unwrap();
        for (oid, name, tl, set, num) in [
            ("o-omo", "Omo, Queen of Vesuva", "Legendary Creature — Shapeshifter", "m3c", "2"),
            ("o-sol", "Sol Ring", "Artifact", "c21", "263"),
            ("o-sig", "Arcane Signet", "Artifact", "c21", "236"),
        ] {
            sqlx::query("INSERT INTO cards (oracle_id, name, type_line, updated_at) VALUES (?,?,?,'now')").bind(oid).bind(name).bind(tl).execute(pool).await.unwrap();
            sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES (?,?)").bind(name).bind(oid).execute(pool).await.unwrap();
            sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at) VALUES (?,?,?,?,'S',?,'en','[\"nonfoil\",\"foil\"]','now')")
                .bind(format!("p-{set}-{num}"))
                .bind(oid)
                .bind(name)
                .bind(set)
                .bind(num)
                .execute(pool)
                .await
                .unwrap();
        }
        "u1".into()
    }

    fn dir(files: &[(&str, &str)]) -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        for (name, text) in files {
            std::fs::write(d.path().join(name), text).unwrap();
        }
        d
    }

    async fn versions(pool: &SqlitePool, deck: &str) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM deck_versions WHERE deck_id = ?").bind(deck).fetch_one(pool).await.unwrap()
    }

    #[tokio::test]
    async fn update_makes_a_version_with_printings_and_skips_unchanged_lists() {
        let pool = crate::db::test_pool().await;
        let owner = seed(&pool).await;
        let first = dir(&[("Tricky_Terrain.txt", "1 Omo, Queen of Vesuva\n1 Sol Ring\n")]);
        let r = import_dir(&pool, first.path(), "bryan@example.com", false).await.unwrap();
        assert_eq!(r, vec![("Tricky Terrain".to_string(), Outcome::Created { cards: 2 })]);
        let (id, _) = find_by_name(&pool, &owner, "tricky terrain").await.unwrap().unwrap();
        let cards = load_version_cards(&pool, &sqlx::query_scalar::<_, String>("SELECT current_version_id FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap()).await.unwrap();
        assert!(cards.iter().any(|c| c.name == "Omo, Queen of Vesuva" && c.board == Board::Commander));

        // Without --update the same name is skipped, as before.
        let again = import_dir(&pool, first.path(), "bryan@example.com", false).await.unwrap();
        assert_eq!(again[0].1, Outcome::Skipped);

        // --update with a new card and a printing, under a lower-case file name.
        let newer = dir(&[("tricky_terrain.txt", "Commander\n1 Omo, Queen of Vesuva (M3C) 2\n\nDeck\n1 Sol Ring (C21) 263 *F*\n1 Arcane Signet\n")]);
        let r = import_dir(&pool, newer.path(), "bryan@example.com", true).await.unwrap();
        assert_eq!(r[0].1, Outcome::Updated { deck: "Tricky Terrain".into(), added: 1, removed: 0, printings: 2 });
        assert_eq!(versions(&pool, &id).await, 2);
        let prints = deck_prints(&pool, &id).await.unwrap();
        assert_eq!(prints["o-sol"].set_code, "c21");
        assert_eq!(prints["o-sol"].finish, "foil");

        // The same list again adds no version.
        let r = import_dir(&pool, newer.path(), "bryan@example.com", true).await.unwrap();
        assert_eq!(r[0].1, Outcome::Unchanged { deck: "Tricky Terrain".into(), printings: 2 });
        assert_eq!(versions(&pool, &id).await, 2);
        let decks: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM decks").fetch_one(&pool).await.unwrap();
        assert_eq!(decks, 1);
    }

    #[tokio::test]
    async fn update_refuses_a_name_two_decks_share() {
        let pool = crate::db::test_pool().await;
        let owner = seed(&pool).await;
        for name in ["Tricky Terrain", "tricky terrain"] {
            create_deck_with_cards(&pool, &owner, name, None, vec![]).await.unwrap();
        }
        let d = dir(&[("Tricky_Terrain.txt", "1 Omo, Queen of Vesuva\n")]);
        let r = import_dir(&pool, d.path(), "bryan@example.com", true).await.unwrap();
        assert!(matches!(&r[0].1, Outcome::Ambiguous(why) if why.contains("2 decks")), "{r:?}");
        assert!(archive(&pool, "bryan@example.com", "TRICKY TERRAIN").await.unwrap_err().to_string().contains("2 decks"));
    }

    #[tokio::test]
    async fn archive_and_rename_by_name() {
        let pool = crate::db::test_pool().await;
        let owner = seed(&pool).await;
        let a = create_deck_with_cards(&pool, &owner, "Riders of Rohan", None, vec![]).await.unwrap();
        create_deck_with_cards(&pool, &owner, "Fantastic Four", None, vec![]).await.unwrap();

        assert!(rename(&pool, "bryan@example.com", "riders of rohan", "fantastic four").await.unwrap_err().to_string().contains("already called"));
        assert!(rename(&pool, "bryan@example.com", "riders of rohan", "  ").await.is_err());
        rename(&pool, "bryan@example.com", "riders of rohan", "Rohan Riders").await.unwrap();
        let name: String = sqlx::query_scalar("SELECT name FROM decks WHERE id = ?").bind(&a).fetch_one(&pool).await.unwrap();
        assert_eq!(name, "Rohan Riders");

        archive(&pool, "bryan@example.com", "rohan riders").await.unwrap();
        let archived: bool = sqlx::query_scalar("SELECT archived FROM decks WHERE id = ?").bind(&a).fetch_one(&pool).await.unwrap();
        assert!(archived);
        // Archived decks aren't found by name any more, so a new deck can take it.
        assert!(archive(&pool, "bryan@example.com", "Rohan Riders").await.unwrap_err().to_string().contains("no deck"));
        assert!(archive(&pool, "nobody@example.com", "Fantastic Four").await.unwrap_err().to_string().contains("no user"));
    }

    const MAIN_LIST: &str = "Commander\n1 Omo, Queen of Vesuva\n\nDeck\n1 Sol Ring\n98 Forest\n";
    const B3_LIST: &str = "Commander\n1 Omo, Queen of Vesuva (M3C) 2 *F*\n\nDeck\n1 Arcane Signet (C21) 236 [Proxy]\n1 Sol Ring [Proxy]\n97 Forest\n";

    /// "Tricky Terrain", a legal 100 with one printing chosen, and the id of its owner's deck.
    async fn seed_main(pool: &SqlitePool) -> String {
        let owner = seed(pool).await;
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, updated_at) VALUES ('o-for','Forest','Basic Land — Forest','now')").execute(pool).await.unwrap();
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Forest','o-for')").execute(pool).await.unwrap();
        sqlx::query("UPDATE cards SET legalities = '{\"commander\":\"legal\"}'").execute(pool).await.unwrap();
        let list = read_list(pool, MAIN_LIST, None).await.unwrap().remove(0);
        let id = create_deck_with_cards(pool, &owner, "Tricky Terrain", Some("Shelf"), list.cards).await.unwrap();
        sqlx::query("INSERT INTO deck_prints (deck_id, oracle_id, set_code, collector_number, finish, proxy) VALUES (?,'o-sol','c21','263','foil',0)").bind(&id).execute(pool).await.unwrap();
        sqlx::query("UPDATE decks SET visibility = 'link' WHERE id = ?").bind(&id).execute(pool).await.unwrap();
        id
    }

    /// Everything a new configuration writes, to show that nothing was.
    async fn written(pool: &SqlitePool) -> String {
        sqlx::query_scalar(
            "SELECT (SELECT json_group_array(json_array(id, name, parent_id, configuration, visibility, current_version_id, updated_at)) FROM (SELECT * FROM decks ORDER BY id))
                 || (SELECT json_group_array(json_array(id, deck_id, cards, note)) FROM (SELECT * FROM deck_versions ORDER BY id))
                 || (SELECT json_group_array(json_array(deck_id, oracle_id, set_code, collector_number, finish, proxy)) FROM (SELECT * FROM deck_prints ORDER BY deck_id, oracle_id))
                 || (SELECT COUNT(*) FROM deck_version_checks)",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn configure_with(pool: &SqlitePool, deck: &str, label: &str, text: &str, dry_run: bool) -> anyhow::Result<String> {
        let d = dir(&[("b3.txt", text)]);
        let asked = Configure { owner_email: "bryan@example.com".into(), deck: deck.into(), label: label.into(), list: d.path().join("b3.txt"), dry_run };
        configure(pool, &asked).await
    }

    #[test]
    fn configure_takes_only_the_arguments_it_knows() {
        let parse = |s: &str| Configure::parse(&s.split(' ').map(String::from).collect::<Vec<_>>());
        let asked = |dry_run| Configure { owner_email: "you@example.com".into(), deck: "Rohan".into(), label: "B3".into(), list: "b3.txt".into(), dry_run };
        assert_eq!(parse("--owner you@example.com --deck Rohan --name B3 --list b3.txt").unwrap(), asked(false));
        assert_eq!(parse("--dry-run --owner you@example.com --deck Rohan --name B3 --list b3.txt").unwrap(), asked(true));
        for (args, why) in [
            ("--owner you@example.com --deck Rohan --name B3 --list b3.txt --dryrun", "doesn't take \"--dryrun\""),
            ("--owner you@example.com --deck Rohan --name B3 --list b3.txt --dry-run=true", "doesn't take \"--dry-run=true\""),
            ("--owner you@example.com --deck Riders of Rohan --name B3 --list b3.txt", "doesn't take \"of\""),
            ("--owner you@example.com --owner me@example.com --deck Rohan --name B3 --list b3.txt", "--owner is given twice"),
            ("--owner you@example.com --deck Rohan --name --list b3.txt", "--name needs a value"),
            ("--owner you@example.com --deck Rohan --name B3 --list", "--list needs a value"),
            ("--owner you@example.com --name B3 --list b3.txt", "--deck NAME is required"),
        ] {
            let err = parse(args).unwrap_err().to_string();
            assert!(err.contains(why), "{args}: {err}");
        }
    }

    #[tokio::test]
    async fn configure_says_which_printings_a_deck_cannot_keep() {
        let pool = crate::db::test_pool().await;
        seed_main(&pool).await;
        for num in ["1", "2"] {
            sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at) VALUES (?,'o-for','Forest','fdn','S',?,'en','[\"nonfoil\"]','now')").bind(format!("f-{num}")).bind(num).execute(&pool).await.unwrap();
        }
        let text = |deck: &str| format!("Commander\n1 Omo, Queen of Vesuva\n\nDeck\n{deck}");
        // The main deck's Sol Ring is foil already, so that line loses nothing; the Signet's does.
        let several = text("1 Sol Ring *F*\n1 Arcane Signet *F*\n40 Forest (FDN) 1\n50 Forest (FDN) 2 [Proxy]\n7 Forest\n");
        // A printing Yama lacks doesn't hide the proxy mark that goes with it.
        let missing = text("1 Sol Ring\n40 Forest (FDN) 1\n58 Forest (ZZZ) 9 [Proxy]\n");
        // One proxy mark covers the card, whichever line has it first.
        let mixed = text("1 Sol Ring\n40 Forest [Proxy]\n58 Forest\n");
        for dry_run in [true, false] {
            for (label, list, said) in [
                ("Several", &several, "needs a printing): 1 Arcane Signet (foil), 50 Forest (FDN #2, proxy)\n"),
                ("Missing", &missing, "it isn't kept: Forest (ZZZ #9)\n  not kept (a deck has one printing and one proxy mark per card, and a new finish needs a printing): 58 Forest (ZZZ #9, proxy)\n"),
                ("Mixed", &mixed, "needs a printing): 58 Forest (not a proxy)\n"),
            ] {
                let out = configure_with(&pool, "Tricky Terrain", label, list, dry_run).await.unwrap();
                assert!(out.contains(said), "{out}");
            }
            // Nothing dropped, nothing said.
            let out = configure_with(&pool, "Tricky Terrain", "Plain", MAIN_LIST, dry_run).await.unwrap();
            assert!(!out.contains("not kept"), "{out}");
        }
    }

    #[tokio::test]
    async fn configure_adds_a_list_beside_the_main_deck() {
        let pool = crate::db::test_pool().await;
        let main = seed_main(&pool).await;
        let main_row = "SELECT json_array(name, parent_id, configuration, visibility, current_version_id, updated_at) FROM decks WHERE id = ?";
        let before: String = sqlx::query_scalar(main_row).bind(&main).fetch_one(&pool).await.unwrap();
        let prints_before = deck_prints(&pool, &main).await.unwrap();

        // The dry run says the same and writes nothing.
        let nothing = written(&pool).await;
        let dry = configure_with(&pool, "tricky terrain", " Bracket 3 ", B3_LIST, true).await.unwrap();
        assert_eq!(written(&pool).await, nothing);
        let done = configure_with(&pool, "tricky terrain", " Bracket 3 ", B3_LIST, false).await.unwrap();
        let (id, name, folder, visibility, version): (String, String, Option<String>, String, String) =
            sqlx::query_as("SELECT id, name, folder, visibility, current_version_id FROM decks WHERE parent_id = ? AND configuration = 'Bracket 3'").bind(&main).fetch_one(&pool).await.unwrap();
        let said = "Tricky Terrain (Bracket 3), the \"Bracket 3\" configuration of Tricky Terrain: 100 cards\n  commander: Omo, Queen of Vesuva\n  1 in: Arcane Signet\n  1 out: Forest\n  printings from the file: 3, 2 of them proxies\n";
        assert_eq!(dry, format!("would make {said}dry run: nothing was written"));
        assert_eq!(done, format!("made {said}its id is {id}"));

        assert_eq!((name.as_str(), folder.as_deref(), visibility.as_str()), ("Tricky Terrain (Bracket 3)", Some("Shelf"), "link"));
        let cards = load_version_cards(&pool, &version).await.unwrap();
        assert_eq!(cards.iter().map(|c| c.qty).sum::<i64>(), 100);
        assert!(cards.iter().any(|c| c.name == "Arcane Signet"));
        let note: String = sqlx::query_scalar("SELECT note FROM deck_versions WHERE id = ?").bind(&version).fetch_one(&pool).await.unwrap();
        assert_eq!(note, "new configuration from b3.txt");
        // The server's check worker finds it on its next look, as it does an import-decks deck.
        let queued: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM deck_version_checks WHERE version_id = ?").bind(&version).fetch_one(&pool).await.unwrap();
        assert_eq!(queued, 1);

        // The printings the file names, proxies included; the main deck keeps its list and its own.
        let prints = deck_prints(&pool, &id).await.unwrap();
        let of = |card: &str| (prints[card].set_code.as_str(), prints[card].collector_number.as_deref(), prints[card].finish.as_str(), prints[card].proxy);
        assert_eq!(of("o-omo"), ("m3c", Some("2"), "foil", false));
        assert_eq!(of("o-sig"), ("c21", Some("236"), "nonfoil", true));
        assert_eq!(of("o-sol"), ("", None, "nonfoil", true));
        assert_eq!(sqlx::query_scalar::<_, String>(main_row).bind(&main).fetch_one(&pool).await.unwrap(), before);
        assert_eq!(versions(&pool, &main).await, 1);
        assert_eq!(deck_prints(&pool, &main).await.unwrap(), prints_before);

        // Named from the configuration, the next one is still the main deck's and compared with it.
        let next = configure_with(&pool, "Tricky Terrain (Bracket 3)", "Bracket 2", MAIN_LIST, false).await.unwrap();
        assert!(next.contains("configuration of Tricky Terrain: 100 cards") && next.contains("0 in: none\n  0 out: none"), "{next}");
        let children: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM decks WHERE parent_id = ?").bind(&main).fetch_one(&pool).await.unwrap();
        assert_eq!(children, 2);
    }

    #[tokio::test]
    async fn configure_refuses_and_writes_nothing() {
        let pool = crate::db::test_pool().await;
        let main = seed_main(&pool).await;
        sqlx::query("UPDATE decks SET configuration = 'Bracket 2' WHERE id = ?").bind(&main).execute(&pool).await.unwrap();
        configure_with(&pool, "Tricky Terrain", "Bracket 3", B3_LIST, false).await.unwrap();
        configure_with(&pool, "Tricky Terrain", "Élite", B3_LIST, false).await.unwrap();
        configure_with(&pool, "Tricky Terrain", "Straße", B3_LIST, false).await.unwrap();
        let before = written(&pool).await;
        let long = "x".repeat(61);
        let two = "Container Type,Container Name,Quantity,Name\ndeck,A,1,Sol Ring\ndeck,B,1,Sol Ring\n";
        for (deck, label, text, why) in [
            // A rerun, whatever the case, and the main deck's own label.
            ("Tricky Terrain", "bracket 3", B3_LIST, "already has a list called"),
            ("Tricky Terrain", "Bracket 2", B3_LIST, "already has a list called"),
            ("Tricky Terrain", "  ", B3_LIST, "needs a name"),
            ("Tricky Terrain", long.as_str(), B3_LIST, "under 60 characters"),
            ("Nothing Here", "New", B3_LIST, "no deck called"),
            ("Tricky Terrain", "New", "", "no cards"),
            ("Tricky Terrain", "New", "Commander\n1 Omo, Queen of Vesuva\n\nDeck\n99 Forest\n1 Zzyzx Qwfp\n", "no card matches Zzyzx Qwfp"),
            ("Tricky Terrain", "New", "Commander\n1 Omo, Queen of Vesuva\n\nDeck\n99 Forest\n\nSideboard\n1 Zzyzx Qwfp\n", "no card matches Zzyzx Qwfp"),
            ("Tricky Terrain", "New", "Commander\n1 Omo, Queen of Vesuva\n\nDeck\n98 Forest\n", "99 cards"),
            ("Tricky Terrain", "New", "Commander\n1 Omo, Queen of Vesuva\n\nDeck\n2 Sol Ring\n97 Forest\n", "singleton"),
            ("Tricky Terrain", "New", two, "has 2 lists"),
            // Adds up to 100, with one card counted below zero.
            ("Tricky Terrain", "New", r#"[{"name":"Omo, Queen of Vesuva","board":"commander"},{"name":"Forest","quantity":100},{"name":"Sol Ring","quantity":-1}]"#, "copies"),
            ("Tricky Terrain", "éLITE", B3_LIST, "already has a list called"),
            ("Tricky Terrain", "STRASSE", B3_LIST, "already has a list called"),
        ] {
            for dry_run in [true, false] {
                let err = configure_with(&pool, deck, label, text, dry_run).await.unwrap_err().to_string();
                assert!(err.contains(why), "{label:?}: {err}");
                assert_eq!(written(&pool).await, before, "{why}");
            }
        }
    }
}
