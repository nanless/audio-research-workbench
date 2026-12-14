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

_RESERVED_GITHUB_OWNERS = frozenset({
    "user-attachments", "sponsors", "features", "topics", "settings", "orgs",
    "marketplace", "apps", "about", "pricing", "login", "join", "site",
    "security", "collections", "explore", "enterprise", "issues", "pulls",
    "notifications", "users", "gitlab-org", "help", "public", "snippets", "groups",
})

_RESERVED_HF_PREFIXES = frozenset({
    "spaces", "datasets", "collections", "papers", "docs", "blog", "tasks", "models",
    "organizations", "join", "login", "signup", "pricing", "enterprise", "settings",
    "inference-endpoints", "chat", "learn", "course", "posts", "evaluate", "api",
    "new", "hub", "support", "terms-of-service", "privacy",
})

_SAFE_REPO_SEG_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_UNSAFE_ARTIFACT_URL_RE = re.compile(r"[\\\s\x00-\x1f\x7f]")


def _is_safe_repo_seg(seg):
    return bool(seg and _SAFE_REPO_SEG_RE.fullmatch(seg) and seg not in (".", "..") and not seg.endswith("."))


def _is_supported_artifact_probe_url(raw_u):
    raw = str(raw_u or "").strip()
    if not raw or _UNSAFE_ARTIFACT_URL_RE.search(raw):
        return False
    if re.search(r"(?:^|/)\.\.(?:/|$|[?#])|%2[ef]|%5c", raw, flags=re.IGNORECASE):
        return False
    upgraded = re.sub(r"^http://", "https://", raw, flags=re.IGNORECASE)
    try:
        p = urlparse(upgraded)
    except Exception:
        return False
    if p.scheme.lower() != "https" or not p.hostname or p.username or p.password or p.port is not None:
        return False
    host = p.hostname.lower()
    segs = [s for s in p.path.split("/") if s]
    if host in ("github.com", "www.github.com"):
        if len(segs) < 2:
            return False
        if len(segs) > 2 and segs[2].lower() not in ("tree", "blob", "releases"):
            return False
        owner = segs[0]
        repo = re.sub(r"\.git$", "", segs[1], flags=re.IGNORECASE)
        return _is_safe_repo_seg(owner) and _is_safe_repo_seg(repo) and owner.lower() not in _RESERVED_GITHUB_OWNERS
    if host in ("huggingface.co", "www.huggingface.co"):
        if len(segs) < 2:
            return False
        first = segs[0].lower()
        if first in ("datasets", "models"):
            if len(segs) == 3 or (len(segs) >= 4 and segs[3].lower() == "tree"):
                return _is_safe_repo_seg(segs[1]) and _is_safe_repo_seg(segs[2])
            return False
        if first in _RESERVED_HF_PREFIXES:
            return False
        if len(segs) == 2 or (len(segs) >= 3 and segs[2].lower() == "tree"):
            return _is_safe_repo_seg(segs[0]) and _is_safe_repo_seg(segs[1])
        return False
    if host in ("zenodo.org", "www.zenodo.org"):
        return len(segs) == 2 and segs[0].lower() in ("records", "record") and bool(re.fullmatch(r"\d{1,16}", segs[1]))
    if host in ("doi.org", "dx.doi.org"):
        return len(segs) == 2 and segs[0] == "10.5281" and bool(re.fullmatch(r"zenodo\.\d{1,16}", segs[1], flags=re.IGNORECASE))
    return False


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
    if (
        rtype in ("code", "model", "dataset")
        and probe
        and probe.get("ok") is True
        and not limited
        and (
            probe.get("platform") in ("huggingface", "zenodo")
            or (probe.get("platform") == "github" and rtype == "code")
        )
    ):
        return "not-observed"
    if (
        rtype in ("code", "model", "dataset")
        and not probe
        and not matches
        and raw_urls
        and not any(_is_supported_artifact_probe_url(u) for u in raw_urls)
    ):
        return "unverified-host"
    return "unknown"


if __name__ == "__main__":
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
