//! A new profile laid out for its paper's own size, as packages/core `paperSize.ts` lays out the one
//! Calibrate's Add a paper makes (30 Dec 2026: the MCP copied a Letter profile's page for an A4
//! paper). It does the layouts that carry over plainly and refuses the rest, which that page shows
//! before it saves; a test in packages/core keeps the layout table in step.

use serde_json::{Map, Value, json};

use super::gear::Item;
use super::{CARDS, PAGES, sheet};

/// How far two sizes' sides may differ and still be one paper, mm (`SIZE_TOLERANCE_MM`).
const TOLERANCE: f64 = 1.0;
/// Silhouette Card Maker's marks: their distance from the edges, and its cards' spacing, mm.
const INSET: f64 = 10.0;
const GAP: f64 = 1.25;

/// Silhouette Card Maker's standard layouts (`SCM_LAYOUTS`): page, card, landscape, rows, columns, mark arms in mm.
#[rustfmt::skip]
const SCM: &[(&str, &str, bool, i64, i64, f64)] = &[
    ("letter", "standard", true, 2, 4, 8.04), ("letter", "poker", true, 2, 4, 7.2), ("letter", "japanese", true, 2, 4, 10.08),
    ("legal", "standard", true, 2, 5, 8.04), ("legal", "poker", true, 2, 5, 7.2), ("legal", "japanese", true, 2, 5, 16.51),
    ("tabloid", "standard", false, 4, 4, 26.84), ("tabloid", "poker", false, 4, 4, 24.98), ("tabloid", "japanese", false, 4, 4, 30.73),
    ("a4", "standard", true, 2, 4, 9.4), ("a4", "poker", true, 2, 4, 8.38), ("a4", "japanese", false, 3, 3, 6.94),
    ("a3", "standard", true, 3, 6, 6.6), ("a3", "poker", false, 4, 4, 19.05), ("a3", "japanese", true, 3, 6, 18.54),
    ("archb", "standard", true, 3, 6, 25.15), ("archb", "poker", true, 3, 6, 23.62), ("archb", "japanese", true, 3, 7, 10.84),
];

type Size = (f64, f64);

fn same(a: Size, b: Size) -> bool {
    let near = |x: f64, y: f64| (x - y).abs() <= TOLERANCE + 1e-9;
    near(a.0.min(a.1), b.0.min(b.1)) && near(a.0.max(a.1), b.0.max(b.1))
}

fn named(page: &str) -> Option<Size> {
    PAGES.iter().find(|(n, ..)| *n == page).map(|(_, w, h)| (*w, *h))
}

/// The size saved on a paper, or None when it has none.
fn size_of(paper: &Item) -> Option<Size> {
    match paper.page.as_deref()? {
        "custom" => Some((paper.page_w?, paper.page_h?)),
        page => named(page),
    }
}

/// Lays `settings` out for `paper` when they are for another size, turned as `landscape` asks when
/// it's given. Ok(true) when that took 3 marks instead of 4; Err says why it can't be done here.
pub fn lay_out(settings: &mut Map<String, Value>, paper: &Item, landscape: Option<bool>) -> Result<bool, &'static str> {
    let turn = |s: &mut Map<String, Value>| landscape.map(|l| s.insert("landscape".into(), json!(l)));
    let Some(size) = size_of(paper) else {
        turn(settings);
        return Ok(false);
    };
    let num = |s: &Map<String, Value>, k: &str, d: f64| s.get(k).and_then(Value::as_f64).unwrap_or(d);
    let word = |s: &Map<String, Value>, k: &str, d: &'static str| s.get(k).and_then(Value::as_str).unwrap_or(d).to_string();
    let from = word(settings, "page", "letter");
    let from_size = named(&from).unwrap_or_else(|| (num(settings, "pageW", 215.9), num(settings, "pageH", 279.4)));
    if same(from_size, size) {
        turn(settings);
        return Ok(false);
    }
    // A size typed in mm that is one of Yama's pages is that page, so its layouts apply.
    let (page, (w, h)) = PAGES.iter().find(|(_, w, h)| same((*w, *h), size)).map_or(("custom", size), |(n, w, h)| (*n, (*w, *h)));
    let mut next = settings.clone();
    next.extend([("page".into(), json!(page)), ("pageW".into(), json!(w)), ("pageH".into(), json!(h)), ("skip".into(), json!([]))]);
    let mut fewer_marks = false;
    if num(settings, "offsetX", 0.0) != 0.0 || num(settings, "offsetY", 0.0) != 0.0 {
        return Err("its cards are moved on the page");
    }
    match word(settings, "registration", "none").as_str() {
        // Yama's own grid: as many cards as fit.
        "none" => {
            if ["columns", "rows"].iter().any(|k| settings.get(*k).is_some_and(|v| !v.is_null())) {
                return Err("its columns and rows were chosen for the other size");
            }
            turn(&mut next);
            if sheet(&Value::Object(next.clone())).slots < 1 {
                return Err("no card fits on that size");
            }
        }
        "scm" => {
            if settings.get("scmBorderless") == Some(&json!(true)) {
                return Err("it is Silhouette Card Maker's borderless layout");
            }
            let card = word(settings, "card", "standard");
            let layout = |page: &str| SCM.iter().find(|l| l.0 == page && l.1 == card);
            let (bleed, gap_x, gap_y) = (num(settings, "bleed", 1.0), num(settings, "gapX", 0.0), num(settings, "gapY", 0.0));
            let spaced = |gap: f64| (2.0 * bleed + gap - GAP).abs() < 0.01;
            let lined_up = layout(&from).is_some_and(|l| {
                settings.get("landscape").and_then(Value::as_bool).unwrap_or(false) == l.2
                    && num(settings, "rows", 0.0) == l.3 as f64
                    && num(settings, "columns", 0.0) == l.4 as f64
                    && bleed <= GAP / 2.0 + 0.001
                    && spaced(gap_x)
                    && spaced(gap_y)
            });
            if !lined_up {
                return Err("it isn't laid out as Silhouette Card Maker's own sheet");
            }
            let Some(&(_, _, wide, rows, cols, arm)) = layout(page) else {
                return Err("Silhouette Card Maker has no layout for that size");
            };
            if landscape.is_some_and(|l| l != wide) {
                return Err(if wide { "Silhouette Card Maker's sheet of that size is landscape" } else { "Silhouette Card Maker's sheet of that size is portrait" });
            }
            next.extend([
                ("landscape".into(), json!(wide)),
                ("rows".into(), json!(rows)),
                ("columns".into(), json!(cols)),
                ("cornerRadius".into(), Value::Null),
            ]);
            // With 4 marks a Cameo 5 Alpha scans the sheet's whole top and bottom as deep as they reach: 3 where cards sit there.
            let card_h = CARDS.iter().find(|(n, ..)| *n == card).map_or(88.0, |(_, _, h)| *h);
            let page_h = if wide { w.min(h) } else { w.max(h) };
            let top = (page_h - rows as f64 * (card_h + 2.0 * bleed) - (rows - 1) as f64 * gap_y) / 2.0;
            if num(settings, "scmMarks", 3.0) == 4.0 && top < INSET + arm.clamp(5.0, 20.0) {
                next.insert("scmMarks".into(), json!(3));
                fewer_marks = true;
            }
        }
        _ => return Err("its cutting marks were placed for the other size"),
    }
    *settings = next;
    Ok(fewer_marks)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paper(page: &str, w: Option<f64>, h: Option<f64>) -> Item {
        Item {
            id: "paper-01".into(), kind: "paper".into(), name: "Crown".into(), notes: String::new(),
            page: Some(page.into()), page_w: w, page_h: h, merged_into: None, created_at: String::new(), updated_at: String::new(),
        }
    }

    fn scm(more: Value) -> Map<String, Value> {
        let mut s = json!({"page": "letter", "pageW": 215.9, "pageH": 279.4, "landscape": true, "card": "standard", "columns": 4, "rows": 2, "bleed": 0.625, "gapX": 0, "gapY": 0,
            "registration": "scm", "scmMarks": 3, "cutMat": "electrostatic", "flip": "hand-same", "skip": [7]});
        s.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        s.as_object().unwrap().clone()
    }

    #[test]
    fn a_letter_sheet_is_laid_out_for_the_papers_own_size() {
        for a4 in [paper("a4", None, None), paper("custom", Some(297.0), Some(210.0))] {
            let mut s = scm(json!({}));
            assert!(!lay_out(&mut s, &a4, None).unwrap());
            let want = scm(json!({"page": "a4", "pageW": 210.0, "pageH": 297.0, "skip": [], "cornerRadius": null}));
            assert_eq!(s, want);
        }
        // Another turn and grid, and 4 marks where the cards would sit in the Cameo 5 Alpha's scan.
        let mut s = scm(json!({"scmMarks": 4}));
        assert!(!lay_out(&mut s, &paper("tabloid", None, None), None).unwrap());
        assert_eq!((&s["landscape"], &s["columns"], &s["rows"], &s["scmMarks"]), (&json!(false), &json!(4), &json!(4), &json!(4)));
        let mut s = scm(json!({"scmMarks": 4}));
        assert!(lay_out(&mut s, &paper("a4", None, None), None).unwrap());
        assert_eq!(s["scmMarks"], json!(3));
        // Yama's own grid fits itself to the page.
        let mut s = json!({"landscape": true, "skip": [2]}).as_object().unwrap().clone();
        lay_out(&mut s, &paper("a4", None, None), Some(false)).unwrap();
        assert_eq!((&s["page"], &s["pageW"], &s["landscape"], &s["skip"]), (&json!("a4"), &json!(210.0), &json!(false), &json!([])));
        // The turn asked for is the new sheet's, not the one it came from.
        let mut s = scm(json!({}));
        lay_out(&mut s, &paper("tabloid", None, None), Some(false)).unwrap();
        assert_eq!(s["landscape"], json!(false));
        assert!(lay_out(&mut scm(json!({})), &paper("tabloid", None, None), Some(true)).unwrap_err().contains("portrait"));
    }

    #[test]
    fn the_same_size_or_none_saved_changes_nothing_and_what_cannot_carry_over_is_refused() {
        let mut none = paper("a4", None, None);
        none.page = None;
        for same in [paper("letter", None, None), paper("custom", Some(279.0), Some(216.0)), none] {
            let mut s = scm(json!({"columns": 3}));
            lay_out(&mut s, &same, None).unwrap();
            assert_eq!(s, scm(json!({"columns": 3})));
        }
        for (more, to) in [
            (json!({"columns": 3}), "a4"),
            (json!({"landscape": false}), "a4"),
            (json!({"bleed": 1}), "a4"),
            (json!({"offsetX": 2}), "a4"),
            (json!({"scmBorderless": true}), "a4"),
            (json!({"registration": "silhouette"}), "a4"),
            (json!({"registration": "none"}), "a4"),
            (json!({}), "superb"),
        ] {
            let mut s = scm(more.clone());
            assert!(lay_out(&mut s, &paper(to, None, None), None).is_err(), "{more} {to}");
            assert_eq!(s, scm(more));
        }
    }
}
