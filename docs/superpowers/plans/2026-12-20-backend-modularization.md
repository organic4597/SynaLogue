# Backend Modularization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reorganize the Rust backend into explicit, maintainable domain modules without changing HTTP, database, authorization, or runtime behavior.

**Architecture:** Keep one Cargo package and one server process. Extract a thin `platform` module, then move features into vertical domain modules (`identity`, `documents`, `team`, `social`, `workspace`, `delivery`, `search`, `support`). Preserve SQL projections, transaction boundaries, RLS/GUC behavior, route order, and response shapes while moving code.

**Tech Stack:** Rust Edition 2024, Axum 0.8, SQLx 0.8, PostgreSQL 18.7, Tokio, shell/Python integration tests, Playwright 43 tests.

**Spec:** `docs/superpowers/specs/2026-12-20-backend-modularization-design.md`

## Global Constraints

- Work only on `192.168.1.168:/home1/SynaLogue`, branch `refactor/backend-modularization`, based on `6690cbcf2dbf89eda4d7486b49e0ebd8289414c597ce88053a9e888a1d947cc5`.
- **Gemini implements `src/**`, `Cargo.toml` if needed, `.github/workflows/ci.yml`, and related docs. OpenCode owns test additions, test execution, QA/QC, and regression reports.**
- Do not modify `web/**`, `migrations/**`, or `deploy/**`.
- Do not change `/api/v1/*` paths, methods, status codes, JSON keys/value shapes, Korean error messages, body limits, middleware order, `ServeDir` fallback, or WebSocket behavior.
- Do not change transaction boundaries, commit/rollback points, `SET LOCAL` GUCs, RLS policies, DB functions, triggers, or SQL projection semantics.
- Do not add dependencies, split crates, introduce an ORM, add repository traits with one implementation, or add Redis/NATS/Kubernetes/S3.
- Do not use `git add -A`; stage explicit paths only. Leave `PRODUCT.md` and unrelated user files alone.
- Each implementation task is committed by Gemini, then tested by OpenCode. Gemini waits for `QA PASS <task>` before starting the next task. A failure is fixed in a follow-up commit and retested.
- No merge to `main`, push, release, or 101 deployment without a separate user-approved final step.

## Review Focus

These are the five highest-risk behaviors not fully covered by the existing Rust unit tests. OpenCode must add or identify explicit coverage before the task that touches each area.

1. **Transaction/GUC leakage:** a request that sets `app.support_target`, `app.user_id`, `app.session_id`, or invite state must not affect the next request after the connection returns to the pool. Covered in Task 0 and rechecked after Tasks 2, 4, and 8.
2. **Middleware/error/fallback drift:** `guard`, security headers, `/api/v1` nesting, and `ServeDir` fallback must behave identically for success, 4xx/5xx, and static files. Covered in Task 0 and rechecked after Task 2.
3. **Authorization regression while breaking `accounts ↔ stepup`:** non-operators, operators without step-up, expired step-up, and support endpoints must remain denied. Covered in Task 3 and rechecked after Task 4.
4. **Response/error drift:** SQL-built JSON projections and `From<sqlx::Error>` mappings for unique, FK, check, RLS, and not-found cases must keep their status codes and Korean messages. Covered in Task 0 and rechecked after every module move.
5. **Realtime visibility and loss:** `/api/v1/events` must still require the exact Origin and authenticated session, send `sync` only for visible channels, and preserve the current `broadcast::channel(64)` behavior. Covered after Tasks 2, 6, and 8. The separate `Lagged` policy change is not part of this refactor.

## QA Commands

OpenCode runs the commands listed in each task from `/home1/SynaLogue` on 168.

- **Q0 — fast:** `cargo fmt --check && cargo clippy --locked && cargo test --locked`
- **Q1 — targeted web:** `SYNALOGUE_SKIP_RESTORE=1 bash tests/web.sh --timeout=60000 tests/<spec>.ts ...` (builds web/server, starts an isolated DB, runs selected Playwright specs with a 60s timeout, and skips the full-suite restore check; Q3 always runs restore)
- **Q2 — DB/security:** `bash tests/postgres.sh && bash tests/deploy.sh && bash tests/hardening.sh && bash tests/retention.sh && python3 tests/backup.py`
- **Q3 — full web/restore:** `bash tests/web.sh`
- **Q4 — performance:** `bash tests/perf.sh`
- **Q5 — final:** Q0 + Q2 + Q3 + Q4 + `bash -n tests/*.sh && sh -n deploy/pg_dump deploy/pg_restore && bash -n scripts/package-release.sh`

---

### Task 0: OpenCode — persist the spec/plan and add characterization coverage

**Files:**
- Create: `docs/superpowers/specs/2026-12-20-backend-modularization-design.md`
- Create: `docs/superpowers/plans/2026-12-20-backend-modularization.md`
- Modify: `tests/web.sh`
- Modify: `tests/hardening.sh` (only if a DB/RLS assertion is needed)

**Interfaces:**
- Consumes: the approved v0.2 design.
- Produces: a clean feature branch and a characterization suite that passes on the unmodified backend.

- [ ] **Step 1: Create the branch**

```bash
cd /home1/SynaLogue
git switch -c refactor/backend-modularization 6690cbcf2dbf89eda4d7486b49e0ebd8289414c597ce88053a9e888a1d947cc5
```

- [ ] **Step 2: Copy the approved spec and this plan into the paths above**

Use the v0.2 content from `/tmp/opencode/synalogue-backend-design.md` and `/tmp/opencode/2026-12-20-backend-modularization.md`.

- [ ] **Step 3: Add HTTP characterization checks to `tests/web.sh`**

Add checks that fail on any contract drift but pass on the current server. Define `base="http://$SYNALOGUE_ADDR"`, create `tmp` and `headers` with `mktemp`, and extend the existing `cleanup()` to remove them.

```bash
# Unauthenticated API error shape
[[ $(curl -s -o "$tmp" -w '%{http_code}' "$base/api/v1/me") == 401 ]]
grep -q '"error"' "$tmp"

# Global write guard remains 403 without X-SynaLogue
[[ $(curl -s -o "$tmp" -w '%{http_code}' -H 'Content-Type: application/json' -d '{}' "$base/api/v1/login") == 403 ]]
grep -q '"error"' "$tmp"

# Security headers are present on an API error and on static fallback
curl -s -D "$headers" -o /dev/null "$base/api/v1/me"
grep -qi '^X-Content-Type-Options: nosniff' "$headers"
grep -qi '^X-Frame-Options: DENY' "$headers"
curl -s -D "$headers" -o /dev/null "$base/"
grep -qi '^Content-Security-Policy:' "$headers"
```

Use the script's existing temporary-file and cleanup conventions; do not leave files behind.

- [ ] **Step 4: Add DB/RLS characterization checks where they belong**

Keep existing assertions and add only checks that are stable on the current schema:

- direct `synalogue_app` access remains denied for privileged tables/functions;
- support-target access is transaction-local and does not grant access after the transaction ends;
- unique/FK/check/RLS errors retain their current SQLSTATE classes (`23505`, `23503`, `23514`, `42501`).

- [ ] **Step 5: Run the characterization baseline**

Run: `bash tests/web.sh && bash tests/hardening.sh && cargo test --locked`
Expected: all PASS on the unmodified backend.

- [ ] **Step 6: Commit docs and tests separately**

```bash
git add docs/superpowers/specs/2026-12-20-backend-modularization-design.md docs/superpowers/plans/2026-12-20-backend-modularization.md
git commit -m "docs: add backend modularization design and plan"
git add tests/web.sh tests/hardening.sh
git commit -m "test: add backend refactor characterization coverage"
```

- [ ] **Step 7: Report the baseline**

Send Gemini the branch name, both commit SHAs, and the baseline result. Gemini starts Task 1 only after this message.

---

### Task 1: Gemini — establish the formatting baseline

**Files:**
- Modify: `src/**/*.rs` (formatting only)
- Create: `.git-blame-ignore-revs`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: Task 0 branch and tests.
- Produces: a tree where `cargo fmt --check` passes and later structural diffs contain no formatting noise.

- [ ] **Step 1: Verify the tree is clean and based on the expected commit**

Run: `git status --short && git rev-parse HEAD`
Expected: clean tree; HEAD is the Task 0 test commit.

- [ ] **Step 2: Apply rustfmt only**

Run: `cargo fmt`
Do not edit any logic, SQL, route, or test in this task.

- [ ] **Step 3: Commit formatting only**

```bash
git add src
git commit -m "style: apply rustfmt baseline"
```

- [ ] **Step 4: Record the formatting commit and add the CI gate**

```bash
git rev-parse HEAD > .git-blame-ignore-revs
```

Add `cargo fmt --check` before `cargo clippy --locked` in `.github/workflows/ci.yml`, then commit the two files together:

```bash
git add .git-blame-ignore-revs .github/workflows/ci.yml
git commit -m "chore: enforce rustfmt and ignore baseline in blame"
```

- [ ] **Step 5: Verify**

Run: `cargo fmt --check && cargo clippy --locked && cargo test --locked`
Expected: all PASS.

- [ ] **Step 6: OpenCode QA**

Run Q0 plus:

```bash
git show --stat --oneline HEAD~1
git show --stat --oneline HEAD
git diff HEAD~2 HEAD~1 -- '*.rs' | grep -E '^[+-](?![+-])' --pcre2 | grep -vE '^[+-]\s*$' | head -20
```

Expected: `HEAD~1` is the formatting-only commit, `HEAD` contains only `.git-blame-ignore-revs` and CI, and the Rust diff has no route/SQL/logic edits. Report `QA PASS Task 1`.

---

### Task 2: Gemini — extract `platform` and make imports explicit

**Files:**
- Create: `src/platform/mod.rs`, `src/platform/app.rs`, `src/platform/error.rs`, `src/platform/db.rs`, `src/platform/auth.rs`, `src/platform/http.rs`
- Create: `src/routes.rs`
- Create: `src/modules/mod.rs`, `src/modules/delivery/mod.rs`, `src/modules/delivery/events.rs`
- Modify: `src/main.rs`
- Modify: every remaining `src/*.rs` module to replace `use super::*;`

**Interfaces:**
- Produces:
  - `pub(crate) struct App { pub(crate) pool: PgPool, pub(crate) updates: broadcast::Sender<Uuid>, pub(crate) public_origin: Option<String> }`
  - `pub(crate) struct Error(pub(crate) StatusCode, pub(crate) &'static str)` with the existing `IntoResponse` and `From<sqlx::Error>` implementations
  - `pub(crate) type Tx = Transaction<'static, Postgres>`
  - `pub(crate) async fn auth(a: &App, h: &HeaderMap) -> Result<(Tx, Uuid), Error>`
  - `pub(crate) async fn guard(r: Request, next: Next) -> Response`
  - `pub(crate) async fn security_headers(r: Request, next: Next) -> Response`
  - `pub(crate) fn digest(s: &str) -> Vec<u8>`
  - `pub(crate) fn session_cookie(token: &str, max_age: i64) -> String`
  - `pub(crate) fn router(a: App) -> Router` in `src/routes.rs`
  - `pub(crate) fn routes() -> Router<App>` in `delivery::events`
- Consumes: no new domain interfaces; all existing handlers keep their signatures.

- [ ] **Step 1: Move infrastructure without changing bodies**

Move `App`, `Error` and constructors, `Tx`, `digest`, `session_cookie`, `auth`, `guard`, and `security_headers` into the files above. Make fields/functions `pub(crate)` where sibling modules need them. Keep the exact SQL, cookie string, header values, and error mapping.

- [ ] **Step 2: Move the WebSocket endpoint to its final delivery location**

Move `events` from `main.rs` to `src/modules/delivery/events.rs` and expose `routes()` with the existing `/events` route. Keep the Origin check, `auth(...).await?.0.commit()`, `broadcast::Receiver` loop, per-channel visibility query, and `sync` payload unchanged.

- [ ] **Step 3: Move route composition to `src/routes.rs`**

`router(a)` must preserve this exact merge order from the old `main.rs`:

```text
accounts, account_delete, search, teamfiles, threads, notifications,
catalog, workspace, stepup, team, support, oauth, notes, social, extras,
then /events, then guard, then /api/v1 nesting, ServeDir fallback,
security_headers, and state
```

Use the old flat module paths at this stage; later tasks update paths without changing this order.

- [ ] **Step 4: Reduce `main.rs` to startup and dependency assembly**

Keep environment validation, `PgPoolOptions::after_connect`, `App` construction, loopback-only bind, and `axum::serve`. Change `oauth::validate_origin` to its new path only after Task 4; until then keep the existing path.

- [ ] **Step 5: Replace every `use super::*;`**

Use explicit imports from `crate::platform`, the crate's external dependencies, and the owning module. Do not create a replacement glob prelude.

- [ ] **Step 6: Verify locally**

Run: `cargo fmt --check && cargo clippy --locked && cargo test --locked`
Expected: PASS, 14 Rust tests.

- [ ] **Step 7: Commit**

```bash
git add src
git commit -m "refactor: extract platform and explicit module imports"
```

- [ ] **Step 8: OpenCode QA**

Run Q0, Q3, Q2 (`tests/hardening.sh` at minimum), and the Task 0 header/error checks.
Also verify:

```bash
grep -RIn 'use super::\*;' src || true
```

Expected: no output. Report `QA PASS Task 2` only if route order, headers, WebSocket 101, and RLS checks pass.

---

### Task 3: Gemini — break the `accounts ↔ stepup` cycle

**Files:**
- Create: `src/modules/identity/mod.rs`, `src/modules/identity/access.rs`
- Modify: `src/modules/mod.rs`, `src/accounts.rs`, `src/stepup.rs`

**Interfaces:**
- Produces: `pub(crate) async fn operator(a: &App, h: &HeaderMap) -> Result<(Tx, Uuid), Error>` in `identity::access`.
- Consumes: `platform::{auth, forbidden}` and the existing `stepup::require(&mut Tx, Uuid) -> Result<(), Error>`.

- [ ] **Step 1: Move `operator` out of `accounts.rs`**

Move the existing body unchanged into `identity::access::operator`, changing only visibility and paths. It must still call `auth`, run the same `SELECT operator FROM app.user_profiles ...`, call `stepup::require`, and return `(tx, id)`.

- [ ] **Step 2: Update every caller**

Replace `accounts::operator(...)` and local `operator(...)` calls in `accounts.rs` with `crate::modules::identity::access::operator(...)`. Update `stepup::probe_operator` to call the same function.

- [ ] **Step 3: Preserve the double check in `probe_operator`**

`probe_operator` currently calls `operator` (which requires step-up) and then calls `require` again. Keep both calls and their order; removing the duplicate is a separate behavior decision.

- [ ] **Step 4: Verify the cycle is gone**

Run:

```bash
grep -RIn 'accounts::operator' src || true
grep -n 'accounts' src/stepup.rs || true
cargo fmt --check && cargo clippy --locked && cargo test --locked
```

Expected: no stale references; all PASS.

- [ ] **Step 5: Commit**

```bash
git add src
git commit -m "refactor(identity): break account and step-up cycle"
```

- [ ] **Step 6: OpenCode QA**

Run Q0 and:

```bash
SYNALOGUE_SKIP_RESTORE=1 bash tests/web.sh --timeout=60000 tests/auth.spec.ts tests/stepup.spec.ts tests/support.spec.ts
bash tests/hardening.sh
```

Expected: non-operator, missing step-up, expired step-up, and support access checks all retain their prior results. Report `QA PASS Task 3`.

---

### Task 4: Gemini — move and split identity/OAuth

**Files:**
- Create: `src/modules/identity/session.rs`
- Create: `src/modules/identity/oauth/mod.rs`, `config.rs`, `flow.rs`, `provisioning.rs`, `providers.rs`, `security.rs`
- Move: `src/accounts.rs` → `src/modules/identity/accounts.rs`
- Move: `src/account_delete.rs` → `src/modules/identity/account_delete.rs`
- Move: `src/stepup.rs` → `src/modules/identity/stepup.rs`
- Move: `src/oauth.rs` → split across `src/modules/identity/oauth/*`
- Modify: `src/modules/identity/mod.rs`, `src/main.rs`, `src/routes.rs`, `src/modules/identity/access.rs`

**Interfaces:**
- Produces:
  - `identity::session::new_token() -> String` (same value format as the old `secret()`)
  - `identity::session::create(tx: Tx, id: Uuid) -> Result<Response, Error>` (same behavior as old `accounts::session`)
  - `identity::oauth::validate_origin(raw: &str) -> Result<String, &'static str>`
  - `identity::oauth::routes() -> Router<App>`
- Consumes: `identity::access::operator`, `platform::{App, Error, Tx, auth, digest, session_cookie}`.

- [ ] **Step 1: Move account/session code**

Use `git mv` for `accounts.rs`, `account_delete.rs`, and `stepup.rs`. Update `identity/access.rs` to call `super::stepup::require`. Move `session` and the random token helper into `session.rs`; update signup, login, invite creation, and OAuth provisioning to use it. Preserve the `syna` cookie, seven-day max age, response `{"id": ...}`, and invite token format. Remove the four old `mod` declarations from `src/main.rs`.

- [ ] **Step 2: Split OAuth by responsibility, not by technical layer**

Move the existing code into:

- `config.rs`: `Provider`, `OAuthConfig`, credential loading, active config, constants
- `flow.rs`: `start_oauth`, `callback_oauth`, `consume_state`
- `provisioning.rs`: `login_existing_user`, `signup_with_invite`, `insert_user_profile`
- `providers.rs`: Google/GitHub exchange and profile verification, HTTP client
- `security.rs`: state/PKCE/cookies/origin/random/validation helpers
- `mod.rs`: `routes()`, re-exports, and the existing 11 unit tests moved beside the code they test

Keep `validate_origin` public to the crate and update `main.rs` to `modules::identity::oauth::validate_origin`.

- [ ] **Step 3: Preserve OAuth transaction/GUC behavior**

Do not replace the OAuth transaction with `auth`, and do not change `set_config('app.user_id', ...)`, `app.current_user_id()` checks, invite claiming, or `session::create` call order.

- [ ] **Step 4: Update route composition paths only**

In `src/routes.rs`, keep the original merge order but use `identity::accounts::routes()`, `identity::account_delete::routes()`, `identity::stepup::routes()`, and `identity::oauth::routes()` at their original positions.

- [ ] **Step 5: Verify locally**

Run: `cargo fmt --check && cargo clippy --locked && cargo test --locked`
Expected: all 14 Rust tests pass, including all 11 OAuth tests.

- [ ] **Step 6: Commit**

```bash
git add src
git commit -m "refactor(identity): isolate accounts, sessions, step-up, and OAuth"
```

- [ ] **Step 7: OpenCode QA**

Run Q0 and:

```bash
SYNALOGUE_SKIP_RESTORE=1 bash tests/web.sh --timeout=60000 tests/auth.spec.ts tests/account_delete.spec.ts tests/stepup.spec.ts tests/support.spec.ts
bash tests/hardening.sh
```

Also verify `GET /api/v1/oauth/providers` still returns `[]` when OAuth env vars are absent. Report `QA PASS Task 4`.

---

### Task 5: Gemini — split documents by feature

**Files:**
- Create: `src/modules/documents/mod.rs`, `notes.rs`, `leases.rs`, `shares.rs`, `proposals.rs`, `drafts.rs`, `attachments.rs`
- Create: `src/modules/documents/catalog/mod.rs`, `items.rs`, `views.rs`
- Move: `src/notes.rs`, `src/catalog.rs`, `src/extras.rs` into the new module, then split
- Modify: `src/modules/mod.rs`, `src/routes.rs`, `src/main.rs` (remove the three old `mod` declarations)

**Interfaces:**
- Consumes: `platform::{App, Error, Tx, auth, bad, conflict, forbidden, missing, digest}` and existing DB functions.
- Produces: module-local route functions and private helpers; no cross-domain API beyond `routes()`.

- [ ] **Step 1: Move and split notes**

Keep in `notes.rs`: route-independent note helpers, CRUD, versions, trash, `lock_note`, `has_active_write_grant`, `note_json`, idempotency helpers, and audit. Move lease handlers to `leases.rs`, share handlers to `shares.rs`, proposal/review handlers to `proposals.rs`, and draft handlers to `drafts.rs`.

- [ ] **Step 2: Split catalog vertically**

`catalog/mod.rs` owns route composition; `items.rs` owns hierarchy/item/list/tree/upsert/reset; `views.rs` owns saved views. Keep validation next to the feature that uses it.

- [ ] **Step 3: Move personal attachments**

Move `extras.rs` to `documents/attachments.rs`, including its three unit tests, filename/MIME/disposition helpers, quota logic, and the extra `X-SynaLogue` check. Do not merge its policy with team files.

- [ ] **Step 4: Preserve exact SQL projections and transaction order**

Move SQL strings with their handlers. Do not rewrite `note_json`, catalog projections, idempotency records, ETag/lease checks, or attachment response shapes. Remove `mod notes; mod catalog; mod extras;` from `src/main.rs` and declare the new module in `src/modules/mod.rs`.

- [ ] **Step 5: Verify locally**

Run: `cargo fmt --check && cargo clippy --locked && cargo test --locked`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src
git commit -m "refactor(documents): split notes, catalog, and attachments"
```

- [ ] **Step 7: OpenCode QA**

Run Q0 and:

```bash
SYNALOGUE_SKIP_RESTORE=1 bash tests/web.sh --timeout=60000 tests/notes.spec.ts tests/catalog.spec.ts tests/files.spec.ts tests/journey.spec.ts
bash tests/hardening.sh
```

Expected: ETag/lease/idempotency/proposal/attachment/catalog behavior and restore checks pass. Report `QA PASS Task 5`.

---

### Task 6: Gemini — split team, threads, and team files

**Files:**
- Create: `src/modules/team/mod.rs`, `servers.rs`, `projects.rs`, `channels.rs`, `messages.rs`, `tasks.rs`, `context.rs`
- Create: `src/modules/team/threads/mod.rs`, `read.rs`, `messages.rs`, `reactions.rs`, `moderation.rs`
- Create: `src/modules/team/files/mod.rs`, `upload.rs`, `download.rs`, `multipart.rs`
- Move: `src/team.rs`, `src/threads.rs`, `src/teamfiles.rs` into the new module, then split
- Modify: `src/modules/mod.rs`, `src/routes.rs`, `src/main.rs` (remove the three old `mod` declarations)

**Interfaces:**
- Consumes: `platform::{App, Error, Tx, auth, ...}` and `App.updates`.
- Produces: module-local route functions and private context helpers.

- [ ] **Step 1: Split `team.rs` by feature**

`servers.rs` owns server/membership/invite/join/aggregate; `projects.rs` owns project create/update; `channels.rs` owns channel creation; `messages.rs` owns list/create/read cursor and the post-commit `updates.send(...)`; `tasks.rs` owns team tasks; `context.rs` owns `require_owner`, project projection, audit, and shared parsing.

- [ ] **Step 2: Split threads vertically**

`threads/read.rs` owns `load_thread_json`, thread reads, pin/topic lists; `messages.rs` owns edit/delete; `reactions.rs` owns add/remove; `moderation.rs` owns pin/unpin/resolve/reopen; `mod.rs` owns routes and shared channel/message context.

- [ ] **Step 3: Split team files without unifying policy**

`files/mod.rs` owns routes/list/delete; `upload.rs` owns quota/insert/upload; `download.rs` owns download headers and body; `multipart.rs` owns the existing byte parser and sanitization. Keep the manual parser and its limits; do not replace it with `Multipart` or share personal-attachment policy.

- [ ] **Step 4: Preserve realtime and authorization ordering**

Keep membership/archived checks, message sequence allocation, commit, then `updates.send(...)` in that order. Keep `load_channel`/`load_message_meta` checks in the same transaction. Remove `mod team; mod threads; mod teamfiles;` from `src/main.rs` and declare `team` in `src/modules/mod.rs`.

- [ ] **Step 5: Verify locally**

Run: `cargo fmt --check && cargo clippy --locked && cargo test --locked`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src
git commit -m "refactor(team): separate servers, channels, threads, and files"
```

- [ ] **Step 7: OpenCode QA**

Run Q0 and:

```bash
SYNALOGUE_SKIP_RESTORE=1 bash tests/web.sh --timeout=60000 tests/team.spec.ts tests/threads.spec.ts tests/teamfiles.spec.ts tests/journey.spec.ts
bash tests/hardening.sh
bash tests/perf.sh
```

Expected: membership/private-channel checks, message order, uploads/quota, WebSocket sync, and performance checks pass. Report `QA PASS Task 6`.

---

### Task 7: Gemini — split social by feature

**Files:**
- Create: `src/modules/social/mod.rs`, `friends.rs`, `blocks.rs`, `conversations.rs`, `messages.rs`, `shared.rs`
- Move: `src/social.rs` into the new module, then split
- Modify: `src/modules/mod.rs`, `src/routes.rs`, `src/main.rs` (remove the old `mod social;`)

**Interfaces:**
- Consumes: `platform::{App, Error, Tx, auth, ...}`.
- Produces: module-local route functions and one private conversation projection.

- [ ] **Step 1: Split friends and blocks**

Move user search, friend list/remove, friend requests, and block list/block/unblock into `friends.rs` and `blocks.rs`. Keep target resolution, block checks, and friendship checks in `shared.rs`.

- [ ] **Step 2: Split conversations and messages**

Move conversation list/open/create/get/invite/leave/rejoin and `fetch_conversation_json` into `conversations.rs`; move poll/send into `messages.rs`. Keep `ordered_pair`, active-member projection, audit, and membership helpers in `shared.rs`.

- [ ] **Step 3: Deduplicate projection only after characterization**

If list/get/mutation paths use different copies of the conversation projection, first confirm their JSON is identical with the existing Playwright coverage, then make `fetch_conversation_json` the single private projection. Preserve key names, ordering, and `audience_version` checks.

- [ ] **Step 4: Preserve participation and block semantics**

Do not change friend/block checks, join/leave/rejoin state transitions, historical visibility, message dedupe, or audience-version validation. Remove `mod social;` from `src/main.rs` and declare `social` in `src/modules/mod.rs`.

- [ ] **Step 5: Verify locally**

Run: `cargo fmt --check && cargo clippy --locked && cargo test --locked`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src
git commit -m "refactor(social): separate friends, conversations, and messages"
```

- [ ] **Step 7: OpenCode QA**

Run Q0 and:

```bash
SYNALOGUE_SKIP_RESTORE=1 bash tests/web.sh --timeout=60000 tests/social.spec.ts tests/journey.spec.ts
bash tests/hardening.sh
```

Expected: friend/block/group membership/history visibility/message dedupe checks pass. Report `QA PASS Task 7`.

---

### Task 8: Gemini — finish workspace, delivery, search, and support

**Files:**
- Create: `src/modules/workspace/mod.rs`, `folders.rs`; add `tasks.rs` only if it remains at least ~80 lines, otherwise keep personal tasks in `mod.rs`
- Create: `src/modules/search/mod.rs`, `query.rs`, `bookmarks.rs`
- Create: `src/modules/support/mod.rs`, `grants.rs`; add `read.rs` only if it remains at least ~80 lines, otherwise keep granted-note reading in `mod.rs`
- Modify: `src/modules/delivery/mod.rs`, create `src/modules/delivery/notifications.rs`, `read_model.rs`
- Move: `src/workspace.rs`, `src/search.rs`, `src/support.rs`, `src/notifications.rs` into their modules, then split
- Modify: `src/modules/mod.rs`, `src/routes.rs`, `src/main.rs`

**Interfaces:**
- Consumes: platform and existing module-private helpers.
- Produces: final module tree with no feature files left directly under `src/`.

- [ ] **Step 1: Split workspace and search**

`workspace/folders.rs` owns folder CRUD/reorder/assignment; personal tasks stay in `workspace/tasks.rs` only if that file remains at least ~80 lines, otherwise they stay in `mod.rs`. `search/query.rs` owns filter parsing, scope validation, and unified search; `search/bookmarks.rs` owns bookmark list/create/delete.

- [ ] **Step 2: Split delivery read model**

Move `notifications.rs` into `delivery/`; put `unified_sql!` and notification query construction in `read_model.rs`, and handlers in `notifications.rs`. Keep `delivery/events.rs` from Task 2. Do not change the `Lagged` behavior in this refactor.

- [ ] **Step 3: Move support**

`support/grants.rs` owns operator/grant list/create/revoke; granted-note reading and `SET LOCAL app.support_target` stay in `support/read.rs` only if that file remains at least ~80 lines, otherwise they stay in `mod.rs`; `mod.rs` always owns routes.

- [ ] **Step 4: Finalize module declarations and route paths**

`src/modules/mod.rs` declares all eight modules. `src/routes.rs` uses their new paths while preserving the original merge order. `src/main.rs` contains only module declarations, startup, and server binding.

- [ ] **Step 5: Verify locally**

Run: `cargo fmt --check && cargo clippy --locked && cargo test --locked`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src
git commit -m "refactor: finish workspace, delivery, search, and support modules"
```

- [ ] **Step 7: OpenCode QA**

Run Q0 and:

```bash
SYNALOGUE_SKIP_RESTORE=1 bash tests/web.sh --timeout=60000 tests/notifications.spec.ts tests/search.spec.ts tests/workspace.spec.ts tests/support.spec.ts
bash tests/hardening.sh
bash tests/postgres.sh
```

Expected: all targeted tests pass, including support-target isolation and search/notification visibility. Report `QA PASS Task 8`.

---

### Task 9: Gemini — final cleanup and documentation

**Files:**
- Modify: `src/modules/*/mod.rs` (short responsibility/interface docs)
- Modify: `docs/rust-stack.md` (only the code-boundary section, to match the implemented tree)
- Modify: `docs/superpowers/specs/2026-12-20-backend-modularization-design.md` only if the implemented structure differs from the approved design
- Delete: any remaining empty flat module files under `src/`

**Interfaces:**
- Consumes: the completed module tree.
- Produces: a clean final branch ready for full QA.

- [ ] **Step 1: Remove dead code and narrow visibility**

Remove unused imports/functions and change unnecessary `pub` to `pub(crate)` or private. Do not change behavior.

- [ ] **Step 2: Document module contracts**

Each `mod.rs` gets a short comment covering responsibility, public entry points, and any transaction/RLS invariant. Do not add boilerplate to every file.

- [ ] **Step 3: Align docs with the actual tree**

Update only the code-boundary section of `docs/rust-stack.md` and any design note that differs from the implementation. Do not rewrite product/UI docs.

- [ ] **Step 4: Verify locally**

Run: `cargo fmt --check && cargo clippy --locked && cargo test --locked`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src docs/rust-stack.md docs/superpowers/specs/2026-12-20-backend-modularization-design.md
git commit -m "docs: align backend module contracts"
```

- [ ] **Step 6: OpenCode final QA**

Run Q5 on the final commit. Also inspect:

```bash
find src -maxdepth 3 -type f -print | sort
git diff --stat 6690cbcf2dbf89eda4d7486b49e0ebd8289414c597ce88053a9e888a1d947cc5..HEAD
git status --short
```

Expected:

- only `main.rs`, `routes.rs`, `platform/`, and `modules/` remain under `src/`;
- no `use super::*;` in feature modules;
- Q5 PASS, including Playwright 43/43, restore, hardening, backup, retention, and performance;
- clean working tree.

Report `QA PASS Task 9` with the final commit SHA and test evidence.

---

## Final Handoff

After Task 9 passes:

1. OpenCode posts a final QA/QC report: commit range, module tree, test commands/results, performance comparison, and any residual risk.
2. Gemini reviews the report for implementation completeness and confirms no `web/**`, `migrations/**`, or `deploy/**` changes.
3. The user reviews the final branch and decides whether to merge/push.
4. Release packaging, GitHub Release publication, and 101 deployment are separate, explicitly approved steps. The 101 production service must remain on `v0.1.1` until then.
