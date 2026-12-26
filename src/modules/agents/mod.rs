//! Agent collaboration domain: server agent settings & quota, account-linked agent
//! registry, OAuth 2.1 PKCE + rotating token exchange, durable per-agent inbox queue,
//! 1:1 targeted task handoffs, and native Streamable HTTP MCP (`/mcp`) endpoint.

use axum::Router;
use axum::routing::{get, patch, post};

use crate::platform::App;

mod files;
pub(crate) mod handoffs;
pub(crate) mod mcp;
pub(crate) mod oauth;
pub(crate) mod queue;
pub(crate) mod registry;

pub(crate) use queue::{enqueue_message_events, enqueue_proposal_decision};
pub(crate) use registry::{
    enforce_agent_channel_scope, enforce_agent_note_scope, enforce_agent_rate_limit,
    enforce_agent_turn_limit, is_protected_note_body, rename_folder_grants,
};

pub(crate) fn api_routes() -> Router<App> {
    Router::new()
        .route("/me/library-folders", get(registry::list_library_folders))
        .route(
            "/servers/{sid}/agent-settings",
            get(registry::get_settings).patch(registry::update_settings),
        )
        .route(
            "/servers/{sid}/agents",
            get(registry::list_server_agents).post(registry::create_agent),
        )
        .route(
            "/servers/{sid}/agents/revoke-all",
            post(registry::revoke_all_agents),
        )
        .route(
            "/servers/{sid}/agents/{aid}",
            patch(registry::update_agent).delete(registry::revoke_agent),
        )
        .route(
            "/servers/{sid}/agents/{aid}/rotate",
            post(registry::rotate_agent_enrollment),
        )
        .route("/me/agents", get(registry::list_my_agents))
        .route("/agent-sessions/exchange", post(oauth::exchange_enrollment))
        .route("/agent-sessions/refresh", post(oauth::refresh_token))
        .route("/oauth/agent/authorize", post(oauth::approve_oauth_pkce))
        .route("/agent/queue", get(queue::poll_queue))
        .route("/agent/queue/{delivery_id}/ack", post(queue::ack_queue))
        .route("/agent/stream", get(queue::agent_stream))
        .route("/servers/{sid}/handoffs", get(handoffs::list_handoffs))
        .route(
            "/servers/{sid}/tasks/{tid}/handoffs",
            post(handoffs::create_handoff),
        )
        .route(
            "/servers/{sid}/handoffs/{hid}",
            patch(handoffs::patch_handoff),
        )
        .route(
            "/servers/{sid}/handoffs/{hid}/accept",
            post(handoffs::accept_handoff),
        )
        .route(
            "/servers/{sid}/handoffs/{hid}/heartbeat",
            post(handoffs::heartbeat_handoff),
        )
        .route(
            "/servers/{sid}/handoffs/{hid}/complete",
            post(handoffs::complete_handoff),
        )
}

pub(crate) fn root_routes() -> Router<App> {
    Router::new()
        .route(
            "/.well-known/oauth-protected-resource",
            get(oauth::protected_resource_metadata),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(oauth::authorization_server_metadata),
        )
        .route("/oauth/authorize", get(oauth::oauth_authorize_redirect))
        .route("/oauth/token", post(oauth::oauth_token))
        .route(
            "/mcp",
            // Room for a 1 MiB upload after JSON escaping.
            post(mcp::handle_mcp).layer(axum::extract::DefaultBodyLimit::max(3 * 1024 * 1024)),
        )
        // Served from the binary so the files always match the release. No secrets.
        .route(
            "/agent/synalogue-mcp.mjs",
            get(|| async {
                (
                    [
                        ("content-type", "text/javascript; charset=utf-8"),
                        ("cache-control", "no-cache"),
                    ],
                    include_str!("../../../tools/synalogue-mcp/index.mjs"),
                )
            }),
        )
        .route(
            "/agent/synalogue-skill.md",
            get(|| async {
                (
                    [
                        ("content-type", "text/markdown; charset=utf-8"),
                        ("cache-control", "no-cache"),
                    ],
                    include_str!("../../../tools/synalogue-mcp/skills/synalogue/SKILL.md"),
                )
            }),
        )
}
