import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { encodeMarkdownLinkPath, resolveMarkdownRelativeTarget } from './vaultPathCodec';
import { readSafeRegularFile } from './safeFileRead';
import { IMAGE_ASSET_MAX_BYTES, NOTE_READ_MAX_BYTES } from '../../shared/assetBudgets';
import type { VaultAssetMigratorPort, VaultImageLinkRewritePlan } from './vaultWorkspacePorts';
export { resolveMarkdownRelativeTarget } from './vaultPathCodec';
export interface MarkdownReference {
  kind: 'image' | 'image_reference' | 'embed' | 'wikilink';
  target: string;
  start: number;
  end: number;
  raw: string;
}
export type AssetFile = { sha256: string } | Buffer;
export type AssetTargetProbe =
  { kind: 'missing' } | { kind: 'present' } | { kind: 'unsafe'; reason: string };
export interface AssetMigrationParams {
  body: string;
  sourceNoteRelPath: string;
  targetNoteRelPath: string;
  resolveExistingFile: (relPath: string) => AssetFile | null | undefined;
  existingTargetAssets: Record<string, AssetFile>;
  readExistingTargetAsset?: (relPath: string) => AssetFile | null | undefined;
  /** Distinguishes a missing target from an existing unsafe one (symlink / special file). */
  probeExistingFile?: (relPath: string) => AssetTargetProbe;
}
function masked(body: string): string {
  const a = body.split('');
  const hide = (s: number, e: number): void => {
    for (let i = Math.max(0, s); i < Math.min(e, a.length); i++) {
      if (a[i] !== '\n') a[i] = ' ';
    }
  };
  let fence: { char: string; length: number } | undefined;
  let offset = 0;
  for (const line of body.match(/[^\n]*(?:\n|$)/g) ?? []) {
    if (!line) break;
    const quote = /^(?: {0,3}> ?)*/.exec(line)![0];
    const content = line.slice(quote.length);
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(content);
    if (fence) {
      hide(offset, offset + line.length);
      if (
        f &&
        f[1]![0]! === fence.char &&
        f[1]!.length >= fence.length &&
        new RegExp(`^ {0,3}${fence.char}{${fence.length},}\\s*$`).test(content.trimEnd())
      )
        fence = undefined;
    } else if (f && (f[1]![0] !== '`' || !content.slice(f[0].length).includes('`'))) {
      fence = { char: f[1]![0]!, length: f[1]!.length };
      hide(offset, offset + line.length);
    } else if (/^(?: {4}|\t)/.test(content)) hide(offset, offset + line.length);
    offset += line.length;
  }
  let i = 0;
  while (i < a.length) {
    if (a[i] === '\\') {
      hide(i, Math.min(i + 2, a.length));
      i += 2;
      continue;
    }
    if (a[i] === '<' && body.startsWith('<!--', i)) {
      const end = body.indexOf('-->', i + 4);
      const stop = end < 0 ? a.length : end + 3;
      hide(i, stop);
      i = stop;
      continue;
    }
    if (a[i] === '`') {
      let run = 1;
      while (a[i + run] === '`') run++;
      let pos = i + run;
      let close = -1;
      while (pos < a.length) {
        if (a[pos] !== '`') {
          pos++;
          continue;
        }
        let matched = 1;
        while (a[pos + matched] === '`') matched++;
        if (matched === run) {
          close = pos;
          break;
        }
        pos += matched;
      }
      if (close >= 0) {
        hide(i, close + run);
        i = close + run;
        continue;
      }
      i += run;
      continue;
    }
    if (a[i] === '$') {
      let run = 1;
      while (a[i + run] === '$') run++;
      if (run >= 2) {
        let pos = i + run;
        let close = -1;
        while (pos < a.length) {
          if (body[pos] === '\\' && pos + 1 < a.length) {
            pos += 2;
            continue;
          }
          if (a[pos] !== '$') {
            pos++;
            continue;
          }
          let matched = 1;
          while (a[pos + matched] === '$') matched++;
          if (matched === run) {
            close = pos;
            break;
          }
          pos += matched;
        }
        if (close >= 0) {
          hide(i, close + run);
          i = close + run;
          continue;
        }
        i += run;
        continue;
      }
      const next = body[i + 1];
      if (next === undefined || /\s/.test(next)) {
        i++;
        continue;
      }
      let pos = i + 1;
      let close = -1;
      let paragraphBreak = false;
      while (pos < a.length) {
        const ch = body[pos]!;
        if (ch === '\\' && pos + 1 < a.length) {
          pos += 2;
          continue;
        }
        if (ch === '$' && a[pos] === '$') {
          let matched = 1;
          while (body[pos + matched] === '$' && a[pos + matched] === '$') matched++;
          if (
            matched === 1 &&
            !/\s/.test(body[pos - 1] ?? '') &&
            !/[0-9]/.test(body[pos + 1] ?? '')
          ) {
            close = pos;
            break;
          }
          pos += matched;
          continue;
        }
        if (ch === '\n' && /^[ \t]*\r?\n/.test(body.slice(pos + 1, pos + 64))) {
          paragraphBreak = true;
          break;
        }
        pos++;
      }
      if (close >= 0 && !paragraphBreak) {
        hide(i, close + 1);
        i = close + 1;
        continue;
      }
      i++;
      continue;
    }
    i++;
  }
  return a.join('');
}

interface InlineDestination {
  target: string;
  start: number;
  end: number;
  closedAt: number;
}

function findClosingBracket(visible: string, open: number): number {
  let depth = 0;
  for (let i = open + 1; i < visible.length; i++) {
    if (visible[i] === '[') depth++;
    else if (visible[i] === ']') {
      if (depth === 0) return i;
      depth--;
    } else if (visible[i] === '\n' && /^[ \t]*\r?\n/.test(visible.slice(i + 1, i + 32))) {
      return -1;
    }
  }
  return -1;
}

function readInlineDestination(
  body: string,
  visible: string,
  openParen: number
): InlineDestination | null {
  const length = body.length;
  const isVisible = (index: number): boolean => visible[index] === body[index];
  let index = openParen + 1;
  while (index < length && /[ \t\n]/.test(body[index]!) && isVisible(index)) index++;
  if (index >= length) return null;
  let targetStart = index;
  let targetEnd = index;
  if (isVisible(index) && body[index] === '<') {
    targetStart = index + 1;
    index += 1;
    while (index < length) {
      if (body[index] === '\\' && index + 1 < length) {
        index += 2;
        continue;
      }
      if (!isVisible(index) || body[index] === '\n' || body[index] === '<') return null;
      if (body[index] === '>') break;
      index++;
    }
    if (index >= length || body[index] !== '>') return null;
    targetEnd = index;
    index++;
  } else {
    let depth = 0;
    while (index < length) {
      if (body[index] === '\\' && index + 1 < length) {
        index += 2;
        continue;
      }
      if (!isVisible(index)) break;
      const ch = body[index]!;
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      if (ch === '(') {
        depth++;
        index++;
        continue;
      }
      if (ch === ')') {
        if (depth === 0) break;
        depth--;
        index++;
        continue;
      }
      index++;
    }
    targetEnd = index;
    if (targetEnd === targetStart) return null;
  }
  let cursor = index;
  while (cursor < length && /[ \t\n]/.test(body[cursor]!) && isVisible(cursor)) cursor++;
  if (
    cursor < length &&
    isVisible(cursor) &&
    (body[cursor] === '"' || body[cursor] === "'" || body[cursor] === '(')
  ) {
    const closer = body[cursor] === '(' ? ')' : body[cursor]!;
    cursor++;
    while (cursor < length) {
      if (body[cursor] === '\\' && cursor + 1 < length) {
        cursor += 2;
        continue;
      }
      if (!isVisible(cursor)) return null;
      if (body[cursor] === closer) break;
      cursor++;
    }
    if (cursor >= length || body[cursor] !== closer) return null;
    cursor++;
    while (cursor < length && /[ \t\n]/.test(body[cursor]!) && isVisible(cursor)) cursor++;
  }
  if (cursor >= length || !isVisible(cursor) || body[cursor] !== ')') return null;
  return {
    target: body.slice(targetStart, targetEnd),
    start: targetStart,
    end: targetEnd,
    closedAt: cursor + 1
  };
}

export function extractMarkdownReferences(body: string): MarkdownReference[] {
  const visible = masked(body);
  const refs: MarkdownReference[] = [];
  let i = 0;
  while (i < visible.length) {
    if (visible.startsWith('![[', i)) {
      const start = i + 3;
      const end = visible.indexOf(']]', start);
      if (end >= 0) {
        const cut = visible.slice(start, end).search(/[|#]/);
        const stop = cut < 0 ? end : start + cut;
        refs.push({
          kind: 'embed',
          target: body.slice(start, stop),
          start,
          end: stop,
          raw: body.slice(i, end + 2)
        });
        i = end + 2;
        continue;
      }
    }
    if (visible.startsWith('[[', i)) {
      const start = i + 2;
      const end = visible.indexOf(']]', start);
      if (end >= 0) {
        const cut = visible.slice(start, end).search(/[|#]/);
        const stop = cut < 0 ? end : start + cut;
        refs.push({
          kind: 'wikilink',
          target: body.slice(start, stop),
          start,
          end: stop,
          raw: body.slice(i, end + 2)
        });
        i = end + 2;
        continue;
      }
    }
    if (visible.startsWith('![', i)) {
      const labelClose = findClosingBracket(visible, i + 1);
      if (labelClose >= 0) {
        const after = visible[labelClose + 1];
        if (after === '[') {
          const refClose = visible.indexOf(']', labelClose + 2);
          if (refClose >= 0) {
            const label = body.slice(labelClose + 2, refClose) || body.slice(i + 2, labelClose);
            refs.push({
              kind: 'image_reference',
              target: label,
              start: labelClose + 2,
              end: refClose,
              raw: body.slice(i, refClose + 1)
            });
            i = refClose + 1;
            continue;
          }
        } else if (after === '(') {
          const destination = readInlineDestination(body, visible, labelClose + 1);
          if (destination) {
            refs.push({
              kind: 'image',
              target: destination.target,
              start: destination.start,
              end: destination.end,
              raw: body.slice(i, destination.closedAt)
            });
            i = destination.closedAt;
            continue;
          }
        }
      }
    }
    i++;
  }
  return refs;
}

interface MarkdownLink {
  target: string;
  start: number;
  end: number;
  raw: string;
}

function extractMarkdownLinks(body: string, visible: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  let i = 0;
  while (i < visible.length) {
    if (visible.startsWith('![[', i) || visible.startsWith('[[', i)) {
      const open = visible.startsWith('![[', i) ? i + 3 : i + 2;
      const end = visible.indexOf(']]', open);
      i = end >= 0 ? end + 2 : open;
      continue;
    }
    if (visible.startsWith('![', i)) {
      const labelClose = findClosingBracket(visible, i + 1);
      if (labelClose < 0) {
        i++;
        continue;
      }
      if (visible[labelClose + 1] === '(') {
        const destination = readInlineDestination(body, visible, labelClose + 1);
        if (destination) {
          i = destination.closedAt;
          continue;
        }
      } else if (visible[labelClose + 1] === '[') {
        const refClose = visible.indexOf(']', labelClose + 2);
        if (refClose >= 0) {
          i = refClose + 1;
          continue;
        }
      }
      i = labelClose + 1;
      continue;
    }
    if (visible[i] === '[') {
      const labelClose = findClosingBracket(visible, i);
      if (labelClose < 0) {
        i++;
        continue;
      }
      if (visible[labelClose + 1] === '(') {
        const destination = readInlineDestination(body, visible, labelClose + 1);
        if (destination) {
          links.push({
            target: destination.target,
            start: destination.start,
            end: destination.end,
            raw: body.slice(i, destination.closedAt)
          });
          i = destination.closedAt;
          continue;
        }
      }
      i = labelClose + 1;
      continue;
    }
    i++;
  }
  return links;
}
function hash(file: AssetFile): string {
  return Buffer.isBuffer(file) ? createHash('sha256').update(file).digest('hex') : file.sha256;
}
export function isImageFile(name: string, file: AssetFile): boolean {
  if (!Buffer.isBuffer(file) || file.length === 0 || file.length > IMAGE_ASSET_MAX_BYTES) {
    return false;
  }
  const ext = path.posix.extname(name).toLowerCase();
  if (ext === '.png')
    return (
      file.length >= 8 && file.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    );
  if (ext === '.jpg' || ext === '.jpeg')
    return file.length >= 3 && file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff;
  if (ext === '.gif')
    return file.length >= 6 && /^(GIF87a|GIF89a)$/.test(file.subarray(0, 6).toString('ascii'));
  if (ext === '.webp')
    return (
      file.length >= 12 &&
      file.toString('ascii', 0, 4) === 'RIFF' &&
      file.toString('ascii', 8, 12) === 'WEBP'
    );
  return false;
}
function suffix(dest: string): string {
  for (let i = 0; i < dest.length; i++) {
    if (dest[i] === '\\') {
      i++;
      continue;
    }
    if (dest[i] === '?' || dest[i] === '#') return dest.slice(i);
  }
  return '';
}
export function planMarkdownAssetMigration(
  params: AssetMigrationParams
): VaultImageLinkRewritePlan {
  const result: VaultImageLinkRewritePlan = {
    replacements: [],
    assetsToCopy: [],
    warnings: [],
    blockers: []
  };
  const noteName = path.posix.basename(params.sourceNoteRelPath);
  const allocated = new Map(
    Object.entries(params.existingTargetAssets).map(([p, f]) => [
      p,
      isImageFile(p, f) ? hash(f) : 'unverified'
    ])
  );
  const visible = masked(params.body);
  const definitions = new Map<string, Array<{ target: string; start: number; end: number }>>();
  const definition = /^ {0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))/gm;
  for (const match of visible.matchAll(definition)) {
    const rawLabel = match[1]!.trim();
    if (!rawLabel || rawLabel.startsWith('^')) continue;
    const label = rawLabel.replace(/\s+/g, ' ').toLowerCase();
    const target = match[2] ?? match[3]!;
    const start = match.index! + match[0].lastIndexOf(target);
    const list = definitions.get(label) ?? [];
    list.push({
      target: params.body.slice(start, start + target.length),
      start,
      end: start + target.length
    });
    definitions.set(label, list);
  }
  const processed = new Set<string>();
  for (let ref of extractMarkdownReferences(params.body)) {
    if (ref.kind === 'wikilink') continue;
    let referenceAmbiguous = false;
    if (ref.kind === 'image_reference') {
      const label = ref.target.trim().replace(/\s+/g, ' ').toLowerCase();
      if (processed.has(label)) continue;
      processed.add(label);
      const defs = definitions.get(label) ?? [];
      if (defs.length === 0) continue;
      const ordinary = [...visible.matchAll(/(?<!!)\[([^\]\n]+)\]\[([^\]\n]*)\]/g)].some(
        (m) => (m[2] || m[1] || '').trim().replace(/\s+/g, ' ').toLowerCase() === label
      );
      referenceAmbiguous =
        defs.length !== 1 ||
        ordinary ||
        new RegExp(
          `(?<!!)(?<!\\])\\[${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\](?![\\[:])`,
          'i'
        ).test(visible);
      const def = defs[0]!;
      ref = { ...ref, kind: 'image', ...def };
    }
    if (ref.kind === 'image' && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref.target)) continue;
    const resolve = (note: string) =>
      ref.kind === 'embed'
        ? resolveMarkdownRelativeTarget(note, encodeMarkdownLinkPath(ref.target))
        : resolveMarkdownRelativeTarget(note, ref.target);
    const source = resolve(params.sourceNoteRelPath);
    if (!source) {
      result.blockers.push(
        `图片引用越界：${noteName} 中的「${ref.target}」指向 Vault 外部或路径不安全`
      );
      continue;
    }
    const file = params.resolveExistingFile(source);
    if (!file) {
      const probe = params.probeExistingFile?.(source);
      if (probe?.kind === 'unsafe') {
        result.blockers.push(`图片引用不安全：${noteName} 中的「${ref.target}」${probe.reason}`);
        continue;
      }
      if (probe?.kind === 'present') {
        if (!source.startsWith('notes/')) {
          result.blockers.push(`图片引用越界：${noteName} 中的「${ref.target}」指向受管笔记外部`);
        } else {
          result.blockers.push(`图片引用不安全：${noteName} 中的「${ref.target}」不是可验证的图片`);
        }
        continue;
      }
      // A missing link (or literal `[x](y)` text) never blocks a note move:
      // leave the original text untouched and copy nothing.
      continue;
    }
    if (!source.startsWith('notes/')) {
      result.blockers.push(`图片引用越界：${noteName} 中的「${ref.target}」指向受管笔记外部`);
      continue;
    }
    if (!isImageFile(source, file)) {
      result.blockers.push(`图片引用不安全：${noteName} 中的「${ref.target}」不是可验证的图片`);
      continue;
    }
    if (resolve(params.targetNoteRelPath) === source) continue;
    if (referenceAmbiguous) {
      result.blockers.push(
        `图片引用无法改写：${noteName} 中的「${ref.target}」被多个引用共用，无法安全改写`
      );
      continue;
    }
    const digest = hash(file);
    const targetDir = path.posix.dirname(params.targetNoteRelPath);
    const assetDir = path.posix.join(targetDir === '.' ? '' : targetDir, 'assets');
    const original = Array.from(path.posix.basename(source), (ch) =>
      ch.charCodeAt(0) < 32 || ch === '\\' || ch === '/' ? '_' : ch
    ).join('');
    const ext = path.posix.extname(original);
    const stem = original.slice(0, original.length - ext.length) || 'asset';
    let target = path.posix.join(assetDir, original);
    let counter = 0;
    const inspectTarget = (rel: string): void => {
      if (!allocated.has(rel) && params.readExistingTargetAsset) {
        const existing = params.readExistingTargetAsset(rel);
        if (existing)
          allocated.set(rel, isImageFile(rel, existing) ? hash(existing) : 'unverified');
      }
    };
    inspectTarget(target);
    while (allocated.has(target) && allocated.get(target) !== digest) {
      target = path.posix.join(
        assetDir,
        `${stem}-${digest.slice(0, 8)}${counter ? `-${counter}` : ''}${ext}`
      );
      counter++;
      inspectTarget(target);
    }
    if (!allocated.has(target)) {
      allocated.set(target, digest);
      result.assetsToCopy.push({ sourceRelPath: source, targetRelPath: target });
    }
    const relative = path.posix.relative(targetDir, target);
    const text =
      ref.kind === 'embed' ? relative : encodeMarkdownLinkPath(relative) + suffix(ref.target);
    result.replacements.push({ start: ref.start, end: ref.end, text });
  }
  return result;
}
type ReferencePathProbe =
  { kind: 'missing' } | { kind: 'exists'; isFile: boolean } | { kind: 'unsafe'; reason: string };
function probeReferencePath(vaultRoot: string, relPath: string): ReferencePathProbe {
  let current = path.resolve(vaultRoot);
  let rootReal: string;
  try {
    if (fs.lstatSync(current).isSymbolicLink()) {
      return { kind: 'unsafe', reason: '无法安全检查该路径' };
    }
    rootReal = fs.realpathSync(current);
  } catch {
    return { kind: 'unsafe', reason: '无法安全检查该路径' };
  }
  const parts = relPath.split('/');
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      return { kind: 'unsafe', reason: '无法安全检查该路径' };
    }
    if (stat.isSymbolicLink()) return { kind: 'unsafe', reason: '指向符号链接' };
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) return { kind: 'missing' };
      continue;
    }
    if (!stat.isFile() && !stat.isDirectory()) return { kind: 'unsafe', reason: '不是普通文件' };
    let real: string;
    try {
      real = fs.realpathSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      return { kind: 'unsafe', reason: '无法安全检查该路径' };
    }
    if (!real.startsWith(rootReal + path.sep)) return { kind: 'unsafe', reason: '指向 Vault 外部' };
    return { kind: 'exists', isFile: stat.isFile() };
  }
  return { kind: 'missing' };
}
/** Classify a managed asset target without following symlinks or opening special files. */
export function probeVaultAssetTarget(vaultRoot: string, relPath: string): AssetTargetProbe {
  if (
    !relPath ||
    relPath.startsWith('/') ||
    relPath.includes('\\') ||
    relPath
      .split('/')
      .some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))
  ) {
    return { kind: 'unsafe', reason: '路径不安全' };
  }
  const probe = probeReferencePath(vaultRoot, relPath);
  if (probe.kind === 'missing') return { kind: 'missing' };
  if (probe.kind === 'unsafe') return probe;
  if (!probe.isFile) return { kind: 'unsafe', reason: '不是普通文件' };
  return { kind: 'present' };
}
/** Preflight a directory move. The caller must revalidate the filesystem before committing. */
export function planDirectoryMoveAudit(params: {
  vaultRoot: string;
  sourceDirRelPath: string;
  targetDirRelPath: string;
}): { blockers: string[]; warnings: string[] } {
  const result: { blockers: string[]; warnings: string[] } = { blockers: [], warnings: [] };
  const { vaultRoot, sourceDirRelPath: source, targetDirRelPath: target } = params;
  const valid = (p: string) =>
    p.startsWith('notes/') &&
    p
      .split('/')
      .every((part) => !!part && part !== '.' && part !== '..' && !part.startsWith('.')) &&
    !p.includes('\\');
  if (!valid(source) || !valid(target)) return { blockers: ['受管目录路径不合法'], warnings: [] };
  let count = 0;
  const safePath = (rel: string): string => {
    let current = path.resolve(vaultRoot);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Vault root is a symlink');
    const root = fs.realpathSync(current);
    for (const part of rel.split('/')) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Symlink: ${rel}`);
    }
    const real = fs.realpathSync(current);
    if (!real.startsWith(root + path.sep)) throw new Error(`Outside vault: ${rel}`);
    return current;
  };
  const auditReference = (
    noteRel: string,
    newNoteRel: string,
    raw: string,
    requireRegularFile: boolean
  ): void => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw)) return;
    const name = path.posix.basename(noteRel);
    const oldTarget = resolveMarkdownRelativeTarget(noteRel, raw);
    if (!oldTarget) {
      result.blockers.push(`相对引用越界：${name} 中的「${raw}」指向 Vault 外部或路径不安全`);
      return;
    }
    const probe = probeReferencePath(vaultRoot, oldTarget);
    if (probe.kind === 'missing') return;
    if (probe.kind === 'unsafe') {
      result.blockers.push(`相对引用不安全：${name} 中的「${raw}」${probe.reason}`);
      return;
    }
    if (!oldTarget.startsWith('notes/')) {
      result.blockers.push(`相对引用越界：${name} 中的「${raw}」指向受管笔记外部`);
      return;
    }
    if (requireRegularFile && !probe.isFile) {
      result.blockers.push(`相对引用不安全：${name} 中的「${raw}」不是普通文件`);
      return;
    }
    const newTarget = resolveMarkdownRelativeTarget(newNoteRel, raw);
    const insideMoved = oldTarget === source || oldTarget.startsWith(source + '/');
    const expected = insideMoved ? target + oldTarget.slice(source.length) : oldTarget;
    if (newTarget !== expected) {
      result.blockers.push(
        `跨目录引用失效：${name} 中的「${raw}」${
          insideMoved ? '移动后无法指向原文件' : '指向目录外部，移动后会失效'
        }`
      );
    }
  };
  const walk = (dir: string): void => {
    const abs = safePath(dir);
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (++count > 50000) throw new Error('Directory audit node limit exceeded');
      const rel = `${dir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        result.blockers.push(`目录包含符号链接：${rel}`);
        continue;
      }
      if (entry.isDirectory()) {
        walk(rel);
        continue;
      }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      const file = safePath(rel);
      // P1-04: bounded descriptor read (no stat-then-read-by-path window, no
      // FIFO blocking) with the same 10 MiB note budget.
      const read = readSafeRegularFile(file, {
        maxBytes: NOTE_READ_MAX_BYTES,
        root: params.vaultRoot,
        // Audit #06 P2-04 / Group A: `.md` is the only file type in this loop,
        // so a zero-byte blank note is readable (while symlink/regular checks
        // stay enforced by the shared descriptor reader).
        allowEmpty: true
      });
      if (!read.ok) {
        result.blockers.push(
          read.reason === 'too-large' ? `笔记超过大小限制：${rel}` : `无法读取笔记：${rel}`
        );
        continue;
      }
      const body = read.data.toString('utf8');
      const visible = masked(body);
      const refs = extractMarkdownReferences(body);
      const links = extractMarkdownLinks(body, visible);
      // CommonMark reference definitions only become links when a matching
      // `[label]: <target>` definition exists. Plain bracketed text such as
      // `[0:00]`, `[1:26]`, `[待证]`, `[1]`, `[注1]`, `[中字]` and footnotes
      // without a definition is literal text and must never block a move.
      const definitions = new Map<string, string>();
      for (const match of visible.matchAll(
        /^ {0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))/gm
      )) {
        const rawLabel = match[1]!.trim();
        // GFM/Obsidian footnotes (`[^1]: ...`) are not link reference definitions.
        if (!rawLabel || rawLabel.startsWith('^')) continue;
        const key = rawLabel.replace(/\s+/g, ' ').toLowerCase();
        // CommonMark uses the first matching definition for a label.
        if (!definitions.has(key)) definitions.set(key, match[2] ?? match[3]!);
      }
      const newRel = target + rel.slice(source.length);
      for (const ref of refs) {
        // Wikilinks resolve vault-wide by name and reference images are audited
        // through their definitions below.
        if (ref.kind === 'wikilink' || ref.kind === 'image_reference') continue;
        auditReference(
          rel,
          newRel,
          ref.kind === 'embed' ? encodeMarkdownLinkPath(ref.target) : ref.target,
          true
        );
      }
      for (const link of links) auditReference(rel, newRel, link.target, false);
      // Audit definition targets as well: a definition that resolves to an
      // existing external file would drift when the directory moves.
      for (const raw of definitions.values()) auditReference(rel, newRel, raw, false);
    }
  };
  try {
    walk(source);
  } catch (error) {
    result.blockers.push(`目录审计失败：${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
}
export function applyOffsetReplacements(
  body: string,
  replacements: VaultImageLinkRewritePlan['replacements']
): string {
  let result = body,
    limit = body.length;
  for (const r of [...replacements].sort((a, b) => b.start - a.start)) {
    if (
      !Number.isInteger(r.start) ||
      !Number.isInteger(r.end) ||
      r.start < 0 ||
      r.end < r.start ||
      r.end > limit
    )
      throw new Error('Invalid or overlapping replacements');
    result = result.slice(0, r.start) + r.text + result.slice(r.end);
    limit = r.start;
  }
  return result;
}
/** Frozen port cannot supply file existence or hashes, so its adapter fails closed. */
export const vaultAssetMigrator: VaultAssetMigratorPort = {
  resolveMarkdownRelativeTarget,
  applyOffsetReplacements,
  planMarkdownAssetMigration: ({ markdown, sourceRelPath, targetRelPath }) =>
    planMarkdownAssetMigration({
      body: markdown,
      sourceNoteRelPath: sourceRelPath,
      targetNoteRelPath: targetRelPath,
      resolveExistingFile: () => null,
      existingTargetAssets: {}
    })
};
