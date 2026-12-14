import importlib.util
import sys
import unittest
import unittest.mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from resource_publication import artifact_status, sample_scope


def _load_publish_to_blog():
    spec = importlib.util.spec_from_file_location("publish_to_blog_pub_test", ROOT / "scripts" / "publish-to-blog.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class PublicationTests(unittest.TestCase):
    def test_does_not_promote_a_page_to_a_release(self):
        r = {"type": "code", "originalUrl": "https://github.com/AudioLab/Repo", "availability": "available"}
        probe = {"url": r["originalUrl"], "ok": True, "placeholderSuspected": True}
        for changes, expected in [({}, "placeholder"), ({"treeTruncated": True}, "unknown"),
                                  ({"fileListingStatus": "html_fallback"}, "unknown"),
                                  ({"fileListingStatus": "truncated"}, "unknown"),
                                  ({"fileListingStatus": "rate_limited"}, "unknown"),
                                  ({"fileListingStatus": "failed"}, "unknown"),
                                  ({"hasCodeFiles": True}, "files-observed"),
                                  ({"url": "https://github.com/AudioLab/Other"}, "unknown"),
                                  ({"gated": True}, "restricted")]:
            self.assertEqual(artifact_status(r, {"artifactProbes": [{**probe, **changes}]}), expected)
        # Unsupported external hosts degrade honestly to unverified-host instead of unknown
        for url in (
            "https://yuxinokk.github.io/MIME",
            "https://anonymous.4open.science/r/vibrics-523B/",
            "https://modelscope.cn/models/HikariDawn/CodecOPSD-H3-Ref2VA",
            "https://huggingface.co/collections/tencent/wemm-video",
            "https://example.org/repo",
        ):
            self.assertEqual(
                artifact_status({"type": "code", "originalUrl": url, "availability": "available"}, {"artifactProbes": []}),
                "unverified-host",
            )
        # Completely inspected HF/Zenodo probe with no matching artifact files -> not-observed
        self.assertEqual(
            artifact_status(
                {"type": "dataset", "originalUrl": "https://huggingface.co/datasets/Org/EmptyData", "availability": "available"},
                {"artifactProbes": [{"platform": "huggingface", "resourceKind": "dataset", "canonicalUrl": "https://huggingface.co/datasets/Org/EmptyData", "ok": True, "hasDatasetFiles": False}]},
            ),
            "not-observed",
        )

    def test_canonical_url_matching_parity(self):
        cases = [
            (
                {"type": "code", "originalUrl": "https://www.github.com/AudioLab/Codec/tree/main", "availability": "available"},
                {"platform": "github", "canonicalUrl": "https://github.com/audiolab/codec", "ok": True, "hasCodeFiles": True},
            ),
            (
                {"type": "code", "originalUrl": "http://github.com/AudioLab/Codec.git", "availability": "available"},
                {"platform": "github", "canonicalUrl": "https://github.com/AudioLab/Codec", "ok": True, "hasCodeFiles": True},
            ),
            (
                {"type": "model", "originalUrl": "https://huggingface.co/models/AudioLab/Model-v1/tree/main", "availability": "available"},
                {"platform": "huggingface", "resourceKind": "model", "canonicalUrl": "https://huggingface.co/AudioLab/Model-v1", "ok": True, "hasWeightFiles": True},
            ),
            (
                {"type": "dataset", "originalUrl": "https://huggingface.co/datasets/AudioLab/Data-v1/tree/main", "availability": "available"},
                {"platform": "huggingface", "resourceKind": "dataset", "canonicalUrl": "https://huggingface.co/datasets/AudioLab/Data-v1", "ok": True, "hasDatasetFiles": True},
            ),
            (
                {"type": "dataset", "originalUrl": "https://doi.org/10.5281/zenodo.778899", "availability": "available"},
                {"platform": "zenodo", "canonicalUrl": "https://zenodo.org/records/778899", "ok": True, "hasDatasetFiles": True},
            ),
            (
                {"type": "dataset", "originalUrl": "https://zenodo.org/record/778899", "availability": "available"},
                {"platform": "zenodo", "canonicalUrl": "https://zenodo.org/records/778899", "ok": True, "hasDatasetFiles": True},
            ),
        ]
        for res, pr in cases:
            self.assertEqual(artifact_status(res, {"artifactProbes": [pr]}), "files-observed")

    def test_github_hub_linked_artifacts_and_honest_not_observed(self):
        model_res = {"type": "model", "originalUrl": "https://github.com/AudioLab/HubRepo", "availability": "available"}
        code_res = {"type": "code", "originalUrl": "https://github.com/AudioLab/HubRepo", "availability": "available"}
        base_gh = {
            "platform": "github",
            "canonicalUrl": "https://github.com/AudioLab/HubRepo",
            "ok": True,
            "hasCodeFiles": True,
            "hasWeightFiles": False,
            "hasDatasetFiles": False,
            "fileListingStatus": "complete",
            "treeTruncated": False,
            "readmeLinkedChecked": True,
        }
        # Linked open HF weights -> files-observed
        linked_open = {
            **base_gh,
            "linkedArtifactProbes": [{
                "platform": "huggingface",
                "resourceKind": "model",
                "canonicalUrl": "https://huggingface.co/AudioLab/HubWeights",
                "ok": True,
                "gated": False,
                "privateRepo": False,
                "hasWeightFiles": True,
            }],
        }
        self.assertEqual(artifact_status(model_res, {"artifactProbes": [linked_open]}), "files-observed")

        # Linked gated HF weights -> restricted
        linked_gated = {
            **base_gh,
            "linkedArtifactProbes": [{
                "platform": "huggingface",
                "resourceKind": "model",
                "canonicalUrl": "https://huggingface.co/AudioLab/HubGated",
                "ok": True,
                "gated": True,
                "hasWeightFiles": True,
            }],
        }
        self.assertEqual(artifact_status(model_res, {"artifactProbes": [linked_gated]}), "restricted")

        # Linked failed HF probe -> unknown
        linked_failed = {
            **base_gh,
            "linkedArtifactProbes": [{
                "platform": "huggingface",
                "resourceKind": "model",
                "canonicalUrl": "https://huggingface.co/AudioLab/HubFail",
                "ok": False,
                "rateLimited": True,
            }],
        }
        self.assertEqual(artifact_status(model_res, {"artifactProbes": [linked_failed]}), "unknown")

        # Complete GitHub code repo with readmeLinkedChecked=True and no weights -> not-observed
        not_obs = {**base_gh, "linkedArtifactProbes": []}
        self.assertEqual(artifact_status(code_res, {"artifactProbes": [not_obs]}), "files-observed")
        self.assertEqual(artifact_status(model_res, {"artifactProbes": [not_obs]}), "not-observed")

        # Limited / truncated / html_fallback / unchecked -> unknown (fail closed)
        for bad_probe in [
            {**not_obs, "treeTruncated": True},
            {**not_obs, "fileListingStatus": "html_fallback"},
            {**not_obs, "fileListingStatus": "truncated"},
            {**not_obs, "readmeLinkedChecked": False},
        ]:
            self.assertEqual(artifact_status(model_res, {"artifactProbes": [bad_probe]}), "unknown")

    def test_publish_badges_suppress_not_observed_and_render_nemo_weight_extension(self):
        pub = _load_publish_to_blog()
        base_paper = {
            "parsed": {},
            "apiReaderResources": {
                "resources": [
                    {"type": "code", "originalUrl": "https://github.com/AudioLab/HubRepo", "availability": "available"},
                    {"type": "model", "originalUrl": "https://github.com/AudioLab/HubRepo", "availability": "available"},
                ]
            },
            "analysisManifest": {
                "stages": {
                    "demoLinkScan": {
                        "artifactProbes": [{
                            "platform": "github",
                            "canonicalUrl": "https://github.com/AudioLab/HubRepo",
                            "ok": True,
                            "hasCodeFiles": True,
                            "hasWeightFiles": False,
                            "fileListingStatus": "complete",
                            "treeTruncated": False,
                            "readmeLinkedChecked": True,
                            "linkedArtifactProbes": [],
                        }]
                    }
                }
            },
        }
        badges_not_obs = pub._paper_resource_badges(base_paper)
        self.assertEqual(badges_not_obs["hasCode"], True)
        self.assertEqual(badges_not_obs["hasModelOrData"], False)
        self.assertEqual(badges_not_obs["text"], "💻")

        # When linked open HF weights ARE observed, 🤗 badge IS rendered
        base_paper["analysisManifest"]["stages"]["demoLinkScan"]["artifactProbes"][0]["linkedArtifactProbes"] = [{
            "platform": "huggingface",
            "resourceKind": "model",
            "canonicalUrl": "https://huggingface.co/AudioLab/HubWeights",
            "ok": True,
            "gated": False,
            "hasWeightFiles": True,
        }]
        badges_linked = pub._paper_resource_badges(base_paper)
        self.assertEqual(badges_linked["hasModelOrData"], True)
        self.assertEqual(badges_linked["text"], "💻 🤗")

        # Restricted and unverified-host resources MUST NOT receive 💻 or 🤗 badges
        restricted_and_unverified_paper = {
            "parsed": {},
            "apiReaderResources": {
                "resources": [
                    {"type": "dataset", "originalUrl": "https://huggingface.co/datasets/SCLBD/Mega-MMDF", "availability": "available"},
                    {"type": "code", "originalUrl": "https://yuxinokk.github.io/MIME", "availability": "available"},
                    {"type": "model", "originalUrl": "https://huggingface.co/collections/tencent/wemm-video", "availability": "available"},
                    {"type": "code", "originalUrl": "https://anonymous.4open.science/r/vibrics-523B/", "availability": "available"},
                ]
            },
            "analysisManifest": {
                "stages": {
                    "demoLinkScan": {
                        "artifactProbes": [{
                            "platform": "huggingface",
                            "resourceKind": "dataset",
                            "canonicalUrl": "https://huggingface.co/datasets/SCLBD/Mega-MMDF",
                            "ok": True,
                            "gated": True,
                            "hasDatasetFiles": True,
                        }]
                    }
                }
            },
        }
        badges_none = pub._paper_resource_badges(restricted_and_unverified_paper)
        self.assertEqual(badges_none["hasCode"], False)
        self.assertEqual(badges_none["hasModelOrData"], False)
        self.assertEqual(badges_none["text"], "-")

        # .nemo weight extension is displayed in rendered resource section
        nemo_resources = [{
            "type": "model",
            "originalUrl": "https://huggingface.co/AudioLab/NemoASR",
            "finalUrl": "https://huggingface.co/AudioLab/NemoASR",
            "availability": "available",
            "status": 200,
        }]
        nemo_paper = {
            "analysisManifest": {
                "stages": {
                    "demoLinkScan": {
                        "artifactProbes": [{
                            "platform": "huggingface",
                            "resourceKind": "model",
                            "canonicalUrl": "https://huggingface.co/AudioLab/NemoASR",
                            "ok": True,
                            "hasWeightFiles": True,
                            "weightExtensions": [".nemo"],
                            "spdxLicense": "Apache-2.0",
                        }]
                    }
                }
            }
        }
        with unittest.mock.patch.object(pub, "_paper_uses_structured_editorial", return_value=True):
            rendered = pub.render_verified_reader_resources(nemo_resources, paper=nemo_paper)
        self.assertIn("含权重文件（.nemo）", rendered)

    def test_sample_denominators(self):
        self.assertEqual(sample_scope(20, {"probedCount": 2, "reachableCount": 1}),
                         "检测到 20 条试听样本，抽查 2 条，可访问 1 条")
        for v in ({}, {"probedCount": True, "reachableCount": 1}, {"probedCount": 1, "reachableCount": 2}):
            self.assertIn("未知", sample_scope(20, v))
