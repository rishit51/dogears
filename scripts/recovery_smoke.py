"""Interrupt indexing in the randomly named Docker stack owned by smoke.sh."""
import re
import subprocess
import time
from pathlib import Path


def check_recovery(project, client, origin):
    if not re.fullmatch(r"dogear_test_[0-9a-f]{16}", project):
        raise ValueError("Expected disposable smoke project")
    compose = ["docker", "compose", "-p", project, "-f", "compose.yaml"]
    psql = compose + ["exec", "-T", "db", "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "dogear"]

    def sql(statement):
        return subprocess.check_output(psql + ["-c", statement], text=True).strip()

    def wait_for(statement, expected):
        deadline = time.monotonic() + 30
        while sql(statement) != expected:
            if time.monotonic() > deadline:
                raise AssertionError(f"Database did not reach {expected}")
            time.sleep(0.25)

    # Block index replacement after PROCESSING commits, without relying on file size.
    with subprocess.Popen(psql, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as lock:
        lock.stdin.write("BEGIN; LOCK TABLE document_text IN SHARE MODE; SELECT 'locked';\n")
        lock.stdin.flush()
        try:
            assert lock.stdout.readline().strip() == "locked"
            token = client.get("auth/csrf").json()["token"]
            pdf = Path("tests/fixtures/text.pdf").read_bytes() + b"\n"
            response = client.post("uploads", files={"file": ("recovery.pdf", pdf)},
                                   headers={"Origin": origin, "X-CSRF-Token": token})
            assert response.status_code == 202
            from uuid import UUID
            book = UUID(response.json()["book_id"])
            status = f"SELECT processing_status FROM books WHERE id='{book}'"
            wait_for("SELECT count(*) FROM pg_locks WHERE relation='document_text'::regclass "
                     "AND mode='RowExclusiveLock' AND NOT granted", "1")
            assert sql(status) == "PROCESSING"
            subprocess.run(compose + ["kill", "-s", "SIGKILL", "backend"], check=True)
        finally:
            lock.stdin.close()
    subprocess.run(compose + ["up", "-d", "--wait", "backend"], check=True)
    wait_for(status, "READY")
    assert sql(f"SELECT array_agg(position ORDER BY position) FROM document_text WHERE book_id='{book}'") == "{0,1}"
    print("Interrupted indexing recovered both pages exactly once")
