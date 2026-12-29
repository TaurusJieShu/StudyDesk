import type { StudyDeskHomeService, DeskMcpItemInput, DeskMcpItem } from './service';
import type { StudyProject } from '../../shared/studyDeskHomeContract';

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as RecordValue;
}
function camelObject(value: unknown): RecordValue {
  return Object.fromEntries(
    Object.entries(object(value)).map(([key, item]) => [
      key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
      item
    ])
  );
}
function project(value: StudyProject): RecordValue {
  return {
    id: value.id,
    name: value.name,
    goal: value.goal,
    color: value.color,
    start_date: value.startDate,
    target_date: value.targetDate,
    sort_order: value.sortOrder,
    archived_at: value.archivedAt
  };
}
function item(value: DeskMcpItem): RecordValue {
  return {
    id: value.id,
    kind: value.kind,
    title: value.title,
    project_id: value.projectId,
    source_url: value.sourceUrl,
    sort_order: value.sortOrder,
    due_date: value.dueDate,
    todo_done_at: value.todoDoneAt,
    hidden: value.hidden,
    status: value.status,
    completed: value.completed
  };
}
function failure(result: { ok: false; code: string }): RecordValue {
  return { ok: false, code: result.code, error: '案头请求失败' };
}
function alias(result: RecordValue, camel: string, snake: string): RecordValue {
  Object.defineProperty(result, camel, { value: result[snake], enumerable: false });
  return result;
}

/** Receiver-facing narrow projection; it never exposes file paths or credentials. */
export function createReceiverDeskAdapter(
  service: StudyDeskHomeService,
  onDeskChanged: () => void
) {
  const notify = () => {
    try {
      onDeskChanged();
    } catch {
      /* the write already committed */
    }
  };
  return {
    listProjects(raw: unknown = {}): RecordValue {
      const result = service.listProjects(camelObject(raw));
      return result.ok ? { ok: true, projects: result.projects.map(project) } : failure(result);
    },
    upsertProject(raw: unknown): RecordValue {
      const input = camelObject(raw);
      if (typeof input.color === 'string' && /^[0-4]$/.test(input.color))
        input.color = Number(input.color);
      if (input.color === null) delete input.color;
      const result = service.upsertProject(input);
      if (!result.ok) return failure(result);
      notify();
      return { ok: true, project: project(result.project) };
    },
    listItems(raw: unknown = {}): RecordValue {
      const result = service.listItems(camelObject(raw));
      return result.ok ? { ok: true, items: result.items.map(item) } : failure(result);
    },
    async upsertItems(raw: unknown): Promise<RecordValue> {
      const input = camelObject(raw);
      const entries = Array.isArray(input.items) ? input.items.map(camelObject) : input.items;
      const result = await service.upsertItems({ items: entries as DeskMcpItemInput[] });
      if (!result.ok) return failure(result);
      notify();
      const output: RecordValue = {
        ok: true,
        results: result.results.map((entry) => ({
          index: entry.index,
          ...(entry.id ? { id: entry.id } : {}),
          outcome: entry.outcome,
          ...(entry.code ? { code: entry.code } : {}),
          ...(entry.error ? { error: '条目处理失败' } : {})
        })),
        created_project_id: result.createdProjectId ?? null
      };
      return alias(output, 'createdProjectId', 'created_project_id');
    },
    reorderItems(raw: unknown): RecordValue {
      const input = camelObject(raw);
      const result = service.reorderItems({ itemIds: input.itemIds as string[] });
      if (!result.ok) return failure(result);
      notify();
      return alias({ ok: true, item_ids: result.itemIds }, 'itemIds', 'item_ids');
    },
    updateItem(raw: unknown): RecordValue {
      const result = service.updateMcpItem(camelObject(raw));
      if (!result.ok) return failure(result);
      notify();
      return { ok: true, item: item(result.item) };
    }
  };
}
