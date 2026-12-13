#!/usr/bin/env python3
"""根据历史论文记录及其来源证明生成单篇论文页面。"""

import json
import base64
import hashlib
import os
import re
import stat
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import protocol_codec as codec
from blog_entry_loader import load_publish_to_blog
from paper_reader_presentation import build_reader_presentation, normalize_repeated_bold_prefixes
from tag_presentation import render_tag_hierarchy_markdown
from runtime_guard import require_external_runtime
from publication_local_replay import (publication_replay_scope, render_process_guard,
    render_budget_seconds, LocalReplayFailure, RenderDeadlineExceeded, emit_replay_failure)


DIRECT_PUBLICATION_SOURCE_CONTRACT = 'historical-direct-publication-source-v1'
DIRECT_PUBLICATION_METADATA_CONTRACT = 'historical-arxiv-publication-metadata-v1'
DIRECT_PUBLICATION_METADATA_V2_CONTRACT = 'historical-arxiv-publication-metadata-v2'
MAX_BATCH_ATOM_BYTES = 16 * 1024 * 1024
SHA256_RE = re.compile(r'^[a-f0-9]{64}$')
MAX_PACKET_BYTES = 64 * 1024 * 1024
MAX_WORKER_LINE_BYTES = MAX_PACKET_BYTES + 4096


def _valid_v2_batch_source_name(source_name, query_source_id):
    if not isinstance(source_name, str) or not source_name.startswith('https://export.arxiv.org/api/query?'):
        return False
    parsed = urlparse(source_name)
    if parsed.scheme != 'https' or parsed.netloc != 'export.arxiv.org' or parsed.path != '/api/query':
        return False
    params = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True)
    if set(params) != {'id_list', 'max_results'}:
        return False
    id_list_values = params.get('id_list') or []
    max_results_values = params.get('max_results') or []
    if len(id_list_values) != 1 or len(max_results_values) != 1:
        return False
    ids = [part.strip() for part in id_list_values[0].split(',') if part.strip()]
    if not ids or query_source_id not in ids:
        return False
    try:
        max_results = int(max_results_values[0])
    except ValueError:
        return False
    return max_results == len(ids) and 1 <= max_results <= 100


def canonical_iso_z(value):
    if not isinstance(value, str) or not value.endswith('Z'):
        return False
    try:
        parsed = datetime.fromisoformat(value[:-1] + '+00:00')
    except ValueError:
        return False
    return parsed.tzinfo is not None \
        and parsed.astimezone(timezone.utc).isoformat(timespec='milliseconds') \
        .replace('+00:00', 'Z') == value


def inject_direct_publication_source(projected, publication_source, *, expected_source_id=None):
    arxiv_id = projected.get('arxivId')
    if not arxiv_id:
        if publication_source is not None:
            raise ValueError('未使用 arXiv 标识的历史页面输入不能携带 arXiv 发布来源记录。')
        return projected
    source_protocol = 'historical-direct-publication-source'
    if not codec.has_valid_header(publication_source, source_protocol):
        raise ValueError('历史 arXiv 发布来源记录的协议或指纹无效。')
    fields = {
        *codec.record_header(publication_source['contract'], source_protocol, publication_source.get('schemaFingerprint')),
        'paperId', 'sourceSnapshotSha256',
        'sourceTextSha256', 'abstract', 'abstractSha256',
    }
    optional_meta_fields = {'comment', 'journalRef', 'doi', 'venueBadge'}
    has_metadata_sidecar = isinstance(publication_source, dict) \
        and 'metadataSidecar' in publication_source
    fields.add('metadataSidecar')
    if not isinstance(publication_source, dict) \
            or not fields.issubset(set(publication_source)) \
            or not set(publication_source).issubset(fields | optional_meta_fields):
        raise ValueError('历史 arXiv 发布来源记录缺失、不是对象，或字段集合不符合要求。')
    abstract = publication_source.get('abstract')
    abstract_sha = publication_source.get('abstractSha256')
    fresh_source_details = projected.get('freshRewriteProvenance')
    if publication_source.get('paperId') != projected.get('directPaperId') \
            or publication_source.get('paperId') != f'arxiv:{arxiv_id}' \
            or not SHA256_RE.fullmatch(str(publication_source.get('sourceSnapshotSha256') or '')) \
            or not SHA256_RE.fullmatch(str(publication_source.get('sourceTextSha256') or '')) \
            or not isinstance(fresh_source_details, dict) \
            or publication_source.get('sourceSnapshotSha256') \
                != fresh_source_details.get('sourceSnapshotSha256') \
            or publication_source.get('sourceTextSha256') \
                != fresh_source_details.get('sourceSha256') \
            or not isinstance(abstract, str) or not abstract \
            or abstract != abstract.strip() or '\r' in abstract or '\0' in abstract \
            or len(abstract.encode('utf-8')) > 200000 \
            or not SHA256_RE.fullmatch(str(abstract_sha or '')) \
            or hashlib.sha256(abstract.encode('utf-8')).hexdigest() != abstract_sha:
        raise ValueError('历史 arXiv 发布来源记录的格式、论文对应关系、摘要内容或 SHA 不符合要求。')
    if not has_metadata_sidecar:
        raise ValueError('历史 arXiv 发布来源缺少元数据记录。')
    if has_metadata_sidecar:
        sidecar = publication_source.get('metadataSidecar')
        # Node obtains this ID from the sealed source, independently of Atom.
        # Old packets lack the extra field. A current unpinned packet may only
        # describe the unversioned source used by the original renderer.
        if expected_source_id is None and publication_source['contract'] == source_protocol:
            expected_source_id = arxiv_id
        if expected_source_id is not None and (not isinstance(sidecar, dict)
                                               or expected_source_id != sidecar.get('sourceId')):
            raise ValueError('历史 arXiv 元数据记录与封存来源版本不一致。')
        is_v2_sidecar = isinstance(sidecar, dict) \
            and sidecar.get('contract') == DIRECT_PUBLICATION_METADATA_V2_CONTRACT
        metadata_protocol = 'historical-arxiv-publication-metadata'
        if not is_v2_sidecar and not codec.has_valid_header(sidecar, metadata_protocol):
            raise ValueError('历史 arXiv 元数据记录的协议或指纹无效。')
        v1_sidecar_fields = {
            'contract', 'paperId', 'manifestSha256', 'atomResponseSha256',
            'metadataRecordSha256', 'abstractSha256', 'sourceName', 'querySourceId',
            'sourceManifestSha256', 'sourceSnapshotSha256',
            'sourceTextSha256', 'sourceId', 'entryVersion', 'entryUpdatedAt',
            'publishedAt', 'observedAt', 'sourceCapturedAt', 'sourceEarliestCapturedAt',
            'sourceLatestCapturedAt',
            'generation',
        }
        v2_sidecar_fields = v1_sidecar_fields | {
            'version', 'batchResponseSha256', 'batchResponseBytes',
            'entrySha256', 'entryBytes', 'entryByteStart', 'entryByteEnd',
        }
        expected_fields = v2_sidecar_fields if is_v2_sidecar else v1_sidecar_fields.union(
            codec.record_header(sidecar['contract'], metadata_protocol, sidecar.get('schemaFingerprint')))
        expected_source_name = (
            'https://export.arxiv.org/api/query?'
            f'id_list={sidecar.get("querySourceId")}&max_results=1'
        ) if isinstance(sidecar, dict) else ''
        source_name_ok = (
            _valid_v2_batch_source_name(sidecar.get('sourceName'), sidecar.get('querySourceId'))
            if is_v2_sidecar
            else (isinstance(sidecar, dict) and sidecar.get('sourceName') == expected_source_name)
        )
        v2_extra_ok = True
        if is_v2_sidecar:
            batch_bytes = sidecar.get('batchResponseBytes')
            entry_bytes = sidecar.get('entryBytes')
            entry_start = sidecar.get('entryByteStart')
            entry_end = sidecar.get('entryByteEnd')
            v2_extra_ok = (
                sidecar.get('version') == 2
                and not isinstance(sidecar.get('version'), bool)
                and SHA256_RE.fullmatch(str(sidecar.get('batchResponseSha256') or '')) is not None
                and sidecar.get('atomResponseSha256') == sidecar.get('batchResponseSha256')
                and SHA256_RE.fullmatch(str(sidecar.get('entrySha256') or '')) is not None
                and isinstance(batch_bytes, int) and not isinstance(batch_bytes, bool)
                and 1 <= batch_bytes <= MAX_BATCH_ATOM_BYTES
                and isinstance(entry_bytes, int) and not isinstance(entry_bytes, bool)
                and entry_bytes > 0
                and isinstance(entry_start, int) and not isinstance(entry_start, bool)
                and entry_start >= 0
                and isinstance(entry_end, int) and not isinstance(entry_end, bool)
                and entry_end <= batch_bytes
                and (entry_end - entry_start) == entry_bytes
            )
        if not isinstance(sidecar, dict) or set(sidecar) != expected_fields \
                or not v2_extra_ok \
                or sidecar.get('paperId') != publication_source.get('paperId') \
                or not isinstance(sidecar.get('entryVersion'), int) \
                or isinstance(sidecar.get('entryVersion'), bool) \
                or sidecar.get('entryVersion') < 1 \
                or any(not SHA256_RE.fullmatch(str(sidecar.get(field) or ''))
                       for field in (
                           'manifestSha256', 'atomResponseSha256',
                           'metadataRecordSha256', 'abstractSha256',
                           'sourceManifestSha256')) \
                or sidecar.get('abstractSha256') != abstract_sha \
                or sidecar.get('sourceManifestSha256') \
                    != fresh_source_details.get('sourceManifestSha256') \
                or sidecar.get('sourceSnapshotSha256') \
                    != publication_source.get('sourceSnapshotSha256') \
                or sidecar.get('sourceTextSha256') \
                    != publication_source.get('sourceTextSha256') \
                or any(not canonical_iso_z(sidecar.get(field))
                       for field in ('entryUpdatedAt', 'publishedAt', 'observedAt',
                                     'sourceCapturedAt',
                                     'sourceEarliestCapturedAt',
                                     'sourceLatestCapturedAt')) \
                or sidecar.get('publishedAt') > sidecar.get('entryUpdatedAt') \
                or sidecar.get('entryUpdatedAt') > sidecar.get('observedAt') \
                or sidecar.get('entryUpdatedAt') \
                    > sidecar.get('sourceEarliestCapturedAt') \
                or sidecar.get('sourceEarliestCapturedAt') \
                    > sidecar.get('sourceLatestCapturedAt') \
                or not isinstance(sidecar.get('sourceId'), str) \
                or not re.fullmatch(rf'{re.escape(arxiv_id)}(?:v[1-9]\d*)?',
                                    sidecar.get('sourceId')) \
                or (re.search(r'v([1-9]\d*)$', sidecar.get('sourceId')) is not None
                    and int(re.search(r'v([1-9]\d*)$', sidecar.get('sourceId')).group(1))
                    != sidecar.get('entryVersion')) \
                or (re.search(r'v([1-9]\d*)$', sidecar.get('sourceId')) is None
                    and sidecar.get('observedAt')
                    < sidecar.get('sourceLatestCapturedAt')) \
                or sidecar.get('querySourceId') != sidecar.get('sourceId') \
                or type(sidecar.get('generation')) is not int \
                or type(fresh_source_details.get('sourceGeneration')) is not int \
                or sidecar['generation'] < 1 \
                or sidecar.get('generation') != fresh_source_details.get('sourceGeneration') \
                or not source_name_ok:
            raise ValueError('历史 arXiv 元数据记录的格式、日期顺序、来源版本或 SHA 对应关系不符合要求。')
    if projected.get('abstract') not in (None, abstract):
        raise ValueError('历史 arXiv 发布来源中的摘要与分析记录中的摘要不一致。')
    projected['abstract'] = abstract
    for field in ('comment', 'journalRef', 'doi', 'venueBadge'):
        if field in publication_source:
            value = publication_source.get(field)
            if not isinstance(value, str) or not value or value != value.strip() \
                    or '\r' in value or '\0' in value or len(value.encode('utf-8')) > 4000:
                raise ValueError(f'历史 arXiv 发布来源记录的 {field} 字段无效。')
            if projected.get(field) not in (None, value):
                raise ValueError(f'历史 arXiv 发布来源中的 {field} 与分析记录不一致。')
            projected[field] = value
    return projected


def render_packet(packet):
    paper = packet.get('paper')
    if 'tagMetadata' in packet and 'taxonomy' in packet:
        raise ValueError('页面生成输入不能同时包含 tagMetadata 和旧字段 taxonomy。')
    assignment = packet.get('tagMetadata') if 'tagMetadata' in packet else packet.get('taxonomy')
    date = packet.get('cohortDate')
    direct = packet.get('directStaging') is True
    if not isinstance(paper, dict):
        raise ValueError('历史页面生成输入中的论文记录必须为对象。')
    if direct:
        # 上游 Node 将直接历史重写结果与独立保存的来源及运行记录绑定。
        # 这一路径不读取旧页面对应表，也不另外导入后处理标签；
        # 下文从分析正文中的标签节和主标签字段重新解析。
        if not isinstance(paper.get('directPaperId'), str) or not paper['directPaperId']:
            raise ValueError('直接生成历史页面时，论文 ID 必须为非空字符串。')
        projected = dict(paper)
        projected = inject_direct_publication_source(
            projected, packet.get('publicationSource'), expected_source_id=packet.get('expectedSourceId')
        )
    else:
        if packet.get('publicationSource') is not None:
            raise ValueError('非直接生成的历史页面输入不能携带发布来源记录。')
        if not isinstance(assignment, dict):
            raise ValueError('历史论文缺少有效的标签选择记录。')
        if assignment.get('status') != 'assigned' or assignment.get('paperId') != f'arxiv:{paper.get("arxivId")}':
            raise ValueError('历史论文的标签尚未完成分配，或标签记录属于另一篇论文。')
        concepts = {item['id']: item for item in assignment.get('concepts', [])}
        ordered = []
        for concept_id in [assignment.get('primaryTaskId'), assignment.get('primaryMethodId'), *assignment.get('conceptIds', [])]:
            if concept_id and concept_id not in ordered:
                ordered.append(concept_id)
        if any(concept_id not in concepts for concept_id in ordered):
            raise ValueError('历史论文的标签记录中，部分主标签或已选概念没有对应的概念记录。')
        if not isinstance(assignment.get('registryVersion'), str) \
                or not isinstance(assignment.get('registrySha256'), str):
            raise ValueError('历史论文的标签记录中，词表版本或 SHA 缺失，或不是字符串。')
        labels = [f'#{concepts[concept_id]["preferredLabel"]["zh"]}' for concept_id in ordered]
        projected = dict(paper)
    publisher = load_publish_to_blog()
    if direct and not projected.get('arxivId'):
        # 保留真实会议身份和冻结页面路径；对齐日更与会议单篇 Studio Monograph 2.0 渲染。
        # 上游 Node 已先核验来源、Reader 和完整分析；展示函数不赋予发布资格。
        parsed = publisher.parse_analysis(projected.get('analysis', ''))
        if not isinstance(parsed, dict):
            raise ValueError('无法将历史会议论文的分析正文解析为对象。')
        tag_metadata = publisher.build_flat_tag_compat_metadata(parsed, required=True)
        title = publisher.plain_title_for_publish(projected.get('title', ''))
        if not title:
            raise ValueError('历史会议论文的标题不能为空。')
        # 复用 _api_reader_payload 完整校验 Reader 契约、SHA 与来源绑定；
        # 仅在缺少 arxivId/paper_id 且无图或临时图时用本地副本通过校验，绝不把伪 arXiv ID 写入产物。
        validation_view = dict(projected)
        if not validation_view.get('paper_id'):
            validation_view['paper_id'] = '0000.00000'
        api_reader_payload = publisher._api_reader_payload(validation_view)
        plan = (api_reader_payload['plan'] if api_reader_payload
                else projected.get('apiReaderPlan') or {})
        reader_title = str(plan.get('readerTitle') or title).strip()
        one_sentence = str(plan.get('oneSentenceThesis') or '').strip()
        article = str(
            (api_reader_payload['renderedArticle'] if api_reader_payload else projected.get('apiReaderArticle'))
            or ''
        ).strip()
        if not article:
            raise ValueError('历史会议论文的解读正文不能为空。')
        article = normalize_repeated_bold_prefixes(article)
        already_rendered_ephemeral = bool(
            api_reader_payload
            and api_reader_payload.get('figurePersistence') == publisher.EPHEMERAL_FIGURE_PERSISTENCE_CONTRACT
        )
        if not already_rendered_ephemeral:
            figures = projected.get('apiReaderFigures')
            article = publisher.render_ephemeral_api_reader_figures(
                article, [] if figures is None else figures
            )
        article = publisher._nest_reader_headings(article, minimum_level=3)
        tags = [str(item).lstrip('#') for item in parsed.get('tags', []) if str(item).strip()]
        score_line = publisher.format_complete_score_line(parsed)
        with publication_replay_scope(projected, packet.get('sourceText'), publisher=publisher):
            presentation = build_reader_presentation(
                projected,
                publisher=publisher, source_text=packet.get('sourceText'),
                plan=plan,
                resources=(projected.get('apiReaderResources') or {}).get('resources'),
                authors=(projected.get('apiReaderAuthors') or {}).get('authors'),
            )
        workbench = publisher.build_verified_conference_workbench_bundle(
            projected, date,
            paper_id=projected['directPaperId'],
            publication=projected.get('conferencePublication'),
            reader_plan=plan, parsed=parsed,
            authors=(projected.get('apiReaderAuthors') or {}).get('authors'),
        )
        workbench_fm = publisher._researcher_workbench_frontmatter(workbench).rstrip()
        summary = presentation['summary']
        description = publisher.plain_title_for_publish(
            workbench.get('oneSentenceThesis') or one_sentence or title
        )
        scope_info = packet.get('scope') if isinstance(packet.get('scope'), dict) else {}
        scope_type = scope_info.get('type') if isinstance(scope_info.get('type'), str) else ''
        scope_key = scope_info.get('key') if isinstance(scope_info.get('key'), str) else ''
        aggregate_url = packet.get('aggregateUrl') if isinstance(packet.get('aggregateUrl'), str) else ''
        conf_match = re.match(r'^conference:([a-z0-9]+(?:-[a-z0-9]+)*):(\d{4}):', projected['directPaperId'])
        conf_key = scope_key if scope_type == 'conference' and scope_key else (
            f'{conf_match.group(1)}-{conf_match.group(2)}' if conf_match else ''
        )
        is_conference_scope = scope_type == 'conference' or (scope_type != 'daily' and bool(aggregate_url))
        categories = [f'{conf_key} 论文'] if (is_conference_scope and conf_key) else ['论文速递']

        frontmatter = [
            '---',
            f'title: "{publisher.yaml_title_for_publish(title)}"',
            f'date: {date}',
            'draft: false',
            f'description: {json.dumps(description, ensure_ascii=False)}',
            'hiddenInHomeList: true',
            f'tags: {json.dumps(tags, ensure_ascii=False)}',
            f'categories: {json.dumps(categories, ensure_ascii=False)}',
            'paper_digest_pipeline_owned: true',
            'paper_digest_page_type: paper',
            'paper_digest_source_kind: conference',
            *([f'paper_digest_conference_id: {json.dumps(conf_key, ensure_ascii=False)}'] if conf_key else []),
            f'paper_digest_paper_id: {json.dumps(projected["directPaperId"], ensure_ascii=False)}',
            f'paper_digest_direct_paper_id: {json.dumps(projected["directPaperId"], ensure_ascii=False)}',
            f'paper_digest_tags_contract: {json.dumps(tag_metadata["contract"])}',
        ]
        if 'schemaFingerprint' in tag_metadata and 'paper_digest_tags_schema_fingerprint:' not in workbench_fm:
            frontmatter.append(
                f'paper_digest_tags_schema_fingerprint: {json.dumps(tag_metadata["schemaFingerprint"])}'
            )
        frontmatter.extend([
            f'paper_digest_tags_selection_contract: {json.dumps(tag_metadata["selectionContract"])}',
            f'paper_digest_tags_registry_version: {json.dumps(tag_metadata["registryVersion"])}',
            f'paper_digest_tags_registry_sha256: {json.dumps(tag_metadata["registrySha256"])}',
            f'paper_digest_tags_concepts: {json.dumps(tag_metadata["concepts"], ensure_ascii=False, separators=(",", ":"), sort_keys=True)}',
            f'paper_digest_primary_method: {json.dumps(tag_metadata["primaryMethod"], ensure_ascii=False)}',
        ])
        if api_reader_payload:
            frontmatter.append(f'paper_digest_api_reader_contract: "{api_reader_payload["contract"]}"')
            if 'schemaFingerprint' in api_reader_payload:
                frontmatter.append(
                    f'paper_digest_api_reader_schema_fingerprint: "{api_reader_payload["schemaFingerprint"]}"'
                )
            frontmatter.extend([
                f'paper_digest_api_reader_article_sha256: "{api_reader_payload["articleSha256"]}"',
                f'paper_digest_api_reader_plan_sha256: "{api_reader_payload["planSha256"]}"',
            ])
            sb = api_reader_payload.get('sourceBindingProof')
            if isinstance(sb, dict):
                frontmatter.append(f'paper_digest_api_reader_source_binding_contract: "{sb["contract"]}"')
                if 'schemaFingerprint' in sb:
                    frontmatter.append(
                        f'paper_digest_api_reader_source_binding_schema_fingerprint: "{sb["schemaFingerprint"]}"'
                    )
                frontmatter.extend([
                    f'paper_digest_api_reader_source_bindings_sha256: "{sb["sha256"]}"',
                    f'paper_digest_api_reader_source_table_count: {sb["tableCount"]}',
                    f'paper_digest_api_reader_source_formula_count: {sb["formulaCount"]}',
                    f'paper_digest_api_reader_structured_artifacts_sha256: "{sb["structuredArtifactsSha256"]}"',
                ])
            ap = api_reader_payload.get('authorIdentityProof')
            rp = api_reader_payload.get('resourceIdentityProof')
            if isinstance(ap, dict) and isinstance(rp, dict):
                frontmatter.append(f'paper_digest_api_reader_author_identity_contract: "{ap["contract"]}"')
                if 'schemaFingerprint' in ap:
                    frontmatter.append(
                        f'paper_digest_api_reader_author_identity_schema_fingerprint: "{ap["schemaFingerprint"]}"'
                    )
                frontmatter.extend([
                    f'paper_digest_api_reader_author_identity_sha256: "{ap["sha256"]}"',
                    f'paper_digest_api_reader_author_count: {ap["count"]}',
                    f'paper_digest_api_reader_resource_identity_contract: "{rp["contract"]}"',
                ])
                if 'schemaFingerprint' in rp:
                    frontmatter.append(
                        f'paper_digest_api_reader_resource_identity_schema_fingerprint: "{rp["schemaFingerprint"]}"'
                    )
                frontmatter.extend([
                    f'paper_digest_api_reader_resource_identity_sha256: "{rp["sha256"]}"',
                    f'paper_digest_api_reader_resource_count: {rp["count"]}',
                ])
            if api_reader_payload.get('figurePersistence') == publisher.EPHEMERAL_FIGURE_PERSISTENCE_CONTRACT:
                frontmatter.append(
                    f'paper_digest_api_reader_figure_persistence: "{publisher.EPHEMERAL_FIGURE_PERSISTENCE_CONTRACT}"'
                )
            if publisher.reader_formats.is_integrated_contract(api_reader_payload['contract']):
                frontmatter.extend([
                    f'paper_digest_api_reader_decision_projection: "{publisher.API_READER_DECISION_PROJECTION_CONTRACT}"',
                    f'paper_digest_api_reader_decision_projection_schema_fingerprint: "{publisher.API_READER_DECISION_PROJECTION_SCHEMA_FINGERPRINT}"',
                ])
        scoring_stage = ((projected.get('analysisManifest') or {}).get('stages') or {}).get('scoringAudit') or {}
        if isinstance(scoring_stage.get('scoringContract'), str) and scoring_stage['scoringContract']:
            frontmatter.append(f'paper_digest_scoring_contract: "{scoring_stage["scoringContract"]}"')
        if isinstance(scoring_stage.get('scoringSchemaFingerprint'), str) and scoring_stage['scoringSchemaFingerprint']:
            frontmatter.append(
                f'paper_digest_scoring_schema_fingerprint: "{scoring_stage["scoringSchemaFingerprint"]}"'
            )
        rubric_version = parsed.get('scoringRubricVersion') or scoring_stage.get('rubricVersion')
        if isinstance(rubric_version, str) and rubric_version.strip():
            frontmatter.append(f'paper_digest_scoring_rubric_version: {json.dumps(rubric_version.strip())}')
        frontmatter.extend([
            workbench_fm,
            '---',
            '',
            f'# 📄 {publisher.markdown_title_for_publish(reader_title)}',
            '',
            f'> 英文题目：*{publisher.markdown_title_for_publish(title)}*',
            '',
            f'> 会议论文 ID：`{projected["directPaperId"]}`',
            '',
        ])
        frontmatter.extend([render_tag_hierarchy_markdown(
            tag_metadata, publisher._PAGE_TAG_CATALOG).rstrip(), ''])
        if score_line:
            frontmatter.extend([f'评分：{score_line}', ''])
        from paper_reader_presentation import public_score_band
        band = public_score_band(parsed, projected) if parsed.get('rankBucket') else None
        for label, field in (('分档', 'rankBucket'), ('文档类型', 'documentType')):
            value = str(parsed.get(field) or '').strip()
            if field == 'rankBucket' and band:
                label, value = '固定评分档', band
            if value:
                frontmatter.extend([f'{label}：{value}', ''])
        if presentation['authorBlock']:
            frontmatter.extend(['## 👥 作者与机构', '', presentation['authorBlock'], ''])
        if summary:
            frontmatter.extend(['## 📌 核心摘要', '', summary, ''])
        if presentation['resourceBlock']:
            frontmatter.extend(['## 🔗 开源与复现资源', '', presentation['resourceBlock'], ''])
        frontmatter.extend(['## 🧭 深度解读', '', article, ''])
        implementation_specs_block = publisher._render_api_reader_implementation_specs(plan)
        if implementation_specs_block:
            frontmatter.extend(['## ⚙️ 关键实现与复现规格', '', implementation_specs_block, ''])
        if presentation['scoringBlock']:
            frontmatter.extend(['## ⚖️ 评分明细', '', presentation['scoringBlock'], ''])
        if aggregate_url:
            if scope_type == 'daily':
                back_link = f'[← 返回 {date} 音频研究日报]({aggregate_url})'
            else:
                back_label = f'{conf_key} 论文汇总' if conf_key else '论文汇总'
                back_link = f'[← 返回 {back_label}]({aggregate_url})'
        elif scope_type == 'conference' and conf_key:
            back_link = f'[← 返回 {conf_key} 论文汇总]({publisher.BASE_PATH}/posts/{conf_key}/)'
        else:
            back_link = f'[← 返回 {date} 音频研究日报]({publisher.BASE_PATH}/posts/{date}/)'
        frontmatter.extend(['---', back_link, ''])
        return {
            'markdown': publisher.sanitize_markdown_for_publish('\n'.join(frontmatter)),
            'assets': [{'path': relative.as_posix(),
                        'base64': base64.b64encode(raw).decode('ascii')}
                       for relative, raw in workbench['sidecars'].items()],
        }
    # 评分、摘要和正文须重新从保存的分析正文解析，不能直接使用缓存 parsed。
    # 非直接生成分支随后按已核对的标签记录更新标签元数据。
    projected['parsed'] = publisher.parse_analysis(paper.get('analysis', ''))
    if not isinstance(projected['parsed'], dict):
        raise ValueError('无法将历史论文的分析正文解析为对象，不能据此生成页面。')
    if not direct:
        projected['parsed']['tags'] = labels
        projected['parsed']['primaryTaskTag'] = f'#{concepts[assignment["primaryTaskId"]]["preferredLabel"]["zh"]}'
        projected['parsed']['primaryMethodTag'] = f'#{concepts[assignment["primaryMethodId"]]["preferredLabel"]["zh"]}'
        projected['parsed']['tagValidation'] = {
            'valid': True,
            'errors': [],
            'registryVersion': assignment['registryVersion'],
            'registrySha256': assignment['registrySha256'],
            'primaryTaskId': assignment['primaryTaskId'],
            'primaryMethodId': assignment['primaryMethodId'],
            'conceptIds': ordered,
        }
    with publication_replay_scope(projected, packet.get('sourceText'), publisher=publisher):
        markdown, _ = publisher.generate_paper_page(projected, date, '论文速递', source_text=packet.get('sourceText'))
    assets = []
    with tempfile.TemporaryDirectory(prefix='historical-page-render-') as temporary:
        root = Path(temporary)
        publisher.prepare_api_reader_staged_assets([projected], root)
        publisher.prepare_researcher_workbench_staged_assets([projected], date, root)
        for filename in sorted(item for item in root.rglob('*') if item.is_file()):
            assets.append({'path': filename.relative_to(root).as_posix(),
                           'base64': base64.b64encode(filename.read_bytes()).decode('ascii')})
    return {'markdown': markdown, 'assets': assets}


def _read_regular_input_file(input_path):
    filename = Path(input_path)
    if not filename.is_absolute():
        raise ValueError('页面生成输入文件必须使用绝对路径。')
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    descriptor = os.open(filename, flags)
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ValueError('页面生成输入必须是普通文件。')
        with os.fdopen(descriptor, 'rb', closefd=False) as handle:
            raw = handle.read(MAX_PACKET_BYTES + 1)
    finally:
        os.close(descriptor)
    if len(raw) > MAX_PACKET_BYTES:
        raise ValueError('页面生成输入大小超过允许上限。')
    return raw


def read_packet_bytes(argv):
    if len(argv) == 1:
        raw = sys.stdin.buffer.read(MAX_PACKET_BYTES + 1)
    elif len(argv) == 3 and argv[1] == '--input-file':
        raw = _read_regular_input_file(argv[2])
    else:
        raise ValueError('请通过标准输入提供页面生成数据，或使用 --input-file 指定 JSON 文件的绝对路径。')
    if len(raw) > MAX_PACKET_BYTES:
        raise ValueError('页面生成输入大小超过允许上限。')
    return raw


def run_batch_worker(stdin_buf=None, stdout=None, *, max_line_bytes=None, preload=True):
    """常驻 NDJSON 渲染 Worker：一次导入 publish-to-blog，按行处理多篇渲染请求并保持逐字节一致。"""
    if preload:
        load_publish_to_blog()
    stdin_buf = sys.stdin.buffer if stdin_buf is None else stdin_buf
    stdout = sys.stdout if stdout is None else stdout
    line_limit = MAX_WORKER_LINE_BYTES if max_line_bytes is None else int(max_line_bytes)
    while True:
        raw_line = stdin_buf.readline(line_limit + 1)
        if not raw_line:
            break
        if len(raw_line) > line_limit:
            if not raw_line.endswith(b'\n'):
                while True:
                    discard = stdin_buf.readline(65536)
                    if not discard or discard.endswith(b'\n'):
                        break
            stdout.write(json.dumps({
                'id': None,
                'ok': False,
                'error': '页面生成输入大小超过允许上限。',
                'errorType': 'ValueError',
            }, ensure_ascii=False) + '\n')
            stdout.flush()
            continue
        stripped = raw_line.strip()
        if not stripped:
            continue
        req_id = None
        try:
            message = json.loads(stripped.decode('utf-8'))
            if not isinstance(message, dict):
                raise ValueError('batch worker 请求必须为 JSON 对象。')
            if message.get('cmd') == 'shutdown':
                stdout.write(json.dumps({'id': message.get('id'), 'ok': True, 'shutdown': True}, ensure_ascii=False) + '\n')
                stdout.flush()
                break
            req_id = message.get('id')
            if 'inputFile' in message:
                raw_packet = _read_regular_input_file(message['inputFile'])
                packet = json.loads(raw_packet.decode('utf-8'))
            elif 'packet' in message:
                packet = message['packet']
            else:
                raise ValueError('batch worker 请求必须包含 packet 或 inputFile。')
            with render_process_guard(render_budget_seconds(packet, 'history'), renderer=__file__):
                rendered = render_packet(packet)
            stdout.write(json.dumps({
                'id': req_id,
                'ok': True,
                'result': rendered,
            }, ensure_ascii=False) + '\n')
            stdout.flush()
        except (LocalReplayFailure, RenderDeadlineExceeded) as error:
            stdout.write(json.dumps({
                'id': req_id,
                'ok': False,
                'error': str(error),
                'errorType': type(error).__name__,
            }, ensure_ascii=False) + '\n')
            stdout.flush()
        except Exception as error:
            stdout.write(json.dumps({
                'id': req_id,
                'ok': False,
                'error': str(error),
                'errorType': type(error).__name__,
            }, ensure_ascii=False) + '\n')
            stdout.flush()


def main():
    require_external_runtime('historical-page-render.py')
    if len(sys.argv) == 2 and sys.argv[1] == '--batch-worker':
        run_batch_worker()
        return
    raw = read_packet_bytes(sys.argv)
    packet = json.loads(raw.decode('utf-8'))
    try:
        with render_process_guard(render_budget_seconds(packet, 'history'), renderer=__file__):
            rendered = render_packet(packet)
            sys.stdout.write(json.dumps(rendered, ensure_ascii=False))
    except (LocalReplayFailure, RenderDeadlineExceeded) as error:
        emit_replay_failure(error, __file__)
        raise SystemExit(1) from None


if __name__ == '__main__':
    main()
