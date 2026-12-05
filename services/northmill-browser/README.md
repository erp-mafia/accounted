# Bank statement browser

An optional worker for self-hosted Accounted installations. It opens a temporary
Chromium context, shows the bank's live BankID QR image (or hands the BankID app
link to a phone), and, once the person has approved, walks the bank's read-only
navigation to its statement export. Accounted's normal bank-file wizard then
previews the file before the person confirms import.

Each bank is one connector module (`northmill.mjs`), listed in `connectors.mjs`.
The shared browser, download and same-device BankID handling lives in `site.mjs`.
The worker never posts journal entries or initiates payments. It needs outbound
HTTPS to the bank and its page assets. BankID approval remains a manual step.
Without worker configuration, the bank-file import page keeps its existing flow.

## Install the worker

The worker uses the repository's locked `@playwright/test` (installed with the
app's development dependencies); it adds no package of its own and the Next.js
server never launches browsers. Use Node 22.15 or newer, then install the
matching Chromium and its OS libraries on the worker host:

```sh
npm ci
npx playwright install --with-deps chromium
```

The optional `accounted-northmill-browser.service` is a systemd **user** unit.
Adapt its checkout and Node paths, install it under `~/.config/systemd/user/`,
and create `~/.config/accounted/northmill-browser.env` with mode 0600:

```text
NORTHMILL_BROWSER_TOKEN=<random secret of at least 32 characters>
```

Generate a token locally, for example with `openssl rand -hex 32`. Never commit it.
Enable the unit after reloading the user manager:

```sh
systemctl --user daemon-reload
systemctl --user enable --now accounted-northmill-browser.service
```

The unit creates a private runtime directory and listens on its `worker.sock`
Unix socket with mode 0600. It exposes no network port. For a manually launched
worker, set `NORTHMILL_BROWSER_SOCKET` explicitly; otherwise it binds loopback only.
The authenticated `/health` endpoint checks the worker process.

## Configure Accounted

Set these server-side variables and restart Accounted:

```text
NORTHMILL_BROWSER_SOCKET=/path/as/seen/by/accounted/worker.sock
NORTHMILL_BROWSER_TOKEN=<same secret as the worker>
```

The app and worker must run as compatible Unix users. For a containerized app,
mount the worker's **runtime directory**, rather than the individual socket file,
so worker restarts can replace the socket. Set the app variable to that directory's
container path plus `/worker.sock`. Configure the worker separately on each app
instance. No database migrations are needed.

Browser sessions live only in the memory of the worker that created them. Run one
app instance per worker, or route every request for a session (start, status,
screen, actions, file, cancel) to the app instance whose worker created it: another
instance answers `NOT_FOUND` for it.

To disable the feature, remove the two app variables and stop/disable the worker.
The existing manual CSV upload continues to work.

## Use

Open Import > bank file and choose Fetch from Northmill. Scan the bank QR with
BankID, or on a phone choose BankID on this device. After approval the worker
selects the company with the active Accounted company's organization number,
opens its business account and exports the transactions CSV, then the existing
preview opens. The bank's currently selected period is used, normally the latest
90 days. Verify the actual dates and cash account in the preview. The adapter does
not automate the bank calendar picker. If a page is not recognised, the read
navigation buttons stay available and the export can be started by hand.

The downloaded CSV must name the same organization as the active company.

## Isolation and limits

Every app route requires an authenticated company member with write permission;
mutations also check the canonical app Origin. The browser never receives the
worker token. Every worker call requires that token and the exact company/user
session owner, so a session ID alone grants no access.

The worker keeps at most four sessions and one session per company/user. Sessions
expire after ten minutes, including ready downloads. Bank QR validity may be
shorter. Cancellation, expiry and completed downloads close the temporary browser;
ready CSV bytes stay in memory until cancellation or expiry. Nothing is restored
across worker restarts. Temporary browser profiles are not reused. No persistent
cookie store, HAR, trace, video or screenshot archive is created by the worker.

Navigation exposes specific company-selection controls, known account/transaction
URLs and read navigation labels. There are no arbitrary URL, script, keyboard or
coordinate endpoints. Downloads must have Northmill CSV headers and stay below
10 MiB. Unknown layouts fail closed. Logs use fixed stages and error names without
page text, bank URLs or credentials. Keep the worker token and socket private.

## Tests and compatibility

```sh
node --test services/northmill-browser/*.test.mjs
npx vitest run src/app/api/import/northmill src/lib/bank-browser
```

The Chromium fixture verifies QR capture, matching-company selection, blocked
payment navigation, `Visa alla & exportera` without an anchor href, CSV download
foreign-company refusal and the automatic export after login. HTTP/session tests
cover authentication, owner isolation, TTL, capacity, cancellation while a browser
is still opening, bank routing and the same-device BankID link.
App tests cover authentication, viewer refusal, Origin, input validation and
private Unix socket forwarding.

Verified on 2026-11-28 in a separate self-hosted installation: desktop/mobile QR,
account-holder BankID approval, business-account navigation and a real CSV export
accepted by Accounted's existing parser. The account holder also confirmed the
resulting import flow works. No real bank fixtures, credentials or financial data
are included in this package.

Northmill's CloudFront refused the default HeadlessChrome user agent on API
preflight. A normal Chromium user agent using the installed browser version
loaded the portal. Browser locale en-US matches the verified `Deny All Cookies`
control; the banking UI remains Swedish. Bank UI changes may require adapting
`northmill.mjs` and revalidating with the account holder.
