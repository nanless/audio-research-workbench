# 音频研究工作台 1.5.3 发行准备

Mac 与 Android 源码均为 1.5.3（构建号 27）。本页记录候选版本。公开安装包和校验值以 [GitHub Releases](https://github.com/nanless/audio-research-workbench/releases) 和[发行核验记录](client-release-verification.md)为准。

## 用户能看到的变化

- Android 缓存目录减少重复解析，提前准备论文库默认视图。快速切换评分门槛后，列表能重新显示可操作的论文。原图和离线材料仍须通过来源校验。
- Mac 优化长文 HTML 处理和 Zotero 自包含资源校验，修复阅读器切换论文后上下文与当前选择不一致的问题。
- 两端保留原应用标识。Mac 面向 Apple Silicon，最低 macOS 15，使用本地签名，未经过 Apple 公证。Android 最低 API 28，安装前须核对发行证书及备份。调试包不能覆盖正式包。

## 验收范围

[功能提交的 CI 记录](https://github.com/nanless/audio-research-workbench/actions/runs/49068117315)覆盖更新版本号前的代码。Android 已在隔离的 API 35 模拟器中交替测试缓存加载、日更阅读和首次切库。Mac 已完成隔离自动测试。这些记录不能替代本次发行包的安装、升级和设备验收。

按 [Mac 与 Android 联合发行流程](mac-app-release.md)核对候选源码、签名、包体和设备记录。只有公开后才登记公开下载核验结果。
