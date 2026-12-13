"""The HTTP face of the validator, free of any web framework or host.

The contract is the one src/lib/bokslut/ixbrl/validate/arelle-client.ts already
speaks:

    POST  {"filename": "...", "content_base64": "..."}   Authorization: Bearer <token>
    200   {"ok": bool, "validator_version": str, "issues": [{"code", "severity", "message"}]}

Anything but a 200 makes the application treat the validator as unavailable,
which blocks the filing. So a verdict is only ever a 200, and every way of not
reaching one is something else: the service never answers "passed" by default.

The application's client reads a pass only from `ok: true`, and a 200 without an
`ok` as no verdict. The service does not lean on that: the address the client
posts to answers a 200 to nothing but a validation. A GET of it is a 405, and the
two checks of the instance itself are asked for by name (`?health=1`, `?deep=1`).
A redirect in front of the service turns the application's POST into a GET, and
must never read as a verdict; a redirect can also name one of the two checks, so
their 200 has no `ok` and carries an error that says what it is (NOT_A_VERDICT).

Nothing about a document is kept or logged: not its bytes, not its name, not
Arelle's messages (they can quote figures). A log line carries sizes, timings and
counts only.
"""

from __future__ import annotations

import base64
import binascii
import hmac
import json
import os
import sys
import time
from typing import Callable, Mapping
from urllib.parse import parse_qs, urlsplit

from . import core, selftest

MAX_BODY_BYTES = 4_000_000  # the host refuses a request above 4.5 MB itself
MAX_DOCUMENT_BYTES = 2_900_000
TOKEN_VARIABLE = "ARELLE_VALIDATOR_TOKEN"

# In every 200 that is not the verdict on a document (see the top of this file).
NOT_A_VERDICT = [
    {
        "code": "NOT-A-VERDICT",
        "severity": "error",
        "message": "This is the validator's check of itself, not the validation of a document.",
    }
]

Response = tuple[int, dict]
Validate = Callable[[bytes, str | None], core.Verdict]


def _header(headers: Mapping[str, str], name: str) -> str:
    value = headers.get(name)
    if value is None:
        wanted = name.lower()
        value = next((v for k, v in headers.items() if k.lower() == wanted), "")
    return value or ""


def _log(event: str, **fields) -> None:
    print(json.dumps({"event": event, **fields}), file=sys.stderr, flush=True)


def _authorized(headers: Mapping[str, str], env: Mapping[str, str]) -> Response | None:
    """None when the caller holds the token, else the refusal."""
    token = env.get(TOKEN_VARIABLE, "")
    if not token:
        # No token configured means nobody may validate. Never an open door.
        return 503, {"error": "TOKEN-NOT-SET"}
    given = _header(headers, "Authorization")
    if not hmac.compare_digest(given.encode("utf-8"), f"Bearer {token}".encode("utf-8")):
        return 401, {"error": "UNAUTHORIZED"}
    return None


def _health(env: Mapping[str, str]) -> Response:
    missing = core.missing_parts()
    if not env.get(TOKEN_VARIABLE):
        missing.append("TOKEN-NOT-SET")
    if missing:
        return 503, {"status": "unavailable", "missing": missing}
    return 200, {"status": "ok", "validator_version": core.validator_version(), "issues": NOT_A_VERDICT}


def _instance_check(validate: Validate) -> Response:
    """Validate the built-in samples: the good one must pass and each broken one must not."""
    samples = selftest.samples()
    results: dict[str, str] = {}
    wrong: list[str] = []
    started = time.monotonic()
    for name in selftest.INSTANCE_CHECK:
        document, must_pass = samples[name]
        try:
            verdict = validate(document, f"{name}.xhtml")
            results[name] = "passed" if verdict.ok else "failed"
        except core.ValidatorUnavailable as error:
            results[name] = f"unavailable:{error.code}"
        if results[name] != ("passed" if must_pass else "failed"):
            wrong.append(name)
    seconds = round(time.monotonic() - started, 1)
    _log("instance-check", results=results, seconds=seconds)
    # The version names the rule this instance runs: the application's alarm job
    # (arelle-probe.ts) holds it to the one the application was built with.
    body = {
        "status": "unavailable" if wrong else "ok",
        "samples": results,
        "seconds": seconds,
        "validator_version": core.validator_version(),
    }
    return (503, body) if wrong else (200, {**body, "issues": NOT_A_VERDICT})


def _validate(read_body: Callable[[int], bytes], headers: Mapping[str, str], validate: Validate) -> Response:
    try:
        length = int(_header(headers, "Content-Length") or "0")
    except ValueError:
        return 400, {"error": "BAD-CONTENT-LENGTH"}
    if length <= 0:
        return 400, {"error": "EMPTY-BODY"}
    if length > MAX_BODY_BYTES:
        return 413, {"error": "BODY-TOO-LARGE"}
    try:
        payload = json.loads(read_body(length))
    except (ValueError, RecursionError):
        return 400, {"error": "BODY-NOT-JSON"}
    if not isinstance(payload, dict):
        return 400, {"error": "BODY-NOT-AN-OBJECT"}
    content = payload.get("content_base64")
    filename = payload.get("filename")
    if not isinstance(content, str) or not content:
        return 400, {"error": "CONTENT-MISSING"}
    if filename is not None and not isinstance(filename, str):
        return 400, {"error": "FILENAME-NOT-TEXT"}
    try:
        document = base64.b64decode(content, validate=True)
    except (binascii.Error, ValueError):
        return 400, {"error": "CONTENT-NOT-BASE64"}
    if not document:
        return 400, {"error": "CONTENT-MISSING"}
    if len(document) > MAX_DOCUMENT_BYTES:
        return 413, {"error": "DOCUMENT-TOO-LARGE"}

    started = time.monotonic()
    try:
        verdict = validate(document, filename)
    except core.ValidatorUnavailable as error:
        _log("validate", bytes=len(document), ms=round((time.monotonic() - started) * 1000), unavailable=error.code)
        return 503, {"error": error.code, "message": str(error)}
    _log(
        "validate",
        bytes=len(document),
        ms=round((time.monotonic() - started) * 1000),
        ok=verdict.ok,
        errors=sum(1 for issue in verdict.issues if issue.severity == "error"),
        warnings=sum(1 for issue in verdict.issues if issue.severity != "error"),
        validator_version=verdict.validator_version,
    )
    return 200, verdict.as_json()


def handle(
    method: str,
    target: str,
    headers: Mapping[str, str],
    read_body: Callable[[int], bytes],
    *,
    env: Mapping[str, str] | None = None,
    validate: Validate | None = None,
) -> Response:
    """Answer one request. `target` is the request path with its query."""
    env = os.environ if env is None else env
    validate = core.validate_document if validate is None else validate
    try:
        return _route(method.upper(), target, headers, read_body, env, validate)
    except Exception as error:  # noqa: BLE001 (whatever went wrong, it is not a verdict)
        # The kind of error only: its text can hold the document's name.
        _log("failed", kind=type(error).__name__)
        return 503, {"error": "VALIDATOR-ERROR"}


def _route(
    method: str,
    target: str,
    headers: Mapping[str, str],
    read_body: Callable[[int], bytes],
    env: Mapping[str, str],
    validate: Validate,
) -> Response:
    if method in ("GET", "HEAD"):
        query = parse_qs(urlsplit(target).query)
        if query.get("health") == ["1"]:
            return _health(env)
        if query.get("deep") == ["1"]:
            return _authorized(headers, env) or _instance_check(validate)
        # The address itself: only a POST is answered there (see the top of this file).
        return 405, {"error": "METHOD-NOT-ALLOWED"}
    if method == "POST":
        return _authorized(headers, env) or _validate(read_body, headers, validate)
    return 405, {"error": "METHOD-NOT-ALLOWED"}
