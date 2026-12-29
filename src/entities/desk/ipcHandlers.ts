import type { IpcMain } from 'electron';
import { scanVideoDirectory } from './directoryScanner';
import { sanitizeUserErrorSummary } from '../../shared/sanitizeError';
import {
  DESK_ERROR_CODES,
  DESK_IPC_CHANNELS,
  DESK_LIMITS,
  type DeskActionHookResult,
  type DeskBatchAddInput,
  type DeskErrorCode,
  type DeskOpenNoteTarget,
  type DeskOpenSourceTarget,
  type DeskPickLocalResult,
  type DeskStartDistillResult,
  type DeskStartDistillTarget
} from '../../shared/studyDeskHomeContract';
import type { StudyDeskHomeService } from './service';

export type StudyDeskHomeIpcInvoker = Pick<IpcMain, 'handle'> & {
  removeHandler?: (channel: string) => void;
};

export interface DeskLocalPickerResult {
  canceled: boolean;
  filePaths: string[];
}

export type DeskActionHook<T> = (target: T) => Promise<DeskActionHookResult> | DeskActionHookResult;

export interface StudyDeskHomeIpcOptions {
  /** Main-owned dialog wrapper; the renderer never supplies raw file paths. */
  pickLocalVideos?: (options?: {
    mode?: 'files' | 'directory';
  }) => Promise<DeskLocalPickerResult> | DeskLocalPickerResult;
  openSource?: DeskActionHook<DeskOpenSourceTarget>;
  openNote?: DeskActionHook<DeskOpenNoteTarget>;
  startDistill?: DeskActionHook<DeskStartDistillTarget>;
  /** Optional extra sender guard; production uses trustedIpc WORKBENCH_ONLY. */
  isTrustedSender?: (event: unknown) => boolean;
  /** Override sender identity in tests; defaults to `event.sender.id`. */
  senderId?: (event: unknown) => string;
  log?: (event: string, detail?: Record<string, unknown>) => void;
}

const DESK_ERROR_CODE_SET: ReadonlySet<string> = new Set(Object.values(DESK_ERROR_CODES));
const DENIED_RESULT = {
  ok: false,
  code: DESK_ERROR_CODES.UNAUTHORIZED,
  error: '当前窗口无权调用该操作'
} as const;

const ENTRY_KINDS: ReadonlySet<string> = new Set([
  'auto',
  'todo',
  'web_video',
  'local_video',
  'vault_video'
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function isDeskErrorCode(value: unknown): value is DeskErrorCode {
  return typeof value === 'string' && DESK_ERROR_CODE_SET.has(value);
}

function invalid(message: string, code: DeskErrorCode = DESK_ERROR_CODES.INVALID_INPUT) {
  return { ok: false as const, code, error: message };
}

function sanitizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeUserErrorSummary(message, 240) || '操作失败';
}

function validateIdArgument(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > DESK_LIMITS.MAX_ID_CHARS) return null;
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index);
    if (code < 32 || (code >= 0x7f && code <= 0x9f)) return null;
  }
  return trimmed;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isStringWithin(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.length <= maxChars;
}

function optionalStringOrNull(value: unknown, maxChars: number): boolean {
  return value === undefined || value === null || isStringWithin(value, maxChars);
}

function validateBatchInput(raw: unknown): string | null {
  if (!isPlainObject(raw)) return '批量录入参数无效';
  const allowed = new Set([
    'entries',
    'text',
    'lines',
    'projectId',
    'newProjectName',
    'dueDate',
    'vaultVideoId',
    'vaultVideoIds',
    'localPickToken',
    'localPickTokens'
  ]);
  if (!hasOnlyKeys(raw, allowed)) {
    return '批量录入不接受路径、哈希或完成态等客户端字段';
  }
  if (raw.text !== undefined) {
    if (
      typeof raw.text !== 'string' ||
      Buffer.byteLength(raw.text, 'utf8') > DESK_LIMITS.MAX_TEXT_BYTES
    ) {
      return '粘贴文本格式或长度无效';
    }
  }
  if (raw.lines !== undefined) {
    if (
      !Array.isArray(raw.lines) ||
      raw.lines.length > DESK_LIMITS.MAX_PASTED_LINES ||
      raw.lines.some((line) => typeof line !== 'string' || line.length > DESK_LIMITS.MAX_LINE_CHARS)
    ) {
      return '逐行文本格式或长度无效';
    }
  }
  if (raw.entries !== undefined) {
    if (!Array.isArray(raw.entries) || raw.entries.length > DESK_LIMITS.MAX_BATCH_ENTRIES) {
      return '批量条目数量无效';
    }
    const allowedEntryKeys = new Set([
      'kind',
      'text',
      'url',
      'title',
      'dueDate',
      'vaultVideoId',
      'localPickToken'
    ]);
    for (const entry of raw.entries) {
      if (!isPlainObject(entry) || !hasOnlyKeys(entry, allowedEntryKeys)) {
        return '批量条目不接受路径、哈希或完成态等客户端字段';
      }
      if (entry.kind !== undefined) {
        if (typeof entry.kind !== 'string' || !ENTRY_KINDS.has(entry.kind)) {
          return '条目类型无效';
        }
      }
      if (entry.text !== undefined && !isStringWithin(entry.text, DESK_LIMITS.MAX_LINE_CHARS)) {
        return '条目文本格式或长度无效';
      }
      if (entry.url !== undefined && !isStringWithin(entry.url, DESK_LIMITS.MAX_LINE_CHARS)) {
        return '条目链接格式或长度无效';
      }
      if (entry.title !== undefined && !isStringWithin(entry.title, DESK_LIMITS.MAX_TITLE_CHARS)) {
        return '条目标题格式或长度无效';
      }
      if (!optionalStringOrNull(entry.dueDate, 10)) return '条目期限格式无效';
      if (
        entry.vaultVideoId !== undefined &&
        !isStringWithin(entry.vaultVideoId, DESK_LIMITS.MAX_ID_CHARS)
      ) {
        return '受管视频标识格式无效';
      }
      if (entry.localPickToken !== undefined && !isStringWithin(entry.localPickToken, 512)) {
        return '本地视频授权令牌格式无效';
      }
    }
  }
  if (!optionalStringOrNull(raw.newProjectName, DESK_LIMITS.MAX_PROJECT_NAME_CHARS))
    return '项目名称格式无效';
  if (!optionalStringOrNull(raw.projectId, DESK_LIMITS.MAX_ID_CHARS)) {
    return '项目 ID 格式无效';
  }
  if (!optionalStringOrNull(raw.dueDate, 10)) return '期限格式无效';
  if (!optionalStringOrNull(raw.vaultVideoId, DESK_LIMITS.MAX_ID_CHARS)) {
    return '受管视频标识格式无效';
  }
  if (raw.vaultVideoIds !== undefined) {
    if (
      !Array.isArray(raw.vaultVideoIds) ||
      raw.vaultVideoIds.length > DESK_LIMITS.MAX_BATCH_ENTRIES ||
      raw.vaultVideoIds.some((id) => !isStringWithin(id, DESK_LIMITS.MAX_ID_CHARS))
    ) {
      return 'Vault 视频标识列表格式无效';
    }
  }
  if (!optionalStringOrNull(raw.localPickToken, 512)) {
    return '本地视频授权令牌格式无效';
  }
  if (raw.localPickTokens !== undefined) {
    if (
      !Array.isArray(raw.localPickTokens) ||
      raw.localPickTokens.length > DESK_LIMITS.MAX_PICK_PATHS ||
      raw.localPickTokens.some((token) => !isStringWithin(token, 512))
    ) {
      return '本地视频授权令牌列表格式无效';
    }
  }
  return null;
}

function validateUpdateItemInput(raw: unknown): string | null {
  if (!isPlainObject(raw)) return '条目更新参数无效';
  const allowed = new Set(['id', 'title', 'projectId', 'dueDate', 'sortOrder', 'todoDone']);
  if (!hasOnlyKeys(raw, allowed)) {
    return '仅允许更新标题、项目、期限、排序或完成状态';
  }
  if (validateIdArgument(raw.id) === null) return '缺少有效的条目 ID';
  if (raw.title !== undefined) {
    if (
      typeof raw.title !== 'string' ||
      !raw.title.trim() ||
      raw.title.length > DESK_LIMITS.MAX_TITLE_CHARS ||
      hasControlCharacters(raw.title.trim())
    ) {
      return '标题格式无效';
    }
  }
  if (!optionalStringOrNull(raw.projectId, DESK_LIMITS.MAX_ID_CHARS)) {
    return '项目 ID 格式无效';
  }
  if (!optionalStringOrNull(raw.dueDate, 10)) return '期限格式无效';
  if (
    raw.sortOrder !== undefined &&
    (typeof raw.sortOrder !== 'number' || !Number.isSafeInteger(raw.sortOrder))
  ) {
    return '排序值必须是安全整数';
  }
  if (raw.todoDone !== undefined && typeof raw.todoDone !== 'boolean') {
    return 'todoDone 必须是布尔值';
  }
  return null;
}

function validateSaveProjectInput(raw: unknown): string | null {
  if (!isPlainObject(raw)) return '项目参数无效';
  const allowed = new Set(['id', 'name', 'goal', 'color', 'startDate', 'targetDate', 'sortOrder']);
  if (!hasOnlyKeys(raw, allowed)) return '项目包含不允许更新的字段';
  if (raw.id !== undefined && validateIdArgument(raw.id) === null) return '项目 ID 格式无效';
  if (
    typeof raw.name !== 'string' ||
    !raw.name.trim() ||
    raw.name.trim().length > DESK_LIMITS.MAX_PROJECT_NAME_CHARS ||
    hasControlCharacters(raw.name.trim())
  ) {
    return '项目名称格式或长度无效';
  }
  if (!optionalStringOrNull(raw.goal, DESK_LIMITS.MAX_PROJECT_GOAL_CHARS)) {
    return '项目目标格式或长度无效';
  }
  if (
    raw.color !== undefined &&
    (typeof raw.color !== 'number' ||
      !Number.isInteger(raw.color) ||
      raw.color < 0 ||
      raw.color > 4)
  ) {
    return '项目颜色必须为 0-4 的整数';
  }
  if (!optionalStringOrNull(raw.startDate, 10)) return '开始日期格式无效';
  if (!optionalStringOrNull(raw.targetDate, 10)) return '目标日期格式无效';
  if (
    raw.sortOrder !== undefined &&
    (typeof raw.sortOrder !== 'number' || !Number.isSafeInteger(raw.sortOrder))
  ) {
    return '排序值必须是安全整数';
  }
  return null;
}

function normalizeHookResult(value: unknown): DeskActionHookResult | null {
  if (!isPlainObject(value) || typeof value.ok !== 'boolean') return null;
  if (value.ok) {
    return {
      ok: true,
      ...(typeof value.itemId === 'string' ? { itemId: value.itemId } : {}),
      ...(typeof value.taskId === 'string' ? { taskId: value.taskId } : {}),
      ...(typeof value.packId === 'string' || value.packId === null ? { packId: value.packId } : {})
    };
  }
  return {
    ok: false,
    error: typeof value.error === 'string' ? value.error : '操作失败',
    ...(isDeskErrorCode(value.code) ? { code: value.code } : {})
  };
}

/**
 * Registers all `desk:*` channels through the supplied main-process registrar
 * (production: trustedIpc with WORKBENCH_ONLY policies). The returned disposer
 * unregisters each handler. `open-source`, `open-note`, and `start-distill`
 * accept only an `itemId` (a bare string or `{ itemId }` with no other fields);
 * raw paths, hashes, and completion state are never accepted from the renderer.
 */
export function registerStudyDeskHomeIpc(
  ipcMain: StudyDeskHomeIpcInvoker,
  service: StudyDeskHomeService,
  options: StudyDeskHomeIpcOptions = {}
): () => void {
  const registered: string[] = [];
  const log = (event: string, detail?: Record<string, unknown>): void => {
    try {
      options.log?.(event, detail);
    } catch {
      // logging must never break IPC
    }
  };
  const senderIdOf = (event: unknown): string => {
    if (options.senderId) {
      try {
        const override = options.senderId(event);
        if (typeof override === 'string' && override.trim()) return override.trim();
      } catch {
        // fall through to event sender id
      }
    }
    const sender = (event as { sender?: { id?: unknown } } | null | undefined)?.sender;
    const id = sender?.id;
    if (typeof id === 'number' || typeof id === 'string') return `sender:${String(id)}`;
    return 'sender:unknown';
  };
  const allowed = (event: unknown): boolean => {
    if (!options.isTrustedSender) return true;
    try {
      return options.isTrustedSender(event) === true;
    } catch {
      return false;
    }
  };

  const register = (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown
  ): void => {
    ipcMain.removeHandler?.(channel);
    ipcMain.handle(channel, (event, ...args) => {
      if (!allowed(event)) return DENIED_RESULT;
      try {
        return listener(event, ...args);
      } catch (error) {
        log('desk-ipc-error', { channel, message: sanitizeError(error) });
        return {
          ok: false,
          code: DESK_ERROR_CODES.INTERNAL_ERROR,
          error: sanitizeError(error)
        };
      }
    });
    registered.push(channel);
  };
  const registerAsync = (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => Promise<unknown> | unknown
  ): void => {
    ipcMain.removeHandler?.(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      if (!allowed(event)) return DENIED_RESULT;
      try {
        return await listener(event, ...args);
      } catch (error) {
        log('desk-ipc-error', { channel, message: sanitizeError(error) });
        return {
          ok: false,
          code: DESK_ERROR_CODES.INTERNAL_ERROR,
          error: sanitizeError(error)
        };
      }
    });
    registered.push(channel);
  };

  const requireNoArgs = (args: unknown[]): string | null =>
    args.some((arg) => arg !== undefined) ? '该通道不接受参数' : null;
  const requireItemIdOnly = (
    args: unknown[]
  ): { ok: true; itemId: string } | { ok: false; error: string } => {
    if (args.length !== 1) return { ok: false, error: '该通道仅接受 itemId 字符串' };
    const argument = args[0];
    const rawId =
      typeof argument === 'string'
        ? argument
        : isPlainObject(argument) && hasOnlyKeys(argument, new Set(['itemId']))
          ? argument.itemId
          : null;
    const itemId = validateIdArgument(rawId);
    if (!itemId) return { ok: false, error: '该通道仅接受有效的 itemId 字符串' };
    return { ok: true, itemId };
  };
  const runHook = async <T>(
    hook: DeskActionHook<T> | undefined,
    target: T,
    missingMessage: string
  ): Promise<DeskActionHookResult> => {
    if (!hook) {
      return { ok: false, code: DESK_ERROR_CODES.NOT_READY, error: missingMessage };
    }
    const raw = await hook(target);
    const normalized = normalizeHookResult(raw);
    if (!normalized)
      return { ok: false, code: DESK_ERROR_CODES.INTERNAL_ERROR, error: '操作结果无效' };
    return normalized;
  };

  register(DESK_IPC_CHANNELS.snapshot, (_event, ...args) => {
    const argError = requireNoArgs(args);
    if (argError) return invalid(argError);
    return service.getSnapshot();
  });

  register(DESK_IPC_CHANNELS.listProjectSummaries, (_event, ...args) => {
    const argError = requireNoArgs(args);
    if (argError) return invalid(argError);
    const listed = service.listProjects({ includeArchived: true });
    if (!listed.ok) return listed;
    return listed.projects.map((project) => ({
      id: project.id,
      name: project.name,
      archivedAt: project.archivedAt
    }));
  });

  registerAsync(
    DESK_IPC_CHANNELS.pickLocal,
    async (event, ...args): Promise<DeskPickLocalResult> => {
      const pickOptions = args[0];
      const validOptions =
        args.length === 0 ||
        (args.length === 1 &&
          isPlainObject(pickOptions) &&
          hasOnlyKeys(pickOptions, new Set(['mode'])) &&
          (pickOptions.mode === undefined ||
            pickOptions.mode === 'files' ||
            pickOptions.mode === 'directory'));
      if (!validOptions)
        return {
          ok: false,
          canceled: false,
          code: DESK_ERROR_CODES.INVALID_INPUT,
          error: '选择参数无效'
        };
      if (!options.pickLocalVideos) {
        return {
          ok: false,
          canceled: false,
          code: DESK_ERROR_CODES.NOT_READY,
          error: '本地视频选择器尚未就绪'
        };
      }
      const mode =
        isPlainObject(pickOptions) && pickOptions.mode === 'directory' ? 'directory' : 'files';
      const picked = await options.pickLocalVideos({ mode });
      if (
        !isPlainObject(picked) ||
        typeof picked.canceled !== 'boolean' ||
        !Array.isArray(picked.filePaths)
      ) {
        return {
          ok: false,
          canceled: false,
          code: DESK_ERROR_CODES.INTERNAL_ERROR,
          error: '本地视频选择器返回结果无效'
        };
      }
      if (picked.canceled) {
        return { ok: false, canceled: true, error: '已取消选择' };
      }
      const filePaths = picked.filePaths.filter(
        (entry): entry is string => typeof entry === 'string'
      );
      if (filePaths.length === 0) {
        return {
          ok: false,
          canceled: false,
          code: DESK_ERROR_CODES.INVALID_LOCAL_VIDEO,
          error: '未选择有效的视频文件'
        };
      }
      let paths = filePaths;
      let directory:
        { rootDirName: string; relativeDirs: Record<string, string | null> } | undefined;
      if (mode === 'directory') {
        if (filePaths.length !== 1)
          return { ok: false, code: DESK_ERROR_CODES.INVALID_INPUT, error: '请选择一个目录' };
        try {
          const scanned = await scanVideoDirectory(filePaths[0]!);
          paths = scanned.videos.map((video) => video.path);
          directory = {
            rootDirName: scanned.rootDirName,
            relativeDirs: Object.fromEntries(
              scanned.videos.map((video) => [video.path, video.relativeDir])
            )
          };
        } catch (error) {
          return {
            ok: false,
            code: DESK_ERROR_CODES.INVALID_LOCAL_VIDEO,
            error: sanitizeError(error)
          };
        }
      }
      const token = service.issueLocalPickToken(senderIdOf(event), paths, directory);
      if (!token) {
        return {
          ok: false,
          canceled: false,
          code: DESK_ERROR_CODES.INVALID_LOCAL_VIDEO,
          error: '所选文件不是可用的视频文件，请重新选择'
        };
      }
      const info = service.getLocalPickTokenInfo(token);
      return {
        ok: true,
        canceled: false,
        token,
        fileCount: info?.fileCount ?? filePaths.length,
        ...(info ? { expiresAt: info.expiresAt } : {})
      };
    }
  );

  register(DESK_IPC_CHANNELS.listVaultVideos, (_event, ...args) => {
    const argError = requireNoArgs(args);
    if (argError) return invalid(argError);
    return service.listVaultVideos();
  });

  registerAsync(DESK_IPC_CHANNELS.addBatch, async (event, ...args) => {
    const rejectBatch = (code: DeskErrorCode, error: string) => ({
      ok: false as const,
      code,
      error,
      added: 0,
      skippedDistilled: 0,
      skippedDuplicate: 0,
      linkedExisting: 0,
      invalid: 0,
      needsVerification: 0,
      details: []
    });
    if (args.length !== 1) {
      return rejectBatch(DESK_ERROR_CODES.INVALID_INPUT, '批量录入仅接受一个请求对象');
    }
    const validation = validateBatchInput(args[0]);
    if (validation) return rejectBatch(DESK_ERROR_CODES.INVALID_INPUT, validation);
    return service.addBatch(args[0] as DeskBatchAddInput, senderIdOf(event));
  });

  register(DESK_IPC_CHANNELS.updateItem, (_event, ...args) => {
    if (args.length !== 1) return invalid('条目更新仅接受一个请求对象');
    const validation = validateUpdateItemInput(args[0]);
    if (validation) return invalid(validation);
    return service.updateItem(args[0]);
  });

  register(DESK_IPC_CHANNELS.hideItem, (_event, ...args) => {
    if (args.length !== 1) return invalid('移除条目仅接受 itemId');
    const arg = args[0];
    let itemId: string | null = null;
    if (typeof arg === 'string') {
      itemId = validateIdArgument(arg);
    } else if (isPlainObject(arg) && hasOnlyKeys(arg, new Set(['itemId']))) {
      itemId = validateIdArgument(arg.itemId);
    }
    if (!itemId) return invalid('缺少有效的条目 ID');
    return service.hideItem(itemId);
  });

  register(DESK_IPC_CHANNELS.moveItems, (_event, ...args) => {
    const input = args[0];
    if (
      args.length !== 1 ||
      !isPlainObject(input) ||
      !hasOnlyKeys(input, new Set(['itemIds', 'projectId'])) ||
      !Array.isArray(input.itemIds) ||
      !input.itemIds.every((id) => typeof id === 'string') ||
      !(input.projectId === null || typeof input.projectId === 'string')
    )
      return invalid('批量移动参数无效');
    return service.moveItems(input as { itemIds: string[]; projectId: string | null });
  });

  register(DESK_IPC_CHANNELS.refreshTitle, (_event, ...args) => {
    const input = args[0];
    if (
      args.length !== 1 ||
      !isPlainObject(input) ||
      !hasOnlyKeys(input, new Set(['itemId'])) ||
      !validateIdArgument(input.itemId)
    )
      return invalid('条目 ID 无效');
    return service.refreshItemTitle(input.itemId as string);
  });

  register(DESK_IPC_CHANNELS.saveProject, (_event, ...args) => {
    if (args.length !== 1) return invalid('保存项目仅接受一个请求对象');
    const validation = validateSaveProjectInput(args[0]);
    if (validation) return invalid(validation);
    return service.saveProject(args[0]);
  });

  register(DESK_IPC_CHANNELS.archiveProject, (_event, ...args) => {
    if (args.length !== 1) return invalid('归档项目仅接受 projectId');
    const arg = args[0];
    let projectId: string | null = null;
    if (typeof arg === 'string') {
      projectId = validateIdArgument(arg);
    } else if (isPlainObject(arg) && hasOnlyKeys(arg, new Set(['projectId']))) {
      projectId = validateIdArgument(arg.projectId);
    }
    if (!projectId) return invalid('缺少有效的项目 ID');
    return service.archiveProject(projectId);
  });

  registerAsync(
    DESK_IPC_CHANNELS.startDistill,
    async (
      _event,
      ...args
    ): Promise<DeskStartDistillResult | { ok: false; code: DeskErrorCode; error: string }> => {
      const itemArg = requireItemIdOnly(args);
      if (!itemArg.ok) return invalid(itemArg.error);
      const resolved = await service.resolveStartDistill(itemArg.itemId);
      if (!resolved.ok) {
        return {
          ok: false,
          code: resolved.code,
          error: sanitizeError(resolved.error),
          ...(resolved.noteRelPath ? { noteRelPath: resolved.noteRelPath } : {}),
          ...(resolved.noteMissing !== undefined ? { noteMissing: resolved.noteMissing } : {})
        };
      }
      if (
        resolved.target.activeTaskIds &&
        resolved.target.activeTaskIds.length > 0 &&
        resolved.target.existingTaskId
      ) {
        return {
          ok: true,
          itemId: resolved.target.itemId,
          taskId: resolved.target.existingTaskId,
          reused: true
        };
      }
      const hookResult = await runHook(options.startDistill, resolved.target, '蒸馏服务尚未就绪');
      if (!hookResult.ok) {
        return {
          ok: false,
          code: hookResult.code ?? DESK_ERROR_CODES.INTERNAL_ERROR,
          error: sanitizeError(hookResult.error)
        };
      }
      const hookTaskId =
        typeof hookResult.taskId === 'string' && hookResult.taskId.trim()
          ? hookResult.taskId.trim()
          : null;
      if (!hookTaskId) {
        return {
          ok: true,
          itemId: resolved.target.itemId,
          ...(hookResult.packId !== undefined && hookResult.packId !== null
            ? { packId: hookResult.packId }
            : {}),
          ...(resolved.target.existingTaskId ? { taskId: resolved.target.existingTaskId } : {}),
          ...(resolved.target.retryable ? { reused: true } : {})
        };
      }
      const attached = service.attachTaskToItem(
        resolved.target.itemId,
        hookTaskId,
        hookResult.packId ?? null
      );
      if (!attached.ok) {
        log('desk-start-distill-attach-failed', {
          itemId: resolved.target.itemId,
          taskId: hookTaskId,
          message: sanitizeError(attached.error)
        });
        return {
          ok: true,
          itemId: resolved.target.itemId,
          taskId: hookTaskId,
          packId: hookResult.packId ?? null,
          warning: `任务已启动，但未能关联到案头条目：${sanitizeError(attached.error)}`
        };
      }
      return {
        ok: true,
        itemId: resolved.target.itemId,
        taskId: hookTaskId,
        packId: attached.packId ?? null
      };
    }
  );

  registerAsync(
    DESK_IPC_CHANNELS.openSource,
    async (_event, ...args): Promise<DeskActionHookResult> => {
      const itemArg = requireItemIdOnly(args);
      if (!itemArg.ok) return invalid(itemArg.error);
      const resolved = service.resolveOpenSource(itemArg.itemId);
      if (!resolved.ok) {
        return {
          ok: false,
          code: resolved.code,
          error: sanitizeError(resolved.error)
        };
      }
      const result = await runHook(options.openSource, resolved.target, '打开来源服务尚未就绪');
      if (!result.ok) {
        return {
          ok: false,
          code: result.code ?? DESK_ERROR_CODES.INTERNAL_ERROR,
          error: sanitizeError(result.error)
        };
      }
      return { ok: true, itemId: resolved.target.itemId };
    }
  );

  registerAsync(
    DESK_IPC_CHANNELS.openNote,
    async (_event, ...args): Promise<DeskActionHookResult> => {
      const itemArg = requireItemIdOnly(args);
      if (!itemArg.ok) return invalid(itemArg.error);
      const resolved = service.resolveOpenNote(itemArg.itemId);
      if (!resolved.ok) {
        return {
          ok: false,
          code: resolved.code,
          error: sanitizeError(resolved.error)
        };
      }
      const result = await runHook(options.openNote, resolved.target, '打开笔记服务尚未就绪');
      if (!result.ok) {
        return {
          ok: false,
          code: result.code ?? DESK_ERROR_CODES.INTERNAL_ERROR,
          error: sanitizeError(result.error)
        };
      }
      return { ok: true, itemId: resolved.target.itemId };
    }
  );

  return () => {
    for (const channel of registered) {
      try {
        ipcMain.removeHandler?.(channel);
      } catch {
        // best effort unregister
      }
    }
  };
}
