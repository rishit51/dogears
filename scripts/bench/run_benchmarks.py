#!/usr/bin/env python3
"""Reproducible M12 backend benchmark runner against a disposable Compose stack."""

from __future__ import annotations

import argparse
import concurrent.futures
from dataclasses import dataclass
import hashlib
import io
import json
import math
import os
from pathlib import Path
import platform
import subprocess
import tempfile
import threading
import time
import urllib.parse
import uuid
import zipfile

import httpx
from pypdf import PdfReader, PdfWriter

from fixtures import build_large_pdf, build_long_epub


DEFAULT_PASSWORD = "BenchPassword!2026"


def percentile(sorted_values: list[float], pct: float) -> float:
    """Compute linear-interpolated percentile in milliseconds."""
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return float(sorted_values[0])
    rank = (pct / 100.0) * (len(sorted_values) - 1)
    low = int(math.floor(rank))
    high = int(math.ceil(rank))
    if low == high:
        return float(sorted_values[low])
    weight = rank - low
    return float(sorted_values[low] * (1.0 - weight) + sorted_values[high] * weight)


def summarize_ms(samples: list[float], *, total_bytes: int = 0) -> dict[str, object]:
    """Summarize latency samples in ms with explicit sample count."""
    ordered = sorted(samples)
    summary: dict[str, object] = {
        "count": len(ordered),
        "min_ms": round(ordered[0], 2) if ordered else 0.0,
        "p50_ms": round(percentile(ordered, 50), 2),
        "p95_ms": round(percentile(ordered, 95), 2),
        "p99_ms": round(percentile(ordered, 99), 2),
        "max_ms": round(ordered[-1], 2) if ordered else 0.0,
        "mean_ms": round(sum(ordered) / len(ordered), 2) if ordered else 0.0,
    }
    if total_bytes:
        summary["total_bytes"] = total_bytes
    return summary


@dataclass
class ReaderAccount:
    email: str
    password: str
    user_id: str
    folder_id: str
    seeded_search_book_id: str
    pdf_book_id: str = ""
    pdf_size_bytes: int = 0
    epub_book_id: str = ""
    epub_spine_resources: list[str] | None = None
    epub_css_hrefs: list[str] | None = None
    pdf_progress_version: int = 0
    epub_progress_version: int = 0


class ApiSession:
    """Thread-bound HTTP client managing session cookies and CSRF tokens."""

    def __init__(self, base_url: str, timeout: float = 120.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.client = httpx.Client(
            base_url=self.base_url,
            timeout=httpx.Timeout(timeout, connect=10.0),
            headers={"Origin": self.base_url},
            follow_redirects=False,
        )
        self.csrf_token: str = ""

    def close(self) -> None:
        self.client.close()

    def refresh_csrf(self) -> str:
        resp = self.client.get("/api/v1/auth/csrf")
        resp.raise_for_status()
        token = resp.json().get("token")
        if not token:
            raise RuntimeError("Missing token from /api/v1/auth/csrf")
        self.csrf_token = str(token)
        return self.csrf_token

    def login(self, email: str, password: str) -> None:
        self.refresh_csrf()
        resp = self.client.post(
            "/api/v1/auth/login",
            json={"email": email, "password": password},
            headers={"X-CSRF-Token": self.csrf_token, "Origin": self.base_url},
        )
        resp.raise_for_status()
        # Session rotation refreshes CSRF binding after login.
        self.refresh_csrf()

    def get(self, path: str, *, headers: dict[str, str] | None = None) -> httpx.Response:
        resp = self.client.get(path, headers=headers)
        resp.raise_for_status()
        return resp

    def post_json(self, path: str, payload: dict[str, object]) -> httpx.Response:
        resp = self.client.post(
            path,
            json=payload,
            headers={"X-CSRF-Token": self.csrf_token, "Origin": self.base_url},
        )
        resp.raise_for_status()
        return resp

    def put_json(self, path: str, payload: dict[str, object]) -> httpx.Response:
        resp = self.client.put(
            path,
            json=payload,
            headers={"X-CSRF-Token": self.csrf_token, "Origin": self.base_url},
        )
        resp.raise_for_status()
        return resp

    def upload_bytes_and_wait(
        self,
        *,
        content: bytes,
        mime_type: str,
        filename: str,
        timeout_seconds: float = 180.0,
    ) -> dict[str, object]:
        resp = self.client.post(
            "/api/v1/uploads",
            files={"file": (filename, io.BytesIO(content), mime_type)},
            headers={"X-CSRF-Token": self.csrf_token, "Origin": self.base_url},
        )
        resp.raise_for_status()
        payload = resp.json()
        book_id = str(payload["book_id"])
        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            book_resp = self.get(f"/api/v1/books/{book_id}")
            book = book_resp.json()
            status = book.get("processing_status")
            if status in {"READY", "READY_WITH_WARNINGS"}:
                return dict(book)
            if status == "FAILED":
                raise RuntimeError(
                    f"Upload {filename} failed processing: {book.get('processing_error')}"
                )
            time.sleep(0.15)
        raise TimeoutError(f"Timed out waiting for upload {filename} ({book_id})")

    def upload_and_wait(
        self,
        *,
        file_path: Path,
        mime_type: str,
        filename: str | None = None,
        timeout_seconds: float = 180.0,
    ) -> dict[str, object]:
        return self.upload_bytes_and_wait(
            content=file_path.read_bytes(),
            mime_type=mime_type,
            filename=filename or file_path.name,
            timeout_seconds=timeout_seconds,
        )


def make_unique_pdf_bytes(template_bytes: bytes, tag: str) -> bytes:
    """Clone a template PDF with unique metadata so each background upload gets a distinct SHA-256."""
    reader = PdfReader(io.BytesIO(template_bytes))
    writer = PdfWriter()
    writer.clone_document_from_reader(reader)
    writer.add_metadata({"/Keywords": tag})
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def make_unique_epub_bytes(template_bytes: bytes, tag: str) -> bytes:
    """Append a ZIP comment so each background EPUB upload gets a distinct SHA-256 cleanly."""
    out = io.BytesIO(template_bytes)
    buf = io.BytesIO(out.getvalue())
    with zipfile.ZipFile(buf, "a") as zf:
        zf.comment = tag.encode("utf-8")
    return buf.getvalue()


def run_compose(
    compose_files: list[str],
    project_name: str,
    args: list[str],
    *,
    input_text: str | None = None,
) -> subprocess.CompletedProcess[str]:
    cmd = ["docker", "compose", "-p", project_name]
    for path in compose_files:
        cmd.extend(["-f", path])
    cmd.extend(args)
    try:
        return subprocess.run(
            cmd,
            input=input_text,
            text=True,
            capture_output=True,
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        raise RuntimeError(
            f"Compose command failed ({exc.returncode}): {' '.join(cmd)}\n"
            f"STDOUT:\n{exc.stdout}\nSTDERR:\n{exc.stderr}"
        ) from exc


def seed_database(
    *,
    compose_files: list[str],
    project_name: str,
    reader_count: int,
    seeded_books_per_reader: int,
    ingest_accounts: int,
    password: str,
) -> dict[str, object]:
    """Bulk-seed accounts, folders, 10k-scale library rows, and ParadeDB document_text inside backend."""
    script = f"""
import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import uuid
from decimal import Decimal

from fastapi_users.password import PasswordHelper
from sqlalchemy import insert

from app.core.config import get_settings
from app.db.session import create_async_db_engine, create_async_session_factory
from app.models.document import DocumentText
from app.models.identity import User
from app.models.library import Book, Folder
from app.models.reading import ReadingProgress

PASSWORD_HASH = PasswordHelper().hash({password!r})
NOW = datetime.now(timezone.utc)


async def main() -> None:
    reader_count = {reader_count}
    books_per_reader = {seeded_books_per_reader}
    ingest_count = {ingest_accounts}
    manifest = {{"readers": [], "ingesters": []}}

    settings = get_settings()
    engine = create_async_db_engine(settings)
    session_factory = create_async_session_factory(engine)
    async with session_factory() as session:
        users_rows = []
        folders_rows = []
        books_rows = []
        progress_rows = []
        doc_text_rows = []

        for idx in range(ingest_count):
            uid = uuid.uuid4()
            email = f"bench_ingest_{{idx:02d}}@bench.example"
            users_rows.append({{
                "id": uid,
                "email": email,
                "hashed_password": PASSWORD_HASH,
                "is_active": True,
                "is_superuser": False,
                "is_verified": True,
                "display_name": f"Bench Ingest {{idx:02d}}",
                "analytics_enabled": False,
            }})
            manifest["ingesters"].append({{"email": email, "user_id": str(uid)}})

        for r in range(reader_count):
            uid = uuid.uuid4()
            email = f"bench_reader_{{r:02d}}@bench.example"
            users_rows.append({{
                "id": uid,
                "email": email,
                "hashed_password": PASSWORD_HASH,
                "is_active": True,
                "is_superuser": False,
                "is_verified": True,
                "display_name": f"Bench Reader {{r:02d}}",
                "analytics_enabled": False,
            }})

            user_folder_ids = []
            for f_idx in range(5):
                fid = uuid.uuid4()
                user_folder_ids.append(fid)
                folders_rows.append({{
                    "id": fid,
                    "user_id": uid,
                    "parent_id": None,
                    "name": f"Collection {{f_idx:02d}}",
                }})

            seeded_search_book_id = None
            for b in range(books_per_reader):
                bid = uuid.uuid4()
                is_pdf = (b % 2 == 0)
                fmt = "PDF" if is_pdf else "EPUB"
                ext = "pdf" if is_pdf else "epub"
                folder_id = user_folder_ids[b % len(user_folder_ids)] if (b % 3 != 0) else None
                checksum = hashlib.sha256(f"{{r}}-{{b}}".encode()).hexdigest()
                title = f"Archive Volume {{r:02d}}-{{b:04d}} Meridian Studies"
                if b == 0:
                    seeded_search_book_id = str(bid)
                books_rows.append({{
                    "id": bid,
                    "user_id": uid,
                    "folder_id": folder_id,
                    "title": title,
                    "original_filename": f"volume_{{b:04d}}.{{ext}}",
                    "author": f"Author {{(b % 40):02d}}",
                    "description": "Synthetic M12 scale benchmark catalog entry",
                    "format": fmt,
                    "page_count": 120 if is_pdf else 24,
                    "table_of_contents": None,
                    "file_size_bytes": 262144,
                    "checksum": checksum,
                    "has_cover": False,
                    "search_available": True,
                    "processing_status": "READY",
                    "processing_error": None,
                    "metadata_overrides": {{}},
                    "created_at": NOW - timedelta(minutes=b),
                    "updated_at": NOW - timedelta(minutes=b),
                    "deleted_at": None,
                }})

                # Seed ReadingProgress on the most recent 200 books per account
                if b < 200:
                    progress_rows.append({{
                        "book_id": bid,
                        "current_position": (
                            {{"kind": "pdf", "page_index": 12, "offset_ratio": 0.25}}
                            if is_pdf
                            else {{"kind": "epub", "spine_ref": "chapter-01.xhtml", "anchor": "v1:res:p0:0:0.100000"}}
                        ),
                        "current_progress": Decimal("15.50"),
                        "furthest_progress": Decimal("15.50"),
                        "is_completed": False,
                        "completed_at": None,
                        "version": 1,
                        "last_read_at": NOW - timedelta(seconds=(r * 1000 + b)),
                    }})

                # Seed 2 ParadeDB-indexed document_text rows per book (20k rows at 10k books)
                for p in range(2):
                    src_ref = f"page-{{p+1}}" if is_pdf else f"OPS/chapter-{{p+1:02d}}.xhtml"
                    phrase = "meridian signal" if (b % 5 == 0 or b == 0) else "catalog reference"
                    doc_text_rows.append({{
                        "book_id": bid,
                        "position": p,
                        "source_reference": src_ref,
                        "content": (
                            f"Book {{r:02d}}-{{b:04d}} section {{p+1}} contains {{phrase}} "
                            f"telemetry and benchtoken_{{r:02d}}_{{b % 25:02d}} for ParadeDB search."
                        ),
                    }})

            manifest["readers"].append({{
                "email": email,
                "user_id": str(uid),
                "folder_id": str(user_folder_ids[0]),
                "seeded_search_book_id": seeded_search_book_id,
            }})

        await session.execute(insert(User), users_rows)
        await session.execute(insert(Folder), folders_rows)
        for start in range(0, len(books_rows), 2000):
            await session.execute(insert(Book), books_rows[start:start+2000])
        for start in range(0, len(progress_rows), 2000):
            await session.execute(insert(ReadingProgress), progress_rows[start:start+2000])
        for start in range(0, len(doc_text_rows), 2000):
            await session.execute(insert(DocumentText), doc_text_rows[start:start+2000])
        await session.commit()
    await engine.dispose()

    import json
    print(json.dumps(manifest))


asyncio.run(main())
"""
    t0 = time.perf_counter()
    res = run_compose(
        compose_files,
        project_name,
        ["exec", "-T", "backend", "python", "-"],
        input_text=script,
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    manifest = json.loads(res.stdout.strip().splitlines()[-1])
    manifest["seed_elapsed_ms"] = round(elapsed_ms, 2)
    return manifest


def fetch_backend_metrics(compose_files: list[str], project_name: str) -> dict[str, object]:
    res = run_compose(
        compose_files,
        project_name,
        [
            "exec",
            "-T",
            "backend",
            "python",
            "-c",
            "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/metrics').read().decode())",
        ],
    )
    lines = [
        line.strip()
        for line in res.stdout.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    return {"prometheus_samples": lines}


def fetch_container_stats(compose_files: list[str], project_name: str) -> list[dict[str, str]]:
    res = run_compose(
        compose_files,
        project_name,
        ["ps", "-q"],
    )
    ids = [line.strip() for line in res.stdout.splitlines() if line.strip()]
    if not ids:
        return []
    stats = subprocess.run(
        ["docker", "stats", "--no-stream", "--format", "{{json .}}", *ids],
        text=True,
        capture_output=True,
        check=True,
    )
    return [json.loads(line) for line in stats.stdout.splitlines() if line.strip()]


def collect_environment_info(base_url: str, compose_files: list[str], project_name: str) -> dict[str, object]:
    cpu_count = os.cpu_count()
    mem_bytes = None
    try:
        with open("/proc/meminfo", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MemTotal:"):
                    mem_bytes = int(line.split()[1]) * 1024
                    break
    except OSError:
        pass
    docker_info = subprocess.run(
        ["docker", "info", "--format", "{{.NCPU}} CPUs, {{.MemTotal}} bytes, {{.ServerVersion}}"],
        text=True,
        capture_output=True,
        check=True,
    ).stdout.strip()
    return {
        "hostname": platform.node(),
        "os": platform.platform(),
        "python": platform.python_version(),
        "httpx": httpx.__version__,
        "host_logical_cpus": cpu_count,
        "host_ram_bytes": mem_bytes,
        "docker_engine": docker_info,
        "compose_files": compose_files,
        "base_url": base_url,
        "storage_backend": "local",
        "container_limits_note": "compose.bench.yaml caps db at 1.0 CPU / 1024m and backend at 1.0 CPU / 1024m",
        "container_stats_post_run": fetch_container_stats(compose_files, project_name),
    }


def upload_reader_books(
    *,
    base_url: str,
    readers: list[ReaderAccount],
    large_pdf_path: Path,
    standard_pdf_path: Path,
    long_epub_path: Path,
) -> None:
    """Upload real PDF + 40-chapter EPUB books via HTTP so every reader has live storage/search assets."""
    for idx, reader in enumerate(readers):
        sess = ApiSession(base_url)
        try:
            sess.login(reader.email, reader.password)
            pdf_path = large_pdf_path if idx == 0 else standard_pdf_path
            pdf_book = sess.upload_and_wait(
                file_path=pdf_path,
                mime_type="application/pdf",
                filename=f"bench_pdf_{idx:02d}.pdf",
            )
            reader.pdf_book_id = str(pdf_book["id"])
            reader.pdf_size_bytes = int(pdf_book["file_size_bytes"])

            epub_book = sess.upload_and_wait(
                file_path=long_epub_path,
                mime_type="application/epub+zip",
                filename=f"bench_epub_{idx:02d}.epub",
            )
            reader.epub_book_id = str(epub_book["id"])

            manifest = sess.get(f"/api/v1/books/{reader.epub_book_id}/manifest").json()
            reader.epub_spine_resources = [str(item["href"]) for item in manifest["spine"]]
            reader.epub_css_hrefs = [
                str(res["href"])
                for res in manifest["resources"]
                if "css" in str(res.get("media_type", ""))
            ]
        finally:
            sess.close()


def measure_cold_and_warm_opens_during_ingestion(
    *,
    base_url: str,
    reader0: ReaderAccount,
    ingester_emails: list[str],
    password: str,
    standard_pdf_path: Path,
    long_epub_path: Path,
) -> dict[str, object]:
    """Measure cold/warm PDF (124 MiB) & 40-chapter EPUB opens during active background uploads."""
    stop_event = threading.Event()
    ingest_stats = {"uploads_completed": 0, "errors": []}
    ingest_lock = threading.Lock()

    base_pdf_bytes = standard_pdf_path.read_bytes()
    base_epub_bytes = long_epub_path.read_bytes()

    def ingest_worker(email: str, worker_idx: int) -> None:
        sess = ApiSession(base_url)
        try:
            sess.login(email, password)
            seq = 0
            while not stop_event.is_set():
                use_epub = (seq % 2 == 1)
                tag = f"cw-w{worker_idx}-{seq}-{uuid.uuid4().hex[:8]}"
                if use_epub:
                    content = make_unique_epub_bytes(base_epub_bytes, tag)
                    mime = "application/epub+zip"
                    ext = "epub"
                else:
                    content = make_unique_pdf_bytes(base_pdf_bytes, tag)
                    mime = "application/pdf"
                    ext = "pdf"
                sess.upload_bytes_and_wait(
                    content=content,
                    mime_type=mime,
                    filename=f"bg_ingest_w{worker_idx}_{seq}.{ext}",
                )
                with ingest_lock:
                    ingest_stats["uploads_completed"] = int(ingest_stats["uploads_completed"]) + 1
                seq += 1
        except Exception as exc:  # noqa: BLE001
            with ingest_lock:
                ingest_stats["errors"].append(f"{email}: {exc}")
        finally:
            sess.close()

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(ingester_emails)) as pool:
        futures = [
            pool.submit(ingest_worker, email, idx)
            for idx, email in enumerate(ingester_emails)
        ]
        # Give background ingesters a head start so active uploads/processing are in-flight.
        time.sleep(0.8)

        pdf_cold_totals_ms: list[float] = []
        pdf_cold_first_range_ms: list[float] = []
        pdf_warm_range_ms: list[float] = []
        pdf_cold_bytes = 0
        pdf_warm_bytes = 0

        epub_cold_totals_ms: list[float] = []
        epub_cold_first_chapter_ms: list[float] = []
        epub_warm_chapter_ms: list[float] = []
        epub_cold_bytes = 0
        epub_warm_bytes = 0

        # Cold open rounds (fresh HTTP connection + login each round -> uncached TCP/session + initial fetch)
        for _ in range(5):
            sess = ApiSession(base_url)
            try:
                sess.login(reader0.email, reader0.password)
                t0 = time.perf_counter()
                r_meta = sess.get(f"/api/v1/books/{reader0.pdf_book_id}")
                r_out = sess.get(f"/api/v1/books/{reader0.pdf_book_id}/outline")
                r_prog = sess.get(f"/api/v1/books/{reader0.pdf_book_id}/progress")
                t_range0 = time.perf_counter()
                r_range = sess.get(
                    f"/api/v1/books/{reader0.pdf_book_id}/content",
                    headers={"Range": "bytes=0-65535"},
                )
                t1 = time.perf_counter()
                if r_range.status_code != 206:
                    raise RuntimeError(f"Expected 206 Range response, got {r_range.status_code}")
                pdf_cold_totals_ms.append((t1 - t0) * 1000.0)
                pdf_cold_first_range_ms.append((t1 - t_range0) * 1000.0)
                pdf_cold_bytes += (
                    len(r_meta.content)
                    + len(r_out.content)
                    + len(r_prog.content)
                    + len(r_range.content)
                )
            finally:
                sess.close()

            sess_e = ApiSession(base_url)
            try:
                sess_e.login(reader0.email, reader0.password)
                t0 = time.perf_counter()
                e_meta = sess_e.get(f"/api/v1/books/{reader0.epub_book_id}")
                e_man = sess_e.get(f"/api/v1/books/{reader0.epub_book_id}/manifest")
                e_prog = sess_e.get(f"/api/v1/books/{reader0.epub_book_id}/progress")
                spine = e_man.json()["spine"]
                first_href = str(spine[0]["href"])
                t_ch0 = time.perf_counter()
                e_ch = sess_e.get(first_href)
                t1 = time.perf_counter()
                epub_cold_totals_ms.append((t1 - t0) * 1000.0)
                epub_cold_first_chapter_ms.append((t1 - t_ch0) * 1000.0)
                epub_cold_bytes += (
                    len(e_meta.content)
                    + len(e_man.content)
                    + len(e_prog.content)
                    + len(e_ch.content)
                )
            finally:
                sess_e.close()

        # Warm adjacent range/chapter reads on an already-open keep-alive session
        warm_sess = ApiSession(base_url)
        try:
            warm_sess.login(reader0.email, reader0.password)
            # Warm range reads across consecutive 64 KiB chunks of the 124 MiB PDF
            for chunk_idx in range(1, 31):
                start = chunk_idx * 65536
                end = start + 65535
                t0 = time.perf_counter()
                resp = warm_sess.get(
                    f"/api/v1/books/{reader0.pdf_book_id}/content",
                    headers={"Range": f"bytes={start}-{end}"},
                )
                elapsed = (time.perf_counter() - t0) * 1000.0
                if resp.status_code != 206:
                    raise RuntimeError(f"Expected 206 Range response, got {resp.status_code}")
                pdf_warm_range_ms.append(elapsed)
                pdf_warm_bytes += len(resp.content)

            # Warm sequential chapter loads across the 40-chapter EPUB
            spine_hrefs = reader0.epub_spine_resources or []
            for ch_idx in range(30):
                href = spine_hrefs[(ch_idx + 1) % len(spine_hrefs)]
                t0 = time.perf_counter()
                resp = warm_sess.get(href)
                elapsed = (time.perf_counter() - t0) * 1000.0
                epub_warm_chapter_ms.append(elapsed)
                epub_warm_bytes += len(resp.content)
        finally:
            warm_sess.close()

        stop_event.set()
        for fut in futures:
            fut.result()

    return {
        "background_ingestion": ingest_stats,
        "large_pdf_cold_open_total": summarize_ms(pdf_cold_totals_ms, total_bytes=pdf_cold_bytes),
        "large_pdf_cold_first_range_64k": summarize_ms(pdf_cold_first_range_ms),
        "large_pdf_warm_adjacent_range_64k": summarize_ms(
            pdf_warm_range_ms, total_bytes=pdf_warm_bytes
        ),
        "long_epub_cold_open_total": summarize_ms(epub_cold_totals_ms, total_bytes=epub_cold_bytes),
        "long_epub_cold_first_chapter": summarize_ms(epub_cold_first_chapter_ms),
        "long_epub_warm_adjacent_chapter": summarize_ms(
            epub_warm_chapter_ms, total_bytes=epub_warm_bytes
        ),
    }


def run_concurrent_readers(
    *,
    base_url: str,
    readers: list[ReaderAccount],
    iterations_per_reader: int,
    ingester_emails: list[str] | None = None,
    password: str = DEFAULT_PASSWORD,
    standard_pdf_path: Path | None = None,
) -> dict[str, object]:
    """Run 10 concurrent authenticated reader loops measuring library, search, sync, and content reads."""
    barrier = threading.Barrier(len(readers))
    stop_ingest = threading.Event()
    bg_stats = {"uploads_completed": 0, "errors": []}
    bg_lock = threading.Lock()

    base_bg_pdf_bytes = standard_pdf_path.read_bytes() if standard_pdf_path is not None else b""

    def bg_worker(email: str, worker_idx: int) -> None:
        assert standard_pdf_path is not None
        sess = ApiSession(base_url)
        try:
            sess.login(email, password)
            seq = 0
            while not stop_ingest.is_set():
                tag = f"concurrent-w{worker_idx}-{seq}-{uuid.uuid4().hex[:8]}"
                sess.upload_bytes_and_wait(
                    content=make_unique_pdf_bytes(base_bg_pdf_bytes, tag),
                    mime_type="application/pdf",
                    filename=f"concurrent_bg_{worker_idx}_{seq}.pdf",
                )
                with bg_lock:
                    bg_stats["uploads_completed"] = int(bg_stats["uploads_completed"]) + 1
                seq += 1
        except Exception as exc:  # noqa: BLE001
            with bg_lock:
                bg_stats["errors"].append(f"{email}: {exc}")
        finally:
            sess.close()

    def reader_worker(reader: ReaderAccount) -> dict[str, object]:
        sess = ApiSession(base_url)
        library_ms: list[float] = []
        library_home_ms: list[float] = []
        library_search_ms: list[float] = []
        in_book_search_ms: list[float] = []
        progress_sync_ms: list[float] = []
        pdf_range_ms: list[float] = []
        epub_chapter_ms: list[float] = []
        pdf_bytes = 0
        epub_bytes = 0
        errors: list[str] = []

        try:
            sess.login(reader.email, reader.password)
            # Fetch initial progress versions before synchronized workload
            pdf_ver = int(sess.get(f"/api/v1/books/{reader.pdf_book_id}/progress").json()["version"])
            epub_ver = int(sess.get(f"/api/v1/books/{reader.epub_book_id}/progress").json()["version"])

            barrier.wait(timeout=30.0)
            spine_hrefs = reader.epub_spine_resources or []

            for step in range(iterations_per_reader):
                # 1. Library grid page
                t0 = time.perf_counter()
                sess.get("/api/v1/books?limit=30")
                library_ms.append((time.perf_counter() - t0) * 1000.0)

                # 2. Home last-read widget query
                t0 = time.perf_counter()
                sess.get("/api/v1/books?sort=last_read&limit=1")
                library_home_ms.append((time.perf_counter() - t0) * 1000.0)

                # 3. Library catalog search / folder filter
                t0 = time.perf_counter()
                if step % 2 == 0:
                    sess.get(f"/api/v1/books?folder_id={reader.folder_id}&limit=30")
                else:
                    sess.get("/api/v1/books?q=Meridian&limit=30")
                library_search_ms.append((time.perf_counter() - t0) * 1000.0)

                # 4. In-book ParadeDB search (alternating real 40-chapter EPUB & seeded 10k-scale book)
                target_search_book = (
                    reader.epub_book_id if step % 2 == 0 else reader.seeded_search_book_id
                )
                query = "meridian signal"
                t0 = time.perf_counter()
                search_res = sess.post_json(
                    f"/api/v1/books/{target_search_book}/search",
                    {"q": query, "limit": 30},
                )
                in_book_search_ms.append((time.perf_counter() - t0) * 1000.0)
                if not search_res.json().get("items"):
                    raise RuntimeError(f"Expected search hits in {target_search_book}")

                # 5. Changed progress sync (alternating PDF page change and EPUB spine change)
                if step % 2 == 0:
                    page_idx = step % 8
                    pct = round(((page_idx + 1) / 8.0) * 100.0, 2)
                    t0 = time.perf_counter()
                    upd = sess.put_json(
                        f"/api/v1/books/{reader.pdf_book_id}/progress",
                        {
                            "expected_version": pdf_ver,
                            "current_position": {
                                "kind": "pdf",
                                "page_index": page_idx,
                                "offset_ratio": 0.25,
                            },
                            "current_progress": pct,
                        },
                    )
                    progress_sync_ms.append((time.perf_counter() - t0) * 1000.0)
                    pdf_ver = int(upd.json()["version"])
                else:
                    ch_idx = step % len(spine_hrefs)
                    pct = round(((ch_idx + 1) / float(len(spine_hrefs))) * 100.0, 2)
                    res_id = spine_hrefs[ch_idx].rsplit("/", 1)[-1]
                    t0 = time.perf_counter()
                    upd = sess.put_json(
                        f"/api/v1/books/{reader.epub_book_id}/progress",
                        {
                            "expected_version": epub_ver,
                            "current_position": {
                                "kind": "epub",
                                "spine_ref": f"OPS/chapter-{ch_idx+1:02d}.xhtml",
                                "anchor": f"v1:{res_id}:@0:0:0.000000",
                            },
                            "current_progress": pct,
                        },
                    )
                    progress_sync_ms.append((time.perf_counter() - t0) * 1000.0)
                    epub_ver = int(upd.json()["version"])

                # 6. Adjacent PDF range read & EPUB chapter read
                chunk_size = min(65536, max(1, reader.pdf_size_bytes))
                max_start = max(0, reader.pdf_size_bytes - chunk_size)
                r_start = (step * 65536) % (max_start + 1) if max_start > 0 else 0
                r_end = min(reader.pdf_size_bytes - 1, r_start + chunk_size - 1)
                t0 = time.perf_counter()
                r_resp = sess.get(
                    f"/api/v1/books/{reader.pdf_book_id}/content",
                    headers={"Range": f"bytes={r_start}-{r_end}"},
                )
                pdf_range_ms.append((time.perf_counter() - t0) * 1000.0)
                pdf_bytes += len(r_resp.content)

                href = spine_hrefs[step % len(spine_hrefs)]
                t0 = time.perf_counter()
                c_resp = sess.get(href)
                epub_chapter_ms.append((time.perf_counter() - t0) * 1000.0)
                epub_bytes += len(c_resp.content)

            reader.pdf_progress_version = pdf_ver
            reader.epub_progress_version = epub_ver
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{reader.email}: {exc}")
        finally:
            sess.close()

        return {
            "library_ms": library_ms,
            "library_home_ms": library_home_ms,
            "library_search_ms": library_search_ms,
            "in_book_search_ms": in_book_search_ms,
            "progress_sync_ms": progress_sync_ms,
            "pdf_range_ms": pdf_range_ms,
            "epub_chapter_ms": epub_chapter_ms,
            "pdf_bytes": pdf_bytes,
            "epub_bytes": epub_bytes,
            "errors": errors,
        }

    bg_futures: list[concurrent.futures.Future[None]] = []
    bg_pool: concurrent.futures.ThreadPoolExecutor | None = None
    if ingester_emails and standard_pdf_path is not None:
        bg_pool = concurrent.futures.ThreadPoolExecutor(max_workers=len(ingester_emails))
        bg_futures = [
            bg_pool.submit(bg_worker, email, idx)
            for idx, email in enumerate(ingester_emails)
        ]

    wall_t0 = time.perf_counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(readers)) as pool:
        results = list(pool.map(reader_worker, readers))
    wall_elapsed_s = time.perf_counter() - wall_t0

    if bg_pool is not None:
        stop_ingest.set()
        for fut in bg_futures:
            fut.result()
        bg_pool.shutdown()

    all_errors = [err for item in results for err in item["errors"]]  # type: ignore[index]
    if all_errors:
        raise RuntimeError(f"Concurrent reader errors: {all_errors}")

    combined_library = [
        v
        for item in results
        for key in ("library_ms", "library_home_ms", "library_search_ms")
        for v in item[key]  # type: ignore[index]
    ]
    combined_search = [v for item in results for v in item["in_book_search_ms"]]  # type: ignore[index]
    combined_sync = [v for item in results for v in item["progress_sync_ms"]]  # type: ignore[index]
    combined_pdf = [v for item in results for v in item["pdf_range_ms"]]  # type: ignore[index]
    combined_epub = [v for item in results for v in item["epub_chapter_ms"]]  # type: ignore[index]

    output: dict[str, object] = {
        "concurrent_readers": len(readers),
        "iterations_per_reader": iterations_per_reader,
        "wall_elapsed_s": round(wall_elapsed_s, 2),
        "library_api_all": summarize_ms(combined_library),
        "library_api_grid": summarize_ms(
            [v for item in results for v in item["library_ms"]]  # type: ignore[index]
        ),
        "library_api_home_last_read": summarize_ms(
            [v for item in results for v in item["library_home_ms"]]  # type: ignore[index]
        ),
        "library_api_filter_or_search": summarize_ms(
            [v for item in results for v in item["library_search_ms"]]  # type: ignore[index]
        ),
        "in_book_search": summarize_ms(combined_search),
        "progress_sync": summarize_ms(combined_sync),
        "pdf_adjacent_range_64k": summarize_ms(
            combined_pdf,
            total_bytes=sum(int(item["pdf_bytes"]) for item in results),  # type: ignore[arg-type]
        ),
        "epub_chapter_read": summarize_ms(
            combined_epub,
            total_bytes=sum(int(item["epub_bytes"]) for item in results),  # type: ignore[arg-type]
        ),
    }
    if ingester_emails:
        output["background_ingestion"] = bg_stats
    return output


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run Dogear M12 backend performance benchmarks.")
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--project-name", required=True)
    parser.add_argument("--compose-file", action="append", required=True, dest="compose_files")
    parser.add_argument("--template-pdf", type=Path, required=True)
    parser.add_argument("--output-json", type=Path, required=True)
    parser.add_argument("--readers", type=int, default=10)
    parser.add_argument("--books-per-reader", type=int, default=1000)
    parser.add_argument("--iterations", type=int, default=30)
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if args.books_per_reader < 2:
        raise ValueError("--books-per-reader must be at least 2 (plus real PDF + EPUB uploads)")

    with tempfile.TemporaryDirectory(prefix="dogear-bench-fixtures-") as tmp_dir:
        tmp_path = Path(tmp_dir)
        large_pdf_path = tmp_path / "large_124mib.pdf"
        medium_pdf_path = tmp_path / "medium_2mib.pdf"
        long_epub_path = tmp_path / "long_40ch.epub"

        large_pdf_bytes = build_large_pdf(
            large_pdf_path,
            template_pdf=args.template_pdf,
            target_bytes=124 * 1024 * 1024,
        )
        medium_pdf_bytes = build_large_pdf(
            medium_pdf_path,
            template_pdf=args.template_pdf,
            target_bytes=2 * 1024 * 1024,
        )
        long_epub_bytes = build_long_epub(
            long_epub_path,
            chapters=40,
            paragraphs_per_chapter=35,
        )

        # Each reader gets (books_per_reader - 2) bulk-seeded rows + 1 real PDF upload + 1 real EPUB upload
        seeded_per_reader = args.books_per_reader - 2
        seed_manifest = seed_database(
            compose_files=args.compose_files,
            project_name=args.project_name,
            reader_count=args.readers,
            seeded_books_per_reader=seeded_per_reader,
            ingest_accounts=3,
            password=DEFAULT_PASSWORD,
        )

        readers = [
            ReaderAccount(
                email=item["email"],
                password=DEFAULT_PASSWORD,
                user_id=item["user_id"],
                folder_id=item["folder_id"],
                seeded_search_book_id=item["seeded_search_book_id"],
            )
            for item in seed_manifest["readers"]  # type: ignore[index]
        ]
        ingesters = [item["email"] for item in seed_manifest["ingesters"]]  # type: ignore[index]

        upload_t0 = time.perf_counter()
        upload_reader_books(
            base_url=args.base_url,
            readers=readers,
            large_pdf_path=large_pdf_path,
            standard_pdf_path=medium_pdf_path,
            long_epub_path=long_epub_path,
        )
        upload_setup_ms = round((time.perf_counter() - upload_t0) * 1000.0, 2)

        cold_warm_results = measure_cold_and_warm_opens_during_ingestion(
            base_url=args.base_url,
            reader0=readers[0],
            ingester_emails=ingesters,
            password=DEFAULT_PASSWORD,
            standard_pdf_path=args.template_pdf,
            long_epub_path=long_epub_path,
        )

        quiet_load_results = run_concurrent_readers(
            base_url=args.base_url,
            readers=readers,
            iterations_per_reader=args.iterations,
        )

        ingest_load_results = run_concurrent_readers(
            base_url=args.base_url,
            readers=readers,
            iterations_per_reader=args.iterations,
            ingester_emails=ingesters[:2],
            password=DEFAULT_PASSWORD,
            standard_pdf_path=args.template_pdf,
        )

        metrics_snapshot = fetch_backend_metrics(args.compose_files, args.project_name)
        env_info = collect_environment_info(args.base_url, args.compose_files, args.project_name)

        report = {
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "environment": env_info,
            "fixtures": {
                "large_pdf_bytes": large_pdf_bytes,
                "large_pdf_sha256": hashlib.sha256(large_pdf_path.read_bytes()).hexdigest(),
                "long_epub_bytes": long_epub_bytes,
                "long_epub_sha256": hashlib.sha256(long_epub_path.read_bytes()).hexdigest(),
                "medium_pdf_bytes": medium_pdf_bytes,
                "standard_pdf_bytes": args.template_pdf.stat().st_size,
                "readers": args.readers,
                "books_per_reader": args.books_per_reader,
                "total_books_seeded_plus_uploaded": args.readers * args.books_per_reader,
                "seed_elapsed_ms": seed_manifest["seed_elapsed_ms"],
                "initial_real_uploads_ms": upload_setup_ms,
            },
            "targets": {
                "first_page_cold_open_ms": 2000,
                "preloaded_adjacent_page_ms": 100,
                "library_api_p95_ms": 200,
                "in_book_search_p95_ms": 300,
                "progress_sync_p95_ms": 5000,
            },
            "cold_warm_during_ingestion": cold_warm_results,
            "concurrent_10_readers_quiet": quiet_load_results,
            "concurrent_10_readers_during_ingestion": ingest_load_results,
            "backend_metrics": metrics_snapshot,
        }

        args.output_json.parent.mkdir(parents=True, exist_ok=True)
        args.output_json.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
