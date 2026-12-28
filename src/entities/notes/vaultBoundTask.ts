import fs from 'node:fs';
import path from 'node:path';
import { frontmatterCodec } from './frontmatterCodec';

export function getVaultBoundTaskId(vaultRoot: string, relPath: string): string | null {
  if (!relPath.startsWith('notes/') || !relPath.endsWith('.md')) return null;
  const root = fs.realpathSync(vaultRoot);
  let abs: string;
  try {
    abs = fs.realpathSync(path.join(root, ...relPath.split('/')));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
  if (!abs.startsWith(root + path.sep)) throw new Error('路径超出 Vault 范围');
  if (!fs.statSync(abs).isFile()) throw new Error('无法检查绑定文件');
  const split = frontmatterCodec.splitDocument(fs.readFileSync(abs));
  const binding = split.properties.find((entry) => entry.key === 'distill_task_id');
  return binding?.displayValue ? binding.displayValue.trim() : null;
}
