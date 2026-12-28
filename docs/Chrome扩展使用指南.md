# Chrome 扩展使用指南（学习台 · StudyDesk 捕获助手）

`extension/` 是学习台的 **Chrome MV3 解压即用扩展**（不需要打包 CRX、不需要上架）。它跑在你日常已经登录的 Chrome 里：

- **天然 100% 复用本机 Chrome 的全部 Cookie 与登录态**（B 站大会员 / MOOC 已报名课程直接可用）；
- **天然支持 Widevine DRM 课程**（Electron 内嵌浏览器没有 Widevine CDM，付费 DRM 课在内嵌页里播不了——Chrome 扩展是这类课程的覆盖路径）；
- **可以直接对网站内容操作**：框选截图、页面高亮 / 批注 / 摘录、视频控制、字幕提取、标签页长录音、一键蒸馏本课；
- **全局快捷键随时触发**：`Alt+Shift+S` 框选截图、`Alt+Shift+R` 单录原话、`Alt+Shift+D` 一键蒸馏本课；
- 所有素材都实时发到**本机 StudyDesk**（默认 `http://127.0.0.1:47821`），落进同一个私有 store（`source: "extension"`），与内嵌课程页的速记卡同构。

> 扩展只做「捕获触角」：页内采集 + 即时上传。转写、整理、待蒸馏任务、Vault 写回都在本机 StudyDesk 里完成。

---

## 1. 三步加载（解压即用）

1. 打开 Chrome，地址栏输入 `chrome://extensions` 回车。
2. 打开页面右上角的 **「开发者模式」** 开关。
3. 点击 **「加载已解压的扩展程序」**，选择本仓库根目录下的 **`extension/`** 文件夹（选到 `manifest.json` 所在目录）。

加载完成后：

- 浏览器工具栏会出现扩展图标（拼图菜单里可「固定」到工具栏，方便随时点开 Popup）。
- **可以尝试关闭「开发者模式」开关，扩展仍保持启用**（实测于 Chrome for Testing 159：关闭后扩展状态仍为 ENABLED）。若你的 Chrome 版本在关闭开发者模式后把未打包扩展标为停用（Chrome 133+ 对未打包扩展的官方说明），**保持开发者模式开启即可**，不影响日常使用。
- 品牌版 Chrome 137+ 已从命令行移除 `--load-extension`，请只走上面这个 UI 加载路径。
- 后续更新 `extension/` 后：回到 `chrome://extensions`，在扩展卡片上点「刷新」按钮（↻）重新加载。
- 要求 Chrome **116 及以上**（使用了 `offscreen` 与 `chrome.runtime.getContexts`）。

---

## 2. 连接 StudyDesk（一条状态点 + 可折叠配置抽屉）

v0.8 的 Popup 是 **380px 宽、单屏零滚动的 Paper 卡片**：连接正常时配置区默认收起（0px），把全部空间留给「一键蒸馏本课」、快捷捕获与实时画面预览；连接异常时配置抽屉会自动展开，方便首次配对与排障。

1. 先启动 StudyDesk（应用会自动在本机 `127.0.0.1:47821` 启动接收端；若默认端口被占会自动改用随机端口，以应用右上角「**连接 Agent**」面板显示的 `receiverUrl` 为准）。
2. 在 Chrome 打开你的课程页 → 点工具栏的扩展图标：
   - 顶部 44px 细条左侧是 StudyDesk 小徽标 +「StudyDesk 捕获助手」；
   - 右侧是可点击的状态药丸 `#connBadge`（`● 已连接` / `● 待填令牌` / `● 未连接` / `● 令牌无效`）与 `⚙ 配置` 按钮 `#settingsToggleBtn`。
3. **智能自动折叠**：
   - 已连接（`state.health.state === 'ready'`）时，`#configDrawer`（「连接与捕获配置」）**默认折叠**（`hidden = true`，占 0px）；
   - 状态为 `no-token` / `unauthorized` / `offline`（以及版本不匹配 / 业务接口异常）时，`#configDrawer` **自动展开**；
   - 任何时候点击 `#connBadge` 或 `⚙ 配置`（`#settingsToggleBtn`）都可以手动展开 / 收起抽屉。
4. 展开后的「**连接配置**」：
   - **本机接收端地址** `#receiverUrl`：默认 `http://127.0.0.1:47821`。只接受 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`（扩展只申请了本机 host 权限）。
   - **本地令牌** `#receiverToken`：`type="password"`，从 StudyDesk 的 `config.json` 里取 `receiverToken`（这是 StudyDesk 自己生成的本地令牌，不是第三方账号凭据）：

     | 系统    | `config.json` 位置                                    |
     | ------- | ----------------------------------------------------- |
     | macOS   | `~/Library/Application Support/StudyDesk/config.json` |
     | Windows | `%APPDATA%\StudyDesk\config.json`                     |
     | Linux   | `~/.config/StudyDesk/config.json`                     |

     macOS / Linux 一行命令读取（只打印到你自己的终端）：

     ```bash
     node -e "console.log(JSON.parse(require('fs').readFileSync(process.env.HOME + '/Library/Application Support/StudyDesk/config.json', 'utf8')).receiverToken)"
     ```

     Windows PowerShell：

     ```powershell
     Get-Content "$env:APPDATA\StudyDesk\config.json" | ConvertFrom-Json | Select-Object -ExpandProperty receiverToken
     ```

   - 点 **「保存并检测」** `#saveConfigBtn`。保存成功后抽屉会在连接就绪时自动收起。

5. 状态点是**实时探活**（`GET /api/health` + `GET /api/tasks` 校验令牌）：

   | 状态点               | 含义                                                           | 处理                                                                                                                                           |
   | -------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
   | 绿色「已连接」       | health 正常、令牌有效，且 `/api/tasks` 返回 `ok:true`          | 可以开始捕获；配置抽屉自动收起                                                                                                                 |
   | 赭色「令牌无效」     | health 通了，但 `/api/tasks` 返回 401/403                      | 重新复制 `receiverToken` 粘贴保存                                                                                                              |
   | 橙色「版本不匹配」   | health 与鉴权通过，但 `/api/tasks` 返回 404                    | 接收端版本过旧或协议不匹配：更新 StudyDesk 到 v0.7                                                                                             |
   | 橙色「业务接口异常」 | `/api/tasks` 返回 500 / 非 JSON / 超时（只说明可达且鉴权通过） | 重启 StudyDesk 后重试；**不会**误显示成「已连接」                                                                                              |
   | 赭色「未连接」       | 连不上接收端（应用没启动 / 端口不对）                          | 配置抽屉自动展开，显示「请先打开 StudyDesk 桌面应用（本机 127.0.0.1:47821）」与「重试连接」按钮；启动后点一次即可恢复（Popup 每 4 秒自动复检） |
   | 灰黄「待填令牌」     | 地址通了但还没保存令牌                                         | 配置抽屉自动展开，粘贴本地令牌并保存                                                                                                           |

6. 令牌的保存与显示：
   - 本地令牌**只存 `chrome.storage.local`**，输入框是 `type="password"`，**保存后立即清空、不回显明文**（占位符变成「已保存（留空保持不变）」）；留空再点保存表示沿用已保存的令牌。
   - 令牌**不写日志、不放进 URL、不出现在 Popup 可见文本里**：本机 HTTP 走 `x-studydesk-token` 请求头，WebSocket 走本机 `?token=`（仅 127.0.0.1）。
   - 要彻底清除本地令牌：在 `chrome://extensions` 移除扩展（或清除扩展存储）即可。

---

## 3. 单屏工作流（v0.8 重新设计）

Popup 自上而下只有 5 个区域，正常连接下**不需要滚动**：

1. **顶部 44px 细条**：小徽标 +「StudyDesk 捕获助手」+ 可点击状态药丸 `#connBadge` + `⚙ 配置`。
2. **当前课程 2 行紧凑条**（约 54px）：
   - 第 1 行：经 `lessonMetaCore` 清理后的课程 / 讲次标题（自动去掉 `_哔哩哔哩_bilibili`、`- bilibili`、`- YouTube` 等站点尾缀；单行省略 + 完整 tooltip）与右侧 `#pageChip`（`已识别视频` / `普通网页` / `受限页面`）。
   - 第 2 行：紧凑遥测 `0:03 / 4:52 · 1x · 字幕 需登录`，右侧只显示干净的域名（如 `bilibili.com`）。**绝不把 `?spm_id_from=...&vd_source=...` 这类原始查询串塞进卡片。**
3. **主工作区**：一键蒸馏 Hero + 2 列快捷捕获网格。

> **按钮原地定尺（#242）**：Popup 里所有会动态改文案的按钮——`#autoBtn`（一键蒸馏本课 / 停止蒸馏并归档 / 正在开启一键蒸馏… / 正在停止并归档…）、`#recordBtn`（单录原话 / 停止录音 00:00 / 正在启动录音… / 正在停止…）、`#regionBtn`（框选截图 / 正在框选…）、`#retryPendingBtn`（立即重传 / 正在重传…）、`#sealedPromoteBtn`（重试入池 / 立即补交 / 入待蒸馏 / 已入待蒸馏 / 正在补交…）、`#promoteBtn`（生成待蒸馏任务 / 生成待蒸馏任务（N 帧）/ 正在生成待蒸馏任务… / 已归档至 StudyDesk「待蒸馏」）、`#saveConfigBtn`（保存并检测 / 正在保存… / 已保存）、`#retryConnBtn`（重试连接 / 正在检测…）以及 `#connBadge`——都在隐藏的 `stable-sizer` 里预留了全部可能文案，并与可见文案共用同一 `grid-area: 1 / 1` 网格单元；同时有明确的 `min-width` / `min-height` / `white-space: nowrap`。状态切换只改可见文案，不改变按钮宽高，也不会推挤相邻按钮。

4. **实时可观测预览条** `#previewStrip`：最近最多 5 张真实缩略图（`64×36` 16:9 暖边卡片，带 `01:24` 时间戳徽标），点缩略图会在底部状态栏显示该画面的时间戳与备注。
5. **底部 2 列工具行**：`页面高亮/批注`（`#toolsBtn`）+ `同步登录态`（`#cookieBtn`）；最底部是 `#lastAction` 状态栏。

### 3.0 全局快捷键（`manifest.json` `commands`，无需额外权限）

| 快捷键        | 命令 ID               | 动作                                |
| ------------- | --------------------- | ----------------------------------- |
| `Alt+Shift+S` | `capture-region`      | 框选当前课程画面到 StudyDesk        |
| `Alt+Shift+R` | `toggle-audio-record` | 单录原话：开始 / 停止录制标签页声音 |
| `Alt+Shift+D` | `toggle-auto-distill` | 一键蒸馏本课：开启 / 停止并归档     |

- 快捷键只在**当前 active tab** 生效：框选、录音、一键蒸馏都作用于正在看的课程标签页。
- 在 `chrome://`、扩展页等受限页面按快捷键时不会抛错：扩展图标会闪一下 `!` 徽标，并在图标 tooltip 里说明「仅 http/https 课程页」，切回课程页即可。
- 如果快捷键与系统或其它扩展冲突，可在 `chrome://extensions/shortcuts` 里改键；改键不会改变命令 ID。
- 三个命令均不需要任何新增权限（`commands` 本身不触发授权）。
- 配置抽屉底部的快捷键速查条始终提示：`Alt+Shift+S 框选 · Alt+Shift+R 录音 · Alt+Shift+D 一键蒸馏`。

### 3.1 一键蒸馏本课（Hero 主按钮：画面 + 声音 + 自动归档）

这是 v0.8 唯一的「大按钮」，把原来分散的「自动定时截图蒸馏」「开始录音」「停止后 promote」合成一个完整心流：

- **空闲态**：松绿色 Hero 按钮 `#autoBtn`（`title` 含 `Alt+Shift+D`）：
  - 标题：`一键蒸馏本课`
  - 副标题动态反映当前配置，例如：`画面变化自动截帧 + 同步录音 · 停止后自动入待蒸馏`；在 `⚙ 配置` 里关掉同步录音 / 智能去重 / 自动归档后，文案会立刻跟着变（`定时自动截帧`、`停止后手动生成待蒸馏` 等）。
- **点击开始**：
  1. 开启自动截帧定时器（`SD_BG_AUTO_START`，带 `{ withAudio, smartDedup, sensitivity, autoPromote }`）；
  2. 若 `syncAudioWithDistill` 为开（默认），复用与「单录原话」完全相同的 `tabCapture → SD_BG_RECORD_START → offscreen USER_MEDIA + 本地回放 + E03/M09 分段时钟` 链路，**同时录制当前标签页音频**；
  3. 第一次截帧立刻执行，之后的每帧先做 16×9 灰度指纹智能去重：静止 / 重复画面跳过并累计 `skippedDuplicates`，不占上传与存储；**首帧永不跳过，视频跳转超过约 4 秒（seek jump）也会强制保留**。
- **运行态**：Hero 变暖赭色并带呼吸脉冲点，文案变成：
  - `停止蒸馏并归档`
  - `已抓 12 帧 · 跳过 18 静帧 · 录音 02:14`
  - 同时 `#previewStrip` 实时出现最近 5 张真实画面缩略图与「本次已捕获 · 12 张画面 · 录音 02:14」统计。
- **点击停止**：
  1. 停止截帧定时器；
  2. 若本次蒸馏启动了同步录音，一并停止并**等待最后一段音频上传完成**（复用 E03/M09 分段时钟、`SD_OFFSCREEN_SEGMENT` 与 16 MiB 分段 / 64/96 MiB 预算）；
  3. 若 `autoPromoteOnStop` 为开（默认）且本次抓到过画面，自动调用 `handleAutoPromote` 生成 StudyDesk「待蒸馏」任务，底部状态栏提示 `已归档至 StudyDesk「待蒸馏」`；promote 请求带 `kind: 'web_distill'` 元数据且**同一会话重复点击不会重复建任务**；
  4. 若自动归档失败或你关掉了 `autoPromoteOnStop`，`#promoteBtn`（「生成待蒸馏任务（N 帧）」）会保持可用，随时手动补一次归档。

> 说明：`captureVisibleTab` 只能截**当前窗口里可见的那个标签页**，一键蒸馏期间请保持课程标签页在前台可见；切走时会跳过该次（不计帧），不会错传。

### 3.2 快捷捕获 2 列网格（框选截图 / 单录原话）

紧挨 Hero 下方的 2 列等高按钮取代了 v0.7 的 6 连竖排：

- 左：`#regionBtn`「框选截图」+ `Alt+Shift+S`（`title` 含 `Alt+Shift+S`）
  - 在课程页点一下 → Popup 自动关闭 → 页面出现 Paper 风格框选遮罩（深松绿 `#1f6f5c` 选框、实时显示 CSS 像素与设备像素估算、顶部浮条可写「一句话笔记（可选）」）。
  - 松手后 `chrome.tabs.captureVisibleTab` 截当前可见页（严格限流 ≤ 2 次/秒）→ 内容脚本按统一宽度推导的 scale 做设备像素裁切（绝不 X/Y 分开缩放导致变形）→ `POST /api/capture` 落卡。
  - 新：框选成功后也会把 120×68 的预览缩略图写入本地 `sd_last_region_preview`，下次打开 Popup 时 `#previewStrip` 会显示「刚捕获 · 1 张画面」。
- 右：`#recordBtn`「单录原话」+ `Alt+Shift+R`（`title` 含 `Alt+Shift+R`）
  - 空闲：`单录原话`；录音中：`停止录音 01:12`（实时计时，按钮变暖赭色）。
  - 录音在 **offscreen 文档**里独立进行：**可以关闭 Popup 继续听课**，Service Worker 30 秒空闲休眠也不会中断。
  - 录音期间扩展图标显示 **REC** 徽标；停止后自动上传并落卡（含音频 + 课程封面/元数据）。
- 录音 / 待重传状态只在相关时出现（空闲时 `hidden`）：
  - 录音中显示紧凑 `#recordStatus`（`录音中 00:12 · 128 KB · 本地回放已恢复`）。
  - 若上传链路较慢（WS 60 秒超时后才回退 HTTP 二进制，最长约 2 分钟），界面会提示「**后台仍在上传**」；offscreen 会继续存活直到 WS/HTTP 明确成功或失败，**不会在 60 秒硬关掉上传**。
  - 停止与上传使用稳定 `operationId`：WS 确认丢失后 HTTP 重发同一 `operationId`，接收端幂等返回同一卡，不会重复落卡/重复转写。
  - 只有录音所有者（`ownerId`）能停止/销毁共享 offscreen 文档；第二个标签启动失败只会清理自己的失败状态，不会关掉第一个标签正在进行的录音。
  - **「录音分片重传」与「待蒸馏任务补交」是两件事**：前者只补齐**还没有上传成功**的音频分片（`pendingAudioSegments` → `#pendingAudioBar` 的「立即重传」）；后者只把**已经在 StudyDesk 本地落卡**的帧/音频 ID 登记进「待蒸馏任务清单」（`sealedSessions` → Popup 顶部封口条的「重试入池 / 立即补交」），不会重新上传或生成新卡片。
  - **待重传分片可视化与一键重传**：录音按 16 MiB 自动封段；若某段在 WS → HTTP 回退后仍未确认，offscreen 会把该段（连同音频 Blob）留在 `pendingSegmentUploads` 队列中，并按 `sessionId` 聚合未确认分片数（`remainingBySessionId`）与最近错误上报给 Service Worker。Background 维护 `pendingAudioSegments`（持久化在 `chrome.storage.local`），随 `SD_GET_STATUS` 返回给 Popup；每个讲次按自己的剩余分片数独立结清，A 课重传完成即可先入池，不会被 B 课仍未确认的分片拖住。
  - 当 `pendingAudioSegments > 0` 时，`#pendingAudioBar` 显示 **「有 N 段录音尚未上传到 StudyDesk」** 与 **`#retryPendingBtn`「立即重传」**（附最近错误）。点击后触发 `SD_OFFSCREEN_RETRY_PENDING`，按原分片 `operationId`（`<operationId>:seg-N`）幂等补传；成功后状态条自动消失并在底部提示「重传完成：已补传 N 段录音」。只要队列里还有未确认分片，offscreen 文档不会被提前关闭；注意分片 Blob 队列在内存中，关闭 Chrome 后无法重放——若 offscreen 已被销毁，Popup/状态栏会明确写入「分片缓存已丢失，无法补传，请在 StudyDesk 本地库核对已落盘部分」，并解除相关课次的 `audioPending`，不会永久卡死。

### 3.3 实时可观测预览条（`#previewStrip`）

v0.8 不再让捕获过程变成黑盒：

- 每次自动蒸馏落帧成功后，Background 用 `createImageBitmap` + `OffscreenCanvas` 把当前帧缩到 120×68 JPEG 缩略图（约 4–8 KB）并同时计算 16×9 灰度指纹；`autoState.recentThumbs` 只保留**最近 5 张** `{ cardId, t, anchor, thumbUrl, capturedAt }`（存储配额紧张时会自动剥离缩略图重试，不影响捕获状态）。
- Popup 把最近 5 张缩略图渲染成 `64×36` 16:9 暖边瓦片，右下角带 `01:24` 时间戳徽标；点任意一张，底部 `#lastAction` 会显示 `画面 01:24 已入 StudyDesk`（带备注时附带备注）。
- 头部文案是平实人话：`本次已捕获 · 12 张画面 · 录音 02:14`。
- 还没抓到任何画面时，显示一行引导：
  `① 点「一键蒸馏本课」自动抓画面与声音 → ② 停止后自动进入 StudyDesk 待蒸馏 → ③ 或用上方快捷按钮随手框选`
- 如果没有任何自动蒸馏记录、但刚做过一次框选截图，则展示那张框选缩略图（`刚捕获 · 1 张画面`）。

### 3.4 可折叠完整配置抽屉（`#configDrawer`，「连接与捕获配置」）

「精简」不等于砍配置：所有能力都保留在默认收起的 `⚙ 配置` 抽屉里，分为三块：

1. **连接配置**：`#receiverUrl`、`#receiverToken`（`type="password"`）、`#saveConfigBtn`（「保存并检测」）、`#connDetail`、`#connOfflineGuide` + `#retryConnBtn`。
2. **蒸馏捕获策略**（持久化在 `chrome.storage.local` 的 `sd_settings`，由 `lib/settings.js` 校验与钳制）：

   | 控件 ID                 | 默认 | 作用                                                                  |
   | ----------------------- | ---- | --------------------------------------------------------------------- |
   | `#syncAudioWithDistill` | 开   | 蒸馏时同步录制标签页声音（本地回放不静音）                            |
   | `#smartFrameDedup`      | 开   | 智能跳过静止重复画面（仅在画面明显变化时落帧）                        |
   | `#autoPromoteOnStop`    | 开   | 停止蒸馏后自动生成 StudyDesk 待蒸馏任务                               |
   | `#dedupSensitivity`     | 中   | 画面变化灵敏度：`low` / `medium` / `high`（阈值 0.16 / 0.08 / 0.035） |
   | `#autoInterval`         | 6 秒 | 检测/截帧间隔（3–120 秒，自动钳制，用户可调）                         |

   对应的持久化字段为 `syncAudioWithDistill`、`smartFrameDedup`、`autoPromoteOnStop`、`dedupSensitivity` 与 `autoIntervalSeconds`（默认 6，钳制在 3–120）。

3. **快捷键速查**：`Alt+Shift+S 框选 · Alt+Shift+R 录音 · Alt+Shift+D 一键蒸馏`。

修改任一策略开关 / 下拉 / 间隔都会立即保存并刷新 Hero 按钮的动态副标题；一键蒸馏运行期间这些控件会临时禁用，避免中途改变会话语义。

### 3.5 智能画面去重（`lib/frameDiff.js`）

- `computeThumbSignature` 把画面压成 16×9（144 像素）灰度亮度指纹；`frameDiffScore` 计算平均绝对亮度差（0..1）；`isFrameChanged(prev, next, sensitivity)` 按 `low` / `medium` / `high` 阈值判定。
- `shouldCaptureFrame` 的组合规则：
  - 首帧永远捕获（`reason: 'first'`）；
  - 任一指纹缺失时捕获（`no-signature`，保证降级环境不丢帧）；
  - 视频发生跳转（快退 > 1 秒，或前进超过 `max(4 秒, 预计推进 × 1.5 + 2)`）时强制捕获（`seek`）；
  - 否则按灵敏度阈值判断 `changed` / `static`；`static` 计入 `skippedDuplicates`，零上传。
- 所有去重状态都在本机 `sd_auto_capture` 内，不产生额外网络请求。

### 3.6 网页学习工具 与 登录态同步（底部 2 列工具行）

- `#toolsBtn`「页面高亮/批注」→ 页面右下角出现 Paper 风格工具条：
  - **高亮 / 批注 / 摘录**：先选中文字，再点 标黄 / 松绿 / 添加批注 / 摘录到速记。

    | 按钮       | 页面 DOM                                           | 同步到 StudyDesk 的 `kind`                 |
    | ---------- | -------------------------------------------------- | ------------------------------------------ |
    | 标黄       | 注入 `<mark class="sd-hl sd-hl-amber">` 暖纸感高亮 | `highlight`（`color: "amber"`）            |
    | 松绿       | 注入 `<mark class="sd-hl sd-hl-sage">`             | `highlight`（`color: "sage"`）             |
    | 添加批注   | 高亮 + 批注                                        | `note`（`comment` 为输入框里的批注，必填） |
    | 摘录到速记 | 高亮 + 摘录                                        | `bookmark`（`comment` 默认「摘录到速记」） |

    三者都会调用 `POST /api/browser/annotation`，载荷是 `WebAnnotation` 结构：`id`、`day`、`url`、`course`、`kind`、`quote`、`comment`、`selector`、`color`、`anchorSeconds`、`createdAt`。其中 `course` 使用精准讲次标题（如 `P12 卷积神经网络 · 动手学深度学习v2`），并附带 `lessonTitle` 与 `courseName`（B 站分 P / MOOC 课时同样由 `lessonMeta` 提取）。若同步失败（例如没填令牌），高亮仍保留在页面，工具条会提示原因。

  - **视频控制**：播放 / 暂停、倍速 `1.0x` / `1.25x` / `1.5x` / `2.0x`、**快退 10s**，作用于当前页的 `<video>` 播放器。
  - **抓取字幕**：主动抓一次页面字幕（B 站会尝试展开字幕菜单；匿名登录门控会给出提示），抓到的字幕会随下一次截图 / 录音附带。
  - 高亮是**本地 DOM 注入**，不改网站数据、刷新页面后消失（批注已经同步到 StudyDesk）。

- `#cookieBtn`「同步登录态」：
  1. 只有你**主动点击**时才会请求权限：Chrome 弹出**当前标签页 origin** 的授权（`chrome.permissions.request({ permissions: ['cookies'], origins: ['https://当前站点/*'] })`）。
  2. 获准后用 Chrome 官方**内存 API** `chrome.cookies.getAll({ url: 当前页 URL })` 读取当前站点的 Cookie。
  3. 通过 `POST /api/browser/cookies` 发给本机 StudyDesk（`CookieSyncPayload`：`origin`、`url`、`cookies`、`source: "chrome-extension"`），由 StudyDesk 写入 Electron 的 `persist:course` 会话。
     - 同步载荷保留原始 `hostOnly`、`sameSite`、`path`、`secure`、`httpOnly`、`expirationDate` 属性。
     - 带 `partitionKey` 的**分区 Cookie** 不能由接收端保真表达，扩展会**明确跳过**并在结果里计数（同时保留其原始属性在 `partitionedCookiesSkipped` 中供诊断），绝不降级成普通 Cookie 扩大作用域。

  边界（产品红线）：只同步当前网站、按需逐站点授权；绝不读 Chrome 磁盘 SQLite Cookie 库、绝不碰 macOS 钥匙串、绝不 `--cookies-from-browser`；绝不打印 Cookie 值；拒绝授权则什么都不读。

---

## 4. 精准讲次与素材元数据（v0.7.5 → v0.8 保留）

随截图 / 录音 / 自动蒸馏 / promote / 批注一起发给 StudyDesk 的字段：

- `url`、`title`、当前视频时间戳 `t`；
- **精准讲次元数据**：`course`（课程名）与 `lessonTitle`（讲次名），`pageInfo.lessonMeta` 记录完整解析结果：
  - **B 站分 P / 合集**：读取 URL `?p=N` 与当前激活分 P 标题（`.video-pod__item.active .title-txt`、`.list-box li.on a`、`.cur-page` 等安全只读选择器），输出例如 `P12 卷积神经网络 · 动手学深度学习v2`，并自动去掉 `_哔哩哔哩_bilibili` 尾缀；单 P 直接使用清理后的视频标题。
  - **中国大学 MOOC（icourse163）**：读取当前课时 / 单元标题（`.j-lessonName`、`.lesson-title`、面包屑标题等）并与课程名组合，自动去掉 `-中国大学MOOC` / `_中国大学MOOC(慕课)` 尾缀。
  - **通用网页**：压缩空白、清理已知站点尾缀并限制到 90 字符（与 StudyDesk 后端 `cleanTitle` 一致）。
- 选区截图 PNG（data URL）与 `rect` 诊断字段：`css` / `device` / `dpr` / `scaleX` / `scaleY`（相等）/ `scaleSource: "width"` / `observedScaleX` / `observedScaleY` / `scaleMismatch` / `clippedByScreenshot` / `viewport` / `screenshot` / `output`；
- **字幕 `captions`**（`[{ from, to, text }]`）：原生 `<track>`、页面资源里的 SRT / VTT（UTF-16LE / UTF-16BE BOM 自动转码，乱码时尝试 gb18030），以及 B 站软字幕（登录后可用；匿名会被登录门控）；附带 `captionsTruncated` 与 `captionCoverageSeconds`。
- **D11 真实捕获时间**：每张卡都带 `capturedAt`（ISO），与上传完成时间无关，服务端据此归入正确的学习日。
- **E01 独立蒸馏轨道**：自动截帧带 `track: "distill"`，手动框选 / 单录原话为 `track: "manual"`；自动蒸馏不会抢前台手动卡焦点。
- **E11 换讲拆会话**：自动蒸馏中检测到规范化讲次 URL 变化，会封口旧会话（保留旧会话自己的 `cardIds`、缩略图与帧数）并开启新会话；promote 时按每个会话各自的 URL / 标题与精确 `cardIds` 入池，不跨讲混卡。规范化会剥离 `spm_id_from` / `vd_source` / `buvid` / `web_location` / `share_from` / `w_rid` / `wts` / `t=` 等追踪与跳转参数、把 B 站 `?p=1` 视同无 `p`，**发送帧与音频 `POST /api/capture` 时直接发送规范化后的 URL**，因此即使桌面端 v0.7.5 自己的过滤集合不同，同一课也只会落在一个 canonical URL / 一个 pack / 一个任务。真换课、跳转**明确已知的非视频页**（如 B 站裸首页 / `/account` / `/search`、`space.bilibili.com`、YouTube 首页 / `/results` / `/feed/`、MOOC 裸首页、`chrome://` 等内置页）或关闭标签时，旧课在途帧与旋转录音结清后自动 promote，并立即停止对无关页面的截帧与旋转录音；**未知域名/路径与嵌入播放器默认放行**（如 `localhost:8080/?lesson=1`、`school.example/user/course/1`、`player.bilibili.com/player.html`）。离线或有待重传音频时保留在 `sealedSessions` 并由 Popup 顶部「上一节已自动封口」条提供逐条「重试入池」（多条待补交时文案会注明「另有 N 节待补交」），封口条同时展示该课自己的 `audioError` 录音告警。
- **嵌入 / 跨源播放器不误杀课程**：内容脚本会穿透开放 Shadow DOM 与同源 iframe 查找 `<video>`，并在发现跨源或大型播放器 iframe 时上报 `hasEmbeddedPlayer: true`。自动采集**不会**因为「同课 URL 下顶层找不到 `<video>`」而封口停采：只要 URL 仍属于课程页，就继续按整页可见区截帧并给出温和提示；只有 URL 切到另一节课、跳到上面明确列出的非视频页，或 `status==='complete'` 且 `tab.url` 缺失、探测也访问不到页面时才确认离开并停采。
- **「桌面本地原图」与「待蒸馏任务清单」的区别**：截图/录音在 `POST /api/capture`（或二进制音频）成功时就已经落盘在 StudyDesk 本地 SQLite 与素材目录，这是「本地原图」；promote 生成的「待蒸馏任务」只是一个引用这些 `cardIds` 的任务清单，不复制、不移动、也不删除本地原图。因此自动归档失败或重启后补交只影响任务清单，不影响已经落盘的素材；反过来，任务清单显示已入待蒸馏也不代表被你手动删掉的原图仍在。
- **SW 重启对账与诚实缺口**：每张自动截帧在发网前都会带稳定 `operationId`（`ext-frame-<sessionId>-<seq>-<uuid>`）写入 `sd_auto_frame_journal`（最多 4 条且实际序列化 JSON 数组 ≤ 4 MiB，满载时**绝不挤掉旧未结清项**，而是先尝试对账并暂停新截帧、给出明确告警）。**只有「日志确实已从存储删除」或首次上传明确不可恢复的 4xx 拒绝（400/401/403/413/422）才删 journal**；超时、断连、5xx、`ok:true` 但缺 `cardId` 都属于「结果未知」，保留原 `operationId` 等待后续对账。**结果未知后再重放遇到 401/403** 只说明本次鉴权失败（桌面鉴权先于 `operationId` 查询，令牌轮换期间不会证明原帧未落盘）：完整 journal 保留、不计缺口、不提前单交前 12 帧，等待重新配对/更新令牌后恢复重放。`storage.get` 读失败会向上传播并保留 journal，绝不当作空状态/空日志覆盖或误删；活跃会话的 tick/保活恢复与 journal 对账解耦，启动阶段读失败也会按有上限指数退避重试，不会让正在听的课停止截帧。cardId 经 `storage.get` 验证落入 `autoState` 后，若仅删日志失败会在内存记为已确认，后续只重试本地清理而不再重复 POST 整张截图；对账一轮零进展时停止自激重入并退避，`capture` 调用严格有界。Service Worker 被回收并重新唤醒时，会先按原 `operationId` 重放这些在途帧（桌面端幂等返回原 `cardId` 或补写未落盘的那一帧），并按 `cardId`/`operationId` 本地去重（不会重复累加 `capturedFrames` 或改指纹）；重放成功后也要验证持久化，结清后才解阻断并自动 promote；手动点击「重试入池/立即补交」会先显式触发一次 journal 对账。若存储配额只允许降级为元数据（`replayable: false`），或残留项无法重放，唤醒/对账时会明确在封口条上提示「有 N 帧在重启中断期间未确认，可能已在 StudyDesk 本地库中」，绝不静默当作完整；仅首帧缺失且 `unreconciledFrameCount > 0` 的会话仍然可见，真实切课也会把它完整保留到 `completedSessions` 与 `sealedSessions`，新开一课从 `unreconciledFrameCount: 0` 开始。
- **E03/M09 分段时钟**：录音按 16 MiB 自动分段，每段通过 `SD_OFFSCREEN_SEGMENT` + `resetSegmentClock` 携带自己的 `rateSegments` / `captionIntervals`，最后一段用 `finalMetaPatch` 收尾；开始记 `startedAtSeconds`，停止再探测 `endedAtSeconds`。
- **#248 每段真实墙钟时长与视频时钟边界**：每个上传分片（WS `start` 与 HTTP 二进制回退共用同一份 meta）都带 `durationMs`（该分段真实墙钟毫秒，非负整数）、`audioDurationSeconds`（有限正数秒，保留 2 位小数）以及可得的 `videoStartSeconds` / `videoEndSeconds` / `playbackRate`；同一份 meta 继续原样透传上游的 `kind`、`track`、`audioOnly`、`hasImage`、`sessionId`、`durationSeconds`、`videoDurationSeconds`。无图占位图兼容仍然保留：纯音频蒸馏段永远带旧接收端要求的 16×9 占位 `image`（`source: 'placeholder'`）。
- **#250 视频总时长按讲次隔离**：`videoDurationSeconds` / `durationSeconds` 只接受有限正数（0 / NaN / Infinity 视为未知，绝不上送假 0）；A→B 换课时旧讲次封口保留自己的总时长，新讲次从自己的读数（或未知 `null`）开始，未知时绝不回退到旧讲次的缓存值。promote 载荷（`buildAutoPromotePayload`）在 POST 前再次对 `cardIds ∪ audioCardIds` 去重求并集，顶层显式带 `source: 'extension'`、`kind: 'web_distill'`、`durationSeconds` / `videoDurationSeconds`、`audioDurationMs`、`audioCardIds`（`autoCapture` 内一一对应）。
- **录音封面匹配（E02）**：最近一次框选截图只在「同一 `tabId` + 规范化讲次 URL 相同 + ≤ 5 分钟新鲜」时才复用；不命中就实时抓当前页，抓不到则用占位图。
- **本地回放不静音**：offscreen 内 `AudioContext.createMediaStreamSource(stream).connect(audioContext.destination)` 把 tabCapture 音频接回扬声器；停止时断开并关闭 `AudioContext`、停掉音轨。
- **音频走二进制**：优先 `WS /api/ws?token=…`（`start` JSON 带元数据与截图 → 256 KiB 二进制音频分片 → `end`）；WS 不可用时回退 `POST /api/capture/binary`。避免 base64 的 1.333× 膨胀。

---

## 5. DRM / 付费课程场景

- 扩展运行在你**日常已登录的 Chrome** 里，复用本机该站点的登录态，也继承 Chrome 自带的 Widevine CDM 播放能力。受保护 / DRM 播放能否截图、录音或执行页面操作，取决于站点与平台实现，**不承诺全部可捕获**；请以你在本机实测可用的范围为准。
- **不绕过 DRM**：不下载、不解密受保护流，不代输凭据，不读取任何密钥；只是在你正常播放时截取**可见画面**与**标签页音频**。
- 截图用的是 `chrome.tabs.captureVisibleTab`（不是页面内 canvas，所以不会因跨域 taint 失败）；真正的全屏（`F11` / 播放器全屏）建议在本机实测一次，若全屏截图异常切回窗口模式即可。
- 倍速 / 暂停 / 快退走页面 `<video>` 的标准接口，对 DRM 播放器同样适用。
- 字幕：B 站软字幕需要登录（匿名只有登录提示）；中国大学 MOOC 匿名试看的 **UTF-16 SRT** 自动转码后可读。
- 录音只捕获**当前标签页的声音**，不录麦克风、不录系统里其它应用的声音；录音时本地扬声器回放会自动恢复，不静音。

---

## 6. 权限与安全边界

`extension/manifest.json` 申请的权限（v0.8 **零权限扩张**，没有多要一条）：

| 权限                                                                                         | 用途                                                                                                    | 何时生效                    |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------- |
| `activeTab`                                                                                  | 点击扩展图标后，临时获得**当前这一个标签页**的注入 / 截图 / tabCapture 权限                             | 用户点扩展图标时            |
| `scripting`                                                                                  | 按需 `chrome.scripting.executeScript` 注入 `content.js`（框选、工具条、字幕）与主世界字幕抓取           | 用户操作时，仅当前标签页    |
| `tabCapture`                                                                                 | `chrome.tabCapture.getMediaStreamId` 录当前标签页音频（单录原话或一键蒸馏同步录音）                     | 点击录音 / 一键蒸馏时       |
| `offscreen`                                                                                  | 后台 offscreen 文档跑 `MediaRecorder` + `AudioContext`（`USER_MEDIA`），Service Worker 休眠不中断       | 录音期间                    |
| `storage`                                                                                    | 保存连接配置（地址 / 令牌）、蒸馏捕获策略、最近一次框选、自动蒸馏会话状态与最近 5 张预览缩略图          | 本地 `chrome.storage.local` |
| `host_permissions`: `http://127.0.0.1/*`、`http://localhost/*`                               | 只与本机 StudyDesk 接收端通信                                                                           | 始终（仅本机）              |
| `optional_permissions`: `cookies` + `optional_host_permissions`: `https://*/*`、`http://*/*` | **仅当**点击「同步登录态」并同意后，才按当前标签页 origin 逐站点授权                                    | 用户显式点击 + 授权         |
| `commands`（3 个快捷键）                                                                     | `capture-region` / `toggle-audio-record` / `toggle-auto-distill`；只分发到当前 active tab，不申请新权限 | 用户按快捷键时              |

刻意**没有**申请的东西：

- **没有 `content_scripts.matches: ["<all_urls>"]`**（实测那会实际授予全站 host 访问）——改为 `activeTab` + `scripting` 按需注入；
- 没有 `<all_urls>` host 权限、没有 `desktopCapture`、`nativeMessaging`、`webRequest`、`tabs`、`alarms`、`downloads`；
- `commands` 只声明 3 个键盘快捷键（`Alt+Shift+S` / `Alt+Shift+R` / `Alt+Shift+D`），**不会**新增权限；遇到 `chrome://` 等受限页只在扩展图标上给 `!` badge 提示，不抛未捕获异常；
- 没有任何硬编码的 token / 密钥；扩展只访问你填的 `127.0.0.1` / `localhost` 接收端（以及当前课程页的只读字幕请求 / 你手动框选的页面内容）；
- 不读取本地文件、不碰钥匙串、不写磁盘（除 Chrome 管理的 `chrome.storage.local`）。

接收端侧：StudyDesk 只接受 `chrome-extension://` 与本机 Origin 的请求；除 `GET /api/health` 外都需要 `x-studydesk-token`（或 WS 的 `?token=`）。

---

## 7. 常见问题排查

| 现象                                             | 可能原因                                                                  | 处理                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Popup 打开只看到状态点，看不到配置               | 已连接时配置抽屉默认折叠（这是 v0.8 的预期行为）                          | 点右上角 `⚙ 配置` 或状态药丸 `#connBadge` 即可展开「连接与捕获配置」                                                                                                                                                                                                                                                                               |
| 状态点「未连接」                                 | StudyDesk 没启动，或接收端端口不是 `47821`                                | 启动 StudyDesk；配置抽屉会自动展开并显示「请先打开 StudyDesk 桌面应用（本机 127.0.0.1:47821）」，确认 `receiverUrl` 后点「重试连接」                                                                                                                                                                                                               |
| 状态点「令牌无效（401）」                        | 令牌与 `config.json` 不一致（或应用重启后已变化）                         | 重新复制 `receiverToken`，粘贴后点「保存并检测」                                                                                                                                                                                                                                                                                                   |
| 状态点「版本不匹配」/「业务接口异常」            | `/api/tasks` 404（旧协议）或 500/超时/非 JSON                             | 更新/重启 StudyDesk 到 v0.7；两者都不算完全就绪                                                                                                                                                                                                                                                                                                    |
| 一键蒸馏后帧数不涨、`跳过 N 静帧` 一直涨         | 画面确实没有变化（智能去重生效）                                          | 正常行为；可在 `⚙ 配置` 调高「画面变化灵敏度」、或关闭「智能跳过静止重复画面」                                                                                                                                                                                                                                                                     |
| 一键蒸馏没有录音                                 | 当前标签页未授予 `activeTab` / 浏览器不支持 tabCapture                    | 切回课程页再点一次扩展图标；状态栏会提示「仅画面自动截帧」，框选仍可用                                                                                                                                                                                                                                                                             |
| 停止后没有自动生成「待蒸馏」任务                 | `autoPromoteOnStop` 被关闭、抓帧数为 0、或接收端报错                      | 看底部状态栏；`#promoteBtn` 可用时手动点「生成待蒸馏任务（N 帧）」                                                                                                                                                                                                                                                                                 |
| 跳转下一集 / 非视频页 / 关标签后以为截图丢了     | Popup 预览只显示当前新课会话，旧课已封口进入「最近已封口会话」            | 查看 Popup 顶部「上一节《…》已自动封口 · 已抓 N 帧」条：已入池会显示「已入待蒸馏」；离线或音频待重传时点所选课次的「重试入池/立即补交」（多条待补交会注明「另有 N 节待补交」）。抓到的画面在 `/api/capture` 成功时已落盘本机 StudyDesk SQLite 与素材目录（本地原图），不会因跳转被删除；「待蒸馏任务」只是引用这些原图的清单，补交不会重新上传素材 |
| 封口条提示「有 N 帧在重启中断期间未确认」        | Service Worker 重启时未能重放该帧，且本地只剩不可重放的轻量 journal       | 该缺口已如实记入 `unreconciledFrameCount`（仅首帧丢失也仍可见）；到 StudyDesk 本地库核对是否已落盘，不要当作完整帧数，必要时重新抓取该画面                                                                                                                                                                                                         |
| 封口条提示「录音告警：…分片缓存已丢失」          | 后台 offscreen 文档已被关闭，历史课次仍标记 `audioPending` 但分片无法补传 | 该课次的 `audioPending` 会解除并写入明确 `audioError`，不会永久卡住归档；请到 StudyDesk 本地库核对已落盘的录音部分                                                                                                                                                                                                                                 |
| 预览条一直是引导文案                             | 还没抓到画面，或当前浏览器不支持 `createImageBitmap`/`OffscreenCanvas`    | 点一次「一键蒸馏本课」或「框选截图」；不支持缩略图时捕获本身仍正常                                                                                                                                                                                                                                                                                 |
| 点「框选截图」提示不支持                         | 当前是 `chrome://` / 扩展页 / PDF 内置页                                  | 切到 http/https 课程网页再点扩展图标                                                                                                                                                                                                                                                                                                               |
| 录音启动失败（activeTab / 无法捕获）             | 当前标签页还没获得扩展授权                                                | 先切回课程页、再点一次扩展图标，直接点「单录原话」                                                                                                                                                                                                                                                                                                 |
| 停止录音提示「后台仍在上传」                     | WS/HTTP 回退较慢；界面等待超时但后台上传仍在进行                          | 不要重复点停止；稍后在录音状态里查看结果（带同一 operationId 幂等）                                                                                                                                                                                                                                                                                |
| 另一个标签页提示「已有录音在进行」               | 共享 offscreen 文档由第一个标签持有（ownerId）                            | 先停止第一个标签的录音；失败者不会关闭正在录的文档                                                                                                                                                                                                                                                                                                 |
| 自动截图帧数不涨                                 | 课程标签页不在前台；或页面导航后 `activeTab` 失效；或接收端报错           | 保持课程标签页可见；重新点一次扩展图标；看 Popup 的「最近失败」                                                                                                                                                                                                                                                                                    |
| 提示「落卡失败：接收端不支持该接口（HTTP 404）」 | StudyDesk 版本较旧，没有 `/api/browser/*` 或 `/api/tasks/promote`         | 使用带 v0.4 接收端的 StudyDesk；框选 / 录音仍可用                                                                                                                                                                                                                                                                                                  |
| B 站字幕提示「需登录后抓取」                     | B 站软字幕登录门控                                                        | 用已登录账号打开视频；或录音后交给 StudyDesk 转写                                                                                                                                                                                                                                                                                                  |
| 自动截图间隔填 1 秒没用                          | `captureVisibleTab` 每秒最多 2 次，扩展强制 ≥ 3 秒                        | 正常保护，无需处理                                                                                                                                                                                                                                                                                                                                 |
| 高亮同步失败                                     | 没保存令牌 / 接收端没起                                                   | 高亮仍保留在页面；按上面修好连接后再点一次即可同步新批注                                                                                                                                                                                                                                                                                           |
| 全屏截图是黑的 / 异常                            | 硬件 overlay 或全屏权限因平台而异                                         | 退出全屏用窗口模式；或先暂停再截图                                                                                                                                                                                                                                                                                                                 |
| Popup 显示「有 N 段录音尚未上传到 StudyDesk」    | **录音分片重传**：录音分片上传链路（WS → HTTP 回退）仍有未确认分片        | 确认 StudyDesk 已启动、令牌有效后点「立即重传」（同一 operationId 幂等补传，不会重复落卡）；它与「待蒸馏任务补交」不是同一件事，后者只把已落卡的 `cardIds` 登记进任务清单                                                                                                                                                                          |
| 按 `Alt+Shift+S/R/D` 只闪了 `!` 徽标             | 当前标签页是 `chrome://` / 扩展页等受限页面，或快捷键冲突                 | 切回 http/https 课程页再按；改键去 `chrome://extensions/shortcuts`                                                                                                                                                                                                                                                                                 |
| B 站多 P / MOOC 标题仍像合集总标题               | 页面结构改版导致活跃分 P / 课时标题选择器未命中                           | 扩展会用 `?p=N` 兜底生成 `P12 · 合集名`；更新扩展后刷新页面再试                                                                                                                                                                                                                                                                                    |

---

## 8. 目录结构与实现速查

```text
extension/
  manifest.json     MV3 清单：activeTab + scripting + tabCapture + offscreen + storage；
                    仅 127.0.0.1/localhost host 权限；cookies 与全站 host 为 optional；
                    commands 声明 3 个快捷键（无需新增权限）
  background.js     Service Worker：消息路由、activeTab 按需注入、captureVisibleTab 限流、
                    一键蒸馏（画面 + 同步录音 + 智能去重 + 自动 promote）、最近 5 张预览缩略图、
                    徽标、commands 分发、pendingAudioSegments 追踪与重传、
                    POST /api/capture · /api/browser/annotation · /api/tasks/promote
  content.js        按需注入：框选覆盖层 + 统一宽度 scale 裁切、字幕提取（B 站软字幕 / UTF-16 SRT / VTT）、
                    页面工具条（高亮 / 批注 / 摘录 / 视频控制）、B 站 / MOOC DOM 讲次线索采集
  offscreen.html    offscreen 文档（录音期间由 chrome.offscreen 创建，reasons: ['USER_MEDIA']）
  offscreen.js      tabCapture 音频流 → MediaRecorder → AudioContext 本地回放 → WS 二进制分片 / HTTP 二进制上传
  popup.html/css/js 380px 单屏 Paper Popup：44px 顶栏 + 2 行课程条 + 一键蒸馏 Hero + 2 列快捷捕获
                    + 实时预览条（5 张 64×36 缩略图）+ 底部工具行 + 默认收起的完整配置抽屉
                    （离线指引与「重试连接」、待重传录音状态条与「立即重传」）
  lib/settings.js   地址校验（仅 127.0.0.1/localhost）、蒸馏捕获策略归一化与钳制、chrome.storage.local 合并读写
  lib/api.js        带超时的本机 fetch 封装（x-studydesk-token）、探活（区分可达/鉴权/业务就绪）与错误说明
  lib/session.js    讲次 URL 规范化与截图新鲜度匹配（tab + 讲次 + ≤5 分钟），供自动截图与录音封面复用
  lib/frameDiff.js  零依赖纯函数：16×9 灰度指纹、帧差评分、灵敏度阈值、seek 跳转判定、预览尺寸计算
  lib/lessonMeta.js 纯函数讲次标题提取器（ESM 入口）；lib/lessonMetaCore.js 为可注入 content script 的同源实现
  lib/pendingAudio.js 待重传录音分片状态归一化与文案（background / popup / 单测共用）
  icons/            16 / 32 / 48 / 128 图标
```

本地接收端接口（本扩展用到）：`GET /api/health`、`POST /api/capture`、`POST /api/capture/binary`、`WS /api/ws`、`POST /api/browser/annotation`、`POST /api/browser/cookies`、`POST /api/tasks/promote`。
