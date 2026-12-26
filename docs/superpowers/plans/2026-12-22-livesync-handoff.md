# LiveSync implementation handoff

Date: 2026-12-22
Status: in progress; Tasks 1–3 complete; Task 4 server/desktop implementation
and tests are complete, with final DeepSeek QA APPROVE recorded. Only
Gemini-owned web UI integration remains before Task 5. Read
`2026-12-22-livesync-next-worker.md` and the agy/QA review records before
touching the worktree.

## Read these first

1. `docs/superpowers/plans/2026-12-22-livesync-status.md`: current checkpoint,
   document map, completed/remaining work, verification matrix, resume steps.
2. `/SERVER-ROLES.md` and applicable `AGENTS.md` on each host.
3. `docs/eg/2026-12-22-livesync-design.md`: approved user intent, technical
   direction, conditions, exact phase-1 specification and future gates.
4. `docs/superpowers/plans/2026-12-22-livesync-implementation.md`: ordered tasks,
   interfaces and test commands. Unchecked items are not completed.
5. `docs/superpowers/plans/2026-12-22-livesync-next-worker.md`: current Task 4
   status, completed evidence, remaining UI/QA gates and Gemini coordination
   boundary.
6. `docs/superpowers/plans/2026-12-22-livesync-agy-review.md`: agy approval and
   DeepSeek QA findings/dispositions.
7. `CONTRIBUTING.md`: branch/CI/release rules.

## Location and authority

- Production: 101, `/home1/synalogue`; do not change it in development.
- Development worktree: `192.168.1.168:/home1/SynaLogue-livesync`.
- Branch `feature/livesync-compat`, base origin/develop
  `11b8f087a16b90588067074903abf8b93a3c698cacee8b50dadbf100c99216b2`.
- The user's latest explicit assignment overrides the standing role split:
  OpenCode implements; separate DeepSeek medium agent handles QA/QC; Gemini is
  occupied. Do not silently revert to asking for Gemini implementation.
- Available DeepSeek medium model:
  `opengateway/deepseek/deepseek-v4.1-flash-eco#medium`.
  The `opencode/deepseek-v4.1-flash-free` connection exposes low/high/max, not
  medium; do not invent a medium variant for that provider.
- No commit, push, PR, release or production deployment has been performed.
  Preserve all uncommitted work. Never reset, clean, overwrite another worktree,
  or assume untracked files are disposable.

## User decisions that must not be re-interviewed

- One PostgreSQL server authority, two domain/API views. Keep
  `synalogue.pyochang.online` and `obsidian.pyochang.online`.
- Apps are LiveSync clients for arbitrary existing CouchDB OR SynaLogue. Each
  vault selects one remote. Standalone CouchDB needs no SynaLogue account.
- Personal document functions work against ordinary CouchDB; collaboration
  requires SynaLogue. Self-hosted server is separate from the app. Future
  managed storage is a roadmap item; do not build billing now.
- Preserve exact file bytes, paths, YAML and binary attachments; real folders.
  Do not strip frontmatter or import the unrelated blog Markdown vault.
- Markdown limit 16 MiB; other files 100 MiB. Report, never truncate/omit.
- Manual AND successful automatic saves propagate immediately, including
  during an edit lease. Only applying incoming changes to the active file
  waits; mere app-open state never locks editing or global sync.
- Durable-before-ack receive, real-ancestor merge, both sides retained on
  conflicts/delete-vs-edit. Existing 120-second leases release/expire normally.
- Deletion propagation with at least 30-day recovery; protocol tombstones have
  their own safe lifetime. Rename rewrites only unambiguous links.
- Personal vault only; scoped revocable sync credentials, not admin/web creds.
- Encryption/path obfuscation and plugin/config sync excluded. Explicitly
  reject encrypted modes; do not weaken/disable them or convert silently.
- Existing web and Windows client in scope; portable core for later macOS/iOS.
  No new macOS/iOS UI applications in this first patch series.
- Actual LiveSync plugin versions: Windows 1.0.42; iOS 1.0.56; Mac 1.0.57.
  Windows Obsidian application version 1.15.1 is NOT the plugin version.
- User requested a detailed handoff if remaining work exceeds the session:
  retain intentions, conditions, exact spec, evidence and next actions.

## Confirmed architecture gaps (baseline before Task 1/2)

Baseline `src/modules/documents/notes.rs` validated text bodies at 524,288
bytes; SQL notes/proposals/drafts had the same cap; note_versions lacked a body
CHECK. The Axum default JSON envelope also blocked larger valid bodies. Task 2
fixed these in the working tree and its HTTP/DB tests are green.

`app.note_catalog.parent_note_id` is nested notes, not filesystem folders.
Current note text has no original relative path. Attachment names are sanitized
and attached to notes. The editor normalizes line endings; exact raw bytes
must become separately authoritative before lossless migration is claimed.

Desktop `vault_sync.rs` exports sanitized title/UUID-based `.md` names and scans
only one directory; it is not LiveSync protocol/client interoperability.
No CouchDB-compatible server is implemented in the baseline.

## Source research to retain

Upstream: https://github.com/vrtmrz/obsidian-livesync
Commonlib: https://github.com/vrtmrz/livesync-commonlib
Both are MIT; retain notices for reused code. SynaLogue is GPL-3.0-only.

| Plugin | Locked Commonlib |
| --- | --- |
| 1.0.42 | 0.2.2 |
| 1.0.56 | 0.10.1 |
| 1.0.57 | 0.11.0 |

Useful pinned sources (replace tag only deliberately, never floating main):

- Plugin `/<tag>/manifest.json`, `package-lock.json`, `docs/datastructure.md`.
- `https://github.com/vrtmrz/obsidian-livesync/blob/1.0.57/docs/specs_conflict_resolution.md`
- `https://github.com/vrtmrz/obsidian-livesync/blob/1.0.57/docs/specs_garbage_collection.md`
- `https://github.com/vrtmrz/obsidian-livesync/blob/1.0.42/docs/specs_data_compression.md`
- `https://github.com/vrtmrz/obsidian-livesync/blob/1.0.42/docs/design_docs/unicode_path_identity.md`
- `https://github.com/vrtmrz/livesync-commonlib/blob/0.2.2/src/pouchdb/remoteFeatureCompatibility.ts`
- `https://github.com/vrtmrz/livesync-commonlib/blob/0.2.2/src/replication/couchdb/LiveSyncReplicator.ts`
- `https://docs.couchdb.org/en/stable/replication/protocol.html`

Source comparison found matching generation-13 feature admission and chunk
range `{min:0,max:2400,current:2}` across these versions. This supports a test
matrix, NOT proof of actual mixed compatibility. Settings/device locks/NFC
identity still matter. Compression is independent of encryption and must be
read even if a client's compression setting is off. 1.0.57 skips original
inline-format files in normal sync; do not auto-convert the user's database.
Revision trees/local checkpoints/new_edits=false/missing chunks/branch retention
are essential. JSON CRUD is not a CouchDB replacement.

## Production/source inventory cautions

Earlier read-only inventory identified actual CouchDB `hermes_wiki`, not the
70-file `/home1/host/blog-data/vault` export. Historical inventory: 117,984
Couch records (mostly chunks), 1,562 active Markdown parents, 2,532 active
general parents, ~37 MB Markdown + ~361 MB other recorded file sizes.
These are a historical nontransactional inventory, NOT a migration manifest.

Old IDs can have `deleted:true` in a non-Couch-tombstone field; do not resurrect
them. Metadata children reference ordered `h:` chunks; parent ID counts are not
file counts. Folder/file timestamps and chunks can change during inventory.

101 `/tmp/opencode/synalogue-import` from the earlier exploration is NOT a
lossless migration artifact: its staged records stripped YAML, truncated titles,
and used an ad-hoc parser. Do not import it, copy its credentials, commit it or
reuse it as the source of truth. Re-extract only under an approved read-only
preflight/cutover plan, preserving exact bytes/revisions and reporting limits.

No production secrets should be printed from env, Docker Config.Env, configs,
auth material, or LiveSync setup URIs. Never place them in fixtures/handoff.

## Current delivery

This section was updated at the 2026-12-22 handoff checkpoint.

- Design, ordered implementation plan, next-worker brief and agy review record
  are present. agy returned APPROVE after two amendment rounds. This is static
  plan approval, not runtime/security/device verification.
- DeepSeek cold comprehension, critic and readiness reviews are recorded as
  approved. The later DeepSeek medium QA review found three Important issues
  in Tasks 1–3; fixes are implemented and follow-up QA is pending.
- Task 1 portable path/content rules are complete: 7 tests and workspace
  fmt/clippy/test gates passed (14 server + 7 core tests; 9 pre-existing
  clippy warnings, exit 0).
- Task 2 note/request/DB limits are complete. The body-only JSON sub-router,
  runner-owned 0021 transaction, plain/escaped 16 MiB HTTP coverage, direct SQL
  boundaries, and 0020-to-0021 legacy-data upgrade test all passed. Existing
  postgres/deploy/hardening/retention suites also passed. The temporary
  `tests/body-limit-probe.sh` was removed.
- Task 3 real folders/raw file API is complete. Migration 0022, entries
  modules, strict ETag/raw content, history/quota triggers, forced RLS and
  account-deletion cleanup passed `tests/vault-files.sh`, including concurrent
  writers, direct SQL grants/ancestry, cross-user/suspended auth, 16/100 MiB
  limits, workspace gates, `tests/web.sh` (54) and desktop-core tests (3).
- Task 4 server/desktop work is complete: migration 0023 projects notes into
  read-only entries with audited quota/history; list endpoints no longer use
  full-body `jsonb_agg`; desktop recursive entry sync/cache/API/profile support
  exists. Proposal approval, legacy version-3 editing, shared-editor quota,
  trashed edits, root collision, GUC-bypass denial, and stale-cache replacement
  are covered. Web UI integration remains blocked by the Gemini file-level
  handoff gate. Final DeepSeek QA re-review returned APPROVE for the current
  Tasks 1–4 server/desktop diff.
- DeepSeek medium QA found CI temp-path, HTTP 22023 mapping and quota-test
  coverage issues, then Task 4 projection issues (version/history collision,
  quota rollback, GUC bypass, trashed edits, shared-editor quota, root race).
  All are fixed with regression tests; final re-review returned APPROVE. This
  is static diff approval, not protocol/device verification.
- No commit, push, PR, release, production deployment or production DB change
  has occurred. All implementation and documentation changes remain local.
- No actual Obsidian plugin/device interoperability has been demonstrated.

### Verified baseline (before implementation)

On 168 in this worktree:

- `cargo test --locked`: PASS, 14 tests.
- `cargo fmt --check`: PASS.
- `cargo clippy --locked`: exit 0; 9 existing warnings, not a clean-warning claim.
- `bash tests/postgres.sh`: PASS, invitation/vault/identity/policy checks.
- `cargo test --manifest-path desktop/Cargo.toml -p synalogue-client-core --locked`:
  PASS, 3 tests (Linux core test, NOT Windows GUI/device verification).
- `cd web && npm ci --no-audit --no-fund && npm run build`: PASS; existing
  bundle-size and upstream "use client" bundler warnings.

### Next worker actions, in order

1. Verify actual host, branch, `git status`, worktree/base and the plan
   checkboxes. Read `2026-12-22-livesync-next-worker.md` first.
2. Recheck Gemini's current worktree and file ownership. Do not edit the UI
   files named in the next-worker brief without an explicit file-level handoff.
3. Finish Task 4: recheck `/home1/SynaLogue-ui`, branch ancestry,
   migration-number collisions and the absent-file list in the agy review.
   Shared web UI files remain blocked pending an explicit Gemini file-level
   handoff. Proposal approval and server/desktop coverage are already done.
4. Re-run the full CI matrix after any further change: workspace
   fmt/clippy/test, note-limits, vault-files, note-projection, postgres, deploy,
   hardening, retention, web (54), desktop workspace (6), backup, and perf.
5. Read the final DeepSeek medium QA APPROVE in the review record. Re-run QA
   after any further change; it does not cover Tasks 5–9 or device/protocol
   behavior.
6. Continue Tasks 5–9 in the plan, writing/reviewing later detailed protocol and
   projection contracts BEFORE guessing implementations. Preserve existing
   auth/lease/idempotency/approval/agent restrictions and the Gemini UI gate.
7. Update status/evidence/next steps here and in the checklist. No deployment.

### Safe verification commands

```sh
ssh root@192.168.1.168
cd /home1/SynaLogue-livesync
git status --short
git branch --show-current
git diff --check
bash -n tests/*.sh
cargo fmt --all --check
cargo clippy --workspace --locked
cargo test --workspace --locked
bash tests/note-limits.sh
bash tests/vault-files.sh
bash tests/note-projection.sh
bash tests/postgres.sh
bash tests/deploy.sh
bash tests/hardening.sh
bash tests/retention.sh
bash tests/web.sh
python3 tests/backup.py
bash tests/perf.sh
cargo test --manifest-path desktop/Cargo.toml --workspace --locked
```

Existing `tests/web.sh` uses fixed loopback ports 39743/39744 on the development
host; verify those are free and do not start an old production instance.
New suites must use random free ports and ephemeral Docker databases, with
cleanup scoped to the PIDs/container IDs they themselves created.
