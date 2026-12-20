#!/usr/bin/env python3
"""Offline tests for scripts/backup.py; no PostgreSQL service is used."""

import contextlib
from datetime import date, datetime, timezone
import io
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = ROOT / "scripts" / "backup.py"


def load_backup_module():
    import importlib.util

    spec = importlib.util.spec_from_file_location("synalogue_backup", MODULE_PATH)
    if spec is None or spec.loader is None:
        raise ImportError("scripts/backup.py is missing")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


backup = load_backup_module()


class BackupTests(unittest.TestCase):
    def setUp(self):
        self._temporary_directory = tempfile.TemporaryDirectory(
            prefix="synalogue-backup-test-"
        )
        self.backup_root = Path(self._temporary_directory.name) / "private-backups"
        self.backup_root.mkdir(mode=0o700)

    def tearDown(self):
        self._temporary_directory.cleanup()

    @staticmethod
    def at(day, hour=3):
        return datetime(
            day.year, day.month, day.day, hour, 4, 5, tzinfo=timezone.utc
        )

    @staticmethod
    def fake_dump(label):
        def dump(destination):
            Path(destination).write_bytes(
                ("PGDMP fake custom dump\n" + label).encode("utf-8")
            )

        return dump

    @staticmethod
    def forbidden_dump(destination):
        raise AssertionError("pg_dump must not run during this check")

    def run_for(self, day, **kwargs):
        kwargs.setdefault("out", io.StringIO())
        return backup.run_backup(self.backup_root, now=self.at(day), **kwargs)

    def set_names(self):
        return sorted(
            path.name
            for path in self.backup_root.iterdir()
            if backup.SET_RE.fullmatch(path.name)
        )

    def valid_sets(self):
        valid = []
        for name in self.set_names():
            try:
                valid.append(backup.validate_backup_set(self.backup_root / name))
            except (OSError, ValueError):
                pass
        return valid

    def valid_days(self):
        return sorted({item.day for item in self.valid_sets()})

    def valid_set_for_day(self, day):
        for name in self.set_names():
            try:
                item = backup.validate_backup_set(self.backup_root / name)
            except (OSError, ValueError):
                continue
            if item.day == day.isoformat():
                return self.backup_root / name
        self.fail("no valid backup set for " + day.isoformat())

    def test_eight_simulated_dates_retain_latest_seven_distinct_successful_days(self):
        simulated_days = [
            date(2026, 1, day) for day in (1, 2, 4, 5, 7, 8, 10)
        ]
        for day in simulated_days:
            self.run_for(day, dump_fn=self.fake_dump(day.isoformat()))

        foreign_file = self.backup_root / "keep-this-file.txt"
        foreign_file.write_text("not a backup\n", encoding="utf-8")
        foreign_set = (
            self.backup_root
            / "synalogue-backup-v1-20200101T000000Z-0123456789ab"
        )
        foreign_set.mkdir(mode=0o700)
        (foreign_set / "unrelated").write_text("do not delete\n", encoding="utf-8")

        before_dry_run = self.set_names()
        output = io.StringIO()
        planned = backup.run_backup(
            self.backup_root,
            now=self.at(date(2026, 1, 11)),
            dry_run=True,
            dump_fn=self.forbidden_dump,
            out=output,
        )
        self.assertIsNone(planned)
        self.assertEqual(self.set_names(), before_dry_run)
        self.assertIn("would create", output.getvalue())
        self.assertIn("would remove", output.getvalue())

        created = self.run_for(
            date(2026, 1, 11), dump_fn=self.fake_dump("2026-01-11")
        )
        self.assertIsNotNone(created)
        self.assertTrue(created.is_dir())

        expected_days = [
            date(2026, 1, day).isoformat()
            for day in (2, 4, 5, 7, 8, 10, 11)
        ]
        self.assertEqual(self.valid_days(), expected_days)
        self.assertEqual(len(self.valid_sets()), 7)
        self.assertTrue(foreign_file.is_file())
        self.assertTrue((foreign_set / "unrelated").is_file())

        for item in self.valid_sets():
            set_path = self.backup_root / item.name
            checksum_text = (set_path / backup.CHECKSUM_NAME).read_text(
                encoding="ascii"
            )
            self.assertEqual(
                checksum_text, "{}  {}\n".format(item.sha256, backup.DUMP_NAME)
            )
            self.assertEqual(
                {path.name for path in set_path.iterdir()}, set(backup.SET_FILES)
            )

        before_rerun = self.set_names()
        rerun_output = io.StringIO()
        rerun_path = backup.run_backup(
            self.backup_root,
            now=self.at(date(2026, 1, 11), hour=12),
            dump_fn=self.forbidden_dump,
            out=rerun_output,
        )
        self.assertEqual(self.set_names(), before_rerun)
        self.assertEqual(rerun_path, created)
        self.assertIn("already", rerun_output.getvalue().lower())

    def test_same_day_duplicate_sets_keep_only_the_latest_recovery_set(self):
        day = date(2026, 4, 1)
        self.run_for(day, dump_fn=self.fake_dump("first"))
        latest = backup.create_backup_set(
            self.backup_root,
            self.at(day, hour=4),
            self.fake_dump("latest"),
        )
        self.assertEqual(len(self.valid_sets()), 2)

        self.run_for(day, dump_fn=self.fake_dump("unused"))

        self.assertEqual(len(self.valid_sets()), 1)
        self.assertEqual(self.valid_sets()[0].name, latest.name)

    def test_checksum_corruption_is_not_a_successful_day_and_is_never_deleted(self):
        for day in range(1, 8):
            simulated = date(2026, 2, day)
            self.run_for(simulated, dump_fn=self.fake_dump(simulated.isoformat()))

        corrupted_set = self.valid_set_for_day(date(2026, 2, 4))
        with (corrupted_set / backup.DUMP_NAME).open("ab") as corrupted_dump:
            corrupted_dump.write(b"corruption")

        eighth_day = date(2026, 2, 8)
        self.run_for(eighth_day, dump_fn=self.fake_dump(eighth_day.isoformat()))

        self.assertTrue(corrupted_set.is_dir())
        with self.assertRaises(ValueError):
            backup.validate_backup_set(corrupted_set)

        expected_days = [
            date(2026, 2, day).isoformat() for day in (1, 2, 3, 5, 6, 7, 8)
        ]
        self.assertEqual(self.valid_days(), expected_days)
        self.assertEqual(len(self.valid_sets()), 7)

    def test_failed_dump_publishes_nothing_and_does_not_rotate(self):
        first = self.run_for(
            date(2026, 3, 1), dump_fn=self.fake_dump("2026-03-01")
        )
        before_failure = self.set_names()

        def broken_dump(destination):
            Path(destination).write_bytes(b"partial custom dump")
            raise RuntimeError("simulated pg_dump failure")

        with self.assertRaises(backup.BackupError) as caught:
            self.run_for(date(2026, 3, 2), dump_fn=broken_dump)

        self.assertIn("incomplete", str(caught.exception).lower())
        self.assertTrue(first.is_dir())
        self.assertEqual(self.set_names(), before_failure)
        self.assertEqual(self.valid_days(), ["2026-03-01"])

        staging_directories = [
            path for path in self.backup_root.iterdir() if path.name.startswith(".")
        ]
        self.assertEqual(len(staging_directories), 1)
        self.assertTrue(
            (staging_directories[0] / backup.DUMP_NAME).is_file()
        )

    def test_cli_dry_run_needs_no_database_and_rejects_public_directory(self):
        output = io.StringIO()
        with mock.patch.dict(os.environ, {}, clear=True):
            with mock.patch.object(backup, "pg_custom_dump") as pg_dump:
                with contextlib.redirect_stdout(output):
                    result = backup.main(
                        ["--backup-dir", str(self.backup_root), "--dry-run"]
                    )

        self.assertEqual(result, 0)
        pg_dump.assert_not_called()
        self.assertEqual(list(self.backup_root.iterdir()), [])
        self.assertIn("would create", output.getvalue())

        self.backup_root.chmod(0o755)
        try:
            with self.assertRaises(backup.BackupError):
                backup.run_backup(
                    self.backup_root, dry_run=True, out=io.StringIO()
                )
        finally:
            self.backup_root.chmod(0o700)

    def test_cli_keep_days_is_forwarded_to_rotation(self):
        with mock.patch.object(backup, "run_backup", return_value=None) as run:
            result = backup.main(
                [
                    "--keep-days",
                    "1",
                    "--dry-run",
                    "--backup-dir",
                    str(self.backup_root),
                ]
            )

        self.assertEqual(result, 0)
        run.assert_called_once_with(
            str(self.backup_root), dry_run=True, keep_days=1
        )

    def test_pg_dump_uses_custom_format_and_keeps_dsn_out_of_process_arguments(self):
        calls = []

        def fake_runner(command, check, env):
            calls.append((command, check, env))
            return object()

        destination = self.backup_root / "database.dump"
        database_url = "postgresql://user:secret@example.invalid/synalogue"
        backup.pg_custom_dump(destination, database_url, runner=fake_runner)

        self.assertEqual(len(calls), 1)
        command, check, environment = calls[0]
        self.assertTrue(check)
        self.assertEqual(command[0], "pg_dump")
        self.assertIn("--format=custom", command)
        self.assertIn("--no-password", command)
        self.assertIn(str(destination), command)
        self.assertNotIn(database_url, command)
        self.assertEqual(environment["PGDATABASE"], database_url)


if __name__ == "__main__":
    unittest.main()
