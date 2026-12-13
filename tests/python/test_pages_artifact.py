import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import pages_artifact as pages


def archive(*entries):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode='w') as tar:
        for name, data in entries:
            item = tarfile.TarInfo(name)
            if isinstance(data, bytes):
                item.size = len(data)
                tar.addfile(item, io.BytesIO(data))
            else:
                item.type = data[0]
                item.linkname = '../outside'
                tar.addfile(item)
    stream.seek(0)
    return stream


class PagesTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / 'out'
        self.root.mkdir()

    def test_reject_paths_and_links(self):
        for name in ('../outside', './a/../../outside', '/outside', 'a\\b', 'a//b'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                pages.unpack(archive((name, b'x')), self.root)
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE):
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                pages.unpack(archive(('item', (kind,))), self.root)
        self.assertFalse(list(self.root.iterdir()))
        self.assertFalse((self.root.parent / 'outside').exists())

    def test_tar_end_and_corrupt_headers(self):
        member = archive(('first', b'valid')).getvalue()[:1024]
        for i, suffix in enumerate([b'', b'partial', bytes(512), bytes(1025), b'x'*512,
                                    bytes(1024)+b'junk', bytes(512)+b'x'*512]):
            target = self.root / str(i)
            target.mkdir()
            with self.subTest(i=i), self.assertRaises(ValueError):
                pages.unpack(io.BytesIO(member+suffix), target)
        self.assertEqual(pages.unpack(io.BytesIO(member+bytes(1024)), self.root), 1)

    def test_duplicate(self):
        with self.assertRaises(FileExistsError):
            pages.unpack(archive(('./a', b'x'), ('a', b'y')), self.root)
        self.assertEqual((self.root / 'a').read_bytes(), b'x')

    def test_manifest_and_digest(self):
        path = self.root.parent / 'archive.zip'
        from test_pages_snapshot import write_minimal_snapshot
        source = self.root.parent / 'source'
        _, sid = write_minimal_snapshot(source, 'a'*40)
        data = (source / 'client/details/manifest.json').read_bytes()
        url = json.loads(data)['snapshot']['url']
        snapshot = (source / url).read_bytes()
        with zipfile.ZipFile(path, 'w') as z:
            z.writestr('artifact.tar', archive(('./client/details/manifest.json', data), (url, snapshot)).read())
        record = dict(size=path.stat().st_size, commit='a'*40, digest='sha256:'+'0'*64)
        with self.assertRaisesRegex(ValueError, '摘要'):
            pages.restore(path, self.root, record)
        self.assertFalse(list(self.root.iterdir()))
        record['digest'] = 'sha256:' + hashlib.sha256(path.read_bytes()).hexdigest()
        self.assertEqual(pages.restore(path, self.root, record)['snapshotId'], sid)
        other = self.root / 'other'
        other.mkdir()
        with self.assertRaisesRegex(ValueError, '提交'):
            pages.restore(path, other, dict(record, commit='c'*40))

        with zipfile.ZipFile(path, 'w') as z:
            z.writestr('artifact.tar', archive(('client/details/manifest.json', data), (url, snapshot+b' ')).read())
        record.update(size=path.stat().st_size, digest='sha256:'+hashlib.sha256(path.read_bytes()).hexdigest())
        (self.root / 'bad').mkdir()
        with self.assertRaisesRegex(ValueError, '快照'):
            pages.restore(path, self.root / 'bad', record)

    def test_run_binding(self):
        row = dict(id=4, sha='d'*40)
        run = dict(oid=row['sha'], runId=1, runAttempt=1, conclusion='success')
        flow = dict(verified=True, repository=pages.REPO, oid=row['sha'], run=run,
                    jobs=[dict(role='deploy', id=2)])
        status = dict(state='success', environment_url=pages.SITE,
                      log_url=f'https://github.com/{pages.REPO}/actions/runs/1/job/2')
        owner = dict(id=1, head_branch='main', head_sha=row['sha'],
                     repository_id=1214235086, head_repository_id=1214235086)
        item = dict(name='github-pages', expired=False, workflow_run=owner,
                    id=3, digest='sha256:'+'1'*64, size_in_bytes=123)
        items = dict(total_count=1, artifacts=[item])
        self.assertEqual(pages.bind(row, True, flow, [status], items)['artifact'], 3)
        inactive = [dict(state='inactive'), status]
        self.assertEqual(pages.bind(row, False, flow, inactive, items)['deployment'], 4)
        with self.assertRaises(ValueError):
            pages.bind(row, True, flow, inactive, items)
        with self.assertRaisesRegex(ValueError, '记录不足'):
            pages.bind(row, False, flow, inactive[:1], items)
        extra = dict(total_count=2, artifacts=[dict(name='report'), item])
        self.assertEqual(pages.bind(row, True, flow, [status], extra)['artifact'], 3)
        with self.assertRaisesRegex(ValueError, '重复'):
            pages.bind(row, True, flow, [status], dict(total_count=2, artifacts=[item, item]))
        for obj, changes in [(run, dict(runAttempt=2)), (owner, dict(head_repository_id=12)),
                             (item, dict(expired=True)), (flow, dict(verified=False)),
                             (status, dict(log_url='other')), (items, dict(total_count=2))]:
            with self.subTest(changes=changes), patch.dict(obj, changes), self.assertRaises(ValueError):
                pages.bind(row, True, flow, [status], items)

    def test_role_and_output_root(self):
        from runtime_guard import required_workspace_role_for_command
        self.assertEqual(required_workspace_role_for_command('pages_artifact.py'), 'daily')
        with patch.object(pages, 'require_external_runtime') as guard, \
                patch.object(pages, 'observe', return_value=[]), \
                patch.object(sys, 'argv', ['audit', '--archives', str(self.root), '--output', str(pages.ROOT)]):
            with self.assertRaisesRegex(ValueError, '仓库外'):
                pages.main()
            guard.assert_called_once_with('pages_artifact.py')

    @patch.object(pages, 'require_external_runtime', lambda name: None)
    def test_deployment_moves_during_restore(self):
        with patch.object(pages, 'observe', side_effect=[[{'run': 1}, {'run': 2}], []]), \
                patch.object(pages, 'restore', return_value={}), \
                patch.object(sys, 'argv', ['audit', '--archives', str(self.root), '--output', str(self.root)]):
            with self.assertRaisesRegex(ValueError, '部署或产物已变化'):
                pages.main()
        self.assertFalse(list(self.root.iterdir()))
