//! Realtime delivery and notification read-model domain.
//!
//! Public entry points: `events::routes` (`/events` WebSocket) and `notifications::routes`.
//! Invariant: `/events` validates exact Origin and authenticated session, re-checks per-channel
//! visibility under RLS before emitting `sync`, and keeps `read_model` isolated to read queries.

pub(crate) mod events;
pub(crate) mod notifications;
mod read_model;
