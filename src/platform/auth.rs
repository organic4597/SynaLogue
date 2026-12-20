use axum::{
    extract::Request,
    http::{HeaderMap, Method},
    middleware::Next,
    response::{IntoResponse, Response},
};
use uuid::Uuid;

use super::{
    app::App,
    db::Tx,
    error::{Error, forbidden, unauthorized},
    http::digest,
};

pub(crate) async fn auth(a: &App, h: &HeaderMap) -> Result<(Tx, Uuid), Error> {
    let token = h
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').find_map(|s| s.trim().strip_prefix("syna=")))
        .ok_or_else(unauthorized)?;
    let mut tx = a.pool.begin().await?;
    let (uid, sid): (Uuid, Uuid) = sqlx::query_as(
        "SELECT u.id,s.id FROM app.users u JOIN app.auth_sessions s ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.state='active'",
    )
    .bind(digest(token))
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(unauthorized)?;
    sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.session_id',$2,true)")
        .bind(uid.to_string())
        .bind(sid.to_string())
        .execute(&mut *tx)
        .await?;
    Ok((tx, uid))
}

pub(crate) async fn guard(r: Request, next: Next) -> Response {
    let write = r.method() != Method::GET && r.method() != Method::HEAD;
    if write && r.headers().get("x-synalogue").and_then(|v| v.to_str().ok()) != Some("1") {
        return forbidden().into_response();
    }
    let mut res = next.run(r).await;
    res.headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    res
}
