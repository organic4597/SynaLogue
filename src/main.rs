use sqlx::postgres::PgPoolOptions;
use tokio::sync::broadcast;

mod account_delete;
mod accounts;
mod catalog;
mod extras;
mod modules;
mod notes;
mod notifications;
mod oauth;
mod platform;
mod routes;
mod search;
mod social;
mod stepup;
mod support;
mod team;
mod teamfiles;
mod threads;
mod workspace;

use platform::App;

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
    let app = routes::router(a);
    let addr: std::net::SocketAddr = std::env::var("SYNALOGUE_ADDR")
        .unwrap_or("127.0.0.1:39743".into())
        .parse()
        .unwrap();
    assert!(addr.ip().is_loopback());
    axum::serve(tokio::net::TcpListener::bind(addr).await.unwrap(), app)
        .await
        .unwrap();
}
