//! Social domain: user search, friendships, friend requests, blocks, direct/group conversations,
//! and social messages.
//!
//! Public entry points: `routes`.
//! Invariant: friendship, block, `audience_version`, historical join-sequence visibility, and
//! message deduplication checks are enforced within each request's RLS transaction.

use axum::Router;
use axum::routing::{delete, get, post};

use crate::platform::App;

mod blocks;
mod conversations;
mod friends;
mod messages;
mod presence;
mod shared;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/social/users/search", get(friends::search_users))
        .route("/social/friends", get(friends::list_friends))
        .route("/social/friends/{user_id}", delete(friends::remove_friend))
        .route(
            "/social/presence",
            get(presence::get_presence).patch(presence::set_presence_mode),
        )
        .route(
            "/social/presence/heartbeat",
            post(presence::heartbeat_presence),
        )
        .route(
            "/social/requests",
            get(friends::list_requests).post(friends::send_request),
        )
        .route(
            "/social/requests/{id}/accept",
            post(friends::accept_request),
        )
        .route(
            "/social/requests/{id}/decline",
            post(friends::decline_request),
        )
        .route("/social/requests/{id}", delete(friends::cancel_request))
        .route(
            "/social/blocks",
            get(blocks::list_blocks).post(blocks::block_user),
        )
        .route("/social/blocks/{user_id}", delete(blocks::unblock_user))
        .route(
            "/social/conversations",
            get(conversations::list_conversations),
        )
        .route(
            "/social/conversations/direct",
            post(conversations::open_direct_conversation),
        )
        .route(
            "/social/conversations/group",
            post(conversations::create_group_conversation),
        )
        .route(
            "/social/conversations/{id}",
            get(conversations::get_conversation),
        )
        .route(
            "/social/conversations/{id}/invite",
            post(conversations::invite_members),
        )
        .route(
            "/social/conversations/{id}/leave",
            post(conversations::leave_conversation),
        )
        .route(
            "/social/conversations/{id}/rejoin",
            post(conversations::rejoin_conversation),
        )
        .route(
            "/social/conversations/{id}/messages",
            get(messages::poll_messages).post(messages::send_message),
        )
}
