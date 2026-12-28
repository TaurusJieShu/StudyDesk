import type {
  VaultPropertyEntry,
  VaultProtectionState,
  VaultWorkspaceApi
} from '../../shared/vaultWorkspace';

/** Decoded body and frontmatter metadata; the original buffer remains the source of truth. */
export interface FrontmatterSplitResult {
  body: string;
  frontmatterRaw: string | null;
  hasFrontmatter: boolean;
  properties: VaultPropertyEntry[];
  eol: '\n' | '\r\n';
  hasBom: boolean;
  bodyStartOffset?: number;
  readOnly?: boolean;
  readOnlyReason?: string;
}
export interface FrontmatterCodecPort {
  splitDocument(rawBuffer: Buffer): FrontmatterSplitResult;
  reassembleDocument(originalBuffer: Buffer, nextBody: string): Buffer;
  hasProtectedSystemBinding(frontmatterRaw: string | null): boolean;
}
export interface VaultImageLinkRewritePlan {
  replacements: Array<{ start: number; end: number; text: string }>;
  assetsToCopy: Array<{ sourceRelPath: string; targetRelPath: string }>;
  warnings: string[];
  blockers: string[];
}
export interface VaultAssetMigratorPort {
  planMarkdownAssetMigration(params: {
    markdown: string;
    sourceRelPath: string;
    targetRelPath: string;
  }): VaultImageLinkRewritePlan;
  applyOffsetReplacements(
    markdown: string,
    replacements: VaultImageLinkRewritePlan['replacements']
  ): string;
  resolveMarkdownRelativeTarget(documentRelPath: string, rawTarget: string): string | null;
}
export interface VaultFileIdentity {
  dev: string;
  ino: string;
  birthtimeNs: string;
}

export interface VaultProtectionPort {
  inspectPathProtection(
    relPath: string,
    isDirectory?: boolean,
    exactTarget?: boolean
  ): VaultProtectionState;
  inspectReservedTarget(relPath: string, subtree?: boolean): VaultProtectionState;
  listReservedTargets?(): string[];
  clearStalePublishLock?(
    relPath: string,
    bytes: Buffer,
    identity?: VaultFileIdentity,
    absPath?: string
  ): void;
}
export type VaultRelPathMigrationResult = { ok: true } | { ok: false; error: string };
export interface VaultRelPathMigrationPort {
  migrateRelPath(params: {
    oldRelPath: string;
    newRelPath: string;
    isDirectory: boolean;
    opId: string;
    beforeContent?: string;
    afterContent?: string;
  }): VaultRelPathMigrationResult;
  hasAppliedOp?(
    opId: string,
    expected?: { oldRelPath: string; newRelPath: string; isDirectory: boolean }
  ): boolean;
}
export interface VaultSystemActionsPort {
  revealInFileManager(absPath: string): Promise<void>;
  trashItem(absPath: string): Promise<void>;
}
/** Dependencies injected into the main-process workspace and IPC registration. */
export interface VaultWorkspaceIpcDeps {
  getVaultRoot(): string;
  workspace: Omit<VaultWorkspaceApi, 'onChanged'>;
  frontmatterCodec: FrontmatterCodecPort;
  assetMigrator: VaultAssetMigratorPort;
  protection: VaultProtectionPort;
  relPathMigration: VaultRelPathMigrationPort;
  systemActions: VaultSystemActionsPort;
}
