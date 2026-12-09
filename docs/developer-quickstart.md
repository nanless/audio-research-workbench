# 开发者一页速查

本文面向修改音频研究工作台代码、提示词、协议或执行存储维护的开发者，集中给出高频验证命令、实现指纹影响范围、逐字节冻结文件清单与日常存储维护入口。本页为中文维护说明；完整提交与发版规范见[维护指南](maintenance.md)，协议细节见[协议登记](protocols.md)，生产任务操作见[操作手册](../SKILL.md)。

所有脚本、测试与检查须在沙箱外运行（禁止 `CODEX_SANDBOX`），先确认 `npm run doctor -- --offline` 无失败项。

## 1. 快速定向测试（先窄后全）

修改代码后，优先运行受影响范围的定向测试，再在提交前跑完整验证；定向测试通过不代替完整 `npm run verify`。

```bash
# 按 git status 自动计算反向依赖与指纹闭包，并直接执行受影响的 JS 与 Python 单测
npm run impact -- --git --run-tests

# 仅静态查看指定文件的影响范围、指纹闭包与受影响入口（只读，不跑测试）
npm run impact -- scripts/conference_source_audit.py --json

# 直接运行指定 JS 单测（支持 --concurrency N、--shard K/M、--test-name-pattern）
node scripts/run-js-tests.js tests/doctor.test.js tests/doctor-skills-sync.test.js

# 直接运行指定 Python 单测（按模块独立子进程隔离，默认并行）
bash scripts/python-runtime.sh scripts/run_python_tests.py tests/python/test_conference_source_audit_module.py
```

提交前常用只读检查与全量验证：

```bash
npm run docs:check           # 核对文档命令、客户端版本、相对链接与锚点、双语索引、环境变量与 AGENTS.md 体积
npm run scripts:index:check  # 核对 scripts/INDEX.md 与当前脚本树一致
npm run validate:data        # 只读校验当前数据文件完整性（干净检出/CI 才允许加 --allow-empty）
npm run verify               # 固定 Hugo、全仓语法、JS 单测、三组 Python 单测、文档一致性与只读数据检查
```

`npm run verify` 不包含 macOS 与 Android 客户端测试；修改客户端或共享客户端协议时，分别运行 `npm run test:client:macos` 与 `npm run test:client:android`。

## 2. 协议与实现指纹闭包速查

本仓库的生成、审查与冷重放凭证绑定了静态依赖闭包 SHA-256。改动下列任一闭包内的文件，会改变对应指纹并触发受控重生成或协议复核（可用 `npm run impact -- <文件>` 实时查询精确闭包）：

| 闭包标识（`impact.js`） | 代表文件与入口 | 变更后的实际影响与必做核对 |
|---|---|---|
| `paperPageRenderer` | `scripts/lib/paper-page-staging.js`、`scripts/generate-blog.py`、`scripts/conference-page-render.py`、`scripts/publish_common.py`、`config/tag-catalog.json` | 改变 `rendererImplementationSha256`；受影响页面需按新渲染指纹重新生成，字节未变页继续按内容 SHA 复用通过记录 |
| `blogReviewProtocol` | `scripts/publish-to-blog.py`、`scripts/review-blog.py`、`scripts/markdown_hugo_gate.py`、`scripts/publish-conference.py` | 改变 `reviewProtocolFingerprint` 或 `content_review_protocol`；待发布批次须重签审查凭证，已通过页按“路径 + 内容 SHA”复用 |
| `conferenceProcess` | `scripts/conference-process.js`、`scripts/migrate-conference-process.js` 及 `scripts/lib/conference-*.js` 闭包 | 改变会议处理 `implementationSha256`；既有未发布会议需显式 `conference:migrate-process` 迁移与重暂存 |
| `historicalDirectRewrite` | `scripts/historical-direct-*.js`、`scripts/historical-direct-review.py`、`scripts/history-resume.js` | 改变历史直改与独立历史发布实现闭包；需重跑对应历史回归测试，旧凭证不自动升级 |
| `clientProtocols` | `config/protocols/clients*.json`、`scripts/protocol_codec.py`、`apps/generate-client-protocols.py` | 影响双端协议注册表；改动后须运行 `bash scripts/python-runtime.sh apps/generate-client-protocols.py --check` 核对生成产物一致 |

两项常见解耦与提示词约定：

- **会议来源审查已解耦**：独立来源审查校验器位于 `scripts/conference_source_audit.py`（纳入 `publish-conference.py` 的 `gate_fingerprint()`）。新增单篇来源审查时，优先编写 `conference-source-audit-declarative-v1` 声明式 JSON 清单，无需改动 `scripts/publish-conference.py`，不会扰动 `content_review_protocol()` 哈希。
- **修改 `prompts/current/*.md`**：`loadPrompt()` 读取文件内第一个围栏代码块。改写提示词前先核对占位符、解析器与阶段指纹，并将前序版本的 Git blob OID 与整文件 SHA-256 登记到 `scripts/lib/git-prompt-evidence-index.json`，确保历史冷重放可从 Git 取回原字节（详见[提示词修改](maintenance.md#prompt-修改)）。

## 3. 逐字节冻结文件清单（禁止原地修改）

下列文件由历史冷重放凭证或兼容性测试逐字节 SHA-256 锁定。新增功能一律写入对应伴生扩展模块，不直接修改原文件：

| 冻结文件 | 冻结原因 | 新增能力的正确位置 |
|---|---|---|
| `scripts/lib/official-conference-acquisition.js` | 历史会议获取凭证与 `tests/acquisition-parser-compatibility.test.js` 逐字节锁定 SHA | 在 `scripts/lib/official-conference-acquisition-extended.js` 的 `EXTENDED_PROVIDERS` 注册新会议提供方 |
| `scripts/conference_extractor.py` | 历史会议提取凭证逐字节锁定 SHA | 新会议默认使用布局增强版 `scripts/conference_layout_extractor.py`（`PD_CONFERENCE_EXTRACTOR_PROFILE=enhanced`） |
| `scripts/lib/keyword-prefilter.js` | 历史会议筛选回放逐字节绑定 | 日更关键词与正文音频锚点叠层写在 `scripts/lib/daily-filter-prefilter.js` |
| `config/original-file-evidence.json`、`scripts/lib/git-prompt-evidence-index.json` | 索引旧版提示词与历史合同的 Git blob OID 与原始 SHA | 只追加新历史条目，绝不删改或覆盖既有历史映射 |
| `config/tag-catalog.json` | 400 项九维分类词表与历史版本快照严格纯追加兼容 | 仅在末尾纯追加新概念并同步生成快照，不改既有概念身份与定义边界 |

## 4. 日常存储与台账维护

当 `npm run doctor -- --offline` 提示可用磁盘空间偏低（低于 15% 预警、低于 5% 阻断）或 `data/current/papers.json` 超过 30 MiB 时，按“先只读预览、确认无活动任务与锁、再显式写入”的顺序执行：

```bash
# 1. 查看 data/current、data/runtime、logs 空间分布（只读）
npm run storage:status
npm run storage:report

# 2. 合并 data/runtime/ 内重复 PDF 数据块（不删除任何路径，macOS APFS 内核写时复制 clonefile）
npm run storage:pdf-dedupe               # 只读逐字节 SHA-256 与全文比对预览
npm run storage:pdf-dedupe -- --apply    # 确认无存活运行锁与哈希冲突后执行

# 3. 无损压缩日更论文台账 data/current/papers.json（写前生成 gzip 备份并做写后零键丢失核验）
npm run papers:compact                   # 默认 --dry-run，零文件写入
npm run papers:compact -- --write        # 持锁原子压缩并落盘压缩回执

# 4. 预览可安全清理的临时缓存（受保护来源与凭证不在清理范围）
npm run storage:prune
```

修改 `skills/<name>/` 内的仓库技能文档后，按 [skills/README.md](../skills/README.md) 同步本机安装副本；`npm run doctor -- --offline` 会在检测到本机 `~/.codex/skills/` 或 `~/.gemini/antigravity/skills/` 副本漂移时给出只读提醒。
