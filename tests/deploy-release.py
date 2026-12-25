#!/usr/bin/env python3
"""Exercise scripts/deploy.py against a disposable PostgreSQL container.

Only systemd, the network and the host checks are replaced. Backup, restore
verification, package verification, install, switch, rollback and pruning run
for real.
"""

import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts"))
import backup  # noqa: E402
import deploy  # noqa: E402

COMMIT = "c" * 64
container = None


def docker(*args, **options):
    return subprocess.run(
        ("docker",) + args, check=True, stdout=subprocess.PIPE, **options
    ).stdout.decode().strip()


def setUpModule():
    global container
    container = docker(
        "run", "--rm", "-d", "--network", "none", "--tmpfs", "/var/lib/postgresql:rw",
        "-e", "POSTGRES_PASSWORD=test-only", "postgres:18.7-alpine",
    )
    subprocess.run(
        ["sh", "-c",
         'for i in $(seq 1 120); do docker exec "$0" pg_isready -h 127.0.0.1 -U postgres '
         ">/dev/null && exit 0; sleep .5; done; exit 1", container],
        check=True,
    )
    sql = lambda *a, **k: docker(
        "exec", "-i", container, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
        "-U", "postgres", *a, **k
    )
    sql("-c", "CREATE DATABASE synalogue")
    sql("-d", "synalogue", "-v", "app_password=test-only", "-f", "-",
        input=(ROOT / "deploy/bootstrap-roles.sql").read_bytes())
    for migration in sorted((ROOT / "migrations").glob("*.sql")):
        sql("-d", "synalogue", "-1", "-c", "SET ROLE synalogue_owner", "-f", "-",
            input=migration.read_bytes())
    sql("-d", "synalogue", "-c", "INSERT INTO app.users DEFAULT VALUES")


def tearDownModule():
    if container:
        docker("rm", "-f", container)


def write_tree(root, files):
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    sums = "".join(
        "{}  {}\n".format(deploy.sha256_file(root / name), name) for name in sorted(files)
    )
    (root / "SHA256SUMS").write_text(sums)


class FakeDeployer(deploy.Deployer):
    settle_seconds = 0

    def __init__(self, version, base, assets):
        super().__init__(version)
        self.container = container
        self.home = base / "home"
        self.backup_dir = base / "backups"
        self.unit_dir = base / "units"
        self.lock_path = base / "lock"
        self.assets = assets
        self.calls = []
        self.broken = None
        self.tested = True

    def check_host(self):
        pass

    def check_backup_disk(self):
        pass

    def systemctl(self, action):
        self.calls.append(action)

    def install(self, package):
        self.group = os.getgid()
        original = shutil.chown
        # The test does not run as root: keep the current owner.
        shutil.chown = lambda path, user, group: None
        try:
            return super().install(package)
        finally:
            shutil.chown = original

    def service_state(self):
        return {"ActiveState": "active", "MainPID": "1", "NRestarts": "0"}

    def running_executable(self, pid):
        return self.current.resolve() / "synalogue"

    def journal(self, since):
        return "listening"

    def http(self, url):
        if self.current.resolve().name == self.broken:
            return 502, ""
        if url.endswith("/me"):
            return 401, "{}"
        if url.endswith("/providers"):
            return 200, "[]"
        return 200, "<html></html>"

    def fetch(self, url, destination=None):
        if destination is not None:
            shutil.copy(self.assets / url.rsplit("/", 1)[1], destination)
            return ""
        path = url.split("/repos/organic4597/SynaLogue/")[1]
        if path.startswith("releases/tags/"):
            body = {
                "draft": False,
                "assets": [
                    {"name": p.name, "browser_download_url": "https://x/" + p.name,
                     "digest": "sha256:" + deploy.sha256_file(p)}
                    for p in self.assets.iterdir()
                ],
            }
        elif path.startswith("git/ref/tags/"):
            body = {"object": {"type": "tag", "sha": "tagobject"}}
        elif path.startswith("git/tags/"):
            body = {"object": {"type": "commit", "sha": COMMIT}}
        elif path.startswith("compare/"):
            body = {"status": "identical"}
        else:
            body = {"workflow_runs": [{"conclusion": "success" if self.tested else "failure"}]}
        return json.dumps(body)


class DeployTest(unittest.TestCase):
    version = "v9.9.9"

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        old = self.base / "home/releases/v9.9.8"
        files = {
            "synalogue": "old binary",
            "web/dist/index.html": "<html></html>",
            "migrations/0001.sql": "-- one\n",
        }
        write_tree(old, files)
        (old / "scripts").mkdir()
        shutil.copy(ROOT / "scripts/backup.py", old / "scripts")
        os.symlink(str(old), str(self.base / "home/current"))
        (self.base / "backups").mkdir(mode=0o700)
        (self.base / "units").mkdir()
        # Another kind of backup that must survive.
        (self.base / "backups/pre-v0.6.0.dump").write_text("keep")

    def package(self, extra=None, tamper=False):
        assets = self.base / "assets"
        shutil.rmtree(assets, ignore_errors=True)
        assets.mkdir()
        tree = self.base / "build/synalogue"
        shutil.rmtree(tree.parent, ignore_errors=True)
        provenance = (
            "Source repository: https://github.com/organic4597/SynaLogue.git\n"
            "Source commit: {}\nVersion: {}\n".format(COMMIT, self.version)
        )
        files = {
            "synalogue": "new binary",
            "web/dist/index.html": "<html></html>",
            "migrations/0001.sql": "-- one\n",
            "BUILD-PROVENANCE.txt": provenance,
        }
        files.update(extra or {})
        write_tree(tree, files)
        if tamper:
            (tree / "synalogue").write_text("swapped")
        archive = assets / "synalogue-{}-linux-x86_64.tar.gz".format(self.version)
        with tarfile.open(archive, "w:gz") as out:
            out.add(tree, arcname="synalogue")
        (assets / "BUILD-PROVENANCE.txt").write_text(provenance)
        (assets / "SHA256SUMS").write_text("".join(
            "{}  {}\n".format(deploy.sha256_file(assets / n), n)
            for n in (archive.name, "BUILD-PROVENANCE.txt")
        ))
        return FakeDeployer(self.version, self.base, assets)

    def run_deploy(self, deployer, **options):
        with contextlib.redirect_stdout(io.StringIO()):
            deployer.deploy(**options)

    def sets(self):
        return sorted(
            p.name for p in (self.base / "backups").iterdir()
            if p.name.startswith("synalogue-backup-v1-")
        )

    def current(self):
        return (self.base / "home/current").resolve().name

    def databases(self):
        return docker(
            "exec", container, "psql", "-XqAt", "-U", "postgres", "-c",
            "SELECT count(*) FROM pg_database WHERE datname LIKE 'synalogue_verify_%'",
        )

    def old_set(self):
        backup.create_backup_set(
            self.base / "backups",
            backup.datetime(2026, 1, 1, tzinfo=backup.timezone.utc),
            lambda path: path.write_bytes(b"dump"),
        )

    def test_dry_run_changes_nothing_but_adds_a_backup(self):
        self.old_set()
        deployer = self.package()
        self.run_deploy(deployer, dry_run=True)
        self.assertEqual(self.current(), "v9.9.8")
        self.assertEqual(deployer.calls, [])
        self.assertEqual(len(self.sets()), 2)
        self.assertFalse((self.base / "home/releases/v9.9.9").exists())
        self.assertEqual(self.databases(), "0")

    def test_same_day_set_does_not_replace_a_fresh_backup(self):
        self.run_deploy(self.package(), dry_run=True)
        self.run_deploy(self.package(), dry_run=True)
        self.assertEqual(len(self.sets()), 2)

    def test_deploy_switches_and_prunes_only_older_daily_sets(self):
        self.old_set()
        deployer = self.package()
        self.run_deploy(deployer)
        self.assertEqual(self.current(), "v9.9.9")
        self.assertEqual(deployer.calls, ["restart"])
        self.assertEqual(len(self.sets()), 1)
        self.assertTrue((self.base / "backups/pre-v0.6.0.dump").exists())
        binary = self.base / "home/releases/v9.9.9/synalogue"
        self.assertEqual(binary.stat().st_mode & 0o777, 0o750)

    def test_failed_health_check_rolls_code_back_and_keeps_backups(self):
        self.old_set()
        deployer = self.package()
        deployer.broken = "v9.9.9"
        with self.assertRaises(deploy.DeployError):
            self.run_deploy(deployer)
        self.assertEqual(self.current(), "v9.9.8")
        self.assertEqual(deployer.calls, ["restart", "restart"])
        self.assertEqual(len(self.sets()), 2)

    def test_tampered_or_untested_release_is_refused(self):
        with self.assertRaisesRegex(deploy.DeployError, "checksum mismatch"):
            self.run_deploy(self.package(tamper=True))
        untested = self.package()
        untested.tested = False
        with self.assertRaisesRegex(deploy.DeployError, "no successful CI"):
            self.run_deploy(untested)
        self.assertEqual(self.current(), "v9.9.8")

    def test_new_migration_stops_until_named(self):
        extra = {"migrations/0002.sql": "CREATE TABLE app.deploy_probe(id int);\n"}
        with self.assertRaises(deploy.MigrationStop):
            self.run_deploy(self.package(extra))
        with self.assertRaises(deploy.MigrationStop):
            self.run_deploy(self.package(extra), apply=["0003.sql"])
        self.assertEqual(self.current(), "v9.9.8")
        deployer = self.package(extra)
        self.run_deploy(deployer, apply=["0002.sql"])
        self.assertEqual(deployer.calls, ["stop", "restart"])
        self.assertEqual(self.current(), "v9.9.9")
        deployer.psql("synalogue", "SELECT count(*) FROM app.deploy_probe;")
        deployer.psql("synalogue", "DROP TABLE app.deploy_probe;")

    def test_changed_released_migration_always_stops(self):
        with self.assertRaisesRegex(deploy.MigrationStop, "changed or removed"):
            self.run_deploy(self.package({"migrations/0001.sql": "-- edited\n"}))

    def test_restore_difference_is_detected_and_temp_database_dropped(self):
        deployer = self.package()
        dump = self.base / "db.dump"
        with dump.open("wb") as out:
            subprocess.run(
                ["docker", "exec", container, "pg_dump", "-Fc", "-U", "postgres", "synalogue"],
                check=True, stdout=out,
            )
        expected = deployer.psql("synalogue", deploy.MANIFEST_SQL)
        with contextlib.redirect_stdout(io.StringIO()):
            deployer.verify_restore(dump, expected)
        with self.assertRaisesRegex(deploy.DeployError, "differs"):
            deployer.verify_restore(dump, expected.replace("app.users|1|", "app.users|2|")
                                    .replace("users|1|", "users|2|"))
        self.assertEqual(self.databases(), "0")


if __name__ == "__main__":
    unittest.main()
