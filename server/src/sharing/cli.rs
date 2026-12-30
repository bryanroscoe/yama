//! Sharing commands for the server's command line (`main.rs`): `deck share` and `user profile`.
//! They do for one account what its owner does in Sharing and account settings, through the same
//! checks and writes, for when that has to be done from the server. An admin viewing as someone
//! on the web still can't change anything (`view_as.rs`).

use crate::decks::cli::{Flags, deck_id};
use anyhow::{Context, bail};
use sqlx::{SqliteConnection, SqlitePool};
use std::fmt::Write;

/// The account for `email`, which must have signed in once. A turned-off account is refused, as
/// it is everywhere on the web, and shares nothing while it is.
async fn account(conn: &mut SqliteConnection, email: &str) -> anyhow::Result<String> {
    let id = crate::decks::cli::owner_id(&mut *conn, email).await?;
    let off: bool = sqlx::query_scalar("SELECT disabled_at IS NOT NULL FROM users WHERE id = ?").bind(&id).fetch_one(&mut *conn).await?;
    if off {
        bail!("{email} is turned off");
    }
    Ok(id)
}

/// `path` at the server's public address (YAMA_PUBLIC_URL), or the path alone without one.
fn link(public_url: Option<&str>, path: &str) -> String {
    format!("{}{path}", public_url.unwrap_or_default().trim_end_matches('/'))
}

/// What `deck share` was asked for.
#[derive(Debug, PartialEq)]
pub struct Share {
    pub owner_email: String,
    /// The one deck to change; none for every live deck (`--all`).
    pub deck: Option<String>,
    pub visibility: String,
    pub dry_run: bool,
}

impl Share {
    /// The arguments after `deck share`.
    pub fn parse(args: &[String]) -> anyhow::Result<Share> {
        let usage = "--owner EMAIL (--deck NAME | --all) --visibility private|link|public [--dry-run]";
        let mut flags = Flags::parse("deck share", usage, &["--owner", "--deck", "--visibility"], &["--all", "--dry-run"], args)?;
        let deck = flags.take("--deck");
        if deck.is_some() == flags.on("--all") {
            bail!("give one of --deck NAME and --all");
        }
        Ok(Share {
            owner_email: flags.need("--owner", "EMAIL")?,
            deck,
            visibility: flags.need("--visibility", "private|link|public")?,
            dry_run: flags.on("--dry-run"),
        })
    }
}

#[derive(sqlx::FromRow)]
struct LiveDeck {
    id: String,
    name: String,
    visibility: String,
    share_token: Option<String>,
    /// An admin took it, or the deck it is a configuration of, down.
    taken_down: bool,
}

async fn live_decks(conn: &mut SqliteConnection, owner: &str) -> sqlx::Result<Vec<LiveDeck>> {
    sqlx::query_as(
        "SELECT d.id, d.name, d.visibility, d.share_token,
                d.taken_down_at IS NOT NULL OR EXISTS (SELECT 1 FROM decks m WHERE m.id = d.parent_id AND m.taken_down_at IS NOT NULL) AS taken_down
           FROM decks d WHERE d.owner_id = ? AND d.archived = 0 ORDER BY lower(d.name), d.created_at, d.id",
    )
    .bind(owner)
    .fetch_all(conn)
    .await
}

/// `deck share --owner EMAIL (--deck NAME | --all) --visibility V [--dry-run]`: who can see one
/// live deck, by the rules of its Share button (`set_deck`), or every live deck, as "Make all my
/// decks public" does (`set_live_decks`). What new decks start as and whether the account's
/// public decks are listed (`users.public_listed_at`) are its owner's to answer and don't change.
/// Returns each deck's visibility before and after, its link, and who can see it.
///
/// With `dry_run` it does all of it and rolls back.
pub async fn share(pool: &SqlitePool, public_url: Option<&str>, asked: &Share) -> anyhow::Result<String> {
    let Share { owner_email, deck, visibility, dry_run } = asked;
    let v = super::visibility(visibility)?;
    // Immediate, and everything is read inside it: a deck renamed or an account turned off
    // meanwhile can't get the wrong deck shared.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let owner = account(&mut tx, owner_email).await?;
    let only = match deck {
        Some(name) => Some(deck_id(&mut *tx, &owner, name).await?.0),
        None => None,
    };
    let (_, listed, handle) = super::new_deck_visibility(&mut *tx, &owner).await?;
    let mut before = live_decks(&mut tx, &owner).await?;
    if let Some(id) = &only {
        before.retain(|d| d.id == *id);
        super::set_deck(&mut tx, id, v).await?;
    } else {
        super::set_live_decks(&mut tx, &owner, v).await?;
    }
    let after = live_decks(&mut tx, &owner).await?;
    if *dry_run {
        tx.rollback().await?;
    } else {
        tx.commit().await?;
    }
    if before.is_empty() {
        return Ok(format!("{owner_email} has no live decks; nothing to change"));
    }

    // Taken-down decks were left alone; the one named with --deck was changed or refused.
    let left = |d: &LiveDeck| only.is_none() && d.taken_down;
    let changed = before.iter().filter(|d| !left(d)).count();
    let words = super::visibility_words;
    let mut out = format!("{} {changed} of {owner_email}'s decks {}\n", if *dry_run { "would make" } else { "made" }, words(v));
    for was in &before {
        if left(was) {
            let _ = writeln!(out, "  {}: stays {}, as a moderator took it down", was.name, words(&was.visibility));
            continue;
        }
        let Some(is) = after.iter().find(|d| d.id == was.id) else { continue };
        let _ = write!(out, "  {}: ", was.name);
        out.push_str(&if was.visibility == is.visibility { format!("{} already", words(&is.visibility)) } else { format!("{} to {}", words(&was.visibility), words(&is.visibility)) });
        if is.visibility != "private" {
            match &is.share_token {
                // A dry run's new token is gone with it.
                Some(t) if !dry_run || was.share_token.as_ref() == Some(t) => {
                    let _ = write!(out, ", {}", link(public_url, &format!("/d/{t}")));
                }
                _ => out.push_str(", with a new link"),
            }
        }
        out.push('\n');
    }
    if changed > 0 {
        let _ = writeln!(out, "What the owner is told: {}", super::who_can_see(v, listed, handle));
    }
    out.push_str(if *dry_run { "dry run: nothing was written" } else { "done" });
    Ok(out)
}

/// What `user profile` was asked for.
#[derive(Debug, PartialEq)]
pub struct Profile {
    pub email: String,
    pub handle: Option<String>,
    pub name: Option<String>,
    pub dry_run: bool,
}

impl Profile {
    /// The arguments after `user profile`: the email first, then at least one of the two.
    pub fn parse(args: &[String]) -> anyhow::Result<Profile> {
        let usage = "EMAIL [--handle HANDLE] [--name NAME] [--dry-run]";
        let (email, rest) = args.split_first().filter(|(e, _)| !e.starts_with("--")).with_context(|| format!("usage: yama-server user profile {usage}"))?;
        let mut flags = Flags::parse("user profile", usage, &["--handle", "--name"], &["--dry-run"], rest)?;
        let (handle, name) = (flags.take("--handle"), flags.take("--name"));
        if handle.is_none() && name.is_none() {
            bail!("nothing to change: give --handle HANDLE, --name NAME or both");
        }
        Ok(Profile { email: email.clone(), handle, name, dry_run: flags.on("--dry-run") })
    }
}

/// `user profile EMAIL [--handle HANDLE] [--name NAME] [--dry-run]`: the account's handle, by the
/// rules of Sharing settings (`set_handle`), and the name it goes by, by those of account settings
/// (`auth::chosen_name`). Both change or neither does. A blank handle is refused, not taken as
/// "remove it" as the web's cleared field is: here it is more likely an empty shell variable. With `dry_run` it does it and rolls back.
pub async fn profile(pool: &SqlitePool, public_url: Option<&str>, asked: &Profile) -> anyhow::Result<String> {
    let Profile { email, handle, name, dry_run } = asked;
    let name = name.as_deref().map(crate::auth::chosen_name).transpose()?;
    let read = "SELECT handle, display_name FROM users WHERE id = ?";
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let user = account(&mut tx, email).await?;
    let before: (Option<String>, String) = sqlx::query_as(read).bind(&user).fetch_one(&mut *tx).await?;
    if let Some(handle) = handle {
        super::set_handle(&mut tx, &user, Some(handle)).await?;
    }
    if let Some(name) = name {
        sqlx::query("UPDATE users SET display_name = ? WHERE id = ?").bind(name).bind(&user).execute(&mut *tx).await?;
    }
    let after: (Option<String>, String) = sqlx::query_as(read).bind(&user).fetch_one(&mut *tx).await?;
    if *dry_run {
        tx.rollback().await?;
    } else {
        tx.commit().await?;
    }

    let change = |was: &str, is: &str| if was == is { format!("{is} (no change)") } else { format!("{was} to {is}") };
    let shown = |h: &Option<String>| h.clone().unwrap_or_else(|| "none".into());
    let mut out = format!("{email}'s profile{}\n", if *dry_run { " would be" } else { "" });
    let _ = writeln!(out, "  handle: {}", change(&shown(&before.0), &shown(&after.0)));
    let _ = writeln!(out, "  name: {}", change(&before.1, &after.1));
    let _ = match &after.0 {
        Some(h) => writeln!(out, "  page: {}", link(public_url, &format!("/u/{h}"))),
        None => writeln!(out, "  page: none without a handle"),
    };
    out.push_str(if *dry_run { "dry run: nothing was written" } else { "done" });
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{app, deck, send, user};
    use axum::http::{Method, StatusCode};
    use serde_json::json;

    fn words(s: &str) -> Vec<String> {
        s.split(' ').map(String::from).collect()
    }

    /// Every account's and deck's columns these commands could change.
    async fn written(pool: &SqlitePool) -> String {
        sqlx::query_scalar(
            "SELECT (SELECT json_group_array(json_array(id, handle, display_name, new_deck_visibility, public_listed_at)) FROM (SELECT * FROM users ORDER BY id))
                 || (SELECT json_group_array(json_array(id, name, visibility, share_token, taken_down_at, archived, updated_at)) FROM (SELECT * FROM decks ORDER BY id))",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn row(pool: &SqlitePool, deck: &str) -> (String, Option<String>) {
        sqlx::query_as("SELECT visibility, share_token FROM decks WHERE id = ?").bind(deck).fetch_one(pool).await.unwrap()
    }

    async fn share_with(pool: &SqlitePool, deck: Option<&str>, visibility: &str, dry_run: bool) -> anyhow::Result<String> {
        let asked = Share { owner_email: "You@example.com".into(), deck: deck.map(String::from), visibility: visibility.into(), dry_run };
        share(pool, Some("https://yama.test/"), &asked).await
    }

    async fn profile_with(pool: &SqlitePool, handle: Option<&str>, name: Option<&str>, dry_run: bool) -> anyhow::Result<String> {
        profile(pool, None, &Profile { email: "you@example.com".into(), handle: handle.map(String::from), name: name.map(String::from), dry_run }).await
    }

    #[test]
    fn the_commands_take_only_the_arguments_they_know() {
        let asked = |deck: Option<&str>, dry_run| Share { owner_email: "you@example.com".into(), deck: deck.map(String::from), visibility: "public".into(), dry_run };
        assert_eq!(Share::parse(&words("--owner you@example.com --all --visibility public")).unwrap(), asked(None, false));
        assert_eq!(Share::parse(&words("--dry-run --owner you@example.com --deck Rohan --visibility public")).unwrap(), asked(Some("Rohan"), true));
        for (args, why) in [
            ("--owner you@example.com --visibility public", "one of --deck NAME and --all"),
            ("--owner you@example.com --deck Rohan --all --visibility public", "one of --deck NAME and --all"),
            ("--owner you@example.com --all", "--visibility private|link|public is required"),
            ("--all --visibility public", "--owner EMAIL is required"),
            ("--owner you@example.com --all --visibility public --dryrun", "doesn't take \"--dryrun\""),
            ("--owner you@example.com --deck --all --visibility public", "--deck needs a value"),
            ("--owner you@example.com --all --visibility link --visibility public", "--visibility is given twice"),
        ] {
            let err = Share::parse(&words(args)).unwrap_err().to_string();
            assert!(err.contains(why), "{args}: {err}");
        }

        let asked = Profile { email: "you@example.com".into(), handle: Some("rohan".into()), name: Some("Sam".into()), dry_run: true };
        assert_eq!(Profile::parse(&words("you@example.com --name Sam --handle rohan --dry-run")).unwrap(), asked);
        for (args, why) in [
            ("you@example.com", "nothing to change"),
            ("you@example.com --dry-run", "nothing to change"),
            ("--handle rohan", "usage: yama-server user profile"),
            ("you@example.com --handle rohan --dry-rum", "doesn't take \"--dry-rum\""),
            ("you@example.com --name Sam Gamgee", "doesn't take \"Gamgee\""),
            ("you@example.com --handle --name Sam", "--handle needs a value"),
        ] {
            let err = Profile::parse(&words(args)).unwrap_err().to_string();
            assert!(err.contains(why), "{args}: {err}");
        }
    }

    #[tokio::test]
    async fn share_all_changes_every_live_deck_and_nothing_else() {
        let (_, pool) = app().await;
        let (you, _) = user(&pool, "you@example.com").await;
        let (them, _) = user(&pool, "them@example.com").await;
        let (rohan, _) = deck(&pool, &you, "Rohan").await;
        let (angels, _) = deck(&pool, &you, "angels").await;
        let (zombies, _) = deck(&pool, &you, "Zombies").await;
        let (gone, _) = deck(&pool, &you, "Gone").await;
        let (down, _) = deck(&pool, &you, "Down").await;
        let (child, _) = deck(&pool, &you, "Down (stock)").await;
        let (theirs, _) = deck(&pool, &them, "Rohan").await;
        for (sql, id) in [
            ("UPDATE decks SET visibility = 'link' WHERE id = ?", &angels),
            // Made before decks had tokens.
            ("UPDATE decks SET share_token = NULL WHERE id = ?", &rohan),
            ("UPDATE decks SET share_token = NULL WHERE id = ?", &zombies),
            ("UPDATE decks SET archived = 1 WHERE id = ?", &gone),
            ("UPDATE decks SET taken_down_at = 'then' WHERE id = ?", &down),
        ] {
            sqlx::query(sql).bind(id).execute(&pool).await.unwrap();
        }
        sqlx::query("UPDATE decks SET parent_id = ? WHERE id = ?").bind(&down).bind(&child).execute(&pool).await.unwrap();
        // Archived and taken-down decks, the other account and this account's own settings.
        let kept = || async {
            sqlx::query_scalar::<_, String>(
                "SELECT (SELECT json_group_array(json_array(id, handle, display_name, new_deck_visibility, public_listed_at)) FROM (SELECT * FROM users ORDER BY id))
                     || (SELECT json_group_array(json_array(id, visibility, share_token, updated_at)) FROM (SELECT * FROM decks WHERE id NOT IN (?, ?, ?) ORDER BY id))",
            )
            .bind(&rohan)
            .bind(&angels)
            .bind(&zombies)
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        // An update would show, whatever second it lands in.
        sqlx::query("UPDATE decks SET updated_at = 'then'").execute(&pool).await.unwrap();
        let kept_before = kept().await;
        assert!([&gone, &down, &child, &theirs, &them].iter().all(|id| kept_before.contains(id.as_str())));

        // The dry run writes nothing, and doesn't promise a link it threw away.
        let before = written(&pool).await;
        let token = row(&pool, &angels).await.1.unwrap();
        let dry = share_with(&pool, None, "public", true).await.unwrap();
        assert_eq!(written(&pool).await, before);
        let left = "  Down: stays private, as a moderator took it down\n  Down (stock): stays private, as a moderator took it down\n";
        let told = "What the owner is told: Public. Anyone with its link can see it; once you pick a handle it is listed on your profile.\n";
        assert_eq!(
            dry,
            format!("would make 3 of You@example.com's decks public\n  angels: link only to public, https://yama.test/d/{token}\n{left}  Rohan: private to public, with a new link\n  Zombies: private to public, with a new link\n{told}dry run: nothing was written")
        );

        let done = share_with(&pool, None, "public", false).await.unwrap();
        let (seen, new) = row(&pool, &rohan).await;
        let new = new.unwrap();
        let newer = row(&pool, &zombies).await.1.unwrap();
        assert!(new != newer && super::super::valid_token(&new) && new.len() == 24, "{new} {newer}");
        assert_eq!((seen.as_str(), row(&pool, &angels).await), ("public", ("public".into(), Some(token.clone()))));
        assert_eq!(
            done,
            format!("made 3 of You@example.com's decks public\n  angels: link only to public, https://yama.test/d/{token}\n{left}  Rohan: private to public, https://yama.test/d/{new}\n  Zombies: private to public, https://yama.test/d/{newer}\n{told}done")
        );
        assert_eq!(kept().await, kept_before);

        // Private again: no links, and the tokens stay for next time.
        let back = share_with(&pool, None, "private", false).await.unwrap();
        assert!(back.contains("  Rohan: public to private\n") && back.contains("Only you can see it") && !back.contains("/d/"), "{back}");
        assert_eq!(row(&pool, &rohan).await, ("private".into(), Some(new)));
    }

    #[tokio::test]
    async fn share_changes_one_deck_by_the_web_rules() {
        let (app, pool) = app().await;
        let (you, auth) = user(&pool, "you@example.com").await;
        let (rohan, _) = deck(&pool, &you, "Riders of Rohan").await;
        let (other, _) = deck(&pool, &you, "Other").await;
        let (down, _) = deck(&pool, &you, "Down").await;
        let (child, _) = deck(&pool, &you, "Down (stock)").await;
        let (gone, _) = deck(&pool, &you, "Gone").await;
        sqlx::query("UPDATE decks SET taken_down_at = 'then' WHERE id = ?").bind(&down).execute(&pool).await.unwrap();
        sqlx::query("UPDATE decks SET parent_id = ? WHERE id = ?").bind(&down).bind(&child).execute(&pool).await.unwrap();
        sqlx::query("UPDATE decks SET archived = 1 WHERE id = ?").bind(&gone).execute(&pool).await.unwrap();
        sqlx::query("UPDATE users SET handle = 'you', public_listed_at = 'then' WHERE id = ?").bind(&you).execute(&pool).await.unwrap();

        let before = written(&pool).await;
        let token = row(&pool, &rohan).await.1.unwrap();
        let dry = share_with(&pool, Some("riders of rohan"), "public", true).await.unwrap();
        assert_eq!(written(&pool).await, before);
        let done = share_with(&pool, Some("riders of rohan"), "public", false).await.unwrap();
        let said = format!("1 of You@example.com's decks public\n  Riders of Rohan: private to public, https://yama.test/d/{token}\nWhat the owner is told: Public. Anyone can see it: it is on your profile, and can be listed in Browse and found by search engines.\n");
        assert_eq!(dry, format!("would make {said}dry run: nothing was written"));
        assert_eq!(done, format!("made {said}done"));
        assert_eq!(row(&pool, &rohan).await.0, "public");
        assert_eq!(row(&pool, &other).await.0, "private");
        let (status, _) = send(&app, Method::GET, &format!("/api/public/decks/{token}"), None, None).await;
        assert_eq!(status, StatusCode::OK);
        let again = share_with(&pool, Some("Riders of Rohan"), "public", false).await.unwrap();
        assert!(again.contains("Riders of Rohan: public already, https"), "{again}");

        // What the page's own Share button is refused, and names and accounts that aren't there.
        let before = written(&pool).await;
        for (deck, id) in [("Down", &down), ("Down (stock)", &child)] {
            let (status, web) = send(&app, Method::PATCH, &format!("/api/decks/{id}"), Some(&auth), Some(json!({ "visibility": "link" }))).await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            let err = share_with(&pool, Some(deck), "link", false).await.unwrap_err().to_string();
            assert!(err.contains("moderator took this deck's shared page down"), "{err}");
            assert_eq!(web["error"], err);
        }
        for (deck, visibility, why) in [(Some("Gone"), "public", "no deck called"), (Some("Nope"), "public", "no deck called"), (None, "everyone", "private, link or public")] {
            for dry_run in [true, false] {
                let err = share_with(&pool, deck, visibility, dry_run).await.unwrap_err().to_string();
                assert!(err.contains(why), "{err}");
            }
        }
        let nobody = Share { owner_email: "nobody@example.com".into(), deck: None, visibility: "public".into(), dry_run: false };
        assert!(share(&pool, None, &nobody).await.unwrap_err().to_string().contains("no user nobody@example.com"));
        sqlx::query("UPDATE users SET disabled_at = 'now' WHERE id = ?").bind(&you).execute(&pool).await.unwrap();
        assert!(share_with(&pool, None, "public", false).await.unwrap_err().to_string().contains("turned off"));
        assert!(profile_with(&pool, None, Some("Sam"), false).await.unwrap_err().to_string().contains("turned off"));
        assert_eq!(written(&pool).await, before);
    }

    #[tokio::test]
    async fn share_all_with_no_live_decks_says_so() {
        let (_, pool) = app().await;
        user(&pool, "you@example.com").await;
        assert_eq!(share_with(&pool, None, "public", false).await.unwrap(), "You@example.com has no live decks; nothing to change");
    }

    #[tokio::test]
    async fn profile_sets_the_handle_and_the_name() {
        let (app, pool) = app().await;
        let (you, auth) = user(&pool, "you@example.com").await;
        let (them, _) = user(&pool, "them@example.com").await;
        let before = written(&pool).await;
        let dry = profile_with(&pool, Some("@Rohan"), Some("  Sam Rivers "), true).await.unwrap();
        assert_eq!(written(&pool).await, before);
        assert_eq!(dry, "you@example.com's profile would be\n  handle: none to rohan\n  name: you to Sam Rivers\n  page: /u/rohan\ndry run: nothing was written");
        let done = profile_with(&pool, Some("@Rohan"), Some("  Sam Rivers "), false).await.unwrap();
        assert_eq!(done, "you@example.com's profile\n  handle: none to rohan\n  name: you to Sam Rivers\n  page: /u/rohan\ndone");

        let (_, me) = send(&app, Method::GET, "/api/me", Some(&auth), None).await;
        let (_, sharing) = send(&app, Method::GET, "/api/me/sharing", Some(&auth), None).await;
        assert_eq!((&me["display_name"], &sharing["handle"]), (&json!("Sam Rivers"), &json!("rohan")));
        let other: (Option<String>, String) = sqlx::query_as("SELECT handle, display_name FROM users WHERE id = ?").bind(&them).fetch_one(&pool).await.unwrap();
        assert_eq!(other, (None, "them".into()));

        // One at a time leaves the other, and an account with no handle has no page.
        let named = profile_with(&pool, None, Some("Sam"), false).await.unwrap();
        assert!(named.contains("handle: rohan (no change)\n  name: Sam Rivers to Sam\n"), "{named}");
        let handled = profile_with(&pool, Some("riders"), None, false).await.unwrap();
        assert!(handled.contains("handle: rohan to riders\n  name: Sam (no change)\n"), "{handled}");
        sqlx::query("UPDATE users SET handle = NULL WHERE id = ?").bind(&you).execute(&pool).await.unwrap();
        assert!(profile_with(&pool, None, Some("Sam"), false).await.unwrap().contains("page: none without a handle"));
    }

    #[tokio::test]
    async fn profile_refuses_what_the_web_refuses_and_changes_nothing() {
        let (_, pool) = app().await;
        user(&pool, "you@example.com").await;
        let (them, _) = user(&pool, "them@example.com").await;
        sqlx::query("UPDATE users SET handle = 'theirs' WHERE id = ?").bind(&them).execute(&pool).await.unwrap();
        let before = written(&pool).await;
        let long = "n".repeat(crate::auth::MAX_NAME + 1);
        for (handle, name, why) in [
            (Some("Theirs"), Some("Sam"), "handle is taken"),
            (Some("admin"), Some("Sam"), "handle is reserved"),
            (Some("heilhitler"), Some("Sam"), "can't be used"),
            (Some("1st"), Some("Sam"), "3 to 30 letters"),
            (Some(""), Some("Sam"), "3 to 30 letters"),
            // A good handle doesn't get in with a bad name.
            (Some("rohan"), Some("  "), "can't be blank"),
            (Some("rohan"), Some("Sam\nRivers"), "line breaks"),
            (Some("rohan"), Some(long.as_str()), "at most 60"),
        ] {
            for dry_run in [true, false] {
                let err = profile_with(&pool, handle, name, dry_run).await.unwrap_err().to_string();
                assert!(err.contains(why), "{handle:?} {name:?}: {err}");
                assert_eq!(written(&pool).await, before, "{why}");
            }
        }
        let nobody = Profile { email: "nobody@example.com".into(), handle: Some("rohan".into()), name: None, dry_run: false };
        assert!(profile(&pool, None, &nobody).await.unwrap_err().to_string().contains("no user nobody@example.com"));
    }
}
