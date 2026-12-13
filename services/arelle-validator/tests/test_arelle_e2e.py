"""The real thing: Arelle, the unchanged script, and the application's own client.

Skipped where Arelle is not installed, unless REQUIRE_ARELLE=1 (CI), where a
missing Arelle is a failure: a run that skips would prove nothing.

    pip install -r requirements.txt
    REQUIRE_ARELLE=1 python -m unittest discover -s tests -t .
"""

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from arelle_validator import core, selftest, service
from tests.test_core import LEVELS, shapes_arelle_checks_in_full, target_given_by_the_doctype

SERVICE = Path(__file__).resolve().parents[1]
REPO = SERVICE.parents[1]
SCRIPT = REPO / "scripts" / "validate-ixbrl.mjs"
CLIENT = REPO / "src" / "lib" / "bokslut" / "ixbrl" / "validate" / "arelle-client.ts"
PROBE = REPO / "src" / "lib" / "bokslut" / "ixbrl" / "validate" / "arelle-probe.ts"
# The official K3 example annual report, kept in the repository as reference material.
K3_EXAMPLE = (
    REPO / "docs" / "reference" / "bokslut" / "exempel" / "k3" / "faststalld-arsredovisning-exempel-1-rev20240214.xhtml"
)
REQUIRED = os.environ.get("REQUIRE_ARELLE") == "1"
HAVE_ARELLE = core.arelle_version() is not None
HAVE_NODE = shutil.which("node") is not None

sys.path.insert(0, str(SERVICE))
from serve import load_handler  # noqa: E402


def setUpModule():
    if REQUIRED and not (HAVE_ARELLE and HAVE_NODE):
        raise RuntimeError("REQUIRE_ARELLE=1, but Arelle or Node is missing: nothing would be proven.")
    if not HAVE_ARELLE:
        raise unittest.SkipTest("Arelle is not installed (pip install -r requirements.txt).")


def script_verdict(document: bytes) -> bool:
    """What the unchanged script says about the same bytes: True when it passes."""
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "sample.xhtml"
        path.write_bytes(document)
        # The script finds `arelleCmdLine` on PATH: the one beside this interpreter.
        env = {**os.environ, "PATH": f"{Path(sys.executable).parent}{os.pathsep}{os.environ.get('PATH', '')}"}
        run = subprocess.run(
            ["node", str(SCRIPT), str(path)], capture_output=True, text=True, env=env, cwd=REPO, timeout=300
        )
    output = run.stdout + run.stderr
    # A file refused before Arelle runs fails without Arelle having been looked for.
    if run.returncode == 1 and "Refused before Arelle ran:" in output:
        return False
    # The script exits 0 when it finds no Arelle. That must never count as "passes".
    if "with arelleCmdLine" not in output or "Arelle is not installed" in output:
        raise AssertionError(f"The script did not run Arelle from this environment:\n{output}")
    if run.returncode not in (0, 1):
        raise AssertionError(f"The script stopped with exit code {run.returncode}:\n{output}")
    return run.returncode == 0


class EverySample(unittest.TestCase):
    """Each sample gets the verdict it must, and the same one the script gives."""

    @classmethod
    def setUpClass(cls):
        cls.samples = selftest.samples()
        cls.verdicts = {name: core.validate_document(doc, f"{name}.xhtml") for name, (doc, _) in cls.samples.items()}

    def test_each_sample_gets_its_verdict(self):
        for name, (_, must_pass) in self.samples.items():
            self.assertIs(self.verdicts[name].ok, must_pass, f"{name}: {self.verdicts[name].issues}")

    def test_the_good_samples_have_nothing_to_remark_on(self):
        for name in ("good", *selftest.OTHER_TAXONOMIES):
            self.assertEqual(self.verdicts[name].issues, [], name)

    def blocking_codes(self, name):
        return [issue.code for issue in self.verdicts[name].issues if issue.severity == "error"]

    def test_each_broken_sample_fails_for_its_own_reason(self):
        self.assertTrue(all(code.startswith("calc11e:") for code in self.blocking_codes("wrong-sum")))
        self.assertEqual(self.blocking_codes("duplicate-mismatch"), ["arelle:duplicateFacts"])
        for name in ("wrong-sum", "bad-concept", "not-xml", "truncated"):
            self.assertTrue(self.blocking_codes(name), name)
        # The other taxonomies' broken copies: one error each, that only the taxonomy could raise.
        self.assertEqual(self.blocking_codes("k3-wrong-period-type"), ["xbrl.4.7.2:contextPeriodType"])
        self.assertEqual(self.blocking_codes("audit-report-bad-concept"), ["ix11.12.1.2:missingReferences"])
        self.assertEqual(self.blocking_codes(selftest.NOT_INLINE_XBRL), ["arelle:unsupportedDocumentType"])
        for name, code in selftest.REFUSED_AS.items():
            self.assertEqual(self.blocking_codes(name), [code], name)

    def test_a_document_that_is_not_inline_xbrl_is_stopped_by_the_requirement_alone(self):
        """Without it Arelle has nothing to say about the document, which is how a good one looks."""
        asked = core.arelle_arguments

        def without_the_requirement(file_path, package_path):
            return [argument for argument in asked(file_path, package_path) if argument != "--requireInlineXbrl"]

        with mock.patch.object(core, "arelle_arguments", without_the_requirement):
            verdict = core.validate_document(self.samples[selftest.NOT_INLINE_XBRL][0], "not-inline.xhtml")
        self.assertEqual((verdict.ok, verdict.issues), (True, []))

    def test_each_refusal_has_a_sample_that_only_it_stops(self):
        """Without its rule Arelle passes the sample with nothing to say: the hole each rule closes."""
        for name, code in selftest.REFUSED_AS.items():
            others = tuple(rule for rule in core.REFUSED_BEFORE_ARELLE if rule[0] != code)
            with mock.patch.object(core, "REFUSED_BEFORE_ARELLE", others):
                verdict = core.validate_document(self.samples[name][0], f"{name}.xhtml")
            self.assertEqual((verdict.ok, verdict.issues), (True, []), name)

    def test_a_target_given_by_the_doctype_is_refused_too(self):
        """Without the refusal of an internal subset, Arelle checks the wrong fact nowhere."""
        document = target_given_by_the_doctype()
        verdict = core.validate_document(document, "doctype-target.xhtml")
        self.assertEqual([(i.code, i.severity) for i in verdict.issues], [("NOT-PLAIN-XHTML", "error")])
        others = tuple(rule for rule in core.REFUSED_BEFORE_ARELLE if rule[0] != "NOT-PLAIN-XHTML")
        with mock.patch.object(core, "REFUSED_BEFORE_ARELLE", others):
            verdict = core.validate_document(document, "doctype-target.xhtml")
        self.assertEqual((verdict.ok, verdict.issues), (True, []))

    def test_arelle_reads_an_encoding_from_the_first_120_bytes_only(self):
        """The window ENCODING-NOT-UTF8 looks in: Arelle honours a name ending at byte 120, and none starting there."""
        from arelle import XmlUtil

        opening, naming = '<?xml version="1.0"', ' encoding="utf-7"?>'
        honoured = opening + " " * (120 - len(opening) - len(naming)) + naming
        ignored = opening + " " * (120 - len(opening)) + naming.lstrip()
        self.assertEqual((len(honoured), ignored.index("encoding=")), (120, 120))
        self.assertEqual(XmlUtil.encoding(f"{honoured}\n<html/>".encode("latin-1")), "utf-7")
        self.assertEqual(XmlUtil.encoding(f"{ignored}\n<html/>".encode("latin-1")), "utf-8")

    def test_every_level_arelle_has_is_decided(self):
        """A level a new Arelle adds has to be put on one side or the other, in the script first."""
        source = Path(importlib.util.find_spec("arelle.Cntlr").origin).read_text(encoding="utf-8")
        added = set(re.findall(r'addLevelName\([^,]+, "([A-Z-]+)"\)', source))
        below_a_warning = {"INFO-RESULT", "INFO-SEMANTIC"}
        pythons_own = {"WARNING", "ERROR", "CRITICAL"}
        self.assertEqual(added | pythons_own, {*LEVELS["warning"], *LEVELS["error"], *below_a_warning})

    def test_each_rule_has_a_sample_that_only_it_stops(self):
        """With its rule taken away the sample passes: so the sample tests that rule and no other."""
        never = re.compile(r"(?!)")
        for name, rule in selftest.RULE_OF.items():
            with mock.patch.object(core, rule, never):
                verdict = core.validate_document(self.samples[name][0], f"{name}.xhtml")
            self.assertTrue(verdict.ok, f"{name} is stopped by more than {rule}: {verdict.issues}")

    def test_the_version_names_arelle_and_the_package(self):
        version = self.verdicts["good"].validator_version
        self.assertIn(f"arelle {core.arelle_version()}", version)
        self.assertIn(core.K2_PACKAGE, version)
        # Each other taxonomy's pair is held to the package that has it: K3's own, K2's for an audit report.
        for name, package in (
            ("k3-good", core.K3_PACKAGE),
            ("k3-wrong-period-type", core.K3_PACKAGE),
            ("audit-report-good", core.K2_PACKAGE),
            ("audit-report-bad-concept", core.K2_PACKAGE),
        ):
            self.assertIn(package, self.verdicts[name].validator_version, name)

    def test_messages_name_the_document_but_no_folder(self):
        for name, verdict in self.verdicts.items():
            for issue in verdict.issues:
                self.assertNotIn(tempfile.gettempdir(), issue.message, name)
                self.assertNotRegex(issue.message, r"[/\\]arelle-\w+", name)

    @unittest.skipUnless(HAVE_NODE, "Node is not installed.")
    def test_the_unchanged_script_gives_the_same_verdict(self):
        for name, (document, _) in self.samples.items():
            self.assertIs(script_verdict(document), self.verdicts[name].ok, name)

    def test_nothing_is_left_behind(self):
        before = {entry for entry in os.listdir(tempfile.gettempdir()) if entry.startswith("arelle-")}
        core.validate_document(self.samples["good"][0], "good.xhtml")
        core.validate_document(self.samples["bad-concept"][0], "bad-concept.xhtml")
        after = {entry for entry in os.listdir(tempfile.gettempdir()) if entry.startswith("arelle-")}
        self.assertEqual(after - before, set())

    def test_a_run_that_takes_too_long_is_not_a_verdict(self):
        with self.assertRaises(core.ValidatorUnavailable) as raised:
            core.validate_document(self.samples["good"][0], "good.xhtml", timeout=0.05)
        self.assertEqual(raised.exception.code, "ARELLE-TIMEOUT")


class WhatTheRefusalsLeaveAlone(unittest.TestCase):
    """The audit report written in other ways Arelle reads as one Inline XBRL document: none is refused."""

    def test_the_service_and_the_script_pass_each(self):
        for name, document in shapes_arelle_checks_in_full().items():
            verdict = core.validate_document(document, f"{name}.xhtml")
            self.assertEqual((verdict.ok, verdict.issues), (True, []), name)
            if HAVE_NODE:
                self.assertIs(script_verdict(document), True, name)

    def test_arelle_checks_the_facts_in_each(self):
        """The broken audit report in the same shapes fails on its wrong fact: Arelle read and checked it."""
        broken = selftest.samples()["audit-report-bad-concept"][0].decode("utf-8")
        for name, document in shapes_arelle_checks_in_full(broken).items():
            verdict = core.validate_document(document, f"{name}.xhtml")
            codes = [issue.code for issue in verdict.issues if issue.severity == "error"]
            self.assertEqual((verdict.ok, codes), (False, ["ix11.12.1.2:missingReferences"]), name)


class TheOtherPackage(unittest.TestCase):
    """The official K3 example, beside the K3 sample Accounted generated: a K3 document made
    elsewhere is held to the other taxonomy package too, offline, by the service and the script."""

    CONCEPT = 'name="se-gen-base:Nettoomsattning"'

    @classmethod
    def setUpClass(cls):
        text = K3_EXAMPLE.read_text(encoding="utf-8")
        if cls.CONCEPT not in text:
            raise AssertionError(f"The K3 example changed: it has no {cls.CONCEPT}.")
        broken = text.replace(cls.CONCEPT, cls.CONCEPT.replace("Nettoomsattning", "NettoomsattningFinnsInte"), 1)
        cls.documents = {"k3": text.encode("utf-8"), "k3-bad-concept": broken.encode("utf-8")}
        cls.verdicts = {name: core.validate_document(doc, f"{name}.xhtml") for name, doc in cls.documents.items()}

    def test_a_k3_document_is_validated_against_the_k3_package(self):
        for name, verdict in self.verdicts.items():
            self.assertIn(core.K3_PACKAGE, verdict.validator_version, name)
            self.assertNotIn(core.K2_PACKAGE, verdict.validator_version, name)

    def test_the_official_example_passes_and_a_broken_copy_does_not(self):
        self.assertTrue(self.verdicts["k3"].ok, self.verdicts["k3"].issues)
        self.assertEqual(self.verdicts["k3"].issues, [])
        self.assertFalse(self.verdicts["k3-bad-concept"].ok)
        self.assertTrue([issue for issue in self.verdicts["k3-bad-concept"].issues if issue.severity == "error"])

    @unittest.skipUnless(HAVE_NODE, "Node is not installed.")
    def test_the_unchanged_script_gives_the_same_verdict(self):
        for name, document in self.documents.items():
            self.assertIs(script_verdict(document), self.verdicts[name].ok, name)


class OverHttp(unittest.TestCase):
    """The handler the host serves, on a local port."""

    TOKEN = "e2e-token"

    @classmethod
    def setUpClass(cls):
        cls.environment = mock.patch.dict(os.environ, {service.TOKEN_VARIABLE: cls.TOKEN})
        cls.environment.start()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), load_handler())
        cls.url = f"http://127.0.0.1:{cls.server.server_port}/api/validate"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.samples = selftest.samples()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.environment.stop()

    def request(self, method="GET", query="", token=None, body=None):
        import urllib.error
        import urllib.request

        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(self.url + query, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=300) as response:
                return response.status, json.loads(response.read()), response.headers
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read()), error.headers

    def test_health(self):
        status, body, headers = self.request(query="?health=1")
        self.assertEqual((status, body["status"]), (200, "ok"))
        self.assertEqual(headers["Cache-Control"], "no-store")

    def test_a_get_of_the_address_is_not_answered(self):
        for token in (None, self.TOKEN):
            status, body, _ = self.request(token=token)
            self.assertEqual((status, body), (405, {"error": "METHOD-NOT-ALLOWED"}))

    @unittest.skipUnless(HAVE_NODE, "Node is not installed.")
    def test_a_redirect_in_front_of_the_service_is_never_read_as_a_verdict(self):
        """A 301, 302 or 303 makes the client's POST a GET with no body: that must not come back as a pass."""
        target = self.url
        served = []

        class Redirect(BaseHTTPRequestHandler):
            def _redirect(self):
                # /303 sends the caller to the address itself, /303/health to its health check.
                code, _, check = self.path.strip("/").partition("/")
                served.append(self.path.strip("/"))
                self.send_response(int(code))
                self.send_header("Location", f"{target}?{check}=1" if check else target)
                self.send_header("Content-Length", "0")
                self.end_headers()

            do_GET = do_POST = _redirect

            def log_message(self, format, *args):  # noqa: A002
                pass

        front = ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
        threading.Thread(target=front.serve_forever, daemon=True).start()
        try:
            program = """
                const { validateIxbrlWithArelle } = await import(process.env.CLIENT)
                const out = {}
                for (const code of [301, 302, 303, 307, 308, '303/health']) {
                  const url = `${process.env.FRONT}/${code}`
                  const result = await validateIxbrlWithArelle(process.env.DOCUMENT, { url, token: process.env.TOKEN })
                  out[code] = [result.status, result.issues[0]?.code ?? null]
                }
                console.log(JSON.stringify(out))
            """
            env = {
                **os.environ,
                "CLIENT": CLIENT.as_uri(),
                "FRONT": f"http://127.0.0.1:{front.server_port}",
                "DOCUMENT": self.samples["bad-concept"][0].decode("utf-8"),
                "TOKEN": self.TOKEN,
            }
            run = subprocess.run(
                ["node", "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", program],
                capture_output=True,
                text=True,
                env=env,
                timeout=600,
            )
        finally:
            front.shutdown()
            front.server_close()
        self.assertEqual(run.returncode, 0, run.stderr)
        answers = json.loads(run.stdout)
        # Each redirect was really served: a front that is not there also reads as "unavailable".
        self.assertEqual(sorted(served), ["301", "302", "303", "303/health", "307", "308"])
        # The client followed it, and its POST reached the service as a GET: the 405, and no verdict.
        for code in ("301", "302", "303"):
            self.assertEqual(answers[code], ["unavailable", "ARELLE-HTTP-405"], code)
        # A 307 or 308 keeps the POST and its body, but the client drops the token on the way to
        # another origin (the front is one): refused, and no verdict either.
        for code in ("307", "308"):
            self.assertEqual(answers[code], ["unavailable", "ARELLE-HTTP-401"], code)
        # A redirect to the health check gets its 200, which holds no verdict: never a pass.
        self.assertEqual(answers["303/health"], ["unavailable", "ARELLE-NO-VERDICT"])

    def test_the_instance_checks_itself(self):
        status, body, _ = self.request(query="?deep=1", token=self.TOKEN)
        self.assertEqual(status, 200, body)
        self.assertEqual(
            body["samples"],
            {
                "good": "passed",
                "bad-concept": "failed",
                "wrong-sum": "failed",
                "duplicate-mismatch": "failed",
                "audit-report-not-inline": "failed",
                "audit-report-zip-record": "failed",
                "audit-report-rss-root": "failed",
                "audit-report-other-target": "failed",
                "audit-report-utf7-target": "failed",
                "k3-good": "passed",
                "k3-wrong-period-type": "failed",
                "audit-report-good": "passed",
                "audit-report-bad-concept": "failed",
            },
        )

    @unittest.skipUnless(HAVE_NODE, "Node is not installed.")
    def test_the_applications_alarm_job_reads_the_instance_check_as_this_rule(self):
        """src/lib/bokslut/ixbrl/validate/arelle-probe.ts, unchanged: this instance runs the rule it expects."""
        program = """
            const { probeArelleValidator } = await import(process.env.PROBE)
            console.log(JSON.stringify(await probeArelleValidator({ url: process.env.URL, token: process.env.TOKEN })))
        """
        env = {**os.environ, "PROBE": PROBE.as_uri(), "URL": self.url, "TOKEN": self.TOKEN}
        run = subprocess.run(
            ["node", "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", program],
            capture_output=True,
            text=True,
            env=env,
            timeout=600,
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        result = json.loads(run.stdout)
        self.assertIs(result["ok"], True, result)
        self.assertEqual(set(result["samples"]), set(selftest.INSTANCE_CHECK))

    def test_no_token_no_validation(self):
        status, body, _ = self.request("POST", body=b"{}")
        self.assertEqual((status, body), (401, {"error": "UNAUTHORIZED"}))

    @unittest.skipUnless(HAVE_NODE, "Node is not installed.")
    def test_the_applications_own_client_reads_the_answers(self):
        """src/lib/bokslut/ixbrl/validate/arelle-client.ts, unchanged, against this server."""
        with tempfile.TemporaryDirectory() as folder:
            paths = {}
            for name in ("good", "bad-concept", "wrong-sum", "duplicate-mismatch", selftest.NOT_INLINE_XBRL, *selftest.REFUSED_AS):
                paths[name] = str(Path(folder) / f"{name}.xhtml")
                Path(paths[name]).write_bytes(self.samples[name][0])
            program = """
                import { readFileSync } from 'node:fs'
                const { validateIxbrlWithArelle } = await import(process.env.CLIENT)
                const paths = JSON.parse(process.env.PATHS)
                const options = { url: process.env.URL, token: process.env.TOKEN }
                const out = {}
                for (const [name, path] of Object.entries(paths)) {
                  const result = await validateIxbrlWithArelle(readFileSync(path, 'utf8'), options)
                  out[name] = { status: result.status, version: result.validator_version, issues: result.issues }
                }
                const refused = await validateIxbrlWithArelle(readFileSync(paths.good, 'utf8'), { ...options, token: 'wrong' })
                out['wrong-token'] = { status: refused.status, version: refused.validator_version, issues: refused.issues }
                console.log(JSON.stringify(out))
            """
            env = {
                **os.environ,
                "CLIENT": CLIENT.as_uri(),
                "PATHS": json.dumps(paths),
                "URL": self.url,
                "TOKEN": self.TOKEN,
            }
            run = subprocess.run(
                ["node", "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", program],
                capture_output=True,
                text=True,
                env=env,
                timeout=600,
            )
        self.assertEqual(run.returncode, 0, run.stderr)
        results = json.loads(run.stdout)
        self.assertEqual(
            {name: result["status"] for name, result in results.items()},
            {
                "good": "passed",
                "bad-concept": "failed",
                "wrong-sum": "failed",
                "duplicate-mismatch": "failed",
                "audit-report-not-inline": "failed",
                "audit-report-zip-record": "failed",
                "audit-report-rss-root": "failed",
                "audit-report-other-target": "failed",
                "audit-report-utf7-target": "failed",
                "wrong-token": "unavailable",
            },
        )
        self.assertIn("arelle", results["good"]["version"])
        self.assertEqual(results["wrong-token"]["issues"][0]["code"], "ARELLE-HTTP-401")
        for name in selftest.RULE_OF:
            self.assertTrue(any(issue["severity"] == "error" for issue in results[name]["issues"]), name)


if __name__ == "__main__":
    unittest.main()
