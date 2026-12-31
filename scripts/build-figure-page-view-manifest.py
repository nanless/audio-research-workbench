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

import fitz

from runtime_guard import require_external_runtime
from reader_cropped_figure_page_asset import (
    EXPLICIT_PAGE_PAPERS,
    LAYOUT_REGION_TARGET_CONTRACT,
    _explicit_page_match,
    detect_figure_region,
)

REPO_ROOT = Path(__file__).resolve().parents[1]
CONTRACT = 'daily-publication-cropped-figure-page-view-v1'
ACCEPTED_MEDIA_TYPES = {'image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'}
SOURCE_FILES = ('source.txt', 'source.pdf', 'source-runtime.json', 'source-manifest.json')
FIGURE_ID = r'(?:[A-Za-z]\.?)?[1-9][0-9]*(?:\.[0-9]+)*'
CROP_ISSUES = ('裁切残缺', '裁切残留', '裁切残片', '拦腰切断', '拦腰截断', '拦腰裁切', '明显裁切', '边缘切断', '边缘残缺',
               '被裁切造成的图片残缺',
               # 模型仅在明确报告图像边缘切掉整块内容时触发；不把普通“裁切”词
               # 或图注缺失当作残图。以下保留观察原文的限定语，避免泛化。
               '顶部被裁切：', '顶部发生实质裁切：',
               '严重纵向裁切，实际只是一条页眉与子图标题的窄幅残片')
# 审查同时会明确写出“无裁切残缺/非边缘裁切”等否定观察；这些不是待替换的
# 裁切目标，不能因为同句出现关键词就把页面/论文误登记为整页替换。
NEGATED_CROP_PHRASES = ('无裁切残缺', '非边缘裁切', '不构成裁切残缺', '不判为裁切残缺',
                        '未见裁切残缺', '不视为裁切残缺', '裁切残缺不成立')
ISSUE_URL = re.compile(r'（(https://[^）\s]+)）')
PAGE_PAPER_ID = re.compile(r'(\d{4})[-.](\d{4,5})')
ISSUE_ASSET = re.compile(
    r'（/audio-research-portal/images/papers/(\d{4}\.\d{4,5})/figure-(\d+)-([0-9a-f]{16})\.png）')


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
    # 封存 PDF 图注允许开头图号后省略原冒号（如 ``Figure 1 Beginning ...``），
    # 只改变分隔符；图号、正文起点与 label 的同一图号仍须匹配。
    match = re.match(r'^(?:Figure|Fig\.?)\s+(' + FIGURE_ID + r')(?:\s*[:.]\s*|\s+)\S',
                     caption, re.I)
    label = re.fullmatch(r'(?:Figure|Fig\.?)\s+(' + FIGURE_ID + r')\s*[:.]?',
                         re.sub(r'\s+', ' ', str(figure.get('label') or '')).strip(), re.I)
    need(match is not None and label is not None and match.group(1).upper() == label.group(1).upper(),
         f"图 {figure.get('ordinal')} 缺少一致的印刷图号")
    head = re.match(r'^(?:[A-Za-z]\.?)?[1-9][0-9]*', match.group(1)).group(0)
    return int(head) if head.isdigit() else head.upper()


def caption_phrase_matches(description, figures):
    """Return figures uniquely named by a multi-word Latin phrase in the observation.

    Some multimodal reviews describe the defect only by visible figure text (e.g.
    ``Online Streaming``) without a ``图片 K`` or ``Figure N`` anchor. A lowercase
    phrase of at least two words and 8 characters that occurs in exactly one
    figure's caption/label binds that figure; if several figures match, every
    phrase's matches are unioned and ambiguity still fails closed.
    """
    phrases = re.findall(
        r'[A-Za-z][A-Za-z0-9/&.+\-]*(?:\s+[A-Za-z][A-Za-z0-9/&.+\-]*)+', description)
    matched = set()
    for phrase in phrases:
        token = phrase.strip()
        if len(token) < 8:
            continue
        for figure in figures:
            text = (str(figure.get('caption') or '') + ' ' + str(figure.get('label') or '')).lower()
            if token.lower() in text:
                matched.add(figure.get('ordinal'))
    return [figure for figure in figures if figure.get('ordinal') in matched]


EXPLICIT_SPEC_CONTRACT = 'daily-publication-explicit-figure-pages-v1'
POSITION_HINTS_CONTRACT = 'daily-publication-review-position-hints-v1'
FORCED_PAGE_EVIDENCE_CONTRACT = 'daily-publication-forced-crop-evidence-v1'


def load_forced_page_evidence(path):
    """Read audited pixel evidence for sparse edge ink missed by the全宽 threshold.

    Only entries whose exact paper/ordinal and review-description fragment match
    a live crop failure are used. Each adds the documented ``强制整页`` wording
    to cropObservation so the existing derivation records forcedSourcePageView;
    the complete page still goes through normal multimodal review.
    """
    if not path:
        return []
    value = json.loads(Path(path).read_text())
    need(isinstance(value, dict) and set(value) == {'contract', 'evidence'}
         and value.get('contract') == FORCED_PAGE_EVIDENCE_CONTRACT
         and isinstance(value.get('evidence'), list),
         '强制整页证据清单不是受控格式')
    result = []
    for entry in value['evidence']:
        need(isinstance(entry, dict), '强制整页证据必须是对象')
        paper_id = normalized_id(entry.get('paperId'))
        ordinal = entry.get('figureOrdinal')
        includes = entry.get('descriptionIncludes')
        supplement = entry.get('observationSupplement')
        reason = entry.get('reason')
        exclude = entry.get('excludeFromTargets') is True
        need(type(ordinal) is int and ordinal >= 1, f'{paper_id} 强制整页证据图号无效')
        need(isinstance(includes, str) and len(includes.strip()) >= 8,
             f'{paper_id} 强制整页证据缺少具体审查描述片段')
        if not exclude:
            need(isinstance(supplement, str) and 1 <= len(supplement.strip()) <= 3500
                 and '强制整页' in supplement and len(supplement.strip()) >= 16,
                 f'{paper_id} 强制整页证据缺少受控观察增补')
        need(isinstance(reason, str) and 0 < len(reason.strip()) <= 1200,
             f'{paper_id} 强制整页证据缺少核验理由')
        result.append({'paperId': paper_id, 'figureOrdinal': ordinal,
                       'descriptionIncludes': includes.strip(),
                       'observationSupplement': (supplement or '').strip(),
                       'reason': reason.strip(), 'excludeFromTargets': exclude,
                       'used': False})
    return result


def load_position_hints(path):
    """Read audited pagePosition hints for crop descriptions that name a panel
    but not an image ordinal. Each hint must name one paper and a unique
    substring of the review issue; positions refer to Reader image order."""
    if not path:
        return []
    value = json.loads(Path(path).read_text())
    need(isinstance(value, dict) and set(value) == {'contract', 'hints'}
         and value.get('contract') == POSITION_HINTS_CONTRACT
         and isinstance(value.get('hints'), list),
         '图位提示清单不是受控格式')
    result = []
    for hint in value['hints']:
        need(isinstance(hint, dict), '图位提示必须是对象')
        paper_id = normalized_id(hint.get('paperId'))
        includes = hint.get('descriptionIncludes')
        position = hint.get('pagePosition')
        reason = hint.get('reason')
        need(isinstance(includes, str) and len(includes.strip()) >= 8,
             f'{paper_id} 图位提示缺少足够具体的描述片段')
        need(type(position) is int and position >= 1, f'{paper_id} 图位提示位置无效')
        need(isinstance(reason, str) and 0 < len(reason) <= 500,
             f'{paper_id} 图位提示缺少理由')
        result.append({'paperId': paper_id, 'descriptionIncludes': includes,
                       'pagePosition': position, 'reason': reason})
    return result


def load_explicit_pages(path):
    """Read the explicit page/bbox/binding spec; every entry must be used."""
    if not path:
        return {}
    value = json.loads(Path(path).read_text())
    need(isinstance(value, dict) and set(value) == {'contract', 'targets'}
         and value.get('contract') == EXPLICIT_SPEC_CONTRACT
         and isinstance(value.get('targets'), list),
         '显式页清单不是受控的完整目标清单')
    result = {}
    for entry in value['targets']:
        need(isinstance(entry, dict), '显式页清单目标必须是对象')
        allowed = {'paperId', 'figureOrdinal', 'page', 'bbox', 'reason',
                   'assetBindingRewrite', 'pdfCropOverride'}
        need(set(entry) <= allowed, f'显式页清单目标含未知字段: {sorted(set(entry) - allowed)}')
        paper_id = normalized_id(entry.get('paperId'))
        ordinal = entry.get('figureOrdinal')
        need(type(ordinal) is int and ordinal >= 1, f'{paper_id} 显式页目标图号无效')
        key = (paper_id, ordinal)
        need(key not in result, f'{paper_id} 图 {ordinal} 显式页目标重复')
        page = entry.get('page')
        bbox = entry.get('bbox')
        binding = entry.get('assetBindingRewrite')
        need((page is not None) != (binding is not None),
             f'{paper_id} 图 {ordinal} 显式页与资产绑定只能二选一')
        if page is not None:
            need(paper_id in EXPLICIT_PAGE_PAPERS,
                 f'{paper_id} 不在允许显式页的论文清单内')
            need(type(page) is int and page >= 1, f'{paper_id} 图 {ordinal} 显式页号无效')
            need(isinstance(entry.get('reason'), str) and 0 < len(entry['reason']) <= 500,
                 f'{paper_id} 图 {ordinal} 显式页缺少原因')
            if bbox is not None:
                need(isinstance(bbox, list) and len(bbox) == 4
                     and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in bbox)
                     and 0 <= bbox[0] < bbox[2] and 0 <= bbox[1] < bbox[3],
                     f'{paper_id} 图 {ordinal} 图区 bbox 无效')
            if entry.get('pdfCropOverride'):
                need(((paper_id == '2612.03900' and ordinal == 13 and page == 14)
                      or (paper_id == '2612.05554' and ordinal == 3 and page == 5))
                     and bbox is not None,
                     'pdf_crop 显式页覆盖只允许受控论文带 bbox')
        else:
            need(binding == 'current-reader-asset-sha256'
                 and paper_id == '2612.02712' and ordinal == 4,
                 f'{paper_id} 图 {ordinal} 资产绑定范围不受控')
        result[key] = entry
    return result


def build(date, *, root=REPO_ROOT, previous=None, explicit_pages=None,
          position_hints=None, forced_page_evidence=None):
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
    # Publish-time image exclusions remove an exact Reader figure from the
    # public view. The page-view manifest must describe that same view and
    # never keep asking to render a source figure that is intentionally omitted.
    exclusions_path = root / 'config/publish-image-exclusions.json'
    excluded_urls = set()
    if exclusions_path.is_file():
        for entry in (json.loads(exclusions_path.read_text()).get('exclusions') or []):
            if isinstance(entry, dict) and isinstance(entry.get('url'), str):
                excluded_urls.add(entry['url'])
    if excluded_urls:
        by_id = {paper_id: {
            **paper,
            'apiReaderFigures': [figure for figure in (paper.get('apiReaderFigures') or [])
                                 if not (isinstance(figure, dict) and figure.get('url') in excluded_urls)]
        } for paper_id, paper in by_id.items()}

    observations = {}
    crop_assets = {}
    page_issues = []
    # 逐文件失败记录与审查预检的批次 issues 都携带裁切观察；预检在调用 LLM
    # 前阻断时只写顶层 issues（files[].issues 为空），不能因此漏掉整页回退目标。
    issue_entries = []
    for record in failures.get('files') or []:
        for issue in record.get('issues') or []:
            issue_entries.append((issue, record.get('path')))
    for issue in failures.get('issues') or []:
        issue_entries.append((issue, None))
    for issue, record_path in issue_entries:
        description = issue.get('description') if isinstance(issue, dict) else None
        if not isinstance(issue, dict) or issue.get('severity') != 'error' \
                or not isinstance(description, str) \
                or not any(marker in description for marker in CROP_ISSUES) \
                or any(phrase in description for phrase in NEGATED_CROP_PHRASES):
            continue
        match = ISSUE_URL.search(description)
        if match:
            observations.setdefault(match.group(1), description)
            continue
        asset = ISSUE_ASSET.search(description)
        if asset:
            crop_assets.setdefault(
                (asset.group(1), int(asset.group(2)), asset.group(3)), description)
            continue
        # 描述里没有 URL/资产路径时，只能按页面文件本身定位论文；图号从
        # “图片 K”“Figure N”里取，取不到且该页只有一张图时才接受，否则拒绝。
        page_match = PAGE_PAPER_ID.search(
            str(record_path or '') + ' ' + description)
        if page_match is None:
            # 资产记录本身没有论文编号时无法映射到 Reader 图，跳过；
            # 真正的页面级裁切会在 content/posts 记录上命中。
            continue
        page_issues.append((f'{page_match.group(1)}.{page_match.group(2)}', description, record_path))
    # 模型可能只描述「图片底部被裁切」而没有写图号或资产路径。同一轮审查
    # 检查点保存了每个失败图片在页面中的位置；当该页所有无图号的裁切描述
    # 与失败图片位置一一对应时，可按页面实际图片顺序定位目标。存在缺失、
    # 多余或歧义时不推断，继续走原有严格图号/唯一裁切图规则。
    unlabeled_by_paper = {}
    review_position_hints = {}
    # 明确登记、经审查像素位置与图注核实的描述可按 pagePosition 绑定到
    # 唯一 Reader 图；其余仍走原有严格推断，存在歧义即失败。
    for hint in position_hints or []:
        matched_hints = [(paper_id, description) for paper_id, description, _path in page_issues
                         if paper_id == hint['paperId'] and hint['descriptionIncludes'] in description]
        need(len(matched_hints) == 1,
             f"{hint['paperId']} 图位提示必须唯一匹配当前裁切失败：{hint['descriptionIncludes']}")
        review_position_hints[matched_hints[0]] = hint['pagePosition']

    for paper_id, description, record_path in page_issues:
        exclusions = [forced for forced in (forced_page_evidence or [])
                      if forced.get('excludeFromTargets') and not forced['used']
                      and forced['paperId'] == paper_id
                      and forced['descriptionIncludes'] in description]
        if exclusions:
            for forced in exclusions:
                forced['used'] = True
            continue
        # An explicit, audited review-position hint already binds this exact
        # observation. Never let the later checkpoint fallback re-map the
        # same text to another still-failing image on the page.
        if ((paper_id, description) not in review_position_hints
                and not re.search(r'(?:图片\s*\d+|Figure\s*\d+)', description)):
            unlabeled_by_paper.setdefault((paper_id, record_path), []).append(description)
    for (paper_id, record_path), descriptions in unlabeled_by_paper.items():
        failed_positions = []
        # 上一轮已整页派生的目标若本轮只剩非裁切复核项未过，不应再占
        # “无图号裁切描述↔失败图位”的一一对应名额；它由下方 previous
        # 分支按原图号保留，无需也不得重新猜图号。
        covered_ordinals = {
            item.get('figureOrdinal') for item in (previous or [])
            if normalized_id(item.get('paperId')) == paper_id
        }
        paper_figures = by_id.get(paper_id).get('apiReaderFigures') or []
        checkpoint_dir = root / f'data/current/blog-review-checkpoints/{date}'
        for checkpoint in sorted(checkpoint_dir.glob('*.json')):
            try:
                record = json.loads(checkpoint.read_text())
            except (OSError, ValueError):
                continue
            if record.get('path') != record_path:
                continue
            for unit in (record.get('result', {}).get('reviewEvidence') or {}).get('units', []):
                position = (unit.get('evidence') or {}).get('pagePosition')
                if unit.get('kind') == 'image' and unit.get('passed') is False and isinstance(position, int):
                    covered = (1 <= position <= len(paper_figures)
                               and paper_figures[position - 1].get('ordinal') in covered_ordinals)
                    if not covered:
                        failed_positions.append(position)
            break
        failed_positions = sorted(set(failed_positions))
        if len(descriptions) == len(failed_positions) and failed_positions:
            for description, position in zip(descriptions, failed_positions):
                review_position_hints[(paper_id, description)] = position

    for paper_id, description, record_path in page_issues:
        if any(forced.get('excludeFromTargets') and forced['paperId'] == paper_id
               and forced['descriptionIncludes'] in description
               for forced in (forced_page_evidence or [])):
            continue
        paper = by_id.get(paper_id)
        need(paper is not None, f'裁切失败页面不在当日论文中: {paper_id}')
        figures = [figure for figure in paper.get('apiReaderFigures') or []
                   if isinstance(figure, dict) and isinstance(figure.get('url'), str)]
        need(bool(figures), f'{paper_id} 没有可映射的 Reader 图')
        label_match = re.search(r'(?:图片\s*(\d+)|Figure\s*(\d+))', description)
        if label_match and label_match.group(1):
            index = int(label_match.group(1))
            need(1 <= index <= len(figures), f'{paper_id} 图片序号越界: {index}')
            target = figures[index - 1]
        elif label_match:
            number = int(label_match.group(2))
            matches = [figure for figure in figures
                       if str(figure.get('label') or '').strip().rstrip(':') == f'Figure {number}']
            need(len(matches) == 1,
                 f'{paper_id} Figure {number} 目标不唯一: {[figure.get("label") for figure in figures]}')
            target = matches[0]
        else:
            position_hint = review_position_hints.get((paper_id, description))
            if position_hint is not None and 1 <= position_hint <= len(figures):
                target = figures[position_hint - 1]
            elif len(figures) == 1:
                target = figures[0]
            else:
                explicit_matches = [
                    (key, entry) for key, entry in (explicit_pages or {}).items()
                    if key[0] == paper_id and entry.get('page') is not None
                ]
                if len(explicit_matches) == 1:
                    # 已受控登记的显式页目标可作为页面级无图号失败描述的唯一归属；
                    # 未登记或同一论文多条显式目标仍不得猜图号。
                    ordinal = explicit_matches[0][0][1]
                    target = next((figure for figure in figures
                                   if figure.get('ordinal') == ordinal), None)
                    need(target is not None,
                         f'{paper_id} 显式页图号不在失败候选: {ordinal}')
                else:
                    named = caption_phrase_matches(description, figures)
                    if len(named) == 1:
                        target = named[0]
                    else:
                        # 无图号/无独有题名时只接受“页面内唯一的印刷 PDF 裁切图”：
                        # 这类图片的像素里才带印刷图注（失败描述说的正是像素底部图注
                        # 被切断），其余候选（SVG/HTML 图）不含印刷图注，不猜。
                        crop_figures = [figure for figure in figures
                                        if figure.get('pdfCropContract')]
                        need(len(crop_figures) == 1,
                             f'{paper_id} 裁切失败缺少图号且候选不唯一: '
                             f'{[(figure.get("ordinal"), figure.get("label")) for figure in figures]}')
                        target = crop_figures[0]
        for forced in forced_page_evidence or []:
            if (not forced['used'] and forced['paperId'] == paper_id
                    and not forced.get('excludeFromTargets')
                    and forced['figureOrdinal'] == target['ordinal']
                    and forced['descriptionIncludes'] in description):
                if figure := target:
                    need(figure.get('pdfCropContract') == 'reader-pdf-figure-crop-v1',
                         f'{paper_id} 图 {target["ordinal"]} 强制整页仅支持已认证 PDF 裁切图')
                description = description.rstrip() + ' ' + forced['observationSupplement']
                forced['used'] = True
        observations.setdefault(target['url'], description)
    # 已发布的整页目标必须保留在清单里，否则重新生成会把它们退回裁切图。
    for item in previous or []:
        paper_id = normalized_id(item.get('paperId'))
        paper = by_id.get(paper_id)
        need(paper is not None, f'既有整页目标不在当日论文中: {paper_id}')
        if item.get('sourceUrl') in excluded_urls:
            continue  # 精确发布图片排除的旧整页目标随公开图一并移除。
        ordinal = item.get('figureOrdinal')
        figures = [figure for figure in paper.get('apiReaderFigures') or []
                   if isinstance(figure, dict) and figure.get('ordinal') == ordinal
                   and isinstance(figure.get('url'), str)]
        if not figures and item.get('readerArticleSha256') != paper.get('apiReaderArticleSha256'):
            continue  # 所属 Reader 身份已被替换且该图号不再存在，旧整页目标不移植到新 Reader。
        need(len(figures) == 1, f'{paper_id} 图 {ordinal} 的既有整页目标不唯一')
        description = item.get('cropObservation')
        need(isinstance(description, str) and description.strip(),
             f'{paper_id} 图 {ordinal} 的既有整页目标缺少裁切说明')
        if '强制整页' in description:
            need(figures[0].get('pdfCropContract') == 'reader-pdf-figure-crop-v1',
                 f'{paper_id} 图 {ordinal} 强制整页仅支持已认证 PDF 裁切图')
            observations[figures[0]['url']] = description
        else:
            observations.setdefault(figures[0]['url'], description)
    need(bool(observations) or bool(crop_assets) or bool(explicit_pages), '审查失败记录没有边缘裁切目标')
    need(all(item['used'] for item in (forced_page_evidence or [])),
         '强制整页证据未命中任何当前裁切失败页')

    supplies = {}
    for paper_id, paper in by_id.items():
        for figure in paper.get('apiReaderFigures') or []:
            if not isinstance(figure, dict) or not isinstance(figure.get('url'), str):
                continue
            supplies.setdefault(figure['url'], []).append((paper_id, figure))

    # 已认证 PDF 裁切图（pd-pdf-figure-*）的审查只给发布资产路径；按论文、图号
    # 与原裁切像素 SHA 反解唯一 Reader 图，不按文件名猜内容。
    for (paper_id, ordinal, pixel_prefix), description in sorted(crop_assets.items()):
        paper = by_id.get(paper_id)
        need(paper is not None, f'PDF 裁切图目标不在当日论文中: {paper_id}')
        figures = [figure for figure in paper.get('apiReaderFigures') or []
                   if isinstance(figure, dict) and figure.get('ordinal') == ordinal]
        need(len(figures) == 1, f'{paper_id} 图 {ordinal} 的 PDF 裁切目标不唯一')
        figure = figures[0]
        need(figure.get('pdfCropContract') == 'reader-pdf-figure-crop-v1'
             and isinstance(figure.get('pdfCropSourceSha256'), str)
             and re.fullmatch(r'[a-f0-9]{64}', figure['pdfCropSourceSha256'])
             and str(figure.get('assetSha256') or '').startswith(pixel_prefix),
             f'{paper_id} 图 {ordinal} 的 PDF 裁切身份与审查资产不符')
        if '强制整页' not in observations.get(figure['url'], ''):
            observations[figure['url']] = description
    matched = []
    for url in sorted(observations):
        matches = supplies.get(url) or []
        need(len(matches) == 1, f'裁切原图 URL 在当日论文中不唯一或缺失: {url}')
        matched.append((url, matches[0][0], matches[0][1], observations[url]))
    matched_keys = {(paper_id, figure['ordinal'])
                    for _url, paper_id, figure, _description in matched}
    for (paper_id, ordinal), entry in (explicit_pages or {}).items():
        if (paper_id, ordinal) in matched_keys:
            continue
        need(entry.get('pdfCropOverride') is True
             or (entry.get('page') is not None and paper_id in EXPLICIT_PAGE_PAPERS),
             f'{paper_id} 图 {ordinal} 的显式页目标不在审查失败集中且不是受控源页覆盖')
        paper = by_id.get(paper_id)
        need(paper is not None, f'显式页目标论文不在当日生成清单: {paper_id}')
        figures = [figure for figure in paper.get('apiReaderFigures') or []
                   if isinstance(figure, dict) and figure.get('ordinal') == ordinal
                   and isinstance(figure.get('url'), str)]
        need(len(figures) == 1, f'{paper_id} 图 {ordinal} 的受控源页覆盖目标不唯一')
        matched.append((figures[0]['url'], paper_id, figures[0],
                        entry.get('reason') or '受控源页覆盖'))
    run_ids = {
        (by_id[paper_id].get('freshRewriteProvenance') or {}).get('runId')
        for _url, paper_id, _figure, _description in matched
    }
    need(len(run_ids) == 1, '裁切目标的封存运行不唯一，无法绑定同一批来源')
    run_id = next(iter(run_ids))
    need(isinstance(run_id, str)
         and re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', run_id) is not None,
         '裁切目标的封存运行标识无效')

    targets = []
    used_explicit = set()
    for url, paper_id, figure, description in matched:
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
        target_media = figure['mediaType']
        sealed_images = originals[0].get('images') if isinstance(originals[0], dict) else None
        if (isinstance(sealed_images, list) and len(sealed_images) == 1
                and isinstance(sealed_images[0], dict)
                and sealed_images[0].get('kind') == 'inline_svg'):
            target_media = 'image/svg+xml'
        target = {
            'paperId': paper_id,
            'figureOrdinal': figure['ordinal'],
            'printedFigureNumber': figure_number(figure),
            'sourceUrl': url,
            'sourceDomSha256': figure['sourceDomSha256'],
            'mediaType': target_media,
            'originalReaderPixelSha256': figure['assetSha256'],
            'readerArticleSha256': paper['apiReaderArticleSha256'],
            'readerPlanSha256': paper['apiReaderPlanSha256'],
            'readerFiguresSha256': stage.get('figuresSha256'),
            'caption': figure['caption'],
            'captionSha256': sha(figure['caption'].encode()),
            'sourceFiles': files,
            'cropObservation': description,
        }
        spec = (explicit_pages or {}).get((paper_id, figure['ordinal']))
        if spec is not None:
            used_explicit.add((paper_id, figure['ordinal']))
            if spec.get('page') is not None:
                page_number = spec['page']
                target['explicitPdfPage'] = page_number
                target['explicitPdfPageReason'] = spec['reason']
                pdf_bytes = (directory / 'source.pdf').read_bytes()
                need(sha(pdf_bytes) == files['source.pdf'], '显式页 PDF 字节在读取后变化')
                with fitz.open(stream=pdf_bytes, filetype='pdf') as document:
                    match = _explicit_page_match(document, figure['caption'], page_number,
                                                 figure.get('label') or '', target=target)
                    if spec.get('bbox') is not None:
                        if paper_id in {'2612.05429', '2612.05554'}:
                            region = {'bbox': [float(value) for value in spec['bbox']]}
                        else:
                            region = detect_figure_region(document, page_number,
                                                          figure['caption'], match=match)
                            need(region['bbox'] == [float(value) for value in spec['bbox']],
                                 f'{paper_id} 图 {figure["ordinal"]} 的版面图区 bbox 与当前 PDF 不符')
                        target['figureRegionContract'] = LAYOUT_REGION_TARGET_CONTRACT
                        target['figureRegionBBox'] = list(spec['bbox'])
            if spec.get('assetBindingRewrite') is not None:
                target['assetBindingRewrite'] = spec['assetBindingRewrite']
            if spec.get('pdfCropOverride'):
                target['pdfCropOverride'] = True
                target['cropObservation'] = spec['reason']
        if figure.get('pdfCropContract') and not (
                spec is not None and (spec.get('pdfCropOverride') or spec.get('page') is not None)):
            images = originals[0].get('images')
            need(isinstance(images, list) and len(images) == 1
                 and isinstance(images[0], dict)
                 and images[0].get('kind') == 'pdf_crop'
                 and images[0].get('cropContract') == 'reader-pdf-figure-crop-v1'
                 and images[0].get('cropSha256') == figure['pdfCropSourceSha256']
                 and images[0].get('pdfSha256') == files['source.pdf']
                 and type(images[0].get('page')) is int,
                 f'{paper_id} 图 {figure["ordinal"]} 的 PDF 裁切来源与封存记录不一致')
            target['pdfCropContract'] = figure['pdfCropContract']
            target['pdfCropSourceSha256'] = figure['pdfCropSourceSha256']
        targets.append(target)
    # 逐目标先自查身份字段，缺项时报出具体论文/图号，不把问题留到生成阶段。
    need(used_explicit == set(explicit_pages or {}),
         '显式页清单存在未匹配到当日目标的条目')
    base_keys = {'paperId', 'figureOrdinal', 'printedFigureNumber', 'sourceUrl',
                 'sourceDomSha256', 'mediaType', 'originalReaderPixelSha256',
                 'readerArticleSha256', 'readerPlanSha256', 'readerFiguresSha256',
                 'caption', 'captionSha256', 'sourceFiles', 'cropObservation'}
    pdf_keys = base_keys | {'pdfCropContract', 'pdfCropSourceSha256'}
    explicit_keys = base_keys | {'explicitPdfPage', 'explicitPdfPageReason'}
    region_keys = explicit_keys | {'figureRegionContract', 'figureRegionBBox'}
    for target in targets:
        label = f"{target.get('paperId')} 图 {target.get('figureOrdinal')}"
        expected = set(base_keys)
        if target.get('pdfCropContract'):
            expected |= {'pdfCropContract', 'pdfCropSourceSha256'}
        if target.get('explicitPdfPage'):
            expected |= {'explicitPdfPage', 'explicitPdfPageReason'}
        if target.get('figureRegionContract'):
            expected |= {'figureRegionContract', 'figureRegionBBox'}
        if target.get('assetBindingRewrite') is not None:
            expected = expected | {'assetBindingRewrite'}
        if target.get('pdfCropOverride') is not None:
            expected = expected | {'pdfCropOverride'}
        need(set(target) == expected,
             f'{label} 身份字段集合不完整或多余: 缺 {sorted(expected - set(target))} 多 {sorted(set(target) - expected)}')
        for key in ('sourceDomSha256', 'originalReaderPixelSha256', 'readerArticleSha256',
                    'readerPlanSha256', 'readerFiguresSha256', 'captionSha256'):
            need(re.fullmatch(r'[a-f0-9]{64}', str(target[key] or '')), f'{label} 的 {key} 不是 SHA256')
        need(isinstance(target['caption'], str) and re.search(r'(?:Figure|Fig\.?)\s+' + FIGURE_ID, target['caption'], re.I),
             f'{label} 的 caption 缺少可定位的印刷图号')
        need(isinstance(target['cropObservation'], str) and 0 < len(target['cropObservation']) <= 4000,
             f'{label} 的 cropObservation 为空或过长')
        need(set(target['sourceFiles']) == set(SOURCE_FILES), f'{label} 的 sourceFiles 不完整')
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
    parser.add_argument('--include-previous', help='沿用既有整页目标的 JSON（按论文+图号重新绑定当前身份）')
    parser.add_argument('--explicit-pages', help='显式页/图区/资产绑定清单 JSON')
    parser.add_argument('--position-hints', help='经核实的无图号裁切描述→页面图片位置 JSON')
    parser.add_argument('--forced-page-evidence', help='经核验的稀疏边缘裁切证据→受控强制整页 JSON')
    options = parser.parse_args(argv)
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', options.date):
        parser.error('日期必须是 YYYY-MM-DD')
    previous = None
    if options.include_previous:
        previous_path = Path(options.include_previous)
        need(previous_path.is_file(), '沿用清单不存在')
        previous_value = json.loads(previous_path.read_text())
        previous = previous_value.get('targets') if isinstance(previous_value, dict) else None
        need(isinstance(previous, list), '沿用清单缺少 targets')
    explicit_pages = load_explicit_pages(options.explicit_pages)
    position_hints = load_position_hints(options.position_hints)
    forced_page_evidence = load_forced_page_evidence(options.forced_page_evidence)
    value = build(options.date, root=Path(options.root).resolve(), previous=previous,
                  explicit_pages=explicit_pages, position_hints=position_hints,
                  forced_page_evidence=forced_page_evidence)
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
