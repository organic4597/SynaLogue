use axum::{Router, middleware};
use tower_http::services::ServeDir;

use crate::{
    account_delete, accounts, catalog, extras,
    modules::delivery,
    notes, notifications, oauth,
    platform::{App, guard, security_headers},
    search, social, stepup, support, team, teamfiles, threads, workspace,
};

pub(crate) fn router(a: App) -> Router {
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
        .merge(delivery::events::routes())
        .layer(middleware::from_fn(guard));
    Router::new()
        .nest("/api/v1", api)
        .fallback_service(ServeDir::new("web/dist"))
        .layer(middleware::from_fn(security_headers))
        .with_state(a)
}
