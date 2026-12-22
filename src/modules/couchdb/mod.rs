//! CouchDB protocol revision store and scoped per-vault sync credentials (Task 5).
//!
//! Boundary invariant: `src/modules/couchdb` owns CouchDB protocol representations
//! (revision trees, commit-order sequences, `_local/*` checkpoints, scoped sync tokens)
//! and never becomes a second file/edit authority over `src/modules/documents`.

pub(crate) mod auth;
pub(crate) mod http;
pub(crate) mod projection;
pub(crate) mod revision;
pub(crate) mod store;
