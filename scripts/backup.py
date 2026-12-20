#!/usr/bin/env python3
"""Create and rotate private, development-only PostgreSQL custom dumps.

The backup directory must be supplied explicitly and must be private (0700).
A backup becomes visible only after its dump, checksum, and manifest are
complete. Rotation only removes fully validated sets created by this script.
"""

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
from typing import Callable, Dict, List, Optional, Sequence, Tuple

FORMAT_ID = "synalogue-backup-v1"
SET_PREFIX = "synalogue-backup-v1-"
SET_RE = re.compile(
    r"^synalogue-backup-v1-(\d{8}T\d{6}Z)-[0-9a-f]{12}$"
)
DUMP_NAME = "database.dump"
CHECKSUM_NAME = "SHA256SUMS"
MANIFEST_NAME = "manifest.json"
SET_FILES = frozenset((DUMP_NAME, CHECKSUM_NAME, MANIFEST_NAME))
KEEP_DAYS = 7
MAX_CHECKSUM_BYTES = 4096
MAX_MANIFEST_BYTES = 64 * 1024


class BackupError(Exception):
    """A backup could not be completed safely."""


@dataclass(frozen=True)
class BackupSet:
    name: str
    day: str
    created_at: str
    sha256: str
    size: int


def _effective_uid():
    if hasattr(os, "geteuid"):
        return os.geteuid()
    return None


def _private_directory(path: Path) -> os.stat_result:
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError("{} is not a real directory".format(path))
    uid = _effective_uid()
    if uid is not None and info.st_uid != uid:
        raise ValueError("{} is not owned by the current user".format(path))
    mode = stat.S_IMODE(info.st_mode)
    if mode & 0o700 != 0o700 or mode & 0o077:
        raise ValueError(
            "{} must be private and owner-accessible (chmod 700)".format(path)
        )
    return info


def ensure_backup_directory(path: Path, *, create: bool) -> Path:
    """Validate a private backup directory, optionally creating it."""
    path = Path(path)
    try:
        path.lstat()
    except FileNotFoundError:
        if not create:
            raise BackupError(
                "backup directory does not exist: {}".format(path)
            )
        try:
            path.mkdir(mode=0o700, parents=True, exist_ok=False)
        except FileExistsError:
            pass
        except OSError as error:
            raise BackupError(
                "cannot create backup directory {}: {}".format(path, error)
            )
    try:
        _private_directory(path)
    except OSError as error:
        raise BackupError("cannot access backup directory {}: {}".format(path, error))
    except ValueError as error:
        raise BackupError(str(error))
    return path


def _private_file(path: Path, *, maximum: Optional[int] = None) -> os.stat_result:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("{} is not a regular file".format(path))
    uid = _effective_uid()
    if uid is not None and info.st_uid != uid:
        raise ValueError("{} is not owned by the current user".format(path))
    if stat.S_IMODE(info.st_mode) & 0o077:
        raise ValueError("{} must not be accessible by group or other".format(path))
    if info.st_nlink != 1:
        raise ValueError("{} must not have hard links".format(path))
    if maximum is not None and info.st_size > maximum:
        raise ValueError("{} is too large".format(path))
    return info


def _read_small_file(path: Path, maximum: int) -> bytes:
    _private_file(path, maximum=maximum)
    with path.open("rb") as stream:
        data = stream.read(maximum + 1)
    if len(data) > maximum:
        raise ValueError("{} is too large".format(path))
    return data


def _fsync_directory(path: Path) -> None:
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    descriptor = os.open(str(path), flags)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _fsync_file(path: Path) -> None:
    descriptor = os.open(str(path), os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _write_atomic(path: Path, data: bytes) -> None:
    """Write a file in the same directory, then atomically rename it."""
    temporary = path.with_name(
        ".{}.{}.tmp".format(path.name, secrets.token_hex(6))
    )
    descriptor = os.open(
        str(temporary), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600
    )
    try:
        with os.fdopen(descriptor, "wb") as stream:
            descriptor = -1
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(str(temporary), str(path))
        _fsync_directory(path.parent)
    finally:
        if descriptor >= 0:
            os.close(descriptor)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while True:
            chunk = stream.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def parse_set_name(name: str) -> Tuple[str, str]:
    match = SET_RE.fullmatch(name)
    if match is None:
        raise ValueError("not a SynaLogue backup set name: {}".format(name))
    try:
        created = datetime.strptime(match.group(1), "%Y%m%dT%H%M%SZ").replace(
            tzinfo=timezone.utc
        )
    except ValueError as error:
        raise ValueError("invalid backup timestamp in {}".format(name)) from error
    created_at = created.strftime("%Y-%m-%dT%H:%M:%SZ")
    return created_at, created_at[:10]


def validate_backup_set(
    path: Path, *, expected_name: Optional[str] = None
) -> BackupSet:
    """Return metadata only when every part of a backup set is authentic."""
    path = Path(path)
    name = path.name if expected_name is None else expected_name
    created_at, day = parse_set_name(name)
    _private_directory(path)

    with os.scandir(str(path)) as entries:
        entry_names = {entry.name for entry in entries}
    if entry_names != SET_FILES:
        raise ValueError("{} does not contain exactly one backup set".format(path))

    checksum_bytes = _read_small_file(
        path / CHECKSUM_NAME, MAX_CHECKSUM_BYTES
    )
    manifest_bytes = _read_small_file(
        path / MANIFEST_NAME, MAX_MANIFEST_BYTES
    )
    dump_info = _private_file(path / DUMP_NAME)
    if dump_info.st_size <= 0:
        raise ValueError("{} is empty".format(path / DUMP_NAME))

    try:
        checksum_text = checksum_bytes.decode("ascii")
        manifest = json.loads(manifest_bytes.decode("utf-8"))
    except (UnicodeError, ValueError) as error:
        raise ValueError("{} has invalid metadata".format(path)) from error

    expected_manifest_keys = {
        "format",
        "created_at",
        "day",
        "dump",
        "sha256",
        "size",
    }
    if not isinstance(manifest, dict) or set(manifest) != expected_manifest_keys:
        raise ValueError("{} has an invalid manifest".format(path))
    if manifest["format"] != FORMAT_ID:
        raise ValueError("{} has an unsupported format".format(path))
    if manifest["created_at"] != created_at or manifest["day"] != day:
        raise ValueError("{} has a mismatched timestamp".format(path))
    if manifest["dump"] != DUMP_NAME:
        raise ValueError("{} has an invalid dump name".format(path))

    digest = manifest["sha256"]
    size = manifest["size"]
    if not isinstance(digest, str) or re.fullmatch(r"[0-9a-f]{64}", digest) is None:
        raise ValueError("{} has an invalid checksum".format(path))
    if type(size) is not int or size <= 0:
        raise ValueError("{} has an invalid size".format(path))
    if checksum_text != "{}  {}\n".format(digest, DUMP_NAME):
        raise ValueError("{} has a mismatched checksum file".format(path))
    if dump_info.st_size != size:
        raise ValueError("{} has a size mismatch".format(path))
    if not hmac.compare_digest(_sha256_file(path / DUMP_NAME), digest):
        raise ValueError("{} failed checksum validation".format(path))

    return BackupSet(
        name=name,
        day=day,
        created_at=created_at,
        sha256=digest,
        size=size,
    )


def scan_backup_sets(
    root: Path,
) -> Tuple[Dict[str, List[BackupSet]], List[str]]:
    """Find valid sets by day; invalid lookalikes are left strictly alone."""
    valid: Dict[str, List[BackupSet]] = {}
    invalid: List[str] = []
    with os.scandir(str(root)) as entries:
        for entry in entries:
            if SET_RE.fullmatch(entry.name) is None:
                continue
            try:
                item = validate_backup_set(Path(entry.path))
            except (OSError, TypeError, ValueError):
                invalid.append(entry.name)
                continue
            valid.setdefault(item.day, []).append(item)
    for day_sets in valid.values():
        day_sets.sort(key=lambda item: item.name)
    return valid, sorted(invalid)


def plan_obsolete_sets(
    valid_by_day: Dict[str, List[BackupSet]],
    keep_days: int,
    extra_day: Optional[str] = None,
) -> List[BackupSet]:
    days = set(valid_by_day)
    if extra_day is not None:
        days.add(extra_day)
    retained_days = set(sorted(days, reverse=True)[:keep_days])
    obsolete: List[BackupSet] = []
    for day in sorted(valid_by_day):
        day_sets = sorted(valid_by_day[day], key=lambda item: item.name)
        if day not in retained_days:
            obsolete.extend(day_sets)
        else:
            # A day is one recovery point. Concurrent runs must not leave
            # multiple valid sets for the same day behind.
            obsolete.extend(day_sets[:-1])
    return sorted(obsolete, key=lambda item: item.name)


def remove_validated_set(root: Path, expected: BackupSet) -> bool:
    """Remove only the exact validated files; never recursively delete a path."""
    path = root / expected.name
    try:
        current = validate_backup_set(path)
    except (OSError, TypeError, ValueError):
        return False
    if current != expected:
        return False
    for filename in (DUMP_NAME, CHECKSUM_NAME, MANIFEST_NAME):
        (path / filename).unlink()
    path.rmdir()
    _fsync_directory(root)
    return True


def rotate_backups(
    root: Path,
    *,
    keep_days: int = KEEP_DAYS,
    dry_run: bool = False,
    extra_day: Optional[str] = None,
    out=None,
) -> List[str]:
    """Rotate valid sets; return removed names, or planned names for dry-run."""
    if keep_days < 1:
        raise BackupError("keep_days must be at least 1")
    if out is None:
        out = sys.stdout
    valid_by_day, _invalid = scan_backup_sets(root)
    obsolete = plan_obsolete_sets(valid_by_day, keep_days, extra_day)
    removed_or_planned: List[str] = []
    for item in obsolete:
        if dry_run:
            print("would remove {}".format(item.name), file=out)
            removed_or_planned.append(item.name)
            continue
        if remove_validated_set(root, item):
            print("removed {}".format(item.name), file=out)
            removed_or_planned.append(item.name)
        else:
            print(
                "left changed or invalid set untouched: {}".format(item.name),
                file=out,
            )
    return removed_or_planned


def pg_custom_dump(
    destination: Path,
    database_url: str,
    *,
    runner: Optional[Callable] = None,
) -> None:
    """Run pg_dump in custom format without putting the DSN in argv."""
    if runner is None:
        runner = subprocess.run
    environment = os.environ.copy()
    environment["PGDATABASE"] = database_url
    command = [
        "pg_dump",
        "--format=custom",
        "--no-password",
        "--file",
        os.fspath(destination),
    ]
    runner(command, check=True, env=environment)


def pg_restore_list(path: Path, *, runner: Optional[Callable] = None) -> None:
    """Check that PostgreSQL can read the dump's table of contents."""
    if runner is None:
        runner = subprocess.run
    try:
        runner(
            ["pg_restore", "--list", os.fspath(path)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
    except subprocess.CalledProcessError as error:
        detail = (error.stderr or b"").decode("utf-8", "replace").strip()
        raise BackupError(
            "pg_restore --list failed: {}".format(detail or error)
        ) from error


def create_backup_set(
    root: Path,
    now: datetime,
    dump_fn: Callable[[Path], None],
    *,
    validate_dump: Optional[Callable[[Path], None]] = None,
) -> BackupSet:
    """Write a complete set in staging, then publish it with one rename."""
    now = now.astimezone(timezone.utc)
    stamp = now.strftime("%Y%m%dT%H%M%SZ")
    final_name = "{}{}-{}".format(SET_PREFIX, stamp, secrets.token_hex(6))
    final_path = root / final_name
    staging = root / (".{}-{}.tmp".format(final_name, secrets.token_hex(4)))
    published = False

    try:
        os.mkdir(str(staging), 0o700)
        dump_path = staging / DUMP_NAME
        dump_fn(dump_path)

        initial = dump_path.lstat()
        if not stat.S_ISREG(initial.st_mode):
            raise ValueError("pg_dump did not create a regular file")
        if initial.st_size <= 0:
            raise ValueError("pg_dump created an empty file")
        if validate_dump is not None:
            validate_dump(dump_path)
        os.chmod(str(dump_path), 0o600, follow_symlinks=False)
        dump_info = _private_file(dump_path)
        _fsync_file(dump_path)

        digest = _sha256_file(dump_path)
        checksum_text = "{}  {}\n".format(digest, DUMP_NAME)
        _write_atomic(staging / CHECKSUM_NAME, checksum_text.encode("ascii"))

        if _read_small_file(staging / CHECKSUM_NAME, MAX_CHECKSUM_BYTES) != (
            checksum_text.encode("ascii")
        ):
            raise ValueError("checksum file failed atomic verification")
        if _sha256_file(dump_path) != digest:
            raise ValueError("dump changed while its checksum was written")
        if _private_file(dump_path).st_size != dump_info.st_size:
            raise ValueError("dump size changed while its checksum was written")

        created_at, day = parse_set_name(final_name)
        manifest = {
            "format": FORMAT_ID,
            "created_at": created_at,
            "day": day,
            "dump": DUMP_NAME,
            "sha256": digest,
            "size": dump_info.st_size,
        }
        manifest_bytes = (
            json.dumps(manifest, sort_keys=True, indent=2) + "\n"
        ).encode("utf-8")
        _write_atomic(staging / MANIFEST_NAME, manifest_bytes)

        expected = validate_backup_set(staging, expected_name=final_name)
        if os.path.lexists(str(final_path)):
            raise BackupError("destination already exists: {}".format(final_path))
        os.rename(str(staging), str(final_path))
        published = True
        _fsync_directory(root)

        actual = validate_backup_set(final_path)
        if actual != expected:
            raise BackupError("published backup failed final verification")
        return actual
    except Exception as error:
        location = final_path if published else staging
        raise BackupError(
            "backup failed; incomplete data left at {}: {}".format(
                location, error
            )
        ) from error


def _utc_datetime(value: Optional[datetime]) -> datetime:
    if value is None:
        return datetime.now(timezone.utc)
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def run_backup(
    backup_directory,
    *,
    now: Optional[datetime] = None,
    database_url: Optional[str] = None,
    dry_run: bool = False,
    dump_fn: Optional[Callable[[Path], None]] = None,
    validate_dump: Optional[Callable[[Path], None]] = None,
    keep_days: int = KEEP_DAYS,
    out=None,
) -> Optional[Path]:
    """Create today's backup if needed, then rotate validated old sets."""
    if keep_days < 1:
        raise BackupError("keep_days must be at least 1")
    if out is None:
        out = sys.stdout
    current = _utc_datetime(now)
    today = current.strftime("%Y-%m-%d")
    root = ensure_backup_directory(Path(backup_directory), create=not dry_run)
    valid_by_day, _invalid = scan_backup_sets(root)
    existing = valid_by_day.get(today, [])

    if dry_run:
        if existing:
            print(
                "already backed up {}; keeping {}".format(today, existing[-1].name),
                file=out,
            )
        else:
            print("would create backup for {}".format(today), file=out)
        rotate_backups(
            root,
            keep_days=keep_days,
            dry_run=True,
            extra_day=None if existing else today,
            out=out,
        )
        return None

    if existing:
        selected = existing[-1]
        print(
            "already backed up {}; keeping {}".format(today, selected.name),
            file=out,
        )
    else:
        if dump_fn is None:
            if database_url is None:
                database_url = os.environ.get("DATABASE_URL")
            if not database_url:
                raise BackupError(
                    "DATABASE_URL is required unless --dry-run is used"
                )
            database_url_for_dump = database_url

            def dump_fn(destination: Path) -> None:
                pg_custom_dump(destination, database_url_for_dump)

        selected = create_backup_set(
            root, current, dump_fn, validate_dump=validate_dump
        )
        print("created {}".format(selected.name), file=out)

    rotate_backups(root, keep_days=keep_days, dry_run=False, out=out)
    return root / selected.name


def build_argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Back up PostgreSQL in custom format into an explicitly supplied "
            "private directory, keeping a configurable number of successful "
            "days (default: 7)."
        )
    )
    parser.add_argument(
        "directory",
        nargs="?",
        help="private backup directory (or use --backup-dir)",
    )
    parser.add_argument(
        "--backup-dir",
        dest="backup_dir_option",
        metavar="DIR",
        help="private backup directory (or pass it positionally)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="show the backup and rotation plan without writing or deleting",
    )
    parser.add_argument(
        "--keep-days",
        type=int,
        default=KEEP_DAYS,
        metavar="N",
        help="successful daily sets to retain (default: %(default)s)",
    )
    parser.add_argument(
        "--validate-dump",
        action="store_true",
        help="run pg_restore --list on the staged dump before publishing it",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_argument_parser()
    arguments = parser.parse_args(argv)
    if (arguments.directory is None) == (
        arguments.backup_dir_option is None
    ):
        parser.error(
            "supply the private backup directory exactly once, either "
            "positionally or with --backup-dir"
        )
    backup_directory = (
        arguments.directory
        if arguments.directory is not None
        else arguments.backup_dir_option
    )
    try:
        run_backup(
            backup_directory,
            dry_run=arguments.dry_run,
            validate_dump=pg_restore_list if arguments.validate_dump else None,
            keep_days=arguments.keep_days,
        )
    except (BackupError, OSError) as error:
        print("backup.py: error: {}".format(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
