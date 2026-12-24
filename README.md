# Pipeline

A single-container service that runs your GitHub Actions from one place: it triggers workflows on cron schedules through `workflow_dispatch`, follows their runs, cuts releases, and deploys to staging and production. It owns timing and dispatch history; GitHub Actions still runs the workflows. One process serves the API, the web UI, and the scheduler loop, with SQLite on a persistent volume.

It keeps everything in one SQLite file, or in [Postgres](#postgres). Run exactly one instance on an SQLite file. On Postgres, [two copies](#two-copies) behind one address stay up through an update and the loss of either.

## Run locally

Requires [Bun](https://bun.sh) 1.4.4.

```sh
bun install
bun run dev           # fake GitHub that answers like the real one, operator token "demo-operator-token", data in ./data
```

Open http://localhost:8080 and sign in with `demo-operator-token`. Nothing reaches GitHub: `FAKE_GITHUB=1` starts an in-process fake of the GitHub endpoints with a generated App key, holding a **demo world** of seven synthetic repositories (`example-org/api`, `web`, `mobile` and `worker`, `acme-labs/site`, `cli` and `docs`) that between them show every state the UI draws: released with commits waiting, a release in progress, a failed release, no release yet, a failed run with a long log, TestFlight builds made public, failed to be, and not yet, hosted deployments with staging ahead of production and with a failed one, and releases (`worker`'s) that GitHub refuses to read again. `bun run dev` restarts on edits and delays each GitHub answer by 250 ms (`FAKE_GITHUB_LATENCY_MS`), so loading looks as it does in production; `bun run demo` is the same world answering at once. Its App misses three webhook events until five minutes after the start, and one delivery to it failed, so the Webhook page goes from Events missing to Working. Runs the fake is asked to start move to `in_progress` after 5 seconds and complete after 60. A tag just cut stays out of its tag list for 3 seconds, as GitHub's list can trail a new tag. The fake keeps them in memory; on a restart it puts back the runs the dispatch history points at, so their links still open. `AGENTS.md` has the rules for changing the code and `DESIGN.md` the UI's components.

Against real GitHub:

```sh
OPERATOR_TOKEN_FILE=./secrets/operator-token \
GITHUB_APP_ID=123456 \
GITHUB_APP_PRIVATE_KEY_FILE=./secrets/app.pem \
COOKIE_SECURE=false \
bun start
```

Checks: `bun run typecheck`, `bun test` and `bun run check:web`. CI runs all three, builds native amd64 and arm64 images, and runs `scripts/container-smoke.sh` against each, with a mounted data directory and on Postgres. On Postgres it also runs `scripts/two-copies.ts`: two containers behind a round-robin proxy are updated from the last published image, one is killed in the middle of a dispatch and a release, and the database is taken away. The `Checks` job requires all of them. To run one of those scenarios (`update`, `kill` or `outage`) on an image you built: `scripts/with-postgres.sh bun scripts/two-copies.ts pipeline update`.

### Installed web app

Use Safari's Share → Add to Home Screen to install Pipeline. Its manifest launches `/` in a standalone window, and every entry page, including sign-in, supplies the same install metadata. The layout supports Duo's outer display, inner display, and split view. Safari supplies the safe content viewport with `viewport-fit=contain`; the shell does not add system insets a second time, and returning to the app refreshes the current page without discarding an open editor.

The favicon, installed-app icons, sign-in heading and sidebar use the same blue glass stopwatch/play mark. Its editable Icon Composer document is `design/Scheduler.icon`; `design/icon.png` is the 1024 px render. Render the source with Icon Composer's `ictool`, using platform `iOS`, rendition `Default`, scale `1` and design generation `26`. The public exports are `favicon.png` at 64 px, `apple-touch-icon.png` at 180 px, `icon-192.png` at 192 px and `icon-512.png` at 512 px.

`bun run check:web [screenshot directory]` drives the app in Chromium and WebKit against the demo world. It needs the browsers of the pinned `playwright-core` once: `bunx playwright-core install chromium webkit`.

Set `CHROME` to a Chromium executable if it is outside Playwright's usual cache. The check takes its pages from the sidebar, so a new page is covered when it is added. For each it covers the five Duo viewport sizes plus desktop, navigation that fits its bar, no sideways scrolling, a window whose panes scroll while its navigation stays put, two-line rows, short-screen editor actions and changes in reported safe-area insets. At the inner display's size it folds and opens the sidebar and resizes the list; at the outer display's it checks a detail's actions stay on screen and that a tap outside closes a question. It then slows the fake GitHub down and checks that a first visit shows placeholders rather than an empty page, that a return visit paints before GitHub answers, and that an unchanged poll leaves the page alone; adds a repository and cuts a release from the page; checks that coming back to a tab after a delivery reads once, and again only for what that read missed; draws every state of the webhook, and checks that idle pages stop asking while it works and ask again while their event stream is down; and checks visibility and page restoration with a pending event stream and the SSO flows. It saves screenshots for visual inspection. Native installed-app backgrounding and folding still need a device check.

## Container

Released images are `ghcr.io/maudecode/pipeline:X.Y.Z` (and `latest`) for linux/amd64 and linux/arm64. The package is public, so pulls need no credentials. Before 2.0.0 this was GitHub Scheduler, published as `ghcr.io/maudecode/github-scheduler`; to upgrade, change the image name and keep the same data directory and settings. To build locally instead, run `docker build -t pipeline .`.

```sh
docker run -d --name pipeline -p 8080:8080 \
  -v /srv/pipeline:/data \
  -v /srv/pipeline-secrets:/run/secrets:ro \
  -e OPERATOR_TOKEN_FILE=/run/secrets/operator-token \
  -e GITHUB_APP_ID=123456 \
  -e GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/app.pem \
  ghcr.io/maudecode/pipeline:X.Y.Z
```

The image runs as the `bun` user (uid 1000); the mounted data directory must be writable by it. The database is `/data/scheduler.sqlite`. `/readyz` and the startup log report the image's version.

## Releases

This repository releases [tag last](#tag-last-releases): the `Release` workflow is dispatched on `main`, publishes, and creates the `vX.Y.Z` tag as its last step. A release that fails leaves no tag.

1. Merge the intended changes to `main` through a PR with green `Checks`.
2. Start the release from the Releases page (`/releases`), the `cut_release` tool, or `gh workflow run release.yml --ref main -f tag=vX.Y.Z -f sha=<commit>`. The commit is the head of `main` or any commit on it since the last release, and the release stays on it whatever is merged afterwards. The run is titled `Release vX.Y.Z`.
3. `Check the release` (the shared `release-preflight` action) refuses a run that is not a dispatch on `main`, a `sha` that is not on `main` after the last release or whose workflow files differ from `main`'s, a malformed or existing tag, and a version that does not come after every `vX.Y.Z` tag. Every other job reads the version and commit from it.
4. The tests and browser checks run on that commit unless they already passed there in `main`'s CI, in which case they are not run again; the release waits on no other run. amd64 and arm64 images are always built with that version and smoke-tested. Those exact images are pushed as `X.Y.Z-amd64` and `X.Y.Z-arm64`, then joined under `X.Y.Z`; `latest` moves to them unless the version is a prerelease such as `v1.2.0-rc.1`.
5. While the release runs, open pull requests that change a workflow file carry a failing `release-freeze` status, which turns green when the release ends. GitHub refuses a workflow's own token when it tags a commit whose workflow files differ from `main`'s, so such a change must not merge mid-release. `release-freeze` is a required status check on `main`.
6. Last, `release-tag` creates the annotated tag at the commit, and the GitHub release is created with generated notes and the image digest.
7. Verify with `docker buildx imagetools inspect ghcr.io/maudecode/pipeline:X.Y.Z`, and confirm an anonymous `docker pull` works.

Publishing runs again safely: a publisher keeps an image already pushed from the same commit and fails rather than replace one built from another commit; tagging the same commit again succeeds; an existing GitHub release is left alone. After a failure:

- **Nothing published yet** (a failing test or build): fix it on `main`, then release the same version from the new commit.
- **A flaky step:** re-run the failed jobs of the same run. This is also the way through when the tag exists but the GitHub release does not, since a new dispatch refuses an existing tag.
- **Images published, and the fix needs a new commit:** `X.Y.Z` is taken by the old commit's images, so release the next version.

Publishing never deploys; roll out by changing the image reference (preferably the digest from the release notes) where the service runs.

Dependabot proposes weekly updates for Bun packages, the base image (pinned by digest in the `Dockerfile`), and the SHA-pinned GitHub Actions.

## Configuration

Every secret can be given directly or as `<NAME>_FILE` pointing at a file.

| Variable | Default | Meaning |
|---|---|---|
| `OPERATOR_TOKEN` / `_FILE` | required | Administrator credential for the UI and API, at least 16 characters. Generate one with `openssl rand -base64 32`. |
| `GITHUB_APP_ID` | required | Numeric GitHub App ID. |
| `GITHUB_APP_PRIVATE_KEY` / `_FILE` | required | The App's PEM private key. |
| `TAG_SIGNING_KEY` / `_FILE` | unset | OpenSSH ed25519 private key, without a passphrase, that signs the release tags the scheduler cuts. Unset, tags are unsigned. See [Signed release tags](#signed-release-tags). |
| `TAG_SIGNER_NAME` / `TAG_SIGNER_EMAIL` | — | The tagger written into signed tags. Required with `TAG_SIGNING_KEY`. |
| `GITHUB_API_URL` | `https://api.github.com` | API base, for GitHub Enterprise Server. |
| `DATA_DIR` | `./data` (`/data` in the image) | Directory holding `scheduler.sqlite`. Not used with `DATABASE_URL`. |
| `DATABASE_URL` / `_FILE` | unset | A `postgres://` URL. Set, everything is kept in that [Postgres](#postgres) database and none of it in `DATA_DIR`. |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Listen address. |
| `COOKIE_SECURE` | `true` | Set `false` only when serving plain HTTP outside localhost. |
| `TICK_SECONDS` | `15` | Scheduler loop interval. Occurrences fire within one tick of their time. Above 15, a [copy](#copies) that died is noticed after three ticks. |
| `STOP_DELAY_SECONDS` | `5` with `DATABASE_URL`, `0` on SQLite | After a `SIGTERM`, how long Pipeline goes on serving while `/readyz` answers `503`, so a load balancer [sends requests elsewhere](#updating-without-downtime) before it stops. |
| `SESSION_DAYS` | `30` | How long an operator-token session lasts unused. Every request from the signed-in browser starts the count again. Pocket ID sessions have a separate fixed lifetime. |
| `DISPATCH_TIMEOUT_SECONDS` | `15` | Per-request GitHub timeout. A dispatch that times out becomes `unknown`. |
| `FAKE_GITHUB` | unset | `1` uses the in-process fake GitHub API (demo and tests). |
| `FAKE_GITHUB_LATENCY_MS` | `0` | With `FAKE_GITHUB=1`, how long each fake GitHub answer takes. |
| `OIDC_ISSUER_URL` | unset | OIDC issuer, e.g. `https://sso.example.com`. Setting it enables "Sign in with Pocket ID"; the other `OIDC_*` variables and `PUBLIC_URL` then become required. |
| `OIDC_CLIENT_ID` | — | Client ID registered with the provider. |
| `OIDC_CLIENT_SECRET` / `_FILE` | — | Client secret (confidential client). |
| `OIDC_ALLOWED_GROUPS` | — | Comma-separated groups. Only users whose `groups` claim contains one of them can sign in. |
| `PUBLIC_URL` | — | External base URL, e.g. `https://scheduler.example.com`. The redirect URI is `PUBLIC_URL/auth/oidc/callback`, and Cowtail notifications link back to it. |
| `COWTAIL_URL` | unset | Cowtail's base URL, e.g. `https://cowtail.example.com`. With `COWTAIL_TOKEN`, it turns on [notifications](#notifications). Set both or neither. |
| `COWTAIL_TOKEN` / `_FILE` | — | The Cowtail source token Pipeline posts with (`cowtail sources add pipeline`). Required with `COWTAIL_URL`. |

Logs are JSON lines on stdout. Registered secrets (operator token, private key, App JWTs, installation tokens, OIDC client secret, Cowtail token), anything shaped like an API token secret, and credential-named fields are redacted before writing.

### Notifications

With `COWTAIL_URL` and `COWTAIL_TOKEN` set, Pipeline posts an item to Cowtail (`POST /api/items`) when a scheduled workflow or a deployment it started goes wrong:

| When | Kind | Urgency | Title |
| --- | --- | --- | --- |
| GitHub rejects a dispatch, or it is never sent | `failure` | `today` | `<schedule> did not start`, with the error |
| A dispatch's outcome is unknown and waits for review on History | `question` | `today` | `<schedule> needs review` |
| An occurrence passes its 30-minute catch-up window without a dispatch, including runs due while the service was down | `fyi` | `whenever` | `<schedule> missed a run`, or `missed N runs` for several at once |
| A dispatched run completes with a conclusion other than `success`, `skipped` or `neutral` | `failure` | `today` | `<schedule> <conclusion>` |
| A [staging deployment or promotion](#staging-and-production) started through Pipeline completes the same way | `failure` | `today` | `<repo>: Deploy Staging <short sha> <conclusion>`, or `Promote Production` |

Each item links to the GitHub run when there is one, and to the schedule (or, for a review, its History, and for a deployment, its repository on Releases) when `PUBLIC_URL` is set. Its context names the repository, workflow and, for a scheduled one, the schedule, and its `dedupeKey` (`pipeline:<type>:<id>`) folds the retries of one occurrence into one item. Successful runs, rate-limited dispatches and the runs a paused schedule skips post nothing. Posting never holds up or fails the scheduler: a request that Cowtail refuses or that takes over 10 seconds is logged, without the token, and dropped.

## Signing in

The UI offers up to two ways to sign in, and both create the same session cookie (HttpOnly, SameSite=Lax, Secure unless `COOKIE_SECURE=false`). An operator-token session lasts while it is used: it ends after `SESSION_DAYS` (30 by default) without a request from that browser, and every request, a page load or the ones an open page makes, starts that count again (recorded at most once a day, or by half the session's length when that is shorter). A refreshable Pocket ID session lasts up to 30 days from sign-in. Pipeline refreshes its provider tokens on the server and checks current groups through UserInfo on authenticated requests, caching successful checks for up to one minute. If Pocket ID refuses the refresh or the account loses all allowed groups, Pipeline revokes the local session. A transient provider failure blocks the request and preserves the session for retry. Sessions are stored in the database (only a hash of the cookie value), so restarts and image updates keep you signed in, and so does any [copy](#copies) of Pipeline that shares the database: a load balancer needs no sticky sessions. Closing the page and returning through a link also keeps you signed in until the session expires or you sign out.

- **Operator token.** Always available. It also works as an API credential (`Authorization: Bearer`), and is the break-glass sign-in when the identity provider is down.
- **Pocket ID (OIDC).** Shown when `OIDC_ISSUER_URL` is set. The service uses the authorization code flow with PKCE (S256), state and nonce, and verifies the ID token's signature against the provider's JWKS, plus its issuer, audience and expiry. Login state is single-use and expires after 10 minutes. It is kept in the database under a hash of the browser's cookie, so a sign-in may start on one copy of Pipeline and finish on another. At most 1,000 can wait; one more takes the place of the oldest. A user outside `OIDC_ALLOWED_GROUPS` is refused. Pipeline requests `offline_access` and stores access and refresh tokens in the session's database record when the provider supplies a refresh token and UserInfo endpoint. Protect the database and its backups as credentials. One copy at a time renews a session's tokens, since the provider takes each refresh token once; the others wait up to 5 seconds for the new ones, then answer `503`. If that copy stops, another can renew after 30 seconds. Provider tokens stay on the server and cannot authenticate to the Pipeline API. Sign-out ends the local session only.

With Pocket ID configured, a browser without a session that opens a page goes to Pocket ID without a click and comes back to that page and its query. Pipeline first asks with `prompt=none`, so an active provider session signs in without showing anything; fresh ID-token and group checks still apply. If the provider answers that login is required, Pipeline starts one interactive sign-in. If that is cancelled or refused, fails validation, or the provider is unavailable, Pipeline shows the sign-in page and stops starting single sign-on in that browser until the next successful Pocket ID sign-in. A separate HttpOnly cookie records that choice: an SSO sign-in turns automatic sign-in on, and sign-out, operator-token sign-in or a failed attempt turn it off. The cookie lasts up to a year, grants no access by itself, and does not extend either the local session or the provider's session. Existing sessions and new sessions without refresh support retain the 12-hour lifetime and use this path when they expire.

`/login` is the manual-login URL: it shows the operator-token form and "Sign in with Pocket ID" without starting single sign-on. Without `OIDC_ISSUER_URL`, every page shows the operator-token form as before. The SchedulerDuo app, API requests, MCP and webhooks never redirect to the provider.

[API tokens](#api-tokens) can't sign in: they are refused at the sign-in form and get the sign-in page.

If the provider is unreachable, "Sign in with Pocket ID" shows an error while token sign-in and `/readyz` keep working.

### Pocket ID client

1. Create an OIDC client with callback URL `https://scheduler.example.com/auth/oidc/callback` (your `PUBLIC_URL` plus `/auth/oidc/callback`). Leave it confidential and enable PKCE.
2. Restrict it to the group you list in `OIDC_ALLOWED_GROUPS`. The service enforces that group itself as well.
3. Put the client ID and secret in `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` (or `OIDC_CLIENT_SECRET_FILE`).

The service must reach the issuer over HTTPS from where it runs; inside a cluster that may need DNS and network-policy changes.

## Repositories

The repositories you can schedule are the ones the GitHub App is installed on. There is no separate allowlist. To add a repository, add it to the App's installation in GitHub ("Only select repositories"); the API accepts it by name immediately. Pipeline lists the installed repositories once an hour, and again as soon as the [webhook](#webhook) reports that they changed, so with the webhook the schedule form has it the next time it loads, and without one within an hour. The service reuses one metadata-only token and one `actions: read` token per installation. Dispatch uses a separate token limited to the one repository and `actions: write`. Listing workflow files, branches and tags uses a token limited to the one repository and `contents: read`, only when the App has that permission. A repository's workflow and ref lists are reused for a minute, so a new workflow or branch shows up in the form within a minute.

Release and schedule discovery share a repository’s workflow directory for a minute and read each distinct workflow file once per process by its blob SHA.

Pipeline shares in-flight token refreshes and identical repository JSON reads, including pages of jobs. Webhooks and writes detach older reads so later callers get fresh data. Every repository JSON read whose last answer had an ETag sends it, so GitHub answers `304` without a body when nothing has changed; job logs do not. A `304` is free of GitHub's primary rate limit, but it is still a request. The answers are kept per installation, permission set and page, so they outlive an access token, and a webhook or write leaves them in place because GitHub is always asked whether they still hold. Pipeline keeps the 512 most recently used, up to 32 MB together and 256 KB each; any other read is made in full. Pipeline limits GitHub API traffic to eight simultaneous requests across all callers. If GitHub throttles a request, every call for that installation is held back until the time GitHub gave, those already queued included, while other installations go on. That time is kept in the database, so it also holds after a restart and for every copy that shares a [Postgres](#postgres) database. The log records the affected endpoint, GitHub's request ID and the retry time.

If you remove a repository from the installation, its schedules stay, but each dispatch is recorded as rejected with "GitHub App is not installed on owner/repo" and nothing is sent. Without the webhook, the first dispatch after that can be recorded as `not_sent` instead: GitHub's refusal is how Pipeline finds out, and the retry is rejected. If GitHub cannot be reached, the last loaded list keeps working; a freshly started service that has never loaded the list refuses new schedules with a 503 until it can.

The old `GITHUB_REPOSITORIES` allowlist is no longer supported. If it is still set, the service refuses to start rather than silently allowing every installed repository; restrict repositories in the App's installation and remove the variable.

## Scheduling rules

- Cron expressions use the standard five fields (minute precision) and are evaluated in the schedule's IANA time zone.
- **Daylight saving.** A wall-clock time that repeats when clocks fall back runs once, at its first instant. A wall-clock time skipped when clocks spring forward does not run that day.
- **Missed occurrences.** Each enabled schedule stores a cursor and its next run. Ticks skip cron evaluation until that run is due, while pending dispatch retries follow their own deadlines. After downtime, only the most recent missed occurrence runs, and only if it is at most 30 minutes late. Every other missed occurrence is recorded as `skipped`, as is a rate-limited scheduled occurrence still waiting for its retry when a paused schedule resumes. Recovery looks back at most 7 days and records at most 50 skipped occurrences per schedule; older gaps are only logged as a count.
- **Pause and resume.** Paused schedules never dispatch. Resuming starts at the next future occurrence; nothing from the paused period runs.
- **Edits.** Changing the cron or time zone restarts timing from the moment of the edit. Other edits (ref, inputs, workflow) apply to the next dispatch.
- **Manual trigger.** "Run now" uses the same dispatch path as scheduled occurrences and works on paused schedules.

## Dispatch outcomes

Every occurrence is identified by schedule, trigger kind, and UTC instant, enforced by a uniqueness constraint. Claiming an occurrence and recording the outbound attempt happen in one database transaction before any HTTP request, so a restart, an overlapping tick or another [copy](#copies) cannot create a second attempt for a claimed occurrence.

| Dispatch state | Meaning | What happens next |
|---|---|---|
| `pending` | Request in flight. | — |
| `accepted` | GitHub returned 2xx. The run ID and URLs from the 2026-03-10 response are stored. | Workflow status is polled (below). Accepting a dispatch says nothing about whether the workflow succeeds. |
| `rejected` | GitHub refused the request (4xx), e.g. the workflow has no `workflow_dispatch` trigger. | Not retried. GitHub's message is shown. |
| `rate_limited` | 429, or 403 with rate-limit headers. | Retried after `Retry-After` / `X-RateLimit-Reset`, if still within 30 minutes of the scheduled time; otherwise `missed`. |
| `not_sent` | The request provably never reached the dispatch endpoint (token request failed, token revoked). | Retried like a rate limit. |
| `unknown` | Timeout, disconnect, 5xx, or the [copy](#copies) that sent it stopped mid-request. GitHub may or may not have created a run. | **Never replayed.** Reconciliation lists `workflow_dispatch` runs of that workflow created within a minute before to 10 minutes after the attempt. If exactly one run on the dispatched ref is not linked to another attempt, it is linked. Checks repeat each minute, up to 10 times. Otherwise it waits for the operator. |
| `abandoned` | An operator confirmed an unknown attempt created no run. | Use "Run now" to dispatch again deliberately. |

A slow status check, reconciliation or automatic patch check can overlap the next due dispatch pass. Each pass has only one active instance. Dispatches have priority within the shared GitHub limit, with a turn reserved for a waiting read after three priority handoffs.

A signed workflow run or job delivery queues an immediate GitHub status check for the linked run in that repository. History and Schedules update after the result is stored. A job finishing alone cannot complete its workflow. Missed deliveries and queue overflow fall back to polling.

Workflow status is separate from dispatch state. For accepted runs, the scheduler polls the run (at most 20 per tick, each at most once a minute, for 48 hours) and stores `status` and `conclusion`.

Exactly-once delivery across the database and GitHub is not guaranteed. The service guarantees that it never silently sends a second request for an occurrence whose first request may have reached GitHub.

### Resolving unknown attempts

On the History page (`/history`), an unknown attempt shows as "Needs review", is counted on the History entry and in the page's bar ("1 to review", which filters to it), and offers:

- **Check GitHub**: run reconciliation now.
- **Link run…**: enter the run ID you found in GitHub. The run is read back before linking.
- **Mark not dispatched**: record that no run exists. The occurrence is not retried automatically.

## API

All `/api` routes need `Authorization: Bearer <operator token>` (or the UI's session cookie with `Content-Type: application/json`), or an [API token](#api-tokens) where its permissions allow. Responses are JSON, except `/api/events`. Every answer to an authenticated `GET` carries `X-Scheduler-Revision`, the revision `GET /api/events?scoped=1` reports, as it stood when the request arrived, so what it returns is at least that new. It says nothing of the repositories an answer lists as `unavailable`. Compare revisions only for equality or, when the part before `:` matches, by the number after it. That part names the database, and the number counts the entries of its [change log](#change-log), so revisions go on after a restart. The UI pages embed their data, so they show it without waiting for a request: `/` its schedules, `/history?schedule=<id>` the runs of that schedule, or of all of them without a valid ID, `/tokens` the API tokens, never their secrets, and `/webhook` the [webhook](#webhook) with its secret. Validation errors return `400` with `{"error", "fields": {"<field>": "<message>"}}`.

| Method and path | Purpose |
|---|---|
| `GET /api/meta` | Configured repositories, time zones, catch-up window, and who is calling (`session`). |
| `GET /api/workflows?repository=` | The repository's active workflows, for a schedule's `workflow`. Returns `{workflows, filtered}`. Each workflow has `id`, `name`, `file`, `dispatchable`, and `value`, the reference to store in a schedule: its file name, or its ID as a string when the file name can't be scheduled. `filtered` is `true` when the list was narrowed to workflows that can be triggered manually, and `false` when the App can't read workflow files, so the list may include workflows that can't be dispatched and `dispatchable` is `null`. |
| `GET /api/refs?repository=` | The repository's branches and tags, for a schedule's `ref`. Returns `{defaultBranch, branches, tags, available, truncated}`, with the default branch first in `branches`. `available` is `false` when the App can't read branches and tags, so only the default branch is listed. `truncated` is `true` when a list stopped at the limit of 10 pages from GitHub. |
| `GET /api/cron-preview?cron=&timezone=` | The next three run times, as `{next: ["<ISO 8601 time>", ...]}`. An invalid value returns `400` with field errors for `cron` and `timezone`. |
| `GET /api/schedules` | Schedules with next run, state, and last occurrence. |
| `POST /api/schedules` | Create. Body: `name`, `repository`, `workflow` (file name or ID), `ref`, `cron`, `timezone`, `inputs` (object of string/number/boolean, at most 25). An API token's create [is safe to retry](#api-tokens). |
| `GET /api/schedules/:id` | One schedule and its last 50 occurrences. |
| `PUT /api/schedules/:id` | Replace the editable fields (same body as create). |
| `POST /api/schedules/:id/pause` / `resume` | Pause or resume. |
| `POST /api/schedules/:id/trigger` | Dispatch now; returns the occurrence with its attempt. An API token can get `429` from its [trigger limit](#api-tokens). |
| `DELETE /api/schedules/:id` | Delete the schedule and its history. |
| `GET /api/occurrences?scheduleId=&repository=&outcome=&limit=` | History, newest first (default 100, max 500), optionally of one schedule, of the schedules in one repository, and with one `outcome`: `attention` (rejected, missed, unknown, or the workflow failed), `pending` (still going) or `ok`. Each occurrence carries its `repository` and `outcome`. An outcome filter looks through the newest 500 dispatches. |
| `GET /api/events` | Server-sent events: a `change` event after anything is written (an API write, a scheduler tick that changed state, or a [webhook delivery](#webhook)). The operator UI requests `?scoped=1&since=<revision>` for a `sync` event with the current `revision` and the `changes` after `since`, then `change` events with `previous`, `revision` and `changes`, both with `webhooks`, whether the webhook is [working](#how-old-an-answer-can-be). Each entry names a resource (for GitHub's, `runs` is a repository's run list, `run` one run's jobs and `release` a repository's release view) and may specify its repository or record ID, and as `seen` a revision: an answer whose `X-Scheduler-Revision` is at least that new shows the change already. Operator sync and schedule or attempt changes include the global review count for the sidebar, History shortcut and Duo tabs. Each of these events has its revision as its `id`, and a `Last-Event-ID` header counts before `since`. Without `changes`, the [change log](#change-log) no longer has them all, or never had that revision, and a page reads everything. Otherwise it reads what the changes name, and nothing when it missed none, also after a restart. Returning to a visible page still refreshes immediately, even with the stream pending. When the stream then connects, the page reads again only if that refresh failed, or if the stream names a change the page shows and a repository was `unavailable` in the refresh or an answer's `X-Scheduler-Revision` is older than the stream's. API tokens and default streams receive only the number of the log's newest entry, without identifiers. |
| `POST /api/attempts/:id/reconcile` | Look for the run of an unknown or unlinked accepted attempt. |
| `POST /api/attempts/:id/resolve` | Body `{"outcome":"not_dispatched"}` or `{"outcome":"dispatched","runId":123}`. |
| `GET /api/runs?repository=&workflow=&branch=&event=&limit=` | Recent [workflow runs](#following-runs) of every workflow in the repository, newest first (default 30, max 100). `workflow` is a file name or ID. With no `repository`: the newest runs across every repository the caller can reach (default 50, max 100; the other filters do not apply), with `unavailable` naming any repository GitHub did not answer for. Every run carries its `repository`, and the list its `checkedAt`: when its read of GitHub started, the oldest of them across repositories. A list without `workflow`, `branch`, `event` or `limit`, and each repository's part of the list across all of them, may be a [saved answer](#saved-answers); `fresh=1` always reads GitHub. |
| `GET /api/runs/:id?repository=` | One run and the jobs of its latest attempt, with their steps. |
| `GET /api/jobs/:id/log?repository=` | A finished job's log as `text/plain`, at most its last 512 KB. `409` while the job is still running; `503` with `Retry-After` while four other logs are downloading. |
| `GET /api/releases?repository=` | What a [release](#cutting-releases) would start from: `checkedAt` (when its read of GitHub started), `defaultBranch`, `head` (`sha`, first line of `message`, `committedAt`, `url`), `latest` release (`tag`, `url`, and `releasedAt`, its tag's date), `unreleased` commit count with the newest 20 `commits` (`sha`, `message`, `author`, `committedAt`, `url`) and `compareUrl`, the `next` `patch`, `minor` and `major` tags, `suggested` as `{bump, reason}` (`bump` null when the commits could not all be read) naming [the one the commits call for](#suggested-version), and the latest release's `runs`. `patch` is the repository's [automatic patch release](#automatic-patch-releases) as `{afterDays, dueAt}` (`dueAt` null until there is a release), or `null` when off. `mode` is `"tag"` or `"dispatch"` (see [tag-last releases](#tag-last-releases)), and `workflow` the file of the workflow a dispatch repository releases with, else `null`; for a dispatch repository, `runs` are those titled `Release <latest tag>`, and `attempt` is the newest release run for a later version as `{tag, state: "running" \| "failed", badge, run}`, or `null`. `public` is `null` unless the repository can [make a release public on TestFlight](#making-a-release-public-on-testflight); then it is `{workflow, runs}`, `runs` holding the latest release's newest TestFlight Public run as `{tag, state: "queued" \| "running" \| "succeeded" \| "failed", run}`, or empty when it has none. `deployment` is `null` unless the repository has a [staging or production workflow](#staging-and-production); then it is `{staging, production, aheadOfProduction, canPromote, promoteBlocked}`, with each environment as `{workflow, deployedSha, latestRun, badge}`: the workflow's file (`null` without one), the commit that runs there (`null` when none was found), its newest run and how that went. `canPromote` is true when staging runs another commit than production, CI passed on it and no promotion is queued or running. `promoteBlocked` is `{ci: "running" \| "failed" \| "missing", reason}` when only CI stands in the way, else `null`. For a repository on the Releases page it may be a [saved answer](#saved-answers); `fresh=1` always reads GitHub. `progress`, which once asked for part of the view, is accepted and ignored. |
| `GET /api/release-repositories` | The repositories on the Releases page. An API token needs `release` and gets only those in its repositories. |
| `POST /api/release-repositories` | Add one. Body `{repository, patchAfterDays?}`: `repository` must be installed (and, for a token, one of its repositories); `patchAfterDays` sets its [automatic patch release](#automatic-patch-releases) as `PUT` does, and left out keeps the current setting. Adding one already there changes nothing else, so a retry is safe. `201` with the list as the caller sees it. An API token needs `release`. |
| `PUT /api/release-repositories?repository=` | Set its [automatic patch release](#automatic-patch-releases). Body `{patchAfterDays}`: whole days from 1 to 3650, or `null` for off. Returns `{repository, patchAfterDays}`; `404` when it is not on the list. Operator only. |
| `DELETE /api/release-repositories?repository=` | Take one off. Returns the list. Operator only. |
| `POST /api/releases` | Cut a release. Body `{repository, tag, sha}`: `sha` must be the current head, and `tag` a version after the latest. `201` with `{release: {repository, tag, sha, tagUrl}}`; a retry of a release that exists returns `200`. For a dispatch repository it starts the release workflow instead: `202` with the `release` and its `run` (`id`, `htmlUrl`, or `null` when GitHub did not say), or `200` with the run already going for that version. When it starts a workflow, as the four below do, it [waits its turn](#starting-a-workflow-once), and is a `503` after 30 seconds. |
| `POST /api/releases/rebuild` | Publish another TestFlight build using `{repository, tag, sha}` with release permission. Returns the release and run, or rejects an unsupported workflow or stale head. |
| `POST /api/releases/public` | [Make a shipped version public on TestFlight](#making-a-release-public-on-testflight). Body `{repository, tag}`: the repository must be on the Releases page and have the TestFlight Public workflow, and `tag` an existing `vX.Y.Z` release tag of it; otherwise `422` (`404` when it is not on the page). `202` with `{promotion: {repository, tag, run}}` (`run` is `{id, htmlUrl}`, or `null` when GitHub did not say), or `200` with the run already queued or running for that version. An API token needs `release`. |
| `POST /api/releases/staging` | [Deploy a commit to staging](#staging-and-production). Body `{repository, sha?}`: `sha` is a full commit SHA on the default branch, its head when left out. `202` with `{deployment: {repository, environment, sha, run}}` (`run` is `{id, htmlUrl}`, or `null` when GitHub did not say), or `200` with the run already queued or running for that commit; `422` without the workflow or for a commit that is not on the branch. An API token needs `release`. |
| `POST /api/releases/promote` | [Promote a commit from staging to production](#staging-and-production). Body `{repository, sha?}`: `sha` is a commit staging has deployed, the one it runs when left out. `202` as above; `409` when staging has not deployed it, when CI has not passed on it (the `error` says whether it is running, failed or never ran), or while a promotion is queued or running, with that `run`; `422` as above. An API token needs `release`. |
| `GET /api/tokens` | Unrevoked API tokens. Operator only, like every `/api/tokens` route. |
| `POST /api/tokens` | Issue a token. Returns `{token, secret}`. |
| `PUT /api/tokens/:id` | Replace `name`, `permissions`, `repositories` and `limits`. Leaving `limits` out keeps the current ones. |
| `POST /api/tokens/:id/regenerate` | Replace the secret. Returns `{token, secret}`. |
| `DELETE /api/tokens/:id` | Revoke. |
| `GET /api/webhook` | The [webhook](#webhook): `badge` (`Off`, `No delivery yet`, `Catching up`, `Catch-up failed`, `Events missing` or `Working`), whether it is `working`, the `events` to subscribe the App to, its `secret` (`null` while off), the last `delivery` (`at`, `event`, `repository`), and the last `catchUp` (`at`, and `found`, a sentence on what it found or why it failed). Operator only, like the next three. |
| `GET /api/webhook/events` | Asks GitHub (`GET /app`) which of those events the App is subscribed to: `events`, each with its `name`, `badge` (`On` or `Missing`) and, for a missing one, what is `late` without it; and `settingsUrl`, the page of the App's settings where they are turned on. `502` when GitHub can't be asked. |
| `POST /api/webhook` | Make a new secret, which turns the webhook on or replaces the old secret at once. `201` with the same shape. |
| `DELETE /api/webhook` | Turn the webhook off: its secret is deleted and GitHub is [checked every minute](#how-old-an-answer-can-be) again. `200` with the same shape. |
| `POST /webhooks/github` | Where the GitHub App delivers. No auth: a delivery must carry `X-Hub-Signature-256` made with the secret. `204` when accepted, `401` for a bad signature, `404` while the webhook is off, `400` for a body that isn't JSON, `413` over 1 MB. |
| `GET /api/github-usage?hours=` | How many requests Pipeline made to GitHub and what for, in the current hour and those before it (default 24, max 720). Returns `{usage, installations}`. Each `usage` row is `{hour, cause, answer, n}`: `cause` is `page` (a signed-in browser), `api` (a bearer token, MCP included), `webhook` (checking what a delivery is about, [looking for missed ones](#missed-deliveries), and reading [saved answers](#saved-answers) again), `scheduler` (dispatches and run checks) or `patch` (automatic patch checks), and `answer` is `ok`, `unchanged` (a `304`, which costs no rate limit), `limited` (refused by a rate limit) or `failed` (any other error, or no answer). A read several callers share counts for the one that started it. Counts are saved once per tick and kept for 30 days. `installations` is each installation's newest rate limit since startup: `{installation, remaining, resetAt}`. Operator only. |
| `GET /healthz` | Liveness, no auth. |
| `GET /readyz` | `200` when requests may be sent here: the database is reachable and this copy is not stopping. `503` otherwise, with `status` `not_ready` or `stopping`. Also the version, last completed dispatch pass time, and whether this copy does the [background work](#copies) (`backgroundWork`; `null` when the database does not answer); no auth. |

`/api/workflows`, `/api/refs`, `/api/runs`, `/api/jobs` and `/api/releases` return `404` when the App is not installed on the repository, which is also the answer when `repository` is missing or outside an API token's list. They return `503` when the installed repositories can't be loaded, and `502` when GitHub can't answer.

```sh
curl -H "Authorization: Bearer $OPERATOR_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"Nightly","repository":"example-org/api","workflow":"nightly.yml","ref":"main","cron":"0 3 * * *","timezone":"Europe/Berlin","inputs":{"suite":"full"}}' \
  http://localhost:8080/api/schedules
```

## API tokens

The operator can issue any number of API tokens, so an agent gets its own credential with only the access it needs. The Tokens page (**Settings → Tokens**, `/tokens`) creates, edits, regenerates and revokes them; the API below does the same. Use one as `Authorization: Bearer gsch_...`. A token works on `/api` and [`/mcp`](#mcp) only: it can't open a UI session or load a page, and it can't manage tokens. `/api/tokens` always returns `403` to an API token, since one that could manage tokens could grant itself anything.

```sh
curl -H "Authorization: Bearer $OPERATOR_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"release-agent","permissions":{"read":"own","create":true,"trigger":"own"},"repositories":["example-org/api"]}' \
  http://localhost:8080/api/tokens
```

The secret appears only in the response to `POST /api/tokens` and `POST /api/tokens/:id/regenerate`. Only its SHA-256 hash is stored, so a lost secret can't be recovered, only regenerated. Regenerating stops the old secret at once and keeps the token's ID, settings and schedules. Changes to a token apply from its next request, and end any event stream it has open. `lastUsedAt` is updated at most once a minute per token, and an open Tokens page shows it after the next scheduler tick.

**Permissions.** A permission left out means none, so a new token can do nothing until granted.

| Permission | Values | Grants |
|---|---|---|
| `read` | `none`, `own`, `all` | Schedules, occurrences, and the event stream. |
| `create` | `true`, `false` | Creating schedules. |
| `edit` | `none`, `own`, `all` | Changing a schedule's fields. |
| `pause` | `none`, `own`, `all` | Pause and resume. |
| `trigger` | `none`, `own`, `all` | Manual dispatch. |
| `delete` | `none`, `own`, `all` | Deleting a schedule and its history. |
| `attempts` | `none`, `own`, `all` | Reconciling and resolving attempts. |
| `runs` | `true`, `false` | Reading workflow runs, their jobs and logs, in its repositories. |
| `release` | `true`, `false` | Reading a repository's release state, including the latest tag's runs, cutting releases, making them public on TestFlight, and [deploying to staging and production](#staging-and-production), in its repositories; reading the [Releases page's list](#cutting-releases) and adding its repositories to it, with their automatic patch release. |

`own` means schedules this token created; `createdByToken` on a schedule names its creator and is `null` when the operator created it. The workflow and ref lists need `create` or `edit` to be granted. `GET /api/meta` and `GET /api/cron-preview` work for any token.

**Repositories.** `repositories` is required: `null` means every repository the GitHub App is installed on, and otherwise it is a non-empty list of installed repositories. The list bounds everything. A schedule in another repository is out of reach whatever the permissions say, and that repository can't be chosen for a new or edited schedule or listed in `GET /api/meta`, `/api/workflows` or `/api/refs`.

**Refusals.** A permission that isn't granted returns `403` naming it. A schedule the token can't read (outside its repositories, or not covered by `read`) returns the same `404` as a missing one, whatever the action. A schedule it can read but can't act on returns `403`. So `read` also limits every other permission: `edit: "all"` with `read: "own"` reaches only the token's own schedules.

**Limits.** `limits` is optional. Each field is a positive whole number, and one left out means no limit. The operator sets them per token; there are no defaults, and the operator's own requests are never limited.

| Limit | What it does | Refusal |
|---|---|---|
| `minIntervalMinutes` | The shortest gap allowed between a schedule's runs, checked against its next 200 runs when this token creates or edits it. | `400` with a `cron` field error |
| `maxSchedules` | How many undeleted schedules this token may have created. Paused schedules count. | `409` |
| `triggerCooldownMinutes` | The shortest time between manual dispatches of one schedule through this token, counted from that schedule's latest manual dispatch by anyone. | `429` with `Retry-After` in seconds |

Lowering a limit doesn't change existing schedules, which keep running. It applies to the token's next create, edit or trigger, so an edit that leaves a too-frequent cron in place is refused.

**Retrying a create.** A name is unique among the schedules one token created, so a token can safely repeat `POST /api/schedules`. If it already has a schedule with that name and all the other fields match after validation, the response is that schedule with `200`, and nothing is created or counted against `maxSchedules`. If any field differs, the response is `409` with `{"error", "scheduleId"}` and the schedule stays as it was. Renaming a schedule with `PUT` to a name its creating token already used returns `409` with a `name` field error, for the operator too. A deleted schedule frees its name. Other tokens and the operator can use the same name, and the operator can repeat a name. On upgrade, a token's repeated names get ` (<id>)` appended, until the name is free, on all but the oldest. Those schedules keep running.

**Revoking.** `DELETE /api/tokens/:id` stops the secret at once and frees the name. Schedules don't depend on any token, so narrowing or revoking one leaves its schedules running. They keep showing its name, with `revoked: true` in `createdByToken`, and the operator can still manage them.

## MCP

`POST /mcp` serves the API as typed tools to MCP clients, on protocol `2026-07-28` and on earlier revisions that use the `initialize` handshake. The endpoint keeps no sessions, so clients don't need to reconnect after a restart.

```json
{
  "mcpServers": {
    "pipeline": {
      "type": "http",
      "url": "https://scheduler.example.com/mcp",
      "headers": { "Authorization": "Bearer <your API token>" }
    }
  }
}
```

**Access.** Send an [API token](#api-tokens) or the operator token as a bearer token. No credential, a bad one, or only a session cookie gets `401`. Any request with an `Origin` header gets `403`, because browsers have no reason to reach this endpoint. `GET` and `DELETE` get `405`.

**Tools.** Each tool makes the API call shown with the caller's own token, so its [permissions, repositories and limits](#api-tokens) apply as they do on `/api`, and a change to the token applies from its next call. Every token sees all the tools. A refused call returns `isError: true` with the API's JSON body as text, so the agent sees field errors and the name of any missing permission.

| Tool | API call |
|---|---|
| `list_repositories` | `GET /api/meta`, returning `repositories` and `repositoriesError` only |
| `list_workflows(repository)` | `GET /api/workflows` |
| `list_refs(repository)` | `GET /api/refs` |
| `preview_cron(cron, timezone)` | `GET /api/cron-preview` |
| `list_schedules` | `GET /api/schedules` |
| `get_schedule(id)` | `GET /api/schedules/:id` |
| `create_schedule(name, repository, workflow, ref, cron, timezone, inputs?)` | `POST /api/schedules` |
| `update_schedule(id, name, repository, workflow, ref, cron, timezone, inputs?)` | `PUT /api/schedules/:id` |
| `pause_schedule(id)` | `POST /api/schedules/:id/pause` |
| `resume_schedule(id)` | `POST /api/schedules/:id/resume` |
| `trigger_schedule(id)` | `POST /api/schedules/:id/trigger` |
| `delete_schedule(id)` | `DELETE /api/schedules/:id` |
| `list_occurrences(scheduleId?, repository?, outcome?, limit?)` | `GET /api/occurrences` |
| `reconcile_attempt(id)` | `POST /api/attempts/:id/reconcile` |
| `resolve_attempt(id, outcome, runId?)` | `POST /api/attempts/:id/resolve` |
| `list_runs(repository?, workflow?, branch?, event?, limit?)` | `GET /api/runs` |
| `get_run(id, repository)` | `GET /api/runs/:id` |
| `get_job_log(id, repository)` | `GET /api/jobs/:id/log` |
| `get_release(repository)` | `GET /api/releases` |
| `cut_release(repository, tag, sha)` | `POST /api/releases` |
| `rebuild_release(repository, tag, sha)` | `POST /api/releases/rebuild` |
| `make_release_public(repository, tag)` | `POST /api/releases/public` |
| `deploy_staging(repository, sha?)` | `POST /api/releases/staging` |
| `promote_release(repository, sha?)` | `POST /api/releases/promote` |
| `list_release_repositories` | `GET /api/release-repositories` |
| `add_release_repository(repository, patchAfterDays?)` | `POST /api/release-repositories` |

`/api/events` and `/api/tokens` have no tools. There are no MCP resources, prompts or subscriptions, and no MCP OAuth.

## Finding things

Every list (Schedules, History, Runs, Releases) has a filter button beside its heading. It holds a repository picker wherever the rows belong to repositories, a picker for the states people look for (a schedule that is paused or whose last dispatch needs attention; a dispatch that needs attention, is in progress or went fine; a run that is running, failed or succeeded; a repository with unreleased commits or a failed release), and a search box. Active filters show as chips under the heading, each removing its filter, and they are part of the page's address, so a link or a reload keeps them. Repository names link to that repository's runs, and the History link in the navigation counts the dispatches waiting for review.

## Following runs

The Runs page (`/runs`) follows workflow runs without leaving Pipeline: every workflow and event in every repository the GitHub App is installed on, newest first, not only the runs Pipeline dispatched. Its filter button narrows the list to one repository, to a status, or by search. Choose a run to see its status, event, branch or tag, commit and duration, and each job of its latest attempt with its steps. "Show log" loads a finished job's log, scrolled to its end. While anything shown is queued or in progress, the page reads it again every 10 seconds. When work finishes it goes back to the [idle checks](#how-old-an-answer-can-be), which stop while the webhook is working. Hidden pages do not poll. Running times (a run's, each job's and step's, and a running run's in the list) count up every second between reads. With the [webhook](#webhook) set up, a run or job starting or finishing shows within moments instead of at the next read; GitHub sends no event per step, so steps still move on the 10-second read. Run links on History and the schedule detail open here; "Open on GitHub" is one click away. `?repository=&run=` keeps the choice in the URL.

If a refresh temporarily fails, the selected run keeps its last successful jobs and open logs with a warning and a retry action. Missing runs and denied access clear those details. In the demo, open the failed `retry-demo` run under `acme-labs/site`, then return to the page to see the retry state.

Concurrent requests for the same runs or jobs share a GitHub read while it is in progress. Logs are downloaded separately. These reads use Actions read access, so the App needs no extra permission. GitHub hands a log out as a redirect to short-lived storage; Pipeline fetches it without its token and streams it through a 512 KB tail buffer, so a long log costs no more memory than a short one. At most four logs download at once. GitHub's REST API has no log for a job still running.

### Saved answers

Pipeline saves its last answer from GitHub for each repository on the Releases page and for each repository's plain Runs list, in its database. `/releases` and `/runs` embed them, so a page opens on them at once, also after a restart or upgrade. The list across all repositories is put together from the lists of each.

- **Kept current.** A [webhook](#webhook) delivery marks what [it can have changed](#what-a-delivery-refreshes) of its repository's saved answers as out of date, and a tag or workflow started through Pipeline marks them all. They are read again one second after the last delivery about that repository, or five seconds after the first when deliveries keep coming, one repository at a time. Then open pages are told, once. This happens with no page open, so the next page to open is current. The mark is stored, so a change that arrives just before a restart is acted on after it. A read that fails keeps the saved answer and its mark and is made again at the next tick, then at most once a minute, and not before a rate limit ends.
- **When one answers a request.** `GET /api/releases` and `GET /api/runs` give the saved answer when nothing marked it and it is young enough. While something in it is queued or running, or was started through Pipeline in the last two minutes, that is under 10 seconds since its read started. Idle, it is under 10 minutes while the webhook is [working](#how-old-an-answer-can-be), and under 60 seconds otherwise. When none stands they read GitHub and save what it says; callers at the same moment share that read. Someone pulling to refresh, or pressing the retry button, sends `fresh=1`, which always reads GitHub.
- **When one never does.** Cutting, rebuilding, promoting, deploying and automatic patch releases read GitHub themselves. The release view of a repository that is not on the Releases page is not saved. Neither are filtered run lists, runs or logs.

Each answer carries `checkedAt`, when its read of GitHub started. The Releases and Runs pages show how long ago that was, or "Checking…" until this visit's first read answers; a repository on Releases whose last read failed keeps its version under a warning. An answer is saved only over one whose read started earlier, so a slow read never replaces a newer one. A browser also keeps its own last answers and paints whichever copy is newer. Removing a repository from Releases deletes its saved view.

Some answers cannot change. For a repository on the Releases page they are saved, and while one is kept GitHub is not asked for it again: not after a restart, nor by a `fresh=1` read or an automatic patch release.

- the commits between two commits, by both SHAs
- the commit a release tag is of and its date, by the SHA the tag points at, so a tag that was moved is read again
- whether a finished staging or production run deployed, by run and attempt, once all its jobs have finished, so a re-run is read again

The newest 20 of each are kept per repository. Removing the repository from Releases deletes them.

## Webhook

With the webhook, the GitHub App tells Pipeline the moment a workflow run or job is queued, starts, waits for approval or finishes, a commit is pushed to the default branch, or a version tag is made or deleted, and the Runs and Releases pages can refresh the affected repository without reloading unrelated pages. A delivery has the [saved answers](#saved-answers) it can have changed read again, and open pages are told when the new ones are there, so many tabs cost one read. That refreshes the affected release row even when it is unselected or the phone is showing only the list.

Set it up from **Settings → Webhook** (`/webhook`):

1. Press the **+** button (Make a secret). The page shows the payload URL (this site's address plus `/webhooks/github`) and the secret, each with a copy button.
2. In the GitHub App's settings, under **Webhook**: tick **Active**, paste the URL and the secret, and keep the content type `application/json`.
3. Under **Permissions & events → Subscribe to events**, tick the five events below. GitHub offers an event once the App has its permission. It also reports which repositories the App is installed on; that needs no subscription.

   | Event | Permission it needs | Without it |
   |---|---|---|
   | **Workflow runs** | Actions: read | New and finished runs show late |
   | **Workflow jobs** | Actions: read | A run's jobs show late |
   | **Pushes** | Contents: read | New commits and version tags can show late |
   | **Branch or tag creation** | Contents: read | New version tags can show late |
   | **Branch or tag deletion** | Contents: read | Deleted version tags can show late |

   Late means at the page's next check of GitHub, and GitHub is then checked [as often as without a webhook](#how-old-an-answer-can-be). An App without some of them works otherwise. The Webhook page asks GitHub which are on, each time it is opened or returned to, and marks the others **Missing** with a link to the App's settings.
4. Back on the Webhook page, the last delivery and its event show as soon as one arrives; GitHub's **Recent Deliveries** can send one again. The status turns to **Working** after the first [catch-up](#missed-deliveries), at most a tick later.

To stop using it, press **Turn off** on the Webhook page. That deletes the secret, refuses deliveries (`404`), and has GitHub checked every minute again from then on. Do that too when you untick **Active** in the App's settings: GitHub does not tell Pipeline of it, so the page would go on saying the webhook works.

GitHub must be able to reach `/webhooks/github` over the internet; the rest of the site can stay private. A new secret replaces the old one at once, so deliveries are refused (`401`) until the App has it. A delivery carries no instruction Pipeline acts on beyond reading GitHub again, so a forged one could only cost reads; the signature still keeps that from happening.

### Missed deliveries

GitHub sends a delivery once. One that finds Pipeline restarting or out of reach has failed, and GitHub does not send it again by itself. So when Pipeline starts, when another [copy](#copies) takes over the background work, and every 15 minutes while the webhook is on, it reads the App's list of deliveries (`GET /app/hook/deliveries`) back to the newest one it saw the last time, and marks the saved answers of each repository a failed one was about, to be read again as [any mark](#saved-answers) is. It does not ask GitHub to send anything again.

Every repository with a saved answer or on the Releases page is marked instead, once, when what was missed can't be known: at the first catch-up of a new webhook, when the list can't be read, when a failed delivery's repository isn't among the installed ones, and when the list does not reach back far enough. GitHub keeps three days of it, and Pipeline reads at most 1,000 deliveries at a time. Later catch-ups do not repeat that for the same gap. While a rate limit is on, the catch-up waits for it to end.

The Webhook page shows when the last catch-up ran and what it found. A catch-up costs about two requests, one for the list and one for the App's events, counted under `webhook` in `GET /api/github-usage`.

### How old an answer can be

The webhook is **working** when a signed delivery has arrived, GitHub reports all five events on, and the last catch-up, which must have run since Pipeline started or another [copy](#copies) took over, succeeded. Pipeline then waits to be told of changes. Otherwise it goes and looks.

| | Working | Not working, or no webhook |
|---|---|---|
| An idle saved answer stands for | 10 minutes | 60 seconds |
| An open, idle Runs or Releases page checks | when told of a change | after 1 minute, then 2, then every 4 |
| A change GitHub delivered shows | within seconds | within seconds, for the events that are on |
| A change GitHub failed to deliver shows | after the next catch-up, within 15 minutes; opening or returning to the page shows it once the answer is 10 minutes old | at the page's next check, within 5 minutes; opening or returning to the page shows it once the answer is 60 seconds old |

In both, a page with something queued or running checks every 10 seconds, and pulling to refresh or the retry button always reads GitHub. An open page that lost its event stream, or that holds something it could not read, checks as if the webhook were not working until that is over. Each interval starts after the previous read finishes. Returning to a page refreshes it at once. When the event stream drops or a live read fails, the page shows connection status and a retry icon. Retrying refreshes data without repeating an action or reloading an open editor.

### What a delivery refreshes

| Delivery | Run list | The run's detail, where it is open | Release view |
|---|---|---|---|
| `workflow_run` | yes | yes | when the run can change it (below) |
| `workflow_job` | no | yes | no |
| `push` | no | no | when it is to the default branch or of a version tag, deleting one included |
| `create`, `delete` | no | no | when it is of a version tag |
| Any other event | yes | yes | yes |

An `installation` or `installation_repositories` delivery is about no repository. It has the list of installed repositories read again. Open Runs pages are told, since the list across all repositories then covers others.

A run can change its repository's release view when:

- its workflow file is the release, TestFlight Public, staging or promotion workflow the saved view names;
- its workflow file is `ci.yml` and the saved view says CI keeps staging's commit from production;
- the repository releases by tag and a push of a tag starting with `v` started it, whatever its workflow;
- a push to the default branch started it, and its commit is not the head the saved view shows.

A version tag is a `vX.Y.Z` tag, with or without a prerelease. A delivery that lacks a field these need counts as one that can. While a repository on the Releases page has no saved view, any delivery about it has one read. So CI for pull requests costs no release reads.

## Cutting releases

A repository releases by tag or [tag last](#tag-last-releases). By tag, a release is a `vX.Y.Z` tag pushed on a default-branch commit, and a workflow triggered by `push: tags: v*` builds and publishes it; the Releases page (`/releases`) does that push. Tag last, the page starts the release workflow, which tags when it succeeds.

The page lists the repositories you add to it ("Add", which offers every repository the GitHub App is installed on; the bin icon on a repository takes it off again, and changes nothing on GitHub). Each row shows the latest release tag, how many commits are unreleased, and a dot for how its latest release run went. Choosing one shows the latest version and when it was released, how its release run went, the release controls, the unreleased commits themselves, and the runs the latest tag started. Pick Patch, Minor or Major, each showing the tag it would cut, or Custom for any `vX.Y.Z` with an optional prerelease such as `v1.5.0-rc.1`, then "Cut". The bump [the commits call for](#suggested-version) is already chosen. After a confirmation, Pipeline creates an annotated tag at the head (message `<repo> X.Y.Z`) and then its ref. GitHub treats that like a pushed tag, so the release workflow starts. The page then follows the runs the tag started, each opening in the [run view](#following-runs), and reads again every 10 seconds until they finish, or for up to two minutes while GitHub has started none yet.

The list is what the page shows, kept in the database. A release cut by anyone, an API token or an [automatic patch](#automatic-patch-releases) included, puts its repository on it, so what an agent releases shows on the page; a retry that writes nothing, and a refused cut, add nothing. An API token with `release` can also add one of its repositories and set its automatic patch release (`POST /api/release-repositories`, the `add_release_repository` tool); changing the days from the page and taking a repository off are the operator's. The list is not a limit: what an API token may release is its `release` permission and its repositories.

The rules, checked against GitHub at the moment of the cut:

- **The head that was shown is the head that is tagged.** The request carries the commit SHA; if the default branch has moved since, it is refused with `409` and the new head, so nothing is released unseen. A [tag-last](#tag-last-releases) repository is not held to the head: see there.
- **Versions only go up.** A release tag is `v` plus a [semantic version](https://semver.org) without build metadata. It must come after the highest such tag in the repository, by semantic-version precedence (`v1.2.0-rc.1` comes before `v1.2.0`). Other tags (`nightly`, `app-v1.0.0`) are ignored.
- **A retry is the same release.** If the tag already points at that commit, the answer is `200` with the release and nothing is written. The same tag at another commit is a `409`.
- GitHub refusing the tag (a ruleset, a missing permission) is a `409` with GitHub's message. A timeout or GitHub error is a `502`; retrying is safe.

Each cut is logged with the repository, tag, commit and who cut it. Tags are unsigned unless a signing key is set.

### Suggested version

The page chooses a bump from the commits since the latest release, read as [Conventional Commits](https://www.conventionalcommits.org): a breaking change (`type!:` or a `BREAKING CHANGE:` footer) suggests a major, a `feat:` a minor, and anything else a patch. Before `v1.0.0` a breaking change suggests a minor, since going to 1.0.0 is a decision. A repository with no release yet is offered `v0.1.0`, and a prerelease its final version. It is only the default: any version can be chosen, and an [automatic patch release](#automatic-patch-releases) is always a patch. Past the 250 commits GitHub lists in one comparison nothing is suggested (`bump` is `null`) and the page shows the exact count with a link to the full comparison on GitHub. Add `acme-labs/docs` to Releases in the demo to see this case. A version you chose yourself stays chosen when a refresh changes the suggestion.

### Tag-last releases

A repository can instead follow the tag-last contract (`RELEASES.md` in the public `MaudeCode/.github` repository): its release workflow is dispatched with the version and commit, and creates the tag itself as its last step, so a release that fails leaves no tag and the same version is released again. Pipeline tells the two kinds apart from the default branch's workflow files, with nothing to configure: a repository releases by dispatch when `.github/workflows/release.yml` has a `workflow_dispatch` trigger with inputs `tag` and `sha`, or, when there is no `release.yml`, when a workflow whose `name` is `Release` does. Any other repository releases by tag as above.

For such a repository the version checks apply (a version tag, after the latest), and the commit is the head or any commit since the latest release: on the page, each unreleased commit has a "Release" button beside it. The release stays on that commit whatever is merged afterwards, and the workflow's preflight is what refuses a commit that cannot be released. Pipeline then dispatches the release workflow on the default branch with inputs `{tag, sha}`, with the same `actions: write` token schedules use. It never creates the tag. A version's runs are the release workflow's runs titled exactly `Release <tag>`, which the contract's `run-name` gives them. While one of them is queued or running, cutting that version again returns it and starts nothing; after it failed, cutting it again starts a new run. The page shows a version in progress or failed with its run, and offers a failed version first ("Retry"), beside the usual next versions.

### Starting a workflow once

GitHub accepts a second dispatch of the same release without complaint, so Pipeline sees to it that a release, a rebuild, a public release, a staging deployment or a promotion is started once, however many requests ask for it and whichever [copy](#copies) they reach.

- **One start at a time per repository.** Another one waits up to 30 seconds, then gets a `503`; retrying is safe. Repositories do not wait for each other.
- **A start is saved before GitHub is asked,** with its commit and the runs GitHub already lists, and GitHub's answer after. For 30 seconds from then it stands, even when the answer was lost and its run is not listed yet: asking again starts nothing. Once its run is listed, that run is the answer. A start GitHub refused or never received is forgotten at once.
- **After a restart or a crash** all of this still holds. When a copy dies in the middle of a start, another ends its turn within 60 seconds, and the 30 seconds count from there. So a start GitHub never got can be made again within 90 seconds, or within 30 of a restart on SQLite.

Starts are kept for 90 days, to tell which commit a run is for: GitHub shows a run on the head of the branch, whatever commit it releases.

### Publish new build

A dispatch release workflow opts in with a boolean `rebuild` input defaulting to false. The Releases page offers **Publish new build** for the latest stable release with a newer default branch head. Confirm the version and commit before upload. The workflow receives the existing tag, the full head SHA and `rebuild=true`. It checks Apple still accepts builds and records the processed build without moving the tag. Public testing is separate.

`get_release` reports `rebuild.tag`, `rebuild.available` and the latest `rebuild.run` for supported stable releases. Runs titled `Rebuild <tag>` appear alongside ordinary release runs. An active run or a successful rebuild of the same commit is reused. Once a replacement succeeds, the previous build's promotion no longer counts. `rebuild.publicTag` identifies the version offered for public testing, including when a newer prerelease exists.

### Making a release public on TestFlight

A repository whose release ships a TestFlight build can send that build to public testers from the page. It needs the TestFlight Public workflow of the same contract (`RELEASES.md` in `MaudeCode/.github`): `.github/workflows/testflight-public.yml` on the default branch, with a `workflow_dispatch` trigger taking input `tag` and `run-name: TestFlight Public ${{ inputs.tag }}`. On the Releases page, choose **Submit <tag> for review** under **Public testing**. Confirm the repository and version to start the workflow with `{tag}` on the default branch. It adds the existing build to the external group and requests Beta App Review. **Submission run** links to the GitHub run and follows it until it finishes. You can run the workflow again after it finishes. The API (`POST /api/releases/public`) and the `make_release_public` tool take any shipped `vX.Y.Z` tag.

A version's promotion runs are the workflow's runs titled exactly `TestFlight Public <tag>`; a `Release <tag>` run is never one, and a promotion never counts as a release run. While one is queued or running, asking again returns it and starts nothing; once it finished, asking again starts a new run. What Pipeline shows is the workflow run's result, not Apple's Beta App Review verdict: it holds no App Store Connect key, and the verdict is in App Store Connect.

### Staging and production

A repository that hosts a web app or a backend can deploy commits to staging and promote them to production from the page. It needs the hosted deployment workflows of the same contract (`RELEASES.md` in `MaudeCode/.github`) on the default branch, each with a `workflow_dispatch` trigger taking input `sha`: `.github/workflows/deploy-staging.yml`, whose runs are titled `Deploy Staging <sha>`, and `.github/workflows/promote-production.yml`, whose runs are titled `Promote Production <sha>`, with the full 40-character SHA. There is nothing to configure, and deployments are apart from releases: neither needs or makes a tag, and a repository can have either alone.

The **Deployment** section shows the commit each environment runs and how its newest run went, naming that run's commit when it is another one, with the two runs under them. An environment runs the commit of the successful run that finished last, and a run counts only when its job named `Deploy Staging` or `Promote Production` succeeded: without credentials that job is skipped and the run still ends in success, which shows as "Nothing deployed". Only runs on the default branch started by CI's success (`workflow_run`), by dispatch or, for staging, by Vercel (`repository_dispatch`) are read, so a pull request cannot pose as a deployment. Staging mostly deploys by itself, after CI passes or, where Vercel deploys from Git, at each merge; the rocket deploys the head of the default branch. While staging runs another commit than production, **Promote &lt;short sha&gt;** sends it there, or the section says what CI keeps it from. Both ask first, naming the repository and the commit.

- **Staging** takes any commit of the default branch. While that commit's run is queued or running, asking again returns it and starts nothing.
- **Vercel** announces every deployment of every project connected to the repository, and the staging workflow skips those that are not staging's. A run it started therefore counts only once it has finished without skipping its `Deploy Staging` job.
- **Production** takes only a commit that staging has deployed, among its newest 100 runs, and that has a successful run of `ci.yml` on the default branch, a pull request's not counted; anything else is refused with `409`. One promotion goes at a time: while any is queued or running (waiting for an approval included), another is refused with `409`, which names that run. An earlier commit that staging deployed can be promoted through the API, to go back to it.

A run Pipeline started is followed for 48 hours, longer where a webhook delivery reports it, and its failure is sent to [Cowtail](#notifications). When GitHub's answer to the start is lost or names no run, Pipeline looks for it by its title, up to ten times. Runs that started otherwise are shown and post nothing. An API token needs `release` for both, and starting either puts the repository on the page.

### Automatic patch releases

A repository on the page can be given a number of days it may go without a release: the calendar icon in its header, "Days without a release", empty for off, or an API token's `add_release_repository` with `patchAfterDays`. Once its latest release is that old, Pipeline cuts the next patch (`v1.4.0` → `v1.4.1`) from the head of the default branch, even when nothing has changed since. It is for builds that expire, such as TestFlight's, which last 90 days: set it below that, say 80. The page shows when the next one is due.

A release's age is its annotated tag's date, which both Pipeline's tags and the tag-last `release-tag` action carry; a lightweight tag counts from its commit's date, so its patch only comes sooner. A patch Pipeline cut itself counts from the cut once its tag is the latest release, so a release workflow that makes lightweight tags is not patched again the next day. Each repository is checked once a day, which is also how soon a failed attempt is tried again. The cut follows the same rules and log line as one from the page, with `by: "automatic patch"`. A repository with no release yet is left alone: its first release is cut by hand. Taking a repository off the page ends its automatic patches.

### Signed release tags

Some release workflows accept only a tag GitHub marks verified. GitHub signs nothing for a GitHub App's tags, and an App can't register a key, so the signature is checked against a signing key on a user account, and the tag shows as signed by that account:

1. Create a GitHub user account for the purpose. It needs no organization membership, repository access or token; it only owns the key.
2. Generate a key with `ssh-keygen -t ed25519 -N '' -C release-tags -f tag-signing-key`, and add `tag-signing-key.pub` to that account under **Settings → SSH and GPG keys** as a **Signing key**.
3. Set `TAG_SIGNING_KEY_FILE` to the private key, `TAG_SIGNER_NAME` to the account's name, and `TAG_SIGNER_EMAIL` to a verified email address of the account (its `ID+login@users.noreply.github.com` address works).

The App still creates the tag, so tag rulesets still name the App. A setup with only some of the three settings does not start.

## Persistence and backup

### Change log

Whatever open pages show enters the database's `changes` table in the transaction that writes it, so a change that is undone is never told of and one that is kept is told of once, after it is committed. What pages are told of without such a write, such as a webhook delivery or a run's progress, is logged too. The newest 10,000 entries are kept. A page that comes back after more than that reads everything.

On Postgres the log also carries news from one [copy](#copies) of Pipeline to another: each reads what the others logged, tells its own open pages, and drops what it was reading from GitHub about a repository that changed. A page can therefore reconnect to any copy and hears of each change once. `NOTIFY` tells the copies at once that there is something to read. The log is what they read, so nothing is lost when a notification is: a copy also looks when its listening connection comes back, at every tick, and before it answers a `GET` under `/api`.

### Postgres

`DATABASE_URL` keeps everything in a Postgres database instead of `DATA_DIR`, which then needs no volume. Postgres 16 and later are supported, built with ICU as the official images are. Give Pipeline a database of its own and a user who owns it; the tables are made at the first start:

```sql
CREATE USER pipeline PASSWORD '…';
CREATE DATABASE pipeline OWNER pipeline;
```

```sh
-e DATABASE_URL_FILE=/run/secrets/database-url   # postgres://pipeline:…@db.example.com:5432/pipeline?sslmode=require
```

- **What is in SQLite is not copied over by itself.** Pipeline starts empty on a new Postgres database, and says at start that it is not using `DATA_DIR`. To bring everything along, [move the SQLite database](#moving-from-sqlite-to-postgres) before the first start.
- **Connections:** each running [copy](#two-copies) opens at most 4, one of which only listens, and so does a new one while an update rolls out.
- **Poolers:** connect to Postgres directly or through a pooler in session mode (PgBouncer's `pool_mode = session`). Pipeline uses `LISTEN`, and a pooler in transaction or statement mode accepts it and then delivers nothing. Pipeline tries it at start, and exits with `LISTEN gets no notifications over this connection` when none arrives within 5 seconds.
- **When Postgres can't be reached at start,** the process says why and exits. When it goes away later, `/readyz` and every request that needs it answer `503`, and Pipeline carries on by itself once it is back. A request waits at most 5 seconds for a connection and 15 for an answer. The outcome of a dispatch made meanwhile is recorded then.
- **Updates and going back:** a release may be started while the one before it still runs, and the one before may be started again on a database a newer one has updated.

### Copies

Several copies of Pipeline can use one Postgres database together: [two that share the work](#two-copies), or the new one and the old one while an update rolls out. Each has a random ID and a row in the `copies` table, which it renews at every tick. One that has not for 45 seconds (three ticks, when `TICK_SECONDS` is above 15) is taken to be dead. The database's clock decides, not a copy's own.

- **Every copy** serves requests, takes webhook deliveries and dispatches what is due. Claiming an occurrence is one transaction, so it is dispatched once, and on time when another copy has died.
- **One copy does the background work:** checking the runs it follows and the attempts without a run, reading saved answers again, catching up on missed deliveries, and automatic patch releases. It keeps that work for as long as it renews, and asks the database before each piece, so one that was paused or cut off starts nothing more. When it stops, another takes over at that one's next tick, and when it dies, within 60 seconds. The log says `This copy does the background work` or `Another copy does the background work` whenever that changes, and `/readyz` has it as `backgroundWork`.
- **A delivery that reaches another copy** has its run checked and open pages told by that copy. The saved answers it makes out of date are read again when a page asks, or at the next tick of the copy with the background work.
- **A dead copy's dispatches:** an attempt names the copy that made it. Once that copy is dead, what it left `pending` becomes `unknown` and [waits for review](#resolving-unknown-attempts). Should the copy turn out to be alive and finish the dispatch after all, the result is logged and the attempt stays as it is.
- **Releases, promotions and deployments** are [started once](#starting-a-workflow-once), whichever copies are asked.

On SQLite there is one copy. It has the background work from the start, and takes any copy before it to be dead.

### Two copies

Run two copies on one Postgres database, behind one address, and Pipeline stays up while it is updated and when either copy is lost.

**What is needed**

- One [Postgres](#postgres) database. Coming from SQLite, [move the database](#moving-from-sqlite-to-postgres) first, with one copy or none running, and start the second copy after it.
- The same settings and secrets for both copies: the operator token, the GitHub App, OIDC, Cowtail and tag signing. Neither needs a volume.
- A load balancer that sends requests only to copies whose `/readyz` answers `200`. Requests can go to either in turn, without sticky sessions: sessions, sign-ins under way and what open pages have been told are in the database. It must pass `/api/events` through as it comes, without buffering; the stream sends something every 5 seconds.
- Room for 4 connections per copy. That is 8 for two, and 12 while an update that starts the new copy first has a third running.

**Probes and stopping** (the names are Kubernetes')

| Setting | Value | Why |
|---|---|---|
| Readiness probe | `/readyz`, at most every 2 seconds, out after 1 failure | A copy that is stopping or has lost the database gets no more requests. With `STOP_DELAY_SECONDS` at 5, slower probes notice too late. |
| Liveness probe | `/healthz` | It does not ask the database. With `/readyz` here, a database outage would restart every copy. |
| `STOP_DELAY_SECONDS` | `5` | Longer than the load balancer takes to leave a copy out: its probe interval times the failures it waits for, and its timeout. |
| `terminationGracePeriodSeconds`, or `docker stop --time` | `60` | The wait, then requests and dispatches to GitHub under way. Docker's own 10 seconds can cut a dispatch off, which then [waits for review](#resolving-unknown-attempts). |

#### Updating without downtime

Replace the copies one at a time, each once the one before it is ready. With Kubernetes that is a `RollingUpdate` with `maxUnavailable: 1`, or `0` to start the new copy first.

1. The copy gets `SIGTERM`. `/readyz` answers `503` with `"status":"stopping"`, and everything else is answered as before for `STOP_DELAY_SECONDS`. `SIGINT` (Ctrl-C) or a second signal skips the wait.
2. It ends its event streams. Open pages reconnect after 3 seconds, to the other copy, and are told what they missed.
3. It finishes the requests and dispatches under way, gives up the background work and stops. The other copy has that work at its next tick.

While two versions run, a page from one copy may get a script from the other. A copy asked for another version's file answers with its own and `Cache-Control: no-store`, so the browser keeps nothing under the wrong version. A page opened in that time can mix scripts of both versions; if it misbehaves, reload it once the update is done. A page opened before the update goes on with the version it has until it is next loaded. Nothing reloads by itself.

A release can take the place of the one before it this way, and go back to it. Both copies must be from a release after 2.1.0, the last one that needs SQLite.

#### When something is lost

- **A copy dies without warning.** Requests sent to it fail until the load balancer's next probe, and the other copy answers from then on. It dispatches what is due on time, and has the background work within 60 seconds. A dispatch that was under way becomes `unknown` and is [never repeated](#dispatch-outcomes): when GitHub did create the run, it is found and linked, and otherwise it waits for review. A release that was under way is [not started twice](#starting-a-workflow-once).
- **Postgres is out of reach.** Both copies answer `503` on `/readyz` and to every request that needs the database, and stay up. The load balancer then has nowhere to send requests. Both recover by themselves once Postgres is back. Occurrences missed meanwhile follow the [scheduling rules](#scheduling-rules). Two copies do not make the database itself redundant.

### Moving from SQLite to Postgres

One command in the image copies schedules, history, API tokens, sessions, the webhook and the Releases page's repositories into an empty Postgres database, with their IDs. API tokens keep working and browsers stay signed in.

1. Update to the release you will import with and let it start once on the SQLite file. The import accepts only a file its own release has opened.
2. Stop the service, and leave it stopped until step 4. What it writes after the copy is not in Postgres, and two running copies on two databases would each dispatch every schedule.
3. Import, with the data directory mounted writable, as the service has it:

   ```sh
   docker run --rm -v /srv/pipeline:/data -v /srv/pipeline-secrets:/run/secrets:ro \
     -e DATABASE_URL_FILE=/run/secrets/database-url \
     ghcr.io/maudecode/pipeline:X.Y.Z bun src/import-sqlite.ts /data/scheduler.sqlite
   ```

   It prints how many rows of each table it copied, and no values. It opens the file read-only, checks that it is undamaged, and refuses a Postgres database that holds any data. Everything is copied in one transaction, so when it fails, it says why and Postgres is as it was. Fix the cause and run it again.
4. Start the service with `DATABASE_URL` set. It logs `"database":"Postgres"`. Keep `scheduler.sqlite` until you are sure you will not go back.

The [change log](#change-log) starts anew, so pages left open read everything once. A sign-in that was under way has to be started again.

**To go back to the SQLite file,** stop the service, remove `DATABASE_URL`, mount the data directory again and start it. Pipeline continues from the moment of the import, without anything that happened on Postgres since:

- An API token revoked or a browser signed out since then has access again, and a schedule deleted or paused since then runs again. Repeat those changes at once.
- Postgres may have dispatched an occurrence the file does not know of, and the [missed-occurrence rule](#scheduling-rules) runs a schedule's latest one again if it is at most 30 minutes old. To avoid that, leave the service stopped for 30 minutes before you start it on the file.

To move to Postgres again later, import into a new, empty database.

### Backup

Back up Postgres as any other database, for example `pg_dump --format=custom "$DATABASE_URL" > pipeline.dump` while the service runs. To restore, stop the service, load the dump into an empty database with `pg_restore --no-owner --dbname "$DATABASE_URL" pipeline.dump`, and start it.

SQLite runs in WAL mode in `DATA_DIR`. Back up with SQLite's online backup while the service runs:

```sh
sqlite3 /srv/pipeline/scheduler.sqlite ".backup '/backups/scheduler-$(date +%F).sqlite'"
```

Copying the files directly is only safe while the service is stopped, and must include any `-wal` and `-shm` files. To restore, stop the service, replace `scheduler.sqlite` (removing stale `-wal`/`-shm`), and start it. On start, attempts left `pending` become `unknown`, and the missed-occurrence rules above apply.

## Live provisioning (not done by this repository)

1. Create a GitHub App with repository permission **Actions: Read and write** (Metadata read is implied). Optionally add **Contents**: with **Read-only**, the schedule form lists only workflows with a `workflow_dispatch` trigger and offers branches and tags for the ref; without it, the form lists every active workflow and the ref is typed. **Read and write** also lets Pipeline [cut releases](#cutting-releases) by tag; only that uses write, with a token limited to the one repository. A [tag-last](#tag-last-releases) repository needs only Read-only, to find its release workflow; it is started like any dispatch. Dispatch never uses Contents. Webhooks are optional; to have pages update the moment a run, a job or what can be released changes, set up the [webhook](#webhook) once the App exists.
   If a repository restricts who may create `v*` tags with a ruleset, add the App as a bypass actor on that ruleset, or cutting a release there is refused.
2. Install it with **Only select repositories** and pick the repositories you want to schedule, then download a private key.
3. Ensure each target workflow has an `on: workflow_dispatch` trigger with the inputs your schedules send.
4. Store the operator token and App private key as secrets mounted as files. Behind TLS, deploy one replica with a persistent volume at `/data`, or [two on Postgres](#two-copies).
5. Create schedules, confirm a manual "Run now" reaches the workflow, and only then remove or disable the workflow's native `schedule:` trigger.

## iPhone Duo

The UIKit client in `ios/Scheduler.xcodeproj` hosts one web view. Tabs stay mounted across signed-in pages. Each committed page supplies its own actions, and the client ignores messages from older documents. Its system tabs open Schedules, History, Runs, Releases and Settings. Filter opens a native sheet with the current page’s pickers and search field. Edits immediately update the page, its filter chips and its URL. Earlier clients use the web filter panel. Pull down from the top of a list or detail to refresh the current view in place. A native spinner follows the read. Sheets and scrolled panes keep their ordinary gestures. Creation tools open the site’s existing dialogs. On run and repository details, Open on GitHub opens the current record. Settings keeps token and webhook management and sign-out. Retry on the connection screen opens a page with a GET. After a WebKit process loss the client reopens the signed-in page with its selection and filters, then restores the two pane offsets as content arrives. Positions stay in memory and are discarded on sign-out. Actions and sign-in callbacks are never replayed.

Pocket ID sign-in opens the system authentication sheet. `GET /auth/oidc/login?native_challenge=...` binds the validated provider result to the phone's S256 challenge. The fixed app callback carries a single-use code, which the database keeps only as a hash. `POST /auth/native/exchange` accepts JSON with the code and verifier for one minute and sets the normal operator session cookie in WebKit. The operator-token form also works in the app.

For a simulator run, start `bun ios/simulator-site.ts` and build with `SCHEDULER_HOST=localhost:<printed port>`. The loopback site uses sample repositories and a test identity provider. Run the native test with `SCHEDULER_TEST_DEVICE=<Duo UDID> bun ios/simulator-site.ts --test`. Each UI test starts with a fresh sample database. The suite exercises cold-start recovery, system sign-in, filters, native Back, pull-to-refresh and returning to a changed schedule after the app was backgrounded.

Native PR testing is scoped to the iOS project, icon, rail bridge and iOS workflow. A release compares packaged app, project and icon inputs with the preceding release. When they change, the protected `testflight` job archives the release commit with the site's hostname from `SCHEDULER_IOS_HOST` and publishes through the shared Apple signing actions before tagging. Web-only releases ship to installed clients through the site.
