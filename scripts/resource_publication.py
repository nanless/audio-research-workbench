"""Read-only display of the scope of artifact and listening probes."""


def sample_scope(count, sample):
    checked, passed = sample.get("probedCount"), sample.get("reachableCount")
    if type(checked) is int and type(passed) is int and 0 <= passed <= checked <= count:
        return f"检测到 {count} 条试听样本，抽查 {checked} 条，可访问 {passed} 条"
    return f"检测到 {count} 条试听样本，抽查范围未知"


def artifact_status(resource, stage):
    if resource.get("availability") != "available":
        return "unavailable"
    if resource.get("type") == "third_party":
        return "third_party"
    urls = {resource.get(k) for k in ("originalUrl", "finalUrl") if resource.get(k)}
    matches = [p for p in (stage.get("artifactProbes") or []) if isinstance(p, dict)
               and any(p.get(k) in urls for k in ("url", "originalUrl", "canonicalUrl"))]
    probe = matches[0] if len(matches) == 1 and matches[0].get("ok") is True else {}
    if probe.get("gated") is True or probe.get("privateRepo") is True:
        return "restricted"
    flags = {"code": "hasCodeFiles", "model": "hasWeightFiles", "dataset": "hasDatasetFiles"}
    limited = probe.get("treeTruncated") is True or probe.get("fileListingStatus") == "partial"
    if not limited and probe.get("placeholderSuspected") is True and not any(probe.get(k) is True for k in flags.values()):
        return "placeholder"
    if resource.get("type") == "demo":
        return "demo"
    return "files-observed" if probe.get(flags.get(resource.get("type"))) is True else "unknown"


if __name__ == "__main__":
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
