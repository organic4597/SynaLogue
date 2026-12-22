use sqlx::postgres::PgPoolOptions;
use tokio::sync::broadcast;

mod modules;
mod platform;
mod routes;

use platform::App;

#[tokio::main]
async fn main() {
    let public_origin = std::env::var("SYNALOGUE_PUBLIC_ORIGIN").ok();
    if let Some(origin) = &public_origin {
        assert!(
            origin.starts_with("https://")
                && modules::identity::oauth::validate_origin(origin).is_ok(),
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
    let couch_handle = if let Ok(raw_addr) = std::env::var("SYNALOGUE_COUCH_ADDR") {
        let trimmed = raw_addr.trim();
        if trimmed.is_empty() {
            None
        } else {
            let couch_addr: std::net::SocketAddr = trimmed
                .parse()
                .expect("SYNALOGUE_COUCH_ADDR must be a valid SocketAddr");
            assert!(
                couch_addr.ip().is_loopback(),
                "SYNALOGUE_COUCH_ADDR must be loopback"
            );
            let origins: std::collections::HashSet<String> =
                std::env::var("SYNALOGUE_COUCH_ORIGINS")
                    .unwrap_or_default()
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != "*")
                    .map(str::to_string)
                    .collect();
            let couch_app = modules::couchdb::http::router(a.clone(), origins);
            let listener = tokio::net::TcpListener::bind(couch_addr).await.unwrap();
            Some(tokio::spawn(async move {
                axum::serve(listener, couch_app).await.unwrap();
            }))
        }
    } else {
        None
    };

    let app = routes::router(a);
    let addr: std::net::SocketAddr = std::env::var("SYNALOGUE_ADDR")
        .unwrap_or("127.0.0.1:39743".into())
        .parse()
        .unwrap();
    assert!(addr.ip().is_loopback());
    axum::serve(tokio::net::TcpListener::bind(addr).await.unwrap(), app)
        .await
        .unwrap();
    if let Some(h) = couch_handle {
        h.abort();
    }
}
