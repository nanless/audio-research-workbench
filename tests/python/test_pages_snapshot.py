from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import protocol_codec as codec
from pages_snapshot import verify_snapshot


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode('utf-8')


def _sha(raw):
    return hashlib.sha256(raw).hexdigest()


def _shard(folder, digest):
    return dict(url=f'client/details/{folder}/{digest}.json', bytes=128, sha256=digest, recordCount=1)


def _tags(legacy):
    tags = {}
    prefix = 'data' if legacy else 'client/data'
    for key, variant in [('snapshot', 'public-concept-hierarchy'), ('versions', 'sha-keyed-snapshot-set')]:
        name = 'paper-tag-catalog-' + key
        header = codec.historical_header(name, variant) if legacy else codec.record_header(name, name)
        tags[key] = dict(header, url=f'{prefix}/tag-catalog-{key}.json', bytes=128, sha256=_sha(key.encode()))
        if legacy:
            tags[key]['schemaFingerprint'] = None
    tags['snapshot'].update(registrySha256='c'*64, registryVersion='paper-tag-catalog')
    tags['versions']['currentSha256'] = 'c'*64
    return tags


def _write_pair(root, commit, raw):
    sid = _sha(raw)
    url = f'client/details/snapshots/{sid}.json'
    manifest = codec.record('paper-desktop-manifest', dict(
        generatedAt='2026-12-13T04:43:29+08:00', basePath='/audio-research-portal/',
        sourceCommit=commit, snapshotId=sid, snapshot=dict(url=url, bytes=len(raw), sha256=sid)))
    data = _json(manifest)
    (root / url).parent.mkdir(parents=True, exist_ok=True)
    (root / url).write_bytes(raw)
    (root / 'client/details/manifest.json').write_bytes(data)
    return _sha(data), sid


def write_minimal_snapshot(root, commit):
    """在测试目录写入清单和快照两个文件，返回 (manifestSha256, snapshotId)。"""
    snapshot = codec.record('paper-desktop-snapshot', dict(
        sourceCommit=commit, recordCount=1, appearanceCount=1, paperCount=1,
        catalogShards=[_shard('catalog', 'b'*64)], tombstoneCount=0, tombstoneShards=[],
        tagCatalogs=_tags(False)))
    return _write_pair(Path(root), commit, _json(snapshot))


class PagesSnapshotTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.commit = 'a'*40
        self.expected = write_minimal_snapshot(self.root, self.commit)
        self.path = self.root / 'client/details/manifest.json'
        self.manifest = json.loads(self.path.read_bytes())
        self.snapshot_path = self.root / self.manifest['snapshot']['url']
        self.snapshot = json.loads(self.snapshot_path.read_bytes())

    def verify(self):
        return verify_snapshot(self.root, self.commit)

    def test_raw_digests_and_deployment(self):
        self.assertEqual(self.verify(), self.expected)
        raw = self.path.read_bytes() + b'\n'
        self.path.write_bytes(raw)
        self.assertEqual(self.verify(), (_sha(raw), self.expected[1]))
        for commit in ['b'*40, 'a'*39, None]:
            with self.subTest(commit=commit), self.assertRaisesRegex(ValueError, '提交'):
                verify_snapshot(self.root, commit)

    def test_manifest_fields(self):
        for changes in [dict(contract='other'), dict(schemaFingerprint='0'*64), dict(unexpected=1),
                        dict(basePath='/'), dict(snapshotId='e'*64), dict(snapshot=None),
                        dict(generatedAt='2026-12-13T12:00:00'), dict(generatedAt='2026-02-30T12:00:00Z'),
                        dict(generatedAt='2026-12-13T12:00:00+08:61')]:
            self.path.write_bytes(_json(dict(self.manifest, **changes)))
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.verify()

    def test_commit_and_correct_digest_alone_are_insufficient(self):
        raw = _json(dict(sourceCommit=self.commit))
        _write_pair(self.root, self.commit, raw)
        with self.assertRaisesRegex(ValueError, 'paper-desktop-snapshot 字段'):
            self.verify()
        manifest = json.loads(self.path.read_bytes())
        self.path.write_bytes(_json({key: manifest[key] for key in ('sourceCommit', 'snapshotId', 'snapshot')}))
        with self.assertRaisesRegex(ValueError, 'paper-desktop-manifest 字段'):
            self.verify()

    def test_descriptor(self):
        desc = self.manifest['snapshot']
        for changes in [dict(bytes=True), dict(bytes=0), dict(bytes=desc['bytes']+1),
                        dict(bytes=1048577), dict(url='../other'), dict(sha256='f'*64), dict(extra=0)]:
            self.path.write_bytes(_json(dict(self.manifest, snapshot=dict(desc, **changes))))
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.verify()

    def test_strict_json_even_when_snapshot_digest_matches(self):
        for path in [self.path, self.snapshot_path]:
            data = path.read_bytes()
            for bad in [b'\xef\xbb\xbf'+data, data+b'\xff', data+b'{}', b'[]', data.decode().encode('utf-16'),
                        b'{"sourceCommit":"wrong",'+data[1:], data.replace(b'"bytes":', b'"bytes":1,"bytes":', 1),
                        data.replace(b'"bytes":', b'"bytes":NaN,"unused":', 1)]:
                if path == self.path:
                    path.write_bytes(bad)
                else:
                    _write_pair(self.root, self.commit, bad)
                with self.subTest(path=path, sample=bad[:40]), self.assertRaises(ValueError):
                    self.verify()

    def test_byte_limits(self):
        raw = self.snapshot_path.read_bytes().ljust(1048576)
        expected = _write_pair(self.root, self.commit, raw)
        self.assertEqual(self.verify(), expected)
        manifest = self.path.read_bytes().ljust(65536)
        self.path.write_bytes(manifest)
        self.assertEqual(self.verify(), (_sha(manifest), expected[1]))
        self.path.write_bytes(manifest+b' ')
        with self.assertRaises(ValueError):
            self.verify()
        _write_pair(self.root, self.commit, raw+b' ')
        with self.assertRaisesRegex(ValueError, '快照'):
            self.verify()

    def test_snapshot_raw_integrity(self):
        original = self.snapshot_path.read_bytes()
        for raw in [original+b' ', original[:-1], original.replace(b'"paperCount":1', b'"paperCount":2')]:
            self.snapshot_path.write_bytes(raw)
            with self.subTest(size=len(raw)), self.assertRaisesRegex(ValueError, '快照'):
                self.verify()

    def test_snapshot_schema_and_counts_after_rehash(self):
        for changes in [dict(contract='other'), dict(schemaFingerprint='b'*64), dict(sourceCommit='b'*40),
                        dict(extra=1), dict(recordCount=True), dict(recordCount=1.0), dict(appearanceCount=2),
                        dict(paperCount=2), dict(paperCount=0), dict(tombstoneCount=1), dict(catalogShards=[]),
                        dict(tombstoneShards=[_shard('tombstones', 'f'*64)]), dict(tagCatalogs={})]:
            _write_pair(self.root, self.commit, _json(dict(self.snapshot, **changes)))
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.verify()

    def test_shard_identity_and_budget(self):
        item = self.snapshot['catalogShards'][0]
        for changes in [dict(bytes=1048577), dict(url='../outside'), dict(recordCount=2),
                        dict(sha256='e'*64), dict(extra=1)]:
            snapshot = dict(self.snapshot, catalogShards=[dict(item, **changes)])
            _write_pair(self.root, self.commit, _json(snapshot))
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.verify()
        for count, size, duplicate in [(2, 1, True), (65, 1048576, False), (129, 128, False)]:
            shards = [dict(_shard('catalog', 'a'*64 if duplicate else f'{i:064x}'), bytes=size)
                      for i in range(count)]
            snapshot = dict(self.snapshot, catalogShards=shards, recordCount=count, appearanceCount=count)
            _write_pair(self.root, self.commit, _json(snapshot))
            with self.assertRaises(ValueError):
                self.verify()

    def test_legacy_pair_and_tombstones(self):
        data = dict(self.snapshot, tagCatalogs=_tags(True), tombstoneCount=1,
                    tombstoneShards=[_shard('tombstones', 'd'*64)])
        _, sid = _write_pair(self.root, self.commit, _json(data))
        raw = _json(dict(json.loads(self.path.read_bytes()), basePath='/audio-paper-digest-blog/',
                         generatedAt='2026-01-01T00:00:00.123456789Z'))
        self.path.write_bytes(raw)
        self.assertEqual(self.verify(), (_sha(raw), sid))

    def test_tag_catalogs(self):
        for changes in [dict(currentSha256='f'*64), dict(schemaFingerprint=None),
                        dict(bytes=16777217), dict(contract='other'), _tags(True)['versions']]:
            data = deepcopy(self.snapshot)
            data['tagCatalogs']['versions'].update(changes)
            _write_pair(self.root, self.commit, _json(data))
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.verify()

    def test_symlinks(self):
        for path in (self.path, self.snapshot_path, self.snapshot_path.parent):
            target = path.rename(path.with_name('moved'))
            path.symlink_to(target)
            with self.subTest(path=path), self.assertRaises(OSError):
                self.verify()
            path.unlink()
            target.rename(path)


if __name__ == '__main__':
    unittest.main()
