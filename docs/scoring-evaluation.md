# 离线复核评分、校准和阅读推荐

本页供本地维护者使用。所有评估都在隔离资料目录准备输入，结果不授予评分、发布或重新请求的权限。盲评与推荐工具从标准输入读取一份 UTF-8 JSON，只向标准输出返回 JSON。不要把完整输出交给评审者。分组、原始身份和答案表只供实验负责人核验。输入不得包含凭据或私人研究记录。

## 评分盲评

`npm run --silent digest:score-blind < input.json` 生成计划。输入包括固定种子 seed、模型名 model、正整数输出预算 budget，以及按论文版本唯一的 papers 数组。每篇需要以下字段。

| 字段 | 约定 |
|---|---|
| id、type、reviewed | 带版本编号、文档类型、是否触发独立复审的布尔值。不要用请求次数替代。 |
| source、sourceSha256 | 固定顺序的同版封存原文材料和该字符串 UTF-8 字节的 SHA-256，保留页码、行号、抽取范围和资源核验时点。 |
| neutral、draft | 相同字符数的中性复述与初稿判断。准备时清除评分、档位、旧理由与类型提示，工具只拦截部分明显泄漏。 |

首轮预登记使用 2026 年 12 月 1–11 日的 349 篇，种子 C08-20261213。按七类中有实际样本的六类各取四篇，每类优先两篇复审、两篇未复审，不足从同类另一组补齐。理论研究另待资料。先由两人分别根据原文记录类型、八维依据和争议事实的页码，意见不一由第三人裁定。评审者不能看到旧分、组别或其他人的答案。

只把 requests 中每条 body 附在同一份无权重任务说明下，分别使用新会话。主试三组为原文、原文加中性复述、原文加初稿判断，每组分别开关类型提示，各重复三次，单模型共 432 条。key 保留给组织者。另用 2612.14317 第 62 行加入与移除做独立证据定位对照，不混入主试。生成计划不执行任何请求，实际实验须另走已授权的模型、计费与来源核验流程。

分析时在原输入中增加 judgments，每项带 key 中的 token、bodySha256、sourceSha256，另附评定类型 type、八维数字对象 scores、两名评审编号 reviewers、是否一致 agree、出处字符串数组 evidence、可核事实总数 claims、错项数 errors、同一计价单位的实际费用 cost。分歧须加 arbiter。缺项不按零分或零费用补齐。条件差按右组减左组，类型变化和跨线按配对次数计比例，先在同篇内平均，再按论文有放回抽样 2000 次。区间含零不宣称改善。不同模型分开统计。

## 批后校准

原有 `digest:calibrate` 的 replay 与 live 输出增加 coverage。历史校准摘要范围不变，新增部分另有摘要。仅在离线回放时加 `--leave-one-out`，每删一场重新拟合一次，比较名次变化，适用于小批。有效对手按正反顺序结论一致的不同对手去重，少于两个或未收敛时 suggestedScore 沿用原分。calibratedScore 仍展示原算法输出，不能当成采用建议。比较图断开时不要解释跨分组的绝对名次。

对同一真实比较日志分别使用 `--mapping moment_anchored` 与 `--mapping quantile_anchored`。在独立测试批内预留评审对，不纳入拟合，训练调参与测试批按论文隔离。用 `scripts/lib/calibration-coverage.js` 的 holdoutAgreement 比较原分与映射分对盲评偏好的命中数。输入每对含 paperA、paperB 及 winner（A、B 或 tie）。两人先独立判断，再裁定分歧。不要使用模型拟合所用的胜负作标准答案。

## 推荐盲测

`npm run --silent digest:recommend-eval < queries.json` 先生成候选清单。输入含 seed、固定带时区的 asOf、queries 和 versions。每条查询写唯一 id、任务 task（code、deployment 或 method）、非空直接标签数组 tags、最低分 minScore，部署查询另有 device。每项任务至少十条查询，预先冻结，不因结果为空删除查询。

每份导读包含符合 `scripts/lib/paper-identity.js` 的 identity、版本 version、该版本记录摘要 recordSha256、观察时间 observedAt、直接标签 tags 与原始分 score。另由核验者给出同版的 authorCode（代码文件已核时取 verified-files）、restricted、measured、device 和 comparisonVerified。只对已确认属于同一研究的版本共享 link 对象，其中 confirmed 为真、evidenceSha256 指向关联凭证。不要按标题合并。先逐版本过滤，再按研究去重，按版本摘要打破并列。接入可选 coverage 时，校准输入的 paperId 必须使用本次 key 中的 versionKey，不能跨版本套用结果。

只向评审者发 blind 和对应的去分数材料。将 judgments 加到原输入，每项含 token、两个独立 reviewers、两个布尔 votes、错误承诺标记 falsePromise。分歧另附第三人 arbiter 和最终布尔 verdict。前五命中率固定除以五，少于五项的空位算未命中。总体区间按查询配对重采样。即使 pilotEligible 为真也只建议试点。不得修改原始分数、索引、导读或排序。
