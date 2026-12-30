//! Proof to the assistants' app directories that Yama's listing comes from whoever runs this
//! address (docs/assistant-listings.md). Each gives a token when the listing is made and fetches
//! it back from here:
//! - OpenAI (ChatGPT and Codex): `/.well-known/openai-apps-challenge`, YAMA_OPENAI_APPS_CHALLENGE.
//! - Google (Gemini): `/.well-known/google-connected-apps`, YAMA_GOOGLE_CONNECTED_APPS.
//!
//! A token isn't a secret: it is served to anyone, as plain text and nothing else. Without one
//! the address is a 404, never the web app's page, which a checker would read as a wrong token.
//! Neither answer is stored, so a token works as soon as it is set.

use crate::error::AppError;
use crate::routes::AppState;
use axum::Router;
use axum::extract::State;
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/.well-known/openai-apps-challenge", get(|State(st): State<AppState>| async move { proof(st.cfg.openai_apps_challenge.as_deref()) }))
        .route("/.well-known/google-connected-apps", get(|State(st): State<AppState>| async move { proof(st.cfg.google_connected_apps.as_deref()) }))
}

fn proof(token: Option<&str>) -> Response {
    let mut res = match token {
        Some(t) => ([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], t.to_string()).into_response(),
        None => AppError::NotFound("file").into_response(),
    };
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

#[cfg(test)]
mod tests {
    use crate::testutil::{config, state_with};
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use tower::ServiceExt;

    async fn fetch(app: &axum::Router, path: &str) -> (StatusCode, String, String) {
        let res = app.clone().oneshot(Request::get(path).body(Body::empty()).unwrap()).await.unwrap();
        let status = res.status();
        let cache = res.headers()[header::CACHE_CONTROL].to_str().unwrap().to_string();
        let body = axum::body::to_bytes(res.into_body(), 10_000).await.unwrap();
        (status, cache, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn each_token_is_served_alone_and_a_missing_one_is_a_404() {
        let mut cfg = config();
        cfg.openai_apps_challenge = Some("token-123".into());
        let app = crate::routes::app(state_with(cfg, crate::db::test_pool().await).await);
        assert_eq!(fetch(&app, "/.well-known/openai-apps-challenge").await, (StatusCode::OK, "no-store".into(), "token-123".into()));
        let (status, cache, _) = fetch(&app, "/.well-known/google-connected-apps").await;
        assert_eq!((status, cache.as_str()), (StatusCode::NOT_FOUND, "no-store"));
    }
}
