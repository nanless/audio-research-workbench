#!/usr/bin/env python3
"""Shared Studio Monograph 2.0 aggregate page helpers across Daily / Conference / History.

Unifies resource badge formatting (`code || reproduction`), score tier classification,
and spotlight leaderboard row formatting so aggregate pages never drift across workflows.
"""

from __future__ import annotations

if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('aggregate_page_renderer.py')
    raise SystemExit('此模块只供汇总页渲染脚本导入。')


import math


def resolve_resource_badges(*, has_code=False, has_reproduction=False, has_demo=False, has_weights=False):
    """Unified resource badge classification: `code || reproduction` both qualify as open-source code."""
    badges = []
    if bool(has_code) or bool(has_reproduction):
        badges.append('开源代码')
    if bool(has_weights):
        badges.append('权重')
    if bool(has_demo):
        badges.append('Demo')
    return badges


def _coerce_finite_score(score):
    if isinstance(score, bool) or score is None:
        return None
    try:
        numeric = float(score)
    except (TypeError, ValueError):
        return None
    return numeric if math.isfinite(numeric) else None


def classify_score_tier(score):
    """Classify numeric 0-10 score into Studio Monograph 2.0 public display band."""
    numeric = _coerce_finite_score(score)
    if numeric is None:
        return '待核验'
    if numeric >= 8.5:
        return '重点精读'
    if numeric >= 7.5:
        return '推荐阅读'
    if numeric >= 6.5:
        return '选读参考'
    return '快速浏览'


def format_aggregate_spotlight_row(
    rank,
    title,
    url,
    score,
    *,
    primary_method='',
    has_code=False,
    has_reproduction=False,
    has_demo=False,
    has_weights=False,
):
    """Format a deterministic Markdown table row for Studio Monograph 2.0 aggregate leaderboards."""
    rank_badge = {1: '🥇', 2: '🥈', 3: '🥉'}.get(rank, str(rank))
    safe_title = str(title or '').replace('|', '\\|').strip()
    safe_method = str(primary_method or '—').replace('|', '\\|').strip() or '—'
    badges = resolve_resource_badges(
        has_code=has_code,
        has_reproduction=has_reproduction,
        has_demo=has_demo,
        has_weights=has_weights,
    )
    badge_text = ' · '.join(badges) if badges else '—'
    numeric = _coerce_finite_score(score)
    score_text = f'{numeric:.2f}' if numeric is not None else '—'
    tier = classify_score_tier(numeric)
    return f'| {rank_badge} | [{safe_title}]({url}) | {score_text}（{tier}） | {safe_method} | {badge_text} |'


__all__ = [
    'resolve_resource_badges',
    'classify_score_tier',
    'format_aggregate_spotlight_row',
]
