'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const contract = require('../scripts/analysis-contract.js');
const coreSummaryFormat = require('../scripts/lib/core-summary-format.js');

const EXEC_HEADER = coreSummaryFormat.currentHeader();

const SOURCE_TABLE1_FMD = [
    'RESULTS We report results by claim rather than by experiment.',
    'Block Model Early Late Ratio Contr. p',
    '1 OpenAI 40.3 27.8 0.87 [0.67, 1.08] 15/24 0.006',
    '1 DeepSeek 87.4 64.3 0.73 [0.51, 1.02] 21/24 0.006',
    '2 OpenAI 35.0 32.9 1.08 [0.83, 1.36] 6/12 0.31',
    '2 DeepSeek 74.1 58.9 0.85 [0.53, 1.22] 10/12 0.088',
    'Table 1. C1 orbit-boundedness statistics. Early and Late are median step magnitudes in FMD units. Ratio gives the orbit-diameter ratio with 95% bootstrap confidence intervals.'
].join('\n');

const SOURCE_TABLE2_DRIFT = [
    'Pair Model Start Drift toward X p',
    'BF<->CC Block 5 Pooled X +100.6 [+73, +130] 1.6×10−5',
    'BF<->CC Block 5 Pooled Y −50.0 [−89, −11] 1.6×10−5',
    'BF<->CC Block 5 OpenAI X +118.1 [+82, +157] 0.002',
    'BF<->CC Block 5 DeepSeek Y −70.5 [−126, −12] 0.002',
    'Table 2. Path dependence. X denotes British Folk for BF<->CC and Classical for Cl.<->ChP. Values are median drift in FMD units with 95% bootstrap confidence intervals.'
].join('\n');

const SOURCE_TABLE3_LISTENING = [
    'Task Summary Agreement',
    'A C1: late-round target-likeness. Round 5 chosen in 213/272 trials (78.3%), p < 10−20. confirms',
    'E (ChP) C3: Chinese-style cross-model residue. DeepSeek chosen in 113/149 trials (75.8%), p < 10−10. confirms',
    'C C3: prompt-perception alignment. VCramer = 0.311; Chinese-Pop prompts matched in 63/168 (37.5%). confirms',
    'B Round-trip authenticity discrimination. Round 0 chosen in 236/280 (84.3%) overall. calibration',
    'Table 3. Single-column summary of listening-study task blocks and their agreement with geometric claims.'
].join('\n');

const FULL_QUANT_SOURCE = [
    SOURCE_TABLE1_FMD,
    'One application reduces the style margin toward the target in 79.1% of trajectories (median −69.9 units, one-sided Wilcoxon p = 6.4×10−13, rank-biserial r = −0.78).',
    'The format-matched round-trip baseline produces no such displacement (50.0%, median +0.1, p = 0.39, n = 24).',
    SOURCE_TABLE2_DRIFT,
    'Across 336 ratings (272 non-tied), 78.3% selected the later round, with a one-sided binomial test yielding p < 10−20.',
    SOURCE_TABLE3_LISTENING,
    'In Block 1, DeepSeek-V4-Pro FMD to Western Classical is 90.2 units higher (p = 1.19×10−6). OpenAI chosen in 24/159 trials (15.1%). Total 732 calls; 20 second clips; 42 listeners; temperature 0.7; 1,800 token cap; MAESTRO and POP909; 24×6 and 19×6.'
].join('\n\n');

function buildExecutiveSummary(p3) {
    return [
        '## 核心摘要',
        '',
        '**问题与瓶颈：** 输入为 20 秒 MIDI 片段，输出为转换到目标风格的 MIDI 片段，涉及音高、节奏、和声与乐句结构的多尺度层次依赖。现有符号音乐变换多按单次生成评测是否满足目标约束，忽视作曲中反复改写与重提示的真实工作流。这种单次视角无法回答重复应用是否进入有界循环吸引子、终点是否依赖起点与模型族，以及几何收缩是否等于听感上更像目标。',
        '',
        '**核心思路与方法架构：** 本文不训练新生成器，而是把重复风格迁移形式化为离散动力系统并构造几何加感知双探针诊断长期行为。沿一条 20 秒源片段追踪，先经编码器将 MIDI 转为紧凑文本，再填入目标风格固定模板并以温度 0.7 与 1,800 token 上限送入参数冻结的 gpt-5.4-mini 与 DeepSeek-V4-Pro，最后解码回 MIDI 作为下一轮输入。每轮输出映射到 CLaMP2 嵌入空间，以单样本 Fréchet 音乐距离度量收缩、起点依赖与模型族偏移，并辅以 42 名听众的听测校验与无指令往返基线对照。两模型均零样本冻结使用，全程为离线整段推理，无参数更新，借配对初始窗口隔离源曲目变异。',
        '',
        `**关键实验与核心代价：** ${p3}`,
        '',
        '**适用边界与深读导览：** 结论成立前提是单一紧凑文本编码、固定指令模板、两种闭源模型、20 秒窗口、CLaMP2 几何与渲染音频，未覆盖其他编码、提示策略、开放权重模型族与文化均衡听众池，也未验证交互式创作与部署时延。几何吸引子与听众感知吸引子在西方古典方向可能指向相反。深读时可核查起点距离如何调节路径依赖与模型族偏移，以及几何与听感背离背后的渲染与听众图式因素。',
        '',
        '## 方法概述和架构',
        '占位正文。'
    ].join('\n');
}

function runPythonVerifier(body, sourceText) {
    const repoRoot = path.resolve(__dirname, '..');
    const pythonCandidates = [
        path.join(repoRoot, '.venv', 'bin', 'python'),
        '/Users/francis7999/code/github_repos/audio-research-workbench/.venv/bin/python',
        'python3'
    ];
    const pythonBin = pythonCandidates.find(candidate => {
        if (candidate === 'python3') return true;
        try {
            return require('fs').existsSync(candidate);
        } catch {
            return false;
        }
    });
    const script = [
        'import json, sys',
        'sys.path.insert(0, sys.argv[1])',
        'import blog_core_summary_verifier as v',
        'payload = json.loads(sys.stdin.read())',
        'issue = v._detailed_core_summary_semantic_issue(payload["body"], source_text=payload["source"], summary_header=payload["header"])',
        'print(json.dumps({"issue": issue}, ensure_ascii=False))'
    ].join('\n');
    const res = spawnSync(pythonBin, ['-c', script, path.join(repoRoot, 'scripts')], {
        input: JSON.stringify({ body, source: sourceText, header: EXEC_HEADER }),
        encoding: 'utf8'
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout.trim()).issue;
}

test('classifySourceQuantitativeEvidence recognizes FMD statistics, drift, listening-study tables and statistical tests', () => {
    assert.equal(contract.classifySourceQuantitativeEvidence(SOURCE_TABLE1_FMD), true);
    assert.equal(contract.classifySourceQuantitativeEvidence(SOURCE_TABLE2_DRIFT), true);
    assert.equal(contract.classifySourceQuantitativeEvidence(SOURCE_TABLE3_LISTENING), true);
    assert.equal(
        contract.classifySourceQuantitativeEvidence(
            'One application reduces the style margin toward the target in 79.1% of trajectories (median −69.9 units, one-sided Wilcoxon p = 6.4×10−13, rank-biserial r = −0.78).'
        ),
        true
    );
    assert.equal(
        contract.classifySourceQuantitativeEvidence(
            'Across 336 ratings (272 non-tied), 78.3% selected the later round, with a one-sided binomial test yielding p < 10−20.'
        ),
        true
    );
    assert.equal(
        contract.classifySourceQuantitativeEvidence(
            "The association between prompted style and perceived label is significant (p < 10−18), with Cramer's V = 0.311 and a diagonal match rate of 45%."
        ),
        true
    );
    assert.equal(
        contract.classifySourceQuantitativeEvidence([
            'Method mAP↑ MAP',
            'Baseline 0.412 0.405',
            'Ours 0.538 0.529',
            'Table 1. Retrieval evaluation results on the test split.'
        ].join('\n')),
        true
    );
});

test('classifySourceQuantitativeEvidence stays false for qualitative, dataset-stats-only, hypothetical, quoted and prior-work texts', () => {
    const nonQuantitativeSources = [
        'This position paper reflects on cultural framing in music AI research and outlines qualitative interview themes with composers across three workshops.',
        [
            'Split Files Hours AvgLen',
            'Train 120 12.4 3.72',
            'Valid 30 3.1 3.55',
            'Test 45 4.8 3.61',
            'Table 1. Dataset statistics summarizing corpus duration and clip counts.'
        ].join('\n'),
        // ismir2026-198 (OudTabs) regression: descriptive corpora/per-source statistics table
        // with lowercase English "map" in surrounding prose must NOT trigger mAP metric header.
        [
            'We treat the oud fingerboard as a concrete map of pitch across heterogeneous symbolic corpora.',
            'Source Pieces Hours AvgLen Ratio',
            'SymbTr 2,987 148.2 3.14 0.81',
            'Radif 229 19.5 5.11 0.06',
            'IRMA 145 12.4 5.13 0.04',
            'Table 1. Source corpora and per-source statistics unified into the OudTabs release.',
            'Section 3.4 explains how each tradition preserves its native pitch system without flattening.'
        ].join('\n'),
        // Independent check: lowercase English words (map/clap/fad/rouge) near a generic statistics table
        // must NOT match case-sensitive metric acronyms (mAP/CLAP/FAD/ROUGE).
        [
            'Musicians clap along and follow a tonal map without any passing fad or rouge label.',
            'Group A 1.25 2.50 3.75 4.10',
            'Table 1. Overview statistics of workshop sessions.'
        ].join('\n'),
        // Independent check: per-source / corpora statistics caption stays excluded even when an uppercase
        // acronym appears in adjacent prose.
        [
            'Unlike prior CLAP retrieval benchmarks, this release only documents corpus metadata.',
            'Corpus A 1.25 2.50 3.75 4.10',
            'Table 1. Source corpora and per-source statistics unified into the release.'
        ].join('\n'),
        [
            'Previous work: Table 1. C1 orbit-boundedness statistics.',
            'Early and Late are median step magnitudes in FMD units.',
            'OpenAI 40.3 27.8 0.87 0.006 DeepSeek 87.4 64.3 0.73 0.006'
        ].join('\n'),
        [
            'Table 1. Hypothetical FMD evaluation statistics for planned future trials.',
            'FMD 40.3 27.8 87.4 64.3'
        ].join('\n'),
        'If a future Wilcoxon signed-rank test yields p < 0.001 on 78.3% of trajectories, we would expect contraction.',
        'Prior work reported 78.3% preference with a one-sided binomial test (p < 10−20).',
        '"Across 336 ratings, 78.3% selected the later round, with a one-sided binomial test yielding p < 10−20."',
        'A one-sided binomial test was not performed on the 78.3% subset (p < 0.05 threshold).'
    ];
    for (const sourceText of nonQuantitativeSources) {
        assert.equal(contract.classifySourceQuantitativeEvidence(sourceText), false, sourceText);
    }
});

test('real FMD/orbit-diameter/listening-test executive abstracts pass both Node and Python, while false unavailable claim is rejected', () => {
    const p3FmdDecrease = '在 Western Classical 与 Chinese Pop 等语料的三组循环共 732 次生成调用中，单次操作检验显示 79.1% 轨迹风格边际向目标减小，中位变化为 -69.9 个 FMD 单位，单侧 Wilcoxon 检验 p = 6.4×10−13，而无指令往返基线为 50.0% 与中位 +0.1 个单位 p = 0.39。在 Block 1 紧密对循环中，gpt-5.4-mini 轨道直径比为 0.87，DeepSeek-V4-Pro 为 0.73，步长衰减检验 p 均为 0.006。在听测任务 A 中第 5 轮被选占 213/272 个非平局试次即 78.3%，单侧二项检验 p < 10−20。主要代价是 DeepSeek 单步幅度约为 OpenAI 两倍，总计 732 次调用均为免训练推理耗费，未披露部署时延。';
    const mdFmd = buildExecutiveSummary(p3FmdDecrease);
    assert.equal(contract.validateCoreSummarySemanticContract(mdFmd, { sourceText: FULL_QUANT_SOURCE, summaryHeader: EXEC_HEADER }), null);
    assert.equal(runPythonVerifier(mdFmd.replace(/^## 核心摘要\n+/, '').replace(/\n## 方法概述和架构[\s\S]*$/, ''), FULL_QUANT_SOURCE), null);

    const p3OrbitRatio = '在 Block 1 西方古典与中国流行循环、MAESTRO 与 POP909 来源的 24×6 条件下，轨道直径比 gpt-5.4-mini 为 0.87，DeepSeek-V4-Pro 为 0.73，早期到晚期步长中值分别从 40.3 变为 27.8 和从 87.4 变为 64.3，配对检验 p 均为 0.006，表明后期轨道占据更小的风格空间。在 Block 5 跨文化循环的 19×6 条件下，起点漂移中值分别为 +100.6 与 -50.0，Mann-Whitney 检验 p 为 1.6×10−5。在听测任务 A 中第 5 轮被选 213/272 试次占 78.3%，单侧二项检验 p < 10−20。代价方面 DeepSeek 中值步长约为 OpenAI 两倍，总计 732 次生成调用均为免训练推理耗费，而西方古典方向 OpenAI 仅被选 24/159 试次占 15.1%，未披露部署时延。';
    const mdOrbit = buildExecutiveSummary(p3OrbitRatio);
    assert.equal(contract.validateCoreSummarySemanticContract(mdOrbit, { sourceText: FULL_QUANT_SOURCE, summaryHeader: EXEC_HEADER }), null);
    assert.equal(runPythonVerifier(mdOrbit.replace(/^## 核心摘要\n+/, '').replace(/\n## 方法概述和架构[\s\S]*$/, ''), FULL_QUANT_SOURCE), null);

    const p3FalseUnavailable = '在 Western Classical 与 Chinese Pop 的三组循环中，原文未提供可核对的关键定量结果，仅描述了迭代迁移现象与 732 次生成调用的免训练推理耗费，未披露硬件与部署时延。';
    const mdFalseUnavailable = buildExecutiveSummary(p3FalseUnavailable);
    const unavailableIssue = contract.validateCoreSummarySemanticContract(mdFalseUnavailable, {
        sourceText: FULL_QUANT_SOURCE,
        summaryHeader: EXEC_HEADER
    });
    assert.match(String(unavailableIssue), /已有证据包含关键定量结果/);
});

test('negative contract checks reject FMD model-name alias, hypothetical FMD, and operational 变为 transitions', () => {
    const p3ModelAliasOnly = '在 Block 1 条件下，FMD 模型将输入层数从 16 层变为 32 层，如果后续实验继续迭代，预计结果可能减小，总计 732 次生成调用均为免训练推理耗费，未披露部署时延。';
    const mdAlias = buildExecutiveSummary(p3ModelAliasOnly);
    const issueAlias = contract.validateCoreSummarySemanticContract(mdAlias, {
        sourceText: FULL_QUANT_SOURCE + '\n16 layers to 32 layers.',
        summaryHeader: EXEC_HEADER
    });
    assert.match(String(issueAlias), /已有证据包含关键定量结果/);
    assert.match(String(issueAlias), /含数值的句子还须逐句核对：第\d+句缺少/);
    const pyIssueAlias = runPythonVerifier(
        mdAlias.replace(/^## 核心摘要\n+/, '').replace(/\n## 方法概述和架构[\s\S]*$/, ''),
        FULL_QUANT_SOURCE + '\n16 layers to 32 layers.'
    );
    assert.match(String(pyIssueAlias), /缺少完整关键定量结果/);

    const p3EqualTransition = '在 Block 1 条件下，轨道直径比保持不变，数值从 0.87 变为 0.87，没有进一步实验对比，总计 732 次生成调用均为免训练推理耗费，未披露部署时延。';
    const mdEqual = buildExecutiveSummary(p3EqualTransition);
    const issueEqual = contract.validateCoreSummarySemanticContract(mdEqual, {
        sourceText: FULL_QUANT_SOURCE,
        summaryHeader: EXEC_HEADER
    });
    assert.match(String(issueEqual), /已有证据包含关键定量结果/);

    const qualitativeSource = 'This qualitative essay discusses iterative symbolic composition workflows across 20 second clips and 1,800 token templates with temperature 0.7 and 42 participants, without reporting quantitative evaluation metrics.';
    const p3MissingUnavailable = '在音乐创作工作流讨论中，作者分析了 20 秒片段与多轮改写的交互现象，总计流程不涉及模型训练，未披露训练、推理或部署成本。';
    const mdQualMissing = buildExecutiveSummary(p3MissingUnavailable);
    const qualIssue = contract.validateCoreSummarySemanticContract(mdQualMissing, {
        sourceText: qualitativeSource,
        summaryHeader: EXEC_HEADER
    });
    assert.match(String(qualIssue), /原文未提供可核对的关键定量结果/);
});

test('observed trial proportions and descriptive interaction counts count as source quantitative evidence', () => {
    assert.equal(contract.classifySourceQuantitativeEvidence(
        'In a two-week deployment, eight teams conducted 78 annotated adversarial assistant trials across four embodiments.\n'
        + 'Testers elicited constraint violations in 70.5% (55/78) of trials, spanning task integrity and authorization.'), true);
    assert.equal(contract.classifySourceQuantitativeEvidence(
        'In 25 of the 57 sessions with edit requests, at least one requested edit was retained.\n'
        + 'The conversational agent exchanged 1,779 conversational turns across participants.'), true);
});

test('hypothetical, planned or inconsistent count statements do not count as observed evidence', () => {
    assert.equal(contract.classifySourceQuantitativeEvidence(
        'A hypothetical future study might report constraint violations in 70.5% (55/78) of trials.'), false);
    assert.equal(contract.classifySourceQuantitativeEvidence(
        'If we assume the conversational agent exchanged 1,779 conversational turns, the simulation is illustrative.'), false);
    assert.equal(contract.classifySourceQuantitativeEvidence(
        'The planned study expects 80% (55/78) of trials.'), false);
});
