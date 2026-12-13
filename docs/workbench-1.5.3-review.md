# 音频研究工作台 1.5.3 发行记录

Mac 与 Android 均为 **1.5.3（构建号 27）**，已于 2026-12-13 17:29（北京时间）公开发布：附注标签 `v1.5.3`（`267745f2…`）指向发行提交 `aaf2f0a5`。公开安装包和校验值以 [GitHub Releases](https://github.com/nanless/audio-research-workbench/releases/tag/v1.5.3) 和[发行核验记录](client-release-verification.md)为准。

## 用户能看到的变化

- Android 缓存目录减少重复解析，提前准备论文库默认视图。快速切换评分门槛后，列表能重新显示可操作的论文，从详情页返回后保留原滚动位置。原图和离线材料仍须通过来源校验。
- Mac 优化长文 HTML 处理和 Zotero 自包含资源校验，修复阅读器切换论文后上下文与当前选择不一致的问题，保留导出取消原因并保护本机路径隐私。
- 两端保留原应用标识。Mac 面向 Apple Silicon，最低 macOS 15，使用本地 ad-hoc 签名，未经过 Apple 公证。Android 最低 API 28，沿用 1.4.4–1.5.2 发布签名库（证书 `6a0c3138…`），1.4.4–1.5.2 用户可直接覆盖升级；1.4.3 用户须先导出备份并卸载旧版。调试包不能覆盖正式包。

## 验收范围

- 源码冻结提交 `aaf2f0a5` 前后已完成双端离线全量自动测试：Mac 全量测试套件（62 个 Swift + 70 个 CJS + 3 个 Python，0 失败 0 跳过）、Android 主机全量测试与 Lint（0 错误），以及协议注册表、脚本索引与 `docs:check` 一致性校验。
- [功能提交的 CI 记录](https://github.com/nanless/audio-research-workbench/actions/runs/49068117315)覆盖更新版本号前的代码；Android 此前亦在隔离 API 35 模拟器中验证缓存加载、日更阅读与首次切库。
- 双端正式包均已完成本地 `inspect`/`prepare`/`verify`（ZIP 解包、DMG 只读挂载、APK `apksigner` v3 签名与 16 KiB ELF 对齐校验），12 件附件上传后经 GitHub 服务端 SHA-256 逐件核对一致及公开后匿名 HTTP 200 复核。
- **未执行范围**：本版未重新执行 84/86 项人工图形与实机验收矩阵，也未采集多机型真机设备证据文件（`mac-device-acceptance-v1` / `android-device-acceptance-v1`）。具体附件与签名校验见[客户端发行核验](client-release-verification.md)。
