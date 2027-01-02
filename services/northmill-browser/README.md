# Northmill statement browser

An optional, self-hosted worker. Accounted opens a short-lived Chromium context,
shows the bank's live QR image, offers read navigation and company selection,
and fetches a CSV. The normal bank-file wizard previews the result before the
person confirms import. No journal or transaction writes happen in this worker.

The worker reuses the repository's locked `@playwright/test` dependency. No new
package is needed. Install its matching Chromium with `npx playwright install
chromium` on the worker host if it is not already installed. The Next.js server
does not launch browsers. No migrations are needed.

## Configuration

This directory is a separate Node package. Its locked Playwright dependency is
installed only on the worker host; it adds no dependency to the Next.js app.
Use Node 22.15 or newer and install Chromium's OS libraries for your platform.

```sh
npm ci --prefix services/northmill-browser
npm run install:browser --prefix services/northmill-browser
```
NORTHMILL_BROWSER_SOCKET=/data/podman-data/accounted-dev/dev/northmill-browser.sock
NORTHMILL_BROWSER_TOKEN=<random secret of at least 32 characters>
```

App environment (the same token, but its container's socket mount path):

```
NORTHMILL_BROWSER_SOCKET=/runtime/northmill-browser.sock
NORTHMILL_BROWSER_TOKEN=<same secret>
```

The existing `/runtime` mount exposes the socket to the dev app. The app checks
its signed-in user, company membership and write permission on all worker routes.
Mutations require the canonical `NEXT_PUBLIC_APP_URL` Origin. The browser never
receives the worker token. Session IDs alone grant no access: every worker call
also needs the token and exact company/user owner binding.

Install `accounted-dev-northmill-browser.service` under
`~/.config/systemd/user/`, reload the user manager and enable/start it. Restart
only the dev app after adding its environment variables. To disable the feature,
remove those two app variables and stop/disable this worker. Without configuration
the import UI is unchanged. Production needs separate runtime files, a separate
socket and a separate worker instance.

Browser sessions live only in the memory of the worker that created them. Run one
app instance per worker, or route every request for a session (start, status,
screen, actions, file, cancel) to the app instance whose worker created it: another
instance answers `NOT_FOUND` for it.

## Operation

On Import > bank file, choose Fetch from Northmill. Scan the live bank QR with
BankID. Select the matching organization, business account and transactions.
Fetch the CSV and continue to the existing preview. The export uses the period
currently selected by the bank; verify the actual period in the import preview.
The current adapter does not automate the bank's calendar picker.

Each user/company has at most one session, at most four sessions run per worker,
and all expire after ten minutes, including ready downloads. The bank's QR has
its own shorter validity. Cancellation, expiry and completed downloads close the
browser; ready CSV bytes remain in memory until cancellation or expiry. Sessions
and logins are not restored across restarts. Browsers use temporary profiles,
with no persistent cookie store, screenshots, HAR, traces or videos. The HTTP
server never logs request bodies, page text, bank URLs or Playwright exceptions.
The service needs outbound HTTPS to Northmill and its page assets.

Bank navigation accepts only specific company-selection controls, read navigation
labels and known account/transaction URLs. There are no arbitrary URL, script,
keyboard or coordinate endpoints. The downloaded file must have Northmill CSV
headers, stay below 10 MiB and name the active company's organization number.
Unknown layouts fail closed; update the adapter against the bank's current UI.
BankID approval is always done by the person using the bank's own QR.

## Validation and limits

```
node --test services/northmill-browser/*.test.mjs
npx vitest run src/app/api/import/northmill src/lib/bank-browser
```

The Chromium fixture checks QR capture, company filtering, blocked payment
navigation, CSV download and a foreign-company refusal. HTTP tests exercise owner
isolation, authentication, expiry, capacity and cancellation while Chromium opens.
The app tests cover auth, viewers, Origin checks, validation and socket forwarding.

Verified against the public Northmill portal on 2026-11-28: entry URL, cookie
rejection, Mobilt BankID button and live QR test ID. Northmill CloudFront refused
preflight with Chromium's default HeadlessChrome user agent; a normal Chromium
user agent using the installed browser version loads the portal. Account and
export paths/labels are also present in its public frontend bundle. Authenticated
account selection and export must still be verified with the account holder's
BankID; fixture success alone does not establish compatibility with a real account.

## Avanza

The `avanza` connector fetches one company depå. Add the depå as a bank account
with bank name Avanza Bank and its account number (four to twelve digits; a
kapitalförsäkring has five). Import > bank file then also offers Fetch from
Avanza, and the transaction page's import menu offers it for that account. After
BankID the worker opens the transaction list and exports it. A personal Avanza
login also lists private accounts: the worker keeps only the depå's rows (by its
number, or by the name Avanza shows for it) and refuses an export without any.
The first fetch asks for the whole history; later ones start the day before the
newest row already on the account.

## Hallon receipts

The `hallon` adapter logs in to Hallon's Mina sidor and returns the receipt PDFs as a JSON bundle
for the review on Utlägg. Optional worker environment:

```
HALLON_ARCHIVE_DIR=/path/to/bookkeeping   # files <år>/<MM - månad>/Utlägg - Hallon - NN.pdf
HALLON_DEBUG_DIR=/private/debug/dir        # dev only: page screenshots, masked outlines, non-receipt PDFs
```

## Tele2 invoices

The `tele2` adapter logs in to Mitt Tele2 (privatkund, BankID) and returns the invoice PDFs under
Fakturor as a JSON bundle. The app files each one in the Inkorg as a supplier invoice from Tele2,
where it is matched to the invoice already registered (or registered anew); nothing is booked by
the fetch. Optional worker environment:

```
TELE2_DEBUG_DIR=/private/debug/dir         # dev only: page screenshots, masked outlines, unread PDFs
```

The paths must be listed in the unit's `ReadWritePaths=` (the unit runs with
`ProtectHome=read-only` and `ProtectSystem=strict`); otherwise writes fail with EROFS.
