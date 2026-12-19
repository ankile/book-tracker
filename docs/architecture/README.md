# Book Tracker architecture guide

This is the public, sanitized map of Book Tracker. It explains the system's
responsibilities, trust boundaries, user journeys, and route access without
publishing deployment identifiers or security-sensitive operating details.

Review these maps whenever the architecture, routes, access model, data flows,
or external integrations change.

## Diagram guide

Each diagram answers one question. SVG is best for inspection and sharing.
Four views use Mermaid source. The aligned route matrix uses a small,
deterministic SVG generator.

| View | Question |
|---|---|
| [System context](system-context.svg) | Who uses Book Tracker, and what kinds of outside services does it depend on? |
| [Application architecture](app-architecture.svg) | Where do the main responsibilities live, and which trust boundaries separate them? |
| [Backend responsibilities](backend-runtime.svg) | How do high-level requests and lifecycle events move through the backend? |
| [Pages and navigation](site-functionality.svg) | How do people move through the site? |
| [Route access matrix](site-access.svg) | Who can read each route, what can be changed there, and how is it reached? |

### System context

[SVG](system-context.svg) · [Mermaid](system-context.mmd) · [PNG](system-context.png)

![Book Tracker system context](system-context.svg)

### Application architecture

[SVG](app-architecture.svg) · [Mermaid](app-architecture.mmd) · [PNG](app-architecture.png)

![Book Tracker application architecture](app-architecture.svg)

### Backend responsibilities and data flows

[SVG](backend-runtime.svg) · [Mermaid](backend-runtime.mmd) · [PNG](backend-runtime.png)

![Book Tracker backend responsibilities and data flows](backend-runtime.svg)

### Pages and navigation

[SVG](site-functionality.svg) · [Mermaid](site-functionality.mmd) · [PNG](site-functionality.png)

![Book Tracker pages and navigation](site-functionality.svg)

### Route access matrix

[SVG](site-access.svg) · [SVG generator](site-access.ts) · [PNG](site-access.png)

![Book Tracker route access matrix](site-access.svg)

## High-level design

- A managed delivery layer serves the application and published profile pages.
- The browser owns the user interface, session-aware navigation, local caching,
  and offline work.
- The installed app answers navigations to application pages from its own
  cached shell before touching the network. Published profiles, the sitemap,
  and static files stay network-first. The app checks for a new release when it
  returns to the foreground, and the next navigation after a release is a full
  load of the new version.
- Only application pages load identity and data access. A device with a saved
  session draws the signed-in layout at once while identity restores the
  session. An anonymous visit to a published profile loads neither.
- Timer starts use context prepared while the book list is visible. The backend
  accepts a start only if the running timer is unchanged since the reader chose
  it; otherwise the app asks again. If the selected time-tracking service is
  unavailable, the start falls back to a durable local timer. Interactive timer
  requests have bounded client deadlines, and recovery of saved timer work runs
  while the app is visible and again when it returns to the foreground.
- Managed identity establishes the signed-in user. Data permissions enforce
  owner scope and validate writes.
- Apple sign-in reaches managed identity two ways. On the web the browser
  hands identity the sign-in Apple issued to the site. Apple issues the iPhone
  app's sign-in to the app instead, which identity does not accept from a web
  page, so a backend service verifies it and attaches the same Apple sign-in
  to the account. An account connected in the app signs in on the web, and the
  other way round.
- The published profile is a copy of the owner's reading statistics, written
  by the owner's own app. A change to books or sessions marks the copy as
  behind, and so does the first use of the app each day, because some
  statistics move with the calendar. The app republishes the copy from
  whichever page is open, once the server has confirmed the library it was
  computed from, and a page closed too soon finishes at its next launch. Two
  devices open at once do not overwrite each other's copy. The copy cannot
  change while the owner's app is closed.
- A reading day runs from 03:00 to 03:00 in the time zone the reader was in.
  The owner's settings hold a list of "from this moment, this time zone", and
  a session's day is read on the clock of the entry in effect when it was
  logged. A write that changes the statistics from a device whose clock
  reads differently appends an entry that begins then; the app never changes
  or removes entries, and cannot add one that begins more than a month ago,
  so a day that has been counted does not move when the reader travels or
  when another device publishes. A reader with no list is read on the
  device's clock, and the first entry covers everything before it. A list
  the app has not published with marks the copy as behind, so a correction
  made by the operator reaches the published profile.
- The reader's statistics, the published profile, and the finished list's
  years and finish dates use that clock. Elapsed time (how long since a book
  was read, a projected finish) is measured between instants. Still on the
  clock of the device showing them: the reading plan, the dates and times
  shown and edited for single sessions, and the "today" of a visitor to a
  published profile. The day summaries shared with other readers of a Work
  are computed by a backend service in the one time zone the sharing setting
  names.
- Backend services perform operations that require server-side authorization,
  protected configuration, or access to external integrations.
- A shared catalog connects author, Work, and Edition identity while personal
  books remain owner-controlled tracking records.
- Background workers process lifecycle events, cleanup, and deferred work.
- The public profile renderer returns a bounded sharing projection. It does not
  define the browser's private-data permissions.
- Operational telemetry records bounded health and issue signals without
  becoming part of the product's public data model.
- A release publishes the site and the backend together, keeps the previous
  release's application files available so open pages keep working, refreshes
  the delivery cache, and then checks the live site through the public domain.

## Security model

| Boundary | Public description |
|---|---|
| Private navigation | The interface redirects signed-out users and resumes the requested page after sign-in. Navigation is not the data-security boundary. |
| Browser data access | Authenticated data permissions restrict private reads and writes to the owner and validate data-changing operations. |
| Backend requests | The service handling a request performs authorization and input validation before privileged work. |
| App sign-in exchange | The service accepts only a sign-in Apple signed for the app, recently, and bound to a value the requesting page holds. It connects Apple only to the caller's own signed-in account, never takes over an account that shares an email address, and runs as an identity that can do nothing else. |
| Published profiles | Publication state and a bounded output projection decide what a visitor can receive. Private and missing profiles do not reveal private content. |
| Restricted overview | A server-side authorization check protects operational summaries. Hiding navigation alone is insufficient. |
| Catalog console reads | Data permissions grant the operator's identity read access to shared catalog data and catalog links; every other identity keeps owner-only access. |
| Catalog curation | Server-side authorization, whole-operation validation, and bounded audited transactions protect shared catalog changes. |
| External integrations | Server-only credentials remain outside public responses and browser-readable state. |
| Background work | Managed lifecycle events invoke bounded workers. Workers apply the same ownership and retention expectations as interactive operations. |

The detailed security review and operational runbooks are intentionally not
part of this public map package.

## Route catalog

| Route | Main functionality | Access and writes |
|---|---|---|
| `/` | Books in progress, page progress, reading sessions, and timers | Signed-in owner read and write |
| `/to-read` | Ordered reading queue: books in progress and planned books, expected start and finish dates from recent reading time, reorder by drag or keyboard, start a planned book | Signed-in owner read and write; private planning records only |
| `/finished` | Finished books, search, sorting, filtering, totals, and session correction | Signed-in owner read and write |
| `/me` | Reading analytics, sharing settings, optional integrations, and sign-out | Signed-in owner read and write |
| `/authors` | Browse the shared author catalog | Signed-in reader; no writes on this page |
| `/isbns` | Find incomplete book information and open the edit dialog | Signed-in owner read and write |
| `/books/[workId]` | Shared Work metadata and opted-in reader summaries | Signed-in reader; no writes on this page |
| `/profiles/[username]` | Shared reading statistics, activity, records, yearly data, and links | Anyone when published; the owner can view a private profile; no writes on this page |
| `/admin` | Live catalog console: review reader-created works, merge duplicates, link books; filterable author and Work lists that open one page per record; create records and preview and apply shared author, Work, Edition, and matching changes | Authorized operator read (data permissions) and write (audited operations) |
| `/admin/works/[workId]` | One shared Work: record, Editions, readers' linked books, duplicate candidates; edit, hide, merge, add or edit Editions, move or unlink books | Authorized operator read (data permissions) and write (audited operations) |
| `/admin/authors/[authorId]` | One shared author: record, aliases, works naming it; edit or merge | Authorized operator read (data permissions) and write (audited operations) |
| `/admin/users` | Restricted operational summary: accounts and issue log | Authorized operator read only; operational access may be audited |

## Public sanitization rules

Keep every source file and rendered image in this directory at the capability
level. Do not add:

- cloud project, account, tenant, region, or environment identifiers;
- deployed endpoint, function, queue, topic, database, collection, table,
  bucket, secret, or runtime identity names;
- credential locations, administrator identifiers, or authorization predicates;
- exact quotas, scaling limits, retention periods, monitoring thresholds, or
  recovery timings;
- known weaknesses, unmitigated failure modes, or details that expand the
  impact of a compromised component;
- private hostnames, network addresses, ports, local filesystem paths, or
  operator contact information.

Use generic responsibility names such as "backend service," "application
data," and "external integration." Put security findings in the local security
review and operational details in the appropriate private runbook.

Frontend route paths remain explicit because the route and access diagrams are
the public site map. Never rely on an undisclosed path for authorization.

## Keeping the maps current

Update the relevant `.mmd` or `.ts` source whenever a change affects system
responsibilities, trust boundaries, data flows, routes, page reachability,
read access, write access, or external integrations. Regenerate every image in
the same change:

```bash
./docs/architecture/render.sh
```

The renderer writes SVG and PNG versions, then verifies that:

- every application page appears in the navigation diagram and route matrix;
- every Mermaid source has an accessible title and description;
- every SVG and PNG exists and is the render of its current source, shared
  styles and render settings: the renderer records a hash of each image's
  inputs (its source, the shared styles and `render-settings.sh`, which holds
  the sizes, backgrounds and the pinned mermaid-cli, mermaid, puppeteer and
  Chrome for Testing versions; any edit to it, comments included, marks every
  image stale) and of the image itself in `rendered-from.json`, and the
  verifier recomputes both, so a source edited without a render, or an image
  replaced by hand or by a merge, fails. Commit `rendered-from.json` with the
  images. `node docs/architecture/rendered.ts` records whatever is on disk,
  so run it only through `render.sh`, which renders into a temporary
  directory and replaces the committed images only once every render has
  succeeded. It keeps an image whose inputs are unchanged since its committed
  render, since Chrome's rasterizer can differ by a few anti-aliased pixels
  between identical runs, judging `site-access.png` by the new
  `site-access.svg`, and prints which images it replaced and which it kept.
  It stops if `mmdc` would load another mermaid or puppeteer than the pinned
  ones, or puppeteer would drive another Chrome. The renderer downloads that
  Chrome for Testing into puppeteer's cache on its first run and uses it for
  every image, even where puppeteer is set up to use another browser. To
  re-render every image anyway, delete `rendered-from.json` and run
  `render.sh`;
- the public sources do not contain common forms of infrastructure identifiers.

Run the verifier directly when checking an existing render:

```bash
node docs/architecture/verify.ts
```
