"""What the host is told, in vercel.json. Each line here was measured."""
import json
import pathlib
import unittest

SERVICE = pathlib.Path(__file__).resolve().parents[1]


class DeployConfig(unittest.TestCase):
    def setUp(self):
        self.config = json.loads((SERVICE / "vercel.json").read_text(encoding="utf-8"))

    def test_every_validation_gets_an_instance_of_its_own(self):
        # With several requests in one instance, three validations at once took
        # 43 to 50 seconds each and one ran out of time.
        self.assertIs(self.config["fluid"], False)

    def test_only_the_public_folder_is_served_as_files(self):
        # Without it the host serves the bundle itself: source and packages.
        self.assertEqual(self.config["outputDirectory"], "public")
        served = sorted(path.name for path in (SERVICE / "public").iterdir())
        self.assertEqual(served, ["robots.txt"])

    def test_the_function_runs_in_stockholm(self):
        self.assertEqual(self.config["regions"], ["arn1"])

    def test_the_bundle_script_copies_the_public_folder(self):
        script = (SERVICE / "assemble.sh").read_text(encoding="utf-8")
        self.assertIn('"$HERE/public"', script)


if __name__ == "__main__":
    unittest.main()
