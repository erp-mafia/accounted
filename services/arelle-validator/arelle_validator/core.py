"""Run Arelle on one iXBRL document and read its log into a verdict.

The home of this check is scripts/validate-ixbrl.mjs (`npm run validate:ixbrl`).
Everything marked "as the script" below is a copy of that file's rule, and
tests/test_script_parity.py fails when the two differ. Change the script first,
then this file.

Two things differ from the script on purpose (tests/test_arelle_e2e.py compares
the two on every sample):

- Arelle runs offline. It carries the XBRL and Inline XBRL schemas itself and the
  taxonomy package carries the rest, so nothing is fetched while a filing waits
  and no outside site can slow or stop a validation. The one verdict it can
  change is the strict way: a document that points at a schema outside the
  package fails here, where the script would go and fetch it.
- Every run gets its own empty configuration and cache folder, so one company's
  document can leave nothing behind for the next.
"""

from __future__ import annotations

import dataclasses
import importlib.metadata
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from . import SERVICE_VERSION

# --- as the script -----------------------------------------------------------

LOG_FORMAT = "[%(levelname)s] [%(messageCode)s] %(message)s"
K2_PACKAGE = "taxonomi-paket-2024-09-12_rev20250312.zip"
K3_PACKAGE = "taxonomi-paket-2026-08-31.zip"
K3_SCHEMA_REF = re.compile(r"xbrl\.taxonomier\.se\/se\/fr\/gaap\/k3\/")

ERROR_LINE = re.compile(r"^\[(ERROR|CRITICAL|ERROR-SEMANTIC|ASSERTION-NOT-SATISFIED)\]")
DUPLICATE_FACTS_LINE = re.compile(r"^\[[A-Z-]+\] \[arelle:duplicateFacts\]")
INCONSISTENCY_LINE = re.compile(r"^\[INCONSISTENCY\]")

# Refused before Arelle runs, because Arelle would check the file in part or not at
# all and log nothing: the code, the pattern that finds it in the document read one
# byte to one character (latin1), and what is wrong. The script says why each.
REFUSED_BEFORE_ARELLE = (
    (
        "ZIP-ARCHIVE",
        re.compile(r"PK\x05\x06"),
        "The file holds a zip archive end record: Arelle would read the archive and check no document in it.",
    ),
    (
        "NOT-PLAIN-XHTML",
        re.compile(
            r"""^(?!(?:\xEF\xBB\xBF)?(?:[ \t\r\n]|<\?(?:[^?]|\?(?!>))*\?>|<!--(?:[^-]|-(?!->))*-->|<!DOCTYPE(?:[^"'<>[]|"[^"]*"|'[^']*')*>)*<(?:[^ \t\r\n<>/:="'!?]+:)?html[ \t\r\n/>])"""
        ),
        "The file does not open as plain XHTML (an html root after at most an XML declaration, comments, "
        "processing instructions and a doctype without an internal subset): Arelle would not check it in full.",
    ),
    (
        "ENCODING-NOT-UTF8",
        re.compile(r"""^[\s\S]{0,119}?encoding=['"](?![Uu][Tt][Ff]-?8['"])"""),
        "The file names an encoding other than UTF-8 near its start: Arelle would decode it with that encoding, "
        "and Bolagsverket takes UTF-8 only.",
    ),
    (
        "INLINE-TARGET",
        re.compile(
            r"""<(?:[^ \t\r\n<>/:="'!?]+:)?(?:fraction|nonFraction|nonNumeric|references|tuple)(?=[ \t\r\n])(?:[^<>"']|"[^<"]*"|'[^<']*')*[ \t\r\n]target[ \t\r\n]*="""
        ),
        "An Inline XBRL element has a target attribute: Arelle checks only the facts without one.",
    ),
)


def arelle_arguments(file_path: str, package_path: str) -> list[str]:
    return [
        "--file",
        file_path,
        "--packages",
        package_path,
        "--validate",
        "--requireInlineXbrl",
        "--validateDuplicateFacts",
        "inconsistent",
        "--calc",
        "c11r",
        "--logLevel",
        "warning",
        "--logFormat",
        LOG_FORMAT,
    ]


# --- the service's own -------------------------------------------------------

OFFLINE_ARGUMENTS = ["--internetConnectivity", "offline"]
DEFAULT_TIMEOUT_SECONDS = 50  # under the application's 60 second wait
MAX_ISSUES = 200
MAX_MESSAGE_LENGTH = 2_000
MAX_NAME_LENGTH = 100
# Arelle's word for "the package I was given cannot be used". The package is the
# instance's own, never the document's, so this is a broken instance, not a verdict.
PACKAGE_NOT_LOADED = "arelle:packageLoadingError"
ISSUE_LINE = re.compile(r"^\[([A-Z-]+)\] \[([^\]]*)\] ?(.*)$")
SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]")

_SERVICE_ROOT = Path(__file__).resolve().parent.parent
_REPO_TAXONOMY_DIR = _SERVICE_ROOT.parent.parent / "docs" / "reference" / "bokslut" / "taxonomi"


class ValidatorUnavailable(Exception):
    """The check could not be run. Never a verdict on the document."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclasses.dataclass(frozen=True)
class Issue:
    code: str
    severity: str  # 'error' | 'warning'
    message: str


@dataclasses.dataclass(frozen=True)
class Verdict:
    ok: bool
    validator_version: str
    issues: list[Issue]

    def as_json(self) -> dict:
        return {
            "ok": self.ok,
            "validator_version": self.validator_version,
            "issues": [dataclasses.asdict(issue) for issue in self.issues],
        }


def taxonomy_dir() -> Path:
    """Where the taxonomy packages are: the deployed bundle's copy, else the repository's."""
    configured = os.environ.get("ARELLE_TAXONOMY_DIR")
    if configured:
        # Arelle runs in a folder of its own: a relative path would point somewhere else there.
        return Path(configured).resolve()
    bundled = _SERVICE_ROOT / "taxonomy"
    return bundled if bundled.is_dir() else _REPO_TAXONOMY_DIR


def package_for(document: bytes) -> Path:
    """As the script: a K3 document validates against the K3 package, anything else against K2's."""
    text = document.decode("utf-8", errors="replace")
    name = K3_PACKAGE if K3_SCHEMA_REF.search(text) else K2_PACKAGE
    return taxonomy_dir() / name


def arelle_version() -> str | None:
    try:
        return importlib.metadata.version("arelle-release")
    except importlib.metadata.PackageNotFoundError:
        return None


def validator_version(package: Path | None = None) -> str:
    parts = [f"arelle {arelle_version() or 'missing'}", f"service {SERVICE_VERSION}"]
    if package is not None:
        parts.append(package.name)
    return "; ".join(parts)


def missing_parts() -> list[str]:
    """What stops this instance from validating at all, as codes. Empty when ready."""
    missing = []
    if arelle_version() is None:
        missing.append("ARELLE-MISSING")
    for name in (K2_PACKAGE, K3_PACKAGE):
        package = taxonomy_dir() / name
        if not package.is_file():
            missing.append(f"TAXONOMY-MISSING:{name}")
        elif not zipfile.is_zipfile(package):
            missing.append(f"TAXONOMY-UNREADABLE:{name}")
    return missing


def timeout_seconds() -> float:
    """How long Arelle may take on one document. A setting that is no number is not used."""
    try:
        seconds = float(os.environ.get("ARELLE_TIMEOUT_SECONDS") or DEFAULT_TIMEOUT_SECONDS)
    except ValueError:
        return DEFAULT_TIMEOUT_SECONDS
    return seconds if seconds > 0 else DEFAULT_TIMEOUT_SECONDS


def safe_filename(name: str | None) -> str:
    """The name Arelle's messages call the document by. Never a path."""
    base = SAFE_NAME.sub("_", (name or "").replace("\\", "/").rsplit("/", 1)[-1]).lstrip(".")
    stem, dot, extension = base.rpartition(".")
    if not dot or extension.lower() not in ("xhtml", "html", "htm"):
        stem, extension = base, "xhtml"
    # Cut, so that a long name can never be one the file system refuses.
    stem = stem[:MAX_NAME_LENGTH].strip(".") or "arsredovisning"
    return f"{stem}.{extension}"


def read_log(output: str, *folders: str) -> list[Issue]:
    """Arelle's log as issues, with the server's own `folders` taken out of the messages.

    A line that opens no new message continues the one before it.
    """
    issues: list[Issue] = []
    for line in output.split("\n"):
        for folder in folders:
            line = line.replace(folder + os.sep, "").replace(folder, "")
        # As the script: these three fail a document, every other message passes.
        # It judges a line by how it starts, so a blocking line counts in any shape.
        blocking = bool(ERROR_LINE.match(line) or DUPLICATE_FACTS_LINE.match(line) or INCONSISTENCY_LINE.match(line))
        match = ISSUE_LINE.match(line)
        if match:
            _level, code, message = match.groups()
            issues.append(Issue(code.strip() or "ARELLE", "error" if blocking else "warning", message.strip()))
        elif blocking:
            issues.append(Issue("ARELLE", "error", line.strip()))
        elif line.strip() and issues and len(issues[-1].message) < MAX_MESSAGE_LENGTH:
            # A message is cut at that length below: past it there is nothing to add, and
            # a message of very many lines would be copied once for each of them.
            last = issues[-1]
            issues[-1] = dataclasses.replace(last, message=f"{last.message}\n{line.rstrip()}")
    return [
        dataclasses.replace(issue, message=issue.message[:MAX_MESSAGE_LENGTH])
        for issue in _errors_first(issues)[:MAX_ISSUES]
    ]


def _errors_first(issues: list[Issue]) -> list[Issue]:
    """So that a cut at MAX_ISSUES can never drop the reason a document fails."""
    return [i for i in issues if i.severity == "error"] + [i for i in issues if i.severity != "error"]


def run_arelle(arguments: list[str], workdir: str, timeout: float) -> subprocess.CompletedProcess:
    """One Arelle process per document: nothing is shared between two validations."""
    env = {
        "PATH": os.environ.get("PATH", ""),
        "LANG": "C.UTF-8",
        "PYTHONIOENCODING": "utf-8",
        "PYTHONDONTWRITEBYTECODE": "1",
        # The interpreter that serves the request also runs Arelle, with the same packages.
        "PYTHONPATH": os.pathsep.join(path for path in sys.path if path),
        # Arelle's configuration and cache: empty, and gone with the working folder.
        "XDG_CONFIG_HOME": os.path.join(workdir, "config"),
        "HOME": workdir,
        "TMPDIR": workdir,
    }
    return subprocess.run(
        [sys.executable, "-m", "arelle.CntlrCmdLine", *arguments],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=env,
        cwd=workdir,
        check=False,
    )


def validate_document(document: bytes, filename: str | None = None, *, timeout: float | None = None) -> Verdict:
    """Validate the exact bytes given. Raises ValidatorUnavailable when no verdict can be reached."""
    missing = missing_parts()
    if missing:
        raise ValidatorUnavailable(missing[0], "The validator is not complete on this instance.")
    # As the script: refused before Arelle runs, with no taxonomy package involved.
    markup = document.decode("latin-1")
    refused = [Issue(code, "error", message) for code, pattern, message in REFUSED_BEFORE_ARELLE if pattern.search(markup)]
    if refused:
        return Verdict(ok=False, validator_version=validator_version(), issues=refused)
    package = package_for(document)
    if timeout is None:
        timeout = timeout_seconds()

    # The real path, so that the folder Arelle names in a message is the one taken out of it.
    workdir = os.path.realpath(tempfile.mkdtemp(prefix="arelle-"))
    try:
        file_path = os.path.join(workdir, safe_filename(filename))
        with open(file_path, "wb") as handle:
            handle.write(document)
        arguments = [*arelle_arguments(file_path, str(package)), *OFFLINE_ARGUMENTS]
        try:
            run = run_arelle(arguments, workdir, timeout)
        except subprocess.TimeoutExpired as error:
            raise ValidatorUnavailable("ARELLE-TIMEOUT", f"Arelle gave no answer in {timeout:.0f} seconds.") from error
        except OSError as error:
            raise ValidatorUnavailable("ARELLE-NOT-STARTED", "Arelle could not be started.") from error

        # As the script: its stdout, then its stderr.
        issues = read_log(f"{run.stdout or ''}{run.stderr or ''}", workdir, str(package.parent))
        if any(issue.code == PACKAGE_NOT_LOADED for issue in issues):
            raise ValidatorUnavailable("TAXONOMY-NOT-LOADED", f"Arelle could not load {package.name}.")
        blocking = any(issue.severity == "error" for issue in issues)
        if run.returncode != 0 and not blocking:
            # Arelle exits 0 whatever it finds in a document. Anything else with no
            # error to show is a broken run, and a broken run is not a verdict.
            raise ValidatorUnavailable("ARELLE-EXIT", f"Arelle stopped with exit code {run.returncode}.")
        return Verdict(ok=not blocking, validator_version=validator_version(package), issues=issues)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
