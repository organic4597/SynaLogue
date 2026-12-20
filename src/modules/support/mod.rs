//! Operator support-access grant lifecycle and scoped read-only note inspection.
//!
//! Public entry points: `routes`.
//! Invariant: granted reads set `SET LOCAL app.support_target` strictly inside the request
//! transaction and verify non-revoked, non-expired grant ownership under RLS.

use axum::Router;
use axum::routing::{get, post};

use crate::platform::App;

mod grants;
mod read;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/support/operators", get(grants::list_operators))
        .route(
            "/support/grants",
            get(grants::list_grants).post(grants::create_grant),
        )
        .route("/support/grants/{id}/revoke", post(grants::revoke_grant))
        .route("/support/grants/{id}/note", get(read::read_granted_note))
}
