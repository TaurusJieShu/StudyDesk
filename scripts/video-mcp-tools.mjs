import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBuildInfo, validateBuildInfo } from './build-info.mjs';
import { classifyMcpTransportError } from './mcp-transport-error.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const DEFAULT_API_URL = 'http://127.0.0.1:47821';
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CAPABILITY_NAMES = Object.freeze([
  'start_video_distill',
  'get_task',
  'retry_task',
  'cancel_task',
  'read_note',
  'control_video_distill',
  'get_task_coverage',
  'write_note',
  'mark_task_distilled',
  'vpm_pack'
]);
const VIDEO_API_VERSION = 1;
const REQUEST_TIMEOUT_MS = 30_000;
const FOREGROUND_START_TIMEOUT_MS = 35_000;
const CONTENT_PROFILES = Object.freeze([
  'slides',
  'talking_head',
  'short_action',
  'code_demo',
  'long_lecture',
  'audio_only'
]);
const ASR_MODES = Object.freeze(['realtime', 'offline']);
const ASR_PROVIDERS = Object.freeze(['local-whisper', 'macos-speech', 'openai-api']);
const DETECTION_MODES = Object.freeze(['scene', 'hybrid', 'interval']);
const SENSITIVITIES = Object.freeze(['low', 'medium', 'high']);
const FOREGROUND_ONLY_START_KEYS = Object.freeze([
  'output_muted',
  'playback_rate',
  'auto_play',
  'auto_finalize_on_ended',
  'auto_run_offline_asr',
  'allow_viewport_fallback'
]);
const STRATEGY_START_KEYS = Object.freeze([
  'content_profile',
  'capture_audio',
  'asr_mode',
  'asr_provider',
  'detection_mode',
  'sensitivity',
  'interval_seconds',
  'max_frames'
]);
const START_MODES = Object.freeze(['download_url', 'auto_capture', 'local_video']);
const ALLOWED_START_KEYS = Object.freeze([
  'url',
  'desk_item_id',
  'mode',
  'pre_sample',
  ...STRATEGY_START_KEYS,
  ...FOREGROUND_ONLY_START_KEYS
]);
const CONTROL_ACTIONS = Object.freeze([
  'update',
  'play',
  'pause',
  'stop',
  'finish_preparation',
  'continue_capture'
]);
const CONTROL_UPDATE_KEYS = Object.freeze([
  'output_muted',
  'playback_rate',
  'auto_finalize_on_ended',
  'auto_run_offline_asr'
]);
const ALLOWED_CONTROL_KEYS = Object.freeze(['action', 'task_id', 'strategy', ...CONTROL_UPDATE_KEYS]);
const PLAYER_ACTIONS = Object.freeze([
  'open',
  'seek',
  'play',
  'pause',
  'update',
  'capture_frame'
]);
const ALLOWED_PLAYER_KEYS = Object.freeze([
  'action',
  'url',
  'time_s',
  'autoplay',
  'output_muted',
  'playback_rate',
  'append_to_task_id'
]);
const ALLOWED_REMOVE_TASK_KEYS = Object.freeze(['task_id', 'delete_video']);
const MANAGE_VAULT_ACTIONS = Object.freeze(['mkdir', 'move', 'rename']);
const ALLOWED_MANAGE_VAULT_KEYS = Object.freeze([
  'action',
  'parent_rel_path',
  'name',
  'source_rel_path',
  'target_parent_rel_path',
  'new_name'
]);

export const VIDEO_DISTILL_TOOL_NAMES = Object.freeze([
  'get_app_status',
  'start_video_distill',
  'get_task',
  'retry_task',
  'cancel_task',
  'read_note',
  'control_video_distill',
  'control_study_player',
  'remove_task',
  'manage_vault'
]);

export const VIDEO_DISTILL_TOOL_ANNOTATIONS = Object.freeze({
  get_app_status: Object.freeze({
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  }),
  start_video_distill: Object.freeze({
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true
  }),
  get_task: Object.freeze({
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  }),
  retry_task: Object.freeze({
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true
  }),
  cancel_task: Object.freeze({
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: true,
    openWorldHint: false
  }),
  read_note: Object.freeze({
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: false
  }),
  control_video_distill: Object.freeze({
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true
  }),
  control_study_player: Object.freeze({
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: true
  }),
  remove_task: Object.freeze({
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: true,
    openWorldHint: false
  }),
  manage_vault: Object.freeze({
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: false
  })
});

export const VIDEO_DISTILL_GUIDE_SECTION = `### 单视频链接全自动蒸馏、控播补帧与权限管理工作流
1. 先调用 \`get_app_status\`（可选 \`include_player:true\` 只读附带前台播放器与蒸馏操作状态）读取 App/插件/依赖能力与构建指纹（\`build\` / \`build_match\`）；\`compatible=false\` 或缺少所需 capability 时先升级并重启桌面端，不要猜路由。
2. 用公开单视频链接调用 \`start_video_distill({url})\`，或对案头可见项调用 \`start_video_distill({desk_item_id})\`。支持三种模式：\`mode:"download_url"\`（默认，\`yt-dlp\` 永不传 Cookie）、\`mode:"auto_capture"\`（复用已登录内置浏览器采集）、\`mode:"local_video"\`（仅接案头已入库本地视频 \`desk_item_id\`，拒绝 \`url\`）。默认 \`max_frames=0\`（不限帧数，仅靠视觉去重控量）。对未知内容视频推荐传 \`pre_sample:true\` 轻量试采（前 \`clamp(5%, 16s, 60s)\`，未知时长 20s，短片全片）并自动暂停在 \`awaiting_strategy\`。
3. 预采样完成后用 \`get_task({task_id, include_preview:true, offset:0, limit:4})\` 分页查看原生 JPEG 预览帧与前段转写，再按画面密度调用 \`control_video_distill({action:"continue_capture", task_id, strategy:{...}})\` 从 0 秒正式采完。前台采集运行中也可用 \`control_video_distill\` 动态 \`update\`（静音外放/倍速/播完自动封口与转写）、幂等 \`play\`/\`pause\`、安全 \`stop\`（完整 flush 尾音 + drain + 封口）或 \`finish_preparation\`（兼容活跃前台会话与 301 中断任务）。当配置了远端 ASR（如 \`openai-api\`）且有待转写分片时，\`stop\`/\`finish_preparation\` 可能调用远端转写服务，故 \`openWorldHint: true\`。
4. 2 秒后开始用 \`get_task({task_id})\` 轮询（活跃前台采集含 \`foreground_control\` 快照；亦返回 \`sampling\` 统计与 \`can_remove/mutable_until\` 权限投影），长任务退到 5–10 秒；运行中即使旧状态 ready 也先等待。达到 \`ready_for_agent\` 且有 \`pending_audio_chunks/failed_audio_chunks\` 时，只调用一次 \`retry_task({task_id,mode:"asr"})\` 批量补转（同样支持 \`local_video\` 离线 ASR 重试）并保持原引擎；失败持续时停下报告缺口，禁止无限收费重试。
5. 核对同一 task_id 与 pack_id：\`get_manifest\`、\`get_task_coverage\`，全量分页 \`get_transcript\`（offset=0, limit=200 直到 next_offset=null），不限帧长视频用 \`list_scenes({pack, offset, limit})\` 分页浏览，并实际查看 \`get_frames/get_frame_at\` 原图；公式或图表用 \`get_frame_region\`，按需 \`record_evidence\`，OCR 只辅助。发现漏掉的关键帧时，可用 \`control_study_player({action:"capture_frame", time_s, append_to_task_id})\` 精准跳帧（±0.15s）无副作用截取原生 JPEG 并按需落卡补帧。
6. 用 \`write_note({taskId,packId,subject,course,lesson,body})\` 写回一篇成品，再用 \`read_note({rel_path})\` 分页复核实际落盘正文与 frontmatter；最后用同一组 ID 调用 \`mark_task_distilled\`。可用 \`manage_vault\` 在受管 \`notes/\` 内执行不覆盖、不删除的 \`mkdir/move/rename\` 整理目录（受「允许 Agent 整理笔记库目录」设置开关管控）；\`list_notes({include_folders:true})\` 可同时看到受管空目录。
7. 停止采集或转写请用 \`cancel_task({task_id})\`（支持前台/后台网页采集、下载与离线 ASR，保留已落盘素材）。清理未成稿且非运行中任务时可用 \`remove_task({task_id, delete_video?:false})\`（受「Agent 可操作历史时间窗口」设置护栏管控，禁删已成稿/运行中任务，默认不删外部原视频）。
8. \`read_note\` 只读 Vault 托管成品路径 \`notes/.../*.md\`；\`rel_path\` 取 \`list_notes.notes[].relPath\` 或 \`write_note.path\`，防穿越且不接受任意 Vault 根 Markdown。\`retry_task\` 会重新下载或发送音频，\`cancel_task\`/\`remove_task\` 有中断或破坏性影响，调用前确认用户意图。
9. 明确不提供 VPM \`prepare_video\`、\`prepare_videos\`、批量任务或任意删除工具。\`start_video_distill\` 只对单条公开视频或案头项启动一条任务，不给外部下载器传 Cookie、不建整片队列。`;

const stringParam = (description, extra = {}) => ({ type: 'string', description, ...extra });
const taskIdParam = stringParam(
  '1–128 位字母、数字、下划线或短横线；客户端与后端均校验，防止路径注入',
  { minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]{1,128}$' }
);

const DEFINITIONS = [
  {
    name: 'get_app_status',
    title: 'Read StudyDesk app capability status',
    description:
      '只读诊断正在运行的本机 StudyDesk（GET /api/app/status）：返回 App 版本、平台、已挂载能力、插件状态、yt-dlp/ffmpeg/ffprobe/ASR 依赖与构建指纹。传 include_player=true 时只读附带当前前台播放器状态与蒸馏操作状态（不播放、不导航、不建任务）。MCP 会追加 mcp_version、mcp_build、version_match、build_match、compatible、missing_capabilities。零联网、不上传测试音频、不自动安装。旧版 App 无该路由时返回 FEATURE_ROUTE_UNAVAILABLE 并提示升级/重启桌面端；依赖缺失仍成功返回诊断，can_start=false。',
    inputSchema: {
      type: 'object',
      properties: {
        include_player: {
          type: 'boolean',
          description: '可选：true 时只读附带当前前台播放器与蒸馏操作状态'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'start_video_distill',
    title: 'Start a single-video distillation task',
    description:
      '启动或复用同源单视频蒸馏（POST /api/tasks/start-video）。url 与 desk_item_id 必须恰好提供一个：url 为公开 http/https 单视频链接；desk_item_id 为案头可见项 ID（网页视频或已入案头的本地视频）。mode 支持 download_url（默认，yt-dlp 永不传 Cookie）、auto_capture（前台内置浏览器复用已登录会话）、local_video（仅接受 desk_item_id，拒绝 url）。支持 pre_sample=true 轻量预采样（前 clamp(5%,16s,60s)，未知时长 20s，短片全片后自动暂停进入 awaiting_strategy）。max_frames 默认 0（不限帧数，仅靠视觉去重控量）。通用策略参数三种模式均可选；前台控制参数仅 mode="auto_capture" 允许传入。',
    inputSchema: {
      type: 'object',
      properties: {
        url: stringParam(
          '公开 http/https 单视频链接（最长 8192 字符；不接受本地路径、凭据、播放列表或信息流；mode="local_video" 时拒绝）'
        ),
        desk_item_id: stringParam('案头可见网页视频或已入案头本地视频 ID'),
        mode: {
          type: 'string',
          enum: [...START_MODES],
          description:
            '可选：默认 download_url；auto_capture 走前台内置浏览器复用已登录会话；local_video 仅限已入案头本地视频 desk_item_id'
        },
        pre_sample: {
          type: 'boolean',
          description: '可选：true 时先试采前 clamp(5%,16s,60s) 并暂停在 awaiting_strategy，看图定策略后再 continue_capture'
        },
        content_profile: {
          type: 'string',
          enum: [...CONTENT_PROFILES],
          description: '可选：内容预设'
        },
        capture_audio: {
          type: 'boolean',
          description: '可选：是否采音（audio_only/talking_head 仍强制采音）'
        },
        asr_mode: {
          type: 'string',
          enum: [...ASR_MODES],
          description: '可选：ASR 模式（realtime 或 offline）'
        },
        asr_provider: {
          type: 'string',
          enum: [...ASR_PROVIDERS],
          description: '可选：ASR 引擎锁定'
        },
        detection_mode: {
          type: 'string',
          enum: [...DETECTION_MODES],
          description: '可选：抽帧/检测模式（scene/hybrid/interval；传入后自动启用高级覆盖）'
        },
        sensitivity: {
          type: 'string',
          enum: [...SENSITIVITIES],
          description: '可选：场景变化灵敏度（传入后自动启用高级覆盖）'
        },
        interval_seconds: {
          type: 'number',
          minimum: 3,
          maximum: 300,
          description: '可选：采样/检测间隔秒数（3–300；传入后自动启用高级覆盖）'
        },
        max_frames: {
          type: 'integer',
          minimum: 0,
          maximum: 10000,
          description: '可选：最大抽帧数（非负整数；0 = 不限，仅靠视觉去重控量）'
        },
        output_muted: {
          type: 'boolean',
          description: '仅 mode="auto_capture"：静音外放但不中断后台采集'
        },
        playback_rate: {
          type: 'number',
          minimum: 0.25,
          maximum: 4,
          description: '仅 mode="auto_capture"：播放倍速（0.25–4.0）'
        },
        auto_play: {
          type: 'boolean',
          description: '仅 mode="auto_capture"：默认 true，启动后幂等起播'
        },
        auto_finalize_on_ended: {
          type: 'boolean',
          description: '仅 mode="auto_capture"：默认 true，播完 ended 自动 flush 并封口'
        },
        auto_run_offline_asr: {
          type: 'boolean',
          description:
            '仅 mode="auto_capture"：默认 true，播完封口后若 asr_mode=offline 且有待转写分片则自动提交离线转写'
        },
        allow_viewport_fallback: {
          type: 'boolean',
          description: '仅 mode="auto_capture"：默认 false，无 <video> 时是否允许整页兜底'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_task',
    title: 'Read one distillation task',
    description:
      '按精确 task_id 直查单行任务状态（GET /api/tasks/{id}/status），返回白名单投影 task（含 stage/progress/sampling/can_remove/mutable_until/frame_count/segment_count/pending_audio_chunks/failed_audio_chunks/error 等）。传 include_preview=true（可选 offset/limit，limit 1–8 默认 4）时分页读取预采样帧与前段转写；预览帧自动转为 MCP 原生 image/jpeg 内容块，text/structuredContent 剥离 base64。失败任务也作为成功查询返回；不存在返回 TASK_NOT_FOUND。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: taskIdParam,
        include_preview: {
          type: 'boolean',
          description: '可选：true 时分页返回预采样预览帧（原生 image/jpeg）与前段转写文本'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: '可选：预采样预览帧偏移，默认 0（需 include_preview=true）'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          description: '可选：预采样预览帧页大小（1–8），默认 4（需 include_preview=true）'
        }
      },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'retry_task',
    title: 'Retry one distillation task',
    description:
      '按精确 task_id 重试指定任务（POST /api/tasks/{id}/retry，body 仅 {mode}）。mode=download 只重试可确认为 URL 下载的空失败/取消任务，沿用原 task_id/pack_id；mode=asr 对已有待转写/失败音频段的任务（含 local_video 离线 ASR）后台拉起离线转写，立即受理以免超过 MCP 30 秒预算。返回 202 outcome=accepted；同轮仍在跑返回 200 outcome=running。会再次消耗下载或 ASR 资源，幂等标记为 false；不可能改用其他任务。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: taskIdParam,
        mode: {
          type: 'string',
          enum: ['download', 'asr'],
          description: 'download=重试原 URL 下载；asr=只补原任务待转写/失败音频段（支持 local_video 离线 ASR）'
        }
      },
      required: ['task_id', 'mode'],
      additionalProperties: false
    }
  },
  {
    name: 'cancel_task',
    title: 'Cancel one running distillation task',
    description:
      '按精确 task_id 取消运行中的前台/后台网页采集、下载或离线 ASR（POST /api/tasks/{id}/cancel，body 为 {}）。只做纯取消并保留已落盘素材、禁止触发新 ASR；已取消任务重放返回 already_cancelled，不重复增加草稿代次。取消确认只表示应用接受停止请求，不保证已发往远端的音频被撤回。',
    inputSchema: {
      type: 'object',
      properties: { task_id: taskIdParam },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'read_note',
    title: 'Read a finished Vault note',
    description:
      '只读 Vault 托管成品笔记（POST /api/notes/read）。rel_path 必须来自 list_notes.notes[].relPath 或 write_note.path，限定 notes/<学科>/<课程>/…/*.md，拒绝绝对路径、盘符、UNC、反斜杠、穿越、隐藏项、资产与非 Markdown。offset 从 0 开始按 Unicode 码点分页，limit 默认 16384、范围 1–65536；返回 rel_path/markdown/bytes/sha256/offset/next_offset/truncated。完整正文（含 frontmatter）按用户授权返回，不写日志；服务端上限 2 MiB，超限用桌面打开。',
    inputSchema: {
      type: 'object',
      properties: {
        rel_path: stringParam('Vault 相对路径 notes/...md（最长 2048 字符）', { minLength: 1 }),
        offset: {
          type: 'integer',
          minimum: 0,
          description: '可选：Unicode 码点偏移，默认 0'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 65536,
          description: '可选：本页最多码点数，默认 16384'
        }
      },
      required: ['rel_path'],
      additionalProperties: false
    }
  },
  {
    name: 'control_video_distill',
    title: 'Control active foreground video distillation',
    description:
      '控制当前前台内置浏览器蒸馏会话、预采样后继续采集或结束已中断备料任务（POST /api/tasks/control-video）。action 支持 update（动态修改静音外放、倍速、播完自动封口/离线转写，至少传 1 项）、play（幂等起播）、pause（幂等暂停）、stop（完整 flush 尾音 + drain + 封口并按需触发离线转写）、finish_preparation（活跃前台任务等价 stop + 离线转写；301 中断暂停任务则后台异步受理离线转写并立即返回 offline_asr_triggered）、continue_capture（预采样 awaiting_strategy 后携带可选 strategy 从 0 秒正式采完）。当配置了远端 ASR（如 openai-api）且存在待转写分片时，stop / finish_preparation / continue_capture 可能调用配置的远端转写服务，故 openWorldHint: true。返回包含 tail_confirmed 与可选 warnings。可选 task_id 校验目标任务，避免误控。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...CONTROL_ACTIONS],
          description: 'update / play / pause / stop / finish_preparation / continue_capture'
        },
        task_id: taskIdParam,
        output_muted: {
          type: 'boolean',
          description: 'update 时可选：动态切换静音外放'
        },
        playback_rate: {
          type: 'number',
          minimum: 0.25,
          maximum: 4,
          description: 'update 时可选：动态调节倍速（0.25–4.0）'
        },
        auto_finalize_on_ended: {
          type: 'boolean',
          description: 'update 时可选：播完自然 ended 是否自动封口'
        },
        auto_run_offline_asr: {
          type: 'boolean',
          description: 'update/stop 时可选：封口后是否自动触发离线转写'
        },
        strategy: {
          type: 'object',
          description: '仅 action="continue_capture" 时可选：正式开采策略覆盖（content_profile/capture_audio/asr_mode/asr_provider/detection_mode/sensitivity/interval_seconds/max_frames）',
          properties: {
            content_profile: { type: 'string', enum: [...CONTENT_PROFILES] },
            capture_audio: { type: 'boolean' },
            asr_mode: { type: 'string', enum: [...ASR_MODES] },
            asr_provider: { type: 'string', enum: [...ASR_PROVIDERS] },
            detection_mode: { type: 'string', enum: [...DETECTION_MODES] },
            sensitivity: { type: 'string', enum: [...SENSITIVITIES] },
            interval_seconds: { type: 'number', minimum: 3, maximum: 300 },
            max_frames: { type: 'integer', minimum: 0, maximum: 10000 }
          },
          additionalProperties: false
        }
      },
      required: ['action'],
      additionalProperties: false
    }
  },
  {
    name: 'control_study_player',
    title: 'Control StudyDesk foreground video player and grab precise frames',
    description:
      '控制学习台当前内置播放器（POST /api/player/control；即使无蒸馏会话也可用）。支持 6 个动作：open（打开受检 http/https URL，可选 time_s/autoplay=false/output_muted=true/playback_rate；活跃录制时拒绝换源返回 409 TASK_BUSY）、seek（±0.15s 精确定位并暂停确认目标帧）、play、pause、update（output_muted/playback_rate 0.25–4）、capture_frame（可选先精确 seek 到 time_s 并暂停，无副作用截取纯视频原生 JPEG 图像，严禁整页回退；可选 append_to_task_id 落卡补帧）。capture_frame 会转为 MCP 原生 image/jpeg 内容块，text/structuredContent 剥离 base64。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...PLAYER_ACTIONS],
          description: 'open / seek / play / pause / update / capture_frame'
        },
        url: stringParam('仅 open：待打开的 http/https 链接（不含凭据）'),
        time_s: {
          type: 'number',
          minimum: 0,
          description: 'open/seek/capture_frame 可选（seek 必填）：目标秒数（±0.15s 精确定位）'
        },
        autoplay: {
          type: 'boolean',
          description: '仅 open 可选：是否自动起播，默认 false'
        },
        output_muted: {
          type: 'boolean',
          description: 'open/update 可选：是否静音外放（open 默认 true）'
        },
        playback_rate: {
          type: 'number',
          minimum: 0.25,
          maximum: 4,
          description: 'open/update 可选：播放倍速（0.25–4.0）'
        },
        append_to_task_id: taskIdParam
      },
      required: ['action'],
      additionalProperties: false
    }
  },
  {
    name: 'remove_task',
    title: 'Remove a non-running unfinished distillation task',
    description:
      '等价蒸馏池「移除任务」（POST /api/tasks/{id}/remove）。受「Agent 可操作历史时间窗口（小时，默认 1，0=不限）」护栏管控；禁止删除已成稿或运行中任务；未成稿移除不写假防重且不复用旧 packId。delete_video 默认 false，设为 true 时仅回收受管独占 Vault 视频本体（外部原件默认不动）。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: taskIdParam,
        delete_video: {
          type: 'boolean',
          description: '可选：默认 false；true 时仅回收受管独占 Vault 视频本体'
        }
      },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'manage_vault',
    title: 'Organize managed Vault notes folders and Markdown files',
    description:
      '受控整理 Vault 托管域（POST /api/notes/manage）：仅支持 mkdir / move / rename（严格限制在 notes/ 非隐藏目录与 .md 文件内，拒绝覆盖、拒绝删除、拒绝路径穿越与符号链接），并同步更新 study_desk_items.note_rel_path 与索引/UI 刷新。受「允许 Agent 整理笔记库目录」设置开关管控。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...MANAGE_VAULT_ACTIONS],
          description: 'mkdir / move / rename'
        },
        parent_rel_path: stringParam('仅 mkdir：父目录相对路径（notes 或 notes/...）'),
        name: stringParam('仅 mkdir：新建单级目录名'),
        source_rel_path: stringParam('move/rename：源目录或 .md 文件相对路径（notes/...）'),
        target_parent_rel_path: stringParam('仅 move：目标父目录相对路径（notes 或 notes/...）'),
        new_name: stringParam('rename 必填 / move 可选：新的单级名称')
      },
      required: ['action'],
      additionalProperties: false
    }
  }
];

export const VIDEO_DISTILL_TOOLS = Object.freeze(
  DEFINITIONS.map((tool) =>
    Object.freeze({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: VIDEO_DISTILL_TOOL_ANNOTATIONS[tool.name]
    })
  )
);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codedError(message, code, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function invalidArgument(message) {
  return codedError(message, 'INVALID_ARGUMENT');
}

function hasControlChar(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127 || (code >= 128 && code <= 159)) return true;
  }
  return false;
}

function isPrivateOrLocalHost(hostname) {
  const host = hostname
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1'
  ) {
    return true;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host.includes(':')) {
    if (host.startsWith('fe80:') || /^f[cd]/.test(host)) return true;
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return isPrivateOrLocalHost(v4);
    }
  }
  return false;
}

function isPublicSingleVideoUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192 || hasControlChar(trimmed)) return false;
  if (!/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed) || trimmed.includes('\\')) return false;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (isPrivateOrLocalHost(url.hostname)) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (host === 'space.bilibili.com') return false;
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') {
    if (pathname === '/playlist' && !url.searchParams.get('v')) return false;
    if (pathname === '/watch' && !url.searchParams.get('v')) return false;
    if (/^\/(?:channel\/[^/]+|@[^/]+|c\/[^/]+|user\/[^/]+|feed\/[^/]+|results)(?:\/|$)/i.test(pathname))
      return false;
    if (pathname === '/' && !url.searchParams.get('v')) return false;
  }
  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    if (pathname === '/video') return false;
    if (/^\/(?:space|favlist|medialist|list|channel|account)(?:\/|$)/i.test(pathname)) return false;
    if (pathname === '/' && !url.searchParams.size) return false;
  }
  return true;
}

function requireEnum(value, allowed, field) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw invalidArgument(`${field} 必须是 ${allowed.join(' / ')} 之一`);
  }
  return value;
}

function requireBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw invalidArgument(`${field} 必须是 boolean`);
  }
  return value;
}

function requireBoundedNumber(value, field, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw invalidArgument(`${field} 必须是 ${min}–${max} 之间的数字`);
  }
  return value;
}

function isHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192 || hasControlChar(trimmed)) return false;
  if (!/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed) || trimmed.includes('\\')) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    return true;
  } catch {
    return false;
  }
}

function isSafeManagedSegment(segment) {
  if (typeof segment !== 'string' || !segment || segment === '.' || segment === '..') return false;
  if (segment.startsWith('.') || segment.includes('/') || segment.includes('\\')) return false;
  if (segment.toLowerCase() === 'assets' || /^[a-z]:/i.test(segment)) return false;
  return !hasControlChar(segment);
}

function isSafeManagedDirPath(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\') || value.includes('\0'))
    return false;
  if (value !== 'notes' && !value.startsWith('notes/')) return false;
  return value.split('/').every((segment) => isSafeManagedSegment(segment));
}

function validateStrategyFields(source, target) {
  if (Object.hasOwn(source, 'content_profile')) {
    target.content_profile = requireEnum(
      source.content_profile,
      CONTENT_PROFILES,
      'content_profile'
    );
  }
  if (Object.hasOwn(source, 'capture_audio')) {
    target.capture_audio = requireBoolean(source.capture_audio, 'capture_audio');
  }
  if (Object.hasOwn(source, 'asr_mode')) {
    target.asr_mode = requireEnum(source.asr_mode, ASR_MODES, 'asr_mode');
  }
  if (Object.hasOwn(source, 'asr_provider')) {
    target.asr_provider = requireEnum(source.asr_provider, ASR_PROVIDERS, 'asr_provider');
  }
  if (Object.hasOwn(source, 'detection_mode')) {
    target.detection_mode = requireEnum(source.detection_mode, DETECTION_MODES, 'detection_mode');
  }
  if (Object.hasOwn(source, 'sensitivity')) {
    target.sensitivity = requireEnum(source.sensitivity, SENSITIVITIES, 'sensitivity');
  }
  if (Object.hasOwn(source, 'interval_seconds')) {
    target.interval_seconds = requireBoundedNumber(
      source.interval_seconds,
      'interval_seconds',
      3,
      300
    );
  }
  if (Object.hasOwn(source, 'max_frames')) {
    if (
      typeof source.max_frames !== 'number' ||
      !Number.isInteger(source.max_frames) ||
      source.max_frames < 0 ||
      source.max_frames > 10_000
    ) {
      throw invalidArgument('max_frames 必须是 0–10000 之间的非负整数（0 表示不限）');
    }
    target.max_frames = source.max_frames;
  }
}

export function validateStartVideoMcpArgs(args) {
  if (!isRecord(args)) {
    throw invalidArgument('start_video_distill 参数必须是对象');
  }
  const unknown = Object.keys(args).filter((key) => !ALLOWED_START_KEYS.includes(key));
  if (unknown.length > 0) {
    throw invalidArgument('start_video_distill 包含未知参数');
  }
  const hasUrl = Object.hasOwn(args, 'url');
  const hasDeskItem = Object.hasOwn(args, 'desk_item_id');
  if (hasUrl === hasDeskItem) {
    throw invalidArgument('start_video_distill 必须且只能提供 url 或 desk_item_id 之一');
  }
  const out = {};
  let effectiveMode = 'download_url';
  if (Object.hasOwn(args, 'mode')) {
    effectiveMode = requireEnum(args.mode, START_MODES, 'mode');
    out.mode = effectiveMode;
  }
  if (effectiveMode === 'local_video' && hasUrl) {
    throw invalidArgument('mode="local_video" 仅接受已入案头的 desk_item_id，拒绝 url');
  }
  if (hasUrl) {
    if (!isPublicSingleVideoUrl(args.url)) {
      throw invalidArgument(
        'url 必须是公开 http(s) 单视频链接（不接受本机/私网地址、鉴权查询参数、播放列表或频道页）'
      );
    }
    out.url = args.url.trim();
  } else {
    if (
      typeof args.desk_item_id !== 'string' ||
      !args.desk_item_id.trim() ||
      args.desk_item_id.length > 200 ||
      hasControlChar(args.desk_item_id)
    ) {
      throw invalidArgument('desk_item_id 必须是非空字符串（最长 200 字符）');
    }
    out.desk_item_id = args.desk_item_id.trim();
  }

  if (Object.hasOwn(args, 'pre_sample')) {
    out.pre_sample = requireBoolean(args.pre_sample, 'pre_sample');
  }

  const forbiddenForeground = FOREGROUND_ONLY_START_KEYS.filter((key) => Object.hasOwn(args, key));
  if (effectiveMode !== 'auto_capture' && forbiddenForeground.length > 0) {
    throw invalidArgument(
      `参数 ${forbiddenForeground.join(', ')} 仅在 mode="auto_capture" 下允许传入`
    );
  }

  validateStrategyFields(args, out);

  if (Object.hasOwn(args, 'output_muted')) {
    out.output_muted = requireBoolean(args.output_muted, 'output_muted');
  }
  if (Object.hasOwn(args, 'playback_rate')) {
    out.playback_rate = requireBoundedNumber(args.playback_rate, 'playback_rate', 0.25, 4);
  }
  if (Object.hasOwn(args, 'auto_play')) {
    out.auto_play = requireBoolean(args.auto_play, 'auto_play');
  }
  if (Object.hasOwn(args, 'auto_finalize_on_ended')) {
    out.auto_finalize_on_ended = requireBoolean(
      args.auto_finalize_on_ended,
      'auto_finalize_on_ended'
    );
  }
  if (Object.hasOwn(args, 'auto_run_offline_asr')) {
    out.auto_run_offline_asr = requireBoolean(args.auto_run_offline_asr, 'auto_run_offline_asr');
  }
  if (Object.hasOwn(args, 'allow_viewport_fallback')) {
    out.allow_viewport_fallback = requireBoolean(
      args.allow_viewport_fallback,
      'allow_viewport_fallback'
    );
  }
  return out;
}

export function validateControlVideoMcpArgs(args) {
  if (!isRecord(args)) {
    throw invalidArgument('control_video_distill 参数必须是对象');
  }
  const unknown = Object.keys(args).filter((key) => !ALLOWED_CONTROL_KEYS.includes(key));
  if (unknown.length > 0) {
    throw invalidArgument('control_video_distill 包含未知参数');
  }
  const action = requireEnum(args.action, CONTROL_ACTIONS, 'action');
  const out = { action };
  if (Object.hasOwn(args, 'task_id')) {
    out.task_id = validateTaskId(args.task_id);
  }
  const presentUpdateKeys = CONTROL_UPDATE_KEYS.filter((key) => Object.hasOwn(args, key));
  if (action === 'update') {
    if (Object.hasOwn(args, 'strategy')) {
      throw invalidArgument('action="update" 不接受参数：strategy');
    }
    if (presentUpdateKeys.length === 0) {
      throw invalidArgument('control_video_distill action="update" 至少需要提供一个修改项');
    }
  } else if (action === 'stop') {
    if (Object.hasOwn(args, 'strategy')) {
      throw invalidArgument('action="stop" 不接受参数：strategy');
    }
    const disallowed = presentUpdateKeys.filter((key) => key !== 'auto_run_offline_asr');
    if (disallowed.length > 0) {
      throw invalidArgument(`action="stop" 不接受参数：${disallowed.join(', ')}`);
    }
  } else if (action === 'continue_capture') {
    if (presentUpdateKeys.length > 0) {
      throw invalidArgument(`action="continue_capture" 不接受参数：${presentUpdateKeys.join(', ')}`);
    }
    if (Object.hasOwn(args, 'strategy')) {
      if (!isRecord(args.strategy)) {
        throw invalidArgument('strategy 必须是对象');
      }
      const unknownStrategy = Object.keys(args.strategy).filter(
        (key) => !STRATEGY_START_KEYS.includes(key)
      );
      if (unknownStrategy.length > 0) {
        throw invalidArgument(`strategy 包含未知参数：${unknownStrategy.join(', ')}`);
      }
      const strategy = {};
      validateStrategyFields(args.strategy, strategy);
      out.strategy = strategy;
    }
  } else {
    if (Object.hasOwn(args, 'strategy')) {
      throw invalidArgument(`action="${action}" 不接受参数：strategy`);
    }
    if (presentUpdateKeys.length > 0) {
      throw invalidArgument(`action="${action}" 不接受参数：${presentUpdateKeys.join(', ')}`);
    }
  }

  if (Object.hasOwn(args, 'output_muted')) {
    out.output_muted = requireBoolean(args.output_muted, 'output_muted');
  }
  if (Object.hasOwn(args, 'playback_rate')) {
    out.playback_rate = requireBoundedNumber(args.playback_rate, 'playback_rate', 0.25, 4);
  }
  if (Object.hasOwn(args, 'auto_finalize_on_ended')) {
    out.auto_finalize_on_ended = requireBoolean(
      args.auto_finalize_on_ended,
      'auto_finalize_on_ended'
    );
  }
  if (Object.hasOwn(args, 'auto_run_offline_asr')) {
    out.auto_run_offline_asr = requireBoolean(args.auto_run_offline_asr, 'auto_run_offline_asr');
  }
  return out;
}

export function validateControlStudyPlayerMcpArgs(args) {
  if (!isRecord(args)) {
    throw invalidArgument('control_study_player 参数必须是对象');
  }
  const unknown = Object.keys(args).filter((key) => !ALLOWED_PLAYER_KEYS.includes(key));
  if (unknown.length > 0) {
    throw invalidArgument('control_study_player 包含未知参数');
  }
  const action = requireEnum(args.action, PLAYER_ACTIONS, 'action');
  const out = { action };
  if (action === 'open') {
    if (Object.hasOwn(args, 'append_to_task_id')) {
      throw invalidArgument('action="open" 不接受参数：append_to_task_id');
    }
    if (!isHttpUrl(args.url)) {
      throw invalidArgument('open 需要合法的 http/https url（不含凭据）');
    }
    out.url = args.url.trim();
    if (Object.hasOwn(args, 'time_s')) {
      if (typeof args.time_s !== 'number' || !Number.isFinite(args.time_s) || args.time_s < 0) {
        throw invalidArgument('time_s 必须是非负有限数字');
      }
      out.time_s = args.time_s;
    }
    if (Object.hasOwn(args, 'autoplay')) {
      out.autoplay = requireBoolean(args.autoplay, 'autoplay');
    }
    if (Object.hasOwn(args, 'output_muted')) {
      out.output_muted = requireBoolean(args.output_muted, 'output_muted');
    }
    if (Object.hasOwn(args, 'playback_rate')) {
      out.playback_rate = requireBoundedNumber(args.playback_rate, 'playback_rate', 0.25, 4);
    }
    return out;
  }
  if (action === 'seek') {
    const disallowed = ['url', 'autoplay', 'output_muted', 'playback_rate', 'append_to_task_id'].filter(
      (key) => Object.hasOwn(args, key)
    );
    if (disallowed.length > 0) {
      throw invalidArgument(`action="seek" 不接受参数：${disallowed.join(', ')}`);
    }
    if (typeof args.time_s !== 'number' || !Number.isFinite(args.time_s) || args.time_s < 0) {
      throw invalidArgument('seek 需要非负有限数字 time_s');
    }
    out.time_s = args.time_s;
    return out;
  }
  if (action === 'play' || action === 'pause') {
    const disallowed = [
      'url',
      'time_s',
      'autoplay',
      'output_muted',
      'playback_rate',
      'append_to_task_id'
    ].filter((key) => Object.hasOwn(args, key));
    if (disallowed.length > 0) {
      throw invalidArgument(`action="${action}" 不接受参数：${disallowed.join(', ')}`);
    }
    return out;
  }
  if (action === 'update') {
    const disallowed = ['url', 'time_s', 'autoplay', 'append_to_task_id'].filter((key) =>
      Object.hasOwn(args, key)
    );
    if (disallowed.length > 0) {
      throw invalidArgument(`action="update" 不接受参数：${disallowed.join(', ')}`);
    }
    const hasMuted = Object.hasOwn(args, 'output_muted');
    const hasRate = Object.hasOwn(args, 'playback_rate');
    if (!hasMuted && !hasRate) {
      throw invalidArgument('action="update" 至少需要 output_muted 或 playback_rate');
    }
    if (hasMuted) out.output_muted = requireBoolean(args.output_muted, 'output_muted');
    if (hasRate) out.playback_rate = requireBoundedNumber(args.playback_rate, 'playback_rate', 0.25, 4);
    return out;
  }
  // capture_frame
  const disallowed = ['url', 'autoplay', 'output_muted', 'playback_rate'].filter((key) =>
    Object.hasOwn(args, key)
  );
  if (disallowed.length > 0) {
    throw invalidArgument(`action="capture_frame" 不接受参数：${disallowed.join(', ')}`);
  }
  if (Object.hasOwn(args, 'time_s')) {
    if (typeof args.time_s !== 'number' || !Number.isFinite(args.time_s) || args.time_s < 0) {
      throw invalidArgument('time_s 必须是非负有限数字');
    }
    out.time_s = args.time_s;
  }
  if (Object.hasOwn(args, 'append_to_task_id')) {
    out.append_to_task_id = validateTaskId(args.append_to_task_id, 'append_to_task_id');
  }
  return out;
}

export function validateRemoveTaskMcpArgs(args) {
  if (!isRecord(args)) {
    throw invalidArgument('remove_task 参数必须是对象');
  }
  const unknown = Object.keys(args).filter((key) => !ALLOWED_REMOVE_TASK_KEYS.includes(key));
  if (unknown.length > 0) {
    throw invalidArgument('remove_task 包含未知参数');
  }
  const taskId = validateTaskId(args.task_id);
  const out = { task_id: taskId };
  if (Object.hasOwn(args, 'delete_video')) {
    out.delete_video = requireBoolean(args.delete_video, 'delete_video');
  } else {
    out.delete_video = false;
  }
  return out;
}

export function validateManageVaultMcpArgs(args) {
  if (!isRecord(args)) {
    throw invalidArgument('manage_vault 参数必须是对象');
  }
  const unknown = Object.keys(args).filter((key) => !ALLOWED_MANAGE_VAULT_KEYS.includes(key));
  if (unknown.length > 0) {
    throw invalidArgument('manage_vault 包含不允许的参数');
  }
  const action = requireEnum(args.action, MANAGE_VAULT_ACTIONS, 'action');
  if (action === 'mkdir') {
    const disallowed = ['source_rel_path', 'target_parent_rel_path', 'new_name'].filter((key) =>
      Object.hasOwn(args, key)
    );
    if (disallowed.length > 0) {
      throw invalidArgument(`action="mkdir" 不接受参数：${disallowed.join(', ')}`);
    }
    if (!isSafeManagedDirPath(args.parent_rel_path)) {
      throw invalidArgument('parent_rel_path 必须位于受管 notes/ 目录内');
    }
    if (!isSafeManagedSegment(args.name)) {
      throw invalidArgument('name 必须是合法的单级目录名');
    }
    return { action, parent_rel_path: args.parent_rel_path, name: args.name };
  }
  if (action === 'move') {
    const disallowed = ['parent_rel_path', 'name'].filter((key) => Object.hasOwn(args, key));
    if (disallowed.length > 0) {
      throw invalidArgument(`action="move" 不接受参数：${disallowed.join(', ')}`);
    }
    if (!isSafeManagedDirPath(args.source_rel_path) || args.source_rel_path === 'notes') {
      throw invalidArgument('source_rel_path 必须位于受管 notes/ 下且不能是 notes 根');
    }
    if (!isSafeManagedDirPath(args.target_parent_rel_path)) {
      throw invalidArgument('target_parent_rel_path 必须位于受管 notes/ 目录内');
    }
    const out = {
      action,
      source_rel_path: args.source_rel_path,
      target_parent_rel_path: args.target_parent_rel_path
    };
    if (Object.hasOwn(args, 'new_name')) {
      if (!isSafeManagedSegment(args.new_name)) {
        throw invalidArgument('new_name 必须是合法的单级名称');
      }
      out.new_name = args.new_name;
    }
    return out;
  }
  // rename
  const disallowed = ['parent_rel_path', 'name', 'target_parent_rel_path'].filter((key) =>
    Object.hasOwn(args, key)
  );
  if (disallowed.length > 0) {
    throw invalidArgument(`action="rename" 不接受参数：${disallowed.join(', ')}`);
  }
  if (!isSafeManagedDirPath(args.source_rel_path) || args.source_rel_path === 'notes') {
    throw invalidArgument('source_rel_path 必须位于受管 notes/ 下且不能是 notes 根');
  }
  if (!isSafeManagedSegment(args.new_name)) {
    throw invalidArgument('new_name 必须是合法的单级名称');
  }
  return { action, source_rel_path: args.source_rel_path, new_name: args.new_name };
}

export function isVideoDistillMcpTool(name) {
  return VIDEO_DISTILL_TOOL_NAMES.includes(name);
}

export function validateTaskId(value, label = 'task_id') {
  if (typeof value !== 'string' || !TASK_ID_PATTERN.test(value)) {
    throw invalidArgument(`${label} 必须是 1–128 位字母、数字、下划线或短横线`);
  }
  return value;
}

function boundedOffset(value) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) throw invalidArgument('offset 必须是非负整数');
  return value;
}

function boundedLimit(value) {
  if (value === undefined) return 16384;
  if (!Number.isInteger(value) || value < 1 || value > 65536) {
    throw invalidArgument('limit 必须是 1–65536 的整数');
  }
  return value;
}

function normalizeCapabilities(value) {
  if (!Array.isArray(value)) return [];
  const names = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function isCompleteBuildFingerprint(build) {
  return Boolean(
    build &&
      build.gitCommit !== 'unknown' &&
      !String(build.buildId ?? '').includes('.unknown')
  );
}

export function decorateAppStatus(payload, mcpVersion, mcpBuild = null) {
  if (!isRecord(payload)) return payload;
  const capabilities = normalizeCapabilities(payload.capabilities);
  const available = new Set(capabilities);
  const missingCapabilities = CAPABILITY_NAMES.filter((name) => !available.has(name));
  const protocol = payload.protocol === 'studydesk-receiver-v1';
  const videoApi = payload.video_api;
  const videoApiCompatible =
    typeof payload.video_api === 'undefined' || videoApi === VIDEO_API_VERSION;
  const appVersion = typeof payload.app_version === 'string' ? payload.app_version : null;
  const versionMatch = appVersion === mcpVersion;
  const normalizedMcpBuild = validateBuildInfo(mcpBuild);
  const normalizedAppBuild = validateBuildInfo(payload.build);
  const buildMatch =
    isCompleteBuildFingerprint(normalizedAppBuild) &&
    isCompleteBuildFingerprint(normalizedMcpBuild)
      ? normalizedAppBuild.buildId === normalizedMcpBuild.buildId
      : null;
  return {
    ...payload,
    capabilities,
    mcp_version: mcpVersion,
    mcp_build: normalizedMcpBuild,
    version_match: versionMatch,
    build_match: buildMatch,
    compatible: protocol && videoApiCompatible && missingCapabilities.length === 0,
    missing_capabilities: missingCapabilities
  };
}

function errorCodeForStatus(response, data) {
  if (typeof data?.code === 'string' && data.code.trim()) return data.code.trim();
  if (response.status === 401) return 'UNAUTHORIZED';
  if (response.status === 403) return 'ORIGIN_NOT_ALLOWED';
  if (response.status === 404) {
    return 'FEATURE_ROUTE_UNAVAILABLE';
  }
  if (response.status === 413) return 'NOTE_TOO_LARGE';
  if (response.status === 422) return 'UNPROCESSABLE';
  if (response.status === 503) return 'FEATURE_UNAVAILABLE';
  if (response.status >= 500) return 'INTERNAL_ERROR';
  return 'REQUEST_FAILED';
}

function transportErrorFor(error, timeoutCode = 'REQUEST_TIMEOUT') {
  const classified = classifyMcpTransportError(error);
  if (classified) {
    return codedError(
      classified.error,
      classified.code === 'REQUEST_TIMEOUT' ? timeoutCode : classified.code,
      { hint: classified.hint }
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return codedError(`请求 StudyDesk 失败：${message}`, 'REQUEST_FAILED');
}

export function createVideoDistillMcpTools({
  apiUrl,
  token,
  fetchImpl = fetch,
  serverVersion,
  serverBuild,
  timeoutMs = REQUEST_TIMEOUT_MS
}) {
  const baseUrl = (apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
  const mcpVersion =
    typeof serverVersion === 'string' && serverVersion.trim() ? serverVersion.trim() : '0.0.0';
  const mcpBuild =
    serverBuild === undefined ? readBuildInfo(REPO_ROOT) : validateBuildInfo(serverBuild);
  const requestTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : REQUEST_TIMEOUT_MS;

  async function requestJson({ method, route, body, timeoutMs: perRequestTimeoutMs }) {
    if (!token) {
      throw codedError(
        '缺少 STUDYDESK_TOKEN：请把 StudyDesk config.json 里的 receiverToken 配到 MCP 服务的 env 中',
        'UNAUTHORIZED'
      );
    }
    const effectiveTimeoutMs =
      Number.isFinite(perRequestTimeoutMs) && perRequestTimeoutMs > 0
        ? Math.trunc(perRequestTimeoutMs)
        : requestTimeoutMs;
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${route}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          'x-studydesk-token': token
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(effectiveTimeoutMs)
      });
    } catch (error) {
      throw transportErrorFor(error);
    }
    let text;
    try {
      text = await response.text();
    } catch (error) {
      throw transportErrorFor(error);
    }
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: false, error: text.slice(0, 500) };
    }
    if (!response.ok || data?.ok === false) {
      const payload = isRecord(data) ? data : { error: String(data ?? '') };
      const error = codedError(
        typeof payload.error === 'string' && payload.error.trim()
          ? payload.error.trim()
          : `StudyDesk 返回 HTTP ${response.status}`,
        errorCodeForStatus(response, payload),
        {
          status: response.status,
          payload,
          hint:
            typeof payload.hint === 'string'
              ? payload.hint
              : response.status === 401
                ? '配对令牌失效：请重启 StudyDesk 后重新连接 MCP'
                : response.status === 404 && !(typeof payload.code === 'string' && payload.code)
                  ? '后端可能是旧版 StudyDesk 或精简 demo：请更新桌面端并重启后重新连接'
                  : undefined
        }
      );
      if (response.status === 404 && error.code === 'FEATURE_ROUTE_UNAVAILABLE') {
        error.code =
          typeof payload.code === 'string' && payload.code.trim()
            ? payload.code.trim()
            : 'FEATURE_ROUTE_UNAVAILABLE';
        error.hint =
          typeof payload.hint === 'string'
            ? payload.hint
            : route === '/api/app/status'
              ? '旧版 App 或 --demo 精简服务器没有 /api/app/status：请升级桌面端、重启应用并重新连接 MCP；若使用 --demo，请切回真实 App'
              : '该能力对应的路由不存在：可能是旧版 App、旧脚本或 --demo 精简服务器；请升级桌面端/MCP 脚本并重启，再重新连接';
      }
      throw error;
    }
    return isRecord(data) ? data : {};
  }

  async function dispatch(name, rawArgs) {
    const args = isRecord(rawArgs) ? rawArgs : {};
    if (name === 'get_app_status') {
      if (!isRecord(rawArgs ?? {})) {
        throw invalidArgument('get_app_status 参数必须是对象');
      }
      const unknown = Object.keys(args).filter((key) => key !== 'include_player');
      if (unknown.length > 0) {
        throw invalidArgument('get_app_status 包含未知参数');
      }
      const params = new URLSearchParams();
      if (Object.hasOwn(args, 'include_player')) {
        const includePlayer = requireBoolean(args.include_player, 'include_player');
        if (includePlayer) params.set('include_player', 'true');
      }
      const qs = params.toString();
      const payload = await requestJson({
        method: 'GET',
        route: `/api/app/status${qs ? `?${qs}` : ''}`
      });
      return decorateAppStatus(payload, mcpVersion, mcpBuild);
    }
    if (name === 'start_video_distill') {
      const body = validateStartVideoMcpArgs(rawArgs);
      const startTimeoutMs =
        body.mode === 'auto_capture' && requestTimeoutMs === REQUEST_TIMEOUT_MS
          ? FOREGROUND_START_TIMEOUT_MS
          : requestTimeoutMs;
      return requestJson({
        method: 'POST',
        route: '/api/tasks/start-video',
        body,
        timeoutMs: startTimeoutMs
      });
    }
    if (name === 'control_video_distill') {
      const body = validateControlVideoMcpArgs(rawArgs);
      return requestJson({ method: 'POST', route: '/api/tasks/control-video', body });
    }
    if (name === 'control_study_player') {
      const body = validateControlStudyPlayerMcpArgs(rawArgs);
      return requestJson({ method: 'POST', route: '/api/player/control', body });
    }
    if (name === 'remove_task') {
      const body = validateRemoveTaskMcpArgs(rawArgs);
      const taskId = body.task_id;
      return requestJson({
        method: 'POST',
        route: `/api/tasks/${encodeURIComponent(taskId)}/remove`,
        body: { delete_video: body.delete_video }
      });
    }
    if (name === 'manage_vault') {
      const body = validateManageVaultMcpArgs(rawArgs);
      return requestJson({ method: 'POST', route: '/api/notes/manage', body });
    }
    if (name === 'get_task') {
      if (!isRecord(rawArgs)) {
        throw invalidArgument('get_task 参数必须是对象');
      }
      const unknown = Object.keys(rawArgs).filter(
        (key) => !['task_id', 'include_preview', 'offset', 'limit'].includes(key)
      );
      if (unknown.length > 0) {
        throw invalidArgument('get_task 包含未知参数');
      }
      const taskId = validateTaskId(args.task_id);
      const params = new URLSearchParams();
      let includePreview = false;
      if (Object.hasOwn(args, 'include_preview')) {
        includePreview = requireBoolean(args.include_preview, 'include_preview');
      }
      const hasOffset = Object.hasOwn(args, 'offset');
      const hasLimit = Object.hasOwn(args, 'limit');
      if (!includePreview && (hasOffset || hasLimit)) {
        throw invalidArgument('offset / limit 仅在 include_preview=true 时允许传入');
      }
      if (includePreview) {
        params.set('include_preview', 'true');
        if (hasOffset) {
          if (!Number.isInteger(args.offset) || args.offset < 0) {
            throw invalidArgument('offset 必须是非负整数');
          }
          params.set('offset', String(args.offset));
        }
        if (hasLimit) {
          if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 8) {
            throw invalidArgument('limit 必须是 1–8 的整数');
          }
          params.set('limit', String(args.limit));
        }
      }
      const qs = params.toString();
      return requestJson({
        method: 'GET',
        route: `/api/tasks/${encodeURIComponent(taskId)}/status${qs ? `?${qs}` : ''}`
      });
    }
    if (name === 'retry_task') {
      if (!isRecord(rawArgs)) {
        throw invalidArgument('retry_task 参数必须是对象');
      }
      const unknown = Object.keys(rawArgs).filter((key) => key !== 'task_id' && key !== 'mode');
      if (unknown.length > 0) {
        throw invalidArgument('retry_task 包含未知参数');
      }
      const taskId = validateTaskId(args.task_id);
      if (args.mode !== 'download' && args.mode !== 'asr') {
        throw invalidArgument('mode 必须是 download 或 asr');
      }
      return requestJson({
        method: 'POST',
        route: `/api/tasks/${encodeURIComponent(taskId)}/retry`,
        body: { mode: args.mode }
      });
    }
    if (name === 'cancel_task') {
      const taskId = validateTaskId(args.task_id);
      return requestJson({
        method: 'POST',
        route: `/api/tasks/${encodeURIComponent(taskId)}/cancel`,
        body: {}
      });
    }
    if (name === 'read_note') {
      if (typeof args.rel_path !== 'string' || !args.rel_path.trim()) {
        throw invalidArgument('read_note 需要非空的 rel_path');
      }
      if (args.rel_path.length > 2048) throw invalidArgument('rel_path 最长 2048 字符');
      const body = { rel_path: args.rel_path };
      if (args.offset !== undefined) body.offset = boundedOffset(args.offset);
      if (args.limit !== undefined) body.limit = boundedLimit(args.limit);
      return requestJson({ method: 'POST', route: '/api/notes/read', body });
    }
    throw invalidArgument(`未知工具：${name}`);
  }

  function errorResult(error) {
    const payload =
      error && typeof error === 'object' && isRecord(error.payload) ? error.payload : {};
    const structured = {
      ok: false,
      code:
        error && typeof error === 'object' && typeof error.code === 'string'
          ? error.code
          : 'REQUEST_FAILED',
      error: error instanceof Error ? error.message : String(error),
      ...(error && typeof error === 'object' && typeof error.status === 'number'
        ? { status: error.status }
        : {}),
      ...(error && typeof error === 'object' && typeof error.hint === 'string'
        ? { hint: error.hint }
        : {}),
      ...(typeof payload.task_id === 'string' ? { task_id: payload.task_id } : {}),
      ...(Array.isArray(payload.missing) ? { missing: payload.missing } : {}),
      ...(Array.isArray(payload.candidate_task_ids)
        ? { candidate_task_ids: payload.candidate_task_ids }
        : {}),
      ...(typeof payload.hint === 'string' && !(error && typeof error.hint === 'string')
        ? { hint: payload.hint }
        : {}),
      ...(typeof payload.next_action === 'string' ? { next_action: payload.next_action } : {})
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
      structuredContent: structured
    };
  }

  function formatToolSuccess(name, data) {
    if (name === 'control_study_player' && isRecord(data)) {
      const base64 =
        typeof data.data_base64 === 'string' && data.data_base64
          ? data.data_base64
          : typeof data.image_base64 === 'string' && data.image_base64
            ? data.image_base64
            : null;
      if (base64) {
        const meta = { ...data };
        delete meta.data_base64;
        delete meta.image_base64;
        const mimeType =
          typeof data.mime_type === 'string' && data.mime_type.trim()
            ? data.mime_type.trim()
            : 'image/jpeg';
        return {
          content: [
            { type: 'text', text: JSON.stringify(meta, null, 2) },
            { type: 'image', mimeType, data: base64 }
          ],
          structuredContent: meta
        };
      }
    }
    if (name === 'get_task' && isRecord(data) && isRecord(data.preview) && Array.isArray(data.preview.frames)) {
      const images = [];
      const sanitizedFrames = [];
      for (const frame of data.preview.frames) {
        if (!isRecord(frame)) {
          sanitizedFrames.push(frame);
          continue;
        }
        const base64 =
          typeof frame.data_base64 === 'string' && frame.data_base64
            ? frame.data_base64
            : typeof frame.image_base64 === 'string' && frame.image_base64
              ? frame.image_base64
              : null;
        if (base64) {
          const mimeType =
            typeof frame.mime_type === 'string' && frame.mime_type.trim()
              ? frame.mime_type.trim()
              : 'image/jpeg';
          images.push({ type: 'image', mimeType, data: base64 });
        }
        const cleanFrame = { ...frame };
        delete cleanFrame.data_base64;
        delete cleanFrame.image_base64;
        sanitizedFrames.push(cleanFrame);
      }
      if (images.length > 0) {
        const meta = {
          ...data,
          preview: {
            ...data.preview,
            frames: sanitizedFrames
          }
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(meta, null, 2) }, ...images],
          structuredContent: meta
        };
      }
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data
    };
  }

  async function callTool(name, rawArgs) {
    try {
      const data = await dispatch(name, rawArgs);
      return formatToolSuccess(name, data);
    } catch (error) {
      return errorResult(error);
    }
  }

  return {
    tools: VIDEO_DISTILL_TOOLS,
    callTool,
    decorateAppStatus: (payload) => decorateAppStatus(payload, mcpVersion, mcpBuild)
  };
}
