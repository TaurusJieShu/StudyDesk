/** Vault paths are unencoded POSIX paths relative to the vault root; the root is ''. */
export const VAULT_WORKSPACE_IPC = {
  Tree: 'vault-workspace:tree',
  ClearStaleLock: 'vault-workspace:clear-stale-lock',
  ReadDocument: 'vault-workspace:read-document',
  SaveDocument: 'vault-workspace:save-document',
  CreateNote: 'vault-workspace:create-note',
  CreateFolder: 'vault-workspace:create-folder',
  PreflightMove: 'vault-workspace:preflight-move',
  Move: 'vault-workspace:move',
  Trash: 'vault-workspace:trash',
  Reveal: 'vault-workspace:reveal',
  SearchNotes: 'vault-workspace:search-notes',
  PatchProperties: 'vault-workspace:patch-properties',
  SavePastedImage: 'vault-workspace:save-pasted-image',
  OpenInObsidian: 'vault-workspace:open-in-obsidian',
  ExportDocument: 'vault-workspace:export-document',
  ChangedEvent: 'vault-workspace:changed'
} as const;

export type VaultNodeScope = 'managed_notes' | 'vault_outside';
interface VaultTreeNodeBase {
  relPath: string;
  name: string;
  parentRelPath: string;
  scope: VaultNodeScope;
  isGeneratedMoc?: boolean;
  bytes?: number;
  updatedAt?: string;
  noteKind?: 'preview' | 'review' | 'other';
  title?: string;
}
export interface VaultTreeFileNode extends VaultTreeNodeBase {
  kind: 'file';
}
export interface VaultTreeFolderNode extends VaultTreeNodeBase {
  kind: 'folder';
  children?: VaultTreeNode[];
}
export type VaultTreeNode = VaultTreeFileNode | VaultTreeFolderNode;
export type VaultTreeResult =
  | {
      ok: true;
      vaultRootName: string;
      rootNodes: VaultTreeNode[];
      assetVersion: number;
      incomplete?: boolean;
      warning?: string;
    }
  | { ok: false; code: 'error'; error: string };
export type VaultPropertyValueType =
  'string' | 'number' | 'boolean' | 'null' | 'list' | 'block_scalar' | 'opaque';
export type VaultPropertyEntry = {
  key: string;
  valueType: VaultPropertyValueType;
  displayValue: string;
  items?: string[];
  readonly: boolean;
  readonlyReason?: string;
  isSystemBinding?: boolean;
};
export type VaultProtectionState = {
  locked: boolean;
  reason?: string;
  lockSource?: 'active_run' | 'stale_intent' | 'course_moc' | 'unknown';
  lockingTaskId?: string;
  canClearStaleLock?: boolean;
  remediationHint?: string;
  taskId?: string;
  state?: 'active_intent' | 'pending_run' | 'corrupt_intent' | 'generated_moc' | 'none';
};
export type VaultDocument = {
  relPath: string;
  name: string;
  scope: VaultNodeScope;
  body: string;
  frontmatterRaw: string | null;
  hasFrontmatter: boolean;
  properties: VaultPropertyEntry[];
  sha256: string;
  mtimeMs: number;
  eol: '\n' | '\r\n';
  hasBom: boolean;
  readOnly: boolean;
  readOnlyReason?: string;
  protection: VaultProtectionState;
  assetVersion: number;
};
export type VaultReadDocumentResult =
  | { ok: true; document: VaultDocument }
  | { ok: false; code: 'missing' | 'invalid_path' | 'error'; error: string };
export type VaultSaveDocumentRequest = {
  relPath: string;
  body: string;
  expectedSha256: string;
  forceOverwrite?: boolean;
  opId?: string;
};
export type VaultSaveDocumentResult =
  | {
      ok: true;
      relPath: string;
      sha256: string;
      mtimeMs: number;
      unchanged: boolean;
      opId?: string;
    }
  | {
      ok: false;
      code: 'conflict';
      error: string;
      diskSha256: string;
      diskMtimeMs: number;
      diskBody: string;
      diskDocument?: VaultDocument;
    }
  | {
      ok: false;
      code: 'locked' | 'missing' | 'invalid_path' | 'error';
      error: string;
      protection?: VaultProtectionState;
    };
export type VaultCreateNoteRequest = {
  parentRelPath: string;
  name: string;
  initialBody?: string;
  initialTitle?: string;
};
export type VaultCreateNoteResult =
  | { ok: true; relPath: string; document: VaultDocument }
  | { ok: false; code: 'conflict' | 'locked' | 'invalid_path' | 'error'; error: string };
export type VaultCreateFolderRequest = { parentRelPath: string; name: string };
export type VaultCreateFolderResult =
  | { ok: true; relPath: string }
  | { ok: false; code: 'conflict' | 'locked' | 'invalid_path' | 'error'; error: string };
export type VaultMovePreflightRequest = {
  sourceRelPath: string;
  targetParentRelPath: string;
  newName?: string;
};
export type VaultMovePreflightResult =
  | {
      ok: true;
      allowed: boolean;
      sourceRelPath: string;
      targetRelPath: string;
      isDirectory: boolean;
      assetsToCopyCount: number;
      linksToRewriteCount: number;
      warnings: string[];
      blockers: string[];
    }
  | { ok: false; code: 'missing' | 'invalid_path' | 'locked' | 'error'; error: string };
export type VaultMoveRequest = {
  sourceRelPath: string;
  targetParentRelPath: string;
  newName?: string;
  opId?: string;
};
export type VaultMoveResult =
  | {
      ok: true;
      sourceRelPath: string;
      targetRelPath: string;
      isDirectory: boolean;
      migratedAssetsCount: number;
      rewrittenLinksCount: number;
      newSha256?: string;
      opId?: string;
    }
  | {
      ok: false;
      code:
        'conflict' | 'locked' | 'missing' | 'invalid_path' | 'unsafe_move' | 'partial' | 'error';
      error: string;
      blockers?: string[];
      partialPaths?: string[];
    };
export type VaultTrashRequest = { relPath: string };
export type VaultTrashResult =
  | { ok: true; relPath: string; trashed: boolean; isDirectory: boolean }
  | { ok: false; code: 'locked' | 'missing' | 'invalid_path' | 'error'; error: string };
export type VaultRevealRequest = { relPath: string };
export type VaultRevealResult =
  { ok: true } | { ok: false; code: 'missing' | 'invalid_path' | 'error'; error: string };
export type VaultSearchNotesRequest = { query: string; limit?: number };
export type VaultSearchNoteHit = {
  relPath: string;
  title: string;
  snippet: string;
  scope: VaultNodeScope;
};
export type VaultSearchNotesResult =
  { ok: true; hits: VaultSearchNoteHit[] } | { ok: false; error: string };
export type VaultChangedEvent = {
  kind: 'tree' | 'document' | 'asset' | 'moved' | 'trashed';
  relPaths: string[];
  oldRelPath?: string;
  newRelPath?: string;
  isDirectory?: boolean;
  newSha256?: string;
  assetVersion: number;
  opId?: string;
  fullRefresh?: boolean;
};
export type VaultPropertyPatchOp =
  | { op: 'set_scalar'; key: string; value: string | number | boolean | null }
  | { op: 'set_list'; key: string; items: string[] }
  | { op: 'add_property'; key: string; valueType: 'string' | 'list'; value: string | string[] }
  | { op: 'delete_property'; key: string };
export type VaultPatchPropertiesRequest = {
  relPath: string;
  expectedSha256: string;
  operations: VaultPropertyPatchOp[];
};
export type VaultPatchPropertiesResult =
  | { ok: true; relPath: string; document: VaultDocument; unchanged: boolean }
  | {
      ok: false;
      code: 'locked' | 'conflict' | 'missing' | 'invalid_path' | 'error';
      error: string;
    };
export type VaultSavePastedImageRequest = {
  relPath: string;
  bytes: Uint8Array;
  suggestedName?: string;
  mimeType?: string;
};
export type VaultSavePastedImageResult =
  | { ok: true; relPath: string; assetRelPath: string; markdownSnippet: string }
  | { ok: false; code: string; error: string };
export type VaultOpenInObsidianResult = { ok: true } | { ok: false; error: string };
export type VaultExportFormat = 'markdown' | 'pdf';
export type VaultExportDocumentRequest = {
  relPath: string;
  format: VaultExportFormat;
  /** Optional latest editor buffer when exporting an active document after flush. */
  markdown?: string;
  /** Allowed strictly when silent E2E test mode is enabled; ignored otherwise. */
  targetPath?: string;
};
export type VaultExportDocumentResult =
  | {
      ok: true;
      canceled?: false;
      format: VaultExportFormat;
      outputPath: string;
      fileName: string;
      assetsDir?: string;
      assetCount: number;
      warning?: string;
    }
  | { ok: true; canceled: true }
  | { ok: false; code: 'missing' | 'invalid_path' | 'error'; error: string };
export interface VaultWorkspaceApi {
  clearStaleLock?(
    relPath: string
  ): Promise<{ ok: true; relPath: string } | { ok: false; error: string }>;
  patchProperties?(request: VaultPatchPropertiesRequest): Promise<VaultPatchPropertiesResult>;
  savePastedImage?(request: VaultSavePastedImageRequest): Promise<VaultSavePastedImageResult>;
  openInObsidian?(request: { relPath: string }): Promise<VaultOpenInObsidianResult>;
  exportDocument?(request: VaultExportDocumentRequest): Promise<VaultExportDocumentResult>;
  tree(): Promise<VaultTreeResult>;
  readDocument(relPath: string): Promise<VaultReadDocumentResult>;
  saveDocument(request: VaultSaveDocumentRequest): Promise<VaultSaveDocumentResult>;
  createNote(request: VaultCreateNoteRequest): Promise<VaultCreateNoteResult>;
  createFolder(request: VaultCreateFolderRequest): Promise<VaultCreateFolderResult>;
  preflightMove(request: VaultMovePreflightRequest): Promise<VaultMovePreflightResult>;
  move(request: VaultMoveRequest): Promise<VaultMoveResult>;
  trash(request: VaultTrashRequest): Promise<VaultTrashResult>;
  reveal(request: VaultRevealRequest): Promise<VaultRevealResult>;
  searchNotes(request: VaultSearchNotesRequest): Promise<VaultSearchNotesResult>;
  onChanged(listener: (event: VaultChangedEvent) => void): () => void;
}
export function buildVaultAssetProtocolUrl(relPath: string, assetVersion?: number): string {
  const encoded = relPath.split('/').map(encodeURIComponent).join('/');
  return `studydesk-asset://vault-file/${encoded}${assetVersion === undefined ? '' : `?v=${assetVersion}`}`;
}
