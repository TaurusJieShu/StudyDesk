#!/usr/bin/env node
import {
  DESK_MCP_TOOLS,
  DESK_MCP_GUIDE_SECTION,
  isDeskMcpTool,
  handleDeskMcpTool
} from './desk-mcp-tools.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL, URLSearchParams } from 'node:url';
import { readBuildInfo } from './build-info.mjs';
import {
  renderStudyDeskGuideMarkdown,
  STUDYDESK_SERVER_VERSION,
  STUDYDESK_CORE_TOOL_NAMES,
  STUDYDESK_GUIDE_URI,
  STUDYDESK_MCP_PROFILE,
  STUDYDESK_TOOL_NAMES,
  TOOL_ANNOTATIONS,
  VIDEO_NOTES_URI
} from './mcp-guide.mjs';
import {
  VIDEO_DISTILL_TOOLS,
  createVideoDistillMcpTools,
  isVideoDistillMcpTool,
  validateTaskId
} from './video-mcp-tools.mjs';
import {
  FRAME_FEEDBACK_TOOL_NAMES,
  createVpmPackTools,
  KB_TOOL_NAMES,
  VPM_PACK_TOOL_NAMES,
  VPM_UNAVAILABLE_TOOLS
} from './vpm-pack-tools.mjs';
import { classifyMcpTransportError, toMcpTransportError } from './mcp-transport-error.mjs';
import {
  PRACTICE_MCP_GUIDE_SECTION,
  PRACTICE_MCP_TOOLS,
  handlePracticeMcpTool,
  isPracticeMcpTool
} from './practice-mcp-tools.mjs';

const DEFAULT_API_URL = 'http://127.0.0.1:47821';
const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const CONFIG_FILE_NAMES = ['config.yaml', 'conf.yaml', 'config.yml', 'conf.yml'];
const FRAME_FEEDBACK_HINT = '需在 StudyDesk「设置 → 本机有用帧样本库 → 收集有用帧样本」开启后重试';

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findExistingConfigFile(directory) {
  for (const name of CONFIG_FILE_NAMES) {
    const candidate = path.join(directory, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function isTemporaryUserDataDir(userDataDir) {
  const roots = new Set([path.resolve(os.tmpdir())]);
  try {
    roots.add(fs.realpathSync(os.tmpdir()));
  } catch {
    // os.tmpdir() may not exist in sandboxed environments.
  }
  let realCandidate = null;
  try {
    realCandidate = fs.realpathSync(userDataDir);
  } catch {
    realCandidate = path.resolve(userDataDir);
  }
  const within = (root, candidate) => {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  for (const root of roots) {
    if (within(root, path.resolve(userDataDir))) return true;
    if (within(root, realCandidate)) return true;
  }
  return false;
}

function defaultMcpUserDataDir(env, platform, homeDir) {
  if (env.STUDYDESK_USER_DATA?.trim()) return path.resolve(env.STUDYDESK_USER_DATA);
  if (platform === 'darwin')
    return path.join(homeDir, 'Library', 'Application Support', 'StudyDesk');
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'StudyDesk');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'StudyDesk');
}

function readFrameFeedbackEnabledFromYaml(content) {
  const normalized = String(content ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  const trimmed = normalized.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      return parsed?.frameFeedbackEnabled === true;
    } catch {
      // Fall through to tolerant top-level key scanning.
    }
  }
  const lines = normalized.split('\n');
  let enabled = false;
  for (const line of lines) {
    if (!line || /^\s/.test(line)) continue;
    const match =
      /^(?:frameFeedbackEnabled|"frameFeedbackEnabled"|'frameFeedbackEnabled')\s*:\s*(.*)$/.exec(
        line
      );
    if (!match) continue;
    const raw = match[1].replace(/\s+#.*$/, '').trim();
    if (!raw || raw.startsWith('"') || raw.startsWith("'")) {
      enabled = false;
      continue;
    }
    enabled = raw.toLowerCase() === 'true';
  }
  return enabled;
}

/**
 * Reads frameFeedbackEnabled live from the same YAML settings target the
 * desktop app uses. Missing key/file defaults to false.
 */
export function readFrameFeedbackEnabled(options = {}) {
  const env = options.env ?? process.env;
  if (options.demo === true || env.STUDYDESK_DEMO === '1') return false;
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  try {
    const explicitPath = env.STUDYDESK_CONFIG_PATH?.trim();
    const explicitDir = env.STUDYDESK_CONFIG_DIR?.trim();
    const hasExplicitTarget = Boolean(
      explicitPath || explicitDir || env.STUDYDESK_USER_DATA?.trim()
    );
    // Keep automated tests isolated from a developer's real ~/.studydesk config.
    if (
      !hasExplicitTarget &&
      (env.VITEST || env.NODE_ENV === 'test') &&
      !isTemporaryUserDataDir(homeDir)
    ) {
      return false;
    }
    const homeConfigDir = path.join(homeDir, '.studydesk');
    const homeConfig =
      findExistingConfigFile(homeConfigDir) ?? path.join(homeConfigDir, 'config.yaml');
    const userDataDir = defaultMcpUserDataDir(env, platform, homeDir);
    const platformDefaultUserData = defaultMcpUserDataDir({}, platform, homeDir);
    const isolatedUserData =
      isTemporaryUserDataDir(userDataDir) ||
      (Boolean(env.STUDYDESK_USER_DATA?.trim()) &&
        path.resolve(userDataDir) !== path.resolve(platformDefaultUserData));
    const userDataConfig =
      findExistingConfigFile(userDataDir) ?? path.join(userDataDir, 'config.yaml');
    let target;
    if (explicitPath) target = explicitPath;
    else if (explicitDir) {
      target = findExistingConfigFile(explicitDir) ?? path.join(explicitDir, 'config.yaml');
    } else if (isolatedUserData) {
      target = userDataConfig;
    } else if (env.STUDYDESK_USER_DATA?.trim() && isFile(userDataConfig)) {
      target = userDataConfig;
    } else {
      target = homeConfig;
    }
    if (isFile(target)) {
      return readFrameFeedbackEnabledFromYaml(fs.readFileSync(target, 'utf8'));
    }
    const legacy = path.join(userDataDir, 'settings.json');
    if (isFile(legacy)) {
      const parsed = JSON.parse(fs.readFileSync(legacy, 'utf8').replace(/^\uFEFF/, ''));
      return parsed?.frameFeedbackEnabled === true;
    }
  } catch {
    // A missing or malformed settings file must never break MCP startup.
  }
  return false;
}

export const STUDYDESK_GUIDE_RESOURCE = Object.freeze({
  uri: STUDYDESK_GUIDE_URI,
  name: 'StudyDesk Agent Workflow Guide',
  description: `StudyDesk MCP agent workflow guide (profile ${STUDYDESK_MCP_PROFILE}): live tool discovery, captured-material evidence rules, Vault purity, and capability snapshot.`,
  mimeType: 'text/markdown'
});

const videoNotesResources = ['SKILL.md', 'references/tools.md', 'references/note-formats.md'].map(
  (file) => ({
    resource: {
      uri: VIDEO_NOTES_URI + file,
      name: `StudyDesk video-notes · ${file}`,
      mimeType: 'text/markdown'
    },
    file: new URL(`../resources/skills/video-notes/${file}`, import.meta.url)
  })
);

export const STUDYDESK_MCP_INSTRUCTIONS = `StudyDesk MCP：既是「已捕获素材」的 VPM 契约兼容 pack provider，也是单视频蒸馏任务、成品笔记写回与状态诊断接口。

一、单视频全自动蒸馏、控播补帧与权限管理（get_app_status, start_video_distill, get_task, retry_task, cancel_task, read_note, control_video_distill, control_study_player, remove_task, manage_vault）
- 工作流：先 get_app_status（可选 include_player=true）检查版本/构建指纹/能力/依赖；用公开 http/https 单视频链接或案头项 ID 调 start_video_distill（支持 download_url / auto_capture / local_video，其中 local_video 仅接受 desk_item_id 拒绝 url，yt-dlp 永不传 Cookie；默认 max_frames=0 不限帧）；未知内容视频推荐传 pre_sample=true 轻量试采并暂停在 awaiting_strategy，通过 get_task(include_preview=true, offset, limit) 查看原生 JPEG 预览与前段转写，再调 control_video_distill(action="continue_capture", strategy) 从 0 秒正式采完；前台采集支持 update/play/pause/stop/finish_preparation（配置远端 ASR 且有待转写分片时 openWorldHint: true）；ready 后若有待转写/失败音频段，只调一次 retry_task(mode="asr")（支持 local_video 离线 ASR 重试）；随后核对同一 task/pack 的 manifest、覆盖、全量转录与原图（list_scenes 支持 offset/limit 分页），漏帧可用 control_study_player(capture_frame, time_s, append_to_task_id?) 精确补帧（±0.15s，无整页回退）；write_note 写一篇成品，read_note 复核落盘正文，最后 mark_task_distilled。停止采集/下载/离线 ASR 用 cancel_task（保留已落盘素材）；清理未成稿且非运行中任务可用 remove_task（受历史时间窗口护栏管控，默认不删外部原视频）；受管 notes/ 目录整理可用 manage_vault（仅 mkdir/move/rename，不覆盖不删除，受设置开关管控）。
- 启动只接受公开单视频或案头项（local_video 仅 desk_item_id），不读 cookie、不建整片队列；明确不提供 prepare_video / prepare_videos / get_job / get_queue / cancel_job / list_jobs / analyze_pages / list_videos。
- read_note 只读 Vault 托管成品 notes/...md，rel_path 取 list_notes.notes[].relPath 或 write_note.path；按 Unicode 码点分页，offset 从 0 开始、limit 1–65536，正文含 frontmatter。旧版 App 无新路由时返回 FEATURE_ROUTE_UNAVAILABLE；401 提示重新配对，拒连 APP_UNREACHABLE，超时 REQUEST_TIMEOUT。
- get_app_status 在响应中追加 mcp_version、mcp_build、version_match、build_match、compatible、missing_capabilities；依赖缺失仍成功返回诊断，can_start=false 只影响新下载，不影响读稿与复用。

二、VPM 兼容 pack 工具（${VPM_PACK_TOOL_NAMES.join(', ')}）
- pack 是 32 位小写十六进制 ID；list_packs（目录摘要，不返回 foreground_note 正文）→ get_manifest(pack)（该课完整清单 + 该课 foreground_note）→ list_scenes（可选 offset/limit 分页保留全局 index）→ get_transcript 全量分页（offset=0, limit=200，直到 next_offset=null）→ get_frame_at/get_frames/get_frame_region 真实看图 → record_evidence → report_issue。
- get_transcript 的 segment_refs.index 是全局 0 基 index，分页/筛选不重新编号；segment_id 是内容寻址的不可变稳定标识（由卡片/时间/文本哈希生成，前插新句不会漂移），不用作位置序号；返回 transcript_version/cursor，翻页回传 cursor，若中途补录重排会返回 stale_cursor=true，此时请从 offset=0 重读；timing="chunk" 是块级区间，不是逐句精确时刻；time_estimated=true 表示该句时间字段缺失、起始秒为估计；不支持 max_chars。
- get_frame_at/get_frames/get_frame_region 会返回原生 image/jpeg 或 image/png 内容（不是只有路径）；必须真实查看图片。同一时刻有多张采样帧平局（ties/candidate_card_ids）时，用 card_id 或 scene_index 分别取回。
- 蒸馏看图时可顺手用 mark_frame_feedback 批量标记冗余帧（unnecessary，如纯人脸/仅滚动字幕/重复帧/糊帧）或有用关键帧（useful），可选白名单 reason 与 duplicate_of；get_frame_feedback(pack) 只读回读 summary/items。两者仅在 frameFeedbackEnabled 开启时出现在 tools/list（默认 56 个核心工具，开启后 58 个）；关闭时直接调用返回 enabled:false + hint 且不碰 feedback.sqlite；仅写入本机样本库、绝不删除原帧、绝不覆盖人类标注，演示模式下不落盘。
- 客户端只显示元数据时，可在运行 StudyDesk 的机器上用 node /路径/scripts/mcp.mjs --read-artifact <artifact.id> <artifact.sha256>（无宿主 Node 的打包版用 StudyDesk 可执行文件并设 ELECTRON_RUN_AS_NODE=1）把图片写入临时文件再打开查看。具体步骤见 studydesk://guide。没有实际看图时把画面依据留为待核查。
- record_evidence 的 assessment=visual_supported 会校验图片真实 sampled_t 落在声明 [start,end] 内（±0.5s），否则拒绝；请降级 unverified / 改范围 / 用 missing_context 报缺口。
- StudyDesk 只有用户按 S 框选的采样帧与最近音频窗口：manifest 的 coverage 与 limitations 如实说明未采样区间、未捕获音频区间、转录来源与缺口。先读 manifest，再决定哪些能证实、哪些标 [待证] 或 report_issue；不要写假装覆盖完整的笔记。
- asr.source 的 local 只表示本机 whisper.cpp / macOS Speech；自配远端/OpenAI 兼容 ASR 会如实标为 remote，混有字幕等来源标 mixed，字幕为 srt；OCR 未配置，ocr_frame 会如实返回 configured:false。
- export_review_bundle 默认不含用户私密随堂稿（foreground_note 正文不会进 manifest.json 或 transcript.txt）；只有用户明确同意时才传 include_foreground_note=true，包内会标注含私密原文。
- 单点证据请省略 end（不要传 start=end，会被拒：有 end 时必须 start < end）；缺口类 issue（missing_context）请把 start/end 设为可引用证据所在的区间，并在 details 中写明实际缺失区间。旁白与画面/转录冲突时判 conflict 留 open issue，不越权二选一。

三、明确不提供（VPM 备料平面，勿尝试）
${VPM_UNAVAILABLE_TOOLS.join(', ')}；也没有 list_videos 工具。remove_task 受时间窗口护栏限制（仅未成稿且非运行中任务），manage_vault 仅支持受管 notes/ 内的 mkdir/move/rename（不覆盖、不删除）；StudyDesk 不提供批量任务、全库删除或任意 Vault 文件读写。

四、本地知识库检索（${KB_TOOL_NAMES.join(', ')}）
- search_knowledge_base 由 SQLite FTS5 + 中文 bigram/trigram 分词驱动（ASCII 按词元，可选向量混合召回，FTS5 不可用时回退关键词扫描）；检索跨课程 Vault 成品笔记、每节课前台 Markdown 笔记、课程转录与 PDF/PPT 摘录。返回 160 字片段与来源路径，PDF/PPT 摘录命中带 docId/page、转写/摘录带 anchorSeconds、matchedTerms 列出实际命中词。它用于回忆/引用，不能替代 pack 内证据核对。

五、课程覆盖缺口分析（get_task_coverage）
- get_task_coverage(task_id) 返回音频 coveredRanges、audioUncoveredRanges（含短缺口）、coveragePercent（总时长未知时为 null）、gaps 和 suggestedRanges（达到补录阈值的缺口及回跳建议）。转录缺口另查 get_manifest 的 coverage.transcript.missing_ranges。

六、Obsidian 原生闪卡 + FSRS-4.5 复习引擎（get_flashcards_summary, list_due_flashcards, export_anki_tsv）
- 闪卡内容以 Vault Markdown 为唯一事实源（front :: back、双向 front ::: back、多行问答块、==cloze==），FSRS-4.5 调度状态在 sidecar SQLite。
- get_flashcards_summary(sync?)：读取 Vault 闪卡总览与各牌组到期计数；sync=true 时先 POST /api/flashcards/sync 再 GET /api/flashcards/summary。
- list_due_flashcards(deck?, limit?, include_new?, sync?)：列出当前到期可抽查的闪卡（含 front/back/sourceRelPath/sourceLine/anchorSeconds），适合直接做费曼抽查/苏格拉底式提问。
- export_anki_tsv(deck?, include_source_anchor?)：返回可直接导入 Anki 的标准 TSV 文本与卡片数（默认在标签列附带来源路径/行号/time anchor）。
- 新路由在精简演示服务器（--demo）或旧版后端返回 404 时，新工具会返回 {ok:false,status:404,code:"FEATURE_ROUTE_UNAVAILABLE",error} 的结构化错误，不会让 MCP stdio 进程崩溃。

七、StudyDesk 成品笔记写回与任务协作（read_session_material, write_note, write_note_asset, list_notes, export_material_pack, list_distill_tasks, mark_task_distilled）
- 先通过 resources/read 加载 StudyDesk 随附的 video-notes 技能（${VIDEO_NOTES_URI}SKILL.md）及其 references。每讲写一篇可直接学习的 Markdown，按内容选择结构，证据留后台。影响理解的冲突、缺口与不确定性在相关内容旁如实说明。
- 已指定任务或 pack 时，用 list_distill_tasks 按 taskId / packId 和 status=ready_for_agent 核对，找不到时请用户确认。单讲任务只读取该 pack，再用 write_note(taskId, packId, subject, course, lesson, body) 写回一篇；成功后用相同 taskId 和 packId 调用 mark_task_distilled。多 P 共一课需合写 1 份汇总笔记时，分别读完各分 P 的 pack，按 \`## P1 …\` / \`## P2 …\` 分章并保留 \`studydesk-card:\` 与 \`P<N>\` 时间锚，再用 write_note(..., additional_sources: [{ task_id, pack_id }, ...]) 一次写入共享笔记，最后用 mark_task_distilled(..., additional_sources: [...]) 批量结单（也可逐个传 note_path 结单）。相同正文重试返回原路径；只传 packId 时优先唯一就绪任务，也可重试唯一已完成任务。
- export_material_pack 支持 pack_id / course_url 精准导出单个讲次；同一学习日有多门不同课程且未指明课程范围时会拒绝并返回当日课程列表（含 pack_id），需按返回选择，或显式传 include_all_day=true 才导出整日。默认不写入用户私密随堂笔记 foreground_note（session.json 与 transcript.md 均不含）；仅当用户明确同意时传 include_foreground_note=true。
- MCP 服务由 scripts/mcp.mjs 启动，自动读取本机 config.json 的 receiverUrl/receiverToken，无需把 token 写进 MCP 配置。

八、Agent 工作流指南资源与工具注解
- resources/list 暴露 ${STUDYDESK_GUIDE_URI}，resources/read 返回 Markdown 指南（工具发现方式、证据流程、幂等重试、Vault 纯净与隐私边界）；开始工作前先读该指南。
- tools/list 里每个工具都带 annotations（readOnlyHint / idempotentHint / destructiveHint / openWorldHint），先读注解判断只读、幂等与破坏性再调用。

${PRACTICE_MCP_GUIDE_SECTION}

${DESK_MCP_GUIDE_SECTION}

九、单视频链接全自动蒸馏工作流
- 读 tools/list 与 get_app_status；用 start_video_distill({url} 或 {desk_item_id}) 启动/复用；2 秒后 get_task 轮询，长任务 5–10 秒；ready 且有 pending_audio_chunks/failed_audio_chunks 时只重试一次 retry_task(mode="asr")。
- 核对同一 task/pack：get_manifest、get_task_coverage、get_transcript 全量分页、list_scenes 与 get_frames 原图；写 write_note 后用 read_note 分页复核，再 mark_task_distilled。任务失败或材料缺口如实报告，不无限收费重试、不静默重下。
- 完整步骤与边界见 ${STUDYDESK_GUIDE_URI}。`;

export function createNoteTools({
  apiUrl,
  token,
  fetchImpl = fetch,
  readFileImpl = fs.readFileSync,
  frameFeedbackEnabled
}) {
  const baseUrl = (apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
  const frameFeedbackEnabledResolver =
    typeof frameFeedbackEnabled === 'function'
      ? frameFeedbackEnabled
      : typeof frameFeedbackEnabled === 'boolean'
        ? () => frameFeedbackEnabled
        : () => readFrameFeedbackEnabled();
  const isFrameFeedbackEnabled = () => frameFeedbackEnabledResolver() === true;

  async function request(method, route, body) {
    if (!token) {
      throw new Error(
        '缺少 STUDYDESK_TOKEN：请把 StudyDesk config.json 里的 receiverToken 配到 MCP 服务的 env 中'
      );
    }
    let response;
    let text;
    try {
      response = await fetchImpl(`${baseUrl}${route}`, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          'x-studydesk-token': token
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000)
      });
      text = await response.text();
    } catch (error) {
      throw toMcpTransportError(error) ?? error;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    if (!response.ok || data?.ok === false) {
      const errorPayload = data?.error;
      const error =
        typeof errorPayload === 'string'
          ? new Error(errorPayload)
          : errorPayload &&
              typeof errorPayload === 'object' &&
              !Array.isArray(errorPayload) &&
              typeof errorPayload.message === 'string'
            ? new Error(errorPayload.message)
            : new Error(`StudyDesk 返回 HTTP ${response.status}`);
      error.payload = data;
      error.status = response.status;
      if (
        errorPayload &&
        typeof errorPayload === 'object' &&
        !Array.isArray(errorPayload) &&
        typeof errorPayload.code === 'string'
      ) {
        error.code = errorPayload.code;
      }
      throw error;
    }
    return data;
  }

  function featureUnavailableError(method, route, featureLabel, cause) {
    const error = new Error(
      `${featureLabel}接口不可用：${method} ${route.split('?')[0]} 返回 HTTP 404。` +
        `后端可能是精简演示服务器（--demo）或早于 v0.7.5 的 StudyDesk 版本，请先更新桌面应用后重试。`
    );
    error.status = 404;
    error.code = 'FEATURE_ROUTE_UNAVAILABLE';
    error.payload = cause && typeof cause === 'object' && 'payload' in cause ? cause.payload : null;
    return error;
  }

  async function featureRequest(method, route, body, featureLabel) {
    try {
      return await request(method, route, body);
    } catch (error) {
      if (error && typeof error === 'object' && error.status === 404) {
        throw featureUnavailableError(method, route, featureLabel, error);
      }
      throw error;
    }
  }

  async function requestText(method, route) {
    if (!token) {
      throw new Error(
        '缺少 STUDYDESK_TOKEN：请把 StudyDesk config.json 里的 receiverToken 配到 MCP 服务的 env 中'
      );
    }
    let response;
    let text;
    try {
      response = await fetchImpl(`${baseUrl}${route}`, {
        method,
        headers: { 'x-studydesk-token': token },
        signal: AbortSignal.timeout(30_000)
      });
      text = await response.text();
    } catch (error) {
      throw toMcpTransportError(error) ?? error;
    }
    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!response.ok) {
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { raw: text.slice(0, 500) };
      }
      const error = new Error(
        typeof payload?.error === 'string'
          ? payload.error
          : `StudyDesk 返回 HTTP ${response.status}`
      );
      error.payload = payload;
      error.status = response.status;
      throw error;
    }
    if (/application\/json/i.test(contentType)) {
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
      if (payload && payload.ok === false) {
        const error = new Error(
          typeof payload.error === 'string' ? payload.error : 'StudyDesk 返回 ok=false'
        );
        error.payload = payload;
        error.status = response.status;
        throw error;
      }
    }
    return text;
  }

  function firstNonEmptyArray(...candidates) {
    for (const candidate of candidates) {
      if (Array.isArray(candidate) && candidate.length > 0) return candidate;
    }
    return [];
  }

  function countTsvRecords(tsv) {
    let count = 0;
    let inQuotes = false;
    let line = '';
    const flush = () => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) count += 1;
      line = '';
    };
    for (let index = 0; index < tsv.length; index += 1) {
      const char = tsv[index];
      if (char === '"') {
        if (inQuotes && tsv[index + 1] === '"') {
          line += '""';
          index += 1;
          continue;
        }
        inQuotes = !inQuotes;
        line += char;
        continue;
      }
      if (!inQuotes && (char === '\n' || char === '\r')) {
        if (char === '\r' && tsv[index + 1] === '\n') index += 1;
        flush();
        continue;
      }
      line += char;
    }
    flush();
    return count;
  }

  const additionalSourcesSchema = (description) => ({
    type: 'array',
    description,
    items: {
      type: 'object',
      properties: {
        task_id: { type: 'string', minLength: 1, maxLength: 128 },
        taskId: { type: 'string', minLength: 1, maxLength: 128 },
        pack_id: { type: 'string', minLength: 1 },
        packId: { type: 'string', minLength: 1 }
      },
      additionalProperties: false
    }
  });
  const tools = [
    {
      name: 'read_session_material',
      description:
        '读取 StudyDesk 某一晚的素材（卡片、我的一句话、逐句老师原话、时间锚点、字幕、截图相对路径、音频路径）。素材不是笔记，不要直接倒进 vault。',
      inputSchema: {
        type: 'object',
        properties: {
          day: {
            type: 'string',
            description: '学习日 YYYY-MM-DD；省略则读今晚'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'write_note',
      description:
        '每讲写回一篇可直接学习的 Markdown 成品笔记（notes/<学科>/<课程>/<讲次>.md）。蒸馏任务传 taskId 和已知的 packId，写入成功后才标记完成。多 P 共一课时可传 additional_sources（兼容 additionalSources）将多个分 P 任务绑定到同一份共享汇总笔记（frontmatter 自动写入 distill_task_ids / distill_pack_ids / distill_source_urls）。相同正文与相同任务集合重试返回已有笔记；不同正文或已绑定其他笔记产生冲突。若目标路径已有 organized_by="ai-draft" 的 AI 预整理草稿，默认返回 409 且明确提示；仅在显式传 supersedeDraft:true（或 overwrite:true）时先归档旧草稿再原子替换，绝不覆盖用户/Agent 手工成品笔记。被拒绝的写入不会创建或轮转 publish-intents。',
      inputSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: '学科，如 数据结构' },
          course: { type: 'string', description: '课程，如 数据结构（第 3 版）' },
          lesson: { type: 'string', description: '讲次，如 12.2 二叉树的中序遍历' },
          kind: {
            type: 'string',
            enum: ['other', 'preview', 'review'],
            description: '默认 other；preview/review 为旧客户端保留，不用于待蒸馏任务'
          },
          taskId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '^[A-Za-z0-9_-]{1,128}$',
            description: '待蒸馏任务 ID（1–128 位字母、数字、下划线或短横线）'
          },
          packId: { type: 'string', minLength: 1, description: '与 taskId 一起传入，核对素材归属' },
          additional_sources: additionalSourcesSchema(
            '可选（N:1 共享汇总笔记）：附加绑定的其他分 P 蒸馏任务列表，每项为 { task_id/taskId, pack_id?/packId? }；与 additionalSources 互斥'
          ),
          additionalSources: additionalSourcesSchema(
            'additional_sources 的驼峰别名（N:1 共享汇总笔记）；与 additional_sources 互斥，不要同时传入'
          ),
          body: { type: 'string', minLength: 1, description: '自由形式的 Markdown 正文' },
          strictLint: {
            type: 'boolean',
            description: '可选：当 lint 检测到资源链接等错误时阻止写入'
          },
          organizedBy: {
            type: 'string',
            description: '谁整理的，如 agent；人工样例请如实标注，默认 agent'
          },
          sourceMaterial: {
            type: 'string',
            description: '素材来源说明，如 2026-12-24 素材包 / 课程 URL'
          },
          supersedeDraft: {
            type: 'boolean',
            description:
              '仅当目标路径是 organized_by="ai-draft" 的 AI 预整理草稿时，显式同意归档旧草稿并用本成品笔记原子替换（不会覆盖用户手工成品）'
          },
          overwrite: {
            type: 'boolean',
            description:
              '与 supersedeDraft 等价：仅允许安全替换 AI 预整理草稿，绝不覆盖用户手工成品'
          },
          allow_partial_asr: {
            type: 'boolean',
            description:
              '仅当任务处于 failed 且仍有可用画面或部分成功转写（非空素材/非 preparing/非 awaiting_strategy/非 cancelled），确认缺口已在笔记中诚实说明后显式放行绑定写回'
          }
        },
        required: ['subject', 'course', 'lesson', 'body'],
        additionalProperties: false
      }
    },
    {
      name: 'write_note_asset',
      description:
        '把成品笔记要引用的图示复制进 vault 的 notes/<学科>/<课程>/assets/，返回相对笔记文件的 Markdown 链接。只接受 png/jpg，≤8MB。',
      inputSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string' },
          course: { type: 'string' },
          assetPath: {
            type: 'string',
            description: 'assets 下的相对路径，如 12.2 二叉树的中序遍历/遍历示例.png'
          },
          sourcePath: {
            type: 'string',
            description: '本机图片路径（素材包里的截图）；与 base64 二选一'
          },
          cardId: { type: 'string', description: '引用的 StudyDesk 原始画面卡片 ID（可选）' },
          artifactId: { type: 'string', description: '引用的视觉图片 artifact ID（可选）' },
          base64: {
            type: 'string',
            description: '图片 base64（不含 data: 前缀）；与 sourcePath 二选一'
          },
          overwrite: { type: 'boolean' }
        },
        required: ['subject', 'course', 'assetPath'],
        additionalProperties: false
      }
    },
    {
      name: 'list_notes',
      description:
        '列出 vault 里已有的成品笔记（相对路径、类型、学科、课程、讲次、大小）。可选 include_folders=true 同时返回受管 notes/ 下的目录列表 folders[]（含空目录）。',
      inputSchema: {
        type: 'object',
        properties: {
          include_folders: {
            type: 'boolean',
            description: '可选：true 时额外返回受管 notes/ 下的目录路径 folders[]（含空目录）'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'export_material_pack',
      description:
        '把某一晚的素材导出成素材包目录（session.json + transcript.md + prompt.md + 原始截图），写到应用数据目录，不进 vault。支持 pack_id 或 course_url 精准限定单个讲次；同一学习日有多门不同课程且未指定范围（也未设 include_all_day=true）时会拒绝并返回当日课程列表，不会静默混导整日所有课。默认不含用户私密随堂笔记 foreground_note；只有用户明确同意并显式传 include_foreground_note=true 才写入。',
      inputSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string' },
          course: { type: 'string' },
          lesson: { type: 'string' },
          day: { type: 'string', description: '学习日 YYYY-MM-DD；省略则导出今晚' },
          pack_id: {
            type: 'string',
            description:
              '可选：list_packs 返回的 32 位 pack ID（或课程列表里的 pack_id），精确限定导出范围'
          },
          course_url: {
            type: 'string',
            description: '可选：讲次 URL，按规范化 URL 过滤只导出该讲次'
          },
          include_all_day: {
            type: 'boolean',
            default: false,
            description:
              '默认 false：多课程日拒绝混导；只有在用户明确同意导出整日所有课程时才传 true'
          },
          include_foreground_note: {
            type: 'boolean',
            default: false,
            description:
              '默认 false：不写入用户私密随堂笔记（foreground_note）；只有用户明确同意分享私密原文时才传 true'
          }
        },
        required: ['subject', 'course', 'lesson'],
        additionalProperties: false
      }
    },
    {
      name: 'list_distill_tasks',
      description:
        '列出用户区任务。已指定讲次时传 packId 和 status=ready_for_agent；已有 taskId 时一起传，精确核对该任务。没有匹配时停下核对，不改用其他任务。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '^[A-Za-z0-9_-]{1,128}$',
            description: '精确筛选一个任务 ID（1–128 位字母、数字、下划线或短横线）'
          },
          packId: { type: 'string', minLength: 1, description: '精确筛选所属 pack ID' },
          status: {
            type: 'string',
            enum: [
              '',
              'queued',
              'preparing',
              'ready_for_agent',
              'distilled',
              'failed',
              'cancelled'
            ],
            description: '可选：按状态筛选，留空表示全部'
          },
          kind: {
            type: 'string',
            enum: ['', 'manual_notes', 'web_distill', 'local_video'],
            description: '可选：按来源筛选，留空表示全部'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'mark_task_distilled',
      description:
        '校验任务与 pack 及已经写回的成品笔记，再标记 distilled。已知 taskId 和 packId 时一起传入；支持共享 N:1 汇总笔记单次结单，也可传 additional_sources（兼容 additionalSources）一次核验并批量标记主任务与全部附加分 P 任务。如成品笔记写在同目录的独立文件名下，可传 note_path 显式指定已核实路径（否则自动核验 taskIds/packIds 匹配的真实笔记）。发布意图路径/草稿哈希不一致时返回 warnings 而非永久 409。也可用 packId 匹配唯一就绪任务或重试唯一已完成任务。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '^[A-Za-z0-9_-]{1,128}$',
            description: 'list_distill_tasks 返回的任务 id（1–128 位字母、数字、下划线或短横线）'
          },
          packId: { type: 'string', minLength: 1, description: '任务所属 pack ID' },
          additional_sources: additionalSourcesSchema(
            '可选（N:1 共享笔记批量结单）：附加分 P 任务列表，每项为 { task_id/taskId, pack_id?/packId? }；与 additionalSources 互斥。全部预核验通过后才批量标记 distilled'
          ),
          additionalSources: additionalSourcesSchema(
            'additional_sources 的驼峰别名（N:1 共享笔记批量结单）；与 additional_sources 互斥，不要同时传入'
          ),
          note_path: {
            type: 'string',
            description: '可选：已核实成品笔记的 Vault 相对路径（notes/...md）'
          },
          note: { type: 'string', description: '可选：进度说明（写入 progressLabel）' },
          allow_partial_asr: {
            type: 'boolean',
            description:
              '仅当任务处于 failed 且仍有可用画面或部分成功转写并已写回绑定成品笔记时，显式放行结单转为 distilled（保留缺口标注并脱离案头 video_failed）'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'get_task_coverage',
      description:
        '读取待蒸馏任务的音频覆盖。coveredRanges 是已覆盖区间，audioUncoveredRanges 含短缺口；gaps 与 suggestedRanges 只包含达到补录阈值的缺口。总时长未知时 coveragePercent 为 null，未覆盖区间只计到已观察时刻。转录缺口另查 get_manifest。',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '^[A-Za-z0-9_-]{1,128}$',
            description: 'list_distill_tasks 返回的任务 id（1–128 位字母、数字、下划线或短横线）'
          }
        },
        required: ['task_id'],
        additionalProperties: false
      }
    },
    {
      name: 'get_flashcards_summary',
      description:
        '读取 Vault 闪卡总览（GET /api/flashcards/summary）：total / dueToday / newCards / mastered / learning / review / relearning / archived 与 decks 各牌组 {deck,total,due,newCount,mastered,learning,review,relearning}。闪卡来自 Obsidian 原生语法（front :: back、双向 :::、多行问答、==cloze==），调度为 FSRS-4.5。可选 sync=true 时先 POST /api/flashcards/sync 重新扫描 Vault 再读总览。',
      inputSchema: {
        type: 'object',
        properties: {
          sync: {
            type: 'boolean',
            default: false,
            description: 'true 时先 POST /api/flashcards/sync 再 GET /api/flashcards/summary'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'list_due_flashcards',
      description:
        '列出当前到期可抽查的 Obsidian 闪卡（GET /api/flashcards/due）：返回 {cards:[{id,deck,kind,front,back,sourceRelPath,sourceLine,anchorSeconds,state,stability,difficulty,dueAt,...}],total}。可按 deck（含子牌组）、limit、include_new 筛选；sync=true 时先 POST /api/flashcards/sync。适合外部 Agent 直接做费曼抽查 / 苏格拉底式提问，可用 sourceRelPath/sourceLine/anchorSeconds 回溯原文与课程时刻。',
      inputSchema: {
        type: 'object',
        properties: {
          deck: { type: 'string', description: '可选：牌组名（匹配该牌组及其子牌组）' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: '可选：最多返回多少张' },
          include_new: {
            type: 'boolean',
            default: true,
            description: '是否包含新卡，默认 true'
          },
          sync: {
            type: 'boolean',
            default: false,
            description: 'true 时先 POST /api/flashcards/sync 再读取到期卡片'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'export_anki_tsv',
      description:
        '调用 GET /api/flashcards/export/anki 导出可直接导入 Anki 的标准 TSV 文本与卡片数：返回 {tsv,cardCount,deck,includeSourceAnchor}。TSV 含 #separator:Tab / #html:false / #notetype:Basic / #deck / #tags column 头；include_source_anchor 默认 true 时在标签列附带 studydesk::source::... 与 anchor 标签，便于回溯原文。',
      inputSchema: {
        type: 'object',
        properties: {
          deck: { type: 'string', description: '可选：只导出该牌组（含子牌组）' },
          include_source_anchor: {
            type: 'boolean',
            default: true,
            description: '是否在 tags 列附带来源路径/行号/time anchor 标签，默认 true'
          }
        },
        additionalProperties: false
      }
    }
  ];

  async function callTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    try {
      let data;
      if (name === 'read_session_material') {
        const day =
          typeof args.day === 'string' && args.day ? `?day=${encodeURIComponent(args.day)}` : '';
        data = await request('GET', `/api/notes/session${day}`);
      } else if (name === 'list_notes') {
        const params = new URLSearchParams();
        if (Object.prototype.hasOwnProperty.call(args, 'include_folders')) {
          if (typeof args.include_folders !== 'boolean') {
            throw new Error('include_folders 必须是 boolean');
          }
          if (args.include_folders) params.set('include_folders', 'true');
        }
        const qs = params.toString();
        data = await request('GET', `/api/notes/list${qs ? `?${qs}` : ''}`);
      } else if (name === 'write_note') {
        const hasSnakeExtras =
          Object.prototype.hasOwnProperty.call(args, 'additional_sources') &&
          args.additional_sources !== undefined;
        const hasCamelExtras =
          Object.prototype.hasOwnProperty.call(args, 'additionalSources') &&
          args.additionalSources !== undefined;
        if (hasSnakeExtras && hasCamelExtras) {
          throw new Error('不能同时传入 additional_sources 和 additionalSources');
        }
        const additionalSources = hasSnakeExtras
          ? args.additional_sources
          : hasCamelExtras
            ? args.additionalSources
            : undefined;
        data = await request('POST', '/api/notes/write', {
          subject: args.subject,
          course: args.course,
          lesson: args.lesson,
          kind: args.kind,
          taskId: args.taskId,
          packId: args.packId,
          ...(additionalSources !== undefined ? { additional_sources: additionalSources } : {}),
          strictLint: args.strictLint,
          body: args.body,
          organizedBy: args.organizedBy,
          sourceMaterial: args.sourceMaterial,
          supersedeDraft: args.supersedeDraft === true,
          overwrite: args.overwrite === true,
          ...(args.allow_partial_asr === true ? { allow_partial_asr: true } : {})
        });
      } else if (name === 'write_note_asset') {
        let base64 = typeof args.base64 === 'string' ? args.base64 : '';
        if (!base64) {
          if (typeof args.sourcePath !== 'string' || !args.sourcePath) {
            throw new Error('sourcePath 与 base64 至少提供一个');
          }
          const sourcePath = path.resolve(args.sourcePath);
          if (!/\.(png|jpe?g)$/i.test(sourcePath)) throw new Error('只接受 png / jpg 图片');
          const stat = fs.statSync(sourcePath);
          if (stat.size > MAX_ASSET_BYTES) throw new Error('图片超过 8MB');
          base64 = readFileImpl(sourcePath).toString('base64');
        }
        data = await request('POST', '/api/notes/asset', {
          subject: args.subject,
          course: args.course,
          assetPath: args.assetPath,
          cardId: args.cardId,
          artifactId: args.artifactId,
          base64,
          overwrite: args.overwrite === true
        });
      } else if (name === 'export_material_pack') {
        const includeAllDay = args.include_all_day === true;
        const includeForegroundNote = args.include_foreground_note === true;
        data = await request('POST', '/api/notes/export', {
          subject: args.subject,
          course: args.course,
          lesson: args.lesson,
          day: args.day,
          ...(typeof args.pack_id === 'string' && args.pack_id.trim()
            ? { packId: args.pack_id.trim() }
            : {}),
          ...(typeof args.course_url === 'string' && args.course_url.trim()
            ? { courseUrl: args.course_url.trim() }
            : {}),
          ...(includeAllDay ? { includeAllDay: true } : {}),
          ...(includeForegroundNote ? { includeForegroundNote: true } : {})
        });
      } else if (name === 'list_distill_tasks') {
        const filters = new URLSearchParams();
        for (const key of ['taskId', 'packId', 'status', 'kind']) {
          const value = args[key];
          if (typeof value === 'string' && value.trim()) filters.set(key, value.trim());
        }
        for (const key of ['taskId', 'packId']) {
          if (Object.hasOwn(args, key) && !filters.has(key)) throw new Error(`${key} 不能为空`);
        }
        if (filters.has('taskId')) validateTaskId(filters.get('taskId'));
        const receiverFilters = new URLSearchParams(filters);
        receiverFilters.delete('taskId');
        data = await request(
          'GET',
          `/api/tasks${receiverFilters.size ? `?${receiverFilters}` : ''}`
        );
        const fields = { taskId: 'id', packId: 'packId', status: 'status', kind: 'kind' };
        data = {
          ...data,
          tasks: (Array.isArray(data.tasks) ? data.tasks : []).filter((task) =>
            [...filters].every(([key, value]) => task?.[fields[key]] === value)
          )
        };
      } else if (name === 'mark_task_distilled') {
        const hasCamelTask = Object.hasOwn(args, 'taskId') && args.taskId !== undefined;
        const hasSnakeTask = Object.hasOwn(args, 'task_id') && args.task_id !== undefined;
        const hasCamelPack = Object.hasOwn(args, 'packId') && args.packId !== undefined;
        const hasSnakePack = Object.hasOwn(args, 'pack_id') && args.pack_id !== undefined;
        const camelTask = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        const snakeTask = typeof args.task_id === 'string' ? args.task_id.trim() : '';
        const camelPack = typeof args.packId === 'string' ? args.packId.trim() : '';
        const snakePack = typeof args.pack_id === 'string' ? args.pack_id.trim() : '';
        if (hasCamelTask && !camelTask) throw new Error('taskId 不能为空');
        if (hasSnakeTask && !snakeTask) throw new Error('task_id 不能为空');
        if (hasCamelTask && hasSnakeTask && camelTask !== snakeTask) {
          throw new Error('taskId 与 task_id 不一致');
        }
        if (hasCamelPack && !camelPack) throw new Error('packId 不能为空');
        if (hasSnakePack && !snakePack) throw new Error('pack_id 不能为空');
        if (hasCamelPack && hasSnakePack && camelPack !== snakePack) {
          throw new Error('packId 与 pack_id 不一致');
        }
        let taskId = camelTask || snakeTask;
        const wantedPack = camelPack || snakePack;
        const hasSnakeExtras =
          Object.hasOwn(args, 'additional_sources') && args.additional_sources !== undefined;
        const hasCamelExtras =
          Object.hasOwn(args, 'additionalSources') && args.additionalSources !== undefined;
        if (hasSnakeExtras && hasCamelExtras) {
          throw new Error('不能同时传入 additional_sources 和 additionalSources');
        }
        const additionalSources = hasSnakeExtras
          ? args.additional_sources
          : hasCamelExtras
            ? args.additionalSources
            : undefined;
        if (additionalSources !== undefined && !Array.isArray(additionalSources)) {
          throw new Error('additional_sources 必须是数组');
        }
        if (taskId) validateTaskId(taskId, 'taskId');
        const allowPartialAsr = args.allow_partial_asr === true;
        if (!taskId && wantedPack) {
          const listed = await request('GET', '/api/tasks');
          const tasks = Array.isArray(listed.tasks) ? listed.tasks : [];
          const matching = tasks.filter((task) => task && task.packId === wantedPack);
          const ready = matching.filter(
            (task) =>
              task.status === 'ready_for_agent' || (allowPartialAsr && task.status === 'failed')
          );
          if (matching.length === 0) {
            throw new Error(
              `没有找到 packId=${wantedPack} 对应的待蒸馏任务；请先调用 list_distill_tasks 核对`
            );
          }
          const completed = matching.length === 1 && matching[0].status === 'distilled';
          if (ready.length === 0 && !completed) {
            const candidates = matching.map((task) => ({
              taskId: String(task.id),
              status: task.status
            }));
            throw new Error(
              `packId=${wantedPack} 没有 status=ready_for_agent 的任务，不会盲选其他状态：候选 ${JSON.stringify(
                candidates
              )}`
            );
          }
          if (ready.length > 1) {
            const candidates = ready.map((task) => String(task.id));
            throw new Error(
              `packId=${wantedPack} 匹配到 ${ready.length} 条可结单任务，请显式传 taskId；候选 ${JSON.stringify(
                candidates
              )}`
            );
          }
          taskId = String((ready[0] ?? matching[0]).id);
        }
        if (!taskId) throw new Error('mark_task_distilled 需要 taskId 或 packId');
        const patch = {
          status: 'distilled',
          expectedStatus: 'ready_for_agent',
          ...(wantedPack ? { expectedPackId: wantedPack } : {}),
          ...(additionalSources !== undefined ? { additional_sources: additionalSources } : {}),
          ...(typeof args.note_path === 'string' && args.note_path.trim()
            ? { notePath: args.note_path.trim() }
            : {}),
          ...(allowPartialAsr ? { allow_partial_asr: true } : {}),
          progress: 100,
          progressLabel:
            typeof args.note === 'string' && args.note.trim()
              ? args.note.trim()
              : '已蒸馏并写回成品笔记'
        };
        data = await request('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, patch);
      } else if (name === 'get_task_coverage') {
        const taskId = validateTaskId(
          typeof args.task_id === 'string' ? args.task_id.trim() : '',
          'get_task_coverage 的 task_id'
        );
        const route = `/api/tasks/${encodeURIComponent(taskId)}/coverage`;
        const payload = await featureRequest('GET', route, undefined, '课程覆盖缺口分析');
        const report =
          payload &&
          typeof payload === 'object' &&
          payload.report &&
          typeof payload.report === 'object'
            ? payload.report
            : payload && typeof payload === 'object'
              ? payload
              : {};
        const coverageRatio =
          typeof report.coverageRatio === 'number' && Number.isFinite(report.coverageRatio)
            ? report.coverageRatio
            : null;
        const coveredRanges = firstNonEmptyArray(report.coveredRanges, report.audioCoveredRanges);
        const gaps = firstNonEmptyArray(report.gaps, report.missingGaps).map((gap) =>
          gap && typeof gap === 'object' ? { ...gap } : gap
        );
        const suggestedRanges =
          Array.isArray(report.suggestedRanges) && report.suggestedRanges.length > 0
            ? report.suggestedRanges
            : gaps.map((gap) => {
                const gapStart = typeof gap?.startSeconds === 'number' ? gap.startSeconds : 0;
                const gapEnd = typeof gap?.endSeconds === 'number' ? gap.endSeconds : gapStart;
                const startSeconds =
                  typeof gap?.leadInSeconds === 'number'
                    ? gap.leadInSeconds
                    : Math.max(0, gapStart - 2);
                return {
                  gapId: typeof gap?.id === 'string' ? gap.id : null,
                  startSeconds,
                  endSeconds: gapEnd,
                  gapStartSeconds: gapStart,
                  gapEndSeconds: gapEnd,
                  ...(typeof gap?.durationSeconds === 'number'
                    ? { durationSeconds: gap.durationSeconds }
                    : {})
                };
              });
        data = {
          ...payload,
          ok: true,
          taskId: typeof report.taskId === 'string' && report.taskId ? report.taskId : taskId,
          coverageRatio,
          coveragePercent: coverageRatio === null ? null : Math.round(coverageRatio * 100),
          coveredRanges,
          ...(Array.isArray(report.audioUncoveredRanges)
            ? { audioUncoveredRanges: report.audioUncoveredRanges }
            : {}),
          gaps,
          suggestedRanges
        };
      } else if (name === 'get_flashcards_summary') {
        const sync = args.sync === true;
        const syncPayload = sync
          ? await featureRequest('POST', '/api/flashcards/sync', {}, 'Vault 闪卡同步')
          : null;
        const summaryPayload = await featureRequest(
          'GET',
          '/api/flashcards/summary',
          undefined,
          '闪卡总览'
        );
        const summary =
          summaryPayload &&
          typeof summaryPayload === 'object' &&
          summaryPayload.summary &&
          typeof summaryPayload.summary === 'object'
            ? summaryPayload.summary
            : summaryPayload;
        data = {
          ok: true,
          synced: sync,
          summary,
          ...(syncPayload ? { sync: syncPayload } : {})
        };
      } else if (name === 'list_due_flashcards') {
        const sync = args.sync === true;
        if (sync) {
          await featureRequest('POST', '/api/flashcards/sync', {}, 'Vault 闪卡同步');
        }
        const queryParts = [];
        if (typeof args.deck === 'string' && args.deck.trim()) {
          queryParts.push(`deck=${encodeURIComponent(args.deck.trim())}`);
        }
        if (typeof args.limit === 'number' && Number.isFinite(args.limit)) {
          queryParts.push(`limit=${Math.max(1, Math.trunc(args.limit))}`);
        }
        queryParts.push(`includeNew=${args.include_new === false ? 'false' : 'true'}`);
        const duePayload = await featureRequest(
          'GET',
          `/api/flashcards/due?${queryParts.join('&')}`,
          undefined,
          '到期闪卡列表'
        );
        const cards = Array.isArray(duePayload?.cards) ? duePayload.cards : [];
        data = {
          ...duePayload,
          ok: true,
          cards,
          total:
            typeof duePayload?.total === 'number' && Number.isFinite(duePayload.total)
              ? duePayload.total
              : cards.length,
          synced: sync
        };
      } else if (name === 'export_anki_tsv') {
        const queryParts = [];
        if (typeof args.deck === 'string' && args.deck.trim()) {
          queryParts.push(`deck=${encodeURIComponent(args.deck.trim())}`);
        }
        queryParts.push(
          `includeSourceAnchor=${args.include_source_anchor === false ? 'false' : 'true'}`
        );
        const route = `/api/flashcards/export/anki?${queryParts.join('&')}`;
        let tsv;
        try {
          tsv = await requestText('GET', route);
        } catch (error) {
          if (error && typeof error === 'object' && error.status === 404) {
            throw featureUnavailableError('GET', route, 'Anki TSV 导出', error);
          }
          throw error;
        }
        data = {
          ok: true,
          deck: typeof args.deck === 'string' && args.deck.trim() ? args.deck.trim() : null,
          includeSourceAnchor: args.include_source_anchor !== false,
          cardCount: countTsvRecords(tsv),
          tsv
        };
      } else {
        throw new Error(
          `未知工具：${name}。本服务不提供 ${VPM_UNAVAILABLE_TOOLS.join(', ')}，也没有 list_videos；可用工具：${[
            ...tools.map((tool) => tool.name),
            ...VIDEO_DISTILL_TOOLS.map((tool) => tool.name),
            ...VPM_PACK_TOOL_NAMES,
            ...KB_TOOL_NAMES
          ].join(', ')}`
        );
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
      };
    } catch (error) {
      const transport = classifyMcpTransportError(error);
      if (transport) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(transport, null, 2) }],
          structuredContent: transport
        };
      }
      let message = error instanceof Error ? error.message : String(error);
      const payload =
        error && typeof error === 'object' && 'payload' in error ? error.payload : null;
      if (payload && Array.isArray(payload.courses)) {
        message += `\n可选课程（请按 pack_id 或 course_url 指定，或 include_all_day=true 才导出整日）：${JSON.stringify(
          payload.courses
        )}`;
      }
      const structured = {
        ok: false,
        error: message,
        ...(typeof error?.status === 'number' ? { status: error.status } : {}),
        ...(typeof error?.code === 'string' ? { code: error.code } : {})
      };
      if (payload && typeof payload === 'object') {
        if (Array.isArray(payload.courses)) structured.courses = payload.courses;
        if (payload.conflict === true) structured.conflict = true;
        if (typeof payload.existingRelPath === 'string')
          structured.existingRelPath = payload.existingRelPath;
        if (typeof payload.existingHash === 'string')
          structured.existingHash = payload.existingHash;
        if (payload.lint) structured.lint = payload.lint;
        if (typeof payload.code === 'string' && !structured.code) structured.code = payload.code;
      }
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
        structuredContent: structured
      };
    }
  }

  const vpm = createVpmPackTools({ apiUrl, token, fetchImpl });
  const video = createVideoDistillMcpTools({
    apiUrl,
    token,
    fetchImpl,
    serverVersion: STUDYDESK_SERVER_VERSION,
    serverBuild: readBuildInfo(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))
  });
  const vpmNames = new Set(vpm.tools.map((tool) => tool.name));
  const noteCallTool = callTool;
  const textResult = (data) => ({
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data
  });
  const allTools = [
    ...tools,
    ...vpm.tools,
    // Keep the public order stable: the seven single-video tools follow the
    // existing VPM surface and precede practice/desk, so the catalog is
    // append-only for established clients.
    ...VIDEO_DISTILL_TOOLS,
    ...PRACTICE_MCP_TOOLS,
    ...DESK_MCP_TOOLS
  ].map((tool) => ({
    ...tool,
    annotations: tool.annotations ?? TOOL_ANNOTATIONS[tool.name]
  }));
  const frameFeedbackToolSet = new Set(FRAME_FEEDBACK_TOOL_NAMES);
  const visibleTools = () =>
    isFrameFeedbackEnabled()
      ? allTools
      : allTools.filter((tool) => !frameFeedbackToolSet.has(tool.name));
  const disabledFrameFeedbackResult = (name, args) => {
    if (name === 'mark_frame_feedback') {
      return textResult({
        ok: true,
        enabled: false,
        recorded: 0,
        skippedDisabled: Array.isArray(args?.items) ? args.items.length : 0,
        results: [],
        hint: FRAME_FEEDBACK_HINT
      });
    }
    return textResult({
      ok: true,
      enabled: false,
      total: 0,
      items: [],
      hint: FRAME_FEEDBACK_HINT
    });
  };
  return {
    get tools() {
      return visibleTools();
    },
    isFrameFeedbackEnabled,
    instructions: STUDYDESK_MCP_INSTRUCTIONS,
    callTool: async (name, args) => {
      if (frameFeedbackToolSet.has(name) && !isFrameFeedbackEnabled()) {
        return disabledFrameFeedbackResult(name, args);
      }
      if (isVideoDistillMcpTool(name)) return video.callTool(name, args);
      if (vpmNames.has(name)) return vpm.callTool(name, args);
      if (isDeskMcpTool(name)) return handleDeskMcpTool(name, args, { requestJson: request });
      if (isPracticeMcpTool(name)) {
        return handlePracticeMcpTool(name, args, {
          requestJson: (method, route, body) => request(method, route, body)
        });
      }
      return noteCallTool(name, args);
    }
  };
}

export async function handleRequest(message, tools) {
  const isNotification =
    message !== null &&
    typeof message === 'object' &&
    !Array.isArray(message) &&
    (!Object.prototype.hasOwnProperty.call(message, 'id') || message.id === undefined);
  const { id, method, params } = message ?? {};
  const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const fail = (code, message) =>
    isNotification ? null : { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
  if (method === 'initialize') {
    return reply({
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'studydesk-notes', version: STUDYDESK_SERVER_VERSION },
      ...(tools.instructions ? { instructions: tools.instructions } : {})
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }
  if (method === 'ping') return reply({});
  if (method === 'tools/list') {
    return reply({
      tools: (tools.tools || []).map((tool) => ({
        ...tool,
        annotations: tool.annotations ?? TOOL_ANNOTATIONS[tool.name]
      }))
    });
  }
  if (method === 'resources/list') {
    return reply({
      resources: [STUDYDESK_GUIDE_RESOURCE, ...videoNotesResources.map(({ resource }) => resource)]
    });
  }
  if (method === 'resources/read') {
    const uri = params?.uri;
    const skill = videoNotesResources.find(({ resource }) => resource.uri === uri);
    if (skill) {
      try {
        const text = fs.readFileSync(skill.file, 'utf8');
        return reply({ contents: [{ uri, mimeType: 'text/markdown', text }] });
      } catch {
        return fail(-32603, 'StudyDesk 随附的 video-notes 技能文件不可读取');
      }
    }
    if (uri !== STUDYDESK_GUIDE_URI) {
      return fail(
        -32602,
        typeof uri === 'string' && uri.trim()
          ? `未知资源 URI：${uri}（请查看 resources/list；指南 ${STUDYDESK_GUIDE_URI}）`
          : `resources/read 需要 params.uri（请查看 resources/list；指南 ${STUDYDESK_GUIDE_URI}）`
      );
    }
    return reply({
      contents: [
        {
          uri: STUDYDESK_GUIDE_URI,
          mimeType: 'text/markdown',
          text: renderStudyDeskGuideMarkdown(
            typeof tools.isFrameFeedbackEnabled === 'function'
              ? {
                  availableTools: Array.isArray(tools.tools)
                    ? tools.tools.map((tool) => tool?.name).filter(Boolean)
                    : tools.isFrameFeedbackEnabled()
                      ? STUDYDESK_TOOL_NAMES
                      : STUDYDESK_CORE_TOOL_NAMES
                }
              : {}
          )
        }
      ]
    });
  }
  if (method === 'tools/call') {
    if (typeof params?.name !== 'string') return fail(-32602, 'tools/call requires params.name');
    return reply(await tools.callTool(params.name, params.arguments));
  }
  if (typeof id === 'undefined') return null;
  return fail(-32601, `Method not found: ${String(method)}`);
}

export function startStdioServer({
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  tools: injectedTools
} = {}) {
  const tools =
    injectedTools ??
    createNoteTools({
      apiUrl: process.env.STUDYDESK_API_URL || DEFAULT_API_URL,
      token: process.env.STUDYDESK_TOKEN || ''
    });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        output.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          })}\n`
        );
        return;
      }
      try {
        const response = await handleRequest(message, tools);
        if (response) output.write(`${JSON.stringify(response)}\n`);
      } catch (error) {
        const errMessage = error?.message ?? String(error);
        stderr.write(`studydesk-notes-mcp error: ${errMessage}\n`);
        const hasValidId =
          message &&
          typeof message === 'object' &&
          !Array.isArray(message) &&
          (typeof message.id === 'string' || typeof message.id === 'number');
        if (hasValidId) {
          output.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32603, message: `Internal error: ${errMessage}` }
            })}\n`
          );
        }
      }
    })().catch((error) => {
      stderr.write(`studydesk-notes-mcp error: ${error?.message ?? error}\n`);
    });
  });
}

const isMain =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
if (isMain) startStdioServer();
