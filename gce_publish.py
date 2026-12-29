"""Shared checks and staged publication for the GCE replay service."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

from release_preflight import dataset_report, public_matches

ROOT = Path(__file__).resolve().parent
GENERATED = ("data/matches.js", "data/biographies.js", "index.html")
CONFIG_FILES = (
    "aliases.json", "legacy_identities.json", "roles.json", "baselines.json", "mmr.json",
    "hero_names_zh.json", "ability_names_zh.json", "item_names_zh.json", "item_aliases.json",
    "item_ids.json", "item_costs.json",
)
PUBLIC = set(GENERATED) | {
    "app.css", "app.js", "player_profiles.css", "player_profiles.js", "roll_engine.js",
    "data/biographies.json", "hero_portraits.json", "item_icons.json",
    "vendor/marked.umd.js", "vendor/marked.LICENSE", "vendor/purify.min.js", "vendor/purify.LICENSE",
}


def validate_public(root, ids, generated_only=False):
    docs = root / "docs"
    matches = public_matches(root)
    if not matches or len(matches) != len(ids) or {str(m["id"]) for m in matches} != set(ids):
        raise ValueError("比赛明细和原始比赛清单不一致")
    html = (docs / "index.html").read_text(encoding="utf-8")
    for marker in ('const AI_ENDPOINT = "/api/roll-ai"', 'const UPLOAD_ENDPOINT = "/api/upload"',
                   f"const MATCH_COUNT = {len(ids)};"):
        if marker not in html:
            raise ValueError("网页接口或场次数不正确，请重新生成")
    names = set(GENERATED) if generated_only else PUBLIC.copy()
    if not generated_only:
        names.update(p.relative_to(docs).as_posix() for p in (docs / "assets/bio-bg").glob("*.webp")
                     if re.fullmatch(r"p_[a-f0-9]+\.webp", p.name))
    for name in names:
        path = docs / name
        if not path.is_file() or path.is_symlink() or docs.resolve() not in path.resolve().parents:
            raise ValueError(f"缺少或不允许发布 {name}")
        if path.suffix != ".webp" and re.search(
                rb'7656119\d{10}|sk-[a-zA-Z0-9_-]{28,}|tcloudbase(?:app)?\.com|"steamid"', path.read_bytes(), re.I):
            raise ValueError(f"发现私有数据或旧端点，停止发布 {name}")
    return sorted(names)


def index_bytes(ids):
    h = hashlib.sha256()
    for name in CONFIG_FILES:
        h.update(name.encode())
        if (ROOT / name).is_file():
            h.update((ROOT / name).read_bytes())
    return json.dumps({"ids": sorted(ids), "config_hash": h.hexdigest(),
                       "updates": {"count": len(ids)}}, indent=2).encode()


def ingest(candidate, force=False):
    """Called under the same state/.publish.lock as the SSH deployment."""
    if not re.fullmatch(r"match_\d{7,12}\.json", candidate.name):
        raise ValueError("比赛 ID 无效")
    original = ROOT / "json" / candidate.name
    if original.exists() and not force:
        raise ValueError("比赛已经存在")
    with tempfile.TemporaryDirectory(dir=ROOT / "state") as tmp:
        stage = Path(tmp)
        data = stage / "json"
        data.mkdir()
        for p in (ROOT / "json").glob("match_*.json"):
            if re.fullmatch(r"match_\d+\.json", p.name) and p.name != candidate.name:
                os.link(p, data / p.name)
        shutil.copyfile(candidate, data / candidate.name)
        (stage / "state").mkdir()
        shutil.copyfile(ROOT / "state/index.json", stage / "state/index.json")
        report = dataset_report(ROOT, stage)
        if not report["ready"]:
            raise ValueError("比赛数据不完整，保留上一版")
        for args in (["stats.py", str(data)], ["make_web.py", "--matches-dir", str(data),
                                                "--output-dir", str(stage / "docs")]):
            subprocess.run([sys.executable, *args], cwd=ROOT, check=True, timeout=95,
                           stdout=subprocess.DEVNULL)
        validate_public(stage, report["ids"], generated_only=True)
        (stage / "state/index.json").write_bytes(index_bytes(report["ids"]))
        shutil.copyfile(candidate, stage / "state" / candidate.name)
        files = ["json/" + candidate.name, "state/" + candidate.name, "state/index.json",
                 *("docs/" + name for name in GENERATED)]
        # systemd can mount public and private trees separately. Each rename and
        # its rollback link must live on the same mount as its destination.
        with tempfile.TemporaryDirectory(dir=ROOT / "docs", prefix=".publish-") as web:
            publish_files(stage, Path(web), files)


def publish_files(stage, web, files):
    backups = {}
    try:
        for rel in files:
            src, dest = stage / rel, ROOT / rel
            if dest.is_symlink():
                raise ValueError("不允许替换链接文件")
            public = rel.startswith("docs/")
            if public:
                src = Path(shutil.copyfile(src, web / dest.name))
            src.chmod(0o644 if public else 0o600)
            backup = (web if public else stage) / f"prev-{len(backups)}"
            if dest.exists():
                os.link(dest, backup)
            os.replace(src, dest)
            backups[dest] = backup
    except Exception:
        for dest, backup in reversed(list(backups.items())):
            if backup.exists():
                os.replace(backup, dest)
            else:
                dest.unlink(missing_ok=True)
        raise


if __name__ == "__main__":
    ingest(Path(sys.argv[1]), sys.argv[2:] == ["--force"])
