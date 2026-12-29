"""Build locally, reconcile new web uploads, then publish only changed files over SSH."""
import argparse
import base64
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

import scan_new
import steam_profiles
from deploy import gce_sync as sync
from gce_publish import CONFIG_FILES, PUBLIC, ROOT, index_bytes, validate_public
from release_preflight import dataset_report


def remote(target, request):
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_@.-]*", target):
        raise ValueError("SSH 目标无效")
    helper = Path(sync.__file__).read_text(encoding="utf-8")
    command = "sudo -n python3 -I -c " + shlex.quote(helper)
    result = subprocess.run(
        ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=15",
         "-oServerAliveInterval=10", target, command],
        input=sync.pack(request), stdout=subprocess.PIPE, check=True, timeout=240,
    )
    return sync.unpack(result.stdout)


def replace(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file() and path.read_bytes() == data:
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
    try:
        os.replace(f.name, path)
    finally:
        Path(f.name).unlink(missing_ok=True)


def sync_state(ids, root=ROOT):
    for mid in ids:
        name = f"match_{mid}.json"
        replace(root / "state" / name, (root / "json" / name).read_bytes())
    replace(root / sync.INDEX, index_bytes(ids))


def merge_remote(response, root=ROOT):
    pending = {}
    for name, content in response["files"].items():
        data = base64.b64decode(content, validate=True)
        if sync.digest(data) != response["before"][name]:
            raise ValueError("下载内容不完整")
        if name == sync.CACHE:
            continue
        match = sync.MATCH.fullmatch(name)
        if not match or str(json.loads(data)["match_id"]) != match[1]:
            raise ValueError("远端文件名或比赛 ID 无效")
        local = root / name
        previous = root / "state" / local.name
        if local.exists():
            if not previous.exists():
                raise ValueError(f"{name} 与 GCE 不同且缺少上次同步记录，请先核对")
            if previous.read_bytes() == data:
                continue  # Only the local copy changed.
            if previous.read_bytes() != local.read_bytes():
                raise ValueError(f"{name} 本地与 GCE 均已变更，保留双方版本，请先合并")
        pending[local] = data
    for path, data in pending.items():
        replace(path, data)
        replace(root / "state" / path.name, data)
    if sync.CACHE in response["files"]:
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "cache.json"
            source.write_bytes(base64.b64decode(response["files"][sync.CACHE]))
            steam_profiles.merge_cache(source, root / sync.CACHE)
    return len(pending)


def pull(target):
    names = [*CONFIG_FILES, *sync.GENERATORS, *sync.SERVICES, *("docs/" + f for f in PUBLIC)]
    names.extend(p.relative_to(ROOT).as_posix() for p in (ROOT / "docs/assets/bio-bg").glob("*.webp")
                 if re.fullmatch(r"p_[a-f0-9]+\.webp", p.name))
    known = {}
    for path in [*(ROOT / "json").glob("match_*.json"), ROOT / sync.CACHE]:
        name = path.relative_to(ROOT).as_posix()
        if (sync.MATCH.fullmatch(name) or name == sync.CACHE) and path.is_file():
            known[name] = sync.digest(path.read_bytes())
    response = remote(target, {"action": "pull", "names": names, "known": known})
    count = merge_remote(response)
    print(f"已同步 {count} 场新增或重新解析的比赛")
    return names, response["before"]


def build(no_avatar_refresh):
    scan_new.scan()
    report = dataset_report()
    if not report["ready"]:
        raise ValueError("比赛数据不完整，已停止。请运行 python release_preflight.py 核对")
    env = dict(os.environ, PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
    subprocess.run([sys.executable, "stats.py"], cwd=ROOT, check=True, env=env, stdout=subprocess.DEVNULL)
    command = [sys.executable, "make_web.py"]
    if no_avatar_refresh:
        command.append("--no-avatar-refresh")
    subprocess.run(command, cwd=ROOT, check=True, env=env)
    return report["ids"]


def package(ids, before):
    public = validate_public(ROOT, ids)
    names = [*sync.GENERATORS, *sync.SERVICES, *("docs/" + f for f in public),
             *(f"json/match_{mid}.json" for mid in ids)]
    names.extend(f for f in (*CONFIG_FILES, sync.CACHE) if (ROOT / f).is_file())
    wanted, changes = {}, {}

    def include(name, data):
        sha = sync.digest(data)
        wanted[name] = sha
        if before.get(name) != sha:
            changes[name] = sync.encode(data)

    for name in names:
        path = ROOT / name
        if path.is_symlink() or path.resolve() != path:
            raise ValueError("拒绝发布链接文件 " + name)
        include(name, path.read_bytes())
    include(sync.INDEX, index_bytes(ids))
    sync.validate_update(before, before, wanted)
    return wanted, changes


def main():
    parser = argparse.ArgumentParser(description="对黑助手 GCE 增量发布")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--dry-run", action="store_true", help="只构建和校验，不连接 GCE")
    modes.add_argument("--pull-only", action="store_true", help="只同步 GCE 比赛与头像缓存")
    parser.add_argument("--no-avatar-refresh", action="store_true", help="使用已有头像缓存")
    args = parser.parse_args()
    conf = json.loads((ROOT / "gcp.json").read_text(encoding="utf-8"))
    if conf["remote_dir"] != sync.WEB.as_posix() or "DEPLOY_DIR" in os.environ:
        raise ValueError("只允许发布到 /var/www/dota-inhouse")
    target = os.environ.get("DEPLOY_TARGET", conf["ssh_target"])
    names, before = ([], {}) if args.dry_run else pull(target)
    if args.pull_only:
        return
    ids = build(args.no_avatar_refresh or args.dry_run)
    wanted, changes = package(ids, before)
    if args.dry_run:
        print(f"构建和校验通过，共 {len(ids)} 场，未连接 GCE")
        return
    print(f"向 {target} 同步 {len(changes)} 个变更文件，清理过期网页资源")
    health = remote(target, {"action": "publish", "names": names, "before": before,
                             "wanted": wanted, "files": changes})
    if not health["ok"] or health["matches"] != len(ids):
        raise RuntimeError("发布后上传服务或场次校验失败")
    sync_state(ids)
    print(f"GCE 已发布 {len(ids)} 场  {conf['site_url']}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        print("发布中止", exc if not isinstance(exc, subprocess.SubprocessError)
              else "SSH 或构建命令未成功，请查看上面的错误", file=sys.stderr)
        sys.exit(1)
