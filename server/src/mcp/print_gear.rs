//! `get_print_gear`, `save_print_gear`, `save_print_numbers`, `save_printer_preset` and
//! `record_studio_calibration`: an assistant reads and keeps the printers, papers and cutters their
//! print profiles name, with the numbers that belong to each and what to choose in the computer's
//! print dialog (print/gear.rs; Bryan, 28 Dec 2026: "save these different offsets to the concept of
//! a printer, cutter, and/or paper ... save notes on them as well, too, for what the printer
//! settings are"). They save directly, as the other printing tools do.

use super::args as arg;
use super::print::{colour_words, fit_words, left_out, mat_words, offset_words, opt_patch_text, profile_id};
use super::registry::Ctx;
use crate::error::{AppError, AppResult};
use crate::print::gear::{self, Account, Group, Ids, Item, Target};
use crate::print::profiles::{ProfilePatch, SHEET_TURNS};
use crate::util::sha256_hex;
use serde_json::{Map, Value, json};
use std::fmt::Write as _;

/// One of their printers, papers or cutters by id or (case-insensitive) name.
pub(super) fn find<'a>(gear: &'a Account, kind: &'static str, wanted: &str) -> AppResult<&'a Item> {
    let wanted = wanted.trim();
    if let Some(i) = gear.item(kind, wanted).or_else(|| gear.of(kind).find(|i| i.name == wanted)) {
        return Ok(i);
    }
    let close: Vec<&Item> = gear.of(kind).filter(|i| i.name.eq_ignore_ascii_case(wanted)).collect();
    match close.as_slice() {
        [one] => Ok(one),
        [] => Err(AppError::NotFound(match kind {
            "printer" => "printer (get_print_gear lists them)",
            "paper" => "paper (get_print_gear lists them)",
            _ => "cutter (get_print_gear lists them)",
        })),
        many => Err(AppError::bad(format!("Several match \"{wanted}\": {}. Say which by id.", many.iter().map(|i| format!("\"{}\" (id {})", i.name, i.id)).collect::<Vec<_>>().join(", ")))),
    }
}

/// How a profile gets its numbers, where that needs saying: not calibrated yet, or its own.
pub(super) fn whose_numbers(p: &Value) -> String {
    let mut out = String::new();
    if let Some(cutter) = p["cutter"].as_str().filter(|c| !c.is_empty()) {
        let _ = write!(out, " Cutter named \"{cutter}\".");
    }
    let n = &p["numbers"];
    let s = &p["settings"];
    if n["backs"] == "unset" {
        out.push_str(" The backs are not calibrated yet for this printer and paper, turned this way.");
    }
    if n["cut_offset"] == "unset" && matches!(s["registration"].as_str(), Some("scm" | "silhouette")) {
        out.push_str(" The cutter has no Cut offset for this mat yet.");
    }
    for (what, words) in [("backs", "back alignment"), ("colour", "colour"), ("cut_offset", "Cut offset"), ("cut_settings", "cutter settings")] {
        if n[what] == "ask" {
            let _ = write!(out, " It uses its own {words} until they say which is right (get_print_gear has the choices; save_print_numbers answers).");
        } else if n[what] == "own" {
            let _ = write!(out, " It keeps its own {words}.");
        }
    }
    if n["backs"] == "free" && p["printer_id"] == "" || n["backs"] == "free" && p["paper_id"] == "" {
        out.push_str(" It names no printer and paper pair, so its back alignment is its own.");
    }
    if let Some(words) = p.get("preset").and_then(preset_words) {
        let _ = write!(out, " When printing, choose: {words}.");
    }
    out
}

/// A preset in words, as the print dialog's steps say it.
fn preset_words(p: &Value) -> Option<String> {
    p.as_object()?;
    let said = |k: &str| p[k].as_str().filter(|s| !s.is_empty());
    let mut out: Vec<String> = vec![];
    if let Some(name) = said("name") {
        out.push(match said("computer") {
            Some(c) => format!("preset \"{name}\" on {c}"),
            None => format!("preset \"{name}\""),
        });
    }
    for (k, label) in [("media", "media type"), ("icc", "colour profile"), ("quality", "quality"), ("feed", "paper feed")] {
        if let Some(v) = said(k) {
            out.push(format!("{label} {v}"));
        }
    }
    if let Some(thick) = p["thick"].as_bool() {
        out.push(format!("thick paper {}", if thick { "on" } else { "off" }));
    }
    for (k, label) in [("drying", "drying time"), ("colour_management", "colour management"), ("scale", "scale"), ("notes", "notes")] {
        if let Some(v) = said(k) {
            out.push(format!("{label} {}", v.replace('\n', " ")));
        }
    }
    (!out.is_empty()).then(|| out.join("; "))
}

fn numbers_words(what: &str, v: &Value) -> String {
    match what {
        "cut_offset" => offset_words(v),
        "backs" => fit_words(v),
        "colour" => colour_words(v).unwrap_or_else(|| "no change".into()),
        _ => {
            let mut out: Vec<String> = v["cutMaterial"].as_str().filter(|m| !m.is_empty()).map(|m| format!("material \"{m}\"")).into_iter().collect();
            out.extend([("cutDepth", "depth"), ("cutForce", "force"), ("cutSpeed", "speed"), ("cutPasses", "passes")].iter().filter_map(|(k, w)| v[*k].as_f64().map(|n| format!("{w} {n}"))));
            if out.is_empty() { "nothing set".into() } else { out.join(", ") }
        }
    }
}

fn what_words(what: &str) -> &'static str {
    match what {
        "cut_offset" => "Cut offset",
        "backs" => "back alignment",
        "colour" => "colour",
        _ => "cutter settings",
    }
}

fn turn_words(key: &str) -> String {
    let (flip, way) = key.split_once('/').unwrap_or((key, ""));
    let flip = match flip {
        "hand" => "by hand, other end first",
        "hand-same" => "by hand, same end first",
        "short" => "duplex, short edge",
        _ => "duplex, long edge",
    };
    format!("{flip}, {way}")
}

/// Profiles by name, each in quotes: a name often has a comma of its own ("ET-8550, Matte").
fn quoted(profiles: &Value) -> Vec<String> {
    profiles.as_array().into_iter().flatten().filter_map(|p| p["name"].as_str()).map(|n| format!("\"{n}\"")).collect()
}

/// Everything in words. `gear` is [`Account::to_json`].
fn gear_words(g: &Value) -> String {
    let name = |list: &str, id: &Value| g[list].as_array().into_iter().flatten().find(|i| i["id"] == *id).and_then(|i| i["name"].as_str()).unwrap_or("").to_string();
    let notes = |i: &Value| i["notes"].as_str().filter(|n| !n.is_empty()).map(|n| format!(" Notes: {n}")).unwrap_or_default();
    let used = |i: &Value| {
        let names = quoted(&i["profiles"]);
        if names.is_empty() { " No profile uses it.".to_string() } else { format!(" Profiles: {}.", names.join(", ")) }
    };
    let list = |k: &str| g[k].as_array().cloned().unwrap_or_default();
    let head = |i: &Value| format!("\"{}\" (id {})", i["name"].as_str().unwrap_or(""), i["id"].as_str().unwrap_or(""));
    let mut out = String::new();
    for q in list("questions") {
        let what = q["what"].as_str().unwrap_or("");
        let whose = [("printers", "printer_id"), ("papers", "paper_id"), ("cutters", "cutter_id")].iter().map(|(l, k)| name(l, &q[*k])).filter(|n| !n.is_empty()).collect::<Vec<_>>().join(" with ");
        let key = match (what, q["key"].as_str().unwrap_or("")) {
            ("cut_offset", mat) => format!(", {}", mat_words(mat)),
            ("backs", turn) => format!(", turned {}", turn_words(turn)),
            _ => String::new(),
        };
        let choices: Vec<String> = q["choices"].as_array().into_iter().flatten().map(|c| {
            format!("{} ({})", numbers_words(what, &c["value"]), quoted(&c["profiles"]).join(", "))
        }).collect();
        let _ = writeln!(
            out,
            "Which {} is right for {whose}{key}? {}{}. Each profile keeps its own until they say: save_print_numbers with everyone true.",
            what_words(what),
            choices.join("; "),
            if q["current"].is_null() { String::new() } else { format!("; {whose} has {}", numbers_words(what, &q["current"])) }
        );
    }
    for i in list("printers") {
        let _ = writeln!(out, "- Printer {}.{}{}", head(&i), used(&i), notes(&i));
    }
    for i in list("papers") {
        let page = match i["page"].as_str() {
            Some("custom") => format!(" {} × {} mm.", i["page_w"], i["page_h"]),
            Some(p) => format!(" {p}."),
            None => String::new(),
        };
        let _ = writeln!(out, "- Paper {}.{page}{}{}", head(&i), used(&i), notes(&i));
    }
    for i in list("cutters") {
        let _ = write!(out, "- Cutter {}.", head(&i));
        let offsets = i["offsets"].as_object().cloned().unwrap_or_default();
        if offsets.is_empty() {
            out.push_str(" No Cut offset set.");
        }
        for (mat, v) in &offsets {
            let _ = write!(out, " {}: Cut offset {}.", mat_words(mat), offset_words(v));
        }
        for m in i["needs_test"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            let _ = write!(out, " Needs a new cut test on the {}: nothing cut on it since it was calibrated in Studio.", mat_words(m).to_lowercase());
        }
        let _ = writeln!(out, "{}{}", used(&i), notes(&i));
        for s in i["studio"].as_array().into_iter().flatten() {
            let _ = writeln!(out, "  Calibrated in Studio {}{} (id {}){}", s["date"].as_str().unwrap_or(""), s["time"].as_str().map(|t| format!(" {t}")).unwrap_or_default(), s["id"].as_str().unwrap_or(""), s["note"].as_str().filter(|n| !n.is_empty()).map(|n| format!(": {n}")).unwrap_or_default());
        }
        for (n, r) in i["cut_log"].as_array().into_iter().flatten().enumerate() {
            let _ = writeln!(out, "  Cut {}. {}{}{} (id {}): {}; says {}", n + 1, r["date"].as_str().unwrap_or(""), r["time"].as_str().map(|t| format!(" {t}")).unwrap_or_default(), left_out(r), r["id"].as_str().unwrap_or("none"), mat_words(r["mat"].as_str().unwrap_or("")), offset_words(&r["says"]));
        }
    }
    for s in list("setups") {
        let _ = write!(out, "- {} with {}:", name("printers", &s["printer_id"]), name("papers", &s["paper_id"]));
        let backs = s["backs"].as_object().cloned().unwrap_or_default();
        if backs.is_empty() {
            out.push_str(" backs not calibrated.");
        }
        for (turn, v) in &backs {
            let _ = write!(out, " backs turned {}: {}.", turn_words(turn), fit_words(v));
        }
        if !s["colour"].is_null() {
            let _ = write!(out, " Colour: {}.", numbers_words("colour", &s["colour"]));
        }
        let _ = writeln!(out, " Calibration sheets: {}.", s["calibration_log"].as_array().map_or(0, Vec::len));
        for p in s["presets"].as_array().into_iter().flatten() {
            let _ = writeln!(out, "  {} (id {}): {}", if p["chosen"] == true { "Printer settings to use" } else { "Other printer settings" }, p["id"].as_str().unwrap_or(""), preset_words(p).unwrap_or_default());
        }
    }
    for c in list("cut_settings") {
        let _ = writeln!(out, "- {} on {}: {}.", name("papers", &c["paper_id"]), name("cutters", &c["cutter_id"]), numbers_words("cut_settings", &c["value"]));
    }
    out
}

/// `get_print_gear`: their printers, papers and cutters, with the numbers and printer settings that
/// belong to each, and any question about whose number is right.
pub(super) async fn gear(c: Ctx<'_>, _args: &Value) -> AppResult<String> {
    let said = gear_words(&gear::read(&c.st.pool, &c.user.id).await?.to_json());
    Ok(if said.is_empty() { "They have no printers, papers or cutters yet: naming them on a print profile, or save_print_gear, makes them.".into() } else { said })
}

/// An id made from what the call says, so a retry changes the same thing.
fn made_id(owner: &str, parts: &[&str]) -> String {
    format!("mcp-{}", &sha256_hex(&format!("{owner}\n{}", parts.join("\n")))[..28])
}

/// `save_print_gear`: makes, renames, notes, merges or deletes a printer, paper or cutter.
pub(super) async fn save_gear(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let kind = match arg::opt_text(args, "kind", 10)? {
        Some("printer") => "printer",
        Some("paper") => "paper",
        Some("cutter") => "cutter",
        _ => return Err(AppError::bad("kind: printer, paper or cutter")),
    };
    let wanted = arg::opt_text(args, "gear", 120)?;
    let into = arg::opt_text(args, "merge_into", 120)?;
    let delete = arg::flag(args, "delete", false)?;
    if (delete || into.is_some()) && wanted.is_none() {
        return Err(AppError::bad("gear: which one to merge or delete"));
    }
    let mut change = Map::new();
    if let Some(name) = arg::opt_text(args, "name", 120)? {
        change.insert("name".into(), json!(name));
    }
    if let Some(notes) = opt_patch_text(args, "notes", 2000, true)? {
        change.insert("notes".into(), json!(notes));
    }
    for k in ["page", "page_w", "page_h"] {
        if let Some(v) = args.get(k).filter(|v| !v.is_null()) {
            if kind != "paper" {
                return Err(AppError::bad(format!("{k}: only a paper has one")));
            }
            change.insert(k.into(), v.clone());
        }
    }
    if !delete && into.is_none() && change.is_empty() {
        return Err(AppError::bad("Give name, notes or page to save, merge_into or delete."));
    }
    st.limits.print_saves.check_user(user)?;
    let (said, _) = gear::write(&st.pool, &user.id, |a| {
        let id = match wanted {
            Some(w) => Some(find(a, kind, w)?.id.clone()),
            // Made already (a retry, or one they have): its notes and page change.
            None => change.get("name").and_then(Value::as_str).and_then(|n| a.of(kind).find(|i| i.name == n)).map(|i| i.id.clone()),
        };
        if delete {
            let id = id.unwrap_or_default();
            let name = a.item(kind, &id).map(|i| i.name.clone()).unwrap_or_default();
            a.delete_item(&id)?;
            return Ok(format!("Deleted the {kind} \"{name}\", with its numbers and sheets."));
        }
        if let Some(into) = into {
            let (from, to) = (id.unwrap_or_default(), find(a, kind, into)?.id.clone());
            a.merge(&from, &to)?;
            return Ok(format!("Merged into \"{}\", which keeps its own numbers and now has both logs. A profile whose numbers would have changed keeps its own until they say which is right.", a.item(kind, &to).map(|i| i.name.as_str()).unwrap_or("")));
        }
        let new = id.is_none();
        let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
        change.insert("kind".into(), json!(kind));
        a.put_item(&id, &Value::Object(change))?;
        Ok(format!("{} the {kind} \"{}\" (id {id}).", if new { "Added" } else { "Saved" }, a.item(kind, &id).map(|i| i.name.as_str()).unwrap_or("")))
    })
    .await?;
    Ok(said)
}

/// `save_print_numbers`: sets a number on the printer, paper or cutter it belongs to, or says a
/// profile keeps its own or follows its gear.
pub(super) async fn save_numbers(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let group = arg::opt_text(args, "what", 20)?.and_then(Group::from_name).ok_or_else(|| AppError::bad("what: cut_offset, backs, colour or cut_settings"))?;
    let what = what_words(group.name());
    if let Some(profile) = arg::opt_text(args, "profile", 200)? {
        let how = arg::opt_text(args, "own", 10)?.filter(|h| ["keep", "follow"].contains(h)).ok_or_else(|| AppError::bad("own: keep (the profile's own number) or follow (its printer, paper or cutter's)"))?;
        let id = profile_id(&st.pool, &user.id, Some(profile)).await?;
        st.limits.print_saves.check_user(user)?;
        let patch = ProfilePatch { own: Map::from_iter([(group.name().to_string(), json!(how))]), ..Default::default() };
        let saved = crate::print::profiles::patch(&st.pool, &user.id, &id, &patch).await?;
        return Ok(format!("Print profile \"{}\" {} {what}: {}.", saved["name"].as_str().unwrap_or(""), if how == "keep" { "keeps its own" } else { "now follows its gear's" }, numbers_words(group.name(), &saved["settings"])));
    }
    let clear = arg::flag(args, "clear", false)?;
    let value = match args.get("value").filter(|v| !v.is_null()) {
        Some(_) if clear => return Err(AppError::bad("Give value or clear, not both.")),
        Some(v) => {
            if let Some(k) = v.as_object().and_then(|o| o.keys().find(|k| !group.keys().contains(&k.as_str()))) {
                return Err(AppError::bad(format!("value.{k}: {} takes {}", group.name(), group.keys().join(", "))));
            }
            Some(gear::some_given(group, v)?)
        }
        None if clear => None,
        None => return Err(AppError::bad("value: the numbers to set, or clear true for none")),
    };
    let everyone = arg::flag(args, "everyone", false)?;
    let words = |k: &'static str| -> AppResult<&str> { arg::opt_text(args, k, 120)?.ok_or_else(|| AppError::bad(format!("{k}: which one the {what} belongs to"))) };
    let (printer, paper, cutter) = match group {
        Group::CutOffset => (None, None, Some(words("cutter")?)),
        Group::Backs | Group::Colour => (Some(words("printer")?), Some(words("paper")?), None),
        Group::CutSettings => (None, Some(words("paper")?), Some(words("cutter")?)),
    };
    let key = match group {
        Group::CutOffset => arg::opt_text(args, "mat", 20)?.filter(|m| crate::print::profiles::CUT_MATS.contains(m)).ok_or_else(|| AppError::bad("mat: sticky or electrostatic"))?.to_string(),
        Group::Backs => {
            let flip = arg::opt_text(args, "flip", 20)?.filter(|f| SHEET_TURNS.contains(f)).ok_or_else(|| AppError::bad("flip: long, short, hand or hand-same, how the sheet is turned"))?;
            gear::turn(&json!({"flip": flip, "landscape": arg::flag(args, "landscape", false)?}))
        }
        _ => String::new(),
    };
    st.limits.print_saves.check_user(user)?;
    let ((whose, value), account) = gear::write(&st.pool, &user.id, |a| {
        let id = |kind: &'static str, w: Option<&str>| w.map(|w| find(a, kind, w).map(|i| (i.id.clone(), i.name.clone()))).transpose();
        let (p, q, r) = (id("printer", printer)?, id("paper", paper)?, id("cutter", cutter)?);
        let whose = [&p, &q, &r].into_iter().flatten().map(|x| x.1.clone()).collect::<Vec<_>>().join(" with ");
        let one = |x: Option<(String, String)>| x.map(|x| x.0).unwrap_or_default();
        let value = a.set_gear_number(group, &Target { what: group.name().into(), ids: Ids { printer: one(p), paper: one(q), cutter: one(r) }, key: key.clone() }, value.as_ref(), everyone)?;
        Ok((whose, value))
    })
    .await?;
    let asks = account.profiles.iter().filter(|p| account.states(p).contains(&(group, "ask"))).map(|p| p.name.as_str()).collect::<Vec<_>>();
    Ok(format!(
        "{whose}: {what} {}.{}",
        value.map_or("taken away, so it's not set".into(), |v| format!("is now {}", numbers_words(group.name(), &v))),
        if asks.is_empty() { String::new() } else { format!(" Still using their own: {} (everyone true has every profile use it).", asks.join(", ")) }
    ))
}

/// `save_printer_preset`: keeps what to choose in the computer's print dialog for a printer and paper.
pub(super) async fn save_preset(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let printer = arg::opt_text(args, "printer", 120)?.ok_or_else(|| AppError::bad("printer: which printer"))?;
    let paper = arg::opt_text(args, "paper", 120)?.ok_or_else(|| AppError::bad("paper: which paper"))?;
    let wanted = arg::opt_text(args, "preset", 120)?;
    let delete = arg::flag(args, "delete", false)?;
    let mut change = Map::new();
    for k in ["name", "computer", "media", "icc", "quality", "feed", "drying", "colour_management", "scale", "notes"] {
        if let Some(v) = opt_patch_text(args, k, if k == "notes" { 2000 } else { 160 }, k == "notes")? {
            change.insert(k.into(), json!(v));
        }
    }
    for k in ["thick", "chosen"] {
        match args.get(k) {
            None | Some(Value::Null) => {}
            Some(Value::Bool(b)) => drop(change.insert(k.into(), json!(b))),
            Some(_) => return Err(AppError::bad(format!("{k}: true or false"))),
        }
    }
    if delete && wanted.is_none() {
        return Err(AppError::bad("preset: which one to delete"));
    }
    if !delete && wanted.is_none() && !change.contains_key("name") {
        return Err(AppError::bad("name: the preset's name in the print dialog, or your own words for these settings"));
    }
    st.limits.print_saves.check_user(user)?;
    let (said, _) = gear::write(&st.pool, &user.id, |a| {
        let (p, q) = (find(a, "printer", printer)?, find(a, "paper", paper)?);
        let (names, ids) = (format!("{} with {}", p.name, q.name), (p.id.clone(), q.id.clone()));
        let all = a.to_json();
        let here: Vec<&Value> = all["setups"].as_array().into_iter().flatten().filter(|s| s["printer_id"] == ids.0 && s["paper_id"] == ids.1).flat_map(|s| s["presets"].as_array().into_iter().flatten()).collect();
        let by = |w: &str| here.iter().find(|x| x["id"] == w).or_else(|| here.iter().find(|x| x["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(w)))).and_then(|x| x["id"].as_str()).map(String::from);
        let known = match wanted {
            Some(w) => Some(by(w).ok_or(AppError::NotFound("printer preset"))?),
            // The same name again is the same preset: a retry, or a change to it.
            None => change.get("name").and_then(Value::as_str).and_then(by),
        };
        if delete {
            a.delete_preset(&known.unwrap_or_default())?;
            return Ok(format!("{names}: that preset is deleted from Yama. Nothing on their computer changed."));
        }
        let id = known.unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
        change.insert("printer_id".into(), json!(ids.0));
        change.insert("paper_id".into(), json!(ids.1));
        a.put_preset(&id, &Value::Object(change))?;
        let all = a.to_json();
        let saved = all["setups"].as_array().into_iter().flatten().flat_map(|s| s["presets"].as_array().into_iter().flatten()).find(|x| x["id"] == json!(id)).cloned().unwrap_or(Value::Null);
        Ok(format!("{names}, {}: {}. Yama only shows these; it changes nothing on their computer.", if saved["chosen"] == true { "the settings to use" } else { "an alternative" }, preset_words(&saved).unwrap_or_default()))
    })
    .await?;
    Ok(said)
}

/// `record_studio_calibration`: they changed the cutter's own Print & Cut calibration in Studio, so
/// cuts from before it are left out of the average and a new cut test is due.
pub(super) async fn record_studio(c: Ctx<'_>, args: &Value) -> AppResult<String> {
    let Ctx { st, user, .. } = c;
    let cutter = arg::opt_text(args, "cutter", 120)?;
    let remove = arg::opt_text(args, "remove", 64)?;
    let (date, time) = (arg::opt_text(args, "date", 10)?, arg::opt_text(args, "time", 5)?);
    if remove.is_none() && date.is_none() {
        return Err(AppError::bad("date: the day they calibrated it in Studio, YYYY-MM-DD"));
    }
    st.limits.print_saves.check_user(user)?;
    let (name, account) = gear::write(&st.pool, &user.id, |a| {
        let item = match cutter {
            Some(w) => find(a, "cutter", w)?,
            None => {
                let mut all = a.of("cutter");
                match (all.next(), all.next()) {
                    (Some(one), None) => one,
                    (None, _) => return Err(AppError::bad("They have no cutter yet: save_print_gear adds one.")),
                    _ => return Err(AppError::bad("cutter: which one (get_print_gear lists them)")),
                }
            }
        };
        let (id, name) = (item.id.clone(), item.name.clone());
        match remove {
            Some(change) => a.remove_studio(&id, change)?,
            None => a.add_studio(
                &id,
                // The same day and time again is the same calibration: a retry records it once.
                &json!({"id": made_id(&user.id, &["studio", &id, date.unwrap_or(""), time.unwrap_or("")]), "date": date, "time": time, "note": arg::opt_text(args, "note", 500)?, "after": args.get("cut_after")}),
            )?,
        }
        Ok(name)
    })
    .await?;
    let all = account.to_json();
    let one = all["cutters"].as_array().into_iter().flatten().find(|i| i["name"] == json!(name)).cloned().unwrap_or(Value::Null);
    let log = one["cut_log"].as_array().cloned().unwrap_or_default();
    let before = log.iter().filter(|r| r["beforeStudio"] == true).count();
    let due: Vec<&str> = one["needs_test"].as_array().into_iter().flatten().filter_map(Value::as_str).map(mat_words).collect();
    Ok(format!(
        "{name}: {}. {before} of its {} cut {} from before a Studio calibration and left out of the average; its Cut offset is unchanged.{}",
        if remove.is_some() { "that calibration is removed" } else { "calibration in Studio recorded" },
        log.len(),
        if log.len() == 1 { "sheet is" } else { "sheets are" },
        if due.is_empty() { String::new() } else { format!(" A new cut test is needed on: {}.", due.join(", ")) }
    ))
}

#[cfg(test)]
mod tests {
    use super::super::tests::{call, key};
    use crate::testutil::{app, power_user, send};
    use axum::http::{Method, StatusCode};
    use serde_json::json;

    #[tokio::test]
    async fn measures_follows_and_says_when_a_cut_file_is_old() {
        let (app, pool) = app().await;
        let (_, session) = power_user(&pool, "owner@example.com").await;
        let k = key(&app, &session, Some("mcp")).await;
        let ok = async |tool: &str, args: serde_json::Value| {
            let (err, said) = call(&app, &k, tool, args).await;
            assert!(!err, "{tool}: {said}");
            said
        };
        ok("save_print_gear", json!({"kind": "printer", "name": "Photo printer"})).await;
        ok("save_print_gear", json!({"kind": "paper", "name": "Matte", "page": "letter", "notes": "Dry overnight"})).await;
        ok("save_print_gear", json!({"kind": "cutter", "name": "Cameo"})).await;
        ok("save_printer_preset", json!({"printer": "Photo printer", "paper": "Matte", "name": "ICC matte", "computer": "Studio", "thick": true})).await;
        ok("save_print_profile", json!({"name": "Matte cards", "printer": "Photo printer", "paper": "Matte", "cutter": "Cameo", "settings": {"cutMat": "electrostatic"}})).await;
        ok("save_print_numbers", json!({"what": "cut_offset", "cutter": "Cameo", "mat": "electrostatic", "value": {"cutShiftY": -0.6}, "everyone": true})).await;
        let gear = ok("get_print_gear", json!({})).await;
        for words in ["Printer \"Photo printer\"", "Profiles: \"Matte cards\".", "Dry overnight", "backs not calibrated", "preset \"ICC matte\" on Studio", "thick paper on"] {
            assert!(gear.contains(words), "{words}: {gear}");
        }
        assert!(ok("get_print_profiles", json!({"profile": "Matte cards"})).await.contains("When printing, choose: preset \"ICC matte\" on Studio"));

        // A project with a copy of its own, its cut file made with that.
        let (_, list) = send(&app, Method::GET, "/api/print/profiles", Some(&session), None).await;
        let profile = list["profiles"][0]["id"].as_str().unwrap().to_string();
        let doc = json!({"cards": [{"id": "l1", "name": "Island", "count": 1, "front": null}], "back": null, "settings": {"profileId": profile, "cutMat": "electrostatic", "cutShiftY": -0.6}});
        let (status, made) = send(&app, Method::PUT, "/api/print/projects/project-0001", Some(&session), Some(json!({"name": "Blue", "version": 0, "doc": doc}))).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        let file = json!({"project_id": "project-0001", "profile_id": profile, "mat": "electrostatic", "offset": {"cutShiftX": 0, "cutShiftY": -0.6}, "format": "studio3"});
        assert_eq!(send(&app, Method::PUT, "/api/print/cut-files/cutfile-01", Some(&session), Some(file)).await.0, StatusCode::OK);
        // One number of the two: the other stays, and the answer says both.
        let said = ok("save_print_numbers", json!({"what": "cut_offset", "cutter": "Cameo", "mat": "electrostatic", "value": {"cutShiftX": 0.1}})).await;
        assert!(said.contains("right +0.10 mm, down -0.60 mm"), "{said}");
        ok("save_print_numbers", json!({"what": "cut_offset", "cutter": "Cameo", "mat": "electrostatic", "value": {"cutShiftX": 0}})).await;
        let read = async || ok("get_print_projects", json!({"project": "project-0001"})).await;
        assert!(!read().await.contains("out of date"));
        ok("save_print_numbers", json!({"what": "cut_offset", "cutter": "Cameo", "mat": "electrostatic", "value": {"cutShiftY": -0.2}, "everyone": true})).await;
        let said = read().await;
        assert!(said.contains("It keeps its own copy of the") && said.contains("out of date") && said.contains("use_current_numbers"), "{said}");
        assert!(ok("update_print_project", json!({"project": "project-0001", "use_current_numbers": true})).await.contains("it now uses its profile's"));
        assert!(ok("update_print_project", json!({"project": "project-0001", "use_current_numbers": true})).await.contains("already used"));
        assert!(read().await.contains("as they are now"));
        let (_, p) = send(&app, Method::GET, "/api/print/projects/project-0001", Some(&session), None).await;
        assert_eq!(p["doc"]["settings"]["cutShiftY"], -0.2);

        // Another account finds none of it.
        let (_, other) = power_user(&pool, "other@example.com").await;
        let other = key(&app, &other, Some("mcp")).await;
        assert!(call(&app, &other, "update_print_project", json!({"project": "project-0001", "use_current_numbers": true})).await.0);
        assert!(call(&app, &other, "get_print_gear", json!({})).await.1.contains("no printers, papers or cutters yet"));
    }
}
