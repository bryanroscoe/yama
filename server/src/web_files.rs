//! The built web app's files, cached as the web build expects (web PR #110; ARCHITECTURE.md,
//! "Faster first load, caching and cache busting").
//!
//! - `/assets/*` and `/ocr/<version>/*` are content-addressed: kept for a year, never revalidated.
//! - Everything else (the shell, `sw.js`, the manifest, icons, the fixed-name public files and
//!   pages) is `no-cache`: kept, but checked with its ETag or Last-Modified before each use.
//! - Only an address that isn't a file is an app route that falls back to `index.html`. A missing
//!   file (a name with one of [`FILE_EXTENSIONS`], and anything under `/assets/` or `/ocr/`) is a
//!   404 that nothing keeps, so a build file missing after a release is never answered with the
//!   shell. Other dots stay routes: a plan's deck key may be `deck.v1`.
//! - The build writes `.br` and `.gz` beside each compressible file; they're served as they are,
//!   by `Accept-Encoding`, instead of compressing on every request.
//!
//! These files sit outside the API's layers: no CORS (its `Vary: Origin` stopped the service
//! worker's saved files matching) and no response compression.

use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use std::convert::Infallible;
use std::path::Path;
use tower::ServiceExt;
use tower_http::services::{ServeDir, ServeFile};

/// Content-addressed files: a new build gets new names.
pub const IMMUTABLE: &str = "public, max-age=31536000, immutable";
/// Fixed names: kept, but revalidated each time.
pub const REVALIDATE: &str = "no-cache";
/// A missing file: nobody keeps the answer.
pub const NO_STORE: &str = "no-store";

#[derive(Clone)]
pub struct WebFiles {
    files: ServeDir,
    index: ServeFile,
}

/// The extensions of files the web build and its public folder ship (and their sourcemaps): a
/// last segment ending in one is a file. Any other dot is part of an app route.
const FILE_EXTENSIONS: &[&str] = &[
    "js", "mjs", "css", "map", "json", "webmanifest", "html", "txt", "xml", "svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "avif",
    "woff", "woff2", "ttf", "otf", "wasm", "onnx", "br", "gz", "pdf",
];

/// What an address is, by its path alone.
#[derive(Debug, PartialEq, Eq)]
enum Kind {
    /// Under `/assets/` or `/ocr/`.
    Hashed,
    /// No extension on its last segment: an app route or a directory page.
    Route,
    /// Any other file.
    File,
}

fn kind(path: &str) -> Kind {
    if path.starts_with("/assets/") || path.starts_with("/ocr/") {
        return Kind::Hashed;
    }
    let last = path.rsplit('/').next().unwrap_or_default();
    let extension = last.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    if extension.is_some_and(|e| FILE_EXTENSIONS.contains(&e.as_str())) { Kind::File } else { Kind::Route }
}

fn with_cache(mut res: Response, value: &'static str) -> Response {
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(value));
    res
}

/// Every file may have a precompressed copy, so every answer varies by `Accept-Encoding`; tower-http
/// leaves that off a 304.
fn vary(mut res: Response) -> Response {
    if !res.headers().contains_key(header::VARY) {
        res.headers_mut().insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    res
}

fn missing() -> Response {
    with_cache((StatusCode::NOT_FOUND, "Not found").into_response(), NO_STORE)
}

impl WebFiles {
    pub fn new(dist: &Path) -> Self {
        Self {
            files: ServeDir::new(dist).precompressed_br().precompressed_gzip(),
            index: ServeFile::new(dist.join("index.html")).precompressed_br().precompressed_gzip(),
        }
    }

    pub async fn serve(self, req: Request) -> Result<Response, Infallible> {
        let path = req.uri().path().to_string();
        let kind = kind(&path);
        // The app matches `/D/<token>` and `/d/<token>/` as it does `/d/<token>`, but only the last
        // is the server's page, with its name, preview and `noindex`: send the others there.
        if (req.method() == Method::GET || req.method() == Method::HEAD)
            && let Some(mut to) = shared_page(&path)
        {
            if let Some(query) = req.uri().query() {
                to.push('?');
                to.push_str(query);
            }
            if let Ok(to) = HeaderValue::from_str(&to) {
                return Ok(with_cache((StatusCode::PERMANENT_REDIRECT, [(header::LOCATION, to)]).into_response(), REVALIDATE));
            }
        }
        // For the shell, if this turns out to be an app route: the same conditional and
        // encoding headers.
        let (method, headers) = (req.method().clone(), req.headers().clone());
        let res = vary(self.files.oneshot(req).await?.map(Body::new));
        if res.status() != StatusCode::NOT_FOUND {
            // A 304 keeps the policy of the answer it stands for.
            let kept = res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED;
            let cache = if kind == Kind::Hashed && kept { IMMUTABLE } else { REVALIDATE };
            return Ok(with_cache(res, cache));
        }
        if kind != Kind::Route || !(method == Method::GET || method == Method::HEAD) {
            return Ok(missing());
        }
        // Shared proxy sheets (/print/s/<token>) are the app's page too: a link share isn't for
        // search engines, and a public one is listed on its owner's profile instead.
        // An address with an escaped first part (`/%64/<token>`) is the app's route too, and
        // nobody's own link: never one to index.
        let unlisted = req_path_is_shared_print(&path) || path.split('/').find(|s| !s.is_empty()).is_some_and(|s| s.contains('%'));
        let mut shell = Request::builder().method(method).uri("/index.html").body(Body::empty()).expect("shell request");
        *shell.headers_mut() = headers;
        let res = vary(self.index.oneshot(shell).await?.map(Body::new));
        let mut res = if res.status() == StatusCode::NOT_FOUND { missing() } else { with_cache(res, REVALIDATE) };
        if unlisted {
            res.headers_mut().insert(header::HeaderName::from_static("x-robots-tag"), HeaderValue::from_static("noindex"));
        }
        Ok(res)
    }
}

/// The server's own address for a shared deck or a profile written another way (another case, a
/// slash too many), which the web app would open as the same page. Only ever a path here: `/d/` or
/// `/u/`, then one part of the address as it was sent.
fn shared_page(path: &str) -> Option<String> {
    let mut parts = path.split('/').filter(|s| !s.is_empty());
    let (first, rest) = (parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let at = ["d", "u"].into_iter().find(|p| first.eq_ignore_ascii_case(p))?;
    let to = format!("/{at}/{rest}");
    (to != path).then_some(to)
}

/// A shared print project's page, `/print/s/<token>` (print.rs).
fn req_path_is_shared_print(path: &str) -> bool {
    path.strip_prefix("/print/s/").is_some_and(|rest| !rest.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dist() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::create_dir_all(p.join("assets")).unwrap();
        std::fs::create_dir_all(p.join("ocr/abc123")).unwrap();
        std::fs::create_dir_all(p.join("about")).unwrap();
        std::fs::write(p.join("index.html"), "<!doctype html><title>Yama</title>").unwrap();
        std::fs::write(p.join("index.html.br"), b"brotli shell").unwrap();
        std::fs::write(p.join("assets/app-1a2b.js"), "console.log('app')").unwrap();
        std::fs::write(p.join("assets/app-1a2b.js.gz"), b"gzip app").unwrap();
        std::fs::write(p.join("ocr/abc123/worker.js"), "ocr").unwrap();
        std::fs::write(p.join("sw.js"), "self.x = 1").unwrap();
        std::fs::write(p.join("about/index.html"), "about").unwrap();
        dir
    }

    async fn get(files: &WebFiles, path: &str, headers: &[(header::HeaderName, &str)]) -> Response {
        let mut req = Request::builder().uri(path).body(Body::empty()).unwrap();
        for (k, v) in headers {
            req.headers_mut().insert(k.clone(), HeaderValue::from_str(v).unwrap());
        }
        files.clone().serve(req).await.unwrap()
    }

    fn cache(res: &Response) -> &str {
        res.headers().get(header::CACHE_CONTROL).map(|v| v.to_str().unwrap()).unwrap_or("")
    }

    async fn text(res: Response) -> String {
        String::from_utf8(axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap().to_vec()).unwrap()
    }

    #[test]
    fn addresses_are_sorted_by_path_alone() {
        assert_eq!(kind("/assets/app-1a2b.js"), Kind::Hashed);
        assert_eq!(kind("/ocr/abc/x.wasm"), Kind::Hashed);
        assert_eq!(kind("/decks/123"), Kind::Route);
        assert_eq!(kind("/"), Kind::Route);
        assert_eq!(kind("/about/"), Kind::Route);
        assert_eq!(kind("/sw.js"), Kind::File);
        assert_eq!(kind("/precon-fonts/a.woff2"), Kind::File);
        assert_eq!(kind("/Icon.PNG"), Kind::File);
        // A plan's deck key may have a dot in it.
        assert_eq!(kind("/decks/plan/d/deck.v1"), Kind::Route);
        assert_eq!(kind("/u/j.doe"), Kind::Route);
    }

    #[tokio::test]
    async fn build_files_are_kept_a_year_and_missing_ones_are_never_the_shell() {
        let dir = dist();
        let files = WebFiles::new(dir.path());
        let res = get(&files, "/assets/app-1a2b.js", &[]).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(cache(&res), IMMUTABLE);
        assert!(res.headers().get(header::ETAG).is_some() || res.headers().get(header::LAST_MODIFIED).is_some());
        assert_eq!(cache(&get(&files, "/ocr/abc123/worker.js", &[]).await), IMMUTABLE);
        // Revalidating one keeps it immutable, and says it varies by encoding.
        let etag = res.headers()[header::ETAG].to_str().unwrap().to_string();
        let again = get(&files, "/assets/app-1a2b.js", &[(header::IF_NONE_MATCH, &etag)]).await;
        assert_eq!(again.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(cache(&again), IMMUTABLE);
        assert_eq!(again.headers()[header::VARY], "accept-encoding");
        for path in ["/assets/gone-9z9z.js", "/ocr/old/worker.js", "/assets/gone"] {
            let res = get(&files, path, &[]).await;
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{path}");
            assert_eq!(cache(&res), NO_STORE, "{path}");
            assert!(!text(res).await.contains("<title>"), "{path} answered with the shell");
        }
    }

    #[tokio::test]
    async fn a_shared_deck_or_profile_written_another_way_goes_to_the_servers_page() {
        let dir = dist();
        let files = WebFiles::new(dir.path());
        for (from, to) in [
            ("/d/AbC123/", "/d/AbC123"),
            ("/D/AbC123", "/d/AbC123"),
            ("/U/Pat/", "/u/Pat"),
            ("/D/AbC123?tab=stats", "/d/AbC123?tab=stats"),
        ] {
            let res = get(&files, from, &[]).await;
            assert_eq!((res.status(), res.headers()[header::LOCATION].to_str().unwrap()), (StatusCode::PERMANENT_REDIRECT, to), "{from}");
        }
        assert_eq!(shared_page("//d//AbC123").as_deref(), Some("/d/AbC123"));
        // The page itself, what sits under it, and other places aren't sent anywhere.
        for path in ["/d/AbC123", "/d/AbC123/report", "/d", "/decks/AbC123", "/us/x"] {
            assert_eq!(shared_page(path), None, "{path}");
        }
        assert_eq!(get(&files, "/%64/AbC123", &[]).await.headers()["x-robots-tag"], "noindex");
        assert!(!get(&files, "/decks/browse", &[]).await.headers().contains_key("x-robots-tag"));
    }

    #[tokio::test]
    async fn a_shared_print_project_page_asks_not_to_be_indexed() {
        let dir = dist();
        let files = WebFiles::new(dir.path());
        let shared = get(&files, "/print/s/0123456789abcdef", &[]).await;
        assert_eq!(shared.status(), StatusCode::OK);
        assert_eq!(shared.headers().get("x-robots-tag").map(|v| v.to_str().unwrap()), Some("noindex"));
        assert!(get(&files, "/print", &[]).await.headers().get("x-robots-tag").is_none());
    }

    #[tokio::test]
    async fn precompressed_files_go_by_accept_encoding() {
        let dir = dist();
        let files = WebFiles::new(dir.path());
        let res = get(&files, "/assets/app-1a2b.js", &[(header::ACCEPT_ENCODING, "gzip, br")]).await;
        assert_eq!(res.headers().get(header::CONTENT_ENCODING).unwrap(), "gzip");
        assert_eq!(res.headers().get(header::VARY).unwrap(), "accept-encoding");
        assert_eq!(text(res).await, "gzip app");
        let res = get(&files, "/assets/app-1a2b.js", &[]).await;
        assert!(res.headers().get(header::CONTENT_ENCODING).is_none());
        assert_eq!(text(res).await, "console.log('app')");
    }

    #[tokio::test]
    async fn routes_get_the_shell_and_other_files_are_revalidated() {
        let dir = dist();
        let files = WebFiles::new(dir.path());
        for path in ["/", "/decks/123", "/cards", "/decks/plan/d/deck.v1"] {
            let res = get(&files, path, &[(header::ACCEPT_ENCODING, "br")]).await;
            assert_eq!(res.status(), StatusCode::OK, "{path}");
            assert_eq!(cache(&res), REVALIDATE, "{path}");
            assert_eq!(res.headers().get(header::CONTENT_ENCODING).unwrap(), "br", "{path}");
        }
        // The shell answers a conditional request with 304.
        let res = get(&files, "/decks/123", &[]).await;
        let etag = res.headers().get(header::ETAG).unwrap().to_str().unwrap().to_string();
        let again = get(&files, "/decks/123", &[(header::IF_NONE_MATCH, &etag)]).await;
        assert_eq!(again.status(), StatusCode::NOT_MODIFIED);
        let res = get(&files, "/sw.js", &[]).await;
        assert_eq!((res.status(), cache(&res)), (StatusCode::OK, REVALIDATE));
        assert_eq!(text(get(&files, "/about/", &[]).await).await, "about");
        let res = get(&files, "/missing.png", &[]).await;
        assert_eq!((res.status(), cache(&res)), (StatusCode::NOT_FOUND, NO_STORE));
    }
}
