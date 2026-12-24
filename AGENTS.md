# Working in this repository

Pipeline is one Bun process: API, web UI and scheduler loop over SQLite, or Postgres when `DATABASE_URL` is set. No framework and no build step; the browser runs the files in `public/` as ES modules under a `default-src 'self'` CSP.

## Validate every change

Run all four before calling anything done. CI runs the same and blocks merge.

```sh
bun run typecheck
bun test
scripts/with-postgres.sh bun test   # the same tests on a disposable Postgres 17 (Docker)
bun run check:web          # every page, six viewports, Chromium and WebKit, against a slow fake GitHub
```

To look at the app, use the fake GitHub engine. It needs no credentials and reaches nothing real:

```sh
bun run dev                # http://localhost:8080, token demo-operator-token, restarts on edits
```

`bun run dev` serves the **demo world** (`FakeGitHub.demo()` in `src/fake-github.ts`): seven repositories that between them hold every state the UI draws, with each GitHub answer delayed 250 ms so loading shows as it does in production. Set `FAKE_GITHUB_LATENCY_MS` to change the delay. Tests reach the same engine through `harness()` in `test/harness.ts` (`harness({ demo: true })` for the demo world). When a change needs GitHub to behave a new way, teach `FakeGitHub` that behaviour and its `seedDemo()` that state; a fixture built inside one test or script is a state the next change will not see.

**Slow is the default.** A page that looks right against an instant GitHub has not been looked at. Judge loading, empty and error states at the 250 ms delay.

## Web UI: compose, then build

`DESIGN.md` is the specification. Its **Component map** names the module and function for every piece of UI. Before writing markup, find the piece there and call it.

- **Shared UI comes from `public/ui/`**, data and lifecycle from `public/lib/`. A page file (`public/<page>.js`) holds what only that page knows. When two pages need the same thing, it moves to `ui/` or `lib/` in that change, and `DESIGN.md` gains its line.
- **A list-and-detail page is a `splitPage`** (`ui/split.js`): it owns the choice, the URL, history, the phone's back button, the wide-screen default and the edge that resizes the list. Rows are `pickItem`, two lines whatever they hold. A detail pane starts with `detailHead`, whose bar keeps the actions on screen, and leads with what the pane is opened for.
- **The window is a frame**: `body` never scrolls, a pane does. Put nothing fixed inside a scrolling pane, and check a new page by scrolling it to its end at 382 px and 951 px: the navigation has not moved and the last line is clear of the tab bar.
- **Every list has filters**, made by `listFilters` (`ui/filters.js`): a repository field wherever rows belong to a repository, a facet for the states people ask about, and search. The page's markup holds only a mount point for the button.
- **Things link to each other**: a repository name is a `repositoryLink`, a run is its `runItem` or the badge of how it went, a schedule's name links to the schedule, and a link opens the very thing, not the page it is on. Someone looking at one thing reaches the related ones in one click.
- **Every state is drawn**: loading is a skeleton in the shape of the content (`skeletonItems`, `skeletonList`, `bone`), empty is one line and the action, an error names the cause. "Empty" is shown only after a load says so.
- **Paint what is known first**: the server embeds what it has in the page (`data` in `PAGES`, `src/app.ts`), the browser keeps its last answer (`recall`/`keep`), and fresh data replaces it through `show()`, which leaves the DOM alone when nothing changed.
- **Messages go through `notify()`**; it floats, so nothing below it moves.
- **Questions go through `confirmAction()` and `askFor()`** (`ui/confirm.js`), the site's own dialog. The browser's `confirm()`, `prompt()` and `alert()` are not used.
- **Icons are sprite symbols** (`public/icons.svg`, used with `svgIcon(name)` or `<use href="/icons.svg#name">` in a page fragment). The server inlines the sprite.
- **Status colours and labels come from the server** (`src/projection.ts`); the browser renders the `{ label, tone }` it is given.

### Adding a page

1. `public/pages/<name>.html`: the `<main>` and any `<dialog>`s, content only. The server supplies the document, sidebar, sprite and first-view data.
2. `public/<name>.js`: imports from `lib/` and `ui/`, calls `start(load)` once.
3. One entry in `PAGES` in `src/app.ts` (`name`, `label`, `icon`, `data`). The sidebar, title, script tag and the browser check pick it up from there.
4. A section in `DESIGN.md`, and the page's states in the demo world.

Done when `bun run check:web` passes with the new page in its output and you have looked at its screenshots at 382 px, 951 px (a foldable's inner display, where the sidebar is a rail) and 1440 px, one at a time and at full size, for every state the page draws.

## Server

- Routes live in `api()` in `src/app.ts`. A route an API token may call is listed in `TOKEN_ROUTES`; a route for the operator alone calls `operatorOnly()`. A route about one repository starts with `repositoryFor(principal, permission, url)`.
- GitHub is reached only through `GitHubClient` (`src/github.ts`), and its failures become responses through `fromGitHub()`.
- **More than one copy may run on a Postgres database.** What one keeps in memory and another must know of goes in the change log as an entry with `by`, which `hear()` in `src/app.ts` acts on and pages never see.
- What a webhook delivery makes out of date is decided by `madeStale` in `src/webhook.ts`, and nowhere else.
- Validation of request bodies lives in `src/validation.ts`; presentation state in `src/projection.ts`; SQL in `src/store.ts`, with schema changes appended to `MIGRATIONS`.
- **SQL is written once, for SQLite and Postgres.** Quote an alias with a capital in it (`AS "createdAt"`), name the table of a column read in `ON CONFLICT DO UPDATE`, and declare numbers `BIGINT`. What the two can't share goes in the `Database` object of `src/database.ts`, never in a branch in a query.
- **A migration only adds.** The release before it goes on using the database while an update rolls out, so a migration does not remove, rename or retype what that release reads or writes, and a column it adds is nullable or has a default. What nothing uses any more is dropped a release later. A table it adds is named in `COPIED` or `LEFT_OUT` in `src/import-sqlite.ts`.
- An MCP tool is a row in `TOOLS` (`src/mcp.ts`) naming its API route; it holds no logic.
- A behaviour change comes with a test in `test/` that fails without it. `README.md` documents every route, permission, tool and setting, and changes in the same commit.
