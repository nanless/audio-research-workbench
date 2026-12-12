"""Read-only comparison of isolated restored files with a local archive inventory and official receipts."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
from runtime_guard import require_external_runtime


def unique(pairs):
    data = {}
    for name, value in pairs:
        if name in data:
            raise ValueError("重复字段")
        data[name] = value
    return data


def checked(path):
    path = Path(path).absolute()
    if path.resolve(strict=True) != path:
        raise ValueError("路径中存在链接或非规范分段")
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("只允许单链接普通文件")
    return info


def read_file(path, *, digest=False):
    initial = checked(path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not os.path.samestat(initial, info):
            raise ValueError("读取前文件身份变化")
        value = hashlib.file_digest(stream, 'sha256').hexdigest() if digest else json.load(stream, object_pairs_hook=unique)
        after = checked(path)
        if (not os.path.samestat(initial, after) or initial.st_ctime_ns != after.st_ctime_ns
                or initial.st_size != after.st_size):
            raise ValueError("读取期间文件变化")
        return value


def load_inventory(path, provider):
    if not re.fullmatch(r'[a-z][a-z0-9-]*-[0-9]{4}', provider):
        raise ValueError("会议编号无效")
    entries = {}
    for original, size, digest, _, _ in read_file(path):
        name = Path(original).name
        if (not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*\.pdf', name)
                or original != f'data/runtime/official-conference-acquisitions/{provider}/pdfs/{name}'
                or name in entries or type(size) is not int or size <= 0 or not re.fullmatch('[0-9a-f]{64}', digest)):
            raise ValueError("清单身份、路径、长度或摘要无效")
        entries[name] = (size, digest)
    if not entries:
        raise ValueError("空清单")
    return entries


def sample(entries):
    ordered = sorted(entries, key=lambda name: (entries[name][0], name))
    names = [ordered[0], ordered[len(ordered)//2], ordered[-1]]
    seen = {}
    for name in ordered:
        digest = entries[name][1]
        if digest in seen:
            names.extend([seen[digest], name])
            break
        seen[digest] = name
    return list(dict.fromkeys(names))


def audit(path, official, provider, restored=None, *, all_files=False):
    entries = load_inventory(path, provider)
    source = Path(official).absolute() / provider
    metadata_digest = read_file(source / 'metadata.json', digest=True)
    names = sorted(entries) if all_files else sample(entries)
    if restored is not None:
        restored = Path(restored).absolute()
        if (not restored.is_dir() or restored.resolve(strict=True) != restored
                or restored.is_relative_to(Path(official).resolve())):
            raise ValueError("请使用与正式来源隔离的恢复目录")
    for name in names:
        size, digest = entries[name]
        receipt = read_file(source / 'receipts' / (name[:-4] + '.json'))
        self_sha = receipt.pop('receiptSha256')
        raw = json.dumps(receipt, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()
        if (hashlib.sha256(raw).hexdigest() != self_sha
                or receipt['contract'] != 'official-conference-pdf-receipt-extended'
                or receipt['responseStatus'] != 200 or receipt['metadataSha256'] != metadata_digest
                or receipt['providerId'] != provider or receipt['paperId'] != name[:-4]
                or receipt['pdfFile'] != 'pdfs/' + name or receipt['pdfBytes'] != size
                or receipt['pdfSha256'] != digest):
            raise ValueError(f'{name} 与官方回执不符')
        if restored is not None:
            target = restored / name
            if checked(target).st_size != size or read_file(target, digest=True) != digest:
                raise ValueError(f'{name} 恢复字节不符')
    return dict(provider=provider, mode='receipt-only' if restored is None else 'restored-bytes',
                inventory=len(entries), checked=len(names), names=names, full=len(names)==len(entries))


def main():
    require_external_runtime('verify_conference_restores.py')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--inventory', required=True, type=Path)
    parser.add_argument('--provider', required=True)
    parser.add_argument('--restored', type=Path)
    parser.add_argument('--all', action='store_true')
    args = parser.parse_args()
    from path_config import RUNTIME_DIR
    report = audit(args.inventory, RUNTIME_DIR / 'official-conference-acquisitions',
                   args.provider, args.restored, all_files=args.all)
    print(json.dumps(report))


if __name__ == '__main__':
    main()
