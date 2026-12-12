#!/usr/bin/env python3
"""会议独立 PDF 来源审查（Declarative & Registered Source-Audit Verifier）。

本模块从 scripts/publish-conference.py 解耦抽出，负责校验会议发布 review 阶段的
独立来源审查清单（`--source-audit-manifest`）与已保存的来源审查拒稿凭证：

1. 历史已登记规则（`conference-source-audit-v1` 与 `conference-source-audit-batch-v1`）：
   保持与原有 ECCV-2026 / EMNLP-2026 规则、字节范围、PDF 坐标与图裁切检查完全逐项等价，
   确保历史冷重放与既有回归测试零漂移。
2. 声明式来源审查清单（`conference-source-audit-declarative-v1`）：
   支持按单篇 JSON 声明待核正文/表格可见引文、封存原文证据、审查阶段（`text`/`image`）、
   拒稿意见与 PyMuPDF 核验规则（`quotes` / `tables`），无需修改 `publish-conference.py`
   即可对任意新会议执行来源绑定拒稿，且不扰动 `content_review_protocol()` 哈希。

模块本身只读核验、无导入期副作用，可通过 `SourceAuditContext` 注入运行时目录与异常类。
"""

from __future__ import annotations

if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('conference_source_audit.py')
    raise SystemExit('此模块只供会议发布与来源审查脚本导入。')

from dataclasses import dataclass
import hashlib
from itertools import groupby
import json
import math
from pathlib import Path
import re
import stat
from typing import Any, Callable


class SourceAuditError(RuntimeError):
    """独立来源审查校验失败（可由调用方通过 error_cls 覆盖为 ConferencePublicationError）。"""


LEGACY_SINGLE_AUDIT_CONTRACT = 'conference-source-audit-v1'
_AUDIT_BATCH_CONTRACT = 'conference-source-audit-batch-v1'
DECLARATIVE_AUDIT_CONTRACT = 'conference-source-audit-declarative-v1'

_AUDIT_RULE = 'eccv2026-4648-table5-evaluation-domain'
_AUDIT_PAPER = 'conference:eccv:2026:conference-paper-id:eccv2026-4648'
_AUDIT_SENTENCE = '论文在掩膜评测下用同一指标比较两者，原文已给出联合训练偏低而渐进训练更高的成组写法。'
_AUDIT_TABLE = '\n\n| Setting # | CIoU@0.3 |\n| --- | --- |\n| (c) | 41.84% |\n| Ours | 53.27% |'
_AUDIT_CAPTION = 'Table 5: Ablation study on VGGSound-Duet.'
_SOURCE_AUDIT_AUTHORITY = object()
_AUDIT_PDF_MAX_BYTES = 64 * 1024 * 1024
_AUDIT_RULE_4833 = 'eccv2026-4833-table2-split-model-row'
_AUDIT_RULE_4882 = 'eccv2026-4882-tables4-and6-merged-cells'
_AUDIT_RULE_2618 = 'emnlp2026-main2618-table8-misaligned-columns'
_AUDIT_RULE_1272 = 'emnlp2026-findings1272-density-count-unit'
_AUDIT_RULE_91 = 'emnlp2026-findings91-table2-evidence-conditions'
_AUDIT_RULE_3374_IMAGE = 'eccv2026-3374-figure3-truncated-table-overlap'
_AUDIT_RULE_2199_IMAGE = 'emnlp2026-findings2199-figure4-truncated-column-headings'

_CONFERENCE_ID_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,80}$')
_DECLARATIVE_RULE_RE = re.compile(r'^[a-z0-9][a-z0-9._-]{2,120}$')
_DECLARATIVE_MAX_ASSERTIONS = 32
_DECLARATIVE_MAX_SPANS = 8
_DECLARATIVE_MAX_TARGETS = 16
_DECLARATIVE_MAX_FINDINGS = 8
_DECLARATIVE_MAX_FINDING_CHARS = 1000

_AUDIT_IMAGE_CROPS = {
    _AUDIT_RULE_3374_IMAGE: {
        'ordinal': 2, 'printed': 3, 'pdfPage': 13,
        'sha256': 'f03c0e36805ccafaa7a973a641ba7217aa096d7e3cdccb05f70094dae11c3853',
        'caption': 'Fig. 3: Qualitative comparison on single-person text-to-motion',
    },
    _AUDIT_RULE_2199_IMAGE: {
        'ordinal': 3, 'printed': 4, 'pdfPage': 9,
        'sha256': 'fafeed2aeb395577bbea972736dd980274af422786109b57c6f75b7297c57044',
        'caption': 'Figure 4: Representative qualitative comparisons',
    },
}
_AUDIT_PAPERS_BY_RULE = {
    _AUDIT_RULE_3374_IMAGE: 'conference:eccv:2026:conference-paper-id:eccv2026-3374',
    _AUDIT_RULE_2199_IMAGE: 'conference:emnlp:2026:conference-paper-id:2026.findings-emnlp.2199',
    _AUDIT_RULE: _AUDIT_PAPER,
    _AUDIT_RULE_4833: 'conference:eccv:2026:conference-paper-id:eccv2026-4833',
    _AUDIT_RULE_4882: 'conference:eccv:2026:conference-paper-id:eccv2026-4882',
    _AUDIT_RULE_2618: 'conference:emnlp:2026:conference-paper-id:2026.emnlp-main.2618',
    _AUDIT_RULE_1272: 'conference:emnlp:2026:conference-paper-id:2026.findings-emnlp.1272',
    _AUDIT_RULE_91: 'conference:emnlp:2026:conference-paper-id:2026.findings-emnlp.91',
}
_AUDIT_PROSE_ANCHORS = {
    _AUDIT_RULE_3374_IMAGE: ('原论文 Figure 3：Qualitative comparison on single-person text-to-motion.',),
    _AUDIT_RULE_2199_IMAGE: ('原论文 Figure 4：Representative qualitative comparisons with compact, truncated model-generated scene descriptions…',),
    _AUDIT_RULE_1272: ('统计感知单元字符在整体中的占比',),
}
_AUDIT_MARKDOWN_ANCHORS = {
    _AUDIT_RULE_91: (
        '| Bias Type | PercI- PercA | PercI- PropA | PercA | PropI- PropI- PropA |\n'
        '| --- | --- | --- | --- | --- |\n'
        '| BIAS_IMAGE | 56.2 | 50.0 | 33.0 | 24.0 |',
    ),
    _AUDIT_RULE_2618: (
        '|  | Instruction Following Moshi | Instruction Following PP | Turn-Taking Naturalness PP-DG Moshi |'
        '  | Turn-Taking Naturalness PP | Turn-Taking Naturalness PP-DG |\n'
        '| --- | --- | --- | --- | --- | --- | --- |\n'
        '|  | 1.44 | 2.96 | 3.40 | 3.09 | 3.37 | 3.75 |',
    ),
    _AUDIT_RULE_4833: (
        '|  | 67.1 | 72.9 | 80.2 | 66.8 65.0 70.4 |\n| Omni-RRM-7B (sft+rl) |  |  |  |  |',
    ),
    _AUDIT_RULE_4882: (
        '| mapping contextual Score-Representation NDCG | Kendall | Pair-ACC | Top-1 ACC |\n'
        '| --- | --- | --- | --- |\n'
        '| Scalar Regression 0.8843 judgments into rigid | 0.1628 | 58.84 | 19.41 |\n'
        '| Score as Text-CE 0.8817 bounds or discrete tokens | 0.1141 | 56.19 | 27.03 |\n'
        '| Score as Text-KL 0.8787 induces severe drop. | 0.1324 | 56.94 | 22.44 |\n'
        '| Scalar Ranking 0.9353 | 0.4515 | 71.07 | 55.80 |',
        '| Reward NDCG | MRR | Kendall | Pair ACC (%) |\n'
        '| --- | --- | --- | --- |\n'
        '| PFT-baseline 0.9353 | 0.7316 | 0.4515 | 71.16 |\n'
        '| Pair Reward 0.9396 (+0.5%) | 0.7584 (+3.7%) | 0.4700 (+4.1%) | 71.70 (+0.8%) |\n'
        '| List Reward 0.9339 (-0.2%) | 0.7371 (+0.8%) | 0.4267 (-5.5%) | 70.34 (-1.2%) |\n'
        '| Dual Rewards 0.9435 (+0.9%) 0.7674 (+4.9%) 0.4899 (+8.5%) 72.38 (+1.7%) |  |  |  |',
    ),
}
_AUDIT_FINDINGS = {
    _AUDIT_RULE_2199_IMAGE: (
        '独立封存 PDF 来源审查：当前 Figure 4 的裁切顶部切穿五个横向列名，从 Uni-MoE-2.0 到 Ground Truth。'
        '封存 PDF 第 9 页上这些标签标明各列所用模型与最右真值列，属于该图的比较依据。须以完整原页显示，'
        '或保留原图的全部列名和原图注。',),
    _AUDIT_RULE_3374_IMAGE: (
        '独立封存 PDF 来源审查：当前出版裁切的图像顶部包含上方表格被截断的残留，'
        '可以读到 Pred、Btw 和 0.423 等表格项。它们位于封存 PDF 第 13 页 Figure 3 上方，'
        '不属于动作序列与原图图注。须以完整原页显示，或确保裁切不再带入截断表格。',),
    _AUDIT_RULE_91: (
        '独立封存 PDF 来源审查：PDF 第 7 页 Table 2 的四列依次为 PercI-PercA、PercI-PropA、'
        'PropI-PercA 和 PropI-PropA。解读表把第三列开头移入第四列，造成条件错配。'
        'Qwen2.5 的 BIAS_IMAGE 四列为 56.2、50.0、33.0、24.0，'
        'Gemma4 为 63.1、57.3、53.4、46.5，须保持各数值与原条件的对应。',),
    _AUDIT_RULE_2618: (
        '独立封存 PDF 来源审查：PDF 第 9 页 Table 8 依次列出 Instruction Following 与 '
        'Turn-Taking Naturalness，各组内均为 Moshi、PP、PP-DG。新稿第 4、5 格错合表头，'
        '还将 TEA 名称与其 1.44、2.96、3.40、3.09、3.37、3.75 六项均值拆行。须逐项恢复原表归属。',),
    _AUDIT_RULE_1272: (
        '独立封存 PDF 来源审查：PDF 第 2 页及第 5 页公式 (5) 均以词元为单位计算感知密度。'
        '分子是感知词元数，分母是完整推理链词元数。新稿“统计感知单元字符在整体中的占比”'
        '将词元改成了字符，须按原定义修正。',),
    _AUDIT_RULE: ('独立封存 PDF 来源审查：Table 5 中设置 (c) 与 Ours 的 41.84% 和 53.27% '
                  '属于 VGGSound-Duet 边界框组的 CIoU@0.3。掩膜组对应 25.62 和 33.59，原正文混用了评测分组。',),
    _AUDIT_RULE_4833: (
        '独立封存 PDF 来源审查：PDF 第 10 页 Table 2 中，Omni-RRM-7B (sft+rl) 同一行的 '
        'VL-Reward、MM-RewardBench、ShareGPT-Video、Audio-HH、TA2T、Overall 依次是 '
        '67.1%、72.9%、80.2%、66.8%、65.0%、70.4%。解读表把模型名与数值拆成两行，'
        '并把最后三列合进同一单元格。须按原列恢复模型与六项数值的对应。',),
    _AUDIT_RULE_4882: (
        '独立封存 PDF 来源审查：PDF 第 13 页 Table 4 的列为 Score-Representation、NDCG、'
        'Kendall、Pair-ACC 和 Top-1 ACC。解读表把方法与 NDCG 值并入首格，还误收了邻近正文。'
        '原表的 Scalar Regression、Score as Text-CE、Score as Text-KL、Scalar Ranking 的 NDCG '
        '依次为 0.8843、0.8817、0.8787、0.9353，须恢复各行列归属。',
        '独立封存 PDF 来源审查：PDF 第 13 页 Table 6 的 Dual Rewards 在 NDCG、MRR、Kendall、'
        'Pair ACC (%) 四列依次为 0.9435 (+0.9%)、0.7674 (+4.9%)、0.4899 (+8.5%)、72.38 (+1.7%)。'
        '解读表把方法和这四项放入首格，须按原表逐列恢复。',
    ),
}

# Each rule names the physical page, printed caption, and the source regions
# containing the header and relevant rows. A row can span two print baselines.
_AUDIT_PDF_TABLES = {
    _AUDIT_RULE_91: (
        (7, 2, 'Table 2: Modality bias distribution averaged over all',
         (98, 145, 176, 205, 235, 276),
         ((71, 85, ('Bias Type', 'PercI- PercA', 'PercI- PropA', 'PropI- PercA', 'PropI- PropA')),
          (97, 101, ('BIAS_IMAGE', '56.2', '50.0', '33.0', '24.0')),
          (142, 146.5, ('BIAS_IMAGE', '63.1', '57.3', '53.4', '46.5'))),
         ('PercI-', 'PropI-', 'PercA', 'PropA', 'Qwen2.5', 'Gemma4', '56.2', '50.0', '33.0', '24.0',
          '63.1', '57.3', '53.4', '46.5')),
    ),
    _AUDIT_RULE_2618: (
        (9, 8, 'Table 8: Multi-turn dialogue evaluation on a 5-point Likert',
         # Use a separate grouped-header check below. The six sublabels and
         # TEA means each have an unambiguous left-to-right physical position.
         (70, 95, 125, 150, 185, 215, 245, 276),
         ((149, 153, ('', 'Moshi', 'PP', 'PP-DG', 'Moshi', 'PP', 'PP-DG')),
          (165, 172, ('TEA', '1.44', '2.96', '3.40', '3.09', '3.37', '3.75'))),
         ('Instruction Following', 'Turn-Taking Naturalness', 'Moshi', 'PP-DG',
          'TEA', '1.44', '2.96', '3.40', '3.09', '3.37', '3.75')),
    ),
    _AUDIT_RULE_4833: (
        (10, 2, 'Table 2: Main results on multi-modal preference benchmarks.',
         (130, 226, 264, 327, 379, 415, 447, 484),
         ((205, 220, ('Model', 'VL- Reward', 'MM- RewardBench', 'ShareGPT- Video', 'Audio- HH', 'TA2T', 'Overall')),
          (506, 514, ('Omni-RRM-7B (sft+rl)', '67.1', '72.9', '80.2', '66.8', '65.0', '70.4'))),
         ('Omni-RRM-7B (sft+rl)', '67.1', '72.9', '80.2', '66.8', '65.0', '70.4')),
    ),
    _AUDIT_RULE_4882: (
        (13, 4, 'Table 4: Ablation on score representation strategies.',
         (257, 342, 369, 398, 436, 478),
         ((261, 264, ('Score-Representation', 'NDCG', 'Kendall', 'Pair-ACC', 'Top-1 ACC')),
          (273, 275, ('Scalar Regression', '0.8843', '0.1628', '58.84', '19.41')),
          (283, 286, ('Score as Text-CE', '0.8817', '0.1141', '56.19', '27.03')),
          (294, 296, ('Score as Text-KL', '0.8787', '0.1324', '56.94', '22.44')),
          (304, 307, ('Scalar Ranking', '0.9353', '0.4515', '71.07', '55.80'))), ()),
        (13, 6, 'Table 6: Ablation study of different reward functions',
         (257, 302, 345, 388, 431, 479),
         ((511, 514, ('Reward', 'NDCG', 'MRR', 'Kendall', 'Pair ACC (%)')),
          (555, 560, ('Dual Rewards', '0.9435 (+0.9%)', '0.7674 (+4.9%)', '0.4899 (+8.5%)', '72.38 (+1.7%)'))),
         ('Dual Rewards', '0.9435', '(+0.9%)', '0.7674', '(+4.9%)', '0.4899', '(+8.5%)', '72.38', '(+1.7%)')),
    ),
}


def _default_sha_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _default_stable(value: Any) -> str:
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return hashlib.sha256(encoded).hexdigest()


def _default_json_bytes(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


@dataclass(frozen=True)
class SourceAuditContext:
    """运行期路径与校验辅助依赖，允许调用方注入隔离目录与业务异常类。"""

    publication_dir: Callable[[str, str], Path]
    process_root: Path
    runtime_root: Path
    under: Callable[[Path, str, str], Path]
    resolve_runtime_source_path: Callable[[str], Path]
    parse_json_bytes: Callable[[bytes, Any], Any]
    check_self_hash: Callable[[dict[str, Any], str], Any]
    safe_uuid: Callable[[str, str], str]
    sha_bytes: Callable[[bytes], str] = _default_sha_bytes
    stable: Callable[[Any], str] = _default_stable
    json_bytes: Callable[[Any], bytes] = _default_json_bytes
    error_cls: type[Exception] = SourceAuditError
    audit_cls: type['VerifiedSourceAudit'] | None = None


class VerifiedSourceAudit:
    """封装通过完整来源核验的审查证明及输入文件不可变 SHA 钉扎。"""

    ERROR_CLS: type[Exception] = SourceAuditError

    def __init__(self, proof, authority, pins=(), *, error_cls=None, json_bytes=_default_json_bytes):
        err = error_cls or self.ERROR_CLS
        if authority is not _SOURCE_AUDIT_AUTHORITY:
            raise err('独立来源审查必须经过真实封存来源核验')
        self.error_cls = err
        self.proof_bytes = json_bytes(proof)
        self.pins = tuple(pins)

    def assert_unchanged(self):
        from git_file_bytes import read_regular_bytes
        try:
            if any(_default_sha_bytes(read_regular_bytes(filename, **limits)) != pinned
                   for filename, pinned, limits in self.pins):
                raise ValueError('已核验字节改变')
        except (ValueError, OSError) as error:
            raise self.error_cls('独立来源审查原证据在落盘前发生变化') from error


def _audit_excerpt(raw, span, label, *, error_cls=SourceAuditError, sha_bytes=_default_sha_bytes):
    if not isinstance(span, dict) or set(span) != {'start', 'end', 'sha256'}:
        raise error_cls(f'{label}字节范围不正确')
    start, end = span['start'], span['end']
    if type(start) is not int or type(end) is not int or not 0 <= start < end <= len(raw) or end - start > 4096:
        raise error_cls(f'{label}字节范围不正确')
    excerpt = raw[start:end]
    if sha_bytes(excerpt) != span['sha256']:
        raise error_cls(f'{label}原字节 SHA 不符')
    try:
        return excerpt.decode('utf-8')
    except UnicodeError as error:
        raise error_cls(f'{label}不是完整 UTF-8 字节') from error


def _audit_pdf_table5(pdf, *, error_cls=SourceAuditError):
    import fitz
    with fitz.open(stream=pdf, filetype='pdf') as document:
        captions = [(page.number, rect) for page in document for rect in page.search_for(_AUDIT_CAPTION)]
        if len(captions) != 1:
            raise error_cls('认证 PDF 缺少唯一 Table 5 标题')
        index, caption = captions[0]
        page = document[index]
        words = [word for word in page.get_text('words') if caption.y1 < word[1] < caption.y1 + 85]

        def only(matches):
            if len(matches) != 1:
                raise error_cls('认证 PDF 的 Table 5 行列未能唯一对应')
            return matches[0]

        mask = only([word for word in words if word[4] == 'VGGSound-DuetMask'])
        bbox = only([word for word in words if word[4] == '(BBox-based)'])
        metrics = [only([word for word in words if word[4] == label])
                   for label in ('CIoU@0.3(%)', 'CIoU@0.3')]
        if not bbox[0] < metrics[0][2] < mask[0] < metrics[1][2] or any(
                not bbox[1] < metric[1] < bbox[1] + 18 for metric in metrics):
            raise error_cls('认证 PDF 的 Table 5 指标与分组未对应')
        rows = {}
        for label in ('(c)', 'Ours'):
            row = only([word for word in words if word[4] == label and word[2] < bbox[0]])
            cells = [only([word for word in words if abs(word[1] - row[1]) < 1
                           and metric[0] <= (word[0] + word[2]) / 2 <= metric[2]
                           and re.fullmatch(r'\d+\.\d+', word[4])])[4] for metric in metrics]
            rows[label] = {'bbox': cells[0], 'mask': cells[1]}
        if rows != {'(c)': {'bbox': '41.84', 'mask': '25.62'}, 'Ours': {'bbox': '53.27', 'mask': '33.59'}}:
            raise error_cls('认证 PDF 的 Table 5 已核数值与事实审查不一致')
        return {'pdfPage': index + 1, 'table': 5, 'metric': 'CIoU@0.3', 'rows': rows}


def _verify_pdf_table_specs(pdf, table_specs, excerpts, *, rule=None, error_cls=SourceAuditError):
    import fitz
    proofs = []
    if len(excerpts) != len(table_specs):
        raise error_cls('来源审查须绑定每张原表的独立逐字引文')
    with fitz.open(stream=pdf, filetype='pdf') as document:
        for spec, excerpt in zip(table_specs, excerpts):
            number = spec['pdfPage']
            table = spec['table']
            caption = spec['caption']
            bounds = spec['bounds']
            expected_rows = spec['rows']
            tokens = spec['tokens']
            caption_below = bool(spec.get('captionBelow', False))
            label = f'PDF 第 {number} 页 Table {table}'
            has_caption = caption in excerpt if caption_below else excerpt.startswith(caption)
            if not has_caption or not all(token in excerpt for token in tokens):
                raise error_cls(f'{label} 封存逐字引文缺少原表标题或数据')
            if not tokens and any(' '.join(cells) not in ' '.join(excerpt.split()) for _, _, cells in expected_rows):
                raise error_cls(f'{label} 封存逐字引文缺少完整原表行')
            captions = [(page.number, rect) for page in document for rect in page.search_for(caption)]
            if len(captions) != 1 or captions[0][0] != number - 1:
                raise error_cls(f'{label} 的印刷表标题未能唯一定位')
            caption_rect = captions[0][1]
            if (caption_below and caption_rect.y0 <= expected_rows[-1][1]) or (
                    not caption_below and caption_rect.y1 >= expected_rows[0][0]):
                raise error_cls(f'{label} 的印刷表标题未能唯一定位')
            words = document[number - 1].get_text('words')
            grouped_header = None
            if rule == _AUDIT_RULE_2618:
                headers = []
                for left, right, expected in (
                        (96, 185, 'Instruction Following'), (185, 276, 'Turn-Taking Naturalness')):
                    cells = sorted((word for word in words
                                    if left <= word[0] < right and 135 <= word[1] <= 140),
                                   key=lambda word: word[0])
                    if ' '.join(word[4] for word in cells) != expected:
                        raise error_cls(f'{label} 的两组指标表头未通过核对')
                    headers.append({'text': expected, 'wordBboxes': [
                        [round(coord, 3) for coord in word[:4]] for word in cells]})
                grouped_header = headers
            rows = []
            for top, bottom, expectations in expected_rows:
                row = []
                for left, right, expected in zip(bounds, bounds[1:], expectations):
                    matched = [word for word in words if left <= word[0] < right and top <= word[1] <= bottom]
                    matched.sort(key=lambda word: word[0] if table == 6 else (round(word[1]), word[0]))
                    seen = ' '.join(word[4] for word in matched)
                    if seen != expected:
                        raise error_cls(f'{label} 的行列坐标或原值未通过核对：{expected}')
                    row.append({'text': seen, 'wordBboxes': [[round(coord, 3) for coord in word[:4]] for word in matched]})
                rows.append(row)
            proof = {'pdfPage': number, 'table': table, 'caption': caption,
                     'captionBbox': [round(coord, 3) for coord in captions[0][1]], 'rows': rows}
            if grouped_header is not None:
                proof['groupedHeader'] = grouped_header
            proofs.append(proof)
    return proofs


def _audit_pdf_tables(pdf, rule, excerpts, *, error_cls=SourceAuditError):
    tables = _AUDIT_PDF_TABLES[rule]
    specs = [
        {
            'pdfPage': number,
            'table': table,
            'caption': caption,
            'captionBelow': rule == _AUDIT_RULE_91,
            'bounds': bounds,
            'rows': expected_rows,
            'tokens': tokens,
        }
        for number, table, caption, bounds, expected_rows, tokens in tables
    ]
    return _verify_pdf_table_specs(pdf, specs, excerpts, rule=rule, error_cls=error_cls)


def _audit_emnlp2199_column_headings(page, crop, label, *, error_cls=SourceAuditError):
    headings = []
    for text in ('Uni-MoE-2.0', 'Ming-flash-omni', 'Qwen-3', 'Gemini-2.5-flash', 'Ground Truth'):
        matches = [box for box in page.search_for(text)
                   if crop[0] <= box.x0 < box.x1 <= crop[2] and box.y0 < crop[1] < box.y1]
        if len(matches) != 1 or (headings and headings[-1]['bbox'][2] >= matches[0].x0):
            raise error_cls(f'{label} 原页未能证明裁切线切穿完整的五个列名')
        headings.append({'text': text, 'bbox': list(matches[0])})
    return headings


def _audit_cropped_image(generation, paper_id, page_body, pdf, rule, excerpts, *, context: SourceAuditContext):
    import fitz
    from git_file_bytes import read_regular_bytes
    from publish_common import parse_markdown_images

    error_cls = context.error_cls
    sha_bytes = context.sha_bytes
    crop_spec = _AUDIT_IMAGE_CROPS[rule]
    label = f'{rule} 来源审查'
    if len(excerpts) != 1 or crop_spec['caption'].partition(': ')[2] not in excerpts[0]:
        raise error_cls(f'{label} 缺少同篇已封存图片图注')
    view = generation.get('figurePublicationView') or {}
    matches = [item for item in view.get('nodeDerivation', {}).get('derivations', [])
               if item.get('paperId') == paper_id and item.get('figureOrdinal') == crop_spec['ordinal']
               and item.get('sha256') == crop_spec['sha256']]
    if len(matches) != 1:
        raise error_cls(f'{label} 未命中所登记的裁切图像字节')
    item = matches[0]
    target = item.get('reviewTarget', {})
    frames = [asset for asset in generation.get('imageFiles', [])
              if asset.get('path') == item.get('newImagePath') and asset.get('paperId') == paper_id
              and asset.get('sourceSha256') == item['sha256']]
    images = parse_markdown_images(page_body)
    if len(frames) != 1 or sum(image['url'] == item.get('newUrl') for image in images) != 1 \
            or target.get('displayMode') != 'source-pdf-figure-crop' \
            or target.get('targetPrintedFigureNumber') != crop_spec['printed'] \
            or target.get('pdfPage') != crop_spec['pdfPage'] or target.get('originalPdfSha256') != sha_bytes(pdf):
        raise error_cls(f'{label} 未绑定实际页面的认证裁切图')
    image_file = context.resolve_runtime_source_path(frames[0]['sourcePath'])
    proof_file = context.resolve_runtime_source_path(item['proofPath'])
    dirname = context.publication_dir(generation['conferenceId'], generation['processId']) / 'figure-crop-derivations'
    if not image_file.is_relative_to(dirname) or not proof_file.is_relative_to(dirname):
        raise error_cls(f'{label} 裁切材料在固定目录之外')
    png = read_regular_bytes(image_file, limit=_AUDIT_PDF_MAX_BYTES)
    attached = read_regular_bytes(proof_file, limit=_AUDIT_PDF_MAX_BYTES)
    crop_proof = context.parse_json_bytes(attached, proof_file)
    context.check_self_hash(crop_proof, 'proofSha256')
    if sha_bytes(png) != item['sha256'] or len(png) != frames[0]['size'] \
            or crop_proof['proofSha256'] != item['proofSha256'] \
            or crop_proof.get('originalPdfSha256') != sha_bytes(pdf):
        raise error_cls(f'{label} 裁切实物或派生证明字节不一致')
    crop = crop_proof['geometryProof']['geometry']['cropBox']
    with fitz.open(stream=pdf, filetype='pdf') as document:
        page = document[crop_spec['pdfPage'] - 1]
        caption = page.search_for(crop_spec['caption'])
        if len(caption) != 1 or not crop[1] + 100 < caption[0].y0 < crop[3]:
            raise error_cls(f'{label} 裁切与原页图注坐标不符')
        if rule == _AUDIT_RULE_3374_IMAGE:
            table_words = [word for word in page.get_text('words') if word[4] in {'Pred', '0.423'}
                           and crop[0] <= word[0] < crop[2] and crop[1] <= word[1] < crop[1] + 9]
            if sorted(word[4] for word in table_words) != ['0.423', 'Pred']:
                raise error_cls(f'{label} 原页未能证明所登记的顶部表格残片')
            geometry = {'retainedTableWords': [{'text': word[4], 'bbox': list(word[:4])} for word in table_words]}
        else:
            geometry = {'clippedColumnHeadings': _audit_emnlp2199_column_headings(
                page, crop, label, error_cls=error_cls)}
    figure_evidence = {
        'pdfPage': crop_spec['pdfPage'], 'figureNumber': crop_spec['printed'], 'pngSha256': item['sha256'],
        'cropProofSha256': item['proofSha256'], 'cropBox': crop, **geometry,
    }
    return figure_evidence, [(image_file, png), (proof_file, attached)]


def _audit_pdf_density_units(pdf, excerpts, *, error_cls=SourceAuditError):
    import fitz
    phrase = 'ratio of perception tokens'
    if len(excerpts) != 1 or phrase not in excerpts[0]:
        raise error_cls('感知密度须绑定封存正文中词元定义的逐字引文')
    targets = (
        (2, phrase), (5, '4.2 Perception Density Reward'), (5, 'if token'),
        (5, 'to a perception unit and 0 otherwise'), (5, 'Perception Density Ratio'),
    )
    matches = []
    with fitz.open(stream=pdf, filetype='pdf') as document:
        for number, target in targets:
            boxes = document[number - 1].search_for(target) if len(document) >= number else []
            if not boxes:
                raise error_cls('认证 PDF 缺少预期位置的词元计数定义')
            matches.append({'pdfPage': number, 'quote': target,
                            'wordBboxes': [[round(coord, 3) for coord in box] for box in boxes]})
    return matches


def _audit_declarative_pdf_quotes(pdf, excerpts, targets, *, error_cls=SourceAuditError):
    import fitz
    if not isinstance(targets, list) or not 1 <= len(targets) <= _DECLARATIVE_MAX_TARGETS:
        raise error_cls('声明式来源审查 quotes 目标列表不合法')
    normalized = []
    for target in targets:
        if not isinstance(target, dict) or set(target) != {'pdfPage', 'quote'}:
            raise error_cls('声明式来源审查 quotes 条目字段不合法')
        page_num, quote = target['pdfPage'], target['quote']
        if type(page_num) is not int or page_num < 1 or not isinstance(quote, str) or not quote.strip():
            raise error_cls('声明式来源审查 quotes 页码或引文不合法')
        normalized.append((page_num, quote))
    if not all(any(quote in excerpt for _, quote in normalized) for excerpt in excerpts):
        raise error_cls('声明式来源审查封存原文引文未命中已声明 PDF 目标引文')
    matches = []
    with fitz.open(stream=pdf, filetype='pdf') as document:
        for page_num, quote in normalized:
            boxes = document[page_num - 1].search_for(quote) if len(document) >= page_num else []
            if not boxes:
                raise error_cls(f'认证 PDF 第 {page_num} 页缺少声明式目标引文：{quote}')
            matches.append({
                'pdfPage': page_num,
                'quote': quote,
                'wordBboxes': [[round(coord, 3) for coord in box] for box in boxes],
            })
    return matches


def _audit_declarative_pdf_tables(pdf, excerpts, tables, *, error_cls=SourceAuditError):
    if not isinstance(tables, list) or not 1 <= len(tables) <= _DECLARATIVE_MAX_SPANS:
        raise error_cls('声明式来源审查 tables 规格列表不合法')
    required_keys = {'pdfPage', 'table', 'caption', 'bounds', 'rows'}
    optional_keys = {'captionBelow', 'tokens'}
    normalized_specs = []
    for raw in tables:
        if not isinstance(raw, dict) or not required_keys <= set(raw) or not set(raw) <= (required_keys | optional_keys):
            raise error_cls('声明式来源审查 table 规格字段不合法')
        page_num, table_num, caption = raw['pdfPage'], raw['table'], raw['caption']
        bounds, raw_rows = raw['bounds'], raw['rows']
        caption_below = raw.get('captionBelow', False)
        tokens = raw.get('tokens', [])
        if type(page_num) is not int or page_num < 1 or type(table_num) is not int or table_num < 1 \
                or not isinstance(caption, str) or not caption.strip() \
                or not isinstance(caption_below, bool) \
                or not isinstance(bounds, list) or len(bounds) < 2 \
                or not all(_is_number(x) for x in bounds) \
                or any(left >= right for left, right in zip(bounds, bounds[1:])) \
                or not isinstance(raw_rows, list) or not raw_rows \
                or not isinstance(tokens, list) or not all(isinstance(tok, str) and tok for tok in tokens):
            raise error_cls('声明式来源审查 table 坐标、表头或字段类型不合法')
        col_count = len(bounds) - 1
        parsed_rows = []
        for row in raw_rows:
            if not isinstance(row, dict) or set(row) != {'top', 'bottom', 'cells'}:
                raise error_cls('声明式来源审查 table 行规格字段不合法')
            top, bottom, cells = row['top'], row['bottom'], row['cells']
            if not _is_number(top) or not _is_number(bottom) or top > bottom \
                    or not isinstance(cells, list) or len(cells) != col_count \
                    or not all(isinstance(cell, str) for cell in cells):
                raise error_cls('声明式来源审查 table 行坐标或单元格数量不合法')
            parsed_rows.append((top, bottom, tuple(cells)))
        normalized_specs.append({
            'pdfPage': page_num,
            'table': table_num,
            'caption': caption,
            'captionBelow': caption_below,
            'bounds': tuple(bounds),
            'rows': tuple(parsed_rows),
            'tokens': tuple(tokens),
        })
    return _verify_pdf_table_specs(pdf, normalized_specs, excerpts, rule=None, error_cls=error_cls)


def _audit_visible_table_anchors(content, anchors):
    from publish_common import mask_protected_markdown_table_regions

    visible = mask_protected_markdown_table_regions(content)
    return all(content.count(anchor) == 1 and re.search(r'^' + re.escape(anchor) + r'$', visible, re.M)
               for anchor in anchors)


def _audit_visible_prose_anchors(content, claims):
    from publish_common import mask_protected_markdown_table_regions, markdown_inline_code_ranges

    visible = mask_protected_markdown_table_regions(content)
    protected = markdown_inline_code_ranges(visible)
    for claim in claims:
        position = visible.find(claim)
        if content.count(claim) != 1 or position < 0 or any(
                start < position + len(claim) and end > position for start, end in protected):
            return False
    return True


def _audit_merged_table_signature(markdown):
    rows = markdown.splitlines()
    if len(rows) < 3 or not re.fullmatch(r'\|(?:[ \t]*:?-{3,}:?[ \t]*\|)+', rows[1]):
        return None
    signature = []
    for row in (rows[0], *rows[2:]):
        if not row.startswith('|') or not row.endswith('|'):
            return None
        cells = tuple(text for text, _ in groupby(cell.strip() for cell in row[1:-1].split('|')))
        signature.append(cells[:-1] if cells[-1:] == ('',) else cells)
    return signature


def _audit_matches_registered_tables(rule, claims):
    anchors = _AUDIT_MARKDOWN_ANCHORS.get(rule)
    if not anchors or not isinstance(claims, (tuple, list)) or len(claims) != len(anchors) \
            or not all(isinstance(claim, str) for claim in claims):
        return False
    if tuple(claims) == anchors:
        return True
    # Table extraction can repeat one merged cell across its underlying columns.
    # The source audit still requires the exact erroneous labels and values in
    # the same rows. Exact visible claim bytes and original PDF replay follow.
    return rule == _AUDIT_RULE_4882 and all(
        _audit_merged_table_signature(claim) == _audit_merged_table_signature(anchor)
        for claim, anchor in zip(claims, anchors))


def _audit_matches_registered_claims(rule, claims):
    if rule in _AUDIT_PROSE_ANCHORS:
        return isinstance(claims, (tuple, list)) and tuple(claims) == _AUDIT_PROSE_ANCHORS[rule]
    return _audit_matches_registered_tables(rule, claims)


def _audit_visible_claims(rule, content, claims, *, claim_kind=None):
    if claim_kind == 'prose':
        return _audit_visible_prose_anchors(content, claims)
    if claim_kind == 'table':
        return _audit_visible_table_anchors(content, claims)
    if rule not in _AUDIT_PROSE_ANCHORS:
        return _audit_visible_table_anchors(content, claims)
    return _audit_visible_prose_anchors(content, claims)


def _source_audit_stage(rule, proof=None):
    if isinstance(proof, dict) and proof.get('contract') == DECLARATIVE_AUDIT_CONTRACT:
        stage = proof.get('stage')
        if stage in {'text', 'image'}:
            return stage
    return 'image' if rule in _AUDIT_IMAGE_CROPS else 'text'


def source_audit_findings(proof, *, error_cls=SourceAuditError):
    """从已核验的来源审查 proof 解析标准化的错误条目列表。"""
    if isinstance(proof, dict) and proof.get('contract') == DECLARATIVE_AUDIT_CONTRACT:
        messages = proof.get('findings')
        if not isinstance(messages, list) or not messages or not all(isinstance(m, str) and m.strip() for m in messages):
            raise error_cls('声明式来源审查缺少有效 findings')
        return [{'severity': 'error', 'description': message} for message in messages]
    rule = proof.get('rule') if isinstance(proof, dict) else None
    if rule not in _AUDIT_FINDINGS:
        raise error_cls(f'未登记的来源审查规则: {rule}')
    return [{'severity': 'error', 'description': message} for message in _AUDIT_FINDINGS[rule]]


def _paper_id_matches_conference(conference_id: str, paper_id: str) -> bool:
    parts = conference_id.rsplit('-', 1)
    if len(parts) == 2 and parts[0] and re.fullmatch(r'\d{4}', parts[1]):
        return paper_id.startswith(f'conference:{parts[0]}:{parts[1]}:')
    return paper_id.startswith('conference:')


def _validate_declarative_entry(entry, conference_id, string_fields, *, error_cls=SourceAuditError):
    expected_keys = string_fields | {'claims', 'excerpts', 'stage', 'claimKind', 'findings', 'pdfCheck'}
    if set(entry) != expected_keys or any(not isinstance(entry[key], str) for key in string_fields):
        raise error_cls('声明式来源审查条目字段或类型不合法')
    if not _DECLARATIVE_RULE_RE.fullmatch(entry['rule']) \
            or not _paper_id_matches_conference(conference_id, entry['paperId']):
        raise error_cls('声明式来源审查规则名或 paperId 与会议身份不一致')
    if entry['stage'] not in {'text', 'image'} or entry['claimKind'] not in {'prose', 'table'}:
        raise error_cls('声明式来源审查 stage 或 claimKind 不合法')
    findings = entry['findings']
    if not isinstance(findings, list) or not 1 <= len(findings) <= _DECLARATIVE_MAX_FINDINGS \
            or any(not isinstance(item, str) or not item.strip() or len(item) > _DECLARATIVE_MAX_FINDING_CHARS
                   for item in findings):
        raise error_cls('声明式来源审查 findings 必须为 1–8 条非空说明')
    for span_key in ('claims', 'excerpts'):
        spans = entry[span_key]
        if not isinstance(spans, list) or not 1 <= len(spans) <= _DECLARATIVE_MAX_SPANS:
            raise error_cls(f'声明式来源审查 {span_key} 必须包含 1–{_DECLARATIVE_MAX_SPANS} 个字节区间')
    pdf_check = entry['pdfCheck']
    if not isinstance(pdf_check, dict) or pdf_check.get('kind') not in {'quotes', 'tables'}:
        raise error_cls('声明式来源审查 pdfCheck.kind 必须为 quotes 或 tables')
    expected_pdf_check_keys = {'kind', 'targets'} if pdf_check['kind'] == 'quotes' else {'kind', 'tables'}
    if set(pdf_check) != expected_pdf_check_keys:
        raise error_cls('声明式来源审查 pdfCheck 字段不合法')


def load_source_audit(filename, generation, *, context: SourceAuditContext):
    """Read approved assertions after the normal process bundle is verified."""
    from git_file_bytes import read_regular_bytes

    error_cls = context.error_cls
    conference_id, process_id = generation['conferenceId'], generation['processId']
    expected = context.publication_dir(conference_id, process_id) / f"source-audit-{generation['generationSha256']}.json"
    file = Path(filename)
    if file != expected or not file.is_absolute():
        raise error_cls('来源审查清单须位于当前会议发布目录并以真实 generation SHA 命名')
    try:
        info = file.lstat()
        if stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536:
            raise ValueError('需要有大小上限的 0600 清单')
        raw = read_regular_bytes(file)
        manifest = context.parse_json_bytes(raw, file)
        now = file.lstat()
        if stat.S_IMODE(now.st_mode) != 0o600 or (now.st_dev, now.st_ino, now.st_ctime_ns) != (
                info.st_dev, info.st_ino, info.st_ctime_ns):
            raise ValueError('来源审查清单在读取期间改变')
    except (OSError, ValueError) as error:
        raise error_cls('来源审查清单必须是真实、私有的固定路径：' + str(error)) from error

    identity = {key: generation[key] for key in ('conferenceId', 'processId', 'generationSha256')}
    if not isinstance(manifest, dict) or any(manifest.get(key) != value for key, value in identity.items()):
        raise error_cls('来源审查清单格式、规则或 generation 身份不一致')

    contract = manifest.get('contract')
    declarative = contract == DECLARATIVE_AUDIT_CONTRACT
    batch = contract == _AUDIT_BATCH_CONTRACT

    if declarative:
        if not isinstance(conference_id, str) or not _CONFERENCE_ID_RE.fullmatch(conference_id):
            raise error_cls('来源审查清单格式、规则或 generation 身份不一致')
        entries = manifest.get('assertions')
        if set(manifest) != {*identity, 'contract', 'assertions'} or not isinstance(entries, list) \
                or not 1 <= len(entries) <= _DECLARATIVE_MAX_ASSERTIONS \
                or any(not isinstance(entry, dict) for entry in entries):
            raise error_cls('声明式来源审查批清单格式不一致')
    elif batch:
        if conference_id not in {'eccv-2026', 'emnlp-2026'}:
            raise error_cls('来源审查清单格式、规则或 generation 身份不一致')
        entries = manifest.get('assertions')
        if set(manifest) != {*identity, 'contract', 'assertions'} or not isinstance(entries, list) \
                or not 1 <= len(entries) <= len(_AUDIT_MARKDOWN_ANCHORS) + len(_AUDIT_PROSE_ANCHORS) \
                or any(not isinstance(entry, dict) for entry in entries):
            raise error_cls('来源审查批清单格式不一致')
    else:
        if conference_id not in {'eccv-2026', 'emnlp-2026'} or contract != LEGACY_SINGLE_AUDIT_CONTRACT:
            raise error_cls('来源审查清单格式、规则或 generation 身份不一致')
        entries = [{key: value for key, value in manifest.items() if key not in {*identity, 'contract'}}]

    string_fields = {'rule', 'paperId', 'pagePath', 'pageSha256', 'analysisExecutionId', 'analysisSha256',
                     'readerArticleSha256', 'sourceSnapshotSha256', 'sourceTextSha256', 'pdfSha256'}
    if declarative:
        for entry in entries:
            _validate_declarative_entry(entry, conference_id, string_fields, error_cls=error_cls)
    else:
        span_fields = {'claims', 'excerpts'} if batch else {'claim', 'excerpt'}
        rules = {**_AUDIT_MARKDOWN_ANCHORS, **_AUDIT_PROSE_ANCHORS} if batch else {_AUDIT_RULE: None}
        for entry in entries:
            if set(entry) != string_fields | span_fields or any(not isinstance(entry[key], str) for key in string_fields) \
                    or entry['rule'] not in rules or entry['paperId'] != _AUDIT_PAPERS_BY_RULE[entry['rule']] \
                    or not entry['paperId'].startswith(f"conference:{conference_id.rsplit('-', 1)[0]}:2026:"):
                raise error_cls('来源审查清单格式、规则或 generation 身份不一致')
            if batch:
                count = len(rules[entry['rule']])
                if any(not isinstance(entry[key], list) or len(entry[key]) != count for key in span_fields):
                    raise error_cls('来源审查每条规则的正文与原表引文必须完整')

    if len({entry['paperId'] for entry in entries}) != len(entries):
        raise error_cls('来源审查批清单不能重复绑定单篇')

    generation_file = expected.parent / 'generation.json'
    generation_bytes = read_regular_bytes(generation_file)
    if context.parse_json_bytes(generation_bytes, generation_file) != generation:
        raise error_cls('来源审查 generation 原字节已改变')
    state_file = context.process_root / process_id / 'state.json'
    state_bytes = read_regular_bytes(state_file)
    state = context.parse_json_bytes(state_bytes, state_file)
    context.check_self_hash(state, 'stateSha256')
    shared = [(file, raw), (generation_file, generation_bytes), (state_file, state_bytes)]
    verified = tuple(_load_source_audit_entry({**identity, 'contract': contract, **entry},
                                              generation, state, shared, context=context) for entry in entries)
    return verified if (batch or declarative) else verified[0]


def _load_source_audit_entry(audit, generation, state, shared, *, context: SourceAuditContext):
    from git_file_bytes import read_regular_bytes
    from markdown_hugo_gate import parse_frontmatter_content

    error_cls = context.error_cls
    sha_bytes = context.sha_bytes
    stable = context.stable
    audit_cls = context.audit_cls or VerifiedSourceAudit

    paper_id, rule = audit['paperId'], audit['rule']
    contract = audit.get('contract')
    declarative = contract == DECLARATIVE_AUDIT_CONTRACT

    pages = [row for row in generation['files'] if row.get('kind') == 'paper' and row.get('paperId') == paper_id]
    if len(pages) != 1 or pages[0]['path'] != audit['pagePath'] or pages[0]['sourceSha256'] != audit['pageSha256']:
        raise error_cls('来源审查没有绑定唯一真实页面')
    item = state.get('items', {}).get(paper_id, {})
    execution_id = context.safe_uuid(audit['analysisExecutionId'], '来源审查执行 ID')
    analysis_proof, source_proof = item.get('analysisProof', {}), item.get('sourceProof', {})
    if state.get('status') != 'complete' or state.get('completionReceiptSha256') != generation['completionReceiptSha256'] \
            or item.get('analysisRunId') != execution_id or item.get('status') != 'complete' \
            or any(audit[key] != analysis_proof.get(key) for key in ('analysisSha256', 'sourceSnapshotSha256')) \
            or audit['sourceTextSha256'] != source_proof.get('textSha256') or audit['pdfSha256'] != source_proof.get('pdfSha256'):
        raise error_cls('来源审查与已完成的分析或来源凭证不一致')
    execution_root = context.under(context.runtime_root, f'conference-analysis-executions/{execution_id}', '来源审查原执行')
    analysis_bytes = read_regular_bytes(execution_root / 'analysis.json')
    source_bytes = read_regular_bytes(execution_root / 'source.json')
    run_bytes = read_regular_bytes(execution_root / 'run.json')
    run = context.parse_json_bytes(run_bytes, execution_root / 'run.json')
    source = context.parse_json_bytes(source_bytes, execution_root / 'source.json')
    canonical = context.parse_json_bytes(analysis_bytes, execution_root / 'analysis.json')
    paper = canonical['papers'][0]
    reader = paper['apiReaderArticle'].encode('utf-8')
    text = source['sourceDetails']['text'].encode('utf-8')
    binding = source['sourceSnapshotBinding']['sourceBinding']
    if sha_bytes(analysis_bytes) != audit['analysisSha256'] or sha_bytes(source_bytes) != run.get('sourceFileSha256') \
            or run.get('completionReceipt', {}).get('receiptSha256') != analysis_proof.get('completionReceiptSha256') \
            or canonical.get('paperId') != paper_id or canonical.get('status') != 'complete' \
            or source.get('sourceSnapshotSha256') != audit['sourceSnapshotSha256'] \
            or stable(source['sourceSnapshotBinding']) != audit['sourceSnapshotSha256'] \
            or audit['readerArticleSha256'] != sha_bytes(reader) or audit['readerArticleSha256'] != paper.get('apiReaderArticleSha256') \
            or audit['sourceTextSha256'] != sha_bytes(text) or binding.get('textSha256') != audit['sourceTextSha256'] \
            or binding.get('pdfSha256') != audit['pdfSha256']:
        raise error_cls('来源审查的原分析、原全文或封存 PDF 字节有变化')
    filename = paper_id.rsplit(':', 1)[-1] + '.pdf'
    pdf_file = context.under(context.runtime_root, f"official-conference-acquisitions/{audit['conferenceId']}/pdfs/{filename}", '来源审查官方 PDF')
    pdf_limits = {'limit': _AUDIT_PDF_MAX_BYTES} if (declarative or rule != _AUDIT_RULE) else {}
    pdf = read_regular_bytes(pdf_file, **pdf_limits)
    if sha_bytes(pdf) != audit['pdfSha256']:
        raise error_cls('来源审查的官方 PDF 与认证封存哈希不同')
    proof = {**audit, 'manifestFileSha256': sha_bytes(shared[0][1]), 'generationFileSha256': sha_bytes(shared[1][1]),
             'stateSha256': state['stateSha256'], 'sourceFileSha256': sha_bytes(source_bytes),
             'reviewerKind': 'independent-pdf-source-audit'}
    inputs = [*shared, (pdf_file, pdf),
              (execution_root / 'analysis.json', analysis_bytes), (execution_root / 'run.json', run_bytes),
              (execution_root / 'source.json', source_bytes)]
    if declarative:
        claim_kind = audit['claimKind']
        claims = tuple(_audit_excerpt(reader, span, '待核正文断言', error_cls=error_cls, sha_bytes=sha_bytes)
                       for span in audit['claims'])
        excerpts = [_audit_excerpt(text, span, '封存原文证据', error_cls=error_cls, sha_bytes=sha_bytes)
                    for span in audit['excerpts']]
        if not _audit_visible_claims(rule, reader.decode(), claims, claim_kind=claim_kind):
            raise error_cls('声明式来源审查未命中正式 Reader 的唯一可见字节')
        page_file = context.resolve_runtime_source_path(pages[0]['sourcePath'])
        page_bytes = read_regular_bytes(page_file)
        _, page_body = parse_frontmatter_content(pages[0]['path'], page_bytes.decode())
        if sha_bytes(page_bytes) != audit['pageSha256'] \
                or not _audit_visible_claims(rule, page_body, claims, claim_kind=claim_kind):
            raise error_cls('声明式来源审查未命中当批发布页的唯一可见字节')
        inputs.append((page_file, page_bytes))
        proof['claimTexts'] = list(claims)
        pdf_check = audit['pdfCheck']
        if pdf_check['kind'] == 'quotes':
            proof['pdfEvidence'] = _audit_declarative_pdf_quotes(
                pdf, excerpts, pdf_check.get('targets'), error_cls=error_cls)
        else:
            proof['tableEvidence'] = _audit_declarative_pdf_tables(
                pdf, excerpts, pdf_check.get('tables'), error_cls=error_cls)
    elif rule == _AUDIT_RULE:
        claim = _audit_excerpt(reader, audit['claim'], '待核原句', error_cls=error_cls, sha_bytes=sha_bytes)
        excerpt = _audit_excerpt(text, audit['excerpt'], '封存证据', error_cls=error_cls, sha_bytes=sha_bytes)
        table_context = (claim + _AUDIT_TABLE).encode()
        if claim != _AUDIT_SENTENCE or reader.count(claim.encode()) != 1 or reader.count(table_context) != 1 \
                or not excerpt.startswith(_AUDIT_CAPTION) \
                or not all(token in excerpt for token in ('(BBox-based)', 'VGGSound-DuetMask', '41.84', '53.27', '25.62', '33.59')):
            raise error_cls('来源审查并非已登记的原句及完整 Table 5 引文')
        proof.update(claimText=claim, claimTableContextSha256=sha_bytes(table_context),
                     tableEvidence=_audit_pdf_table5(pdf, error_cls=error_cls))
    else:
        claims = tuple(_audit_excerpt(reader, span, '待核正文表格', error_cls=error_cls, sha_bytes=sha_bytes)
                       for span in audit['claims'])
        excerpts = [_audit_excerpt(text, span, '原表封存证据', error_cls=error_cls, sha_bytes=sha_bytes)
                    for span in audit['excerpts']]
        if not _audit_matches_registered_claims(rule, claims) or not _audit_visible_claims(rule, reader.decode(), claims):
            raise error_cls('来源审查与正式 Reader 的原表错误字节不一致')
        page_file = context.resolve_runtime_source_path(pages[0]['sourcePath'])
        page_bytes = read_regular_bytes(page_file)
        _, page_body = parse_frontmatter_content(pages[0]['path'], page_bytes.decode())
        if sha_bytes(page_bytes) != audit['pageSha256'] or not _audit_visible_claims(rule, page_body, claims):
            raise error_cls('来源审查未命中当批发布页的原表错误字节')
        inputs.append((page_file, page_bytes))
        proof['claimTexts'] = list(claims)
        if rule in _AUDIT_IMAGE_CROPS:
            proof['figureEvidence'], image_inputs = _audit_cropped_image(
                generation, paper_id, page_body, pdf, rule, excerpts, context=context)
            inputs.extend(image_inputs)
        elif rule in _AUDIT_PROSE_ANCHORS:
            proof['definitionEvidence'] = _audit_pdf_density_units(pdf, excerpts, error_cls=error_cls)
        else:
            proof['tableEvidence'] = _audit_pdf_tables(pdf, rule, excerpts, error_cls=error_cls)
    return audit_cls({**proof, 'auditSha256': stable(proof)}, _SOURCE_AUDIT_AUTHORITY,
                     [(filename, sha_bytes(raw), pdf_limits if filename == pdf_file else {})
                      for filename, raw in inputs],
                     error_cls=error_cls, json_bytes=context.json_bytes)


def verify_page_source_audit(record, digest, content, body, verified, proof, *,
                             error_cls=SourceAuditError, sha_bytes=_default_sha_bytes):
    """在单页审查中校验已认证来源审查对象与当前页字节，返回 (stage, findings)。"""
    rule = proof['rule']
    if record.get('paperId') != proof['paperId'] or digest != proof['pageSha256']:
        raise error_cls('独立来源审查未命中同一页面字节')
    if proof.get('contract') == DECLARATIVE_AUDIT_CONTRACT:
        claims = proof.get('claimTexts')
        claim_kind = proof.get('claimKind')
        matches = (isinstance(claims, list) and bool(claims)
                   and all(isinstance(item, str) and bool(item) for item in claims)
                   and claim_kind in {'prose', 'table'}
                   and _audit_visible_claims(rule, body, claims, claim_kind=claim_kind))
    elif rule == _AUDIT_RULE:
        table_context = proof['claimText'] + _AUDIT_TABLE
        matches = content.count(table_context) == 1 \
            and sha_bytes(table_context.encode()) == proof['claimTableContextSha256']
    else:
        claims = proof.get('claimTexts')
        matches = _audit_matches_registered_claims(rule, claims) and _audit_visible_claims(rule, body, claims)
    if not matches:
        raise error_cls('独立来源审查未命中同一页面的唯一原句')
    verified.assert_unchanged()
    stage = _source_audit_stage(rule, proof)
    findings = source_audit_findings(proof, error_cls=error_cls)
    return stage, findings


def recurring_source_failure(index, record, content, *, error_cls=SourceAuditError, stable=_default_stable):
    """核对同路径曾被 PDF 否决的原句或整组表格片段。图片仍按像素和上下文审查。"""
    compact = lambda text: ''.join(text.split())
    normalized = None
    for (relative, digest), entries in index.items():
        if relative != record['path'] or digest == record['sourceSha256']:
            continue
        for failure, filename in entries:
            audit = failure.get('sourceAudit')
            if audit is None:
                continue
            previous = {'path': relative, 'sourceSha256': digest, 'paperId': record.get('paperId')}
            saved_source_audit_failure({(relative, digest): [(failure, filename)]}, previous,
                                       error_cls=error_cls, stable=stable)
            if failure.get('stage') != 'text':
                continue
            if audit.get('contract') != DECLARATIVE_AUDIT_CONTRACT and audit['rule'] == _AUDIT_RULE:
                context = _AUDIT_SENTENCE + _AUDIT_TABLE
                if (audit.get('claimText') != _AUDIT_SENTENCE
                        or audit.get('claimTableContextSha256') != _default_sha_bytes(context.encode())):
                    raise error_cls('原拒稿未绑定完整评测表格')
                claims = [context]
            else:
                claims = audit['claimTexts']
            if normalized is None:
                normalized = compact(content)
            if all(compact(text) in normalized for text in claims):
                return failure
    return None


def saved_source_audit_failure(index, record, *, generation_sha256=None, protocol=None,
                               error_cls=SourceAuditError, stable=_default_stable):
    paper_id = record.get('paperId')
    entries = index.get((record['path'], record['sourceSha256']), [])
    if not entries:
        return None
    previous = None
    for failure, _ in entries:
        audit = failure.get('sourceAudit')
        if audit is None:
            continue
        body = {key: value for key, value in audit.items() if key != 'auditSha256'} if isinstance(audit, dict) else {}
        if not body or stable(body) != audit.get('auditSha256') or not isinstance(audit.get('rule'), str) \
                or audit.get('paperId') != paper_id or failure.get('paperId') != paper_id \
                or audit.get('pagePath') != record['path'] or audit.get('pageSha256') != record['sourceSha256'] \
                or audit.get('reviewerKind') != 'independent-pdf-source-audit':
            raise error_cls('独立会议来源审查失败凭证身份不一致')
        if audit.get('contract') == DECLARATIVE_AUDIT_CONTRACT:
            claim_texts = audit.get('claimTexts')
            findings = audit.get('findings')
            if audit.get('stage') not in {'text', 'image'} \
                    or failure.get('stage') != audit.get('stage') \
                    or audit.get('claimKind') not in {'prose', 'table'} \
                    or not isinstance(claim_texts, list) or not claim_texts \
                    or not all(isinstance(item, str) and item for item in claim_texts) \
                    or not isinstance(findings, list) or not findings \
                    or not all(isinstance(item, str) and item.strip() for item in findings):
                raise error_cls('独立会议来源审查失败凭证身份不一致')
        else:
            if _AUDIT_PAPERS_BY_RULE.get(audit['rule']) != paper_id \
                    or failure.get('stage') != _source_audit_stage(audit['rule']) \
                    or (audit['rule'] != _AUDIT_RULE and (audit.get('contract') != _AUDIT_BATCH_CONTRACT
                        or not _audit_matches_registered_claims(audit['rule'], audit.get('claimTexts')))):
                raise error_cls('独立会议来源审查失败凭证身份不一致')
        if (not generation_sha256 or audit.get('generationSha256') == generation_sha256) \
                and (not protocol or failure.get('protocol') == protocol):
            return failure
        previous = failure
    return previous
