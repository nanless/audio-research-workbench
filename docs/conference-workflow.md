# 会议论文的来源获取、分析与发布

官方会议线与日更、历史更新三条流程保持齐平维护，从官方目录和 PDF 开始，完成筛选后使用统一的 `process` 入口，再生成、审查和发布博客。分析、Reader、评分、标签及发布展示共享日更实现；官方 PDF 的身份与能力核验保留会议适配。已有博客的批量更新使用历史流程，保留已有 URL。

标签统一使用新版400项九维词表：单篇及汇总成员只呈现实际选项及祖先路径，父级不算直接命中，总目录保持完整。生成和审查/推送须核验站点已有本批SHA的双份原快照，缺失先完成受控词表同步，不能借会议图片或sidecar通道写入未审目录资产；见[统一标签规则](tag-display-policy.md#三条流程共用的目录与呈现)。

## 工作区与入口选择

运行前先核对目录和工作区角色，所有项目脚本均须在沙箱外执行：

```bash
pwd
npm run workspace:role -- status
```

| 任务 | 工作区与入口 |
|---|---|
| 获取、筛选和处理新会议（2025/2026/2027+ 各届） | 已绑定 `daily` 的工作区目录，使用 `conference:*`。 |
| 重写和发布历史会议页面，保留已有 URL 和任务页 | 当前目录，使用[全历史重写](history-rewrite.md)及[历史直接发布](history-direct-publication.md)。 |

新会议的 npm 包装入口会设置并校验所需运行模式；不要自行伪造 `AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE` 或跳过角色检查。旧历史工作区已废弃；日更、会议和历史任务不能同时生成、审查、推送同一博客，或修改同一远端 `main`，执行者负责错峰。命令示例中的 `UUID`、`NAME.json`、`C.json` 等是占位符，执行前须替换为对应入口接受的真实任务 ID 和安全文件名。

```text
官方目录与逐篇 PDF
  → 已核验的 discovery catalog/report
  → 全集 PDF 摘要证据
  → 每会独立配置和 LLM 筛选
  → conference:process：提取、导入、分析、评分、解读和页面暂存
  → conference:publish：generate → review → push → verify
```

本页把一次完整会议处理记为 `process`，把每篇论文实际执行的分析记为子运行。恢复时的“父稿”是修改前保存的原稿；Reader-only 表示只刷新面向读者的解读长文，保护该路径规定的主分析、核心摘要、评分和标签。“暂存”是保存待发布页面；“采纳”是核验后把新稿设为当前正式记录，都不等于已发布。

后文的冷核，是重新打开保存的来源、稿件及凭证，执行同一组检查；重放则按原请求、响应和处理规则重新构建结果。它们不能仅靠 JSON 自报通过。“闭合”要求相关材料的来源、字节 SHA、父子身份及数量关系全部对应；具体需要哪些材料，仍以各条条件为准。

会议来源与 arXiv 日更不同，分析仍复用 `analysis-engine.js`、正式分析的 13 个解析标题（含 `700–1,400` 汉字全景导读 `核心摘要`）、`type-aware` 类型感知八维评分（旧 `type-aware-v2`/`type-aware-v1` 归档保持冷核兼容）、400 项九维标签词表、`structured-pipeline` 契约的 `beginner-researcher` 解读及 `api-reader-source-bindings` 来源核验；两者分别按登记的结构指纹核对。所有模型阶段同步启用按阶段分级推理（`PD_TIERED_REASONING_EFFORT=1`）与阶段稳定前缀缓存键（`PD_OPENAI_RESPONSES_PROMPT_CACHE_KEY=1`）。单篇页面经 9 步 Reader 显示归一化与 `_nest_reader_headings` 层级嵌套，和 `reader-facing-page` 会议汇总一起按 **Studio Monograph 2.0** 样式呈现，包含中英文题目、分档、文档类型、评分、作者机构、资源状态及官方记录和 PDF 链接，不能沿用旧标签或另造会议标签。旧的 `structured-pipeline-v5`、`beginner-researcher-v3`、`api-reader-source-bindings-v4` 和 `reader-facing-v3` 头只用于读取原记录。

会议汇总只读取已通过来源、解读和分类检查的单篇结果，不再让模型总结整批，因此不会为了汇总重复生成每篇深度解读。队列入口只协调已筛选会议的处理和发布，不负责获取或筛选。

若多个官方会议记录绑定的封存 PDF 字节完全相同，汇总分别显示论文数、会议记录数和单篇链接数。论文列表按原排名选出一个会议记录展开解读，其他记录的单篇、官方记录和 PDF 链接放在同一节。成员清单及评分、方向、标签、资源统计继续覆盖全部原会议记录。

会议单篇与日更共用作者、资源、评分说明及研究工作区的展示和导出实现。引用 JSON、BibTeX、RIS 与研究上下文四份文件进入博客仓库，实际论文图仍进入图片仓库。

会议导出只写真实会议身份和原全文 SHA；缺少独立摘要或公开来源地址时明确记录不可得，不填造 arXiv ID、摘要、链接或作者。生成、审查与发布会从已核验分析重建并逐字比较四文件，上线核验还要求四个正式地址的实际字节与已审 SHA 一致。

## 按当前状态选择下一步

| 当前状态 | 做什么 | 正常结果 |
|---|---|---|
| 还没有来源 | [获取官方目录和 PDF](#获取官方目录和-pdf)，再 discovery | 官方目录、逐篇 PDF 与可重验回执 |
| 来源已核验，尚未筛选 | [提取摘要证据](#筛选前提取摘要证据)，再[配置并执行筛选](#配置与执行会议筛选) | 全集证据与完整入选集合 |
| 筛选 complete | [统一处理](#新会议统一处理与暂存) | 全成员完成凭证、私有单篇与汇总 |
| process 完成，尚未发布 | [生成、审查、推送与验收](#新会议独立发布与线上核验) | 精确发布记录与线上核验 |
| 已有进度或旧完整稿 | [恢复与迁移](#已有完整会议只更新页面) | 保留原来源、次数和费用继续处理 |
| 原 process 已经发布 | 使用[历史流程](#与全历史重写的衔接)维护既有 URL | 不覆盖原不可变发布记录 |

每步使用实际返回的文件名和 ID。示例展示参数关系，不构成新的分析额度、来源升级或视觉授权。

## 获取官方目录和 PDF

当前实现通过两个隔离模块支持 **48 个官方会议提供方**（基础提供方模块保持逐字节冻结以保全历史冷重放，新增会议一律接入扩展提供方伴生模块）：

| 模块与类别 | 来源代号 |
|---|---|
| 基础提供方 · 语音、音频和音乐（10 项，`official-conference-acquisition.js`） | `odyssey-2026`、`chime-2026`、`jep-2026`、`speechprosody-2026`、`interspeech-2026`、`iwslt-2026`、`eusipco-2026`、`nime-2026`、`dafx-2026`、`icmc-2026`。 |
| 基础提供方 · AI、机器学习、视觉和语言（6 项，`official-conference-acquisition.js`） | `aaai-2026`（OJS 第 40 卷）、`aistats-2026`（PMLR v300）、`uai-2026`（PMLR v337）、`cvpr-2026`（CVF 主会）、`acl-2026`、`eacl-2026`。 |
| 扩展提供方 · 垂直音频、语音和音乐（19 项，`official-conference-acquisition-extended.js`） | `dcase-2026`（DCASE HTML）、`smc-2026`（Zenodo REST API v1）、`avsp-2026`/`mlcslm-2026`/`wochat-2026`/`dc-2026`（ISCA HTML）、`sigdial-2026`/`iwsds-2026`/`sigul-2026`/`speakable-2026`/`salma-2026`/`impactspeech-2026`/`nlp4musa-2026`/`trustaudio-2026`（ACL Anthology HTML）、`audio-aaai-2026`（PMLR v312）、`ismir-2026`（ISMIR 程序 JSON）、`waspaa-2025`/`asru-2025`/`slt-2026`（IEEE 本地 `proceedings.json` 清单与 PDF 封存）。 |
| 扩展提供方 · 通用 AI、NLP、CV 与多媒体（13 项，`official-conference-acquisition-extended.js`） | `emnlp-2026`/`aacl-2026`/`lrec-2026`/`conll-2026`/`starsem-2026`（ACL Anthology HTML，多卷并发抓取）、`eccv-2026`（ECCV 虚拟会议 JSON）、`wacv-2026`（CVF HTML）、`ijcai-2026`（IJCAI HTML）、`neurips-2025`（`proceedings.neurips.cc` HTML）、`neurips-2026`（OpenReview 本地 `proceedings.json` 清单与 PDF 封存）、`icme-2026`（IEEE 本地清单）、`acmmm-2026`/`icmr-2026`（ACM DL 本地清单）。 |

筛选阶段对核心音频会议家族支持动态年份匹配（`2025+`）：`scripts/lib/conference-filter.js` 中的 `CORE_AUDIO_CONFERENCE_FAMILY_LABELS` 覆盖 `asru`、`audio-aaai`、`avsp`、`chime`、`dafx`、`dc`、`dcase`、`icmc`、`impactspeech`、`interspeech`、`ismir`、`iwsds`、`iwslt`、`jep`、`mlcslm`、`nime`、`nlp4musa`、`odyssey`、`salma`、`sigdial`、`sigul`、`slt`、`smc`、`speakable`、`speechprosody`、`trustaudio`、`waspaa`、`wochat` 共 28 个家族，任意 2025 年及之后的同族会议（如 `interspeech-2027`、`slt-2026`、`ismir-2027`）自动识别为核心音频会议并放行摘要不足项给 LLM，无需重复硬编码年份；非核心综合会议同时叠加与日更共用的 `daily-filter-prefilter.js` 高召回预筛层。

ACL/EACL 只纳入主会 `long`、`short` 和 `findings`，排除卷首、全集 PDF、workshop 和非论文演讲；Odyssey keynote 摘要页也不作为单篇论文。CHiME、JEP、Speech Prosody 和 Interspeech 使用各自官方 ISCA Archive 目录。

ICMC 2026 只有一份合并论文集 PDF。程序先保存原 PDF，再按官方目录大纲的物理页范围切成单篇，生成页码对应表和绑定原始 PDF SHA 的回执；该切片路径实际串行执行。不能从源 PDF 恢复的页面或结构保留为证据状态，不用猜测的题目、表格或公式补齐。

AAAI 第 40 卷分为 48 个独立 OJS issue，`/issue/current` 只代表其中一期。目录获取只接受代码固定的 48 个官方 URL，每期保存 `responses/issues/issue-NN-OJSID.html` 及响应回执。48 对记录全部可重验、标题与卷期相符且官方 article ID 跨期唯一，才输出聚合 `metadata.json` 和目录回执。中断后重跑可恢复完整的期刊响应与回执对，单期不能充当全集。

来源固定写入 `data/runtime/official-conference-acquisitions/<provider>/`，不接受任意输出根。目录、PDF 和回执使用私有权限，官方 URL、响应、字节数及 SHA-256 必须对应：

```bash
npm run conference:acquire -- catalog \
  --provider iwslt-2026 --conference-id iwslt-2026 --year 2026 --apply
npm run conference:acquire -- download \
  --provider iwslt-2026 --conference-id iwslt-2026 --year 2026 --apply --concurrency 4 --retries 3
npm run conference:acquire -- verify \
  --provider iwslt-2026 --conference-id iwslt-2026 --year 2026
```

`catalog` 和 `download` 须显式选择 `--dry-run` 或 `--apply`；`status` 和 `verify` 不接受这两个模式参数。`--provider`、`--conference-id` 和 `--year` 必须与固定来源身份一致。

下载默认并发 1、网络重试 0；基础冻结提供方可显式设置 `--concurrency 1..5`，扩展提供方支持 `--concurrency 1..16`，两者均支持 `--retries 0..5`；这些参数及 `--limit` 只用于 `download`。重试限于 socket、超时、HTTP 429 和 5xx，保持同一官方 URL。

任一下载失败后停止领取新论文，等待已经开始的下载任务结束，再返回失败；已成功保存的文件仍保留。重跑同一命令会重验完整 PDF/回执对并补缺项；有回执却缺 PDF 时仍须停止，不能据回执假装文件存在。

目录响应接受 HTML 和 XHTML；重新读取并核验已封存目录响应时，采用相同的类型要求。目录、PDF 和凭证均先完整写入临时文件，再以不可覆盖的方式保存到正式路径。普通写入失败不会留下半截正式文件。

`status` 计算已下载数量前，也会逐篇核对 PDF 与凭证字节；损坏文件不会被计为完成。`status` 和 `verify` 始终只读。若进程在正式文件已完整保存、临时硬链接尚未移除时中断，重新执行对应 `catalog --apply` 或 `download --apply` 会先核验文件身份并回收同机已退出写者的临时硬链接，再重验完整来源与凭证。

若进程在正式文件保存前被强制终止，可能只留下临时文件。程序保留该文件并报告准确路径；先核验写入进程已经退出、文件确属本次中断及正式凭证状态，再单独清理并续跑。不要批量删除未知文件，也不能把这类中断描述为已经自动恢复。

完成下载后再做 discovery。`--pdf-root` 指向 provider 根，而不是 `pdfs/` 子目录，因为 metadata 中的 `pdfFile` 是 `pdfs/<official-id>.pdf`：

```bash
npm run conference:discover -- --apply \
  --adapter official-proceedings --conference-id iwslt-2026 --year 2026 \
  --metadata "$PWD/data/runtime/official-conference-acquisitions/iwslt-2026/metadata.json" \
  --pdf-root "$PWD/data/runtime/official-conference-acquisitions/iwslt-2026" \
  --acquisition-root "$PWD/data/runtime/official-conference-acquisitions/iwslt-2026" \
  --candidate-output iwslt-2026.json --report-output iwslt-2026-report.json
```

目录和文件哈希一致只证明程序能够重验来源，不能代替人工读论文或判断模型结论是否正确。

## 筛选前提取摘要证据

筛选前必须完成离线 PDF 摘要证据批次。程序认证 discovery catalog/report，把每篇唯一 `exact` PDF 安全复制到隔离目录，生成绑定原始记录的对应文件，再使用固定 PyMuPDF 提取器。`conference-abstract-locator` 及其结构指纹只取前两页中唯一、且有明确结束标题的 Abstract 原文，不总结、不调用模型，也不作入选决定。

摘要缺失、歧义或过短记为不可用；提取器失败则阻止继续，不能自动排除这篇论文。命令如下：

```bash
npm run conference:evidence -- plan \
  --catalog iwslt-2026.json --report iwslt-2026-report.json \
  --run 00000000-0000-4000-8000-000000000001
npm run conference:evidence -- apply \
  --catalog iwslt-2026.json --report iwslt-2026-report.json \
  --run 00000000-0000-4000-8000-000000000001 --limit 10
npm run conference:evidence -- status \
  --catalog iwslt-2026.json --report iwslt-2026-report.json \
  --run 00000000-0000-4000-8000-000000000001
npm run conference:evidence -- verify \
  --catalog iwslt-2026.json --report iwslt-2026-report.json \
  --run 00000000-0000-4000-8000-000000000001 --limit 10
```

普通 `apply` 默认处理 1 篇，`--limit` 范围 1–500。确认全集并准备一次处理时，须同时提供 `--all --expected-total N`，其中 `N` 精确等于认证目录的成员总数，否则在创建或推进运行前拒绝。`--all` 仅供 `apply`，不能与 `--limit` 共用。39 是示例会议的数量，不能照搬到其他目录：

```bash
npm run conference:evidence -- apply \
  --catalog iwslt-2026.json --report iwslt-2026-report.json \
  --run 00000000-0000-4000-8000-000000000001 \
  --all --expected-total 39 --concurrency 3
```

这样既避免误启动数万篇任务，也减少小批次恢复时反复扫描已有回执的本地开销。状态保存在 `data/runtime/conference-filter-evidence-runs/<runId>/`。恢复先重验已完成成员的回执、摘要定位结果、文本及解析证据 SHA。半成品、提取器错误或字节变化都会停止，不能改成排除决定。

`apply` 的 `--concurrency` 范围是 1–6，默认逐篇处理。大批次可用 `--concurrency 3` 同时提取最多三篇，每篇仍从同一份官方 PDF 独立核验，主进程统一写入检查点。并发运行收到 `SIGINT` 或 `SIGTERM` 后停止派发，等这一组在途论文结束，保存核验通过的结果再退出。组内有提取失败时同样保留其他已核验结果，随后报告失败。恢复时沿用原运行编号，并确认前次运行及其提取子进程已经退出。

非 AAAI 会议继续使用不带 `profile` 的默认定位实现。只有 `aaai-2026` 使用 `conference-abstract-bare-introduction-profile`（带结构指纹），允许前两页唯一独占行 `Introduction` 作为摘要终点。实现 SHA 必须来自代码登记表，CLI 不接受任意 profile/hash；更换 profile 必须建立新运行，不能改写旧回执。

全集完成后才生成 `evidence-catalog.json` 和 `evidence-report.json`。筛选通过 `loadEvidenceHandle()` / `evidenceHandleSnapshot()` 读取已经认证的对象，把 catalog/report/state、各篇回执和摘要 SHA、定位版本一起纳入输入、请求及恢复核验。

`ready` 摘要进入关键词和提示词输入；其他状态保留原 metadata，交给模型判断，不能凭题目或不完整摘要直接排除。不得直接信任裸 JSON 或路径，也不得把摘要回写到已固定的官方 metadata 快照。

## 配置与执行会议筛选

当前 `conference-filter`（带结构指纹）保存候选发现记录、完整摘要证据目录与报告、逐篇回执和定位信息，并绑定来源 SHA、选择规则、提示词、模型、请求格式和标签词表 SHA；旧 `conference-filter-v6`、`-v5` 记录按原头读取。记录分别标明入选、排除、待处理或失败；全部论文处理完成且没有失败，任务才记为 `complete`。

`conference:filter` 管理配置、状态和显式人工决定；`conference:filter:run` 是生产 LLM 筛选入口。它逐篇核验官方记录和完整输入，通过 `requestLlmJson()` 使用项目路由、代理及共享账号池（默认按月到期优先并自动同步 `/zen/go/v1/usage` 实时额度，可改 `equal_rotation`）：

```bash
npm run conference:filter -- spec --catalog NAME.json --report REPORT.json \
  --evidence-run EVIDENCE_RUN_UUID --output CONFERENCE-FILTER.json
npm run conference:filter -- prepare --catalog NAME.json --report REPORT.json \
  --evidence-run EVIDENCE_RUN_UUID --spec CONFERENCE-FILTER.json
npm run conference:filter:run -- --apply --catalog NAME.json --report REPORT.json \
  --evidence-run EVIDENCE_RUN_UUID --spec CONFERENCE-FILTER.json \
  --filter UUID --owner filter.worker --limit 1
npm run conference:filter -- status --filter UUID
npm run conference:filter -- apply --filter UUID --decision DECISION.json --owner OPERATOR
```

新建筛选配置使用 `conference-filter-spec`，模型请求使用 `conference-filter-llm-request`。两者各有格式声明和结构指纹。筛选决定、入选回执和操作锁也分别声明各自的格式。已有筛选任务先核验原记录，再沿用原任务编号继续。不同格式的词表字段不能混用。

`spec` 从同一场会议的候选目录、核对报告和完整摘要证据生成配置，默认保存到 `data/runtime/conference-filter-specs/`。生成后可以检查以下内容。

- `filterPolicySha256` 和 `promptSha256` 分别对应筛选规则和提示词。
- `tagCatalogSha256` 对应本次使用的词表原文件。
- `discovery` 对应该会议的候选目录、核对报告及完整候选集合。
- `evidence` 对应保存摘要证据的那次运行。它记录完整成员集合、来源记录及摘要定位规则。AAAI 使用登记过的专用定位规则。

来源证据缺失、摘要定位规则不匹配或候选集合不完整时，须重新准备该会议的配置，再发起模型请求。

`spec` 自动读取项目配置中的模型、协议和端点，当前新请求统一使用 `.env` 里的主模型（现为 `muse-ember-1.1`）、OpenAI Responses 和项目 HTTP CONNECT 代理。运行时用 `spec` 生成实际配置。

`endpointIdentitySha256` 由 `endpointIdentitySha256(endpoint, model)` 对公共路由规范化后的 API URL 的 UTF-8 字节计算，不含 API key。

已有筛选任务保留当时的模型、协议和全部请求证据；端点、协议或模型改变须新建筛选任务，原筛选配置按登记时的格式保留。仅重生成已有合格页面不重新筛选。

### 筛选健康检查、并发与恢复

`prepare` 返回的 `filterId` 用于运行和恢复。先用 `--limit 1` 检查一篇论文的请求、响应和筛选记录，再保持同一组输入、去掉 `--limit` 继续。推荐全局最多同时运行 5 个不同筛选任务；这是操作建议。同一 `filterId` 的请求、原始响应、用量和状态更新共用一把锁，不得启动并发 worker。中断后继续使用原 catalog、spec 和 `filterId`，不能换输入恢复旧任务。

每次请求先在锁内以 `O_EXCL` 保存 intent，再保存终态 HTTP 原始响应、提供方用量及各物理请求的用量账本（usage-ledger）事件绑定，最后生成决定文件并按状态 SHA 比较后更新。入选和排除决定都须有受控文件；模型决定还须真实请求/响应字节、模型/协议及非零逻辑请求用量。

人工决定使用独立 actor，不能冒充模型。普通 `buildDecisionArtifact` 和人工 `filter apply` 拒绝 LLM actor；生产证据生成器不接受自传 transport 函数。

筛选与日更使用同一个结构化决定解析器。格式无法解析时保存响应和用量，记为 `failed`，不在同一 intent 中追加格式修复请求。pending 优先处理；failed 只有显式 `--retry-failed`、超过五分钟退避且累计少于 `FILTER_CONFIG.maxRetries`（当前 5 次）时才重试。新尝试分别记录请求、响应及费用依据；OpenAI Responses 从第二次已登记尝试起，输出预算至少为 4096 tokens。

请求中断后先恢复已有回执或决定文件。intent 已存在而终态响应不可知时，保守记为带错误类型的失败，不自动重复计费。

用量完整、输出非零且严格 JSON 的 `included`/`excluded` 才能成为最终决定。

账号池切换前的完整原始响应无法从公共封装取得时，回执保留物理请求的用量账本事件 SHA，并单独保存终态原始响应，不能把不可得状态说成完整响应。全集 complete 后才生成只含 included 身份的选择回执。

筛选遇到公共请求封装标记的 `scope=run` 故障时，先保存本篇请求、回执、失败决定和状态，再原样抛出异常并停止本轮派发。HTTP 401 也会停止；其余候选保持待处理。

恢复尚未登记的回执或决定时，账号认证、额度耗尽、账号状态及配置故障会按稳定错误码恢复为运行级故障，保存本篇记录后停止，不重复请求，也不改写旧凭证。

普通正文格式错误、输出截断等单篇失败仍继续处理下一篇。排除运行级故障后可重新启动；失败论文仍须遵守显式重试、退避和次数限制。

## 新会议统一处理与暂存

会议分析、Reader、评分、标签及逐篇暂存统一由 `conference:process` 调度，使用与日更相同的公共引擎及当前提示词。恢复仍核对完整目录、筛选集合、来源和保存的检查点。分步入口 `conference:extract`、`conference:staging`、`conference:import`、`conference:plan` 仍可单独执行，用于取数、暂存和页面生成；它们不改变统一调度的质量与来源要求。

```bash
npm run conference:process -- --dry-run \
  --catalog odyssey-2026.json --report odyssey-2026-report.json --filter UUID \
  --concurrency 3
npm run conference:process -- --apply \
  --catalog odyssey-2026.json --report odyssey-2026-report.json --filter UUID \
  --concurrency 3
npm run conference:process -- --status \
  --catalog odyssey-2026.json --report odyssey-2026-report.json --filter UUID
npm run conference:process -- --status --verify-files \
  --catalog odyssey-2026.json --report odyssey-2026-report.json --filter UUID
```

入口只接受 complete、非空、来自 `official-proceedings` discovery 的选择，每个 included 成员必须是唯一 `exact` PDF。自动来源核验使用 `conference-deterministic-source-seal`，按官方元数据中的 `pdfFile` 对应论文与文件。人工审阅另有独立记录。程序内部依次安排提取、暂存、导入和计划，再完成共享深度分析、评分、解读、标签和单篇暂存页。

每篇仍按固定 PyMuPDF 提取，重新核对提取请求、元数据、PDF、文本、结构化证据、回执及验证记录的 SHA。进程 UUID 由入选集合、词表原文件和实现指纹确定；每篇分析 UUID 再由进程 UUID 和完整 `paperId` 确定。状态保存在 `data/runtime/conference-processes/<process-uuid>/state.json`。

新进程与完成凭证各自保存格式名和结构指纹，词表身份分别记录在 `tagCatalogVersion` 和 `tagCatalogSha256`。恢复旧任务时，程序按原格式完整核验记录，再沿用原任务编号和原词表。队列和分析配置各有独立格式。正式完成与发布仍需逐项检查。

`--concurrency` 默认 1，范围 1–60，覆盖单篇处理生命周期；每篇进入分析引擎时内部并发为 1，单篇本轮不会自行重复跑整条流水线。初始有资格的成员先统一完成正常首轮，全部在途结果保存后只续可重试失败项。

总轮数读取公共 `PD_ANALYSIS_BATCH_MAX_ROUNDS`，默认3，但不超过原单篇3次尝试窗口及其剩余额度；成功项不再请求模型。每轮保存不可变的 `conference-process-round` 回执（带结构指纹），语义进展读取原分析/恢复记录中的完成阶段、正文和草稿，不以尝试或费用增加代替。

会议外层并发仅决定同时处理多少篇，不改变来源计划、模型、单篇内部并发、原请求额度或整批轮次。Reader 重阶段仍由原 `PD_API_READER_CONCURRENCY` 独立限流；正常完整分析修订仍受原主分析配置且最多3槽限制。积压主要是 Reader 且原配置为10时，可显式使用 `--concurrency 10` 填满已有槽位；不要为加速更改已绑定的模型或预算。

相同身份重跑使用同一 UUID，从原分析检查点继续。整批来源证明按 state SHA 一次合并，逐篇 claim/result 仍即时持锁保存；该优化不缓存来源字节或跳过后续实际核验。只有来源、共享分析完成回执、当前标签及单页清单全部通过，论文才 complete；所有成员 complete 后才生成会议汇总及不可覆盖的 `completion-receipt.json`。

同一进程内，已认证计划和来源清单共用深度冻结的只读视图及私有成员索引，避免每篇重复克隆和核验完整会议集合；普通对外快照仍返回独立副本。缓存不包含论文来源文件字节，元数据、全文、结构化提取记录与 PDF 每次仍安全重读并核对 SHA，文件大小或修改时间相同也不能代替字节核验。

`manualHandoff` 读取公共人工建议阈值，仅报告多轮后的少量持续失败，不改 partial/analysis_partial 或完成凭证，也不重开 Reader 额度。预算耗尽、身份/来源错误或不可重试项保留阻断；受控人工修正后仍走原来源、分析、Reader、标签、暂存和独立发布检查。完整规则见 [统一批次恢复](three-workflows.md#全批轮次与失败集合)。

分类未能确定时，程序保存 `tag-review-queue.json` 和具体阻断原因。这是单篇待处理条件，不是服务故障，也不能把未解决标签放进可发布汇总。

只有 `--apply` 取得 process 操作锁，`--dry-run` 和 `--status` 只读且不取写锁。程序返回或抛出异常时在 `finally` 释放锁；进程退出遗留的锁只允许安全回收同机已死亡 owner，未知或仍存活 owner 不能擅自清理。逐篇更新另有状态 SHA 比较，禁止把 complete 回退成 analyzing 或 analysis_partial。最终完成事务在锁内重新确认全部成员及回执。

`--status` 默认只读 `state.json` 和 `completion-receipt.json`，检查状态与完成凭证中记录的内容及对应关系，不读磁盘上的分析结果和暂存页；报告里的 `filesVerified` 为 `false` 就表示这次没核文件。

要同时确认文件在位，加 `--verify-files`：它按 `analysisProof`、`pageProof` 和 `aggregate` 复算 analysis.json、暂存 page.md／manifest.json、汇总页的 SHA，缺文件或字节不符都列进 `fileVerification.failures`（`paperId`、`artifact`、`detail`），进程退出码为 1。

它只遍历该进程已知的 `analysisRunId` 目录，不扫整个暂存根目录。来源封存文件不在这项检查内，它们由 `--apply` 的来源连续性核验和发布前检查负责。

process 只生成私有来源、缓存、检查点及单篇和汇总暂存页，不执行博客生成、审查、推送或远端验证。完成处理后继续下节发布，不把 process complete 当作已上线。

单篇页面暂存的写入使用公共文件锁，锁记录位于暂存根目录的 `.stage-locks/`，按分析运行、词表及页面生成实现区分。同一组输入的待审标签记录升级也在该锁内进行：删除前重核打开的文件描述符、当前路径和父目录；文件被替换或读取失败时保留现状并报错。它只协调遵守此入口的写入者，不授权手工删除锁或覆盖未核验文件。

### PDF 中能核验的图表和公式

PDF 提取保留逐页 PNG、内嵌图片摘要、表格单元格及坐标、Figure 和公式候选，以及可重验的页面/区域像素 SHA。不能因为来自 PDF 就统一说图表不可得，也不能把普通文本拼接当作原始 TeX。

当前会议来源不会把启发式表格候选升级成可信 DOM 单元格，矩形矩阵也不能证明原表行列正确；表格候选标为 `needs-review`，数值叙述和可支持的表格通过逐字原文引文核验。没有原始 TeX 时公式来源为 `unavailable`，保留公式候选和页面证据，不能丢上下标后声称得到可核验公式。不能定位完整表格及数值时不展示表格。

认证 PDF 的同名方法行可由原 `Dim` 输入维度列消歧，但展示须保留所有原数值列，原行名和条件组合唯一，结果逐格一致。维度、模型容量或微调策略作为原表显式行带时，由完整几何及字形重放各行条件路径；表框、分隔线、单位、条件或行列不完整均拒绝，不能凭相同指标值选行。层级表原成功路径优先，补证分支不改旧证明。

原表的 `Dataset/Separator` 合并条件列须按完整横线带和唯一原条件逐行重放，展示保留真实条件列与全部结果列。原表仅有3或4列时按原列展示，不增加解释性列凑宽表；解释放在表外。不能从 `source_quotes` 抽取任意数字拼成“来源句／量化值一”结果表，也不能借文献年份或页码满足表格最低数量。无法完整呈现时进入正常 Reader 修复，原来源、响应与费用保留。

资源预检含认证 PDF 脚注证明时，生成后的即时复验和中断后的冷读取都须重放真实原计划及同篇来源作用域。适配器核对证明属于本子运行，且论文、来源文件、来源快照及全文身份一致，再在认证 PDF 权限内执行原检查；复制证明对象或保留其 SHA 不能代替来源权限。

另一付费子窗口的脚注证明不支持直接复制继承，仍严格拒绝，不改签执行身份。脚注的作者归属不证明网址当前可达，不改变预检资源状态、原模式、请求次数或费用。

Figure 识别支持 `Figure`/`Fig.` 图注，排除 `Figure 2 presents ...` 等正文引用，保留原图号并去重。双栏图只用同栏前置图注限制裁剪；没有有效图片资产的候选不进入可发布图片集合。图片须有页码、图号及解析证据 SHA，不能从旧博客反向补造。旧 weak 来源只供符合相应身份条件的兼容读取。

新会议解读的 PNG 保存在该篇隔离分析运行的 `reader-assets/`。后处理核对文件名、缓存路径、图片类型、SHA 和字节数，再把有效图片写入私有页面暂存目录，发布时进入受控图床。不能将这条会议路径与默认 arXiv 日更或历史直接重写的临时像素路径混为一谈，也不能跨任务复制图片绕过身份检查。

## 新会议独立发布与线上核验

以 process 返回的 ID 发布同一会议，依次执行：

```bash
conference_process_id='替换为 process 返回的 UUID'
npm run conference:publish:generate -- --conference-id odyssey-2026 --process-id "$conference_process_id"
npm run conference:publish:review -- --conference-id odyssey-2026 --process-id "$conference_process_id"
npm run conference:publish:push -- --conference-id odyssey-2026 --process-id "$conference_process_id"
npm run conference:publish:verify -- --conference-id odyssey-2026 --process-id "$conference_process_id"
npm run conference:publish:status -- --conference-id odyssey-2026 --process-id "$conference_process_id"
```

`generate` 重验来源及暂存页，生成博客文件和本批清单。`review` 对最终页面字节作只读审查，包含正文模型审查、图片多模态、Markdown 及 Hugo 检查；失败不保存通过记录，也不原地改正文。模型通过不等于论文事实已绝对正确，更不代替独立事实或人工视觉检查。

发布作者核验只读保留的官方元数据、PDF、全文和分析绑定。

原 `2.3.0` 抽取凭证仅通过已有的 `retainedLegacySnapshot` 重放，逐项核对原凭证自哈希、成员、请求及来源文件和原 `sourceProof`；其它版本仍走严格的当前抽取凭证核验。

不重抽 PDF、不改旧凭证版本、不重新请求作者或 Reader。

作者子进程一次覆盖完整会议，先核已采纳的 Reader 维护及其历史来源，再核全部作者；作者批核路径内仅此固定整批调用允许3600秒，输出上限为2 MiB，出版图片冷重放另有自己的3600秒、16 MiB上限，两者不能互相套用。

正常 generate 调用一次，成功 review 在前后各调用一次，push 调用一次，各新进程均独立冷核。

会议/历史页面使用共享角色预算及清理余量，复杂来源在同页同步作用域内合并正常冷重放；普通日更资源期限保持，详见[本地页面排障](troubleshooting.md#本地页面冷核超时)。

失败须报告真实退出码、超时、输出截断、输出长度及错误尾部，不能把空错误或运行期限问题直接解释为作者事实错误。

仅修复这种发布专用的只读来源兼容、入口角色或有界传输时，已有完整 process、暂存页及其原实现声明保持真实字节，沿原生 `generate → review → push` 重新检查即可；不为发布检查适配重新迁移、重抽或重分析全部论文。

过程与页面实现指纹变化须如实记录在本次审计，不能回填旧 `state`、完成回执或页面声明。

当前发布 gate 直接记录作者核验 CLI 等已登记文件的字节，但未直接收录 `env-loader.js`；共享过程及页面依赖闭包包含该角色登记文件，须分别如实报告，不声称某指纹绑定了未收录文件。

保留真实代码提交，且每次发布仍实际执行作者门。

本例不扩大到 Reader、来源、词表或渲染变更，这些变更继续按各自正常迁移和内容资格处理。

生成清单逐路径核对类型、论文归属、来源内容 SHA、字节数及暂存清单 SHA，博客和图片集合都拒绝重复路径；不能把论文改标为导出文件来减少待审页面。研究引用导出仅允许 `citation.json`、`citation.bib`、`citation.ris` 和 `rethink-context.json` 四个文件，路径绑定日期及论文 ID 哈希，正式字节须由已核验分析冷重建一致。

Hugo 在隔离目录保留固定博客提交的完整物理旧来源，供站点模板读取原分类证明；当批单篇及汇总另复制到独立 contentDir 参加构建，避免无关旧页面占用本批构建资源。构建后仍逐一检查完整当批页面清单的 HTML，缺页即失败；不混入工作区未审页面，也不删除旧证明文件或跳过来源守卫。

`review` 要求博客检出目录带 Hugo 运行时（`hugo.yaml`/`hugo.yml`/`hugo.toml`/`hugo.json` 任一，加 `layouts`/`assets`/`themes` 任一）。缺运行时就没有可审查的渲染结果，`review` 直接报错，不产出任何审查凭证，也不会跳过正文和图片审查后伪造一份通过记录。审查协议指纹同样按实际算出；算不出来就报错，不替换成替代值。

正文分块通过结果另按路径、整页SHA、分块索引和块内容SHA精确保存与读取；同页后续分块失败后，重跑可复用此前已通过块。整页字节改变，即使某块正文相同也不借用该块记录；旧整页通过缓存继续保留。失败块不写通过记录，分块缓存不替代当前程序、图片、Hugo、来源和完整批次审查。

逐页通过证据只按相对路径和页面内容 SHA 复用。实现、模型、协议或批次记录变化后，未变页面保留通过依据，当前批次仍须重跑程序检查并生成新审查记录。图片子审查不能脱离整页身份或省略来源检查。

发布正文审查默认并发 5，读取 `PD_BLOG_REVIEW_CONCURRENCY` 并支持 1–32 范围（与日更一致，不再夹取到 5 路）；派发顺序为先全批单篇页、后汇总页，让零告警已通过的单篇图片先填充 `verified_paper_images` 供汇总页去重。单页分块仍保持串行，最终整批记录恢复原 generation 顺序，不改变完整审查集合。

程序只按空出的并发位置补派任务；正文、图片或 Markdown 的普通内容拒稿保存不可变失败审计后，继续审查其余页面，最后写整批 blocked 摘要并拒绝审查通过及推送。服务、存储、页面字节变化或凭证损坏停止补派，等待已经开始的审查结束，保留各页已保存的通过记录，再交回原错误。

并发设为 1 时逐页顺序处理；同次审查不自动再请求失败页，正常修正后续审只复用已通过的页面或分块。

`push` 逐文件核验 Git 暂存区及提交内文件字节，核对本次允许变动的文件集合、父提交、推送身份和远端 OID，不只看工作区文件。博客与图床分别处理受控提交；图床完整资产清单和本次 Git 变动分开，相同已发布图片可零差异复用。自身提交后断网或重复发布，仅在父提交、文件集合、内容和远端身份精确一致时恢复。

### main 前移后的恢复

尚未发布的生成清单（`generation.json`）因日更或 UI 更新遇到 `main` 前移时，重新走正常 `generate → review → push`，不得手改清单、审查记录或直接重跑旧 push。generate 分别核对博客和图床的推送目标、`HEAD = 远端 main`，确认旧基线存在且是当前基线祖先，并逐提交检查所有会议目标，包括合并提交的父提交；即使最终字节恢复，中途删除、符号链接或文件模式变化仍会拒绝。

同一未发布 process 更新受控图片时，正常 `generate` 只替换旧合法 generation 与当前已核暂存中路径、`kind: asset` 和论文归属完全一致的图片。新源须匹配当前 SHA 和大小，目标须仍是旧清单的精确字节；先将旧字节不可变保存到本 process 的 `image-byte-history/<旧generationSHA>/<旧图片SHA>.png`，再在共享图片锁内复核目标身份及旧 SHA 后原子替换。

目标已是本次新字节时直接复用；先备份后中断可继续同一备份。未知归属、人工改动、损坏备份或并发目标变化仍拒绝，不删除旧图、旧暂存页或无关文件；旧 generation 继续由原 superseded 机制保留。这是复制已核图片的恢复，不是新图片来源或分析权限。

通常要求当前提交中的会议目标仍与旧生成清单的精确字节相同；未被中间提交触及的目标可以保留旧基线内容或原本不存在。

工作区目标必须路径安全、是普通单链接文件、权限为 `0644`，并与旧清单字节相同。

现有代码另允许受控生成恢复：generate 已重验本次完整 process 和暂存来源，且工作区目标字节精确等于本次暂存来源 SHA 时，可以接受它与旧清单或中间提交中的字节不同，随后生成新的基线凭证。

博客与图片均只接受这一精确字节对应关系；它不允许任意人工改动，也不放宽中途删除、可执行或符号链接模式变化、未知基线、非祖先历史替换及远端身份变化的检查。其他进程仍须遵守共享锁。

以上只允许 generate 重验来源和暂存结果后生成当前基线的清单，不修复损坏的来源或图片。被替换的未发布凭证先按原字节保存为 `superseded` 备份；review 可复用未变页面，但重跑当前基线的 Hugo 和程序检查，再签发当前审查记录。已有发布凭证保持不变；push 对允许变动的精确文件集合、父提交、暂存区、提交及远端的核验不变。

正文、图片或 Markdown 被拒绝时，具体 findings 保存为不可覆盖的 `data/runtime/conference-publications/page-review-failures/<failureSha256>.json`，绑定路径、内容 SHA、审查协议和阶段，异常给出文件路径。原意见及其修正建议逐字保留，但记录不是正文替换稿，不含图片字节，也不是通过缓存。

必须先完成整批正常审查，再按下节统一安排正常 Reader 或出版视图恢复，不能逐页先精改或把审查意见直接当论文事实。修正后正常 generate/review；服务和账号异常保留原类型，不能当内容失败反复请求。

模型客户端用完常规重试后，如果仍收到 `UNEXPECTED_EOF_WHILE_READING` 连接异常，会议发布器只续审受影响的页面，分别在等待 45 秒和 60 秒后最多再试两次。正常读取已经落盘的页面、分块和图片通过记录。Git 远端只读查询遇到 `SSL_ERROR_SYSCALL` 时最多再试三次，依次等待 30 秒、60 秒和 60 秒，重新读取真实远端 OID。账号异常、内容拒稿及 Git 推送沿各自的处理规则执行。

ECCV 2026 条目 `eccv2026-4648` 有一项经封存 PDF 原页确认的事实复核。论文表 5 中，41.84% 和 53.27% 都属于边界框评测的 CIoU@0.3。若生成稿将这一组写成掩膜评测，可对尚未发布的当前 generation 运行 `conference:publish:review`，附 `--source-audit-manifest ABSOLUTE_PATH`。清单须为发布目录下的 `source-audit-<generationSha256>.json`（权限 `0600`），并绑定该条目的页面、分析执行、封存正文、PDF、原句和逐字引文。程序复核原 PDF 的行列关系后记录独立来源拒稿；该页已缓存的通过记录也不允许推送这些字节。其余页面按原审查流程结算。

同一解读表并列展示边界框与掩膜的 CIoU@0.3 时，程序按原 PDF 的组头、列位置、单位和逐行数值分别核对。含百分号的边界框列和原表中不带百分号的掩膜列均须取得同一原页的几何凭证。

同一入口的 `conference-source-audit-batch-v1` 清单可一并提交 `eccv2026-4833` 的表 2 和 `eccv2026-4882` 的表 4、表 6 复核。清单沿用上述路径和权限，数组 `assertions` 逐篇绑定当前生成页、正式 Reader 和封存来源。程序核对可见正文中的错误表格，并按封存 PDF 的实际表头、行列坐标和数值独立复核。只有当批稿件仍含对应错误时才记录该次拒稿。旧版 4648 单项清单仍可使用。

`eccv2026-4882` 的同一错误合并格可能在展示时跨列重复。复核比对重复展开前的表头、行序和原错误值，同时绑定本批正文中完整可见的实际表格字节，再按原 PDF 的列关系确认拒稿。

EMNLP 2026 也可用 `conference-source-audit-batch-v1` 复核三个已登记的来源问题。`2026.emnlp-main.2618` 按 PDF 第 9 页表 8 的坐标核对两组指标、每组三列和 TEA 的均值。`2026.findings-emnlp.91` 按第 7 页表 2 复核四种证据组合的列顺序和两组数值。`2026.findings-emnlp.1272` 用第 2 页和第 5 页的原文复核感知密度使用的词元计数。须在当批正式 Reader 和发布页命中对应的错误字节，并绑定同篇封存 PDF 和逐字引文。修订后仍须完成正常整批复审。

ECCV 2026 的 `eccv2026-3374` 在 Figure 3 的一版出版裁切中保留了上方表格的截断残片。独立复核绑定当批发布 Markdown 图片节点、已登记错误 PNG 的 SHA、派生证明，以及认证 PDF 第 13 页的图注和表格坐标。只有旧错误图仍在页面上时才记录图片拒稿。更换为认证来源的完整原页后，正常复审当前可见图像和正文。

EMNLP 2026 的 `2026.findings-emnlp.2199` 一版出版裁切切断了 Figure 4 的五个模型及真值列标题。独立复核绑定已登记裁切像素、实际页面和认证 PDF 第 9 页，在原页校验裁切边缘穿过全部五个列名。完整来源图换入后仍照常审查其内容和解读。

### 博客拒稿后的正常 Reader 维护

本入口用于尚未发布、原 process 全部 `complete`，但博客完整正常审查出现普通内容拒稿的会议。须先等全页审查结算，再绑定当前 `generation`、完整 `batch-failure`、正式原失败及实际父包/来源/PDF/CAS；不得只挑部分在途失败，也不得把原 process 改为 `partial`。

- 仅修解读长文时，使用 `conference:migrate-process --apply … --reader-review-feedback /absolute/process/review-reader-maintenance/BATCH_UUID/manifest.json`（前窗耗尽后加 `--reader-review-window` 登记后续独立窗口），保留原主文、核心摘要、评分、标签与费用；`pending` 期间不得另跑普通迁移漂移基线。
- 需修正主分析、核心摘要或评分时，使用同入口 `--review-reanalysis-manifest`（可用 `npm run conference:reanalysis:prepare` 生成清单）。
- 完整清单字段、拒稿分类（`normal-reader` / `deferred-publication-format`）、资源预检、已签稿中断恢复与多图边界见[会议恢复与迁移参考：博客拒稿后的正常 Reader 维护](conference-recovery-reference.md#博客拒稿后的正常-reader-维护)。

### 认证 PDF 的独立出版视图

针对完整 `image` 失败集，可先绑定同篇认证 PDF 派生精确裁切图或完整原页，再正常重审；残余图文语义问题再交 Reader 维护。原图注未完整抽取时仅允许认证 `sourceRef` 重放原页并明示“图注未完整抽取，以原页为准”，不接受自由矩形、猜补或删原图。

```bash
npm run conference:publish:generate -- --conference-id CONFERENCE_ID --process-id PROCESS_UUID --figure-crop-manifest /absolute/publication/figure-manifest.json --figure-crop-base-sha ORIGINAL_GENERATION_SEMANTIC_SHA
npm run conference:publish:review -- --conference-id CONFERENCE_ID --process-id PROCESS_UUID
```

完整派生证明、完整原页边界与审查语义见[会议恢复与迁移参考：认证 PDF 的独立出版视图](conference-recovery-reference.md#认证-pdf-的独立出版视图)。

### 自动验收覆盖什么

Hugo 和正文审查的页面集合只包含单篇及汇总 Markdown。研究工作区的四份 sidecar 不冒充 HTML 页，仍完整保留在 generation、review、Git 精确差异及线上字节验收集合中；页面数与 sidecar 数分别核对（具体数字随会议规模变化），不能以总文件数代替 HTML 页面数。

推送博客和图床后，发布程序自动读取已审页面和全部图片。核验通过后才保存发布完成记录。页面检查 HTTP 200、HTML 类型、最终 URL 与唯一正式地址一致，以及已审正文、图片顺序和表格单元格的对应关系；含公式时还检查数学脚本存在。

图片检查 PNG 类型、实际字节 SHA 和可解码性，允许通过安全核验的重定向，不套用页面最终 URL 必须等于正式地址的条件。网页及图片线上核验默认并发 8，`PD_CONFERENCE_URL_VERIFY_CONCURRENCY` 范围 1–16，优先于旧名 `PD_CONFERENCE_ONLINE_VERIFY_CONCURRENCY`。附属文件另用 4 路。审查阶段页面默认 5 路，编排器的 `--concurrency` 只传给审查步骤，优先于项目配置。单页图片审查可用 `PD_BLOG_REVIEW_IMAGE_CONCURRENCY` 设为 1–5 路，默认随页面规模调整。

GET 使用项目 HTTP CONNECT，逐跳核验公网地址并限制响应。全链共享 60 秒期限，响应最多 16 MiB；每一跳的瞬时传输最多尝试 6 次。HTTP 状态、哈希和 HTML 不匹配不作为瞬时故障重试。线上尚未符合时保留远端已经推送的事实，继续运行 `verify`，不要重新分析论文。

`status` 报告已保存的线上检查快照；显式 `verify` 会记录一次新的 intent/result 并重新 GET，最新 pending 或失败不能被旧通过掩盖。已有 publish 的重复 `push` 只读 status，不代替新的线上重验。旧的仅提交发布记录仍须单独补充网页核验。新补充核验保存为 `verification.json`；已有补充凭证按原文件核验，原记录字节保留。

早期会议发布只保存 HTML 检查结果，部分凭证没有 `contentReview`。读取这些已发布凭证时，程序按原格式核验自带校验值、文件清单、对应生成记录及 HTML 页面集合。正文与图片审查的结果须另行核对。

新发布及待推送凭证须包含通过的 `contentReview`。逐页记录必须与本次生成的页面及文件校验值对应。审查的格式指纹绑定当时使用的审查代码、模型和 Hugo 运行环境，读取已发布凭证时保留原指纹。待推送的批次须使用当前指纹。

复用曾经通过的单页审查时，须核对原记录的格式、自带校验值、文件路径和文件字节，并确认它与保存的通过记录一致。原记录按原格式保存。

正式生成、审查和推送的本地来源核验中，作者来源与 Reader 修订历史可以同时回放。修订按登记批次分配，最多使用四条工作线程。各线程仍核对规范目录、原清单、采纳凭证和分到的每一篇子稿，主线程在全部结束后重查登记集合和原始字节。日志分别记录作者、修订历史和整个本地核验的耗时。审查落盘前还会再核生成凭证与博客、图床两份仓库快照，拒绝审查期间发生的变更。

这里的 complete 范围是 `mechanical-html+remote-oid+online-urls`。该验收不查询 GitHub Pages workflow 的 build/deploy，不另查页面标题，也不执行浏览器中的 MathJax/KaTeX 或人工看图。

对用户宣告上线前，还须确认部署对应发布提交或保留已审字节的后续提交，核对全部目标页面的正式地址和标题，并保留部署及页面核验记录。需要的事实、浏览器和视觉审查也须按任务完成；不能把机器字段或模型通过当作这些工作已经完成。

## 不同层次的并发与重试

| 层次 | 默认与范围 | 注意事项 |
|---|---|---|
| 官方 PDF 下载 | 并发 1，可设 1–5；网络重试 0，可设 0–5 | 仅 download 使用；固定同一官方 URL |
| 会议筛选 | 同一 filterId 只有一个 worker | 不把多会议并行建议当成同任务并发许可 |
| 独立 process | 并发 1，可设 1–60 | 每篇内部为 1，仍受共享阶段槽位和原窗口约束 |
| 实现迁移 | 并发 3，可设 1–60 | 先核原状态，不因迁移增加模型预算 |
| 队列项 | 并发 3，范围 1–3 | 与独立 process 的范围不同 |
| 页面审查 | 并发 5，范围 1–32 | 先审单篇，再审汇总，可复用单篇中无提示且像素一致的图片。普通拒稿保存后继续审其余页，运行级故障停止派发新任务 |
| 线上核验 | 并发 4，范围 1–16 | 单独重试未能访问的页面 |

批次总轮次、单阶段尝试、process 窗口和子运行预算分别核验，任一耗尽都不由并发设置解除。详细公共规则见[全批轮次与失败集合](three-workflows.md#全批轮次与失败集合)。

## 队列、恢复与升级

### 已有完整会议只更新页面

已有完整会议只更新页面呈现时，先盘点全部成员状态，再通过 `conference:migrate-process` 显式迁移并重暂存单篇与完整汇总，复用合格分析、来源与费用。已有 `publish.json` 的旧 process 不会通过重复 `generate` 更新；既有公开 URL 须改走[历史博客更新](history-rewrite.md)。

- 需先统一检查且硬禁模型请求时加 `--postprocess-only`（准备人工收尾前保留失败稿另加 `--preserve-failed-readers`，不得与重试或清单混用）；调度前先在论文锁内零请求采纳已完成子稿或复验活跃付费候选，不重复购买合格稿。
- 完整核心摘要已付响应复验、混合失败集合、旧多套来源计划与表格证明恢复细则见[会议恢复与迁移参考：已有完整会议只更新页面](conference-recovery-reference.md#已有完整会议只更新页面)。

### 顺序处理已筛选会议

队列使用 `conference-queue-plan` 计划并写入对应的结构指纹，按数组顺序完成一个会议的 `process → generate → review → push → verify`，再进入下一个。旧的 `conference-queue-plan-v1`（`version: 1`）只用于读取原计划。每项指定原 catalog/report/filter：

```json
{
  "contract": "conference-queue-plan",
  "schemaFingerprint": "08c8282ce9549b8c7867da4e00363302af0827c886217123fe75b1f9af7e5a3d",
  "conferences": [
    {
      "conferenceId": "acl-2026",
      "catalogName": "acl-2026.json",
      "reportName": "acl-2026-report.json",
      "filterId": "a144e9b3-e014-4f21-a42a-c260c54385b1",
      "concurrency": 3
    }
  ]
}
```

```bash
npm run conference:queue -- --dry-run --plan /absolute/path/plan.json
npm run conference:queue -- --status --plan /absolute/path/plan.json
npm run conference:queue -- --apply --plan /absolute/path/plan.json
```

`--status` 保留原队列状态，另在每项的 `localPublication` 中核对同计划本地发布证据。`matched` 表示进程、生成、审查、推送与当时的远端提交记录相符。`not_found` 表示未找到本地凭证，不能据此认定网站缺页。`unresolved` 表示证据不完整、有歧义或未能通过检查。`legacy_needs_verification` 表示旧提交待复验。查询不联网验站，`liveVerified` 保持为假。即使命中后续发布，也不改写队列、解除暂停或重跑。

队列项 `concurrency` 默认 3，允许范围 `1..maxConcurrency`；上限默认 3，可通过环境变量 `PD_CONFERENCE_QUEUE_CONCURRENCY` 调整为 1–32。独立 process 的默认 1、范围 1–60 是另一层配置，不能互换。队列发现已发布会议也会进入真实 verify，不仅凭旧发布回执跳过当前线上检查。

阶段抛错或 process 存活状态不明时，队列暂停后续会议，并保留已保存的阶段进度、错误和各阶段结果。只有确认故障解除，才在 `--apply` 命令中显式加 `--retry-failed` 释放暂停和重试条件。普通恢复不清空错误依据，不重新分析完成项，也不能为了显示完成手改状态。

process 会将余额、认证、限流、配置及被分类为系统传输故障的错误记为 `batchFailure`，停止领取后续论文，等待已经开始的论文处理结束并保存各自结果；已保存记录保留。

单篇 Demo 瞬时故障、部分带类型的网络错误和待处理标签不等于系统失败。

同次调用的正常失败轮使用剩余尝试窗口，不追加恢复 epoch；跨调用仍保留原3次窗口和15分钟退避，未开始的新成员与已通过的结果不被失败项阻塞首轮。

`--retry-failed` 仍是跨调用解除原失败窗口条件的显式选项，记录释放依据而不删除原尝试、失败稿或费用；它不能被普通轮次自动加上。中断留下的 analyzing 不自动重发，须明确处理。筛选和 Python 发布审查的不同派发边界见各自章节。

### 实现变化后的显式迁移

`conference:process` 的当前实现指纹由固定入口清单及本地传递依赖闭包派生。共享代码升级后，需显式运行 `conference:migrate-process --apply` 完成迁移并重暂存；`--postprocess-concurrency 1–5` 可单独控制硬禁模型的完成稿重暂存与完整汇总私有线程池，不改变 Reader 调度、阶段上限、次数或费用。

#### 固定本地程序超时后的单次恢复

单篇调用固定本地 PDF 提取器或会议页面渲染器发生真实子进程超时时，首轮先收集全部超时项，首轮结束后仅对该组超时项各串行正常重试一次（不递归、不增加模型次数或费用）。

完整实现指纹闭包、迁移顺序与超时证明细则见[会议恢复与迁移参考：实现变化后的显式迁移](conference-recovery-reference.md#实现变化后的显式迁移)。

### 原额度耗尽后的独立付费恢复

全体后处理并报告完整失败集合后，显式加 `--retry-failed` 续跑；原窗口耗尽后，按[持续授权](../AGENTS.md#持续授权以效率和效果为准)显式登记并执行后续独立窗口（`--retry-failed --recovery-manifest ABSOLUTE_PATH`，使用 `conference-recovery-grant` 及其结构指纹，旧版清单格式兼容读取不变）。每窗最多 3 轮、Reader 累计 6 次内容响应及 2 次完整长文，新旧窗口分账并保留原稿与费用；从第二轮起持久保存已失败非 Reader 阶段的请求禁令。

完整窗口链、混合失败清单与非 Reader 禁令细则见[会议恢复与迁移参考：原额度耗尽后的独立付费恢复](conference-recovery-reference.md#原额度耗尽后的独立付费恢复)。

### 最后失败集合的零请求 Reader 修正

原许可全轮已结束、无在途项，且完整当前失败集合不超过成员数派生上限（至少 10、硬限 15）并仍有真实活跃失败候选时，可使用 `conference:migrate-process` 的 `--reader-corrections ABSOLUTE_PATH`（需同时传对应 `--recovery-manifest`）。每篇只替换 1–8 个已有节点、硬禁模型与网络、绑定原 CAS 并重跑完整资格与博客审查。

完整 `historical-normal-terminal` 准入、版本 4→3 投影、原表占位恢复与特殊受限投影细则见[会议恢复与迁移参考：最后失败集合的零请求 Reader 修正](conference-recovery-reference.md#最后失败集合的零请求-reader-修正)。

### 认证来源事实的零请求纠正

已有真实完整 Reader 的资源归属或单句核心事实确需零请求纠正时，先停稳并完成当前实现的 `--postprocess-only --retry-failed`，再使用 `--postprocess-only --source-corrections ABSOLUTE_PATH`。资源纠正（`conference-source-resource-correction-batch`）与核心单句纠正（`conference-source-core-correction-batch`）清单与权限严格分离，硬禁模型与网络，经完整热核、冷重放与暂存后在论文锁内按 CAS 单事务采纳。

完整物理目录绑定、原失败链保留与合同保护边界见[会议恢复与迁移参考：认证来源事实的零请求纠正](conference-recovery-reference.md#认证来源事实的零请求纠正)。

### 核心摘要的受控本地纠正

对已通过正常分析的叙述型事实错漏（多句数字、方向或术语，且未必触发确定性语义规则），在实现已迁移且进程停稳后，可运行 `conference:migrate-process -- --apply … --postprocess-only --core-corrections ABSOLUTE_PATH`。清单绑定当前 `state.json` 原始 SHA、`stateSha256`、每篇原分析的 analysis/run/source 三份 CAS、原文逐字 UTF-16 证据区间与唯一的替换前后文本；每篇只允许改 `## 核心摘要`（其余十二节由 masked projection 保护），逐条编辑必须唯一命中 1–8 条，修正后的摘要须重过当前语义合同，原八维评分审计按正常归一重放且归一结果必须不变。执行时为每篇创建全新子执行，在核心阶段写入 `executionKind: operator` / `model: operator-local` / `newApiRequests: 0` 与本地来源证据，重新经正常渲染与暂存后原子采纳；旧分析、旧凭证、旧失败和费用原字节保留。含来源纠正的父稿、未完成成员或需改变评分/Reader 的修订不走该入口；普通 Reader 文章与页面不得手改。

### 来源升级需要明确的新分析授权

下列开关用于登记本次升级的实际范围。必要升级已受 [持续授权](../AGENTS.md#持续授权以效率和效果为准) 覆盖，不必逐篇再次询问；仍须由执行者核对并绑定新计划、成员和新增成本，不能省略程序要求的显式参数。

来源升级先输出绑定原 process、输入 SHA 和当前提取器的计划，再只分析明确选中的论文：

```bash
npm run conference:process -- --source-upgrade-plan \
  --catalog C.json --report R.json --filter FILTER_UUID --from PROCESS_UUID
npm run conference:process -- --source-upgrade-apply \
  --catalog C.json --report R.json --filter FILTER_UUID --from PROCESS_UUID \
  --plan-sha PLAN_SHA256 --paper-ids 'PAPER_ID_1,PAPER_ID_2' \
  --authorize-new-analysis --concurrency 3
npm run conference:process -- --source-upgrade-promote \
  --catalog C.json --report R.json --filter FILTER_UUID --from PROCESS_UUID \
  --plan-sha PLAN_SHA256
```

`PLAN_SHA256` 必须等于刚核对的计划 SHA，`--paper-ids` 只列本会明确授权的新分析对象，`--authorize-new-analysis` 不能省略。未选择的旧成果保留；新提取组使用新的来源依据，不能放宽旧回执或覆写旧文件。来源获取或提取的 generation 不等于论文 `vN` 修订号。

新来源升级计划使用现行升级计划格式和当前词表字段，随后建立同代的子进程。已明确授权的 `--paper-ids` 固定首轮范围，子进程也按正常全批轮次后仅续失败集合，不扩展新分析授权。

来源升级计划比较原进程与当前 authority 的来源和筛选身份时，与原实现迁移一致，对称忽略随 `.env` 模型下线更新的 `deepExecutionConfig`；当前计划与子进程仍记录并使用当前执行路由，不改写原进程或费用路由。

恢复已有计划时，先核原计划、授权、检查点及父进程对应关系，再按已核格式完整重算；原计划 SHA、尝试次数和已完成结果不能为了恢复而被替换。

来源、成员或实现变化使原计划无法完整对应时，程序停止，须重新核对并明确授权新的计划。升级状态及提升记录仍保留各自原格式，不能随计划一起改版本。

子集升级 complete 不等于整会完成。普通 promote 需要全成员升级结果；显式 `--preserve-original-complete` 可保留原完成项，`--prefer-upgrade` 优先用完成的升级项并保留其他原完成项，两者互斥。

无论哪种方式，缺少完整可核验结果的成员都会阻止生成新会议结果。返回的新 `processId` 用于后续发布，原 process、分析和发布记录保留。

计划没有承诺跨来源复用模型阶段，输入改变时须说明新分析成本。

`--page-repair-mode caption-only` 是另一个明确限定、由程序完成的页面修复选项，只供 source-upgrade 的 plan/promote，要求保留的 process 已完成并有绑定的修复策略；它不等于 source-upgrade-apply 的模型新分析，也不自动授权新成本。不要为普通恢复自行加这些模式参数。

### 工作区、重复文件与锁维护

`npm run conference:workspace` 只读报告未提交内容、配置重复定义及进程存活信息。旧 JSON 的 running 不代表当前仍有进程；应依据实际 owner 和锁记录判断。

`npm run storage:pdf-duplicates -- --json` 仅按来源记录声明的哈希报告重复候选，不是逐字节核验或删除授权。`--hash-bytes` 才重新读取全部 PDF 计算哈希，大目录可能耗时较长。会议来源及发布记录受保护，不属于自动 prune 范围；若需在不删除任何路径的前提下回收 `data/runtime/` 内重复 PDF 占用的重复数据块，可先运行 `npm run storage:pdf-dedupe` 执行逐字节 SHA-256 与全文比对只读预览，确认不存在存活运行锁、符号链接、残留临时文件、凭证声明的 PDF 缺失或来源凭证哈希冲突后，再显式传 `--apply` 在同一 APFS 卷内通过强制独占写时复制（`COPYFILE_FICLONE_FORCE | COPYFILE_EXCL`，macOS 下经内核 `clonefile(2)` 执行，不支持写时复制时立即阻断而不回退物理拷贝）克隆替换重复目标，保留各自独立的单硬链接文件节点、原始字节、权限与修改时间。

`npm run conference:recover-locks` 会实际回收符合条件的锁，不是只读查询。它只处理程序判定可回收、owner 确认死亡的 process 操作锁；锁格式损坏、进程存活或存活未知时保留并报告跳过，不批量删除锁文件。

### 台账与运行的只读核验

会议处理或迁移前，可以先用三个只读命令核对私有记录；它们只接受配置运行目录下的直接 JSON 文件名，不联网、不调用模型，也不导入 PDF。

```bash
npm run conference:validate-ledger -- --ledger NAME.json
npm run conference:verify-ledger -- --ledger NAME.json
npm run conference:validate-run -- --run NAME.json --ledger NAME.json
```

`validate-ledger` 检查台账结构、自哈希和成员身份；`verify-ledger` 还会逐个读取成员文件，核对 PDF、文本、元数据和 artifacts 文件的 SHA，并要求所有成员已 verified，耗时取决于文件数量。`validate-run` 只核对 run 与传入台账的会议身份、台账 SHA、成员 membership/identity 及 run 结构，不替代 `verify-ledger` 的文件核验。三者都只报告校验结果，不授予来源、发布或模型请求资格。

## 新会议全流程接入指南（2026/2027+）

新增一届官方会议（例如 2026 下半年或 2027 年的新届次）时，按下面五步接入，既与现行日更内容标准完全对齐，又不触碰任何历史冻结哈希。

### 第 1 步：在扩展获取模块注册提供方

在 `scripts/lib/official-conference-acquisition-extended.js` 的 `EXTENDED_PROVIDERS` 中新增会议条目（**绝不修改**受历史 SHA 逐字节锁死的 `scripts/lib/official-conference-acquisition.js`）。可直接复用已内置的解析器：`acl-anthology-html`、`dcase-proceedings-html`、`zenodo-json`、`isca-html`、`pmlr-html`、`ismir-program-json`、`eccv-virtual-json`、`cvf-html`、`ijcai-html`、`neurips-proceedings-html`，或三类离线清单解析器（`ieee-local-manifest`、`acm-local-manifest`、`openreview-local-manifest`），按实际官方域名设置 `allowedHosts`、`recordPath` 和 `pdfPath`。若是新的核心音频会议家族（不在现有 28 个 `CORE_AUDIO_CONFERENCE_FAMILY_LABELS` 家族中），同步在 `scripts/lib/conference-filter.js` 登记家族标签并固定旧策略 SHA 兼容窗口；属于已有 28 个家族的 `2025+` 新年份会自动匹配。

### 第 2 步：确定性 PDF 抽取（默认 `enhanced`）

新会议批次默认使用布局增强版抽取器 `scripts/conference_layout_extractor.py`（环境变量 `PD_CONFERENCE_EXTRACTOR_PROFILE` 默认为 `enhanced`，旧别名 `PD_CONFERENCE_EXTRACTOR_VERSION` 仍兼容；历史冷重放自动识别并保留冻结的旧版抽取器 `scripts/conference_extractor.py`）。布局增强版相对旧版补齐了与日更一致的版面与证据能力：

- **双栏感知文本重排**：消除 IEEE、ISCA 等双栏排版中左右栏文本交错。
- **288 DPI 高清自适应插图裁切**：兼容图注位于图上或图下、跨栏图与旋转页，并保持单图 2 MiB / 整篇 24 MiB 安全上限。
- **结构化表格与首页作者机构抽取**：覆盖 Booktabs 横线表、严格网格表、旋转 `sidewaystable`、跨页续表拼接与音频指标无框表回退，同时接入 `pdf_author_extract.py` 首页几何作者抽取并保留官方元数据机构字段。

核验作者解析优化前的增强版回执时，`conference-extract.py` 先核对实现摘要和五个依赖文件的摘要，再从本地 Git 读取固定版本，在临时目录运行旧版验证。缺少对应 Git 对象或摘要不符时停止。请保留完整历史。旧回执通过重放后仍属于原版本，不能把它当作本次新抽取的回执。

如需回退旧抽取器验证，可显式设置 `PD_CONFERENCE_EXTRACTOR_PROFILE=legacy` 或向 `conference:extract` 传入 `--extractor legacy`。

### 第 3 步：依次运行获取、筛选、处理与发布

```bash
# 1. 官方目录与 PDF 获取（以 neurips-2026 为例）
npm run conference:acquire -- catalog --provider neurips-2026 --conference-id neurips-2026 --year 2026 --apply
npm run conference:acquire -- download --provider neurips-2026 --conference-id neurips-2026 --year 2026 --apply --concurrency 4 --retries 3
npm run conference:acquire -- verify --provider neurips-2026 --conference-id neurips-2026 --year 2026

# 2. Discovery 与全集离线摘要取证
npm run conference:discover -- --apply --adapter official-proceedings --conference-id neurips-2026 --year 2026 \
  --metadata "$PWD/data/runtime/official-conference-acquisitions/neurips-2026/metadata.json" \
  --pdf-root "$PWD/data/runtime/official-conference-acquisitions/neurips-2026" \
  --acquisition-root "$PWD/data/runtime/official-conference-acquisitions/neurips-2026" \
  --candidate-output neurips-2026.json --report-output neurips-2026-report.json
npm run conference:evidence -- plan --catalog neurips-2026.json --report neurips-2026-report.json --run EVIDENCE_UUID
npm run conference:evidence -- apply --catalog neurips-2026.json --report neurips-2026-report.json --run EVIDENCE_UUID --all --expected-total N

# 3. 会议筛选（含高召回关键词预筛叠加层）
npm run conference:filter -- spec --catalog neurips-2026.json --report neurips-2026-report.json --evidence-run EVIDENCE_UUID --output neurips-2026-filter.json
npm run conference:filter -- prepare --catalog neurips-2026.json --report neurips-2026-report.json --evidence-run EVIDENCE_UUID --spec neurips-2026-filter.json
npm run conference:filter:run -- --apply --catalog neurips-2026.json --report neurips-2026-report.json --evidence-run EVIDENCE_UUID --spec neurips-2026-filter.json --filter FILTER_UUID --owner filter.worker

# 4. 统一分析、评分、Reader 与页面暂存（也可用 conference:queue 配合 PD_CONFERENCE_QUEUE_CONCURRENCY 编排多会）
npm run conference:process -- --apply --catalog neurips-2026.json --report neurips-2026-report.json --filter FILTER_UUID --concurrency 3

# 5. 生成、三层审查、正式推送与线上验收
npm run conference:publish:generate -- --conference-id neurips-2026 --process-id PROCESS_UUID
npm run conference:publish:push -- --conference-id neurips-2026 --process-id PROCESS_UUID --review-first
npm run conference:publish:verify -- --conference-id neurips-2026 --process-id PROCESS_UUID
```

- `review` 阶段自动复用 `passed_image_registry`，避免重审未变页面的已通过图片。
- `push --review-first` 在同一把博客仓库锁和图床仓库锁内完成独立审查和正式推送。审查结束时按推送规则复核来源与两仓快照，落盘并重读通过凭证后检查两个索引，再提交和核对远端。需要单独检查审查结果时，仍可先运行 `conference:publish:review`，再运行 `conference:publish:push`。
- 正式 `push` 在提交前核对来源、审查凭证、索引与精确差异。排查问题时可加 `--dry-run` 单独检查，这一步不会创建提交或推送。
- 正式推送默认每隔 20 秒查询 GitHub Pages 部署状态，最多等待 600 秒。对应设置为 `PD_PAGES_DEPLOY_POLL_SECONDS` 和 `PD_PAGES_DEPLOY_TIMEOUT_SECONDS`。传 `--no-wait-deploy` 只跳过部署等待，仍会立即检查网址，旧站点可能尚未更新。推送已成功时先核对远端提交，再补齐部署和网页验收，不重复推送。

### 第 4 步：可选批后相对分校准与运行记分卡

```bash
# 对已完成会议做只读批后瑞士轮 Bradley-Terry 相对分校准（--dry-run 离线排程，--live 执行比较）
npm run digest:calibrate -- --conference-process PROCESS_UUID --dry-run

# 查看会议流程的阶段耗时、KV 前缀缓存命中率与推理 token 占比
npm run digest:scorecard -- --workflow conference --date YYYY-MM-DD
```

### 第 5 步：在门户登记会议目录

在伴生门户仓库 [audio-research-portal](https://github.com/nanless/audio-research-portal) 的 `data/conference-directory.json` 的 `entries` 中新增该会议元数据（`id`、`venueId`、`name`、`fullName`、`year`、`summaryPath` 等），确保门户会议目录页与客户端离线会议筛选同步识别。若尚未登记，`conference:publish:generate` 会向 stderr 发出非阻断软提示。新增会议简称时，同时核对六端 58 键规范会议显示名映射（门户前端、macOS Swift 与 WebView、Android Kotlin）及三步分隔符归一化规则（原键 → `-` 转 `_` → 去 `_` 紧凑匹配）与 ASCII 年份校验，避免新会议简称在不同端显示不一致。

## 与全历史重写的衔接

单个既有日批次可查 [`history:resume`](history-rewrite.md)。全历史会议页优先走 `history:conference-local-sources → history:inputs → history:conference-projections → history:plan` 后进入直接重写队列，不要求先跑旧账本或执行状态，也不把旧全文、任意路径或旧解读直接塞进正式分析。

会议来源只读取本地来源清单已绑定的 metadata/PDF SHA 和冻结页面对应记录，本轮解读所需图片从 PDF 在系统临时目录准备。

本地文件缺失或损坏只使该项失败，不转入来源对照表（crosswalk）或备用 arXiv 获取。

arXiv 来源根据冻结页的单一 arXiv 线索，每个新的来源获取序号都重新获取官方文本、PDF、runtime metadata 和 manifest；同一获取序号恢复时，先核验并复用原四文件。

只有明确命名的 arXiv 新获取失败备用记录才能进入来源对照表，不能任意调用备用链。

只有当前官方 PDF 返回 404 后才可尝试同 ID 历史版本，文本须来自实际选中 PDF，引用使用核验的 `sourceVersion`，不能把获取序号当论文修订号或猜成 `v1`。

ICML/OpenReview 替代 PDF 默认拒绝，不能以相似题目替换来源。经用户授权的跨标题预印本例外仅为 `conference:icml:2026:openreview-forum-id:n1mAjfRDZ6`，由代码白名单绑定 poster/forum、固定 SSRN 题目与作者、DOI 及 PDF、凭证和来源的 SHA。

浏览器文件只经受控 `--import-file` 导入，记录 `networkResponseObserved: false`；计划、模型输入和页面都须显示不是会议 camera-ready 定稿，不能推广到其他论文。完整来源和发布要求见历史文档。

历史直接发布依次完成计划、生成、独立审查和精确发布，保留旧 URL、会议汇总及任务页。`publish --apply` 在共享锁内写入文件、提交、推送并核远端。参数和中断恢复见[历史发布](history-direct-publication.md)。

每篇仍只允许一个写入者，请求用量和检查点保留；来源、Reader 或标签规则变化按实际指纹及迁移要求处理，不无限复用旧通过。每次直接重写的质量审查都是正常阶段，不能当作可省略的试点。发布范围是否排除视觉或允许豁免取决于用户明确要求，命令示例不能代替用户授权或决定；Git 到达远端仍不能替代部署和页面核验。

## 会议恢复与迁移执行细则（从 AGENTS.md 归口）

会议处理与迁移的低层执行细则（迁移并发与私有后处理池、后处理减权与来源纠正、保存稿零请求采纳、普通重试原表提示 `--reader-retry-guidance`、重复核验合并作用域、混合失败集与后续窗口、原评分准入、零请求人工修正、博客拒稿维护与认证 PDF 出版视图、作者与图片批核超时预算）已完整归口至[会议恢复与迁移执行细则](conference-recovery-reference.md#会议恢复与迁移执行细则从-agentsmd-归口)。日常命令入口与通用约束仍见 [AGENTS.md](../AGENTS.md) 与[操作手册](../SKILL.md)。
