//! Team collaboration domain: servers, projects, channels, messages, team tasks,
//! threads/reactions/pins/topics, and team files.
//!
//! Public entry points: `routes`, `threads::routes`, and `files::routes`.
//! Invariant: membership/archive checks and sequence allocation commit before broadcasting
//! channel updates to `App.updates`; team files enforce independent server quota and multipart limits.

use axum::Router;
use axum::routing::{get, patch, post};

use crate::platform::App;

mod channels;
mod context;
pub(crate) mod files;
mod messages;
mod projects;
mod servers;
mod tasks;
pub(crate) mod threads;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route(
            "/servers",
            get(servers::list_servers).post(servers::create_server),
        )
        .route("/servers/join", post(servers::join_server))
        .route(
            "/servers/{sid}",
            get(servers::get_server).patch(servers::rename_server),
        )
        .route("/servers/{sid}/invites", post(servers::create_invite))
        .route("/servers/{sid}/projects", post(projects::create_project))
        .route(
            "/servers/{sid}/projects/{pid}",
            patch(projects::update_project).delete(projects::delete_project),
        )
        .route("/servers/{sid}/channels", post(channels::create_channel))
        .route(
            "/servers/{sid}/channels/{cid}/messages",
            get(messages::list_messages).post(messages::create_message),
        )
        .route(
            "/servers/{sid}/channels/{cid}/read",
            post(messages::mark_read),
        )
        .route("/servers/{sid}/tasks", post(tasks::create_task))
        .route("/servers/{sid}/tasks/{tid}", patch(tasks::update_task))
        .route(
            "/servers/{sid}/members/{uid}",
            patch(servers::update_member_profile).delete(servers::remove_member),
        )
}
