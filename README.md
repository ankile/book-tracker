# The Stupid-Simple Book Tracker

[Book Tracker](https://book.ankile.com) is a responsive web app for tracking
books, reading progress, reading sessions, and reading statistics. It supports
offline work and optional public profiles.

New to the codebase? Start with the [architecture and site map](docs/architecture/README.md).

Any change to the architecture, routes, access model, data flows, or external
integrations must update the relevant map source and regenerate its image
artifacts in the same change. Keep every public map sanitized according to the
[architecture guide](docs/architecture/README.md#public-sanitization-rules).

## Architecture maps

These are the sanitized public views. The architecture guide contains the
editable Mermaid and JavaScript sources, PNG copies, and rendering commands.

### System context

![Book Tracker system context](docs/architecture/system-context.svg)

### Application architecture

![Book Tracker application architecture](docs/architecture/app-architecture.svg)

### Backend responsibilities and data flows

![Book Tracker backend responsibilities and data flows](docs/architecture/backend-runtime.svg)

### Pages and navigation

![Book Tracker pages and navigation](docs/architecture/site-functionality.svg)

### Route access and writes

![Book Tracker route access and write matrix](docs/architecture/site-access.svg)

## Screenshots

### Currently reading

![Currently Reading page](docs/screenshots/currently_reading.png)

### Profile and reading activity

![Profile page with statistics and reading heatmap](docs/screenshots/my_page.png)

## What the app does

- Adds, edits, and removes books from a personal library.
- Tracks page progress, finished books, and reading sessions.
- Starts and stops reading timers with one persistent choice: local-only,
  Toggl Track, or Threeggle. The new integration follows a reader-first rollout.
- Shows yearly statistics, reading streaks, a daily activity heatmap, and
  per-book reading speed.
- Resolves authors through one shared catalog and lets authorized operators
  curate author identities, aliases, classifications, and merges.
- Suggests existing shared works and editions while keeping each reader's
  own title, page count, progress, and reading history independent.
- Shows opted-in reading summaries for a shared work without exposing raw
  session records.
- Finds books whose ISBN data needs repair.
- Publishes an optional reading profile with a separate search-discovery
  setting.
- Provides a restricted, read-only operational overview.

The route catalog and access matrix live in the
[architecture guide](docs/architecture/README.md#route-catalog).

## Book metadata

The add and edit dialog can look up an ISBN through three catalog sources. The
requests are independent, so one unavailable source does not discard useful
responses from the others.

Metadata precedence is field-specific:

| Field | Preferred source | Fallbacks |
|---|---|---|
| Cover | Metered catalog | Open catalog, then national catalog |
| Fiction classification | Metered catalog | National catalog, then open catalog |
| Publisher and publication date | Open catalog | Metered catalog, then national catalog |
| Subjects | Open catalog | Metered catalog, then national catalog |

The lookup also fills empty title, author, and page-count inputs. It does not
silently replace values the user already entered.

Stored metadata is advisory display data. Firestore Rules allowlist the book
fields, validate their types and sizes, and restrict writes to the owner.
Application authorization must never depend on catalog metadata being correct.

Historical enrichment scripts are gap-fill migrations. They use a deliberate
source order and must follow the review, snapshot, rehearsal, and audit process
in [MIGRATIONS.md](MIGRATIONS.md). The Goodreads script is a manual historical
fallback only. It is not part of the live app or a scheduled workflow.

Books without a valid ISBN appear on `/isbns` and can be repaired through the
normal edit dialog.

## Shared catalog

The shared catalog connects personal books without replacing them. A Work is
the common intellectual work and references shared author entities. An Edition
is a publication of that Work and can carry its own identifier, title, cover,
page-count hint, publisher, date, language, format, and translators. Work-level
title, authors, cover, subjects, and fiction classification provide
fallback metadata.

Selecting a suggestion fills only empty personal fields. The personal book
remains authoritative for tracking and may use a different page count or title,
or remain unlinked. Verified accounts create what the catalog is missing: when
a search finds nothing, the app creates the Work and Edition, and resolves or
creates the shared authors it needs. Bibliographic records are public whoever
added them; operators curate them afterwards through the restricted catalog
page. Reader comparisons on `/books/[workId]` include only records whose owners
enabled book sharing through a public profile.

The collections, statuses, consent boundary, and admin operations are
documented in [docs/catalog.md](docs/catalog.md). The migration and rollout
boundary is in [MIGRATIONS.md](MIGRATIONS.md#shared-catalog-rollout).

## Requirements

- Node.js 22.18 or newer on the 22 line, or 24.2 or newer. `.nvmrc` pins the
  repository version.
- npm.
- Firebase CLI only for emulator and deployment work. Commands in this
  repository pin the CLI version.

## Set up the repository

```bash
git clone <repository-url>
cd book-tracker
npm ci
npm --prefix functions ci
```

The repository already contains its Firebase configuration. Do not run
`firebase init` in this checkout. It can replace tracked rules, indexes, and
deployment settings.

## Local development

Use the emulators for application development. This exercises Authentication,
Firestore, and Functions without sending application data or metered requests
to deployed services.

Start the emulators:

```bash
npm --prefix functions run serve
```

In another terminal, route the browser client to them:

```bash
VITE_EMULATOR=1 npm run dev
```

Open `http://localhost:5173`.

Plain `npm run dev` does not enable the emulators. It uses the Firebase
configuration bundled with the application and should be used only by someone
who understands and is authorized to access that environment. App Check is
enforced there, so the dev client must present a registered debug token: put
it in a gitignored `.env.local` as `VITE_APPCHECK_DEBUG_TOKEN` (register the
value under App Check → Apps → Manage debug tokens, or via the
`firebaseappcheck` REST API). Without it the SDK prints a fresh token to the
browser console and every request is refused until that token is registered.
Never commit a debug token — it bypasses attestation for whoever holds it.

### Build and preview

```bash
npm run build
npm run preview
```

The static build goes to `public/`. The build also creates the matching HTML
shell used for public profile rendering. Treat both outputs as one release
artifact.

## Testing

Run the default test suite:

```bash
npm test
```

Run the release validation suite before a deployment:

```bash
npm run validate
```

`validate` runs type and framework checks, unit tests, rules and emulator
tests, PWA tests, Functions tests, a production build, artifact checks, bundle
budgets, and dependency audits. The root audit excludes development-only
packages; the Functions audit checks its complete package tree.

Maintained source, tests, configuration, and repository tooling are
TypeScript-only. `public/service-worker.js` is the sole JavaScript exception:
it is generated from `src/service-worker.ts` during the build. Unit tests
enforce both this boundary and the absence of unchecked TypeScript escape
hatches.

Root package commands:

| Command | Purpose |
|---|---|
| `npm run dev` | Start the Vite development server |
| `npm run build` | Production build and renderer-shell synchronization |
| `npm run preview` | Preview the production build locally |
| `npm test` | Default checks and automated test suite |
| `npm run validate` | Release validation, build, artifact and bundle checks, and audits |
| `npm run check` | Svelte and TypeScript checks for the app, Node tools, and service worker |
| `npm run check:app` | SvelteKit synchronization and Svelte checks |
| `npm run check:node` | Type-check repository Node tools |
| `npm run check:service-worker` | Type-check the service worker |
| `npm run check:watch` | Watch-mode Svelte checks |
| `npm run test:unit` | Application and migration unit tests |
| `npm run test:rules` | Firestore Rules and integration tests against local emulators |
| `npm run test:time-tracking-local` | Opt-in real Firestore/isolated Threeggle contract test; requires the dedicated local endpoint and timer token described in [the release runbook](docs/time-tracking-release.md) |
| `npm run test:catalog-emulator` | Restricted catalog preview/apply workflow against local emulators |
| `npm run test:functions` | Functions lint, production build, strict test type-check, and tests |
| `npm run test:pwa` | Service-worker and PWA behavior tests |
| `npm run test:artifacts` | Generated build and renderer artifact checks |
| `npm run test:bundle` | JavaScript and CSS bundle budgets |
| `npm run test:e2e` | Browser tests against local emulators |
| `npm run test:e2e:browser` | Run Playwright against an already running test environment |
| `npm run pages:assemble` | Assemble the Cloudflare Pages upload directory (`.pages-dist/`: the build, the live release's bundle files the build lacks, and the worker) |
| `npm run pages:check` | Check the generated artifacts against a fresh build, then `pages:login`; changes nothing, and runs before anything is deployed in `npm run release` |
| `npm run pages:login` | Read the Pages project with the pinned wrangler and the operator's login, with its input closed so a missing login fails at once instead of opening wrangler's browser login; changes nothing |
| `npm run pages:deploy` | Check the tree, the artifacts and the wrangler login, then assemble and deploy the site to Cloudflare Pages with the pinned wrangler; the worker carries `HEAD`'s staged release key |
| `npm run pages:upload` | Upload `.pages-dist/` as it stands with the pinned wrangler (a step of `pages:deploy` and `pages:activate`) |
| `npm run pages:activate` | Check the wrangler login (`pages:login`), so a lapsed one stops it before minutes of priming instead of at the upload, require the live edge to still serve `HEAD`'s staged worker, prime staged-key edge cache entries for a profile and the sitemap, then switch the assembled worker to `HEAD`'s final release key and upload it again; run after the backend deploy |
| `npm run deploy:firestore` | Check the tree and refuse while production has Firestore indexes or field overrides that `firestore.indexes.json` lacks, then deploy only the Firestore rules and indexes with the pinned Firebase CLI, non-interactively; the release's first deploy |
| `npm run deploy:backend` | Check the tree and refuse while production has Firestore indexes or field overrides that `firestore.indexes.json` lacks, then deploy the whole backend (functions, rules, indexes) with the pinned Firebase CLI, non-interactively |
| `npm run release` | Routine release: `release:guard -- --firestore-indexes`, `pages:check`, `release:appcheck`, `deploy:firestore`, `release:indexes`, `pages:deploy`, `deploy:backend`, `pages:activate`, then `release:verify` |
| `npm run release:guard` | Refuse to deploy from a tree with uncommitted changes or with a Functions dotenv file that misdirects the time-tracking endpoint; with `-- --firestore-indexes`, also refuse while production has Firestore indexes or field overrides that `firestore.indexes.json` lacks |
| `npm run release:appcheck` | Set the web app's App Check token lifetime to the value in code if it differs; prints what it did |
| `npm run release:indexes` | Wait up to 20 minutes for every composite index in `firestore.indexes.json` to be `READY` in production, before the release publishes the site; fails at once on a missing index or one that needs repair (`--list` prints the states without waiting) |
| `npm run release:verify` | Check that the live profile renderer, the edge's copy of a profile and the live site were released from `HEAD` and agree on the app bundle, that the edge reads through and was rendered for `HEAD`'s release key while the entries `pages:activate` primed are still cached, and that the time-tracking queue's delivery deadline covers its trigger's timeout; run within five minutes of `pages:activate` |
| `node docs/architecture/verify.ts` | Route coverage, image freshness, and map sanitization |

Functions package commands:

| Command | Purpose |
|---|---|
| `npm --prefix functions test` | Lint and type-check production/test backend code, then run backend tests |
| `npm --prefix functions run lint` | Lint backend TypeScript |
| `npm --prefix functions run clean` | Remove compiled backend output |
| `npm --prefix functions run build` | Compile backend TypeScript, with the `shared/` modules it imports, into `functions/lib` |
| `npm --prefix functions run check:test` | Strictly type-check backend tests |
| `npm --prefix functions run stage:emulator-secrets` | Stage checked-in local-only emulator credentials |
| `npm --prefix functions run serve` | Build and start the local emulator suite |
| `npm --prefix functions run shell` | Alias for the emulator workflow |
| `npm --prefix functions start` | Alias for the emulator workflow |
| `npm --prefix functions run deploy` | Deploy only the functions with the pinned CLI, after the same release guard and non-interactively (`--force`), as in `deploy:backend`; a release uses `npm run release` |
| `npm --prefix functions run logs` | Read backend logs with the pinned CLI |

`test:rules`, `test:catalog-emulator` and `test:e2e` start their emulators
through `emulator-exec.ts`, which picks free ports for the emulators and the
browser tests' dev server and passes them to the tests, so these suites can
run in several checkouts on one machine at once. `firebase.json`'s fixed ports
stay the default for the development loop above. Interrupting a run (Ctrl-C,
SIGTERM or SIGHUP) stops the CLI, the emulators and the tests together and
deletes the run's temporary config; only a `kill -9` of the runner leaves
them behind.

`npm test` intentionally omits the browser end-to-end suite, artifact checks,
and bundle budgets. `npm run validate` adds artifact and bundle checks. Run
`npm run test:e2e` separately when a change affects a complete browser flow.

## Deployment

Deployment requires authorized operator access and the private operational
runbooks. This public README documents the safe release boundary, not project
identifiers, service identities, secret names, quotas, incident commands, or
recovery credentials.

For a routine release:

1. Start from a clean branch and install locked dependencies with `npm ci` in
   both package roots.
2. Run `npm test` and any relevant browser end-to-end tests.
3. Run `npm run build` and `node docs/architecture/verify.ts`.
4. Review the generated web and profile-renderer artifacts together.
5. Commit the source and generated artifacts.
6. Run `npm run validate` from that clean commit. The artifact checks compare
   the generated files with `HEAD`, so this step belongs after the artifact
   commit and before deployment. Confirm the working tree remains clean.
7. Release with `npm run release`, then follow the private verification and
   rollback runbooks. It runs `npm run release:guard -- --firestore-indexes`,
   then `npm run pages:check` (the generated artifacts match a fresh build,
   and the pinned wrangler can read the Pages project with the operator's
   login), then `npm run release:appcheck`, then `npm run deploy:firestore`
   (the Firestore rules and indexes, with the pinned firebase-tools@15.24.0 CLI),
   then `npm run release:indexes` (waits for new composite indexes to finish
   building), then `npm run pages:deploy` (the site, to Cloudflare Pages),
   then `npm run deploy:backend` (the rest of the backend, with the same
   CLI), then `npm run pages:activate`, then `npm run release:verify`. None
   of them asks a question; a failed step stops the release.

The order follows what each side needs of the other:

| Step | Why it comes here |
| --- | --- |
| `release:guard -- --firestore-indexes` | An uncommitted tree, a misdirecting Functions dotenv file, index drift, a missing Firebase CLI login and a network failure stop the release before anything is deployed. |
| `pages:check` | Stale generated artifacts and a missing or wrong wrangler login stop it before anything is deployed too, instead of inside `pages:deploy` after the rules are live. The login check runs with its input closed, so a missing login fails instead of opening wrangler's browser login and waiting. `pages:deploy` runs the check again, so it is safe on its own. |
| `release:appcheck` | A configuration change that every client works with. |
| `deploy:firestore`, then `release:indexes` | The new client needs the new rules (its timer batches write fields the old rules refuse) and the new composite indexes (a query on an index still building fails). The new rules must accept the released client anyway, because a device keeps its bundle until it navigates, so they go first, and the site waits until every index is `READY`. |
| `pages:deploy` | The site goes live with the worker's staged key. |
| `deploy:backend` | The profile renderer is a function, and the shell it serves references the new bundle. That bundle must already be on Pages, or direct profile loads are blank (2026-09-21), and the staged key keeps the previous renderer's output out of the final key's cache. For the few minutes of this deploy the new client calls the previous functions. |
| `pages:activate`, then `release:verify` | Activation switches the edge to the final key once the renderer is new, and verification proves the result. |

The checks run first, but a later step can still stop a release once the
Firestore rules and indexes are live: an index that fails to build, the
assembly in `pages:deploy` (it reads the live site), an upload or deploy,
activation and verification. The recovery steps below resume from each.

A release ships only what is committed. `npm run release` itself,
`deploy:firestore`, `pages:deploy`, `deploy:backend` and `pages:activate`
each start with `npm run release:guard`, which refuses a working tree with
staged, unstaged or untracked changes (ignored files aside), so commit the
source and the generated artifacts first, as above. `firebase deploy` also
uploads the gitignored Functions dotenv files in the checkout
(`functions/.env`, `functions/.env.<project>`), so the guard reads those too
and refuses one that sets `THREEGGLE_LOCAL_MODE` or any `THREEGGLE_API_URL`.
None is needed: the production time-tracking endpoint is a public URL and a
code default, changed only in a commit. `release:appcheck`, `deploy:firestore`,
`deploy:backend`, `release:indexes` and `release:verify` use the operator's own
Google Cloud CLI login and Firebase CLI login. `pages:check`, `pages:deploy` and
`pages:activate` use the operator's own wrangler login; no Cloudflare API token
is involved. Without a login the check stops with wrangler's request for an
API token in the environment; log in instead with
`npm exec --package wrangler@4.127.1 -- wrangler login` and run the step again.

```bash
npm run release
```

`deploy:backend` is the pinned CLI:

```bash
npm exec --yes --package firebase-tools@15.24.0 -- firebase deploy --force
```

`deploy:firestore` is the same CLI limited to the Firestore rules and
indexes of both databases. `deploy:backend` deploys them again, unchanged:

```bash
npm exec --yes --package firebase-tools@15.24.0 -- firebase deploy --only firestore --force
```

`--force` answers the CLI's confirmation prompts, which would otherwise stop
an unattended release: it is required to deploy event triggers that declare
`retry: true`, and to delete a function that was removed from source (the
release deletes it instead of waiting for an answer). Removing a function
from source therefore removes it from production on the next release.

`--force` deletes more than functions. Without asking, it also deletes every
Firestore composite index and every field override in the default database
that production has and `firestore.indexes.json` lacks, and a deleted field
override takes its TTL policy and its per-field index settings with it. A
field override that both sides have is rewritten to the file's version, so
a per-field index or TTL policy that the file leaves out is dropped as
well. `npm run release`, `deploy:firestore` and `deploy:backend` therefore
run `npm run release:guard --
--firestore-indexes` first. That reads production's indexes and field
overrides with the pinned CLI and the operator's Firebase CLI login. It
refuses the release while production holds a composite index, a field
override, a per-field index or a TTL policy that the file lacks. Before
comparing, it treats the two forms of each entry as equal: the implicit
trailing `__name__` field that production lists on composite indexes, a
`ttl` the file omits (false), and the API's default index options. The file
may list more than production; the deploy creates those. To retire an
index, delete it in production first, then remove it from the file.

The site and the public profile renderer are coupled: the renderer serves a
shell synchronized from the site build, and Pages keeps only the bundle it was
last given, so release both together, never one by itself. A site-only release
leaves the renderer's shell pointing at bundle files the site no longer serves,
and every direct load of a profile URL is then blank (2026-09-21). `npm run
release:verify` fails in that state: it reads a rendered profile from the
renderer's own origin and again through the site's edge, the site's index
page, and the shell at `HEAD`, and requires all four to reference the same
bundle files, each of which the site must serve as an asset rather than as
the application shell. Run on its own more than five minutes after
`pages:activate`, it still reports drift between the two sides. It also
fails on the expired edge-cache proof described below.

Even a release of both is not atomic: while the backend deploy runs, the
renderer still serves the previous shell, and the edge and browsers keep a
rendered profile for a few minutes after it. `npm run pages:assemble`
therefore carries the live release's bundle files into the upload (read from
the live site, so a fresh clean worktree carries the same files), and the
site keeps serving them until the next release replaces them. Only the
immediately previous release is carried. If an earlier mistake already left
the renderer referencing files the site no longer has, the assembly fails;
`CARRY_OVER_SKIP_RENDERER=1 npm run release` then carries the site's own
release only.

The worker keeps a rendered profile and the sitemap at the edge for five
minutes, under a key that names its release: every renderer request carries
the worker's release key as a fixed query parameter (the visitor's own query
string is dropped). `pages:deploy` ships the worker with `HEAD`'s staged key;
a profile requested while the backend deploy runs may come from the previous
renderer and is cached under that staged key only. `pages:activate`, after
the backend deploy, uploads the same assembled directory with `HEAD`'s final
key, so the edge reads fresh entries from then on and nothing has to be
purged. The key is the commit, so a release that changes only the renderer
also reads fresh entries.

`pages:activate` does not trust `.pages-dist/` alone. Before it uploads,
it reads the sitemap and the sitemap's first profile through the live edge,
twice each. It refuses unless every response's `X-Release` is `HEAD`'s
staged key, which shows that the live site is still this release's
`pages:deploy` and that no other release has shipped since. It also refuses
unless every response's `X-Rendered-For-Release` is that staged key too.
The renderer echoes the key it was asked for in that header, and the edge
caches the header with the body.

On an edge miss the renderer echoes whatever key it was asked for, so the
echo alone proves nothing on a cold cache. The reads in `pages:activate`
leave staged-key entries for that profile and the sitemap in the edge cache
for five minutes, and `pages:activate` records how long they will last in
the gitignored `.release-priming.json`. `release:verify` first waits up to
a minute for the edge to serve the activated worker, since Pages may serve
the staged one briefly after the upload. It then requires the profile and
the sitemap to come through the final key and to have been rendered for it,
and the profile to reference `HEAD`'s bundle. An edge cache that ignored
the query string would answer those reads with the primed staged entries,
and the check would fail. That proof holds only while the primed entries
are cached, so `release:verify` fails if it reads the edge after they
expire. It also holds only for the edge location that served both the
priming reads and the verification reads, which is normally the same one
for a single operator's machine.

`deploy:backend` also republishes the retired Firebase Hosting
site, which only redirects to the canonical domain. A routine release must
not rerun database migrations, legacy configuration exports, or completed
rollout steps.

`firebase deploy` only starts building a new composite index, and the
client fails every query that needs one still building. The client runs
on every device that loads the site from `pages:deploy` on, so
`deploy:firestore` deploys the indexes before the site, and
`release:indexes` reads the production index states every 10 seconds and
lets the release publish the site only once every index declared in
`firestore.indexes.json` is `READY`. A declared index production lacks, or one
in `NEEDS_REPAIR`, stops the release at once; one still building after 20
minutes stops it too. Single-field overrides are not checked.

The staged entries `pages:activate` primes may have been stored minutes
before it reads them, by a crawler fetching the sitemap or a visitor, and
then expire before `release:verify` reads the edge. When they last less
than three minutes more, `pages:activate` waits until every entry it read
has expired, not only the short one, and primes again, so both paths miss
together and its own reads store fresh entries. After three short primings
it refuses. Each wait lasts up to about five minutes (the edge's TTL plus
a few seconds), so a refusal can take about ten. A path whose first read
hits and whose second read misses (the entry expired or was evicted, or
another edge location answered) is a short priming too. It refuses when
neither read of a path carries an `Age` header: the edge served neither
from its cache, so nothing is primed.

If `npm run release` stops before `pages:deploy` uploads the site, only the
Firestore rules and indexes may be new, and the released client works with
them. Fix the cause, commit the fix if it needs one (stale artifacts, an
index definition), and run `npm run release` again from the resulting
commit.

If it stops after `pages:deploy` uploaded the site (the new site is live
with the staged key, and the functions may still be the previous ones),
finish it from the same commit without reassembling:

```bash
npm run deploy:backend && npm run pages:activate && npm run release:verify
```

If it stops in `pages:activate`, after `deploy:backend` finished, run
`npm run pages:activate && npm run release:verify`. That also finishes an
activation whose upload failed after it had switched `.pages-dist/` to the
final key: `pages:activate` accepts that worker while the live edge still
serves the staged one.

If `release:verify` fails only because the primed entries expired, the
release is live but the edge-cache proof was not made. Run `npm run
release` again from the same commit.

`release:appcheck` keeps the web app's App Check token lifetime at 24 hours:
it reads the reCAPTCHA Enterprise configuration and changes only that field,
only when it differs. `release:verify` also reads the Pub/Sub subscription
that delivers to the time-tracking queue trigger and fails unless its ack
deadline is at least the trigger's 540-second timeout; a shorter deadline
makes Pub/Sub redeliver while a delivery still waits on a lease.

For any data-shape change, use [MIGRATIONS.md](MIGRATIONS.md) and the migration
script's own header. Production migration timing and emergency procedures stay
in private operator documentation.

## Project layout

```text
book-tracker/
├── src/
│   ├── lib/                 UI, stores, Firebase access, types, and utilities
│   └── routes/              SvelteKit pages
├── static/                  Static assets served from the site root (keep them small)
├── docs/screenshots/        README screenshots, not deployed
├── cloudflare/              Pages worker (routing, renderer proxy, edge cache, header policy, /__/auth/* hop to the Hosting action page), its assembly script and the previous-release carry-over
├── hosting-retired/         Redirect-only content for the retired Firebase Hosting site
├── functions/
│   ├── src/                 Backend services and event handlers
│   └── test/                Functions tests
├── tests/                   App, rules, migration, PWA, and artifact tests
├── docs/architecture/       Sanitized map sources and rendered images
├── scripts/migrations/      One-time and maintenance migration tools and their planners
├── migrate-lib.ts           Target selection and connection helpers for migrations and db-*.ts
├── db-audit.ts              Read-only data consistency audit
├── db-snapshot.ts           Snapshot tool used before migrations
├── MIGRATIONS.md            Public-safe migration procedure and status ledger
├── firestore.rules          Application data permissions
├── firestore-secrets.rules  Restricted credential-store permissions
└── firebase.json            Emulator and deployment configuration
```

## Technology

- Svelte 5 and SvelteKit 2
- Vite 7 and TypeScript 5
- Bootstrap 5
- Firebase Authentication, Firestore, and Functions
- Cloudflare Pages for the site, with a worker that proxies public profile pages to the renderer
- Node.js 22 for backend services and repository tools

## Development notes

- Pages use SvelteKit file-based routing under `src/routes`.
- New components use Svelte 5 runes.
- Browser writes preserve offline behavior through Firestore's local cache.
- Navigation guards improve the user experience, but Rules and backend
  authorization are the security boundaries.
- Generated artifacts must match their source and committed revision.
- Changes to routes, architecture, access, data flows, or integrations must
  update and regenerate the maps.

## Troubleshooting

If the Node version is wrong:

```bash
nvm use
```

If dependencies are inconsistent, reinstall from the lockfiles:

```bash
npm ci
npm --prefix functions ci
```

If an emulator command fails because a port is already in use, stop the other
emulator process and rerun the command. Do not switch to deployed services as a
shortcut.

## Release history

Version 2 is the current application line. Earlier framework-upgrade notes are
historical and no longer part of setup or deployment. Database rollout status
is recorded in [MIGRATIONS.md](MIGRATIONS.md).

## License

MIT

## Sign in with Apple

The public site uses the Apple JS popup. The iPhone shell requests the credential through AuthenticationServices, restricted to the main production document. Both paths end at the same Apple identity on the reader's account, so Apple connected in the app signs in on the web and the other way round.

Apple issues each token to whoever asked for it, and Firebase's Apple provider accepts only the web Services ID from a web page (the provider's bundle ID setting does not change that for the web SDK, and the shell's page is the web SDK):

| Where | Token is issued to | Who checks it |
|---|---|---|
| Web popup | The web Services ID | Firebase (`signInWithCredential`, `linkWithCredential`) |
| iPhone shell | The app's bundle ID | The sign-in exchange function ([functions/src/appleNative.ts](functions/src/appleNative.ts)) |

The exchange verifies the shell's token against Apple's published keys (RS256 only, issuer, bundle-ID audience, expiry, a short maximum age, and the SHA-256 of the nonce the page kept). It then links Apple's user id to the signed-in account through the Admin SDK, or returns a custom token for the account that Apple user belongs to. It never signs a reader in to an existing account by email address alone. It runs as its own identity, the only one allowed to write to Firebase Auth ([functions/src/runtime.ts](functions/src/runtime.ts)). Configure the Firebase Apple provider with the web Services ID. Older shells without the native bridge continue to offer password login.

Readers can create an account with Apple. Existing readers should first log in with their password, then choose **My site → Settings → Connect Apple** so a hidden Apple email does not start a separate library.
