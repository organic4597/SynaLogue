# LiveSync Compatibility Cutover & Rollback Runbook

> **Operational Safety Notice**: Do NOT execute any production cutover, database migration,
> real-vault write, or automated 30-day retention purge without explicit operator approval.

## 1. Prerequisites & Security Hygiene
- Verify all CI gates pass (`cargo fmt --all --check`, `cargo clippy --workspace --locked`,
  `cargo test --workspace --locked`, desktop workspace tests, and all `tests/*.sh` suites).
- Never use `/tmp/opencode/synalogue-import` or any prior ad-hoc export as a migration source.
- Pass all source/target credentials exclusively via environment variables (`--source-*-env`,
  `--target-*-env`). Never pass passwords or `sls_...` sync tokens on CLI argv or log files.
- Ensure `SYNALOGUE_COUCH_ADDR` binds loopback-only (`127.0.0.1:<port>`) behind reverse-proxy TLS,
  and `SYNALOGUE_COUCH_ORIGINS` lists exact allowed origins without `*`.

## 2. Read-Only Preflight Inventory (Zero Source Writes)
Run `scripts/livesync-preflight.py --mode inventory` against the authoritative source CouchDB:

```bash
export SRC_USER=... SRC_PASS=...
python3 scripts/livesync-preflight.py \
  --mode inventory \
  --source-url https://<source-couch-host> \
  --source-db <source_db_name> \
  --source-user-env SRC_USER \
  --source-pass-env SRC_PASS \
  --report /var/tmp/livesync-inventory.json
```

Review `/var/tmp/livesync-inventory.json` before any cutover:
- Confirm `verified_active_entries` and `verified_logical_bytes` fit within target vault quota.
- Inspect every item in `issues`:
  - `encrypted`: Unsupported in Phase 1–8; requires user decision (decrypt at source or exclude).
  - `legacy_inline` (`type=notes`): Explicitly reported; never auto-converted without review.
  - `missing_chunks` / `oversize`: Resolve at source before cutover.
  - `deleted_tombstone`: Excluded from import and never resurrected.

## 3. Staged Cutover Preserving Post-Switch Writes
1. **Take a verified PostgreSQL backup** using `scripts/backup.py` before applying new migrations.
2. **Deploy the LiveSync-capable release binary** and apply additive migrations (`0021`–`0027`,
   renumbered cleanly on release branch) as `synalogue_owner`.
3. **Provision a scoped per-vault sync credential** (`POST /api/v1/me/sync-credentials`) for the
   target personal vault. Store the one-time `sls_...` token securely in the operator env var only.
4. **Run resumable verified import**:
   ```bash
   export DST_TOKEN=sls_...
   python3 scripts/livesync-preflight.py \
     --mode import \
     --source-url https://<source-couch-host> \
     --source-db <source_db_name> \
     --source-user-env SRC_USER \
     --source-pass-env SRC_PASS \
     --target-url http://127.0.0.1:<couch_port> \
     --target-db <target_db_name> \
     --target-token-env DST_TOKEN \
     --checkpoint-db /var/tmp/livesync-import-checkpoint.db \
     --report /var/tmp/livesync-import-report.json
   ```
   If interrupted, re-run the identical command; completed SHA-256-verified documents are skipped.
5. **Freeze source writes** (pause old LiveSync remote on client devices), then run one final
   incremental `import` pass to capture any tail edits made during the initial copy.
6. **Point pinned clients (Windows 1.0.42, iOS 1.0.56, macOS 1.0.57, SynaLogue Desktop)** to
   the SynaLogue CouchDB gateway URL with the scoped `sls_...` credential and verify initial
   `_changes` convergence on one test device before switching remaining devices.

## 4. Rollback Plan (Preserving Post-Switch Writes)
- **Compatible rollback binary caveat**: Once any Markdown note exceeding 512 KiB (up to 16 MiB)
  has been written, rolling back to a pre-Task-2 binary (which enforced a 512 KiB limit) will
  reject edits to those notes. Always designate a rollback binary that includes the 16 MiB limit
  (or verify `max(octet_length(body)) <= 524288` before rolling back to an older binary).
- **Preserving post-switch writes**:
  1. Do NOT run destructive down-migrations or overwrite PostgreSQL with a pre-cutover snapshot
     if users have written new edits post-switch.
  2. Export all post-switch revisions from `app.couch_revisions` / `app.notes` via the CouchDB
     `_changes` feed (using `scripts/livesync-preflight.py --mode import` in reverse or standard
     CouchDB replication) back to the standby CouchDB target before pointing clients back.
  3. Revoke the temporary `sls_...` credential (`DELETE /api/v1/me/sync-credentials/{id}`) once
     clients have been repointed.

## 5. Retention Activation Gate (30-Day Trash Purge)
- Migration `0027_entry_lifecycle.sql` installs `app.purge_expired_vault_entries()` with
  `EXECUTE` restricted to `synalogue_owner` and does **NOT** schedule automatic background purges.
- Automated 30-day retention execution must remain **disabled** until a separate operator approval
  confirms backup/restore drills and retention alert monitoring are live.
