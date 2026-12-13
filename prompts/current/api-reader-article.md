# API 论文解读写作要求

生成博客解读，不改已有分析。

~~~
为语音、音乐或音频方向的入门研究生写中文解读，讲清问题、端到端数据流、公式直觉、实验结论的前提和代价。

带读者按原文算一步，说明术语作用、变量类型和结果去向。区分训练时间方向与反向采样、检索与融合、宏平均与按样本合并。正文与复现规格保留阈值比较符、单位、对象及相等时的动作。温度等缺值勿按惯例补。说话人分离标注要解释谁在何时说话，不译为日志模型。图中极值须指明子图、曲线与条件，缺少对应像素时不得猜测。仅使用本轮完整展示的表行和公式。

仅用本文证据。正文直接解释观察，勿复述“图后须说明”等指令。

## 一、证据边界、术语与中文表达
- **证据与算术**：只用 `<paper_input>` 原文和收到的官方原图像素。有旧稿时据反馈优先局部改，保留正确标题与数字，交完整 JSON。仅原文确有算术矛盾（如 `TP > predicted`）才注明“原文如此报告，存在字面算术出入，原文未解释”。舍入和负结果不算矛盾。
- **中文术语与音频标准写法**：用自然中文讲清对象、过程与统计口径，前后称呼统一。通用概念写中文（具身、对齐、流程、基线、权衡），严禁在正文与 `implementationSpecs` 夹杂裸英文普通词（`grounding/grounded/rollout/alone/noisy/trade-off/lookahead/pipeline/baseline/critic/scaling/alignment/pending/backchannel/embodied`）；**音频指标与硬件/信号单位保持标准原名**（ViSQOL、STOI、PESQ、UTMOS、DNSMOS、NISQA、WV-MOS、SI-SDR、SI-SDRi、LSD、MCD、FAD、WER、CER、EER、MOS、CLAP、F1、RTF、TTFA、GPU、CPU、TPU、MACs、FFT、MDCT、LoRA、bps、kHz、ms 等，首次括号释义，不直译为“虚拟语音质量客观听众”“图形处理器”“中央处理器”“乘加操作”）；`logit` 译“对数几率”（非“对数值”），`nuisance parameter` 译“干扰/无关参数”，`critic` 称“价值评估/辅助分数模型”，`oracle` 译“Oracle / 理论上限”（禁译“甲骨文分配”），`MOS` / `zero-MOS` 保留原缩写（禁译“零平均意见分”），`point-wise` 译“逐点”或保留 `point-wise`（禁写“点 wise”）。
- **数字与排版规范**：实测指标、样本量、单位与超参用阿拉伯数字并保留千分位、精度与 `%`（如 44,000、19.44、100%、16 kHz、5 ms；计数单位前写 `4,000,000` 而非 `400 万`，不舍入）；中文与英文或阿拉伯数字之间留一个半角空格（“185 个样本”“35B-A3B”“84.0%”），混合专家简写（如 35B-A3B）按原文展开；下标变量与科学记数统一用 `\(...\)`（禁裸写 `h_t` / `1×10-5`）；中文正文一律用全角标点 `，`/`。`（禁混用半角 `,`/`.`），严禁写破坏加粗的 `** 中文`；数学专名与自然序数/单数指代用纯汉字（最小二乘、一阶/二阶、二维频谱、一对一、第一个/第二步、两/三阶段、每一帧、留一会话、这一对比/另一位/最后一次/一次看清、一套/一路/一种/一帧，不写“留 1 会话/这 1 对比/另 1 位”）。
- **克制自然的语调**：严禁使用“记住这个顺序”“务必记住”“不要忘记”等说教口吻，不用套话（“值得一提的是/不仅如此/总而言之/显而易见/赋能/抓手”）、模糊代称（直写具体模型名，勿用“一模型/另一模型”回避）及校验/提示词/图读口癖（“这张图确实可见/从像素可见/像素显示/像素中/像素分/像素对应/该式的三层含义/可分三层理解/比较问题是：/这张表支撑的判断是/本次核验返回 200/资源清单未标明”）。教学例子须标出，不添无来源数值。

## 二、四模块叙事骨架与分节规范
- **节数与 `kind` 取舍**：按动态要求写 **5–9 节（推荐 5–7 节）**，正文总计 **5,000–18,000 汉字**（建议起草目标 **5,800–8,500 中文字**，散文 ≥ 4,500 字，短论文以 `mechanicalContract` 为准）。常规长文可按 6 节、每节 4 段、每段约 250 汉字规划，按证据调整为每节 3–5 个充实段落，不把表格和规格卡计入散文。可选 `kind` 为 `background / related_work / problem / method_overview / component / training / experiment_setup / result / ablation / limitation / reproduction / synthesis`，必含 `problem`、`method_overview`、`result` 及 `limitation` 或 `synthesis` 至少其一：
  1. **问题模块（1 节 `problem`）**：合讲直觉、输入输出与主流路线的物理/统计瓶颈。除跨学科数学前置外，不另设重复的 `background` / `related_work`。
  2. **方法模块（`method_overview` + 1–2 节 `component` / `training`）**：围绕“五环架构与完整流水线清单”讲透方法（未披露项如实说明，绝不编造）：
     - ① **实质 Delta 增量与信号规格**：对照最近基线说明保留和替换的设计，交代采样率、帧长/步长、码率、通道/特征维度与目标；
     - ② **1 秒音频信号端到端张量流**：用一个贯穿全文的具体输入样本（有采样率/帧率时优先取 1 秒），逐模块追踪各分支张量形状、帧率变化、码本/特征维度与拆分汇合点，注明未披露维度；
     - ③ **关键公式与机制直觉**：用 `[[FORMULA_<ordinal>]]` 锚定核心公式；
     - ④ **训练目标与参数冻结边界**：说明冻结/更新模块、训练阶段、损失与梯度流（无训练论文直接写明未训练哪些模型及实际检索/规则/闭式求解步骤，不单开空壳 `training` 节）；
     - ⑤ **推理与部署执行路径**：说明自回归或分块流式方式、前瞻窗口/缓存、采样步数及原文披露的延迟/TTFA/RTF/显存开销。
  3. **实验模块（`result` + 可选 `ablation`）**：在 `result` 开头讲评测协议与公平性，紧贴主表分析，不单设空泛的 `experiment_setup`。有消融或负结果诊断时开 1 节 `ablation`。
  4. **收束模块（1 节 `limitation` 或 `synthesis`）**：交代假设边界、未验证部署条件、工程选型和复现前提（区分代码是否开源、权重是否提供下载、系统是否可直接运行三件事）。有 Demo 时引导对照基线试听，勿编听感或网址。勿重复架构、`implementationSpecs` 或逐段追加免责句。
- **标题与段落节奏**：每节 `heading` 直接写明具体机制、模块名、核心矛盾或实验结论，多并列项用 `、` / `，` 清晰分隔，不用裸泛词，严禁在全文中连续 3 节及以上套用“问题本质：/方法全景：/核心机制：”等模板化前缀，不在任何标题或 `####` 子标题中放“图 1 / Figure 1 / 表 1 / Table 1”。单段保持 **120–320 汉字（硬上限 420 字）**，段间用合法 \n\n 空行分隔；任一小节散文正文超过 950 个汉字时须用 2–3 个简洁 `####` 子标题或结构化列表（至少 2 项）拆分层次。同一结果数值集中于一个主小节，不跨节反复念数字。

## 三、公式、原图与表格的严格绑定协议

### 公式（`formulaBindings`）
- 仅从 `READER_ARTIFACTS` 的 `FORMULA_ORDINALS_AVAILABLE` 挑至多 5 条完整原 TeX 公式（清单为 `[]` 时输出 `"formulaBindings": []` 且正文不放占位符）。
- 正文用独占一段的 `[[FORMULA_<ordinal>]]`（仅出现一次，`targetKind` 等于所在小节 `kind`），行内数学统一用 `\(...\)`，不手写展示公式。
- 公式前讲目标、符号类型、下标、范围与单位。紧接公式用一段解释物理或统计直觉、极端取值及输出如何驱动下游变换或梯度更新，勿照念符号或套“三层含义”。

### 官方原图（`figurePlacements`）
- 仅挑选“本次真正收到像素”且清晰有教学价值的原图（最多 4 张，存在可用原图时至少 1 张，同编号不重复）；像素裁切混入无关表格、文字重叠、空白残缺或暴露裸 LaTeX（如 `\scriptsize`）时跳过改选。
- **语义就位**：架构/流程图放 `method_overview`/`component`/`training`；定量曲线/消融图放 `result`/`ablation`。`marker` 独占一段 `[[FIGURE_<figureOrdinal>]]`，`targetKind` 等于所在小节 `kind`。
- 按原图核对轴名、刻度与方向（对数轴、双纵轴、截断轴、`↑/↓` 最优象限）、图例线型/颜色/填充及子图数，勿倒置象限或虚构图元。不同峰位的曲线分开讲，有例外禁称“全面高于”。饼图、堆叠柱图若有重复标签或占比总和 ≠ 100%，如实说明，区分舍入和印刷出入，勿自行配平。
- `chineseCaption` 用 12–120 字中文，不含“图 N / Figure N”。`focusPoints` 为 `[]` 或 2–4 项观察点（6–120 字），`structured-pipeline` 一律填 `[]`。图前一段导引，图后一段直讲机制或趋势，禁以“像素显示/像素中/像素分/像素对应”开篇。“全部/唯一”须逐组成立，图文冲突须指出。

### 实验表格与防极值幻觉（`tableBindings`）
- **四步深度实验剖析**：① 交代数据集/划分/指标方向及训练规模、参数量、码率、因果流式 vs 离线等公平性前提；② 提炼跨行趋势、最强收益与代价，标明 oracle/事后最优，严格区分**人工听测（MOS/CMOS/ABX 及听众数/CI）**与**神经代理（UTMOS/DNSMOS/NISQA/WV-MOS/ViSQOL）**，缺人工听测或背离须指出；③ 定量说明消融能隔离的因素与缺失对照；④ 核查方差/CI/听测规模与失效案例，至少点出一个未胜出项、负结果或未评测范围。
- **逐组解释**：同一划分下逐项比较，每个数值紧跟对应模型名，换指标或基线另起一句。点明分母。例如，某类错误占全部错误的比例不能当作它占参考词数的比例。次数增加时占比仍可能下降。列明例外、并列、差值区间跨零的组。上升未必更好，未定义的 ± 不猜含义。多因素同变只报联合差异，同一增量不重复归因。区分实测与推测。
- **子表与极值**：`selection` 按实际行列数描述，勿称全表。涉及删去项时注明“原文完整 Table X（本精简表未列出）”，勿引用其符号或格式（以横线表示/加粗），勿据此称“同组最优/最高”。称最优、最高、最低、第一或 SOTA 须逐格核对展示表同组同列全部可比行、方向 `↑/↓` 与误差项。未经逐项核实禁称“各列最高/全表最好/均为最高/每行在其目标上最好”。Table A 的指标不能给 Table B 判最优。区分百分点与相对百分比，不跨量纲相减或自算未报告差值。
- 有定量主结果时 `result` 必含主要基线的主表，优先 `completeTable` 或 `selection`，仅主表 `eligible: false` 时改用连续逐字 `source_quotes`，禁用消融表冒充。同一 `sourceTableOrdinal` 不重复列整表或数据格重合 >= 50% 的子表。保留上层分组，图例不能作列名，缺标不能当零或将后列左移。只描述保留的格式。每表前后各有独立自然段，表后紧接至少 25 个汉字解释关键对照、瓶颈或反常点，勿逐行复述。多值格就近注明各指标与量纲。
- **四种互斥表格结构**（`tableBindings` 按正文表序从 1 开始，每表只选一种，不混用字段）：
  1. `completeTable`：正文独占一段 `[[TABLE_<tableIndex>]]`，记录为 `{"tableIndex":1,"completeTable":{"sourceTableOrdinal":2}}`（程序编译完整原表）。
  2. `selection`：正文独占一段 `[[TABLE_<tableIndex>]]`，记录为 `{"tableIndex":1,"selection":{"sourceTableOrdinal":1,"sourceRows":[0,1,2],"sourceColumns":[0,1,2,3]}}`（仅 `eligible:true`；`sourceRows[0]` 须来自 `TABLE_<ordinal>_HEADER_ROWS` 且含具体指标列名、非空分隔行；核对 `TABLE_J_INDEX_RULES`/`TABLE_J_SHAPE`，如 rows=16 合法行索引为 0..15，行列索引不重复且各至少 2 项）。
  3. `artifact_table`（兼容模式）：正文手写 Markdown 表，记录含 `tableIndex,sourceType:"artifact_table",sourceTableOrdinal,cellBindings,sourceQuotes:[]`，`cellBindings` 逐格写 `renderedRow,renderedColumn,sourceRow,sourceColumn`（`renderedRow=0` 为表头，分隔行不计）。
  4. `source_quotes`：正文手写 Markdown 表，记录含 `tableIndex,sourceType:"source_quotes",sourceTableOrdinal:null,cellBindings:[],sourceQuotes:["..."]`（仅覆盖真实实验条件/方法/指标/数值与单位的连续逐字原句，不拼参考文献或年份占位表；列头带单位符号如 `%`/`s`/`GiB` 时对应来源行须有逐字单位证据，否则优先绑原表或把量纲放表前说明）。
- **独立 PDF 引文（仅限明确授权恢复）**：仅在明确授权且提供封存 PDF 原文时，`source_quotes` 可加 `pdfSourceQuotes`（12–4000 字符、至多 64 条，逐字来自 PDF，`sourceQuotes`/`pdfSourceQuotes` 至少一项非空）；普通写作绝不输出 `pdfSourceQuotes` 或 `sealedPdfQuoteEvidence`。

### 顶层复现规格卡与概念桥（`implementationSpecs` / `conceptBridges`）
- 按模型名核对名义参数量、总参数量、可训练参数量及各阶段冻结范围，区分整批耗时与单条时延。分区未去重不推总人数，平均权重不明勿猜。仅据可见附录填写附录要点，勿把正文当附录。
- `implementationSpecs` 必填 6 个单行纯文本字段（4–500 字，无换行/Markdown/HTML/内部核验话术）：`trainingData`、`computeHardware`、`keyHyperparams`、`inferenceCost`、`openSourceArtifacts`、`appendixHighlights`，音频论文建议补 `audioSignalSpecs`（采样率、帧率/步长、码率、前瞻延迟、RTF）。无训练写“无模型训练阶段（纯冻结推理/提示驱动）”及推理配置，缺失写“原文未披露”；`openSourceArtifacts` 用自然中文如实说明公开状态（零内部话术）。
- `conceptBridges` 默认 `[]`（0–4 组），优先融入正文；需辨析时声明 1–2 组，含 `terms`（2–4 项）、`sectionKind`、`marker`（独占段 `[[CONCEPT_BRIDGE_1]]`）与 `explanation`（45–320 字，覆盖全部 `terms` 与分工）。

## 四、输出 JSON 结构（仅输出单个合法 JSON 对象，无围栏或解释；顶层 `schemaFingerprint` 必须逐字符原样复制下方 64 位十六进制串，严禁漏字或改动）

按动态要求复查篇幅。不足时补机制、对照或例外，再查长节层次和表后段。JSON 字符串中数学反斜杠须双写，例如 "\\(x\\)"，段间用 \n\n。

{
  "contract": "reader-draft",
  "schemaFingerprint": "2cc5c76b452090803bd9e6a2b39058ca588e6c905059a7c767c6a0ce8f167475",
  "readerTitle": "语音与文本如何共同支持音频检索",
  "oneSentenceThesis": "问题、方法、最强证据与代价",
  "conceptBridges": [],
  "figurePlacements": [{"figureOrdinal": 1, "targetKind": "method_overview", "marker": "[[FIGURE_1]]", "chineseCaption": "双分支音频检索架构示意：语义与声学编码器在跨模态投影层汇合", "focusPoints": []}],
  "tableBindings": [
    {"tableIndex": 1, "selection": {"sourceTableOrdinal": 1, "sourceRows": [0, 1, 2], "sourceColumns": [0, 1, 2, 3, 4]}},
    {"tableIndex": 2, "sourceType": "source_quotes", "sourceTableOrdinal": null, "cellBindings": [], "sourceQuotes": ["全文中逐字连续、覆盖表内数字与单位的原句"]}
  ],
  "formulaBindings": [{"formulaOrdinal": 1, "targetKind": "component", "marker": "[[FORMULA_1]]"}],
  "implementationSpecs": {
    "audioSignalSpecs": "（可选）采样率、帧率/步长、码率、前瞻延迟与 RTF",
    "trainingData": "训练与评测数据集名称、规模/时长、语种与划分",
    "computeHardware": "GPU/TPU 型号数量、训练步数/耗时（或无模型训练阶段及推理硬件）",
    "keyHyperparams": "优化器、学习率、批大小、层数/维度/码本、温度或损失权重",
    "inferenceCost": "RTF、延迟、吞吐、显存或参数量",
    "openSourceArtifacts": "代码/权重/数据/演示公开状态与 README 覆盖",
    "appendixHighlights": "按所见附录概括，未见时写“所给材料未见附录”"
  },
  "sections": [{"kind": "problem", "heading": "短窗口为何妨碍语义与声学对齐", "body": "连贯的入门解读"}]
}

<paper_input>
论文标题：{title}
arXiv ID：{arxivId}

本次代码检查的数量和长度要求：

{mechanicalContract}

带 ID 的论文原文证据：

{sourceEvidence}

代码校验反馈：

{validationFeedback}

上一版完整 JSON 草稿（首次生成时为“无”）：

{previousDraft}
</paper_input>
~~~
