/** Adapter inputs use camelCase; results are envelopes with ok and the named payload. */
type RecordValue = Record<string, unknown>;
type DeskResult = RecordValue | Promise<RecordValue>;
type DeskKind = 'web_video' | 'local_video' | 'todo';
type DeskItemInput = {
  id?: string;
  kind: 'web_video' | 'todo';
  title?: string;
  sourceUrl?: string;
  projectId?: string | null;
  sortOrder?: number;
  dueDate?: string | null;
};
export interface ReceiverDeskApi {
  /** Returns { ok, projects }. */
  listProjects(input: { includeArchived: boolean }): DeskResult;
  /** Returns { ok, project }. */
  upsertProject(input: {
    id?: string;
    name: string;
    goal?: string | null;
    color?: string | null;
    startDate?: string | null;
    targetDate?: string | null;
    sortOrder?: number;
  }): DeskResult;
  /** Returns { ok, items }; undefined projectId means all, null means uncategorized. */
  listItems(input: {
    projectId?: string | null;
    kind?: DeskKind;
    hidden: boolean | null;
    completed?: boolean;
  }): DeskResult;
  /** Returns { ok, results, createdProjectId? }. */
  upsertItems(input: { items: DeskItemInput[] }): DeskResult;
  /** Returns { ok, itemIds }. */
  reorderItems(input: { itemIds: string[] }): DeskResult;
  /** Returns { ok, item }. */
  updateItem(input: {
    id: string;
    title?: string;
    projectId?: string | null;
    dueDate?: string | null;
    todoDoneAt?: string | null;
    sortOrder?: number;
    hidden?: boolean;
  }): DeskResult;
}

const routes = {
  'projects/list': 'listProjects',
  'projects/upsert': 'upsertProject',
  'items/list': 'listItems',
  'items/upsert': 'upsertItems',
  'items/reorder': 'reorderItems',
  'items/update': 'updateItem'
} as const;
type Route = keyof typeof routes;
const fields: Record<Route, Record<string, string>> = {
  'projects/list': { include_archived: 'boolean' },
  'projects/upsert': {
    id: 'string',
    name: 'string',
    goal: 'nullableString',
    color: 'nullableString',
    start_date: 'nullableString',
    target_date: 'nullableString',
    sort_order: 'order'
  },
  'items/list': {
    project_id: 'nullableString',
    kind: 'kind',
    hidden: 'nullableBoolean',
    completed: 'boolean'
  },
  'items/upsert': { items: 'items' },
  'items/reorder': { item_ids: 'ids' },
  'items/update': {
    id: 'string',
    title: 'string',
    project_id: 'nullableString',
    due_date: 'nullableString',
    todo_done_at: 'nullableString',
    sort_order: 'order',
    hidden: 'boolean'
  }
};
const itemFields: Record<string, string> = {
  id: 'string',
  kind: 'writeKind',
  title: 'string',
  source_url: 'string',
  project_id: 'nullableString',
  sort_order: 'order',
  due_date: 'nullableString'
};
const camel = (key: string): string => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const object = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function valid(value: unknown, type: string): boolean {
  if (type === 'string')
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 8192;
  if (type === 'nullableString') return value === null || valid(value, 'string');
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'nullableBoolean') return value === null || typeof value === 'boolean';
  if (type === 'order') return Number.isSafeInteger(value) && (value as number) >= 0;
  if (type === 'kind') return ['web_video', 'local_video', 'todo'].includes(value as string);
  if (type === 'writeKind') return ['web_video', 'todo'].includes(value as string);
  if (type === 'ids')
    return (
      Array.isArray(value) &&
      value.length > 0 &&
      value.length <= 10000 &&
      value.every((v) => valid(v, 'string')) &&
      new Set(value).size === value.length
    );
  if (type === 'items')
    return (
      Array.isArray(value) &&
      value.length > 0 &&
      value.length <= 200 &&
      value.every(
        (v) =>
          object(v) &&
          validateFields(v, itemFields) &&
          valid(v.kind, 'writeKind') &&
          (v.kind !== 'todo' || v.id !== undefined || valid(v.title, 'string')) &&
          (v.kind !== 'web_video' || valid(v.source_url, 'string'))
      )
    );
  return false;
}
function validateFields(value: RecordValue, spec: Record<string, string>): boolean {
  return Object.entries(value).every(([key, v]) => spec[key] !== undefined && valid(v, spec[key]));
}
function convert(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(convert);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [camel(k), convert(v)]));
}
const projectKeys = [
  'id',
  'name',
  'goal',
  'color',
  'start_date',
  'target_date',
  'sort_order',
  'archived_at'
];
const itemKeys = [
  'id',
  'kind',
  'title',
  'project_id',
  'source_url',
  'sort_order',
  'due_date',
  'todo_done_at',
  'hidden',
  'status',
  'completed'
];
const resultKeys = ['index', 'id', 'outcome', 'code'];
function project(value: unknown, keys: string[]): RecordValue {
  if (!object(value)) return {};
  const result: RecordValue = {};
  for (const key of keys) {
    const v = value[camel(key)] ?? value[key];
    if (v !== undefined && (v === null || ['string', 'number', 'boolean'].includes(typeof v)))
      result[key] = v;
    else if (value[camel(key)] === null || value[key] === null) result[key] = null;
  }
  if (typeof result.source_url === 'string') {
    try {
      const url = new URL(result.source_url);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
      url.username = '';
      url.password = '';
      for (const key of [...url.searchParams.keys()])
        if (/token|secret|password|credential|auth/i.test(key)) url.searchParams.delete(key);
      result.source_url = url.toString();
    } catch {
      result.source_url = null;
    }
  }
  return result;
}
export async function handleDeskReceiverRoute(
  pathname: string,
  body: unknown,
  api?: ReceiverDeskApi
): Promise<{ status: number; body: RecordValue } | null> {
  const suffix = pathname.startsWith('/api/desk/') ? pathname.slice('/api/desk/'.length) : '';
  if (!(suffix in routes)) return null;
  const route = suffix as Route;
  if (!api)
    return {
      status: 503,
      body: { ok: false, code: 'DESK_UNAVAILABLE', error: 'Desk service is unavailable' }
    };
  if (
    !object(body) ||
    !validateFields(body, fields[route]) ||
    (route === 'projects/upsert' && !valid(body.name, 'string')) ||
    (route === 'items/upsert' && !valid(body.items, 'items')) ||
    (route === 'items/reorder' && !valid(body.item_ids, 'ids')) ||
    (route === 'items/update' && !valid(body.id, 'string'))
  )
    return {
      status: 400,
      body: { ok: false, code: 'INVALID_ARGUMENT', error: 'Invalid desk request' }
    };
  const input = convert(body) as RecordValue;
  if (route === 'projects/list' && input.includeArchived === undefined)
    input.includeArchived = false;
  if (route === 'items/list' && input.hidden === undefined) input.hidden = false;
  try {
    const result = await (api[routes[route]] as (value: RecordValue) => DeskResult)(input);
    if (!object(result)) throw new Error();
    if (result.ok === false)
      return {
        status: 422,
        body: {
          ok: false,
          code:
            typeof result.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(result.code)
              ? result.code
              : 'DESK_ERROR',
          error: 'Desk request failed'
        }
      };
    let output: RecordValue = { ok: true };
    if (route === 'projects/list')
      output.projects = Array.isArray(result.projects)
        ? result.projects.map((v) => project(v, projectKeys))
        : [];
    if (route === 'projects/upsert') output.project = project(result.project, projectKeys);
    if (route === 'items/list')
      output.items = Array.isArray(result.items)
        ? result.items.map((v) => project(v, itemKeys))
        : [];
    if (route === 'items/upsert') {
      output.results = Array.isArray(result.results)
        ? result.results.map((v) => ({
            ...project(v, resultKeys),
            ...(object(v) && v.error ? { error: 'Desk item failed' } : {})
          }))
        : [];
      if (typeof result.createdProjectId === 'string')
        output.created_project_id = result.createdProjectId;
    }
    if (route === 'items/reorder') output.item_ids = result.itemIds;
    if (route === 'items/update') output.item = project(result.item, itemKeys);
    return { status: 200, body: output };
  } catch {
    return { status: 500, body: { ok: false, code: 'DESK_ERROR', error: 'Desk request failed' } };
  }
}
