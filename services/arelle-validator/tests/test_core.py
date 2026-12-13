"""Reading Arelle's log and running it safely, with Arelle itself replaced. Needs no Arelle."""

import os
import subprocess
import tempfile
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


if __name__ == "__main__":
    unittest.main()
