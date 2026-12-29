"""Incremental GCE transfer protocol. Executed over SSH, with a fixed destination."""
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

APP = Path("/opt/dota-inhouse")
PRIVATE = Path("/var/lib/dota-inhouse")
WEB = Path("/var/www/dota-inhouse")
CACHE = "state/steam_profiles.json"
INDEX = "state/index.json"
MATCH = re.compile(r"json/match_(\d{7,12})\.json")
SERVICES = {"upload_service/server.js": "dota-upload", "cloudfunctions/roll-ai/index.js": "dota-ai"}
GENERATORS = (
    "balance.py", "gce_publish.py", "hero_stats.py", "make_match_data.py", "make_web.py",
    "match_titles.py", "player_data.py", "rating.py", "release_preflight.py", "stats.py",
    "steam_profiles.py", "web_safety.py", "gcp.json",
)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(data):
    return base64.b64encode(data).decode("ascii")


def pack(obj):
    return gzip.compress(json.dumps(obj, separators=(",", ":")).encode(), compresslevel=3)


def unpack(data):
    return json.loads(gzip.decompress(data))


def location(name):
    if name.startswith("docs/"):
        return WEB / name[5:]
    if MATCH.fullmatch(name) or name in (INDEX, CACHE):
        return PRIVATE / name
    return APP / name


def snapshot(names):
    names = set(names) | {INDEX, CACHE}
    for path in (PRIVATE / "json").glob("match_*.json"):
        name = "json/" + path.name
        if MATCH.fullmatch(name):
            names.add(name)
    result = {}
    for name in names:
        path = location(name)
        if path.is_symlink() or path.resolve() != path:
            raise ValueError("unexpected symlink: " + name)
        if path.is_file():
            result[name] = digest(path.read_bytes())
    ids = {m[1] for name in result if (m := MATCH.fullmatch(name))}
    if not ids or ids != set(map(str, json.loads((PRIVATE / INDEX).read_bytes())["ids"])):
        raise ValueError("server index and matches differ")
    return result


def validate_update(before, current, wanted):
    if before != current:
        raise ValueError("GCE changed while building; rerun deployment")
    if any(MATCH.fullmatch(name) and name not in wanted for name in current):
        raise ValueError("refusing to drop a match")
    if not {"docs/index.html", "docs/data/matches.js", INDEX, *GENERATORS, *SERVICES} <= wanted.keys():
        raise ValueError("incomplete deployment")
    for name in wanted:
        if not re.fullmatch(r"(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+", name):
            raise ValueError("invalid path")
        if not (name in (*GENERATORS, *SERVICES, INDEX, CACHE) or MATCH.fullmatch(name)
                or name.startswith("docs/") or re.fullmatch(r"[\w-]+\.json", name)):
            raise ValueError("invalid destination")


def rsync(source, target, owner, mode, *options):
    if any(option.startswith("--delete") for option in options) and target != WEB:
        raise ValueError("only the public site may be pruned")
    subprocess.run(["rsync", "-rcpt", "--delay-updates", "--chown=" + owner, "-og",
                    "--chmod=" + mode, *options, str(source) + "/", str(target) + "/"], check=True)


def publish(req, current, stage):
    wanted = req["wanted"]
    validate_update(req["before"], current, wanted)
    restart = []
    for name, sha in wanted.items():
        path = location(name)
        changed = sha != current.get(name)
        if not changed and not name.startswith("docs/"):
            continue
        data = base64.b64decode(req["files"][name], validate=True) if changed else path.read_bytes()
        if digest(data) != sha or path.resolve() != path:
            raise ValueError("bad content or target: " + name)
        if name.startswith("docs/"):
            dest = stage / name
        elif MATCH.fullmatch(name) or name in (INDEX, CACHE):
            dest = stage / "private" / name
        else:
            dest = stage / "app" / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        if MATCH.fullmatch(name):
            mirror = stage / "private/state" / dest.name
            mirror.parent.mkdir(parents=True, exist_ok=True)
            os.link(dest, mirror)
        if name in SERVICES:
            subprocess.run(["node", "--check", str(dest)], check=True)
            restart.append(SERVICES[name])
    if "dota-upload" in restart and any((PRIVATE / "uploads").iterdir()):
        raise ValueError("upload in progress, retry after completion")
    if "roles.json" in current and "roles.json" not in wanted:
        raise ValueError("roles.json missing locally; reconcile role overrides first")
    if (stage / "app").exists():
        rsync(stage / "app", APP, "root:root", "D755,F644")
        for p in (stage / "app").glob("*.*"):
            shutil.chown(APP / p.name, group="dota")
            (APP / p.name).chmod(0o640)
    for folder in ("json", "state"):
        src = stage / "private" / folder
        if src.exists():
            rsync(src, PRIVATE / folder, "dota:dota", "D700,F600")
    # The document root is the only mirror with deletions. Never mirror a parent or a user path.
    rsync(stage / "docs", WEB, "dota:dota", "D755,F644", "--delete-delay", "--exclude=/.well-known/")
    if restart:
        subprocess.run(["systemctl", "restart", *restart], check=True)


def main():
    import fcntl
    import urllib.request
    import time
    req = unpack(sys.stdin.buffer.read())
    for p in (WEB, APP, PRIVATE, PRIVATE / "json", PRIVATE / "state"):
        if p.resolve() != p or not p.is_dir():
            raise ValueError("unexpected layout")
    with (PRIVATE / "state/.publish.lock").open("rb") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = snapshot(req["names"])
        if req["action"] == "pull":
            changes = {n: encode(location(n).read_bytes()) for n, h in current.items()
                       if (MATCH.fullmatch(n) or n == CACHE) and req["known"].get(n) != h}
            sys.stdout.buffer.write(pack({"before": current, "files": changes}))
            return
        if req["action"] != "publish":
            raise ValueError("unknown request")
        with tempfile.TemporaryDirectory() as tmp:
            publish(req, current, Path(tmp))
        for i in range(10):
            try:
                with urllib.request.urlopen("http://127.0.0.1:8099/health", timeout=3) as response:
                    health = json.load(response)
                if health["ok"]:
                    sys.stdout.buffer.write(pack(health))
                    return
            except OSError:
                time.sleep(0.5)
        raise RuntimeError("upload service not ready")


if __name__ == "__main__":
    main()
