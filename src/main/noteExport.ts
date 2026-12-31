import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { app, dialog, type SaveDialogOptions, type SaveDialogReturnValue } from 'electron';
import {
  deriveExportMeta,
  prepareMarkdownExport,
  preparePdfExport,
  sanitizeExportFileStem,
  type ExportDocumentMeta,
  type ExportedAssetItem,
  type ResolvedImageData
} from '../entities/notes/noteExportAssets';
import { readSafeRegularFile } from '../entities/notes/safeFileRead';
import { validateVaultRelPath } from '../entities/notes/vaultPathCodec';
import { IMAGE_ASSET_MAX_BYTES, NOTE_READ_MAX_BYTES } from '../shared/assetBudgets';
import type {
  VaultExportDocumentRequest,
  VaultExportDocumentResult
} from '../shared/vaultWorkspace';
import { isSilentTestMode } from './silentTestGuard';
import { renderNotePdfBuffer } from './notePdfPrinter';

export interface NoteExportDeps {
  getVaultRoot(): string;
  getUserDataDir?(): string;
  showSaveDialog?(options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
  confirmOverwrite?(options: { title: string; message: string; detail: string }): Promise<boolean>;
  printPdf?(input: {
    meta: ExportDocumentMeta;
    markdown: string;
    assets: ExportedAssetItem[];
    onWarnings?: (warnings: string[]) => void;
    onFailedAssets?: (assetKeys: string[]) => void;
  }): Promise<Buffer>;
  resolveCardImage?(cardId: string): ResolvedImageData | null;
  maxTotalAssetBytes?: number;
  maxAssetCount?: number;
  silent?: boolean;
  /** Only for unit tests; production uses `silent` + `showSaveDialog`. */
  allowExplicitTargetPath?: boolean;
}

class ExportValidationError extends Error {
  readonly code = 'invalid_path' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ExportValidationError';
  }
}

function normalizePathForCompare(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveCanonicalParentDir(rawDir: string): string {
  if (!rawDir || rawDir.includes('\0') || !path.isAbsolute(rawDir)) {
    throw new ExportValidationError('导出目标目录不合法');
  }
  const normalized = path.resolve(rawDir);
  const missingSegments: string[] = [];
  let cursor = normalized;
  while (true) {
    try {
      const stat = fs.statSync(cursor);
      if (!stat.isDirectory()) {
        throw new ExportValidationError('导出目标父路径不是有效目录');
      }
      const realAncestor = fs.realpathSync(cursor);
      return missingSegments.length > 0
        ? path.join(realAncestor, ...missingSegments.reverse())
        : realAncestor;
    } catch (error) {
      if (error instanceof ExportValidationError) throw error;
      const errCode = (error as NodeJS.ErrnoException | null)?.code;
      if (errCode !== 'ENOENT') {
        throw new ExportValidationError('导出目标目录不可访问');
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new ExportValidationError('导出目标目录不存在');
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isSameFileIdentity(
  candidatePath: string,
  sourceRealPath: string,
  sourceStat: fs.BigIntStats
): boolean {
  if (normalizePathForCompare(candidatePath) === normalizePathForCompare(sourceRealPath)) {
    return true;
  }
  let candidateReal: string | null = null;
  try {
    candidateReal = fs.realpathSync(candidatePath);
  } catch {
    candidateReal = null;
  }
  if (
    candidateReal &&
    normalizePathForCompare(candidateReal) === normalizePathForCompare(sourceRealPath)
  ) {
    return true;
  }
  try {
    const candidateStat = fs.statSync(candidatePath, { bigint: true });
    if (
      sourceStat.ino !== 0n &&
      candidateStat.dev === sourceStat.dev &&
      candidateStat.ino === sourceStat.ino
    ) {
      return true;
    }
  } catch {
    // target does not exist or is dangling
  }
  return false;
}

function resolveAndValidateExportTarget(
  rawOutputPath: string,
  noteAbsPath: string
): { outputPath: string; outputDir: string; fileName: string; outputFileStem: string } {
  if (!rawOutputPath || rawOutputPath.includes('\0') || !path.isAbsolute(rawOutputPath)) {
    throw new ExportValidationError('导出目标路径不合法');
  }
  const fileName = path.basename(rawOutputPath);
  if (!fileName || fileName === '.' || fileName === '..' || fileName.includes('\0')) {
    throw new ExportValidationError('导出目标文件名不合法');
  }
  const outputDir = resolveCanonicalParentDir(path.dirname(rawOutputPath));
  const outputPath = path.join(outputDir, fileName);

  let noteRealPath: string;
  let noteStat: fs.BigIntStats;
  try {
    noteRealPath = fs.realpathSync(noteAbsPath);
    noteStat = fs.statSync(noteAbsPath, { bigint: true });
  } catch {
    throw new ExportValidationError('源笔记文件不可访问，已中止导出');
  }

  if (isSameFileIdentity(outputPath, noteRealPath, noteStat)) {
    throw new ExportValidationError('不能覆盖源笔记，请选择其他导出路径');
  }

  try {
    const lstat = fs.lstatSync(outputPath);
    if (lstat.isDirectory()) {
      throw new ExportValidationError('导出目标路径已是目录，请选择其他文件名');
    }
    if (lstat.isSymbolicLink() && isSameFileIdentity(outputPath, noteRealPath, noteStat)) {
      throw new ExportValidationError('不能覆盖源笔记（符号链接指向原文件），请选择其他导出路径');
    }
  } catch (error) {
    if (error instanceof ExportValidationError) throw error;
    const errCode = (error as NodeJS.ErrnoException | null)?.code;
    if (errCode !== 'ENOENT') {
      throw new ExportValidationError('无法校验导出目标路径');
    }
  }

  return {
    outputPath,
    outputDir,
    fileName,
    outputFileStem: path.basename(outputPath, path.extname(outputPath))
  };
}

function assertSafeAssetsDirName(assetsDirName: string): void {
  if (
    !assetsDirName ||
    assetsDirName === '.' ||
    assetsDirName === '..' ||
    assetsDirName.includes('\0') ||
    assetsDirName.includes('/') ||
    assetsDirName.includes('\\') ||
    path.basename(assetsDirName) !== assetsDirName
  ) {
    throw new ExportValidationError('导出资产目录名不合法');
  }
}

function validateAssetsTargetDir(
  parentDir: string,
  assetsDirName: string
): {
  realParent: string;
  targetDir: string;
  existsEmptyDir: boolean;
} {
  assertSafeAssetsDirName(assetsDirName);
  const realParent = resolveCanonicalParentDir(parentDir);
  if (fs.existsSync(realParent)) {
    const pStat = fs.statSync(realParent);
    if (!pStat.isDirectory()) {
      throw new ExportValidationError('导出目标父路径不是目录');
    }
    const confirmedParent = fs.realpathSync(realParent);
    if (normalizePathForCompare(confirmedParent) !== normalizePathForCompare(realParent)) {
      throw new ExportValidationError('导出目标父目录路径发生变化，已拒绝写入资产');
    }
  }
  const targetDir = path.join(realParent, assetsDirName);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(targetDir);
  } catch (error) {
    const errCode = (error as NodeJS.ErrnoException | null)?.code;
    if (errCode === 'ENOENT') {
      return { realParent, targetDir, existsEmptyDir: false };
    }
    throw new ExportValidationError('无法校验导出资产目录状态');
  }
  if (lstat.isSymbolicLink()) {
    throw new ExportValidationError('导出资产目录是符号链接或重解析点，已拒绝写入');
  }
  if (!lstat.isDirectory()) {
    throw new ExportValidationError('导出资产路径已存在且不是目录，已拒绝写入');
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(targetDir);
  } catch {
    throw new ExportValidationError('无法解析导出资产目录真实路径，已拒绝写入');
  }
  if (normalizePathForCompare(realTarget) !== normalizePathForCompare(targetDir)) {
    throw new ExportValidationError('导出资产目录指向目标目录外部或重解析点，已拒绝写入');
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(targetDir);
  } catch {
    throw new ExportValidationError('无法确认既有导出资产目录为空，已拒绝覆盖');
  }
  if (entries.length > 0) {
    throw new ExportValidationError('导出资产目录已存在且非空，请选择其他文件名或空目录');
  }
  return { realParent, targetDir, existsEmptyDir: true };
}

function isInsideRoot(canonicalRoot: string, target: string): boolean {
  const relative = path.relative(canonicalRoot, target);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
}

function resolveSafeVaultFile(canonicalRoot: string, relPath: string): string | null {
  if (!validateVaultRelPath(relPath, { allowAssets: true })) return null;
  let current = canonicalRoot;
  const parts = relPath.split('/');
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return null;
    try {
      const real = fs.realpathSync(current);
      if (!isInsideRoot(canonicalRoot, real)) return null;
    } catch {
      return null;
    }
  }
  return current;
}

function createReadOnlyCardImageResolver(
  userDataDir: string
): { resolve: (cardId: string) => ResolvedImageData | null; close: () => void } {
  const storeRoot = path.join(userDataDir, 'store');
  const dbPath = path.join(storeRoot, 'studydesk.db');
  let db: DatabaseSync | null = null;
  let openAttempted = false;
  let canonicalStoreRoot: string | null = null;

  const ensureOpen = (): boolean => {
    if (openAttempted) return db !== null && canonicalStoreRoot !== null;
    openAttempted = true;
    try {
      if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) return false;
      canonicalStoreRoot = fs.realpathSync(storeRoot);
      db = new DatabaseSync(dbPath, { readOnly: true });
      return true;
    } catch {
      db = null;
      canonicalStoreRoot = null;
      return false;
    }
  };

  return {
    resolve(cardId: string): ResolvedImageData | null {
      if (!ensureOpen() || !db || !canonicalStoreRoot) return null;
      try {
        const row = db
          .prepare('SELECT id, day, image FROM cards WHERE id = ? LIMIT 1')
          .get(cardId) as { id?: string; day?: string; image?: string } | undefined;
        if (!row?.id) return null;
        const candidates: string[] = [];
        if (typeof row.image === 'string' && row.image.trim()) {
          candidates.push(row.image.trim().replace(/\\/g, '/'));
        }
        if (typeof row.day === 'string' && row.day.trim()) {
          candidates.push(`assets/${row.day}/${row.id}.png`, `assets/${row.day}/${row.id}.jpg`);
        }
        for (const rel of candidates) {
          if (!validateVaultRelPath(rel, { allowAssets: true })) continue;
          const abs = resolveSafeVaultFile(canonicalStoreRoot, rel);
          if (!abs) continue;
          const read = readSafeRegularFile(abs, {
            maxBytes: IMAGE_ASSET_MAX_BYTES,
            root: canonicalStoreRoot,
            canonicalRoot: canonicalStoreRoot
          });
          if (read.ok && read.data.byteLength > 0) {
            return { bytes: read.data };
          }
        }
      } catch {
        return null;
      }
      return null;
    },
    close(): void {
      if (!db) return;
      try {
        db.close();
      } catch {
        // ignore close errors
      }
      db = null;
    }
  };
}

function writeFileAtomically(
  targetPath: string,
  data: Buffer | string,
  verifyTarget?: () => void
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.tmp-export-${process.pid}-${crypto.randomUUID()}`);
  let fd: number | null = null;
  try {
    verifyTarget?.();
    fd = fs.openSync(tempPath, 'wx', 0o600);
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    fs.writeFileSync(fd, bytes);
    try {
      fs.fsyncSync(fd);
    } catch {
      // ignore fsync unsupported filesystems
    }
    fs.closeSync(fd);
    fd = null;
    verifyTarget?.();
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

function writeAssetsAtomically(
  parentDir: string,
  assetsDirName: string,
  assets: ExportedAssetItem[]
): string {
  const preflight = validateAssetsTargetDir(parentDir, assetsDirName);
  fs.mkdirSync(preflight.realParent, { recursive: true });
  const confirmedParent = fs.realpathSync(preflight.realParent);
  if (normalizePathForCompare(confirmedParent) !== normalizePathForCompare(preflight.realParent)) {
    throw new ExportValidationError('导出目标父目录路径发生变化，已拒绝写入资产');
  }
  const recheckBeforeStage = validateAssetsTargetDir(confirmedParent, assetsDirName);
  const stagingDir = fs.mkdtempSync(path.join(confirmedParent, '.tmp-export-assets-'));
  let committed = false;
  try {
    const stagingStat = fs.lstatSync(stagingDir);
    if (stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
      throw new ExportValidationError('无法创建安全的临时导出资产目录');
    }
    const realStaging = fs.realpathSync(stagingDir);
    if (normalizePathForCompare(path.dirname(realStaging)) !== normalizePathForCompare(confirmedParent)) {
      throw new ExportValidationError('临时导出资产目录不在目标父目录内');
    }
    for (const asset of assets) {
      if (
        !asset.fileName ||
        asset.fileName === '.' ||
        asset.fileName === '..' ||
        asset.fileName.includes('/') ||
        asset.fileName.includes('\\') ||
        asset.fileName.includes('\0') ||
        path.basename(asset.fileName) !== asset.fileName
      ) {
        throw new ExportValidationError('导出资产文件名不合法');
      }
      const stagedFile = path.join(realStaging, asset.fileName);
      fs.writeFileSync(stagedFile, asset.bytes, { flag: 'wx', mode: 0o644 });
    }
    const finalCheck = validateAssetsTargetDir(confirmedParent, assetsDirName);
    if (finalCheck.existsEmptyDir || recheckBeforeStage.existsEmptyDir) {
      // rmdir fails atomically if the directory ceased to be empty.
      if (finalCheck.existsEmptyDir) {
        fs.rmdirSync(finalCheck.targetDir);
      }
    }
    fs.renameSync(realStaging, finalCheck.targetDir);
    committed = true;
    return finalCheck.targetDir;
  } finally {
    if (!committed) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

function validateExplicitTargetPath(targetPath: string, expectedExt: '.md' | '.pdf'): string | null {
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) return null;
  if (!trimmed.toLowerCase().endsWith(expectedExt)) return `${trimmed}${expectedExt}`;
  return trimmed;
}

function ensureExtension(filePath: string, expectedExt: '.md' | '.pdf'): string {
  return filePath.toLowerCase().endsWith(expectedExt) ? filePath : `${filePath}${expectedExt}`;
}

async function resolveExportOutputPath(params: {
  request: VaultExportDocumentRequest;
  defaultFileName: string;
  deps: NoteExportDeps;
  silent: boolean;
}): Promise<
  | { canceled: true }
  | { canceled: false; outputPath: string; extensionAppended: boolean }
  | { error: string }
> {
  const expectedExt = params.request.format === 'pdf' ? '.pdf' : '.md';
  if (
    (params.silent || params.deps.allowExplicitTargetPath) &&
    typeof params.request.targetPath === 'string' &&
    params.request.targetPath.trim()
  ) {
    const trimmed = params.request.targetPath.trim();
    const valid = validateExplicitTargetPath(trimmed, expectedExt);
    if (!valid) return { error: '导出目标路径不合法' };
    return {
      canceled: false,
      outputPath: valid,
      extensionAppended: !trimmed.toLowerCase().endsWith(expectedExt)
    };
  }

  if (params.silent && process.env.STUDYDESK_E2E_SAVE_PATH?.trim()) {
    const rawEnvPath = process.env.STUDYDESK_E2E_SAVE_PATH.trim();
    const valid = validateExplicitTargetPath(rawEnvPath, expectedExt);
    if (!valid) return { error: '静默测试导出路径不合法' };
    return {
      canceled: false,
      outputPath: valid,
      extensionAppended: !rawEnvPath.toLowerCase().endsWith(expectedExt)
    };
  }

  const options: SaveDialogOptions = {
    title: params.request.format === 'pdf' ? '导出 PDF 书册' : '导出 Markdown',
    defaultPath: params.defaultFileName,
    filters:
      params.request.format === 'pdf'
        ? [{ name: 'PDF 文档', extensions: ['pdf'] }]
        : [{ name: 'Markdown 文档', extensions: ['md'] }]
  };

  const result = params.deps.showSaveDialog
    ? await params.deps.showSaveDialog(options)
    : params.silent
      ? { canceled: true, filePath: '' }
      : await dialog.showSaveDialog(options);

  if (result.canceled || !result.filePath) {
    return { canceled: true };
  }
  const outputPath = ensureExtension(result.filePath, expectedExt);
  return {
    canceled: false,
    outputPath,
    extensionAppended: outputPath !== result.filePath
  };
}

export async function exportVaultDocument(
  request: VaultExportDocumentRequest,
  deps: NoteExportDeps
): Promise<VaultExportDocumentResult> {
  if (
    !request ||
    typeof request.relPath !== 'string' ||
    (request.format !== 'markdown' && request.format !== 'pdf')
  ) {
    return { ok: false, code: 'invalid_path', error: '导出参数不合法' };
  }

  const vaultRoot = deps.getVaultRoot();
  if (!vaultRoot) {
    return { ok: false, code: 'error', error: '未配置 Vault 根目录' };
  }
  let canonicalVaultRoot: string;
  try {
    canonicalVaultRoot = fs.realpathSync(vaultRoot);
  } catch {
    return { ok: false, code: 'missing', error: 'Vault 目录不存在或不可访问' };
  }

  const noteAbsPath = resolveSafeVaultFile(canonicalVaultRoot, request.relPath);
  if (!noteAbsPath) {
    return { ok: false, code: 'missing', error: `找不到笔记或路径不受允许：${request.relPath}` };
  }

  let source = '';
  if (typeof request.markdown === 'string') {
    if (Buffer.byteLength(request.markdown, 'utf8') > NOTE_READ_MAX_BYTES) {
      return { ok: false, code: 'error', error: '笔记内容过大，超出导出上限' };
    }
    source = request.markdown;
  } else {
    const read = readSafeRegularFile(noteAbsPath, {
      maxBytes: NOTE_READ_MAX_BYTES,
      root: canonicalVaultRoot,
      canonicalRoot: canonicalVaultRoot
    });
    if (!read.ok) {
      return { ok: false, code: 'error', error: '读取笔记正文失败' };
    }
    source = read.data.toString('utf8');
  }

  const noteBaseStem = path.posix.basename(request.relPath, path.posix.extname(request.relPath));
  const { meta } = deriveExportMeta(source, noteBaseStem);
  const safeBaseName = sanitizeExportFileStem(meta.title || noteBaseStem, noteBaseStem || 'note');
  const ext = request.format === 'pdf' ? '.pdf' : '.md';
  const silent = deps.silent ?? isSilentTestMode();

  const destination = await resolveExportOutputPath({
    request,
    defaultFileName: `${safeBaseName}${ext}`,
    deps,
    silent
  });
  if ('error' in destination) {
    return { ok: false, code: 'invalid_path', error: destination.error };
  }
  if (destination.canceled) {
    return { ok: true, canceled: true };
  }

  let validatedTarget: ReturnType<typeof resolveAndValidateExportTarget>;
  try {
    validatedTarget = resolveAndValidateExportTarget(destination.outputPath, noteAbsPath);
  } catch (error) {
    return {
      ok: false,
      code: 'invalid_path',
      error: error instanceof Error ? error.message : String(error)
    };
  }

  if (destination.extensionAppended && fs.existsSync(validatedTarget.outputPath)) {
    const shouldConfirm = Boolean(deps.confirmOverwrite) || (!silent && !deps.showSaveDialog);
    if (shouldConfirm) {
      const confirmTitle = '确认覆盖已有文件';
      const confirmMessage = `补全扩展名后目标文件“${validatedTarget.fileName}”已存在，是否覆盖？`;
      const confirmDetail = validatedTarget.outputPath;
      const confirmed = deps.confirmOverwrite
        ? await deps.confirmOverwrite({
            title: confirmTitle,
            message: confirmMessage,
            detail: confirmDetail
          })
        : (
            await dialog.showMessageBox({
              type: 'question',
              buttons: ['取消', '覆盖'],
              defaultId: 0,
              cancelId: 0,
              title: confirmTitle,
              message: confirmMessage,
              detail: confirmDetail
            })
          ).response === 1;
      if (!confirmed) {
        return { ok: true, canceled: true };
      }
    }
  }

  const resolveVaultImage = (vaultRelPath: string): ResolvedImageData | null => {
    const abs = resolveSafeVaultFile(canonicalVaultRoot, vaultRelPath);
    if (!abs) return null;
    const read = readSafeRegularFile(abs, {
      maxBytes: IMAGE_ASSET_MAX_BYTES,
      root: canonicalVaultRoot,
      canonicalRoot: canonicalVaultRoot
    });
    if (!read.ok || read.data.byteLength === 0) return null;
    return { bytes: read.data };
  };

  const cardResolverRef: {
    current: { resolve: (id: string) => ResolvedImageData | null; close: () => void } | null;
  } = { current: null };
  const resolveCardImage = (cardId: string): ResolvedImageData | null => {
    if (deps.resolveCardImage) return deps.resolveCardImage(cardId);
    if (!cardResolverRef.current) {
      let userDataDir = '';
      try {
        userDataDir = deps.getUserDataDir ? deps.getUserDataDir() : app.getPath('userData');
      } catch {
        return null;
      }
      if (!userDataDir) return null;
      cardResolverRef.current = createReadOnlyCardImageResolver(userDataDir);
    }
    return cardResolverRef.current.resolve(cardId);
  };

  let createdAssetsDir: string | null = null;
  let markdownAssetItems: ExportedAssetItem[] = [];
  let pdfAssetItems: ExportedAssetItem[] = [];
  try {
    const { outputDir, outputFileStem, fileName, outputPath } = validatedTarget;
    const verifyTargetUnchanged = (): void => {
      const rechecked = resolveAndValidateExportTarget(outputPath, noteAbsPath);
      if (normalizePathForCompare(rechecked.outputPath) !== normalizePathForCompare(outputPath)) {
        throw new ExportValidationError('导出目标路径在写入前发生变化，已中止导出');
      }
    };

    if (request.format === 'markdown') {
      const prepared = prepareMarkdownExport({
        source,
        noteRelPath: request.relPath,
        outputFileStem,
        resolveVaultImage,
        resolveCardImage,
        maxTotalBytes: deps.maxTotalAssetBytes,
        maxAssetCount: deps.maxAssetCount
      });
      markdownAssetItems = prepared.assets;
      const assetCount = prepared.assets.length;
      let assetsDir: string | undefined;
      if (assetCount > 0 && prepared.assetsDirName) {
        validateAssetsTargetDir(outputDir, prepared.assetsDirName);
        assetsDir = writeAssetsAtomically(outputDir, prepared.assetsDirName, prepared.assets);
        createdAssetsDir = assetsDir;
        for (const item of prepared.assets) {
          item.bytes = Buffer.alloc(0);
        }
      }
      writeFileAtomically(outputPath, prepared.markdown, verifyTargetUnchanged);
      createdAssetsDir = null;
      return {
        ok: true,
        format: 'markdown',
        outputPath,
        fileName,
        ...(assetsDir ? { assetsDir } : {}),
        assetCount,
        ...(prepared.warnings.length > 0
          ? { warning: prepared.warnings.slice(0, 3).join('；') }
          : {})
      };
    }

    const preparedPdf = preparePdfExport({
      source,
      noteRelPath: request.relPath,
      outputFileStem,
      resolveVaultImage,
      resolveCardImage,
      maxTotalBytes: deps.maxTotalAssetBytes,
      maxAssetCount: deps.maxAssetCount
    });
    pdfAssetItems = preparedPdf.assets;
    const printWarnings: string[] = [];
    const failedAssetKeys = new Set<string>();
    const knownAssetKeys = new Set(preparedPdf.assets.map((item) => item.key));
    const printPdf = deps.printPdf ?? renderNotePdfBuffer;
    const pdfBytes = await printPdf({
      meta: preparedPdf.meta,
      markdown: preparedPdf.markdown,
      assets: preparedPdf.assets,
      onWarnings: (ws) => {
        for (const w of ws) {
          if (typeof w === 'string' && w.trim()) printWarnings.push(w.trim());
        }
      },
      onFailedAssets: (keys) => {
        for (const key of keys) {
          if (knownAssetKeys.has(key)) failedAssetKeys.add(key);
        }
      }
    });
    for (const item of preparedPdf.assets) {
      item.bytes = Buffer.alloc(0);
    }
    writeFileAtomically(outputPath, pdfBytes, verifyTargetUnchanged);
    const allWarnings = [...printWarnings, ...preparedPdf.warnings];
    const assetCount = Math.max(0, preparedPdf.assets.length - failedAssetKeys.size);
    return {
      ok: true,
      format: 'pdf',
      outputPath,
      fileName,
      assetCount,
      ...(allWarnings.length > 0 ? { warning: allWarnings.slice(0, 3).join('；') } : {})
    };
  } catch (error) {
    if (createdAssetsDir) {
      try {
        fs.rmSync(createdAssetsDir, { recursive: true, force: true });
      } catch {
        // ignore rollback cleanup errors
      }
    }
    return {
      ok: false,
      code: error instanceof ExportValidationError ? 'invalid_path' : 'error',
      error: error instanceof Error ? error.message : String(error)
    };
  } finally {
    for (const item of markdownAssetItems) item.bytes = Buffer.alloc(0);
    for (const item of pdfAssetItems) item.bytes = Buffer.alloc(0);
    cardResolverRef.current?.close();
  }
}
