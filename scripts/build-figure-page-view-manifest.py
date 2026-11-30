#!/usr/bin/env python3
"""Build the explicit cropped-Figure full-page publication manifest for one date.

清单只由当日生成清单、审查失败记录与同批封存四源派生。脚本只读这些文件，
把目标写成一个独立的进程输入 JSON；它不改页面、不改来源，也不派生图片。
生成、审查和推送阶段再用同一份文件复核。
"""
import argparse
import hashlib
import json
import re
from pathlib import Path
import sys

from runtime_guard import require_external_runtime

REPO_ROOT = Path(__file__).resolve().parents[1]
CONTRACT = 'daily-publication-cropped-figure-page-view-v1'
ACCEPTED_MEDIA_TYPES = {'image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'}
SOURCE_FILES = ('source.txt', 'source.pdf', 'source-runtime.json', 'source-manifest.json')
FIGURE_ID = r'(?:[A-Za-z]\.?)?[1-9][0-9]*(?:\.[0-9]+)*'
CROP_ISSUE = '裁切残缺'
ISSUE_URL = re.compile(r'（(https://[^）\s]+)）')


def need(condition, reason):
    if not condition:
        raise ValueError(reason)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def normalized_id(value):
    text = str(value or '').strip()
    match = re.fullmatch(r'(\d{4}\.\d{4,5})(?:v\d+)?', text)
    need(match is not None, f'论文 ID 不是规范 arXiv 编号: {text!r}')
    return match.group(1)


def figure_number(figure):
    caption = re.sub(r'\s+', ' ', str(figure.get('caption') or '')).strip()
    match = re.match(r'^(?:Figure|Fig\.?)\s+(' + FIGURE_ID + r')\s*[:.]\s*\S', caption, re.I)
    label = re.fullmatch(r'(?:Figure|Fig\.?)\s+(' + FIGURE_ID + r')\s*[:.]?',
                         re.sub(r'\s+', ' ', str(figure.get('label') or '')).strip(), re.I)
    need(match is not None and label is not None and match.group(1).upper() == label.group(1).upper(),
         f"图 {figure.get('ordinal')} 缺少一致的印刷图号")
    head = re.match(r'^(?:[A-Za-z]\.?)?[1-9][0-9]*', match.group(1)).group(0)
    return int(head) if head.isdigit() else head.upper()


def build(date, *, root=REPO_ROOT):
    generation = json.loads((root / f'data/current/blog-generation-manifest-{date}.json').read_text())
    failures = json.loads((root / f'data/current/blog-review-failure-{date}.json').read_text())
    papers = [paper for paper in generation.get('publishedPapers') or [] if isinstance(paper, dict)]
    need(bool(papers), '当日生成清单没有已发布论文')
    # 生成后仍可能有受控 Reader 修复；清单必须绑定当前分析身份，否则审查会看到
    # 新 Reader 与旧目标 SHA 不一致。生成清单只提供当日论文集合。
    analysis_path = root / 'data/current/deep-analysis-result.json'
    if analysis_path.is_file():
        analysis = json.loads(analysis_path.read_text())
        by_analysis = {normalized_id(paper.get('arxivId')): paper
                       for paper in analysis.get('papers') or [] if isinstance(paper, dict)}
        papers = [by_analysis.get(normalized_id(paper.get('arxivId')), paper) for paper in papers]
    by_id = {normalized_id(paper.get('arxivId')): paper for paper in papers}
    need(len(by_id) == len(papers), '当日生成清单存在重复论文')

    observations = {}
    for record in failures.get('files') or []:
        for issue in record.get('issues') or []:
            description = issue.get('description') if isinstance(issue, dict) else None
            if issue.get('severity') != 'error' or not isinstance(description, str) \
                    or CROP_ISSUE not in description:
                continue
            match = ISSUE_URL.search(description)
            if match:
                observations.setdefault(match.group(1), description)
    need(bool(observations), '审查失败记录没有边缘裁切目标')

    supplies = {}
    for paper_id, paper in by_id.items():
        for figure in paper.get('apiReaderFigures') or []:
            if not isinstance(figure, dict) or not isinstance(figure.get('url'), str):
                continue
            supplies.setdefault(figure['url'], []).append((paper_id, figure))

    matched = []
    for url in sorted(observations):
        matches = supplies.get(url) or []
        need(len(matches) == 1, f'裁切原图 URL 在当日论文中不唯一或缺失: {url}')
        matched.append((url, matches[0][0], matches[0][1]))
    run_ids = {
        (by_id[paper_id].get('freshRewriteProvenance') or {}).get('runId')
        for _url, paper_id, _figure in matched
    }
    need(len(run_ids) == 1, '裁切目标的封存运行不唯一，无法绑定同一批来源')
    run_id = next(iter(run_ids))
    need(isinstance(run_id, str)
         and re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', run_id) is not None,
         '裁切目标的封存运行标识无效')

    targets = []
    for url, paper_id, figure in matched:
        paper = by_id[paper_id]
        need(figure.get('mediaType') in ACCEPTED_MEDIA_TYPES,
             f'{paper_id} 图 {figure.get("ordinal")} 的 MIME 不受支持')
        need(re.fullmatch(r'[a-f0-9]{64}', str(figure.get('assetSha256') or '')),
             f'{paper_id} 图 {figure.get("ordinal")} 缺少原 Reader 像素 SHA')
        stage = (paper.get('analysisManifest') or {}).get('stages', {}).get('apiReaderArticle') or {}
        directory = (root / 'data/runtime/daily-fresh-source-runs' / run_id / 'sources'
                     / paper_id / 'generation-000001')
        files = {}
        for name in SOURCE_FILES:
            raw = (directory / name).read_bytes()
            files[name] = sha(raw)
        runtime = json.loads((directory / 'source-runtime.json').read_text())
        originals = [item for item in runtime['structuredArtifacts']['figures']
                     if item.get('ordinal') == figure['ordinal']
                     and item.get('sourceDomSha256') == figure['sourceDomSha256']]
        need(len(originals) == 1, f'{paper_id} 图 {figure.get("ordinal")} 的封存来源不唯一')
        sealed_caption = re.sub(r'\s+', ' ', originals[0].get('caption') or '').strip()
        reader_caption = re.sub(r'\s+', ' ', figure.get('caption') or '').strip()
        need(bool(reader_caption) and (sealed_caption == reader_caption
                                       or sealed_caption.startswith(reader_caption)),
             f'{paper_id} 图 {figure.get("ordinal")} 的完整图注与封存来源不同')
        targets.append({
            'paperId': paper_id,
            'figureOrdinal': figure['ordinal'],
            'printedFigureNumber': figure_number(figure),
            'sourceUrl': url,
            'sourceDomSha256': figure['sourceDomSha256'],
            'mediaType': figure['mediaType'],
            'originalReaderPixelSha256': figure['assetSha256'],
            'readerArticleSha256': paper['apiReaderArticleSha256'],
            'readerPlanSha256': paper['apiReaderPlanSha256'],
            'readerFiguresSha256': stage.get('figuresSha256'),
            'caption': figure['caption'],
            'captionSha256': sha(figure['caption'].encode()),
            'sourceFiles': files,
            'cropObservation': observations[url],
        })
    targets.sort(key=lambda item: (item['paperId'], item['figureOrdinal']))
    return {
        'contract': CONTRACT,
        'runId': run_id,
        'batchDate': date,
        'authorization': '审查判定官方原图边缘裁切残缺，按显式清单派生同篇完整 PDF 原页。',
        'targets': targets,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description='生成裁切原图整页出版清单')
    parser.add_argument('date', help='YYYY-MM-DD')
    parser.add_argument('--output', help='写入绝对路径；省略时输出到标准输出')
    parser.add_argument('--root', default=str(REPO_ROOT), help=argparse.SUPPRESS)
    options = parser.parse_args(argv)
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', options.date):
        parser.error('日期必须是 YYYY-MM-DD')
    value = build(options.date, root=Path(options.root).resolve())
    text = json.dumps(value, ensure_ascii=False, indent=2) + '\n'
    if not options.output:
        sys.stdout.write(text)
        return 0
    output = Path(options.output)
    if not output.is_absolute() or output != output.parent.resolve() / output.name:
        parser.error('--output 必须是无符号链接父目录的绝对路径')
    output.write_text(text)
    output.chmod(0o600)
    print(f'已写入 {output}（{len(value["targets"])} 个目标）')
    return 0


if __name__ == '__main__':
    require_external_runtime('build-figure-page-view-manifest')
    raise SystemExit(main())
