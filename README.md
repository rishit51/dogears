# Dogear

Dogear is a self-hosted PDF and EPUB reader with private libraries, synchronized reading positions, highlights, bookmarks and in-book search. See the [Phase 1 plan](docs/IMPLEMENTATION_PLAN.md), [implementation progress](IMPLEMENTATION_PROGRESS.md) and [operations guide](docs/operations.md) for scope and verification status.

### Local setup

Use Docker Compose v2 and OpenSSL. From the repository root, create a private password once. Keep the same password across restarts.

```sh
test -e .env || (umask 077 && printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)" > .env)
grep -q "^SECRET_KEY=" .env || printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)" >> .env
docker compose config -q
docker compose up -d --wait db
docker compose build
docker compose run --rm backend alembic upgrade head
docker compose up -d --wait
docker compose ps
```

Open http://127.0.0.1:8080 locally. Set DOGEAR_PORT in .env to change the port. The database and backend use the internal Compose network. The two named volumes hold PostgreSQL and private files. Use `docker compose down` to stop and retain data. Repeat the setup commands after updating.

### Verification

Use uv with Python 3.14 and Node.js 22.21 or later with npm. Run `./scripts/verify.sh` for locked installs, lint, type checks, tests and a frontend production build. Run `./scripts/smoke.sh` with Docker for an isolated integration check. It creates a random Compose project, tests persistence and database interruption, then removes only that project's containers and volumes.

Regenerate synthetic documents with `uv run tests/fixtures/generate.py`. The text PDF has two pages with repeated words. The scan contains only an image. The EPUB has 100 named paragraphs. Both broken files are intentionally truncated.

### Local accounts

Provision an account with `docker compose exec backend python -m app.cli create-user --email reader@example.org`. Enter a password of at least 15 characters at the prompt. Run `docker compose exec backend python -m app.cli --help` for administrative commands.

The default Compose configuration binds to loopback for HTTP development and disables Secure cookies there. Keep this setup private. Network deployments require HTTPS, COOKIE_SECURE=true and a trusted proxy configuration. Keep SECRET_KEY separate from the database password.

Run `./scripts/test-identity.sh` for account lifecycle, throttling, revocation, and expiry checks. It starts a fresh PostgreSQL container on a random loopback port and removes it after testing. The integration suite refuses a populated public schema. Login throttling is process-local and resets on restart. Run one backend process per installation for Phase 1.

### S3-compatible storage

For a new installation, create a private bucket and put S3_ENDPOINT_URL, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY in .env. Set S3_REGION, S3_USE_PATH_STYLE and S3_PREFIX if required. Use `docker compose -f compose.yaml -f compose.s3.yaml` in place of `docker compose` for every deployment command. The service needs read, write, list and delete access within its dedicated prefix. Switching storage settings does not transfer existing files.

The isolated test scripts use local storage. The PostgreSQL integration script also covers library ownership, nested folders, trash restoration and bulk moves.

### HTTPS verification

Run `./scripts/test-https.sh` with Docker Compose v2.29 or newer, OpenSSL, curl and Python 3. It starts a disposable deployment on a random loopback port and checks Caddy's local certificate, HSTS, secure cookies, login routing and private metrics. The test trusts the temporary certificate only for its own curl requests. Public DNS and certificate issuance require a separate deployment check.

### Browser and recovery tests

From frontend, run `npm run test:e2e` after installing dependencies with `npm ci`. The Playwright harness uses Google Chrome at /usr/bin/google-chrome when installed. Otherwise install Chromium with `npx playwright install chromium`. It builds an isolated stack, creates temporary accounts and removes its containers and volumes afterward. See [frontend QA](docs/frontend-qa.md) for coverage.

The root `./scripts/smoke.sh` check also exercises interrupted indexing. It pauses database writes to the text index in its disposable project, interrupts the backend while a PDF is processing, then checks for exactly one extracted row per page after restart.
