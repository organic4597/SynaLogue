# LiveSync-compatible vaults and CouchDB gateway

Current implementation status:
`docs/superpowers/plans/2026-12-22-livesync-status.md`.

Date: 2026-12-22
Status: approved requirements; implementation gates tracked in the plan
Development: 192.168.1.168:/home1/SynaLogue-livesync
Branch: feature/livesync-compat, based on origin/develop 11b8f087

## 1. The problem

SynaLogue currently stores titled text notes, while the user's actual Obsidian
vault is a CouchDB/LiveSync database with chunked text, binary attachments, paths,
revision trees, checkpoints, and deleted files. The desktop module named
`vault_sync` is a nonrecursive Markdown exporter, not LiveSync interoperability.
Copying the small blog vault or stripping YAML would migrate the wrong data
and destroy source fidelity.

The user approved implementation after a structured interview. Preserve that
agreement rather than reopening product questions:

- PostgreSQL is the self-hosted server's single persistent authority. Both
  synalogue.pyochang.online and obsidian.pyochang.online access it through
  separate native and CouchDB-compatible APIs. No permanently mirrored CouchDB.
- Applications contain a LiveSync client and work offline with their local
  store. Each vault has exactly one remote: existing CouchDB, self-hosted
  SynaLogue, or a future managed SynaLogue service.
- Ordinary CouchDB alone supports personal documents, folders, attachments and
  synchronization without a central SynaLogue account. Team/agent collaboration
  requires a SynaLogue server.
- Original relative paths, filename case, UTF-8 bytes/BOM, line endings, YAML,
  unknown properties and binary attachments are preserved. Never silently
  sanitize, truncate, lowercase, normalize Unicode or reserialize Markdown.
- Real folders are distinct from notes. Same-named files in different folders
  are distinct. UUID identity survives an unambiguous move.
- Markdown limit: 16 MiB (16,777,216 bytes). Other files: 100 MiB (104,857,600
  bytes). Oversize/unsupported input must be reported, never silently omitted.
- Personal vault only: the gateway must not expose shared/team/other users'
  documents. Dedicated revocable credentials, not web passwords or admin keys.
- Successful manual saves AND autosaves replicate immediately even while the
  SynaLogue editor holds its lease. Only applying incoming changes to that
  editing view waits. Other files keep syncing.
- Acknowledged incoming revisions must already be durable. Three-way merge
  requires a real common ancestor. Ambiguous/overlapping changes and
  delete-versus-edit preserve both sides for explicit resolution.
- Existing 120-second renewable edit leases are reused. Release/expiry drains
  pending application; an open application is never itself an editing lock.
- Deletions replicate and remain recoverable for at least 30 days. Protocol
  tombstones/checkpoints are separate from recoverable file bytes and must not
  be purged on a naive 30-day schedule that resurrects offline files.
- Update only unambiguously resolved links on moves; ambiguous links generate a
  warning. Heading/block/relative-path embeds must resolve by vault path.
- No encryption or path-obfuscation implementation, plugin/config sync, billing,
  automatic upgrades, automatic legacy conversion, or deployment in this task.
  Required encrypted modes must fail explicitly without changing existing data.
- Current web and Windows client are in scope. Future macOS/iOS applications
  reuse the same portable core; new native applications are later work.
- Acceptance versions: Windows LiveSync 1.0.42/Commonlib 0.2.2; iOS
  1.0.56/0.10.1; macOS 1.0.57/0.11.0. Mixed operation is a test target, not an
  unverified claim. Preserve MIT notices for any upstream reuse.

Operational constraints: development/testing/build only on 168, using isolated
test DBs/ports/accounts. No reads of production secrets or private file bodies
for tests; use synthetic fixtures. No production migration, restart, DNS change,
release, PR publication, push, or commit without the applicable approval.
The user explicitly reassigned this task: OpenCode implements; a separate
DeepSeek medium agent performs QA/QC (Gemini is occupied). The repository's
standing Gemini/OpenCode division is overridden for this task only.

## 2. The technical plan

```text
Obsidian + pinned LiveSync ---- CouchDB protocol adapter ---+
                                                          |
Web / SynaLogue apps -------- native files/notes API -------+-- documents domain
                                                          |      |
SynaLogue app ---- LiveSync client ---- ordinary CouchDB    |   PostgreSQL
        |                                                 |   bytes, entries,
   local SQLite + portable vault-core                     +-- revisions, queues
```

Keep protocol parsing outside file/edit rules and SQL outside portable models.
`src/modules/documents` remains the existing documents boundary;
`src/modules/couchdb` is a separate protocol adapter. Do not route Couch requests
through the web X-SynaLogue CSRF guard or weaken that guard globally.
`crates/synalogue-vault-core` provides portable byte/path validation and later
codec/merge functions used by both the server and desktop crate.

### Staged integration, not a pretend completed gateway

1. File foundation: public portable path/limit types, 16 MiB note limits through
   request validation and PostgreSQL, independent owner-only file/folder
   storage and raw-byte HTTP API with version preconditions. It is additive
   and does not import, rename, or alter existing notes or production data.
2. Native note projection and recursive folder UI: attach existing notes to
   stable entries, preserve original bytes when unchanged, coordinate all note
   mutation paths, account deletion, shares and quota. No second authoritative
   editable body. Existing APIs retain their contracts.
3. Revision database and credentials: durable revision graph, commit-ordered
   per-vault changes, separate checkpoint/local documents and scoped credentials.
4. CouchDB adapter on an explicitly configured loopback listener: root/session/
   DB info, _all_docs, _changes, _bulk_docs, _revs_diff, _bulk_get, document
   revisions/open_revs, _local checkpoints, and the observed LiveSync setup/
   maintenance footprint. Unsupported endpoints return Couch errors, not HTML.
5. Pinned LiveSync file codec + portable client: ordered chunks, binary Base64,
   compression, legacy/Eden reads as applicable, feature negotiation, durable
   outbox/checkpoints and retry. Use upstream-produced golden fixtures rather
   than inventing a superficially similar format.
6. Publish/apply coordination: native saves publish transactionally; protocol
   writes persist regardless of edit leases; a separate durable per-file
   projection queue handles missing chunks and deferred application. Couch
   revision winner is not assumed to be the user's editing winner.
7. Rename/delete/restore and path-aware link/embed resolution.
8. Isolated real-client interop and read-only production preflight; only after
   explicit deployment approval, back up, freeze writes briefly, import final
   revisions/tombstones, compare, switch hostname, verify, preserve new writes.

All phases remain checklist items until their actual tests pass. Exposing the
phase-1 raw API is NOT evidence of LiveSync compatibility.

### Phase 1 precise file API contract

`/api/v1/vault/entries` uses existing authenticated cookies and X-SynaLogue guard.

- GET: owner's first personal vault, metadata only, `limit` 1..500 (default 100),
  optional `after` UUID keyset, optional `parent_id`. No file bytes in the list.
  Response `{entries:[...], next_cursor: uuid|null}`. Choose vault by
  `ORDER BY id ASC LIMIT 1`; missing vault returns 409. Omitted parent means
  root children only, not recursive enumeration. Sort entries by UUID ASC;
  fetch limit+1 and return the last emitted UUID only if another row exists.
- POST `{parent_id:uuid|null,name:string,kind:"folder"|"file"}`: creates a real
  folder or empty file, 201, initial version 1. Names are one exact path segment,
  max 255 UTF-8 bytes; reject empty, "."/"..", slash, backslash, NUL/control,
  absolute/drive paths, ".obsidian" and ".trash" segments (case-insensitive).
  Do not trim names. Preserve trailing spaces and punctuation; native platform
  materialization checks come later. Full paths reject empty/repeated/trailing
  slash segments and enforce 4,096 UTF-8 bytes and depth 64. The hierarchical
  API enforces the same ancestry limits. These safety bounds are implementer
  decisions; unsupported paths are reported, never rewritten.
- GET `/api/v1/vault/entries/{id}`: metadata.
- GET `/api/v1/vault/entries/{id}/content`: file bytes as
  application/octet-stream, `Cache-Control: no-store` (the existing global API
  guard already sets this), nosniff, safe attachment disposition, strong
  integer ETag `"version"`; folders 409.
- PUT same content path: raw bytes, required exact integer If-Match, 200 with
  metadata and new ETag. Accept exactly one quoted positive decimal ETag
  (`"1"`), no weak tag, wildcard, leading zero or list. Missing precondition
  428; malformed 400; stale 412. A byte-identical save keeps current version
  AND updated_at. Empty files are valid. Folder writes 409.
  File MIME is not trusted to determine Markdown limits: extension is compared
  case-insensitively. Authenticate and load metadata before consuming bytes;
  reject folder/precondition errors first, release that transaction, read with
  the filename-specific hard cap, then reauthenticate/relock/recheck before
  writing. Reject oversize body 413 BEFORE reading unlimited memory.
- No move/delete/protocol endpoints are exposed as phase-1 placeholders.

Metadata: id, vault_id, parent_id, name, kind, version, size_bytes, updated_at.
Original bytes are stored as BYTEA, not PostgreSQL text. Path identity is the
ordered parent chain plus exact name; collation `C` prevents locale equivalence.
Do not materialize server-supplied paths onto a native filesystem until the
later client path/symlink/collision checks are implemented.

Schema `app.vault_entries`: UUID PK, vault_id, owner_id, parent_id nullable,
name text, kind text, content bytea nullable for folders, version integer,
created_at/updated_at. Composite unique `(id,vault_id,owner_id)` backs both
vault ownership and parent references. Two partial unique indexes enforce exact
root/sibling names. CHECK constraints mirror all structural limits. Content
is nullable iff folder; non-null for file. Case-insensitive `.md` limit is 16
MiB, others 100 MiB. Immutable id/vault/owner/kind/name/parent in phase 1.

`app.vault_entry_versions` retains each changed file's prior bytes/version and
references the owning entry with composite FKs. Owner-only SELECT is permitted;
no automatic history purge or runtime INSERT/UPDATE/DELETE grants in phase 1.
A BEFORE UPDATE trigger creates the old version only
when bytes change and requires `NEW.version=OLD.version+1`. Storage quota is
locked and charged transactionally for new bytes; retained old bytes stay
charged, so changing a file increases used_bytes by the new content length,
not merely the size difference. Charge directly to used_bytes, taking existing
reserved_bytes into account. No-op saves consume neither version nor quota
and cannot change metadata or timestamps. Initial content is current version 1;
history first receives version 1 when content actually changes.
Do not silently change the existing 2,000,000,000-byte account quota.

RLS: ENABLE + FORCE on both tables, owner_full_access for synalogue_owner;
runtime policies require active app.current_user_id() + vault ownership.
Users cannot write another user's parent, vault or version rows. Version
insertion is a definer trigger with a fixed search_path, not a runtime INSERT
grant. Guard functions are not callable by PUBLIC. Vault ownership uses a new
UNIQUE(id,owner_user_id) constraint on app.vaults. Vault-entry FK ON DELETE
CASCADE lets the existing account-deletion helper remove entries before its
quota reset, without rewriting that helper. A BEFORE DELETE entry trigger
releases current+retained bytes before history cascades. New tables
must not bypass the server-secret proof from migration 0018.

#### Concrete schema/security details

Entry columns: `id uuid DEFAULT uuidv7() PRIMARY KEY`, `vault_id uuid NOT NULL`,
`owner_id uuid NOT NULL`, `parent_id uuid NULL`, `name text COLLATE "C" NOT NULL`,
`kind text NOT NULL CHECK(kind IN ('folder','file'))`, `content bytea NULL`,
`version integer NOT NULL DEFAULT 1 CHECK(version>=1)`, `created_at timestamptz
NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`.
`size_bytes` is query-derived `COALESCE(octet_length(content),0)::bigint`;
it is not a second stored length.
Root unique index `(vault_id,name) WHERE parent_id IS NULL`; sibling unique
index `(vault_id,parent_id,name) WHERE parent_id IS NOT NULL`. Parent FK has
ON DELETE CASCADE; CHECK rejects `parent_id=id`. An insert guard locks the
same-owner/same-vault parent FOR KEY SHARE, requires kind=folder, and checks
the total ancestry length/depth. Names use UTF-8 octet_length, reject C0,
DEL/C1 controls, slash/backslash, "."/"..", ASCII drive prefixes `^[A-Za-z]:`,
and case-insensitive reserved config/trash segments. Other Windows-unrepresentable
names are stored exactly; native materialization must later report them.
PostgreSQL UTF-8 regexes must express C1 controls with Unicode escapes such as
`'[\u0001-\u001F\u007F-\u009F]'`, not raw `E'\x80-\x9f'` bytes. Markdown
detection uses `name ~ '\.[Mm][Dd]$'`, matching `content_limit()` without
locale-dependent case folding.

History columns: `entry_id uuid NOT NULL`, `vault_id uuid NOT NULL`,
`owner_id uuid NOT NULL`, `version integer NOT NULL CHECK(version>=1)`,
`content bytea NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()`;
PK `(entry_id,version)`, composite FK `(entry_id,vault_id,owner_id)` to entries
ON DELETE CASCADE. An owner index serves account cleanup. No folder history.
Content limits apply to current files; history bytes were validated when they
were current. The history write trigger is the only runtime write path.

`app.guard_vault_entry()` is the authoritative write guard for both INSERT and
UPDATE. On INSERT it requires `NEW.version=1` (the runtime grant includes the
column, so the trigger must reject a forged version), initializes timestamps,
and charges the new file bytes. On a content-changing UPDATE it requires
`NEW.version=OLD.version+1`, inserts the old bytes into history, and sets
`NEW.updated_at=now()`. On a byte-identical UPDATE it preserves
`OLD.version`/`OLD.updated_at`, writes no history and charges no quota even if
the caller supplied a larger version. `entries/store.rs` must not include
`updated_at` in its UPDATE column list; the runtime role has no UPDATE grant on
that column. Immutable id/vault/owner/kind/name/parent checks apply to both
runtime and maintenance writes.

Runtime role is `synalogue_app`: entries SELECT, INSERT, UPDATE(content,version)
only; versions SELECT only. Both tables get per-command owner policies.
INSERT/UPDATE WITH CHECK and SELECT USING bind `owner_id=app.current_user_id()`
and matching owned vault; `app.current_user_id()` already requires active state
and `app.server_authorized()` in migration 0018. `synalogue_owner` has explicit
full-access policies under FORCE RLS, as elsewhere in the repo.
Guard functions `app.guard_vault_entry()`, `app.release_vault_entry_quota()`
and `app.lock_vault_entry_quota()` return trigger, are owned by
synalogue_owner, SECURITY DEFINER, SET search_path=pg_catalog,app, and are
revoked from PUBLIC. Runtime EXECUTE is allowed only for these trigger-returning
functions (not general privileged helpers). They cannot be called as ordinary
SQL functions.

Quota enforcement is in the DB, not only the HTTP store. The per-row
`guard_vault_entry()` locks and charges the ENTRY OWNER's quota, never the
editor's, so shared-editor writes are checked against the owner's quota and a
missing editor quota row cannot block them. A missing owner quota row fails
closed; `IF NOT FOUND` or NULL arithmetic must never bypass the check. The
`app.lock_vault_entry_quota()` BEFORE STATEMENT trigger remains only on vault
DELETE: it locks the actor's row when present, is a no-op when
`app.current_user_id()` is NULL, and never fails on a missing row so RLS can
return the normal zero-row/42501 result required by direct-SQL hardening tests.
Native updates take the entry row lock before the owner quota lock; parent rows
follow. Guards lock/recheck the explicit row owner as a fallback for owner-role
maintenance.

INSERT charges `octet_length(NEW.content)` (zero for folders) and UPDATE charges
the full new current bytes when content changes, while retained history stays
charged. Use numeric/non-overflowing addition for
`used_bytes + reserved_bytes + new_bytes <= quota_bytes`. A no-op charges
nothing. `release_vault_entry_quota()` releases current plus retained bytes on
delete with `GREATEST(0, used_bytes - released)` so account deletion cannot
violate `used_bytes >= 0`. Account deletion uses existing vault cascade,
history cascade, BEFORE DELETE quota release, then existing quota reset.
Quota rejection is `P0001` with fixed message `vault_storage_quota_exceeded`,
mapped to HTTP 409 in `src/platform/error.rs`. All failed changes roll back
history, quota and current bytes.

Responses are bare metadata objects for create/get/put; only list has an
envelope. `updated_at` is a PostgreSQL JSON timestamp with UTC offset (RFC3339).
Create returns Location `/api/v1/vault/entries/{id}` and ETag `"1"`.
Foreign/unknown parents or entries return 404; file-as-parent and duplicate name
409; invalid name/list parameter or malformed UUID 400; no personal vault 409;
missing auth 401; missing X-SynaLogue on writes 403. Domain errors follow existing
`{"error":"message"}`; Axum extractor rejections retain the existing plain-text
400/415 behavior. Folder size is integer 0. Cursor UUID is an ordering key,
not an existence probe. No-op save still requires the exact current If-Match.
Raw PUT ignores Content-Type but rejects non-identity Content-Encoding with 415;
to_bytes must enforce the logical cap for both declared and chunked bodies.
Download uses application/octet-stream; attachment disposition with fixed
ASCII filename download.bin + RFC5987 percent-encoded exact name; nosniff;
Cache-Control no-store (do not weaken the existing global API value);
CSP default-src 'none'; sandbox; no-referrer.

### Portable core public seam

`VaultPath::parse(&str) -> Result<VaultPath, PathError>`,
`VaultPath::as_str(&self) -> &str`, and
`validate_name(&str) -> Result<(), PathError>` preserve all accepted bytes.
`content_limit(name:&str) -> usize` for pre-read bounds and
`validate_content(name:&str, bytes:&[u8]) -> Result<(), ContentError>`;
constants `MAX_MARKDOWN_BYTES`, `MAX_ATTACHMENT_BYTES`, `MAX_NAME_BYTES`.
`ContentError::TooLarge {limit:usize,actual:usize}` maps to HTTP 413.
Public error types implement Display + Error without adding dependencies.
No serialization, databases or network dependency in this first crate.
Make the root Cargo package a workspace containing this crate, with `desktop`
excluded (it has its own workspace); keep the existing root package. CI runs
`cargo test --workspace --locked` so public seam tests cannot be skipped.

### Existing note limit correction

Migration 0021 replaces generated constraints notes_body_check,
note_proposals_body_check and note_drafts_body_check with bounds 16,777,216, and adds
the missing body bound to note_versions. Existing migration files are immutable.
The migration has no top-level BEGIN/COMMIT: the migration runner owns the
transaction boundary, matching migrations 0001–0020. Upgrade tests apply
0001–0020, insert legacy rows, then apply 0021 and verify those rows survive.

The 100,728,832-byte JSON envelope maximum (sixfold escaping of the Markdown
maximum + 64 KiB overhead) is applied AFTER route registration and only to the
body-carrying methods: POST `/notes`, PUT `/notes/{id}`,
POST `/notes/{id}/proposals`, and PUT `/drafts`. Logical byte validation remains
16 MiB. Small note control routes (leases, trash, shares, review decisions) keep
the normal 2 MiB extractor limit. `DefaultBodyLimit` is the primary mechanism;
`RequestBodyLimitLayer` is not added unless a test demonstrates a need. There
is no blanket global limit increase and no change to existing 100 MiB attachment
limits. Task 3 entry routes must stay outside this JSON envelope because raw
non-Markdown files may be 100 MiB.

Tests must cover plain and sixfold-escaped 16 MiB bodies, 16 MiB + 1 logical
rejection, envelope overflow 413, a small control route still rejecting a body
over 2 MiB, note update/version/history behavior, drafts via PUT, proposals on
an approval-required note, direct SQL CHECK boundaries on all four tables, and
server-log capture on failure. Test accounts must stay below the unrelated
PostgreSQL `jsonb` aggregate ceiling; the later note projection must address
full-body `jsonb_agg` list/version responses and idempotency response storage.

### Phase 2 note projection contract (Task 4 spec gate)

`app.notes` remains the only editable authority for native notes. A projected
`vault_entries` row is a read-only file view, never a second writable body.
`app.note_entries` maps `note_id` to the current `entry_id` (nullable), stable
`parent_id`/`name`, and the last projected note version. `app.note_projection_roots`
records the real folder used for each vault. Both mapping tables are owner-only
readable and have no runtime write grants.

Projected paths are generated migration mappings, not claims about an original
Obsidian path. Each vault gets a real folder named `SynaLogue Notes <vault_id>`
(with a deterministic numeric suffix only if a collision exists). A note file is
`<title>-<note_id>.md` when that exact UTF-8 name passes the portable name rules
and fits 255 bytes; otherwise it is `note-<note_id>.md`. No title bytes are
sanitized or truncated. The mapping is stable across title changes, trash and
restore. Existing note attachments stay in their current charged storage; Task 4
must not project them into quota-charged entry bytes. A later migration must
mark already-charged attachment bytes explicitly.

`0023_note_projection.sql` adds `vault_entries.trashed_at` (hidden from runtime
RLS), the mapping/root/audit tables, and definer functions with fixed
search_path and no PUBLIC execute. `app.project_note(note_id)` is called by a
notes AFTER INSERT/UPDATE trigger and:

- creates the mapping, root folder and an entry at `GREATEST(note.version,1)`
  for a new, restored, or migrated note (including a trashed note, with
  `trashed_at` set), so copied history versions `< note.version` cannot collide
  with the current entry version;
- updates projected content/version and `trashed_at` in the same transaction;
- copies prior `note_versions` into entry history when materializing a note
  whose current version is greater than 1;
- writes an owner-only `app.projection_write_guard` row keyed by
  `txid_current()` around its entry writes and deletes it before returning.
  `guard_vault_entry()` rejects direct raw updates of projected entries,
  forged version >1 inserts, and direct `trashed_at` changes unless that marker
  exists. `synalogue_app` cannot insert the marker, so a user-settable GUC
  cannot bypass the guard;
- propagates quota failures so the note INSERT/UPDATE rolls back atomically
  with its projection (HTTP 409). It never silently leaves a stale/missing
  projection while accepting the note write. A missing projection root is
  recreated and the mapping parent repaired on the next note write.

The raw content API checks the mapping and returns 409 for a projected note,
so callers use note semantics rather than bypassing leases/approvals. A notes
BEFORE DELETE trigger deletes the projected entry and lets quota release run;
the mapping then cascades with the note. Trashing hides the entry through RLS
and keeps its bytes/history charged; restoring clears `trashed_at` and projects
the current note again. Permanent note deletion releases the projection quota.

Quota reconciliation for existing notes is explicit and audited:

- `app.projection_backfill_state` is an owner-only, single-row migration guard.
  While present, entry guards skip quota charging but still enforce structure,
  versions and history. It is not writable by `synalogue_app` and is deleted
  before the migration commits.
- Every note is projected, including trashed notes (with `trashed_at` set and
  hidden by runtime RLS), so restore never needs a quota increase and permanent
  deletion can release exactly the stored bytes. Prior `note_versions` below
  the current note version are copied into entry history. Existing attachment
  bytes are excluded because they are already charged.
- One quota statement then adds projected current + prior-version bytes for all
  notes (including trash) to `used_bytes`. If existing quota cannot hold current
  used + reserved + projected bytes, `quota_bytes` is raised only to that
  required amount (capped at bigint max). `app.note_projection_quota_audit`
  records old/new quota, old/new used, and projected bytes per affected user.
  Existing users are neither double-charged nor blocked by the migration.
- New note writes after migration charge through the normal entry guards. The
  full-body `jsonb_agg` paths (`list_notes`, `list_versions`, `list_drafts`,
  `list_proposals`) and `note_idempotency_keys.response_body` must be changed
  or bounded before multiple 16 MiB notes can exceed PostgreSQL's per-value
  jsonb ceiling. `note_idempotency_keys.response_body` stores one note response
  (at most 16 MiB plus metadata), so it remains below that ceiling; the
  multi-note list aggregates were the unbounded case and now fetch rows
  individually.

Task 4 implementation must preserve all note API leases, idempotency,
approvals, shares and agent restrictions. Direct SQL note writes must project
through the same trigger. The web/editor portion remains blocked until Gemini
hands over the named files; server/desktop work can proceed independently.
Required tests include create/save/proposal/restore/trash/permanent-delete
projection, direct SQL note writes, stable paths/collisions, quota audit and
no-double-charge behavior, read-only projected raw writes, recursive desktop
file/attachment scans, and dirty local-base conflicts.

### Phase 3 revision store and credential contract (Task 5 spec gate)

`src/modules/couchdb` owns protocol representations; it must not become a
second file/edit authority. PostgreSQL tables are keyed by `vault_id` and use
the existing personal-vault ownership rules. Every revision write is scoped to
one vault and one authenticated principal.

Schema for `0024_couch_revisions.sql`:

- `app.couch_databases`: `vault_id` PK/FK to `vaults(id,owner_user_id)`,
  `owner_id`, `db_name` unique, `created_at`. `db_name` is a generated opaque
  name, never a user-supplied path.
- `app.couch_sequences`: `vault_id` PK, `next_seq bigint NOT NULL DEFAULT 1`.
  A revision write locks/increments this row and assigns `local_seq` in commit
  order. Sequence values are per vault, monotonic and never reused.
- `app.couch_documents`: `(vault_id, doc_id)` PK, `winner_rev`, `winner_depth`,
  `deleted`, `updated_at`. This is a derived cache, not the authority for
  conflicts; it may be rebuilt from revisions.
- `app.couch_revisions`: `(vault_id, doc_id, rev)` PK, `parent_rev` nullable,
  `depth integer >= 1`, `body jsonb NULL` for ancestor stubs, `deleted boolean`,
  `local_seq bigint`, `created_at`. `rev` is `<generation>-<32 lowercase hex>`;
  `(vault_id, local_seq)` is unique. Parent references use the same vault/doc.
  Bodies are JSONB protocol payloads, not raw file bytes; the codec/projection
  layers own conversion to `vault_entries`.
- `app.couch_local_docs`: `(vault_id, doc_id)` PK, `body jsonb NOT NULL`,
  `updated_at`. `_local/*` checkpoints never appear in `_changes` and are not
  replicated as normal documents.

Winner/conflict rules: the deterministic winner is the greatest `depth`, then
the lexicographically greatest `rev`, including a deleted leaf when it wins.
This is only CouchDB protocol metadata; it is never presented as the user's
merge winner. All leaves and ancestor stubs are retained. `_revs_diff` reports
missing revisions and `possible_ancestors`; `_bulk_docs` with `new_edits=false`
inserts supplied `_revisions` history idempotently, creating stubs for holes,
and never rewrites an existing revision. `new_edits=true` assigns a new
generation/hash under the vault sequence lock and uses the current winner as
parent. Deleted leaves are tombstones, not resurrection candidates.

`_changes` returns one row per changed document at its greatest `local_seq`,
ordered by that sequence, with `last_seq` suitable for restart. `since` is
vault-scoped. `_all_docs`/`_bulk_get`/`open_revs` must preserve per-document
errors and must not leak another vault/user. `_local` reads/writes are durable
checkpoints and are excluded from normal replication.

`0025_sync_credentials.sql` adds `app.sync_credentials`:
`id uuid PK`, `user_id`, `vault_id`, `label`, `token_hash bytea UNIQUE`,
`prefix text`, `created_at`, `last_used_at`, `revoked_at`, with composite
vault/owner FK and a unique `(vault_id, prefix)`. The plaintext token is
returned once as `sls_<prefix>_<secret>`; only SHA-256 is stored. Credentials
are independently revocable, scoped to one personal vault, and never reuse a
web/admin password or session. Suspension, vault deletion, or revocation denies
the next use. Logs contain only the prefix/id, never the token or hash.

Credential authentication resolves the token hash to an active user and owned
vault, then sets `app.user_id` and `app.sync_vault_id` for the transaction.
RLS on revision/local/document tables requires both `owner_id =
app.current_user_id()` and `vault_id = app.sync_vault_id()`; missing/foreign
context returns no rows or 42501. `app.current_user_id()` still requires the
server secret and active account. Native web/session routes do not gain access
to the sync-only GUC or credential tables.

Tests must cover: revision parsing/rejection, branching and deterministic
winners, deleted leaves, ancestor stubs, missing parents, idempotent duplicate
imports, `new_edits=false` history, commit-order/restart `_changes`, local
checkpoints, cross-vault/user denial, token one-time display/hash-only storage,
revocation/suspension/deletion denial, and no credential material in logs.
The store is not a CouchDB HTTP adapter; Task 6 owns protocol endpoints and
Task 7 owns the actual LiveSync codec/client.

## 3. Alternatives

- Keep real CouchDB and mirror notes into PostgreSQL: rejected by the agreed
  single-server-authority requirement and cross-store failure/permission risks.
- Flat text notes, sanitized filenames, folder-as-note placeholders: rejected
  because they lose original paths/bytes and confuse real folders with pages.
- JSON document CRUD called CouchDB compatibility: rejected; revision trees,
  checkpoints, conflicts and durable change feeds are required.
- Reimplement all CouchDB administrative/clustering features: not the target.
  The acceptance surface is the pinned Self-hosted LiveSync capabilities.
- Automatically upgrade every client or convert the existing remote: rejected;
  source comparisons do not prove the user's existing data/settings compatible.

## 4. Detailed implementation and gates

Phase-1 exact changes:

| File | Responsibility |
| --- | --- |
| `crates/synalogue-vault-core/Cargo.toml` | Dependency-free portable crate. |
| `crates/synalogue-vault-core/src/lib.rs` | Re-export public paths and limits. |
| `crates/synalogue-vault-core/src/path.rs` | Exact relative path/name validation. |
| `crates/synalogue-vault-core/src/content.rs` | Logical file byte limits. |
| `crates/synalogue-vault-core/tests/paths.rs` | Public path cases and limits. |
| `crates/synalogue-vault-core/tests/content.rs` | Exact byte boundaries. |
| `Cargo.toml`, `Cargo.lock` | Server path dependency, no unrelated upgrades. |
| `.github/workflows/ci.yml` | Include portable crate tests via --workspace, then isolated HTTP suites as they are implemented. |
| `src/modules/documents/notes.rs` | Shared 16 MiB constant. |
| `src/modules/documents/mod.rs` | Body-only JSON sub-router; merge entry routes outside that envelope. |
| `migrations/0021_note_body_limits.sql` | Forward-only body constraints, runner-owned transaction. |
| `src/platform/error.rs` | Map fixed `vault_storage_quota_exceeded` P0001 to HTTP 409. |
| `tests/note-limits.sh`, `tests/note-limits.py` | Isolated legacy note/draft/proposal JSON and SQL boundary regressions, independent of the new entries API. |
| `migrations/0022_vault_entries.sql` | Entries/history/guards/quota/RLS. |
| `src/modules/documents/entries/mod.rs` | Routes and request/response types. |
| `src/modules/documents/entries/store.rs` | Authenticated entry SQL operations. |
| `src/modules/documents/entries/content.rs` | Raw body, ETags, safe download. |
| `src/modules/documents/attachments.rs` | Expose existing RFC5987 encoder within documents; raw download preserves the exact UTF-8 name with a fixed safe ASCII fallback. |
| `tests/vault-files.sh` | Isolated DB/bootstrap/HTTP behavior tests, random loopback port. |
| `tests/vault-files.py` | Synthetic fixtures and HTTP assertions via stdlib. |
| `.github/workflows/ci.yml` | Run isolated file contract suite. |
| `docs/superpowers/plans/2026-12-22-livesync-implementation.md` | Whole-project checklist and evidence. |

Test seams: portable public crate; authenticated native HTTP API; PostgreSQL
RLS/constraint boundary; real pinned LiveSync/PouchDB replication (later).
Never use production data as a fixture. Existing shell suites use ephemeral
Docker PostgreSQL; new suites must use random free ports, no fixed container
names, and destroy only the containers/PIDs they themselves created.

Commands: `cargo fmt --all --check`; `cargo clippy --workspace --locked`;
`cargo test --workspace --locked`; `cargo test --manifest-path crates/synalogue-vault-core/Cargo.toml`;
`bash tests/note-limits.sh`; `bash tests/vault-files.sh`; existing CI scripts
after local dependency setup. Desktop later:
`cargo test --manifest-path desktop/Cargo.toml -p synalogue-client-core --locked`.
Web later: `(cd web && npm ci --no-audit --no-fund && npm run build)`,
then existing Playwright tests on an isolated server.

Migration/rollback: phase 1 is additive except forward limit increases. Test
both old data and a fresh schema. Do not deploy or run new migrations on 101.
An older binary's 512 KiB validation is not a safe post-write rollback once
larger notes exist; release gating must name a compatible rollback binary.
No destructive down migrations, DB restore, or background retention activation.

Deferred gates: phases 2-8 require their detailed protocol/codec/UI contracts
and actual interop evidence before implementation/compatibility claims. Empty
folder replication is not assumed to exist in upstream LiveSync; preserve
native folders and report any upstream representation limitations explicitly.
