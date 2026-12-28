import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_PROBE_COMMANDS = ['ffmpeg', 'ffprobe', 'whisper-cli'];
const DEFAULT_MAX_BACKUPS = 10;
const BACKUP_SCHEMA_VERSION = 1;
const BACKUP_DIR_PREFIX = 'studydesk-backup-';
const BACKUP_DB_FILENAME = 'studydesk.db';
const BACKUP_MANIFEST_FILENAME = 'manifest.json';
const FORBIDDEN_BACKUP_FILENAMES = new Set([
  'config.json',
  'settings.json',
  'secrets.json',
  'credentials.json',
  'auth.json',
  'token.json',
  '.env'
]);

const DIAGNOSTIC_TABLES = [
  'cards',
  'distill_tasks',
  'task_audio_chunks',
  'lesson_notes',
  'flashcards',
  'flashcard_reviews',
  'kb_chunks',
  'pdf_documents',
  'pdf_excerpts',
  'practice_questions',
  'practice_attempts',
  'practice_papers',
  'practice_corrections',
  'practice_question_revisions',
  'web_annotations',
  'vpm_artifacts',
  'vpm_evidence',
  'vpm_issues',
  'vpm_exports',
  'vpm_meta',
  'operation_receipts',
  'note_revisions'
];

type Row = Record<string, unknown>;

export interface HealthDiagnosticsInput {
  dbPath: string;
  storeRoot: string;
  vaultRoot: string;
  expectedAssets?: string[];
  probeCommands?: string[];
}

export interface HealthDiagnosticsReport {
  status: 'healthy' | 'degraded' | 'error';
  checkedAt: string;
  dbPath: string;
  dbExists: boolean;
  quickCheckOk: boolean;
  dbError?: string;
  tableCounts: Record<string, number>;
  vaultRoot: string;
  vaultExists: boolean;
  vaultWritable: boolean;
  vaultError?: string;
  expectedAssets: string[];
  missingAssets: string[];
  invalidAssets: string[];
  tools: Record<string, boolean>;
  missingTools: string[];
  issues: string[];
}

export interface BackupManifestNote {
  relPath: string;
  bytes: number;
  sha256: string;
}

export interface BackupManifest {
  schemaVersion: number;
  createdAt: string;
  dbSha256: string;
  noteCount: number;
  notes: BackupManifestNote[];
}

export interface ManagedBackupResult {
  ok: boolean;
  backupDir: string;
  backupName: string;
  dbFile: string;
  manifestFile: string;
  dbSha256: string;
  noteCount: number;
  pruned: string[];
  createdAt: string;
  error?: string;
}

export interface BackupValidationResult {
  ok: boolean;
  dbOk: boolean;
  noteCount: number;
  errors: string[];
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256Buffer(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function sha256File(filePath: string): string {
  return sha256Buffer(fs.readFileSync(filePath));
}

function runQuickCheck(dbPath: string): { ok: boolean; error?: string } {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('PRAGMA quick_check').all() as Row[];
    const results = rows.map((row) => String(Object.values(row)[0] ?? '').trim());
    if (results.length === 1 && results[0]?.toLowerCase() === 'ok') return { ok: true };
    return { ok: false, error: results.filter(Boolean).join('；') || 'quick_check 未返回 ok' };
  } catch (error) {
    return { ok: false, error: formatError(error) };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function collectTableCounts(db: DatabaseSync): Record<string, number> {
  const counts: Record<string, number> = {};
  const existing = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map((row) =>
      String(row.name ?? '')
    )
  );
  for (const table of DIAGNOSTIC_TABLES) {
    if (!existing.has(table)) continue;
    try {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as Row | undefined;
      counts[table] = row ? Number(row.n) || 0 : 0;
    } catch {
      counts[table] = 0;
    }
  }
  return counts;
}

interface DatabaseDiagnostics {
  exists: boolean;
  quickCheckOk: boolean;
  error?: string;
  tableCounts: Record<string, number>;
}

function inspectDatabase(dbPath: string): DatabaseDiagnostics {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dbPath);
  } catch {
    return {
      exists: false,
      quickCheckOk: false,
      error: `数据库文件不存在：${dbPath}`,
      tableCounts: {}
    };
  }
  if (!stat.isFile()) {
    return {
      exists: false,
      quickCheckOk: false,
      error: `数据库路径不是文件：${dbPath}`,
      tableCounts: {}
    };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('PRAGMA quick_check').all() as Row[];
    const results = rows.map((row) => String(Object.values(row)[0] ?? '').trim());
    if (!(results.length === 1 && results[0]?.toLowerCase() === 'ok')) {
      return {
        exists: true,
        quickCheckOk: false,
        error: `数据库完整性检查未通过：${results.filter(Boolean).join('；') || '未知错误'}`,
        tableCounts: {}
      };
    }
    return { exists: true, quickCheckOk: true, tableCounts: collectTableCounts(db) };
  } catch (error) {
    return {
      exists: true,
      quickCheckOk: false,
      error: `数据库无法打开或已损坏：${formatError(error)}`,
      tableCounts: {}
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function probeVaultWritable(vaultRoot: string): {
  exists: boolean;
  writable: boolean;
  error?: string;
} {
  try {
    const stat = fs.statSync(vaultRoot);
    if (!stat.isDirectory()) {
      return { exists: true, writable: false, error: `Vault 路径不是目录：${vaultRoot}` };
    }
  } catch {
    return { exists: false, writable: false, error: `Vault 目录不存在或无法访问：${vaultRoot}` };
  }
  const probe = path.join(
    vaultRoot,
    `.studydesk-health-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  try {
    const fd = fs.openSync(probe, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, 'ok');
    } finally {
      fs.closeSync(fd);
    }
    return { exists: true, writable: true };
  } catch (error) {
    return {
      exists: true,
      writable: false,
      error: `Vault 目录不可写：${formatError(error)}`
    };
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // best effort cleanup
    }
  }
}

function resolveInsideRoot(root: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(root, trimmed);
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return candidate;
}

function checkExpectedAssets(
  storeRoot: string,
  expectedAssets: string[]
): { missing: string[]; invalid: string[] } {
  const missing: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const asset of expectedAssets) {
    const value = String(asset ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const resolved = resolveInsideRoot(storeRoot, value);
    if (!resolved) {
      invalid.push(value);
      continue;
    }
    try {
      if (!fs.statSync(resolved).isFile()) {
        missing.push(value);
        continue;
      }
    } catch {
      missing.push(value);
    }
  }
  return { missing, invalid };
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** PATH scan only — never spawns a process or waits on a long-running command. */
function findCommand(command: string): boolean {
  const name = String(command ?? '').trim();
  if (!name) return false;
  if (path.isAbsolute(name) || name.includes('/') || name.includes('\\')) {
    return isExecutableFile(name);
  }
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((dir) => dir.length > 0);
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter((ext) => ext.length > 0)
      : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      if (isExecutableFile(path.join(dir, `${name}${ext}`))) return true;
    }
  }
  return false;
}

/**
 * Read-only, non-blocking health diagnostics: SQLite quick_check + row counts,
 * vault writability probe, expected asset containment check, and PATH-only
 * tool availability probes.
 */
export function runHealthDiagnostics(input: HealthDiagnosticsInput): HealthDiagnosticsReport {
  const checkedAt = new Date().toISOString();
  const dbPath = path.resolve(String(input.dbPath ?? ''));
  const storeRoot = path.resolve(String(input.storeRoot ?? ''));
  const vaultRoot = path.resolve(String(input.vaultRoot ?? ''));
  const issues: string[] = [];
  let fatal = false;

  const db = inspectDatabase(dbPath);
  if (!db.exists) {
    fatal = true;
    issues.push(db.error ?? `数据库文件不存在：${dbPath}`);
  } else if (!db.quickCheckOk) {
    fatal = true;
    issues.push(db.error ?? `数据库完整性检查未通过：${dbPath}`);
  }

  const vault = probeVaultWritable(vaultRoot);
  if (!vault.exists) {
    fatal = true;
    issues.push(vault.error ?? `Vault 目录不存在：${vaultRoot}`);
  } else if (!vault.writable) {
    fatal = true;
    issues.push(vault.error ?? `Vault 目录不可写：${vaultRoot}`);
  }

  const expectedAssets: string[] = [];
  for (const asset of input.expectedAssets ?? []) {
    const value = String(asset ?? '').trim();
    if (value && !expectedAssets.includes(value)) expectedAssets.push(value);
  }
  const assets = checkExpectedAssets(storeRoot, expectedAssets);
  for (const missing of assets.missing) issues.push(`素材文件缺失：${missing}`);
  for (const invalid of assets.invalid) issues.push(`素材路径越界，已拒绝：${invalid}`);

  const probeCommands: string[] = [];
  for (const rawCommand of input.probeCommands ?? DEFAULT_PROBE_COMMANDS) {
    const command = String(rawCommand ?? '').trim();
    if (command && !probeCommands.includes(command)) probeCommands.push(command);
  }
  const tools: Record<string, boolean> = {};
  const missingTools: string[] = [];
  for (const command of probeCommands) {
    const available = findCommand(command);
    tools[command] = available;
    if (!available) missingTools.push(command);
  }
  if (missingTools.length > 0) issues.push(`未找到外部工具：${missingTools.join('、')}`);

  const status: HealthDiagnosticsReport['status'] = fatal
    ? 'error'
    : issues.length > 0
      ? 'degraded'
      : 'healthy';

  return {
    status,
    checkedAt,
    dbPath,
    dbExists: db.exists,
    quickCheckOk: db.quickCheckOk,
    ...(db.error ? { dbError: db.error } : {}),
    tableCounts: db.tableCounts,
    vaultRoot,
    vaultExists: vault.exists,
    vaultWritable: vault.writable,
    ...(vault.error ? { vaultError: vault.error } : {}),
    expectedAssets,
    missingAssets: assets.missing,
    invalidAssets: assets.invalid,
    tools,
    missingTools,
    issues
  };
}

function snapshotDatabase(dbPath: string, destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.rmSync(destPath, { force: true });
  let snapshotError: unknown = null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000;');
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
    db.close();
    db = null;
    if (fs.statSync(destPath).size <= 0) throw new Error('VACUUM INTO 生成了空文件');
    return;
  } catch (error) {
    snapshotError = error;
    try {
      db?.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(destPath, { force: true });
    } catch {
      // ignore
    }
  }
  const temp = `${destPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.copyFileSync(dbPath, temp);
    fs.renameSync(temp, destPath);
  } catch (copyError) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // ignore
    }
    throw new Error(
      `数据库快照失败：${formatError(snapshotError)}；原子拷贝回退也失败：${formatError(copyError)}`
    );
  }
}

function collectVaultNotes(vaultRoot: string, stagingNotesDir: string): BackupManifestNote[] {
  const notes: BackupManifestNote[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!/\.md$/i.test(entry.name)) continue;
      if (FORBIDDEN_BACKUP_FILENAMES.has(entry.name.toLowerCase())) continue;
      const relPath = path.relative(vaultRoot, abs).split(path.sep).join('/');
      if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) continue;
      let buffer: Buffer;
      try {
        buffer = fs.readFileSync(abs);
      } catch {
        continue;
      }
      const target = path.resolve(stagingNotesDir, ...relPath.split('/'));
      const relative = path.relative(stagingNotesDir, target);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const temp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(temp, buffer, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, target);
      notes.push({ relPath, bytes: buffer.length, sha256: sha256Buffer(buffer) });
    }
  };
  walk(vaultRoot);
  notes.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return notes;
}

let lastBackupEpochMs = 0;

function nextBackupTimestamp(): { createdAt: string; stamp: string } {
  let epoch = Date.now();
  if (epoch <= lastBackupEpochMs) epoch = lastBackupEpochMs + 1;
  lastBackupEpochMs = epoch;
  const date = new Date(epoch);
  return {
    createdAt: date.toISOString(),
    stamp: date.toISOString().replace(/[-:.]/g, '')
  };
}

function pruneOldBackups(backupRoot: string, maxBackups: number, currentName: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(backupRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates: Array<{ name: string; createdAt: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(BACKUP_DIR_PREFIX)) continue;
    const dir = path.join(backupRoot, entry.name);
    let createdAt = '';
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(path.join(dir, BACKUP_MANIFEST_FILENAME), 'utf8')
      );
      if (parsed && typeof parsed === 'object') {
        const value = (parsed as Record<string, unknown>).createdAt;
        if (typeof value === 'string') createdAt = value;
      }
    } catch {
      createdAt = '';
    }
    candidates.push({ name: entry.name, createdAt });
  }
  candidates.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    if (a.name === b.name) return 0;
    return a.name < b.name ? 1 : -1;
  });
  const keep = new Set(candidates.slice(0, maxBackups).map((candidate) => candidate.name));
  keep.add(currentName);
  const pruned: string[] = [];
  for (const candidate of candidates) {
    if (keep.has(candidate.name)) continue;
    const dir = path.join(backupRoot, candidate.name);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      pruned.push(dir);
    } catch {
      // best effort retention
    }
  }
  return pruned;
}

/**
 * Creates a two-phase lightweight backup under `backupRoot`: a SQLite
 * `VACUUM INTO` snapshot (atomic file-copy fallback), a copy of vault Markdown
 * notes, and `manifest.json` with SHA-256 hashes. Staging is completed before
 * an atomic directory rename; old backups beyond `maxBackups` are pruned.
 * Secrets, config/settings JSON and raw media never enter the backup.
 */
export function createLightweightBackup(input: {
  dbPath: string;
  vaultRoot: string;
  backupRoot: string;
  maxBackups?: number;
}): ManagedBackupResult {
  const requestedMax = input.maxBackups;
  const maxBackups =
    typeof requestedMax === 'number' && Number.isFinite(requestedMax)
      ? Math.max(1, Math.trunc(requestedMax))
      : DEFAULT_MAX_BACKUPS;
  const dbPath = path.resolve(String(input.dbPath ?? ''));
  const vaultRoot = path.resolve(String(input.vaultRoot ?? ''));
  const backupRoot = path.resolve(String(input.backupRoot ?? ''));
  const { createdAt, stamp } = nextBackupTimestamp();
  const failure = (error: string): ManagedBackupResult => ({
    ok: false,
    backupDir: '',
    backupName: '',
    dbFile: '',
    manifestFile: '',
    dbSha256: '',
    noteCount: 0,
    pruned: [],
    createdAt,
    error
  });
  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) {
    return failure(`数据库文件不存在：${dbPath}`);
  }
  if (!fs.existsSync(vaultRoot) || !fs.statSync(vaultRoot).isDirectory()) {
    return failure(`Vault 目录不存在：${vaultRoot}`);
  }
  const token = crypto.randomBytes(3).toString('hex');
  const backupName = `${BACKUP_DIR_PREFIX}${stamp}-${token}`;
  const stagingDir = path.join(backupRoot, `.staging-${stamp}-${token}`);
  const finalDir = path.join(backupRoot, backupName);
  try {
    fs.mkdirSync(backupRoot, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    const dbDest = path.join(stagingDir, BACKUP_DB_FILENAME);
    snapshotDatabase(dbPath, dbDest);
    const notes = collectVaultNotes(vaultRoot, stagingDir);
    const dbSha256 = sha256File(dbDest);
    const manifest: BackupManifest = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      createdAt,
      dbSha256,
      noteCount: notes.length,
      notes
    };
    const manifestTemp = path.join(
      stagingDir,
      `.manifest-${crypto.randomBytes(4).toString('hex')}.tmp`
    );
    fs.writeFileSync(manifestTemp, `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600
    });
    fs.renameSync(manifestTemp, path.join(stagingDir, BACKUP_MANIFEST_FILENAME));
    fs.renameSync(stagingDir, finalDir);
    const pruned = pruneOldBackups(backupRoot, maxBackups, backupName);
    return {
      ok: true,
      backupDir: finalDir,
      backupName,
      dbFile: path.join(finalDir, BACKUP_DB_FILENAME),
      manifestFile: path.join(finalDir, BACKUP_MANIFEST_FILENAME),
      dbSha256,
      noteCount: notes.length,
      pruned,
      createdAt
    };
  } catch (error) {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
    return failure(formatError(error));
  }
}

function isSafeManifestRelPath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0')) return false;
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  const parts = relPath.replace(/\\/g, '/').split('/');
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..');
}

function parseManifest(raw: string, errors: string[]): BackupManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    errors.push(`manifest.json 无法解析：${formatError(error)}`);
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push('manifest.json 不是对象');
    return null;
  }
  const candidate = parsed as Record<string, unknown>;
  if (candidate.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    errors.push(`manifest.schemaVersion 不受支持：${String(candidate.schemaVersion)}`);
  }
  const createdAt = typeof candidate.createdAt === 'string' ? candidate.createdAt.trim() : '';
  if (!createdAt) errors.push('manifest.createdAt 缺失');
  const dbSha256 =
    typeof candidate.dbSha256 === 'string' ? candidate.dbSha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(dbSha256)) errors.push('manifest.dbSha256 不合法');
  if (!Array.isArray(candidate.notes)) {
    errors.push('manifest.notes 不是数组');
    return null;
  }
  const notes: BackupManifestNote[] = [];
  for (const item of candidate.notes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push('manifest.notes 含无效条目');
      continue;
    }
    const row = item as Record<string, unknown>;
    const relPath = typeof row.relPath === 'string' ? row.relPath : '';
    const bytes = typeof row.bytes === 'number' ? row.bytes : NaN;
    const sha256 = typeof row.sha256 === 'string' ? row.sha256.trim().toLowerCase() : '';
    if (!isSafeManifestRelPath(relPath)) {
      errors.push(`manifest 笔记路径不合法：${relPath || '(空)'}`);
      continue;
    }
    if (!Number.isFinite(bytes) || bytes < 0) {
      errors.push(`manifest 笔记字节数不合法：${relPath}`);
      continue;
    }
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      errors.push(`manifest 笔记哈希不合法：${relPath}`);
      continue;
    }
    notes.push({ relPath, bytes, sha256 });
  }
  const declaredCount =
    typeof candidate.noteCount === 'number' &&
    Number.isInteger(candidate.noteCount) &&
    candidate.noteCount >= 0
      ? candidate.noteCount
      : NaN;
  if (!Number.isFinite(declaredCount)) {
    errors.push('manifest.noteCount 不合法');
  } else if (declaredCount !== notes.length) {
    errors.push(`manifest.noteCount 与 notes 数量不一致（${declaredCount} != ${notes.length}）`);
  }
  if (errors.length > 0) return null;
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    createdAt,
    dbSha256,
    noteCount: declaredCount,
    notes
  };
}

/**
 * Validates a lightweight backup: manifest shape, backup DB SHA-256 matches
 * the manifest, DB passes `PRAGMA quick_check`, and copied notes (when present)
 * match their recorded sizes/hashes.
 */
export function validateLightweightBackup(backupDir: string): BackupValidationResult {
  const errors: string[] = [];
  const resolvedDir = path.resolve(String(backupDir ?? ''));
  let noteCount = 0;
  let dbOk = false;

  try {
    if (!fs.statSync(resolvedDir).isDirectory()) {
      errors.push(`备份路径不是目录：${resolvedDir}`);
    }
  } catch (error) {
    errors.push(`备份目录不可用：${formatError(error)}`);
    return { ok: false, dbOk, noteCount, errors };
  }

  let manifest: BackupManifest | null = null;
  const manifestPath = path.join(resolvedDir, BACKUP_MANIFEST_FILENAME);
  try {
    manifest = parseManifest(fs.readFileSync(manifestPath, 'utf8'), errors);
  } catch (error) {
    errors.push(`manifest.json 无法读取：${formatError(error)}`);
  }
  if (!manifest) return { ok: false, dbOk, noteCount, errors };
  noteCount = manifest.noteCount;

  const dbFile = path.join(resolvedDir, BACKUP_DB_FILENAME);
  if (!fs.existsSync(dbFile)) {
    errors.push(`备份数据库不存在：${dbFile}`);
  } else {
    let hashOk = false;
    try {
      hashOk = sha256File(dbFile) === manifest.dbSha256;
    } catch (error) {
      errors.push(`无法读取备份数据库：${formatError(error)}`);
    }
    if (!hashOk) errors.push('备份数据库 SHA-256 与 manifest 不一致');
    const quick = runQuickCheck(dbFile);
    if (!quick.ok) errors.push(`备份数据库 quick_check 未通过：${quick.error ?? '未知错误'}`);
    dbOk = hashOk && quick.ok;
  }

  for (const note of manifest.notes) {
    const noteFile = path.resolve(resolvedDir, ...note.relPath.split('/'));
    const relative = path.relative(resolvedDir, noteFile);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      errors.push(`manifest 笔记路径越界：${note.relPath}`);
      continue;
    }
    try {
      const buffer = fs.readFileSync(noteFile);
      if (buffer.length !== note.bytes) {
        errors.push(`备份笔记字节数不一致：${note.relPath}`);
      } else if (sha256Buffer(buffer) !== note.sha256) {
        errors.push(`备份笔记 SHA-256 不一致：${note.relPath}`);
      }
    } catch {
      errors.push(`备份笔记缺失：${note.relPath}`);
    }
  }

  return { ok: errors.length === 0 && dbOk, dbOk, noteCount, errors };
}
