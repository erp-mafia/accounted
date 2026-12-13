"""The HTTP contract, with the validation itself replaced. Needs no Arelle."""

import base64
import contextlib
import errno
import io
import json
import unittest
from unittest import mock

from arelle_validator import SERVICE_VERSION, core, selftest, service

TOKEN = "test-token"
ENV = {service.TOKEN_VARIABLE: TOKEN}
AUTH = {"Authorization": f"Bearer {TOKEN}"}
PASSED = core.Verdict(ok=True, validator_version="arelle test", issues=[])
FAILED = core.Verdict(
    ok=False,
    validator_version="arelle test",
    issues=[core.Issue("xbrl:schemaImportMissing", "error", "A concept is missing.")],
)


MUST_PASS = {document: must_pass for document, must_pass in selftest.samples().values()}


def as_each_sample_must(document, filename):
    """A validator that gives each built-in sample the verdict it must get."""
    return PASSED if MUST_PASS[document] else FAILED


def post(payload, *, headers=None, env=None, validate=None, raw=None):
    body = raw if raw is not None else json.dumps(payload).encode("utf-8")
    all_headers = {"Content-Length": str(len(body)), **(AUTH if headers is None else headers)}
    with contextlib.redirect_stderr(io.StringIO()) as log:
        status, answer = service.handle(
            "POST",
            "/api/validate",
            all_headers,
            io.BytesIO(body).read,
            env=ENV if env is None else env,
            validate=validate or (lambda document, filename: PASSED),
        )
    return status, answer, log.getvalue()


def document_payload(document=b"<html/>", filename="arsredovisning.xhtml"):
    return {"filename": filename, "content_base64": base64.b64encode(document).decode("ascii")}


class Authorization(unittest.TestCase):
    def test_no_token_configured_refuses_everyone(self):
        status, answer, _ = post(document_payload(), env={})
        self.assertEqual((status, answer), (503, {"error": "TOKEN-NOT-SET"}))

    def test_missing_header_is_unauthorized(self):
        status, answer, _ = post(document_payload(), headers={})
        self.assertEqual((status, answer), (401, {"error": "UNAUTHORIZED"}))

    def test_wrong_token_is_unauthorized(self):
        status, _, _ = post(document_payload(), headers={"Authorization": "Bearer wrong"})
        self.assertEqual(status, 401)

    def test_token_without_bearer_is_unauthorized(self):
        status, _, _ = post(document_payload(), headers={"Authorization": TOKEN})
        self.assertEqual(status, 401)

    def test_header_name_in_any_case(self):
        status, _, _ = post(document_payload(), headers={"authorization": f"Bearer {TOKEN}"})
        self.assertEqual(status, 200)

    def test_unauthorized_caller_never_reaches_the_validator(self):
        validate = mock.Mock(return_value=PASSED)
        post(document_payload(), headers={}, validate=validate)
        validate.assert_not_called()


class Requests(unittest.TestCase):
    def test_body_that_is_not_json(self):
        status, answer, _ = post(None, raw=b"not json")
        self.assertEqual((status, answer["error"]), (400, "BODY-NOT-JSON"))

    def test_body_that_is_not_an_object(self):
        status, answer, _ = post(["a list"])
        self.assertEqual((status, answer["error"]), (400, "BODY-NOT-AN-OBJECT"))

    def test_empty_body(self):
        status, answer, _ = post(None, raw=b"")
        self.assertEqual((status, answer["error"]), (400, "EMPTY-BODY"))

    def test_content_missing(self):
        for payload in ({}, {"content_base64": ""}, {"content_base64": 7}):
            status, answer, _ = post(payload)
            self.assertEqual((status, answer["error"]), (400, "CONTENT-MISSING"), payload)

    def test_content_that_is_not_base64(self):
        status, answer, _ = post({"content_base64": "not base64!"})
        self.assertEqual((status, answer["error"]), (400, "CONTENT-NOT-BASE64"))

    def test_filename_that_is_not_text(self):
        status, answer, _ = post({**document_payload(), "filename": 7})
        self.assertEqual((status, answer["error"]), (400, "FILENAME-NOT-TEXT"))

    def test_body_over_the_limit_is_refused_unread(self):
        read = mock.Mock()
        status, answer = service.handle(
            "POST",
            "/api/validate",
            {**AUTH, "Content-Length": str(service.MAX_BODY_BYTES + 1)},
            read,
            env=ENV,
            validate=lambda document, filename: PASSED,
        )
        self.assertEqual((status, answer["error"]), (413, "BODY-TOO-LARGE"))
        read.assert_not_called()

    def test_document_over_the_limit(self):
        with mock.patch.object(service, "MAX_DOCUMENT_BYTES", 10):
            status, answer, _ = post(document_payload(b"x" * 11))
        self.assertEqual((status, answer["error"]), (413, "DOCUMENT-TOO-LARGE"))

    def test_other_methods(self):
        for method in ("PUT", "PATCH", "DELETE", "OPTIONS"):
            status, answer = service.handle(method, "/api/validate", AUTH, io.BytesIO(b"").read, env=ENV)
            self.assertEqual((status, answer["error"]), (405, "METHOD-NOT-ALLOWED"), method)

    def test_json_nested_too_deep_to_read(self):
        status, answer, _ = post(None, raw=b"[" * 100_000)
        self.assertEqual((status, answer["error"]), (400, "BODY-NOT-JSON"))


class Verdicts(unittest.TestCase):
    def test_the_exact_bytes_and_the_name_reach_the_validator(self):
        document = "<html>å ä ö</html>".encode("utf-8")
        validate = mock.Mock(return_value=PASSED)
        status, answer, _ = post(document_payload(document, "rapport.xhtml"), validate=validate)
        validate.assert_called_once_with(document, "rapport.xhtml")
        self.assertEqual(status, 200)
        self.assertEqual(answer, {"ok": True, "validator_version": "arelle test", "issues": []})

    def test_a_failed_document_is_still_a_200_with_its_issues(self):
        status, answer, _ = post(document_payload(), validate=lambda document, filename: FAILED)
        self.assertEqual(status, 200)
        self.assertIs(answer["ok"], False)
        self.assertEqual(
            answer["issues"],
            [{"code": "xbrl:schemaImportMissing", "severity": "error", "message": "A concept is missing."}],
        )

    def test_a_validator_that_cannot_run_is_never_a_verdict(self):
        def unavailable(document, filename):
            raise core.ValidatorUnavailable("ARELLE-TIMEOUT", "Arelle gave no answer in 50 seconds.")

        status, answer, _ = post(document_payload(), validate=unavailable)
        self.assertEqual(status, 503)
        self.assertEqual(answer["error"], "ARELLE-TIMEOUT")
        self.assertNotIn("ok", answer)

    def test_anything_else_that_goes_wrong_is_never_a_verdict_and_names_no_document(self):
        def broken(document, filename):
            raise OSError(errno.ENAMETOOLONG, "File name too long", "/tmp/arelle-x/hemliga-bolaget.xhtml")

        status, answer, log = post(document_payload(filename="hemliga-bolaget.xhtml"), validate=broken)
        self.assertEqual((status, answer), (503, {"error": "VALIDATOR-ERROR"}))
        self.assertEqual(json.loads(log.strip()), {"event": "failed", "kind": "OSError"})

    def test_the_log_names_no_document(self):
        secret = b"<html>Hemliga Bolaget AB 556000-0000</html>"
        failed = core.Verdict(False, "arelle test", [core.Issue("code", "error", "Hemliga Bolaget AB 1 000 000")])
        _, _, log = post(document_payload(secret, "hemliga-bolaget.xhtml"), validate=lambda d, f: failed)
        line = json.loads(log.strip())
        self.assertEqual(line["event"], "validate")
        self.assertEqual((line["bytes"], line["ok"], line["errors"], line["warnings"]), (len(secret), False, 1, 0))
        for forbidden in ("Hemliga", "hemliga", "556000", "1 000 000"):
            self.assertNotIn(forbidden, log)


def read_as_the_application_does(status, answer):
    """arelle-client.ts, in short: what the application makes of an answer."""
    if not 200 <= status <= 299 or not isinstance(answer.get("ok"), bool):
        return "unavailable"
    issues = answer.get("issues") or []
    if not answer["ok"] or any(issue.get("severity") not in ("warning", "info") for issue in issues):
        return "failed"
    return "warnings" if issues else "passed"


class OnlyAValidationIsAVerdict(unittest.TestCase):
    """A redirect in front of the service turns the application's POST into a GET of the same address."""

    def test_a_get_of_the_address_is_not_answered(self):
        for method in ("GET", "HEAD"):
            for headers in ({}, AUTH):
                status, answer = service.handle(method, "/api/validate", headers, io.BytesIO(b"").read, env=ENV)
                self.assertEqual((status, answer), (405, {"error": "METHOD-NOT-ALLOWED"}), method)
                self.assertEqual(read_as_the_application_does(status, answer), "unavailable")

    def test_the_instances_own_checks_never_read_as_a_pass(self):
        """A redirect can name them. Their 200 is not a verdict, and must not read as one."""
        for target, headers in (("/api/validate?health=1", {}), ("/api/validate?deep=1", AUTH)):
            with mock.patch.object(core, "missing_parts", return_value=[]), contextlib.redirect_stderr(io.StringIO()):
                status, answer = service.handle(
                    "GET",
                    target,
                    headers,
                    io.BytesIO(b"").read,
                    env=ENV,
                    validate=as_each_sample_must,
                )
            self.assertEqual(status, 200, target)
            self.assertEqual(read_as_the_application_does(status, answer), "unavailable", target)
            self.assertEqual([issue["code"] for issue in answer["issues"]], ["NOT-A-VERDICT"], target)

    def test_the_reading_used_here_is_the_applications(self):
        self.assertEqual(read_as_the_application_does(200, PASSED.as_json()), "passed")
        self.assertEqual(read_as_the_application_does(200, FAILED.as_json()), "failed")
        self.assertEqual(read_as_the_application_does(200, {"status": "ok"}), "unavailable")
        self.assertEqual(read_as_the_application_does(503, {"error": "ARELLE-TIMEOUT"}), "unavailable")


class Health(unittest.TestCase):
    def get(self, target="/api/validate?health=1", *, headers=None, env=None, validate=None, missing=()):
        with mock.patch.object(core, "missing_parts", return_value=list(missing)):
            with contextlib.redirect_stderr(io.StringIO()):
                return service.handle(
                    "GET", target, headers or {}, io.BytesIO(b"").read, env=ENV if env is None else env, validate=validate
                )

    def test_ready(self):
        status, answer = self.get()
        self.assertEqual(status, 200)
        self.assertEqual(answer["status"], "ok")
        self.assertIn("arelle", answer["validator_version"])

    def test_names_what_is_missing(self):
        status, answer = self.get(env={}, missing=["ARELLE-MISSING"])
        self.assertEqual(status, 503)
        self.assertEqual(answer, {"status": "unavailable", "missing": ["ARELLE-MISSING", "TOKEN-NOT-SET"]})

    def test_the_instance_check_needs_the_token(self):
        validate = mock.Mock(return_value=PASSED)
        status, _ = self.get("/api/validate?deep=1", validate=validate)
        self.assertEqual(status, 401)
        validate.assert_not_called()

    def test_the_instance_check_passes_when_every_sample_gets_its_verdict(self):
        status, answer = self.get("/api/validate?deep=1", headers=AUTH, validate=as_each_sample_must)
        self.assertEqual(status, 200)
        self.assertEqual(
            answer["samples"],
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
        # The rule this instance runs, which the application's alarm job holds it to.
        self.assertEqual(answer["validator_version"], core.validator_version())
        self.assertIn(f"service {SERVICE_VERSION}", answer["validator_version"])

    def test_the_instance_check_catches_a_k3_package_that_does_not_load(self):
        """The K2 samples never reach the K3 package: without the K3 pair this instance would pass."""

        def validate(document, filename):
            if core.package_for(document).name == core.K3_PACKAGE:
                raise core.ValidatorUnavailable("TAXONOMY-NOT-LOADED", f"Arelle could not load {core.K3_PACKAGE}.")
            return as_each_sample_must(document, filename)

        status, answer = self.get("/api/validate?deep=1", headers=AUTH, validate=validate)
        self.assertEqual(status, 503)
        self.assertEqual(answer["samples"]["good"], "passed")
        self.assertEqual(answer["samples"]["k3-good"], "unavailable:TAXONOMY-NOT-LOADED")

    def test_the_instance_check_catches_an_audit_report_taxonomy_that_is_not_there(self):
        """An audit report gets K2's package, but none of the K2 samples reaches its taxonomy."""

        def validate(document, filename):
            # What Arelle makes of a document whose schemaRef it cannot find: an ERROR.
            if b"/se/fr/ar/" in document:
                return FAILED
            return as_each_sample_must(document, filename)

        status, answer = self.get("/api/validate?deep=1", headers=AUTH, validate=validate)
        self.assertEqual(status, 503)
        self.assertEqual(answer["samples"]["good"], "passed")
        self.assertEqual(answer["samples"]["audit-report-good"], "failed")

    def test_the_instance_check_catches_a_validator_that_passes_everything(self):
        status, answer = self.get("/api/validate?deep=1", headers=AUTH, validate=lambda d, f: PASSED)
        self.assertEqual(status, 503)
        self.assertEqual(answer["status"], "unavailable")
        self.assertEqual(answer["samples"]["wrong-sum"], "passed")

    def test_the_instance_check_catches_a_validator_that_fails_everything(self):
        status, _ = self.get("/api/validate?deep=1", headers=AUTH, validate=lambda d, f: FAILED)
        self.assertEqual(status, 503)

    def test_the_instance_check_catches_a_validator_that_cannot_run(self):
        def unavailable(document, filename):
            raise core.ValidatorUnavailable("ARELLE-MISSING", "no Arelle")

        status, answer = self.get("/api/validate?deep=1", headers=AUTH, validate=unavailable)
        self.assertEqual(status, 503)
        self.assertEqual(answer["samples"]["good"], "unavailable:ARELLE-MISSING")

    def test_the_instance_check_has_one_sample_for_each_rule(self):
        self.assertEqual(
            sorted(selftest.RULE_OF.values()), ["DUPLICATE_FACTS_LINE", "ERROR_LINE", "INCONSISTENCY_LINE"]
        )
        for constant in selftest.RULE_OF.values():
            self.assertTrue(hasattr(core, constant), constant)

    def test_the_instance_check_has_a_copy_for_each_refusal(self):
        samples = selftest.samples()
        self.assertEqual(sorted(selftest.REFUSED_AS.values()), sorted(code for code, _, _ in core.REFUSED_BEFORE_ARELLE))
        for name in selftest.REFUSED_AS:
            self.assertIs(samples[name][1], False, name)
            self.assertIn(name, selftest.INSTANCE_CHECK)

    def test_the_instance_check_has_a_pair_for_each_other_taxonomy(self):
        samples = selftest.samples()
        for good, broken in selftest.OTHER_TAXONOMIES.items():
            self.assertEqual((samples[good][1], samples[broken][1]), (True, False), good)
            self.assertIn(good, selftest.INSTANCE_CHECK)
            self.assertIn(broken, selftest.INSTANCE_CHECK)
        # Each good document names its taxonomy's entry point and gets the package that holds it.
        entry_points = {
            "good": ("se/fr/gaap/k2-all/ab/risbs/2024-09-12/se-k2-ab-risbs-2024-09-12.xsd", core.K2_PACKAGE),
            "k3-good": ("se/fr/gaap/k3/risbs/2021-10-31/se-k3-risbs-2021-10-31.xsd", core.K3_PACKAGE),
            "audit-report-good": ("se/fr/ar/rar/2020-12-01/se-ar-rar-2020-12-01.xsd", core.K2_PACKAGE),
        }
        for name, (entry_point, package) in entry_points.items():
            document = samples[name][0]
            self.assertIn(f'xlink:href="http://xbrl.taxonomier.se/{entry_point}"'.encode(), document, name)
            self.assertEqual(core.package_for(document).name, package, name)


if __name__ == "__main__":
    unittest.main()
