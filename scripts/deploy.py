#!/usr/bin/env python3
"""Deploy a published SynaLogue release on the production host (192.168.1.101).

    python3 -I scripts/deploy.py vX.Y.Z --dry-run   # backup + restore check + verify
    python3 -I scripts/deploy.py vX.Y.Z             # the above, then switch

Order: fresh backup on the WD disk, restore of that dump into a temporary
database, download and provenance check, install, migrations (only when named),
symlink switch, health checks, code-only rollback on failure, and finally
removal of older daily backup sets. See deploy/README.md.
"""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

REPO = "organic4597/SynaLogue"
VERSION_RE = re.compile(r"v[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?")
ASSET_EXTRA = ("BUILD-PROVENANCE.txt", "SHA256SUMS")
EXIT_MIGRATIONS = 3

# The same checks as tests/restore.sh: RLS flags, policies, and per-table row
# count and content digest.
MANIFEST_SQL = r"""
SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class
 WHERE relnamespace='app'::regnamespace AND relkind='r' ORDER BY relname;
SELECT tablename,policyname,roles,cmd,qual,with_check FROM pg_policies
 WHERE schemaname='app' ORDER BY tablename,policyname;
SELECT format('SELECT %L, count(*), sha256(convert_to(coalesce(string_agg(h,'' '' ORDER BY h),''''),''UTF8'')) FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,''UTF8'')),''hex'') h FROM app.%I t) rows',tablename,tablename)
FROM pg_tables WHERE schemaname='app' ORDER BY tablename \gexec
"""
END_MARK = "__synalogue_end__"


class DeployError(Exception):
    """The deployment cannot continue."""


class MigrationStop(DeployError):
    """A person has to decide about database changes."""


def say(message):
    print("[deploy] {}".format(message), flush=True)


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def parse_sums(text):
    sums = {}
    for line in text.splitlines():
        match = re.fullmatch(r"([0-9a-f]{64}) [ *](.+)", line)
        if not match or match.group(2) in sums:
            raise DeployError("malformed SHA256SUMS line: {!r}".format(line))
        sums[match.group(2)] = match.group(1)
    return sums


class Deployer:
    host_address = "192.168.1.101"
    home = Path("/home1/synalogue")
    backup_mount = Path("/srv/nas/wd-1tb")
    backup_dir = Path("/srv/nas/wd-1tb/service-backups/synalogue")
    unit_dir = Path("/etc/systemd/system")
    lock_path = Path("/run/synalogue-deploy.lock")
    container = "synalogue-postgres"
    database = "synalogue"
    service = "synalogue"
    local_url = "http://127.0.0.1:39743"
    public_url = "https://synalogue.pyochang.online"
    group = "synalogue"
    settle_seconds = 10

    def __init__(self, version, repo=REPO):
        if not VERSION_RE.fullmatch(version):
            raise DeployError("invalid release version: {}".format(version))
        self.version = version
        self.repo = repo
        self.archive_name = "synalogue-{}-linux-x86_64.tar.gz".format(version)
        self._backup_module = None

    # -- small helpers -------------------------------------------------

    def run(self, *command, **options):
        options.setdefault("check", True)
        options.setdefault("stdout", subprocess.PIPE)
        options.setdefault("stderr", subprocess.PIPE)
        try:
            done = subprocess.run(list(command), **options)
        except subprocess.CalledProcessError as error:
            detail = (error.stderr or b"").decode("utf-8", "replace").strip()
            raise DeployError(
                "{} failed: {}".format(" ".join(command[:6]), detail[-2000:])
            ) from error
        return (done.stdout or b"").decode("utf-8", "replace")

    def pg(self, *command):
        return ("docker", "exec", "-i", "-u", "postgres", self.container) + command

    def psql(self, database, sql=None, extra=()):
        command = self.pg("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", database)
        return self.run(
            *command, *extra, input=None if sql is None else sql.encode()
        ).strip()

    @property
    def current(self):
        return self.home / "current"

    @property
    def releases(self):
        return self.home / "releases"

    def current_release(self):
        if not self.current.is_symlink():
            raise DeployError("{} is not a symlink".format(self.current))
        return self.current.resolve()

    def backup_module(self):
        """backup.py of the installed (already trusted) release."""
        if self._backup_module is None:
            sys.dont_write_bytecode = True
            sys.path.insert(0, str(self.current_release() / "scripts"))
            import backup

            self._backup_module = backup
        return self._backup_module

    # -- preflight -----------------------------------------------------

    def check_host(self):
        if os.geteuid() != 0:
            raise DeployError("run as root")
        addresses = self.run("ip", "-4", "-o", "addr", "show")
        if not re.search(r"inet {}/".format(re.escape(self.host_address)), addresses):
            raise DeployError("this is not the production host " + self.host_address)

    def check_backup_disk(self):
        os.stat(self.backup_mount / ".")  # wakes the automount
        mounts = self.run(
            "findmnt", "-n", "-o", "FSTYPE,OPTIONS", "--mountpoint",
            str(self.backup_mount),
        )
        real = [m.split() for m in mounts.splitlines() if not m.startswith("autofs")]
        if not real or "rw" not in real[-1][1].split(","):
            raise DeployError("{} is not mounted read-write".format(self.backup_mount))
        if not self.backup_dir.is_dir():
            raise DeployError("missing backup directory {}".format(self.backup_dir))

    def check_space(self):
        size = int(self.psql(self.database, "SELECT pg_database_size(current_database());"))
        needed = 2 * size + 1024**3
        for path in (self.backup_dir, self.home):
            free = shutil.disk_usage(str(path)).free
            if free < needed:
                raise DeployError(
                    "not enough space on {}: {} free, {} needed".format(path, free, needed)
                )
        say("database {} MB, free space ok".format(size // 1024**2))

    # -- backup and restore verification -------------------------------

    @contextmanager
    def snapshot(self):
        """Hold one snapshot so the dump and the row digests describe it."""
        session = subprocess.Popen(
            list(self.pg("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", self.database)),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            universal_newlines=True,
        )

        def query(sql):
            session.stdin.write("{}\nSELECT '{}';\n".format(sql, END_MARK))
            session.stdin.flush()
            lines = []
            for line in iter(session.stdout.readline, ""):
                if line.rstrip("\n") == END_MARK:
                    return "".join(lines).strip()
                lines.append(line)
            raise DeployError("database session ended unexpectedly")

        try:
            snapshot_id = query(
                "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n"
                "SELECT pg_export_snapshot();"
            )
            yield snapshot_id, query
        finally:
            session.stdin.close()
            session.wait(timeout=60)
            session.stdout.close()

    def backup_and_verify(self):
        """Create a new set (even if today already has one) and restore it."""
        backup = self.backup_module()
        os.umask(0o077)
        root = backup.ensure_backup_directory(self.backup_dir, create=False)

        with self.snapshot() as (snapshot_id, query):
            expected = query(MANIFEST_SQL)

            def dump(destination):
                with open(destination, "wb") as out:
                    self.run(
                        *self.pg(
                            "pg_dump", "--format=custom", "--snapshot=" + snapshot_id,
                            "-d", self.database,
                        ),
                        stdout=out,
                    )

            def validate(path):
                with open(path, "rb") as stream:
                    self.run(*self.pg("pg_restore", "--list"), stdin=stream)

            created = backup.create_backup_set(
                root, datetime.now(timezone.utc), dump, validate_dump=validate
            )
        say("backup set {}".format(root / created.name))
        self.verify_restore(root / created.name / backup.DUMP_NAME, expected)
        return created

    def verify_restore(self, dump_path, expected):
        if not expected:
            raise DeployError("the app schema is empty; refusing to verify")
        name = "synalogue_verify_" + secrets.token_hex(6)
        self.psql("postgres", 'CREATE DATABASE "{}" TEMPLATE template0;'.format(name))
        try:
            with open(dump_path, "rb") as stream:
                self.run(
                    *self.pg("pg_restore", "--exit-on-error", "--dbname=" + name),
                    stdin=stream,
                )
            actual = self.psql(name, MANIFEST_SQL)
            if actual != expected:
                differing = sorted(set(actual.splitlines()) ^ set(expected.splitlines()))
                raise DeployError(
                    "restored database differs: {}".format(
                        ", ".join(sorted({d.split("|")[0] for d in differing}))
                    )
                )
        finally:
            self.psql("postgres", 'DROP DATABASE "{}" WITH (FORCE);'.format(name))
        say("restore verified in {} (dropped)".format(name))

    # -- download and verification -------------------------------------

    def fetch(self, url, destination=None):
        command = [
            "curl", "-fsSL", "--proto", "=https", "--retry", "3",
            "--max-time", "600", "-A", "synalogue-deploy",
        ]
        if destination is not None:
            command += ["-o", str(destination)]
        return self.run(*command, url)

    def api(self, path):
        return json.loads(
            self.fetch("https://api.github.com/repos/{}/{}".format(self.repo, path))
        )

    def tag_commit(self):
        target = self.api("git/ref/tags/" + self.version)["object"]
        if target["type"] == "tag":
            target = self.api("git/tags/" + target["sha"])["object"]
        if target["type"] != "commit":
            raise DeployError("tag does not point at a commit")
        return target["sha"]

    def check_tested(self, commit):
        if self.api("compare/main...{}".format(commit))["status"] not in (
            "identical", "behind",
        ):
            raise DeployError("release commit is not on main")
        runs = self.api(
            "actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=" + commit
        )["workflow_runs"]
        if not any(run["conclusion"] == "success" for run in runs):
            raise DeployError("no successful CI run on main for " + commit)

    def download(self, work):
        release = self.api("releases/tags/" + self.version)
        if release["draft"]:
            raise DeployError("release is a draft")
        assets = {asset["name"]: asset for asset in release["assets"]}
        for name in (self.archive_name,) + ASSET_EXTRA:
            if name not in assets:
                raise DeployError("release is missing " + name)
            self.fetch(assets[name]["browser_download_url"], work / name)
            digest = assets[name].get("digest")
            if digest and digest != "sha256:" + sha256_file(work / name):
                raise DeployError("GitHub asset digest mismatch: " + name)
        commit = self.tag_commit()
        self.check_tested(commit)
        return self.verify_package(work, commit)

    def verify_package(self, work, commit):
        sums = parse_sums((work / "SHA256SUMS").read_text())
        if set(sums) != {self.archive_name, "BUILD-PROVENANCE.txt"}:
            raise DeployError("SHA256SUMS does not list exactly the release assets")
        for name, digest in sums.items():
            if sha256_file(work / name) != digest:
                raise DeployError("checksum mismatch: " + name)
        provenance = (work / "BUILD-PROVENANCE.txt").read_text()
        for line in (
            "Source repository: https://github.com/{}.git".format(self.repo),
            "Source commit: " + commit,
            "Version: " + self.version,
        ):
            if line not in provenance.splitlines():
                raise DeployError("provenance does not contain: " + line)

        extract = work / "extract"
        extract.mkdir()
        with tarfile.open(work / self.archive_name, "r:gz") as archive:
            members = archive.getmembers()
            for member in members:
                parts = Path(member.name).parts
                if (
                    not parts
                    or parts[0] != "synalogue"
                    or ".." in parts
                    or not (member.isfile() or member.isdir())
                ):
                    raise DeployError("unsafe archive member: " + member.name)
            if hasattr(tarfile, "data_filter"):
                archive.extractall(extract, members=members, filter="data")
            else:
                archive.extractall(extract, members=members)
        package = extract / "synalogue"
        self.verify_tree(package)
        if (package / "BUILD-PROVENANCE.txt").read_text() != provenance:
            raise DeployError("packaged provenance differs from the release asset")
        say("release verified: {} from {}".format(self.version, commit))
        return package

    def verify_tree(self, root):
        sums = parse_sums((root / "SHA256SUMS").read_text())
        files = {
            path.relative_to(root).as_posix()
            for path in root.rglob("*")
            if not path.is_dir()
        } - {"SHA256SUMS"}
        if files != set(sums):
            raise DeployError(
                "files differ from SHA256SUMS: {}".format(sorted(files ^ set(sums))[:10])
            )
        for name, digest in sums.items():
            if sha256_file(root / name) != digest:
                raise DeployError("checksum mismatch: " + name)

    # -- install, migrations, switch -----------------------------------

    def new_migrations(self, package, previous):
        old = {p.name: sha256_file(p) for p in (previous / "migrations").glob("*.sql")}
        new = {p.name: sha256_file(p) for p in (package / "migrations").glob("*.sql")}
        changed = sorted(n for n in old if new.get(n) != old[n])
        if changed:
            raise MigrationStop(
                "released migrations were changed or removed: {}".format(changed)
            )
        return sorted(set(new) - set(old))

    def check_units(self, package):
        for unit in sorted((package / "deploy").glob("synalogue*.[st][ei]*")):
            installed = self.unit_dir / unit.name
            if not installed.is_file() or installed.read_bytes() != unit.read_bytes():
                say("WARNING: {} differs from the installed unit; not changed".format(unit.name))

    def install(self, package):
        final = self.releases / self.version
        if final.exists():
            if (final / "SHA256SUMS").read_bytes() != (package / "SHA256SUMS").read_bytes():
                raise DeployError("{} exists with different content".format(final))
            self.verify_tree(final)
            say("already installed: {}".format(final))
            return final
        staging = self.releases / ".staging-{}-{}".format(self.version, secrets.token_hex(4))
        try:
            shutil.copytree(package, staging)
            for path in [staging] + list(staging.rglob("*")):
                executable = path.is_dir() or path == staging / "synalogue"
                shutil.chown(path, user=0, group=self.group)
                path.chmod(0o750 if executable else 0o640)
            self.verify_tree(staging)
            os.rename(staging, final)
        finally:
            if staging.exists():
                shutil.rmtree(staging)
        say("installed {}".format(final))
        return final

    def point_current(self, release):
        temporary = self.home / ".current-{}".format(secrets.token_hex(4))
        os.symlink(str(release), str(temporary))
        os.replace(str(temporary), str(self.current))

    def systemctl(self, action):
        self.run("systemctl", action, self.service)

    def apply_migrations(self, release, names):
        for name in names:
            say("applying migration " + name)
            with open(release / "migrations" / name, "rb") as stream:
                self.run(
                    *self.pg(
                        "psql", "-X", "-v", "ON_ERROR_STOP=1", "--single-transaction",
                        "-d", self.database, "-c", "SET ROLE synalogue_owner", "-f", "-",
                    ),
                    stdin=stream,
                )

    # -- health checks -------------------------------------------------

    def http(self, url):
        output = self.run(
            "curl", "-sS", "--max-time", "20", "-A", "synalogue-deploy",
            "-w", "\n%{http_code}", url,
        )
        body, _, code = output.rpartition("\n")
        return int(code), body

    def service_state(self):
        output = self.run(
            "systemctl", "show", self.service, "-p", "ActiveState,MainPID,NRestarts"
        )
        return dict(line.split("=", 1) for line in output.split())

    def running_executable(self, pid):
        return Path(os.readlink("/proc/{}/exe".format(pid)))

    def journal(self, since):
        return self.run(
            "journalctl", "-u", self.service, "--since", since, "--no-pager", "-o", "cat"
        )

    def check_health(self, release, since):
        for attempt in range(60):
            try:
                if self.http(self.local_url + "/api/v1/me")[0] == 401:
                    break
            except DeployError:
                pass
            time.sleep(0.5)
        first = self.service_state()
        time.sleep(self.settle_seconds)
        state = self.service_state()
        if state.get("ActiveState") != "active" or state != first:
            raise DeployError("service is not stable: {} -> {}".format(first, state))
        executable = self.running_executable(state["MainPID"])
        if executable != release / "synalogue":
            raise DeployError("service runs {} instead".format(executable))
        index = (release / "web/dist/index.html").read_text().strip()
        for base in (self.local_url, self.public_url):
            status, body = self.http(base + "/api/v1/oauth/providers")
            if status != 200 or body.strip() != "[]":
                raise DeployError("{} providers check: {}".format(base, status))
            if self.http(base + "/api/v1/me")[0] != 401:
                raise DeployError("{} does not require login".format(base))
            status, body = self.http(base + "/")
            # Cloudflare may add its own script to the public page.
            asset = re.search(r'src="(/assets/[^"]+)"', index)
            if status != 200 or (asset and asset.group(1) not in body):
                raise DeployError("{} does not serve the new web build".format(base))
        log = self.journal(since)
        if re.search(r"panicked|\bERROR\b|Failed with result", log):
            raise DeployError("errors in the service log:\n" + log[-3000:])
        say("local and public checks passed")

    def switch(self, release, previous, migrations):
        since = "@{}".format(int(time.time()))
        try:
            if migrations:
                self.systemctl("stop")
                self.apply_migrations(release, migrations)
            self.point_current(release)
            self.systemctl("restart")
            self.check_health(release, since)
        except BaseException as error:
            say("FAILED, rolling code back to {}: {}".format(previous.name, error))
            self.point_current(previous)
            self.systemctl("restart")
            self.check_health(previous, "@{}".format(int(time.time())))
            say("rolled back to {}; the database was not restored".format(previous.name))
            raise

    def prune_backups(self, keep):
        """Remove older validated daily sets. Nothing else is ever touched."""
        backup = self.backup_module()
        valid, _invalid = backup.scan_backup_sets(self.backup_dir)
        if keep not in valid.get(keep.day, []):
            raise DeployError("new backup set no longer validates; nothing pruned")
        for day_sets in valid.values():
            for item in day_sets:
                if item.created_at < keep.created_at and backup.remove_validated_set(
                    self.backup_dir, item
                ):
                    say("pruned older backup set " + item.name)

    # -- whole deployment ----------------------------------------------

    def deploy(self, dry_run=False, apply=(), already_applied=()):
        self.check_host()
        with open(self.lock_path, "w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise DeployError("another deployment is running")
            self.check_backup_disk()
            self.check_space()
            previous = self.current_release()
            if previous == self.releases / self.version and not dry_run:
                raise DeployError(self.version + " is already current")
            # Import backup.py from the release that is current now.
            self.backup_module()
            created = self.backup_and_verify()
            with tempfile.TemporaryDirectory(prefix="synalogue-deploy-") as temporary:
                package = self.download(Path(temporary))
                migrations = self.new_migrations(package, previous)
                self.check_units(package)
                decided = sorted(apply or already_applied)
                if migrations:
                    say("new migrations: " + ", ".join(migrations))
                elif decided:
                    raise MigrationStop("this release has no new migrations")
                if dry_run:
                    say("dry run complete: nothing installed, switched or pruned")
                    return
                if migrations and decided != migrations:
                    raise MigrationStop(
                        "stopping before the switch: a person must review these "
                        "migrations, then pass exactly them to --apply-migrations "
                        "(or --migrations-already-applied): {}".format(",".join(migrations))
                    )
                release = self.install(package)
            self.switch(release, previous, migrations if apply else [])
            self.prune_backups(created)
            say("{} is live (previous: {})".format(self.version, previous.name))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("version", help="published release tag, vX.Y.Z")
    parser.add_argument(
        "--dry-run", action="store_true",
        help="back up, verify restore and the release; do not install or switch",
    )
    names = lambda value: [n for n in value.split(",") if n]
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--apply-migrations", type=names, default=[], metavar="A.sql,B.sql")
    group.add_argument(
        "--migrations-already-applied", type=names, default=[], metavar="A.sql,B.sql"
    )
    arguments = parser.parse_args(argv)
    try:
        Deployer(arguments.version).deploy(
            dry_run=arguments.dry_run,
            apply=arguments.apply_migrations,
            already_applied=arguments.migrations_already_applied,
        )
    except MigrationStop as error:
        print("[deploy] STOP: {}".format(error), file=sys.stderr)
        return EXIT_MIGRATIONS
    except Exception as error:
        print("[deploy] ERROR: {}".format(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
