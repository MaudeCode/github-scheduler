# GitHub Scheduler

A single-container service that triggers GitHub Actions workflows on cron schedules through `workflow_dispatch`. It owns timing and dispatch history; GitHub Actions still runs the workflows. One process serves the API, the web UI, and the scheduler loop, with SQLite on a persistent volume.

Run exactly one instance per database. Multi-node HA is out of scope.

## Run locally

Requires [Bun](https://bun.sh) 1.4.4.

```sh
bun install
bun run demo          # fake GitHub API, operator token "demo-operator-token", data in ./data
```

Open http://localhost:8080 and sign in with `demo-operator-token`. Demo mode (`FAKE_GITHUB=1`) starts an in-process fake of the GitHub endpoints with a generated App key, so nothing reaches GitHub. Its App is installed on two synthetic repositories, `example-org/api` and `example-org/web`. Fake runs move to `in_progress` after 5 seconds and complete after 60 seconds. They live in memory, so after a restart old runs read as not found.

Against real GitHub:

```sh
OPERATOR_TOKEN_FILE=./secrets/operator-token \
GITHUB_APP_ID=123456 \
GITHUB_APP_PRIVATE_KEY_FILE=./secrets/app.pem \
COOKIE_SECURE=false \
bun start
```

Checks: `bun test`, `bun run typecheck`. CI runs both, builds native amd64 and arm64 images, and runs `scripts/container-smoke.sh` against each with a mounted data directory. The `Checks` job requires all of them.

## Container

Released images are `ghcr.io/maudecode/github-scheduler:X.Y.Z` (and `latest`) for linux/amd64 and linux/arm64. The package is public, so pulls need no credentials. To build locally instead, run `docker build -t github-scheduler .`.

```sh
docker run -d --name github-scheduler -p 8080:8080 \
  -v /srv/github-scheduler:/data \
  -v /srv/github-scheduler-secrets:/run/secrets:ro \
  -e OPERATOR_TOKEN_FILE=/run/secrets/operator-token \
  -e GITHUB_APP_ID=123456 \
  -e GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/app.pem \
  ghcr.io/maudecode/github-scheduler:X.Y.Z
```

The image runs as the `bun` user (uid 1000); the mounted data directory must be writable by it. The database is `/data/scheduler.sqlite`. `/readyz` and the startup log report the image's version.

## Releases

1. Merge the intended changes to `main` through a PR with green `Checks`.
2. Tag the `main` commit and push the tag: `git tag -a vX.Y.Z <commit> -m "GitHub Scheduler X.Y.Z"` then `git push origin vX.Y.Z`. Only repository admins can create `v*` tags, and a pushed release tag cannot be moved or deleted.
3. The `Release` workflow rejects tags that are not `vX.Y.Z`, are `v0.0.0`, or point outside `main`. It reruns CI on the commit, then pushes the exact amd64 and arm64 images that CI smoke-tested as `X.Y.Z-amd64` and `X.Y.Z-arm64`. It joins them under `X.Y.Z` and moves `latest` to them. Last, it creates the GitHub release with generated notes and the image digest.
4. Verify with `docker buildx imagetools inspect ghcr.io/maudecode/github-scheduler:X.Y.Z`, and confirm an anonymous `docker pull` works.

Reruns are safe: a publisher keeps an image already pushed from the same commit and fails rather than replace one built from another commit. Publishing never deploys; roll out by changing the image reference (preferably the digest from the release notes) where the service runs.

Dependabot proposes weekly updates for Bun packages, the base image (pinned by digest in the `Dockerfile`), and the SHA-pinned GitHub Actions.

## Configuration

Every secret can be given directly or as `<NAME>_FILE` pointing at a file.

| Variable | Default | Meaning |
|---|---|---|
| `OPERATOR_TOKEN` / `_FILE` | required | Administrator credential for the UI and API, at least 16 characters. Generate one with `openssl rand -base64 32`. |
| `GITHUB_APP_ID` | required | Numeric GitHub App ID. |
| `GITHUB_APP_PRIVATE_KEY` / `_FILE` | required | The App's PEM private key. |
| `GITHUB_API_URL` | `https://api.github.com` | API base, for GitHub Enterprise Server. |
| `DATA_DIR` | `./data` (`/data` in the image) | Directory holding `scheduler.sqlite`. |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Listen address. |
| `COOKIE_SECURE` | `true` | Set `false` only when serving plain HTTP outside localhost. |
| `TICK_SECONDS` | `15` | Scheduler loop interval. Occurrences fire within one tick of their time. |
| `DISPATCH_TIMEOUT_SECONDS` | `15` | Per-request GitHub timeout. A dispatch that times out becomes `unknown`. |
| `FAKE_GITHUB` | unset | `1` uses the in-process fake GitHub API (demo and tests). |
| `OIDC_ISSUER_URL` | unset | OIDC issuer, e.g. `https://sso.example.com`. Setting it enables "Sign in with Pocket ID"; the other `OIDC_*` variables and `PUBLIC_URL` then become required. |
| `OIDC_CLIENT_ID` | — | Client ID registered with the provider. |
| `OIDC_CLIENT_SECRET` / `_FILE` | — | Client secret (confidential client). |
| `OIDC_ALLOWED_GROUPS` | — | Comma-separated groups. Only users whose `groups` claim contains one of them can sign in. |
| `PUBLIC_URL` | — | External base URL, e.g. `https://scheduler.example.com`. The redirect URI is `PUBLIC_URL/auth/oidc/callback`. |

Logs are JSON lines on stdout. Registered secrets (operator token, private key, App JWTs, installation tokens, OIDC client secret) and credential-named fields are redacted before writing.

## Signing in

The UI offers up to two ways to sign in, and both create the same 12-hour session cookie (HttpOnly, SameSite=Strict, Secure unless `COOKIE_SECURE=false`). Sessions are stored in the database (only a hash of the cookie value), so restarts and image updates keep you signed in.

- **Operator token.** Always available. It is also the only API credential (`Authorization: Bearer`), and the break-glass sign-in when the identity provider is down.
- **Pocket ID (OIDC).** Shown when `OIDC_ISSUER_URL` is set. The service uses the authorization code flow with PKCE (S256), state and nonce, and verifies the ID token's signature against the provider's JWKS, plus its issuer, audience and expiry. Login state is single-use and expires after 10 minutes. A user outside `OIDC_ALLOWED_GROUPS` is refused. Provider tokens are not stored and are not accepted by the API. Sign-out ends the local session only.

If the provider is unreachable, "Sign in with Pocket ID" shows an error while token sign-in and `/readyz` keep working.

### Pocket ID client

1. Create an OIDC client with callback URL `https://scheduler.example.com/auth/oidc/callback` (your `PUBLIC_URL` plus `/auth/oidc/callback`). Leave it confidential and enable PKCE.
2. Restrict it to the group you list in `OIDC_ALLOWED_GROUPS`. The service enforces that group itself as well.
3. Put the client ID and secret in `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` (or `OIDC_CLIENT_SECRET_FILE`).

The service must reach the issuer over HTTPS from where it runs; inside a cluster that may need DNS and network-policy changes.

## Repositories

The repositories you can schedule are the ones the GitHub App is installed on. There is no separate allowlist. To add a repository, add it to the App's installation in GitHub ("Only select repositories"); the API accepts it immediately, and the schedule form lists it within a minute (reload the page). The service lists installations with metadata-only tokens, and dispatches with a token limited to the one repository and `actions: write`. Listing workflow files, branches and tags uses a separate token limited to the one repository and `contents: read`, only when the App has that permission. A repository's workflow and ref lists are reused for a minute, so a new workflow or branch shows up in the form within a minute.

If you remove a repository from the installation, its schedules stay, but each dispatch is recorded as rejected with "GitHub App is not installed on owner/repo" and nothing is sent. If GitHub cannot be reached, the last loaded list keeps working; a freshly started service that has never loaded the list refuses new schedules with a 503 until it can.

The old `GITHUB_REPOSITORIES` allowlist is no longer supported. If it is still set, the service refuses to start rather than silently allowing every installed repository; restrict repositories in the App's installation and remove the variable.

## Scheduling rules

- Cron expressions use the standard five fields (minute precision) and are evaluated in the schedule's IANA time zone.
- **Daylight saving.** A wall-clock time that repeats when clocks fall back runs once, at its first instant. A wall-clock time skipped when clocks spring forward does not run that day.
- **Missed occurrences.** Each enabled schedule stores a cursor. After downtime, only the most recent missed occurrence runs, and only if it is at most 30 minutes late. Every other missed occurrence is recorded as `skipped`, as is a rate-limited scheduled occurrence still waiting for its retry when a paused schedule resumes. Recovery looks back at most 7 days and records at most 50 skipped occurrences per schedule; older gaps are only logged as a count.
- **Pause and resume.** Paused schedules never dispatch. Resuming starts at the next future occurrence; nothing from the paused period runs.
- **Edits.** Changing the cron or time zone restarts timing from the moment of the edit. Other edits (ref, inputs, workflow) apply to the next dispatch.
- **Manual trigger.** "Run now" uses the same dispatch path as scheduled occurrences and works on paused schedules.

## Dispatch outcomes

Every occurrence is identified by schedule, trigger kind, and UTC instant, enforced by a uniqueness constraint. Claiming an occurrence and recording the outbound attempt happen in one SQLite transaction before any HTTP request, so a restart or overlapping tick cannot create a second attempt for a claimed occurrence.

| Dispatch state | Meaning | What happens next |
|---|---|---|
| `pending` | Request in flight. | — |
| `accepted` | GitHub returned 2xx. The run ID and URLs from the 2026-03-10 response are stored. | Workflow status is polled (below). Accepting a dispatch says nothing about whether the workflow succeeds. |
| `rejected` | GitHub refused the request (4xx), e.g. the workflow has no `workflow_dispatch` trigger. | Not retried. GitHub's message is shown. |
| `rate_limited` | 429, or 403 with rate-limit headers. | Retried after `Retry-After` / `X-RateLimit-Reset`, if still within 30 minutes of the scheduled time; otherwise `missed`. |
| `not_sent` | The request provably never reached the dispatch endpoint (token request failed, token revoked). | Retried like a rate limit. |
| `unknown` | Timeout, disconnect, 5xx, or the service stopped mid-request. GitHub may or may not have created a run. | **Never replayed.** Reconciliation lists `workflow_dispatch` runs of that workflow created within a minute before to 10 minutes after the attempt. If exactly one run on the dispatched ref is not linked to another attempt, it is linked. Checks repeat each minute, up to 10 times. Otherwise it waits for the operator. |
| `abandoned` | An operator confirmed an unknown attempt created no run. | Use "Run now" to dispatch again deliberately. |

Workflow status is separate from dispatch state. For accepted runs, the scheduler polls the run (at most 20 per tick, each at most once a minute, for 48 hours) and stores `status` and `conclusion`.

Exactly-once delivery across SQLite and GitHub is not guaranteed. The service guarantees that it never silently sends a second request for an occurrence whose first request may have reached GitHub.

### Resolving unknown attempts

On the History page (`/history`), an unknown attempt offers:

- **Check GitHub**: run reconciliation now.
- **Link run…**: enter the run ID you found in GitHub. The run is read back before linking.
- **Mark not dispatched**: record that no run exists. The occurrence is not retried automatically.

## API

All `/api` routes need `Authorization: Bearer <operator token>` (or the UI's session cookie with `Content-Type: application/json`). Responses are JSON, except `/api/events`. The UI pages embed their data, so they show it without waiting for a request: `/` its schedules, and `/history?schedule=<id>` the runs of that schedule, or of all of them without a valid ID. Validation errors return `400` with `{"error", "fields": {"<field>": "<message>"}}`.

| Method and path | Purpose |
|---|---|
| `GET /api/meta` | Configured repositories, time zones, catch-up window. |
| `GET /api/schedules` | Schedules with next run, state, and last occurrence. |
| `POST /api/schedules` | Create. Body: `name`, `repository`, `workflow` (file name or ID), `ref`, `cron`, `timezone`, `inputs` (object of string/number/boolean, at most 25). |
| `GET /api/schedules/:id` | One schedule and its last 50 occurrences. |
| `PUT /api/schedules/:id` | Replace the editable fields (same body as create). |
| `POST /api/schedules/:id/pause` / `resume` | Pause or resume. |
| `POST /api/schedules/:id/trigger` | Dispatch now; returns the occurrence with its attempt. |
| `DELETE /api/schedules/:id` | Delete the schedule and its history. |
| `GET /api/occurrences?scheduleId=&limit=` | History, newest first (default 100, max 500). |
| `GET /api/events` | Server-sent events: a `change` event after anything is written (an API write or a scheduler tick that changed state). The UI reloads its lists on each one. |
| `POST /api/attempts/:id/reconcile` | Look for the run of an unknown or unlinked accepted attempt. |
| `POST /api/attempts/:id/resolve` | Body `{"outcome":"not_dispatched"}` or `{"outcome":"dispatched","runId":123}`. |
| `GET /healthz` | Liveness, no auth. |
| `GET /readyz` | Database reachable, last tick time; no auth. |

```sh
curl -H "Authorization: Bearer $OPERATOR_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"Nightly","repository":"example-org/api","workflow":"nightly.yml","ref":"main","cron":"0 3 * * *","timezone":"Europe/Berlin","inputs":{"suite":"full"}}' \
  http://localhost:8080/api/schedules
```

## Persistence and backup

SQLite runs in WAL mode in `DATA_DIR`. Back up with SQLite's online backup while the service runs:

```sh
sqlite3 /srv/github-scheduler/scheduler.sqlite ".backup '/backups/scheduler-$(date +%F).sqlite'"
```

Copying the files directly is only safe while the service is stopped, and must include any `-wal` and `-shm` files. To restore, stop the service, replace `scheduler.sqlite` (removing stale `-wal`/`-shm`), and start it. On start, attempts left `pending` become `unknown`, and the missed-occurrence rules above apply.

## Live provisioning (not done by this repository)

1. Create a GitHub App with repository permission **Actions: Read and write** (Metadata read is implied). Optionally add **Contents: Read-only**: the schedule form then lists only workflows with a `workflow_dispatch` trigger and offers branches and tags for the ref. Without it, the form lists every active workflow and the ref is typed. Dispatch never uses this permission. No webhooks or events are needed.
2. Install it with **Only select repositories** and pick the repositories you want to schedule, then download a private key.
3. Ensure each target workflow has an `on: workflow_dispatch` trigger with the inputs your schedules send.
4. Store the operator token and App private key as secrets mounted as files. Deploy one replica with a persistent volume at `/data`, behind TLS.
5. Create schedules, confirm a manual "Run now" reaches the workflow, and only then remove or disable the workflow's native `schedule:` trigger.
