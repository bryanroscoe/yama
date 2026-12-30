"""Exercise the plugin archive boundary without uploading or authenticating."""

import json
from pathlib import Path
import re
import shutil
import tempfile
import unittest
import zipfile

from package_yama_plugin import FILES, PLUGIN, PUBLIC_FILES, PUBLIC_PLUGIN, package

REPO = PLUGIN.parents[1]


class PluginPackage(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="yama-plugin-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.source = self.root / "yama"
        shutil.copytree(PLUGIN, self.source)
        self.output = self.root / "yama.zip"

    def test_only_allowed_components_ship_and_rebuilds_are_identical(self):
        (self.source / ".env").write_text("test-secret-do-not-ship")
        (self.source / "unrelated.md").write_text("private scratch")
        package(self.source, self.output)
        with zipfile.ZipFile(self.output) as archive:
            self.assertEqual(set(archive.namelist()), set(FILES))
            for name in FILES:
                self.assertEqual(archive.read(name), (self.source / name).read_bytes())
            self.assertIsNone(archive.testzip())
        again = self.root / "again.zip"
        package(self.source, again)
        self.assertEqual(self.output.read_bytes(), again.read_bytes())

    def test_symlinked_component_is_refused_before_archive_creation(self):
        icon = self.source / "assets" / "yama-logo-512.png"
        icon.unlink()
        icon.symlink_to(PLUGIN / "assets" / "yama-logo-512.png")
        with self.assertRaisesRegex(ValueError, "symlink"):
            package(self.source, self.output)
        self.assertFalse(self.output.exists())

    def test_output_cannot_replace_a_component_or_existing_archive(self):
        before = (self.source / "plugin.json").read_bytes()
        with self.assertRaisesRegex(ValueError, "outside"):
            package(self.source, self.source / "plugin.json")
        self.assertEqual((self.source / "plugin.json").read_bytes(), before)
        self.output.write_bytes(b"prior release")
        with self.assertRaises(FileExistsError):
            package(self.source, self.output)
        self.assertEqual(self.output.read_bytes(), b"prior release")

    def test_output_aliases_cannot_bypass_source_boundary(self):
        alias = self.root / "alias"
        alias.symlink_to(self.source, target_is_directory=True)
        for output in [self.root / "yama" / ".." / "yama" / "probe.zip", alias / "probe.zip"]:
            with self.subTest(output=output):
                with self.assertRaisesRegex(ValueError, "outside"):
                    package(self.source, output)
        self.assertFalse((self.source / "probe.zip").exists())


class PublicListing(unittest.TestCase):
    """What OpenAI's submission checks, so a bad package fails here and not in their portal
    (developers.openai.com/plugins/deploy/submission-errors, read 30 Dec 2026)."""

    def setUp(self):
        self.manifest = json.loads((PUBLIC_PLUGIN / "plugin.json").read_text())
        self.openai = self.manifest["extensions"]["com.openai"]
        self.interface = self.openai["interface"]
        rust = (REPO / "server/src/mcp/chat.rs").read_text()
        self.tools = set(re.findall(r'^    "(\w+)",$', rust, re.M))
        self.every_tool = {t["name"] for t in json.loads((REPO / "server/src/mcp/snapshots/tools_list.json").read_text())["tools"]}

    def test_the_archive_holds_the_public_package_and_nothing_else(self):
        with tempfile.TemporaryDirectory(prefix="yama-plugin-test-") as temp:
            output = Path(temp).resolve() / "yama.zip"
            package(PUBLIC_PLUGIN, output, PUBLIC_FILES)
            with zipfile.ZipFile(output) as archive:
                self.assertEqual(set(archive.namelist()), set(PUBLIC_FILES))
        on_disk = {str(p.relative_to(PUBLIC_PLUGIN)) for p in PUBLIC_PLUGIN.rglob("*") if p.is_file() and p.name != ".DS_Store"}
        self.assertEqual(on_disk, set(PUBLIC_FILES))

    def test_listing_fields_fit_the_directorys_limits(self):
        for field, most in {"displayName": 30, "shortDescription": 30, "longDescription": 4000, "developerName": 80}.items():
            self.assertTrue(0 < len(self.interface[field]) <= most, field)
        for field in ("websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"):
            self.assertTrue(self.interface[field].startswith("https://yama.ing/"), field)
        self.assertTrue(1 <= len(self.interface["defaultPrompt"]) <= 3)
        self.assertTrue(all(len(p) <= 128 for p in self.interface["defaultPrompt"]))
        self.assertTrue(all(len(c) <= 120 for c in self.interface["capabilities"]))
        self.assertIn("not affiliated with", self.interface["longDescription"])

    def test_review_cases_are_complete_and_use_listed_tools(self):
        cases = self.openai["review"]["test_cases"]
        self.assertEqual((len(cases["positive"]), len(cases["negative"])), (5, 3))
        self.assertEqual(len(self.tools), 22)
        self.assertLessEqual(self.tools, self.every_tool)
        for case in cases["positive"]:
            self.assertTrue(all(case[k] for k in ("description", "prompt", "expected_behavior")))
            self.assertLessEqual(set(case["tools_triggered"].split(", ")), self.tools)

    def test_the_skill_names_only_tools_on_the_short_list(self):
        skill = (PUBLIC_PLUGIN / "skills/yama-commander/SKILL.md").read_text()
        named = set(re.findall(r"\w+", skill)) & self.every_tool
        self.assertTrue(named)
        self.assertEqual(named - self.tools, set())

    def test_it_connects_to_the_short_list_by_sign_in(self):
        server = json.loads((PUBLIC_PLUGIN / "mcp.json").read_text())["mcpServers"]["yama"]
        self.assertEqual(server["url"], "https://yama.ing/mcp/chat")
        self.assertEqual(server["extensions"]["com.openai"]["auth"]["client"], {"mode": "dcr"})
        self.assertNotIn("headers", server)


if __name__ == "__main__":
    unittest.main()
