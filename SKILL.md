# 音频研究工作台操作手册

本手册按执行顺序给出日更、官方会议与历史博客更新的操作步骤；硬约束以 [AGENTS.md](AGENTS.md) 为准（重叠时以 `AGENTS.md` 为准，本页不放宽限制）。模块映射见[三流程与共享核心](docs/three-workflows.md)，配置见[安装配置](docs/setup.md)，开发与验证速查见[开发者一页速查](docs/developer-quickstart.md)。

修改文档或提示词须同时遵循[把技术写清楚](skills/clear-technical-writing/SKILL.md)与[项目写作约定](docs/writing-guide.md)，写作调整不得改变执行限制。

## 初次阅读与基本规则

先看[项目导读](docs/project-guide.md)分清公开网站、阅读应用与内容生产；正常任务直接进入对应流程，实际失败或维护旧记录时再查恢复章节。

核心术语（完整表见[术语说明](docs/writing-guide.md#术语先解释再统一称呼)）：**Reader** 指论文解读长文；**父稿 / 子稿**指恢复依据的原稿及派生新稿；**CAS** 指写入前校验原稿未变的保护；**从原文件重新核验**指重读磁盘原文件而非复用上次通过字段。“必须”“禁止”“仅”与多条件同时满足要求不可拆分；只读核验通过不授予请求、写入或发布权限。

## 持续授权与执行选择

用户已持续授权三条流程中为提升效率或成稿效果所需的全部付费轮次、失败恢复、局部修正、完整重生成与审查，不逐篇、逐轮或逐阶段再索付费确认（详见[持续授权](AGENTS.md#持续授权以效率和效果为准)）。

先跑完选定全批正常流程，再仅续可重试失败集，优先复用合格来源、检查点、成功稿与已付响应。旧清单的轮数与响应上限只是单窗口技术上限，耗尽时先判根因（共性误报、正常付费恢复或来源绑定人工修正），必要时登记含完整前序历史的新窗口。旧许可、原计数与费用不得改写或清零，新增消耗另记，来源、质量与发布门禁不可绕过。

## 运行前

以下任一项未通过先停止，不用生产任务测试配置：

1. 运行只读体检 `npm run doctor -- --offline`（探测 arXiv 时把 `--offline` 换成 `--network`，两者互斥）；核对 `pwd` 展开后等于 `$HOME/code/github_repos/audio-research-workbench`；确认 `npm run workspace:role -- status` 为 `daily`（历史命令凭本机跨角色开关在此运行，不进废弃工作区）。
2. 确认 Node、Python、依赖与 `.env`（`0600`）正常；主及启用副模型均为 `muse-spark-1.3-contributor`（上限 `xhigh`，默认按阶段分级推理，见[模型与预算](AGENTS.md#模型代理并发与预算)）；Muse 与 arXiv 强制走项目 HTTP CONNECT 代理（Node 握手预算 60 秒）。多账号池默认到期优先（`PD_LLM_ACCOUNT_POOL_STRATEGY=expiry_priority`），可用 `npm run llm:accounts:quota -- sync` 与 `npm run llm:accounts` 核对额度。
3. 确认真实博客仓库无与目标日期重叠的人工修改；三流程错峰运行并持共享博客锁。
4. 所有脚本、测试与检查须在沙箱外执行；严禁将 `data/`、`logs/`、`.env`、缓存或密钥纳入 Git。

运行期异常先停再查：

- **超时或长挂起**：按[连接排障](docs/troubleshooting.md#2-主模型请求失败超时或空响应)区分系统挂起与本地同步阻塞；共性故障停稳修复验证后沿原清单续跑。
- **费用保存失败**：立即停止新请求，保全真实响应与原消费，不作传输重试（[费用故障](docs/troubleshooting.md#费用记录保存失败)）。
- **认证 401**：即停生产并保存在途稿；多账号池在独立诊断中用真实模型、路由与代理逐号做最小请求并正常记账，不因单号 401 误判全池失效或暴露密钥/凭据指纹；恢复前确认可返回完整非截断响应。

## 1. 日更

```bash
npm run digest:prepare -- YYYY-MM-DD --wait-deploy
# digest:api 等价；日更默认不生图，旧 --no-visuals 仍兼容
```

仅北京时间当天允许从抓取开始。默认入口先同步博客远端，仅按已发布独立论文页去重，并向前重叠覆盖旧编号与时间见证后才筛选（[抓取边界](docs/daily-fetch-boundary.md)）。上一已发布批次原输入字节不可重放时先保留失败；更早完整五文件及发布页仍可核验时，用 `npm run fetch:witness:prepare -- --date YYYY-MM-DD --source-date YYYY-MM-DD` 登记恢复，再向同日日更传入 `--fetch-witness-recovery-manifest`（仅扩重叠，不重置去重与费用，[旧检查点恢复](docs/daily-fetch-boundary.md#published-input-drift-recovery)）。

日更持续遵循 2026-11-02 不再生图要求；入口完成抓取、预筛、LLM 筛选、官方 HTML/PDF 四文件封存（`data/runtime/daily-fresh-source-runs/<runId>/sources/<arxivId>/generation-000001/`）、分析、Reader、评分、标签、生成、审查、推送与不生图登记（论文原图获取、核源、展示与审查照常执行）。筛选后、分析前须[逐篇独立重拉官方 HTML 与 PDF](docs/daily-fetch-boundary.md#脚本怎样处理筛选阶段的官方全文)，禁止用筛选材料代替首次封存。分析与恢复只读四文件，模型用图仅在系统临时目录准备，来源缺失或 SHA 不符须在请求前停止。

上例传入 `--wait-deploy`，脚本推送后先等待 Pages 部署并逐页核验，成功后登记不生图，再重读 `digest:status`。省略该参数时，脚本登记后返回，须另行核验网页并重读状态。两种方式均须按[收尾步骤](docs/onboarding.md#推送后继续核验网页)核对完整标题和最终结果。

```bash
npm run deep -- --date YYYY-MM-DD
npm run batch
npm run api:reader:refresh -- --all --date YYYY-MM-DD --concurrency 5 --scoring-and-reader
npm run digest:prepare -- YYYY-MM-DD --from generate
npm run digest:prepare -- YYYY-MM-DD --from review
npm run digest:prepare -- YYYY-MM-DD --from push
```

恢复命令不重抓历史日期、不读旧缓存。`api:reader:refresh` 默认并发 5（1–60）、总轮数 3（`--rounds 1–10`），仅续可重试项，遇来源计划、运行级或存储故障即停。显式追加付费清单与已签稿尾修（`--reader-signed-corrections`，绑父稿 CAS 与原 DOM 表证明、不增请求）见[恢复预算](docs/reader-explicit-retry.md)与[签名稿修正](docs/reader-explicit-retry.md#已签稿的事实修正)。`reanalyze` 为显式全量重分析，每篇仅首次准备重置一次，后续轮沿原候选与预算续跑。

## 2. 官方会议

```text
conference:acquire → conference:discover → conference:evidence
  → conference:filter / conference:filter:run → conference:process
  → conference:publish:generate → conference:publish:review
  → conference:publish:push → conference:publish:verify
```

常规流程与新会议接入见[会议流程](docs/conference-workflow.md)；新会议从 `conference:process` 调用公共引擎，页面维护与恢复用 `conference:migrate-process`。核心门禁如下（完整字段、证明与低层边界见[会议恢复与迁移参考](docs/conference-recovery-reference.md)）：

1. **外层并发与后处理池**：`conference:process` 默认并发 1、`conference:migrate-process` 默认 3（`--concurrency 1–60`）；`--postprocess-concurrency 1–5` 控硬禁模型重暂存与汇总线程池。固定本地 PDF 提取器或页面渲染器子进程超时首轮收集，结束后仅对该组各串行正常重试一次（[本地超时恢复](docs/conference-recovery-reference.md#固定本地程序超时后的单次恢复)）。
2. **仅更新页面与后处理减权**：完整会议更新展示先核全成员状态再显式迁移重暂存，复用合格分析与费用；已有 `publish.json` 的旧 process 不重复 `generate`，既有 URL 转走历史维护。`--postprocess-only` 硬禁模型（`--preserve-failed-readers` 留存失败稿，禁与重试或清单混用）；调度前锁内零请求采纳已完成子稿或复验活跃候选（[只更新页面](docs/conference-recovery-reference.md#已有完整会议只更新页面)）。
3. **失败续跑与追加窗口**：全批后处理并报告完整失败集后加 `--retry-failed`；原窗耗尽按[持续授权](AGENTS.md#持续授权以效率和效果为准)传 `--retry-failed --recovery-manifest ABSOLUTE_PATH`（`conference-recovery-grant`，每窗 3 轮 / 6 响应 / 2 全文，分账保旧；次轮起持久禁失败非 Reader 阶段，[独立付费恢复](docs/conference-recovery-reference.md#原额度耗尽后的独立付费恢复)）。
4. **零请求修正与来源纠正**：少量完整失败集仍有真实活跃候选时用 `--reader-corrections`（1–8 既有节点、硬禁模型与网络、绑原 CAS，[零请求修正](docs/conference-recovery-reference.md#最后失败集合的零请求-reader-修正)）。认证 PDF 资源或单句核心纠正用 `--postprocess-only --source-corrections ABSOLUTE_PATH`（资源与核心权限严格分离，[认证来源纠正](docs/conference-recovery-reference.md#认证来源事实的零请求纠正)）。
5. **博客拒稿维护与独立 PDF 出版视图**：会议审查（默认 5 并发、支持 1–32，先单篇后汇总以复用零告警已审图）出现普通内容拒稿时先等全批结算，再交正常 Reader 维护（`pending` 禁普通迁移漂移基线；修主分析或评分改用 `--review-reanalysis-manifest`）：

```bash
npm run conference:migrate-process -- --apply --catalog CATALOG.json --report REPORT.json --filter FILTER_UUID --from PROCESS_UUID --concurrency 5 --reader-review-feedback /abs/review-reader-maintenance/BATCH_UUID/manifest.json
# 原维护窗耗尽后追加同批独立下一窗：附 --reader-review-window /abs/.../windows/WINDOW_UUID/manifest.json
```

每窗上限 3 轮 / 6 响应 / 2 全文，保留原主文、核心摘要、评分、标签与费用，完成后重暂存全会再 `generate → review → push → verify`（[博客拒稿维护](docs/conference-recovery-reference.md#博客拒稿后的正常-reader-维护)）。图片拒稿可先派生同篇认证 PDF 裁切或完整原页重审，残余语义再交 Reader 维护（[独立出版视图](docs/conference-recovery-reference.md#认证-pdf-的独立出版视图)）；批核超时见[本地页面排障](docs/troubleshooting.md#本地页面冷核超时)。论文须具备真实会议身份、官方 PDF 与来源 SHA，仅 PDF 不推断 HTML DOM，不补造 arXiv ID。

## 3. 历史博客更新

```text
history:inventory / history:conference-local-sources → history:inputs
  → history:conference-projections → history:plan → history:sources
  → history:metadata → history:run → history:aggregate
  → history:publication: plan → generate → review → publish → status
```

完整参数见[历史重写](docs/history-rewrite.md)与[独立历史发布](docs/history-direct-publication.md)。按冻结页面范围去重且同篇只分析一次；每轮 arXiv 重拉官方四文件，会议元数据与 PDF 须 SHA 核验；旧分析、旧博客、旧图片不入输入。`publish --apply` 在共享锁内统一激活、提交、推送并核 OID，禁旧 `activate --apply` 绕过凭证。暂停后用 `history:resume -- --plan ...` 续跑（旧已存在任务用 `history:resume -- status|analyze --run-id ...`，不新建旧任务或重置预算）。ICML/OpenReview 替代 PDF 默认拒绝，唯一授权例外仍仅 `conference:icml:2026:openreview-forum-id:n1mAjfRDZ6`（核固定 SSRN 元数据与 SHA 并注明非 camera-ready，不可推广）。

## 批次与失败恢复顺序

先完成选定全批正常轮次并落盘，再仅续可重试失败集（默认 3 轮），保留合格项、来源、检查点与费用。共性校验误报须停产用真实保存稿复现、修复并补正反回归后再重验，禁借改代码清零计数或费用。

- **原余额恢复**：完整重验出现新阻断且双签名确认旧组消失时可续原余额；全文用完 2 次后，仅 1–8 个旧 SHA 绑定既有节点完整覆盖且无全文回退的安全局部补丁可继续（[原余额恢复](docs/reader-explicit-retry.md#正常候选中的原余额)）。
- **表与资源核验**：生成、恢复与冷重放共用认证 PDF 取证；仅原表头或表注唯一对应时支持单位，保留同名 `Dim` 列与几何行带，已有引文已完整通过时不误补他表片段；资源校验区分待验条件、缺失证据、第三方链接与作者发布。
- **事实反馈与人工收尾**：来源绑定事实反馈先在论文锁内持久化未完成义务再发请求，未完成义务与最新失败阻断发布。多轮后少量顽固项按完整失败集走来源绑定人工清单（`manualHandoff` 仅报告建议不授额度，见[批次规则](docs/three-workflows.md#全批轮次与失败集合)与[会议人工收尾](docs/conference-recovery-reference.md#最后失败集合的零请求-reader-修正)）。

### 日更耗时控制与尾部收尾

性能观测与边界见[性能说明](docs/daily-performance.md)，按六步执行：

1. 生产期间冻结共享实现；整轮后收集完整失败集并分清根因，不为规则误报反复发请求。
2. 恢复方案同步核对 CAS、全部阻断问题、来源、父包义务与原预算；`[reader-next-request-plan]` 不授资格；仅获准局部响应时用 `withReaderLocalRequestsOnly` 减权。
3. 人工清单一次覆盖当前失败集并绑节点与来源；名额为 `min(15, max(10, floor(N/10)))`（`PD_DAILY_CORRECTION_LIMIT` 为 1–15 且只抬不降）；新增付费按持续授权直接安排并分账留旧。
4. 进度读阶段日志与检查点；`digest:status` 为原文件冷核，不当秒级轮询，仅在发布或豁免变更后重跑。
5. 共性代码修复以真实保存稿复现并跑正反回归，稳定后分批中文提交、合并站点推送。
6. 常规单测用隔离临时目录，不依赖 `data/current`；性能实验不改正式数据，不把局部微基准外推为全日更降幅。

### 已完成主文的专项恢复

仅改 Reader 完成后须以原父子签发上下文只读核验，保存前阻断 Reader 之外上游漂移（图下载/清单/叙述合同属合法产物），不重签原摘要、评分与标签（[事实反馈恢复](docs/reader-explicit-retry.md#已完成主文的独立-reader-事实反馈)）。单修核心摘要用 `reanalyzeSelected(ids, { coreFeedbackFiles })`：锁内归档原包，逐字保护其余十二节并正常复核八维评分及必要 Reader，保留原历史与费用。

<a id="共享内容与prompt"></a>

## 共享内容与 Prompt

三条流程共用 `analysis-engine.js`、`deep-analyzer.js`、当前 Prompt 与来源守卫：

- **正文与评分**：13 节主分析，`核心摘要`（`executive-abstract`）`700–1,400` 汉字（目标 `850–1,150`）、`10–26` 句、3–4 段全景导读；Reader（`structured-pipeline`）5–9 节（推荐 5–7 节、标题直写问题或机制，禁“功能锚点 + 冒号”）、5000–18000 中文字（新稿散文至少 4500 个汉字）、0–4 术语桥（`conceptBridges`）、`implementationSpecs` 及自然 4 段式原图（不再强制 `> **看图路径：**`）；评分用 `type-aware` 八维全 0–10 分制、代码重算封顶 10；历史存稿冷核按原 `schemaFingerprint` 兼容。
- **分类词表**：400 项九维中文首选（仅 8 个既定英文专名配中文别名），总目录完整，单篇只显直接命中项与祖先路径且页头分类仅一次（[标签规则](docs/tag-display-policy.md#三条流程共用的目录与呈现)、[页面切换](docs/tag-display-policy.md#已发布页面切换到当前呈现)）；会议与历史发布前核站点双份版本目录与本批快照。
- **表、公式、原图与 Prompt**：表格须对应原 DOM 或完整数字/单位引文，禁拼造占位结果表（`reader_placeholder_result_table` 对新稿与存稿同效）；展示公式写原 TeX；作者与资源逐项核源。日更异常或黑底不可读 SVG 可按四封存来源派生认证 PDF 完整原页并图审。Prompt 以 `scripts/lib/prompt-contracts.js` 为准（首围栏代码块），旧提示词经 `scripts/lib/git-prompt-evidence-index.json` 从 Git 冷重放，不补签旧结果。

## 审查、发布与完成

```bash
npm run blog:generate -- --date YYYY-MM-DD
npm run blog:review -- --date YYYY-MM-DD
npm run blog:push -- --date YYYY-MM-DD
```

- **审查与复用**：只读最终页并过 Markdown 与 Hugo 门禁；通过页按“路径 + 内容 SHA”永久复用；内容拒稿仅在新旧协议均合法 SHA 且不同时可同字节重审；普通内容拒稿先留档继续其余页再汇总阻断，服务/存储/字节漂移或凭证损坏即停。
- **图审与人工审查**：区分送审位置“图片 K”、封存 DOM“论文图 N”与印刷“Figure M”（共用导读段须标双重归属）。独立人工审查用 `gpt-6.1-sol/high`，`files` 与受控 `machineAssets` 分离且并集等于生成清单（[独立审查](manual/README.md)）。
- **重发布与不生图**：已发布完整日批仅改呈现用 `npm run blog:generate -- --date YYYY-MM-DD --republish UUID` 后正常审查推送（[重发布协议](docs/data-format.md#同来源同分析的日批重发布)）。推送仅提精确差异并核远端 OID。单独运行 `blog:push` 后，若尚未登记，可用 `npm run digest:prepare -- YYYY-MM-DD --from visual --wait-deploy` 从网页核验继续，不重复推送（[登记失败恢复](docs/troubleshooting.md#11-不生图登记失败)）。

若未传 `--wait-deploy` 且脚本已登记，分步执行以下命令。无需再次登记。

```bash
npm run verify:web -- --date YYYY-MM-DD --deploy OID --wait
# 网页核验成功后重读状态
npm run digest:status -- --date YYYY-MM-DD
```

完成判定须全部满足 [AGENTS.md 的六项完成定义](AGENTS.md#日更完成的六项)（数据与来源、审查、远端发布、Pages 部署、逐页 `verify:web` 与完整标题核验、不生图登记与重读状态，见[发布后网页核验与收尾](docs/maintenance.md#发布后网页核验与收尾)）。`npm run verify` 覆盖固定 Hugo、全仓语法、JS 单测、三组 Python 单测、文档一致性与只读数据检查；macOS / Android 客户端测试分别由 `client-macos` / `client-android` 覆盖。整批 Manual 与社交发布已退役，旧记录留[兼容目录](manual/README.md)。
