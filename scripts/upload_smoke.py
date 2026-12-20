"""Exercise the real nginx upload path on a disposable Compose stack."""
from http.client import HTTPConnection
from urllib.parse import urlsplit
import tempfile
import time
from pathlib import Path


def check_uploads(client, other, origin, compose):
    fixtures = Path(__file__).resolve().parents[1] / "tests" / "fixtures"
    headers = {"Origin": origin, "X-CSRF-Token": client.get("auth/csrf").json()["token"]}

    def upload(name, source, expected):
        response = client.post("uploads", files={"file": (name, source)}, headers=headers, timeout=90)
        assert response.status_code == expected, (name, response.status_code)
        return response.json()

    def ready(book_id):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            response = client.get("books/" + book_id)
            response.raise_for_status()
            book = response.json()
            if book["processing_status"] in ("READY", "READY_WITH_WARNINGS"):
                return book
            assert book["processing_status"] in ("PENDING", "PROCESSING")
            time.sleep(0.2)
        raise AssertionError("Processing timed out")

    # Hold a real multipart transfer open while another user uploads, then disconnect.
    url = urlsplit(origin)
    transfer = HTTPConnection(url.hostname, url.port, timeout=10)
    cookies = client.build_request("POST", "uploads").headers["cookie"]
    try:
        transfer.putrequest("POST", "/api/v1/uploads")
        for key, value in headers.items():
            transfer.putheader(key, value)
        transfer.putheader("Cookie", cookies)
        transfer.putheader("Content-Type", "multipart/form-data; boundary=dogear")
        transfer.putheader("Content-Length", "1048576")
        transfer.endheaders()
        transfer.send(b'--dogear\r\nContent-Disposition: form-data; name="file"; filename="partial.pdf"\r\n\r\n' + b"x" * 65536)
        # Confirm the server has streamed our first bytes before competing for the slot.
        compose("exec", "-T", "backend", "python", "-c", """
from pathlib import Path
import time
for attempt in range(80):
    if any(p.stat().st_size > 0 for p in Path('/tmp').glob('dogear-upload-*.tmp')):
        break
    time.sleep(0.1)
else:
    raise RuntimeError('First transfer did not reach the streaming handler')
""")
        blocked = client.post("uploads", headers=headers, files={"file": ("broken.pdf", (fixtures / "broken.pdf").read_bytes())})
        assert blocked.status_code == 409, blocked.status_code
        assert blocked.json()["error"]["code"] == "upload_in_progress"
        second = other.post("uploads", headers={
            "Origin": origin, "X-CSRF-Token": other.get("auth/csrf").json()["token"],
        }, files={"file": ("text.pdf", (fixtures / "text.pdf").read_bytes())})
        assert second.status_code == 202
    finally:
        transfer.close()
    deadline = time.monotonic() + 8
    while True:
        retry = client.post("uploads", headers=headers, files={"file": ("broken.pdf", (fixtures / "broken.pdf").read_bytes())})
        if retry.status_code == 422:
            break
        assert retry.status_code == 409 and time.monotonic() < deadline
        time.sleep(0.1)
    assert client.get("books").json()["items"] == []
    print("Concurrent transfers and cancellation checks passed")

    for name in ("broken.pdf", "broken.epub"):
        upload(name, (fixtures / name).read_bytes(), 422)
    for name in ("scan.pdf", "reflow.epub", "text.pdf"):
        data = (fixtures / name).read_bytes()
        book_id = upload(name, data, 202)["book_id"]
        assert other.get("books/" + book_id).status_code == 404
        book = ready(book_id)
        if name == "reflow.epub":
            manifest_path = f"books/{book_id}/manifest"
            manifest = client.get(manifest_path).json()
            assert other.get(manifest_path).status_code == 404
            chapter = manifest["spine"][0]
            href = chapter["href"]
            assert href == f"/api/v1/books/{book_id}/resources/{chapter['resource_id']}"
            resource = client.get(origin + href)
            assert resource.status_code == 200 and "lighthouse keeper" in resource.text
            assert "script-src 'none'" in resource.headers["content-security-policy"]
            assert "no-store" in resource.headers["cache-control"]
            assert resource.headers["x-content-type-options"] == "nosniff"
            assert other.get(origin + href).status_code == 404
            print("EPUB manifest, chapter and account isolation checks passed")
        assert book["search_available"] == (name != "scan.pdf")

    path = f"books/{book_id}/content"
    full = client.get(path)
    assert full.status_code == 200 and full.content == data
    partial = client.get(path, headers={"Range": "bytes=5-24"})
    assert partial.status_code == 206 and partial.content == data[5:25]
    assert partial.headers["content-range"] == f"bytes 5-24/{len(data)}"
    assert other.get(path, headers={"Range": "bytes=0-9"}).status_code == 404
    invalid = client.get(path, headers={"Range": f"bytes={len(data)}-"})
    assert invalid.status_code == 416
    assert invalid.headers["content-range"] == f"bytes */{len(data)}"
    assert "items" in client.get(f"books/{book_id}/outline").json()
    print("PDF full, partial, invalid and foreign range checks passed")

    duplicate = upload("copy.pdf", data, 409)["error"]
    assert duplicate["existing_book_id"] == book_id
    path = "uploads/" + duplicate["upload_id"] + "/confirm"
    copy = client.post(path, headers=headers)
    assert copy.status_code == 202 and copy.json()["book_id"] != book_id
    ready(copy.json()["book_id"])
    assert client.post(path, headers=headers).status_code == 409
    print("Upload, extraction, isolation and duplicate replay checks passed")

    # Pad before startxref so all original cross-reference offsets remain valid.
    prefix, suffix = data.rsplit(b"startxref", 1)
    limit = 125 * 1024 * 1024
    with tempfile.TemporaryFile() as large:
        large.write(prefix)
        size = limit - len(data)
        line = b"%" + b" " * 78 + b"\n"
        block = line * 8192
        for _ in range(size // len(block)):
            large.write(block)
        tail = size % len(block)
        large.write(line * (tail // len(line)) + b"\n" * (tail % len(line)))
        large.write(b"startxref" + suffix)
        large.seek(0)
        result = upload("limit.pdf", large, 202)
        assert ready(result["book_id"])["file_size_bytes"] == limit
        initial = client.get("books/" + result["book_id"] + "/content",
                             headers={"Range": "bytes=0-65535"})
        assert initial.status_code == 206 and len(initial.content) == 65536
        assert initial.headers["content-range"] == f"bytes 0-65535/{limit}"
        large.seek(0, 2)
        large.write(b"\n")
        large.seek(0)
        upload("oversized.pdf", large, 413)
    print("125 MiB and one-byte-over upload checks passed")
    return book_id
