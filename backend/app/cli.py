"""CLI administration commands (accounts and expired trash cleanup)."""

from __future__ import annotations

import argparse
import getpass
import json
import sys
import uuid
from collections.abc import Sequence
from pathlib import Path

from email_validator import EmailNotValidError, validate_email
from fastapi_users.password import PasswordHelper
from sqlalchemy import Engine, delete, func, select
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings, get_settings
from app.core.logging import configure_logging
from app.db.session import create_db_engine, create_session_factory
from app.models.identity import AuthSession, User
from app.services.auth import normalize_email
from app.services.library import purge_expired_trash
from app.services.operations import (
    BackupVerificationError,
    backup_storage,
    backup_storage_tar_stream,
    restore_storage,
    restore_storage_tar_stream,
    run_host_recovery,
    verify_book_storage_checksums,
    verify_storage_backup,
)
from app.services.storage import (
    StorageError,
    create_storage_backend,
    staging_user_prefix,
    user_prefix_key,
)
from app.services.uploads import cleanup_expired_staging


class CliError(Exception):
    """Expected operator-facing CLI error."""


def _validate_and_normalize_email(raw_email: str) -> str:
    normalized = normalize_email(raw_email)
    try:
        info = validate_email(normalized, check_deliverability=False)
    except EmailNotValidError as exc:
        raise CliError(f"Invalid email address: {exc}") from exc
    return info.normalized.lower()


def _read_password(
    *,
    password_arg: str | None,
    password_stdin: bool,
    min_length: int,
    confirm_interactive: bool = True,
) -> str:
    if password_arg is not None and password_stdin:
        raise CliError("Specify either --password or --password-stdin, not both.")
    if password_arg is not None:
        password = password_arg
    elif password_stdin:
        password = sys.stdin.readline().rstrip("\r\n")
    else:
        if not sys.stdin.isatty():
            raise CliError("Non-interactive mode requires --password or --password-stdin.")
        password = getpass.getpass("Password (min 15 chars): ")
        if confirm_interactive:
            confirm = getpass.getpass("Confirm password: ")
            if password != confirm:
                raise CliError("Passwords do not match.")

    if len(password) < min_length:
        raise CliError(f"Password must be at least {min_length} characters.")
    if len(password) > 512:
        raise CliError("Password must be at most 512 characters.")
    return password


def _cmd_create_user(args: argparse.Namespace, session: Session, settings: Settings) -> int:
    email = _validate_and_normalize_email(args.email)
    display_name = (args.display_name or email.split("@", 1)[0]).strip()
    if not display_name or len(display_name) > 100:
        raise CliError("Display name must be between 1 and 100 non-whitespace characters.")

    password = _read_password(
        password_arg=args.password,
        password_stdin=args.password_stdin,
        min_length=settings.password_min_length,
    )

    existing = session.execute(
        select(User).where(func.lower(User.email) == email)
    ).scalar_one_or_none()
    if existing is not None:
        raise CliError(f"User already exists for email: {email}")

    password_helper = PasswordHelper()
    user = User(
        id=uuid.uuid4(),
        email=email,
        hashed_password=password_helper.hash(password),
        display_name=display_name,
        is_active=True,
        analytics_enabled=not args.disable_analytics,
        is_superuser=args.superuser,
        is_verified=False,
    )
    session.add(user)
    session.commit()
    session.refresh(user)

    print(
        json.dumps(
            {
                "action": "create-user",
                "id": str(user.id),
                "email": user.email,
                "display_name": user.display_name,
                "analytics_enabled": user.analytics_enabled,
            }
        )
    )
    return 0


def _cmd_reset_password(args: argparse.Namespace, session: Session, settings: Settings) -> int:
    email = _validate_and_normalize_email(args.email)
    user = session.execute(select(User).where(func.lower(User.email) == email)).scalar_one_or_none()
    if user is None:
        raise CliError(f"User not found: {email}")

    new_password = _read_password(
        password_arg=args.password,
        password_stdin=args.password_stdin,
        min_length=settings.password_min_length,
    )

    password_helper = PasswordHelper()
    user.hashed_password = password_helper.hash(new_password)
    revoked_result = session.execute(
        delete(AuthSession).where(AuthSession.user_id == user.id).returning(AuthSession.id)
    )
    revoked_count = len(revoked_result.scalars().all())
    session.commit()

    print(
        json.dumps(
            {
                "action": "reset-password",
                "id": str(user.id),
                "email": user.email,
                "revoked_sessions": revoked_count,
            }
        )
    )
    return 0


def _cmd_delete_user(args: argparse.Namespace, session: Session, settings: Settings) -> int:
    email = _validate_and_normalize_email(args.email)
    user = session.execute(select(User).where(func.lower(User.email) == email)).scalar_one_or_none()
    if user is None:
        raise CliError(f"User not found: {email}")

    if not args.yes:
        if not sys.stdin.isatty():
            raise CliError("Non-interactive account deletion requires --yes.")
        answer = input(f"Delete account {user.email} and all associated data? [y/N]: ").strip()
        if answer.lower() not in {"y", "yes"}:
            raise CliError("Account deletion cancelled.")

    user_id = user.id
    user_email = user.email
    storage = create_storage_backend(settings)
    try:
        removed_objects = storage.delete_prefix(user_prefix_key(user_id))
        removed_objects += storage.delete_prefix(staging_user_prefix(user_id))
    except StorageError as exc:
        raise CliError(f"Failed to delete stored user files: {exc}") from exc

    session.delete(user)
    session.commit()

    print(
        json.dumps(
            {
                "action": "delete-user",
                "id": str(user_id),
                "email": user_email,
                "storage_removed": removed_objects > 0,
                "removed_objects": removed_objects,
            }
        )
    )
    return 0


def _cmd_list_users(_args: argparse.Namespace, session: Session, _settings: Settings) -> int:
    users = list(session.execute(select(User).order_by(User.created_at.asc())).scalars().all())
    print(
        json.dumps(
            [
                {
                    "id": str(user.id),
                    "email": user.email,
                    "display_name": user.display_name,
                    "is_active": user.is_active,
                    "analytics_enabled": user.analytics_enabled,
                    "created_at": user.created_at.isoformat(),
                }
                for user in users
            ]
        )
    )
    return 0


def _cmd_purge_trash(args: argparse.Namespace, session: Session, settings: Settings) -> int:
    storage = create_storage_backend(settings)
    retention_days = (
        args.retention_days if args.retention_days is not None else settings.trash_retention_days
    )
    if retention_days < 1:
        raise CliError("--retention-days must be >= 1.")
    purged, failed = purge_expired_trash(session, storage, retention_days=retention_days)
    cleaned_staging = cleanup_expired_staging(storage)
    print(
        json.dumps(
            {
                "action": "purge-trash",
                "purged_books": purged,
                "failed_books": failed,
                "cleaned_staging_objects": cleaned_staging,
                "retention_days": retention_days,
            }
        )
    )
    return 1 if failed > 0 else 0


def _cmd_backup_storage(args: argparse.Namespace, settings: Settings) -> int:
    storage = create_storage_backend(settings)
    if args.stdout_tar:
        try:
            summary = backup_storage_tar_stream(storage, output_stream=sys.stdout.buffer)
            sys.stdout.buffer.flush()
        except (BackupVerificationError, StorageError, OSError) as exc:
            raise CliError(f"Storage backup tar failed: {exc}") from exc
        print(
            json.dumps(
                {
                    "action": "backup-storage",
                    "storage_backend": settings.storage_backend,
                    "object_count": summary.object_count,
                    "total_bytes": summary.total_bytes,
                }
            ),
            file=sys.stderr,
        )
        return 0

    if not args.output_dir:
        raise CliError("--output-dir is required unless --stdout-tar is set.")
    try:
        summary = backup_storage(storage, dest_dir=Path(args.output_dir))
    except (BackupVerificationError, StorageError, OSError) as exc:
        raise CliError(f"Storage backup failed: {exc}") from exc
    print(
        json.dumps(
            {
                "action": "backup-storage",
                "storage_backend": settings.storage_backend,
                "object_count": summary.object_count,
                "total_bytes": summary.total_bytes,
                "manifest_path": str(summary.manifest_path),
            }
        )
    )
    return 0


def _cmd_verify_backup_storage(args: argparse.Namespace, _settings: Settings) -> int:
    try:
        summary = verify_storage_backup(Path(args.input_dir))
    except (BackupVerificationError, OSError) as exc:
        raise CliError(f"Backup verification failed: {exc}") from exc
    print(
        json.dumps(
            {
                "action": "verify-backup-storage",
                "verified_objects": summary.restored_objects,
                "total_bytes": summary.total_bytes,
            }
        )
    )
    return 0


def _cmd_restore_storage(args: argparse.Namespace, settings: Settings) -> int:
    storage = create_storage_backend(settings)
    try:
        if args.stdin_tar:
            summary = restore_storage_tar_stream(
                storage,
                input_stream=sys.stdin.buffer,
                verify_checksums=not args.skip_verify,
                clean_target=args.clean,
            )
        else:
            if not args.input_dir:
                raise CliError("--input-dir is required unless --stdin-tar is set.")
            summary = restore_storage(
                storage,
                source_dir=Path(args.input_dir),
                verify_checksums=not args.skip_verify,
                clean_target=args.clean,
            )
    except (BackupVerificationError, StorageError, OSError) as exc:
        raise CliError(f"Storage restore failed: {exc}") from exc
    print(
        json.dumps(
            {
                "action": "restore-storage",
                "storage_backend": settings.storage_backend,
                "restored_objects": summary.restored_objects,
                "total_bytes": summary.total_bytes,
                "clean_target": args.clean,
            }
        )
    )
    return 0


def _cmd_verify_checksums(
    args: argparse.Namespace,
    session: Session,
    settings: Settings,
) -> int:
    user_id: uuid.UUID | None = None
    if getattr(args, "email", None):
        email = _validate_and_normalize_email(args.email)
        user = session.execute(
            select(User).where(func.lower(User.email) == email)
        ).scalar_one_or_none()
        if user is None:
            raise CliError(f"User not found: {email}")
        user_id = user.id

    storage = create_storage_backend(settings)
    result = verify_book_storage_checksums(session, storage, user_id=user_id)
    print(
        json.dumps(
            {
                "action": "verify-storage-checksums",
                "checked_books": result.checked_books,
                "verified_books": result.verified_books,
                "missing_books": result.missing_books,
                "mismatched_books": result.mismatched_books,
            }
        )
    )
    return 1 if (result.missing_books or result.mismatched_books) else 0


def _cmd_recover(
    _args: argparse.Namespace,
    engine: Engine,
    session_factory: sessionmaker[Session],
    settings: Settings,
) -> int:
    storage = create_storage_backend(settings)
    result = run_host_recovery(
        engine,
        session_factory,
        storage,
        abandon_seconds=settings.activity_abandon_seconds,
    )
    print(json.dumps({"action": "recover", **result}))
    return 0


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m app.cli",
        description="Dogear account administration CLI",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    create_parser = subparsers.add_parser("create-user", help="Provision a new account")
    create_parser.add_argument("--email", required=True, help="Account email address")
    create_parser.add_argument("--display-name", help="Display name (default: email local part)")
    create_parser.add_argument("--password", help="Password (min 15 chars)")
    create_parser.add_argument(
        "--password-stdin",
        action="store_true",
        help="Read password from stdin",
    )
    create_parser.add_argument(
        "--disable-analytics",
        action="store_true",
        help="Initialize account with analytics_enabled=false",
    )
    create_parser.add_argument(
        "--superuser",
        action="store_true",
        help="Grant is_superuser flag",
    )

    reset_parser = subparsers.add_parser(
        "reset-password",
        help="Reset an account password and revoke active sessions",
    )
    reset_parser.add_argument("--email", required=True, help="Account email address")
    reset_parser.add_argument("--password", help="New password (min 15 chars)")
    reset_parser.add_argument(
        "--password-stdin",
        action="store_true",
        help="Read new password from stdin",
    )

    delete_parser = subparsers.add_parser(
        "delete-user",
        help="Delete an account, its sessions, and stored user data",
    )
    delete_parser.add_argument("--email", required=True, help="Account email address")
    delete_parser.add_argument(
        "--yes",
        action="store_true",
        help="Confirm deletion without interactive prompt",
    )

    subparsers.add_parser("list-users", help="List accounts without sensitive credentials")

    purge_parser = subparsers.add_parser(
        "purge-trash",
        help="Permanently delete trashed books past retention and remove stored files",
    )
    purge_parser.add_argument(
        "--retention-days",
        type=int,
        help="Override configured trash retention window in days",
    )

    backup_storage_parser = subparsers.add_parser(
        "backup-storage",
        help="Export persistent storage objects with SHA-256 manifest",
    )
    backup_storage_parser.add_argument(
        "--output-dir",
        help="Destination directory for storage backup bundle",
    )
    backup_storage_parser.add_argument(
        "--stdout-tar",
        action="store_true",
        help="Stream backup files and storage-manifest.json as a tar archive on stdout",
    )

    verify_backup_parser = subparsers.add_parser(
        "verify-backup-storage",
        help="Verify storage-manifest.json and all backed-up file SHA-256 digests",
    )
    verify_backup_parser.add_argument(
        "--input-dir",
        required=True,
        help="Backup storage directory containing storage-manifest.json and files/",
    )

    restore_storage_parser = subparsers.add_parser(
        "restore-storage",
        help="Verify manifest digests and restore storage objects",
    )
    restore_storage_parser.add_argument(
        "--input-dir",
        help="Source storage backup directory containing storage-manifest.json",
    )
    restore_storage_parser.add_argument(
        "--stdin-tar",
        action="store_true",
        help="Read backup storage tar stream from stdin",
    )
    restore_storage_parser.add_argument(
        "--clean",
        action="store_true",
        help="Delete existing persistent users/ objects before restoring",
    )
    restore_storage_parser.add_argument(
        "--skip-verify",
        action="store_true",
        help="Skip SHA-256 verification before uploading files",
    )

    verify_parser = subparsers.add_parser(
        "verify-storage-checksums",
        help="Verify every book record matches its stored original SHA-256 checksum",
    )
    verify_parser.add_argument(
        "--email",
        help="Optional account email filter to scope checksum verification",
    )
    subparsers.add_parser(
        "recover",
        help="Run staging cleanup, interrupted processing recovery, and stale session closure",
    )
    return parser


def run_cli(
    argv: Sequence[str] | None = None,
    *,
    settings: Settings | None = None,
    engine: Engine | None = None,
) -> int:
    """Execute a CLI subcommand and return its process exit code."""
    parser = _build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    resolved_settings = settings or get_settings()

    if engine is None:
        configure_logging(log_level="WARNING", log_json=resolved_settings.log_json)

    storage_only_handlers = {
        "backup-storage": _cmd_backup_storage,
        "verify-backup-storage": _cmd_verify_backup_storage,
        "restore-storage": _cmd_restore_storage,
    }
    if args.command in storage_only_handlers:
        try:
            return storage_only_handlers[args.command](args, resolved_settings)
        except CliError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 1

    owned_engine = create_db_engine(resolved_settings) if engine is None else None
    active_engine = engine or owned_engine
    assert active_engine is not None
    session_factory: sessionmaker[Session] = create_session_factory(active_engine)

    db_handlers = {
        "create-user": _cmd_create_user,
        "reset-password": _cmd_reset_password,
        "delete-user": _cmd_delete_user,
        "list-users": _cmd_list_users,
        "purge-trash": _cmd_purge_trash,
        "verify-storage-checksums": _cmd_verify_checksums,
    }

    try:
        if args.command == "recover":
            return _cmd_recover(args, active_engine, session_factory, resolved_settings)
        with session_factory() as session:
            return db_handlers[args.command](args, session, resolved_settings)
    except CliError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    finally:
        if owned_engine is not None:
            owned_engine.dispose()


def main() -> None:
    """Entrypoint for python -m app.cli."""
    raise SystemExit(run_cli())


if __name__ == "__main__":
    main()
