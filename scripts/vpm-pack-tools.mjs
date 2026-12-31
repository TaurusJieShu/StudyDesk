import { classifyMcpTransportError, toMcpTransportError } from './mcp-transport-error.mjs';

const DEFAULT_API_URL = 'http://127.0.0.1:47821';

export const VPM_PACK_TOOL_NAMES = [
  'list_packs',
  'get_manifest',
  'list_scenes',
  'get_transcript',
  'get_frame_at',
  'get_frames',
  'get_frame_region',
  'ocr_frame',
  'record_evidence',
  'list_evidence',
  'report_issue',
  'list_issues',
  'update_issue',
  'export_review_bundle',
  'mark_frame_feedback',
  'get_frame_feedback'
];

export const FRAME_FEEDBACK_TOOL_NAMES = ['mark_frame_feedback', 'get_frame_feedback'];

export const KB_TOOL_NAMES = ['search_knowledge_base'];

export const VPM_UNAVAILABLE_TOOLS = [
  'prepare_video',
  'prepare_videos',
  'get_job',
  'get_queue',
  'cancel_job',
  'list_jobs',
  'analyze_pages'
];

export const VPM_UNAVAILABLE_NOTE =
  '本服务是 StudyDesk 已捕获素材的 VPM 契约兼容 pack provider：不提供 prepare_video / prepare_videos / get_job / get_queue / cancel_job / list_jobs / analyze_pages，也没有 list_videos 工具；pack 只来自用户框选采样帧与最近音频窗口，不是全片备料。';

const PACK_PARAM = {
  type: 'string',
  description:
    'list_packs 返回的 32 位小写十六进制 pack ID；只有一个 pack 时可省略，多个 pack 时必须显式传'
};

const RESOLUTION_PARAM = {
  description:
    'low=640 / mid=1280 / high=1920，或 160–3840 的整数宽度（数字或数字字符串，如 "2560"）；默认 mid。源采样帧不够宽时会放大并标 artifact.upscaled=true（不增加真实细节）；过宽时缩小。',
  anyOf: [{ type: 'string' }, { type: 'number', minimum: 160, maximum: 3840 }]
};

export function createVpmPackTools({ apiUrl, token, fetchImpl = fetch }) {
  const baseUrl = (apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');

  async function rpc(method, params) {
    if (!token) {
      throw new Error(
        '缺少 STUDYDESK_TOKEN：请把 StudyDesk config.json 里的 receiverToken 配到 MCP 服务的 env 中'
      );
    }
    let response;
    let text;
    try {
      response = await fetchImpl(`${baseUrl}/api/vpm/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-studydesk-token': token
        },
        body: JSON.stringify({ method, params: params && typeof params === 'object' ? params : {} }),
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
      data = { ok: false, error: text.slice(0, 500) };
    }
    if (!response.ok || data?.ok === false) {
      const error = new Error(
        typeof data?.error === 'string' ? data.error : `StudyDesk VPM 返回 HTTP ${response.status}`
      );
      error.payload = data;
      error.status = response.status;
      throw error;
    }
    return data.result;
  }

  async function postJson(pathname, body, timeoutMs = 30_000) {
    if (!token) {
      throw new Error(
        '缺少 STUDYDESK_TOKEN：请把 StudyDesk config.json 里的 receiverToken 配到 MCP 服务的 env 中'
      );
    }
    let response;
    let text;
    try {
      response = await fetchImpl(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-studydesk-token': token
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
      text = await response.text();
    } catch (error) {
      throw toMcpTransportError(error) ?? error;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { ok: false, error: text.slice(0, 500) };
    }
    if (!response.ok || data?.ok === false) {
      const error = new Error(
        typeof data?.error === 'string' ? data.error : `StudyDesk 返回 HTTP ${response.status}`
      );
      error.payload = data;
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function textResult(data, pretty = true) {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, pretty ? 2 : 0) }],
      structuredContent: data
    };
  }

  function imageResult(meta, image) {
    return {
      content: [
        { type: 'text', text: JSON.stringify(meta, null, 2) },
        { type: 'image', data: image.dataBase64, mimeType: image.mimeType }
      ],
      structuredContent: meta
    };
  }

  const tools = [
    {
      name: 'list_packs',
      description: `列出 StudyDesk 已捕获素材包（VPM 契约兼容 pack provider）的目录摘要，返回 {"packs":[...]}，按创建时间倒序。每项含 pack/video/duration_s/state/counts/asr/coverage/capture 等目录信息，以及 has_foreground_note 布尔标志（foreground_note_chars 仅给出字数）——不包含 foreground_note 正文；需要该课私密随堂稿时请显式调用 get_manifest(pack)。pack 是 32 位小写十六进制 ID。${VPM_UNAVAILABLE_NOTE}`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'get_manifest',
      description:
        '读取单个 pack 的完整材料清单：pack/video/duration_s/source_id/created/updated(Unix 秒)/state/counts/asr/files，以及本服务必须如实暴露的 coverage 与 limitations；同字节重复图片按 exact_image_groups 给出 card_id 分组。该课存在用户前台随堂稿时同时返回 foreground_note（仅本工具返回正文，list_packs 不会）。请先看 state、asr.ok/reason（local/remote/srt/mixed/none）、coverage.transcript、coverage.frames 再判断能写多少。',
      inputSchema: {
        type: 'object',
        properties: { pack: PACK_PARAM },
        additionalProperties: false
      }
    },
    {
      name: 'list_scenes',
      description:
        '列出采样帧及最近邻覆盖分区，返回 {"scenes":[{index,t0,t1,mmss,preview,sampled_at,sampled,card_id,track,frame_origin,note}]}。不传 offset/limit 时返回全量以兼容旧客户端；传入 offset/limit（limit 1–500）时返回对应切片（保留全局 scene index）以及 total、offset、limit、next_offset（末页为 null），适合不限帧后的长视频。这是采样帧，不是语义章节或完整知识点列表；track/frame_origin 区分 user 手动框选与自动蒸馏（distill）。preview 只是包内相对路径，请用 get_frame_at(t=sampled_at, card_id=...) 取真图；同一时刻有多张图时应按 scene_index 或 card_id 分别取回。user_frame_value 是用户在主库的有用/废标记；仅当开启本机样本库且该帧已有反馈样本时，scene 额外带只读 frame_value 与 label_kind，两者可与 user_frame_value 不同且互不覆盖；关闭时不附样本字段也不读取反馈库。',
      inputSchema: {
        type: 'object',
        properties: {
          pack: PACK_PARAM,
          offset: {
            type: 'integer',
            minimum: 0,
            description: '可选：分页起始偏移（保留全局 scene index）；省略且无 limit 时返回全量'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 500,
            description: '可选：每页条数（1–500）；传分页时返回 total/offset/limit/next_offset'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'get_transcript',
      description:
        '分页读取已捕获转录：返回 segments[{segment_id,start,end,text,timing?}] + 逐项对应的 segment_refs{index,id,segment_id,start,end}（全局 0 基 index，分页/筛选不重新编号）+ total + next_offset + transcript_version + cursor + stale_cursor + transcript_status。只有 next_offset=null 才算读完；timing="chunk" 表示块级区间，不是逐句精确时刻；time_estimated=true 表示该句时间字段缺失、起始秒为估计。翻页时把上一页返回的 cursor（或 transcript_version）原样传回：若中途补录导致转录重排，会返回 stale_cursor=true 且不返回片段，请从 offset=0 重读。segment_id 是内容寻址的不可变稳定标识（由卡片/时间/文本哈希生成，前插新句不会漂移），不是位置序号；跨版次引用请认 segment_id，而 transcript_indices 仍用全局 0 基 index。不支持旧参数 max_chars。',
      inputSchema: {
        type: 'object',
        properties: {
          pack: PACK_PARAM,
          start: { type: 'number', minimum: 0, description: '数字秒，默认 0' },
          end: {
            type: 'number',
            minimum: 0,
            description: '数字秒，默认 0 表示片尾；非零必须大于 start'
          },
          scene_index: {
            type: 'integer',
            minimum: -1,
            description: '默认 -1；非负时按该采样场景的覆盖区间筛选'
          },
          offset: { type: 'integer', minimum: 0, description: '筛选后列表偏移，默认 0' },
          limit: { type: 'integer', minimum: 1, maximum: 1000, description: '默认 200' },
          cursor: {
            type: 'string',
            description: '上一页返回的游标（含版次）；版次变化时返回 stale_cursor=true'
          },
          transcript_version: {
            type: 'string',
            description: '上一页返回的 transcript_version，与 cursor 二选一'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'get_frame_at',
      description:
        '取 t 秒处的原生 JPEG 图片：返回文字元数据 {pack,t,card_id,candidate_card_ids,ties,width,height,artifact,...} 加原生 image/jpeg 内容（必须真实查看，不能只看元数据）。StudyDesk 只有采样帧，所以返回最近采样点画面；请核对 artifact.sampled_t / sampled_delta_s，它不一定是 t 秒的原始画面。同一时刻有多张采样帧平局时 ties 非空，请传 card_id 或 scene_index 精准取回每一张。artifact 含 id/pack/t/kind/width/height/mime_type/sha256/url。',
      inputSchema: {
        type: 'object',
        properties: {
          t: {
            type: 'number',
            minimum: 0,
            description: '数字秒；有 duration_s 时要求 0 <= t < duration_s'
          },
          resolution: RESOLUTION_PARAM,
          pack: PACK_PARAM,
          card_id: {
            type: 'string',
            description: '可选：按 list_scenes 的 card_id 精准定位采样帧'
          },
          scene_index: {
            type: 'integer',
            minimum: 0,
            description: '可选：按 list_scenes 的 scene index 精准定位采样帧'
          }
        },
        required: ['t'],
        additionalProperties: false
      }
    },
    {
      name: 'get_frames',
      description:
        '一次批量取 1–8 个数字秒处的原生 JPEG 图片（同一 resolution 规则）。先校验全部参数，任何非法时刻拒绝整批；单帧失败进 errors。元数据 {pack,frames:[artifact,...],errors:[{index,t,error}],candidates:[{index,t,card_id,ties}]}，后续原生图片按 frames 顺序对应。可选 card_id / scene_index 让所有时刻定位到同一采样帧；不传时同秒平局会在 candidates[].ties 列出，请按 card_id 再取。',
      inputSchema: {
        type: 'object',
        properties: {
          times: {
            type: 'array',
            items: { type: 'number', minimum: 0 },
            minItems: 1,
            maxItems: 8,
            description: '1–8 个数字秒'
          },
          resolution: RESOLUTION_PARAM,
          pack: PACK_PARAM,
          card_id: { type: 'string', description: '可选：所有时刻都取这一张采样帧' },
          scene_index: {
            type: 'integer',
            minimum: 0,
            description: '可选：所有时刻都取这个 scene 的采样帧'
          }
        },
        required: ['times'],
        additionalProperties: false
      }
    },
    {
      name: 'get_frame_region',
      description:
        '从源分辨率采样帧裁切区域并返回原生 PNG + artifact。x/y/width/height 全部是 0–1 比例（x+width<=1, y+height<=1, 尺寸>0）；max_width 160–3840，只缩小不放大。支持可选 card_id / scene_index 精准定位；同一时刻有多张帧时 meta.ties 会列出候选 card_id。artifact 保存 region、pixel_box、source_size、output_size 与采样点身份。裁切不能复原源图中不存在的细节。',
      inputSchema: {
        type: 'object',
        properties: {
          t: { type: 'number', minimum: 0 },
          x: { type: 'number', minimum: 0, maximum: 1 },
          y: { type: 'number', minimum: 0, maximum: 1 },
          width: { type: 'number', minimum: 0, maximum: 1 },
          height: { type: 'number', minimum: 0, maximum: 1 },
          max_width: {
            type: 'integer',
            minimum: 160,
            maximum: 3840,
            description: '输出宽度上限，默认 1920'
          },
          pack: PACK_PARAM,
          card_id: { type: 'string', description: '可选：按 card_id 精准定位采样帧' },
          scene_index: {
            type: 'integer',
            minimum: 0,
            description: '可选：按 scene_index 精准定位采样帧'
          }
        },
        required: ['t', 'x', 'y', 'width', 'height'],
        additionalProperties: false
      }
    },
    {
      name: 'ocr_frame',
      description:
        '可选 OCR 辅助。StudyDesk 本版未配置 OCR：调用会如实返回 {text:"", model:null, provider:"none", configured:false, reason}，不假装识别成功；请直接查看 get_frame_at / get_frames 返回的原生图片。',
      inputSchema: {
        type: 'object',
        properties: {
          t: { type: 'number', minimum: 0 },
          pack: PACK_PARAM
        },
        required: ['t'],
        additionalProperties: false
      }
    },
    {
      name: 'record_evidence',
      description:
        '保存有来源的结构化证据：至少引用一张真实图片（artifact_ids）或一条原始转录（transcript_indices 全局 0 基 index；注意不是 segment_id，segment_id 是内容寻址不可变稳定标识、前插新句不会漂移，transcript_indices 仍按当前转录的全局 index），服务校验同包、时间范围与引用存在。assessment=visual_supported 时还要求所引用图片的实际采样时刻 sampled_t 落在声明 [start,end] 内（±0.5s 容差）；否则拒绝——请降级为 unverified / transcript_only、把 start/end 改成真实采样区间，或用 report_issue(category=missing_context) 留档（最近邻查看仍可用，但不能当作该时刻的视觉证据）。assessment: visual_supported（需图）/ transcript_only（需原话）/ conflict / unverified，assessment_origin 固定 agent_reported——保存成功不代表系统认证语义正确。相同内容自动去重；同 idempotency_key 不同内容报错。',
      inputSchema: {
        type: 'object',
        properties: {
          pack: { type: 'string', description: '真实 pack ID（必填）' },
          claim: { type: 'string', minLength: 1, maxLength: 4000 },
          start: { type: 'number', minimum: 0, description: '数字秒' },
          end: {
            type: ['number', 'null'],
            minimum: 0,
            description: '省略/null 表示精确单点；有 end 时 start<end<=duration_s'
          },
          assessment: {
            type: 'string',
            enum: ['visual_supported', 'transcript_only', 'conflict', 'unverified'],
            default: 'unverified'
          },
          transcript_indices: {
            type: 'array',
            items: { type: 'integer', minimum: 0 },
            maxItems: 50
          },
          artifact_ids: { type: 'array', items: { type: 'string' }, maxItems: 16 },
          reasoning: { type: 'string', maxLength: 4000 },
          idempotency_key: { type: 'string', maxLength: 200 }
        },
        required: ['pack', 'claim', 'start'],
        additionalProperties: false
      }
    },
    {
      name: 'list_evidence',
      description:
        '分页读取证据记录；pack 留空表示全局。返回 {items,total,next_offset}（limit 1–200，默认 50）。',
      inputSchema: {
        type: 'object',
        properties: {
          pack: { type: 'string', description: '留空表示全局' },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 200 }
        },
        additionalProperties: false
      }
    },
    {
      name: 'report_issue',
      description:
        '把暂时解决不了且影响结论的问题留档给后续 review（最小参数 pack/start/summary）。新问题状态 open；相同内容自动去重并保留原状态；同 idempotency_key 不同内容报错。evidence_ids/artifact_ids/transcript_indices 校验规则与 record_evidence 相同；没有引用也可以报问题，但不要伪装已有证据。',
      inputSchema: {
        type: 'object',
        properties: {
          pack: { type: 'string' },
          start: { type: 'number', minimum: 0 },
          summary: { type: 'string', minLength: 1, maxLength: 300 },
          end: { type: ['number', 'null'], minimum: 0 },
          category: {
            type: 'string',
            enum: ['visual', 'transcript', 'missing_context', 'tool', 'other'],
            default: 'other'
          },
          details: { type: 'string', maxLength: 8000 },
          attempted: { type: 'string', maxLength: 4000 },
          unresolved_reason: { type: 'string', maxLength: 4000 },
          evidence_ids: { type: 'array', items: { type: 'string' }, maxItems: 30 },
          artifact_ids: { type: 'array', items: { type: 'string' }, maxItems: 16 },
          transcript_indices: {
            type: 'array',
            items: { type: 'integer', minimum: 0 },
            maxItems: 50
          },
          idempotency_key: { type: 'string', maxLength: 200 }
        },
        required: ['pack', 'start', 'summary'],
        additionalProperties: false
      }
    },
    {
      name: 'list_issues',
      description:
        '按 pack 与状态（open/reviewing/resolved/wont_fix）查看问题记录；pack/status 留空表示全部。返回 {items,total,next_offset}（limit 1–200，默认 50）。',
      inputSchema: {
        type: 'object',
        properties: {
          pack: { type: 'string' },
          status: {
            type: 'string',
            enum: ['', 'open', 'reviewing', 'resolved', 'wont_fix']
          },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 200 }
        },
        additionalProperties: false
      }
    },
    {
      name: 'update_issue',
      description:
        'review 后更新问题状态（open/reviewing/resolved/wont_fix）并写非空 note；历史保留。只有明确复核且有实际解决依据时才标 resolved。',
      inputSchema: {
        type: 'object',
        properties: {
          issue_id: { type: 'string' },
          status: { type: 'string', enum: ['open', 'reviewing', 'resolved', 'wont_fix'] },
          note: { type: 'string', minLength: 1, maxLength: 4000 }
        },
        required: ['issue_id', 'status', 'note'],
        additionalProperties: false
      }
    },
    {
      name: 'export_review_bundle',
      description:
        '导出可离线查看的审阅 ZIP（index.html、完整转录、场景、证据、问题历史、引用图片、校验清单；不含原视频、不触发重新抽帧），返回 {id,pack,filename,size,sha256,url,missing,limitations,foreground_note_included}。默认严格剔除用户私密随堂笔记 foreground_note（manifest.json 与 transcript.txt 都不含其正文）；只有调用方显式传 include_foreground_note=true 才包含并在包内明确标注。传可选 save_path（绝对 .zip 路径）时，由服务端自己鉴权写入该路径并返回 saved:{path,bytes,sha256}，Agent 全程不需要接触 receiverToken；不传 save_path 时返回形状与旧版兼容（url 仍需 Authorization: Bearer，不内嵌 ZIP）。',
      inputSchema: {
        type: 'object',
        properties: {
          pack: { type: 'string' },
          include_foreground_note: {
            type: 'boolean',
            default: false,
            description:
              '默认 false：审阅包不含用户私密随堂笔记。只有用户明确同意分享随堂稿时才传 true（包内会标注含私密原文）。'
          },
          save_path: {
            type: 'string',
            description:
              '可选：本机保存 ZIP 的绝对路径（~ 开头也可），必须以 .zip 结尾；父目录自动创建。写入成功返回 saved:{path,bytes,sha256}。'
          }
        },
        required: ['pack'],
        additionalProperties: false
      }
    },
    {
      name: 'mark_frame_feedback',
      description:
        '在读取视频素材进行蒸馏时，顺手批量标记该素材包中哪些帧是不必要的冗余帧（如纯人脸、仅滚动字幕、重复帧、糊帧）或有用关键帧，仅写入本机样本库用于后续训练，不删除原帧。每次最多 200 帧；每条用 card_id（list_scenes 返回）/ scene_index（0-based）/ t（秒，匹配 pack 内最近帧，容差 ≤ 2s）三选一定位；verdict 取 unnecessary 或 useful，reason 可选枚举（talking_head / subtitle_only / duplicate / blurry / off_topic / key_content / other，不存任意自由文本以防隐私泄露）；duplicate_of 可选，填同 pack 内代表帧 card_id（≤128 字符、不能指向自身），仅原样记录，不做 pHash/Δ 阈值或自动聚类。人类真实标注（deleted_frame / note_cited / manual_capture）永远优先，已有此类标注的帧返回 outcome=preserved_human_label 不覆盖；evidence_used 属于 Agent 证据引用记录（marked_by="agent"，计入 summary.agentEvidence），不会阻断 mark_frame_feedback 改判重复/废帧；未找到的帧记 outcome=not_found 不影响整批。仅在用户已开启本机样本库（frameFeedbackEnabled）时出现在 tools/list；关闭时直接调用返回 {ok:true, enabled:false, recorded:0, skippedDisabled, results:[], hint} 且零磁盘写入；演示模式强制不落盘。',
      inputSchema: {
        type: 'object',
        properties: {
          pack: {
            type: 'string',
            description: 'list_packs 返回的 32 位小写十六进制 pack ID（必填）'
          },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 200,
            description: '批量标记列表（1–200 帧）',
            items: {
              type: 'object',
              properties: {
                card_id: {
                  type: 'string',
                  minLength: 1,
                  description: '可选：list_scenes 返回的 card_id（与 scene_index / t 三选一）'
                },
                scene_index: {
                  type: 'integer',
                  minimum: 0,
                  description:
                    '可选：list_scenes 返回的 0-based scene index（与 card_id / t 三选一）'
                },
                t: {
                  type: 'number',
                  minimum: 0,
                  description: '可选：时间戳秒，匹配该 pack 内最近采样帧（容差 ≤ 2s）'
                },
                verdict: {
                  type: 'string',
                  enum: ['unnecessary', 'useful'],
                  description: 'unnecessary=不必要的冗余帧（label=0），useful=有用关键帧（label=1）'
                },
                reason: {
                  type: 'string',
                  enum: [
                    'talking_head',
                    'subtitle_only',
                    'duplicate',
                    'blurry',
                    'off_topic',
                    'key_content',
                    'other'
                  ],
                  description: '可选简短原因枚举（严格白名单，不接受自由文本）'
                },
                duplicate_of: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 128,
                  description:
                    '可选：同 pack 内代表帧 card_id（不能指向自身）；仅轻量原样记录，不做 pHash/Δ 阈值或聚类'
                }
              },
              required: ['verdict'],
              additionalProperties: false
            }
          }
        },
        required: ['pack', 'items'],
        additionalProperties: false
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    {
      name: 'get_frame_feedback',
      description:
        '只读回读该 pack 在本机反馈样本库中的标注汇总与逐帧条目：返回 {ok,enabled,pack,summary:{total,humanUseful,humanDeleted,agentUseful,agentUnnecessary,agentEvidence,labelKinds},items:[{card_id,frame_value:"useful"|"unnecessary",label_kind,marked_by:"human"|"agent",reason,duplicate_of,updated_at}]}。本工具只在开启本机样本库（frameFeedbackEnabled）时出现在 tools/list；关闭时直接调用返回 {ok:true,enabled:false,total:0,items:[],hint} 且不创建/打开 feedback.sqlite。反馈库尚未创建或该 pack 无标注时优雅返回空 items，不写盘。',
      inputSchema: {
        type: 'object',
        properties: {
          pack: {
            type: 'string',
            description: 'list_packs 返回的 32 位小写十六进制 pack ID（必填）'
          }
        },
        required: ['pack'],
        additionalProperties: false
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    {
      name: 'search_knowledge_base',
      description:
        '在本地知识库里检索：SQLite FTS5 + 中文 bigram/trigram 分词（ASCII 按词元，FTS5 不可用时回退关键词扫描，可选 OpenAI 兼容向量混合召回）。检索范围覆盖跨课程 Vault 成品笔记、每节课前台 Markdown 笔记、课程转录与 PDF/PPT 摘录。返回 {ok,mode:"embedding"|"keyword",hits:[{id,kind:"vault_note"|"lesson_note"|"transcript"|"pdf_excerpt",title,snippet,score,sourcePath,lessonKey,courseUrl,mode,docId?,page?,anchorSeconds?,matchedTerms?}]}；PDF/PPT 摘录带 docId/page，转写/摘录带 anchorSeconds，matchedTerms 列出实际命中词。这是跨课程回忆与引用检索，不替代 pack 证据核对。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, description: '检索词或问题' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数，默认 8' }
        },
        required: ['query'],
        additionalProperties: false
      }
    }
  ];

  async function callTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    try {
      if (name === 'get_frame_at') {
        const result = await rpc(name, args);
        return imageResult(result.meta, result.image);
      }
      if (name === 'get_frame_region') {
        const result = await rpc(name, args);
        return imageResult(result.meta, result.image);
      }
      if (name === 'get_frames') {
        const result = await rpc(name, args);
        const content = [{ type: 'text', text: JSON.stringify(result.meta, null, 2) }];
        for (const image of result.images || []) {
          content.push({ type: 'image', data: image.dataBase64, mimeType: image.mimeType });
        }
        return { content, structuredContent: result.meta };
      }
      if (name === 'search_knowledge_base') {
        const result = await postJson('/api/kb/search', {
          query: typeof args.query === 'string' ? args.query : '',
          limit: typeof args.limit === 'number' ? args.limit : undefined
        });
        return textResult(result);
      }
      const result = await rpc(name, args);
      return textResult(result);
    } catch (error) {
      const transport = classifyMcpTransportError(error);
      if (transport) {
        return {
          isError: true,
          ...textResult(transport)
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      const details = {
        ok: false,
        error: message,
        ...(typeof error?.status === 'number' ? { status: error.status } : {}),
        ...(typeof error?.payload?.code === 'string' ? { code: error.payload.code } : {}),
        ...(typeof error?.hint === 'string' ? { hint: error.hint } : {})
      };
      return {
        isError: true,
        ...textResult(details)
      };
    }
  }

  return { tools, callTool };
}
