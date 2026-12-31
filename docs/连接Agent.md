# 连接 Agent（Codex / Claude Code / Cursor）

StudyDesk v0.7.11 把已捕获素材、覆盖缺口、知识检索、单视频蒸馏、前台精准控播补帧、权限护栏管理与 Obsidian 闪卡以 **56 个核心 MCP 工具**（开启本机样本收集后 58 个）暴露出来，外部 Agent 加载 StudyDesk 随附的 `video-notes` 技能，每讲写一篇可直接学习的 Markdown。应用**不需要**用户填 token：`scripts/mcp.mjs` 会从本机应用配置自动读取 `receiverUrl` 与 `receiverToken`。

> 安全约定：`receiverToken` 是 StudyDesk 自己生成的本地令牌。它只存在于本机用户数据目录的 `config.json`，由 `scripts/mcp.mjs` 读入并传给子进程的环境变量；**不会打印到终端、不会写进 MCP 配置、也不会出现在日志/报告里**。不要把它填进 URL、客户端配置或提交到仓库。模型密钥等设置项另存于 `config.yaml`（默认 `~/.studydesk/config.yaml`，0600）。

## 1. 最快路径（真实捕获）

终端 A（先启动应用，接收端会自动起来）：

```bash
npm install
npm start
```

应用「**设置 → 外部连接 / 连接 Agent**」面板会显示：接收端运行状态与 URL、本地令牌「已配置（不显示）/未配置」、MCP 命令、客户端配置（可一键复制，不含 token）、演示配置与「重新自检」。面板自检与 `npm run mcp:check` 走的是同一条 `node scripts/mcp.mjs --check` 子进程。

终端 B（新开一个 shell，自检）：

```bash
npm run mcp:check
```

等价于 `node scripts/mcp.mjs --check`。自检会通过真实 MCP stdio 子进程执行：

1. `initialize` + `tools/list`（默认应看到 **56 个核心工具**：14 个 VPM 兼容 + 7 个 StudyDesk 写回/任务工具 + 4 个学习工具 + 1 个本地知识库检索 `search_knowledge_base` + 10 个单视频/控播/管理工具（含 `control_video_distill` / `control_study_player` / `remove_task` / `manage_vault`）+ 14 个错题练习工具 + 6 个工作台工具，合计 56 个；开启「设置 → 本机有用帧样本库 → 收集有用帧样本」后动态增加 `mark_frame_feedback` / `get_frame_feedback` 共 **58 个**；不含 `prepare_video` 等）；
2. `list_packs`（目录摘要，含 `has_foreground_note`，不含随堂稿正文）+ `get_manifest`（单个 pack 完整清单，含该课 `foreground_note`）；
3. `get_transcript` 以 `limit=5` 分页到 `next_offset=null`（返回 `transcript_version` / `cursor` / `segment_id`）；
4. `get_frame_at` 拿到**原生图片内容**并校验 sha256 与 artifact 一致；
5. `list_notes` 验证 vault 写回链路可用，`list_distill_tasks` 验证 `/api/tasks` 待蒸馏任务队列可用。

`--check` 会校验预期的 56 个核心工具（开启本机样本库后 58 个）全部出现，并在真实模式只读调用 `get_app_status` 核对后端闭环能力；`compatible=false` 时自检失败并列出缺失能力。`--demo` 只验证工具注册，输出会明确标注「离线演示模式仅验证工具注册（56 工具），未连接桌面端」。新工具对应的 `/api/tasks/:id/coverage`、`/api/flashcards/*`、单视频/控播/管理路由若未挂载（精简 `--demo` server 或旧版后端），调用时返回结构化错误 `{ ok:false, status:404, code:"FEATURE_ROUTE_UNAVAILABLE", error }`，MCP stdio 进程不会崩溃。

输出示例（token 不显示）：

```text
StudyDesk MCP 自检
模式：本机 StudyDesk 应用（配置自动读取，不显示 token）
接收端：http://127.0.0.1:47821 ✓
本地令牌：已配置（不显示）
MCP 工具：56 个（read_session_material, ..., get_task_coverage, ..., export_anki_tsv, ..., search_knowledge_base, get_app_status, ..., control_video_distill, control_study_player, remove_task, manage_vault）✓
单视频后端：compatible=true · video_api=1 · capabilities=10 个 · missing=无
单视频闭环工具：get_app_status, start_video_distill, get_task, retry_task, cancel_task, read_note, control_video_distill, control_study_player, remove_task, manage_vault ✓（10 个单视频/控播/管理工具契约齐备）
```
Packs：1 个
list_notes：0 篇成品笔记（vault 写回链路可用）✓
list_distill_tasks：1 条待蒸馏任务（首个 packId 6466dc8f9dc9…）✓
  - <pack-id> · <课程> · state=partial · scenes=3 · segments=13 · duration=36
get_manifest：state=partial · asr=local(ok) · frames=3 · covered=[[0,30]] · missing=[[30,36]]
get_transcript：3 页（limit=5）→ next_offset=null，共 13 段（partial；全局 index 0–12）✓
get_frame_at：t=3 mid → image/jpeg 1280×678，... B，sha256 ... ✓ 原生图片（base64 内容在返回里）
结论：可连接 ✓
```

`npm run mcp`（等价 `node scripts/mcp.mjs`）启动 MCP stdio 服务本身，适合手动运行或客户端用 `npm run --silent mcp`。**打包版 `.app` 不需要本机安装 Node.js**：直接用应用内置的 Electron 可执行文件加 `ELECTRON_RUN_AS_NODE=1` 启动即可（在应用「设置 → 连接 Agent」里一键复制的配置已自动填入该命令与环境变量）。**MCP 客户端配置推荐用 `node scripts/mcp.mjs --print-config [claude|codex|cursor|generic]`（或在打包版用 `ELECTRON_RUN_AS_NODE=1 /Applications/StudyDesk.app/Contents/MacOS/StudyDesk /Applications/StudyDesk.app/Contents/Resources/app/scripts/mcp.mjs --print-config ...`）生成**：它按客户端格式输出即用片段（Codex 为 TOML，Claude / Cursor / generic 为 `mcpServers` JSON），给出当前运行时的绝对路径与数据目录，避免 GUI 客户端找不到 `node` 或读错数据目录，且**绝不包含 token**。

## 2. 客户端配置（直接粘贴）

一键生成（推荐，先按你的客户端选一个；`--demo` 会自动追加 `--demo` 参数）：

```bash
node scripts/mcp.mjs --print-config codex    # ~/.codex/config.toml 的 [mcp_servers.studydesk] TOML
node scripts/mcp.mjs --print-config claude   # Claude Desktop / Claude Code 的 mcpServers JSON
node scripts/mcp.mjs --print-config cursor   # ~/.cursor/mcp.json 的 mcpServers JSON
node scripts/mcp.mjs --print-config          # generic（默认），标准 mcpServers JSON
```

输出只包含 `command` / `args` / 可选的 `STUDYDESK_USER_DATA`（用户指定了数据目录时自动携带）与演示用的 `STUDYDESK_DEMO_DIR`；启动器自己读取 `config.json`，**不会输出 `STUDYDESK_TOKEN` 或任何密钥**。下面是不使用 CLI 时的手写模板。

占位符替换：

- `<REPO_ROOT>`：本仓库绝对路径（在仓库根目录运行 `pwd` 得到，例如 `/Users/you/agents/studydesk`）。
- `<STUDYDESK_USER_DATA_DIR>`：StudyDesk 应用数据目录。macOS 默认是 `~/Library/Application Support/StudyDesk`（写成绝对路径，不要带 `~`）；Windows 默认 `%APPDATA%\StudyDesk`，Linux 默认 `~/.config/StudyDesk`。**若使用默认目录，可以删掉整个 `env` 字段**（`mcp.mjs` 会自动找默认位置）。若应用用 `STUDYDESK_USER_DATA` 启动，这里填同一个路径。

### 通用 `mcpServers` JSON（Claude Code / Cursor / 支持 mcpServers 的 Codex 环境）

```json
{
  "mcpServers": {
    "studydesk": {
      "command": "node",
      "args": ["<REPO_ROOT>/scripts/mcp.mjs"],
      "env": {
        "STUDYDESK_USER_DATA": "<STUDYDESK_USER_DATA_DIR>"
      }
    }
  }
}
```

放置位置：

- **Claude Code**：项目根 `.mcp.json`，或用户级 `~/.claude.json` 的 `mcpServers`；也可以：
  ```bash
  claude mcp add --scope user studiedesk -- node <REPO_ROOT>/scripts/mcp.mjs
  ```
  （若使用自定义数据目录，再加 `--env STUDYDESK_USER_DATA=<STUDYDESK_USER_DATA_DIR>`）
- **Cursor**：`~/.cursor/mcp.json`（全局）或项目 `.cursor/mcp.json`。
- **Codex**：`~/.codex/config.toml` 使用下面的 TOML；如果你的 Codex 客户端版本支持 `mcpServers` JSON，也可用上面的 JSON。

```toml
[mcp_servers.studydesk]
command = "node"
args = ["<REPO_ROOT>/scripts/mcp.mjs"]
env = { STUDYDESK_USER_DATA = "<STUDYDESK_USER_DATA_DIR>" }
```

> 默认数据目录下可删掉 `env` 行/字段。所有配置都**不包含 token**。

### 演示素材配置（没有真实捕获也能跑通）

先运行一次：

```bash
npm run demo:pack
```

它会把 `tests/fixtures/vault-sample/` 的 3 张合成捕获 PNG + 30 秒音频 / 13 段转录种进**独立演示 store**。打包版 `.app` 没有源码目录时，改用**内置只读合成演示样本**（2 张程序生成帧 + 6 秒合成音频 / 6 段转录，`demo: true`，覆盖 0:00–0:06 / 时长 10s），并在首次 `--demo` 时复制到**用户可写目录**：

- 目录（源码）：`<REPO_ROOT>/.demo/studydesk/store`（已 gitignore）；打包版：`~/Library/Application Support/StudyDesk/demo/studydesk`（**绝不写进 `.app` 包内**，也**不触碰**真实 `store/` 和真实 vault）；
- 打印 `pack` ID（`6466dc8f9dc9f8538f0c9442c210a889`）与连接方式；
- 明确标注：**内置演示素材仅 2 个采样帧 + 6 秒音频、时长 10 秒；源码 fixture 演示素材为 3 帧 + 30 秒音频；两者覆盖均不完整，不可当作完整课程备料**。MCP 的 manifest 会带 `demo:true`，`limitations` 首条也是这条声明。

演示模式不需要启动 StudyDesk 应用，MCP 启动器会在本进程内起一个独立的本地 demo server（纯 Node 图像处理，不依赖 Electron）：

```json
{
  "mcpServers": {
    "studydesk-demo": {
      "command": "node",
      "args": ["<REPO_ROOT>/scripts/mcp.mjs", "--demo"],
      "env": {}
    }
  }
}
```

终端自检：源码版运行 `node scripts/mcp.mjs --demo --check`（等价 `npm run mcp -- --demo --check`）；打包版 `.app`（无需宿主 Node.js）运行：

```bash
ELECTRON_RUN_AS_NODE=1 \
  /Applications/StudyDesk.app/Contents/MacOS/StudyDesk \
  /Applications/StudyDesk.app/Contents/Resources/app/scripts/mcp.mjs --demo --check
```

演示模式的 `/api/notes/*` 与 `/api/tasks` 也是真实可用的：成品笔记写回独立演示 vault（`<REPO_ROOT>/.demo/studydesk/vault`），不触碰真实 vault；`list_notes` / `write_note` / `write_note_asset` / `read_session_material` / `export_material_pack` / `list_distill_tasks` / `mark_task_distilled` 全链路可跑通。精简演示 server **不挂载** `/api/tasks/:id/coverage` 与 `/api/flashcards/*`，因此 `get_task_coverage` / `get_flashcards_summary` / `list_due_flashcards` / `export_anki_tsv` 在 `--demo` 下会优雅返回结构化 404（`code:"FEATURE_ROUTE_UNAVAILABLE"`），这是预期行为；在真实桌面应用上这些路由由应用内置后端提供。

## 3. 外部 Agent 的工作流（先加载 `video-notes` skill）

通过 MCP 的 `resources/read` 读取 `studydesk://skills/video-notes/SKILL.md`，再用相同前缀读 `references/tools.md` 与 `references/note-formats.md`。也可直接读取项目或应用资源中的 `resources/skills/video-notes/`。应用的复制指令和 MCP 指南均选择此版本。主机若有同名共享技能，针对 StudyDesk 任务在客户端显式指定上述资源或文件路径即可切换；共享安装仍可用于其他任务。

读取技能后，按以下顺序调用 StudyDesk MCP：

0. 已指定任务或讲次时，用 `list_distill_tasks({taskId, packId, status:"ready_for_agent"})` 核对已有的标识。找不到该任务或 pack 时请用户核对。若由用户授权从队列选任务，按 `status:"ready_for_agent"` 筛选，读 `coverageNote`，再调用 `get_task_coverage(task_id)` 看已覆盖区间和缺口。没有待蒸馏任务时可以按用户指定的 pack 直接取材。
1. `list_packs()` → 选目标 pack，保存 32 位 hex `pack` ID。
2. `get_manifest(pack=...)` → 先看 `duration_s`、`state`、`counts`、`asr.source/ok/reason`、**`coverage`** 与 **`limitations`**，判断能写多少、哪些必须标缺口。
3. `list_scenes(pack=...)` → 采样点与最近邻覆盖分区，**不是语义章节**。
4. `get_transcript(pack=..., offset=0, limit=200)` → 逐页阅读，`next_offset` 继续，**直到 `next_offset=null` 才算读完**；保存每段的**全局 `segment_refs.index`**（分页/筛选不会重新编号）。
5. `get_frame_at` / `get_frames` / `get_frame_region` 返回原生 `image/jpeg` / `image/png` 和结构化元数据。批量的图片顺序与 `frames` 相同，失败位置见 `errors[].index`。**逐张看图后再引用画面证据**。先检查 `artifact.source_size` 与 `artifact.upscaled`。放大只改变输出尺寸，区域工具按源图裁切，结果仍受采样像素限制。客户端只显示元数据时，可使用下方的本机兼容读取。
6. 后台记录必要证据及未决问题：
   - 对关键结论调用 `record_evidence(pack, claim, start, end, assessment, transcript_indices, artifact_ids, reasoning, idempotency_key)`；`transcript_indices` 用全局 index，`artifact_ids` 来自 `get_frame_at(...).artifact.id`；`assessment` 选 `visual_supported`（需图）/ `transcript_only`（需原话）/ `conflict` / `unverified`。**单点证据省略 `end`**（不要传 `start=end`：有 `end` 时必须 `start < end`）。
   - 解决不了的冲突、缺口或工具问题用 `report_issue(pack, start, summary, ...)` 留档；记下 issue ID，**不要把「已留档」写成「已解决」**。旁白与画面/转录冲突时判 `conflict` 留 open issue，**不越权二选一**；缺口类 issue（`missing_context`）把 `start/end` 设为**可引用证据所在的区间**，在 `details` 里写明实际缺失区间。
7. 需要交接审阅时调用 `export_review_bundle(pack=..., save_path?, include_foreground_note?)`：**默认不含用户私密随堂稿 `foreground_note`**（`manifest.json` 与 `transcript.txt` 都不含其正文）；只有用户明确同意分享随堂稿时才传 `include_foreground_note=true`，包内会标注含私密原文。传 `save_path`（绝对 `.zip` 路径）时服务端自己鉴权写盘并返回 `saved:{path,bytes,sha256}`，**Agent 全程不碰 token**；不传时用返回的 `url` + `Authorization: Bearer <receiverToken>` 下载 ZIP（ZIP 不含原视频；`missing`/`limitations` 要读）。
8. 回查关键知识、条件及实例后，每讲写一篇 Markdown，按需要使用图、表、公式和回看定位。读者需要了解的冲突和缺口在正文如实说明，证据与问题编号留在后台。需要引用的素材图先用 `write_note_asset` 写入。用 `write_note` 提交一篇正文，并传入对应任务的 `taskId` 和 `packId`。只有保存成功才能用同一 `taskId` 和 `packId` 调用 `mark_task_distilled`。同任务同正文重试返回原路径，正文不同返回冲突。
9. 需要导出某一晚素材时调用 `export_material_pack`：可用 `pack_id` 或 `course_url` 精准限定单个讲次；同一学习日有多门不同课程且未指明范围时会拒绝并返回当日课程列表（含 `pack_id`），只有显式传 `include_all_day=true` 才导出整日。导出目录含课程稳定短 ID 的版本子目录，原子切换、不删除旧包。
10. 需要跨课程回忆或引用时调用 `search_knowledge_base(query, limit?)`：本地 SQLite FTS5 + 中文 bigram/trigram 分词（ASCII 按词元），覆盖 Vault 成品笔记、每节课前台 Markdown 笔记、课程转录与 PDF/PPT 摘录；命中返回 160 字片段、`sourcePath`，PDF/PPT 摘录带 `docId`/`page`，转写/摘录带 `anchorSeconds`，`matchedTerms` 列出实际命中词。它用于回忆/引用，**不能替代 pack 内证据核对**。
11. 需要抽查记忆或导出复习卡时使用闪卡工具：`get_flashcards_summary(sync?)` 看 Vault 闪卡总览与各牌组到期计数（`sync=true` 先重新扫描 Vault）；`list_due_flashcards(deck?, limit?, include_new?, sync?)` 取当前到期卡片（`front`/`back`/`sourceRelPath`/`sourceLine`/`anchorSeconds`）直接做费曼抽查或苏格拉底式提问；`export_anki_tsv(deck?, include_source_anchor?)` 导出可导入 Anki 的标准 TSV 与卡片数。闪卡内容是 Vault Markdown，调度状态是 FSRS-4.5 sidecar SQLite。

### 客户端只显示图片元数据

StudyDesk 的 stdio 结果在 `content` 中附原生图片，在 `structuredContent` 中附元数据。图片能否直接显示取决于宿主对 `content` 的处理。如果宿主只保留了元数据，而 Agent 可以在运行 StudyDesk 的同一台机器执行命令和查看图片文件，可从对应 `artifact` 取 `id` 和 `sha256`，执行：

```bash
view_dir=$(mktemp -d)
node /绝对路径/scripts/mcp.mjs --read-artifact '<artifact.id>' '<artifact.sha256>' > "$view_dir/frame.jpg"
```

对 `image/png` 任务将输出后缀改为 `.png`。命令沿用 MCP 的 `STUDYDESK_USER_DATA` 配置（如有），读取已获准的本机接收端。令牌留在启动器内部。只接受回环连接，拒绝重定向，校验响应 MIME 和 SHA-256 后才输出原始图片。命令成功后用本地图片查看工具打开文件。如果宿主没有本机执行或看图权限，请将画面依据保留为待核查。这个入口面向正在运行的桌面应用。

### StudyDesk pack 的 coverage / limitations 语义（不许写假装完整的笔记）

- **帧是采样**：只有用户按 `S` 框选的时刻；`coverage.frames.mode="sampled"`、`continuous=false`，`list_scenes` 是采样点 + 最近邻分区，不是章节。`get_frame_at(t)` 返回**最近采样帧**（`artifact.sampled_t` / `sampled_delta_s` / `sampling_note` 明示），不是 t 秒的连续视频帧。
- **音频是窗口**：只有最近 N 秒；`coverage.transcript.covered_ranges` / `missing_ranges`、`asr.reason`、`state="partial"`、`transcript_status="partial"` 一致说明未捕获区间。**0:30–0:36 没捕获就是没捕获**，不要补。
- **`duration_s`**：课程播放器给出的时间边界；拿不到时为 `null`（unknown），不是音频长度。
- **`asr.source="local"`**：VPM 合同的扩展值，真实为本机 whisper.cpp / macOS Speech，**不是 `newapi`**；字幕（captions）映射为 `srt`。`asr.source_note` 与 `limitations` 有说明。
- **`timing="chunk"`**：块级时间区间（句子起点 + 下一句起点/窗口结束估计），不是句级精确时刻；需要精确回看要结合采样帧。
- **OCR 未配置**：`ocr_frame` 只返回 `{configured:false, provider:"none", text:""}`，不假装识别；不能因此说原图没看过，也不能把看不清的图升级为已证实。
- **冲突不裁决**：旁白与画面/转录不一致且无法从素材判定时，`assessment: "conflict"` + `report_issue` 留 open issue，**不越权二选一**（不要写「以画面为准」）。
- **覆盖缺口**：`get_task_coverage` 的 `audioUncoveredRanges` 含短缺口，`gaps` 和 `suggestedRanges` 表示达到补录阈值（默认 10 秒）的区间。总时长未知时 `coveragePercent` 为 `null`，未覆盖区间只计到已观察时刻。转录覆盖以 `get_manifest` 的 `coverage.transcript` 为准。
- **转写标识**：`segment_id` 是内容寻址的不可变稳定标识（由卡片/时间/文本哈希生成，前插新句不会漂移）；`segment_refs.index` 与 `transcript_indices` 仍是全局 0 基位置 index，翻页/筛选不重新编号。
- **不提供**：`prepare_video` / `prepare_videos` / `get_job` / `get_queue` / `cancel_job` / `list_jobs` / `analyze_pages`，也没有 `list_videos`。StudyDesk 不持有原视频、不备料、不跑队列。
- **内容覆盖优先**：素材不足时允许表达朴素，但**不要为了漂亮结构删减/自拟推理/凑「方法/易错点」**；未证实的在正文保留 `[待证]` / `[仅转录]`，issue ID 供后台复核。

## 4. 故障排查

| 现象                                                                                                      | 原因与处理                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `找不到 StudyDesk 配置：.../config.json`                                                                  | 还没启动过应用。先在另一个终端运行 `npm start`（或打开 StudyDesk.app）；应用启动后会自动写入 `receiverToken` 与 `receiverUrl`。用自定义数据目录时设置 `STUDYDESK_USER_DATA`。错误信息也会提示当前 Node 路径。                                  |
| `StudyDesk 配置里没有 receiverToken`                                                                      | 首次启动尚未完成或数据目录不对。运行 `npm start`（首次启动生成 token）；确认 `STUDYDESK_USER_DATA` 与应用一致。                                                                                                                                |
| `StudyDesk 接收端不可达：http://127.0.0.1:xxxx（ECONNREFUSED ...）`                                       | 应用没在运行或已退出。启动器会自动**重新读取 `config.json` 并重试一次**（应对应用重启换端口）。仍失败时先启动 StudyDesk；确认外部客户端能运行 Node（`--print-config` 会写绝对 Node 路径）。应用把实际端口写入 `config.json` 的 `receiverUrl`。 |
| `--check` 输出「未检测到 StudyDesk 桌面应用在运行，请先打开 StudyDesk.app，或加 --demo 启动演示模式自检」 | 本机默认接收端（`127.0.0.1:47821`）没有监听，或还没有生成 `config.json`。打开 StudyDesk.app 后重试，或改用 `node scripts/mcp.mjs --demo --check` 做离线自检；两种方式都以非 0 退出码标明未连上。                                               |
| `StudyDesk 拒绝当前 receiverToken（HTTP 401/403）`                                                        | 应用重启后 token 变了或配置被改。重启 StudyDesk 后重新运行 `npm run mcp:check`。                                                                                                                                                               |
| `get_task_coverage` / 闪卡工具返回 `FEATURE_ROUTE_UNAVAILABLE`（HTTP 404）                                | 后端没有挂载 `/api/tasks/:id/coverage` 或 `/api/flashcards/*`：精简 `--demo` server 本来就不提供，或桌面应用早于 v0.7.5。升级 StudyDesk 后在真实应用模式下重试；MCP 进程不会崩溃。                                                             |
| `Packs：0 个`                                                                                             | 还没有捕获素材：在 StudyDesk 里按 `S` 记一张，或直接 `node scripts/mcp.mjs --demo --check`（首次会自动把内置合成样本复制到用户可写目录，无需先 `npm run demo:pack`）。                                                                         |
| `list_distill_tasks` 返回 0 条 / 视频下载失败                                                             | 待蒸馏任务来自手动速记升级 / Web 自动截图 / 本地视频拆分。`download_url` 需要本机 `yt-dlp` 且视频公开可下载；遇到 412 或需登录不会重试、不读浏览器 Cookie——改用 Web 自动截图、Chrome 扩展，或手动下载后用本地视频拆分。                        |
| 想重新看连接状态/复制配置                                                                                 | 应用右上角「**连接 Agent**」面板：接收端状态、本地令牌「已配置/未配置」（不显示明文）、MCP 命令、客户端配置、演示配置、一键复制、连接自检。                                                                                                    |

## 5. 安全与实现

- `scripts/mcp.mjs`：解析 `STUDYDESK_USER_DATA`（默认平台目录）→ 读 `config.json` → 检查 `receiverToken`/`receiverUrl` → `GET /api/health` 探活 → `POST /api/vpm/rpc list_packs` 验证令牌 → 以子进程 stdio 启动 `scripts/notes-mcp-server.mjs`（环境变量传 `STUDYDESK_API_URL` / `STUDYDESK_TOKEN`）。所有错误只描述原因与下一步，不输出 token。
- **零令牌纪律**：`--print-config [claude|codex|cursor|generic]` 不读取也不输出 token，只写 Node 绝对路径、脚本参数与可选的 `STUDYDESK_USER_DATA` / `STUDYDESK_DEMO_DIR`；`receiverToken` 只在本机 `config.json` 与子进程环境变量之间传递，永不进入客户端配置、URL、日志或文档示例。新工具同样走 `x-studydesk-token`，外部 Agent 全程不接触令牌。
- 应用在启动接收端后把实际 `receiverUrl` 写回 `config.json`（和 `receiverToken` 一起）；所以即使默认端口被占用换成随机端口，重新 `npm run mcp:check` 也能连上。
- 演示模式（`--demo`）：启动 `dist/main/vpmDemoServer.js` 的本地 HTTP server（127.0.0.1 随机端口、随机令牌，只在本进程生命周期内有效），使用独立 demo store，不需要 Electron/GUI，也不会读写真实应用数据；首次运行会自动种子内置合成样本（打包版写用户数据目录，源码版写 `.demo/studydesk`）。
- 演示模式同样复用 `createNotesApi` 实现 `/api/notes/*`（独立演示 vault `.demo/studydesk/vault`）与 `/api/tasks`，并进行 `Origin` 白名单与 `crypto.timingSafeEqual` 令牌校验（与真实接收端一致）。
- 依赖：`jpeg-js` / `pngjs` 仅用于独立演示 server 的纯 Node 图像编解码（真机应用仍用 Electron `nativeImage`）。接收端对 WS/HTTP 上传有单次 64 MiB 上限与并发内存预算，超限返回清晰 413 JSON；带同一 `operationId` 的重发是幂等的（不会重复落卡）。

## 6. 相关外部能力（v0.7.5）

- **Chrome MV3 扩展配对**：Popup「连接配置」填本机 `receiverUrl` 与 `config.json` 里的 `receiverToken` → 「保存并检测」会实时请求 `/api/health` 并用 `/api/tasks` 校验令牌（绿「已连接」/ 赭「令牌无效」/ 橙「版本不匹配」/ 橙「业务接口异常」/ 赭「未连接」/ 灰「待填令牌」）。令牌只存 `chrome.storage.local`，输入框不回显明文、不写日志、不进 URL；未确认的录音分片会在 Popup 显示「立即重传」。全局快捷键：`Alt+Shift+S` 框选截图、`Alt+Shift+R` 录音、`Alt+Shift+D` 自动截屏蒸馏。
- **看课快捷键**（内嵌课程页）：**长按 `→` 临时 3.0x 倍速**，松开恢复原速率；短按 `←` / `→` ±5 秒；`J` / `L` ±10 秒；`K` 或 Space 播放/暂停；`[` / `]` 以 0.25 步进调速率；`\` 重置速率；`M` 静音；`T` 剧场适配。
- **Vault 附图纸间渲染**：成品笔记预览会把 Vault 相对路径的 `png` / `jpg` / `jpeg` / `webp` / `gif` 内联为 data URL 渲染；SVG 有意不内联，越界路径被拒绝，代码块/行内代码中的图片语法保持原样。
- **知识检索与闪卡后端**：`search_knowledge_base` 走 SQLite FTS5（CJK bigram/trigram + ASCII 词元，可选嵌入混合召回，FTS5 不可用时关键词回退）；闪卡走 Obsidian 原生语法 + FSRS-4.5 调度；覆盖缺口走任务覆盖率分析（≥10 秒缺口、2 秒 lead-in）。
