use sqlx::postgres::PgPoolOptions;
use tokio::sync::broadcast;

mod modules;
mod platform;
mod routes;

use platform::App;

/// Where the terminal commands find the service's settings when they are not
/// already in the environment.
const ENV_FILE: &str = "/home1/synalogue/config/app.env";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().map(String::as_str) == Some("central");
    if command {
        load_env_file();
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    if command {
        std::process::exit(
            runtime
                .block_on(async { modules::central::cli(pool().await, args[1..].to_vec()).await }),
        );
    }
    runtime.block_on(serve());
}

/// `KEY=value` lines, as systemd reads them; the environment wins.
fn load_env_file() {
    let path = std::env::var("SYNALOGUE_ENV_FILE").unwrap_or_else(|_| ENV_FILE.into());
    let Ok(text) = std::fs::read_to_string(&path) else {
        return;
    };
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = line.split_once('=')
            && std::env::var_os(key.trim()).is_none()
        {
            let value = value.trim();
            let value = value
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .unwrap_or(value);
            // SAFETY: called before the runtime starts any other thread.
            unsafe { std::env::set_var(key.trim(), value) };
        }
    }
}

async fn pool() -> sqlx::PgPool {
    let server_secret =
        std::env::var("SYNALOGUE_DB_SERVER_SECRET").expect("SYNALOGUE_DB_SERVER_SECRET required");
    assert!(
        server_secret.len() >= 32,
        "SYNALOGUE_DB_SERVER_SECRET must be at least 32 characters"
    );
    PgPoolOptions::new()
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
        .expect("database unavailable")
}

async fn serve() {
    let public_origin = std::env::var("SYNALOGUE_PUBLIC_ORIGIN").ok();
    if let Some(origin) = &public_origin {
        assert!(
            origin.starts_with("https://")
                && modules::identity::oauth::validate_origin(origin).is_ok(),
            "SYNALOGUE_PUBLIC_ORIGIN must be an https origin"
        );
    }
    let pool = pool().await;
    let a = App {
        pool,
        updates: broadcast::channel(64).0,
        public_origin,
    };
    modules::central::start(&a).await;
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
    axum::serve(
        tokio::net::TcpListener::bind(addr).await.unwrap(),
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await
    .unwrap();
    if let Some(h) = couch_handle {
        h.abort();
    }
}
