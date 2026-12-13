import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / 'scripts'
sys.path.insert(0, str(SCRIPTS))

from blog_repository_lock import LOCK_NAME, shared_lock_root


CHILD = textwrap.dedent('''
    import json
    import os
    from pathlib import Path
    import stat
    import sys
    import threading
    import time
    from unittest.mock import patch

    sys.path.insert(0, sys.argv[1])
    import blog_repository_lock as locks

    repo = Path(sys.argv[2])
    scenario = sys.argv[3]
    swapped = threading.Event()
    original_open = os.open
    original_stat = os.stat
    original_fstat = os.fstat
    original_write = os.write
    original_ino = None
    fifo_identity = None
    renewing = scenario in ('renew', 'renew-reused-inode')

    def simulate_reuse(info):
        # Both path and descriptor must report the same inode for the real FIFO.
        if scenario == 'renew-reused-inode' and (info.st_dev, info.st_ino) == fifo_identity:
            fields = list(info)
            fields[stat.ST_INO] = original_ino
            return os.stat_result(fields)
        return info

    def checked_stat(*args, **kwargs):
        return simulate_reuse(original_stat(*args, **kwargs))

    def checked_fstat(fd):
        return simulate_reuse(original_fstat(fd))

    def checked_open(name, flags, *args, **kwargs):
        global original_ino, fifo_identity
        if renewing and isinstance(name, str) and (
            (name == 'owner.json' and flags & os.O_RDWR)
            or (name.startswith('.owner.') and name.endswith('.tmp'))
        ):
            directory_fd = kwargs['dir_fd']
            original_ino = original_stat('owner.json', dir_fd=directory_fd, follow_symlinks=False).st_ino
            os.unlink('owner.json', dir_fd=directory_fd)
            os.mkfifo('owner.json', 0o600, dir_fd=directory_fd)
            fifo = original_stat('owner.json', dir_fd=directory_fd, follow_symlinks=False)
            fifo_identity = (fifo.st_dev, fifo.st_ino)
            swapped.set()
        return original_open(name, flags, *args, **kwargs)

    def checked_write(fd, data):
        if stat.S_ISFIFO(os.fstat(fd).st_mode):
            raise AssertionError('续租不得写入替换后的 FIFO')
        return original_write(fd, data)

    try:
        with patch.object(locks.os, 'stat', checked_stat), \
                patch.object(locks.os, 'fstat', checked_fstat), \
                patch.object(locks.os, 'open', checked_open), \
                patch.object(locks.os, 'write', checked_write):
            with locks.shared_blog_repository_lock(
                    repo, owner='fifo-test', timeout_seconds=0,
                    stale_seconds=0.15) as lock_path:
                if not renewing:
                    raise AssertionError('非法 owner 不得取得锁')
                if not swapped.wait(1):
                    raise AssertionError('真实心跳未进入续租打开路径')
        raise AssertionError('FIFO owner 必须拒绝')
    except locks.BlogRepositoryLockError as error:
        if renewing:
            preserved = (lock_path / 'owner.json').lstat()
            if (preserved.st_dev, preserved.st_ino) != fifo_identity:
                raise AssertionError('续租必须原样保留替换后的 FIFO')
        print(json.dumps({'rejected': True, 'message': str(error)}))
''')


class SharedBlogRepositoryLockFifoTest(unittest.TestCase):
    def run_scenario(self, scenario):
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory) / 'blog'
            subprocess.run(['git', 'init', '-q', str(repo)], check=True)
            root = shared_lock_root(repo)
            name = LOCK_NAME + ('.reclaim' if scenario == 'reclaim' else '')
            lock_path = root / name
            original_identity = None
            if scenario not in ('renew', 'renew-reused-inode'):
                lock_path.mkdir(mode=0o700)
                os.mkfifo(lock_path / 'owner.json', 0o600)
                info = (lock_path / 'owner.json').lstat()
                original_identity = (info.st_dev, info.st_ino)
            result = subprocess.run(
                [sys.executable, '-c', CHILD, str(SCRIPTS), str(repo), scenario],
                capture_output=True, text=True, timeout=2.5,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn('"rejected": true', result.stdout)
            info = (lock_path / 'owner.json').lstat()
            self.assertTrue(stat.S_ISFIFO(info.st_mode))
            if original_identity is not None:
                self.assertEqual((info.st_dev, info.st_ino), original_identity)
            self.assertEqual(sorted(p.name for p in lock_path.iterdir()), ['owner.json'])

    def test_main_owner_fifo_rejects_without_waiting_for_writer(self):
        self.run_scenario('owner')

    def test_reclaim_owner_fifo_rejects_without_waiting_for_writer(self):
        self.run_scenario('reclaim')

    def test_heartbeat_owner_replaced_with_fifo_is_preserved(self):
        self.run_scenario('renew')

    def test_heartbeat_rejects_fifo_even_when_inode_is_reused(self):
        self.run_scenario('renew-reused-inode')


if __name__ == '__main__':
    unittest.main()
