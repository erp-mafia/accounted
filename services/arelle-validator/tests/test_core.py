"""Reading Arelle's log and running it safely, with Arelle itself replaced. Needs no Arelle."""

import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from arelle_validator import core

LOG = "\n".join(
    [
        "[WARNING] [ix11.12.1.2:missingResources] Ingen revisionsberättelse.",
        "[ERROR] [xbrl:schemaImportMissing] Concept se-gen-base:KassaBankFinnsInte is not defined - rapport.xhtml 12",
        "[INCONSISTENCY] [calc11e:inconsistentCalculationUsingRounding] Calculation inconsistent for Tillgangar",
        "  sum 3 307 500, total 3 306 500",
        "[WARNING] [arelle:duplicateFacts] Duplicate fact set se-gen-base:Nettoomsattning",
        "[CRITICAL] [exception] Arelle stopped reading the document",
        "",
    ]
)

# Arelle's levels from a warning up, by what a message on them does to a document.
LEVELS = {
    "warning": ("WARNING", "WARNING-SEMANTIC", "ASSERTION-SATISFIED"),
    "error": ("INCONSISTENCY", "ERROR-SEMANTIC", "ASSERTION-NOT-SATISFIED", "ERROR", "CRITICAL"),
}


AUDIT_REPORT = (Path(core.__file__).resolve().parent / "samples" / "audit-report-sample.xhtml").read_text(encoding="utf-8")


def _swap(text: str, old: str, new: str) -> str:
    if text.count(old) != 1:
        raise AssertionError(f"The audit report sample changed: {old!r} is not in it once.")
    return text.replace(old, new, 1)


def shapes_arelle_checks_in_full(report: str = AUDIT_REPORT) -> dict[str, bytes]:
    """The audit report sample (or `report`, a copy of it) written in other ways that Arelle still checks in full.

    None may be refused before Arelle runs. tests/test_arelle_e2e.py has Arelle and the
    script pass each, and fail each written from the broken copy, so each is a shape
    Arelle reads as one Inline XBRL document and checks.
    """
    declaration, _, rest = report.partition("\n")
    root = '<html xmlns="http://www.w3.org/1999/xhtml"'
    ix = ' xmlns:ix="http://www.xbrl.org/2013/inlineXBRL"'
    xhtml_doctype = (
        '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">'
    )
    shapes = {
        "byte-order-mark": "\ufeff" + report,
        "crlf": report.replace("\n", "\r\n"),
        "no-declaration": rest,
        "html5-doctype": f"{declaration}\n<!DOCTYPE html>\n{rest}",
        "xhtml-doctype": f"{declaration}\n{xhtml_doctype}\n{rest}",
        "comment-and-pi-first": f'{declaration}\n<!-- a > b -->\n<?xml-stylesheet type="text/css" href="x.css"?>\n{rest}',
        "root-prefixed": _swap(
            _swap(report, root, '<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="http://www.w3.org/1999/xhtml"'),
            "</html>",
            "</h:html>",
        ),
        "ix-another-prefix": _swap(report, ix, ix.replace("xmlns:ix", "xmlns:inl"))
        .replace("<ix:", "<inl:")
        .replace("</ix:", "</inl:"),
        "ix-declared-on-body": _swap(_swap(report, ix, ""), "<body>", f"<body{ix}>"),
    }
    if not declaration.startswith("<?xml") or not rest.startswith("<html "):
        raise AssertionError("The audit report sample no longer opens with its declaration and then its root.")
    return {name: text.encode("utf-8") for name, text in shapes.items()}


def target_given_by_the_doctype() -> bytes:
    """The audit report with a wrong fact that gets its target from the doctype, not from its own tag.

    The internal subset gives every nonNumeric and references element of the prefix `hidden`
    (also the Inline XBRL namespace) a target by default, so the file shows no target at all.
    """
    fact = '<ix:nonNumeric name="se-ar-base:Mottagare" contextRef="period0">Till bolagsstämman</ix:nonNumeric>'
    start = AUDIT_REPORT.index("<ix:references>")
    references = AUDIT_REPORT[start : AUDIT_REPORT.index("</ix:references>", start) + len("</ix:references>")]
    hidden = references.replace("ix:references", "hidden:references")
    text = _swap(AUDIT_REPORT, references, references + hidden)
    text = _swap(text, fact, fact.replace("ix:nonNumeric", "hidden:nonNumeric").replace("Mottagare", "MottagareFinnsInte"))
    ix = 'xmlns:ix="http://www.xbrl.org/2013/inlineXBRL"'
    text = _swap(text, ix, f'{ix} xmlns:hidden="http://www.xbrl.org/2013/inlineXBRL"')
    declaration, _, rest = text.partition("\n")
    subset = (
        '<!DOCTYPE html [<!ATTLIST hidden:nonNumeric target CDATA "rev">'
        '<!ATTLIST hidden:references target CDATA "rev">]>'
    )
    return f"{declaration}\n{subset}\n{rest}".encode("utf-8")


def refused_codes(document: bytes) -> list[str]:
    markup = document.decode("latin-1")
    return [code for code, pattern, _ in core.REFUSED_BEFORE_ARELLE if pattern.search(markup)]


def completed(stdout="", stderr="", returncode=0):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


def ready():
    """The instance has Arelle and both packages, without either being installed."""
    return mock.patch.object(core, "missing_parts", return_value=[])


class ReadingTheLog(unittest.TestCase):
    def test_what_fails_a_document_and_what_does_not(self):
        issues = core.read_log(LOG)
        by_code = {issue.code: issue.severity for issue in issues}
        self.assertEqual(
            by_code,
            {
                "ix11.12.1.2:missingResources": "warning",
                "xbrl:schemaImportMissing": "error",
                "calc11e:inconsistentCalculationUsingRounding": "error",
                "arelle:duplicateFacts": "error",
                "exception": "error",
            },
        )

    def test_each_level_arelle_logs_is_decided(self):
        """Every level from a warning up, as Arelle registers them (tests/test_arelle_e2e.py compares)."""
        for severity, levels in LEVELS.items():
            for level in levels:
                with self.subTest(level=level):
                    issues = core.read_log(f"[{level}] [some:code] a message\n")
                    self.assertEqual([(i.code, i.severity) for i in issues], [("some:code", severity)])

    def test_errors_come_first(self):
        severities = [issue.severity for issue in core.read_log(LOG)]
        self.assertEqual(severities, ["error", "error", "error", "error", "warning"])

    def test_a_line_that_opens_no_message_continues_the_one_before(self):
        issue = next(i for i in core.read_log(LOG) if i.code.startswith("calc11e"))
        self.assertEqual(issue.message, "Calculation inconsistent for Tillgangar\n  sum 3 307 500, total 3 306 500")

    def test_text_before_the_first_message_is_no_issue(self):
        self.assertEqual(core.read_log("some notice\nanother line\n"), [])

    def test_an_empty_log_has_no_issues(self):
        self.assertEqual(core.read_log(""), [])

    def test_the_working_folder_is_taken_out_of_messages(self):
        log = "[ERROR] [xmlSchema:syntax] bad element - /tmp/arelle-abc/rapport.xhtml 3\n"
        self.assertEqual(core.read_log(log, "/tmp/arelle-abc")[0].message, "bad element - rapport.xhtml 3")

    def test_every_folder_of_the_server_is_taken_out(self):
        log = "[WARNING] [w] /srv/taxonomy/paket.zip read for /tmp/arelle-abc/rapport.xhtml\n"
        message = core.read_log(log, "/tmp/arelle-abc", "/srv/taxonomy")[0].message
        self.assertEqual(message, "paket.zip read for rapport.xhtml")

    def test_an_error_line_after_a_warning_is_its_own_message(self):
        issues = core.read_log("[WARNING] [w] first\n[ERROR] quoted from the document\n")
        self.assertEqual([(i.code, i.severity) for i in issues], [("ARELLE", "error"), ("w", "warning")])

    def test_a_cut_never_drops_the_reason_a_document_fails(self):
        log = "\n".join(["[WARNING] [w] x"] * (core.MAX_ISSUES + 50) + ["[ERROR] [e] the reason"])
        issues = core.read_log(log)
        self.assertEqual(len(issues), core.MAX_ISSUES)
        self.assertEqual((issues[0].code, issues[0].severity), ("e", "error"))

    def test_a_long_message_is_cut(self):
        issue = core.read_log(f"[ERROR] [e] {'x' * 5_000}")[0]
        self.assertEqual(len(issue.message), core.MAX_MESSAGE_LENGTH)

    def test_a_message_of_very_many_lines_stops_growing_at_the_cut(self):
        lines = ["[WARNING] [some:code] a long message"] + ["x" * 99] * 5_000 + ["[ERROR] [bad:thing] after it"]
        with mock.patch.object(core.dataclasses, "replace", wraps=core.dataclasses.replace) as replace:
            issues = core.read_log("\n".join(lines))
        grown = [len(call.kwargs["message"]) for call in replace.call_args_list]
        self.assertLessEqual(max(grown), core.MAX_MESSAGE_LENGTH + 100)
        self.assertLess(len(grown), 100)
        # The line that fails the document comes after all of them, and still counts.
        self.assertEqual([(issue.code, issue.severity) for issue in issues][0], ("bad:thing", "error"))
        self.assertEqual(len(issues[1].message), core.MAX_MESSAGE_LENGTH)

    def test_a_message_without_a_code(self):
        self.assertEqual(core.read_log("[ERROR] [] nameless")[0].code, "ARELLE")

    def test_a_blocking_line_in_another_shape_still_fails_the_document(self):
        # The script counts a line by how it starts, whatever follows. So does this.
        for line in (
            "[ERROR] no code at all",
            "[CRITICAL]",
            "[CRITICAL]: out of memory",
            "[INCONSISTENCY] sums",
            "[INCONSISTENCY]\tsums",
            "[ERROR][glued] text",
            "[ERROR] [unclosed",
        ):
            with self.subTest(line=line):
                issues = core.read_log(f"[WARNING] [w] before\n{line}\n")
                self.assertEqual([(i.code, i.severity) for i in issues], [("ARELLE", "error"), ("w", "warning")])
                self.assertEqual(issues[0].message, line)


class Filenames(unittest.TestCase):
    def test_never_a_path(self):
        self.assertEqual(core.safe_filename("../../etc/passwd"), "passwd.xhtml")
        self.assertEqual(core.safe_filename("C:\\Users\\x\\rapport.xhtml"), "rapport.xhtml")
        self.assertEqual(core.safe_filename("/abs/arsredovisning.xhtml"), "arsredovisning.xhtml")

    def test_only_plain_characters(self):
        self.assertEqual(core.safe_filename("års redovisning (1).xhtml"), "_rs_redovisning__1_.xhtml")

    def test_a_missing_or_empty_name(self):
        for name in (None, "", "/", "..."):
            self.assertEqual(core.safe_filename(name), "arsredovisning.xhtml", name)

    def test_a_long_name_is_cut_to_one_the_file_system_takes(self):
        for name in ("a" * 5_000, f"{'b' * 5_000}.xhtml", f"{'c' * 5_000}.HTML", "." * 400 + "xhtml"):
            safe = core.safe_filename(name)
            self.assertLessEqual(len(safe.encode("utf-8")), 255, name[:20])
            self.assertTrue(safe.lower().endswith((".xhtml", ".html")), safe)
            self.assertFalse(safe.startswith("."), safe)

    def test_always_a_document_extension(self):
        self.assertEqual(core.safe_filename("rapport"), "rapport.xhtml")
        self.assertEqual(core.safe_filename("rapport.exe"), "rapport.exe.xhtml")
        self.assertEqual(core.safe_filename("rapport.HTML"), "rapport.HTML")


class Packages(unittest.TestCase):
    def test_a_k3_document_takes_the_k3_package(self):
        document = b'<link:schemaRef xlink:href="http://xbrl.taxonomier.se/se/fr/gaap/k3/ab/x.xsd"/>'
        self.assertEqual(core.package_for(document).name, core.K3_PACKAGE)

    def test_anything_else_takes_the_k2_package(self):
        document = b'<link:schemaRef xlink:href="http://xbrl.taxonomier.se/se/fr/gaap/k2-all/ab/x.xsd"/>'
        self.assertEqual(core.package_for(document).name, core.K2_PACKAGE)
        self.assertEqual(core.package_for(b"\xff\xfe not text").name, core.K2_PACKAGE)

    def test_the_packages_come_from_the_repository_when_none_are_bundled(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ARELLE_TAXONOMY_DIR", None)
            directory = core.taxonomy_dir()
        self.assertTrue((directory / core.K2_PACKAGE).is_file(), directory)
        self.assertTrue((directory / core.K3_PACKAGE).is_file(), directory)

    def test_a_relative_folder_is_made_whole(self):
        """Arelle runs in a folder of its own, where a relative path would point somewhere else."""
        with mock.patch.dict(os.environ, {"ARELLE_TAXONOMY_DIR": "some/folder"}):
            self.assertTrue(core.taxonomy_dir().is_absolute())
            self.assertEqual(core.taxonomy_dir(), Path.cwd().resolve() / "some" / "folder")
            self.assertTrue(core.package_for(b"<html/>").is_absolute())

    def test_a_missing_package_is_named(self):
        with tempfile.TemporaryDirectory() as empty, mock.patch.dict(os.environ, {"ARELLE_TAXONOMY_DIR": empty}):
            missing = core.missing_parts()
        self.assertIn(f"TAXONOMY-MISSING:{core.K2_PACKAGE}", missing)
        self.assertIn(f"TAXONOMY-MISSING:{core.K3_PACKAGE}", missing)

    def test_a_package_that_is_no_archive_is_named(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, {"ARELLE_TAXONOMY_DIR": folder}):
            Path(folder, core.K2_PACKAGE).write_bytes(b"")
            Path(folder, core.K3_PACKAGE).write_bytes(b"not an archive")
            missing = core.missing_parts()
        self.assertIn(f"TAXONOMY-UNREADABLE:{core.K2_PACKAGE}", missing)
        self.assertIn(f"TAXONOMY-UNREADABLE:{core.K3_PACKAGE}", missing)


class Timeout(unittest.TestCase):
    def seconds(self, value):
        with mock.patch.dict(os.environ, {"ARELLE_TIMEOUT_SECONDS": value}):
            return core.timeout_seconds()

    def test_the_setting_is_used(self):
        self.assertEqual(self.seconds("20"), 20.0)

    def test_a_setting_that_is_no_number_is_not_used(self):
        for value in ("", "soon", "0", "-5", "nan"):
            self.assertEqual(self.seconds(value), core.DEFAULT_TIMEOUT_SECONDS, value)

    def test_without_the_setting(self):
        with mock.patch.dict(os.environ):
            os.environ.pop("ARELLE_TIMEOUT_SECONDS", None)
            self.assertEqual(core.timeout_seconds(), core.DEFAULT_TIMEOUT_SECONDS)


class RunningArelle(unittest.TestCase):
    def validate(self, run, document=b"<html/>", filename="rapport.xhtml"):
        with ready(), mock.patch.object(core, "run_arelle", side_effect=run) as runner:
            try:
                return core.validate_document(document, filename, timeout=5), runner
            except core.ValidatorUnavailable as error:
                return error, runner

    def test_a_silent_run_passes(self):
        verdict, _ = self.validate(lambda *a: completed())
        self.assertIs(verdict.ok, True)
        self.assertEqual(verdict.issues, [])
        self.assertIn(core.K2_PACKAGE, verdict.validator_version)

    def test_warnings_alone_pass(self):
        verdict, _ = self.validate(lambda *a: completed("[WARNING] [w] a remark\n"))
        self.assertIs(verdict.ok, True)
        self.assertEqual([i.severity for i in verdict.issues], ["warning"])

    def test_each_blocking_message_fails_the_document(self):
        for line in (
            "[ERROR] [e] x",
            "[CRITICAL] [e] x",
            "[ERROR-SEMANTIC] [e] x",
            "[ASSERTION-NOT-SATISFIED] [e] x",
            "[INCONSISTENCY] [calc11e:x] x",
            "[WARNING] [arelle:duplicateFacts] x",
        ):
            verdict, _ = self.validate(lambda *a, line=line: completed(line + "\n"))
            self.assertIs(verdict.ok, False, line)

    def test_messages_on_stderr_count_too(self):
        verdict, _ = self.validate(lambda *a: completed("", "[ERROR] [e] on stderr\n"))
        self.assertIs(verdict.ok, False)

    def test_a_broken_run_with_nothing_to_show_is_not_a_verdict(self):
        error, _ = self.validate(lambda *a: completed("Traceback (most recent call last):\n", returncode=1))
        self.assertIsInstance(error, core.ValidatorUnavailable)
        self.assertEqual(error.code, "ARELLE-EXIT")

    def test_a_broken_run_that_shows_errors_fails_the_document(self):
        verdict, _ = self.validate(lambda *a: completed("[ERROR] [e] x\n", returncode=1))
        self.assertIs(verdict.ok, False)

    def test_no_answer_in_time_is_not_a_verdict(self):
        def slow(*a):
            raise subprocess.TimeoutExpired(cmd="arelle", timeout=5)

        error, _ = self.validate(slow)
        self.assertEqual(error.code, "ARELLE-TIMEOUT")

    def test_an_instance_without_arelle_is_not_a_verdict(self):
        with mock.patch.object(core, "missing_parts", return_value=["ARELLE-MISSING"]):
            with self.assertRaises(core.ValidatorUnavailable) as raised:
                core.validate_document(b"<html/>")
        self.assertEqual(raised.exception.code, "ARELLE-MISSING")

    def test_arelle_gets_the_scripts_arguments_and_runs_offline(self):
        _, runner = self.validate(lambda *a: completed())
        arguments, workdir, timeout = runner.call_args.args
        file_path = os.path.join(workdir, "rapport.xhtml")
        package = str(core.taxonomy_dir() / core.K2_PACKAGE)
        self.assertEqual(arguments, [*core.arelle_arguments(file_path, package), "--internetConnectivity", "offline"])
        self.assertEqual(timeout, 5)

    def test_the_exact_bytes_are_what_arelle_reads(self):
        document = "<html>å</html>".encode("utf-8")
        seen = {}

        def run(arguments, workdir, timeout):
            seen["bytes"] = Path(arguments[1]).read_bytes()
            return completed()

        self.validate(run, document)
        self.assertEqual(seen["bytes"], document)

    def test_nothing_of_the_document_is_left_behind(self):
        for run in (
            lambda *a: completed(),
            lambda *a: completed("[ERROR] [e] x\n"),
            lambda *a: completed("crash", returncode=2),
        ):
            folders = []

            def remember(arguments, workdir, timeout, run=run):
                folders.append(workdir)
                self.assertTrue(os.path.isdir(workdir))
                return run()

            self.validate(remember)
            self.assertEqual(len(folders), 1)
            self.assertFalse(os.path.exists(folders[0]))

    def test_arelle_runs_with_a_configuration_of_its_own(self):
        secrets = {"ARELLE_VALIDATOR_TOKEN": "the-token", "ARELLE_ARGS": "--skipDTS"}
        with mock.patch.dict(os.environ, secrets), mock.patch.object(subprocess, "run", return_value=completed()) as run:
            core.run_arelle(["--version"], "/tmp/arelle-x", 5)
        env = run.call_args.kwargs["env"]
        self.assertEqual(env["XDG_CONFIG_HOME"], os.path.join("/tmp/arelle-x", "config"))
        self.assertEqual(env["HOME"], "/tmp/arelle-x")
        # The service's own secrets never reach the process that reads the document,
        # and nothing in the server's environment can change what Arelle is asked.
        self.assertNotIn("ARELLE_VALIDATOR_TOKEN", env)
        self.assertNotIn("the-token", "".join(env.values()))
        self.assertNotIn("ARELLE_ARGS", env)
        self.assertEqual(run.call_args.args[0][1:3], ["-m", "arelle.CntlrCmdLine"])

    def test_a_package_arelle_cannot_load_is_a_broken_instance_not_a_verdict(self):
        log = (
            "[ERROR] [tpe:invalidDirectoryStructure] Taxonomy package contains 1 top level file(s)\n"
            '[ERROR] [arelle:packageLoadingError] Unable to load package "paket.zip".\n'
            "[ERROR] [ix11.12.1.2:missingReferences] Instance contains no schemaRef\n"
        )
        result, _ = self.validate(lambda *a: completed(log))
        self.assertIsInstance(result, core.ValidatorUnavailable)
        self.assertEqual(result.code, "TAXONOMY-NOT-LOADED")

    def test_the_folder_of_the_packages_is_taken_out_of_messages(self):
        folder = str(core.taxonomy_dir())
        result, _ = self.validate(lambda *a: completed(f"[WARNING] [w] read {folder}{os.sep}{core.K2_PACKAGE}\n"))
        self.assertEqual(result.issues[0].message, f"read {core.K2_PACKAGE}")



class RefusedBeforeArelle(unittest.TestCase):
    """Files Arelle would check in part or not at all, with nothing in its log."""

    HTML = '<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>'
    DECLARATION = '<?xml version="1.0" encoding="utf-8"?>\n'

    def test_each_shape_is_refused_by_its_own_rule(self):
        d, html = self.DECLARATION, self.HTML
        for expected, document in (
            ("ZIP-ARCHIVE", d + html + "PK\x05\x06" + "\x00" * 18),
            ("ZIP-ARCHIVE", d + html + "<!-- PK\x05\x06 -->"),
            ("NOT-PLAIN-XHTML", d + "<rss>" + html + "</rss>"),
            ("NOT-PLAIN-XHTML", d + "<testcase>" + html + "</testcase>"),
            ("NOT-PLAIN-XHTML", d + '<a:rss xmlns:a="x">' + html + "</a:rss>"),
            ("NOT-PLAIN-XHTML", d + '<xhtml xmlns="http://www.w3.org/1999/xhtml"/>'),
            ("NOT-PLAIN-XHTML", "text " + html),
            ("NOT-PLAIN-XHTML", (d.replace("utf-8", "utf-16") + html).encode("utf-16").decode("latin-1")),
            # An html that is not the root, behind what only looks like the end of the prolog.
            ("NOT-PLAIN-XHTML", d + "<!-- <html> --><rss>" + html + "</rss>"),
            ("NOT-PLAIN-XHTML", d + "<?pi <html> ?><rss>" + html + "</rss>"),
            ("NOT-PLAIN-XHTML", d + "<?a?><rss> <?b?>" + html + "</rss>"),
            ("NOT-PLAIN-XHTML", d + '<!DOCTYPE rss SYSTEM "x><html>"><rss>' + html + "</rss>"),
            ("NOT-PLAIN-XHTML", d + '<!DOCTYPE rss [<!ENTITY x "]><html>">]><rss>' + html + "</rss>"),
            ("NOT-PLAIN-XHTML", d + "<!DOCTYPE rss [<!-- ]><html> -->]><rss>" + html + "</rss>"),
            ("NOT-PLAIN-XHTML", d + '<!DOCTYPE rss [<!ATTLIST x y CDATA "]>">]><rss>' + html + "</rss>"),
            # A doctype with an internal subset, whose declarations could give an element attributes.
            ("NOT-PLAIN-XHTML", d + '<!DOCTYPE html [<!ENTITY nbsp "&#160;">]>' + html),
            ("NOT-PLAIN-XHTML", d + '<!DOCTYPE html [<!ATTLIST ix:nonNumeric target CDATA "rev">]>' + html),
            ("NOT-PLAIN-XHTML", d + '<!DOCTYPE html [<!ENTITY % d "&#60;!ATTLIST x target CDATA \'rev\'>"> %d;]>' + html),
            ("NOT-PLAIN-XHTML", d + "<!DOCTYPE html []>" + html),
            # An encoding other than UTF-8 where Arelle looks for one, in the declaration or beside it.
            ("ENCODING-NOT-UTF8", '<?xml version="1.0" encoding="utf-7"?>\n' + html),
            ("ENCODING-NOT-UTF8", "<?xml version='1.0' encoding='UTF-16'?>" + html),
            ("ENCODING-NOT-UTF8", '<?xml version="1.0" encoding="unicode_escape"?>' + html),
            ("ENCODING-NOT-UTF8", '<?xml version="1.0" encoding="ISO-8859-1"?>' + html),
            ("ENCODING-NOT-UTF8", '<?xml version="1.0"?><!-- encoding="utf-7" --><?a ?>\n' + html),
            ("INLINE-TARGET", '<html><ix:nonNumeric target="rev" name="a">1</ix:nonNumeric></html>'),
            ("INLINE-TARGET", '<html><ix:nonFraction\tname="a>b" target = \'\'>1</ix:nonFraction></html>'),
            ("INLINE-TARGET", '<html><inl:fraction a="1"\n  target="rev">1</inl:fraction></html>'),
            ("INLINE-TARGET", '<html><tuple xmlns="http://www.xbrl.org/2013/inlineXBRL" target="rev"/></html>'),
            ("INLINE-TARGET", '<html><\u00e4:references target="rev"/></html>'.encode("utf-8").decode("latin-1")),
        ):
            with self.subTest(document=document[:80]):
                self.assertEqual(refused_codes(document.encode("latin-1")), [expected])

    def test_a_target_given_by_the_doctype_is_refused(self):
        self.assertEqual(refused_codes(target_given_by_the_doctype()), ["NOT-PLAIN-XHTML"])

    def test_what_arelle_checks_in_full_is_not_refused(self):
        documents = shapes_arelle_checks_in_full()
        documents["audit-report-sample"] = AUDIT_REPORT.encode("utf-8")
        for path in (Path(core.__file__).resolve().parent / "samples").glob("*.xhtml"):
            documents[path.name] = path.read_bytes()
        for path in (core._REPO_TAXONOMY_DIR.parent / "exempel").glob("*/*.xhtml"):
            documents[str(path)] = path.read_bytes()
        for name, document in documents.items():
            with self.subTest(name=name):
                self.assertEqual(refused_codes(document), [])

    def test_what_only_looks_like_a_target_a_zip_or_another_encoding_is_not_refused(self):
        for document in (
            '<?xml version="1.0" encoding="UTF-8"?>' + self.HTML,
            "<?xml version='1.0' encoding='utf-8' standalone='yes'?>" + self.HTML,
            '<?xml version="1.0" encoding="UTF8"?>' + self.HTML,
            # Past the first 120 bytes, where Arelle no longer looks.
            self.DECLARATION + " " * 120 + '<!-- encoding="utf-7" -->' + self.HTML,
            '<html><a href="x" target="_blank">x</a><form target="f"/></html>',
            '<html><ix:nonNumeric name="target=x" format=\'a target="b"\'>x</ix:nonNumeric></html>',
            '<html><ix:nonNumeric xtarget="x" p:target="y" target-z="z">x</ix:nonNumeric></html>',
            '<html><ix:header target="x"/>PK and PK\x05 apart</html>',
        ):
            with self.subTest(document=document):
                self.assertEqual(refused_codes(document.encode("latin-1")), [])

    def test_the_encoding_is_looked_for_in_the_first_120_bytes(self):
        """As far as Arelle looks for it (tests/test_arelle_e2e.py holds Arelle to that)."""
        head = '<?xml version="1.0"?><!--'
        for start, refused in ((100, True), (119, True), (120, False)):
            document = head + " " * (start - len(head)) + 'encoding="utf-7" -->' + self.HTML
            self.assertEqual(document.index("encoding="), start)
            self.assertEqual(refused_codes(document.encode("latin-1")), ["ENCODING-NOT-UTF8"] if refused else [], start)

    def test_a_refused_document_never_reaches_arelle(self):
        document = self.HTML.replace("<body/>", '<body><ix:nonNumeric target="rev" name="a">1</ix:nonNumeric></body>')
        with ready(), mock.patch.object(core, "run_arelle") as runner:
            verdict = core.validate_document(document.encode("utf-8"), "rapport.xhtml")
        runner.assert_not_called()
        self.assertIs(verdict.ok, False)
        self.assertEqual([(i.code, i.severity) for i in verdict.issues], [("INLINE-TARGET", "error")])
        self.assertIn("service", verdict.validator_version)

    def test_the_patterns_take_time_in_proportion_to_the_file(self):
        """No input of the largest size the service takes makes a pattern backtrack without end."""
        size = 2_900_000
        for document in (
            "<html>" + "<ix:nonNumeric " * (size // 16),
            "<html><ix:nonNumeric " + 'a="' * (size // 3),
            "<html><" + "a" * size,
            "<!DOCTYPE html [" + "<!-- > -->" * (size // 10),
            "<!--" + "-" * size,
            "<?" + "?" * size,
            " " * size + "<rss/>",
        ):
            started = time.monotonic()
            refused_codes(document.encode("latin-1"))
            self.assertLess(time.monotonic() - started, 10, document[:40])


if __name__ == "__main__":
    unittest.main()
