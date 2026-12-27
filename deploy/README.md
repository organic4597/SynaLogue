# SynaLogue production deployment

This directory contains the service units and configuration examples for the
production host (`192.168.1.101`). Develop and test on `192.168.1.168`; GitHub
CI builds the release package from the tested `main` commit; 101 installs that
artifact without rebuilding it.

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

## Release build

The `Release` workflow (`.github/workflows/release.yml`) is dispatched on
`main` with the version and the full commit hash; see `CONTRIBUTING.md`. It
refuses unless that commit is the head of `main`, CI passed for it on `main`,
and the tag is unused. It runs `scripts/package-release.sh`, checks that the
binary links on Debian 13, and publishes the tarball, `SHA256SUMS` and
`BUILD-PROVENANCE.txt` under an annotated tag. Pull requests that change the
packaging run the build without publishing.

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

## Install from a downloaded release (on another host)

The sections above and `scripts/deploy.py` describe the maintainer's host
(`192.168.1.101`). Elsewhere, install a release by hand as follows. The
commands run as root and keep the `/home1/synalogue` layout, because the unit
files use it.

Requirements: x86-64 Linux with systemd and glibc 2.34 or later (Debian 12,
Ubuntu 22.04, RHEL 9 or newer), Docker, Python 3, `openssl`, `curl`, and an
HTTPS reverse proxy on your own domain.

1. Download and verify the three release assets in an empty directory:

   ```sh
   VERSION=vX.Y.Z
   mkdir synalogue-download && cd synalogue-download
   for f in "synalogue-$VERSION-linux-x86_64.tar.gz" BUILD-PROVENANCE.txt SHA256SUMS; do
     curl -fLO "https://github.com/organic4597/SynaLogue/releases/download/$VERSION/$f"
   done
   sha256sum -c SHA256SUMS
   ```

2. Create the service user and install the files:

   ```sh
   useradd --system --no-create-home --shell /usr/sbin/nologin synalogue
   install -d -m 0755 /home1/synalogue /home1/synalogue/releases /home1/synalogue/bin
   install -d -m 0750 -g synalogue /home1/synalogue/config
   install -d -m 0750 -o synalogue -g synalogue /home1/synalogue/data
   install -d -m 0700 /home1/synalogue/postgres
   tar -xzf "synalogue-$VERSION-linux-x86_64.tar.gz"
   (cd synalogue && sha256sum -c --quiet SHA256SUMS)
   mv synalogue "/home1/synalogue/releases/$VERSION"
   chown -R root:synalogue "/home1/synalogue/releases/$VERSION"
   chmod -R u=rwX,g=rX,o= "/home1/synalogue/releases/$VERSION"
   ln -s "releases/$VERSION" /home1/synalogue/current
   cd /home1/synalogue/current
   install -m 0755 deploy/pg_dump deploy/pg_restore /home1/synalogue/bin/
   install -m 0600 deploy/postgres.env.example /home1/synalogue/config/postgres.env
   install -m 0640 -g synalogue deploy/app.env.example /home1/synalogue/config/app.env
   install -m 0600 deploy/backup.env.example /home1/synalogue/config/backup.env
   ```

3. Choose where backups go (preferably another disk), and install the units:

   ```sh
   BACKUP_DIR=/srv/backup/synalogue   # its parent must exist
   install -d -m 0700 "$BACKUP_DIR"
   cp deploy/*.service deploy/*.timer /etc/systemd/system/
   sed -i "s#/srv/nas/wd-1tb/service-backups/synalogue#$BACKUP_DIR#g; s#^RequiresMountsFor=.*#RequiresMountsFor=$BACKUP_DIR#" \
     /etc/systemd/system/synalogue-backup.service
   systemctl daemon-reload
   ```

4. Create the database. Put a random password in `config/postgres.env` first.

   ```sh
   sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" /home1/synalogue/config/postgres.env
   docker pull postgres:18.7-alpine
   docker create --name synalogue-postgres \
     --env-file /home1/synalogue/config/postgres.env \
     --publish 127.0.0.1:55432:5432 \
     --volume /home1/synalogue/postgres:/var/lib/postgresql/data \
     postgres:18.7-alpine
   systemctl enable --now synalogue-postgres
   until docker exec synalogue-postgres pg_isready -h 127.0.0.1 -d synalogue; do sleep 1; done

   psql_db() { docker exec -i -u postgres synalogue-postgres psql -XqAt -v ON_ERROR_STOP=1 -d synalogue "$@"; }
   APP_DB_PASSWORD=$(openssl rand -hex 24)
   SERVER_SECRET=$(openssl rand -hex 32)
   psql_db -v app_password="$APP_DB_PASSWORD" -f - < deploy/bootstrap-roles.sql
   for f in migrations/*.sql; do
     psql_db -1 -c 'SET ROLE synalogue_owner' -f - < "$f" || break
   done
   psql_db -f - < deploy/bootstrap-maintenance.sql
   psql_db -c "SET ROLE synalogue_owner; SELECT app.set_server_secret('$SERVER_SECRET')"
   ```

5. Configure and start the app. `DOMAIN` is the name people type in the browser.

   ```sh
   DOMAIN=notes.example.org
   sed -i "s#REPLACE_ME@#$APP_DB_PASSWORD@#; s#REPLACE_WITH_64_HEX_CHARACTERS#$SERVER_SECRET#; s#^SYNALOGUE_PUBLIC_ORIGIN=.*#SYNALOGUE_PUBLIC_ORIGIN=https://$DOMAIN#" \
     /home1/synalogue/config/app.env
   systemctl enable --now synalogue synalogue-backup.timer synalogue-retention.timer
   ```

6. Point your HTTPS reverse proxy for that domain at `127.0.0.1:39743`. It must
   pass WebSocket upgrades and allow request bodies of 100 MiB.

7. Create the first account: make a one-time invite, then sign up with it in
   the web UI within a day.

   ```sh
   INVITE_CODE=$(openssl rand -hex 16); echo "$INVITE_CODE"
   psql_db -v invite_code="$INVITE_CODE" -f - < deploy/bootstrap-operator.sql
   ```

   Making that account an operator is step 7 of the first-install section above.

8. Run one backup and check that it succeeded:
   `systemctl start synalogue-backup && systemctl status synalogue-backup`.

### Updating such an install

`scripts/deploy.py` does not work outside the maintainer's host. To update:

1. Run a backup (step 8) and keep the old release directory.
2. Download, verify and unpack the new release as in steps 1 and 2, up to the
   `chmod`. Do not move the `current` link yet.
3. List the new migrations:
   `diff <(ls /home1/synalogue/current/migrations) <(ls /home1/synalogue/releases/$VERSION/migrations)`.
   Read them and the release notes.
4. `systemctl stop synalogue`, apply only the new files, in order, with the
   `psql_db` command from step 4 (one `-1` transaction each), then
   `ln -sfn "releases/$VERSION" /home1/synalogue/current` and
   `systemctl start synalogue`.

Migrations are forward-only. Repointing `current` rolls back the code, not the
database.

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

Run as root on 101 (`python3 -I` keeps the download directory off the import
path):

```sh
python3 -I /home1/synalogue/current/scripts/deploy.py vX.Y.Z --dry-run
python3 -I /home1/synalogue/current/scripts/deploy.py vX.Y.Z
```

The installed release's script deploys the next one. If the installed release
has no `scripts/deploy.py` yet, copy the script from a checkout of `main` into
an empty root-only directory and run it from there.

In order, the script:

1. checks the host, the WD mount and free space, and takes a lock;
2. creates a new backup set, even if today already has one;
3. restores that dump into a temporary database, compares RLS flags, policies
   and per-table row counts and digests with the dump's snapshot, and drops it;
4. downloads the release and checks asset digests, `SHA256SUMS`, provenance,
   that the tag's commit is on `main` and passed CI there, and every file in the
   package;
5. with `--dry-run`, stops here (the new backup set stays, nothing is removed);
6. installs `releases/<version>` (`root:synalogue`, 0750/0640);
7. stops with exit code 3 if there are new migrations, or if a released one was
   changed or removed;
8. repoints `current`, restarts, and checks the service, local and public URLs
   and the log;
9. on failure repoints to the previous release and restarts (code only);
10. on success removes older `synalogue-backup-v1-*` sets. Other files in the
    backup directory are never touched.

Changed unit files are only reported; install them by hand. Keep previous
release directories.

### Migrations

Database changes are forward-only and there is no applied-migration table.
When the script stops, a person reads the new files and the release notes and
decides. Then rerun with exactly the listed files:

```sh
... deploy.py vX.Y.Z --apply-migrations 0036_a.sql,0037_b.sql
```

The service is stopped, each file runs in one transaction as
`synalogue_owner`, then the switch happens. If a later step fails the code is
rolled back but the database is not; after fixing the cause, rerun with
`--migrations-already-applied` naming the same files. Do not restore a backup
automatically during a code rollback.

### SynaLogue account sign-in

- New migration: `0040_central_login.sql`. **Apply it before starting the new
  binary**; every sign-in check calls a function it creates.
- Updating changes nothing for users. Sign-in stays as it was until the server
  owner registers (see below).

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

## SynaLogue account sign-in (optional)

A server can let people sign in with a SynaLogue account from the central
service (`https://synalogue.site` unless you choose another). It is off until
you register from the terminal. The central service is not open to the public
yet, so there is nothing to register with for now.

**Before registering**, the server must be running and reachable over HTTPS at
`SYNALOGUE_PUBLIC_ORIGIN`, and allowed to make outbound HTTPS requests to the
central service. Then, as root:

```sh
/home1/synalogue/current/synalogue central register --name "My server"
```

Open the printed link, compare the code, and approve. If the command is
interrupted, run it again. It reads `/home1/synalogue/config/app.env`
(`SYNALOGUE_ENV_FILE` names another file).

- On a server with no users, only SynaLogue sign-in is offered, and the owner's
  first sign-in makes them the operator. The operator screens still need a
  `SYNALOGUE_TOTP_<uuid-without-dashes>` line in `app.env`; `central status`
  prints the name to add.
- On a server with users, both ways work. Each person signs in as before and
  links their account under Settings. Their documents, agents and LiveSync
  devices stay. New people join with a SynaLogue account. When everyone is
  linked, `central mode central` turns the old sign-in off; `central mode local`
  turns it back on.
- Join conditions (rules, password, questions, approval, member limit),
  applications and bans are on the operator screen.

| Command (`synalogue central …`) | Use |
| --- | --- |
| `status` | Registration state, last successful check, what is left to do |
| `check` | Ask the central service now instead of waiting up to five minutes |
| `mode local\|transition\|central` | Which sign-in is offered |
| `address https://…` | Move to another domain, then update `app.env` and restart |
| `rotate-key`, `new-secret` | Replace the server key or the sign-in secret |
| `recover-key` | The key file is lost; needs approval from the central service |
| `reapply` | Ask again after a rejection |
| `emergency-link <user>` | One-time, ten-minute sign-in link when the central service is down |
| `relink <user> <account-id> [--disconnect]` | Attach a user to another SynaLogue account |
| `export <new-folder>` | Write documents, files and conversations to a folder |
| `unregister` | Leave the central service for good; no data is deleted |

What to expect:

- A linked user who is disabled or deleted centrally, or banned here, loses web,
  app, agent, download and LiveSync access within about five minutes. A password
  change or "sign out everywhere" on the central account ends their sessions.
- If the central service cannot be reached, signed-in users keep working for
  seven days. No new SynaLogue sign-ins are possible meanwhile; use
  `emergency-link` if the owner is signed out. An emergency sign-in is under the
  same seven-day limit.
- If the central service suspends or removes the server, the web screens show
  the date on which use ends. Export what you need.
- The server key and sign-in secret are files in `SYNALOGUE_CENTRAL_DIR`
  (default `/home1/synalogue/data/central`), readable only by the service user.
  They are not in the database or its backups. If they are lost, use
  `recover-key` and `new-secret`.
- Behind a proxy on the same host, wrong entry passwords are counted per visitor
  using the last `X-Forwarded-For` entry. Set `SYNALOGUE_CLIENT_IP_HEADER` (for
  example `cf-connecting-ip` behind Cloudflare Tunnel) if your proxy reports the
  visitor elsewhere.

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