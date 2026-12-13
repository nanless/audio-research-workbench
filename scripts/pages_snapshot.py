"""核验 Pages 清单、快照原始字节及其中的文件描述符。分片和词表正文由客户端核验。"""
from contextlib import ExitStack
from datetime import datetime
import hashlib
import json
import os
import re
import stat

import protocol_codec as codec


_MANIFEST = 'paper-desktop-manifest'
_SNAPSHOT = 'paper-desktop-snapshot'
_SHA = re.compile('[0-9a-f]{64}')
_TIMESTAMP = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}'
                        r'(?:\.[0-9]{1,9})?(?:Z|[+-](?:(?:0[0-9]|1[0-7]):[0-5][0-9]|18:00))')


def _check(ok, message):
    if not ok:
        raise ValueError(message)


def _read(root, relative, limit, label):
    # 逐级打开固定的相对路径，拒绝中间目录链接和非常规文件。
    with ExitStack() as stack:
        directory = None
        *parts, filename = relative.split('/')
        for part in (root, *parts):
            directory = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            stack.callback(os.close, directory)
        fd = os.open(filename, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        _check(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit, f'{label} 文件类型或长度非法')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            raw = stream.read(limit + 1)
        _check(len(raw) == info.st_size and os.fstat(fd).st_ctime_ns == info.st_ctime_ns,
               f'{label} 读取期间发生变化')
        return raw


def _unique(pairs):
    result = {}
    for key, value in pairs:
        _check(key not in result, 'JSON 含重复字段')
        result[key] = value
    return result


def _invalid_number(_):
    raise ValueError('清单和快照只接受整数')


def _keys(value, fields, label):
    _check(isinstance(value, dict) and value.keys() == set(fields), f'{label} 字段不符')


def _parse(raw, digest, name, schema, commit):
    text = raw.decode('utf-8')
    _check(digest not in text, f'{name} 含自身摘要')
    try:
        data = json.loads(text, object_pairs_hook=_unique, parse_constant=_invalid_number,
                          parse_float=_invalid_number)
        # JSON 转义仍可能引入孤立代理码位。
        json.dumps(data, ensure_ascii=False).encode('utf-8')
    except RecursionError as exc:
        raise ValueError(f'{name} 嵌套过深') from exc
    _keys(data, ['contract', 'schemaFingerprint', *schema['fields']], name)
    _check(codec.is_current_header(data, name), f'{name} 协议或结构指纹不符')
    _check(data['sourceCommit'] == commit, f'{name} 提交不符')
    return data


def _integer(value, field, minimum=1, maximum=2**31 - 1):
    _check(type(value) is int and minimum <= value <= maximum, f'{field} 非法')
    return value


def _descriptor(item, label, limit):
    _check(isinstance(item, dict) and isinstance(item.get('sha256'), str)
           and _SHA.fullmatch(item['sha256']), f'{label} 摘要不符')
    _integer(item.get('bytes'), label + '.bytes', maximum=limit)


def _shards(items, folder, expected, schema):
    _check(isinstance(items, list) and len(items) <= schema['maxShards'], f'{folder} 分片数量非法')
    seen = set()
    size = count = 0
    for item in items:
        _keys(item, schema['shardFields'], folder)
        _descriptor(item, folder, schema['maxShardBytes'])
        digest = item['sha256']
        _check(item['url'] == f'client/details/{folder}/{digest}.json' and digest not in seen,
               f'{folder} 分片路径不符或重复')
        seen.add(digest)
        size += item['bytes']
        count += _integer(item['recordCount'], folder + '.recordCount')
    _check(size <= schema['maxTotalCatalogBytes'] and count == expected, f'{folder} 分片总量或记录数不符')


def _tags(tags):
    _check(isinstance(tags, dict) and isinstance(tags.get('snapshot'), dict), '缺少词表描述符')
    legacy = tags['snapshot'].get('url') == 'data/tag-catalog-snapshot.json'
    prefix = 'data' if legacy else 'client/data'
    for key, variant in [('snapshot', 'public-concept-hierarchy'), ('versions', 'sha-keyed-snapshot-set')]:
        item = tags.get(key)
        _descriptor(item, 'tagCatalogs.' + key, 16 * 1024**2)
        family = 'paper-tag-catalog-' + key
        header = codec.historical_header(family, variant) if legacy else codec.record_header(family, family)
        _check(item.get('url') == f'{prefix}/tag-catalog-{key}.json'
               and item.get('contract') == header['contract']
               and item.get('schemaFingerprint') == header.get('schemaFingerprint'), '词表路径或协议不符')
    registry = tags['snapshot'].get('registrySha256')
    _check(isinstance(registry, str) and _SHA.fullmatch(registry)
           and tags['versions'].get('currentSha256') == registry, '词表版本不一致')


def verify_snapshot(root, commit):
    """返回清单原始字节的 SHA-256 和经快照原始字节验证的 snapshotId。"""
    _check(isinstance(commit, str) and re.fullmatch('[0-9a-f]{40}', commit), '提交格式非法')
    manifest_schema = codec.declared_schema(_MANIFEST, _MANIFEST, codec.schema_fingerprint(_MANIFEST))
    snapshot_schema = codec.declared_schema(_SNAPSHOT, _SNAPSHOT, codec.schema_fingerprint(_SNAPSHOT))
    raw = _read(root, 'client/details/manifest.json', manifest_schema['maxManifestBytes'], '清单')
    manifest_sha = hashlib.sha256(raw).hexdigest()
    manifest = _parse(raw, manifest_sha, _MANIFEST, manifest_schema, commit)
    _check(manifest['basePath'] in ('/audio-research-portal/', '/audio-paper-digest-blog/'), '清单站点路径不符')
    timestamp = manifest['generatedAt']
    _check(isinstance(timestamp, str) and _TIMESTAMP.fullmatch(timestamp), '清单时间格式非法')
    datetime.fromisoformat(timestamp)

    desc = manifest['snapshot']
    _keys(desc, manifest_schema['descriptorFields'], 'manifest.snapshot')
    _descriptor(desc, '快照', snapshot_schema['maxSnapshotBytes'])
    sid = desc['sha256']
    _check(manifest['snapshotId'] == sid and desc['url'] == f'client/details/snapshots/{sid}.json',
           '快照路径或摘要不符')
    raw = _read(root, desc['url'], desc['bytes'], '快照')
    _check(len(raw) == desc['bytes'] and hashlib.sha256(raw).hexdigest() == sid, '快照长度或摘要不符')
    snapshot = _parse(raw, sid, _SNAPSHOT, snapshot_schema, commit)
    _check(manifest_schema['snapshotFormat'] == codec.record_header(_SNAPSHOT, _SNAPSHOT),
           '清单声明的快照协议不符')
    records = _integer(snapshot['recordCount'], 'recordCount')
    _integer(snapshot['paperCount'], 'paperCount', maximum=records)
    _check(_integer(snapshot['appearanceCount'], 'appearanceCount') == records, '快照记录数不符')
    tombstones = _integer(snapshot['tombstoneCount'], 'tombstoneCount', minimum=0)
    _shards(snapshot['catalogShards'], 'catalog', records, snapshot_schema)
    _shards(snapshot['tombstoneShards'], 'tombstones', tombstones, snapshot_schema)
    _tags(snapshot['tagCatalogs'])
    return manifest_sha, sid


if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('pages_snapshot.py')
