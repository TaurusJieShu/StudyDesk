import fs from 'node:fs';
import path from 'node:path';
import { URLSearchParams } from 'node:url';
import { classifyMcpTransportError } from './mcp-transport-error.mjs';

const API_PREFIX = '/api/practice/v3';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_BASE64_RAW_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 1024 * 1024;
const MAX_SAVE_QUESTIONS = 200;
const MAX_CONTEXT_QUESTIONS = 20;
const MAX_BATCH_RESULTS = 200;
const MAX_BLACKBOARD_CARDS = 200;
const MAX_STUDY_SET_MEMBERS = 500;

const QUESTION_TYPES = Object.freeze(['single', 'multi', 'fill', 'essay']);
const QUESTION_STATUSES = Object.freeze(['pending', 'reviewed', 'archived']);
const IMAGE_MIME_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
const ISSUE_STATUSES = Object.freeze(['pending', 'answered', 'resolved']);
const ISSUE_SOURCE_KINDS = Object.freeze(['auto_wrong', 'user_note', 'manual', 'agent']);
const RETURN_VERDICTS = Object.freeze(['correct', 'incorrect', 'partial']);
const CORRECTION_VERDICTS = Object.freeze(['correct', 'incorrect', 'partial']);
const BLACKBOARD_ACTIONS = Object.freeze([
  'create_batch',
  'update_batch',
  'archive_batch',
  'pin',
  'unpin',
  'resolve_cards',
  'clear_resolved',
  'reorder'
]);
const ORGANIZATION_ACTIONS = Object.freeze([
  'list_tags',
  'save_tag',
  'list_study_sets',
  'save_study_set',
  'manage_review'
]);
const REVIEW_ACTIONS = Object.freeze(['reschedule', 'reset', 'remove']);

function toolAnnotations(readOnlyHint, idempotentHint, destructiveHint) {
  return Object.freeze({
    readOnlyHint,
    idempotentHint,
    destructiveHint,
    openWorldHint: false
  });
}

const ID_PROPERTY = {
  anyOf: [
    { type: 'integer', minimum: 1 },
    { type: 'string', minLength: 1, maxLength: 200 }
  ],
  description: '数字或字符串 ID'
};

function idProperty(description) {
  return {
    anyOf: [
      { type: 'integer', minimum: 1 },
      { type: 'string', minLength: 1, maxLength: 200 }
    ],
    description
  };
}

const QUESTION_INPUT_SCHEMA = {
  type: 'object',
  description:
    '单道题目：id 仅更新时传；options 为选项文本数组；source_anchor 为来源锚点对象；images 填 practice_upload_image 返回的受管相对路径；status=archived 为软归档（不物理删除）。',
  properties: {
    id: idProperty('已有题目 ID；省略表示新增'),
    subject: { type: 'string', description: '科目' },
    type: { type: 'string', enum: QUESTION_TYPES, description: '题型' },
    stem: { type: 'string', description: '题干' },
    options: {
      type: 'array',
      items: { type: 'string' },
      description: '选项文本数组（选择题）'
    },
    answer: {
      type: 'string',
      description: '答案：选择题如 A 或 AB；填空/解答题为参考答案'
    },
    analysis: { type: 'string', description: '解析' },
    module: { type: 'string', description: '模块' },
    chapter: { type: 'string', description: '章节' },
    topic: { type: 'string', description: '考点' },
    source: { type: 'string', description: '来源说明' },
    source_anchor: {
      type: 'object',
      description: '来源锚点对象（如 kind/refId/label/url/page/seconds）',
      additionalProperties: true
    },
    images: {
      type: 'array',
      items: { type: 'string' },
      description: '题面图路径数组（来自 practice_upload_image 的受管相对路径）'
    },
    difficulty: {
      type: 'integer',
      minimum: 0,
      maximum: 5,
      description: '难度（0–5 整数）'
    },
    status: {
      type: 'string',
      enum: QUESTION_STATUSES,
      description: 'pending=待整理，reviewed=已审校，archived=软归档'
    },
    content_revision: {
      type: 'integer',
      minimum: 1,
      description: '已有题目内容版本（可选，用于并发保护）'
    },
    reason: {
      type: 'string',
      maxLength: 500,
      description: '改题修订原因（可选）'
    }
  },
  anyOf: [
    { type: 'object', required: ['id'] },
    { type: 'object', required: ['subject', 'type', 'stem'] }
  ],
  additionalProperties: false
};

const BLACKBOARD_CARD_SCHEMA = {
  type: 'object',
  description:
    '黑板卡片：至少绑定 issue_id 或 question_id 之一；position 省略时按数组顺序自动编号。',
  properties: {
    issue_id: idProperty('关联疑问 ID（与 question_id 至少提供一个）'),
    question_id: idProperty('直绑题目 ID（与 issue_id 至少提供一个）'),
    position: {
      type: 'integer',
      minimum: 0,
      description: '本批展示顺序，从 1 开始；省略时按数组顺序自动填写'
    },
    compare_note: {
      type: 'string',
      maxLength: 2000,
      description: '该卡的易混对比要点'
    }
  },
  additionalProperties: false
};

const STUDY_SET_MEMBER_SCHEMA = {
  type: 'object',
  description: '专题成员题目；position 省略时按数组顺序自动编号。',
  properties: {
    question_id: idProperty('题目 ID'),
    position: {
      type: 'integer',
      minimum: 0,
      description: '专题内顺序，从 1 开始；省略时按数组顺序自动填写'
    },
    reason: { type: 'string', maxLength: 500, description: '收入本专题的原因（可选）' }
  },
  required: ['question_id'],
  additionalProperties: false
};

export const PRACTICE_MCP_TOOL_NAMES = Object.freeze([
  'practice_overview',
  'practice_upload_image',
  'practice_save_questions',
  'practice_find_questions',
  'practice_get_question_context',
  'practice_get_paper',
  'practice_get_grading_queue',
  'practice_record_results',
  'practice_correct_attempt',
  'practice_list_issues',
  'practice_manage_issue',
  'practice_get_blackboard',
  'practice_manage_blackboard',
  'practice_manage_organization'
]);

const PRACTICE_MCP_TOOL_NAME_SET = new Set(PRACTICE_MCP_TOOL_NAMES);

export const PRACTICE_MCP_GUIDE_SECTION = `### 错题系统 V1（WQS 极速闭环 · practice_* 工具）
- 录题（PDF/图片批量录题）：先用 \`practice_upload_image\` 上传题面图（本机 \`file_path\`，或 \`base64_data\` + \`mime_type\`；仅 PNG/JPEG/WEBP 且 ≤10 MiB），再用 \`practice_save_questions\` 批量新增/更新/软归档（≤200 题/批）。正式写入前先传 \`dry_run: true\` 做纯只读校验与归一化查重，再带唯一 \`operation_id\` 幂等写入；题目 \`images\` 填上传返回的受管相对路径。
- 刷题与诊断：\`practice_overview\` 可带 \`include_analytics: true\`、\`days\` 返回四区水位、样本保护薄弱诊断（≥5 次作答且 ≥3 题）与标签/科目分布；\`practice_find_questions\` / \`practice_get_question_context\` 查题与上下文（含反选、批注、灵活标签、历次作答）；\`practice_get_paper\` 默认不含答案，未交卷时服务端返回的 403 \`PAPER_NOT_JUDGED\` 必须原样告知用户，绝不绕过。
- 批改与改判：用 \`practice_get_grading_queue\` 读取待批改主观/填空题及手写图本地路径，再用 \`practice_record_results\` 批量回写 \`effective_verdict\` / \`grading_comment\`（不覆盖原作答）；需要改判时用 \`practice_correct_attempt\` 追加记录并写明 \`reason\`，服务端会自动重放排期，不覆盖原判分。
- 疑问心流：用 \`practice_list_issues\` 拉取疑问队列（含反选、批注、灵活标签与冻结 \`studyContext\`），阅读后调用 \`practice_manage_issue\`（带 \`issue_id\`）写入 Agent 解答（\`body\`）并更新 \`status\`（\`pending|answered|resolved\`）；更新必须带 \`expected_version\`（CAS），建议带 \`operation_id\` 幂等，历史回复只追加不覆盖。
- 心流黑板（大量题先分类排序，再分批贴板）：少量题留在疑问心流；题量大时先按科目/标签/考点分类排序，再用 \`practice_manage_blackboard\` 创建批次（\`category\`、\`sort_order\`、\`summary\` 写本批易混对照要点），并按 \`position\` 分批把已解答/已解决的疑问或关联题贴进黑板，在 \`compare_note\` 写每张卡的易混对照要点；刷完用 \`resolve_cards\` / \`clear_resolved\` / \`unpin\` / \`archive_batch\` 软清理，不物理删除。
- 标签、专题与复习：\`practice_manage_organization\` 管理自定义标签（\`save_tag\`，\`archived: true\` 软归档）、专题（\`save_study_set\`，\`members\` 按序整体替换）及手动复习（\`manage_review\`：\`reschedule\` 需 \`due_at\`、\`reset\` 重置、\`remove\` 移出）。
- 所有错题工具只连接本机 StudyDesk receiver（\`openWorldHint: false\`）；读工具严格只读。`;

export const PRACTICE_MCP_TOOLS = Object.freeze([
  {
    name: 'practice_overview',
    description:
      '读取错题系统总览：四区水位（待复习/已排期/新题/已掌握）、待批改数、待解答疑问数、当前黑板批次摘要。传 include_analytics=true 时额外返回带样本量保护的薄弱诊断（至少 5 次作答且至少 3 题）及标签/科目/考点分布，可用 days（1–365）指定统计窗口；纯只读，不写库。\nEnglish: Read the practice overview (four review buckets, pending grading/issues, active blackboard summary), optionally with sample-protected weakness analytics and tag/subject breakdown.',
    inputSchema: {
      type: 'object',
      properties: {
        include_analytics: {
          type: 'boolean',
          default: false,
          description:
            '默认 false；true 时额外读取 GET /api/practice/v3/analytics 并合并到返回的 analytics 字段'
        },
        days: {
          type: 'integer',
          minimum: 1,
          maximum: 365,
          description: '可选：薄弱诊断统计窗口天数（仅 include_analytics=true 时生效）'
        }
      },
      additionalProperties: false
    },
    annotations: toolAnnotations(true, true, false)
  },
  {
    name: 'practice_upload_image',
    description:
      '上传题面/作答图片到受管本地目录（POST /api/practice/v3/images，服务端按 SHA-256 去重并返回受管相对路径）。传 file_path（本机 PNG/JPEG/WEBP 常规文件，≤10 MiB；拒绝 FIFO、设备、目录与 socket）或 base64_data + mime_type（二选一）。本地文件按文件头识别真实格式；声明 mime_type 时必须与实际格式一致。\nEnglish: Upload a PNG/JPEG/WEBP image (≤10 MiB) from a local regular file path or base64 data plus MIME type; returns the managed relative path.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          minLength: 1,
          description:
            '本机图片路径（PNG/JPEG/WEBP 常规文件 ≤10 MiB；拒绝 FIFO/设备/目录）；与 base64_data 二选一'
        },
        base64_data: {
          type: 'string',
          minLength: 1,
          description: 'Base64 图片数据（可带 data:image/...;base64, 前缀）；与 file_path 二选一'
        },
        mime_type: {
          type: 'string',
          enum: IMAGE_MIME_TYPES,
          description: '图片 MIME 类型：image/png、image/jpeg 或 image/webp'
        }
      },
      oneOf: [
        { type: 'object', required: ['file_path'] },
        { type: 'object', required: ['base64_data', 'mime_type'] }
      ],
      additionalProperties: false
    },
    annotations: toolAnnotations(false, true, false)
  },
  {
    name: 'practice_save_questions',
    description:
      '批量新增/更新/软归档题目（≤200 题/批，POST /api/practice/v3/questions/save）。传 dry_run=true 时只做纯只读校验与归一化查重（不写库）；正式写入建议带唯一 operation_id 以保证幂等重试。题目字段：id（更新时）、subject、type、stem、options、answer、analysis、module、chapter、topic、source、source_anchor、images（来自 practice_upload_image 的受管相对路径）、difficulty（0–5 整数）、status、content_revision、reason。\nEnglish: Batch create/update/soft-archive up to 200 questions. Use dry_run=true for read-only validation and normalized duplicate detection; pass operation_id for idempotent retries.',
    inputSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_SAVE_QUESTIONS,
          items: QUESTION_INPUT_SCHEMA,
          description: '题目数组（1–200 题）'
        },
        dry_run: {
          type: 'boolean',
          default: false,
          description: 'true 时仅做纯只读校验与归一化查重，不写库'
        },
        operation_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: '幂等操作 ID；重试同一批写入时复用'
        }
      },
      required: ['questions'],
      additionalProperties: false
    },
    annotations: toolAnnotations(false, true, false)
  },
  {
    name: 'practice_find_questions',
    description:
      '按科目/模块/章节/考点/题型/状态/灵活标签/错题视角/专题/关键词筛选题目并分页（GET /api/practice/v3/questions）。mistakes=true 只看有错题记录的题；tag 可传标签 key 或 label；q 为关键词。返回服务端分页结构（题目列表、总数与分页信息）。\nEnglish: Search and paginate practice questions by subject, module, chapter, topic, type, status, flexible tag, mistakes, study set, or keyword.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: '科目' },
        module: { type: 'string', description: '模块' },
        chapter: { type: 'string', description: '章节' },
        topic: { type: 'string', description: '考点' },
        type: { type: 'string', enum: QUESTION_TYPES, description: '题型' },
        status: { type: 'string', enum: QUESTION_STATUSES, description: '题目状态' },
        tag: { type: 'string', description: '灵活标签（key 或 label）' },
        mistakes: { type: 'boolean', description: 'true 只看有错题记录的题' },
        study_set_id: idProperty('按专题过滤'),
        q: { type: 'string', description: '关键词（匹配题干/解析等）' },
        page: { type: 'integer', minimum: 1, description: '页码，从 1 开始' },
        page_size: { type: 'integer', minimum: 1, maximum: 200, description: '每页条数（1–200）' }
      },
      additionalProperties: false
    },
    annotations: toolAnnotations(true, true, false)
  },
  {
    name: 'practice_get_question_context',
    description:
      '读取单题或批量 ≤20 题的完整上下文（POST /api/practice/v3/questions/context）：含反选排除项、批注/总结、灵活标签、历次作答与判分/改判记录。question_id 与 question_ids 可二选一（同时传会合并去重），最多 20 题；attempt_limit 控制每题返回的历次作答条数。\nEnglish: Fetch complete context for one or up to 20 questions, including excluded options, notes, flexible tags, and attempt history.',
    inputSchema: {
      type: 'object',
      properties: {
        question_id: idProperty('单题 ID；与 question_ids 可二选一'),
        question_ids: {
          type: 'array',
          items: idProperty('题目 ID'),
          minItems: 1,
          maxItems: MAX_CONTEXT_QUESTIONS,
          description: '批量题目 ID（1–20 题）'
        },
        attempt_limit: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: '每题最多返回的历次作答条数（1–20，默认由服务端决定）'
        }
      },
      additionalProperties: false
    },
    annotations: toolAnnotations(true, true, false)
  },
  {
    name: 'practice_get_paper',
    description:
      '读取整卷（GET /api/practice/v3/papers/:id）。默认 include_answers=false；只有已交卷试卷才可传 include_answers=true。未交卷时服务端返回 403 PAPER_NOT_JUDGED，工具会原样透传该拦截错误（含 code/status/附加字段），绝不绕过防泄题门禁。已交卷时返回作答、反选、批注、灵活标签、手写图与判分。\nEnglish: Read a paper without answers by default. Answer keys are only requested when include_answers=true; unjudged papers return the server’s 403 PAPER_NOT_JUDGED payload unchanged.',
    inputSchema: {
      type: 'object',
      properties: {
        paper_id: idProperty('试卷 ID'),
        include_answers: {
          type: 'boolean',
          default: false,
          description:
            '默认 false；仅已交卷试卷可传 true（未交卷会被服务端 403 PAPER_NOT_JUDGED 拦截）'
        }
      },
      required: ['paper_id'],
      additionalProperties: false
    },
    annotations: toolAnnotations(true, true, false)
  },
  {
    name: 'practice_get_grading_queue',
    description:
      '读取已交卷但待批改的主观题/填空题队列（GET /api/practice/v3/grading-queue），含每题题面、我的作答、反选/批注/标签以及手写图的本机绝对安全路径。批改后请用 practice_record_results 批量回写。\nEnglish: List submitted subjective/fill-in questions awaiting grading, including handwritten image absolute paths.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    annotations: toolAnnotations(true, true, false)
  },
  {
    name: 'practice_record_results',
    description:
      '批量回写主观/填空题批改结果（POST /api/practice/v3/papers/:id/results，≤200 题/批）。每条写 effective_verdict（correct|incorrect|partial）与可选 grading_comment；幂等写入且禁止覆盖或回传原作答（不接受 user_answer/auto_verdict）。同批 question_id 不可重复；建议带 operation_id 以安全重试。\nEnglish: Record grading results for up to 200 paper items without overwriting original answers; idempotent with operation_id.',
    inputSchema: {
      type: 'object',
      properties: {
        paper_id: idProperty('试卷 ID'),
        results: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH_RESULTS,
          items: {
            type: 'object',
            properties: {
              question_id: idProperty('题目 ID'),
              effective_verdict: {
                type: 'string',
                enum: RETURN_VERDICTS,
                description: '批改后的有效判分'
              },
              grading_comment: {
                type: 'string',
                maxLength: 4000,
                description: '批改评语（可选）'
              }
            },
            required: ['question_id', 'effective_verdict'],
            additionalProperties: false
          },
          description: '批改结果数组（1–200 条）'
        },
        operation_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: '幂等操作 ID'
        }
      },
      required: ['paper_id', 'results'],
      additionalProperties: false
    },
    annotations: toolAnnotations(false, true, false)
  },
  {
    name: 'practice_correct_attempt',
    description:
      '追加式改判（POST /api/practice/v3/papers/:id/corrections）：不覆盖原判分，按 expected_result → corrected_result 追加 correction 记录，并由服务端在事务内自动重放该题排期。必须写明 reason，可带 operation_id 做幂等。\nEnglish: Append an immutable result correction with a required reason; the server replays the review schedule transactionally.',
    inputSchema: {
      type: 'object',
      properties: {
        paper_id: idProperty('试卷 ID'),
        question_id: idProperty('题目 ID'),
        expected_result: {
          type: 'string',
          enum: CORRECTION_VERDICTS,
          description: '当前有效判分（CAS 期望值）'
        },
        corrected_result: {
          type: 'string',
          enum: CORRECTION_VERDICTS,
          description: '改判后的有效判分'
        },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: 1000,
          description: '改判原因（必填，写入审计记录）'
        },
        operator: {
          type: 'string',
          enum: ['agent', 'user'],
          default: 'agent',
          description: '操作者，默认 agent'
        },
        operation_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: '幂等操作 ID'
        }
      },
      required: ['paper_id', 'question_id', 'expected_result', 'corrected_result', 'reason'],
      additionalProperties: false
    },
    annotations: toolAnnotations(false, true, false)
  },
  {
    name: 'practice_list_issues',
    description:
      '分页读取疑问心流（GET /api/practice/v3/issues），每条含实时组装的 studyContext：题面/选项、我的作答、反选排除项、批注/总结、灵活标签、答案/解析与 Agent 回复，供 Agent 解答或分类排序。可按状态（pending|answered|resolved）、科目、标签与试卷筛选。\nEnglish: List the issue flow with frozen context (excluded options, notes, flexible tags, attempts) for answering or classification/sorting.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ISSUE_STATUSES, description: '疑问状态' },
        subject: { type: 'string', description: '科目' },
        tag: { type: 'string', description: '灵活标签（key 或 label）' },
        paper_id: idProperty('按试卷过滤'),
        question_id: idProperty('按题目过滤'),
        has_note: { type: 'boolean', description: '是否含批注' },
        page: { type: 'integer', minimum: 1, description: '页码，从 1 开始' },
        page_size: { type: 'integer', minimum: 1, maximum: 200, description: '每页条数（1–200）' }
      },
      additionalProperties: false
    },
    annotations: toolAnnotations(true, true, false)
  },
  {
    name: 'practice_manage_issue',
    description:
      '创建或更新疑问（POST /api/practice/v3/issues 或 /issues/:id）。不传 issue_id 表示创建（需 question_id，可带 paper_id、question_text、quote_text、source_kind）；传 issue_id 表示更新（必须带 expected_version 做 CAS，可追加 Agent 解答 body 和/或改 status 为 pending|answered|resolved）。建议每次调用带唯一 operation_id 以保证幂等重试；Agent 回复以 actor=agent 追加，不覆盖历史。\nEnglish: Create an issue or update it with CAS (expected_version) and idempotency (operation_id), appending Agent replies and changing status.',
    inputSchema: {
      type: 'object',
      properties: {
        issue_id: idProperty('更新已有疑问时必填；省略表示创建新疑问'),
        expected_version: {
          type: 'integer',
          minimum: 1,
          description: '更新疑问时必填（CAS 期望版本）'
        },
        question_id: idProperty('创建疑问时必填：题目 ID'),
        paper_id: idProperty('创建时可选：关联试卷 ID'),
        question_text: {
          type: 'string',
          maxLength: 8000,
          description: '创建时可选：冻结题面文本'
        },
        quote_text: {
          type: 'string',
          maxLength: 4000,
          description: '创建时可选：划词/批注摘录'
        },
        source_kind: {
          type: 'string',
          enum: ISSUE_SOURCE_KINDS,
          default: 'agent',
          description: '创建时可选：疑问来源，默认 agent'
        },
        body: {
          type: 'string',
          maxLength: 8000,
          description: '更新时作为追加的 Agent 解答（actor=agent）；创建疑问不接受 body'
        },
        status: {
          type: 'string',
          enum: ISSUE_STATUSES,
          description: '更新时可选：pending|answered|resolved'
        },
        operation_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: '幂等操作 ID'
        }
      },
      additionalProperties: false
    },
    annotations: toolAnnotations(false, true, false)
  },
  {
    name: 'practice_get_blackboard',
    description:
      '纯只读读取心流黑板（GET /api/practice/v3/blackboard）：返回当前批次列表与卡片顺序，卡片含题面/选项、我的作答、最新回复、答案与 compare_note 易混对照要点。读取不会写库。\nEnglish: Read-only snapshot of blackboard batches and ordered cards with compare notes.',
    inputSchema: {
      type: 'object',
      properties: { batch_id: idProperty('指定批次') },
      additionalProperties: false
    },
    annotations: toolAnnotations(true, true, false)
  },
  {
    name: 'practice_manage_blackboard',
    description:
      '管理心流黑板（POST /api/practice/v3/blackboard/manage）。action：create_batch（创建批次；带 cards 时会先建批次再批量贴板）、update_batch、archive_batch、pin（按分类与顺序批量把已解决/已解答的疑问或关联题贴进批次）、unpin、resolve_cards、clear_resolved、reorder。cards 每项至少提供 issue_id 或 question_id，可用 position 指定顺序（省略时按数组顺序 1..n），compare_note 写该卡易混对照要点；批次的 summary 写本批对照要点，category + sort_order 用于分类排序。大量题请先分类排序，再分批贴板。\nEnglish: Manage blackboard batches and ordered cards (create/update/archive/pin/unpin/resolve/clear/reorder) with per-card compare notes.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: BLACKBOARD_ACTIONS,
          description: '黑板操作类型'
        },
        batch_id: idProperty('批次 ID（create_batch 不需要，其余 action 必填）'),
        title: { type: 'string', maxLength: 200, description: '批次标题' },
        summary: {
          type: 'string',
          maxLength: 4000,
          description: '本批易混对照要点/批次说明'
        },
        category: { type: 'string', maxLength: 100, description: '批次分类' },
        sort_order: {
          type: 'integer',
          minimum: 0,
          maximum: 1000000,
          description: '批次排序号（越小越靠前）'
        },
        expected_version: {
          type: 'integer',
          minimum: 1,
          description:
            '可选：黑板批次 CAS 期望版本（支持 update_batch/archive_batch/pin/unpin/resolve_cards/clear_resolved/reorder）'
        },
        cards: {
          type: 'array',
          maxItems: MAX_BLACKBOARD_CARDS,
          items: BLACKBOARD_CARD_SCHEMA,
          description: 'create_batch 可选 / pin 必填：按顺序贴入的卡片（≤200 张）'
        },
        card_ids: {
          type: 'array',
          items: ID_PROPERTY,
          minItems: 1,
          maxItems: MAX_BLACKBOARD_CARDS,
          description: 'unpin/resolve_cards 的目标卡片 ID 列表；reorder 时为必填的顺序数组'
        },
        question_ids: {
          type: 'array',
          items: idProperty('题目 ID'),
          minItems: 1,
          maxItems: MAX_BLACKBOARD_CARDS,
          description: 'unpin/resolve_cards 按题目 ID 批量定位卡片'
        },
        issue_ids: {
          type: 'array',
          items: ID_PROPERTY,
          minItems: 1,
          maxItems: MAX_BLACKBOARD_CARDS,
          description: 'unpin/resolve_cards 按疑问 ID 批量定位卡片'
        },
        operation_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: '幂等操作 ID'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: toolAnnotations(false, true, true)
  },
  {
    name: 'practice_manage_organization',
    description:
      '管理自定义标签、专题与手动复习排期。action=list_tags（GET /tags）；save_tag（POST /tags，创建需 key+label，更新传 tag_id 改 label/color/shortcut，archived=true 软归档）；list_study_sets（GET /study-sets）；save_study_set（POST /study-sets，维护标题/描述/成员顺序，archived=true 软归档，members 传入时整体替换成员）；manage_review（POST /reviews/manage，review_action=reschedule|reset|remove 手动改期/重置/移出，改期必须带 due_at）。标签与专题均按软归档处理，不物理删除。\nEnglish: Manage custom tags, study sets, and manual review scheduling (list/save/archive/reschedule/reset/remove).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ORGANIZATION_ACTIONS,
          description: '组织管理操作类型'
        },
        tag_id: idProperty('save_tag 更新/归档已有标签时的 ID（与 key 至少一个）'),
        key: {
          type: 'string',
          maxLength: 48,
          description: 'save_tag：标签 key（创建时必填；更新已有标签请用 tag_id）'
        },
        label: { type: 'string', maxLength: 40, description: 'save_tag：标签显示名' },
        color: { type: 'string', maxLength: 16, description: 'save_tag：标签颜色（#rgb/#rrggbb）' },
        shortcut: { type: 'string', maxLength: 12, description: 'save_tag：快捷按键' },
        archived: {
          type: 'boolean',
          description: 'save_tag/save_study_set：true 软归档，false 恢复'
        },
        study_set_id: idProperty('save_study_set 更新已有专题时的 ID；省略表示新建'),
        title: { type: 'string', maxLength: 200, description: '专题标题' },
        slug: { type: 'string', maxLength: 80, description: '专题 slug' },
        description: {
          type: 'string',
          maxLength: 2000,
          description: '专题描述'
        },
        version: {
          type: 'integer',
          minimum: 1,
          description: 'save_study_set 更新时可选：CAS 期望版本'
        },
        members: {
          type: 'array',
          maxItems: MAX_STUDY_SET_MEMBERS,
          items: STUDY_SET_MEMBER_SCHEMA,
          description:
            'save_study_set：专题成员（≤500 题）。传入时按给定顺序整体替换成员；省略 position 时按数组顺序编号'
        },
        review_action: {
          type: 'string',
          enum: REVIEW_ACTIONS,
          description: 'manage_review：reschedule=改期、reset=重置、remove=移出'
        },
        question_id: {
          type: 'integer',
          minimum: 1,
          description: 'manage_review：目标题目 ID'
        },
        due_at: {
          type: 'string',
          minLength: 1,
          maxLength: 100,
          description:
            'manage_review 且 review_action=reschedule 时必填：新的到期时间（YYYY-MM-DD 或 ISO 时间戳）'
        },
        reason: {
          type: 'string',
          maxLength: 500,
          description: 'manage_review：改期/重置/移出原因（可选）'
        },
        operation_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: '幂等操作 ID'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: toolAnnotations(false, true, true)
  }
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeOptionalString(value, label, { maxLength = 4000, allowEmpty = false } = {}) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`);
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) throw new Error(`${label} 不能为空字符串`);
  if (trimmed.length > maxLength) throw new Error(`${label} 超过 ${maxLength} 字符上限`);
  return trimmed;
}

function normalizeRequiredString(value, label, maxLength) {
  const next = normalizeOptionalString(value, label, { maxLength });
  if (next === undefined) throw new Error(`${label} 必填`);
  return next;
}

function normalizeOptionalBoolean(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${label} 必须是布尔值`);
  return value;
}

function normalizeInteger(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const numeric =
    typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof numeric !== 'number' || !Number.isSafeInteger(numeric)) {
    throw new Error(`${label} 必须是整数`);
  }
  if (numeric < min || numeric > max) throw new Error(`${label} 超出范围（${min}–${max}）`);
  return numeric;
}

function normalizeOptionalInteger(value, label, options) {
  if (value === undefined || value === null) return undefined;
  return normalizeInteger(value, label, options);
}

function normalizeIdValue(value, label) {
  if (typeof value === 'number') {
    return String(normalizeInteger(value, label, { min: 1 }));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) throw new Error(`${label} 不能为空`);
    if (trimmed.length > 200) throw new Error(`${label} 超过 200 字符上限`);
    return trimmed;
  }
  throw new Error(`${label} 必须是正整数或非空字符串 ID`);
}

function normalizeQuestionId(value, label) {
  return normalizeIdValue(value, label);
}

function appendQuery(route, entries) {
  const search = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) continue;
      search.set(key, trimmed);
    } else {
      search.set(key, String(value));
    }
  }
  const query = search.toString();
  return query ? `${route}?${query}` : route;
}

function normalizeMimeType(value) {
  if (typeof value !== 'string') return '';
  const lowered = value.trim().toLowerCase();
  return lowered === 'image/jpg' ? 'image/jpeg' : lowered;
}

function sniffImageMime(buffer) {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function loadLocalImageFile(rawPath) {
  const resolved = path.resolve(rawPath.trim());
  let initialStat;
  try {
    initialStat = fs.statSync(resolved);
  } catch (error) {
    throw new Error(`无法读取本地图片：${error instanceof Error ? error.message : String(error)}`);
  }
  if (
    !initialStat.isFile() ||
    initialStat.isFIFO() ||
    initialStat.isCharacterDevice() ||
    initialStat.isBlockDevice() ||
    initialStat.isSocket()
  ) {
    throw new Error('file_path 仅允许常规文件（拒绝 FIFO、设备、目录与 socket）');
  }
  if (initialStat.size <= 0) throw new Error('本地图片文件为空');
  if (initialStat.size > MAX_IMAGE_BYTES) {
    throw new Error(`本地图片超过 10 MiB 上限（${initialStat.size} 字节）`);
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags);
  } catch (error) {
    throw new Error(`无法打开本地图片：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.isFIFO() ||
      stat.isCharacterDevice() ||
      stat.isBlockDevice() ||
      stat.isSocket()
    ) {
      throw new Error('file_path 仅允许常规文件（拒绝 FIFO、设备、目录与 socket）');
    }
    if (stat.size <= 0) throw new Error('本地图片文件为空');
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error(`本地图片超过 10 MiB 上限（${stat.size} 字节）`);
    }
    const chunks = [];
    let total = 0;
    let position = 0;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      total += bytesRead;
      if (total > MAX_IMAGE_BYTES) throw new Error('本地图片超过 10 MiB 上限');
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    if (total <= 0) throw new Error('本地图片文件为空');
    const buffer = Buffer.concat(chunks, total);
    const mimeType = sniffImageMime(buffer);
    if (!mimeType) {
      throw new Error('不支持的图片格式：仅允许 PNG / JPEG / WEBP（按文件头校验）');
    }
    return { buffer, mimeType };
  } finally {
    fs.closeSync(fd);
  }
}

function decodeBase64Image(rawBase64, rawMimeType) {
  const declaredMime = normalizeMimeType(rawMimeType);
  if (!IMAGE_MIME_TYPES.includes(declaredMime)) {
    throw new Error('mime_type 仅允许 image/png、image/jpeg 或 image/webp');
  }
  let raw = rawBase64.trim();
  if (!raw) throw new Error('base64_data 不能为空');
  let dataUrlMime = '';
  const dataUrlMatch = /^data:([^;,]+);base64,([\s\S]*)$/i.exec(raw);
  if (dataUrlMatch) {
    dataUrlMime = normalizeMimeType(dataUrlMatch[1]);
    raw = dataUrlMatch[2];
  }
  const compact = raw.replace(/\s+/g, '');
  if (!compact) throw new Error('base64_data 不能为空');
  if (dataUrlMime && dataUrlMime !== declaredMime) {
    throw new Error(
      `base64_data 的 data URL 类型 ${dataUrlMime} 与 mime_type=${declaredMime} 不一致`
    );
  }
  const maxBase64Chars = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4;
  if (compact.length > maxBase64Chars) {
    throw new Error('base64_data 超过 10 MiB 上限');
  }
  if (compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error('base64_data 不是合法的 Base64 字符串');
  }
  const buffer = Buffer.from(compact, 'base64');
  if (buffer.length <= 0) throw new Error('base64_data 解码后为空');
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('base64_data 超过 10 MiB 上限');
  const detected = sniffImageMime(buffer);
  if (!detected) {
    throw new Error('不支持的图片格式：仅允许 PNG / JPEG / WEBP（按文件头校验）');
  }
  if (detected !== declaredMime) {
    throw new Error(`图片实际格式为 ${detected}，与 mime_type=${declaredMime} 不一致`);
  }
  return { buffer, mimeType: detected };
}

function normalizeQuestionItem(raw, index) {
  if (!isPlainObject(raw)) throw new Error(`questions[${index}] 必须是对象`);
  const label = `questions[${index}]`;
  const allowedFields = new Set([
    'id',
    'subject',
    'type',
    'stem',
    'options',
    'answer',
    'analysis',
    'module',
    'chapter',
    'topic',
    'source',
    'source_anchor',
    'sourceAnchor',
    'images',
    'difficulty',
    'status',
    'content_revision',
    'contentRevision',
    'reason'
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedFields.has(key)) throw new Error(`${label} 不支持字段 ${key}`);
  }
  const question = {};
  if (raw.id !== undefined && raw.id !== null) {
    question.id = normalizeQuestionId(raw.id, `${label}.id`);
  }
  for (const key of [
    'subject',
    'type',
    'stem',
    'answer',
    'analysis',
    'module',
    'chapter',
    'topic',
    'source',
    'status'
  ]) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (typeof raw[key] !== 'string') throw new Error(`${label}.${key} 必须是字符串`);
    question[key] = raw[key];
  }
  if (question.type !== undefined && !QUESTION_TYPES.includes(question.type)) {
    throw new Error(`${label}.type 仅允许 ${QUESTION_TYPES.join(' / ')}`);
  }
  if (question.status !== undefined && !QUESTION_STATUSES.includes(question.status)) {
    throw new Error(`${label}.status 仅允许 ${QUESTION_STATUSES.join(' / ')}`);
  }
  if (raw.options !== undefined && raw.options !== null) {
    if (!Array.isArray(raw.options) || raw.options.some((item) => typeof item !== 'string')) {
      throw new Error(`${label}.options 必须是字符串数组`);
    }
    question.options = [...raw.options];
  }
  const sourceAnchor = raw.source_anchor ?? raw.sourceAnchor;
  if (sourceAnchor !== undefined && sourceAnchor !== null) {
    if (!isPlainObject(sourceAnchor)) throw new Error(`${label}.source_anchor 必须是对象`);
    question.sourceAnchor = sourceAnchor;
  }
  if (raw.images !== undefined && raw.images !== null) {
    if (!Array.isArray(raw.images)) throw new Error(`${label}.images 必须是数组`);
    question.images = raw.images.map((item, itemIndex) => {
      if (typeof item !== 'string') {
        throw new Error(`${label}.images[${itemIndex}] 必须是字符串`);
      }
      return item;
    });
  }
  if (raw.difficulty !== undefined && raw.difficulty !== null) {
    question.difficulty = normalizeInteger(raw.difficulty, `${label}.difficulty`, {
      min: 0,
      max: 5
    });
  }
  const contentRevision = raw.content_revision ?? raw.contentRevision;
  if (contentRevision !== undefined && contentRevision !== null) {
    question.contentRevision = normalizeInteger(contentRevision, `${label}.content_revision`, {
      min: 1
    });
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    const normalized = normalizeOptionalString(raw.reason, `${label}.reason`, {
      maxLength: 500
    });
    if (normalized !== undefined) question.reason = normalized;
  }
  return question;
}

function parseQuestionIdList(value, label, { minItems = 1, maxItems } = {}) {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`);
  if (value.length < minItems) throw new Error(`${label} 至少需要 ${minItems} 项`);
  if (maxItems !== undefined && value.length > maxItems) {
    throw new Error(`${label} 最多 ${maxItems} 项`);
  }
  return value.map((item, index) => normalizeQuestionId(item, `${label}[${index}]`));
}

function parseIdList(value, label, { minItems = 1, maxItems = 200 } = {}) {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`);
  if (value.length < minItems) throw new Error(`${label} 至少需要 ${minItems} 项`);
  if (value.length > maxItems) throw new Error(`${label} 最多 ${maxItems} 项`);
  return value.map((item, index) => normalizeIdValue(item, `${label}[${index}]`));
}

function parseBlackboardCards(rawCards, { required, minItems = 0 }) {
  if (rawCards === undefined || rawCards === null) {
    if (required) throw new Error('cards 必填');
    return undefined;
  }
  if (!Array.isArray(rawCards)) throw new Error('cards 必须是数组');
  if (rawCards.length < minItems) throw new Error(`cards 至少需要 ${minItems} 项`);
  if (rawCards.length > MAX_BLACKBOARD_CARDS) {
    throw new Error(`cards 最多 ${MAX_BLACKBOARD_CARDS} 项`);
  }
  const seenQuestionIds = new Set();
  const seenIssueIds = new Set();
  return rawCards.map((raw, index) => {
    const label = `cards[${index}]`;
    if (!isPlainObject(raw)) throw new Error(`${label} 必须是对象`);
    const allowedFields = new Set(['issue_id', 'question_id', 'position', 'compare_note']);
    for (const key of Object.keys(raw)) {
      if (!allowedFields.has(key)) throw new Error(`${label} 不支持字段 ${key}`);
    }
    const issueId =
      raw.issue_id === undefined || raw.issue_id === null
        ? undefined
        : normalizeIdValue(raw.issue_id, `${label}.issue_id`);
    const questionId =
      raw.question_id === undefined || raw.question_id === null
        ? undefined
        : normalizeQuestionId(raw.question_id, `${label}.question_id`);
    if (issueId === undefined && questionId === undefined) {
      throw new Error(`${label} 至少提供 issue_id 或 question_id`);
    }
    if (questionId !== undefined) {
      if (seenQuestionIds.has(questionId)) {
        throw new Error(`cards 中 question_id ${questionId} 重复`);
      }
      seenQuestionIds.add(questionId);
    }
    if (issueId !== undefined) {
      const issueKey = String(issueId);
      if (seenIssueIds.has(issueKey)) throw new Error(`cards 中 issue_id ${issueKey} 重复`);
      seenIssueIds.add(issueKey);
    }
    const position =
      raw.position === undefined || raw.position === null
        ? undefined
        : normalizeInteger(raw.position, `${label}.position`, { min: 0 });
    const compareNote = normalizeOptionalString(raw.compare_note, `${label}.compare_note`, {
      maxLength: 2000,
      allowEmpty: true
    });
    return {
      ...(issueId !== undefined ? { issueId } : {}),
      ...(questionId !== undefined ? { questionId } : {}),
      ...(position !== undefined ? { position } : {}),
      ...(compareNote ? { compareNote } : {}),
      pinnedBy: 'agent'
    };
  });
}

function normalizeStudySetMembers(rawMembers) {
  if (!Array.isArray(rawMembers)) throw new Error('members 必须是数组');
  if (rawMembers.length > MAX_STUDY_SET_MEMBERS) {
    throw new Error(`members 最多 ${MAX_STUDY_SET_MEMBERS} 题`);
  }
  const seen = new Set();
  return rawMembers.map((raw, index) => {
    const label = `members[${index}]`;
    if (!isPlainObject(raw)) throw new Error(`${label} 必须是对象`);
    const allowedFields = new Set(['question_id', 'position', 'reason']);
    for (const key of Object.keys(raw)) {
      if (!allowedFields.has(key)) throw new Error(`${label} 不支持字段 ${key}`);
    }
    const questionId = normalizeQuestionId(raw.question_id, `${label}.question_id`);
    if (seen.has(questionId)) throw new Error(`members 中 question_id ${questionId} 重复`);
    seen.add(questionId);
    const position =
      raw.position === undefined || raw.position === null
        ? index + 1
        : normalizeInteger(raw.position, `${label}.position`, { min: 0 });
    const reason = normalizeOptionalString(raw.reason, `${label}.reason`, {
      maxLength: 500,
      allowEmpty: true
    });
    return {
      questionId,
      position,
      ...(reason ? { reason } : {})
    };
  });
}

async function dispatchPracticeTool(name, args, requestJson) {
  if (name === 'practice_overview') {
    const includeAnalytics = normalizeOptionalBoolean(args.include_analytics, 'include_analytics');
    const days = normalizeOptionalInteger(args.days, 'days', { min: 1, max: 365 });
    const overview = await requestJson('GET', `${API_PREFIX}/overview`);
    if (includeAnalytics !== true) return overview;
    const since =
      days !== undefined ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined;
    const analytics = await requestJson(
      'GET',
      appendQuery(`${API_PREFIX}/analytics`, [['since', since]])
    );
    return isPlainObject(overview) ? { ...overview, analytics } : { overview, analytics };
  }

  if (name === 'practice_upload_image') {
    const hasFile = args.file_path !== undefined && args.file_path !== null;
    const hasBase64 = args.base64_data !== undefined && args.base64_data !== null;
    if (hasFile && hasBase64) throw new Error('file_path 与 base64_data 只能二选一');
    if (!hasFile && !hasBase64) {
      throw new Error('必须提供 file_path，或同时提供 base64_data 与 mime_type');
    }
    const declaredMime =
      args.mime_type === undefined || args.mime_type === null
        ? undefined
        : normalizeMimeType(args.mime_type);
    if (declaredMime !== undefined && !IMAGE_MIME_TYPES.includes(declaredMime)) {
      throw new Error('mime_type 仅允许 image/png、image/jpeg 或 image/webp');
    }
    let image;
    if (hasFile) {
      const filePath = normalizeOptionalString(args.file_path, 'file_path', {
        maxLength: 4096
      });
      if (filePath === undefined) throw new Error('file_path 必填');
      image = loadLocalImageFile(filePath);
      if (declaredMime !== undefined && declaredMime !== image.mimeType) {
        throw new Error(`mime_type=${declaredMime} 与本地文件实际格式 ${image.mimeType} 不一致`);
      }
    } else {
      if (declaredMime === undefined) {
        throw new Error('使用 base64_data 时必须提供 mime_type');
      }
      if (typeof args.base64_data !== 'string') throw new Error('base64_data 必须是字符串');
      if (args.base64_data.length > MAX_BASE64_RAW_CHARS) {
        throw new Error('base64_data 超过 10 MiB 上限');
      }
      if (!args.base64_data.trim()) throw new Error('base64_data 不能为空字符串');
      image = decodeBase64Image(args.base64_data, declaredMime);
    }
    return requestJson('POST', `${API_PREFIX}/images`, {
      mimeType: image.mimeType,
      imageBase64: image.buffer.toString('base64')
    });
  }

  if (name === 'practice_save_questions') {
    if (!Array.isArray(args.questions)) throw new Error('questions 必须是数组');
    if (args.questions.length === 0) throw new Error('questions 不能为空');
    if (args.questions.length > MAX_SAVE_QUESTIONS) {
      throw new Error(`questions 单批最多 ${MAX_SAVE_QUESTIONS} 题`);
    }
    const dryRun = normalizeOptionalBoolean(args.dry_run, 'dry_run');
    const operationId = normalizeOptionalString(args.operation_id, 'operation_id', {
      maxLength: 128
    });
    const questions = args.questions.map((item, index) => normalizeQuestionItem(item, index));
    return requestJson('POST', `${API_PREFIX}/questions/save`, {
      questions,
      ...(dryRun === true ? { dryRun: true } : {}),
      ...(operationId ? { operationId } : {})
    });
  }

  if (name === 'practice_find_questions') {
    const mistakes = normalizeOptionalBoolean(args.mistakes, 'mistakes');
    const page = normalizeOptionalInteger(args.page, 'page', { min: 1 });
    const pageSize = normalizeOptionalInteger(args.page_size, 'page_size', { min: 1, max: 200 });
    const type = normalizeOptionalString(args.type, 'type', { maxLength: 20 });
    const status = normalizeOptionalString(args.status, 'status', { maxLength: 20 });
    if (type !== undefined && !QUESTION_TYPES.includes(type)) {
      throw new Error(`type 仅允许 ${QUESTION_TYPES.join(' / ')}`);
    }
    if (status !== undefined && !QUESTION_STATUSES.includes(status)) {
      throw new Error(`status 仅允许 ${QUESTION_STATUSES.join(' / ')}`);
    }
    const route = appendQuery(`${API_PREFIX}/questions`, [
      ['subject', normalizeOptionalString(args.subject, 'subject', { maxLength: 200 })],
      ['module', normalizeOptionalString(args.module, 'module', { maxLength: 200 })],
      ['chapter', normalizeOptionalString(args.chapter, 'chapter', { maxLength: 200 })],
      ['topic', normalizeOptionalString(args.topic, 'topic', { maxLength: 200 })],
      ['type', type],
      ['status', status],
      ['tag', normalizeOptionalString(args.tag, 'tag', { maxLength: 200 })],
      ['mistakes', mistakes === true ? '1' : undefined],
      [
        'studySetId',
        args.study_set_id === undefined || args.study_set_id === null
          ? undefined
          : normalizeIdValue(args.study_set_id, 'study_set_id')
      ],
      ['q', normalizeOptionalString(args.q, 'q', { maxLength: 500 })],
      ['page', page],
      ['pageSize', pageSize]
    ]);
    return requestJson('GET', route);
  }

  if (name === 'practice_get_question_context') {
    const ids = [];
    if (args.question_id !== undefined && args.question_id !== null) {
      ids.push(normalizeQuestionId(args.question_id, 'question_id'));
    }
    if (args.question_ids !== undefined && args.question_ids !== null) {
      ids.push(
        ...parseQuestionIdList(args.question_ids, 'question_ids', {
          minItems: 1,
          maxItems: MAX_CONTEXT_QUESTIONS
        })
      );
    }
    if (ids.length === 0) throw new Error('必须提供 question_id 或 question_ids');
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length > MAX_CONTEXT_QUESTIONS) {
      throw new Error(`单次上下文最多 ${MAX_CONTEXT_QUESTIONS} 题`);
    }
    const attemptLimit = normalizeOptionalInteger(args.attempt_limit, 'attempt_limit', {
      min: 1,
      max: 20
    });
    return requestJson('POST', `${API_PREFIX}/questions/context`, {
      questionIds: uniqueIds,
      ...(attemptLimit !== undefined ? { attemptLimit } : {})
    });
  }

  if (name === 'practice_get_paper') {
    const paperId = normalizeIdValue(args.paper_id, 'paper_id');
    const includeAnswers = normalizeOptionalBoolean(args.include_answers, 'include_answers');
    const route = appendQuery(`${API_PREFIX}/papers/${encodeURIComponent(String(paperId))}`, [
      ['includeAnswers', includeAnswers === undefined ? undefined : includeAnswers ? '1' : '0']
    ]);
    return requestJson('GET', route);
  }

  if (name === 'practice_get_grading_queue') {
    return requestJson('GET', `${API_PREFIX}/grading-queue`);
  }

  if (name === 'practice_record_results') {
    const paperId = normalizeIdValue(args.paper_id, 'paper_id');
    if (!Array.isArray(args.results)) throw new Error('results 必须是数组');
    if (args.results.length === 0) throw new Error('results 不能为空');
    if (args.results.length > MAX_BATCH_RESULTS) {
      throw new Error(`results 单批最多 ${MAX_BATCH_RESULTS} 条`);
    }
    const seen = new Set();
    const results = args.results.map((raw, index) => {
      const label = `results[${index}]`;
      if (!isPlainObject(raw)) throw new Error(`${label} 必须是对象`);
      const allowedFields = new Set(['question_id', 'effective_verdict', 'grading_comment']);
      for (const key of Object.keys(raw)) {
        if (!allowedFields.has(key)) throw new Error(`${label} 不支持字段 ${key}`);
      }
      const questionId = normalizeQuestionId(raw.question_id, `${label}.question_id`);
      if (seen.has(questionId)) throw new Error(`results 中 question_id ${questionId} 重复`);
      seen.add(questionId);
      const verdict = normalizeOptionalString(raw.effective_verdict, `${label}.effective_verdict`, {
        maxLength: 20
      });
      if (verdict === undefined || !RETURN_VERDICTS.includes(verdict)) {
        throw new Error(`${label}.effective_verdict 仅允许 ${RETURN_VERDICTS.join(' / ')}`);
      }
      const comment = normalizeOptionalString(raw.grading_comment, `${label}.grading_comment`, {
        maxLength: 4000,
        allowEmpty: true
      });
      return {
        questionId,
        result: verdict,
        ...(comment ? { comment } : {})
      };
    });
    const operationId = normalizeOptionalString(args.operation_id, 'operation_id', {
      maxLength: 128
    });
    return requestJson(
      'POST',
      `${API_PREFIX}/papers/${encodeURIComponent(String(paperId))}/results`,
      {
        results,
        ...(operationId ? { operationId } : {})
      }
    );
  }

  if (name === 'practice_correct_attempt') {
    const paperId = normalizeIdValue(args.paper_id, 'paper_id');
    const questionId = normalizeQuestionId(args.question_id, 'question_id');
    const expectedResult = normalizeOptionalString(args.expected_result, 'expected_result', {
      maxLength: 20
    });
    const correctedResult = normalizeOptionalString(args.corrected_result, 'corrected_result', {
      maxLength: 20
    });
    if (expectedResult === undefined || !CORRECTION_VERDICTS.includes(expectedResult)) {
      throw new Error(`expected_result 仅允许 ${CORRECTION_VERDICTS.join(' / ')}`);
    }
    if (correctedResult === undefined || !CORRECTION_VERDICTS.includes(correctedResult)) {
      throw new Error(`corrected_result 仅允许 ${CORRECTION_VERDICTS.join(' / ')}`);
    }
    const reason = normalizeRequiredString(args.reason, 'reason', 2000);
    const operator =
      args.operator === undefined || args.operator === null ? 'agent' : args.operator;
    if (operator !== 'agent' && operator !== 'user') {
      throw new Error('operator 仅允许 agent 或 user');
    }
    const operationId = normalizeOptionalString(args.operation_id, 'operation_id', {
      maxLength: 128
    });
    return requestJson(
      'POST',
      `${API_PREFIX}/papers/${encodeURIComponent(String(paperId))}/corrections`,
      {
        questionId,
        expectedResult,
        correctedResult,
        reason,
        operator,
        ...(operationId ? { operationId } : {})
      }
    );
  }

  if (name === 'practice_list_issues') {
    const status = normalizeOptionalString(args.status, 'status', { maxLength: 20 });
    if (status !== undefined && !ISSUE_STATUSES.includes(status)) {
      throw new Error(`status 仅允许 ${ISSUE_STATUSES.join(' / ')}`);
    }
    const page = normalizeOptionalInteger(args.page, 'page', { min: 1 });
    const pageSize = normalizeOptionalInteger(args.page_size, 'page_size', { min: 1, max: 200 });
    const route = appendQuery(`${API_PREFIX}/issues`, [
      ['status', status],
      ['subject', normalizeOptionalString(args.subject, 'subject', { maxLength: 200 })],
      ['tag', normalizeOptionalString(args.tag, 'tag', { maxLength: 200 })],
      [
        'paperId',
        args.paper_id === undefined || args.paper_id === null
          ? undefined
          : normalizeIdValue(args.paper_id, 'paper_id')
      ],
      ['questionId', args.question_id == null ? undefined : normalizeIdValue(args.question_id, 'question_id')],
      ['hasNote', args.has_note == null ? undefined : normalizeOptionalBoolean(args.has_note, 'has_note') ? '1' : '0'],
      ['page', page],
      ['pageSize', pageSize]
    ]);
    return requestJson('GET', route);
  }

  if (name === 'practice_manage_issue') {
    const operationId = normalizeOptionalString(args.operation_id, 'operation_id', {
      maxLength: 128
    });
    const hasIssueId = args.issue_id !== undefined && args.issue_id !== null;
    if (hasIssueId) {
      const issueId = normalizeIdValue(args.issue_id, 'issue_id');
      const expectedVersion = normalizeOptionalInteger(args.expected_version, 'expected_version', {
        min: 1
      });
      if (expectedVersion === undefined) {
        throw new Error('更新疑问（传 issue_id）时必须提供 expected_version 做 CAS');
      }
      for (const field of [
        'question_id',
        'paper_id',
        'question_text',
        'quote_text',
        'source_kind'
      ]) {
        if (args[field] !== undefined && args[field] !== null) {
          throw new Error(`更新疑问（传 issue_id）时不要传 ${field}`);
        }
      }
      const body = normalizeOptionalString(args.body, 'body', { maxLength: 8000 });
      const status = normalizeOptionalString(args.status, 'status', { maxLength: 20 });
      if (status !== undefined && !ISSUE_STATUSES.includes(status)) {
        throw new Error(`status 仅允许 ${ISSUE_STATUSES.join(' / ')}`);
      }
      if (body === undefined && status === undefined) {
        throw new Error('更新疑问至少需要 body（追加 Agent 解答）或 status');
      }
      return requestJson('POST', `${API_PREFIX}/issues/${encodeURIComponent(String(issueId))}`, {
        ...(body !== undefined ? { body, actor: 'agent' } : {}),
        ...(status !== undefined ? { status } : {}),
        expectedVersion,
        ...(operationId ? { operationId } : {})
      });
    }
    if (args.expected_version !== undefined && args.expected_version !== null) {
      throw new Error('创建疑问时不要传 expected_version');
    }
    if (args.status !== undefined && args.status !== null) {
      throw new Error('创建疑问时不要传 status；新疑问默认 pending');
    }
    if (args.body !== undefined && args.body !== null) {
      throw new Error('创建疑问时不要传 body；请先用 issue_id 更新疑问追加 Agent 回复');
    }
    const questionId = normalizeQuestionId(args.question_id, 'question_id');
    const paperId =
      args.paper_id === undefined || args.paper_id === null
        ? undefined
        : normalizeIdValue(args.paper_id, 'paper_id');
    const questionText = normalizeOptionalString(args.question_text, 'question_text', {
      maxLength: 8000
    });
    const quoteText = normalizeOptionalString(args.quote_text, 'quote_text', { maxLength: 4000 });
    const sourceKind =
      args.source_kind === undefined || args.source_kind === null ? 'agent' : args.source_kind;
    if (!ISSUE_SOURCE_KINDS.includes(sourceKind)) {
      throw new Error(`source_kind 仅允许 ${ISSUE_SOURCE_KINDS.join(' / ')}`);
    }
    return requestJson('POST', `${API_PREFIX}/issues`, {
      questionId,
      ...(paperId !== undefined ? { paperId } : {}),
      ...(questionText !== undefined ? { questionText } : {}),
      ...(quoteText !== undefined ? { quoteText } : {}),
      sourceKind,
      ...(operationId ? { operationId } : {})
    });
  }

  if (name === 'practice_get_blackboard') {
    const batchId = args.batch_id == null ? undefined : normalizeIdValue(args.batch_id, 'batch_id');
    return requestJson('GET', appendQuery(`${API_PREFIX}/blackboard`, [['batchId', batchId]]));
  }

  if (name === 'practice_manage_blackboard') {
    const action = normalizeOptionalString(args.action, 'action', { maxLength: 40 });
    if (!BLACKBOARD_ACTIONS.includes(action)) {
      throw new Error(`action 仅允许 ${BLACKBOARD_ACTIONS.join(' / ')}`);
    }
    const operationId = normalizeOptionalString(args.operation_id, 'operation_id', {
      maxLength: 128
    });
    const expectedVersion = normalizeOptionalInteger(args.expected_version, 'expected_version', {
      min: 1
    });
    const opSuffix = operationId ? { operationId } : {};
    if (action === 'create_batch') {
      if (args.batch_id !== undefined && args.batch_id !== null) {
        throw new Error('create_batch 不需要 batch_id');
      }
      const title = normalizeRequiredString(args.title, 'title', 200);
      const summary =
        args.summary === undefined || args.summary === null
          ? undefined
          : normalizeOptionalString(args.summary, 'summary', {
              maxLength: 4000,
              allowEmpty: true
            });
      const category =
        args.category === undefined || args.category === null
          ? undefined
          : normalizeOptionalString(args.category, 'category', {
              maxLength: 100,
              allowEmpty: true
            });
      const sortOrder = normalizeOptionalInteger(args.sort_order, 'sort_order', {
        min: 0,
        max: 1000000
      });
      const cards = parseBlackboardCards(args.cards, { required: false, minItems: 0 });
      return requestJson('POST', `${API_PREFIX}/blackboard/manage`, {
        action,
        title,
        ...(summary !== undefined ? { summary } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(sortOrder !== undefined ? { sortOrder } : {}),
        ...(cards?.length ? { items: cards } : {}),
        createdBy: 'agent',
        ...opSuffix
      });
    }
    const batchId = normalizeIdValue(args.batch_id, 'batch_id');
    if (action === 'update_batch') {
      const hasTitle = args.title !== undefined && args.title !== null;
      const hasSummary = args.summary !== undefined && args.summary !== null;
      const hasCategory = args.category !== undefined && args.category !== null;
      const hasSortOrder = args.sort_order !== undefined && args.sort_order !== null;
      if (!hasTitle && !hasSummary && !hasCategory && !hasSortOrder) {
        throw new Error('update_batch 至少需要 title、summary、category 或 sort_order 之一');
      }
      const title = hasTitle ? normalizeRequiredString(args.title, 'title', 200) : undefined;
      const summary = hasSummary
        ? normalizeOptionalString(args.summary, 'summary', { maxLength: 4000, allowEmpty: true })
        : undefined;
      const category = hasCategory
        ? normalizeOptionalString(args.category, 'category', { maxLength: 100, allowEmpty: true })
        : undefined;
      const sortOrder = hasSortOrder
        ? normalizeInteger(args.sort_order, 'sort_order', { min: 0, max: 1000000 })
        : undefined;
      return requestJson('POST', `${API_PREFIX}/blackboard/manage`, {
        action,
        batchId,
        ...(title !== undefined ? { title } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(sortOrder !== undefined ? { sortOrder } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...opSuffix
      });
    }
    if (action === 'archive_batch') {
      return requestJson('POST', `${API_PREFIX}/blackboard/manage`, {
        action,
        batchId,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...opSuffix
      });
    }
    if (action === 'pin') {
      const cards = parseBlackboardCards(args.cards, { required: true, minItems: 1 });
      return requestJson('POST', `${API_PREFIX}/blackboard/manage`, {
        action,
        batchId,
        items: cards,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...opSuffix
      });
    }
    if (action === 'unpin' || action === 'resolve_cards') {
      const cardIds =
        args.card_ids === undefined || args.card_ids === null
          ? undefined
          : parseIdList(args.card_ids, 'card_ids', { maxItems: MAX_BLACKBOARD_CARDS });
      const questionIds =
        args.question_ids === undefined || args.question_ids === null
          ? undefined
          : parseQuestionIdList(args.question_ids, 'question_ids', {
              maxItems: MAX_BLACKBOARD_CARDS
            });
      const issueIds =
        args.issue_ids === undefined || args.issue_ids === null
          ? undefined
          : parseIdList(args.issue_ids, 'issue_ids', { maxItems: MAX_BLACKBOARD_CARDS });
      if (cardIds === undefined && questionIds === undefined && issueIds === undefined) {
        throw new Error(`${action} 需要 card_ids、question_ids 或 issue_ids 至少一项`);
      }
      return requestJson('POST', `${API_PREFIX}/blackboard/manage`, {
        action,
        batchId,
        ...(cardIds !== undefined ? { cardIds } : {}),
        ...(questionIds !== undefined ? { questionIds } : {}),
        ...(issueIds !== undefined ? { issueIds } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...opSuffix
      });
    }
    if (action === 'clear_resolved') {
      return requestJson('POST', `${API_PREFIX}/blackboard/manage`, {
        action,
        batchId,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...opSuffix
      });
    }
    if (action === 'reorder') {
      if (args.card_ids === undefined || args.card_ids === null) {
        throw new Error('reorder 必须提供按目标顺序排列的 card_ids');
      }
      const cardIds = parseIdList(args.card_ids, 'card_ids', {
        maxItems: MAX_BLACKBOARD_CARDS
      });
      if (new Set(cardIds.map(String)).size !== cardIds.length) {
        throw new Error('reorder 的 card_ids 不可重复');
      }
      return requestJson('POST', `${API_PREFIX}/blackboard/manage`, {
        action,
        batchId,
        cardIds,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...opSuffix
      });
    }
    throw new Error(`未实现的 action：${action}`);
  }

  if (name === 'practice_manage_organization') {
    const action = normalizeOptionalString(args.action, 'action', { maxLength: 40 });
    if (!ORGANIZATION_ACTIONS.includes(action)) {
      throw new Error(`action 仅允许 ${ORGANIZATION_ACTIONS.join(' / ')}`);
    }
    const operationId = normalizeOptionalString(args.operation_id, 'operation_id', {
      maxLength: 128
    });
    const opSuffix = operationId ? { operationId } : {};
    if (action === 'list_tags') {
      return requestJson('GET', `${API_PREFIX}/tags`);
    }
    if (action === 'save_tag') {
      const tagId =
        args.tag_id === undefined || args.tag_id === null
          ? undefined
          : normalizeIdValue(args.tag_id, 'tag_id');
      const key = normalizeOptionalString(args.key, 'key', { maxLength: 48 });
      const label = normalizeOptionalString(args.label, 'label', { maxLength: 40 });
      const color = normalizeOptionalString(args.color, 'color', {
        maxLength: 16,
        allowEmpty: true
      });
      const shortcut = normalizeOptionalString(args.shortcut, 'shortcut', {
        maxLength: 12,
        allowEmpty: true
      });
      const archived = normalizeOptionalBoolean(args.archived, 'archived');
      const isUpdate = tagId !== undefined;
      if (isUpdate) {
        if (
          label === undefined &&
          color === undefined &&
          shortcut === undefined &&
          archived === undefined
        ) {
          throw new Error('save_tag 更新时必须提供 label、color、shortcut 或 archived 之一');
        }
      } else {
        if (key === undefined && label === undefined) {
          throw new Error('save_tag 创建自定义标签时 key 与 label 必填');
        }
        if (key === undefined) throw new Error('save_tag 创建自定义标签时 key 必填');
        if (label === undefined) throw new Error('save_tag 创建自定义标签时 label 必填');
      }
      return requestJson('POST', `${API_PREFIX}/tags`, {
        ...(tagId !== undefined ? { id: tagId } : {}),
        ...(key !== undefined ? { key } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(color ? { color } : {}),
        ...(shortcut !== undefined ? { shortcut } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...opSuffix
      });
    }
    if (action === 'list_study_sets') {
      return requestJson('GET', `${API_PREFIX}/study-sets`);
    }
    if (action === 'save_study_set') {
      const studySetId =
        args.study_set_id === undefined || args.study_set_id === null
          ? undefined
          : normalizeIdValue(args.study_set_id, 'study_set_id');
      const title = normalizeOptionalString(args.title, 'title', { maxLength: 200 });
      const slug = normalizeOptionalString(args.slug, 'slug', { maxLength: 80 });
      const description = normalizeOptionalString(args.description, 'description', {
        maxLength: 2000,
        allowEmpty: true
      });
      const archived = normalizeOptionalBoolean(args.archived, 'archived');
      const version = normalizeOptionalInteger(args.version, 'version', { min: 1 });
      const members =
        args.members === undefined || args.members === null
          ? undefined
          : normalizeStudySetMembers(args.members);
      const orderedMembers =
        members === undefined
          ? undefined
          : [...members]
              .sort((left, right) => left.position - right.position)
              .map((member) => ({
                questionId: member.questionId,
                ...(member.reason ? { reason: member.reason } : {})
              }));
      if (studySetId !== undefined) {
        if (
          title === undefined &&
          slug === undefined &&
          description === undefined &&
          archived === undefined &&
          members === undefined
        ) {
          throw new Error(
            'save_study_set 更新时至少提供 title、slug、description、archived 或 members 之一'
          );
        }
      } else if (title === undefined) {
        throw new Error('save_study_set 创建专题时 title 必填');
      }
      return requestJson('POST', `${API_PREFIX}/study-sets`, {
        ...(studySetId !== undefined ? { id: studySetId } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(slug !== undefined ? { slug } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(version !== undefined ? { expectedVersion: version } : {}),
        ...(orderedMembers !== undefined ? { members: orderedMembers } : {}),
        ...opSuffix
      });
    }
    if (action === 'manage_review') {
      const reviewAction = normalizeOptionalString(args.review_action, 'review_action', {
        maxLength: 20
      });
      if (reviewAction === undefined || !REVIEW_ACTIONS.includes(reviewAction)) {
        throw new Error(`review_action 仅允许 ${REVIEW_ACTIONS.join(' / ')}`);
      }
      const questionId = normalizeQuestionId(args.question_id, 'question_id');
      let dueAt;
      if (reviewAction === 'reschedule') {
        if (args.due_at === undefined || args.due_at === null) {
          throw new Error('review_action=reschedule 必须提供 due_at');
        }
        dueAt = normalizeRequiredString(args.due_at, 'due_at', 100);
      } else if (args.due_at !== undefined && args.due_at !== null) {
        throw new Error('仅 review_action=reschedule 可传 due_at');
      }
      const reason = normalizeOptionalString(args.reason, 'reason', { maxLength: 500 });
      return requestJson('POST', `${API_PREFIX}/reviews/manage`, {
        questionId,
        action: reviewAction,
        ...(dueAt !== undefined ? { dueAt } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...opSuffix
      });
    }
    throw new Error(`未实现的 action：${action}`);
  }

  throw new Error(`未实现的错题工具：${name}`);
}

function textResult(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data
  };
}

function errorResult(error) {
  const transport = classifyMcpTransportError(error);
  if (transport) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(transport, null, 2) }],
      structuredContent: transport
    };
  }
  const payload =
    error && typeof error === 'object' && 'payload' in error ? asPlainObject(error.payload) : null;
  const nested = payload && isPlainObject(payload.error) ? asPlainObject(payload.error) : null;
  const flatPayload = payload
    ? nested
      ? {
          ...payload,
          ...nested,
          error: typeof nested.message === 'string' ? nested.message : undefined
        }
      : payload
    : null;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : isPlainObject(error) && typeof error.message === 'string'
          ? error.message
          : String(error);
  const status =
    error && typeof error === 'object' && typeof error.status === 'number'
      ? error.status
      : flatPayload && typeof flatPayload.status === 'number'
        ? flatPayload.status
        : undefined;
  const code =
    error && typeof error === 'object' && typeof error.code === 'string'
      ? error.code
      : flatPayload && typeof flatPayload.code === 'string'
        ? flatPayload.code
        : undefined;
  const structured = {
    ...(flatPayload ?? {}),
    ok: false,
    error: nested && typeof nested.message === 'string' && !message ? nested.message : message,
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {})
  };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
    structuredContent: structured
  };
}

function asPlainObject(value) {
  return isPlainObject(value) ? value : null;
}

export function isPracticeMcpTool(name) {
  return typeof name === 'string' && PRACTICE_MCP_TOOL_NAME_SET.has(name);
}

function normalizePracticeResponse(value) {
  if (isPlainObject(value) && value.ok === true && isPlainObject(value.data)) {
    return { ...value.data, ok: true };
  }
  return value;
}

export async function handlePracticeMcpTool(name, rawArgs, context = {}) {
  const args = isPlainObject(rawArgs) ? rawArgs : {};
  try {
    if (!isPracticeMcpTool(name)) {
      throw new Error(
        `未知错题工具：${String(name)}（可用：${PRACTICE_MCP_TOOL_NAMES.join(', ')}）`
      );
    }
    const rawRequestJson =
      context && typeof context === 'object' && typeof context.requestJson === 'function'
        ? context.requestJson
        : null;
    if (!rawRequestJson) throw new Error('handlePracticeMcpTool 需要注入 { requestJson }');
    const requestJson = async (method, route, body) =>
      normalizePracticeResponse(await rawRequestJson(method, route, body));
    const data = await dispatchPracticeTool(name, args, requestJson);
    if (isPlainObject(data) && data.ok === false) {
      const error = new Error(
        typeof data.error === 'string'
          ? data.error
          : isPlainObject(data.error) && typeof data.error.message === 'string'
            ? data.error.message
            : 'StudyDesk 返回 ok=false'
      );
      error.payload = data;
      if (typeof data.status === 'number') error.status = data.status;
      if (typeof data.code === 'string') error.code = data.code;
      throw error;
    }
    return textResult(data);
  } catch (error) {
    return errorResult(error);
  }
}
