"""Run only inside the disposable project created by smoke.sh."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import secrets
import subprocess
import sys

import httpx
from upload_smoke import check_uploads
from recovery_smoke import check_recovery

project = sys.argv[1]
if not project.startswith("dogear_test_"):
    raise SystemExit("Requires a disposable smoke project")


def compose(*args, password=None):
    return subprocess.run(
        ["docker", "compose", "-p", project, *args],
        check=True, text=True, input=password, stdout=subprocess.PIPE,
    ).stdout.strip()


origin = "http://" + compose("port", "frontend", "80")
password = secrets.token_urlsafe(24)
for email in ("one@example.org", "two@example.org"):
    compose("exec", "-T", "backend", "python", "-m", "app.cli", "create-user",
            "--email", email, "--password-stdin", password=password + "\n")


def request(client, method, path, status, payload=None, csrf=True):
    headers = {"Origin": origin}
    if csrf and method != "GET":
        token = client.get("auth/csrf")
        token.raise_for_status()
        headers["X-CSRF-Token"] = token.json()["token"]
    response = client.request(method, path, headers=headers, json=payload)
    assert response.status_code == status, (method, path, status, response.status_code)
    return response


def login(email):
    client = httpx.Client(base_url=origin + "/api/v1/", trust_env=False)
    credentials = {"email": email, "password": password}
    request(client, "POST", "auth/login", 403, credentials, csrf=False)
    request(client, "POST", "auth/login", 200, credentials)
    assert request(client, "GET", "me", 200).json()["email"] == email
    return client


with closing(login("one@example.org")) as laptop, closing(login("one@example.org")) as phone, closing(login("two@example.org")) as other:
    root = request(laptop, "POST", "folders", 201, {"name": "Shelf", "parent_id": None}).json()
    child = request(laptop, "POST", "folders", 201, {
        "name": "Nested", "parent_id": root["id"],
    }).json()
    request(other, "GET", "folders?parent_id=" + root["id"], 404)
    request(laptop, "POST", "moves", 409, {
        "book_ids": [], "folder_ids": [root["id"]], "destination_id": child["id"],
    })
    request(laptop, "DELETE", "folders/" + root["id"], 204)
    promoted = request(laptop, "GET", "folders", 200).json()["items"]
    assert len(promoted) == 1 and promoted[0]["id"] == child["id"]
    assert promoted[0]["parent_id"] is None
    assert request(laptop, "GET", "books?sort=last_read&limit=1", 200).json()["items"] == []
    def branch(name):
        parent = request(laptop, "POST", "folders", 201, {"name": name}).json()["id"]
        leaf = request(laptop, "POST", "folders", 201, {
            "name": "Leaf", "parent_id": parent,
        }).json()["id"]
        return parent, leaf

    def move(client, source, destination):
        token = client.get("auth/csrf").json()["token"]
        return client.post("moves", headers={"Origin": origin, "X-CSRF-Token": token},
                           json={"folder_ids": [source], "book_ids": [],
                                 "destination_id": destination}).status_code

    a, a_leaf = branch("A")
    b, b_leaf = branch("B")
    with ThreadPoolExecutor(2) as pool:
        left = pool.submit(move, laptop, a, b_leaf)
        right = pool.submit(move, phone, b, a_leaf)
        assert sorted([left.result(), right.result()]) == [200, 409]
    print("Library proxy checks passed")
    book = check_uploads(laptop, other, origin, compose)
    progress = f"books/{book}/progress"

    def save(device, version, page, percent, status=200):
        return request(device, "PUT", progress, status, {
            "expected_version": version,
            "current_position": {"kind": "pdf", "page_index": page, "offset_ratio": 0.5},
            "current_progress": percent,
        }).json()

    save(laptop, 0, 2, 100, 422)
    assert request(phone, "GET", progress, 200).json()["version"] == 0
    assert save(laptop, 0, 1, 95)["version"] == 1
    assert save(phone, 0, 0, 40, 409)["error"]["current"]["current_progress"] == 95
    assert save(phone, 1, 0, 40)["furthest_progress"] == 95
    resume = request(laptop, "GET", "books?sort=last_read&limit=1", 200).json()["items"][0]
    assert resume["id"] == book and resume["current_progress"] == 40
    assert resume["furthest_progress"] == 95 and not resume["is_completed"]
    request(other, "GET", progress, 404)
    highlights = f"books/{book}/highlights"
    bookmarks = f"books/{book}/bookmarks"
    selection = {
        "selected_text": "lighthouse keeper",
        "color": "yellow",
        "comment": "First passage",
        "anchor": {
            "kind": "pdf", "start_page_index": 0, "end_page_index": 0,
            "rects": [{"page_index": 0, "x": 0.15, "y": 0.1, "width": 0.3, "height": 0.04}],
        },
    }
    highlight = request(laptop, "POST", highlights, 201, selection).json()
    assert request(phone, "POST", highlights, 409, selection).json()["error"]["code"] == "highlight_overlap"
    request(other, "GET", highlights, 404)
    request(other, "GET", bookmarks, 404)
    position = {"kind": "pdf", "page_index": 0, "offset_ratio": 0.1}
    mark = request(phone, "POST", bookmarks, 201, {"position": position}).json()
    position["offset_ratio"] = 0.8
    request(laptop, "POST", bookmarks, 409, {"position": position})
    reset = request(phone, "POST", progress + "/reset", 200, {"expected_version": 2}).json()
    assert reset["version"] == 3 and reset["last_read_at"] is None
    assert save(laptop, 2, 1, 95, 409)["error"]["current"] == reset
    print("Two-session resume, version conflict and reset checks passed")
    request(laptop, "POST", "moves", 200, {
        "book_ids": [book], "folder_ids": [], "destination_id": child["id"],
    })
    request(laptop, "DELETE", f"books/{book}", 204)
    request(phone, "GET", highlights, 404)
    request(phone, "POST", f"books/{book}/restore", 200)
    assert request(phone, "GET", highlights + "?q=passage", 200).json()["items"] == [highlight]
    assert request(laptop, "GET", bookmarks, 200).json()["items"] == [mark]
    edited = request(phone, "PATCH", highlights + "/" + highlight["id"], 200, {
        "comment": None, "color": "mint",
    }).json()
    assert edited["comment"] is None and edited["color"] == "mint"
    print("Annotation isolation, overlap, bookmark uniqueness and restoration checks passed")
    check_recovery(project, laptop, origin)
    sessions = request(laptop, "GET", "sessions", 200).json()["items"]
    assert len(sessions) == 2
    remote = next(item["id"] for item in sessions if not item["current"])
    request(other, "DELETE", "sessions/" + remote, 404)
    request(phone, "GET", "me", 200)
    request(laptop, "DELETE", "sessions/" + remote, 204)
    request(phone, "GET", "me", 401)
    request(laptop, "PATCH", "me", 200, {"analytics_enabled": False})
    assert request(laptop, "GET", "me", 200).json()["analytics_enabled"] is False
    request(laptop, "POST", "me/password", 204, {
        "current_password": password, "new_password": secrets.token_urlsafe(24),
    })
    request(laptop, "POST", "auth/logout-all", 204)
    request(laptop, "GET", "me", 401)
    request(other, "GET", "me", 200)
print("Identity proxy checks passed")
