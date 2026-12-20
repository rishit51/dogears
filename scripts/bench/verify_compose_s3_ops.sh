#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC_PROJECT="dogear_m12_s3_src_$$"
DST_PROJECT="dogear_m12_s3_dst_$$"
OUTPUT_JSON="${1:-${DOGEAR_S3_OPS_OUTPUT:-/tmp/dogear-m12-s3-ops-results.json}}"
TEST_PASSWORD="S3OpsVerifyPassword!2026"

export DOGEAR_COMPOSE_FILES="$REPO_ROOT/compose.yaml:$REPO_ROOT/compose.s3.yaml:$REPO_ROOT/scripts/bench/compose.seaweedfs.yaml"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-s3_ops_pg_secret_2026}"
export SECRET_KEY="${SECRET_KEY:-s3_ops_session_secret_key_for_compose_check}"
export COOKIE_SECURE="false"
export DOGEAR_PORT="0"
export STORAGE_BACKEND="s3"
export S3_ENDPOINT_URL="http://seaweedfs:8333"
export S3_BUCKET="dogear-s3-ops-test"
export S3_REGION="us-east-1"
export S3_ACCESS_KEY_ID="any"
export S3_SECRET_ACCESS_KEY="any"
export S3_USE_PATH_STYLE="true"

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/dogear-s3-ops.XXXXXX")"
chmod 0700 "$WORK_TMP"
BACKUP_DIR="$WORK_TMP/backup-bundle"
TAMPER_DIR="$WORK_TMP/tampered-bundle"
EPUB_FIXTURE="$WORK_TMP/s3_verify_5ch.epub"

compose_for() {
  local project="$1"
  shift
  docker compose \
    -p "$project" \
    -f "$REPO_ROOT/compose.yaml" \
    -f "$REPO_ROOT/compose.s3.yaml" \
    -f "$REPO_ROOT/scripts/bench/compose.seaweedfs.yaml" \
    "$@"
}

cleanup() {
  compose_for "$SRC_PROJECT" down -v --rmi local --remove-orphans >/dev/null 2>&1 || true
  compose_for "$DST_PROJECT" down -v --rmi local --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORK_TMP"
}
trap cleanup EXIT

wait_healthy() {
  local project="$1"
  local service="$2"
  for _ in $(seq 1 60); do
    local cid
    cid="$(compose_for "$project" ps -q "$service" 2>/dev/null || echo "")"
    if [ -n "$cid" ]; then
      local status
      status="$(docker inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null || echo "")"
      if [ "$status" = "healthy" ]; then
        return 0
      fi
    fi
    sleep 1
  done
  echo "Service $service in project $project failed healthcheck" >&2
  return 1
}

start_s3_stack() {
  local project="$1"
  compose_for "$project" build backend frontend >/dev/null
  compose_for "$project" up -d db seaweedfs >/dev/null
  wait_healthy "$project" db
  wait_healthy "$project" seaweedfs

  compose_for "$project" run --rm --no-deps -T backend python - <<'PY' >/dev/null
import os
import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

client = boto3.client(
    "s3",
    endpoint_url=os.environ["S3_ENDPOINT_URL"],
    region_name=os.environ["S3_REGION"],
    aws_access_key_id=os.environ["S3_ACCESS_KEY_ID"],
    aws_secret_access_key=os.environ["S3_SECRET_ACCESS_KEY"],
    config=Config(s3={"addressing_style": "path"}),
)
bucket = os.environ["S3_BUCKET"]
try:
    client.head_bucket(Bucket=bucket)
except ClientError:
    client.create_bucket(Bucket=bucket)
PY

  compose_for "$project" run --rm --no-deps -T backend alembic upgrade head >/dev/null
  compose_for "$project" up -d backend frontend >/dev/null
  wait_healthy "$project" backend

  local port
  port="$(compose_for "$project" port frontend 80 | awk -F: '{print $NF}')"
  if [ -z "$port" ]; then
    echo "Failed to resolve frontend port for $project" >&2
    return 1
  fi
  local url="http://127.0.0.1:${port}"
  for _ in $(seq 1 30); do
    if curl -fsS "${url}/health/ready" >/dev/null 2>&1; then
      echo "$url"
      return 0
    fi
    sleep 1
  done
  echo "Nginx health/ready failed for $project ($url)" >&2
  return 1
}

cd "$REPO_ROOT"

# Generate synthetic 5-chapter EPUB fixture for fast S3 round-trip verification
uv run --project "$REPO_ROOT/backend" --locked python - "$EPUB_FIXTURE" <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd() / "scripts" / "bench"))
from fixtures import build_long_epub
build_long_epub(Path(sys.argv[1]), chapters=5, paragraphs_per_chapter=12)
PY

SRC_URL="$(start_s3_stack "$SRC_PROJECT")"
DST_URL="$(start_s3_stack "$DST_PROJECT")"

# Create source accounts (A & B) and destination canary account via CLI
printf '%s\n' "$TEST_PASSWORD" | compose_for "$SRC_PROJECT" exec -T backend \
  python -m app.cli create-user --email "s3_alpha@bench.example" --display-name "Alpha" --password-stdin >/dev/null
printf '%s\n' "$TEST_PASSWORD" | compose_for "$SRC_PROJECT" exec -T backend \
  python -m app.cli create-user --email "s3_beta@bench.example" --display-name "Beta" --password-stdin >/dev/null
printf '%s\n' "$TEST_PASSWORD" | compose_for "$DST_PROJECT" exec -T backend \
  python -m app.cli create-user --email "canary@bench.example" --display-name "Canary" --password-stdin >/dev/null

# Populate source data and capture expected state via HTTP
STATE_JSON="$WORK_TMP/expected_state.json"
uv run --project "$REPO_ROOT/backend" --locked python - \
  "$SRC_URL" \
  "$DST_URL" \
  "$REPO_ROOT/tests/fixtures/text.pdf" \
  "$EPUB_FIXTURE" \
  "$TEST_PASSWORD" \
  "$STATE_JSON" <<'PY'
import json
import sys
import time
from pathlib import Path
import httpx

src_url, dst_url, pdf_path_str, epub_path_str, password, out_path = sys.argv[1:7]

def login(base_url: str, email: str) -> tuple[httpx.Client, str]:
    c = httpx.Client(base_url=base_url, timeout=60.0, headers={"Origin": base_url})
    csrf = c.get("/api/v1/auth/csrf").json()["token"]
    r = c.post("/api/v1/auth/login", json={"email": email, "password": password}, headers={"X-CSRF-Token": csrf})
    r.raise_for_status()
    csrf = c.get("/api/v1/auth/csrf").json()["token"]
    return c, csrf

def upload(c: httpx.Client, csrf: str, path: Path, mime: str) -> dict:
    with path.open("rb") as fh:
        r = c.post("/api/v1/uploads", files={"file": (path.name, fh, mime)}, headers={"X-CSRF-Token": csrf})
    r.raise_for_status()
    bid = r.json()["book_id"]
    for _ in range(120):
        b = c.get(f"/api/v1/books/{bid}").json()
        if b["processing_status"] in {"READY", "READY_WITH_WARNINGS"}:
            return b
        if b["processing_status"] == "FAILED":
            raise RuntimeError(b["processing_error"])
        time.sleep(0.15)
    raise TimeoutError(bid)

client_a, csrf_a = login(src_url, "s3_alpha@bench.example")
alpha_pdf = upload(client_a, csrf_a, Path(pdf_path_str), "application/pdf")
alpha_epub = upload(client_a, csrf_a, Path(epub_path_str), "application/epub+zip")
manifest = client_a.get(f"/api/v1/books/{alpha_epub['id']}/manifest").json()
first_res_href = manifest["spine"][0]["href"]

prog_put = client_a.put(
    f"/api/v1/books/{alpha_epub['id']}/progress",
    json={
        "expected_version": 0,
        "current_position": {
            "kind": "epub",
            "spine_ref": manifest["spine"][1]["source_reference"],
            "anchor": f"v1:{manifest['spine'][1]['resource_id']}:@0:0:0.000000",
        },
        "current_progress": 40.0,
    },
    headers={"X-CSRF-Token": csrf_a},
)
prog_put.raise_for_status()

hl_post = client_a.post(
    f"/api/v1/books/{alpha_pdf['id']}/highlights",
    json={
        "selected_text": "S3 backup verification passage",
        "anchor": {
            "kind": "pdf",
            "start_page_index": 0,
            "end_page_index": 0,
            "rects": [{"page_index": 0, "x": 0.1, "y": 0.1, "width": 0.4, "height": 0.05}],
        },
        "color": "yellow",
        "comment": "Must survive S3 restore",
    },
    headers={"X-CSRF-Token": csrf_a},
)
hl_post.raise_for_status()

bm_post = client_a.post(
    f"/api/v1/books/{alpha_pdf['id']}/bookmarks",
    json={
        "position": {"kind": "pdf", "page_index": 0},
        "name": "S3 Restore Checkpoint",
    },
    headers={"X-CSRF-Token": csrf_a},
)
bm_post.raise_for_status()

search_res = client_a.post(
    f"/api/v1/books/{alpha_epub['id']}/search",
    json={"q": "meridian signal", "limit": 30},
    headers={"X-CSRF-Token": csrf_a},
)
search_res.raise_for_status()
search_hits = search_res.json()["items"]
assert len(search_hits) > 0, "Expected ParadeDB search hits before backup"
client_a.close()

client_b, csrf_b = login(src_url, "s3_beta@bench.example")
beta_pdf = upload(client_b, csrf_b, Path(pdf_path_str), "application/pdf")
client_b.close()

# Upload canary book on DST so we prove failed tampered restore leaves DST S3 + DB untouched
client_c, csrf_c = login(dst_url, "canary@bench.example")
canary_pdf = upload(client_c, csrf_c, Path(pdf_path_str), "application/pdf")
client_c.close()

Path(out_path).write_text(json.dumps({
    "alpha_pdf_id": alpha_pdf["id"],
    "alpha_epub_id": alpha_epub["id"],
    "alpha_epub_res_href": first_res_href,
    "alpha_epub_progress_version": prog_put.json()["version"],
    "alpha_highlight_id": hl_post.json()["id"],
    "alpha_bookmark_id": bm_post.json()["id"],
    "alpha_search_hit_count": len(search_hits),
    "beta_pdf_id": beta_pdf["id"],
    "canary_pdf_id": canary_pdf["id"],
}, indent=2), encoding="utf-8")
PY

# 1. Execute scripts/ops/backup.sh in Compose S3 mode
COMPOSE_PROJECT_NAME="$SRC_PROJECT" "$REPO_ROOT/scripts/ops/backup.sh" "$BACKUP_DIR" >/dev/null

# Verify private permissions (0700 dirs, 0600 files) & storage backend == s3
PERM_CHECK="$(python3 - "$BACKUP_DIR" <<'PY'
import json
import os
import stat
import sys
from pathlib import Path

bdir = Path(sys.argv[1])
root_mode = stat.S_IMODE(bdir.stat().st_mode)
assert root_mode == 0o700, f"Expected backup dir 0700, got {oct(root_mode)}"

bad_dirs = []
bad_files = []
file_count = 0
for dirpath, _, filenames in os.walk(bdir):
    dp = Path(dirpath)
    dm = stat.S_IMODE(dp.stat().st_mode)
    if dm != 0o700:
        bad_dirs.append((str(dp), oct(dm)))
    for fn in filenames:
        fp = dp / fn
        fm = stat.S_IMODE(fp.stat().st_mode)
        file_count += 1
        if fm != 0o600:
            bad_files.append((str(fp), oct(fm)))

assert not bad_dirs, f"Non-0700 dirs: {bad_dirs}"
assert not bad_files, f"Non-0600 files: {bad_files}"
manifest = json.loads((bdir / "manifest.json").read_text(encoding="utf-8"))
assert manifest["storage"]["backend"] == "s3", manifest
print(json.dumps({
    "dir_mode": "0700",
    "file_mode": "0600",
    "checked_files": file_count,
    "storage_backend": manifest["storage"]["backend"],
    "object_count": manifest["storage"]["object_count"],
    "total_bytes": manifest["storage"]["total_bytes"],
}))
PY
)"

# 2. Tamper test: corrupt a backed-up storage file and confirm restore fails WITHOUT modifying DST
cp -a "$BACKUP_DIR" "$TAMPER_DIR"
python3 - "$TAMPER_DIR" <<'PY'
import os
import sys
from pathlib import Path

files_root = Path(sys.argv[1]) / "storage" / "files"
target = next(p for p in sorted(files_root.rglob("*")) if p.is_file())
data = bytearray(target.read_bytes())
data[0] ^= 0xFF
target.chmod(0o600)
target.write_bytes(bytes(data))
PY

set +e
COMPOSE_PROJECT_NAME="$DST_PROJECT" "$REPO_ROOT/scripts/ops/restore.sh" "$TAMPER_DIR" --yes >"$WORK_TMP/tamper.log" 2>&1
TAMPER_RC=$?
set -e
if [ "$TAMPER_RC" -eq 0 ]; then
  echo "Tampered backup restore unexpectedly succeeded!" >&2
  exit 1
fi
if ! grep -qi "mismatch" "$WORK_TMP/tamper.log"; then
  echo "Tampered backup restore failed for unexpected reason (expected digest mismatch):" >&2
  cat "$WORK_TMP/tamper.log" >&2
  exit 1
fi

# Verify DST canary user & S3 object are untouched after failed tampered restore
CANARY_INTACT="$(compose_for "$DST_PROJECT" exec -T backend python - <<'PY'
import asyncio
from sqlalchemy import select
from app.core.config import get_settings
from app.db.session import create_async_db_engine, create_async_session_factory
from app.models.identity import User

async def main():
    engine = create_async_db_engine(get_settings())
    session_factory = create_async_session_factory(engine)
    try:
        async with session_factory() as s:
            u = (await s.execute(select(User).where(User.email == "canary@bench.example"))).scalar_one_or_none()
            print("yes" if u is not None else "no")
    finally:
        await engine.dispose()

asyncio.run(main())
PY
)"
if [ "$CANARY_INTACT" != "yes" ]; then
  echo "Canary user vanished after failed tampered restore!" >&2
  exit 1
fi
compose_for "$DST_PROJECT" exec -T backend python -m app.cli verify-storage-checksums >/dev/null

# 3. Clean restore to DST_PROJECT using unmodified scripts/ops/restore.sh
if ! COMPOSE_PROJECT_NAME="$DST_PROJECT" "$REPO_ROOT/scripts/ops/restore.sh" "$BACKUP_DIR" --yes >"$WORK_TMP/restore.log" 2>&1; then
  cat "$WORK_TMP/restore.log" >&2
  exit 1
fi

# Verify checksums CLI on restored DST backend
compose_for "$DST_PROJECT" exec -T backend python -m app.cli verify-storage-checksums >/dev/null

# Verify canary gone, isolation intact, downloads, progress, highlights, bookmarks, and ParadeDB search
POST_VERIFY="$(uv run --project "$REPO_ROOT/backend" --locked python - \
  "$DST_URL" \
  "$TEST_PASSWORD" \
  "$STATE_JSON" <<'PY'
import json
import sys
import httpx

dst_url, password, state_path = sys.argv[1:4]
expected = json.loads(open(state_path, encoding="utf-8").read())

def login(email: str) -> tuple[httpx.Client, str]:
    c = httpx.Client(base_url=dst_url, timeout=60.0, headers={"Origin": dst_url})
    csrf = c.get("/api/v1/auth/csrf").json()["token"]
    r = c.post("/api/v1/auth/login", json={"email": email, "password": password}, headers={"X-CSRF-Token": csrf})
    r.raise_for_status()
    csrf = c.get("/api/v1/auth/csrf").json()["token"]
    return c, csrf

# Canary account must fail login after clean replace
canary_c = httpx.Client(base_url=dst_url, timeout=30.0, headers={"Origin": dst_url})
canary_csrf = canary_c.get("/api/v1/auth/csrf").json()["token"]
canary_login = canary_c.post("/api/v1/auth/login", json={"email": "canary@bench.example", "password": password}, headers={"X-CSRF-Token": canary_csrf})
assert canary_login.status_code in {400, 401}, canary_login.status_code
canary_c.close()

# Alpha checks
client_a, csrf_a = login("s3_alpha@bench.example")
books_a = client_a.get("/api/v1/books?limit=30").json()["items"]
ids_a = {b["id"] for b in books_a}
assert ids_a == {expected["alpha_pdf_id"], expected["alpha_epub_id"]}, ids_a
assert expected["beta_pdf_id"] not in ids_a

pdf_dl = client_a.get(f"/api/v1/books/{expected['alpha_pdf_id']}/content")
assert pdf_dl.status_code == 200 and len(pdf_dl.content) > 0

epub_res = client_a.get(expected["alpha_epub_res_href"])
assert epub_res.status_code == 200 and len(epub_res.content) > 0

prog = client_a.get(f"/api/v1/books/{expected['alpha_epub_id']}/progress").json()
assert prog["version"] == expected["alpha_epub_progress_version"]
assert prog["current_progress"] == 40.0

hls = client_a.get(f"/api/v1/books/{expected['alpha_pdf_id']}/highlights").json()["items"]
assert len(hls) == 1 and hls[0]["id"] == expected["alpha_highlight_id"]

bms = client_a.get(f"/api/v1/books/{expected['alpha_pdf_id']}/bookmarks").json()["items"]
assert len(bms) == 1 and bms[0]["id"] == expected["alpha_bookmark_id"]

search = client_a.post(
    f"/api/v1/books/{expected['alpha_epub_id']}/search",
    json={"q": "meridian signal", "limit": 30},
    headers={"X-CSRF-Token": csrf_a},
).json()
assert len(search["items"]) == expected["alpha_search_hit_count"]
client_a.close()

# Beta isolation check: cannot read Alpha's book
client_b, _ = login("s3_beta@bench.example")
books_b = client_b.get("/api/v1/books?limit=30").json()["items"]
assert {b["id"] for b in books_b} == {expected["beta_pdf_id"]}
cross_user = client_b.get(f"/api/v1/books/{expected['alpha_pdf_id']}")
assert cross_user.status_code == 404, cross_user.status_code
client_b.close()

print(json.dumps({
    "canary_rejected": True,
    "alpha_books": len(ids_a),
    "beta_books": len(books_b),
    "cross_user_status": cross_user.status_code,
    "progress_version": prog["version"],
    "highlight_count": len(hls),
    "bookmark_count": len(bms),
    "search_hits": len(search["items"]),
    "pdf_bytes": len(pdf_dl.content),
    "epub_first_chapter_bytes": len(epub_res.content),
}))
PY
)"

python3 - "$PERM_CHECK" "$TAMPER_RC" "$CANARY_INTACT" "$POST_VERIFY" "$OUTPUT_JSON" <<'PY'
import json
import sys
from pathlib import Path

perm = json.loads(sys.argv[1])
tamper_rc = int(sys.argv[2])
canary_intact = sys.argv[3]
post = json.loads(sys.argv[4])
out = Path(sys.argv[5])

summary = {
    "compose_s3_provider": "seaweedfs (S3 API port 8333)",
    "backup_permissions_and_manifest": perm,
    "tamper_restore_exit_code": tamper_rc,
    "canary_preserved_after_failed_tamper_restore": canary_intact == "yes",
    "clean_restore_verification": post,
}
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
print(json.dumps(summary, indent=2))
PY
