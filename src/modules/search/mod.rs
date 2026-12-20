use axum::Router;
use axum::routing::{delete, get};

use crate::platform::App;

mod bookmarks;
mod query;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/search", get(query::unified_search))
        .route("/search/scopes", get(query::list_scopes))
        .route(
            "/bookmarks",
            get(bookmarks::list_bookmarks).post(bookmarks::create_bookmark),
        )
        .route("/bookmarks/{id}", delete(bookmarks::delete_bookmark))
}
