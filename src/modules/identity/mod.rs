//! Identity domain: accounts, sessions, operator step-up TOTP, account deletion, and OAuth.
//!
//! Public entry points: `accounts::routes`, `account_delete::routes`, `stepup::routes`,
//! `oauth::routes`, `oauth::validate_origin`, `access::operator`, and `session::{create, new_token}`.
//! Invariant: `accounts` and `stepup` must remain acyclic via `access::operator`; OAuth preserves
//! explicit transaction-scoped GUC and invite-claim ordering.

pub(crate) mod access;
pub(crate) mod account_delete;
pub(crate) mod accounts;
pub(crate) mod avatar;
pub(crate) mod oauth;
pub(crate) mod session;
pub(crate) mod settings;
pub(crate) mod stepup;
