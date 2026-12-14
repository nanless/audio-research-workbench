"""Read-only display of the scope of artifact and listening probes."""

import re
from urllib.parse import urlparse

_LIMITED_LISTING_STATUSES = frozenset({
    "partial",
    "truncated",
    "rate_limited",
    "failed",
    "html_fallback",
})


def _norm_artifact_url(raw_u):
    raw = str(raw_u or "").strip()
    if not raw:
        return ""
    upgraded = re.sub(r"^http://", "https://", raw, flags=re.IGNORECASE)
    try:
        p_url = urlparse(upgraded)
        if p_url.scheme.lower() not in ("http", "https") or not p_url.hostname:
            return raw.rstrip("/").lower()
        host = p_url.hostname.lower()
        if host.startswith("www."):
            host = host[4:]
        path_norm = p_url.path.rstrip("/")
        if host in ("doi.org", "dx.doi.org"):
            doi_match = re.fullmatch(
                r"/10\.5281/zenodo\.(\d{1,16})", path_norm, flags=re.IGNORECASE
            )
            if doi_match:
                return f"https://zenodo.org/records/{doi_match.group(1)}"
        elif host == "github.com":
            segs = [s for s in path_norm.split("/") if s]
            if len(segs) >= 2:
                owner = segs[0]
                repo = re.sub(r"\.git$", "", segs[1], flags=re.IGNORECASE)
                if len(segs) == 2 or segs[2].lower() in ("tree", "blob", "releases"):
                    path_norm = f"/{owner}/{repo}"
        elif host == "zenodo.org" and re.fullmatch(
            r"/record/\d{1,16}", path_norm, flags=re.IGNORECASE
        ):
            path_norm = "/records/" + path_norm.split("/")[-1]
        elif host == "huggingface.co":
            segs = [s for s in path_norm.split("/") if s]
            if len(segs) >= 3 and segs[0].lower() == "models":
                if len(segs) == 3 or segs[3].lower() == "tree":
                    path_norm = f"/{segs[1]}/{segs[2]}"
            elif len(segs) >= 3 and segs[0].lower() == "datasets":
                if len(segs) == 3 or segs[3].lower() == "tree":
                    path_norm = f"/datasets/{segs[1]}/{segs[2]}"
            elif len(segs) >= 3 and segs[2].lower() == "tree":
                path_norm = f"/{segs[0]}/{segs[1]}"
        return f"{p_url.scheme.lower()}://{host}{path_norm.lower()}"
    except Exception:
        return raw.rstrip("/").lower()


def _linked_probe_matches_facet(lp, rtype):
    if not isinstance(lp, dict):
        return False
    platform = lp.get("platform")
    if platform == "huggingface":
        return lp.get("resourceKind") == rtype
    if platform == "zenodo":
        return rtype in ("model", "dataset")
    return False


def sample_scope(count, sample):
    checked, passed = sample.get("probedCount"), sample.get("reachableCount")
    if type(checked) is int and type(passed) is int and 0 <= passed <= checked <= count:
        return f"检测到 {count} 条试听样本，抽查 {checked} 条，可访问 {passed} 条"
    return f"检测到 {count} 条试听样本，抽查范围未知"


def artifact_status(resource, stage):
    if resource.get("availability") != "available":
        return "unavailable"
    rtype = resource.get("type")
    if rtype == "third_party":
        return "third_party"
    raw_urls = {resource.get(k) for k in ("originalUrl", "finalUrl") if resource.get(k)}
    norm_urls = {_norm_artifact_url(u) for u in raw_urls if u}
    norm_urls.discard("")

    def _matches_probe(p):
        for k in ("url", "originalUrl", "canonicalUrl"):
            val = p.get(k)
            if not val:
                continue
            if val in raw_urls:
                return True
            nk = _norm_artifact_url(val)
            if nk and nk in norm_urls:
                return True
        return False

    matches = [p for p in (stage.get("artifactProbes") or []) if isinstance(p, dict) and _matches_probe(p)]
    probe = matches[0] if len(matches) == 1 and matches[0].get("ok") is True else {}
    if probe.get("gated") is True or probe.get("privateRepo") is True:
        return "restricted"
    flags = {"code": "hasCodeFiles", "model": "hasWeightFiles", "dataset": "hasDatasetFiles"}
    limited = (
        probe.get("treeTruncated") is True
        or probe.get("fileListingStatus") in _LIMITED_LISTING_STATUSES
    )
    if not limited and probe.get("placeholderSuspected") is True and not any(probe.get(k) is True for k in flags.values()):
        return "placeholder"
    if rtype == "demo":
        return "demo"
    if probe.get(flags.get(rtype)) is True:
        return "files-observed"
    if rtype in ("model", "dataset") and probe.get("platform") == "github" and probe.get("ok") is True:
        raw_linked = probe.get("linkedArtifactProbes")
        linked = [lp for lp in raw_linked if isinstance(lp, dict)] if isinstance(raw_linked, list) else []
        flag_key = flags[rtype]
        if any(
            lp.get("ok") is True
            and lp.get("gated") is not True
            and lp.get("privateRepo") is not True
            and lp.get(flag_key) is True
            for lp in linked
        ):
            return "files-observed"
        if any(
            _linked_probe_matches_facet(lp, rtype)
            and (lp.get("gated") is True or lp.get("privateRepo") is True)
            for lp in linked
        ):
            return "restricted"
        if any(lp.get("ok") is not True for lp in linked):
            return "unknown"
        if not limited and probe.get("hasCodeFiles") is True and probe.get("readmeLinkedChecked") is True:
            return "not-observed"
        return "unknown"
    return "unknown"


if __name__ == "__main__":
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
