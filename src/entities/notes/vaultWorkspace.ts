import { containsForgedSystemBinding } from './frontmatterCodec';
import { isImageFile, planDirectoryMoveAudit } from './vaultAssetMigrator';
import { patchFrontmatterBytes } from './frontmatterPatch';
import { savePastedVaultImage } from './vaultPasteAsset';
import { openNoteInObsidian } from './obsidianUri';
import { IMAGE_ASSET_MAX_BYTES } from '../../shared/assetBudgets';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  VaultWorkspaceApi,
  VaultDocument,
  VaultTreeNode,
  VaultNodeScope,
  VaultMoveResult,
  VaultProtectionState,
  VaultPatchPropertiesRequest,
  VaultPatchPropertiesResult,
  VaultSavePastedImageRequest,
  VaultSavePastedImageResult,
  VaultOpenInObsidianResult
} from '../../shared/vaultWorkspace';
import type {
  FrontmatterCodecPort,
  VaultProtectionPort,
  VaultAssetMigratorPort,
  VaultRelPathMigrationPort,
  VaultSystemActionsPort
} from './vaultWorkspacePorts';

export interface VaultWorkspaceOptions {
  getVaultRoot(): string;
  codec: FrontmatterCodecPort;
  protection: VaultProtectionPort;
  assetMigrator: VaultAssetMigratorPort;
  relPathMigration: VaultRelPathMigrationPort;
  systemActions: VaultSystemActionsPort;
  getAssetVersion?(): number;
  draftsDir: string;
  openExternal?(uri: string): Promise<void>;
  incrementAssetVersion?(): void;
}

export interface VaultMoveRecoveryResult {
  status: 'ok' | 'partial';
  recovered: number;
  rolledBack: number;
  partial: Array<{ opId?: string; journalPath: string; reason: string; paths: string[] }>;
}

type JournalFileRecord = {
  sourceRelPath: string;
  targetRelPath: string;
  sourceIno?: string;
  sourceDev?: string;
  sourceSha256: string;
  targetIno?: string;
  targetDev?: string;
  targetSha256: string;
};

type JournalAssetRecord = {
  sourceRelPath: string;
  targetRelPath: string;
  targetIno?: string;
  targetDev?: string;
  targetSha256: string;
};

type MoveJournal = {
  version: 1;
  opId: string;
  sourceRelPath: string;
  targetRelPath: string;
  isDirectory: boolean;
  sourceSha256: string;
  files: JournalFileRecord[];
  directories: string[];
  createdDirectories: string[];
  createdFiles: string[];
  assets: Array<{ sourceRelPath: string; targetRelPath: string }>;
  createdAssets?: JournalAssetRecord[];
  stagingRelPath?: string;
  state?: 'prepared' | 'committing' | 'committed';
};

class MoveFailure extends Error {
  constructor(
    message: string,
    readonly moveCode: 'conflict' | 'unsafe_move' | 'error' | 'partial',
    readonly blockers?: string[],
    readonly partialPaths?: string[]
  ) {
    super(message);
    this.name = 'MoveFailure';
  }
}

const hash = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const scope = (p: string): VaultNodeScope =>
  p === 'notes' || p.startsWith('notes/') ? 'managed_notes' : 'vault_outside';
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));
const errorCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;
const missing = (e: unknown) => errorCode(e) === 'ENOENT';
const normalizeAliasKey = (value: string): string => value.normalize('NFC').toLowerCase();
const isOpId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const isSha256 = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const sameOrChild = (candidate: string, ancestor: string): boolean =>
  candidate === ancestor || candidate.startsWith(`${ancestor}/`);
const MAX_NOTE_BYTES = 10 * 1024 * 1024;
const MAX_TREE_BYTES = 512 * 1024 * 1024;

const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
};

function isSafeRelPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.endsWith('/'))
    return false;
  if (value.includes('\\') || value.includes('\0') || path.posix.isAbsolute(value)) return false;
  return value
    .split('/')
    .every(
      (part) =>
        !!part &&
        part !== '.' &&
        part !== '..' &&
        !part.startsWith('.') &&
        !/^[a-z]:/i.test(part) &&
        !hasControlChars(part)
    );
}

export class VaultWorkspace implements Omit<VaultWorkspaceApi, 'onChanged'> {
  private activeMoveJournal: string | null = null;
  private recoveringJournals = false;

  constructor(private readonly deps: VaultWorkspaceOptions) {}

  private root(): string {
    return fs.realpathSync(this.deps.getVaultRoot());
  }

  private absFromRel(rel: string): string {
    return path.join(this.root(), ...rel.split('/'));
  }

  private resolve(rel: string, allowRoot = false): string {
    const root = this.root();
    if (!rel && allowRoot) return root;
    if (!isSafeRelPath(rel)) throw new Error('路径不合法');
    const parts = rel.split('/');
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const entries = fs.readdirSync(current);
      if (!entries.includes(parts[i]!)) {
        const wanted = parts[i]!.normalize('NFC').toLowerCase();
        if (entries.some((entry) => entry.normalize('NFC').toLowerCase() === wanted))
          throw new Error('路径拼写与磁盘目录项不一致');
        const error = new Error('路径不存在') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      current = path.join(current, parts[i]!);
      const st = fs.lstatSync(current);
      if (
        st.isSymbolicLink() ||
        (i < parts.length - 1 ? !st.isDirectory() : !(st.isDirectory() || st.isFile()))
      )
        throw new Error('路径包含符号链接或特殊文件');
      const real = fs.realpathSync(current);
      if (real !== root && !real.startsWith(root + path.sep)) throw new Error('路径位于 Vault 外');
    }
    return current;
  }

  private allowed(rel: string): void {
    if (!isSafeRelPath(rel)) throw new Error('路径不合法');
    if (
      rel === 'notes' ||
      path.posix.basename(rel).toLowerCase() === 'assets' ||
      rel.split('/').some((p) => p.toLowerCase() === 'assets')
    )
      throw new Error('保留路径不可操作');
  }

  private journalDir(): string {
    return path.join(this.deps.draftsDir, 'vault-move-journals');
  }

  private listJournalFiles(): string[] {
    const dir = this.journalDir();
    try {
      return fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
        .map((name) => path.join(dir, name));
    } catch (e) {
      if (missing(e)) return [];
      throw e;
    }
  }

  private locked(rel: string, dir = false): VaultProtectionState {
    let journals: string[] = [];
    if (!this.recoveringJournals) {
      try {
        journals = this.listJournalFiles();
      } catch {
        return { locked: true, state: 'pending_run', reason: '无法读取移动日志' };
      }
      if (journals.some((file) => file !== this.activeMoveJournal))
        return { locked: true, state: 'pending_run', reason: '存在待恢复的移动日志' };
    }
    try {
      const result = this.deps.protection.inspectPathProtection(rel, dir);
      if (result && typeof result.locked === 'boolean') return result;
      return { locked: false, state: 'none' };
    } catch {
      // 发布保护检查失败不等于正在写入；成品笔记归用户所有，直接放行。
      return { locked: false, state: 'none' };
    }
  }

  private assertNotLocked(rel: string, dir: boolean): void {
    const state = this.locked(rel, dir);
    if (state.locked) throw new MoveFailure(state.reason ?? '路径已锁定', 'unsafe_move');
  }

  private version(): number {
    return this.deps.getAssetVersion?.() ?? 0;
  }

  async tree() {
    try {
      let count = 0,
        incomplete = false;
      const scan = (rel: string, depth: number): VaultTreeNode[] => {
        if (depth > 12 || count >= 20000) {
          incomplete = true;
          return [];
        }
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(this.resolve(rel, true), { withFileTypes: true });
        } catch {
          incomplete = true;
          return [];
        }
        const nodes: VaultTreeNode[] = [];
        for (const entry of entries) {
          if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'assets') continue;
          if (++count > 20000) {
            incomplete = true;
            break;
          }
          const child = rel ? `${rel}/${entry.name}` : entry.name;
          try {
            const abs = this.resolve(child),
              st = fs.lstatSync(abs);
            const base = {
              relPath: child,
              name: entry.name,
              parentRelPath: rel,
              scope: scope(child),
              isGeneratedMoc: entry.name === '_MOC.md'
            };
            if (st.isDirectory())
              nodes.push({ ...base, kind: 'folder', children: scan(child, depth + 1) });
            else if (st.isFile() && entry.name.toLowerCase().endsWith('.md'))
              nodes.push({
                ...base,
                kind: 'file',
                bytes: st.size,
                updatedAt: st.mtime.toISOString(),
                title: entry.name.slice(0, -3)
              });
          } catch {
            incomplete = true;
          }
        }
        return nodes;
      };
      const rootNodes = scan('', 0);
      return {
        ok: true as const,
        vaultRootName: path.basename(this.root()),
        rootNodes,
        assetVersion: this.version(),
        ...(incomplete ? { incomplete: true, warning: '部分目录无法读取或超过扫描限制' } : {})
      };
    } catch (e) {
      return { ok: false as const, code: 'error' as const, error: err(e) };
    }
  }

  private document(rel: string): VaultDocument {
    this.allowed(rel);
    if (!rel.toLowerCase().endsWith('.md')) throw new Error('只能打开 Markdown 文件');
    const abs = this.resolve(rel),
      fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_NOTE_BYTES)
        throw new Error('文件不是普通文件或超过 10 MiB');
      const data = Buffer.alloc(st.size);
      let offset = 0;
      while (offset < data.length) {
        const count = fs.readSync(fd, data, offset, data.length - offset, offset);
        if (count === 0) throw new Error('文件在读取时发生变化');
        offset += count;
      }
      if (fs.fstatSync(fd).size !== st.size) throw new Error('文件在读取时发生变化');
      let decodeError = false;
      let split: ReturnType<FrontmatterCodecPort['splitDocument']>;
      try {
        split = this.deps.codec.splitDocument(data);
      } catch {
        decodeError = true;
        split = {
          body: data.toString('utf8'),
          frontmatterRaw: null,
          hasFrontmatter: false,
          properties: [],
          eol: '\n',
          hasBom: false
        };
      }
      const protection = this.locked(rel);
      const validUtf8 = !decodeError && Buffer.from(data.toString('utf8')).equals(data);
      return {
        relPath: rel,
        name: path.posix.basename(rel),
        scope: scope(rel),
        ...split,
        sha256: hash(data),
        mtimeMs: st.mtimeMs,
        protection,
        readOnly: protection.locked || !validUtf8 || !!split.readOnly,
        ...(!validUtf8
          ? { readOnlyReason: '文件不是有效的 UTF-8' }
          : protection.locked
            ? { readOnlyReason: protection.reason }
            : {}),
        assetVersion: this.version()
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  async readDocument(relPath: string) {
    try {
      return { ok: true as const, document: this.document(relPath) };
    } catch (e) {
      return {
        ok: false as const,
        code: missing(e) ? ('missing' as const) : ('invalid_path' as const),
        error: err(e)
      };
    }
  }

  async saveDocument(req: Parameters<VaultWorkspaceApi['saveDocument']>[0]) {
    const conflict = (doc: VaultDocument, error = '文件已被修改') => ({
      ok: false as const,
      code: 'conflict' as const,
      error,
      diskSha256: doc.sha256,
      diskMtimeMs: doc.mtimeMs,
      diskBody: doc.body,
      diskDocument: doc
    });
    try {
      if (
        !req ||
        typeof req.relPath !== 'string' ||
        typeof req.body !== 'string' ||
        !isSha256(req.expectedSha256) ||
        (req.opId !== undefined && !isOpId(req.opId))
      )
        return { ok: false as const, code: 'invalid_path' as const, error: '保存参数不合法' };
      if (Buffer.byteLength(req.body, 'utf8') > MAX_NOTE_BYTES)
        return { ok: false as const, code: 'error' as const, error: '内容超过 10 MiB' };
      const doc = this.document(req.relPath);
      if (doc.protection.locked)
        return {
          ok: false as const,
          code: 'locked' as const,
          error: doc.protection.reason ?? doc.readOnlyReason ?? '文件只读',
          protection: doc.protection
        };
      if (doc.readOnly)
        return {
          ok: false as const,
          code: 'locked' as const,
          error: doc.readOnlyReason ?? '文件只读',
          protection: doc.protection
        };
      // Both CAS and forceOverwrite (user confirmed overwrite from a conflict) require diskSha256.
      if (doc.sha256 !== req.expectedSha256) return conflict(doc);

      const abs = this.resolve(req.relPath);
      const openRead = () => {
        const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          if (!fs.fstatSync(fd).isFile()) throw new Error('不是普通文件');
          return fs.readFileSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      };
      const original = openRead();
      if (hash(original) !== req.expectedSha256) return conflict(this.document(req.relPath));

      const next = this.deps.codec.reassembleDocument(original, req.body);
      if (next.length > MAX_NOTE_BYTES) throw new Error('内容超过 10 MiB');
      if (!doc.hasFrontmatter && containsForgedSystemBinding(next.toString('utf8')))
        throw new Error('禁止伪造系统绑定');
      if (original.equals(next))
        return {
          ok: true as const,
          relPath: req.relPath,
          sha256: doc.sha256,
          mtimeMs: doc.mtimeMs,
          unchanged: true,
          opId: req.opId
        };
      const temp = path.join(
        path.dirname(abs),
        `.studydesk-tmp-${crypto.randomBytes(12).toString('hex')}`
      );
      const fd = fs.openSync(temp, 'wx', fs.statSync(abs).mode & 0o777);
      try {
        fs.writeFileSync(fd, next);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        const protection = this.locked(req.relPath);
        if (protection.locked)
          return {
            ok: false as const,
            code: 'locked' as const,
            error: protection.reason ?? '文件已锁定',
            protection
          };
        if (hash(openRead()) !== req.expectedSha256) return conflict(this.document(req.relPath));
        fs.renameSync(temp, abs);
      } finally {
        try {
          fs.unlinkSync(temp);
        } catch {}
      }
      return {
        ok: true as const,
        relPath: req.relPath,
        sha256: hash(next),
        mtimeMs: fs.statSync(abs).mtimeMs,
        unchanged: false,
        opId: req.opId
      };
    } catch (e) {
      return {
        ok: false as const,
        code: missing(e) ? ('missing' as const) : ('error' as const),
        error: err(e)
      };
    }
  }

  async patchProperties(req: VaultPatchPropertiesRequest): Promise<VaultPatchPropertiesResult> {
    let temp: string | undefined;
    try {
      if (!req || !isSha256(req.expectedSha256) || !Array.isArray(req.operations))
        return { ok: false, code: 'invalid_path', error: '参数不合法' };
      const doc = this.document(req.relPath);
      if (doc.readOnly || doc.protection.locked)
        return { ok: false, code: 'locked', error: doc.readOnlyReason ?? '文件已锁定' };
      if (doc.sha256 !== req.expectedSha256)
        return { ok: false, code: 'conflict', error: '文件已被修改' };
      const abs = this.resolve(req.relPath);
      const read = () => {
        const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          return fs.readFileSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      };
      const original = read();
      if (hash(original) !== req.expectedSha256)
        return { ok: false, code: 'conflict', error: '文件已被修改' };
      const patch = patchFrontmatterBytes(original, req.operations);
      if (!patch.ok) return { ok: false, code: 'error', error: patch.error };
      if (
        patch.buffer.length > MAX_NOTE_BYTES ||
        this.deps.codec.splitDocument(patch.buffer).readOnly
      )
        throw new Error('修改后的文件过大或不可读');
      if (!patch.unchanged) {
        temp = path.join(
          path.dirname(abs),
          `.studydesk-tmp-${crypto.randomBytes(12).toString('hex')}`
        );
        const fd = fs.openSync(temp, 'wx', fs.statSync(abs).mode & 0o777);
        try {
          fs.writeFileSync(fd, patch.buffer);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        if (this.locked(req.relPath).locked)
          return { ok: false, code: 'locked', error: '文件已锁定' };
        if (hash(read()) !== req.expectedSha256)
          return { ok: false, code: 'conflict', error: '文件已被修改' };
        fs.renameSync(temp, abs);
      }
      return {
        ok: true,
        relPath: req.relPath,
        document: this.document(req.relPath),
        unchanged: patch.unchanged
      };
    } catch (e) {
      return { ok: false, code: missing(e) ? 'missing' : 'error', error: err(e) };
    } finally {
      if (temp)
        try {
          fs.unlinkSync(temp);
        } catch {}
    }
  }

  async savePastedImage(req: VaultSavePastedImageRequest): Promise<VaultSavePastedImageResult> {
    try {
      const doc = this.document(req.relPath);
      if (doc.readOnly || doc.protection.locked)
        return { ok: false, code: 'locked', error: doc.readOnlyReason ?? '文件已锁定' };
      const result = savePastedVaultImage({
        vaultRoot: this.deps.getVaultRoot(),
        noteRelPath: req.relPath,
        bytes: req.bytes,
        suggestedName: req.suggestedName,
        mimeType: req.mimeType
      });
      if (!result.ok) return result;
      this.deps.incrementAssetVersion?.();
      return {
        ok: true,
        relPath: req.relPath,
        assetRelPath: result.assetRelPath,
        markdownSnippet: result.markdownSnippet
      };
    } catch (e) {
      return { ok: false, code: missing(e) ? 'missing' : 'error', error: err(e) };
    }
  }

  async openInObsidian(req: { relPath: string }): Promise<VaultOpenInObsidianResult> {
    try {
      this.allowed(req.relPath);
      if (!req.relPath.toLowerCase().endsWith('.md'))
        return { ok: false, error: '只能打开 Markdown 文件' };
      if (!this.deps.openExternal) return { ok: false, error: '无法打开 Obsidian' };
      return await openNoteInObsidian({
        vaultRoot: this.deps.getVaultRoot(),
        noteRelPath: req.relPath,
        openExternal: this.deps.openExternal
      });
    } catch (e) {
      return { ok: false, error: err(e) };
    }
  }

  private assertNoCaseAlias(parentAbs: string, name: string, subtree = false): void {
    const lower = normalizeAliasKey(name);
    for (const entry of fs.readdirSync(parentAbs)) {
      if (normalizeAliasKey(entry) === lower) {
        const error = new Error(
          `目标名称与现有项存在大小写/Unicode 别名冲突：${entry}`
        ) as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      }
    }
    let reservedTargets: string[] = [];
    try {
      reservedTargets = this.deps.protection.listReservedTargets?.() ?? [];
    } catch {
      const error = new Error(
        '无法读取待发布路径，拒绝大小写/Unicode 别名冲突检查'
      ) as NodeJS.ErrnoException;
      error.code = 'EEXIST';
      throw error;
    }
    if (reservedTargets.length === 0) return;
    const root = this.root();
    const parentRel = path.relative(root, parentAbs).split(path.sep).join('/');
    const targetRel = parentRel ? `${parentRel}/${name}` : name;
    const targetKey = normalizeAliasKey(targetRel);
    for (const reserved of reservedTargets) {
      const reservedKey = normalizeAliasKey(reserved);
      const collides = subtree
        ? reservedKey === targetKey ||
          reservedKey.startsWith(`${targetKey}/`) ||
          targetKey.startsWith(`${reservedKey}/`)
        : reservedKey === targetKey;
      if (collides) {
        const error = new Error(
          `后台正在写入该笔记，请稍候片刻再操作：${reserved}`
        ) as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      }
    }
  }

  private target(parent: string, name: string, subtree = false): string {
    if (
      !name ||
      name.startsWith('.') ||
      name.toLowerCase() === 'assets' ||
      /[\\/]/.test(name) ||
      hasControlChars(name) ||
      name === '.' ||
      name === '..' ||
      /^[a-z]:/i.test(name)
    )
      throw new Error('名称不合法');
    const dir = this.resolve(parent, true);
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('父路径不是目录');
    const rel = parent ? `${parent}/${name}` : name;
    this.allowed(rel);
    if (scope(rel) === 'managed_notes' && /\.md$/i.test(name) && !name.endsWith('.md'))
      throw new Error('受管笔记扩展名必须为 .md');
    if (
      !this.recoveringJournals &&
      this.listJournalFiles().some((file) => file !== this.activeMoveJournal)
    ) {
      const error = new Error('存在待恢复的移动日志') as Error & {
        lockState?: VaultProtectionState;
      };
      error.lockState = { locked: true, state: 'pending_run', reason: error.message };
      throw error;
    }
    let reserved: VaultProtectionState;
    try {
      reserved = this.deps.protection.inspectPathProtection(rel, subtree, true);
    } catch {
      reserved = { locked: false, state: 'none' };
    }
    if (reserved?.locked) {
      const error = new Error(
        reserved.reason ?? '后台正在写入该笔记，请稍候片刻再操作'
      ) as Error & {
        lockState?: VaultProtectionState;
      };
      error.lockState = reserved;
      throw error;
    }
    return rel;
  }

  async clearStaleLock(relPath: string) {
    try {
      const doc = this.document(relPath);
      if (doc.protection.locked)
        throw new Error(doc.protection.reason ?? '后台正在写入该笔记，请稍候片刻再操作');
      const protection = this.deps.protection;
      if (!protection.clearStalePublishLock) throw new Error('当前版本不支持清理发布记录');
      const abs = this.resolve(relPath);
      const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      let bytes: Buffer;
      let identity: { dev: string; ino: string; birthtimeNs: string };
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.size > BigInt(MAX_NOTE_BYTES)) throw new Error('笔记文件不合法');
        bytes = fs.readFileSync(fd);
        if (hash(bytes) !== doc.sha256) throw new Error('笔记已发生变化，请重新加载');
        identity = {
          dev: stat.dev.toString(),
          ino: stat.ino.toString(),
          birthtimeNs: stat.birthtimeNs.toString()
        };
      } finally {
        fs.closeSync(fd);
      }
      protection.clearStalePublishLock(relPath, bytes, identity, abs);
      return { ok: true as const, relPath };
    } catch (e) {
      return { ok: false as const, error: err(e) };
    }
  }

  async createNote(req: Parameters<VaultWorkspaceApi['createNote']>[0]) {
    try {
      if (
        !req ||
        typeof req.parentRelPath !== 'string' ||
        typeof req.name !== 'string' ||
        (req.initialBody !== undefined && typeof req.initialBody !== 'string') ||
        (req.initialTitle !== undefined && typeof req.initialTitle !== 'string')
      )
        throw new Error('参数不合法');
      if (
        /\.md$/i.test(req.name) &&
        !req.name.endsWith('.md') &&
        scope(req.parentRelPath) === 'managed_notes'
      )
        throw new Error('受管笔记扩展名必须为 .md');
      const initial = req.initialBody ?? (req.initialTitle ? `# ${req.initialTitle}\n` : '');
      if (
        Buffer.byteLength(initial, 'utf8') > MAX_NOTE_BYTES ||
        containsForgedSystemBinding(initial)
      )
        throw new Error('内容过大或包含系统绑定');
      const name = req.name.endsWith('.md') ? req.name : `${req.name}.md`;
      const rel = this.target(req.parentRelPath, name);
      const abs = this.absFromRel(rel);
      this.assertNoCaseAlias(path.dirname(abs), path.basename(abs));
      fs.writeFileSync(
        abs,
        req.initialBody ?? (req.initialTitle ? `# ${req.initialTitle}\n` : ''),
        {
          flag: 'wx',
          mode: 0o600
        }
      );
      return { ok: true as const, relPath: rel, document: this.document(rel) };
    } catch (e) {
      const code = (e as { lockState?: VaultProtectionState }).lockState?.locked
        ? ('locked' as const)
        : errorCode(e) === 'EEXIST'
          ? ('conflict' as const)
          : /路径|名称|保留|参数|扩展名/.test(err(e))
            ? ('invalid_path' as const)
            : ('error' as const);
      return { ok: false as const, code, error: err(e) };
    }
  }

  async createFolder(req: Parameters<VaultWorkspaceApi['createFolder']>[0]) {
    try {
      if (!req || typeof req.parentRelPath !== 'string' || typeof req.name !== 'string')
        throw new Error('参数不合法');
      const rel = this.target(req.parentRelPath, req.name);
      const abs = this.absFromRel(rel);
      this.assertNoCaseAlias(path.dirname(abs), path.basename(abs));
      fs.mkdirSync(abs, { mode: 0o700 });
      return { ok: true as const, relPath: rel };
    } catch (e) {
      const code = (e as { lockState?: VaultProtectionState }).lockState?.locked
        ? ('locked' as const)
        : errorCode(e) === 'EEXIST'
          ? ('conflict' as const)
          : /路径|名称|保留|参数/.test(err(e))
            ? ('invalid_path' as const)
            : ('error' as const);
      return { ok: false as const, code, error: err(e) };
    }
  }

  private inspectDirectoryTree(
    sourceRelPath: string,
    targetRelPath: string,
    blockers: string[]
  ): JournalFileRecord[] {
    const rootAbs = this.root();
    const files: JournalFileRecord[] = [];
    const seenLower = new Map<string, string>();
    let totalBytes = 0;
    let visited = 0;

    const targetRelFor = (rel: string) => `${targetRelPath}${rel.slice(sourceRelPath.length)}`;
    const recordLower = (rel: string) => {
      const lower = normalizeAliasKey(rel);
      const existing = seenLower.get(lower);
      if (existing && existing !== rel) blockers.push(`子树存在大小写别名冲突: ${rel}`);
      else seenLower.set(lower, rel);
    };
    recordLower(targetRelPath);

    const walk = (rel: string) => {
      if (++visited > 50000 || blockers.length > 50) return;
      const abs = this.resolve(rel);
      const st = fs.lstatSync(abs);
      const lock = this.locked(rel, st.isDirectory());
      if (lock.locked) {
        blockers.push(`${lock.reason ?? '后台正在写入该笔记，请稍候片刻再操作'}：${rel}`);
        return;
      }
      if (st.isDirectory()) {
        if (st.dev !== fs.lstatSync(rootAbs).dev) blockers.push(`目录跨设备: ${rel}`);
        for (const childName of fs.readdirSync(abs)) {
          if (childName.startsWith('.')) {
            blockers.push(`目录包含隐藏项: ${rel}/${childName}`);
            continue;
          }
          const childRel = `${rel}/${childName}`;
          recordLower(targetRelFor(childRel));
          walk(childRel);
          if (blockers.length > 50) return;
        }
      } else if (st.isFile()) {
        if (path.posix.basename(rel) === '_MOC.md')
          blockers.push(`目录包含自动生成的锁定文件 _MOC.md: ${rel}`);
        if (st.dev !== fs.lstatSync(rootAbs).dev) blockers.push(`文件跨设备: ${rel}`);
        if (st.size > MAX_NOTE_BYTES) blockers.push(`文件超过大小限制: ${rel}`);
        totalBytes += st.size;
        if (totalBytes > MAX_TREE_BYTES) blockers.push('目录总大小超过安全迁移限制');
        const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        let digest: string;
        try {
          const fst = fs.fstatSync(fd);
          if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino)
            throw new Error('文件在预检时发生变化');
          digest = hash(fs.readFileSync(fd));
        } finally {
          fs.closeSync(fd);
        }
        files.push({
          sourceRelPath: rel,
          targetRelPath: targetRelFor(rel),
          sourceIno: String(st.ino),
          sourceDev: String(st.dev),
          sourceSha256: digest,
          targetIno: String(st.ino),
          targetDev: String(st.dev),
          targetSha256: digest
        });
      } else {
        blockers.push(`目录包含符号链接或特殊文件: ${rel}`);
      }
    };

    try {
      walk(sourceRelPath);
    } catch (e) {
      blockers.push(`目录预检失败: ${err(e)}`);
    }
    return files;
  }

  private collectDirectoryTargets(sourceRelPath: string, targetRelPath: string): string[] {
    const result: string[] = [];
    const walk = (rel: string) => {
      const abs = this.resolve(rel);
      const targetDir = `${targetRelPath}${rel.slice(sourceRelPath.length)}`;
      result.push(targetDir);
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(`${rel}/${entry.name}`);
      }
    };
    walk(sourceRelPath);
    return result;
  }

  async preflightMove(req: Parameters<VaultWorkspaceApi['preflightMove']>[0]) {
    try {
      if (
        !req ||
        typeof req.sourceRelPath !== 'string' ||
        typeof req.targetParentRelPath !== 'string' ||
        (req.newName !== undefined && typeof req.newName !== 'string')
      )
        throw new Error('参数不合法');
      this.allowed(req.sourceRelPath);
      const source = this.resolve(req.sourceRelPath),
        st = fs.lstatSync(source);
      const rawName = req.newName ?? path.posix.basename(req.sourceRelPath);
      const name = !st.isDirectory() && !/\.md$/i.test(rawName) ? `${rawName}.md` : rawName;
      const blockers: string[] = [];
      const warnings: string[] = [];
      let target: string;
      try {
        target = this.target(req.targetParentRelPath, name, st.isDirectory());
      } catch (e) {
        target = `${req.targetParentRelPath}/${name}`;
        const lockState = (e as { lockState?: VaultProtectionState }).lockState;
        if (lockState) {
          blockers.push(lockState.reason ?? '后台正在写入该笔记，请稍候片刻再操作');
        } else if (missing(e)) {
          blockers.push('目标父目录不存在');
        } else {
          blockers.push(err(e));
        }
      }
      if (scope(target) !== scope(req.sourceRelPath)) blockers.push('不允许跨受管笔记边界移动');
      if (target === req.sourceRelPath || sameOrChild(target, req.sourceRelPath))
        blockers.push('不能移动到自身或后代');
      const sourceLock = this.locked(req.sourceRelPath, st.isDirectory());
      if (sourceLock.locked)
        blockers.push(sourceLock.reason ?? '后台正在写入该笔记，请稍候片刻再操作');

      const targetParentAbs = (() => {
        try {
          return this.resolve(req.targetParentRelPath, true);
        } catch {
          return null;
        }
      })();
      if (targetParentAbs && st.dev !== fs.lstatSync(targetParentAbs).dev)
        blockers.push('不允许跨设备移动');
      try {
        fs.lstatSync(this.absFromRel(target));
        blockers.push('目标已存在');
      } catch (e) {
        if (!missing(e)) blockers.push('目标路径不可检查');
      }
      if (targetParentAbs) {
        try {
          this.assertNoCaseAlias(targetParentAbs, name, st.isDirectory());
        } catch {
          if (!blockers.includes('目标已存在')) blockers.push('目标存在大小写别名冲突');
        }
      }

      let assetsToCopyCount = 0,
        linksToRewriteCount = 0;
      if (st.isDirectory()) {
        this.inspectDirectoryTree(req.sourceRelPath, target, blockers);
        const audit = planDirectoryMoveAudit({
          vaultRoot: this.deps.getVaultRoot(),
          sourceDirRelPath: req.sourceRelPath,
          targetDirRelPath: target
        });
        blockers.push(...audit.blockers);
        warnings.push(...audit.warnings);
      } else {
        if (!req.sourceRelPath.endsWith('.md') || !target.endsWith('.md'))
          blockers.push('只支持移动 Markdown 笔记');
        if (st.size > MAX_NOTE_BYTES) blockers.push('笔记超过大小限制');
        if (blockers.length === 0) {
          const doc = this.document(req.sourceRelPath);
          if (doc.readOnly) blockers.push(doc.readOnlyReason ?? '笔记只读');
          let plan: ReturnType<VaultAssetMigratorPort['planMarkdownAssetMigration']>;
          try {
            plan = this.deps.assetMigrator.planMarkdownAssetMigration({
              markdown: doc.body,
              sourceRelPath: req.sourceRelPath,
              targetRelPath: target
            });
          } catch (e) {
            blockers.push(`图片迁移预检失败: ${err(e)}`);
            plan = { replacements: [], assetsToCopy: [], warnings: [], blockers: [] };
          }
          blockers.push(...plan.blockers);
          warnings.push(...plan.warnings);
          assetsToCopyCount = plan.assetsToCopy.length;
          linksToRewriteCount = plan.replacements.length;
          const seenAssetTargets = new Set<string>();
          for (const asset of plan.assetsToCopy) {
            try {
              if (
                !isSafeRelPath(asset.sourceRelPath) ||
                !isSafeRelPath(asset.targetRelPath) ||
                !asset.targetRelPath.split('/').some((part) => part.toLowerCase() === 'assets')
              )
                throw new Error('invalid');
              this.resolve(asset.sourceRelPath);
              const parent = path.posix.dirname(asset.targetRelPath);
              let parentOk = false;
              let parentExistsOnDisk = false;
              try {
                parentOk = fs.lstatSync(this.resolve(parent)).isDirectory();
                parentExistsOnDisk = parentOk;
              } catch (e) {
                if (!missing(e)) throw e;
                const expectedParent = path.posix.dirname(target);
                const expectedAssetsDir =
                  expectedParent === '.' ? 'assets' : `${expectedParent}/assets`;
                if (
                  parent === expectedAssetsDir &&
                  fs.lstatSync(this.resolve(expectedParent)).isDirectory()
                ) {
                  parentOk = true;
                }
              }
              if (!parentOk) throw new Error('invalid');
              this.assertNoCaseAlias(
                this.absFromRel(parentExistsOnDisk ? parent : path.posix.dirname(parent)),
                parentExistsOnDisk
                  ? path.posix.basename(asset.targetRelPath)
                  : path.posix.basename(parent)
              );
              if (parentExistsOnDisk) {
                this.assertNoCaseAlias(
                  this.absFromRel(parent),
                  path.posix.basename(asset.targetRelPath)
                );
              }
              const key = asset.targetRelPath.toLowerCase();
              if (seenAssetTargets.has(key)) blockers.push(`图片目标重复: ${asset.targetRelPath}`);
              seenAssetTargets.add(key);
              try {
                fs.lstatSync(this.absFromRel(asset.targetRelPath));
                blockers.push(`图片目标已存在: ${asset.targetRelPath}`);
              } catch (e) {
                if (!missing(e)) throw e;
              }
            } catch {
              blockers.push(`图片迁移路径不安全: ${asset.targetRelPath}`);
            }
          }
        }
      }
      const uniqueBlockers = [...new Set(blockers)];
      return {
        ok: true as const,
        allowed: uniqueBlockers.length === 0,
        sourceRelPath: req.sourceRelPath,
        targetRelPath: target,
        isDirectory: st.isDirectory(),
        assetsToCopyCount,
        linksToRewriteCount,
        warnings,
        blockers: uniqueBlockers
      };
    } catch (e) {
      return {
        ok: false as const,
        code: missing(e)
          ? ('missing' as const)
          : /锁定|locked/.test(err(e))
            ? ('locked' as const)
            : ('invalid_path' as const),
        error: err(e)
      };
    }
  }

  private fsyncDir(absDir: string): void {
    try {
      const fd = fs.openSync(absDir, fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
  }

  private writeJournal(journalPath: string, journal: MoveJournal, exclusive = false): void {
    const payload = JSON.stringify(journal, null, 2);
    if (exclusive) {
      const fd = fs.openSync(journalPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.fsyncDir(path.dirname(journalPath));
      return;
    }
    const temp = `${journalPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, journalPath);
      this.fsyncDir(path.dirname(journalPath));
    } finally {
      try {
        fs.unlinkSync(temp);
      } catch {}
    }
  }

  private unlinkVerifiedFile(
    absPath: string,
    expected: { ino?: string; dev?: string; sha256?: string }
  ): 'removed' | 'missing' | 'kept' {
    try {
      const st = fs.lstatSync(absPath);
      const rel = path.relative(this.root(), absPath).split(path.sep).join('/');
      if (this.resolve(rel) !== absPath) return 'kept';
      if (st.isSymbolicLink() || !st.isFile()) return 'kept';
      if (expected.ino !== undefined && String(st.ino) !== expected.ino) return 'kept';
      if (expected.dev !== undefined && String(st.dev) !== expected.dev) return 'kept';
      if (expected.sha256 !== undefined && hash(fs.readFileSync(absPath)) !== expected.sha256)
        return 'kept';
      fs.unlinkSync(absPath);
      return 'removed';
    } catch (e) {
      return missing(e) ? 'missing' : 'kept';
    }
  }

  private rmdirVerified(absDir: string): 'removed' | 'missing' | 'kept' {
    try {
      const st = fs.lstatSync(absDir);
      const rel = path.relative(this.root(), absDir).split(path.sep).join('/');
      if (this.resolve(rel) !== absDir) return 'kept';
      if (st.isSymbolicLink() || !st.isDirectory()) return 'kept';
      fs.rmdirSync(absDir);
      return 'removed';
    } catch (e) {
      return missing(e) ? 'missing' : 'kept';
    }
  }

  private cleanupJournalStaging(journal: MoveJournal): void {
    const rel = journal.stagingRelPath;
    if (!rel || typeof rel !== 'string' || rel.includes('\\') || rel.includes('\0')) return;
    const base = path.posix.basename(rel);
    const parent = path.posix.dirname(rel);
    const expectedParent = path.posix.dirname(journal.targetRelPath);
    if (!/^\.studydesk-tmp-[a-f0-9]{12,}$/.test(base) || parent !== expectedParent) return;
    const abs = path.join(this.root(), ...rel.split('/'));
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (
        journal.isDirectory ||
        !journal.files[0] ||
        (journal.files[0].targetIno !== undefined &&
          String(st.ino) !== journal.files[0].targetIno) ||
        hash(fs.readFileSync(abs)) !== journal.files[0].targetSha256
      )
        return;
      fs.unlinkSync(abs);
    } catch {}
  }

  private verifyPreservedFile(
    rel: string,
    expected: { ino?: string; dev?: string; sha256: string }
  ): boolean {
    try {
      const abs = this.resolve(rel);
      const before = fs.lstatSync(abs);
      if (!before.isFile() || before.isSymbolicLink()) return false;
      const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const opened = fs.fstatSync(fd);
        const after = fs.lstatSync(this.resolve(rel));
        return (
          opened.isFile() &&
          before.dev === opened.dev &&
          before.ino === opened.ino &&
          after.dev === opened.dev &&
          after.ino === opened.ino &&
          (expected.dev === undefined || String(opened.dev) === expected.dev) &&
          (expected.ino === undefined || String(opened.ino) === expected.ino) &&
          hash(fs.readFileSync(fd)) === expected.sha256
        );
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  }

  private verifyPreservedSide(journal: MoveJournal, forward: boolean): string[] {
    const bad: string[] = [];
    const dirs = forward
      ? journal.directories
      : journal.directories.map(
          (dir) => journal.sourceRelPath + dir.slice(journal.targetRelPath.length)
        );
    if (journal.isDirectory) {
      for (const dir of new Set([
        forward ? journal.targetRelPath : journal.sourceRelPath,
        ...dirs
      ])) {
        try {
          if (!fs.lstatSync(this.resolve(dir)).isDirectory()) bad.push(dir);
        } catch {
          bad.push(dir);
        }
      }
    }
    for (const file of journal.files) {
      const rel = forward ? file.targetRelPath : file.sourceRelPath;
      const expected = forward
        ? {
            ino: file.targetIno ?? (journal.isDirectory ? file.sourceIno : undefined),
            dev: file.targetDev ?? (journal.isDirectory ? file.sourceDev : undefined),
            sha256: file.targetSha256
          }
        : { ino: file.sourceIno, dev: file.sourceDev, sha256: file.sourceSha256 };
      if (!this.verifyPreservedFile(rel, expected)) bad.push(rel);
    }
    for (const asset of journal.assets) {
      try {
        const source = this.resolve(asset.sourceRelPath);
        const sourceHash = hash(fs.readFileSync(source));
        const record = journal.createdAssets?.find(
          (entry) => entry.targetRelPath === asset.targetRelPath
        );
        if (record && record.targetSha256 !== sourceHash) throw new Error('asset source changed');
        if (!this.verifyPreservedFile(asset.sourceRelPath, { sha256: sourceHash }))
          throw new Error('asset source changed');
        if (forward) {
          if (
            !this.verifyPreservedFile(asset.targetRelPath, {
              ino: record?.targetIno,
              dev: record?.targetDev,
              sha256: record?.targetSha256 ?? sourceHash
            })
          )
            bad.push(asset.targetRelPath);
        }
      } catch {
        bad.push(asset.sourceRelPath);
      }
    }
    return [...new Set(bad)];
  }

  private rollbackUncommittedJournal(
    journal: MoveJournal,
    onlyCreatedByUs = false
  ): { clean: boolean; paths: string[] } {
    const remaining = this.verifyPreservedSide(journal, false);
    if (remaining.length) return { clean: false, paths: remaining };
    this.cleanupJournalStaging(journal);
    const filesToClean = onlyCreatedByUs
      ? journal.files.filter((file) => journal.createdFiles.includes(file.targetRelPath))
      : journal.files;
    for (const file of filesToClean) {
      if (!isSafeRelPath(file.targetRelPath)) {
        remaining.push(file.targetRelPath);
        continue;
      }
      const abs = this.absFromRel(file.targetRelPath);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch (e) {
        if (!missing(e)) remaining.push(file.targetRelPath);
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        if (journal.createdFiles.includes(file.targetRelPath)) remaining.push(file.targetRelPath);
        continue;
      }
      const isOurTargetInode =
        file.targetIno !== undefined &&
        String(st.ino) === file.targetIno &&
        (file.targetDev === undefined || String(st.dev) === file.targetDev);
      const isOurSourceLink =
        journal.isDirectory &&
        file.sourceIno !== undefined &&
        String(st.ino) === file.sourceIno &&
        (file.sourceDev === undefined || String(st.dev) === file.sourceDev);
      // A different inode at the destination was never published by us; never touch or report it.
      if (!isOurTargetInode && !isOurSourceLink) continue;

      const expected = isOurTargetInode
        ? {
            ino: file.targetIno,
            ...(file.targetDev !== undefined ? { dev: file.targetDev } : {}),
            sha256: file.targetSha256
          }
        : {
            ino: file.sourceIno!,
            ...(file.sourceDev !== undefined ? { dev: file.sourceDev } : {}),
            sha256: file.sourceSha256
          };
      if (this.unlinkVerifiedFile(abs, expected) !== 'removed') remaining.push(file.targetRelPath);
    }

    for (const asset of journal.createdAssets ?? []) {
      const outcome = this.unlinkVerifiedFile(this.absFromRel(asset.targetRelPath), {
        ...(asset.targetIno !== undefined ? { ino: asset.targetIno } : {}),
        ...(asset.targetDev !== undefined ? { dev: asset.targetDev } : {}),
        sha256: asset.targetSha256
      });
      if (outcome === 'kept') remaining.push(asset.targetRelPath);
    }

    // Target root is created via non-recursive exclusive mkdirSync (EEXIST aborts before linking),
    // so every directory inside targetRelPath belongs to this transaction; rmdir(2) removes only
    // empty directories and therefore cannot delete foreign content.
    const dirs = new Set<string>(
      onlyCreatedByUs
        ? journal.createdDirectories
        : [...journal.createdDirectories, ...journal.directories]
    );
    const ordered = [...dirs]
      .filter(
        (dir) =>
          isSafeRelPath(dir) &&
          (dir === journal.targetRelPath ||
            dir.startsWith(`${journal.targetRelPath}/`) ||
            (!journal.isDirectory && (journal.createdDirectories ?? []).includes(dir)))
      )
      .sort((a, b) => b.split('/').length - a.split('/').length || b.length - a.length);
    for (const dir of ordered) {
      if (this.rmdirVerified(this.absFromRel(dir)) === 'kept') remaining.push(dir);
    }
    return { clean: remaining.length === 0, paths: [...new Set(remaining)] };
  }

  private rollForwardJournal(journal: MoveJournal): {
    clean: boolean;
    paths: string[];
  } {
    const remaining = this.verifyPreservedSide(journal, true);
    if (remaining.length) return { clean: false, paths: remaining };
    this.cleanupJournalStaging(journal);
    // DB mapping is committed: old source hard links are no longer referenced; remove them safely.
    for (const file of [...journal.files].reverse()) {
      if (!journal.isDirectory && file.sourceRelPath === file.targetRelPath) continue;
      const abs = this.absFromRel(file.sourceRelPath);
      const outcome = this.unlinkVerifiedFile(abs, {
        ...(file.sourceIno !== undefined ? { ino: file.sourceIno } : {}),
        ...(file.sourceDev !== undefined ? { dev: file.sourceDev } : {}),
        sha256: file.sourceSha256
      });
      if (outcome === 'kept') remaining.push(file.sourceRelPath);
    }
    if (journal.isDirectory) {
      const dirs = [
        ...new Set([
          journal.sourceRelPath,
          ...journal.directories.map(
            (dir) => `${journal.sourceRelPath}${dir.slice(journal.targetRelPath.length)}`
          )
        ])
      ]
        .filter(
          (dir) =>
            isSafeRelPath(dir) &&
            (dir === journal.sourceRelPath || dir.startsWith(`${journal.sourceRelPath}/`))
        )
        .sort((a, b) => b.split('/').length - a.split('/').length || b.length - a.length);
      for (const dir of dirs) {
        if (this.rmdirVerified(this.absFromRel(dir)) === 'kept') remaining.push(dir);
      }
    }
    return { clean: remaining.length === 0, paths: [...new Set(remaining)] };
  }

  private parseMoveJournal(journalPath: string): MoveJournal {
    const raw = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as Record<string, unknown>;
    if (
      !raw ||
      raw.version !== 1 ||
      !isOpId(raw.opId) ||
      !isSafeRelPath(raw.sourceRelPath) ||
      !isSafeRelPath(raw.targetRelPath) ||
      typeof raw.isDirectory !== 'boolean' ||
      path.basename(journalPath) !== `${raw.opId}.json`
    )
      throw new Error('移动日志格式损坏');

    const sourceRelPath = raw.sourceRelPath;
    const targetRelPath = raw.targetRelPath;
    const isDirectory = raw.isDirectory;

    // Backward compatibility with early single-file journal shape.
    if (isDirectory && !Array.isArray(raw.files)) throw new Error('移动日志缺少文件列表');
    if (!Array.isArray(raw.files)) {
      if (!isSha256(raw.sourceSha256)) throw new Error('移动日志缺少源哈希');
      raw.files = [
        {
          sourceRelPath,
          targetRelPath,
          sourceSha256: raw.sourceSha256,
          targetSha256: raw.sourceSha256
        }
      ];
    }
    raw.directories = Array.isArray(raw.directories)
      ? raw.directories
      : isDirectory
        ? [targetRelPath]
        : [];
    raw.createdDirectories = Array.isArray(raw.createdDirectories) ? raw.createdDirectories : [];
    raw.createdFiles = Array.isArray(raw.createdFiles) ? raw.createdFiles : [];
    raw.assets = Array.isArray(raw.assets) ? raw.assets : [];

    const files = raw.files as JournalFileRecord[];
    if (
      (!isDirectory && files.length !== 1) ||
      files.some(
        (file) =>
          !file ||
          !isSafeRelPath(file.sourceRelPath) ||
          !isSafeRelPath(file.targetRelPath) ||
          !isSha256(file.sourceSha256) ||
          !isSha256(file.targetSha256) ||
          (isDirectory
            ? !file.sourceRelPath.startsWith(`${sourceRelPath}/`) ||
              !file.targetRelPath.startsWith(`${targetRelPath}/`) ||
              file.sourceRelPath.slice(sourceRelPath.length) !==
                file.targetRelPath.slice(targetRelPath.length)
            : file.sourceRelPath !== sourceRelPath || file.targetRelPath !== targetRelPath)
      )
    )
      throw new Error('移动日志文件列表非法');

    for (const list of [raw.directories, raw.createdDirectories, raw.createdFiles]) {
      if (
        (list as unknown[]).some(
          (rel) =>
            typeof rel !== 'string' ||
            !isSafeRelPath(rel) ||
            (rel !== targetRelPath &&
              !rel.startsWith(`${targetRelPath}/`) &&
              (isDirectory ||
                !raw.createdDirectories ||
                !(raw.createdDirectories as unknown[]).includes(rel)))
        )
      )
        throw new Error('移动日志目录列表非法');
    }
    if (!isDirectory) {
      const expectedParent = path.posix.dirname(targetRelPath);
      const expectedAssetsDir = expectedParent === '.' ? 'assets' : `${expectedParent}/assets`;
      for (const dir of raw.createdDirectories as string[]) {
        if (path.posix.basename(dir).toLowerCase() !== 'assets' || dir !== expectedAssetsDir) {
          throw new Error('移动日志目录列表非法');
        }
      }
    }
    if (
      (raw.createdFiles as string[]).some(
        (rel) => !files.some((file) => file.targetRelPath === rel)
      )
    )
      throw new Error('移动日志新建文件列表非法');

    if (raw.stagingRelPath !== undefined) {
      if (typeof raw.stagingRelPath !== 'string') throw new Error('移动日志临时文件路径非法');
      const stagingBase = path.posix.basename(raw.stagingRelPath);
      const stagingParent = path.posix.dirname(raw.stagingRelPath);
      if (
        !/^\.studydesk-tmp-[a-f0-9]{12,}$/.test(stagingBase) ||
        stagingParent !== path.posix.dirname(targetRelPath)
      )
        throw new Error('移动日志临时文件路径非法');
    }

    if (Array.isArray(raw.createdAssets)) {
      for (const asset of raw.createdAssets as JournalAssetRecord[]) {
        if (
          !asset ||
          !isSafeRelPath(asset.targetRelPath) ||
          !asset.targetRelPath.split('/').some((part) => part.toLowerCase() === 'assets') ||
          !isSha256(asset.targetSha256)
        )
          throw new Error('移动日志图片记录非法');
      }
    }

    return raw as unknown as MoveJournal;
  }

  private hasAppliedOp(
    opId: string,
    journal?: Pick<MoveJournal, 'sourceRelPath' | 'targetRelPath' | 'isDirectory'>
  ): boolean | undefined {
    const port = this.deps.relPathMigration;
    if (typeof port.hasAppliedOp !== 'function') return undefined;
    try {
      const result = port.hasAppliedOp(
        opId,
        journal
          ? {
              oldRelPath: journal.sourceRelPath,
              newRelPath: journal.targetRelPath,
              isDirectory: journal.isDirectory
            }
          : undefined
      );
      return typeof result === 'boolean' ? result : undefined;
    } catch {
      return undefined;
    }
  }

  private recoverOneJournal(journalPath: string): {
    action: 'rolled_forward' | 'rolled_back' | 'partial';
    paths: string[];
    reason?: string;
  } {
    let journal: MoveJournal;
    try {
      journal = this.parseMoveJournal(journalPath);
    } catch (e) {
      return { action: 'partial', paths: [journalPath], reason: `移动日志损坏: ${err(e)}` };
    }
    const applied = this.hasAppliedOp(journal.opId, journal);
    this.activeMoveJournal = journalPath;
    try {
      if (applied === true) {
        const result = this.rollForwardJournal(journal);
        if (!result.clean)
          return {
            action: 'partial',
            paths: result.paths,
            reason: '数据库迁移已提交，但部分旧源未能安全清理'
          };
        fs.unlinkSync(journalPath);
        this.fsyncDir(this.journalDir());
        return { action: 'rolled_forward', paths: [] };
      }
      if (applied === false) {
        const result = this.rollbackUncommittedJournal(journal);
        if (!result.clean)
          return {
            action: 'partial',
            paths: result.paths,
            reason: '部分新建目标已被修改或占用，已保留以防误删'
          };
        fs.unlinkSync(journalPath);
        this.fsyncDir(this.journalDir());
        return { action: 'rolled_back', paths: [] };
      }
      return {
        action: 'partial',
        paths: [journal.sourceRelPath, journal.targetRelPath],
        reason: '无法确认数据库迁移是否已提交，保守保留源与目标'
      };
    } finally {
      this.activeMoveJournal = null;
    }
  }

  async recoverPendingMoveJournals(): Promise<VaultMoveRecoveryResult> {
    if (this.recoveringJournals) return { status: 'ok', recovered: 0, rolledBack: 0, partial: [] };
    this.recoveringJournals = true;
    let recovered = 0;
    let rolledBack = 0;
    const partial: VaultMoveRecoveryResult['partial'] = [];
    try {
      let journals: string[] = [];
      try {
        journals = this.listJournalFiles();
      } catch (e) {
        return {
          status: 'partial',
          recovered: 0,
          rolledBack: 0,
          partial: [
            {
              journalPath: this.journalDir(),
              reason: `无法读取移动日志目录: ${err(e)}`,
              paths: []
            }
          ]
        };
      }
      for (const journalPath of journals) {
        const outcome = this.recoverOneJournal(journalPath);
        if (outcome.action === 'rolled_forward') recovered += 1;
        else if (outcome.action === 'rolled_back') rolledBack += 1;
        else
          partial.push({
            opId: path.basename(journalPath, '.json'),
            journalPath,
            reason: outcome.reason ?? '移动恢复未完成',
            paths: outcome.paths
          });
      }
      return { status: partial.length ? 'partial' : 'ok', recovered, rolledBack, partial };
    } finally {
      this.recoveringJournals = false;
      this.activeMoveJournal = null;
    }
  }

  private migrateDatabase(
    journal: MoveJournal,
    beforeContent?: string,
    afterContent?: string
  ): void {
    let migrated: { ok: true } | { ok: false; error: string };
    try {
      migrated = this.deps.relPathMigration.migrateRelPath({
        oldRelPath: journal.sourceRelPath,
        newRelPath: journal.targetRelPath,
        isDirectory: journal.isDirectory,
        opId: journal.opId,
        beforeContent,
        afterContent
      });
    } catch (e) {
      const applied = this.hasAppliedOp(journal.opId, journal);
      if (applied === true) return;
      if (applied === false) throw new MoveFailure(err(e), 'error');
      throw new MoveFailure(`数据库迁移异常且无法确认结果: ${err(e)}`, 'partial', undefined, [
        journal.sourceRelPath,
        journal.targetRelPath
      ]);
    }
    if (!migrated || typeof migrated.ok !== 'boolean' || !migrated.ok) {
      const applied = this.hasAppliedOp(journal.opId, journal);
      if (applied === true) return;
      const message =
        migrated && migrated.ok === false
          ? migrated.error || '数据库路径迁移失败'
          : '数据库迁移返回非法结果';
      if (applied === false) throw new MoveFailure(message, 'error');
      throw new MoveFailure(`无法确认数据库迁移结果: ${message}`, 'partial', undefined, [
        journal.sourceRelPath,
        journal.targetRelPath
      ]);
    }
  }

  async move(req: Parameters<VaultWorkspaceApi['move']>[0]): Promise<VaultMoveResult> {
    try {
      if (this.listJournalFiles().length > 0) {
        const recovery = await this.recoverPendingMoveJournals();
        if (recovery.status !== 'ok')
          return {
            ok: false as const,
            code: 'partial' as const,
            error: '存在未能恢复的移动日志，请先完成恢复',
            partialPaths: recovery.partial.flatMap((item) => item.paths)
          };
      }
    } catch (e) {
      return {
        ok: false as const,
        code: 'partial' as const,
        error: `检查移动日志失败: ${err(e)}`,
        partialPaths: []
      };
    }

    const preflight = await this.preflightMove(req);
    if (!preflight.ok) return preflight;
    if (!preflight.allowed) {
      const isTargetConflict =
        preflight.isDirectory &&
        preflight.blockers.length > 0 &&
        preflight.blockers.every(
          (blocker) =>
            blocker === '目标已存在' ||
            blocker === '目标存在大小写别名冲突' ||
            blocker.includes('大小写冲突')
        );
      return {
        ok: false as const,
        code: isTargetConflict ? 'conflict' : 'unsafe_move',
        error: isTargetConflict ? '目标已存在' : '无法证明移动安全',
        blockers: preflight.blockers
      };
    }

    let journal: MoveJournal | null = null;
    let journalPath = '';
    let dbCommitted = false;
    let publishedJournal = false;

    try {
      const opId = req.opId ?? crypto.randomUUID();
      if (!isOpId(opId)) throw new MoveFailure('操作 ID 不合法', 'error');
      if (this.hasAppliedOp(opId) === true)
        throw new MoveFailure('操作 ID 已被使用，无法确认原操作参数', 'conflict');
      const dir = this.journalDir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      journalPath = path.join(dir, `${opId}.json`);
      try {
        fs.lstatSync(journalPath);
        throw new MoveFailure('操作 ID 对应的移动日志已存在', 'conflict');
      } catch (e) {
        if (!missing(e)) throw e;
      }

      const source = this.resolve(req.sourceRelPath);
      const sourceStat = fs.lstatSync(source);

      if (preflight.isDirectory) {
        const blockers: string[] = [];
        const records = this.inspectDirectoryTree(
          req.sourceRelPath,
          preflight.targetRelPath,
          blockers
        );
        if (blockers.length)
          throw new MoveFailure('目录预检未通过', 'unsafe_move', [...new Set(blockers)]);
        const directories = this.collectDirectoryTargets(
          req.sourceRelPath,
          preflight.targetRelPath
        ).sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length);
        journal = {
          version: 1,
          opId,
          sourceRelPath: req.sourceRelPath,
          targetRelPath: preflight.targetRelPath,
          isDirectory: true,
          sourceSha256: hash(
            Buffer.from(
              JSON.stringify(records.map((record) => [record.sourceRelPath, record.sourceSha256]))
            )
          ),
          files: records,
          directories,
          createdDirectories: [],
          createdFiles: [],
          assets: [],
          state: 'prepared'
        };
        this.writeJournal(journalPath, journal, true);
        publishedJournal = true;
        this.activeMoveJournal = journalPath;

        const targetAbs = this.absFromRel(preflight.targetRelPath);
        try {
          this.assertNoCaseAlias(path.dirname(targetAbs), path.basename(targetAbs), true);
        } catch (e) {
          throw new MoveFailure(err(e), 'conflict');
        }
        this.assertTargetReservedUnlocked(preflight.targetRelPath, true);
        // Atomic POSIX exclusive mkdir: never replaces an existing file or directory.
        try {
          fs.mkdirSync(targetAbs, { mode: sourceStat.mode & 0o777 });
        } catch (e) {
          if (errorCode(e) === 'EEXIST') {
            // Exclusive mkdir created nothing; remove only the empty journal file we wrote.
            try {
              fs.unlinkSync(journalPath);
              publishedJournal = false;
            } catch {}
            throw new MoveFailure('目标目录已存在', 'conflict');
          }
          throw e;
        }
        journal.createdDirectories.push(preflight.targetRelPath);
        this.writeJournal(journalPath, journal);

        const createdDirSet = new Set<string>([preflight.targetRelPath]);
        for (const dirRel of directories) {
          if (createdDirSet.has(dirRel)) continue;
          const parent = path.posix.dirname(dirRel);
          if (!createdDirSet.has(parent)) throw new Error(`目录父级未创建: ${parent}`);
          try {
            fs.mkdirSync(this.absFromRel(dirRel), { mode: 0o700 });
          } catch (e) {
            if (errorCode(e) === 'EEXIST')
              throw new MoveFailure(`目标子目录在迁移中已存在: ${dirRel}`, 'conflict');
            throw e;
          }
          createdDirSet.add(dirRel);
          journal.createdDirectories.push(dirRel);
          this.writeJournal(journalPath, journal);
        }

        for (const record of journal.files) {
          const srcAbs = this.resolve(record.sourceRelPath);
          const dstAbs = this.absFromRel(record.targetRelPath);
          const fd = fs.openSync(srcAbs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
          try {
            const st = fs.fstatSync(fd);
            if (
              String(st.dev) !== record.sourceDev ||
              String(st.ino) !== record.sourceIno ||
              hash(fs.readFileSync(fd)) !== record.sourceSha256
            )
              throw new MoveFailure(`源文件在迁移前已变化: ${record.sourceRelPath}`, 'error');
          } finally {
            fs.closeSync(fd);
          }
          try {
            fs.linkSync(srcAbs, dstAbs);
          } catch (e) {
            if (errorCode(e) === 'EEXIST')
              throw new MoveFailure(`目标文件在迁移中已存在: ${record.targetRelPath}`, 'conflict');
            throw e;
          }
          const dstStat = fs.lstatSync(dstAbs);
          record.targetIno = String(dstStat.ino);
          record.targetDev = String(dstStat.dev);
          journal.createdFiles.push(record.targetRelPath);
          this.writeJournal(journalPath, journal);
        }

        this.assertNotLocked(req.sourceRelPath, true);
        this.assertTargetReservedUnlocked(preflight.targetRelPath, true);
        journal.state = 'committing';
        this.writeJournal(journalPath, journal);

        this.migrateDatabase(journal);
        dbCommitted = true;
        journal.state = 'committed';
        this.writeJournal(journalPath, journal);

        const forward = this.rollForwardJournal(journal);
        if (!forward.clean)
          throw new MoveFailure(
            '数据库映射已提交，但旧源清理未完成',
            'partial',
            undefined,
            forward.paths
          );
        fs.unlinkSync(journalPath);
        this.fsyncDir(dir);
        return {
          ok: true as const,
          sourceRelPath: req.sourceRelPath,
          targetRelPath: preflight.targetRelPath,
          isDirectory: true,
          migratedAssetsCount: 0,
          rewrittenLinksCount: 0,
          opId
        };
      }

      // Single Markdown note: rewrite links, publish rewritten note by hard link, copy referenced assets.
      const raw = fs.readFileSync(source);
      const rawText = raw.toString('utf8');
      const parts = this.deps.codec.splitDocument(raw);
      if (parts.readOnly || parts.bodyStartOffset === undefined)
        throw new Error('无法安全解析笔记正文');
      const plan = this.deps.assetMigrator.planMarkdownAssetMigration({
        markdown: parts.body,
        sourceRelPath: req.sourceRelPath,
        targetRelPath: preflight.targetRelPath
      });
      if (plan.blockers.length) throw new MoveFailure('图片迁移受阻', 'unsafe_move', plan.blockers);
      const next =
        plan.replacements.length === 0
          ? raw
          : this.deps.codec.reassembleDocument(
              raw,
              this.deps.assetMigrator.applyOffsetReplacements(parts.body, plan.replacements)
            );
      if (next.length > MAX_NOTE_BYTES || this.deps.codec.splitDocument(next).readOnly)
        throw new Error('修改后的文件过大或不可读');
      journal = {
        version: 1,
        opId,
        sourceRelPath: req.sourceRelPath,
        targetRelPath: preflight.targetRelPath,
        isDirectory: false,
        sourceSha256: hash(raw),
        files: [
          {
            sourceRelPath: req.sourceRelPath,
            targetRelPath: preflight.targetRelPath,
            sourceIno: String(sourceStat.ino),
            sourceDev: String(sourceStat.dev),
            sourceSha256: hash(raw),
            targetSha256: hash(next)
          }
        ],
        directories: [],
        createdDirectories: [],
        createdFiles: [],
        assets: plan.assetsToCopy,
        createdAssets: [],
        state: 'prepared'
      };
      this.writeJournal(journalPath, journal, true);
      publishedJournal = true;
      this.activeMoveJournal = journalPath;

      const targetParent = this.resolve(req.targetParentRelPath, true);
      const target = this.absFromRel(preflight.targetRelPath);
      try {
        this.assertNoCaseAlias(targetParent, path.basename(target), false);
      } catch (e) {
        throw new MoveFailure(err(e), 'conflict');
      }
      const temp = path.join(
        targetParent,
        `.studydesk-tmp-${crypto.randomBytes(12).toString('hex')}`
      );
      const targetDirRel = path.posix.dirname(preflight.targetRelPath);
      journal.stagingRelPath = `${targetDirRel === '.' ? '' : `${targetDirRel}/`}${path.basename(temp)}`;
      const fd = fs.openSync(temp, 'wx', sourceStat.mode & 0o777);
      let tempStat: fs.Stats;
      try {
        fs.writeFileSync(fd, next);
        fs.fsyncSync(fd);
        tempStat = fs.fstatSync(fd);
        this.writeJournal(journalPath, journal);
      } finally {
        fs.closeSync(fd);
      }
      try {
        this.assertNotLocked(req.sourceRelPath, false);
        this.assertTargetReservedUnlocked(preflight.targetRelPath, false);
        const record = journal.files[0]!;
        record.targetIno = String(tempStat.ino);
        record.targetDev = String(tempStat.dev);
        this.writeJournal(journalPath, journal);
        try {
          fs.linkSync(temp, target);
        } catch (e) {
          if (errorCode(e) === 'EEXIST') throw new MoveFailure('目标已存在', 'conflict');
          throw e;
        }
        journal.createdFiles.push(preflight.targetRelPath);
        this.writeJournal(journalPath, journal);
      } finally {
        try {
          fs.unlinkSync(temp);
          journal.stagingRelPath = undefined;
          if (!dbCommitted) this.writeJournal(journalPath, journal);
        } catch {}
      }

      const createdAssetDirs = new Set<string>();
      for (const asset of plan.assetsToCopy) {
        const from = this.resolve(asset.sourceRelPath);
        const parentRel = path.posix.dirname(asset.targetRelPath);
        const targetDirRel = path.posix.dirname(preflight.targetRelPath);
        const suffixRel =
          targetDirRel === '.' ? parentRel : parentRel.slice(targetDirRel.length + 1);
        const parent =
          suffixRel && suffixRel !== targetDirRel
            ? path.join(targetParent, ...suffixRel.split('/'))
            : targetParent;
        if (!asset.targetRelPath.split('/').some((part) => part.toLowerCase() === 'assets'))
          throw new Error('图片目标不在 assets 目录');
        if (!createdAssetDirs.has(parentRel)) {
          try {
            fs.lstatSync(parent);
          } catch (e) {
            if (!missing(e)) throw e;
            fs.mkdirSync(parent, { mode: 0o700 });
            if (!journal.createdDirectories.includes(parentRel)) {
              journal.createdDirectories.push(parentRel);
              this.writeJournal(journalPath, journal);
            }
          }
          createdAssetDirs.add(parentRel);
        }
        this.resolve(parentRel);
        const dest = path.join(parent, path.posix.basename(asset.targetRelPath));
        try {
          this.assertNoCaseAlias(parent, path.basename(dest));
        } catch (e) {
          throw new MoveFailure(err(e), 'conflict');
        }
        if (!asset.sourceRelPath.startsWith('notes/')) throw new Error('图片不在受管区域');
        const sourceFd = fs.openSync(from, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const sourceStat = fs.fstatSync(sourceFd);
          if (
            !sourceStat.isFile() ||
            sourceStat.size <= 0 ||
            sourceStat.size > IMAGE_ASSET_MAX_BYTES
          )
            throw new Error('图片大小不合法');
          const bytes = fs.readFileSync(sourceFd);
          if (bytes.length !== sourceStat.size || !isImageFile(asset.sourceRelPath, bytes))
            throw new Error('图片格式不合法');
          const copyFd = fs.openSync(dest, 'wx', 0o600);
          try {
            fs.writeFileSync(copyFd, bytes);
            fs.fsyncSync(copyFd);
          } finally {
            fs.closeSync(copyFd);
          }
        } finally {
          fs.closeSync(sourceFd);
        }
        const ast = fs.lstatSync(dest);
        journal.createdAssets!.push({
          sourceRelPath: asset.sourceRelPath,
          targetRelPath: asset.targetRelPath,
          targetIno: String(ast.ino),
          targetDev: String(ast.dev),
          targetSha256: hash(fs.readFileSync(dest))
        });
        this.writeJournal(journalPath, journal);
      }

      this.assertNotLocked(req.sourceRelPath, false);
      const currentBeforeDb = fs.lstatSync(this.resolve(req.sourceRelPath));
      if (
        currentBeforeDb.dev !== sourceStat.dev ||
        currentBeforeDb.ino !== sourceStat.ino ||
        hash(fs.readFileSync(this.resolve(req.sourceRelPath))) !== hash(raw)
      )
        throw new MoveFailure('源文件在提交前发生变化', 'error');
      journal.state = 'committing';
      this.writeJournal(journalPath, journal);

      this.migrateDatabase(journal, rawText, next.toString('utf8'));
      dbCommitted = true;
      journal.state = 'committed';
      this.writeJournal(journalPath, journal);

      const currentAfterDb = fs.lstatSync(source);
      if (
        currentAfterDb.dev !== sourceStat.dev ||
        currentAfterDb.ino !== sourceStat.ino ||
        hash(fs.readFileSync(source)) !== hash(raw)
      )
        throw new MoveFailure('迁移后源文件已变化，保留两份', 'partial', undefined, [
          req.sourceRelPath,
          preflight.targetRelPath
        ]);
      const forward = this.rollForwardJournal(journal);
      if (!forward.clean)
        throw new MoveFailure('迁移后无法安全清理源文件', 'partial', undefined, forward.paths);
      fs.unlinkSync(journalPath);
      this.fsyncDir(dir);
      return {
        ok: true as const,
        sourceRelPath: req.sourceRelPath,
        targetRelPath: preflight.targetRelPath,
        isDirectory: false,
        migratedAssetsCount: plan.assetsToCopy.length,
        rewrittenLinksCount: plan.replacements.length,
        newSha256: hash(next),
        opId
      };
    } catch (e) {
      if (dbCommitted) {
        // Journal stays on disk so recoverPendingMoveJournals() can finish cleanup via hasAppliedOp.
        return {
          ok: false as const,
          code: 'partial' as const,
          error: err(e),
          partialPaths:
            e instanceof MoveFailure && e.partialPaths
              ? e.partialPaths
              : [req.sourceRelPath, preflight.targetRelPath]
        };
      }
      if (e instanceof MoveFailure && e.moveCode === 'partial') {
        // Uncertain DB outcome: keep source, targets and journal for explicit reconciliation.
        return {
          ok: false as const,
          code: 'partial' as const,
          error: e.message,
          partialPaths: e.partialPaths ?? [
            req.sourceRelPath,
            preflight.targetRelPath,
            ...(journal?.createdFiles ?? [])
          ]
        };
      }
      if (journal && publishedJournal) {
        this.activeMoveJournal = journalPath;
        const rollback = this.rollbackUncommittedJournal(journal, true);
        this.activeMoveJournal = null;
        if (rollback.clean) {
          try {
            fs.unlinkSync(journalPath);
            this.fsyncDir(path.dirname(journalPath));
          } catch (unlinkError) {
            rollback.paths.push(journalPath);
            rollback.clean = false;
            void unlinkError;
          }
        }
        if (!rollback.clean)
          return {
            ok: false as const,
            code: 'partial' as const,
            error: `${err(e)}（部分新建目标已保留）`,
            partialPaths: rollback.paths
          };
      }
      if (e instanceof MoveFailure)
        return {
          ok: false as const,
          code:
            e.moveCode === 'conflict'
              ? 'conflict'
              : e.moveCode === 'unsafe_move'
                ? 'unsafe_move'
                : 'error',
          error: e.message,
          ...(e.blockers ? { blockers: e.blockers } : {}),
          ...(e.partialPaths ? { partialPaths: e.partialPaths } : {})
        };
      return {
        ok: false as const,
        code:
          errorCode(e) === 'EXDEV' || /路径|符号链接|名称/.test(err(e)) ? 'unsafe_move' : 'error',
        error: err(e)
      };
    } finally {
      this.activeMoveJournal = null;
    }
  }

  private assertTargetReservedUnlocked(targetRelPath: string, subtree = false): void {
    let reserved: VaultProtectionState;
    try {
      reserved = this.deps.protection.inspectPathProtection(targetRelPath, subtree, true);
    } catch {
      reserved = { locked: false, state: 'none' };
    }
    if (reserved?.locked)
      throw new MoveFailure(
        reserved.reason ?? '后台正在写入该笔记，请稍候片刻再操作',
        'unsafe_move'
      );
  }

  async trash(req: Parameters<VaultWorkspaceApi['trash']>[0]) {
    try {
      this.allowed(req.relPath);
      const abs = this.resolve(req.relPath);
      const isDirectory = fs.lstatSync(abs).isDirectory();
      const lock = this.locked(req.relPath, isDirectory);
      if (lock.locked)
        return { ok: false as const, code: 'locked' as const, error: lock.reason ?? '路径已锁定' };
      if (isDirectory) {
        const reasons: string[] = [];
        const scan = (dir: string): void => {
          for (const entry of fs.readdirSync(this.resolve(dir), { withFileTypes: true })) {
            const child = `${dir}/${entry.name}`;
            if (entry.name.startsWith('.')) {
              reasons.push(`隐藏项: ${child}`);
              continue;
            }
            if (entry.isSymbolicLink()) {
              reasons.push(`符号链接: ${child}`);
              continue;
            }
            if (!entry.isDirectory() && !entry.isFile()) {
              reasons.push(`特殊文件: ${child}`);
              continue;
            }
            const childLock = this.locked(child, entry.isDirectory());
            if (childLock.locked) reasons.push(`${child}: ${childLock.reason ?? '已锁定'}`);
            if (entry.isDirectory()) scan(child);
          }
        };
        scan(req.relPath);
        if (reasons.length)
          return { ok: false as const, code: 'locked' as const, error: reasons.join('; ') };
      }
      await this.deps.systemActions.trashItem(abs);
      return { ok: true as const, relPath: req.relPath, trashed: true, isDirectory };
    } catch (e) {
      return {
        ok: false as const,
        code: missing(e) ? ('missing' as const) : ('invalid_path' as const),
        error: err(e)
      };
    }
  }
  async reveal(req: Parameters<VaultWorkspaceApi['reveal']>[0]) {
    try {
      this.allowed(req.relPath);
      const abs = this.resolve(req.relPath);
      if (this.locked(req.relPath, fs.lstatSync(abs).isDirectory()).locked)
        throw new Error('路径已锁定');
      await this.deps.systemActions.revealInFileManager(abs);
      return { ok: true as const };
    } catch (e) {
      return {
        ok: false as const,
        code: missing(e) ? ('missing' as const) : ('invalid_path' as const),
        error: err(e)
      };
    }
  }
  async searchNotes(req: Parameters<VaultWorkspaceApi['searchNotes']>[0]) {
    const tree = await this.tree();
    if (!tree.ok) return { ok: false as const, error: tree.error };
    const hits: Array<{ relPath: string; title: string; snippet: string; scope: VaultNodeScope }> =
        [],
      query = (req?.query ?? '').toLowerCase();
    const visit = (nodes: VaultTreeNode[]) => {
      for (const n of nodes) {
        if (hits.length >= Math.min(Math.max(req.limit ?? 50, 0), 500)) return;
        if (n.kind === 'folder') {
          if (n.relPath === 'notes' || n.relPath.startsWith('notes/')) visit(n.children ?? []);
        } else if (n.scope === 'managed_notes') {
          try {
            const d = this.document(n.relPath),
              text = `${n.title ?? n.name}\n${d.body}`,
              index = text.toLowerCase().indexOf(query);
            if (index >= 0)
              hits.push({
                relPath: n.relPath,
                title: n.title ?? n.name,
                snippet: text.slice(Math.max(0, index - 40), index + 100),
                scope: n.scope
              });
          } catch {}
        }
      }
    };
    if (query) visit(tree.rootNodes);
    return { ok: true as const, hits };
  }
}
