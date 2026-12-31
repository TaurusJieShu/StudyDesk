---
name: video-notes
description: 'StudyDesk 随附版。可从单条公开视频链接或案头网页视频启动受限蒸馏；读取课程素材与原图，核对转录和画面，为每讲写一篇可直接学习的蒸馏 Markdown。'
---

# 视频课程笔记

从这节课提取值得学的知识，写成一篇连贯的 Markdown。优先忠实、充分地保留关键概念、解释、成立条件和例子。根据这节课的内容安排表达。只要求抽帧、备料或转录时，按原请求处理。

先读 [工具与材料](references/tools.md)，参照连接实际提供的工具 schema。准备写作时读 [笔记写法](references/note-formats.md)。

## 从链接到成品

用户给出公开单视频链接或案头项时，可按以下顺序全自动走到成品；用户只要求素材、转写或诊断时，按原请求停下。

1. 先调用 `get_app_status`（可选 `include_player:true` 只读查看前台播放器与蒸馏操作状态）看 App/插件能力、依赖与构建指纹；`compatible=false` 或缺少所需 capability 时先升级与重启桌面端，不猜路由。
2. 用 `start_video_distill({url})` 或案头项 `start_video_distill({desk_item_id})` 启动/复用。支持 `mode:"download_url"`（默认）、`mode:"auto_capture"`（前台已登录内置浏览器）、`mode:"local_video"`（仅限已入案头本地视频 `desk_item_id`，拒绝 `url`）。默认 `max_frames=0`（不限帧数，仅靠视觉去重控量）。对未知内容视频推荐传 `pre_sample:true` 轻量试采（前 `clamp(5%, 16s, 60s)`，未知时长 20s，短片全片）并自动暂停在 `awaiting_strategy`。按 `outcome` 分流：`started` 新任务、`existing` 复用原任务、`already_distilled` 用 `read_note` 复核已有成品、`needs_mark` 只补标记。相同输入重发安全，不重复下载。
3. 预采样后调用 `get_task({task_id, include_preview:true, offset:0, limit:4})` 分页查看原生 JPEG 预览帧与前段转写，再据画面密度调用 `control_video_distill({action:"continue_capture", task_id, strategy:{...}})` 从 0 秒正式采完。
4. 2 秒后用 `get_task({task_id})` 轮询，长任务退到 5–10 秒；交付 task_id 与当前阶段（含 `sampling`、`can_remove`、`mutable_until`）。running 时即使旧状态 ready 也先等待。到 `ready_for_agent` 且 `pending_audio_chunks/failed_audio_chunks` 未清零时，只调一次 `retry_task({task_id,mode:"asr"})`（亦支持 `local_video` 离线 ASR 重试），保持原转写引擎；再持续失败就报告具体缺口，不无限重试。
5. 核对同一 task 与 pack，按下文「读懂素材」全量读转录、实际看图（不限帧长视频用 `list_scenes({pack, offset, limit})` 分页）并留证。若发现漏掉关键帧，可用 `control_study_player({action:"capture_frame", time_s, append_to_task_id})` 精准跳帧（±0.15s）无副作用截取原生 JPEG 并按需落卡补帧。
6. 用 `write_note` 写回一篇成品，再用 `read_note({rel_path})` 分页复核落盘正文和 frontmatter；确认后 `mark_task_distilled`。若任务处于 `failed` 但仍保留可用画面或部分成功转写（非空素材、非 `preparing`/`awaiting_strategy`/`cancelled`），且缺口已在正文中如实说明，可对 `write_note` 与 `mark_task_distilled` 显式传 `allow_partial_asr:true` 绑定写回并结单（保留缺口标注并脱离案头 `video_failed`）。需要停止前台/后台网页采集、下载或离线 ASR 时用 `cancel_task`（保留已落盘素材）；清理未成稿且非运行中任务可用 `remove_task`（受历史时间窗口护栏限制，默认不删外部原视频）；在受管 `notes/` 内整理目录可用 `manage_vault`（仅 `mkdir/move/rename`，不覆盖不删除，受设置开关限制）。

StudyDesk 不提供 VPM `prepare_video` / `prepare_videos` 或批量队列。启动工具只接受公开 http/https 单视频或案头项（`local_video` 仅接 `desk_item_id`），不读 cookie、不把本地桌面端当公网下载网关。

## 读懂素材

1. 按任务 ID、pack ID、讲次或来源定位课程，同名时确认来源。读取 `get_manifest` 的状态、覆盖范围、限制与随堂笔记，再用 `list_scenes` 导航。采样场景只提供位置线索，板书补写、页面滚动和同模板翻页仍可能需要单独看图。
2. 以 `offset=0, limit=200` 开始，沿 `next_offset` 逐页读完同一 pack 的转录，直到它为 `null`。支持 cursor 的服务，翻页时回传 cursor，过期后从首读起。核对前后语义，检查跳段和空窗，不用搜索、抽样或首尾代替通读。
3. 按知识内容直接打开 `get_frame_at`、`get_frames` 或 `get_frame_region` 返回的原图。看清题面、轴、标注、图表、手写上下标、公式及后续补写；需要时用高清、裁切或邻近帧。OCR 仅在需要时辅助核字，回原图核对。只能读取 OCR 或元数据时，如实说明未核图。按工具参考中的图像块方法逐张显示图片，并核对批次中的顺序与缺帧。
4. 提取每个独立要点和完整列举。检查因果关系、定义与限定条件，避免把例子推广成普遍规则。口述、用户随堂稿和画面有冲突时，结合上下文、后续画面和可复核的推导求证；无法判断就保留分歧。采样、缺段和块级时间须按实际精度解释。
5. 用 pack、原始秒值和真实帧或转录引用在后台留证。可用时用 `record_evidence` 记录关键结论；合理核查后仍影响结论的冲突、遗漏或工具问题用 `report_issue`。保留证据与问题 ID 供后台评审。核对笔记中的每个要点能回到素材，包括列举的各项、式子的条件和使用到的例子。

## 写回一篇

写一篇随课内容自然展开的笔记。把需要读者知道的缺口、冲突或不确定性写在相关内容旁，说明已知与未知。转录、证据台账、采样清单和问题 ID 留在后台。有助于理解的图、公式、表、例子和回看位置可以放进正文，均按实际素材与阅读需要取舍。

写回 StudyDesk 任务时，先确认 `list_distill_tasks` 或 `get_task` 的任务与素材一致。单讲任务用 `write_note` 一次提交 `taskId`、`packId`、`subject`、`course`、`lesson` 和 `body`；服务写回 Vault 后返回实际路径，立即用 `read_note` 复核该 `relPath` 的正文与 frontmatter，成功后用同一 `taskId` 与 `packId` 调用 `mark_task_distilled`。

多 P 视频需区分两种常见组织方式，按课程内容选择，不强制一刀切：
- **一 P 一课**（如整门课 80P 合集）：各分 P 各自独立写一篇笔记并分别 `mark_task_distilled`。
- **多 P 共一课**（如 P1 理论 + P2 代码 + P3 QA 合写 1 份汇总笔记）：先分别读完各分 P 的 pack；正文按分 P 组织章节（如 `## P1 理论` / `## P2 代码` / `## P3 QA`）；引用图片保留各自 `studydesk-card:<id>`；文字时间锚显式标明 `P<N>`（如 `[P2 04:15]`）或放在对应的 `## P<N>` 章节下以便跨 P 精确回跳；最后调用 `write_note(..., additional_sources: [{ task_id, pack_id }, ...])` 一次写入共享笔记（frontmatter 自动写入 `distill_task_ids`、`distill_pack_ids`、`distill_source_urls`），再用 `read_note` 复核后调用 `mark_task_distilled(..., additional_sources: [{ task_id, pack_id }, ...])` 一次性绑定并结单全部相关分 P（也可逐个任务传 `note_path` 结单）。

重试用同一任务集合与正文；遇到不同内容或已绑定其他笔记的冲突时，查看已有笔记。空素材无法形成有内容的笔记时，交代缺失并保留任务。已有历史笔记按原样保留。

在 StudyDesk 以外使用时，依当前连接实际能力取材；文件写到用户指定目录或当前工作目录，不修改已有笔记。交付实际笔记路径和影响学习的未决范围。
