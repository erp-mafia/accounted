"""The service asks Arelle what scripts/validate-ixbrl.mjs asks, and fails what it fails.

The script is the home of the rule. This test reads the script's own source, so a
change to its arguments, its log format, its three failure patterns or its choice
of taxonomy package turns this red until core.py says the same. One test also runs
the script, on a stand-in for Arelle. Needs no Arelle.
"""

import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from arelle_validator import core
from tests.test_core import LEVELS

REPO = Path(__file__).resolve().parents[3]
SCRIPT_PATH = REPO / "scripts" / "validate-ixbrl.mjs"
SCRIPT = SCRIPT_PATH.read_text(encoding="utf-8")


def one(pattern: str) -> str:
    matches = re.findall(pattern, SCRIPT, flags=re.DOTALL)
    if len(matches) != 1:
        raise AssertionError(f"Expected one match of {pattern!r} in the script, found {len(matches)}.")
    return matches[0]


class TheScriptIsTheHome(unittest.TestCase):
    def test_log_format(self):
        self.assertEqual(one(r"const LOG_FORMAT = '([^']+)'"), core.LOG_FORMAT)

    def test_arguments(self):
        body = one(r"const arelleArgs = \(filePath, packagePath\) => \[(.*?)\n\]")
        # In the order written: quoted flags and the three names the script fills in.
        # The sums are on unless --no-calc is given, which the service never gives.
        self.assertIn("...(noCalc ? [] : ['--calc', 'c11r'])", body)
        tokens = [
            quoted or name
            for quoted, name in re.findall(r"'([^']*)'|\b(filePath|packagePath|LOG_FORMAT)\b", body)
        ]
        expected = core.arelle_arguments("filePath", "packagePath")
        expected[expected.index(core.LOG_FORMAT)] = "LOG_FORMAT"
        self.assertEqual(tokens, expected)

    def test_what_fails_a_document(self):
        self.assertEqual(one(r"const errors = lines\.filter\(\(line\) => /(.+?)/\.test\(line\)\)"), core.ERROR_LINE.pattern)
        self.assertEqual(
            one(r"const duplicates = lines\.filter\(\(line\) => /(.+?)/\.test\(line\)\)"),
            core.DUPLICATE_FACTS_LINE.pattern,
        )
        self.assertEqual(
            one(r"const inconsistencies = lines\.filter\(\(line\) => /(.+?)/\.test\(line\)\)"),
            core.INCONSISTENCY_LINE.pattern,
        )
        # And nothing else does: the script fails on these three counts alone.
        self.assertEqual(one(r"if \((errors > 0 \|\| duplicates > 0 \|\| inconsistencies > 0)\)"), "errors > 0 || duplicates > 0 || inconsistencies > 0")

    def test_how_the_log_is_read(self):
        # Its stdout, then its stderr, split into lines: validate_document and read_log do the same.
        self.assertEqual(one(r"const output = `(.+?)`"), "${run.stdout ?? ''}${run.stderr ?? ''}")
        self.assertEqual(one(r"const lines = output\.split\(('.+?')\)"), "'\\n'")
        # A run that did not end well never passes. Here it is never a verdict at all,
        # unless it shows an error of its own (ARELLE-EXIT in validate_document).
        self.assertEqual(one(r"if \(\((run\.status \?\? 1)\) !== 0\) return 1"), "run.status ?? 1")

    def test_taxonomy_packages(self):
        self.assertEqual(one(r"const K2_PACKAGE = resolve\(TAXONOMY_DIR, '([^']+)'\)"), core.K2_PACKAGE)
        self.assertEqual(one(r"const K3_PACKAGE = resolve\(TAXONOMY_DIR, '([^']+)'\)"), core.K3_PACKAGE)
        self.assertEqual(one(r"const isK3 = /(.+?)/\.test\("), core.K3_SCHEMA_REF.pattern)
        directory = one(r"const TAXONOMY_DIR = resolve\(ROOT, '([^']+)'\)")
        self.assertEqual(core._REPO_TAXONOMY_DIR, REPO / directory)

    @unittest.skipUnless(shutil.which("node"), "Node is not installed.")
    def test_the_script_itself_fails_the_same_levels(self):
        """Run on a stand-in for Arelle that prints one line: no sample makes Arelle use each level."""
        with tempfile.TemporaryDirectory() as folder:
            stand_in = Path(folder) / "arelleCmdLine"
            stand_in.write_text(f"#!{sys.executable}\nimport os\nprint(os.environ['LOG'])\n", encoding="utf-8")
            stand_in.chmod(0o755)
            document = Path(folder) / "sample.xhtml"
            document.write_text("<html/>", encoding="utf-8")
            for severity, levels in LEVELS.items():
                for level in levels:
                    line = f"[{level}] [some:code] a message"
                    path = f"{folder}{os.pathsep}{os.environ.get('PATH', '')}"
                    run = subprocess.run(
                        ["node", str(SCRIPT_PATH), str(document)],
                        capture_output=True,
                        text=True,
                        env={**os.environ, "PATH": path, "LOG": line},
                        timeout=60,
                    )
                    self.assertIn(line, run.stdout)
                    self.assertEqual(run.returncode, 1 if severity == "error" else 0, level)


if __name__ == "__main__":
    unittest.main()
