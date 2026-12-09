"""Immutable publication-only figure views.

Authority is the fixed local Node replay, never this module's hashes or tests.
Raw process_bundle must pass before the publisher calls this module. Nothing in
this module changes Reader/stage/source/fees or creates analysis permission.
"""

if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('conference_publication_figure_view.py')
    raise SystemExit('This pure helper is imported by the normal publisher, not a direct CLI.')

import copy
import hashlib
import json
import os
import re
from pathlib import Path
from urllib.parse import urlsplit

import protocol_codec as protocols

CONTRACT = 'conference-publication-figure-view'
CROP_CONTRACT = 'conference-publication-figure-crops'
PER_PAGE_DERIVATION_VARIANT = 'per-page-bound-display-projection'
RELOCATABLE_ACTION_PATH_FIELDS = frozenset({'derivedSourcePath', 'proofPath'})
SHA = re.compile(r'^[a-f0-9]{64}$')
OLD_REPO_DIRNAME = 'audio-paper-digest'
NEW_REPO_DIRNAME = 'audio-research-workbench'


def _normalize_abs_repo_path(value):
    if not isinstance(value, str) or not value or '\x00' in value or not os.path.isabs(value):
        return None
    if any(part == '..' for part in value.split(os.sep)):
        return None
    normalized = os.path.normpath(value)
    return normalized if os.path.isabs(normalized) else None


def _abs_path_segments(value):
    normalized = _normalize_abs_repo_path(value)
    if normalized is None:
        return None
    parts = [part for part in normalized.split(os.sep) if part]
    if any(part in {'.', '..'} for part in parts):
        return None
    return parts


def matches_relocated_repo_path(recorded_path, expected_current_path):
    recorded = _normalize_abs_repo_path(str(recorded_path) if isinstance(recorded_path, Path) else recorded_path)
    expected = _normalize_abs_repo_path(str(expected_current_path) if isinstance(expected_current_path, Path) else expected_current_path)
    if recorded is None or expected is None:
        return False
    if recorded == expected:
        return True
    rec_parts = _abs_path_segments(recorded)
    exp_parts = _abs_path_segments(expected)
    if rec_parts is None or exp_parts is None or len(rec_parts) != len(exp_parts):
        return False
    diff_index = -1
    for index, (rec_part, exp_part) in enumerate(zip(rec_parts, exp_parts)):
        if rec_part == exp_part:
            continue
        if diff_index != -1:
            return False
        diff_index = index
    return (diff_index != -1
            and rec_parts[diff_index] == OLD_REPO_DIRNAME
            and exp_parts[diff_index] == NEW_REPO_DIRNAME)


def relocate_path_within_root(recorded_path, current_root):
    recorded = _normalize_abs_repo_path(str(recorded_path) if isinstance(recorded_path, Path) else recorded_path)
    root = _normalize_abs_repo_path(str(current_root) if isinstance(current_root, Path) else current_root)
    if recorded is None or root is None:
        return None
    root_parts = _abs_path_segments(root)
    rec_parts = _abs_path_segments(recorded)
    if root_parts is None or rec_parts is None or len(rec_parts) < len(root_parts):
        return None
    prefix = rec_parts[:len(root_parts)]
    if prefix == root_parts:
        candidate = Path(recorded)
    else:
        diff_index = -1
        for index, (rec_part, root_part) in enumerate(zip(prefix, root_parts)):
            if rec_part == root_part:
                continue
            if diff_index != -1:
                return None
            diff_index = index
        if (diff_index == -1
                or prefix[diff_index] != OLD_REPO_DIRNAME
                or root_parts[diff_index] != NEW_REPO_DIRNAME):
            return None
        suffix = rec_parts[len(root_parts):]
        candidate = Path(root).joinpath(*suffix) if suffix else Path(root)
    resolved_root = Path(root)
    if candidate != resolved_root and not str(candidate).startswith(str(resolved_root) + os.sep):
        return None
    return candidate


def _records_match_relocated(expected_records, live_records):
    if expected_records == live_records:
        return True
    if not isinstance(expected_records, list) or not isinstance(live_records, list) \
            or len(expected_records) != len(live_records):
        return False
    for exp, live in zip(expected_records, live_records):
        if not isinstance(exp, dict) or not isinstance(live, dict) or set(exp) != set(live):
            return False
        for key in exp:
            if key == 'sourcePath':
                if not matches_relocated_repo_path(exp[key], live[key]):
                    return False
            elif exp[key] != live[key]:
                return False
    return True


def _node_derivation_matches_relocated(expected_node, live_node):
    if expected_node == live_node:
        return True
    if not isinstance(expected_node, dict) or not isinstance(live_node, dict) \
            or set(expected_node) != set(live_node):
        return False
    exp_body = {k: v for k, v in expected_node.items() if k != 'derivationSha256'}
    if expected_node.get('derivationSha256') != stable(exp_body):
        return False
    for key in expected_node:
        if key == 'derivationSha256':
            continue
        if key == 'derivations':
            if not isinstance(expected_node[key], list) or not isinstance(live_node[key], list) \
                    or len(expected_node[key]) != len(live_node[key]):
                return False
            for exp_item, live_item in zip(expected_node[key], live_node[key]):
                if not isinstance(exp_item, dict) or not isinstance(live_item, dict) \
                        or set(exp_item) != set(live_item):
                    return False
                for field in exp_item:
                    if field in RELOCATABLE_ACTION_PATH_FIELDS:
                        if not matches_relocated_repo_path(exp_item[field], live_item[field]):
                            return False
                    elif exp_item[field] != live_item[field]:
                        return False
        elif key == 'blocked':
            if not isinstance(expected_node[key], list) or not isinstance(live_node[key], list) \
                    or len(expected_node[key]) != len(live_node[key]):
                return False
            for exp_item, live_item in zip(expected_node[key], live_node[key]):
                if not isinstance(exp_item, dict) or not isinstance(live_item, dict) \
                        or set(exp_item) != set(live_item):
                    return False
                for field in exp_item:
                    if field == 'blockedReceiptPath':
                        if not matches_relocated_repo_path(exp_item[field], live_item[field]):
                            return False
                    elif exp_item[field] != live_item[field]:
                        return False
        elif expected_node[key] != live_node[key]:
            return False
    return True


def _declaration_matches_relocated(live, expected, bundle):
    if live == expected:
        return True
    if not isinstance(live, dict) or not isinstance(expected, dict) or set(live) != set(expected):
        return False
    exp_body = {k: v for k, v in expected.items() if k != 'viewSha256'}
    if expected.get('viewSha256') != stable(exp_body):
        return False
    for key in live:
        if key in {'viewSha256', 'manifestPath', 'rawFiles', 'rawImageFiles', 'rawBundleSha256', 'nodeDerivation'}:
            continue
        if expected[key] != live[key]:
            return False
    if not matches_relocated_repo_path(expected.get('manifestPath'), live.get('manifestPath')):
        return False
    if not _records_match_relocated(expected.get('rawFiles'), live.get('rawFiles')):
        return False
    if not _records_match_relocated(expected.get('rawImageFiles'), live.get('rawImageFiles')):
        return False
    expected_raw_bundle_sha = stable({
        'completionReceiptSha256': bundle['completion']['receiptSha256'],
        'files': expected['rawFiles'],
        'imageFiles': expected['rawImageFiles'],
    })
    if expected.get('rawBundleSha256') != expected_raw_bundle_sha:
        return False
    return _node_derivation_matches_relocated(expected.get('nodeDerivation'), live.get('nodeDerivation'))


class FigureViewRejected(ValueError):
    pass


def sha(data):
    return hashlib.sha256(data).hexdigest()


def stable(value):
    return sha(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode())


def require(value, message):
    if not value:
        raise FigureViewRejected(message)


def image_path(value):
    require(isinstance(value, str) and re.fullmatch(
        r'[a-z0-9-]+/[a-f0-9]{12}/figure-[1-9][0-9]*\.png', value), 'unsafe image path')
    return value


def records(records):
    require(isinstance(records, list), 'record list missing')
    require(len({r['path'] for r in records}) == len(records), 'duplicate paths')
    return sorted(copy.deepcopy(records), key=lambda r: r['path'])


def raw_identity(bundle):
    return stable({'completionReceiptSha256': bundle['completion']['receiptSha256'],
                   'files': records(bundle['files']), 'imageFiles': records(bundle['imageFiles'])})


def derived_url(item):
    old, new = image_path(item['originalImagePath']), image_path(item['newImagePath'])
    parsed = urlsplit(item['originalUrl'])
    require(parsed.scheme == 'https' and parsed.netloc and not parsed.query and not parsed.fragment
            and not parsed.username and not parsed.password and parsed.path.endswith('/' + old),
            'original URL does not bind the image')
    require(old != new and old.split('/')[0] == new.split('/')[0], 'derivative namespace changed')
    result = item['originalUrl'][:-len(old)] + new
    require(item['newUrl'] == result, 'derived image URL changed origin or namespace')
    return result


def project_image_nodes(content, replacements, parse_images):
    """Change only exact standalone canonical image nodes + fixed Node source note."""
    parsed = parse_images(content)
    actions, seen = [], set()
    for item in replacements:
        old, new = item['originalUrl'], derived_url(item)
        require(old not in seen, 'duplicate original URL')
        seen.add(old)
        hits = [r for r in parsed if r['url'] == old]
        require(len(hits) == 1, 'image node missing or ambiguous')
        hit = hits[0]
        start, end, raw = hit['start'], hit['end'], hit['raw']
        require(content[start:end] == raw and raw.count(old) == 1, 'image parser span not exact')
        node = raw.replace(old, new, 1)
        if start > 0 and content[start-1:start] == '[':
            tail = '](' + old + ')'
            require(content[end:end+len(tail)] == tail, 'unknown image link wrapper')
            start -= 1; end += len(tail)
            node = '[' + node + '](' + new + ')'
        line_start = content.rfind('\n', 0, start) + 1
        line_end = content.find('\n', end)
        if line_end < 0:
            line_end = len(content)
        require(not content[line_start:start].strip() and not content[end:line_end].strip(),
                'image must be a standalone node')
        # This string is obtained directly from the real Node cold replay. The
        # strict grammar also prevents caller-controlled Markdown/HTML injection.
        note = item['sourceNote']
        require(isinstance(note, str) and re.fullmatch(
            r'原论文 PDF 第 [1-9][0-9]* 页(?: Figure [1-9][0-9]*（出版显示裁切）|，本文讨论 Figure [1-9][0-9]*（完整原页(?:；图注未完整抽取，以原页为准)?）)', note),
            'noncanonical authenticated source note')
        actions.append((start, end, node + '\n\n> **图片来源：** ' + note + '。'))
    ordered = sorted(actions)
    require(all(a[1] <= b[0] for a, b in zip(ordered, ordered[1:])), 'overlapping replacements')
    output = content
    for start, end, value in reversed(ordered):
        output = output[:start] + value + output[end:]
    replacement_map = {r['originalUrl']: r['newUrl'] for r in replacements}
    require([r['url'] for r in parse_images(output)] ==
            [replacement_map.get(r['url'], r['url']) for r in parsed],
            'image order or untargeted node changed')
    return output


def _validated_view_header(view_header=None):
    header = protocols.record_header(CONTRACT, CONTRACT) if view_header is None else view_header
    require(protocols.has_valid_header(header, CONTRACT)
            and header == protocols.record_header(header['contract'], CONTRACT, header.get('schemaFingerprint')),
            'publication view metadata format differs')
    return header


def page_derivation_sha256(actions):
    """Canonical sorted path-independent SHA-256 over one page's derivations."""
    require(isinstance(actions, list) and len(actions) > 0, 'page derivations missing')
    normalized = []
    seen = set()
    for item in actions:
        require(isinstance(item, dict), 'page derivation item must be an object')
        paper_id = item.get('paperId')
        figure_ordinal = item.get('figureOrdinal')
        require(isinstance(paper_id, str) and bool(paper_id) and not any(ch.isspace() for ch in paper_id),
                'page derivation paperId invalid')
        require(type(figure_ordinal) is int and figure_ordinal > 0,
                'page derivation figureOrdinal invalid')
        key = (paper_id, figure_ordinal)
        require(key not in seen, 'duplicate page derivation target')
        seen.add(key)
        require(isinstance(item.get('sha256'), str) and SHA.fullmatch(item['sha256']),
                'page derivation sha256 invalid')
        require(isinstance(item.get('proofSha256'), str) and SHA.fullmatch(item['proofSha256']),
                'page derivation proofSha256 invalid')
        normalized.append({k: v for k, v in item.items() if k not in RELOCATABLE_ACTION_PATH_FIELDS})
    normalized.sort(key=lambda entry: (entry['paperId'], entry['figureOrdinal']))
    return stable(normalized)


def resolve_page_derivation_sha(actions, node_derivation_sha, view_header=None):
    """Select per-page derivation binding for current format; keep batch SHA for legacy replay."""
    require(isinstance(node_derivation_sha, str) and SHA.fullmatch(node_derivation_sha),
            'node derivation byte identity missing')
    header = _validated_view_header(view_header)
    variant = protocols.format(header['contract'], CONTRACT, header.get('schemaFingerprint'))
    if variant == PER_PAGE_DERIVATION_VARIANT:
        return page_derivation_sha256(actions)
    require(variant == 'exact-raw-to-display-projection', 'unknown publication view derivation variant')
    return node_derivation_sha


def page_metadata(content, raw_page_sha, derivation_sha, view_header=None):
    """Preserve original Reader signature; separately hash real publication body."""
    require(content.startswith('---\n'), 'canonical frontmatter required')
    end = content.find('\n---\n', 4)
    require(end >= 0, 'frontmatter closing delimiter missing')
    front, body = content[:end], content[end + len('\n---\n'):]
    require('paper_digest_publication_view_' not in front, 'raw page is already a view')
    # Original signed Reader fields are untouched. The publication body is not a
    # new signed Reader, so its SHA uses its own explicit namespace.
    view_header = _validated_view_header(view_header)
    addition = '\n'.join([
        f'paper_digest_publication_view_contract: "{view_header["contract"]}"',
        *([f'paper_digest_publication_view_schema_fingerprint: "{view_header["schemaFingerprint"]}"']
          if 'schemaFingerprint' in view_header else []),
        f'paper_digest_publication_view_raw_page_sha256: "{raw_page_sha}"',
        f'paper_digest_publication_view_derivation_sha256: "{derivation_sha}"',
        f'paper_digest_publication_view_article_sha256: "{sha(body.encode())}"',
    ])
    return front + '\n' + addition + '\n---\n' + body


def project_page_bytes(raw, raw_page_sha, actions, derivation_sha, parse_images, view_header=None):
    """Pure shared bytes projection; never grants authority to its input data."""
    require(sha(raw) == raw_page_sha and isinstance(derivation_sha, str) and SHA.fullmatch(derivation_sha),
            'page/derivation byte identity missing')
    if not actions:
        return raw
    page_derivation_sha = resolve_page_derivation_sha(actions, derivation_sha, view_header)
    projected = project_image_nodes(raw.decode('utf-8'), actions, parse_images)
    return page_metadata(projected, raw_page_sha, page_derivation_sha, view_header).encode('utf-8')


class _ScopedFileReadMemo:
    """Invocation-scoped memo for immutable staging/derived file reads.

    Never persists across separate top-level materialize_view calls. Every file
    whose cached digest or bytes were reused across cumulative levels is
    re-read and SHA-verified (plus strict resolve where required) before the
    top-level call returns.
    """

    def __init__(self, read_bytes):
        self.read_bytes = read_bytes
        self.pinned = {}
        self.bytes_cache = {}
        self.strict_paths = set()
        self.reused = set()
        self.aggregate_urls = {}

    def _ensure_strict_resolve(self, path):
        if path not in self.strict_paths:
            require(path.resolve(strict=True) == path,
                    'parent raw record escapes the canonical staging root')
            self.strict_paths.add(path)

    def stat_and_hash(self, path, *, require_strict_resolve=False, keep_bytes=False):
        if require_strict_resolve:
            self._ensure_strict_resolve(path)
        entry = self.pinned.get(path)
        if entry is not None:
            self.reused.add(path)
            if keep_bytes and path not in self.bytes_cache:
                data = self.read_bytes(path)
                require(len(data) == entry[0] and sha(data) == entry[1],
                        'pinned file bytes changed during view materialization')
                self.bytes_cache[path] = data
            return entry
        data = self.read_bytes(path)
        entry = (len(data), sha(data))
        self.pinned[path] = entry
        if keep_bytes:
            self.bytes_cache[path] = data
        return entry

    def read_pinned_bytes(self, path):
        entry = self.pinned.get(path)
        if entry is not None:
            self.reused.add(path)
            data = self.bytes_cache.get(path)
            if data is None:
                data = self.read_bytes(path)
                require(len(data) == entry[0] and sha(data) == entry[1],
                        'pinned file bytes changed during view materialization')
                self.bytes_cache[path] = data
            return data, entry[0], entry[1]
        data = self.read_bytes(path)
        entry = (len(data), sha(data))
        self.pinned[path] = entry
        self.bytes_cache[path] = data
        return data, entry[0], entry[1]

    def present_image_urls(self, path, digest, text, parse_images):
        key = (id(parse_images), path, digest)
        cached = self.aggregate_urls.get(key)
        if cached is not None:
            return cached
        urls = frozenset(r['url'] for r in parse_images(text))
        self.aggregate_urls[key] = urls
        return urls

    def verify_reused_unchanged(self):
        for path in sorted(self.reused, key=str):
            if path in self.strict_paths:
                require(path.resolve(strict=True) == path,
                        'parent raw record escapes the canonical staging root')
            expected_size, expected_digest = self.pinned[path]
            fresh = self.read_bytes(path)
            require(len(fresh) == expected_size and sha(fresh) == expected_digest,
                    'pinned file bytes changed during view materialization')


def verify_parent_projection(outcome, *, root, conference_id, process_id,
                             parse_images, read_bytes, write_exact, _read_memo=None):
    parent_view_sha = outcome.get('parentGenerationViewSha256')
    if parent_view_sha is None:
        return
    owns_memo = _read_memo is None
    if owns_memo:
        _read_memo = _ScopedFileReadMemo(read_bytes)
    physical, semantic = outcome.get('baseGenerationFileSha256'), outcome.get('baseGenerationSha256')
    require(all(SHA.fullmatch(str(value)) for value in (parent_view_sha, physical, semantic)),
            'cumulative view does not bind both parent generation identities')
    runtime = root / 'data/runtime'
    directory = runtime / 'conference-publications' / conference_id / process_id
    require(directory.resolve(strict=True) == directory, 'parent generation directory escapes the canonical publication root')
    matches = []
    for filename in (directory / 'generation.json', directory / ('generation.superseded-' + physical[:12] + '.json')):
        if filename.exists():
            raw = read_bytes(filename)
            if sha(raw) == physical:
                matches.append(json.loads(raw))
    require(len(matches) == 1, 'actual cumulative parent generation is missing or duplicated')
    parent = matches[0]
    require(parent.get('conferenceId') == conference_id and parent.get('processId') == process_id
            and parent.get('generationSha256') == semantic
            and stable({k: v for k, v in parent.items() if k != 'generationSha256'}) == semantic,
            'parent generation binds different bytes or conference identity')
    view = parent.get('figurePublicationView')
    require(protocols.has_valid_header(view, CONTRACT) and view.get('viewSha256') == parent_view_sha
            and stable({k: v for k, v in view.items() if k != 'viewSha256'}) == parent_view_sha,
            'cumulative view must replay the exact parent view')
    original_files, original_images = records(view['rawFiles']), records(view['rawImageFiles'])
    raw_derivations = view.get('nodeDerivation', {}).get('derivations') if isinstance(view.get('nodeDerivation'), dict) else None
    active_paper_ids = {
        item['paperId'] for item in raw_derivations
        if isinstance(item, dict) and isinstance(item.get('paperId'), str)
    } if isinstance(raw_derivations, list) else set()
    for row in original_files + original_images:
        require(row['kind'] in {'paper', 'aggregate', 'sidecar', 'asset'}, 'unexpected parent raw record kind')
        source_root = runtime / ('conference-aggregates' if row['kind'] == 'aggregate' else 'conference-page-staging')
        locator = relocate_path_within_root(row['sourcePath'], source_root)
        require(locator is not None and locator != source_root,
                'parent raw record escapes the canonical staging root')
        keep_bytes = row['kind'] == 'aggregate' or (row['kind'] == 'paper' and row.get('paperId') in active_paper_ids)
        size, digest = _read_memo.stat_and_hash(locator, require_strict_resolve=True, keep_bytes=keep_bytes)
        require(size == row['size'] and digest == row['sourceSha256'], 'parent raw staging bytes differ')
    # Node has independently cold-replayed the historical source and image proofs.
    # Recompute the actual Markdown review surface as well, including old notes.
    original_bundle = {'completion': {'receiptSha256': parent['completionReceiptSha256']},
                       'files': original_files, 'imageFiles': original_images}
    projected = materialize_view(original_bundle, view['nodeDerivation'], root=root,
        conference_id=conference_id, process_id=process_id, manifest_path=view['manifestPath'],
        parse_images=parse_images, read_bytes=read_bytes, write_exact=write_exact,
        expected_declaration=view, replay=True, _read_memo=_read_memo)
    require(_records_match_relocated(records(parent['files']), projected['files'])
            and _records_match_relocated(records(parent['imageFiles']), projected['imageFiles']),
            'saved parent review surface is not the exact raw-to-view projection')
    if owns_memo:
        _read_memo.verify_reused_unchanged()


def materialize_view(bundle, node_result, *, root, conference_id, process_id,
                     manifest_path, parse_images, read_bytes, write_exact,
                     expected_declaration=None, replay=False, require_ready=False,
                     _read_memo=None):
    """Caller MUST supply result of fresh fixed Node derive/replay, never JSON input.

    `replay=True` does not write. Every view/image file is recomputed and compared
    byte-for-byte. `require_ready` is true for review/push; partial crop outputs
    cannot wash unresolved semantic failures by changing a page's image URL.
    """
    require(protocols.has_valid_header(node_result, CROP_CONTRACT)
            and node_result.get('purpose') == 'publication-display-only'
            and node_result.get('conferenceId') == conference_id
            and node_result.get('processId') == process_id, 'Node derivation identity mismatch')
    body = {k: v for k, v in node_result.items() if k != 'derivationSha256'}
    require(node_result.get('derivationSha256') == stable(body), 'Node result damaged in transit')
    require(isinstance(node_result.get('derivations'), list), 'derivations missing')
    # Updated crop API supplies full-failure routes and blocked diagnostics. Do
    # not accept old outcomes omitting the readiness fields for publication.
    if require_ready:
        require(node_result.get('status') == 'complete' and node_result.get('blocked') == []
                and node_result.get('unresolvedRoutes') == [] and node_result.get('publicationPassed') is False,
                'image issues remain unresolved; publication is blocked')
    if replay:
        require(protocols.has_valid_header(expected_declaration, CONTRACT), 'saved publication view format differs')
        view_header = protocols.record_header(expected_declaration['contract'], CONTRACT, expected_declaration.get('schemaFingerprint'))
    else:
        view_header = protocols.record_header(CONTRACT, CONTRACT)
    owns_memo = _read_memo is None
    if owns_memo:
        _read_memo = _ScopedFileReadMemo(read_bytes)
    root = Path(root)
    verify_parent_projection(node_result, root=root, conference_id=conference_id, process_id=process_id,
                             parse_images=parse_images, read_bytes=read_bytes, write_exact=write_exact,
                             _read_memo=_read_memo)
    view_root = root / 'data/runtime/conference-publications' / conference_id / process_id / 'figure-publication-views' / node_result['derivationSha256']
    cursor = view_root
    while cursor != root:
        require(not cursor.is_symlink(), 'publication view ancestor is a symlink')
        require(not cursor.exists() or cursor.is_dir(), 'publication view ancestor is not a directory')
        cursor = cursor.parent
        require(cursor != cursor.parent or cursor == root, 'view root escaped repository')
    files, images = records(bundle['files']), records(bundle['imageFiles'])
    old_images = {r['path']: r for r in images}
    paper_pages = {r['paperId']: r for r in files if r['kind'] == 'paper'}
    require(len(paper_pages) == sum(r['kind'] == 'paper' for r in files), 'duplicate paper pages')
    actions_by_paper, new_paths = {}, set()
    for item in node_result['derivations']:
        require(item['paperId'] in paper_pages, 'derivative paper missing from raw bundle')
        old = old_images.get(item['originalImagePath'])
        require(old is not None and old['paperId'] == item['paperId'], 'old image ownership differs')
        derived_url(item)
        require(item['newImagePath'] not in old_images and item['newImagePath'] not in new_paths,
                'derivative overwrites or collides with an image')
        new_paths.add(item['newImagePath'])
        require(SHA.fullmatch(str(item.get('sha256', ''))) and type(item.get('size')) is int
                and item['size'] > 0, 'derivative byte identity missing')
        derived_path = relocate_path_within_root(item['derivedSourcePath'], root) or Path(item['derivedSourcePath'])
        size, digest = _read_memo.stat_and_hash(derived_path)
        require(digest == item['sha256'] and size == item['size'], 'derived PNG bytes changed')
        actions_by_paper.setdefault(item['paperId'], []).append(item)
        images.append({'kind': 'asset', 'paperId': item['paperId'], 'path': item['newImagePath'],
                       'sourcePath': item['derivedSourcePath'], 'manifestSha256': item['proofSha256'],
                       'sourceSha256': item['sha256'], 'size': item['size']})
    all_actions = node_result['derivations']
    changed = []
    for i, record in enumerate(files):
        if record['kind'] not in {'paper', 'aggregate'}:
            continue
        raw_path = relocate_path_within_root(record['sourcePath'], root) or Path(record['sourcePath'])
        if record['kind'] == 'paper':
            actions = actions_by_paper.get(record['paperId'], [])
            if not actions:
                size, digest = _read_memo.stat_and_hash(raw_path)
                require(digest == record['sourceSha256'] and size == record['size'], 'raw page changed')
                continue
            raw, size, digest = _read_memo.read_pinned_bytes(raw_path)
            require(digest == record['sourceSha256'] and size == record['size'], 'raw page changed')
        else:
            raw, size, digest = _read_memo.read_pinned_bytes(raw_path)
            require(digest == record['sourceSha256'] and size == record['size'], 'raw page changed')
            # Summaries normally contain no images. Only exact actually present
            # nodes may be changed; prose URLs or unrelated summaries stay exact.
            text = raw.decode('utf-8')
            present = _read_memo.present_image_urls(raw_path, digest, text, parse_images)
            actions = [a for a in all_actions if a['originalUrl'] in present]
            if not actions:
                continue
        data = project_page_bytes(raw, record['sourceSha256'], actions, node_result['derivationSha256'], parse_images, view_header)
        require(data != raw, 'view did not change actual publication bytes')
        filename = view_root / (sha(data) + '.md')
        if replay:
            require(read_bytes(filename) == data, 'saved publication view differs from exact recomputation')
        else:
            write_exact(filename, data)
        files[i] = {**record, 'sourcePath': str(filename), 'sourceSha256': sha(data), 'size': len(data)}
        changed.append({'path': record['path'], 'paperId': record.get('paperId'),
                        'rawPageSha256': record['sourceSha256'], 'publicationViewSha256': sha(data)})
    require(len(changed) >= len(actions_by_paper), 'not all derivative papers were projected')
    declaration = {**view_header, 'conferenceId': conference_id, 'processId': process_id,
                   'manifestPath': str(manifest_path), 'manifestFileSha256': node_result['manifestFileSha256'],
                   'baseGenerationSha256': node_result['baseGenerationSha256'],
                   'baseGenerationFileSha256': node_result['baseGenerationFileSha256'],
                   'rawBundleSha256': raw_identity(bundle), 'rawFiles': records(bundle['files']),
                   'rawImageFiles': records(bundle['imageFiles']), 'nodeDerivation': node_result,
                   'changedPages': changed}
    declaration['viewSha256'] = stable(declaration)
    if replay:
        require(_declaration_matches_relocated(declaration, expected_declaration, bundle),
                'publication view declaration differs from live replay')
        declaration = copy.deepcopy(expected_declaration)
    if owns_memo:
        _read_memo.verify_reused_unchanged()
    result = {**bundle, 'files': records(files), 'imageFiles': records(images), 'figurePublicationView': declaration}
    return result


def review_contexts_from_generation(generation):
    """Publisher-only: use after validate_generation's fresh real Node replay.

    This function adds no qualification. It never accepts a free Markdown note
    as authority, and cannot substitute for the required live Node consumer.
    """
    declaration = generation.get('figurePublicationView')
    if declaration is None:
        return {}
    outcome = declaration['nodeDerivation']
    result = {}
    for item in outcome['derivations']:
        target = item.get('reviewTarget')
        limited = isinstance(target, dict) and protocols.is_contract(target.get('displayMode'), 'source-pdf-attested-source-page-only')
        fields = {'displayMode', 'pdfPage', 'targetPrintedFigureNumber', 'originalPdfSha256', 'completeTargetCaption'}
        if limited:
            fields.add('captionExtractionStatus')
        require(isinstance(target, dict) and set(target) == fields,
                'Node derivation lacks exact figure review target')
        require(any(protocols.is_contract(target['displayMode'], family) for family in (
                    'source-pdf-full-page', 'source-pdf-figure-crop', 'source-pdf-attested-source-page-only'))
                and type(target['pdfPage']) is int and target['pdfPage'] > 0
                and type(target['targetPrintedFigureNumber']) is int and target['targetPrintedFigureNumber'] > 0
                and SHA.fullmatch(str(target['originalPdfSha256'])), 'invalid typed publication target')
        if not limited:
            require(isinstance(target['completeTargetCaption'], str) and target['completeTargetCaption'].strip()
                    and len(target['completeTargetCaption']) <= 16000, 'complete-caption mode requires actual complete text')
        if limited:
            require(target['completeTargetCaption'] is None and target['captionExtractionStatus'] in {'unavailable', 'partial'},
                    'limited source page cannot claim a complete extracted caption')
        require(target['targetPrintedFigureNumber'] == item['figureNumber'], 'review target printed number changed')
        require(item['newUrl'] not in result, 'duplicate publication review URL')
        result[item['newUrl']] = {'paperId': item['paperId'], 'imageSha256': item['sha256'],
                                  'sourceNote': item['sourceNote'], 'reviewTarget': copy.deepcopy(target)}
    return result


def review_contexts_for_page(contexts, record, content, parse_images):
    """Only actual image nodes consume their authenticated target, even summary."""
    present = {image['url'] for image in parse_images(content)}
    selected = {url: item for url, item in contexts.items() if url in present}
    if record['kind'] == 'paper':
        require(all(item['paperId'] == record['paperId'] for item in selected.values()),
                'publication figure review context belongs to another paper')
    else:
        require(record['kind'] == 'aggregate' or not selected, 'figure context outside publication page')
    return selected
