"""Download the full Hugging Face dataset `aisa-group/PostTrainBench-Trajectories`.

The repository holds 100k+ files under `{run}/{trajectory}/...`, so the Hub's
recursive tree endpoint times out on a single repo-wide request.  This script
walks one top-level directory at a time (small responses), writes a manifest,
then downloads every file with resume support and bounded concurrency.

Usage:
    python scripts/fetch_posttrainbench.py --index-only
    python scripts/fetch_posttrainbench.py --workers 16
    python scripts/fetch_posttrainbench.py --only-solve   # traces only (debug)
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import sys
import threading
import time
import urllib.parse
from pathlib import Path

import requests

sys.dont_write_bytecode = True
BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
sys.path.insert(0, str(BACKEND_DIR))

from trajlens.env import user_data_dir  # noqa: E402

REPO = "aisa-group/PostTrainBench-Trajectories"
API_ROOT = "https://huggingface.co/api/datasets"
RESOLVE_ROOT = f"https://huggingface.co/datasets/{REPO}/resolve/main"
USER_DATA_DIR = user_data_dir()
DEFAULT_DEST = USER_DATA_DIR / "downloads" / "PostTrainBench-Trajectories"
DEFAULT_MANIFEST = USER_DATA_DIR / "downloads" / "ptb" / "manifest.json"

_local = threading.local()


def session() -> requests.Session:
    s = getattr(_local, "s", None)
    if s is None:
        s = requests.Session()
        s.headers["User-Agent"] = "trajlens-posttrainbench-fetcher/1.0"
        _local.s = s
    return s


def get_json(url: str, retries: int = 8, timeout: int = 45):
    last = None
    for attempt in range(retries):
        try:
            r = session().get(url, timeout=timeout)
            if r.status_code == 200:
                return r.json()
            last = f"HTTP {r.status_code}: {r.text[:160]}"
            if r.status_code in (429, 500, 502, 503, 504):
                time.sleep(min(20, 1.5 * (attempt + 1)))
                continue
            raise RuntimeError(last)
        except Exception as exc:  # SSL EOF, timeouts, connection resets
            last = exc
            time.sleep(min(12, 1.0 * (attempt + 1)))
    raise RuntimeError(f"GET failed after {retries} retries: {url} ({last})")


def list_top_dirs() -> list[str]:
    data = get_json(f"{API_ROOT}/{REPO}/tree/main")
    return sorted(x["path"] for x in data if x.get("type") == "directory")


def list_tree(prefix: str) -> list[dict]:
    """Recursive listing for one top-level directory, paginated via Link header."""
    url = f"{API_ROOT}/{REPO}/tree/main/{urllib.parse.quote(prefix)}?recursive=true"
    out: list[dict] = []
    while url:
        last = None
        data = None
        for attempt in range(8):
            try:
                r = session().get(url, timeout=45)
                if r.status_code == 200:
                    data = r.json()
                    link = r.headers.get("Link") or ""
                    nxt = None
                    for part in link.split(","):
                        if 'rel="next"' in part:
                            nxt = part.split(";")[0].strip().strip("<>")
                    url = nxt
                    break
                last = f"HTTP {r.status_code}: {r.text[:160]}"
                if r.status_code in (429, 500, 502, 503, 504):
                    time.sleep(min(20, 1.5 * (attempt + 1)))
                    continue
                raise RuntimeError(last)
            except Exception as exc:
                last = exc
                time.sleep(min(12, 1.0 * (attempt + 1)))
        if data is None:
            raise RuntimeError(f"tree listing failed for {prefix}: {last}")
        out.extend(data)
    return out


def build_manifest(dest: Path, manifest_path: Path, workers: int = 4) -> list[dict]:
    tops = list_top_dirs()
    print(f"[index] top-level directories: {len(tops)}", flush=True)
    files: list[dict] = []

    def work(top: str):
        entries = list_tree(top)
        rows = []
        for x in entries:
            if x.get("type") != "file":
                continue
            rows.append({"path": x["path"], "size": int(x.get("size") or 0)})
        return top, rows

    done = 0
    with cf.ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {pool.submit(work, t): t for t in tops}
        for fut in cf.as_completed(futs):
            top = futs[fut]
            try:
                _, rows = fut.result()
                files.extend(rows)
            except Exception as exc:
                print(f"[index] FAILED {top}: {exc}", flush=True)
            done += 1
            if done % 10 == 0:
                print(f"[index] {done}/{len(tops)} dirs, {len(files)} files", flush=True)

    # Root files (README.md, .gitattributes)
    for name in ("README.md", ".gitattributes"):
        try:
            r = session().head(f"{RESOLVE_ROOT}/{name}", timeout=30, allow_redirects=True)
            size = int(r.headers.get("Content-Length") or r.headers.get("X-Linked-Size") or 0)
            if r.status_code == 200:
                files.append({"path": name, "size": size})
        except Exception:
            pass

    files.sort(key=lambda x: x["path"])
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps({"repo": REPO, "files": files}, ensure_ascii=False), encoding="utf-8")
    total = sum(f["size"] for f in files)
    print(f"[index] files={len(files)} total={total / 1e9:.2f} GB -> {manifest_path}", flush=True)
    return files


def download_one(rel: str, size: int, dest: Path, only_solve: bool = False) -> tuple[str, str, int]:
    if only_solve and not rel.endswith("/solve_out.txt"):
        return rel, "skip", 0
    target = dest / rel
    if target.exists() and (size <= 0 or target.stat().st_size == size):
        return rel, "cached", size
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".part")
    url = f"{RESOLVE_ROOT}/{urllib.parse.quote(rel)}"
    last = None
    for attempt in range(6):
        try:
            with session().get(url, stream=True, timeout=(20, 120)) as r:
                if r.status_code != 200:
                    last = f"HTTP {r.status_code}"
                    if r.status_code in (429, 500, 502, 503, 504):
                        time.sleep(2 * (attempt + 1))
                        continue
                    return rel, f"error:{last}", 0
                got = 0
                with open(tmp, "wb") as fh:
                    for chunk in r.iter_content(1024 * 256):
                        if chunk:
                            fh.write(chunk)
                            got += len(chunk)
            if size > 0 and got != size:
                last = f"size mismatch {got}!={size}"
                time.sleep(1.5 * (attempt + 1))
                continue
            os.replace(tmp, target)
            return rel, "ok", got
        except Exception as exc:
            last = str(exc)[:160]
            time.sleep(min(10, 1.5 * (attempt + 1)))
    try:
        if tmp.exists():
            tmp.unlink()
    except OSError:
        pass
    return rel, f"error:{last}", 0


def download_all(files: list[dict], dest: Path, workers: int, only_solve: bool) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    total_bytes = sum(f["size"] for f in files)
    lock = threading.Lock()
    state = {"done": 0, "bytes": 0, "errors": 0, "t0": time.time()}
    errors: list[tuple[str, str]] = []

    def task(f: dict):
        rel, status, n = download_one(f["path"], f["size"], dest, only_solve=only_solve)
        with lock:
            state["done"] += 1
            state["bytes"] += n
            if status.startswith("error"):
                state["errors"] += 1
                errors.append((rel, status))
            if state["done"] % 200 == 0 or state["done"] == len(files):
                el = time.time() - state["t0"]
                mb = state["bytes"] / 1e6
                print(
                    f"[dl] {state['done']}/{len(files)} files, {mb:.1f} MB, "
                    f"{mb / max(el, 0.1):.2f} MB/s, errors={state['errors']}",
                    flush=True,
                )

    pending = [f for f in files if not only_solve or f["path"].endswith("/solve_out.txt")]
    with cf.ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(task, pending))
    if errors:
        print(f"[dl] {len(errors)} errors, retrying once...", flush=True)
        for rel, _ in errors:
            size = next((f["size"] for f in files if f["path"] == rel), 0)
            r2, st2, _ = download_one(rel, size, dest, only_solve=only_solve)
            if st2.startswith("error"):
                print(f"[dl] STILL FAILED {rel}: {st2}", flush=True)
    print(f"[dl] finished in {time.time() - state['t0']:.0f}s, total bytes {total_bytes / 1e9:.2f} GB", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dest", default=str(DEFAULT_DEST))
    ap.add_argument("--manifest", default=str(DEFAULT_MANIFEST))
    ap.add_argument("--workers", type=int, default=12)
    ap.add_argument("--index-workers", type=int, default=4)
    ap.add_argument("--index-only", action="store_true")
    ap.add_argument("--only-solve", action="store_true", help="download only */solve_out.txt traces")
    ap.add_argument("--reuse-manifest", action="store_true")
    args = ap.parse_args()

    dest = Path(args.dest)
    manifest_path = Path(args.manifest)
    if args.reuse_manifest and manifest_path.exists():
        files = json.loads(manifest_path.read_text(encoding="utf-8"))["files"]
    else:
        files = build_manifest(dest, manifest_path, workers=args.index_workers)
    if args.index_only:
        return
    download_all(files, dest, args.workers, args.only_solve)


if __name__ == "__main__":
    main()
