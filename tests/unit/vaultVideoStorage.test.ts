import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureVaultMediaGitignore,
  hostLocalVideoToVault,
  resolveVaultHostedVideoPath,
  sanitizeVaultVideoStem,
  VIDEO_EXTENSIONS,
  verifyVaultHostedVideoSha256
} from '../../src/entities/notes/vaultVideoStorage';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const real = fs.realpathSync(dir);
  tempDirs.push(real);
  return real;
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writeVideo(dir: string, name: string, bytes: Buffer): string {
  const target = path.join(dir, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
}

function listVisibleFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((entry) => !entry.startsWith('.'))
      .sort();
  } catch {
    return [];
  }
}

function makeTrash(vaultRoot: string): {
  trashDir: string;
  trashFile: ReturnType<typeof vi.fn<(absPath: string) => Promise<void>>>;
} {
  const trashDir = path.join(vaultRoot, '.trash-test');
  fs.mkdirSync(trashDir, { recursive: true });
  let seq = 0;
  const trashFile = vi.fn(async (absPath: string) => {
    seq += 1;
    fs.renameSync(absPath, path.join(trashDir, `${seq}-${path.basename(absPath)}`));
  });
  return { trashDir, trashFile };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('sanitizeVaultVideoStem 文件名清洗', () => {
  it('去掉控制字符和路径分隔符、折叠空白并做 NFC 归一化', () => {
    expect(sanitizeVaultVideoStem('bad\x01name')).toBe('badname');
    expect(sanitizeVaultVideoStem('a/b\\c:d*e?f"g<h>i|j')).toBe('a-b-c-d-e-f-g-h-i-j');
    expect(sanitizeVaultVideoStem('  lecture   notes  ')).toBe('lecture-notes');
    expect(sanitizeVaultVideoStem('cafe\u0301')).toBe('café');
  });

  it('Windows 保留名前缀化并限制长度', () => {
    expect(sanitizeVaultVideoStem('CON')).toBe('video-CON');
    expect(sanitizeVaultVideoStem('com1.lesson')).toBe('video-com1.lesson');
    expect(sanitizeVaultVideoStem('..')).toBe('video');

    const long = sanitizeVaultVideoStem('a'.repeat(200));
    expect(long).toHaveLength(80);
    expect(Array.from(sanitizeVaultVideoStem('讲'.repeat(100))).length).toBeLessThanOrEqual(80);
    expect(Buffer.byteLength(sanitizeVaultVideoStem('讲'.repeat(100)), 'utf8')).toBeLessThan(200);
  });
});

describe('hostLocalVideoToVault 默认 move（同盘 / EXDEV 跨盘）', () => {
  it('默认 move：同盘硬链接原子落位、校验 inode 后调用 trashFile 移走源文件', async () => {
    const root = makeTempDir('sd-vault-video-move-');
    const vaultRoot = path.join(root, 'vault');
    const sourceDir = path.join(root, 'source');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-move-same-disk');
    const source = writeVideo(sourceDir, 'Lecture 01.mp4', bytes);
    const { trashFile } = makeTrash(vaultRoot);

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      trashFile
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mode).toBe('move');
    expect(result.reused).toBe(false);
    expect(result.sourceTrashed).toBe(true);
    expect(result.bytes).toBe(bytes.length);
    expect(result.sha256).toBe(sha256Hex(bytes));
    expect(result.relPath).toMatch(/^media\/videos\/Lecture-01-[0-9a-f]{8}\.mp4$/);
    expect(result.displayName).toBe(path.basename(result.relPath));
    expect(fs.existsSync(source)).toBe(false);
    expect(trashFile).toHaveBeenCalledTimes(1);
    expect(trashFile).toHaveBeenCalledWith(source);

    const target = path.join(vaultRoot, result.relPath);
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);
    expect(listVisibleFiles(path.join(vaultRoot, 'media', 'videos'))).toEqual([
      path.basename(result.relPath)
    ]);
    expect(
      listVisibleFiles(path.join(vaultRoot, 'media', 'videos')).some((name) => name.startsWith('.'))
    ).toBe(false);
  });

  it('同盘 linkSync 返回 EXDEV 时平滑退回流式复制 + fsync + 校验 + trashFile', async () => {
    const root = makeTempDir('sd-vault-video-exdev-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-exdev-fallback');
    const source = writeVideo(path.join(root, 'source'), 'Cross Disk.MOV', bytes);
    const { trashFile } = makeTrash(vaultRoot);
    let targetPresentWhenTrashed = false;
    const observingTrash = vi.fn(async (absPath: string) => {
      const videosDir = path.join(vaultRoot, 'media', 'videos');
      const files = listVisibleFiles(videosDir);
      expect(files).toHaveLength(1);
      targetPresentWhenTrashed = fs.existsSync(path.join(videosDir, files[0]!));
      await trashFile(absPath);
    });

    vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    });
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync');

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'move',
      trashFile: observingTrash
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mode).toBe('move');
    expect(result.reused).toBe(false);
    expect(result.sourceTrashed).toBe(true);
    expect(result.relPath).toMatch(/^media\/videos\/Cross-Disk-[0-9a-f]{8}\.mov$/);
    expect(fsyncSpy).toHaveBeenCalled();
    expect(targetPresentWhenTrashed).toBe(true);
    expect(observingTrash).toHaveBeenCalledWith(source);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(path.join(vaultRoot, result.relPath)).equals(bytes)).toBe(true);
    expect(listVisibleFiles(path.join(vaultRoot, 'media', 'videos'))).toEqual([
      path.basename(result.relPath)
    ]);
  });

  it('文件系统完全不支持 hardlink 时保留源文件', async () => {
    const root = makeTempDir('sd-vault-video-no-hardlink-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-no-hardlink');
    const source = writeVideo(path.join(root, 'source'), 'NoHardlink.webm', bytes);
    const { trashFile } = makeTrash(vaultRoot);

    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('hardlink unsupported'), { code: 'EPERM' });
    });

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'move',
      trashFile
    });
    expect(result.ok).toBe(false);
    expect(trashFile).not.toHaveBeenCalled();
    expect(fs.readFileSync(source)).toEqual(bytes);
    expect(fs.readdirSync(path.join(vaultRoot, 'media', 'videos'))).toEqual([]);
  });

  it('流式复制失败（fsync 抛错）保留源文件并清理临时文件与目标', async () => {
    const root = makeTempDir('sd-vault-video-fsync-fail-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-fsync-fail');
    const source = writeVideo(path.join(root, 'source'), 'KeepMe.mp4', bytes);
    const { trashFile } = makeTrash(vaultRoot);

    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw new Error('simulated disk full');
    });

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'copy',
      trashFile
    });
    expect(result.ok).toBe(false);
    expect(fs.existsSync(source)).toBe(true);
    expect(fs.readFileSync(source).equals(bytes)).toBe(true);
    expect(trashFile).not.toHaveBeenCalled();
    expect(listVisibleFiles(path.join(vaultRoot, 'media', 'videos'))).toEqual([]);
    const allEntries = fs.existsSync(path.join(vaultRoot, 'media', 'videos'))
      ? fs.readdirSync(path.join(vaultRoot, 'media', 'videos'))
      : [];
    expect(allEntries.filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
  });

  it('move 模式下 trashFile 失败时撤销新副本、保留源文件并清理临时文件', async () => {
    const root = makeTempDir('sd-vault-video-trash-fail-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-trash-fail');
    const source = writeVideo(path.join(root, 'source'), 'Original.mkv', bytes);
    const failingTrash = vi.fn(async () => {
      throw new Error('trash unavailable');
    });

    vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    });

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'move',
      trashFile: failingTrash
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('trash_failed');
    expect(fs.existsSync(source)).toBe(true);
    expect(fs.readFileSync(source).equals(bytes)).toBe(true);
    expect(listVisibleFiles(path.join(vaultRoot, 'media', 'videos'))).toEqual([]);
    const dir = path.join(vaultRoot, 'media', 'videos');
    expect(
      fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')) : []
    ).toEqual([]);
  });

  it('未提供 trashFile 时 move 模式 fail closed 且不触碰源文件', async () => {
    const root = makeTempDir('sd-vault-video-no-trash-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-no-trash');
    const source = writeVideo(path.join(root, 'source'), 'NoTrash.mp4', bytes);

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'move'
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('trash_unavailable');
    expect(fs.existsSync(source)).toBe(true);
    expect(fs.readFileSync(source).equals(bytes)).toBe(true);
    expect(listVisibleFiles(path.join(vaultRoot, 'media', 'videos'))).toEqual([]);
  });

  it('链接后若视频目录被替换为链接则 fail closed 并保留源文件', async () => {
    const root = makeTempDir('sd-vault-video-dir-swap-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-dir-swap');
    const source = writeVideo(path.join(root, 'source'), 'DirSwap.mp4', bytes);
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    let swapped = false;
    const link = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      link(from, to);
      const elsewhere = path.join(root, 'attacker-videos');
      fs.renameSync(videosDir, elsewhere);
      fs.symlinkSync(elsewhere, videosDir, 'dir');
      swapped = true;
    }) as typeof fs.linkSync);
    const swapTrash = vi.fn(async () => {
      throw new Error('trash must not run after the directory swap');
    });

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'move',
      trashFile: swapTrash
    });
    expect(swapped).toBe(true);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(['target_changed', 'io_error']).toContain(result.code);
    expect(swapTrash).not.toHaveBeenCalled();
    expect(fs.existsSync(source)).toBe(true);
    expect(fs.readFileSync(source).equals(bytes)).toBe(true);
  });

  it('首次 link 前若视频目录被替换为链接则拒绝且不调用 trashFile', async () => {
    const root = makeTempDir('sd-vault-video-dir-swap-first-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-dir-swap-first');
    const source = writeVideo(path.join(root, 'source'), 'FirstSwap.mp4', bytes);
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    const link = fs.linkSync;
    let swapped = false;
    vi.spyOn(fs, 'linkSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (!swapped) {
        const elsewhere = path.join(root, 'attacker-videos-first');
        fs.renameSync(videosDir, elsewhere);
        fs.symlinkSync(elsewhere, videosDir, 'dir');
        swapped = true;
      }
      return link(from, to);
    }) as typeof fs.linkSync);
    const trash = vi.fn(async () => undefined);
    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'move',
      trashFile: trash
    });
    expect(swapped).toBe(true);
    expect(result.ok).toBe(false);
    expect(trash).not.toHaveBeenCalled();
    expect(fs.existsSync(source)).toBe(true);
  });
});

describe('hostLocalVideoToVault copy / 去重 / 冲突 / 原地复用', () => {
  it('copy 模式保留源文件且不调用 trashFile', async () => {
    const root = makeTempDir('sd-vault-video-copy-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-copy');
    const source = writeVideo(path.join(root, 'source'), 'Copy Me.ts', bytes);
    const { trashFile } = makeTrash(vaultRoot);

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'copy',
      trashFile
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mode).toBe('copy');
    expect(result.sourceTrashed).toBe(false);
    expect(result.reused).toBe(false);
    expect(result.relPath).toMatch(/^media\/videos\/Copy-Me-[0-9a-f]{8}\.ts$/);
    expect(fs.existsSync(source)).toBe(true);
    expect(fs.readFileSync(source).equals(bytes)).toBe(true);
    expect(fs.readFileSync(path.join(vaultRoot, result.relPath)).equals(bytes)).toBe(true);
    expect(trashFile).not.toHaveBeenCalled();
  });

  it('同内容去重：copy 重复提交复用同一目标文件且仅保留一份', async () => {
    const root = makeTempDir('sd-vault-video-dedup-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-dedup');
    const source = writeVideo(path.join(root, 'source'), '重复课程.mp4', bytes);
    const { trashFile } = makeTrash(vaultRoot);

    const first = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'copy',
      trashFile
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const target = path.join(vaultRoot, first.relPath);
    const firstStat = fs.lstatSync(target);

    const second = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'copy',
      trashFile
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.reused).toBe(true);
    expect(second.relPath).toBe(first.relPath);
    expect(second.sha256).toBe(first.sha256);
    expect(listVisibleFiles(path.join(vaultRoot, 'media', 'videos'))).toEqual([
      path.basename(first.relPath)
    ]);
    const secondStat = fs.lstatSync(target);
    expect(secondStat.ino).toBe(firstStat.ino);
    expect(trashFile).not.toHaveBeenCalled();
  });

  it('move 模式命中同内容但不同 inode 的既有目标：复用目标并安全移走源文件', async () => {
    const root = makeTempDir('sd-vault-video-dedup-move-');
    const vaultRoot = path.join(root, 'vault');
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-dedup-move');
    const hash8 = sha256Hex(bytes).slice(0, 8);
    const existingTarget = writeVideo(videosDir, `lecture-${hash8}.mp4`, bytes);
    const existingStatBefore = fs.lstatSync(existingTarget);
    const source = writeVideo(path.join(root, 'source'), 'lecture.mp4', bytes);
    const { trashFile } = makeTrash(vaultRoot);

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'move',
      trashFile
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reused).toBe(true);
    expect(result.sourceTrashed).toBe(true);
    expect(result.relPath).toBe(`media/videos/lecture-${hash8}.mp4`);
    expect(fs.existsSync(source)).toBe(false);
    expect(trashFile).toHaveBeenCalledWith(source);
    const existingStatAfter = fs.lstatSync(existingTarget);
    expect(existingStatAfter.ino).toBe(existingStatBefore.ino);
    expect(fs.readFileSync(existingTarget).equals(bytes)).toBe(true);
  });

  it('move 模式命中与源同一 inode 的既有目标：原地复用且绝不 trash 自身', async () => {
    const root = makeTempDir('sd-vault-video-same-inode-');
    const vaultRoot = path.join(root, 'vault');
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-same-inode');
    const hash8 = sha256Hex(bytes).slice(0, 8);
    const source = writeVideo(path.join(root, 'source'), 'lecture.mp4', bytes);
    const target = path.join(videosDir, `lecture-${hash8}.mp4`);
    fs.linkSync(source, target);
    const { trashFile } = makeTrash(vaultRoot);

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'move',
      trashFile
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reused).toBe(true);
    expect(result.sourceTrashed).toBe(false);
    expect(trashFile).not.toHaveBeenCalled();
    expect(fs.existsSync(source)).toBe(true);
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.lstatSync(source).ino).toBe(fs.lstatSync(target).ino);
  });

  it('源文件已位于 Vault media/videos 内：直接原地复用、不复制、不删除自身', async () => {
    const root = makeTempDir('sd-vault-video-inplace-');
    const vaultRoot = path.join(root, 'vault');
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    const bytes = Buffer.from('fake-video-payload-inplace');
    const source = writeVideo(videosDir, 'already-hosted.mp4', bytes);
    const beforeStat = fs.lstatSync(source);
    const { trashFile } = makeTrash(vaultRoot);

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'move',
      trashFile
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reused).toBe(true);
    expect(result.sourceTrashed).toBe(false);
    expect(result.relPath).toBe('media/videos/already-hosted.mp4');
    expect(result.absPath).toBe(fs.realpathSync(source));
    expect(trashFile).not.toHaveBeenCalled();
    expect(fs.existsSync(source)).toBe(true);
    expect(fs.lstatSync(source).ino).toBe(beforeStat.ino);
    expect(listVisibleFiles(videosDir)).toEqual(['already-hosted.mp4']);
  });

  it('同名不同内容自动追加 -2 后缀，绝不覆盖既有文件', async () => {
    const root = makeTempDir('sd-vault-video-conflict-');
    const vaultRoot = path.join(root, 'vault');
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    const bytes = Buffer.from('new-video-content');
    const hash8 = sha256Hex(bytes).slice(0, 8);
    const existingPath = writeVideo(
      videosDir,
      `lecture-${hash8}.mp4`,
      Buffer.from('older different')
    );
    const existingBefore = fs.readFileSync(existingPath);
    const source = writeVideo(path.join(root, 'source'), 'lecture.mp4', bytes);

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'copy'
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reused).toBe(false);
    expect(result.relPath).toBe(`media/videos/lecture-${hash8}-2.mp4`);
    expect(fs.readFileSync(existingPath).equals(existingBefore)).toBe(true);
    expect(fs.readFileSync(path.join(vaultRoot, result.relPath)).equals(bytes)).toBe(true);
  });

  it('大小写别名冲突自动追加后缀，不写别名也不覆盖既有文件', async () => {
    const root = makeTempDir('sd-vault-video-case-alias-');
    const vaultRoot = path.join(root, 'vault');
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    const bytes = Buffer.from('case-alias-video-content');
    const hash8 = sha256Hex(bytes).slice(0, 8);
    const aliasPath = writeVideo(videosDir, `lecture-${hash8}.mp4`, Buffer.from('alias content'));
    const aliasBefore = fs.readFileSync(aliasPath);
    const source = writeVideo(path.join(root, 'source'), 'Lecture.mp4', bytes);

    const result = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: source,
      mode: 'copy'
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.relPath).toBe(`media/videos/Lecture-${hash8}-2.mp4`);
    expect(fs.readFileSync(aliasPath).equals(aliasBefore)).toBe(true);
    expect(fs.readFileSync(path.join(vaultRoot, result.relPath)).equals(bytes)).toBe(true);
  });

  it('Windows 保留名与超长文件名生成安全目标名', async () => {
    const root = makeTempDir('sd-vault-video-name-sanitize-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const bytes = Buffer.from('reserved-name-video');

    const reserved = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: writeVideo(path.join(root, 'source'), 'CON.mp4', bytes),
      mode: 'copy'
    });
    expect(reserved.ok).toBe(true);
    if (reserved.ok) {
      expect(reserved.relPath).toMatch(/^media\/videos\/video-CON-[0-9a-f]{8}\.mp4$/);
    }

    const longSource = writeVideo(path.join(root, 'source2'), `${'a'.repeat(120)}.mp4`, bytes);
    const longResult = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: longSource,
      mode: 'copy'
    });
    expect(longResult.ok).toBe(true);
    if (longResult.ok) {
      const file = longResult.displayName;
      expect(file).toMatch(/^a{80}-[0-9a-f]{8}\.mp4$/);
      expect(Buffer.byteLength(file, 'utf8')).toBeLessThan(255);
    }
  });
});

describe('hostLocalVideoToVault 源端与目标目录安全边界', () => {
  it('拒绝空文件、非法扩展名、符号链接和伪装成视频的目录', async () => {
    const root = makeTempDir('sd-vault-video-reject-source-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });

    const empty = writeVideo(path.join(root, 'source'), 'empty.mp4', Buffer.alloc(0));
    const emptyResult = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: empty,
      mode: 'copy'
    });
    expect(emptyResult.ok).toBe(false);
    if (!emptyResult.ok) expect(emptyResult.code).toBe('empty_file');

    const text = writeVideo(path.join(root, 'source'), 'notes.txt', Buffer.from('not video'));
    const textResult = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: text,
      mode: 'copy'
    });
    expect(textResult.ok).toBe(false);
    if (!textResult.ok) expect(textResult.code).toBe('unsupported_format');

    const real = writeVideo(path.join(root, 'source'), 'real.mp4', Buffer.from('real-video'));
    const symlink = path.join(root, 'source', 'link.mp4');
    fs.symlinkSync(real, symlink);
    const symlinkResult = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: symlink,
      mode: 'copy'
    });
    expect(symlinkResult.ok).toBe(false);
    if (!symlinkResult.ok) expect(symlinkResult.code).toBe('symlink_rejected');
    expect(fs.lstatSync(symlink).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(real)).toBe(true);

    const directory = path.join(root, 'source', 'folder.mp4');
    fs.mkdirSync(directory, { recursive: true });
    const dirResult = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: directory,
      mode: 'copy'
    });
    expect(dirResult.ok).toBe(false);
    if (!dirResult.ok) expect(dirResult.code).toBe('not_regular_file');
    expect(listVisibleFiles(path.join(vaultRoot, 'media', 'videos'))).toEqual([]);
  });

  it('拒绝 media 或 media/videos 为符号链接，不向 Vault 外写入', async () => {
    const root = makeTempDir('sd-vault-video-symlink-dir-');
    const source = writeVideo(path.join(root, 'source'), 'video.mp4', Buffer.from('payload'));
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside, { recursive: true });

    const vaultA = path.join(root, 'vault-a');
    fs.mkdirSync(vaultA, { recursive: true });
    fs.symlinkSync(outside, path.join(vaultA, 'media'));
    const resultA = await hostLocalVideoToVault({
      vaultRoot: vaultA,
      sourcePath: source,
      mode: 'copy'
    });
    expect(resultA.ok).toBe(false);
    if (!resultA.ok) expect(resultA.code).toBe('invalid_vault');
    expect(fs.readdirSync(outside)).toEqual([]);

    const vaultB = path.join(root, 'vault-b');
    fs.mkdirSync(path.join(vaultB, 'media'), { recursive: true });
    fs.symlinkSync(outside, path.join(vaultB, 'media', 'videos'));
    const resultB = await hostLocalVideoToVault({
      vaultRoot: vaultB,
      sourcePath: source,
      mode: 'copy'
    });
    expect(resultB.ok).toBe(false);
    if (!resultB.ok) expect(resultB.code).toBe('invalid_vault');
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.existsSync(source)).toBe(true);
  });

  it('只允许白名单视频扩展名（大小写不敏感）', () => {
    for (const ext of ['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.flv', '.ts']) {
      expect(VIDEO_EXTENSIONS.has(ext)).toBe(true);
    }
    expect(VIDEO_EXTENSIONS.has('.txt')).toBe(false);
  });
});

describe('ensureVaultMediaGitignore 一键护栏', () => {
  it('缺失时原子创建注释 + media/videos/ 规则，二次调用幂等', () => {
    const root = makeTempDir('sd-vault-gitignore-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const gitignore = path.join(vaultRoot, '.gitignore');

    const first = ensureVaultMediaGitignore(vaultRoot);
    expect(first).toEqual({ updated: true, alreadyIgnored: false });
    const content = fs.readFileSync(gitignore, 'utf8');
    expect(content).toContain('media/videos/');
    expect(content).toContain('# StudyDesk');

    const second = ensureVaultMediaGitignore(vaultRoot);
    expect(second).toEqual({ updated: false, alreadyIgnored: true });
    expect(fs.readFileSync(gitignore, 'utf8')).toBe(content);
  });

  it('已有内容（含末行无换行）追加规则且绝不覆盖旧内容', () => {
    const root = makeTempDir('sd-vault-gitignore-existing-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const gitignore = path.join(vaultRoot, '.gitignore');
    const existing = 'node_modules/\n.obsidian/workspace.json';
    fs.writeFileSync(gitignore, existing, 'utf8');

    const result = ensureVaultMediaGitignore(vaultRoot);
    expect(result).toEqual({ updated: true, alreadyIgnored: false });
    const content = fs.readFileSync(gitignore, 'utf8');
    expect(content.startsWith(existing)).toBe(true);
    expect(content).toContain('\n# StudyDesk');
    expect(content.endsWith('media/videos/\n')).toBe(true);
    const again = ensureVaultMediaGitignore(vaultRoot);
    expect(again).toEqual({ updated: false, alreadyIgnored: true });
    expect(fs.readFileSync(gitignore, 'utf8')).toBe(content);
  });

  it('已包含 /media/videos/ 规则时不再重复追加', () => {
    const root = makeTempDir('sd-vault-gitignore-present-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const gitignore = path.join(vaultRoot, '.gitignore');
    const existing = 'dist/\n/media/videos/\n';
    fs.writeFileSync(gitignore, existing, 'utf8');

    const result = ensureVaultMediaGitignore(vaultRoot);
    expect(result).toEqual({ updated: false, alreadyIgnored: true });
    expect(fs.readFileSync(gitignore, 'utf8')).toBe(existing);
  });

  it('拒绝符号链接 .gitignore 而不改动目标', () => {
    const root = makeTempDir('sd-vault-gitignore-symlink-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const outside = path.join(root, 'outside-gitignore');
    fs.writeFileSync(outside, 'keep me\n', 'utf8');
    fs.symlinkSync(outside, path.join(vaultRoot, '.gitignore'));

    expect(() => ensureVaultMediaGitignore(vaultRoot)).toThrow(/符号链接/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep me\n');
  });
});

describe('resolveVaultHostedVideoPath 路径解析与防穿越', () => {
  it('返回 realpath 校验后的绝对路径与 exists 状态', () => {
    const root = makeTempDir('sd-vault-resolve-');
    const vaultRoot = path.join(root, 'vault');
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    const file = writeVideo(videosDir, 'hosted.mp4', Buffer.from('hosted-video'));

    const existing = resolveVaultHostedVideoPath(vaultRoot, 'media/videos/hosted.mp4');
    expect(existing.ok).toBe(true);
    if (existing.ok) {
      expect(existing.exists).toBe(true);
      expect(existing.absPath).toBe(fs.realpathSync(file));
      expect(existing.displayName).toBe('hosted.mp4');
      expect(existing.relPath).toBe('media/videos/hosted.mp4');
    }

    const missing = resolveVaultHostedVideoPath(vaultRoot, 'media/videos/missing.mp4');
    expect(missing.ok).toBe(true);
    if (missing.ok) {
      expect(missing.exists).toBe(false);
      expect(missing.absPath).toBe(path.join(vaultRoot, 'media', 'videos', 'missing.mp4'));
    }
  });

  it.each([
    'media/videos/../evil.mp4',
    '../media/videos/evil.mp4',
    'media/videos/sub/../../evil.mp4',
    'notes/evil.mp4',
    'media/videos/evil.txt',
    'media/videos/evil',
    'media\\videos\\evil.mp4',
    '/media/videos/evil.mp4',
    'media/videos/evil.mp4\0',
    'media/videos//evil.mp4',
    'media/videos/',
    ''
  ])('拒绝非法路径：%s', (relPath) => {
    const root = makeTempDir('sd-vault-resolve-bad-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(path.join(vaultRoot, 'media', 'videos'), { recursive: true });
    const result = resolveVaultHostedVideoPath(vaultRoot, relPath);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.exists).toBe(false);
  });

  it('拒绝符号链接文件以及为符号链接的 media / media/videos 目录', () => {
    const root = makeTempDir('sd-vault-resolve-symlink-');
    const vaultRoot = path.join(root, 'vault');
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    const real = writeVideo(videosDir, 'real.mp4', Buffer.from('real'));
    const link = path.join(videosDir, 'link.mp4');
    fs.symlinkSync(real, link);

    const linkedFile = resolveVaultHostedVideoPath(vaultRoot, 'media/videos/link.mp4');
    expect(linkedFile.ok).toBe(false);
    if (!linkedFile.ok) expect(linkedFile.error).toContain('符号链接');

    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    writeVideo(outside, 'escape.mp4', Buffer.from('outside-video'));
    const vaultB = path.join(root, 'vault-b');
    fs.mkdirSync(path.join(vaultB, 'media'), { recursive: true });
    fs.symlinkSync(outside, path.join(vaultB, 'media', 'videos'));
    const linkedDir = resolveVaultHostedVideoPath(vaultB, 'media/videos/escape.mp4');
    expect(linkedDir.ok).toBe(false);

    const vaultC = path.join(root, 'vault-c');
    fs.mkdirSync(vaultC, { recursive: true });
    fs.symlinkSync(outside, path.join(vaultC, 'media'));
    const linkedMedia = resolveVaultHostedVideoPath(vaultC, 'media/videos/escape.mp4');
    expect(linkedMedia.ok).toBe(false);
  });

  it('verifyVaultHostedVideoSha256 校验内容与字节数，篡改后拒绝', async () => {
    const root = makeTempDir('sd-vault-verify-');
    const vaultRoot = path.join(root, 'vault');
    const videosDir = path.join(vaultRoot, 'media', 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    const bytes = Buffer.from('sha-verified-video');
    const file = writeVideo(videosDir, 'verify.mp4', bytes);
    const sha = sha256Hex(bytes);

    const ok = await verifyVaultHostedVideoSha256(
      vaultRoot,
      'media/videos/verify.mp4',
      sha,
      bytes.length
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.sha256).toBe(sha);
      expect(ok.bytes).toBe(bytes.length);
    }

    const wrongSha = await verifyVaultHostedVideoSha256(
      vaultRoot,
      'media/videos/verify.mp4',
      '0'.repeat(64),
      bytes.length
    );
    expect(wrongSha.ok).toBe(false);

    fs.writeFileSync(file, Buffer.from('tampered-video-bytes'));
    const tampered = await verifyVaultHostedVideoSha256(
      vaultRoot,
      'media/videos/verify.mp4',
      sha,
      bytes.length
    );
    expect(tampered.ok).toBe(false);
  });
});

describe('RC3 publication safety regressions', () => {
  it('does not let a concurrent request reuse a file before a failed move rolls back', async () => {
    const root = makeTempDir('sd-rc3-race-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot);
    const bytes = Buffer.from('same content');
    const sourceA = writeVideo(path.join(root, 'a'), 'x.mp4', bytes);
    const sourceB = writeVideo(path.join(root, 'b'), 'x.mp4', bytes);
    let second: ReturnType<typeof hostLocalVideoToVault> | undefined;
    const first = await hostLocalVideoToVault({
      vaultRoot,
      sourcePath: sourceA,
      mode: 'move',
      trashFile: async () => {
        second = hostLocalVideoToVault({ vaultRoot, sourcePath: sourceB, mode: 'copy' });
        await Promise.resolve();
        throw new Error('trash failed');
      }
    });
    expect(first.ok).toBe(false);
    expect(second).toBeDefined();
    const result = await second!;
    expect(result.ok).toBe(true);
    if (result.ok) expect(fs.readFileSync(result.absPath)).toEqual(bytes);
    expect(fs.readFileSync(sourceA)).toEqual(bytes);
  });

  it.each(['ENOTSUP', 'EPERM'])(
    'fails closed on %s when publishing a temporary copy',
    async (code) => {
      const root = makeTempDir('sd-rc3-link-');
      const vaultRoot = path.join(root, 'vault');
      fs.mkdirSync(vaultRoot);
      const bytes = Buffer.from('content');
      const sourcePath = writeVideo(root, 'x.mp4', bytes);
      const trashFile = vi.fn(async () => {});
      vi.spyOn(fs, 'linkSync').mockImplementation(() => {
        throw Object.assign(new Error(code), { code });
      });
      const result = await hostLocalVideoToVault({
        vaultRoot,
        sourcePath,
        mode: 'copy',
        trashFile
      });
      expect(result.ok).toBe(false);
      expect(fs.readFileSync(sourcePath)).toEqual(bytes);
      expect(trashFile).not.toHaveBeenCalled();
      expect(fs.readdirSync(path.join(vaultRoot, 'media/videos'))).toEqual([]);
    }
  );
});

it('appends a final effective directory ignore after a negation', () => {
  const root = makeTempDir('sd-rc3-gitignore-');
  expect(spawnSync('git', ['init', '-q', root], { timeout: 5000 }).status).toBe(0);
  fs.writeFileSync(path.join(root, '.gitignore'), 'media/videos/*\n!media/videos/*.mp4\n');
  expect(ensureVaultMediaGitignore(root).updated).toBe(true);
  expect(
    spawnSync('git', ['-C', root, 'check-ignore', '-q', 'media/videos/demo.mp4'], { timeout: 5000 })
      .status
  ).toBe(0);
  expect(ensureVaultMediaGitignore(root)).toEqual({ updated: false, alreadyIgnored: true });
});

describe('Vault 相对目录托管', () => {
  it('保留目录并跨目录复用同内容，拒绝非法目录', async () => {
    const root = makeTempDir('sd-vault-relative-');
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot);
    const a = writeVideo(path.join(root, 'a'), 'lecture.mp4', Buffer.from('first'));
    const b = writeVideo(path.join(root, 'b'), 'lecture.mp4', Buffer.from('second'));
    const c = writeVideo(path.join(root, 'c'), 'other.mp4', Buffer.from('first'));
    const one = await hostLocalVideoToVault({ vaultRoot, sourcePath: a, mode: 'copy', relativeDir: 'chapter/one' });
    const two = await hostLocalVideoToVault({ vaultRoot, sourcePath: b, mode: 'copy', relativeDir: 'chapter/two' });
    const same = await hostLocalVideoToVault({ vaultRoot, sourcePath: c, mode: 'copy', relativeDir: 'chapter/two' });
    expect(one.ok && one.relPath).toMatch(/^media\/videos\/chapter\/one\//);
    expect(two.ok && two.relPath).toMatch(/^media\/videos\/chapter\/two\//);
    expect(same.ok && same.relPath).toBe(one.ok && one.relPath);
    expect(same.ok && same.reused).toBe(true);
    for (const relativeDir of ['..', 'a/../b', 'a//b', 'a\\b', 'C:/x', '/x', 'CON', 'x.']) {
      expect((await hostLocalVideoToVault({ vaultRoot, sourcePath: a, mode: 'copy', relativeDir })).ok).toBe(false);
    }
  });
});
