"""Tests for Alembic configuration and migration scripts."""

from __future__ import annotations

import io
from contextlib import redirect_stdout
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory


def test_alembic_migrations_generate_all_m1_through_m10_sql() -> None:
    """Verify Alembic loads cleanly and renders 0001..0007 migrations offline."""
    backend_root = Path(__file__).resolve().parent.parent
    alembic_ini = backend_root / "alembic.ini"
    cfg = Config(str(alembic_ini))
    cfg.set_main_option("script_location", str(backend_root / "alembic"))

    script_dir = ScriptDirectory.from_config(cfg)
    assert script_dir.get_heads() == ["0007_reading_sessions_table"]

    sql_buffer = io.StringIO()
    cfg.output_buffer = sql_buffer
    with redirect_stdout(sql_buffer):
        command.upgrade(cfg, "head", sql=True)

    rendered_sql = sql_buffer.getvalue()
    assert "CREATE EXTENSION IF NOT EXISTS pg_search" in rendered_sql
    assert "CREATE TABLE users" in rendered_sql
    assert "CREATE TABLE auth_sessions" in rendered_sql
    assert "uq_users_email_lower" in rendered_sql
    assert "uq_auth_sessions_token_hash" in rendered_sql
    assert "CREATE TABLE folders" in rendered_sql
    assert "CREATE TABLE books" in rendered_sql
    assert "uq_folders_sibling_name" in rendered_sql
    assert "fk_books_user_id_folder_id_folders" in rendered_sql
    assert "ix_books_user_id_deleted_at" in rendered_sql
    assert "CREATE TABLE document_text" in rendered_sql
    assert "uq_document_text_book_id_position" in rendered_sql
    assert "ix_document_text_paradedb" in rendered_sql
    assert "CREATE TABLE reading_progress" in rendered_sql
    assert "ck_reading_progress_completed_at_consistency" in rendered_sql
    assert "ix_reading_progress_last_read_at" in rendered_sql
    assert "CREATE TABLE highlights" in rendered_sql
    assert "ck_highlights_selected_text_nonempty" in rendered_sql
    assert "ck_highlights_color_valid" in rendered_sql
    assert "ix_highlights_book_id_created_at" in rendered_sql
    assert "CREATE TABLE bookmarks" in rendered_sql
    assert "ix_bookmarks_book_id_created_at" in rendered_sql
    assert "uq_bookmarks_book_id_position" in rendered_sql
    assert "CREATE TABLE reading_sessions" in rendered_sql
    assert "ck_reading_sessions_active_duration_nonnegative" in rendered_sql
    assert "ix_reading_sessions_book_id_started_at" in rendered_sql
    assert "ix_reading_sessions_open_heartbeat" in rendered_sql
