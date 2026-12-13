# Arelle validator

The small service that lets the hosted application run Arelle on an annual
report before it is filed with Bolagsverket.

An iXBRL document passes three checks before connected filing sends it:

1. the application's own rules (pre-flight),
2. **Arelle**, against the official taxonomy package,
3. Bolagsverket's own `kontrollera`.

Arelle is a Python program and the application runs on Node, so check 2 is a
call to this service (`src/lib/bokslut/ixbrl/validate/arelle-client.ts`). When
the service is not configured, cannot be reached or cannot reach a verdict, the
application blocks the filing: it never files a document Arelle has not seen.

## One rule, one home

What Arelle is asked and what fails a document is decided in
[`scripts/validate-ixbrl.mjs`](../../scripts/validate-ixbrl.mjs), the script
behind `npm run validate:ixbrl`. This service runs the same check and adds no
rule of its own:

- the same Arelle arguments, log format and taxonomy packages,
- the same three things fail a document: a message on an error level (`ERROR`,
  `CRITICAL`, `ERROR-SEMANTIC` or `ASSERTION-NOT-SATISFIED`), inconsistent
  duplicate facts, and a sum that does not add up,
- the same files are refused before Arelle runs (`REFUSED_BEFORE_ARELLE`): a
  zip archive's end record anywhere in the file, a file that does not open as
  plain XHTML (an `html` root after at most an XML declaration, comments,
  processing instructions and a doctype without an internal subset), an
  encoding other than UTF-8 named in the first 120 bytes, and a `target` on a
  fact, a tuple or `ix:references`.

Arelle has nothing to say about a file it does not read as Inline XBRL, and an
empty log is a pass. `--requireInlineXbrl`, one of the arguments, makes Arelle
report such a file itself, as an `ERROR`. Some files get past that option and
are still checked in part or not at all, again with an empty log: Arelle opens
a file that holds a zip archive's end record as that archive, reads a root
named `rss` or `testcase` as an RSS feed or a test case, checks only the facts
that have no `target` (which a doctype's internal subset can also give an
element without the file showing it), and decodes a file with the encoding it
finds named near its start, so that UTF-7 can write markup the refusals do not
see. Those are the files refused before Arelle runs. The script says why each,
and why none of them refuses a UTF-8 document that Arelle checks in full, has
no internal subset and names no other encoding in its first 120 bytes.

`tests/test_script_parity.py` reads the script's source and fails when
`arelle_validator/core.py` says anything else. `tests/test_arelle_e2e.py` runs
both on the same documents and fails when their verdicts differ. So: **change
the script first, then `core.py`.**

Two things differ on purpose:

- Arelle runs offline (`--internetConnectivity offline`). It carries the XBRL
  schemas itself and the taxonomy package carries the rest, so a filing never
  waits on xbrl.org. The one verdict this can change is the strict way: a
  document that points at a schema outside the package fails here, where the
  script would go and fetch it.
- Each document is validated in its own process, in a folder of its own that is
  removed afterwards. This changes no verdict.

## The contract

```
POST /api/validate
Authorization: Bearer <token>
{ "filename": "arsredovisning.xhtml", "content_base64": "<the exact bytes>" }

200 { "ok": true|false,
      "validator_version": "arelle 2.48.0; service 2; taxonomi-paket-...zip",
      "issues": [ { "code": "...", "severity": "error"|"warning", "message": "..." } ] }
```

A verdict is always a 200, also for a document that fails (`ok: false`).
Everything else means no verdict was reached, and the application treats it as
"validator unavailable":

| Status | When |
| --- | --- |
| 400 | the body is not the JSON above |
| 401 | no token, or the wrong one |
| 405 | anything but a POST to the address, a GET of it included |
| 413 | a body over 4 MB or a document over 2.9 MB |
| 503 | no token is configured, Arelle or a taxonomy package is missing or cannot be read, Arelle gave no answer in 50 seconds, or anything else went wrong |

The application's client reads a pass only from `ok: true`. A 200 that says
neither `ok: true` nor `ok: false` is no verdict to it, and blocks the filing
like the answers above. The address itself answers a 200 to a validation and to
nothing else: a redirect in front of the service turns the client's POST into a
GET of the same address, and that is a 405. Keep both so when adding anything
here.

The instance's own checks are asked for by name:

- `GET /api/validate?health=1`: is the instance complete (no token needed, no
  document involved).
- `GET /api/validate?deep=1`, with the token: the instance validates its
  built-in samples, one that must pass and one broken copy for each of the
  three failure rules. Each broken copy trips its own rule and no other, so a
  rule that stops working shows as a sample that passes. One more must fail
  because Arelle does not read it as Inline XBRL, and four more because they
  are refused before Arelle runs, one for each refusal. Then a pair for each
  other taxonomy a filing is checked against, K3's own package and the audit
  report's taxonomy (in K2's package): a document that must pass and a broken
  copy that only that taxonomy can tell from it, so an instance that cannot
  load either shows it here and not at a filing. A validator that answers
  "passed" because it checked nothing looks exactly like one that works; this
  is how to tell them apart. Run it after every deployment. Its answer names
  the rule the instance runs (`service N` in `validator_version`), and the
  application's alarm job reports the validator as `outdated` while that is
  older than the rule the application was built with: filing goes on, under the
  older rule, until the validator is deployed.

A 200 from either of the two has no `ok` and carries one error in `issues`,
`NOT-A-VERDICT`. A redirect could lead the application's request to them as
well, and the client reads their answer as no verdict, never as a pass.

Limits to know about:

- A document over 2.9 MB is refused (the host takes a request of 4.5 MB at
  most, and the document travels as base64). The application allows 5 MB, as
  Bolagsverket does, so a document between the two cannot be filed, and the
  application shows it as the validator being unavailable. A report the
  application generates has no images and is some tens of kB.
- An Inline XBRL document that holds no fact at all passes, here as in the
  script: Arelle reads it as one and finds nothing in it to check. An annual
  report the application generates has passed the application's own
  pre-flight before this check. An audit report is the auditor's own file and
  gets only a check of its shape before this one (an `html`, an `ix:header` and
  a schemaRef to the audit report taxonomy), so for that file the only check
  left after this one is Bolagsverket's own `kontrollera`.

## What is kept

Nothing. The document is written to a temporary folder for Arelle to read and
the folder is removed when Arelle is done, also when it fails. The log has one
line per request with the size, the time, the verdict and the number of issues:
never the document, its name or Arelle's messages (they can quote figures).
The token is not passed on to the Arelle process.

## Layout

| Path | What |
| --- | --- |
| `arelle_validator/core.py` | runs Arelle on one document and reads its log into a verdict |
| `arelle_validator/service.py` | the HTTP contract, with no web framework and no host in it |
| `arelle_validator/selftest.py` | the built-in samples (`samples/`: a K2 and a K3 annual report and an audit report, for one made-up company) |
| `api/validate.py` | the host's entry point (Vercel's Python runtime) |
| `serve.py` | the same handler on a local port |
| `assemble.sh` | builds the folder that is deployed |
| `requirements.txt` | Arelle and what it installs, each at an exact version |

## Run it locally

Python 3.12, the version in `.python-version`.

```bash
cd services/arelle-validator
python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt
ARELLE_VALIDATOR_TOKEN=local .venv/bin/python serve.py 8787
```

Point the application at it:

```bash
BOLAGSVERKET_ARELLE_VALIDATOR_URL=http://127.0.0.1:8787/api/validate
BOLAGSVERKET_ARELLE_VALIDATOR_TOKEN=local
```

## Tests

```bash
.venv/bin/python -m unittest discover -s tests -t .
```

`test_service.py`, `test_core.py` and `test_script_parity.py` need no Arelle.
`test_arelle_e2e.py` needs Arelle and Node 24: it validates every sample with
the service and with the unchanged script, does the same with the official K3
example (a K3 document Accounted did not generate), and has the application's
own client read the service's answers. It is skipped
when Arelle is not installed; with `REQUIRE_ARELLE=1`, as in CI
(`.github/workflows/arelle-validator.yml`), a missing Arelle fails the run
instead.

## Deploy

The service is its own project on the host, apart from the application, so the
application's build stays free of Python.

```bash
bash assemble.sh /tmp/arelle-validator   # the service and the taxonomy packages in one folder
cd /tmp/arelle-validator
vercel link                              # once per folder: the validator's project
vercel deploy --prod
```

`assemble.sh` copies the working tree as it is, so deploy from a clean checkout
of `main`.

`assemble.sh` copies the taxonomy packages from
`docs/reference/bokslut/taxonomi/`, their one home, on every run. The function
runs in `arn1` (Stockholm), set in `vercel.json`. The host serves `public/` as
files and nothing else, so the bundle (the source and the packages) is not
downloadable: only `/api/validate` answers.

`"fluid": false` in `vercel.json` gives every validation an instance of its
own. Arelle uses a whole CPU for the whole run, and with the host's default
(several requests share one instance) three validations at the same moment
took 43 to 50 seconds each and one ran out of time; with it off, five at the
same moment take 16 to 20 seconds each.

Configuration, on the validator's project:

| Variable | What |
| --- | --- |
| `ARELLE_VALIDATOR_TOKEN` | the token callers must send. Without it the service refuses every validation. Store it as a secret. |
| `ARELLE_TIMEOUT_SECONDS` | optional; how long Arelle may take on one document (default 50, under the application's 60) |

And on the application: `BOLAGSVERKET_ARELLE_VALIDATOR_URL` (the full address,
ending in `/api/validate`) and `BOLAGSVERKET_ARELLE_VALIDATOR_TOKEN` (the same
token). To change the token, set the new value on both projects, then deploy
the validator and the application again. A variable reaches a function at its
next deployment, so from the first of the two deployments until the second is
done every validation is refused, and filing is blocked.

After a deployment, `GET /api/validate?health=1` must answer 200,
`GET /api/validate?deep=1` with the token must answer 200 with the three good
samples (`good`, `k3-good`, `audit-report-good`) `passed`, the ten broken
ones `failed`, and in `validator_version` the `SERVICE_VERSION` of the commit
deployed (`arelle_validator/__init__.py`), and `GET /api/validate` and
`GET /requirements.txt` must answer 405 and 404.

One validation takes about 6 seconds on a laptop and about 16 on the host,
also when several run at the same moment.

## Upgrading Arelle or a taxonomy package

1. Change the script (`scripts/validate-ixbrl.mjs`) if the rule changes, and
   `core.py` to match. Then raise `SERVICE_VERSION` in
   `arelle_validator/__init__.py`, and `VALIDATOR_SERVICE_VERSION` in
   `src/lib/bokslut/ixbrl/validate/arelle-probe.ts` with it (a test holds the
   two together): from the application's deployment until the validator's,
   the alarm job reports the validator as `outdated`.
2. For Arelle: install the new `arelle-release` in an empty Python 3.12
   environment and write the frozen versions to `requirements.txt`.
3. For a taxonomy package: add it under `docs/reference/bokslut/taxonomi/` and
   name it in the script and in `core.py`. Neither of today's packages has
   formula assertions. If a new one does, add
   `--formulaUnmessagedUnsatisfiedAsser` to the arguments: without it Arelle
   says nothing about a broken assertion that has no message of its own.
4. Run the tests with `REQUIRE_ARELLE=1`. A new Arelle can word or level a
   message differently, and the broken samples are what notices: each must
   still fail for its own reason.
5. Deploy, then run the `deep=1` check.

## Licences

Arelle is Apache-2.0. What it installs is MIT, BSD, Apache-2.0, PSF-2.0,
MIT-CMU (Pillow) or MPL-2.0 (certifi). None of it is part of the application:
it is installed in this service only.
