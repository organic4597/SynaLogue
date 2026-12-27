//! The registry calls this to see that the address belongs to the key (REG-4).
//! Anyone can call it, so it signs only what a terminal command is waiting for.

use std::sync::Mutex;
use std::time::Instant;

use axum::extract::{DefaultBodyLimit, State};
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use super::files::{self, Files};
use super::registry::now;
use super::sign::{self, ProofClaims};
use crate::platform::{App, Error, missing, too_many};

const PER_MINUTE: u32 = 30;

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/api/v1/central/proof", post(proof))
        .layer(DefaultBodyLimit::max(4096))
}

#[derive(Deserialize)]
struct Ask {
    purpose: String,
    nonce: String,
    origin: String,
    registry: String,
}

fn allowed_now() -> bool {
    static WINDOW: Mutex<Option<(Instant, u32)>> = Mutex::new(None);
    let mut window = WINDOW.lock().unwrap_or_else(|p| p.into_inner());
    match *window {
        Some((start, count)) if start.elapsed().as_secs() < 60 => {
            *window = Some((start, count.saturating_add(1)));
            count < PER_MINUTE
        }
        _ => {
            *window = Some((Instant::now(), 1));
            true
        }
    }
}

async fn proof(State(a): State<App>, Json(x): Json<Ask>) -> Result<Json<Value>, Error> {
    if !allowed_now() {
        return Err(too_many("잠시 후 다시 시도하세요."));
    }
    let s = super::settings(&a.pool).await?;
    let waiting = s.pending_live == Some(true)
        && s.pending_purpose.as_deref() == Some(x.purpose.as_str())
        && s.registry_url.as_deref() == Some(x.registry.as_str())
        && s.pending_origin.as_deref() == Some(x.origin.as_str());
    let nonce_shape = (16..=128).contains(&x.nonce.len())
        && x.nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !waiting || !nonce_shape {
        return Err(missing());
    }
    // A recovery proves the new key; registration and address change the current.
    let name = if x.purpose == "recover" {
        files::NEXT_KEY
    } else {
        files::KEY
    };
    let key = Files::from_env().key(name).ok().flatten().ok_or_else(|| {
        eprintln!("central: proof asked for but the key file cannot be read");
        missing()
    })?;
    let iat = now();
    let proof = sign::proof_token(
        &key,
        &ProofClaims {
            iss: &format!("key:{}", sign::public_key(&key)),
            aud: &x.registry,
            purpose: &x.purpose,
            nonce: &x.nonce,
            origin: &x.origin,
            iat,
            exp: iat + 60,
        },
    );
    Ok(Json(json!({ "proof": proof })))
}
