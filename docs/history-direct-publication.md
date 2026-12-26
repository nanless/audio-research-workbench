# 历史重写结果的审查与发布

历史发布线与日更、官方会议保持齐平维护，共用 401 项九维词表、Studio Monograph 2.0 呈现、分级推理审查及 `markdown_hugo_gate` HTML 门禁。文章只列实际所选概念及祖先导航，祖先不写入直接标签，总目录保留完整。`history:publication` 在规划、生成、审查、激活和推送前核对站点双份词表目录及原快照；缺少本批SHA时先完成受控同步，不能让旧来源记录被重签或新标签被静默隐藏。详见[统一标签规则](tag-display-policy.md#三条流程共用的目录与呈现)。

`history:publication` 发布[全历史重写流程](history-rewrite.md)生成的页面。程序读取冻结的重写计划、对应执行记录、汇总范围证明、完整单篇暂存页和汇总，逐项核对保存的文件。历史和日更各有独立的输入与发布凭证。读到已经签发的旧记录时，程序按该记录的原格式复验。

全历史发布在当前工作区进行，发布前停止其他日更、会议和历史发布任务，同步代码与博客最新远端 `main`，按 [AGENTS.md](../AGENTS.md) 核对角色、基线和任务范围。入口已经存在，不表示某次历史现场已完成重写或发布。

## 开始前确认

- 已完成同一历史计划的单篇、每日、会议及任务页暂存，范围与冻结清单一致。
- 代码和博客远端基线已同步，其他发布任务停止，目标页面没有未知人工修改。
- 已记录用户本次实际确认的视觉范围；命令示例不能替用户排除视觉或授予豁免。
- 使用这一轮实际生成的计划、执行记录和汇总对应文件，不拼接另一轮的成功状态。

## 发布顺序与页面覆盖

```text
记录用户确认的本次视觉范围
  → 建立不可变发布计划
  → 生成私有待发布文件
  → 检查文件和 Hugo 构建，审查文本及图片
  → publish --apply 持有共享博客锁
       ├─ 核对并写入目标页面，恢复中断写入
       ├─ 只提交允许的差异，生成单父提交
       ├─ 推送并核验远端身份及 main OID
       └─ 保存发布凭证
  → status 再次核验远端
  → verify:web 核验部署和所有目标网页，再读 status 核对本次结果
```

完整发布要求页面对应清单覆盖冻结 inventory 的全部页面。需重写的论文页、每日汇总、会议汇总和任务页数量由本次计划推导，不能拿既有某次计划的 107 个日汇总、3 个会议汇总及 193 个任务页作通用门槛。`retainedPages` 列出的保留页必须与原 Git 基线逐字一致。

发布前，程序从实际 `content/posts` 页面文件重新计算“重写页数 + 保留原样页数 = `inventoryPageCount`”，并把完整 `pageCoverage` 写入输入证明。发布计划再次核对数量关系、允许变更的精确差异，以及保留路径与生成路径不交叠。

缺页、未暂存论文、缺汇总、生成文件 SHA 与原记录不同，或博客基线已经前进，都会拒绝发布。一个完成布尔值不能代替这些实际文件检查。

### 同一论文的客户端附件怎样更新

历史日更页重写时，客户端引用信息也可能变化。若已跟踪的同名附件内容不同，规划和生成会从对应的 Git 基线读取原页和四份附件，逐项核对工作区字节、原页冻结摘要及新旧页面的日期、arXiv 编号、附件路径和内容摘要。只有同一篇正式论文独占、同一暂存来源生成的 `static/client/papers/日期/编号/` 下的 `citation.bib`、`citation.json`、`citation.ris`、`rethink-context.json` 可以按这条规则替换。刷新基线时也要重新核对归属。

附件不齐、其他页面共用路径、原始字节发生变化或引用身份不符时，先核对原始发布记录和暂存来源，保留冲突现场。不要通过删除旧文件来推进发布。普通同名图片和其他资源继续拒绝不同字节覆盖。安装前逐个文件核对原始摘要，后续审查和上线验收要求不变。

### 补齐同一天遗漏的工作台单篇

原日更重写计划和独立增补计划分别封存、分析并暂存自己的论文。原计划内已经完成的论文保留原编号、来源、稿件、审查记录和消耗。增补仅处理已由冻结清单、原始 Git 页面和新版身份字段共同确认的漏页。遇到原日仍有未覆盖单篇时，禁止用任一计划单独生成或发布缩小后的日汇总。

先发布原计划中已完整覆盖的其他日期。原计划要求范围外的保留页逐字不变，其中包括本次补齐的论文。提前替换这些页会使其他批次的原始基线失效。双计划发布须一次选中准入记录中的所有补充日期，每个日期必须覆盖原计划及增补计划的全部论文和页面。其他保留页继续对照原始摘要。当前接口不接受已修改保留页的自动重绑定。

使用对应工作区的绝对路径。下例中 `PLAN`、`REG`、`PROJ` 是原计划、注册表及汇总投影。`INVENTORY`、`RECEIPT`、`CATALOG` 分别是原冻结清单、清单凭证和原来源目录。`ADMISSION`、`EXTRA_PLAN`、`EXTRA_CATALOG` 是增补准入、计划和目录，`EXTRA_REG` 为增补实际执行的注册表。不得混用两份注册表或修改其原始状态。以下命令按步骤在 Bash 中预览。

```bash
inputs=(--plan-file "$PLAN" --registry-file "$REG" --projection-file "$PROJ"
        --inventory-file "$INVENTORY" --receipt-file "$RECEIPT" --catalog-file "$CATALOG"
        --supplement-admission "$ADMISSION" --supplement-plan-file "$EXTRA_PLAN"
        --supplement-catalog-file "$EXTRA_CATALOG" --supplement-registry-file "$EXTRA_REG")
npm run history:aggregate -- aggregate --dry-run "${inputs[@]}" --daily "$DAY"
npm run history:publication -- plan --dry-run "${inputs[@]}" --publication-id "$PUB" --paper-ids "$IDS" --waive-visuals
npm run history:publication -- generate --dry-run "${inputs[@]}" --publication-id "$PUB" --paper-ids "$IDS" --waive-visuals
```

先停止两份注册表的写入。对准入记录的每个日期 `DAY` 核对当日成员后，把该步的 `--dry-run` 改为 `--apply` 保存汇总。双计划记录使用 `joined-daily-YYYY-MM-DD.json`，由本次发布按准入摘要和原始文件重新核验，与既有单计划状态记录分开。

`IDS` 为所有补充日期中原论文编号与增补编号的去重并集，以逗号分隔。`PUB` 为本次发布编号。每一步预览通过后再执行本步的 `--apply`，已有独立视觉处置时改用对应文件。生成后按下文常规步骤审查、推送和验站。准入或汇总通过均不能代替正式发布凭证。

## 已发会议怎样纠错

先核对原会议的 `publish.json`、发布提交、原页面路径和论文来源。保留原会议记录与原网址。同步代码仓和博客仓的远端 `main` 后，用核实的来源和修正稿建立新的历史重写计划，再为这次发布建立独立的发布计划。旧会议的审查结果不能充当这次历史发布的批次凭证。

逐项对照计划里的单篇、引用附件、图片、每日或会议汇总及任务页。选篇发布的自动覆盖范围见下文。如果错误还出现在计划以外的汇总或保留页，先停止，重新核实授权范围和页面对应关系。不得把保留页算作已纠错，也不得借纠错擅自扩大发布范围。

生成时若暂存分析仍带事实待办或最新失败，先回到分析阶段处理。历史发布器在复用审查结果前、语义审查后、安装页面和实际推送前读取原会议的独立 PDF 拒稿证据。同路径的原拒稿字节仍会阻断。文本拒稿登记的整组原句或表格片段在去掉空白后仍然存在，也会阻断。旧版 ECCV 4648 的证据同时要求原句与紧接的原表匹配。只改标题或加空格不能解除拒稿。这个检查不识别同义改写，表格、图片也不能靠原句消失证明已修好，仍须核对来源并通过本次完整审查。

## 明确视觉范围与持续不生图豁免

按用户 2026-11-02 起持续有效的不生图要求，历史发布支持直接在 `plan` 与 `generate` 阶段传入 `--waive-visuals`，由程序按统一契约生成与当前计划绑定的 `mode: waived` 视觉豁免记录（`--waive-visuals` 与 `--visual-disposition` 互斥，不可同时指定）。

如需自定义视觉处置文件（例如显式使用 `excluded` 声明仅发布正文范围），则按下面方式预先生成不可变记录。两种状态都不表示图片已完成；最终事务状态会显示 `published-with-visual-excluded` 或 `published-with-visual-waived`，视觉仍为 `complete:false`。

下面示例仅适用于需要独立记录文件的场景。`--reason` 必须替换为真实范围说明，不能把示例文字当授权；若用户明确豁免，应改用 `--mode waived` 并记录实际豁免，或直接使用 `--waive-visuals`。

```bash
npm run history:publication -- visual-disposition --apply \
  --plan-file /absolute/path/direct-plan.json \
  --mode excluded --scope full-history-publication \
  --reason '用户已明确确认本次只发布历史正文，视觉任务不属于本次范围。' \
  --output /absolute/project/data/runtime/historical-direct-visual-dispositions/full-history.json
```

输出必须直接位于配置的 `historical-direct-visual-dispositions` 目录。先写私有临时文件，再以不可覆盖链接保存；同一命令重跑时，先重新核验已有凭证自身的 SHA，以及计划、范围、模式、原因和声明来源，全部一致才保留原创建时间与字节。恢复只清理由已退出的同机写者留下、与已验证正式文件对应的临时硬链接；旧半截文件、未知链接或不同请求都保留并拒绝，不能因此推断新增视觉授权。下面 plan/generate 的 `--visual-disposition` 使用同一个实际输出文件。

这份清单同样没有生成器：可用 `node scripts/export-review-failure-manifest.js --kind historical-visual-disposition --publication PUBLICATION_UUID --out /absolute/skeleton.json` 从已保存发布计划导出 `planSha256`/`scope` 骨架；`mode`、`reason`、`requestedBy`、`createdAt` 和 `dispositionSha256` 仍须人工确认与签名，导出物不能被当作视觉授权。

## 生成、审查与发布命令

```bash
npm run history:publication -- plan --apply \
  --publication-id UUID \
  --plan-file /absolute/path/direct-plan.json \
  --registry-file /absolute/path/direct-registry.json \
  --projection-file /absolute/path/direct-aggregate-projection.json \
  --visual-disposition /absolute/project/data/runtime/historical-direct-visual-dispositions/full-history.json

npm run history:publication -- generate --apply \
  --publication-id UUID \
  --plan-file /absolute/path/direct-plan.json \
  --registry-file /absolute/path/direct-registry.json \
  --projection-file /absolute/path/direct-aggregate-projection.json \
  --visual-disposition /absolute/project/data/runtime/historical-direct-visual-dispositions/full-history.json

npm run history:publication -- review --apply --publication-id UUID
npm run history:publication -- publish --apply --publication-id UUID
npm run history:publication -- status --publication-id UUID
```

所有路径和 UUID 应使用该轮实际值。上述四个阶段都有 `--dry-run`，用于预览对应阶段；审查预览只执行程序检查与 Hugo 构建，不运行语义模型，不能当作正式审查通过。`--blog-repo ABS` 可显式指定博客仓库；review/publish 支持可选 `--message TEXT`，其中提交说明由发布阶段使用。

只有用户明确选择部分论文时，plan/generate 才传 `--paper-ids ID,ID,...`。此时若用独立视觉文件须设 `--scope selected-sample-publication`（或直接传 `--waive-visuals`），且只证明所选范围的发布，不能冒充全部历史页面已覆盖。当选定的 `--paper-ids` 完整覆盖某个历史日期的全部论文时，须先用同一份计划、投影和登记表生成当日汇总。程序会把单篇与 `YYYY-MM-DD.md` 纳入同一次发布计划。缺少任一应生成的日期汇总都会阻断发布。完整发布不传 `--paper-ids`，使用 `full-history-publication`。

旧发布计划和完整生成包已经引用的日汇总应保留原路径。纯 arXiv 计划换用新登记表后，程序会重读旧发布计划、生成清单、包内文件和原汇总，核对日期、成员、来源与每份文件的摘要。只有全部一致，才会把旧代汇总从当前候选中排除。旧代只能用于追溯。当前汇总仍须按本轮原件独立重建并逐字核对，同一日期候选的摘要不一致时停止。状态查询也不把旧代或未补齐的日期计入完成数。

### 用原论文 PDF 完整页修复裁切残缺

原批次全部审查结束后，先用 `history:review:recover` 核对失败全集。只把能定位到原始图片的裁切错误登记为 `geometry`。在新批次的 `history:publication` 命令中，给 `plan` 和 `generate` 同时追加下面两个参数。两步均先预览，再执行。

```bash
--geometry-manifest "$MANIFEST" --geometry-registry "$ORIGINAL_REGISTRY"
```

`MANIFEST` 指向 `history:review:recover -- prepare` 保存的完整恢复清单，`ORIGINAL_REGISTRY` 指向原批次审查时的登记表快照。两者都用绝对路径。常规的 `--registry-file` 仍指向这次发布使用的登记表。

仅支持单计划历史 arXiv 论文。只处理该论文唯一的阻断问题为图片裁切的情形。临时故障先走原审查重试。另有正文或其它问题时，清单中保留待处理项，先修订并复核新稿。发布器核对原稿、封存 PDF、原始失败记录和新旧暂存证明。模型拒稿还须匹配图审位置与真实请求开始和终态。原裁切图须能从同一 PDF 重现，并验证边缘缺陷或裁切线确实穿过印刷图注。内联 SVG 须能重现布局或依赖故障。证据不足时停止派生。

生成结果会给完整原页标注 PDF 页码和印刷图号，保留原 Reader、受审稿与原图。变更页仍须通过正常 Hugo、文本与图片审查。执行 `review` 与 `publish` 时，发布器按新计划重新核验来源和派生结果，无须再传这两个参数。

## 审查内容和续跑

页面正文、图片、模型路由及展示规则复用日更的 `publish-to-blog.py`、`publish_common.py` 及拆出的 `publish_llm_client.py`、`blog_core_summary_verifier.py`；不可变文件读写、Git 基线和远端读取统一由 `publication-file-primitives.js` 执行。历史适配保留冻结 URL、论文与页面集合、来源及计划 SHA，因而使用与日更不同的外层凭证，不能把这份凭证冒充日更批次。

正常 Reader 若保存 `authenticatedPdfTableEvidence`，生成与发布须通过共用的只读来源桥重放原 PDF、原表引文和行列单位证明。历史的 arXiv 与保留会议 PDF 都使用本次真实直改来源身份，不伪装日更封存目录或官方会议执行。来源文件、快照、稿件或表绑定变化会使原证明失效；不从页面提交的 PDF 路径或布尔声明授予能力，详见[表绑定数据协议](data-format.md)。

历史审查生成独立的图文审查凭证：审查模式（reviewMode）是 `historical-semantic-multimodal`，凭证本身的合同名是 `historical-direct-semantic-review`，两者不是同一个标识。模型审查前，程序先执行三组与日更对齐的确定性门禁：

1. 核对逐文件 SHA、front matter、标签协议、链接协议及特殊来源的非会议终稿披露。
2. 运行与日更一致的确定性 Markdown 发布检查（UTF-8 乱码 `U+FFFD`、内部评分证据锚点泄漏、完全重复长段、未转义裸 HTML/HTML-like 标签、裸 `$...$`/`$$...$$` 公式定界符及 Markdown 表格列数对齐）。
3. 执行真实 Hugo 构建并调用 `markdown_hugo_gate` 检查渲染后的 HTML 输出，再由独立 Python 协调器（`historical-direct-review.py`）通过发布公共模型接口审查逐页文本分块（带 `stage: publish.text`，自动套用 `low` 推理档与稳定 `prompt_cache_key`）及存在图片时的图文关系（带 `stage: publish.figure`，自动套用 `medium` 推理档）。审查结果只适用于本次历史发布。

`PD_HISTORY_REVIEW_CONCURRENCY` 默认 16，范围 1–32。历史 Python 审查只保留一个不超过并发数的活动页面窗口，读完本轮已结束结果后再补新页；普通内容拒稿继续其余页面，最后汇总为 blocked，不能签通过凭证。结构化 `scope=run` 错误先保存失败记录，再抛出异常并停止补新页，等待已经开始的页面结束。历史、日更和会议共享普通拒稿保留审计、运行级故障停止新派发的原则，具体异常分类由各发布适配器核验。

新写的发布计划、生成清单、审查记录、安装记录和推送回执使用稳定名称和结构指纹。读取已有记录时，程序按它原来的格式重新计算文件摘要。如果本次主动重审需要用新格式替换旧凭证，程序先按旧文件的 SHA-256 保存一份原件，再核对它没有变化，最后才替换工作文件。

每个通过的分块和页面保存可恢复的检查点。失败尝试（`attempt`）完整保留，不作为通过记录。每次运行中，每个实际派发的审查单元最多调用一次审查器，请求层仍保留自己的重试限制。

同一字节的内容拒稿在旧、新审查协议相同、缺失或非法时，不再次请求模型；只有原审查已完成，且两份协议均为合法 SHA、确实不同时，才可正常重审。修正内容也会形成新的输入身份。不能删除失败记录来解除门槛。

服务、余额或可信程序协议故障与论文内容错误分开处理。网络或余额失败不会永久阻止正常恢复；模型提到“实验协议”“不可用资源”不自动成为服务故障。模型建议改写最终文件时，按内容阻断返回生成或修复阶段，审查器不写回页面。

逐页通过记录永久按相对路径与实际页面内容 SHA 查找。模型、服务地址 SHA、提示词或实现 SHA、预算、并发、Hugo 或页面生成清单、计划元数据变化时，须重新执行当前批次的程序检查与 Hugo 构建，并生成新的审查凭证（review receipt），但不能重审内容 SHA 未变的页。只有页面内容 SHA 改变才重新审查该页；文本块可以复用各自输入 SHA 的通过记录。图片子审查同时绑定整页内容 SHA，避免图片 URL 不变、周围解释却改变时沿用旧结论。

核查新稿时，可在分块检查点和页面结果的 `reviewEvidence` 中查找输入、结果摘要和请求事件。重试可能有多个事件。旧通过记录没有这些明细时保留原状，不能据当前批次协议推断当时重审过。新文本块的输入摘要包括标题、分块位置和随块提供的上下文。图片审查通过时还须记录可读性和图中事实。若证据不足，回到生成或来源核验阶段处理。

当前审查协议仍计入批次的审查指纹（`review fingerprint`），用于生成新凭证及推送前校验。通过页面缓存不代替当前批次凭证，来源、基线和远端检查也不能省略。

### 已暂存的 arXiv 单篇如何处理审查退稿

只有整批页面审查运行结束后，才能登记需要重写的原始错误。仅限当前工作区内按原计划暂存、尚未签发发布凭证的 arXiv 批次。先保留审查时使用的登记表快照。下面的 `PLAN` 是原重写计划，`REGISTRY` 是该快照，路径均须为绝对路径。把 `GEN` 设为本批封存来源的代次。

```bash
args=(--publication-id "$ID" --plan "$PLAN" --registry-file "$REGISTRY" --generation "$GEN")
npm run history:review:recover --silent -- inspect "${args[@]}"
npm run history:review:recover -- preview "${args[@]}" --routing "$ROUTING"
npm run history:review:recover -- prepare "${args[@]}" --routing "$ROUTING"
npm run history:review:recover -- apply "${args[@]}" --routing "$ROUTING" --manifest "$MANIFEST" --paper-id "$PAPER_ID"
```

1. `inspect` 只读核对原计划、来源、页面和审查单元。若 `missing` 大于零，先按原审查流程补齐 `missingUnits`。已通过的整页会复用，图片预检退稿无需另补模型响应。
2. `ROUTING` 指向 JSON 文件，只有 `header` 与 `routes` 两个字段。原样保留检查返回的 `header`。对每条错误保留 `key` 并指定 `action`，组成 `routes` 数组中的一项。已核对原稿和 PDF 的数值问题可另带 `evidence` 定位字段。正文解读修订用 `reader`，须重算主分析和评分时用 `upstream`。暂时故障用 `retry-review`，汇总用 `aggregate`，呈现和图片边界问题分别用 `presentation`、`geometry`。后四类会保留在清单，须沿对应流程处理，不能视为通过。
3. `preview` 只读重放全部拒稿和已登记的引文，返回预期清单摘要，不派发请求。核对无误后，`prepare` 保存完整清单。把返回的文件路径赋给 `MANIFEST`。逐篇填入带 `arxiv:` 前缀的 `PAPER_ID`，再执行会调用模型的 `apply`。它先在锁内保存父稿、计数和待核事实，再检查真实响应、费用和新稿签发资格。若中断，使用同一清单和论文编号恢复。已派发却缺终态时会阻断，需先核实原账和候选记录。
4. 处理清单里全部正文和上游修订时，可用下列命令替代逐篇调用。并发数为 1 到 8。程序在同一把计划锁下处理各论文，逐篇更新登记表。单篇模型失败时保留其未结记录并继续其他论文。若出现鉴权、保存或核验故障，则停发新请求。用原清单恢复会核验已经采纳的稿件，缺少派发终态时不会重复购买。

   ```bash
   npm run history:review:recover -- batch "${args[@]}" --routing "$ROUTING" --manifest "$MANIFEST" --concurrency 3
   ```

5. 成功只代表单篇重新暂存。仍须按更新后的登记表重新生成汇总、规划发布、审查和验收。

#### 已耗尽、中断或放弃的未结恢复义务如何撤回

当历史拒稿恢复的未结义务已无法继续（轮次耗尽、派发中断或由操作者明确放弃）时，可用 `history:review:withdraw` 做受控撤回，让汇总与后续审查回到该篇恢复前已暂存的基线页面。撤回不是通过、不是恢复成功，也不会把旧失败候选变成新稿；原基线的真实审查仍会照常进行，内容仍会被拒绝。

```bash
npm run history:review:withdraw -- withdraw \
  --plan-file "$PLAN" --registry-file "$REG" --generation "$GEN" \
  --paper-id arxiv:2611.26000 --reason '恢复轮已耗尽，保留旧证并撤回未结义务' --dry-run
```

先去掉 `--dry-run` 预览，核对无误后再执行。`--registry-file` 必须是该计划的现行登记表文件；工具只接受仍处于 `staged` 且分析文件摘要与未结义务记录一致的恢复前基线。它拒绝已采纳结果、本义务已存在 `ready.json` 可采纳候选、父稿已被替换或不是现行登记表的输入，不改登记表字节。执行时在计划锁内先写出带摘要的 `withdrawal.json` 与旧义务、旧派发副本（另附旧候选、失败、恢复记录及费用事件的路径与摘要引用），再移走原位置的 `review-obligation.json` 与直接 `dispatch.json`。若该义务是在此前已采纳的父稿上开启的后续恢复轮，原事务留有 `prior-state.json`，工具会把该此前采纳状态原字节一并归档并恢复到标记位置，使 guard、聚合与后续审查回到真实的旧暂存结果；旧轮 `ready.json` 等采纳证明保留原处，不据此签发本轮通过。旧费用账本、旧失败与旧候选均保留。撤回后登记表与页面不视为新签或 recovered，汇总只看到恢复前的原暂存页，后续审查仍须真实通过才能发布。

#### 作者报告值与显示精度不一致时如何附上证据

仅向 `reader` 或 `upstream` 指定的原始错误附加 `evidence`。此字段只允许 `issueSha256`（原始错误完整对象摘要）、`targetSha256`（不含引文的原目标，包含其全部错误、旧签、原来源及次数）和 `fragments`。两个摘要按历史执行器的 `stableHash` 重算。单篇支持 1 至 8 个片段。每个片段只接受以下字段。

| 字段 | 核验方法 |
| --- | --- |
| `page`、`start`、`end` | 原 PDF 从 1 起算的页码，以及当前项目引文提取器在该页原始文本中的 Unicode 码点区间，从 0 起算，左闭右开 |
| `rawSha256` | 12 至 220 个码点的原始片段字节摘要，包含原换行 |
| `node` | 已签稿的 `field`、从 1 起算的 `line` 和单行不带换行符的 `lineSha256`。Reader 只能定位到 `apiReaderArticle`，上游还可定位到 `analysis` |

程序只从原四文件重新读取 PDF，并要求片段在原页准确位置唯一匹配。每段数值都必须与原稿对应行、被退回页面和原审意见有共同值。一个问题至少有两个不同的共同值，仅普通整数时至少有三个。引文只支持受限数值行和计量用语。核验通过才会用原句与固定核对要求替代这一项审查建议，要求保留作者原报和复算口径。其他原始问题、完整退稿记录及费用保留。不能提交手填解释、修正后的数值、外部链接或任意新指令。不能精确复现的引文会阻断准备和派发，不可把它标为已证实。

### 新批如何沿用已通过单篇的原始审查记录

旧批的全部审查单元都已结算、完整拒稿清单已经登记后，按正常入口生成新批。若原审查协议未变，直接运行正式审查，按共享缓存规则复用。若仅审查实现摘要改变，模型、路由、提示、分块、预算和格式均与原协议一致，可在新批第一次正式审查前核对原件。

下例的 `NEW_ID` 和 `NEW_SHA` 是新批的发布 ID 与生成清单中的 `generationSha256`。`MANIFEST` 是原批 `history:review:recover -- prepare` 保存的完整清单，`PLAN` 和 `REGISTRY` 仍指原计划和审查时的登记表快照。三条文件路径均用绝对路径。

```bash
reuse_args=(--publication-id "$NEW_ID" --generation-sha256 "$NEW_SHA"
  --manifest-file "$MANIFEST" --plan-file "$PLAN" --registry-file "$REGISTRY")
npm run history:review:reuse -- --dry-run "${reuse_args[@]}"
npm run history:review:reuse -- --apply "${reuse_args[@]}"
npm run history:publication -- review --apply --publication-id "$NEW_ID"
```

工具先核对两批范围和来源，逐篇比对正文、题名、图注上下文及附件，再重放原始文字分块和图像决定，核实对应请求的开始与终态。只有从未拒稿且证据完整的同一篇文章才可复制。汇总、改稿、图片变化及缺少原件的页面留给正式审查。原记录损坏、批次未结算或目标已开始审查时停止，不覆盖任何旧结果。

写入时持有博客锁，先调用正式入口执行新包的静态检查和 Hugo 构建。通过后原样复制符合条件的整页检查点，同时保存 `semantic-review-checkpoints/.review-reuse` 清单和目录外的 `review-reuse.json` 见证。原协议、原费用事件与共享缓存均保持不变。重启时仅接受完全相同的清单和原始字节。正式审查和发布前重新核对原件与清单，旧凭证、目标批次或当前实现有变化时停止。返回的 `verifiedPages` 只表示已核实的单篇数，仍须取得当前批次的审查凭证，再完成发布及网页验收。

## 写入、推送和中断恢复

独立 `activate --apply` 已被 CLI 禁用。真正写博客须使用 `publish --apply`，在与日更相同的 Git common-dir 共享锁内完成页面写入、提交、推送及远端核验。

中断恢复先检查每个目标文件，防止覆盖别人的修改。写入前的一致性检查（CAS）及写入意图记录 `activation intent` 只允许文件仍是原基线字节，或已经是本次目标 SHA；出现第三种字节立即拒绝。

提交只包含凭证精确允许的差异。程序分批执行 Git add，避免路径集合超过系统 `ARG_MAX`。提交已完成而推送失败时，恢复复用已有提交凭证（commit receipt），不重复创建提交。

如果新审查凭证对应的页面字节未变、页面已写入但尚未推送，activation intent/receipt 可重新绑定新 review SHA；已有提交凭证也可重新绑定新 review/activation SHA。恢复仍严格核对博客 `main`、工作区角色、基线 HEAD、路径白名单、逐文件 SHA、Git 精确差异、远端身份和 OID，不能通过更新凭证间的对应关系，掩盖来源或文件内容已经变化的事实。

重绑定也属于写入操作。内部激活接口以 `apply: false` 预览时只返回拟保存的激活记录，不改写已有激活记录或凭证；独立激活 CLI 的禁用规则不变。

## 远端与网页验收

默认 `status` 再次查询真实远端，只有 receipt、远端身份及 `refs/heads/main` OID 对应，才允许进入 Git 发布终态。`status --live-remote false` 仅作离线诊断，不会给出完整发布状态。

状态输出的 `planSha256` 和 `publicationPlanSha256` 都指本次独立发布计划；`rewritePlanSha256` 指该计划绑定的历史重写计划。`history:status` 使用后者核对当前历史计划，不能直接比较两个不同用途的 SHA。重写身份缺失、无效或不匹配时仍阻断完成；新增状态字段不改写旧计划或发布凭证。

远端提交核验通过只证明 Git 发布成功。历史发布的 `status` 还要求实时远端核验、有效视觉排除或豁免、部署和网页验收均通过，才返回 `complete: true`。视觉排除或豁免不表示已生成图片。向用户确认本次任务完成前，必须核验发布提交（或保留本批已审页面字节的后续提交）对应的 GitHub Pages 构建和部署均成功，并逐页核验全部已发布单篇、每日、会议及任务汇总的 HTTP 200、正式地址和标题，保存部署与页面核验记录。现在可直接调用 `verify:web` 执行自动化部署等待与逐页线上验收：

```bash
npm run verify:web -- --historical-publication-id UUID --wait
npm run history:publication -- status --publication-id UUID
```

把 UUID 换成本次发布计划的编号。新网页记录用发布提交中每份 Markdown 的完整标题核对网页标题和站点名。状态检查还会逐一核对计划内的文章路径、页数、部署任务及各页结果。漏页、重复页或错页都要重新核验。核对 `pagesDeployVerified`、`webVerified`、`complete` 和当前视觉处置，不能用上次上线记录代替本次结果。旧记录沿用原格式，缺少的新证据不能事后补写成已核验。

部署失败时须读取 workflow 日志、修复并继续验收；`history:publication -- status` 本身不替代 `verify:web` 的线上核验。

视觉仅按用户实际确认的本次范围或有效豁免处理；它不豁免来源、审查、远端、部署或网页检查。任何后续发布改变状态后，都应重新查询并按最新字节核验。
