use axum::{
    Json, Router,
    extract::{
        Path, Query, Request, State,
        ws::{Message, WebSocketUpgrade},
    },
    http::{HeaderMap, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post, put},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Row, Transaction, postgres::PgPoolOptions};
use tokio::sync::broadcast;
use tower_http::services::ServeDir;
use uuid::Uuid;
mod account_delete;
mod accounts;
mod catalog;
mod extras;
mod notes;
mod notifications;
mod oauth;
mod search;
mod social;
mod stepup;
mod support;
mod team;
mod teamfiles;
mod threads;
mod workspace;
#[derive(Clone)]
struct App {
    pool: PgPool,
    updates: broadcast::Sender<Uuid>,
    public_origin: Option<String>,
}
#[derive(Debug)]
struct Error(StatusCode, &'static str);
fn bad(msg: &'static str) -> Error {
    Error(StatusCode::BAD_REQUEST, msg)
}
fn conflict(msg: &'static str) -> Error {
    Error(StatusCode::CONFLICT, msg)
}
fn forbidden() -> Error {
    Error(StatusCode::FORBIDDEN, "접근 권한이 없습니다.")
}
fn missing() -> Error {
    Error(StatusCode::NOT_FOUND, "항목을 찾을 수 없습니다.")
}
fn unauthorized() -> Error {
    Error(StatusCode::UNAUTHORIZED, "로그인이 필요합니다.")
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl From<sqlx::Error> for Error {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::RowNotFound => missing(),
            sqlx::Error::Database(ref d) if d.is_unique_violation() => {
                conflict("이미 사용 중입니다.")
            }
            sqlx::Error::Database(ref d)
                if d.is_check_violation() || d.is_foreign_key_violation() =>
            {
                bad("입력값을 확인하세요.")
            }
            sqlx::Error::Database(ref d) if d.code().as_deref() == Some("42501") => forbidden(),
            _ => {
                eprintln!(
                    "database: {:?} {}",
                    e.as_database_error().map(|d| d.message()),
                    e.as_database_error()
                        .and_then(|d| d.code())
                        .unwrap_or_default()
                );
                Error(StatusCode::INTERNAL_SERVER_ERROR, "처리하지 못했습니다.")
            }
        }
    }
}
type Tx = Transaction<'static, Postgres>;
fn digest(s: &str) -> Vec<u8> {
    Sha256::digest(s).to_vec()
}
fn session_cookie(token: &str, max_age: i64) -> String {
    let secure = !matches!(
        std::env::var("SYNALOGUE_COOKIE_SECURE").as_deref(),
        Ok("0") | Ok("false")
    );
    format!(
        "syna={token}; HttpOnly; Path=/; SameSite=Strict; Max-Age={max_age}{}",
        if secure { "; Secure" } else { "" }
    )
}
async fn auth(a: &App, h: &HeaderMap) -> Result<(Tx, Uuid), Error> {
    let token = h
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').find_map(|s| s.trim().strip_prefix("syna=")))
        .ok_or_else(unauthorized)?;
    let mut tx = a.pool.begin().await?;
    let (uid,sid):(Uuid,Uuid)=sqlx::query_as("SELECT u.id,s.id FROM app.users u JOIN app.auth_sessions s ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.state='active'").bind(digest(token)).fetch_optional(&mut *tx).await?.ok_or_else(unauthorized)?;
    sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.session_id',$2,true)")
        .bind(uid.to_string())
        .bind(sid.to_string())
        .execute(&mut *tx)
        .await?;
    Ok((tx, uid))
}
async fn guard(r: Request, next: Next) -> Response {
    let write = r.method() != Method::GET && r.method() != Method::HEAD;
    if write && r.headers().get("x-synalogue").and_then(|v| v.to_str().ok()) != Some("1") {
        return forbidden().into_response();
    }
    let mut res = next.run(r).await;
    res.headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    res
}
async fn security_headers(r: Request, next: Next) -> Response {
    let mut res = next.run(r).await;
    let h = res.headers_mut();
    if !h.contains_key("x-content-type-options") {
        h.insert("x-content-type-options", "nosniff".parse().unwrap());
    }
    if !h.contains_key("x-frame-options") {
        h.insert("x-frame-options", "DENY".parse().unwrap());
    }
    if !h.contains_key("referrer-policy") {
        h.insert("referrer-policy", "no-referrer".parse().unwrap());
    }
    if !h.contains_key("content-security-policy") {
        let connect_src = match std::env::var("SYNALOGUE_PUBLIC_ORIGIN") {
            Ok(origin) => format!(
                "connect-src 'self' {}",
                origin.replacen("https://", "wss://", 1)
            ),
            Err(_) => "connect-src 'self' ws: wss:".to_string(),
        };
        let csp = format!(
            "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; {connect_src}; form-action 'self'"
        );
        h.insert("content-security-policy", csp.parse().unwrap());
    }
    if std::env::var("SYNALOGUE_PUBLIC_ORIGIN").is_ok()
        && !h.contains_key("strict-transport-security")
    {
        h.insert(
            "strict-transport-security",
            "max-age=31536000".parse().unwrap(),
        );
    }
    res
}
async fn events(
    State(a): State<App>,
    h: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, Error> {
    let origin = h
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(forbidden)?;
    let expected = match &a.public_origin {
        Some(public_origin) => public_origin.clone(),
        None => {
            let host = h
                .get("host")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(forbidden)?;
            format!("http://{host}")
        }
    };
    if origin != expected {
        return Err(forbidden());
    }
    auth(&a, &h).await?.0.commit().await?;
    let mut rx = a.updates.subscribe();
    Ok(ws.on_upgrade(move |mut socket| async move {
        loop {
            let channel = tokio::select! {
                msg=socket.recv()=>match msg {
                    Some(Ok(Message::Pong(_)|Message::Ping(_)))=>continue,
                    _=>break,
                },
                update=rx.recv()=>match update {Ok(id)=>id,Err(_)=>break},
            };
            let Ok((mut tx, _)) = auth(&a, &h).await else {
                break;
            };
            let Ok(visible) = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT FROM app.team_channels WHERE id=$1)",
            )
            .bind(channel)
            .fetch_one(&mut *tx)
            .await
            else {
                break;
            };
            if tx.commit().await.is_err() {
                break;
            }
            if visible && socket.send(Message::Text("sync".into())).await.is_err() {
                break;
            }
        }
    }))
}
#[tokio::main]
async fn main() {
    let public_origin = std::env::var("SYNALOGUE_PUBLIC_ORIGIN").ok();
    if let Some(origin) = &public_origin {
        assert!(
            origin.starts_with("https://") && oauth::validate_origin(origin).is_ok(),
            "SYNALOGUE_PUBLIC_ORIGIN must be an https origin"
        );
    }
    let server_secret =
        std::env::var("SYNALOGUE_DB_SERVER_SECRET").expect("SYNALOGUE_DB_SERVER_SECRET required");
    assert!(
        server_secret.len() >= 32,
        "SYNALOGUE_DB_SERVER_SECRET must be at least 32 characters"
    );
    let pool = PgPoolOptions::new()
        .after_connect(move |conn, _meta| {
            let secret = server_secret.clone();
            Box::pin(async move {
                sqlx::query("SELECT set_config('app.server_secret', $1, false)")
                    .bind(secret)
                    .execute(conn)
                    .await?;
                Ok::<(), sqlx::Error>(())
            })
        })
        .connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL required"))
        .await
        .expect("database unavailable");
    let a = App {
        pool,
        updates: broadcast::channel(64).0,
        public_origin,
    };
    let api = accounts::routes()
        .merge(account_delete::routes())
        .merge(search::routes())
        .merge(teamfiles::routes())
        .merge(threads::routes())
        .merge(notifications::routes())
        .merge(catalog::routes())
        .merge(workspace::routes())
        .merge(stepup::routes())
        .merge(team::routes())
        .merge(support::routes())
        .merge(oauth::routes())
        .merge(notes::routes())
        .merge(social::routes())
        .merge(extras::routes())
        .route("/events", get(events))
        .layer(middleware::from_fn(guard));
    let app = Router::new()
        .nest("/api/v1", api)
        .fallback_service(ServeDir::new("web/dist"))
        .layer(middleware::from_fn(security_headers))
        .with_state(a);
    let addr: std::net::SocketAddr = std::env::var("SYNALOGUE_ADDR")
        .unwrap_or("127.0.0.1:39743".into())
        .parse()
        .unwrap();
    assert!(addr.ip().is_loopback());
    axum::serve(tokio::net::TcpListener::bind(addr).await.unwrap(), app)
        .await
        .unwrap();
}
