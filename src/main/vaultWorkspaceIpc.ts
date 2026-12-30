import { containsForgedSystemBinding } from '../entities/notes/frontmatterCodec';
import { VAULT_WORKSPACE_IPC } from '../shared/vaultWorkspace';
import type { VaultChangedEvent } from '../shared/vaultWorkspace';
import type { VaultWorkspaceIpcDeps } from '../entities/notes/vaultWorkspacePorts';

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
