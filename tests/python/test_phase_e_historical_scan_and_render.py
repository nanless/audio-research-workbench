import copy
import hashlib
import importlib.util
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts"
sys.path.insert(0, str(SCRIPTS))
sys.path.insert(0, str(ROOT / "tests" / "python"))

import historical_page_scan as page_scan  # noqa: E402
import runtime_guard  # noqa: E402
from project_env_isolation import (  # noqa: E402
    isolate_module_environment,
    restore_environment_after,
)
from test_publish_to_blog import (  # noqa: E402
    llm_api_ephemeral_figure_fixture,
    llm_api_publication_fixture,
)

setUpModule, tearDownModule = isolate_module_environment()

SPEC = importlib.util.spec_from_file_location(
    "historical_page_render_phase_e",
    str(SCRIPTS / "historical-page-render.py"),
)
renderer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(renderer)


def run_git(repo, *args):
    subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


def init_hugo_blog_repo(root: Path, pages: dict[str, str]):
    repo = root / "blog"
    posts = repo / "content" / "posts"
    posts.mkdir(parents=True)
    (repo / "hugo.yaml").write_text(
        'baseURL: "https://example.test/blog/"\nlanguageCode: zh-CN\n',
        encoding="utf-8",
    )
    for rel, content in pages.items():
        target = posts / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.name", "Test")
    run_git(repo, "config", "user.email", "test@example.com")
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "initial")
    remote = root / "remote.git"
    run_git(root, "init", "--bare", str(remote))
    run_git(repo, "remote", "add", "origin", str(remote))
    run_git(repo, "push", "-u", "origin", "main")
    return repo


def make_conference_paper_fixture():
    paper = llm_api_publication_fixture()
    paper.pop("arxivId", None)
    paper["directPaperId"] = "conference:interspeech:2026:conference-paper-id:lahtinen26_interspeech"
    paper["analysis"] += (
        "\n\n## 标签\n#语音识别 #Transformer #低资源\n"
        "主任务标签: #语音识别\n主方法标签: #Transformer\n补充标签: #低资源"
    )
    paper["analysisManifest"]["stages"]["scoringAudit"]["outputAnalysisSha256"] = (
        hashlib.sha256(paper["analysis"].encode("utf-8")).hexdigest()
    )
    return paper


def make_arxiv_v2_packet():
    paper = llm_api_ephemeral_figure_fixture()
    paper["directPaperId"] = f'arxiv:{paper["arxivId"]}'
    paper["analysis"] += (
        "\n\n## 标签\n#音乐源分离 #Transformer #鲁棒性\n"
        "主任务标签: #音乐源分离\n主方法标签: #Transformer"
    )
    publisher = renderer.load_publish_to_blog()
    parsed = publisher.parse_analysis(paper["analysis"])
    analysis_sha = hashlib.sha256(paper["analysis"].encode("utf-8")).hexdigest()
    summary_sha = hashlib.sha256(parsed["summary"].encode("utf-8")).hexdigest()
    projection_sha = publisher._analysis_sha256_ignoring_core_summary_body(paper["analysis"])
    core_stage = paper["analysisManifest"]["stages"]["coreSummaryRepair"]
    core_stage.update(
        {
            "inputAnalysisSha256": analysis_sha,
            "outputAnalysisSha256": analysis_sha,
            "inputSummarySha256": summary_sha,
            "summarySha256": summary_sha,
            "inputStructureProjectionSha256": projection_sha,
            "outputStructureProjectionSha256": projection_sha,
        }
    )
    core_binding = {
        "contractVersion": core_stage["contractVersion"],
        "inputAnalysisSha256": analysis_sha,
        "outputAnalysisSha256": analysis_sha,
        "inputSummarySha256": summary_sha,
        "summarySha256": summary_sha,
        "inputStructureProjectionSha256": projection_sha,
        "outputStructureProjectionSha256": projection_sha,
    }
    core_stage["bindingSha256"] = publisher._stable_json_sha256(core_binding)
    paper["analysisManifest"]["stages"]["structureRepair"]["outputAnalysisSha256"] = analysis_sha
    paper["analysisManifest"]["stages"]["scoringAudit"].update(
        {
            "outputAnalysisSha256": analysis_sha,
            "coreSummaryInputAnalysisSha256": analysis_sha,
            "inputCoreSummarySha256": summary_sha,
            "outputCoreSummarySha256": summary_sha,
        }
    )
    abstract = paper.pop("abstract")
    abstract_sha = hashlib.sha256(abstract.encode("utf-8")).hexdigest()
    paper["freshRewriteProvenance"] = {
        "sourceSnapshotSha256": "a" * 64,
        "sourceSha256": "b" * 64,
        "sourceGeneration": 1,
        "sourceManifestSha256": "c" * 64,
    }
    batch_sha = "e" * 64
    entry_sha = "1" * 64
    arxiv_id = paper["arxivId"]
    v2_sidecar = {
        "contract": renderer.DIRECT_PUBLICATION_METADATA_V2_CONTRACT,
        "version": 2,
        "paperId": paper["directPaperId"],
        "manifestSha256": "d" * 64,
        "atomResponseSha256": batch_sha,
        "batchResponseSha256": batch_sha,
        "batchResponseBytes": 4096,
        "entrySha256": entry_sha,
        "entryBytes": 512,
        "entryByteStart": 200,
        "entryByteEnd": 712,
        "metadataRecordSha256": "f" * 64,
        "abstractSha256": abstract_sha,
        "entryVersion": 1,
        "entryUpdatedAt": "2026-01-01T00:00:00.000Z",
        "publishedAt": "2025-12-31T00:00:00.000Z",
        "observedAt": "2026-01-03T00:00:00.000Z",
        "sourceId": arxiv_id,
        "querySourceId": arxiv_id,
        "sourceCapturedAt": "2026-01-02T00:00:00.000Z",
        "sourceEarliestCapturedAt": "2026-01-02T00:00:00.000Z",
        "sourceLatestCapturedAt": "2026-01-02T00:00:00.000Z",
        "sourceName": f"https://export.arxiv.org/api/query?id_list={arxiv_id},2601.99999&max_results=2",
        "sourceManifestSha256": "c" * 64,
        "sourceSnapshotSha256": "a" * 64,
        "sourceTextSha256": "b" * 64,
        "generation": 1,
    }
    publication_source = {
        "contract": renderer.DIRECT_PUBLICATION_SOURCE_CONTRACT,
        "version": 1,
        "paperId": paper["directPaperId"],
        "sourceSnapshotSha256": "a" * 64,
        "sourceTextSha256": "b" * 64,
        "abstract": abstract,
        "abstractSha256": abstract_sha,
        "metadataSidecar": v2_sidecar,
    }
    return {
        "directStaging": True,
        "paper": paper,
        "publicationSource": publication_source,
        "cohortDate": "2026-09-04",
    }


class PhaseEHistoricalPageScanTests(unittest.TestCase):
    def setUp(self):
        env_patcher = mock.patch.dict(os.environ, {"PAPER_DIGEST_GITHUB_REMOTE": "origin"})
        env_patcher.start()
        self.addCleanup(env_patcher.stop)
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()

    def test_modern_conference_detection_and_unknown_index_never_downgraded(self):
        repo = init_hugo_blog_repo(
            self.root,
            {
                # Modern conference paper via paper_digest_conference_id & source_kind
                "conference-interspeech-2026-lahtinen26.md": (
                    "---\n"
                    'title: "Modern Interspeech Paper"\n'
                    "date: 2026-09-25\n"
                    "draft: false\n"
                    'categories: ["interspeech-2026 论文"]\n'
                    "paper_digest_pipeline_owned: true\n"
                    "paper_digest_page_type: paper\n"
                    "paper_digest_source_kind: conference\n"
                    'paper_digest_conference_id: "interspeech-2026"\n'
                    'paper_digest_paper_id: "conference:interspeech:2026:conference-paper-id:lahtinen26"\n'
                    "---\nBody\n"
                ),
                # Modern conference paper via filename slug conference-<slug>-<year>-*
                "conference-acl-2026-2026-acl-long-1006.md": (
                    "---\n"
                    'title: "Modern ACL Paper"\n'
                    "date: 2026-07-10\n"
                    "draft: false\n"
                    'categories: ["acl-2026 论文"]\n'
                    "paper_digest_page_type: paper\n"
                    "---\nBody\n"
                ),
                # Modern conference summary page
                "conference-interspeech-2026.md": (
                    "---\n"
                    'title: "INTERSPEECH 2026 Summary"\n'
                    "date: 2026-09-25\n"
                    "draft: false\n"
                    'categories: ["interspeech-2026 论文"]\n'
                    "paper_digest_page_type: index\n"
                    "paper_digest_source_kind: conference\n"
                    'paper_digest_conference_id: "interspeech-2026"\n'
                    "---\nSummary\n"
                ),
                # Modern conference task page
                "conference-interspeech-2026-task-asr.md": (
                    "---\n"
                    'title: "INTERSPEECH 2026 ASR Task"\n'
                    "date: 2026-09-25\n"
                    "draft: false\n"
                    'categories: ["interspeech-2026 论文"]\n'
                    'tags: ["语音识别"]\n'
                    "paper_digest_page_type: index\n"
                    "paper_digest_source_kind: conference\n"
                    'paper_digest_conference_id: "interspeech-2026"\n'
                    "---\nTask\n"
                ),
                # Unknown index page without daily date or conference key — MUST NOT downgrade to daily-summary!
                "custom-portal-landing.md": (
                    "---\n"
                    'title: "Portal Overview"\n'
                    "date: 2026-09-25\n"
                    "draft: false\n"
                    "paper_digest_page_type: index\n"
                    "---\nOverview\n"
                ),
                # Regular daily summary
                "2026-09-25.md": (
                    "---\n"
                    'title: "2026-09-25 Daily"\n'
                    "date: 2026-09-25\n"
                    "draft: false\n"
                    'categories: ["论文速递"]\n'
                    "paper_digest_page_type: index\n"
                    "---\nDaily\n"
                ),
            },
        )
        ledger = page_scan.scan_historical_pages(repo)
        by_path = {p["path"]: p for p in ledger["pages"]}
        self.assertEqual(
            by_path["content/posts/conference-interspeech-2026-lahtinen26.md"]["kind"],
            "paper",
        )
        self.assertEqual(
            by_path["content/posts/conference-interspeech-2026-lahtinen26.md"]["scope"],
            {"type": "conference", "key": "interspeech-2026"},
        )
        self.assertEqual(
            by_path["content/posts/conference-acl-2026-2026-acl-long-1006.md"]["kind"],
            "paper",
        )
        self.assertEqual(
            by_path["content/posts/conference-acl-2026-2026-acl-long-1006.md"]["scope"],
            {"type": "conference", "key": "acl-2026"},
        )
        self.assertEqual(
            by_path["content/posts/conference-interspeech-2026.md"]["kind"],
            "conference-summary",
        )
        self.assertEqual(
            by_path["content/posts/conference-interspeech-2026.md"]["scope"],
            {"type": "conference", "key": "interspeech-2026"},
        )
        self.assertEqual(
            by_path["content/posts/conference-interspeech-2026-task-asr.md"]["kind"],
            "conference-task",
        )
        self.assertEqual(
            by_path["content/posts/conference-interspeech-2026-task-asr.md"]["legacyTaskKey"],
            "task-asr",
        )
        # Critical P0 check: unknown index page MUST be unknown-index, NEVER daily-summary!
        self.assertEqual(
            by_path["content/posts/custom-portal-landing.md"]["kind"],
            "unknown-index",
        )
        self.assertNotEqual(
            by_path["content/posts/custom-portal-landing.md"]["kind"],
            "daily-summary",
        )
        self.assertEqual(
            by_path["content/posts/2026-09-25.md"]["kind"],
            "daily-summary",
        )
        self.assertEqual(ledger["counts"]["unknown"], 1)
        self.assertEqual(ledger["counts"]["dailySummaries"], 1)
        self.assertEqual(ledger["counts"]["conferenceSummaries"], 1)
        self.assertEqual(ledger["counts"]["conferenceTasks"], 1)

    def test_v2_chunked_ledger_write_load_and_tamper_rejection(self):
        self.assertGreaterEqual(page_scan.MAX_LEDGER_BYTES, 512 * 1024 * 1024)
        repo = init_hugo_blog_repo(
            self.root,
            {
                "2026-09-01-paper-2609-00001.md": "---\ntitle: P1\ndate: 2026-09-01\ndraft: false\n---\n[arXiv](https://arxiv.org/abs/2609.00001)\n",
                "2026-09-01-paper-2609-00002.md": "---\ntitle: P2\ndate: 2026-09-01\ndraft: false\n---\n[arXiv](https://arxiv.org/abs/2609.00002)\n",
                "2026-09-01.md": "---\ntitle: Daily\ndate: 2026-09-01\ndraft: false\n---\nSummary\n",
            },
        )
        out_dir = self.root / "inv_v2"
        v2_ledger = page_scan.scan_historical_pages(repo, ledger_format="v2")
        self.assertEqual(v2_ledger["contract"], page_scan.LEDGER_V2_CONTRACT)
        result = page_scan.write_inventory_pair(
            out_dir,
            "inv-v2.json",
            "inv-v2.receipt.json",
            v2_ledger,
            expected_repo=repo,
            max_shard_bytes=1200,
        )
        self.assertGreaterEqual(len(result["shards"]), 2)
        ledger, receipt = page_scan.load_inventory_pair(
            out_dir / "inv-v2.json",
            out_dir / "inv-v2.receipt.json",
        )
        self.assertEqual(ledger["contract"], page_scan.LEDGER_V2_CONTRACT)
        self.assertEqual(receipt["contract"], page_scan.RECEIPT_V2_CONTRACT)
        self.assertEqual(len(ledger["pages"]), 3)
        # Negative: tampering a shard NDJSON file fails closed
        shard_path = Path(result["shards"][0])
        shard_path.write_bytes(shard_path.read_bytes() + b"\n")
        with self.assertRaises(page_scan.HistoricalPageInventoryError):
            page_scan.load_inventory_pair(
                out_dir / "inv-v2.json",
                out_dir / "inv-v2.receipt.json",
            )

    def test_single_pass_hugo_invocation_and_worktree_dirty_tree_isolation(self):
        repo = init_hugo_blog_repo(
            self.root,
            {
                "2026-09-01-paper-2609-00001.md": "---\ntitle: P1\ndate: 2026-09-01\ndraft: false\n---\n[arXiv](https://arxiv.org/abs/2609.00001)\n",
                "2026-09-01.md": "---\ntitle: Daily\ndate: 2026-09-01\ndraft: false\n---\nSummary\n",
            },
        )
        # Count `hugo list` subprocess invocations during a single scan (should be 1, not 5!)
        hugo_list_calls = []
        orig_run = subprocess.run

        def spy_run(cmd, *args, **kwargs):
            if (
                isinstance(cmd, (list, tuple))
                and len(cmd) >= 2
                and os.path.basename(str(cmd[0])) == "hugo"
                and str(cmd[1]) == "list"
            ):
                hugo_list_calls.append(list(cmd))
            return orig_run(cmd, *args, **kwargs)

        with mock.patch.object(page_scan.subprocess, "run", side_effect=spy_run):
            clean_ledger = page_scan.scan_historical_pages(repo)
        self.assertEqual(len(hugo_list_calls), 1, f"Expected single `hugo list` call, saw {hugo_list_calls}")

        # Now dirty the main blog repo with uncommitted in-flight daily files
        (repo / "content" / "posts" / "2026-12-09-inflight.md").write_text(
            "---\ntitle: Uncommitted\ndate: 2026-12-09\ndraft: false\n---\nWIP\n",
            encoding="utf-8",
        )
        # Without use_worktree, scanning MUST still reject dirty tree
        with self.assertRaises(page_scan.HistoricalPageInventoryError):
            page_scan.scan_historical_pages(repo, use_worktree=False)
        # With use_worktree=True, scanning reads clean HEAD tree without blocking and matches clean_ledger!
        wt_ledger = page_scan.scan_historical_pages(repo, use_worktree=True)
        self.assertEqual(wt_ledger["pageSetSha256"], clean_ledger["pageSetSha256"])
        self.assertEqual(len(wt_ledger["pages"]), 2)
        # Confirm detached worktree was cleaned up
        wt_list = subprocess.check_output(
            ["git", "-C", str(repo), "worktree", "list", "--porcelain"], text=True
        )
        self.assertEqual(wt_list.count("worktree "), 1)


class PhaseEHistoricalPageRenderAndGuardTests(unittest.TestCase):
    def test_conference_frontmatter_emits_source_kind_and_conference_id(self):
        restore_environment_after(self)
        paper = make_conference_paper_fixture()
        result = renderer.render_packet(
            {
                "directStaging": True,
                "paper": paper,
                "cohortDate": "2026-09-25",
                "scope": {"type": "conference", "key": "interspeech-2026"},
                "aggregateUrl": "/audio-research-portal/posts/interspeech-2026/",
            }
        )
        md = result["markdown"]
        self.assertIn("paper_digest_source_kind: conference", md)
        self.assertIn('paper_digest_conference_id: "interspeech-2026"', md)
        self.assertIn(f'paper_digest_paper_id: "{paper["directPaperId"]}"', md)
        self.assertIn('categories: ["interspeech-2026 论文"]', md)
        self.assertIn(
            "[← 返回 interspeech-2026 论文汇总](/audio-research-portal/posts/interspeech-2026/)",
            md,
        )
        self.assertNotIn("返回 2026-09-25 音频研究日报", md)

    def test_metadata_v2_sidecar_validation_positive_and_negative(self):
        restore_environment_after(self)
        packet = make_arxiv_v2_packet()
        rendered = renderer.render_packet(packet)
        self.assertIn("paper_digest_arxiv_id:", rendered["markdown"])
        # Negative: wrong entryByteEnd
        bad_offset = copy.deepcopy(packet)
        bad_offset["publicationSource"]["metadataSidecar"]["entryByteEnd"] = 713
        with self.assertRaisesRegex(ValueError, "元数据记录"):
            renderer.render_packet(bad_offset)
        # Negative: querySourceId absent from batch sourceName id_list
        bad_url = copy.deepcopy(packet)
        bad_url["publicationSource"]["metadataSidecar"]["sourceName"] = (
            "https://export.arxiv.org/api/query?id_list=2601.99999&max_results=1"
        )
        with self.assertRaisesRegex(ValueError, "元数据记录"):
            renderer.render_packet(bad_url)
        # Negative: atomResponseSha256 != batchResponseSha256
        bad_sha = copy.deepcopy(packet)
        bad_sha["publicationSource"]["metadataSidecar"]["atomResponseSha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "元数据记录"):
            renderer.render_packet(bad_sha)

    def test_batch_worker_mode_is_byte_identical_and_isolates_errors(self):
        restore_environment_after(self)
        conf_packet = {
            "directStaging": True,
            "paper": make_conference_paper_fixture(),
            "cohortDate": "2026-09-25",
            "scope": {"type": "conference", "key": "interspeech-2026"},
        }
        arxiv_packet = make_arxiv_v2_packet()
        expected_conf = renderer.render_packet(copy.deepcopy(conf_packet))
        expected_arxiv = renderer.render_packet(copy.deepcopy(arxiv_packet))

        env = dict(os.environ)
        env.pop("CODEX_SANDBOX", None)
        proc = subprocess.Popen(
            [sys.executable, str(SCRIPTS / "historical-page-render.py"), "--batch-worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        try:
            requests = [
                {"id": "req-1", "packet": conf_packet},
                {"id": "req-bad", "packet": {"directStaging": True, "paper": {}}},
                {"id": "req-2", "packet": arxiv_packet},
                {"id": "req-stop", "cmd": "shutdown"},
            ]
            payload = "\n".join(json.dumps(r, ensure_ascii=False) for r in requests) + "\n"
            stdout, stderr = proc.communicate(payload, timeout=30)
            self.assertEqual(proc.returncode, 0, stderr)
            responses = [json.loads(line) for line in stdout.splitlines() if line.strip()]
            self.assertEqual(len(responses), 4)
            self.assertEqual(responses[0]["id"], "req-1")
            self.assertTrue(responses[0]["ok"])
            self.assertEqual(responses[0]["result"], expected_conf)
            # Error isolated on req-bad without crashing worker
            self.assertEqual(responses[1]["id"], "req-bad")
            self.assertFalse(responses[1]["ok"])
            self.assertIn("error", responses[1])
            # Subsequent request still succeeds and is byte-identical
            self.assertEqual(responses[2]["id"], "req-2")
            self.assertTrue(responses[2]["ok"])
            self.assertEqual(responses[2]["result"], expected_arxiv)
            self.assertTrue(responses[3].get("shutdown"))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

    def test_batch_worker_drains_oversized_ndjson_line_and_keeps_subsequent_frames_aligned(self):
        # Line 1 exceeds max_line_bytes (128 bytes) and spans multiple chunks;
        # Line 2 is a valid control/request frame that MUST parse cleanly after draining line 1.
        oversized_line = (b'{"id":"too-big","pad":"' + b"A" * 100000 + b'"}\n')
        valid_shutdown = b'{"id":"ok-next","cmd":"shutdown"}\n'
        stdin_buf = io.BytesIO(oversized_line + valid_shutdown)
        stdout_buf = io.StringIO()
        renderer.run_batch_worker(
            stdin_buf=stdin_buf,
            stdout=stdout_buf,
            max_line_bytes=128,
            preload=False,
        )
        responses = [json.loads(line) for line in stdout_buf.getvalue().splitlines() if line.strip()]
        self.assertEqual(len(responses), 2)
        self.assertIsNone(responses[0]["id"])
        self.assertFalse(responses[0]["ok"])
        self.assertEqual(responses[0]["errorType"], "ValueError")
        self.assertIn("超过允许上限", responses[0]["error"])
        self.assertEqual(responses[1]["id"], "ok-next")
        self.assertTrue(responses[1]["ok"])
        self.assertTrue(responses[1].get("shutdown"))

    def test_runtime_guard_deduplicates_cross_role_warning_and_keeps_security(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp).resolve()
            marker = ws / runtime_guard.WORKSPACE_ROLE_MARKER
            marker.write_text(
                json.dumps(
                    {
                        "contract": runtime_guard.ORIGINAL_WORKSPACE_ROLE_CONTRACT,
                        "version": 1,
                        "role": "daily",
                        "workspaceRealpath": str(ws),
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            os.chmod(marker, 0o600)
            env = {
                "PD_WORKSPACE_ALLOW_CROSS_ROLE": "1",
            }
            with mock.patch.dict(os.environ, env, clear=False):
                os.environ.pop(runtime_guard.CROSS_ROLE_WARNED_ENV, None)
                buf1 = io.StringIO()
                with mock.patch.object(sys, "stderr", buf1):
                    res1 = runtime_guard.require_workspace_role(
                        "history", project_root=ws
                    )
                self.assertEqual(res1["role"], "daily")
                self.assertIn("跨角色", buf1.getvalue())
                self.assertEqual(os.environ.get(runtime_guard.CROSS_ROLE_WARNED_ENV), "1")
                # Second call in same/child process MUST suppress duplicate warning
                buf2 = io.StringIO()
                with mock.patch.object(sys, "stderr", buf2):
                    res2 = runtime_guard.require_workspace_role(
                        "history", project_root=ws
                    )
                self.assertEqual(res2["role"], "daily")
                self.assertEqual(buf2.getvalue(), "")
                # Security check preserved: reverse direction (history -> daily) STILL fails closed!
                marker.write_text(
                    json.dumps(
                        {
                            "contract": runtime_guard.ORIGINAL_WORKSPACE_ROLE_CONTRACT,
                            "version": 1,
                            "role": "history",
                            "workspaceRealpath": str(ws),
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
                os.chmod(marker, 0o600)
                with self.assertRaises(runtime_guard.ExternalRuntimeRequired):
                    runtime_guard.require_workspace_role(
                        "daily", project_root=ws
                    )


if __name__ == "__main__":
    unittest.main()
