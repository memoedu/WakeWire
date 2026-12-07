"""Select tasks from the actual PR diff; unrecognized source changes run both systems."""
import json
import os
from pathlib import PurePosixPath
import subprocess

base = os.environ["DIFF_BASE"]
if not base or not base.strip("0"):
    base = subprocess.check_output(["git","hash-object","-t","tree","--stdin"],input=b"").decode().strip()
out = subprocess.check_output(["git","diff","--no-renames","--name-only","-z",base,"HEAD"])
paths = [PurePosixPath(p.decode()) for p in out.split(b"\0") if p]
def doc_only(p):
    return p.suffix.lower() == ".md" and p.parts[0] not in {"plugin", ".github"} and p.name != "SKILL.md"
source = [p for p in paths if not doc_only(p)]
mac = any("linux" not in [s.lower() for s in p.parts] for p in source)
plugin = any(p.parts[0] in {".github","plugin","src","scripts"} or p.name in {"package.json","package-lock.json","SKILL.md"} for p in source)
with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as f:
    print("test="+str(bool(source)).lower(), file=f)
    print("plugin="+str(plugin).lower(), file=f)
    print("systems="+json.dumps(["ubuntu-latest","macos-latest"] if mac else ["ubuntu-latest"]), file=f)
