# SynaLogue production deployment

This directory contains the service units and configuration examples for the
production host (`192.168.1.101`). Build, test, and package on
`192.168.1.168`; install the released artifact on 101 without rebuilding it.

The app binds to loopback only. Public access is provided by the existing
Cloudflare Tunnel route:

```
synalogue.pyochang.online -> http://127.0.0.1:39743
```

Cloudflare terminates HTTPS. The tunnel and DNS route are managed remotely;
this deployment does not change nginx, router ports, or the `cloudflared`
service. OAuth is disabled.

## Installed layout

- `/home1/synalogue/releases/<version>/`: immutable release contents
- `/home1/synalogue/current`: symlink to the active release
- `/home1/synalogue/config/`: `app.env`, `postgres.env`, `backup.env`, and initial operator credentials
- `/home1/synalogue/data/`: writable application data (reserved for future file storage)
- `/home1/synalogue/postgres/`: PostgreSQL data, including `app.team_files` attachment bytes
- `/home1/synalogue/bin/pg_dump`: container-aware wrapper used by `scripts/backup.py`
- `/srv/nas/wd-1tb/service-backups/synalogue`: daily backup sets

The web service listens on `127.0.0.1:39743`; PostgreSQL listens on
`127.0.0.1:55432`. The public URL is
`https://synalogue.pyochang.online`. `SYNALOGUE_PUBLIC_ORIGIN` must exactly
match that browser origin so WebSocket upgrades are accepted, and
`SYNALOGUE_COOKIE_SECURE=1` is required. OAuth is disabled by leaving all OAuth
variables unset. `synalogue.service` also explicitly unsets them.

## Release build on 168

Run the full isolated test suite on a clean checkout of the release commit,
then package that same commit:

```sh
scripts/package-release.sh v0.1.0 /tmp/opencode/synalogue-v0.1.0
```

The output directory contains a Linux x86-64 tarball, its SHA-256 checksum,
and `BUILD-PROVENANCE.txt`. Publish all three as GitHub Release assets. The
tarball includes the binary, `web/dist`, migrations, backup/retention scripts,
these deployment files, and an internal checksum manifest.

## First install on 101

1. Create the `synalogue` system user and the directories above. Keep
   configuration root-owned; give the service user read access only to
   `app.env`, and write access only to `data`.
2. Copy `postgres.env.example` to `config/postgres.env` (mode `0600`) and
   replace its password. Create the container with the local image
   `postgres:18.7-alpine`:

   ```sh
   docker create --name synalogue-postgres \
     --env-file /home1/synalogue/config/postgres.env \
     --publish 127.0.0.1:55432:5432 \
     --volume /home1/synalogue/postgres:/var/lib/postgresql/data \
     postgres:18.7-alpine
   ```

   Start it through `synalogue-postgres.service`, not a restart policy. The
   unit attaches to the container and restarts it if it exits.
3. Create the database roles from `bootstrap-roles.sql`, passing a random
   `app_password` as a psql variable:

   ```sh
   docker exec -i -u postgres synalogue-postgres \
     psql -XqAt -v ON_ERROR_STOP=1 -v app_password="$APP_DB_PASSWORD" \
     -d synalogue -f - < deploy/bootstrap-roles.sql
   ```

   This creates `synalogue_owner` (`NOLOGIN`), `synalogue_app` (`LOGIN`,
   `NOBYPASSRLS`), and `synalogue_maintenance` (`LOGIN`, `BYPASSRLS`). Apply
   every `migrations/*.sql` in order as `synalogue_owner`, each in one
   transaction, then apply `bootstrap-maintenance.sql` to grant the retention
   role only the tables it needs.
4. Generate a fresh 32-byte-or-longer server secret. Put it in `app.env` and
   register the same value as `synalogue_owner` with
   `app.set_server_secret(...)`. Never reuse a test secret.
5. Copy `app.env.example` to `config/app.env`, set the app database password,
   server secret, and `SYNALOGUE_ADDR=127.0.0.1:39743`. Set
   `SYNALOGUE_PUBLIC_ORIGIN=https://synalogue.pyochang.online` and
   `SYNALOGUE_COOKIE_SECURE=1`. Do not set any OAuth variable.
6. Install the units from this directory into `/etc/systemd/system`, install
   `pg_dump` and `pg_restore` as `/home1/synalogue/bin/pg_dump` and
   `/home1/synalogue/bin/pg_restore` (mode `0755`), and create
   `config/backup.env` from the example. Enable
   `synalogue-postgres.service`, `synalogue.service`,
   `synalogue-backup.timer`, and `synalogue-retention.timer`.
7. Create the initial operator. Generate a one-time code and run
   `bootstrap-operator.sql` with `psql -v invite_code=...`:

   ```sh
   docker exec -i -u postgres synalogue-postgres \
     psql -XqAt -v ON_ERROR_STOP=1 -v invite_code="$INVITE_CODE" \
     -d synalogue -f - < deploy/bootstrap-operator.sql
   ```

   Call the signup API with that code, then set `operator=true` as
   `synalogue_owner`, generate a fresh Base32 TOTP secret, add
   `SYNALOGUE_TOTP_<uuid-without-dashes>` to `app.env`, and restart the app.
   Store the initial credentials in a root-only file.
8. Verify `/api/v1/oauth/providers` returns `[]`, log in, complete TOTP
   step-up, call `/api/v1/probe/operator`, verify an authenticated WebSocket
   upgrade through the public URL, and run one backup and retention pass.

## Access and verification

Open `https://synalogue.pyochang.online`. The initial operator credentials and
TOTP secret are in `/home1/synalogue/config/initial-operator.txt` (mode
`0600`).

For direct loopback checks, forward the port over SSH:

```sh
ssh -L 39743:127.0.0.1:39743 root@192.168.1.101
```

Then open `http://127.0.0.1:39743`. The production app expects the public
HTTPS origin for WebSocket, so use the public URL for end-to-end browser
checks.

Useful target checks:

```sh
systemctl status synalogue synalogue-postgres synalogue-backup.timer synalogue-retention.timer
curl -fsS https://synalogue.pyochang.online/api/v1/oauth/providers
journalctl -u synalogue -b --no-pager
```

## Update and rollback

Extract a new release into `releases/<version>` and verify its checksum and
`BUILD-PROVENANCE.txt`. Keep the previous release directory. There is no
automatic migration runner and no applied-migration table: compare
`migrations/` with the previous release and apply each new file yourself.

When the release adds migrations:

1. Take a dedicated pre-update dump. Do not rely on `scripts/backup.py` here:
   it does nothing when a set already exists for the same UTC date, and the
   daily timer later replaces the only retained set.

   ```sh
   findmnt --target /srv/nas/wd-1tb   # confirm the backup disk is mounted
   dir=/srv/nas/wd-1tb/service-backups/synalogue-pre-<version>
   install -d -m 0700 "$dir"
   (umask 077; docker exec -u postgres synalogue-postgres \
     pg_dump -Fc -d synalogue > "$dir/synalogue.dump")
   docker exec -i -u postgres synalogue-postgres \
     pg_restore --list < "$dir/synalogue.dump" > /dev/null
   ```

2. Stop `synalogue.service`.
3. Apply each new migration in order, one transaction per file, stopping at the
   first error:

   ```sh
   docker exec -i -u postgres synalogue-postgres \
     psql -X -v ON_ERROR_STOP=1 --single-transaction -d synalogue \
     -c 'SET ROLE synalogue_owner' -f - < migrations/<file>.sql
   ```

4. Atomically repoint `current` and start `synalogue.service`.

A release without migrations only needs the repoint and a restart.

To roll back code, repoint `current` to the previous directory and restart the
service. Database changes are forward-only; do not restore a backup
automatically during a code rollback.

### v0.11.1

- New migrations: `0033_authz_fixes.sql`, then `0034_couch_projection_sweep.sql`.
  Without 0033 agent authentication fails.
- 0033 permanently deletes the avatar and preferences, and clears the bio, of
  accounts that are already deleted.
- OAuth grants older than one day cannot be narrowed retroactively. Revoke
  agent tokens after the update so agents consent again.
- Listing and reading notes now requires the `notes:write` agent scope.
- A rollback to v0.11.0 issues agent tokens without the consented scope limit.
  Revoke agent tokens after rolling back and again after re-applying v0.11.1.

## Backup and restore

`synalogue-backup.timer` runs `scripts/backup.py --keep-days 1 --validate-dump`
daily at 03:40 UTC (12:40 KST) with a random delay. `backup.env` supplies the
`synalogue` database name; the `pg_dump` wrapper adds the container-local
socket and `postgres` user. It writes a custom-format `pg_dump`, verifies that
`pg_restore --list` can read the staged dump, then writes the checksum and
manifest. Only after those checks pass does it publish
the set and remove older recovery points, keeping one latest validated set as
required by host policy (superseding the older seven-day project default).
Attachments are stored as `bytea` in `app.team_files`, so the same dump
contains the database and attachment bytes at one recovery point. The backup
service runs as root because it uses the Docker socket and a root-only NAS
directory; the app role has no access to the backup path.

`synalogue-retention.timer` runs `scripts/retention.sql` daily at 04:10 UTC as
the `synalogue_maintenance` role. It removes expired trash, drafts, audit rows, and
sessions according to the retention policy.

Validate a set with `sha256sum -c SHA256SUMS`, `pg_restore --list`, and a
restore into a temporary database. Do not restore over the live database as a
routine verification step.