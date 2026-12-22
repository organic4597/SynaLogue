# LiveSync implementation status

Date: 2026-12-22
Worktree: `192.168.1.168:/home1/SynaLogue-livesync`
Branch: `feature/livesync-compat`
Base: `origin/develop` at `11b8f087a16b90588067074903abf8b93a3c698cacee8b50dadbf100c99216b2`

This is the current entry point for the next worker. It summarizes the
implementation state and points to the detailed specifications, plan, reviews,
and tests. It does not replace the approved design or the task checklist.

## Document map

| Document | Purpose |
| --- | --- |
| `docs/superpowers/plans/2026-12-22-livesync-status.md` | This current status index and resume guide. |
| `docs/eg/2026-12-22-livesync-design.md` | Approved intent, architecture, phase-1 file/API/schema contract, phase-2 note projection contract, and draft phase-3 revision/credential contract. |
| `docs/superpowers/plans/2026-12-22-livesync-implementation.md` | Ordered Tasks 1–9, interfaces, checkboxes, and delivery evidence. Unchecked items are not complete. |
| `docs/superpowers/plans/2026-12-22-livesync-handoff.md` | Host/authority boundaries, user decisions, source research, production cautions, current delivery, next actions, and safe commands. |
| `docs/superpowers/plans/2026-12-22-livesync-next-worker.md` | Short next-worker brief, immutable product conditions, current evidence, Gemini coordination, and remaining scope. Historical Task 2 recovery notes are retained but resolved. |
| `docs/superpowers/plans/2026-12-22-livesync-agy-review.md` | agy plan approval, DeepSeek QA findings/dispositions, and final APPROVE for the Tasks 1–4 server/desktop diff. |
| `.superpowers/sdd/2026-12-22-livesync-implementation/progress.md` | Git-ignored execution ledger for this plan. |

## Status at a glance

| Area | State |
| --- | --- |
| Plan validation by agy | APPROVE after two amendment rounds; static plan approval only. |
| Task 1 portable paths/limits | Complete; 7 tests. |
| Task 2 note/request/DB 16 MiB limits | Complete; HTTP/SQL regression green. |
| Task 3 real folders/raw file API | Complete; HTTP/SQL/RLS/quota/concurrency green. |
| Task 4 server projection | Complete; migration 0023 and note projection tests green. |
| Task 4 desktop client | Complete; recursive exact-byte sync, cache, API, CouchDB profile, 6 tests. |
| Task 4 web UI integration | Blocked pending explicit Gemini file-level handoff. No UI source changed. |
| Task 5 revision store/credentials | Spec drafted; implementation not started. |
| Tasks 6–9 | Not started. |
| Final DeepSeek QA re-review | APPROVE for Tasks 1–4 server/desktop. This is a static diff review, not LiveSync protocol or device verification. |
| Commit/push/PR/release/deploy | None. Production 101 and real vault data untouched. |

## Completed implementation

### Task 1 — portable rules

Files: `crates/synalogue-vault-core/`.

- `MAX_MARKDOWN_BYTES = 16,777,216`, `MAX_ATTACHMENT_BYTES = 104,857,600`,
  `MAX_NAME_BYTES = 255`, path maximum 4,096 bytes and depth 64.
- Exact, non-normalizing `VaultPath`; rejects traversal, absolute/drive/
  backslash/control paths, empty segments, `.obsidian`, and `.trash`.
- `content_limit`, `validate_content`, and public error types.
- Seven integration tests in `crates/synalogue-vault-core/tests/`.

### Task 2 — 16 MiB note limits

Files: `src/modules/documents/{mod,notes}.rs`,
`migrations/0021_note_body_limits.sql`, `tests/note-limits.{sh,py}`.

- Body-only sub-router applies `DefaultBodyLimit::max(100_728_832)` to POST
  `/notes`, PUT `/notes/{id}`, POST `/notes/{id}/proposals`, and PUT `/drafts`.
- Small control routes keep the normal 2 MiB extractor limit.
- Migration 0021 replaces the three 512 KiB constraints and adds the
  `note_versions` bound; the runner owns the transaction.
- Tests cover plain/sixfold-escaped 16 MiB bodies, logical 400, envelope 413,
  control-route 413, direct SQL boundaries, and 0020→0021 legacy-data upgrade.

### Task 3 — real folders and raw file API

Files: `migrations/0022_vault_entries.sql`,
`src/modules/documents/entries/{mod,store,content}.rs`,
`src/modules/documents/{mod,attachments}.rs`, `src/platform/error.rs`,
`tests/vault-files.{sh,py}`.

- Real folder/file hierarchy with exact-case sibling uniqueness, raw `BYTEA`
  content, keyset pagination, strict ETags, history, quota accounting, forced
  RLS, safe download headers, and account-deletion cleanup.
- `GET/POST /api/v1/vault/entries`, `GET /api/v1/vault/entries/{id}`, and
  `GET/PUT /api/v1/vault/entries/{id}/content`.
- Markdown 16 MiB and other files 100 MiB enforced at HTTP, SQL, and portable
  core layers. Oversize input is reported, never truncated.
- `vault_storage_quota_exceeded` maps to HTTP 409; ancestry depth/length
  trigger errors map to HTTP 400.

### Task 4 — note projection and existing clients

Files: `migrations/0023_note_projection.sql`,
`src/modules/documents/{notes,drafts,proposals}.rs`,
`tests/note-projection.{sh,py}`, desktop `vault_sync.rs`, `cache.rs`,
`client.rs`, `profiles.rs`, `lib.rs`, desktop app wiring.

- `app.notes` remains authoritative. `app.note_entries` maps notes to read-only
  projected entries; `app.note_projection_roots` tracks real root folders.
- Projection uses an owner-only `app.projection_write_guard` transaction marker,
  not a user-settable GUC. Direct runtime writes to projected entries fail.
- Entries materialize at `GREATEST(note.version,1)` and copy only history
  versions `< note.version`, avoiding version/history collisions.
- Quota failures roll back the note write and projection together. Shared
  editors are checked against the entry owner's quota, not their own.
- Trashed notes remain projected but hidden; direct SQL edits while trashed
  still update content/version/history/quota. Permanent delete releases bytes.
- `list_notes`, `list_versions`, `list_drafts`, and `list_proposals` fetch rows
  individually instead of using unbounded `jsonb_agg`. Single-note idempotency
  JSONB remains bounded by 16 MiB.
- Desktop: recursive exact-byte entry pull/scan, conflict copies, metadata path
  reconstruction (`vault_entries_from_metadata`), stale-cache replacement
  (`replace_vault_entries`), entry API methods, and account-free
  `ServerKind::CouchDb`.

## Remaining work

### Task 4 — web UI integration only

Do not edit `web/src/features/notes/Editor.tsx`, `HomeView.tsx`,
`WritingTools.tsx`, `liveBlocks.ts`, or other Gemini-owned UI source without
an explicit file-level handoff. `web/tests/files.spec.ts` was updated only to
account for note-body quota; no UI source changed. Recheck `/home1/SynaLogue-ui`
and migration-number collisions before integration.

### Task 5 — revision store and scoped credentials

Spec draft: `docs/eg/2026-12-22-livesync-design.md`, section `Phase 3 revision
store and credential contract`. Implementation has not started and requires
independent review first.

Planned files: `migrations/0024_couch_revisions.sql`,
`migrations/0025_sync_credentials.sql`,
`src/modules/couchdb/{mod,auth,store,revision}.rs`, identity scoped-credential
route, and synthetic DB/protocol tests.

Required coverage: revision parsing, branching/deterministic winners, deleted
leaves, ancestor stubs, `new_edits=false`, per-vault commit-order `_changes`,
local checkpoints, cross-vault/user denial, one-time token display, hash-only
storage, revocation/suspension/deletion denial, and no credential leakage.

### Task 6 — CouchDB HTTP adapter

Implement root/session/db, `_all_docs`, `_revs_diff`, `_bulk_docs`, `_bulk_get`,
`open_revs`, `_changes`, `_local`, and the observed LiveSync setup/maintenance
footprint on a separate loopback listener with strict origins and standard
Couch error objects. Prove PouchDB replication both ways against a temporary
CouchDB oracle.

### Task 7 — LiveSync codec/client and edit coordination

Implement pinned Commonlib-compatible chunks, binary/base64, compression,
legacy/Eden reads, feature negotiation, durable outbox/checkpoints/retry, and
account-free standalone CouchDB profiles. Coordinate manual/autosave
publication and deferred application without treating Couch revision winner as
the user's merge winner.

### Task 8 — lifecycle, links, migration

Implement folder move identity, cycle/collision checks, link/embed resolution,
recursive trash/restore with 30-day recovery, read-only inventory, resumable
verified import from the correct CouchDB, explicit unsupported/encrypted
reporting, and a cutover/rollback runbook. Do not use the old lossy
`/tmp/opencode/synalogue-import` staging.

### Task 9 — acceptance and release gates

Run pinned LiveSync 1.0.42, 1.0.56, and 1.0.57 individual/mixed matrices:
initial sync, saves, binary files, conflicts, offline restart, checkpoint
replay, deletion/restore, rename, missing chunks, and limits. Validate actual
Windows/macOS/iOS behavior before claiming device QA. Obtain final independent
QA, then request commit/PR/release/deployment approvals separately.

## Verification matrix

Passed on 168 in `SynaLogue-livesync` after the current fixes:

- `bash -n tests/*.sh`, `sh -n deploy/pg_dump deploy/pg_restore`,
  `bash -n scripts/package-release.sh`, `cargo fmt --all --check`,
  `cargo clippy --workspace --locked` (9 pre-existing warnings, exit 0),
  `cargo test --workspace --locked` (14 server + 7 core).
- `tests/note-limits.sh`, `tests/vault-files.sh`, `tests/note-projection.sh`,
  `tests/postgres.sh`, `tests/deploy.sh`, `tests/hardening.sh`,
  `tests/retention.sh`, `tests/web.sh` (54), `tests/backup.py` (10),
  `tests/perf.sh`.
- `cargo test --manifest-path desktop/Cargo.toml --workspace --locked` (6).

## Resume procedure

1. Verify host, branch, base, `git status`, and the Gemini worktree before any
   edit. Do not reset, clean, or overwrite uncommitted work.
2. Read this status, the design, the implementation plan, and the review record.
3. Read the final DeepSeek QA APPROVE in the review record. It covers the
   current Tasks 1–4 diff only; re-run QA after any further change. It does not
   cover Tasks 5–9, protocol behavior, or device compatibility.
4. For Task 5, review the phase-3 contract first, then write failing tests
   before implementation. Keep `src/modules/documents` semantics separate
   from `src/modules/couchdb` protocol code.
5. Preserve the existing CI matrix and the Gemini UI gate. Do not claim
   LiveSync protocol or device compatibility until Task 9 evidence exists.

## Operational boundaries

- Development only on 168. Production 101 `/home1/synalogue` is untouched.
- No commit, push, PR, release, production DB change, or real-vault write.
- Do not use `/tmp/opencode/synalogue-import` as a migration source.
- Do not read/print production secrets or place them in fixtures/docs.
- New tests use random ports, ephemeral Docker DBs, and
  `mktemp "${TMPDIR:-/tmp}/..."`; clean only owned PIDs/containers.
- `tests/web.sh` uses fixed ports 39743/39744; verify they are free first.

---

## 2026-12-22 15:06 KST — Tasks 5–9 Completion Summary (Uncommitted on `feature/livesync-compat`)

| Task | Status | Verification |
| --- | --- | --- |
| Task 5 revision store & scoped credentials | Complete | `tests/couch-store.sh` PASS |
| Task 6 CouchDB protocol HTTP adapter | Complete | `tests/couchdb-http.sh` PASS |
| Task 7 LiveSync codec, desktop client & projection queue | Complete | `cargo test --workspace --locked` (32), desktop (7), `tests/livesync-coordination.sh` PASS |
| Task 8 entry lifecycle, wiki-link resolver, preflight/importer & runbook | Complete | `tests/entry-lifecycle.sh`, `tests/livesync-preflight.sh` PASS |
| Task 9 pinned 1.0.42/1.0.56/1.0.57 synthetic matrix & full CI gates | Complete (synthetic) | `tests/livesync-matrix.sh` + all 13 DB/HTTP suites + fmt/clippy PASS |

**Boundaries preserved**: Uncommitted on `192.168.1.168:/home1/SynaLogue-livesync`; zero commits, pushes, PRs, releases, production DB changes, or real-vault writes. Awaiting explicit user approval for rebase (renumbering migrations `0021`–`0027` -> `0023`–`0029`), commit/PR, and real-device QA.
