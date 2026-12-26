use axum::Router;
use axum::routing::{get, post, put};

use crate::platform::App;

mod items;
pub(crate) use items::validate_vault_rel_path;
mod views;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/catalog/items", get(items::list_items))
        .route("/catalog/tree", get(items::get_tree))
        .route(
            "/catalog/notes/{id}",
            get(items::get_note_catalog)
                .put(items::upsert_note_catalog)
                .patch(items::upsert_note_catalog)
                .delete(items::reset_note_catalog),
        )
        .route("/catalog/notes/{id}/move", post(items::move_note_path))
        .route("/catalog/folders/rename", post(items::rename_folder))
        .route(
            "/catalog/views",
            get(views::list_views).post(views::create_view),
        )
        .route(
            "/catalog/views/{id}",
            put(views::update_view)
                .patch(views::update_view)
                .delete(views::delete_view),
        )
}
