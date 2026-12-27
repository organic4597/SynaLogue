use axum::{Router, middleware};
use tower_http::services::ServeDir;

use crate::{
    modules::{
        agents, central, couchdb, delivery, documents, identity, search, social, support, team,
        workspace,
    },
    platform::{App, guard, security_headers},
};

pub(crate) fn router(a: App) -> Router {
    let api = identity::accounts::routes()
        .merge(identity::settings::routes())
        .merge(identity::account_delete::routes())
        .merge(search::routes())
        .merge(team::files::routes())
        .merge(team::threads::routes())
        .merge(delivery::notifications::routes())
        .merge(documents::catalog::routes())
        .merge(workspace::routes())
        .merge(identity::stepup::routes())
        .merge(team::routes())
        .merge(support::routes())
        .merge(identity::oauth::routes())
        .merge(documents::notes_routes())
        .merge(social::routes())
        .merge(documents::attachments::routes())
        .merge(documents::files::routes())
        .merge(delivery::events::routes())
        .merge(agents::api_routes())
        .merge(couchdb::auth::management_routes())
        .merge(central::routes())
        .layer(middleware::from_fn(guard));
    Router::new()
        .nest("/api/v1", api)
        .merge(agents::root_routes())
        .merge(central::open_routes())
        .fallback_service(ServeDir::new("web/dist"))
        .layer(middleware::from_fn(security_headers))
        .with_state(a)
}
