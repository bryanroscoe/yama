use super::*;
use crate::testutil;
use axum::body::Body;
use axum::http::{Method, Request};
use std::sync::atomic::AtomicUsize;
use tower::ServiceExt;

const SOL: &str = "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE";
const BOLT: &str = "1Bolt0pUcye9n_0RtaDNVl2xPrQgn7CYfAB";
const DELVER_BACK: &str = "1DelverBack_0RtaDNVl2xPrQgn7CYfAB";
const BACK: &str = "1LrVX0pUcye9n_0RtaDNVl2xPrQgn7CYf";
const GONE: &str = "1Gone00000000000000000000000000000";
const BUSY: &str = "1Busy00000000000000000000000000000";
const ORACLE_SOL: &str = "00000000-0000-4000-8000-00000000501a";
const PRINT_SOL: &str = "11111111-1111-4111-8111-111111111111";
const PID_A: &str = "6f1c1a2e-0000-4000-8000-0000000000aa";
const PID_B: &str = "6f1c1a2e-0000-4000-8000-0000000000bb";

/// An MPC-shaped picture (69 × 94 mm at 10 px/mm, 3 mm bleed) in `format`: blue outside `box_rect`,
/// red inside.
fn mpc_image_for(format: image::ImageFormat, box_rect: [f64; 4]) -> Vec<u8> {
    let (w, h) = (690u32, 940u32);
    let b = bleed_px(w as f64, h as f64);
    let (cw, ch) = (w as f64 - 2.0 * b, h as f64 - 2.0 * b);
    let img = image::RgbImage::from_fn(w, h, |x, y| {
        let (u, v) = ((x as f64 - b) / cw, (y as f64 - b) / ch);
        if u >= box_rect[0] && u < box_rect[2] && v >= box_rect[1] && v < box_rect[3] { image::Rgb([220, 10, 10]) } else { image::Rgb([10, 10, 220]) }
    });
    let mut out = std::io::Cursor::new(Vec::new());
    img.write_to(&mut out, format).unwrap();
    out.into_inner()
}

/// An MPC-shaped picture (69 × 94 mm at 10 px/mm, 3 mm bleed) in `format`: blue outside the
/// modern art box, red inside.
fn mpc_image(format: image::ImageFormat) -> Vec<u8> {
    mpc_image_for(format, MODERN_ART)
}

fn mpc_jpeg() -> Vec<u8> {
    mpc_image(image::ImageFormat::Jpeg)
}

/// A stand-in embedder: the mean colour, spread over 128 numbers and normalised.
struct Colour;
impl Embed for Colour {
    fn embed(&self, rgb: &[u8]) -> anyhow::Result<Vec<f32>> {
        let n = (rgb.len() / 3) as f32;
        let mean = |c: usize| rgb.iter().skip(c).step_by(3).map(|&x| x as f32).sum::<f32>() / n;
        let (r, g, b) = (mean(0), mean(1), mean(2));
        let v: Vec<f32> = (0..DIM).map(|i| [r, g, b][i % 3] + 1.0).collect();
        let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        Ok(v.into_iter().map(|x| x / norm).collect())
    }
}

/// Fetches by Drive id: images for most, 404 for GONE, 503 for BUSY. Counts requests.
fn fake_fetch(calls: Arc<AtomicUsize>) -> Fetch {
    let jpeg = Arc::new(mpc_jpeg());
    Arc::new(move |url: String| {
        let (jpeg, calls) = (jpeg.clone(), calls.clone());
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            assert!(url.starts_with("https://img.mpcautofill.com/") && url.ends_with("-small-google_drive"), "{url}");
            Ok(if url.contains(GONE) {
                Fetched::Missing
            } else if url.contains(BUSY) {
                Fetched::Unavailable { retry_after: None, why: "HTTP 503".into() }
            } else {
                Fetched::Image(jpeg.to_vec())
            })
        })
    })
}

/// One run, waiting its turn: runs are one at a time in the process (`run`), and tests run side by side.
async fn run_turn(pool: &SqlitePool, data_dir: &Path, fetch: Fetch, embedder: Option<Arc<dyn Embed>>, opts: &Options) -> anyhow::Result<Report> {
    loop {
        let r = run(pool, data_dir, fetch.clone(), embedder.clone(), opts).await?;
        if !r.busy {
            return Ok(r);
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn quick() -> Options {
    Options { pause: Some(Duration::from_millis(1)), backoff: Some(Duration::from_millis(1)), ..Options::default() }
}

fn image(id: &str, name: &str) -> Image {
    Image { id: id.into(), name: name.into(), source: "JuxT Cardbacks".into(), dpi: Some(1200), size: None, ext: None, tags: vec![] }
}

#[test]
fn the_bleed_comes_off_and_the_art_box_is_what_is_embedded() {
    // 3 mm a side at 10 px/mm, as MPC Autofill's scans carry; a picture of the card exactly has none.
    assert!((bleed_px(690.0, 940.0) - 30.0).abs() < 0.5);
    assert_eq!(bleed_px(630.0, 880.0), 0.0);
    for fmt in [image::ImageFormat::Jpeg, image::ImageFormat::Png] {
        let img = mpc_image(fmt);
        let rgb = art_input(&img, "modern").unwrap();
        assert_eq!(rgb.len(), INPUT * INPUT * 3);
        // Nothing of the blue around the art box got in (its edges a pixel's blend at most).
        let blue = rgb.chunks_exact(3).filter(|p| p[2] > 128).count();
        assert!(blue < INPUT * 2, "{fmt:?}: {blue} blue pixels");
        // An extended-art image is cut full width: the blue at the sides gets in.
        let wide = art_input(&img, "extended").unwrap();
        assert!(wide.chunks_exact(3).filter(|p| p[2] > 128).count() > INPUT * 8);
    }
    assert!(art_input(b"not an image", "modern").is_err());

    // Old / retro frame uses OLD_ART (centered narrower and slightly higher than modern).
    let old_img = mpc_image_for(image::ImageFormat::Png, OLD_ART);
    let old = art_input(&old_img, "old").unwrap();
    assert_eq!(old.len(), INPUT * INPUT * 3);
    assert!(old.chunks_exact(3).filter(|p| p[2] > 128).count() < INPUT * 2);
    // Cutting an old-frame image with the wider modern box brings in side blue pixels.
    let wrong_modern = art_input(&old_img, "modern").unwrap();
    assert!(wrong_modern.chunks_exact(3).filter(|p| p[2] > 128).count() > INPUT * 8);
}

#[tokio::test]
async fn a_projects_mpc_images_are_faces_and_backs_each_once_per_frame() {
    let (app, pool) = testutil::app().await;
    let (owner, token) = testutil::user(&pool, "maker@example.com").await;
    let doc = json!({
        "cards": [
            {"id": "a", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": SOL, "source": "Chilli", "tags": ["Upscaled Scan"]}},
            {"id": "b", "name": "Delver of Secrets", "count": 1, "backName": "Insectile Aberration", "front": {"src": "scryfall", "id": PRINT_SOL}, "back": {"src": "mpc", "id": DELVER_BACK}},
            {"id": "c", "name": "Lightning Bolt", "count": 1, "front": {"src": "mpc", "id": BOLT}, "back": {"src": "mpc", "id": BACK}},
            {"id": "d", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": SOL}},
            {"id": "e", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": SOL, "tags": ["Extended-Art"]}}
        ],
        "back": {"src": "mpc", "id": BACK}
    });
    put_project(&app, &token, PID_A, doc).await;
    let uses = owner_uses(&pool, &owner).await.unwrap();
    let mut got: Vec<(&str, &str, &str, bool, &str)> = uses.iter().map(|u| (u.drive_id.as_str(), u.kind, u.name.as_str(), u.back_face, u.frame)).collect();
    got.sort();
    let mut want = vec![
        (SOL, "card", "Sol Ring", false, "modern"),
        (SOL, "card", "Sol Ring", false, "extended"),
        (DELVER_BACK, "card", "Insectile Aberration", true, "modern"),
        (BOLT, "card", "Lightning Bolt", false, "modern"),
        (BACK, "back", "", false, "modern"),
    ];
    want.sort();
    assert_eq!(got, want);
    let sol = uses.iter().find(|u| u.drive_id == SOL && u.frame == "modern").unwrap();
    assert_eq!(sol.tags, ["Upscaled Scan"]);
    assert_eq!(sol.oracle_id.as_deref(), Some(ORACLE_SOL));
}

#[test]
fn a_failed_image_waits_longer_each_time_and_is_given_up_on() {
    let t0 = chrono::DateTime::parse_from_rfc3339("2026-12-10T00:00:00Z").unwrap().with_timezone(&chrono::Utc);
    let at = "2026-12-10T00:00:00Z";
    assert!(due_at(0, None, t0));
    assert!(!due_at(1, Some(at), t0 + chrono::Duration::minutes(59)));
    assert!(due_at(1, Some(at), t0 + chrono::Duration::hours(1)));
    assert!(!due_at(3, Some(at), t0 + chrono::Duration::hours(3)));
    assert!(due_at(3, Some(at), t0 + chrono::Duration::hours(4)));
    assert!(!due_at(MAX_TRIES, Some(at), t0 + chrono::Duration::days(365)));
    assert_eq!(retry_wait(40), chrono::Duration::hours(RETRY_CAP_HOURS));
}

async fn put_project(app: &axum::Router, token: &str, id: &str, doc: Value) {
    let (status, body) = testutil::send(app, Method::PUT, &format!("/api/print/projects/{id}"), Some(token), Some(json!({"name": "Proxies", "doc": doc, "version": 0}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

async fn embed_all(pool: &SqlitePool) {
    sqlx::query("UPDATE mpc_embeddings SET vec = ? WHERE vec IS NULL").bind(vec![0u8; DIM * 2]).execute(pool).await.unwrap();
}

async fn sol_ring(pool: &SqlitePool) {
    sqlx::query("INSERT INTO cards (oracle_id, name, layout, color_identity, colors, cmc, updated_at) VALUES (?, 'Sol Ring', 'normal', '', '', 1, '2026-10-28')")
        .bind(ORACLE_SOL)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('sol ring', ?)").bind(ORACLE_SOL).execute(pool).await.unwrap();
    for (id, set, released) in [(PRINT_SOL, "c21", "2021-04-23"), ("22222222-2222-4222-8222-222222222222", "lea", "1993-08-05")] {
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, updated_at) VALUES (?, ?, 'Sol Ring', ?, 'Set', '263', 'en', ?, '2026-10-28')")
            .bind(id)
            .bind(ORACLE_SOL)
            .bind(set)
            .bind(released)
            .execute(pool)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn saving_a_project_queues_its_mpc_images() {
    let (app, pool) = testutil::app().await;
    let (owner, token) = testutil::user(&pool, "maker@example.com").await;
    put_project(&app, &token, PID_A, json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": SOL, "tags": ["Extended-Art"]}}], "back": {"src": "mpc", "id": BACK}})).await;
    let rows: Vec<(String, String, String, Option<Vec<u8>>)> =
        sqlx::query_as("SELECT drive_id, kind, frame, vec FROM mpc_embeddings ORDER BY drive_id").fetch_all(&pool).await.unwrap();
    assert_eq!(rows, [(BACK.to_string(), "back".to_string(), "modern".to_string(), None), (SOL.to_string(), "card".to_string(), "extended".to_string(), None)]);
    // Saved again: nothing new.
    assert_eq!(enqueue_project(&pool, &owner, PID_A).await.unwrap(), 0);
    // Another account can't queue anything by naming this project.
    let (other, _) = testutil::user(&pool, "other@example.com").await;
    sqlx::query("DELETE FROM mpc_embeddings").execute(&pool).await.unwrap();
    assert_eq!(enqueue_project(&pool, &other, PID_A).await.unwrap(), 0);
}

#[tokio::test]
async fn an_account_gets_only_its_own_projects_mpc_images() {
    let (app, pool) = testutil::app().await;
    sol_ring(&pool).await;
    let (_, alice) = testutil::user(&pool, "alice@example.com").await;
    let (_, bob) = testutil::user(&pool, "bob@example.com").await;
    put_project(&app, &alice, PID_A, json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": SOL, "source": "Chilli"}}]})).await;
    put_project(&app, &bob, PID_B, json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": BOLT}}], "back": {"src": "mpc", "id": BACK}})).await;

    // Nothing embedded yet: no rows, the images waiting.
    let (status, a) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&alice), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(a["rows"], json!([]));
    assert_eq!(a["pending"], 1);

    embed_all(&pool).await;
    let (_, a) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&alice), None).await;
    assert_eq!(a["rows"], json!([[SOL, "Sol Ring", "Chilli", [], "card", PRINT_SOL, "c21", "263"]]), "the newest English printing, by Oracle id");
    assert_eq!(a["frames"], json!(["modern"]));
    assert_eq!(a["pending"], 0);
    assert_eq!(base64::engine::general_purpose::STANDARD.decode(a["vectors"].as_str().unwrap()).unwrap().len(), DIM * 2);

    // Bob's: his face (named, so filed as Sol Ring too) and his card back; never Alice's image.
    let (_, b) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&bob), None).await;
    let mut kinds: Vec<(&str, &str)> = b["rows"].as_array().unwrap().iter().map(|r| (r[0].as_str().unwrap(), r[4].as_str().unwrap())).collect();
    kinds.sort();
    let mut want = vec![(BOLT, "card"), (BACK, "back")];
    want.sort();
    assert_eq!(kinds, want);
    assert!(!b.to_string().contains(SOL));
    assert!(!a.to_string().contains(BOLT) && !a.to_string().contains(BACK));

    // Signed out: nothing.
    let (status, _) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn card_backs_are_embedded_served_and_failures_back_off() {
    let (app, pool) = testutil::app().await;
    let (_, token) = testutil::user(&pool, "scan@example.com").await;
    let data = tempfile::tempdir().unwrap();
    upsert_backs(&pool, &[image(BACK, "Proxy The Gathering"), image(GONE, "Deleted"), image("short", "Not a Drive id")]).await.unwrap();
    assert_eq!(backs_info(&pool).await, None, "nothing embedded, nothing named in the bundle info");

    let calls = Arc::new(AtomicUsize::new(0));
    let t0 = chrono::Utc::now();
    let opts = Options { now: Some(t0), ..quick() };
    let r = run_turn(&pool, data.path(), fake_fetch(calls.clone()), Some(Arc::new(Colour)), &opts).await.unwrap();
    assert_eq!((r.embedded, r.failed, r.stopped.clone(), r.more), (1, 1, None, false));
    let (tries, error): (i64, Option<String>) = sqlx::query_as("SELECT tries, error FROM mpc_embeddings WHERE drive_id = ?").bind(GONE).fetch_one(&pool).await.unwrap();
    assert_eq!(tries, 1);
    assert!(error.unwrap().contains("no such image"));

    // At once again: the missing one isn't asked for; an hour on, it is.
    calls.store(0, Ordering::SeqCst);
    let r = run_turn(&pool, data.path(), fake_fetch(calls.clone()), Some(Arc::new(Colour)), &Options { now: Some(t0 + chrono::Duration::minutes(5)), ..quick() }).await.unwrap();
    assert_eq!((r.embedded, r.failed, calls.load(Ordering::SeqCst)), (0, 0, 0));
    let r = run_turn(&pool, data.path(), fake_fetch(calls.clone()), Some(Arc::new(Colour)), &Options { now: Some(t0 + chrono::Duration::minutes(61)), ..quick() }).await.unwrap();
    assert_eq!((r.failed, calls.load(Ordering::SeqCst)), (1, 1));

    // MPC Autofill down: the run stops after four in a row and charges nothing.
    upsert_backs(&pool, &[image(BUSY, "Busy")]).await.unwrap();
    let r = run_turn(&pool, data.path(), fake_fetch(calls.clone()), Some(Arc::new(Colour)), &quick()).await.unwrap();
    assert_eq!(r.stopped.as_deref(), Some("HTTP 503"));
    let tries: i64 = sqlx::query_scalar("SELECT tries FROM mpc_embeddings WHERE drive_id = ?").bind(BUSY).fetch_one(&pool).await.unwrap();
    assert_eq!(tries, 0);

    // Served: the embedded back only, its vector from the art box, named by hash in the bundle info.
    let (status, v) = testutil::send(&app, Method::GET, "/api/scan/mpc-backs", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v["rows"], json!([[BACK, "Proxy The Gathering", "JuxT Cardbacks"]]));
    let halves = base64::engine::general_purpose::STANDARD.decode(v["vectors"].as_str().unwrap()).unwrap();
    let first: Vec<f32> = halves.chunks_exact(2).map(|b| half::f16::from_bits(u16::from_le_bytes([b[0], b[1]])).to_f32()).collect();
    assert!(first[0] > first[2], "the red art box, not the blue around it");
    let (url, bytes, rows) = backs_info(&pool).await.unwrap();
    assert_eq!(rows, 1);
    assert!(bytes > 0 && url.starts_with("/api/scan/mpc-backs?v="));

    // The same answer again is 304 with its ETag.
    let get = |etag: Option<String>| {
        let mut req = Request::builder().method(Method::GET).uri("/api/scan/mpc-backs").header(header::AUTHORIZATION, format!("Bearer {token}"));
        if let Some(e) = etag {
            req = req.header(header::IF_NONE_MATCH, e);
        }
        app.clone().oneshot(req.body(Body::empty()).unwrap())
    };
    let res = get(None).await.unwrap();
    let etag = res.headers().get(header::ETAG).unwrap().to_str().unwrap().to_string();
    assert_eq!(etag, format!("\"{}\"", url.rsplit('=').next().unwrap()));
    assert_eq!(get(Some(etag)).await.unwrap().status(), StatusCode::NOT_MODIFIED);

    // A card back never shows in an account's own supplement unless its projects use it.
    let (_, mine) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&token), None).await;
    assert_eq!(mine["rows"], json!([]));
}

#[tokio::test]
async fn a_projects_own_card_back_is_never_served_publicly() {
    let (app, pool) = testutil::app().await;
    let (_, alice) = testutil::user(&pool, "alice@example.com").await;
    let (_, bob) = testutil::user(&pool, "bob@example.com").await;
    const PRIVATE_BACK: &str = "1PrivateBack0000000000000000000000";
    // The catalog has one back; Alice's project uses a back of her own that the catalog doesn't list.
    upsert_backs(&pool, &[image(BACK, "Proxy The Gathering")]).await.unwrap();
    put_project(&app, &alice, PID_A, json!({"cards": [], "back": {"src": "mpc", "id": PRIVATE_BACK, "name": "Alice's back"}})).await;
    embed_all(&pool).await;
    let (kind, in_catalog): (String, i64) =
        sqlx::query_as("SELECT kind, in_catalog FROM mpc_embeddings WHERE drive_id = ?").bind(PRIVATE_BACK).fetch_one(&pool).await.unwrap();
    assert_eq!((kind.as_str(), in_catalog), ("back", 0));

    // Signed out: the catalog's back only.
    let (status, v) = testutil::send(&app, Method::GET, "/api/scan/mpc-backs", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v["rows"], json!([[BACK, "Proxy The Gathering", "JuxT Cardbacks"]]));
    assert!(!v.to_string().contains(PRIVATE_BACK));
    assert_eq!(backs_info(&pool).await.map(|(_, _, rows)| rows), Some(1));

    // Alice's own supplement has it; Bob's doesn't.
    let (_, a) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&alice), None).await;
    assert!(a["rows"].as_array().unwrap().iter().any(|r| r[0] == PRIVATE_BACK && r[4] == "back"), "{a}");
    let (_, b) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&bob), None).await;
    assert!(!b.to_string().contains(PRIVATE_BACK));

    // Saving a project that names a catalog back never rewrites the catalog's words, and a catalog
    // sync never makes a project's own back public.
    put_project(&app, &bob, PID_B, json!({"cards": [], "back": {"src": "mpc", "id": BACK, "name": "Bob's name for it", "source": "Bob"}})).await;
    let (name, source, in_catalog): (String, String, i64) =
        sqlx::query_as("SELECT card_name, source, in_catalog FROM mpc_embeddings WHERE drive_id = ?").bind(BACK).fetch_one(&pool).await.unwrap();
    assert_eq!((name.as_str(), source.as_str(), in_catalog), ("Proxy The Gathering", "JuxT Cardbacks", 1));
    upsert_backs(&pool, &[image(BACK, "Proxy The Gathering")]).await.unwrap();
    let (_, v) = testutil::send(&app, Method::GET, "/api/scan/mpc-backs", None, None).await;
    assert!(!v.to_string().contains(PRIVATE_BACK));
}

/// A local server: `/big` streams more than the cap with no Content-Length, `/small` a few bytes,
/// `/hop` redirects to `/small`.
async fn local_images() -> String {
    use axum::response::Redirect;
    let big = || async {
        let chunks = (0..64).map(|_| Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![0u8; 4096])));
        Body::from_stream(futures_util::stream::iter(chunks))
    };
    let app = axum::Router::new()
        .route("/big", axum::routing::get(big))
        .route("/small", axum::routing::get(|| async { "tiny" }))
        .route("/hop", axum::routing::get(|| async { Redirect::temporary("/small") }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn a_body_past_the_cap_is_refused_without_a_content_length_and_redirects_are_not_followed() {
    let base = local_images().await;
    let http = mpc_client();
    // Chunked, no Content-Length: refused once the bytes read pass the cap.
    let res = http.get(format!("{base}/big")).send().await.unwrap();
    assert!(res.content_length().is_none(), "the test body must carry no Content-Length");
    let err = fetch_capped(&http, &format!("{base}/big"), 64 * 1024).await.unwrap_err();
    assert!(format!("{err}").contains("too large"), "{err}");
    match fetch_capped(&http, &format!("{base}/big"), 1 << 20).await.unwrap() {
        Fetched::Image(b) => assert_eq!(b.len(), 64 * 4096),
        _ => panic!("under the cap it's an image"),
    }
    // A redirect is never followed: it's refused as it stands.
    let res = http.get(format!("{base}/hop")).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 307);
    let err = fetch_capped(&http, &format!("{base}/hop"), MAX_BYTES).await.unwrap_err();
    assert!(format!("{err}").contains("HTTP 307"), "{err}");
    // Only MPC Autofill's host is asked at all.
    let fetch = mpc_fetch(http);
    assert!(fetch(format!("{base}/small")).await.is_err());
}

#[test]
fn an_image_past_the_decoder_limits_is_refused_before_its_pixels() {
    // Small to send, but wider than any MPC image: the header alone refuses it.
    let wide = image::RgbImage::from_pixel(MAX_SIDE + 100, 16, image::Rgb([1, 2, 3]));
    let mut jpeg = std::io::Cursor::new(Vec::new());
    wide.write_to(&mut jpeg, image::ImageFormat::Jpeg).unwrap();
    let err = art_input(jpeg.get_ref(), "modern").unwrap_err();
    assert!(format!("{err:#}").contains("decoding the MPC image"), "{err:#}");
    assert!(!format!("{err:#}").contains(" × "), "refused by the decoder's limits, not after decoding: {err:#}");
    assert!(decode_limited(&mpc_jpeg()).is_ok());
}

#[tokio::test]
async fn shared_rows_keep_none_of_a_projects_own_words() {
    let (app, pool) = testutil::app().await;
    sol_ring(&pool).await;
    let (_, alice) = testutil::user(&pool, "alice@example.com").await;
    put_project(
        &app,
        &alice,
        PID_A,
        json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": SOL, "source": "Alice's secret source", "tags": ["Extended-Art"]}}], "back": {"src": "mpc", "id": BACK, "name": "Alice's back", "source": "Alice"}}),
    )
    .await;
    let rows: Vec<(String, String, String, String)> =
        sqlx::query_as("SELECT card_name, source, tags, frame FROM mpc_embeddings ORDER BY drive_id").fetch_all(&pool).await.unwrap();
    assert_eq!(
        rows,
        [("".into(), "".into(), "[]".into(), "modern".into()), ("".into(), "".into(), "[]".into(), "extended".into())],
        "only the frame is kept from the project"
    );
    // Alice's own supplement still carries her words, read from her own project.
    embed_all(&pool).await;
    let (_, a) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&alice), None).await;
    let rows = a["rows"].as_array().unwrap();
    assert!(rows.iter().any(|r| r[0] == SOL && r[1] == "Sol Ring" && r[2] == "Alice's secret source" && r[3] == json!(["Extended-Art"])), "{a}");
    assert!(rows.iter().any(|r| r[0] == BACK && r[1] == "Alice's back" && r[2] == "Alice"), "{a}");
}

#[tokio::test]
async fn deleting_an_account_drops_the_vectors_only_its_projects_named() {
    let (app, pool) = testutil::app().await;
    let (alice_id, alice) = testutil::user(&pool, "alice@example.com").await;
    let (_, bob) = testutil::user(&pool, "bob@example.com").await;
    const ALICE_ONLY: &str = "1AliceOnly00000000000000000000000";
    // The catalog lists BACK; Alice's project names it, SOL (Bob's too) and an image only she uses.
    upsert_backs(&pool, &[image(BACK, "Proxy The Gathering")]).await.unwrap();
    put_project(
        &app,
        &alice,
        PID_A,
        json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": SOL}}, {"id": "b", "name": "Bolt", "count": 1, "front": {"src": "mpc", "id": ALICE_ONLY}}], "back": {"src": "mpc", "id": BACK}}),
    )
    .await;
    put_project(&app, &bob, PID_B, json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": SOL}}]})).await;
    embed_all(&pool).await;

    let mut tx = pool.begin().await.unwrap();
    crate::admin::delete::delete_rows(&mut tx, &alice_id).await.unwrap();
    tx.commit().await.unwrap();

    let left: Vec<(String, i64)> = sqlx::query_as("SELECT drive_id, in_catalog FROM mpc_embeddings ORDER BY drive_id").fetch_all(&pool).await.unwrap();
    let mut want = vec![(BACK.to_string(), 1), (SOL.to_string(), 0)];
    want.sort();
    assert_eq!(left, want, "the catalog's back and Bob's image stay; Alice's own image goes");
}

#[tokio::test]
async fn a_catalog_sync_keeps_a_project_rows_other_frame_and_its_vector() {
    let (app, pool) = testutil::app().await;
    let (_, alice) = testutil::user(&pool, "alice@example.com").await;
    // A project uses BACK as an extended-art card face before the catalog lists it as a card back.
    put_project(&app, &alice, PID_A, json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": BACK, "tags": ["Extended Art"]}}]})).await;
    sqlx::query("UPDATE mpc_embeddings SET vec = ?, embedded_at = '2026-12-01T00:00:00Z' WHERE drive_id = ?").bind(vec![1u8; DIM * 2]).bind(BACK).execute(&pool).await.unwrap();
    upsert_backs(&pool, &[image(BACK, "Proxy The Gathering")]).await.unwrap();
    let rows: Vec<(String, Option<Vec<u8>>, i64, i64)> =
        sqlx::query_as("SELECT frame, vec, tries, in_catalog FROM mpc_embeddings WHERE drive_id = ? ORDER BY frame").bind(BACK).fetch_all(&pool).await.unwrap();
    assert_eq!(rows, [("extended".into(), Some(vec![1u8; DIM * 2]), 0, 0), ("modern".into(), None, 0, 1)], "the catalog's own row in its frame; Alice's cut kept");

    // Already in the catalog's frame: the vector stays.
    embed_all(&pool).await;
    upsert_backs(&pool, &[image(BACK, "Proxy The Gathering")]).await.unwrap();
    let vec: Option<Vec<u8>> = sqlx::query_scalar("SELECT vec FROM mpc_embeddings WHERE drive_id = ? AND frame = 'modern'").bind(BACK).fetch_one(&pool).await.unwrap();
    assert!(vec.is_some());

    // A catalog row in another frame (an older catalog's) stops being the catalog's; with no project
    // naming it in that frame, it goes.
    sqlx::query("INSERT INTO mpc_embeddings (drive_id, model_version, kind, frame, in_catalog, created_at) VALUES (?, ?, 'back', 'extended', 1, '2026-12-01T00:00:00Z')")
        .bind(GONE)
        .bind(model_version())
        .execute(&pool)
        .await
        .unwrap();
    upsert_backs(&pool, &[image(GONE, "Deleted")]).await.unwrap();
    let left: Vec<(String, i64)> = sqlx::query_as("SELECT frame, in_catalog FROM mpc_embeddings WHERE drive_id = ?").bind(GONE).fetch_all(&pool).await.unwrap();
    assert_eq!(left, [("modern".into(), 1)]);
}

#[tokio::test]
async fn two_accounts_cutting_one_image_in_two_frames_keep_a_row_each() {
    let (app, pool) = testutil::app().await;
    sol_ring(&pool).await;
    let (_, alice) = testutil::user(&pool, "alice@example.com").await;
    let (_, bob) = testutil::user(&pool, "bob@example.com").await;
    // The same Drive id, not in the catalog: Alice tags it extended art, Bob doesn't.
    put_project(&app, &alice, PID_A, json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": SOL, "tags": ["Extended-Art"]}}]})).await;
    put_project(&app, &bob, PID_B, json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "oracleId": ORACLE_SOL, "front": {"src": "mpc", "id": SOL}}]})).await;
    let frames: Vec<String> = sqlx::query_scalar("SELECT frame FROM mpc_embeddings WHERE drive_id = ? ORDER BY frame").bind(SOL).fetch_all(&pool).await.unwrap();
    assert_eq!(frames, ["extended", "modern"]);

    let data = tempfile::tempdir().unwrap();
    let r = run_turn(&pool, data.path(), fake_fetch(Arc::new(AtomicUsize::new(0))), Some(Arc::new(Colour)), &quick()).await.unwrap();
    assert_eq!((r.embedded, r.failed), (2, 0));
    let vecs: HashMap<String, Vec<u8>> = sqlx::query_as::<_, (String, Vec<u8>)>("SELECT frame, vec FROM mpc_embeddings WHERE drive_id = ?")
        .bind(SOL)
        .fetch_all(&pool)
        .await
        .unwrap()
        .into_iter()
        .collect();
    assert_ne!(vecs["extended"], vecs["modern"], "each cut its own vector");

    // Each account's supplement carries its own cut.
    for (token, frame) in [(&alice, "extended"), (&bob, "modern")] {
        let (_, s) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(token), None).await;
        assert_eq!(s["frames"], json!([frame]), "{s}");
        let got = base64::engine::general_purpose::STANDARD.decode(s["vectors"].as_str().unwrap()).unwrap();
        assert_eq!(got, vecs[frame]);
    }
}

#[tokio::test]
async fn an_old_frames_failure_never_touches_the_catalogs_new_row() {
    let (app, pool) = testutil::app().await;
    let (_, alice) = testutil::user(&pool, "alice@example.com").await;
    // Alice's extended cut of GONE is queued; while it's being fetched (and found missing) the catalog
    // starts listing GONE as a card back, in its own frame.
    put_project(&app, &alice, PID_A, json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": GONE, "tags": ["Extended-Art"]}}]})).await;
    let promote = pool.clone();
    let fetch: Fetch = Arc::new(move |_url: String| {
        let pool = promote.clone();
        Box::pin(async move {
            upsert_backs(&pool, &[image(GONE, "Deleted")]).await.unwrap();
            Ok(Fetched::Missing)
        })
    });
    let data = tempfile::tempdir().unwrap();
    let r = run_turn(&pool, data.path(), fetch, Some(Arc::new(Colour)), &quick()).await.unwrap();
    assert_eq!(r.failed, 1);
    let rows: Vec<(String, i64, Option<String>, Option<String>, i64)> =
        sqlx::query_as("SELECT frame, tries, failed_at, error, in_catalog FROM mpc_embeddings WHERE drive_id = ? ORDER BY frame").bind(GONE).fetch_all(&pool).await.unwrap();
    assert_eq!(rows.len(), 2, "{:?}", rows.iter().map(|r| &r.0).collect::<Vec<_>>());
    let (old, new) = (&rows[0], &rows[1]);
    assert_eq!((old.0.as_str(), old.1, old.4), ("extended", 1, 0), "the failure is charged to the frame that failed");
    assert!(old.2.is_some());
    assert_eq!((new.0.as_str(), new.1, new.2.clone(), new.3.clone(), new.4), ("modern", 0, None, None, 1), "the catalog's row is untouched");
}

#[tokio::test]
async fn an_account_deleted_mid_queue_or_mid_fetch_leaves_no_row() {
    let (app, pool) = testutil::app().await;
    let (alice_id, alice) = testutil::user(&pool, "alice@example.com").await;
    const ALICE_ONLY: &str = "1AliceOnly00000000000000000000000";
    put_project(&app, &alice, PID_A, json!({"cards": [{"id": "a", "name": "Bolt", "count": 1, "front": {"src": "mpc", "id": ALICE_ONLY}}]})).await;
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM mpc_embeddings").fetch_one(&pool).await.unwrap(), 1);

    // The worker has the row in hand when the account's deletion commits during its fetch: the
    // vector it then makes has no row to land in, and none is made again.
    let deleter = pool.clone();
    let id = alice_id.clone();
    let jpeg = Arc::new(mpc_jpeg());
    let fetch: Fetch = Arc::new(move |_url: String| {
        let (pool, id, jpeg) = (deleter.clone(), id.clone(), jpeg.clone());
        Box::pin(async move {
            let mut tx = pool.begin().await.unwrap();
            crate::admin::delete::delete_rows(&mut tx, &id).await.unwrap();
            tx.commit().await.unwrap();
            Ok(Fetched::Image(jpeg.to_vec()))
        })
    });
    let data = tempfile::tempdir().unwrap();
    run_turn(&pool, data.path(), fetch, Some(Arc::new(Colour)), &quick()).await.unwrap();
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM mpc_embeddings").fetch_one(&pool).await.unwrap(), 0);

    // Requests still in flight from before the deletion (a project save's queueing, the scanner's
    // supplement) make nothing: they read the projects as they write, and there are none.
    assert_eq!(enqueue_project(&pool, &alice_id, PID_A).await.unwrap(), 0);
    assert_eq!(enqueue_owner(&pool, &alice_id).await.unwrap(), 0);
    assert_eq!(supplement(&pool, &alice_id).await.unwrap().rows, 0);
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM mpc_embeddings").fetch_one(&pool).await.unwrap(), 0);
}

#[tokio::test]
async fn the_worker_drops_a_row_no_project_names_any_more_instead_of_fetching_it() {
    let (app, pool) = testutil::app().await;
    let (_, alice) = testutil::user(&pool, "alice@example.com").await;
    put_project(&app, &alice, PID_A, json!({"cards": [{"id": "a", "name": "Bolt", "count": 1, "front": {"src": "mpc", "id": BOLT}}]})).await;
    // The project is changed to another image before the worker gets to it.
    let (status, body) = testutil::send(
        &app,
        Method::PUT,
        &format!("/api/print/projects/{PID_A}"),
        Some(&alice),
        Some(json!({"name": "Proxies", "doc": {"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": SOL}}]}, "version": 1})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let calls = Arc::new(AtomicUsize::new(0));
    let data = tempfile::tempdir().unwrap();
    let r = run_turn(&pool, data.path(), fake_fetch(calls.clone()), Some(Arc::new(Colour)), &quick()).await.unwrap();
    assert_eq!((r.embedded, calls.load(Ordering::SeqCst)), (1, 1), "only SOL is fetched");
    let left: Vec<String> = sqlx::query_scalar("SELECT drive_id FROM mpc_embeddings").fetch_all(&pool).await.unwrap();
    assert_eq!(left, [SOL]);
}

#[tokio::test]
async fn replacing_or_deleting_a_project_prunes_embedded_unreferenced_rows() {
    let (app, pool) = testutil::app().await;
    upsert_backs(&pool, &[image(BACK, "Catalog Back")]).await.unwrap();
    let (_, alice) = testutil::user(&pool, "alice@example.com").await;
    let (_, bob) = testutil::user(&pool, "bob@example.com").await;

    // Alice uses SOL in modern; Bob uses the same Drive id in extended; BACK is in the catalog.
    put_project(&app, &alice, PID_A, json!({"cards": [{"id": "a", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": SOL}}]})).await;
    put_project(&app, &bob, PID_B, json!({"cards": [{"id": "b", "name": "Sol Ring", "count": 1, "front": {"src": "mpc", "id": SOL, "tags": ["Extended Art"]}}]})).await;
    embed_all(&pool).await;
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM mpc_embeddings WHERE vec IS NOT NULL").fetch_one(&pool).await.unwrap();
    assert_eq!(total, 3);

    // Replacing Alice's project to BOLT prunes the already-embedded (SOL, modern) row right away,
    // while Bob's (SOL, extended) row and the catalog BACK stay.
    let (status, body) = testutil::send(
        &app,
        Method::PUT,
        &format!("/api/print/projects/{PID_A}"),
        Some(&alice),
        Some(json!({"name": "Proxies", "doc": {"cards": [{"id": "a", "name": "Bolt", "count": 1, "front": {"src": "mpc", "id": BOLT}}]}, "version": 1})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    embed_all(&pool).await;
    let rows: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT drive_id, frame, in_catalog FROM mpc_embeddings ORDER BY drive_id, frame").fetch_all(&pool).await.unwrap();
    let mut want = vec![(BACK.into(), "modern".into(), 1), (BOLT.into(), "modern".into(), 0), (SOL.into(), "extended".into(), 0)];
    want.sort();
    assert_eq!(rows, want, "replacing drops Alice's old modern row even once embedded, keeping Bob's extended row and the catalog");

    // Deleting Alice's project drops its already-embedded BOLT row right away too.
    let (status, body) = testutil::send(&app, Method::DELETE, &format!("/api/print/projects/{PID_A}"), Some(&alice), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let rows: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT drive_id, frame, in_catalog FROM mpc_embeddings ORDER BY drive_id, frame").fetch_all(&pool).await.unwrap();
    let mut want_after = vec![(BACK.into(), "modern".into(), 1), (SOL.into(), "extended".into(), 0)];
    want_after.sort();
    assert_eq!(rows, want_after);
}

#[tokio::test]
async fn printing_for_prefers_ordinary_black_bordered_paper_printings() {
    let pool = crate::db::test_pool().await;
    let oracle_volc = "00000000-0000-4000-8000-00000000a001";
    let oracle_sol = "00000000-0000-4000-8000-00000000a002";
    sqlx::query("INSERT INTO cards (oracle_id, name, layout, color_identity, colors, cmc, updated_at) VALUES (?1, 'Volcanic Island', 'normal', '', '', 0, '2026-10-28'), (?2, 'Sol Ring', 'normal', '', '', 1, '2026-10-28')")
        .bind(oracle_volc)
        .bind(oracle_sol)
        .execute(&pool)
        .await
        .unwrap();
    // Volcanic Island: newer memorabilia (olgc, 30a) and white-border (3ed) lose to black-border Beta (leb).
    for (id, set, num, released, stype, border) in [
        ("olgc-v", "olgc", "2023A", "2023-11-24", "memorabilia", "black"),
        ("30a-v", "30a", "285", "2022-11-28", "memorabilia", "black"),
        ("3ed-v", "3ed", "291", "1994-04-01", "core", "white"),
        ("leb-v", "leb", "287", "1993-10-04", "core", "black"),
    ] {
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, set_type, border_color, updated_at) VALUES (?1, ?2, 'Volcanic Island', ?3, 'Set', ?4, 'en', ?5, ?6, ?7, '2026-10-28')")
            .bind(id)
            .bind(oracle_volc)
            .bind(set)
            .bind(num)
            .bind(released)
            .bind(stype)
            .bind(border)
            .execute(&pool)
            .await
            .unwrap();
    }
    // Newer 30a or core rows with missing (NULL) set_type or border_color must rank behind confirmed ordinary black-bordered printings (leb).
    sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, set_type, border_color, updated_at) VALUES ('null-both', ?1, 'Volcanic Island', '30a', '30th', '586', 'en', '2024-01-01', NULL, NULL, '2026-10-28'), ('null-border', ?1, 'Volcanic Island', 'fdn', 'Foundations', '287', 'en', '2025-01-01', 'core', NULL, '2026-10-28')")
        .bind(oracle_volc)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(printing_for(&pool, Some(oracle_volc), "Volcanic Island").await.unwrap(), Some(("leb-v".into(), "leb".into(), "287".into())));

    // Sol Ring: newer promo (pw26) and Mystery Booster 2 / The List lose to newest ordinary Commander set (fdc).
    for (id, set, num, released, stype, promo_types) in [
        ("pw26-s", "pw26", "25", "2026-12-11", "promo", "[\"promopack\"]"),
        ("mb2-s", "mb2", "90", "2024-08-02", "masters", "[]"),
        ("fdc-s", "fdc", "286", "2026-10-02", "commander", "[]"),
    ] {
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, set_type, border_color, promo_types, updated_at) VALUES (?1, ?2, 'Sol Ring', ?3, 'Set', ?4, 'en', ?5, ?6, 'black', ?7, '2026-10-28')")
            .bind(id)
            .bind(oracle_sol)
            .bind(set)
            .bind(num)
            .bind(released)
            .bind(stype)
            .bind(promo_types)
            .execute(&pool)
            .await
            .unwrap();
    }
    assert_eq!(printing_for(&pool, Some(oracle_sol), "Sol Ring").await.unwrap(), Some(("fdc-s".into(), "fdc".into(), "286".into())));
}

fn unit_vec_b64() -> String {
    let v = vec![1.0f32 / (DIM as f32).sqrt(); DIM];
    let bytes: Vec<u8> = v.iter().flat_map(|x| half::f16::from_f32(*x).to_bits().to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[tokio::test]
async fn frame_sql_detects_borderless_retro_from_names_without_matching_card_titles() {
    let (app, pool) = testutil::app().await;
    let (owner, token) = testutil::user(&pool, "frames@example.com").await;
    put_project(
        &app,
        &token,
        PID_A,
        json!({
            "cards": [
                {"id": "a", "name": "Scrubland", "count": 1, "front": {"src": "mpc", "id": SOL, "name": "Scrubland (Borderless Mark Poole)", "tags": []}},
                {"id": "b", "name": "Bolt", "count": 1, "front": {"src": "mpc", "id": BOLT, "name": "Lightning Bolt (Retro Frame)", "tags": []}},
                {"id": "c", "name": "Retrofitter Foundry", "count": 1, "front": {"src": "mpc", "id": DELVER_BACK, "name": "Retrofitter Foundry", "tags": []}}
            ]
        }),
    )
    .await;
    let mut uses: Vec<(String, String)> = owner_uses(&pool, &owner).await.unwrap().into_iter().map(|u| (u.drive_id, u.frame.to_string())).collect();
    uses.sort();
    let mut want = vec![(SOL.into(), "extended".into()), (BOLT.into(), "old".into()), (DELVER_BACK.into(), "modern".into())];
    want.sort();
    assert_eq!(uses, want);
}

#[tokio::test]
async fn custom_embeddings_validate_merge_into_supplement_and_clean_up() {
    let (app, pool) = testutil::app().await;
    sol_ring(&pool).await;
    let (alice_id, alice) = testutil::user(&pool, "alice@example.com").await;
    let (_, bob) = testutil::user(&pool, "bob@example.com").await;

    // Create a custom card first so delete cleanup can be tested too.
    let custom_id = "custom1234";
    let (status, _) = testutil::send(
        &app,
        Method::PUT,
        &format!("/api/print/custom-cards/{custom_id}"),
        Some(&alice),
        Some(json!({
            "version": 0,
            "spec": { "name": "One Ring Proxy", "realName": "Sol Ring", "oracleId": ORACLE_SOL }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let vec_b64 = unit_vec_b64();
    // Model mismatch is rejected.
    let (status, _) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({ "model": "wrong/embed", "items": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Non-unit / malformed vector is rejected.
    let zero_b64 = base64::engine::general_purpose::STANDARD.encode(vec![0u8; DIM * 2]);
    let (status, _) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({
            "model": model_version(),
            "items": [{ "card_key": "custom:custom1234", "frame": "extended", "card_name": "Sol Ring", "display_name": "One Ring Proxy", "oracle_id": ORACLE_SOL, "card_version": 1, "vector": zero_b64 }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Valid upsert stores vector and merges it into alice's mpc-supplement only.
    let (status, body) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({
            "model": model_version(),
            "items": [{ "card_key": "custom:custom1234", "frame": "extended", "card_name": "Sol Ring", "display_name": "One Ring Proxy", "oracle_id": ORACLE_SOL, "card_version": 1, "vector": vec_b64 }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["stored"], 1);
    assert_eq!(body["skipped"], 0);

    let (_, a_supp) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&alice), None).await;
    assert_eq!(a_supp["rows"], json!([["custom:custom1234", "Sol Ring", "One Ring Proxy", ["Custom"], "card", PRINT_SOL, "c21", "263"]]));
    assert_eq!(a_supp["frames"], json!(["extended"]));

    // Replacing frame on the current version deletes obsolete frame rows instead of duplicating them.
    let (status, body) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({
            "model": model_version(),
            "items": [{ "card_key": "custom:custom1234", "frame": "modern", "card_name": "Sol Ring", "display_name": "One Ring Proxy", "oracle_id": ORACLE_SOL, "card_version": 1, "vector": vec_b64 }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["total"], 1);
    let (_, a_supp_mod) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&alice), None).await;
    assert_eq!(a_supp_mod["frames"], json!(["modern"]));

    // Saving a new version of the custom card invalidates previous vectors, and stale syncs are skipped.
    let (status, _) = testutil::send(
        &app,
        Method::PUT,
        &format!("/api/print/custom-cards/{custom_id}"),
        Some(&alice),
        Some(json!({
            "version": 1,
            "spec": { "name": "One Ring Proxy v2", "realName": "Sol Ring", "oracleId": ORACLE_SOL }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, a_supp_invalidated) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&alice), None).await;
    assert_eq!(a_supp_invalidated["rows"], json!([]));

    let (status, stale_res) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({
            "model": model_version(),
            "items": [{ "card_key": "custom:custom1234", "frame": "modern", "card_name": "Sol Ring", "display_name": "Old Sync", "oracle_id": ORACLE_SOL, "card_version": 1, "vector": vec_b64 }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stale_res["stored"], 0);
    assert_eq!(stale_res["skipped"], 1);

    // Nonexistent custom card id is also skipped rather than creating orphan vectors.
    let (status, orphan_res) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({
            "model": model_version(),
            "items": [{ "card_key": "custom:missing99", "frame": "modern", "card_name": "Sol Ring", "card_version": 1, "vector": vec_b64 }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(orphan_res["stored"], 0);
    assert_eq!(orphan_res["skipped"], 1);

    // Re-store valid current version (2) before DELETE & account cleanup checks.
    let (status, _) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({
            "model": model_version(),
            "items": [{ "card_key": "custom:custom1234", "frame": "modern", "card_name": "Sol Ring", "display_name": "One Ring Proxy v2", "oracle_id": ORACLE_SOL, "card_version": 2, "vector": vec_b64 }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (_, b_supp) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&bob), None).await;
    assert_eq!(b_supp["rows"], json!([]));

    // Deleting the custom card removes its scan embedding too.
    let (status, _) = testutil::send(&app, Method::DELETE, &format!("/api/print/custom-cards/{custom_id}"), Some(&alice), None).await;
    assert_eq!(status, StatusCode::OK);
    let (_, a_supp_after) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&alice), None).await;
    assert_eq!(a_supp_after["rows"], json!([]));

    // Upload embedding cleanup via explicit DELETE (rate-limited) and account deletion.
    let upload_key = format!("upload:{}", "a".repeat(64));
    let (status, _) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({
            "model": model_version(),
            "items": [{ "card_key": upload_key, "frame": "modern", "card_name": "Sol Ring", "oracle_id": ORACLE_SOL, "vector": unit_vec_b64() }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, del_res) = testutil::send(&app, Method::DELETE, &format!("/api/scan/custom-embeddings/{upload_key}"), Some(&bob), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(del_res["deleted"], 0);
    let (status, del_ok) = testutil::send(&app, Method::DELETE, &format!("/api/scan/custom-embeddings/{upload_key}"), Some(&alice), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(del_ok["deleted"], 1);

    let (status, _) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({
            "model": model_version(),
            "items": [{ "card_key": upload_key, "frame": "modern", "card_name": "Sol Ring", "oracle_id": ORACLE_SOL, "vector": unit_vec_b64() }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let mut tx = pool.begin().await.unwrap();
    crate::admin::delete::delete_rows(&mut tx, &alice_id).await.unwrap();
    tx.commit().await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM custom_scan_embeddings WHERE owner_id = ?").bind(&alice_id).fetch_one(&pool).await.unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
async fn scan_aliases_returns_ub_printed_names_and_owners_custom_cards() {
    let (app, pool) = testutil::app().await;
    let oracle_ub = "00000000-0000-4000-8000-00000000b001";
    sqlx::query("INSERT INTO cards (oracle_id, name, layout, color_identity, colors, cmc, updated_at) VALUES (?, 'Voldaren Bloodcaster // Bloodbat Summoner', 'transform', 'B', 'B', 2, '2026-10-28')")
        .bind(oracle_ub)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, printed_name, set_code, set_name, collector_number, lang, updated_at) VALUES ('ub-p1', ?, 'Voldaren Bloodcaster // Bloodbat Summoner', 'Dracula, Lord of Blood // Dracula, Lord of Bats', 'vow', 'Innistrad', '334', 'en', '2026-10-28')")
        .bind(oracle_ub)
        .execute(&pool)
        .await
        .unwrap();

    let (alice_id, alice) = testutil::user(&pool, "alice@example.com").await;
    let (bob_id, bob) = testutil::user(&pool, "bob@example.com").await;
    let (status, _) = testutil::send(
        &app,
        Method::PUT,
        "/api/print/custom-cards/custom9999",
        Some(&alice),
        Some(json!({ "version": 0, "spec": { "name": "Guts's Greatsword", "realName": "Buster Sword" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, a_res) = testutil::send(&app, Method::GET, "/api/scan/aliases", Some(&alice), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(a_res["owner_id"], alice_id);
    let a_aliases = a_res["aliases"].as_array().unwrap();
    assert!(a_aliases.contains(&json!(["Guts's Greatsword", "Buster Sword"])));
    assert!(a_aliases.contains(&json!(["Dracula, Lord of Blood", "Voldaren Bloodcaster // Bloodbat Summoner"])));
    assert!(a_aliases.contains(&json!(["Dracula, Lord of Bats", "Voldaren Bloodcaster // Bloodbat Summoner"])));

    let (_, b_res) = testutil::send(&app, Method::GET, "/api/scan/aliases", Some(&bob), None).await;
    assert_eq!(b_res["owner_id"], bob_id);
    let b_aliases = b_res["aliases"].as_array().unwrap();
    assert!(!b_aliases.contains(&json!(["Guts's Greatsword", "Buster Sword"])));
    assert!(b_aliases.contains(&json!(["Dracula, Lord of Blood", "Voldaren Bloodcaster // Bloodbat Summoner"])));

    // Public printed-name cache invalidates when a new default_cards import_run finishes.
    sqlx::query("INSERT INTO import_runs (id, kind, started_at, finished_at) VALUES ('imp1', 'default_cards', '2026-12-16T00:00:00Z', '2026-12-16T00:01:00Z')")
        .execute(&pool)
        .await
        .unwrap();
    let cache = Mutex::new(None);
    let first = printed_aliases_cached(&pool, &cache, true).await.unwrap();
    assert_eq!(first.len(), 1);
    sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, printed_name, set_code, set_name, collector_number, lang, updated_at) VALUES ('ub-p2', ?, 'Voldaren Bloodcaster // Bloodbat Summoner', 'Nosferatu Lord', 'vow', 'Innistrad', '335', 'en', '2026-10-28')")
        .bind(oracle_ub)
        .execute(&pool)
        .await
        .unwrap();
    // Still cached under imp1:
    assert_eq!(printed_aliases_cached(&pool, &cache, true).await.unwrap().len(), 1);
    // New import invalidates cache:
    sqlx::query("INSERT INTO import_runs (id, kind, started_at, finished_at) VALUES ('imp2', 'default_cards', '2026-12-16T01:00:00Z', '2026-12-16T01:01:00Z')")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(printed_aliases_cached(&pool, &cache, true).await.unwrap().len(), 2);

    // Explicitly verify DELETE custom-embeddings obeys custom_scan_writes rate limiter (120 / 10m).
    let upload_key = format!("upload:{}", "b".repeat(64));
    let (rlim_id, rlim_tok) = testutil::user(&pool, "ratelimit@example.com").await;
    let _ = rlim_id;
    let mut got_limited = false;
    for _ in 0..125 {
        let (st_code, _) = testutil::send(&app, Method::DELETE, &format!("/api/scan/custom-embeddings/{upload_key}"), Some(&rlim_tok), None).await;
        if st_code == StatusCode::TOO_MANY_REQUESTS {
            got_limited = true;
            break;
        }
        assert_eq!(st_code, StatusCode::OK);
    }
    assert!(got_limited, "DELETE custom-embeddings must enforce custom_scan_writes rate limit");
}

#[test]
fn read_verified_gallery_enforces_structural_and_numeric_bounds() {
    let dir = tempfile::tempdir().unwrap();
    let mv = model_version();
    let dim = DIM;
    let check_case = |head_json: serde_json::Value, body: Vec<u8>, should_ok: bool| {
        let head = serde_json::to_vec(&head_json).unwrap();
        let mut full = Vec::new();
        full.extend_from_slice(b"YMPC");
        full.extend_from_slice(&(head.len() as u32).to_le_bytes());
        full.extend_from_slice(&head);
        while full.len() % 4 != 0 {
            full.push(0);
        }
        full.extend_from_slice(&body);
        use sha2::Digest;
        let digest = hex::encode(sha2::Sha256::digest(&full));
        let path = dir.path().join(format!("mpc-gallery-{}.ympc", &digest[..16]));
        std::fs::write(&path, &full).unwrap();
        assert_eq!(read_verified_gallery(&path, &mv).is_ok(), should_ok, "expected should_ok={should_ok}");
    };
    let make_valid_body = |scale: f32, penalty: f32, q0: i8, c0: f32, off1: u32, card_idx: u32| -> Vec<u8> {
        let mut body = Vec::new();
        body.extend_from_slice(&c0.to_le_bytes());
        for _ in 1..dim {
            body.extend_from_slice(&0.0f32.to_le_bytes());
        }
        body.extend_from_slice(&0u32.to_le_bytes());
        body.extend_from_slice(&off1.to_le_bytes());
        body.extend_from_slice(&card_idx.to_le_bytes());
        body.extend_from_slice(&scale.to_le_bytes());
        body.extend_from_slice(&penalty.to_le_bytes());
        body.push(q0 as u8);
        body.extend(std::iter::repeat_n(0u8, dim - 1));
        while body.len() % 4 != 0 {
            body.push(0);
        }
        body
    };
    let valid_head = json!({
        "version": 1, "model": mv, "dim": dim, "count": 1,
        "frame_names": ["modern"], "n_probe": 1,
        "cards": [["Sol Ring", "id1", "c21", "263"]],
        "ivf": [{ "frame": 0, "k": 1, "rows": 1 }]
    });
    check_case(valid_head.clone(), make_valid_body(1.0 / 127.0, 0.0, 127, 1.0, 1, 0), true);
    // Out-of-range scale (would inflate score to 127).
    check_case(valid_head.clone(), make_valid_body(1.0, 0.0, 127, 1.0, 1, 0), false);
    // Out-of-range / negative penalty (< 0.0).
    check_case(valid_head.clone(), make_valid_body(1.0 / 127.0, -0.01, 127, 1.0, 1, 0), false);
    check_case(valid_head.clone(), make_valid_body(1.0 / 127.0, -5.0, 127, 1.0, 1, 0), false);
    // Zero centroid norm.
    check_case(valid_head.clone(), make_valid_body(1.0 / 127.0, 0.0, 127, 0.0, 1, 0), false);
    // Bad offset (off1 = 0 != rows = 1).
    check_case(valid_head.clone(), make_valid_body(1.0 / 127.0, 0.0, 127, 1.0, 0, 0), false);
    // Out-of-bounds card_idx.
    check_case(valid_head, make_valid_body(1.0 / 127.0, 0.0, 127, 1.0, 1, 99), false);
}

#[tokio::test]
async fn batch_import_invalidates_embeddings_for_updated_cards_and_preserves_unchanged() {
    let (app, pool) = testutil::app().await;
    sol_ring(&pool).await;
    let (_, alice) = testutil::user(&pool, "batch@example.com").await;

    for cid in ["batchcard1", "batchcard2"] {
        let (st_c, _) = testutil::send(
            &app,
            Method::PUT,
            &format!("/api/print/custom-cards/{cid}"),
            Some(&alice),
            Some(json!({ "version": 0, "spec": { "name": format!("Proxy {cid}"), "realName": "Sol Ring", "oracleId": ORACLE_SOL } })),
        )
        .await;
        assert_eq!(st_c, StatusCode::OK);
    }

    let vec_b64 = unit_vec_b64();
    let (st_put, _) = testutil::send(
        &app,
        Method::PUT,
        "/api/scan/custom-embeddings",
        Some(&alice),
        Some(json!({
            "model": model_version(),
            "items": [
                { "card_key": "custom:batchcard1", "frame": "modern", "card_name": "Sol Ring", "card_version": 1, "vector": vec_b64 },
                { "card_key": "custom:batchcard2", "frame": "modern", "card_name": "Sol Ring", "card_version": 1, "vector": vec_b64 }
            ]
        })),
    )
    .await;
    assert_eq!(st_put, StatusCode::OK);

    // Import batch updating batchcard1 (version 2 > 1) while keeping batchcard2 unchanged (version 1 <= 1).
    let (st_imp, imp_body) = testutil::send(
        &app,
        Method::POST,
        "/api/print/custom-cards/batch",
        Some(&alice),
        Some(json!({
            "overwrite": false,
            "cards": [
                { "id": "batchcard1", "version": 2, "spec": { "name": "Updated Proxy", "realName": "Sol Ring", "oracleId": ORACLE_SOL } },
                { "id": "batchcard2", "version": 1, "spec": { "name": "Should Keep", "realName": "Sol Ring", "oracleId": ORACLE_SOL } }
            ]
        })),
    )
    .await;
    assert_eq!(st_imp, StatusCode::OK, "{imp_body}");
    assert_eq!(imp_body["imported"], 1);
    assert_eq!(imp_body["kept"], 1);

    let (_, supp) = testutil::send(&app, Method::GET, "/api/scan/mpc-supplement", Some(&alice), None).await;
    assert_eq!(supp["rows"], json!([["custom:batchcard2", "Sol Ring", "Custom proxy", ["Custom"], "card", PRINT_SOL, "c21", "263"]]));
}
