import fs from 'node:fs';
import path from 'node:path';
import { containsForgedSystemBinding } from '../entities/notes/frontmatterCodec';
import { VAULT_WORKSPACE_IPC } from '../shared/vaultWorkspace';
import type {
  VaultChangedEvent,
  VaultExportDocumentRequest,
  VaultWorkspaceApi
} from '../shared/vaultWorkspace';
import type { VaultWorkspaceIpcDeps } from '../entities/notes/vaultWorkspacePorts';
import { exportVaultDocument } from './noteExport';
import { isSilentTestMode } from './silentTestGuard';

export interface ManageVaultInput {
  action: 'mkdir' | 'move' | 'rename';
  parent_rel_path?: string;
  name?: string;
  source_rel_path?: string;
  target_parent_rel_path?: string;
  new_name?: string;
}

export interface ManageVaultHooks {
  onChanged?(event: VaultChangedEvent): void;
  refreshCache?(): void | Promise<void>;
  getAssetVersion?(): number;
  getVaultRoot?(): string;
}

export type ManageVaultService = Pick<VaultWorkspaceApi, 'createFolder' | 'move'> &
  Partial<Pick<VaultWorkspaceApi, 'preflightMove'>>;

export interface ManageVaultResponse {
  status: number;
  body: Record<string, unknown>;
}

const MANAGE_VAULT_KEYS = new Set([
  'action',
  'parent_rel_path',
  'name',
  'source_rel_path',
  'target_parent_rel_path',
  'new_name'
]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function isSafeManagedSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) return false;
  if (segment.includes('/') || segment.includes('\\') || segment.includes('\0')) return false;
  if (segment.toLowerCase() === 'assets' || /^[a-z]:/i.test(segment)) return false;
  return !hasControlChar(segment);
}

function isSafeManagedDirPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 2048) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\') || value.includes('\0'))
    return false;
  if (value !== 'notes' && !value.startsWith('notes/')) return false;
  return value.split('/').every((segment) => isSafeManagedSegment(segment));
}

function isSafeManagedEntryPath(value: unknown): value is string {
  if (!isSafeManagedDirPath(value)) return false;
  // Cannot move/rename the managed notes root directory itself.
  return value !== 'notes';
}

function manageVaultError(
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {}
): ManageVaultResponse {
  return {
    status,
    body: {
      ok: false,
      code,
      error,
      ...extra
    }
  };
}

function statusForVaultCode(code: string | undefined): number {
  if (code === 'invalid_path') return 400;
  if (code === 'missing') return 404;
  if (code === 'conflict' || code === 'unsafe_move') return 409;
  if (code === 'locked') return 423;
  return 500;
}

function inspectManagedPathOnDisk(
  vaultRoot: string,
  relPath: string
): { ok: true; exists: boolean; isDirectory: boolean } | { ok: false; error: string } {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(vaultRoot);
  } catch {
    return { ok: false, error: 'Vault 根目录不可访问' };
  }
  const parts = relPath.split('/');
  let current = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { ok: true, exists: false, isDirectory: false };
      }
      return { ok: false, error: '目标路径不可检查' };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, error: '禁止操作符号链接路径' };
    }
    try {
      const real = fs.realpathSync(current);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        return { ok: false, error: '路径越界出 Vault 根目录' };
      }
    } catch {
      return { ok: false, error: '无法解析目标真实路径' };
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      return { ok: false, error: '父路径不是目录' };
    }
    if (i === parts.length - 1) {
      if (!st.isDirectory() && !st.isFile()) {
        return { ok: false, error: '禁止操作特殊文件' };
      }
      return { ok: true, exists: true, isDirectory: st.isDirectory() };
    }
  }
  return { ok: true, exists: false, isDirectory: false };
}

/**
 * Shared main-process adapter for Agent `manage_vault` (`mkdir` / `move` / `rename`).
 * Strictly confined to non-hidden managed `notes/` folders and `.md` notes; never deletes or overwrites.
 */
export async function executeManageVault(
  service: ManageVaultService,
  rawInput: unknown,
  hooks: ManageVaultHooks = {}
): Promise<ManageVaultResponse> {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return manageVaultError(400, 'invalid_path', 'manage_vault 参数必须是对象');
  }
  const input = rawInput as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !MANAGE_VAULT_KEYS.has(key));
  if (unknown.length > 0) {
    return manageVaultError(
      400,
      'invalid_path',
      `manage_vault 包含不允许的参数：${unknown.join(', ')}`
    );
  }
  const action = input.action;
  if (action !== 'mkdir' && action !== 'move' && action !== 'rename') {
    return manageVaultError(400, 'invalid_path', 'action 仅支持 mkdir / move / rename（不支持删除或覆盖）');
  }

  const vaultRoot = hooks.getVaultRoot?.();
  const notify = async (event: VaultChangedEvent): Promise<void> => {
    try {
      await hooks.refreshCache?.();
    } catch {
      /* Notification/cache refresh failures must not hide a committed write. */
    }
    try {
      hooks.onChanged?.(event);
    } catch {
      /* Same contract as registerVaultWorkspaceIpc. */
    }
  };

  if (action === 'mkdir') {
    const disallowed = ['source_rel_path', 'target_parent_rel_path', 'new_name'].filter((key) =>
      Object.prototype.hasOwnProperty.call(input, key)
    );
    if (disallowed.length > 0) {
      return manageVaultError(
        400,
        'invalid_path',
        `action="mkdir" 不接受参数：${disallowed.join(', ')}`
      );
    }
    if (!isSafeManagedDirPath(input.parent_rel_path)) {
      return manageVaultError(400, 'invalid_path', 'parent_rel_path 必须位于受管 notes/ 目录内');
    }
    if (typeof input.name !== 'string' || !isSafeManagedSegment(input.name)) {
      return manageVaultError(400, 'invalid_path', 'name 必须是合法的单级目录名（禁止隐藏项、assets 与路径分隔）');
    }
    const targetRelPath = `${input.parent_rel_path}/${input.name}`;
    if (vaultRoot) {
      const parentCheck = inspectManagedPathOnDisk(vaultRoot, input.parent_rel_path);
      if (!parentCheck.ok) return manageVaultError(400, 'invalid_path', parentCheck.error);
      if (parentCheck.exists && !parentCheck.isDirectory) {
        return manageVaultError(400, 'invalid_path', 'parent_rel_path 不是目录');
      }
      const targetCheck = inspectManagedPathOnDisk(vaultRoot, targetRelPath);
      if (!targetCheck.ok) return manageVaultError(400, 'invalid_path', targetCheck.error);
      if (targetCheck.exists) {
        return manageVaultError(409, 'conflict', '目标目录已存在，拒绝覆盖');
      }
    }
    const created = await service.createFolder({
      parentRelPath: input.parent_rel_path,
      name: input.name
    });
    if (!created.ok) {
      return manageVaultError(statusForVaultCode(created.code), created.code, created.error);
    }
    await notify({
      kind: 'tree',
      relPaths: [created.relPath],
      assetVersion: hooks.getAssetVersion?.() ?? 0
    });
    return {
      status: 200,
      body: {
        ok: true,
        action: 'mkdir',
        rel_path: created.relPath
      }
    };
  }

  // move / rename
  if (action === 'move') {
    const disallowed = ['parent_rel_path', 'name'].filter((key) =>
      Object.prototype.hasOwnProperty.call(input, key)
    );
    if (disallowed.length > 0) {
      return manageVaultError(
        400,
        'invalid_path',
        `action="move" 不接受参数：${disallowed.join(', ')}`
      );
    }
  } else {
    const disallowed = ['parent_rel_path', 'name', 'target_parent_rel_path'].filter((key) =>
      Object.prototype.hasOwnProperty.call(input, key)
    );
    if (disallowed.length > 0) {
      return manageVaultError(
        400,
        'invalid_path',
        `action="rename" 不接受参数：${disallowed.join(', ')}`
      );
    }
  }

  if (!isSafeManagedEntryPath(input.source_rel_path)) {
    return manageVaultError(
      400,
      'invalid_path',
      'source_rel_path 必须位于受管 notes/ 目录下且不能为 notes 根本身'
    );
  }
  const sourceRelPath = input.source_rel_path;
  const targetParentRelPath =
    action === 'rename' ? path.posix.dirname(sourceRelPath) : input.target_parent_rel_path;
  if (!isSafeManagedDirPath(targetParentRelPath)) {
    return manageVaultError(
      400,
      'invalid_path',
      'target_parent_rel_path 必须位于受管 notes/ 目录内'
    );
  }
  let newName: string | undefined;
  if (action === 'rename' || input.new_name !== undefined) {
    if (typeof input.new_name !== 'string' || !isSafeManagedSegment(input.new_name)) {
      return manageVaultError(
        400,
        'invalid_path',
        'new_name 必须是合法的单级名称（禁止隐藏项、assets 与路径分隔）'
      );
    }
    newName = input.new_name;
  }

  if (vaultRoot) {
    const sourceCheck = inspectManagedPathOnDisk(vaultRoot, sourceRelPath);
    if (!sourceCheck.ok) return manageVaultError(400, 'invalid_path', sourceCheck.error);
    if (!sourceCheck.exists) return manageVaultError(404, 'missing', '源路径不存在');
    if (!sourceCheck.isDirectory) {
      if (!sourceRelPath.toLowerCase().endsWith('.md')) {
        return manageVaultError(400, 'invalid_path', '仅允许移动或重命名 .md Markdown 笔记');
      }
      if (newName !== undefined && !newName.toLowerCase().endsWith('.md')) {
        return manageVaultError(400, 'invalid_path', 'Markdown 笔记的新名称必须以 .md 结尾');
      }
    }
    const parentCheck = inspectManagedPathOnDisk(vaultRoot, targetParentRelPath);
    if (!parentCheck.ok) return manageVaultError(400, 'invalid_path', parentCheck.error);
    if (parentCheck.exists && !parentCheck.isDirectory) {
      return manageVaultError(400, 'invalid_path', 'target_parent_rel_path 不是目录');
    }
    const candidateTarget = `${targetParentRelPath}/${newName ?? path.posix.basename(sourceRelPath)}`;
    if (!isSafeManagedEntryPath(candidateTarget)) {
      return manageVaultError(400, 'invalid_path', '目标路径超出受管 notes/ 范围');
    }
    const targetCheck = inspectManagedPathOnDisk(vaultRoot, candidateTarget);
    if (!targetCheck.ok) return manageVaultError(400, 'invalid_path', targetCheck.error);
    if (targetCheck.exists) {
      return manageVaultError(409, 'conflict', '目标路径已存在，拒绝覆盖');
    }
  }

  if (service.preflightMove) {
    const preflight = await service.preflightMove({
      sourceRelPath,
      targetParentRelPath,
      ...(newName !== undefined ? { newName } : {})
    });
    if (!preflight.ok) {
      return manageVaultError(statusForVaultCode(preflight.code), preflight.code, preflight.error);
    }
    if (!isSafeManagedEntryPath(preflight.targetRelPath)) {
      return manageVaultError(400, 'invalid_path', '目标路径超出受管 notes/ 范围');
    }
    if (!preflight.isDirectory) {
      if (!sourceRelPath.toLowerCase().endsWith('.md')) {
        return manageVaultError(400, 'invalid_path', '仅允许移动或重命名 .md Markdown 笔记');
      }
      if (newName !== undefined && !newName.toLowerCase().endsWith('.md')) {
        return manageVaultError(400, 'invalid_path', 'Markdown 笔记的新名称必须以 .md 结尾');
      }
    }
    if (!preflight.allowed) {
      const conflictOnly =
        preflight.blockers.length > 0 &&
        preflight.blockers.every(
          (blocker) =>
            blocker === '目标已存在' ||
            blocker === '目标存在大小写别名冲突' ||
            blocker.includes('大小写冲突')
        );
      return manageVaultError(
        409,
        conflictOnly ? 'conflict' : 'unsafe_move',
        conflictOnly ? '目标已存在，拒绝覆盖' : '移动预检未通过',
        { blockers: preflight.blockers }
      );
    }
  }

  const moved = await service.move({
    sourceRelPath,
    targetParentRelPath,
    ...(newName !== undefined ? { newName } : {})
  });
  if (!moved.ok) {
    return manageVaultError(statusForVaultCode(moved.code), moved.code, moved.error, {
      ...(moved.blockers ? { blockers: moved.blockers } : {}),
      ...(moved.partialPaths ? { partial_paths: moved.partialPaths } : {})
    });
  }
  await notify({
    kind: 'moved',
    relPaths: [moved.sourceRelPath, moved.targetRelPath],
    oldRelPath: moved.sourceRelPath,
    newRelPath: moved.targetRelPath,
    isDirectory: moved.isDirectory,
    assetVersion: hooks.getAssetVersion?.() ?? 0
  });
  return {
    status: 200,
    body: {
      ok: true,
      action,
      source_rel_path: moved.sourceRelPath,
      target_rel_path: moved.targetRelPath,
      is_directory: moved.isDirectory,
      migrated_assets_count: moved.migratedAssetsCount,
      rewritten_links_count: moved.rewrittenLinksCount,
      ...(moved.newSha256 ? { new_sha256: moved.newSha256 } : {}),
      ...(moved.opId ? { op_id: moved.opId } : {})
    }
  };
}

interface SenderEvent {
  sender: unknown;
  senderFrame: unknown;
}
interface IpcMainLike {
  handle(channel: string, listener: (event: SenderEvent, ...args: unknown[]) => unknown): void;
}
export type VaultWorkspaceRegistrationDeps = VaultWorkspaceIpcDeps & {
  isTrustedSender(event: SenderEvent): boolean;
  isTrustedPageUrl?(url: string): boolean;
  isTrustedVaultWindow?(event: SenderEvent): boolean;
  onChanged(event: VaultChangedEvent): void;
  getAssetVersion?(): number;
};

/** The host supplies the window registry; sender identity must include the main frame. */
export function registerVaultWorkspaceIpc(
  ipcMain: IpcMainLike,
  deps: VaultWorkspaceRegistrationDeps
): void {
  const string = (x: unknown): x is string => typeof x === 'string' && x.length <= 16384;
  const obj = (x: unknown): x is Record<string, unknown> =>
    !!x && typeof x === 'object' && !Array.isArray(x);
  const body = (x: unknown): x is string =>
    typeof x === 'string' && Buffer.byteLength(x, 'utf8') <= 10 * 1024 * 1024;
  const optionalString = (x: unknown) => x === undefined || string(x);
  const registrations: Array<
    [string, (x: unknown) => boolean, (x: never) => Promise<unknown>, boolean]
  > = [
    [
      VAULT_WORKSPACE_IPC.PatchProperties,
      (x) =>
        obj(x) &&
        string(x.relPath) &&
        string(x.expectedSha256) &&
        Array.isArray(x.operations) &&
        x.operations.length <= 100 &&
        JSON.stringify(x.operations).length <= 1024 * 1024,
      (x) => deps.workspace.patchProperties!(x),
      true
    ],
    [
      VAULT_WORKSPACE_IPC.SavePastedImage,
      (x) =>
        obj(x) &&
        string(x.relPath) &&
        x.bytes instanceof Uint8Array &&
        x.bytes.byteLength <= 8 * 1024 * 1024 &&
        optionalString(x.suggestedName) &&
        optionalString(x.mimeType),
      (x) => deps.workspace.savePastedImage!(x),
      true
    ],
    [
      VAULT_WORKSPACE_IPC.OpenInObsidian,
      (x) => obj(x) && string(x.relPath),
      (x) => deps.workspace.openInObsidian!(x),
      false
    ],
    [
      VAULT_WORKSPACE_IPC.ExportDocument,
      (x) =>
        obj(x) &&
        string(x.relPath) &&
        (x.format === 'markdown' || x.format === 'pdf') &&
        (x.markdown === undefined || body(x.markdown)) &&
        optionalString(x.targetPath),
      (x) => {
        const req = x as VaultExportDocumentRequest;
        return exportVaultDocument(
          isSilentTestMode() ? req : { ...req, targetPath: undefined },
          {
            getVaultRoot: deps.getVaultRoot
          }
        );
      },
      false
    ],
    [VAULT_WORKSPACE_IPC.ClearStaleLock, string, (x) => deps.workspace.clearStaleLock!(x), true],
    [VAULT_WORKSPACE_IPC.Tree, (x) => x === undefined, () => deps.workspace.tree(), false],
    [VAULT_WORKSPACE_IPC.ReadDocument, string, (x) => deps.workspace.readDocument(x), false],
    [
      VAULT_WORKSPACE_IPC.SaveDocument,
      (x) =>
        obj(x) &&
        string(x.relPath) &&
        body(x.body) &&
        string(x.expectedSha256) &&
        (x.forceOverwrite === undefined || typeof x.forceOverwrite === 'boolean') &&
        optionalString(x.opId),
      (x) => deps.workspace.saveDocument(x),
      true
    ],
    [
      VAULT_WORKSPACE_IPC.CreateNote,
      (x) =>
        obj(x) &&
        string(x.parentRelPath) &&
        string(x.name) &&
        (x.initialBody === undefined ||
          (body(x.initialBody) && !containsForgedSystemBinding(x.initialBody))) &&
        optionalString(x.initialTitle),
      (x) => deps.workspace.createNote(x),
      true
    ],
    [
      VAULT_WORKSPACE_IPC.CreateFolder,
      (x) => obj(x) && string(x.parentRelPath) && string(x.name),
      (x) => deps.workspace.createFolder(x),
      true
    ],
    [
      VAULT_WORKSPACE_IPC.PreflightMove,
      (x) =>
        obj(x) &&
        string(x.sourceRelPath) &&
        string(x.targetParentRelPath) &&
        optionalString(x.newName),
      (x) => deps.workspace.preflightMove(x),
      false
    ],
    [
      VAULT_WORKSPACE_IPC.Move,
      (x) =>
        obj(x) &&
        string(x.sourceRelPath) &&
        string(x.targetParentRelPath) &&
        optionalString(x.newName) &&
        optionalString(x.opId),
      (x) => deps.workspace.move(x),
      true
    ],
    [
      VAULT_WORKSPACE_IPC.Trash,
      (x) => obj(x) && string(x.relPath),
      (x) => deps.workspace.trash(x),
      true
    ],
    [
      VAULT_WORKSPACE_IPC.Reveal,
      (x) => obj(x) && string(x.relPath),
      (x) => deps.workspace.reveal(x),
      false
    ],
    [
      VAULT_WORKSPACE_IPC.SearchNotes,
      (x) =>
        obj(x) &&
        string(x.query) &&
        (x.limit === undefined ||
          (typeof x.limit === 'number' &&
            Number.isInteger(x.limit) &&
            x.limit >= 0 &&
            x.limit <= 500)),
      (x) => deps.workspace.searchNotes(x),
      false
    ]
  ];
  for (const [channel, validate, handler, writes] of registrations)
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        const frame = event.senderFrame as { url?: unknown } | null;
        const sender = event.sender as { mainFrame?: unknown } | null;
        if (
          !deps.isTrustedSender(event) ||
          (sender &&
            typeof sender === 'object' &&
            (!sender.mainFrame || sender.mainFrame !== event.senderFrame)) ||
          (deps.isTrustedVaultWindow && !deps.isTrustedVaultWindow(event)) ||
          (deps.isTrustedPageUrl &&
            (typeof frame?.url !== 'string' || !deps.isTrustedPageUrl(frame.url))) ||
          args.length > 1 ||
          !validate(args[0])
        )
          return { ok: false, code: 'invalid_path', error: '请求不被允许' };
        const result = await handler(args[0] as never);
        if (writes && obj(result) && result.ok === true && result.unchanged !== true) {
          const request = obj(args[0]) ? args[0] : {};
          const deletedRelPath =
            channel === VAULT_WORKSPACE_IPC.Trash && string(result.relPath) ? result.relPath : null;
          const deletedDirectory =
            channel === VAULT_WORKSPACE_IPC.Trash && typeof result.isDirectory === 'boolean'
              ? result.isDirectory
              : undefined;
          const relPaths = [
            result.relPath,
            result.assetRelPath,
            result.sourceRelPath,
            result.targetRelPath
          ].filter(string);
          try {
            const isMove = channel === VAULT_WORKSPACE_IPC.Move;
            deps.onChanged({
              kind:
                channel === VAULT_WORKSPACE_IPC.SavePastedImage
                  ? 'asset'
                  : channel === VAULT_WORKSPACE_IPC.PatchProperties
                    ? 'document'
                    : isMove
                      ? 'moved'
                      : channel === VAULT_WORKSPACE_IPC.Trash
                        ? 'trashed'
                        : channel === VAULT_WORKSPACE_IPC.SaveDocument
                          ? 'document'
                          : 'tree',
              relPaths,
              assetVersion: deps.getAssetVersion?.() ?? 0,
              ...(isMove && string(result.sourceRelPath)
                ? { oldRelPath: result.sourceRelPath }
                : {}),
              ...(isMove && string(result.targetRelPath)
                ? { newRelPath: result.targetRelPath }
                : {}),
              ...(isMove && typeof result.isDirectory === 'boolean'
                ? { isDirectory: result.isDirectory }
                : {}),
              ...(deletedRelPath ? { oldRelPath: deletedRelPath } : {}),
              ...(typeof deletedDirectory === 'boolean' ? { isDirectory: deletedDirectory } : {}),
              ...(string(request.opId) ? { opId: request.opId } : {})
            });
          } catch {
            /* A notification failure must not hide a committed write. */
          }
        }
        return result;
      } catch {
        return { ok: false, code: 'error', error: '工作区操作失败' };
      }
    });
}
