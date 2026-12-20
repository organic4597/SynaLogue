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
