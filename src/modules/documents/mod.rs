//! Documents domain: notes CRUD/versions/trash, edit leases, shares, proposals, drafts,
//! catalog views/hierarchy, personal attachments, and
//! static library files.
//!
//! Public entry points: `notes_routes`, `catalog::routes`, and `attachments::routes`, and `files::routes`.
//! Invariant: note ETag/lease/idempotency checks and personal attachment quota + `X-SynaLogue`
//! checks execute inside the caller's authenticated RLS transaction.

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::routing::{delete, get, patch, post, put};

use crate::platform::App;

pub(crate) mod attachments;
pub(crate) mod catalog;
mod drafts;
pub(crate) mod entries;
pub(crate) mod files;
mod leases;
mod notes;
mod proposals;
mod shares;

pub(crate) fn notes_routes() -> Router<App> {
    let body_routes = Router::new()
        .route("/notes", post(notes::create_note))
        .route("/notes/{id}", put(notes::update_note))
        .route("/notes/{id}/proposals", post(proposals::create_proposal))
        .route("/drafts", put(drafts::upsert_draft))
        .layer(DefaultBodyLimit::max(100_728_832));

    Router::new()
        .route("/notes", get(notes::list_notes))
        .route(
            "/notes/{id}",
            get(notes::get_note).delete(notes::delete_note),
        )
        .route("/notes/{id}/versions", get(notes::list_versions))
        .route("/notes/{id}/edit-leases", post(leases::acquire_lease))
        .route(
            "/notes/{id}/edit-leases/{lease_id}",
            patch(leases::renew_lease).delete(leases::release_lease),
        )
        .route("/notes/{id}/trash", post(notes::set_trash))
        .route(
            "/notes/{id}/shares",
            get(shares::list_shares).post(shares::upsert_share),
        )
        .route("/notes/{id}/shares/{user_id}", delete(shares::revoke_share))
        .route("/notes/{id}/proposals", get(proposals::list_proposals))
        .route(
            "/notes/{id}/proposals/{pid}",
            post(proposals::review_proposal),
        )
        .route("/drafts", get(drafts::list_drafts))
        .merge(body_routes)
        .merge(entries::routes())
}
