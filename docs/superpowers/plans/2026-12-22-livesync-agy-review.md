# agy plan review record

Current checkpoint: `docs/superpowers/plans/2026-12-22-livesync-status.md`.

Date: 2026-12-22
Reviewer: `agy --mode plan --no-server` on 101, using a read-only bundle copied
from `192.168.1.168:/home1/SynaLogue-livesync` because agy on 168 was not
authenticated. No source files were edited by the reviewer.

## Initial verdict

**CHANGES_REQUIRED.** The Task 2 root-cause diagnosis was confirmed, but the
following amendments were required before implementation resumes.

## Findings and dispositions

1. **High — migration transaction ownership.** `0021` had top-level
   `BEGIN`/`COMMIT`, unlike migrations 0001–0020 and the `psql -1` runner.
   **Disposition:** remove them; the runner owns atomicity. Add a real
   0020-to-0021 upgrade test with pre-existing rows.
2. **High — body-limit blast radius.** Applying a 100,728,832-byte limit to all
   of `notes_routes()` would permit huge control requests and could block
   Task 3's 100 MiB raw uploads. **Disposition:** apply the limit after route
   registration to a sub-router containing only POST `/notes`,
   PUT `/notes/{id}`, POST `/notes/{id}/proposals`, and PUT `/drafts`.
   Keep small control routes at 2 MiB and entry routes outside the envelope.
3. **High — entry trigger/quota contract.** The spec did not explicitly require
   trigger-maintained `updated_at`, INSERT version/quota enforcement, missing
   quota fail-closed behavior, overflow-safe accounting, or clamped release.
   **Disposition:** added these requirements to the design and Task 3 tests.
4. **High — Gemini overlap.** Tasks 4 and 8 named UI files owned by the
   separate Gemini workstream, and migration/branch collisions were not gated.
   **Disposition:** server/desktop work may proceed; shared UI edits require
   an explicit file-level handoff. Recheck `/home1/SynaLogue-ui`, ancestry and
   concurrent migration numbers before integration.
5. **Medium — Task 3 contract under-specification.** Pagination, 201/Location/
   ETag, strict If-Match, Content-Encoding, download headers, ancestry, C1
   regexes, X-SynaLogue 403, and file omissions were incomplete.
   **Disposition:** expanded the design and Task 3 file/test checklist;
   `attachments.rs`, `platform/error.rs`, and `routes.rs` are now explicit.
6. **Medium — CI workspace coverage.** CI ran workspace tests but not workspace
   clippy or all-target formatting. **Disposition:** use
   `cargo fmt --all --check`, `cargo clippy --workspace --locked`, and
   `cargo test --workspace --locked`.
7. **Medium — later-plan gaps.** Standalone CouchDB without a SynaLogue
   account, note-to-entry quota reconciliation, and full-body `jsonb_agg`
   ceilings needed explicit ownership. **Disposition:** added standalone
   account-free client coverage to Task 7, the matching `profiles.rs`/
   client-core constraint to Task 4, and quota/jsonb planning (including
   `list_drafts` and `list_proposals`) to Task 4; Task 2 tests stay below the
   aggregate ceiling.
8. **Low — tracking hygiene.** Task 1 summary/sub-checkboxes disagreed and
   `content_limit` was omitted from the interface list. **Disposition:** Task 1
   now shows implementation/tests complete with only the final fmt/clippy gate
   pending; `content_limit` is already named in the design's public seam.

## Bundle limitations and required preflight

The review bundle did not include `src/routes.rs`, `src/main.rs`, all of
`src/platform/*`, full CI, existing shell suites, `web/**`, `desktop/**`, or
`/home1/SynaLogue-ui`. The reviewer therefore required read-only checks on 168
before editing: outer body limits, guard/error mapping, migration-runner
behavior, old 512 KiB assertions, full CI, and Gemini branch/migration state.

## Re-review

First re-review verdict: **CHANGES_REQUIRED**. The eight original findings were
substantively addressed, but source/CI inspection added three blocking/medium
findings and four low documentation leftovers:

1. `note-limits.sh` readiness used `/`, which depends on `web/dist`; Task 2 and
   Task 3 now require `GET /api/v1/me` returning 401 instead.
2. `lock_vault_entry_quota()` needed the same security rules as the other
   guards, a NULL-user no-op for direct-SQL hardening, and explicit
   missing-quota behavior for INSERT/UPDATE versus deletion. The design and
   Task 3 tests now specify these cases.
3. The global API guard overwrites `Cache-Control` with `no-store`; the design
   now keeps that stronger value instead of requiring `private, no-store`.
4. Low leftovers: synchronize the next-worker brief, remove
   `body-limit-probe.sh`, name `content_limit` in Task 1, and record the
   standalone profile and all four full-body jsonb list paths in Task 4.

Second re-review verdict: **APPROVE**. Task 2 implementation may resume. The
reviewer confirmed all eight original findings and all re-review dispositions
are consistently reflected in the spec, plan, next-worker brief and handoff.
This is static plan/document approval only; it is not proof of runtime behavior,
security enforcement, or client/device compatibility. Those gates remain in
Tasks 2–9.

## Independent DeepSeek QA/QC (Tasks 1–3)

Verdict: **CHANGES_REQUIRED** with no Critical findings and three Important
findings, all fixed before Task 4 continued:

1. CI temp paths were hard-coded to `/tmp/opencode`; all new shell suites now
   use `mktemp "${TMPDIR:-/tmp}/..."`.
2. Ancestor depth/path trigger errors (`22023`) mapped to HTTP 500; they now map
   to 400, with HTTP depth-65/path-overflow tests.
3. Quota tests did not prove retained-history charging, actual delete release,
   clamp behavior, missing-quota UPDATE, or overflow-safe arithmetic. The
   vault-files suite now asserts current+history totals, exact release,
   `GREATEST(0, ...)` clamping, missing-quota INSERT/UPDATE, and bigint-adjacent
   rejection.

Minor fixes: malformed JSON `parent_id` now returns 400 instead of Axum's
default 422; direct SQL tests cover C1/control names and exact 16 MiB/100 MiB
boundaries. The final QA re-review of the fixes and Task 4 projection is
recorded below.

A Task 5 revision/credential contract has been drafted in the design under
`Phase 3 revision store and credential contract`. It is not implemented and
requires independent review before Task 5 coding starts.

## DeepSeek QA follow-up (Task 4 projection)

Verdict: **CHANGES_REQUIRED** with one Critical and five Important findings.
All were addressed before the final verification run:

1. **Critical — migrated/deferred version collision.** Projected entries now
   materialize at `GREATEST(note.version,1)` and copy only history versions
   `< note.version`; the guard permits version >1 only with the owner-only
   projection marker. A legacy version-3 note is edited to version 4 with
   history versions 1–3 and no primary-key collision.
2. **Important — quota failures were swallowed.** The projection no longer
   catches `P0001`; note and projection writes roll back together. Tests assert
   HTTP 409, no note/mapping row, unchanged quota/history, and retry after the
   quota row is restored.
3. **Important — user-settable projection GUC bypass.** Authorization now uses
   an owner-only `app.projection_write_guard` row keyed by `txid_current()`.
   `synalogue_app` cannot insert it, and a test that sets
   `app.note_projection='on'` still fails to update a projected entry.
4. **Important — trashed direct SQL edits.** Trashed notes now use the normal
   projection update path, so content/version/history/quota advance and restore
   returns the latest bytes.
5. **Important — shared-editor quota context.** The actor-level entry statement
   lock was removed; the row guard locks/charges the entry owner's quota. A
   shared editor with no quota row can edit, and the owner is charged.
6. **Important — root creation race.** `project_note` locks the vault row before
   root lookup/creation; a pre-existing root-name collision deterministically
   uses the `-1` suffix.

Minor follow-ups also added: proposal approval projection, direct-SQL trash
edits, root collision, quota update/restore assertions, desktop metadata-to-path
helper (`vault_entries_from_metadata`), stale cache replacement
(`replace_vault_entries`), and a note that single-note idempotency JSONB is
bounded by 16 MiB while list aggregates were the unbounded case.

Final QA re-review of the complete fix set: **APPROVE**.

The reviewer confirmed all seven prior findings are resolved in the current
bundle: version/history alignment, quota rollback, owner-only transaction-marker
authorization, trashed-note direct edits, shared-editor owner charging, root
serialization/collision handling, and the added proposal/legacy/quota/GUC/
collision/desktop tests plus idempotency JSONB boundedness. The reviewer did
not run Docker/cargo suites (static read-only review) and explicitly excluded
Tasks 5–9, CouchDB/LiveSync protocol behavior, and device compatibility.

Task 5 may start after the phase-3 contract is reviewed. Do not treat this
approval as protocol or device verification.

## Verification matrix at this checkpoint

Passed on 168 in `SynaLogue-livesync` after the fixes:

- `bash -n tests/*.sh`, `sh -n deploy/pg_dump deploy/pg_restore`,
  `bash -n scripts/package-release.sh`, `cargo fmt --all --check`,
  `cargo clippy --workspace --locked` (9 pre-existing warnings, exit 0),
  `cargo test --workspace --locked` (14 server + 7 core).
- `tests/note-limits.sh`, `tests/vault-files.sh`, `tests/note-projection.sh`,
  `tests/postgres.sh`, `tests/deploy.sh`, `tests/hardening.sh`,
  `tests/retention.sh`, `tests/web.sh` (54), `tests/backup.py` (10), and
  `tests/perf.sh`.
- `cargo test --manifest-path desktop/Cargo.toml --workspace --locked` (6).

No commit, push, PR, release, production deployment, production DB change, or
real-vault write has been performed.
