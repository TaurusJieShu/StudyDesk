import { classifyMcpTransportError } from './mcp-transport-error.mjs';

const string = { type: 'string', minLength: 1 };
const nullableString = { anyOf: [string, { type: 'null' }] };
const order = { type: 'integer', minimum: 0 };
const itemProperties = {
  id: string,
  kind: { type: 'string', enum: ['web_video', 'todo'] },
  title: string,
  source_url: string,
  project_id: nullableString,
  sort_order: order,
  due_date: nullableString
};
const definitions = [
  [
    'desk_list_projects',
    'projects/list',
    '列出案头项目，可包含已归档项目。',
    { include_archived: { type: 'boolean', default: false } },
    [],
    true,
    true
  ],
  [
    'desk_upsert_project',
    'projects/upsert',
    '新增或更新项目；省略 id 时创建。',
    {
      id: string,
      name: string,
      goal: nullableString,
      color: nullableString,
      start_date: nullableString,
      target_date: nullableString,
      sort_order: order
    },
    ['name'],
    false,
    false
  ],
  [
    'desk_list_items',
    'items/list',
    '列出案头条目；project_id 为 null 表示未归类，省略表示全部；hidden 默认为 false，null 表示全部。',
    {
      project_id: nullableString,
      kind: { type: 'string', enum: ['web_video', 'local_video', 'todo'] },
      hidden: { type: ['boolean', 'null'], default: false },
      completed: { type: 'boolean' }
    },
    [],
    true,
    true
  ],
  [
    'desk_upsert_items',
    'items/upsert',
    '批量新增或更新条目，最多 200 条；网页视频需 source_url，待办需 title。',
    {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 200,
        items: {
          type: 'object',
          properties: itemProperties,
          required: ['kind'],
          additionalProperties: false
        }
      }
    },
    ['items'],
    false,
    false
  ],
  [
    'desk_reorder_items',
    'items/reorder',
    '按给定顺序重排可见条目，ID 不可重复。',
    { item_ids: { type: 'array', minItems: 1, uniqueItems: true, items: string } },
    ['item_ids'],
    false,
    true
  ],
  [
    'desk_update_item',
    'items/update',
    '更新指定条目的显式字段；todo_done_at 为 ISO 时间或 null。',
    {
      id: string,
      title: string,
      project_id: nullableString,
      due_date: nullableString,
      todo_done_at: nullableString,
      sort_order: order,
      hidden: { type: 'boolean' }
    },
    ['id'],
    false,
    true
  ]
];
export const DESK_MCP_TOOL_NAMES = Object.freeze(definitions.map(([name]) => name));
export const DESK_MCP_GUIDE_SECTION = `### 案头项目和条目（desk_*）
- 使用 \`desk_list_projects\` 和 \`desk_list_items\` 查询项目与条目；条目查询的 project_id=null 表示未归类，hidden=null 包含隐藏条目。
- 使用 \`desk_upsert_project\` 新建或更新项目，\`desk_upsert_items\` 批量录入网页视频和待办（每批最多 200 条）；创建操作不可盲目重试。
- 使用 \`desk_reorder_items\` 调整顺序，\`desk_update_item\` 修改标题、归属、日期、完成或隐藏状态。所有接口仅连接本机 receiver。`;
export const DESK_MCP_TOOLS = Object.freeze(
  definitions.map(([name, , description, properties, required, readOnlyHint, idempotentHint]) => ({
    name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false
    },
    annotations: { readOnlyHint, idempotentHint, destructiveHint: false, openWorldHint: false }
  }))
);
export function isDeskMcpTool(name) {
  return DESK_MCP_TOOL_NAMES.includes(name);
}
export async function handleDeskMcpTool(name, args, { requestJson }) {
  try {
    const entry = definitions.find(([candidate]) => candidate === name);
    if (!entry) throw new Error('未知案头工具');
    const data = await requestJson('POST', `/api/desk/${entry[1]}`, args ?? {});
    if (data?.ok === false) {
      const error = new Error(data.error || '案头请求失败');
      error.payload = data;
      throw error;
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data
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
    const data = {
      ok: false,
      error: error?.message || '案头请求失败',
      ...(error?.code || error?.payload?.code ? { code: error.code || error.payload.code } : {}),
      ...(error?.status ? { status: error.status } : {})
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data
    };
  }
}
