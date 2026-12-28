import gzip
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from trajlens import (  # noqa: E402
    iter_local_corpus,
    iter_pasted_trajectories,
    iter_url_trajectories,
    normalize_remote_url,
)
from trajlens.identity import is_unique_trajectory_id  # noqa: E402


class _FakeBinaryResp:
    def __init__(self, data: bytes):
        self._data = data
        self._pos = 0

    def read(self, n: int = -1):
        if n < 0:
            out = self._data[self._pos :]
            self._pos = len(self._data)
            return out
        out = self._data[self._pos : self._pos + n]
        self._pos += len(out)
        return out

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class TestSources(unittest.TestCase):
    def test_normalize_remote_url(self):
        gh = "https://github.com/org/repo/blob/main/traces/run.jsonl"
        self.assertEqual(normalize_remote_url(gh), "https://raw.githubusercontent.com/org/repo/main/traces/run.jsonl")
        hf = "https://huggingface.co/datasets/org/ds/blob/main/data.jsonl"
        self.assertEqual(normalize_remote_url(hf), "https://huggingface.co/datasets/org/ds/resolve/main/data.jsonl")
        with self.assertRaises(ValueError):
            normalize_remote_url("file:///etc/passwd")

    def test_iter_url_trajectories(self):
        jsonl_bytes = (
            json.dumps({"id": "u1", "trajectory": [{"role": "user", "content": "hi"}]}) + "\n"
        ).encode("utf-8")
        with patch("urllib.request.urlopen", return_value=_FakeBinaryResp(jsonl_bytes)):
            recs = list(iter_url_trajectories("https://example.com/run.jsonl", limit=5))
        self.assertEqual(len(recs), 1)
        self.assertTrue(is_unique_trajectory_id(recs[0].run_id))
        self.assertEqual(recs[0].metadata.get("source_name"), "u1")
        self.assertTrue(recs[0].source.startswith("url:"))

    def test_iter_pasted_trajectories(self):
        pasted = json.dumps([
            {"id": "p1", "messages": [{"role": "user", "content": "a"}]},
            {"id": "p2", "messages": [{"role": "user", "content": "b"}]},
        ])
        recs = list(iter_pasted_trajectories(pasted))
        self.assertEqual(len(recs), 2)
        self.assertTrue(all(is_unique_trajectory_id(r.run_id) for r in recs))
        self.assertNotEqual(recs[0].run_id, recs[1].run_id)
        self.assertEqual([r.metadata.get("source_name") for r in recs], ["p1", "p2"])

    def test_iter_local_corpus_gz_and_traj(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            gz_path = d / "part-000.jsonl.gz"
            with gzip.open(gz_path, "wt", encoding="utf-8") as fp:
                fp.write(json.dumps({"instance_id": "row-1", "messages": [{"role": "user", "content": "x"}]}) + "\n")
            traj_path = d / "demo.traj"
            traj_path.write_text(
                json.dumps({"info": {"instance_id": "swe-9"}, "trajectory": [{"thought": "t", "action": "ls", "observation": "ok"}]}),
                encoding="utf-8",
            )
            recs = list(iter_local_corpus(d, limit=10))
            self.assertEqual(len(recs), 2)
            ids = {r.run_id for r in recs}
            self.assertEqual(len(ids), 2)
            self.assertTrue(all(is_unique_trajectory_id(i) for i in ids))
            self.assertEqual({r.metadata.get("instance_id") for r in recs}, {"row-1", "swe-9"})


if __name__ == "__main__":
    unittest.main()
