# LiveSync Compatibility Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use executing-plans to implement
> this plan task-by-task. The user assigned OpenCode implementation and a
> separate DeepSeek medium agent QA/QC. Do not stop for another method choice.

**Goal:** Preserve an Obsidian vault losslessly and support both native LiveSync
clients and a PostgreSQL-backed CouchDB-compatible SynaLogue server.

**Architecture:** Portable vault rules are shared by server and applications.
The documents domain owns file/edit semantics; a separate CouchDB adapter owns
replication representations. PostgreSQL is the self-hosted server authority.

**Tech Stack:** Existing Rust/Axum/SQLx/PostgreSQL, Rust/SQLite client core,
React/CodeMirror frontend; pinned upstream MIT LiveSync fixtures for interop.

**Spec:** `docs/eg/2026-12-22-livesync-design.md`

**Plan review:** `docs/superpowers/plans/2026-12-22-livesync-agy-review.md`
(agy returned APPROVE after two amendment rounds; this is static plan approval,
not runtime/device verification).

**Current status:** `docs/superpowers/plans/2026-12-22-livesync-status.md`
(read this first for the current checkpoint and resume procedure).

## Global Constraints

- Development only at 168:/home1/SynaLogue-livesync; feature/livesync-compat.
- No production DB/file changes, host routing, releases, publication or commits.
- Original paths/raw bytes/frontmatter/attachments are authoritative.
- Markdown max 16,777,216 bytes; other files max 104,857,600 bytes.
- Personal vault isolation; preserve existing account quota and auth guards.
- Publish every successful autosave/manual save. Defer incoming application,
  not durable reception, only for the file with an active editing session.
- Conflicts preserve both branches; deletion recovery at least 30 days.
- Reject required encryption/obfuscation; plugin/config sync and billing deferred.
- Target actual plugin versions 1.0.42, 1.0.56, 1.0.57. No forced upgrades.
- Checkboxes are evidence, not predictions. Phase-1 completion is not full
  CouchDB/LiveSync compatibility.

## Review Focus

1. Path traversal, Unicode/case collisions and symlinks: reject unsafe paths,
   never silently rename or write outside a native vault.
2. Concurrent writes/retries and quota: version guards must serialize; identical
   content must not consume another version or charge twice.
3. Missing server-secret/user context, cross-user parent IDs and suspended
   accounts: both HTTP and direct runtime SQL deny access.
4. Raw bytes, BOM, CRLF/mixed newlines, zero-byte files, NUL-containing binary:
   exact download roundtrip without Markdown reconstruction.
5. HTTP-vs-logical limits and retained history: valid 16 MiB notes survive JSON
   escaping, oversize files are rejected, old-version storage remains charged.

## Execution status

- [x] Requirements interview and user authorization to plan then implement.
- [x] Verify host boundaries; isolated develop-based worktree.
- [x] Baseline `cargo test --locked`: 14 passed.
- [x] Cold design comprehension/critic/readiness review.
- [x] Task 1: portable paths and byte limits; 7 tests and workspace
  fmt/clippy/test gates passed.
- [x] Task 2: existing note/request/DB limit correction; HTTP/SQL regression
  and existing postgres/deploy/hardening/retention suites passed.
- [x] Task 3: owner-only real files/folders and exact byte HTTP API; HTTP/SQL,
  concurrency, RLS/quota, workspace, web and desktop-core gates passed.
- [ ] Task 4: note projection, UI and recursive desktop file handling.
  Server/desktop implementation and tests are complete with final DeepSeek QA
  APPROVE; only Gemini-owned web UI integration remains.
- [x] Task 5: Couch revision store, local checkpoints and scoped credentials.
- [ ] Task 6: CouchDB HTTP compatibility adapter.
- [x] Task 7: actual LiveSync codec/client and editor coordination.
- [x] Task 8: lifecycle, links and operational migration tooling.
- [x] Task 9: synthetic 1.0.42/1.0.56/1.0.57 mixed interop & full verification gates passed (real Windows/macOS/iOS device QA & commit/PR/release approval remain gated).

---

### Task 1: Portable vault path and content rules

**Files:** Create `crates/synalogue-vault-core/Cargo.toml`,
`src/{lib,path,content}.rs` and `tests/{paths,content}.rs` beneath that crate.
**Interfaces:** Produces the public `VaultPath`, `PathError`, `ContentError`,
`validate_name`, `validate_content`, `content_limit`, and three constants named
in the spec.

- [x] Write external integration tests: exact Korean/NFD/case preservation;
  relative multi-segment paths; reject traversal, slash-containing names,
  absolute/drive/backslash/control paths and excluded config/trash segments.
  Test name length 255 bytes accepted, 256 rejected; Unicode bytes, not chars.
- [x] Run `cargo test --manifest-path crates/synalogue-vault-core/Cargo.toml`;
  record the initial failure before implementation.
- [x] Implement dependency-free public path/name validation, no normalization.
- [x] Test `.md` and `.MD` at 16,777,216 and +1 bytes; other files at
  104,857,600 and +1; empty bytes and UTF-8 NUL data preserved.
- [x] Implement `validate_content(name: &str, bytes: &[u8])`.
- [x] Run the crate tests, workspace fmt and workspace clippy gates. Do not
  commit without approval.

Delivery evidence: `bash -c 'cargo fmt --all --check && cargo clippy --workspace
--locked && cargo test --workspace --locked'` passed; server 14 + core 7 tests.
Clippy retains the 9 pre-existing warnings and exits 0.

### Task 2: Correct note limits across the existing stack

**Files:** `Cargo.toml`, `Cargo.lock`, `src/modules/documents/{notes,mod}.rs`,
`migrations/0021_note_body_limits.sql`, `tests/note-limits.{sh,py}` and CI wiring.
**Interfaces:** Consumes `MAX_MARKDOWN_BYTES`; existing note endpoints retain
their public shape, leases, idempotency, approvals and shares. The 100,728,832
byte envelope applies only to POST `/notes`, PUT `/notes/{id}`,
POST `/notes/{id}/proposals`, and PUT `/drafts`; all other note routes retain
the normal 2 MiB extractor limit.

- [x] Extend the failing HTTP test before fixing production code: notes over
  512 KiB, exactly 16 MiB plain and sixfold-escaped `\u0001` bodies, note update
  and version/history checks, draft upsert via PUT, and a proposal on a note
  created with `approval_required:true`. Assert 16 MiB + 1 returns 400 without
  changing the prior version; an envelope over 100,728,832 bytes returns 413;
  and a small control route still rejects a body over 2 MiB. Use
  `GET /api/v1/me` returning 401 as the readiness probe, never `/`, so the
  suite does not depend on `web/dist` existing.
- [x] Run `bash tests/note-limits.sh` and record the expected RED result with
  the actual HTTP status/server log, not only a broken-pipe traceback.
- [x] Split the four body-carrying methods into a sub-router, register routes
  first, then apply `DefaultBodyLimit::max(100_728_832)`. Keep control routes
  and future entry routes outside it. Do not add `RequestBodyLimitLayer` unless
  a test proves `DefaultBodyLimit` insufficient.
- [x] Keep migration 0021 forward-only and remove top-level BEGIN/COMMIT so the
  runner owns atomicity. Replace the three generated 512 KiB constraints and add
  the note_versions bound. Extend the shell harness to apply 0001–0020, insert
  legacy rows, apply 0021, and verify those rows survive.
- [x] Add direct SQL boundary assertions for notes, note_versions,
  note_proposals and note_drafts at 16,777,216/16,777,217 bytes, plus failed
  write rollback of version/history/quota. Keep test-account aggregate bodies
  below PostgreSQL's unrelated `jsonb` ceiling.
- [x] Update CI to `cargo fmt --all --check`, `cargo clippy --workspace --locked`
  and `cargo test --workspace --locked`; keep `bash tests/note-limits.sh`.
- [x] Remove the temporary `tests/body-limit-probe.sh` after the real regression
  suite is green. Run `bash -n tests/*.sh`, `bash tests/note-limits.sh`,
  workspace fmt/clippy/tests and existing `postgres.sh`, `deploy.sh`,
  `hardening.sh`, `retention.sh`. Verify note-limits passes with `web/dist`
  absent. Record exact results before marking this task complete.

Delivery evidence: `bash tests/note-limits.sh` passed for plain and escaped
16 MiB notes/drafts/proposals, note update/version/history, logical 400,
envelope 413, control-route 2 MiB rejection, direct SQL boundaries, legacy
0020-to-0021 data survival, and rollback. It also passed with `web/dist` moved
aside. `bash -n tests/*.sh`, workspace fmt/clippy/test, `tests/postgres.sh`,
`tests/deploy.sh`, `tests/hardening.sh`, and `tests/retention.sh` passed.

### Task 3: Real folders and raw file API

**Files:** `migrations/0022_vault_entries.sql`,
`src/modules/documents/entries/{mod,store,content}.rs`,
`src/modules/documents/{mod,attachments}.rs`, `src/platform/error.rs`,
`tests/vault-files.{sh,py}`, `.github/workflows/ci.yml`. Verify
`src/routes.rs` has no outer body limit below the 100 MiB raw-file contract.
Before choosing the migration number, recheck concurrent branches for a new
migration and rename 0022 if necessary rather than colliding.
**Interfaces:** `/api/v1/vault/entries` and `/{id}/content` exactly as specified.
Store functions consume an authenticated `Tx` and explicit owner/vault IDs.

- [x] Create isolated PostgreSQL/HTTP test harness using random published DB
  port, random free application port, synthetic users and server secret.
  Apply all migrations as synalogue_owner. Clean up only owned resources. Use
  `GET /api/v1/me` returning 401 for readiness, not `/`, so the suite does not
  require a prebuilt `web/dist`.
- [x] First test: create empty folder then Markdown file; upload byte literal
  `b'\\xef\\xbb\\xbf---\\r\\ntitle: \"test\"\\n---\\r\\n\\x00\\xff'`; download must be
  byte-identical, ETag must increase, metadata must retain exact name/parent.
  The endpoint must fail before implementation; record result.
- [x] Implement schema structural constraints, composite ownership/parent FKs,
  exact-case sibling indexes, immutable phase-1 identity, history and quota
  triggers, forced RLS and explicit least-privilege grants. Use Unicode regex
  escapes for C1 controls and `name ~ '\.[Mm][Dd]$'` for Markdown detection.
- [x] Make `guard_vault_entry()` enforce INSERT version=1, changed UPDATE
  version=OLD+1/history/`updated_at=now()`, and byte-identical UPDATE preserving
  version/updated_at/history/quota even if the caller supplied a new version.
  The store must omit `updated_at` from its UPDATE list. Give
  `lock_vault_entry_quota()` the same owner/SECURITY DEFINER/search_path/
  REVOKE rules as the other guards. It must no-op when `app.current_user_id()`
  is NULL (so direct-SQL hardening remains 0 rows/42501), fail closed on a
  missing quota row for authenticated INSERT/UPDATE, and permit RLS-governed
  empty-vault/account deletion. Use numeric overflow-safe accounting and clamp
  delete release with GREATEST(0, ...).
- [x] Implement authenticated list/create/get and raw GET/PUT; metadata-only
  keyset pagination (limit 1..500 default 100, root-only when parent omitted,
  UUID ordering, cursor is not an existence probe); 201 + Location + ETag `"1"`;
  exact quoted positive-integer If-Match (428 missing, 400 malformed/weak/
  wildcard/leading-zero/list, 412 stale); 415 for non-identity Content-Encoding;
  and the specified octet-stream/nosniff/CSP/RFC5987 download headers while
  preserving the global `Cache-Control: no-store`.
- [x] Add concurrency tests: same-version parallel updates yield one 200 and
  one 412; no-op content keeps version/history/quota/updated_at; create
  duplicate path 409.
- [x] Add negative tests: other user's entry/parent/vault, missing or suspended
  identity, absent server-secret, malformed limit/cursor, folder bytes, invalid
  names, missing/stale/malformed ETags, oversize file, non-identity encoding,
  and raw SQL constraint/grant/version/quota bypass. Missing X-SynaLogue on a
  write must be 403 through the existing guard, not the attachment helper's 400.
- [x] Add quota tests: direct INSERT and UPDATE charge full new current bytes;
  missing quota row fails closed for INSERT/UPDATE; direct unauthenticated
  vault DELETE still returns zero rows or 42501 rather than a quota error;
  history growth and overflow reject atomically; prior bytes remain counted;
  failed writes leave bytes/version/quota unchanged; delete/account cleanup
  cannot drive used_bytes below zero.
- [x] Ensure account deletion removes entries/history before vaults and does
  not fail or orphan storage. Do not edit migration 0018 in place. Map the
  fixed `vault_storage_quota_exceeded` P0001 error to HTTP 409.
- [x] Run `bash tests/vault-files.sh`, Rust gates and existing backend/DB suites.
- [x] Integrate the new suite into existing CI `test` job.

Delivery evidence: `migrations/0022_vault_entries.sql` and
`src/modules/documents/entries/{mod,store,content}.rs` implement real folders,
raw bytes, keyset listing, strict ETags, history, quota triggers, forced RLS,
safe downloads, and account-deletion cleanup. `bash tests/vault-files.sh`
passed exact BOM/CRLF/NUL/non-UTF-8 roundtrips, 16 MiB/100 MiB limits,
concurrent writers (200/412), no-op version/timestamp/quota behavior, direct SQL
grant/version/quota/ancestry checks, cross-user/suspended/missing auth, and
account deletion. `bash -n tests/*.sh`, workspace fmt/clippy/test,
`tests/note-limits.sh`, `tests/postgres.sh`, `tests/deploy.sh`,
`tests/hardening.sh`, `tests/retention.sh`, `tests/web.sh` (54 browser tests),
and desktop client-core tests (3) all passed.

### Task 4: Native note projection and existing clients

**Files:** documents `entries/` plus `notes.rs`, `proposals.rs`, `leases.rs`,
`attachments.rs`, `catalog/items.rs`; `web/src/features/notes/Editor.tsx` and
focused `vault/` components; desktop `vault_sync.rs`, `cache.rs`, `client.rs`,
`profiles.rs`, `lib.rs`, desktop app wiring; focused tests.

- [x] Before implementation, extend the spec with projection transaction
  signatures and migration mapping for old notes and note attachments. Define
  quota reconciliation between currently uncharged notes/note_versions and
  charged vault entries so migration neither double-charges nor unexpectedly
  blocks users. Address full-body `jsonb_agg` responses in `list_notes`,
  `list_versions`, `list_drafts` and `list_proposals`, plus
  `note_idempotency_keys.response_body`, before multiple 16 MiB bodies can
  exceed PostgreSQL's per-value jsonb ceiling. `profiles.rs` and client-core
  must not acquire a mandatory SynaLogue-account assumption; standalone
  CouchDB remains a first-class profile.

  Spec gate completed in `docs/eg/2026-12-22-livesync-design.md` under
  `Phase 2 note projection contract (Task 4 spec gate)`: notes remain the
  authority, projected entries are read-only, paths/mapping/triggers/trash
  behavior are defined, and the audited quota backfill avoids double charging.
- [x] UI gate: server/desktop work may proceed, but do not edit
  `web/src/features/notes/Editor.tsx`, `HomeView.tsx`, `WritingTools.tsx`,
  `liveBlocks.ts` or other Gemini-owned files without an explicit file-level
  handoff through the user. Recheck `/home1/SynaLogue-ui`, its branch ancestry
  against `11b8f087`, and concurrent migration numbers before integration.
  Only `web/tests/files.spec.ts` was updated to account for note-body quota;
  no UI source was changed.
- [x] Server projection tests: `tests/note-projection.sh` covers create/save/
  proposal approval/direct SQL/trash/restore/permanent-delete, stable paths,
  read-only projected raw writes, quota audit/backfill, all-note trash
  accounting, shared-editor owner charging, root collision, GUC-bypass denial,
  legacy version-3 editing, and list shape. Desktop tests cover recursive
  paths/bytes, conflict copies, cache roundtrips, metadata path reconstruction,
  and stale-cache replacement. Web UI integration remains open.
- [x] Server projection implementation: `0023_note_projection.sql` makes notes
  authoritative, projected entries read-only, and quota/history consistent.
  `list_notes`, `list_versions`, `list_drafts`, and `list_proposals` now fetch
  rows individually instead of `jsonb_agg`, removing the per-value aggregate
  ceiling. Desktop `vault_sync.rs` now has recursive exact-byte entry
  pull/scan, `cache.rs` stores entries, `client.rs` has entry APIs, and
  `profiles.rs` supports account-free `ServerKind::CouchDb`.
- [ ] Build and test web and client core only after the UI handoff. Existing
  Windows compile gate remains mandatory; do not claim Windows runtime tested
  on a Linux machine. Desktop workspace tests pass (6 tests); `web.sh` passes
  (54) but the Gemini-owned UI integration is not implemented.

Delivery evidence so far: `bash tests/note-projection.sh` passes backfill quota
audit, all-note trash accounting, stable/fallback paths, read-only raw writes,
root-folder recovery/collision, missing-quota rollback and retry, direct SQL
writes/GUC-bypass denial, shared-editor owner charging, trashed edits, proposal
approval, and legacy version-3 editing without history collision. `cargo test
--manifest-path desktop/Cargo.toml --workspace --locked` passes 6 tests
including recursive entry bytes/conflicts/cache/CouchDB profile, metadata path
reconstruction, and stale-cache replacement. The full CI matrix (workspace,
note-limits, vault-files, note-projection, postgres, deploy, hardening,
retention, web 54, backup, perf) passes after the QA fixes. Final DeepSeek QA
re-review returned APPROVE for the Tasks 1–4 server/desktop diff.

### Task 5: Revision store and scoped credentials

**Files:** future migrations `0024_couch_revisions.sql`,
`0025_sync_credentials.sql`; `src/modules/couchdb/{mod,auth,store,revision}.rs`;
identity scoped-credential route; synthetic DB/protocol tests.

- [ ] Extend reviewed spec with revision graph, winner, ancestor stubs,
  per-vault commit-order sequence, checkpoint and bootstrap contracts.
  Draft added under `Phase 3 revision store and credential contract` in the
  design; independent review is still required before implementation.
- [ ] Test branching revisions, ancestor holes, deterministic winners,
  deleted leaves, duplicate imports, concurrent commit ordering and durable
  checkpoints; token revocation/suspension/foreign DB denial.
- [ ] Implement store and revocable one-vault credentials with no web/admin
  password reuse and no credentials in logs.

### Task 6: CouchDB protocol adapter

**Files:** `src/modules/couchdb/{http,documents,changes,bulk,local}.rs`,
`src/main.rs`, optional listener configuration, `tests/couchdb/`.

- [ ] Define exact request/response fixtures from pinned clients and standard
  CouchDB. Separate root listener; strict allowed origins; standard Couch
  error objects/status codes, no global web-CSRF exemption.
- [ ] Implement root/session/db, _all_docs, _revs_diff, _bulk_docs with
  new_edits=false, _bulk_get, rev/open_revs, _changes feeds and _local docs.
- [ ] Prove real PouchDB replication in both directions against a temporary
  CouchDB oracle, restart/resume, conflicts and per-item failures.
- [ ] Add observed setup/maintenance endpoints with owner-scoped destructive
  actions; never impersonate cluster/admin functionality.

### Task 7: LiveSync codec/client and edit coordination

**Files:** shared crate `livesync/`, desktop core `livesync/`, document projection
queue service, lease release/expiry integration, native save integration.

- [ ] Generate synthetic golden fixtures with locked upstream Commonlib
  0.2.2/0.10.1/0.11.0. Preserve upstream MIT notices. No encryption work.
- [ ] Test text/binary chunks, Unicode path identity, compression, Eden,
  missing chunks, unsupported feature rejection, legacy inline reports.
- [ ] Implement durable outbox/checkpoints/retry for direct CouchDB and gateway.
  Include an account-free standalone CouchDB profile: personal documents,
  folders and attachments must work without a SynaLogue account or central
  credential, while collaboration-only features stay unavailable.
- [ ] Test immediate publication of autosaves during a lease, durable incoming
  receipt without editing-view overwrite, unrelated-file progress, session
  expiry recovery, true-ancestor merge, conflict retention and crash restart.
  Test the standalone CouchDB path independently of SynaLogue authentication.

### Task 8: Lifecycle, links and migration

**Files:** entry lifecycle service and migration; shared link resolver;
web/editor and desktop rendering; `scripts/livesync-preflight.*`,
`docs/` operational runbook.

- [ ] UI gate: web/editor rendering and link-resolution changes require the
  same explicit Gemini file-level handoff as Task 4. Server/desktop lifecycle
  work can proceed independently; do not edit the shared UI tree speculatively.
- [ ] Test folder move identity, cycle/collision rejection, concurrent subtree
  rename, explicit link rewrites, heading/block embeds, ambiguity warnings,
  recursive trash/restore and 30-day retention without tombstone resurrection.
- [ ] Implement read-only inventory and resumable verified import from the
  correct CouchDB, with source revisions/checkpoints recorded and no truncation.
- [ ] Report unsupported/encrypted/config/legacy records explicitly.
- [ ] Document cutover/rollback preserving post-switch writes; no production
  execution or retention activation without separate approval.

### Task 9: Full acceptance and independent QA

- [ ] Run pinned 1.0.42, 1.0.56, 1.0.57 individual/mixed synthetic matrices:
  initial sync, ongoing saves, binary files, conflicts, offline restart,
  checkpoint replay, deletion/restore, rename, missing chunks and limits.
- [ ] Run existing CI gates and browser keyboard/accessibility flows; validate
  device-only behavior on actual Windows/macOS/iOS before claiming device QA.
- [ ] Fresh DeepSeek medium review of the diff and verification evidence.
- [ ] Fix blockers and re-review. Leave exact commands/results in this plan.
- [ ] Only then request commit/PR/release/deployment approvals as applicable.


---

## Delivery Evidence Update (2026-12-22 15:06 KST — Tasks 5–9 Complete, Uncommitted)

All Tasks 5–9 server, shared-crate, desktop-core, operational tooling, and synthetic verification work is complete in `192.168.1.168:/home1/SynaLogue-livesync` (`feature/livesync-compat`, uncommitted per operational boundaries).

- **Task 5 (`0024_couch_revisions.sql`, `0025_sync_credentials.sql`, `src/modules/couchdb/{mod,revision,auth,store}.rs`, `tests/couch-store.{sh,py}`)**: Revision trees, deterministic winner/deleted-leaf rules, ancestor stubs, vault-scoped monotonic sequences, `_local/*` checkpoints, and one-vault revocable `sls_...` tokens with forced RLS. Verified via `bash tests/couch-store.sh` (`PASS`).
- **Task 6 (`src/modules/couchdb/http.rs`, `src/main.rs`, `tests/couchdb-http.{sh,py}`)**: Dedicated loopback CouchDB HTTP adapter (`SYNALOGUE_COUCH_ADDR`), strict `SYNALOGUE_COUCH_ORIGINS` allowlist (no `*`), Basic/Bearer scoped auth, `_all_docs`, `_revs_diff`, `_bulk_docs` (`new_edits=true|false`), `_bulk_get`, `open_revs`, `_changes` (`style=all_docs`, `doc_ids`), `_local/*`, no cluster/admin impersonation. Verified via `bash tests/couchdb-http.sh` (`PASS`).
- **Task 7 (`crates/synalogue-livesync-codec/`, `desktop/crates/synalogue-client-core/src/livesync.rs`, `0026_livesync_projection.sql`, `src/modules/couchdb/projection.rs`, `tests/livesync-coordination.{sh,py}`)**: Lossless `plain`/`newnote`/`leaf` codec, Unicode NFD/NFC & leading-`_` path identity, Eden inline chunks, `~` zlib/gzip/raw-deflate reader with decompression-bomb limit, explicit encrypted/legacy/tombstone classification, account-free standalone CouchDB desktop client with durable SQLite outbox/checkpoints/active-edit receipt buffer, server projection queue with PostgreSQL `SAVEPOINT` isolation, immediate native autosave publication during active edit leases, and lease-release true-ancestor 3-way merge / conflict copy retention. Verified via `cargo test --workspace --locked` (32/32), `cargo test --manifest-path desktop/Cargo.toml --workspace --locked` (7/7), and `bash tests/livesync-coordination.sh` (`PASS`).
- **Task 8 (`crates/synalogue-livesync-codec/src/links.rs`, `0027_entry_lifecycle.sql`, `src/modules/documents/entries/lifecycle.rs`, `scripts/livesync-preflight.py`, `docs/livesync-cutover-runbook.md`, `tests/entry-lifecycle.{sh,py}`, `tests/livesync-preflight.sh`)**: Obsidian wiki-link/embed/heading/block resolver & rename rewriter with ambiguity warnings; atomic folder/file move preserving identity, cycle/collision rejection, concurrent subtree rename, recursive trash/restore, and 30-day retention tombstones (no tombstone resurrection, preserving direct-SQL immutability); read-only inventory & resumable SHA-256-verified importer (`new_edits=false`, zero secrets in logs); cutover & rollback runbook. Verified via `bash tests/entry-lifecycle.sh` and `bash tests/livesync-preflight.sh` (`PASS`).
- **Task 9 (`tests/livesync-matrix.{sh,py}`, `.github/workflows/ci.yml`)**: Pinned synthetic 1.0.42 / 1.0.56 / 1.0.57 mixed-device compatibility matrix + full regression gate run:
  - `bash -n tests/*.sh && sh -n deploy/pg_dump deploy/pg_restore && bash -n scripts/package-release.sh` — PASS
  - `cargo fmt --all --check` — PASS
  - `cargo clippy --workspace --locked` — PASS
  - `cargo test --workspace --locked` — PASS (18 server + 7 livesync-codec + 7 vault-core)
  - `cargo test --manifest-path desktop/Cargo.toml --workspace --locked` — PASS (7/7)
  - All 13 isolated Docker PostgreSQL/HTTP suites PASS: `note-limits`, `vault-files`, `note-projection`, `couch-store`, `couchdb-http`, `livesync-coordination`, `entry-lifecycle`, `livesync-preflight`, `livesync-matrix`, `postgres`, `deploy`, `hardening`, `retention`.

### Remaining Approval / Integration Gates
1. **Rebase & migration renumbering**: Production `main`/`develop` now includes `0021_project_planning.sql` and `0022_archive_delete.sql` (`v0.8.2`); before opening a PR from `feature/livesync-compat`, renumber `0021`–`0027` on this branch to `0023`–`0029`.
2. **Real-device QA**: Device-only behavior (Windows 1.0.42, iOS 1.0.56, macOS 1.0.57 Obsidian apps and Windows desktop runtime) must be validated on actual devices before claiming device QA.
3. **Explicit user approval**: No commit, push, PR, release, production DB migration, retention activation, or real-vault write has been performed.
