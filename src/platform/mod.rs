//! Shared HTTP, transaction, authentication, and error primitives.
//!
//! Public entry points: `App`, `Error` constructors, `Tx`, `access`, `auth`, `auth_agent`,
//! `auth_actor`, `Actor`, `AgentContext`, `bearer_token`, `resolve_public_origin`,
//! `guard`, `digest`, `session_cookie`, and `security_headers`.
//! Invariant: must never depend on `crate::modules`; all authenticated transactions set
//! `SET LOCAL app.user_id` and `SET LOCAL app.session_id` before running domain SQL.

pub(crate) mod access;
pub(crate) mod app;
pub(crate) mod auth;
pub(crate) mod db;
pub(crate) mod error;
pub(crate) mod http;

pub(crate) use app::App;
pub(crate) use auth::{
    Actor, AgentContext, auth, auth_actor, auth_agent, effective_scopes, guard,
    resolve_public_origin, session_only,
};
pub(crate) use db::Tx;
pub(crate) use error::{Error, bad, conflict, forbidden, missing, too_many, unauthorized};
pub(crate) use http::{digest, security_headers, session_cookie};
