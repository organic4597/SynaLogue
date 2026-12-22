# LiveSync next-worker brief

Date: 2026-12-22
Worktree: `192.168.1.168:/home1/SynaLogue-livesync`
Branch: `feature/livesync-compat`
Base: `origin/develop` at `11b8f087a16b90588067074903abf8b93a3c698cacee8b50dadbf100c99216b2`
Status: Tasks 1–3 complete; Task 4 server/desktop is implemented and tested,
with final DeepSeek QA APPROVE recorded. Only Gemini-owned web UI integration
remains before Task 5. No commit, push, PR, release, production deployment,
production DB change, or real-vault write.
Plan review: agy returned APPROVE after two amendment rounds. Read
`2026-12-22-livesync-agy-review.md` before coding. This approves the plan only;
runtime, security and device gates remain. The Task 2 recovery notes below
are retained as history; do not reapply them.

## Read in this order

1. `docs/superpowers/plans/2026-12-22-livesync-status.md` — current checkpoint,
   document map, completed/remaining work and verification matrix.
2. `/SERVER-ROLES.md` and applicable `AGENTS.md` on the host being used.
3. `docs/eg/2026-12-22-livesync-design.md` — authoritative user intent,
   technical direction, exact phase-1 API/schema/security specification and
   gates. Do not replace it with assumptions from this handoff.
4. `docs/superpowers/plans/2026-12-22-livesync-implementation.md` — ordered
   Tasks 1–9, interfaces and tests. Checkboxes are evidence, not aspirations.
5. `docs/superpowers/plans/2026-12-22-livesync-agy-review.md` — review findings,
   dispositions and re-review status.
6. This file — current delivery state and immediate recovery steps.
7. `docs/superpowers/plans/2026-12-22-livesync-handoff.md` — historical
   research, upstream pins, production inventory cautions and safety rules.

## Immutable implementation intent and conditions

- Keep `obsidian.pyochang.online` and `synalogue.pyochang.online` as two API
  views over one PostgreSQL authority. Do not introduce permanent CouchDB
  mirroring on the self-hosted server.
- The app is a LiveSync client. A vault selects exactly one upstream: ordinary
  CouchDB or SynaLogue. Ordinary CouchDB supports personal documents and
  attachments; collaboration requires SynaLogue. Managed service and billing
  are later work.
- Existing vault content is authoritative. Preserve exact relative paths,
  filename case, UTF-8 bytes, BOM, CRLF/mixed line endings, YAML/frontmatter,
  empty files, binary bytes and real folders. Never use the old lossy
  `/tmp/opencode/synalogue-import` staging as a migration source.
- Markdown is limited to 16,777,216 bytes; every other file to 104,857,600
  bytes. Reject or explicitly report overflow/unsupported input; never
  truncate it or silently omit it.
- Manual saves and every successful autosave publish immediately, including
  while another file has an editing lease. Durable receipt continues for other
  files. Only application of an incoming change to the currently edited file
  waits. Merely opening the app must never lock a file or global sync.
- Conflicts require a real common ancestor and retain both sides for user
  resolution. CouchDB revision-winner ordering is not the user's winner.
  Delete/edit conflicts retain both. Deletion recovery lasts at least 30 days;
  protocol tombstones must not resurrect expired content.
- Personal vaults only. Sync credentials are scoped, revocable and independent
  of web/admin credentials. Preserve authorization, RLS, quota, approval,
  idempotency, lease and agent restrictions.
- Encryption/path obfuscation and plugin/config synchronization are out of
  scope. Detect and explicitly reject a required encrypted mode; never weaken,
  disable or silently convert it.
- Target actual plugin versions Windows 1.0.42, iOS 1.0.56 and Mac 1.0.57.
  Windows Obsidian application 1.15.1 is not a plugin version. Do not force a
  plugin upgrade. Source inspection alone is not mixed-version compatibility
  proof; Task 9 requires runtime tests and device-only checks on real devices.
- OpenCode implements this branch. A separate DeepSeek medium reviewer performs
  QA/QC: `opengateway/deepseek/deepseek-v4.1-flash-eco#medium`.

## What exists now

### Task 1: portable rules — implemented, tests reported passing

Created `crates/synalogue-vault-core/` with:

- `MAX_MARKDOWN_BYTES = 16 * 1024 * 1024`.
- `MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024`.
- `MAX_NAME_BYTES = 255`, path maximum 4,096 bytes and maximum depth 64.
- Exact, non-normalizing `VaultPath`; rejects traversal, absolute/drive/backslash
  paths, control characters, empty segments and `.obsidian`/`.trash` segments.
- `validate_content(name, bytes)` for byte limits without decoding content.
- Seven integration tests across `tests/paths.rs` and `tests/content.rs`.

Evidence recorded from this session: `cargo test --workspace --locked` passed
14 server tests plus 7 vault-core tests. Re-run before claiming current green.

### Task 2: note/request/DB limits — complete

Delivered:

- `src/modules/documents/notes.rs`: `MAX_BODY_BYTES` uses
  `synalogue_vault_core::MAX_MARKDOWN_BYTES`.
- `src/modules/documents/mod.rs`: a body-only sub-router applies
  `DefaultBodyLimit::max(100_728_832)` after route registration to POST
  `/notes`, PUT `/notes/{id}`, POST `/notes/{id}/proposals`, and PUT `/drafts`.
  Small control routes remain at 2 MiB; `RequestBodyLimitLayer` was removed.
- `migrations/0021_note_body_limits.sql`: replaces note/proposal/draft checks
  and adds a note-version check at 16 MiB, with runner-owned transactions.
- `Cargo.toml`, `Cargo.lock`, `.github/workflows/ci.yml`: workspace/core and
  fmt/clippy/test wiring.
- `tests/note-limits.sh`, `tests/note-limits.py`: HTTP/SQL regression harness.

Evidence: `bash tests/note-limits.sh` passed for plain and escaped 16 MiB
notes/drafts/proposals, note update/version/history, 400/413 boundaries, direct
SQL constraints, legacy 0020-to-0021 data, and rollback. It passed with
`web/dist` absent. Workspace fmt/clippy/tests and existing
postgres/deploy/hardening/retention suites passed. `body-limit-probe.sh` was
removed. Task 3 is also complete: migration 0022, entries API, raw-byte/folder
contract, history/quota/RLS, concurrency, direct SQL, web and desktop-core
gates passed.

### Task 4: note projection and existing clients — server/desktop complete

Delivered migration 0023, read-only note projection, audited quota/history,
aggregate-free list endpoints, recursive desktop entry sync/cache/API, and a
CouchDB profile kind. QA-found version/quota/GUC/trash/shared-editor/root-race
defects are fixed and covered, including proposal approval, legacy version-3
editing, shared-editor owner charging, root collision, GUC-bypass denial,
trashed direct edits, missing-quota rollback/retry, metadata path reconstruction
and stale-cache replacement. Final DeepSeek QA re-review returned APPROVE for
this server/desktop diff. Only Gemini-owned web UI integration remains before
Task 5.

Current verification evidence on 168:

- `bash -n tests/*.sh`, `cargo fmt --all --check`,
  `cargo clippy --workspace --locked` (9 pre-existing warnings, exit 0),
  `cargo test --workspace --locked` (14 server + 7 core).
- `tests/note-limits.sh`, `tests/vault-files.sh`, `tests/note-projection.sh`,
  `tests/postgres.sh`, `tests/deploy.sh`, `tests/hardening.sh`,
  `tests/retention.sh`, `tests/web.sh` (54), `tests/backup.py` (10),
  `tests/perf.sh`.
- `cargo test --manifest-path desktop/Cargo.toml --workspace --locked` (6).

## Historical Task 2 diagnosis (resolved)

### 1. Fix the Axum layer placement and scope, then rerun the red test

In `notes_routes()`, both `.layer(...)` calls are currently BEFORE all
`.route(...)` registrations. Axum applies a router layer to routes already in
that router; this ordering leaves the new limit off the routes. This explains
an early default-body-limit rejection while the Python client is still writing
a large request.

Build a sub-router containing only POST `/notes`, PUT `/notes/{id}`,
POST `/notes/{id}/proposals`, and PUT `/drafts`; register its routes first and
then apply `DefaultBodyLimit::max(100_728_832)`. Keep leases, trash, shares,
review decisions, and all future entry routes outside this envelope so small
control routes retain the normal 2 MiB extractor limit. Verify
`DefaultBodyLimit` is sufficient; do not add `RequestBodyLimitLayer` unless a
test proves it necessary. Do not raise the global/application limit or the
unrelated attachment/team-file limits.

Remove top-level `BEGIN;`/`COMMIT;` from migration 0021 so the runner owns the
transaction. The envelope value is intentional:
`16 MiB * 6 + 64 KiB = 100,728,832`, allowing JSON control-character escaping
while logical validation remains 16 MiB.

### 2. Repair the regression test before trusting its output

Current `tests/note-limits.py` has two false-confidence problems:

- The 16 MiB body is `'x' * (16 * 1024 * 1024)`, so it does not exercise the
  sixfold JSON escaping claimed by its comment. Add a separate body of exactly
  16 MiB logical control characters (for example `\u0001`) and verify success.
- `/drafts` is called without a method, so urllib sends POST, while the router
  exposes GET and PUT. Use `method="PUT"` (or the existing client equivalent).

The printed success message claims note/draft/proposal/version/DB coverage,
but the current script does not test all of those. Add assertions for:

- Note creation over 512 KiB and exactly 16 MiB, both plain and sixfold-escaped
  `\u0001`; 16 MiB + 1 returns HTTP 400.
- Note update at 16 MiB, version/history behavior, and no write after rejection.
- Draft upsert via PUT at 16 MiB and rejection at 16 MiB + 1.
- Valid and oversized approval proposals on an `approval_required:true` note.
- Envelope overflow 413 and a small control route still rejecting >2 MiB.
- Direct SQL CHECK boundaries on all four tables; 0001–0020 legacy rows survive
  applying 0021; failed oversized writes leave version/history/quota unchanged.
- Capture the actual HTTP status/response and server log on failure rather than
  reporting only a broken pipe.

Use `GET /api/v1/me` returning 401 as the readiness probe, never `/`, so the
suite works without a prebuilt `web/dist`. Remove `tests/body-limit-probe.sh`
after the real suite is green.

Run at least:

```sh
cd /home1/SynaLogue-livesync
bash -n tests/*.sh
bash tests/note-limits.sh
cargo test --workspace --locked
cargo fmt --all --check
cargo clippy --workspace --locked
```

Then run the existing relevant suites (`tests/postgres.sh`, `tests/deploy.sh`,
`tests/hardening.sh`, `tests/retention.sh`) and record exact results. Verify
note-limits passes with `web/dist` absent. Do not kill unrelated server
processes; clean only PIDs/containers created by the test. A previous checkpoint
found no `target/debug/synalogue` process, but recheck before testing.

### 3. Review and record before proceeding

After green, update Task 2 and its evidence in the implementation plan and the
Current delivery section of the handoff. Give the actual diff plus commands and
results to the independent DeepSeek medium QA/QC reviewer. If that reviewer is
unavailable, mark review pending; do not self-approve or describe the work as
fully verified.

Only then start Task 3. Before coding Task 3, read design sections `Phase 1
precise file API contract`, `Concrete schema/security details`, `Portable core
public seam`, and `Existing note limit correction`. The required seam is
`migrations/0022_vault_entries.sql`, `src/modules/documents/entries/` and the
`/api/v1/vault/entries` plus `/{id}/content` API, with owner/vault isolation,
forced RLS, exact raw bytes, real folders, ETags, history and quota accounting.
The amended spec also requires trigger-maintained updated_at, INSERT version/
quota enforcement, missing-quota fail-closed behavior, NULL-user no-op locking
for direct-SQL hardening, overflow-safe accounting, clamped delete release,
and global `Cache-Control: no-store`. Write its failing isolated PostgreSQL/
HTTP tests before implementation.

## Coordination with Gemini — avoid overlapping edits

The user reports Gemini `agy` is also developing and testing. At this
checkpoint:

- Do not edit `web/src/features/notes/Editor.tsx`, `HomeView.tsx`,
  `WritingTools.tsx`, `liveBlocks.ts`, or other UI files owned by that work
  without an explicit file-level handoff through the user.
- The old `/home1/SynaLogue-ux` path was absent. `/home1/SynaLogue-ui` exists
  on 168 and was observed clean on `develop` at commit `63c4820`.
- No `agy`/`gemini` process was observed on 168. Several `agy` processes were
  observed on 101, but their working directories did not establish a current
  SynaLogue UI checkout. This is only a point-in-time observation, not proof
  that Gemini stopped. Recheck; never kill another agent's process.
- Server/domain/migration work stays in `SynaLogue-livesync`; UI work stays
  with Gemini. Put API contracts and fixtures in documentation/tests rather
  than reaching into the UI tree. If a shared file is unavoidable, stop and
  obtain the user's file-level assignment first.
- Recheck both `/home1/SynaLogue-ui` and `/home1/SynaLogue-livesync` status
  before edits and before final reporting. Preserve all unrelated changes.

Suggested non-destructive preflight:

```sh
ssh root@192.168.1.168
cd /home1/SynaLogue-livesync
git branch --show-current
git status --short
ps -eo pid,args | grep -E 'target/debug/synalogue|agy|gemini' | grep -v grep || true
git -C /home1/SynaLogue-ui status --short
git -C /home1/SynaLogue-ui branch --show-current
```

## Worktree hygiene and remaining scope

Current uncommitted work includes Tasks 1–4 server/desktop source, migrations
0021–0023, tests, CI wiring, desktop client changes, and these planning
documents. Treat all of it as user work: no reset, clean, broad checkout or
wholesale overwrite. `tests/body-limit-probe.sh` was removed. The old
`/tmp/opencode/synalogue-import` directory remains off-limits as a source.

Remaining scope:

- Task 4: Gemini-owned web UI integration only; server/desktop and proposal
  approval are covered. Do not edit UI source without a file-level handoff.
- Task 5: revision store/local checkpoints/scoped credentials. A design
  contract is drafted; implementation and independent review are pending.
- Task 6: CouchDB HTTP compatibility adapter.
- Task 7: actual LiveSync codec/client and edit coordination.
- Task 8: lifecycle, links and operational migration tooling.
- Task 9: real-version mixed interop, device QA and final release gates.

Do not call the overall LiveSync project complete because Tasks 1–4 pass.
