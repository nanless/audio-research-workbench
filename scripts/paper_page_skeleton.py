#!/usr/bin/env python3
"""Shared Studio Monograph 2.0 single-paper frontmatter & display sanitization helpers.

Used across Daily, Conference (`conference-page-render.py`), and History (`historical-page-render.py`)
so scoring rubric metadata and KaTeX/Markdown sanitization stay 100% aligned without duplicating logic.
"""

from __future__ import annotations

if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('paper_page_skeleton.py')
    raise SystemExit('此模块只供博客单篇渲染脚本导入。')

import json


def render_scoring_rubric_frontmatter_lines(scoring_stage, parsed=None):
    """Emit canonical scoring contract, schema fingerprint, and rubric version YAML lines."""
    stage = scoring_stage if isinstance(scoring_stage, dict) else {}
    parsed_dict = parsed if isinstance(parsed, dict) else {}
    lines = []
    contract = stage.get('scoringContract')
    if isinstance(contract, str) and contract:
        lines.append(f'paper_digest_scoring_contract: "{contract}"')
    schema_fp = stage.get('scoringSchemaFingerprint')
    if isinstance(schema_fp, str) and schema_fp:
        lines.append(f'paper_digest_scoring_schema_fingerprint: "{schema_fp}"')
    rubric_version = parsed_dict.get('scoringRubricVersion') or stage.get('rubricVersion')
    if isinstance(rubric_version, str) and rubric_version.strip():
        lines.append(f'paper_digest_scoring_rubric_version: {json.dumps(rubric_version.strip())}')
    return lines


def sanitize_rendered_body_for_publish(markdown, publisher):
    """Run unified KaTeX command projection (frontmatter/code-safe) + publish Markdown sanitization."""
    text = str(markdown or '')
    if hasattr(publisher, 'sanitize_katex_unsupported_commands'):
        text = publisher.sanitize_katex_unsupported_commands(text)
    if hasattr(publisher, 'sanitize_markdown_for_publish'):
        text = publisher.sanitize_markdown_for_publish(text)
    return text


__all__ = [
    'render_scoring_rubric_frontmatter_lines',
    'sanitize_rendered_body_for_publish',
]
