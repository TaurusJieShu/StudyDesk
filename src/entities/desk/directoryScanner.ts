import fs from 'node:fs/promises';
import path from 'node:path';
import { isAllowedVideoExtension } from '../notes/vaultVideoStorage';

export interface ScannedDirectoryVideo {
  path: string;
  relativeDir: string | null;
}
export async function scanVideoDirectory(
  root: string
): Promise<{ rootDirName: string; videos: ScannedDirectoryVideo[] }> {
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('所选目录无效');
  const videos: ScannedDirectoryVideo[] = [];
  async function visit(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile() && isAllowedVideoExtension(entry.name)) {
        const relative = path.relative(root, absolute).split(path.sep).join('/');
        const parent = path.posix.dirname(relative);
        videos.push({ path: absolute, relativeDir: parent === '.' ? null : parent });
        if (videos.length > 200) throw new Error('目录中视频超过 200 个，请选择较小的目录');
      }
    }
  }
  await visit(root);
  videos.sort((a, b) =>
    path
      .relative(root, a.path)
      .localeCompare(path.relative(root, b.path), undefined, { numeric: true })
  );
  return { rootDirName: path.basename(path.resolve(root)), videos };
}
