use axum::{Router, middleware};
use tower_http::services::ServeDir;

use crate::{
    modules::{delivery, documents, identity},
    notifications,
    platform::{App, guard, security_headers},
    search, social, support, team, teamfiles, threads, workspace,
};

pub(crate) fn router(a: App) -> Router {
    let api = identity::accounts::routes()
        .merge(identity::account_delete::routes())
        .merge(search::routes())
        .merge(teamfiles::routes())
        .merge(threads::routes())
        .merge(notifications::routes())
        .merge(documents::catalog::routes())
        .merge(workspace::routes())
        .merge(identity::stepup::routes())
        .merge(team::routes())
        .merge(support::routes())
        .merge(identity::oauth::routes())
        .merge(documents::notes_routes())
        .merge(social::routes())
        .merge(documents::attachments::routes())
        .merge(delivery::events::routes())
        .layer(middleware::from_fn(guard));
    Router::new()
        .nest("/api/v1", api)
        .fallback_service(ServeDir::new("web/dist"))
        .layer(middleware::from_fn(security_headers))
        .with_state(a)
}
