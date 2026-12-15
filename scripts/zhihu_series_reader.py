"""Read a column's series statistics through a signed-in Mac and verify the reply."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import shlex
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.parse import urlencode


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def reader_version():
    paths = (Path(__file__), Path(__file__).with_name("zhihu-client.py"))
    return sha256(b"\0".join(p.read_text(encoding="utf-8").encode() for p in paths))


class MacColumnReader:
    """Expose only the authenticated identity and the configured column's GET resources."""

    def __init__(self, script, column_id):
        self.script = script
        self.column = "https://zhuanlan.zhihu.com/api/columns/" + column_id
        self.deadline = time.monotonic() + 18

    def _get(self, url, params=None):
        if url not in ("https://www.zhihu.com/api/v4/me", self.column, self.column + "/articles"):
            raise ValueError("unexpected_series_resource")
        if params is not None:
            if (url != self.column + "/articles" or set(params) != {"limit", "offset"}
                    or params["limit"] != 20 or type(params["offset"]) is not int
                    or not 0 <= params["offset"] <= 10000):
                raise ValueError("invalid_series_page")
            url += "?" + urlencode(params)
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError("series_read_deadline")
        with TemporaryDirectory(prefix="wakewire-series-") as work:
            output = Path(work) / "response.html"
            subprocess.run(["/usr/bin/osascript", self.script, url, str(output)], check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=remaining)
            if not 0 < output.stat().st_size <= 4_000_000:
                raise ValueError("series_response_size")
            return json.loads(output.read_text(encoding="utf-8-sig"))


def read_native_series(raw, tab_reader, series_stats):
    if sys.platform != "darwin" or len(raw) > 2048:
        raise ValueError("invalid_series_request")
    query = json.loads(raw)
    if (set(query) != {"columnId", "authorHash", "readerVersion"}
            or not re.fullmatch(r"[A-Za-z0-9_-]+", query["columnId"])
            or not re.fullmatch(r"[0-9a-f]{64}", query["authorHash"])
            or query["readerVersion"] != reader_version()):
        raise ValueError("invalid_series_request")
    client = MacColumnReader(tab_reader, query["columnId"])
    account = client._get("https://www.zhihu.com/api/v4/me")
    if (account.get("is_anonymous") or account.get("error") or not account.get("id")
            or sha256(account["id"].encode()) != query["authorHash"]):
        raise ValueError("series_account_changed")
    return {"requestHash": sha256(raw), "stats": series_stats(client, query["columnId"])}


def remote_series(worker, account_id, column_id):
    host = worker["host"]
    paths = [worker[key] for key in ("python", "script", "tabReader")]
    if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", host)
            or any(not PurePosixPath(p).is_absolute() or any(ord(c) < 32 for c in p) for p in paths)
            or PurePosixPath(paths[1]).name != "zhihu-client.py"):
        raise ValueError("invalid_series_worker")
    query = {"columnId": column_id, "authorHash": sha256(account_id.encode()),
             "readerVersion": reader_version()}
    raw = json.dumps(query, separators=(",", ":")).encode()
    command = shlex.join([paths[0], "-B", "-X", "utf8", paths[1], "--native-series", paths[2]])
    ssh = [worker.get("sshExecutable", "ssh"), "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
           "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=5", host, command]
    try:
        result = subprocess.run(ssh, input=raw, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                check=True, timeout=25, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if len(result.stdout) > 2048:
            return None
        reply = json.loads(result.stdout)
        data = reply["data"]
        stats = data["stats"]
        if (reply["ok"] is True and data["requestHash"] == sha256(raw)
                and set(stats) == {"publishedCount", "maxOrdinal"}
                and all(type(n) is int and 0 <= n <= 2**53 - 1 for n in stats.values())
                and stats["publishedCount"] <= 10000):
            return stats
    except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError):
        pass
    return None
