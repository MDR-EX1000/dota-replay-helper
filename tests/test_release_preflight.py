import re
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import deploy_gcp
import gce_publish
from deploy import gce_sync
import release_preflight as preflight
from test_features import match


class ReleasePreflight(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root/"json").mkdir()
        (self.root/"docs/data").mkdir(parents=True)
        self.game = match()
        self.game["lobby_type"] = 1
        self.game["schema"] = 3
        self.write_game(self.game)
        self.write_public([self.game["match_id"]])
        for name in ("aliases.json", "legacy_identities.json", "mmr.json", "baselines.json"):
            (self.root/name).write_text("{}",encoding="utf-8")

    def write_game(self, game):
        (self.root/"json"/('match_'+str(game["match_id"])+'.json')).write_text(json.dumps(game),encoding="utf-8")

    def write_public(self, ids):
        payload={"matches":[{"id":mid} for mid in ids]}
        (self.root/"docs/data/matches.js").write_text("window.MATCH_DATA = "+json.dumps(payload)+";",encoding="utf-8")

    def test_full_original_dataset_is_accepted(self):
        result=preflight.dataset_report(self.root)
        self.assertTrue(result["ready"])
        self.assertEqual(result["count"],1)

    def test_missing_published_matches_block_partial_release(self):
        self.write_public([self.game["match_id"],"1234567891"])
        result=preflight.dataset_report(self.root)
        self.assertFalse(result["ready"])
        self.assertEqual(result["missing_ids"],["1234567891"])

    def test_validation_subfolders_do_not_count_as_production_data(self):
        path=self.root/"json"/('match_'+self.game["match_id"]+'.json')
        nested=self.root/"json/feature_validation";nested.mkdir()
        path.rename(nested/path.name)
        self.assertEqual(preflight.dataset_report(self.root)["count"],0)

    def test_public_only_records_without_account_ids_are_rejected(self):
        for p in self.game["players"]:p.pop("steamid")
        self.write_game(self.game)
        result=preflight.dataset_report(self.root)
        self.assertFalse(result["ready"])
        self.assertTrue(result["invalid"])

    def test_duplicate_accounts_are_rejected(self):
        self.game["players"][1]["steamid"]=self.game["players"][0]["steamid"]
        self.write_game(self.game)
        self.assertFalse(preflight.dataset_report(self.root)["ready"])

    def test_non_practice_matches_are_rejected(self):
        self.game["lobby_type"]=7;self.write_game(self.game)
        self.assertFalse(preflight.dataset_report(self.root)["ready"])

    def test_malformed_players_are_reported_without_crashing(self):
        self.game["players"]=None;self.write_game(self.game)
        self.assertFalse(preflight.dataset_report(self.root)["ready"])

    def test_handoff_index_is_included_in_required_match_set(self):
        (self.root/"state").mkdir()
        (self.root/"state/index.json").write_text(json.dumps({"ids":["1234567892"]}),encoding="utf-8")
        self.assertIn("1234567892",preflight.dataset_report(self.root)["missing_ids"])

    def test_invalid_handoff_index_blocks_release(self):
        (self.root/"state").mkdir()
        (self.root/"state/index.json").write_text('{"ids":null}',encoding="utf-8")
        self.assertFalse(preflight.dataset_report(self.root)["ready"])

    def test_bad_public_baseline_cannot_be_silently_ignored(self):
        (self.root/"docs/data/matches.js").write_text("not valid JSON",encoding="utf-8")
        self.assertFalse(preflight.dataset_report(self.root)["ready"])

    def test_placeholder_credentials_are_not_accepted(self):
        for value in ("", "YOUR_KEY", "REPLACE_ME", "AKIDxxxxxxxx", "待填写"):
            self.assertFalse(preflight.configured(value))

    def test_report_does_not_include_secret_values_or_run_processes(self):
        (self.root/"upload_code.txt").write_text("private-upload-code",encoding="utf-8")
        (self.root/"steam.secret.json").write_text(json.dumps({"api_key":"private-steam-key"}),encoding="utf-8")
        with patch("subprocess.run",side_effect=AssertionError("must be offline")):
            report=preflight.collect(self.root)
        text=json.dumps(report)
        for secret in ("private-upload-code","private-steam-key"):
            self.assertNotIn(secret,text)
        self.assertFalse(report["cloud_permissions_verified"])

    def test_config_hash_matches_upload_service(self):
        source = (Path(__file__).resolve().parents[1]/"upload_service/server.js").read_text(encoding="utf-8")
        section = re.search(r"const CONFIG_FILES = \[(.*?)\];", source, re.S).group(1)
        self.assertIn("roles.json", gce_publish.CONFIG_FILES)
        self.assertEqual(list(gce_publish.CONFIG_FILES), re.findall(r"'([^']+)'", section))

    def test_concurrent_web_upload_blocks_old_build(self):
        with self.assertRaisesRegex(ValueError, "GCE changed"):
            gce_sync.validate_update({}, {"json/match_1234567890.json": "new"}, {})

    def test_missing_server_match_cannot_be_deleted(self):
        before = {"json/match_1234567890.json": "hash"}
        with self.assertRaisesRegex(ValueError, "drop a match"):
            gce_sync.validate_update(before, before, {})

    def test_conflict_preserves_both_edited_versions(self):
        name = "json/match_1234567890.json"
        local = self.root / name
        old = local.read_bytes()
        deploy_gcp.sync_state(["1234567890"], self.root)
        new = json.dumps(dict(self.game, duration=500)).encode()
        response = {"before": {name: gce_sync.digest(new)}, "files": {name: gce_sync.encode(new)}}
        local.write_bytes(old + b"\n")
        with self.assertRaises(ValueError):
            deploy_gcp.merge_remote(response, self.root)
        self.assertEqual(local.read_bytes(), old + b"\n")
        local.write_bytes(old)
        self.assertEqual(deploy_gcp.merge_remote(response, self.root), 1)
        self.assertEqual(local.read_bytes(), new)

    def test_download_rejects_paths_outside_match_folder(self):
        name = "json/../config.json"
        data = b"{}"
        response = {"before": {name: gce_sync.digest(data)}, "files": {name: gce_sync.encode(data)}}
        with self.assertRaises(ValueError):
            deploy_gcp.merge_remote(response, self.root)
        self.assertFalse((self.root/"config.json").exists())

    def test_public_release_rolls_back_after_partial_failure(self):
        stage = self.root / "state"
        (stage / "docs").mkdir(parents=True)
        page = self.root / "docs/index.html"
        page.write_bytes(b"old")
        (stage / "docs/index.html").write_bytes(b"new")
        with patch.object(gce_publish, "ROOT", self.root), tempfile.TemporaryDirectory(dir=page.parent) as web:
            with self.assertRaises(FileNotFoundError):
                gce_publish.publish_files(stage, Path(web), ["docs/index.html", "docs/missing.js"])
        self.assertEqual(page.read_bytes(), b"old")

    def test_incremental_deploy_only_deletes_public_files(self):
        self.assertEqual(gce_sync.WEB.as_posix(), "/var/www/dota-inhouse")
        with patch.object(gce_sync.subprocess, "run") as run:
            gce_sync.rsync("src", gce_sync.PRIVATE / "json", "dota:dota", "D700,F600")
        self.assertFalse(any("--delete" in arg for arg in run.call_args.args[0]))
        with self.assertRaises(ValueError):
            gce_sync.rsync("src", gce_sync.PRIVATE, "dota:dota", "D700,F600", "--delete-delay")


if __name__ == "__main__":
    unittest.main()
