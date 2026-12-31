<p align="center">
  <img src="resources/icons/studydesk-fox.svg" width="76" alt="StudyDesk" />
</p>

<h1 align="center">StudyDesk 学习台</h1>

<p align="center">
  <strong>面向视频课程、Markdown 笔记与刻意练习的本地优先学习工作台。</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square" alt="许可证：GPL-3.0-only" /></a>
  <img src="https://img.shields.io/badge/macOS-14%2B%20arm64-black?style=flat-square" alt="macOS 14+ arm64" />
  <img src="https://img.shields.io/badge/Windows-x64-0078D4?style=flat-square" alt="Windows x64" />
  <img src="https://img.shields.io/badge/MCP-56%20core%20tools-6f42c1?style=flat-square" alt="56 个核心 MCP 工具" />
</p>

<p align="center"><a href="./README.md">English</a> · <strong>简体中文</strong></p>

StudyDesk（学习台）是一套面向视频课程学习者的桌面学习工作台。它把课程观看、
画面与音频采集、转写、后台视频蒸馏、Obsidian 原生 Markdown 笔记库、极速错题
练习，以及一个无需 API Key、可直连外部 Agent 的本地 MCP 服务端放在同一个应用里。

一切以本地优先：笔记与附图始终是你自己 Vault 中的普通文件，采集素材留在应用
数据目录；除非你主动配置远程端点或调用可选外部工具，否则没有任何数据会离开
本机。

当前版本：**0.7.11**。完整历史见 [CHANGELOG.md](CHANGELOG.md)。

## v0.7.11 核心亮点

- **后台批量备料队列** — 统一持久化备料队列（全局 2 路 / 同平台 1 路下载、
  1 路流水线离线 ASR、1 路隐藏窗口静音零串音逐集采集与前台同站自动让行），案
  头首页与蒸馏池支持多选批量入队。
- **取消默认帧上限 + 倍速视频时间采样 + 预采样** — 默认不设硬帧数上限
  （`max_frames = 0`，仅显式传正数时启用优先池），全靠视觉去重与画中画/字幕
  屏蔽控量；倍速播放按视频时间换算采样间隔并加入动效字卡落稳二探；支持
  `pre_sample: true` 前 5%（16–60s）预采样后由 Agent 判型并
  `continue_capture`。
- **MCP 能力闭环升级（56 核心 / 58 含样本采集）** — 新增
  `control_study_player`（±0.15s 精确控播与无副作用真 JPEG 补帧，可选
  `append_to_task_id`）、受时间窗口护栏限制的 `remove_task`、受管 `notes/`
  目录整理 `manage_vault`，打通前台 `auto_capture`、`control_video_distill`
  与 `cancel_task`（`yt-dlp` 始终零 Cookie），`get_app_status` 返回构建指纹
  （`build` / `build_match`），`list_notes` 支持目录投影、`list_scenes` 支持
  分页。
- **B 站多 P N:1 共享笔记与导出 Markdown / PDF** — 分 P 任务独立备料并合并
  写回同一份成品笔记（支持跨 P `[P2 04:15]` 精确回跳）；导出 Markdown 自动
  剔除机器 frontmatter 并随同导出 `.assets/`；隐藏静音原生 `printToPDF` 生成
  书册级 A4 PDF（中文排版、KaTeX、代码折行、跨页重复表头与原生页码）。
- **素材画廊 Agent 标记、原生安全区与修复 #26–#35** — 区分展示人工/AI 标
  记与理由、支持一键隐藏废帧；修复窄右栏 `WebContentsView` 安全区裁切；统
  一 284 视觉去重与 20–60s 音频分块、结构化 `APP_UNREACHABLE` 错误、1×
  `atempo` sidecar 透出、零隐私 `build-info.json`、每跳独立 ASR 超时与深度
  2 二分/本机兜底、抖音连播/身份防串录与 `allow_partial_asr: true`。

## 为什么选择 StudyDesk

- **研习案头** — 一眼看到待学习、待蒸馏的内容，跟踪项目进度，并避免同一视频被
  重复蒸馏。
- **双轨看课** — 在内置课程台或 Chrome MV3 扩展中看课，手动采集关键画面与音频、
  写随堂笔记，其余交给后台蒸馏整理。
- **纯 Markdown Vault** — 成品笔记就是普通 Markdown，附图使用 Vault 相对路径，
  可直接在 Obsidian 中打开，数据始终归你所有。
- **极速错题系统** — 极速选择题、灵活标签、全屏疑问心流，以及按批次并排对照
  共刷的心流黑板。
- **56 核心工具本地 MCP** — 直连 Claude、Codex 等外部 Agent；打包版无需宿主
  Node.js，客户端配置中也不会出现配对令牌。

## 核心能力

### 研习案头

研习案头是每天开始学习的工作台：列出待学习的课程与待蒸馏的视频，展示各学习
项目的进度，并标记已经蒸馏过的视频，避免重复处理同一份内容。整理完成的成果
进入 Vault，后台任务进入蒸馏队列。

### 双轨看课与视频蒸馏

内置课程台与 Chrome MV3 扩展支撑两条刻意分开的学习轨道：

1. **前台学习** — 打开课程，截取关键画面，写一行要点，附上最近的课程音频，
   最后把干净的课程笔记保存进 Vault。
2. **后台蒸馏** — 切分本地视频或自动采集网页课程，抽取纯视频帧、录制滚动音频
   窗口、运行本地或自配 ASR，并把采集结果统一汇入任务队列与 VPM 兼容素材包。

视频蒸馏提供六种内容画像（课件、口播、短视频、代码演示、长讲座、纯音频），
每种都带有调校过的场景跳变、混合、固定间隔检测策略，同时适用于本地视频与网页
课程；支持本地 whisper.cpp 转写、可选的自配 OpenAI 兼容 ASR、macOS Vision OCR
识别画面文字，并适配 B 站、YouTube、中国大学 MOOC 等常见信息流课程平台。
FFmpeg、whisper.cpp、Poppler、LibreOffice 与 yt-dlp 等外部工具从不随包分发，
仅在你配置后调用本机安装的可执行文件。

### Obsidian 原生 Vault

成品笔记是 `notes/<科目>/<课程>/` 下的纯 Markdown，图片复制到课程对应的
`assets/` 相对目录。Markdown 始终是唯一事实来源：

- Vault 相对路径的位图会直接渲染在笔记预览中。
- 闪卡语法（`正面 :: 背面`、双向 `:::`、多行问答与 `==挖空==`）直接从 Vault
  解析。
- 知识库用 SQLite FTS5 与中日韩分词索引笔记、课程 Markdown、转写与 PDF/PPT
  摘录。
- FSRS-4.5 复习状态保存在旁路数据库中，可在应用内复习，也可导出带来源锚点的
  Anki TSV。

### 极速错题系统

错题练习围绕速度与心流设计：极速选择题、灵活标签、全屏疑问心流，以及按批次
并排对照共刷的心流黑板。每一次作答都保留回到原始素材的证据链，方便回看、批注
与订正。

### 56 核心工具本地 MCP 服务端

StudyDesk 通过零令牌的本地 stdio 服务端提供 56 个核心工具：

- 14 个 VPM 兼容素材包工具（`list_scenes` 支持 `offset` / `limit` 分页）；
- 10 个单视频蒸馏、控播补帧与管理工具（状态诊断、预采样/本地视频/不限帧启动、
  预览分页轮询、含 `continue_capture` 的控流、重试、取消、读成品稿、
  `control_study_player`、受限 `remove_task`、受管 `manage_vault`）；
- 7 个笔记回写与任务工具（`list_notes` 支持 `include_folders`）；
- `search_knowledge_base`；
- 4 个学习工具，覆盖任务覆盖度、闪卡摘要、到期卡片与 Anki 导出；
- 14 个 `practice_*` 工具，覆盖错题录入、试卷、批改、疑问与心流黑板批次。
- 6 个本机案头工具，读写学习项目与视频待办。

开启「设置 → 本机有用帧样本库 → 收集有用帧样本」后，会动态增加
`mark_frame_feedback` 与 `get_frame_feedback` 两个工具，共 58 个；关闭时
这两个工具不会出现在 `tools/list`。

启动器从本机 `config.json` 读取接收端地址与配对令牌，因此客户端配置片段中不会
出现秘密。打包版使用内置 Electron 可执行文件并以
`ELECTRON_RUN_AS_NODE=1` 运行，无需另装宿主 Node.js。

## 下载与安装

当前发布包均为**未签名的测试包**，操作系统会在首次启动时给出安全提示。请先
确认安装包来自项目官方发布渠道，再决定是否运行。

### macOS 14+（Apple Silicon）

macOS 包采用 ad-hoc 签名，尚未公证。从官方发布渠道下载 DMG，核对来源后把
`StudyDesk.app` 拖入“应用程序”，并按系统提示确认打开。

### Windows x64

Windows 提供便携 ZIP，并在系统安装 NSIS 时提供安装程序。发布包没有代码签名，
Windows SmartScreen 可能在首次启动时提示；运行前请核对来源与
`SHA256SUMS-win.txt`。

### 从源码构建

需要带 `node:sqlite` 的 Node.js 22.5+（已在 Node 26 测试）与 npm。打包后的应用
不需要宿主 Node.js。

```bash
npm install
npm start
```

构建 macOS 应用或 DMG：

```bash
npm run package:mac
npm run package:mac:dmg
```

构建 Windows 安装包与便携版：

```bash
npm run package:win
```

## MCP 快速开始

```bash
npm run mcp        # 启动 56 核心工具 MCP stdio 服务端
npm run mcp:check  # 在线自检，不打印秘密
```

生成可直接粘贴的客户端配置：

```bash
node scripts/mcp.mjs --print-config claude
node scripts/mcp.mjs --print-config codex
node scripts/mcp.mjs --print-config cursor
node scripts/mcp.mjs --print-config generic
```

客户端配置见 [docs/连接Agent.md](docs/连接Agent.md)，笔记回写约定见
[docs/笔记写回约定.md](docs/笔记写回约定.md)。

## Chrome 扩展

`extension/` 中的 MV3 扩展用于必须依赖浏览器自身登录态的课程。在
`chrome://extensions` 开启开发者模式后选择“加载已解压的扩展程序”，在弹窗的
连接面板中与本地接收端配对，即可使用全局采集快捷键。令牌只保存在扩展本地
存储中，不会写入 URL。使用说明见
[docs/Chrome扩展使用指南.md](docs/Chrome扩展使用指南.md)。

## 隐私承诺

- 无账号、无遥测、无分析、无崩溃上报，也不自动检查更新。
- 用户数据保存在本地 SQLite、Vault 目录与本地配置文件中。
- 只有在你主动启用 OpenAI 兼容端点或调用可选外部工具时，数据才会离开本机。
- API Key 只保存在本地配置中，绝不写入日志、导出文件，也不会发送到你配置的
  端点以外的地方。
- StudyDesk 从不读取 macOS 钥匙串、Chrome Cookie 数据库或 `.env` 文件，也从
  不运行 `security` 或 `sudo`。

存储位置见 [PRIVACY.md](PRIVACY.md)，漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 开发质量门禁

```bash
npm run typecheck
npx tsc -p tsconfig.main.json --noEmit
npm run lint
npm run format:check
npm test
```

单元测试包含隐私红线导出校验：它会生成一份白名单洁净快照，并确认其中没有个人
路径、私网地址、凭据或内部证据文件。

## 项目结构

```text
src/
  shared/       类型化 IPC/API 契约、设置、URL 规范化
  entities/     存储、卡片、转写、Vault、VPM 素材包、图像处理
  core/         微内核、事件总线、路由注册、任务/批注/知识库存储
  plugins/      网页采集 · 转写 · 视频蒸馏 · Vault MCP · PDF/PPT · 练习 · 闪卡
  main/         Electron 生命周期、接收端、MCP 运行时、打包辅助
  preload/      窄接口 contextBridge
  renderer/     React 界面（只负责展示与交互）
scripts/        构建、图标、打包、MCP 启动器、演示包、公开导出
extension/      Chrome MV3 桥接扩展
resources/      欢迎页、折纸狐狸图标、macOS 辅助程序源码
docs/           Agent 连接、笔记回写、Chrome 扩展与 Windows 指南
tests/          Vitest 单元测试与静默 Playwright 端到端测试
```

## 第三方声明

Electron、Chromium、运行时依赖、打包进渲染器的依赖、KaTeX 字体与可选外部工具
各自保留原有许可证。完整清单与许可证边界见
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。StudyDesk 不会更改任何第三方
组件的许可证。

## 许可证

StudyDesk 自身源码、文档、美术资源与内置 `video-notes` 技能均以
**GNU GPL-3.0-only** 授权，完整许可证文本见 [LICENSE](LICENSE)。第三方组件
仍按 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 中的原有许可证授权。
