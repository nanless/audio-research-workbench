"""从 GitHub Pages 最近两次部署核对归档身份，在独立目录还原客户端回放所需的站点文件。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import zipfile

from pages_snapshot import verify_snapshot
from runtime_guard import require_external_runtime

ROOT = Path(__file__).resolve().parents[1]
REPO_ID = 1214235086
REPO = 'nanless/audio-research-portal'
SITE = 'https://nanless.github.io/audio-research-portal/'
LIMIT = 10 * 1024**3


def check(condition, message):
    if not condition:
        raise ValueError(message)


def gh(route):
    return json.loads(subprocess.check_output(
        ['gh', 'api', '--hostname', 'github.com', f'repos/{REPO}/{route}'], timeout=40))


def latest():
    deployments = gh('deployments?environment=github-pages&per_page=2')
    check(len(deployments) == 2, '缺少相邻部署')
    for row in deployments:
        check(row['ref'] == 'main' and row['environment'] == 'github-pages'
              and re.fullmatch('[a-f0-9]{40}', row['sha']), '部署来源不符')
    check(deployments[0]['id'] > deployments[1]['id']
          and deployments[0]['sha'] != deployments[1]['sha'], '不能区分两次部署')
    return deployments


def bind(row, current, workflow, statuses, artifacts):
    run = workflow['run']
    check(workflow['verified'] is True and workflow['repository'] == REPO
          and workflow['oid'] == run['oid'] == row['sha']
          and run['runAttempt'] == 1 and run['conclusion'] == 'success', '工作流与部署不符或存在重跑')
    job, = [j for j in workflow['jobs'] if j['role'] == 'deploy']
    url = f"https://github.com/{REPO}/actions/runs/{run['runId']}/job/{job['id']}"
    check(len(statuses) >= (1 if current else 2), '部署状态记录不足')
    history = statuses if current else statuses[1:]
    check(current or statuses[0]['state'] == 'inactive', '前版仍处于活动状态')
    check(history[0]['state'] == 'success' and history[0]['log_url'] == url
          and history[0]['environment_url'] == SITE, '部署状态未绑定成功作业')
    check(artifacts['total_count'] == len(artifacts['artifacts']), '产物列表未取全')
    matches = [item for item in artifacts['artifacts'] if item['name'] == 'github-pages']
    check(len(matches) == 1, 'Pages 产物缺失或重复')
    artifact = matches[0]
    owner = artifact['workflow_run']
    check(artifact['name'] == 'github-pages' and artifact['expired'] is False
          and owner['id'] == run['runId'] and owner['head_branch'] == 'main'
          and owner['head_sha'] == row['sha']
          and owner['repository_id'] == owner['head_repository_id'] == REPO_ID
          and re.fullmatch('sha256:[a-f0-9]{64}', artifact['digest']), '产物身份或摘要不符')
    return dict(deployment=row['id'], run=run['runId'], commit=row['sha'],
                artifact=artifact['id'], digest=artifact['digest'], size=artifact['size_in_bytes'])


def observe():
    results = []
    for i, row in enumerate(latest()):
        workflow = json.loads(subprocess.check_output([
            'node', '-e', """const {verifyWorkflowSource} = require('./scripts/verify-web');
            console.log(JSON.stringify(verifyWorkflowSource(process.argv[1], {repository: process.argv[2]})));""",
            row['sha'], REPO], timeout=180, cwd=ROOT, env={**os.environ, 'GH_HOST': 'github.com'}))
        check(workflow.get('verified') is True, '未通过工作流来源核验')
        results.append(bind(row, i == 0, workflow, gh(f"deployments/{row['id']}/statuses"),
                            gh(f"actions/runs/{workflow['run']['runId']}/artifacts")))
    return results


class StrictMember(tarfile.TarInfo):
    @classmethod
    def frombuf(cls, buf, encoding, errors):
        # tarfile otherwise treats a damaged header after a valid member as EOF.
        try:
            member = super().frombuf(buf, encoding, errors)
        except tarfile.EOFHeaderError:
            raise
        except tarfile.HeaderError as exc:
            raise ValueError('tar 成员头损坏或缺少结束块') from exc
        if member.type in (tarfile.GNUTYPE_LONGNAME, tarfile.XHDTYPE):
            check(0 < member.size <= 65536, 'tar 扩展头超限')
        else:
            check(member.type in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE), '不支持的 tar 成员')
        return member


def unpack(stream, root):
    count = total = 0
    with tarfile.open(fileobj=stream, mode='r|', tarinfo=StrictMember, bufsize=1024*1024) as archive:
        for member in archive:
            count += 1
            total += member.size
            check(count <= 500000 and 0 <= member.size <= 512*1024**2 and total <= LIMIT, '产物超限')
            if member.name == '.' and member.isdir():
                continue
            name = member.name.removeprefix('./')
            check(len(name) <= 4096 and '\\' not in name and not name.startswith('/')
                  and all(p not in ('', '.', '..') for p in name.split('/')), '归档路径不合法')
            dest = root / name
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
                continue
            check(member.isreg() and not member.sparse, '拒绝链接和特殊文件')
            dest.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(member) as src, dest.open('xb') as out:
                shutil.copyfileobj(src, out, 1024*1024)
        # The parser consumed the first zero block. Drain the ZIP entry through
        # EOF so its CRC is checked, including all padding after the second block.
        tail = 0
        while block := archive.fileobj.read(1024*1024):
            check(not block.strip(b'\0'), 'tar 结束块后有额外内容')
            tail += len(block)
        check(tail >= 512 and tail % 512 == 0, 'tar 结束块或填充不完整')
    return count


def restore(file, root, record):
    check(root.resolve(strict=True) == root and not any(root.iterdir()), '输出目录须为空且无链接')
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as src:
        info = os.fstat(src.fileno())
        check(stat.S_ISREG(info.st_mode) and info.st_size == record['size'] <= LIMIT, '归档大小不符')
        check('sha256:' + hashlib.file_digest(src, 'sha256').hexdigest() == record['digest'], '归档摘要不符')
        src.seek(0)
        with zipfile.ZipFile(src) as z:
            entry, = z.infolist()
            check(entry.filename == 'artifact.tar' and entry.file_size <= LIMIT, 'Pages 容器格式不符')
            with z.open(entry) as stream:
                count = unpack(stream, root)
        check(os.fstat(src.fileno()).st_ctime_ns == info.st_ctime_ns, '读取中归档变化')
    manifest_sha, snapshot_id = verify_snapshot(root, record['commit'])
    return dict(record, entries=count, manifestSha256=manifest_sha, snapshotId=snapshot_id)


def main():
    require_external_runtime('pages_artifact.py')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archives', type=Path, help='以运行 ID.zip 命名的下载目录')
    parser.add_argument('--output', type=Path, help='已有的仓库外临时目录')
    args = parser.parse_args()
    check(bool(args.archives) == bool(args.output), '归档目录与输出位置须同时指定')
    records = observe()
    if not args.archives:
        print(json.dumps(records, indent=2))
        return
    base = args.output.resolve(strict=True)
    check(not base.is_relative_to(ROOT), '请指定仓库外位置')
    stage = Path(tempfile.mkdtemp(dir=base, prefix='pages-audit-'))
    try:
        result = {}
        for key, record in zip(('current', 'previous'), records, strict=True):
            root = stage / key
            root.mkdir()
            result[key] = restore(args.archives / f"{record['run']}.zip", root, record)
        check(observe() == records, '还原期间部署或产物已变化')
        print(json.dumps(dict(directory=str(stage), fullSiteVerified=False, **result), indent=2))
    except BaseException:
        shutil.rmtree(stage)
        raise


if __name__ == '__main__':
    main()
