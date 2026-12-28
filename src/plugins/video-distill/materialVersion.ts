import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TaskStoreLike } from '../../core/contracts';
import { taskAudioChunkStoreOf, type TaskAudioChunkRecord } from '../../core/taskStore';
import { hashVaultContent } from '../../entities/notes/notesVault';
import type { CardWithMeta, StudyStore } from '../../entities/store/studyStore';
import { packIdFor } from '../../entities/vpm/pack';
import type { DistillTask } from '../../shared/tasks';
import { cardsForTask, isRealVisualCard } from './coverageBackfill';
import { isPathInsideRootCaseExact } from '../../shared/winPathCompat';

export const FRAME_BOUND_MATERIAL_PREFIX = 'frames-v2:';

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

type MaterialStoreLike = Pick<StudyStore, 'listAllWithMeta' | 'root' | 'resolveAsset'> &
  Partial<Pick<StudyStore, 'getLessonNote'>>;

function hasReadableBits(stat: fs.Stats | fs.BigIntStats): boolean {
  const mode = typeof stat.mode === 'bigint' ? Number(stat.mode) : stat.mode;
  return (mode & 0o444) !== 0;
}

function sameFrameStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/**
 * Shared material ledger (metadata, transcripts, audio chunks, lesson notes and
 * the sorted list of real visual frame paths). Mirrors draftMaterialLedger.
 */
function projectCardMaterialContent(card: CardWithMeta) {
  // Runtime transcription attempt status (transcriptStatus / transcriptError) is
  // intentionally excluded: a failed ASR retry (e.g. rejected invalid timestamps)
  // writes those fields without changing any actual source evidence.
  const content: Record<string, unknown> = { ...card };
  delete content.transcriptStatus;
  delete content.transcriptError;
  return content;
}

function projectAudioChunkMaterialContent(row: TaskAudioChunkRecord) {
  // Only durable media location/window and actual transcript text belong to
  // source material; status/error/updatedAt/asrProvider track retry attempts.
  return {
    id: row.id,
    taskId: row.taskId,
    cardId: row.cardId,
    chunkIndex: row.chunkIndex,
    chunkSeq: row.chunkSeq,
    audioRelPath: row.audioRelPath,
    startSec: row.startSec,
    endSec: row.endSec,
    playbackRate: row.playbackRate,
    segments: row.segments,
    source: row.source,
    createdAt: row.createdAt
  };
}

/**
 * Shared material ledger (source content only: transcripts, captions, card
 * metadata other than transient ASR attempt status, audio chunk media/segments,
 * lesson notes and the sorted list of real visual frame paths). Mirrors
 * draftMaterialLedger so draftMaterialVersion and publish recovery agree.
 */
export function buildTaskMaterialLedger(
  store: Pick<StudyStore, 'listAllWithMeta'> & Partial<Pick<StudyStore, 'getLessonNote'>>,
  tasks: TaskStoreLike,
  task: DistillTask
): { version: string; images: string[] } {
  const allCards = store.listAllWithMeta();
  const matching = new Map(cardsForTask(allCards, task).map((card) => [card.id, card]));
  for (const card of allCards) {
    if (
      task.packId &&
      !task.mediaKey &&
      packIdFor(card.day, card.course, card.courseUrl) === task.packId
    ) {
      matching.set(card.id, card);
    }
  }
  const cards = [...matching.values()].sort((a, b) => a.id.localeCompare(b.id));
  const owners = [
    ...new Set([task.id, ...cards.flatMap((card) => (card.taskId ? [card.taskId] : []))])
  ].sort();
  const chunkStore = taskAudioChunkStoreOf(tasks);
  const chunks = owners
    .flatMap((owner) => chunkStore?.listAudioChunks(owner) ?? [])
    .map((row) => projectAudioChunkMaterialContent(row));
  const lessonUrls = [...new Set([task.sourceUrl, ...cards.map((card) => card.courseUrl)])].sort();
  const lessonNotes = lessonUrls.map((url) => url && store.getLessonNote?.(url)?.markdown);
  const version = hashVaultContent(
    JSON.stringify([
      task.packId ?? null,
      task.kind,
      task.day,
      task.sourceUrl,
      task.localPath,
      task.vaultVideoSha256 ?? null,
      task.title,
      task.subject,
      task.course,
      task.lesson,
      task.durationSeconds,
      task.frameCount,
      task.segmentCount,
      task.audioChunkCount,
      cards.map((card) => projectCardMaterialContent(card)),
      chunks,
      lessonNotes
    ])
  );
  const images = [
    ...new Set(
      cards
        .filter((card) => isRealVisualCard(card) && typeof card.image === 'string')
        .map((card) => card.image.trim())
        .filter(Boolean)
    )
  ].sort();
  return { version, images };
}

function comparablePath(value: string): string {
  if (process.platform !== 'win32') return value;
  const unprefixed = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
  return path.win32.normalize(unprefixed).toLowerCase();
}

function strictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(comparablePath(root), comparablePath(candidate));
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
}

function assertFrameInsideRoot(store: MaterialStoreLike, image: string, rootReal: string): string {
  const rootLexical = path.resolve(store.root);
  const resolved = path.resolve(store.resolveAsset(image));
  if (!strictlyInside(rootLexical, resolved)) {
    throw new Error('相关画面文件不在素材库中');
  }
  const real = fs.realpathSync(resolved);
  if (!strictlyInside(rootReal, real)) {
    throw new Error('相关画面文件不在素材目录或为非法文件');
  }
  if (
    process.platform === 'win32' &&
    !isPathInsideRootCaseExact(rootReal, real, process.platform)
  ) {
    throw new Error('相关画面文件所在目录与素材根仅大小写相近，已拒绝');
  }
  return real;
}

/**
 * Open the verified real path, then prove the opened handle is still the file
 * we validated and that its ancestors did not change between lstat and open.
 */
function readFrameDigestSync(
  real: string,
  rootReal: string
): { stat: fs.BigIntStats; digest: string } {
  const before = fs.lstatSync(real, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) throw new Error('相关画面文件已发生变化');
  const rootBefore = fs.lstatSync(rootReal, { bigint: true });
  if (rootBefore.isSymbolicLink() || !rootBefore.isDirectory()) {
    throw new Error('素材目录已发生变化');
  }
  const fd = fs.openSync(real, fs.constants.O_RDONLY | NO_FOLLOW | NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.size === 0n ||
      !hasReadableBits(stat) ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.size !== before.size
    ) {
      throw new Error('相关画面文件缺失或不可读');
    }
    const rootAfter = fs.lstatSync(rootReal, { bigint: true });
    if (
      rootAfter.isSymbolicLink() ||
      !rootAfter.isDirectory() ||
      rootAfter.dev !== rootBefore.dev ||
      rootAfter.ino !== rootBefore.ino
    ) {
      throw new Error('素材目录在读取期间发生变化');
    }
    let ancestor = path.dirname(real);
    while (ancestor.length >= rootReal.length) {
      const stat = fs.lstatSync(ancestor, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error('画面文件祖先目录在读取期间发生变化');
      }
      if (ancestor === rootReal) break;
      ancestor = path.dirname(ancestor);
    }
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let size = 0n;
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      size += BigInt(bytesRead);
      if (size > stat.size) throw new Error('读取期间画面文件已变化');
    }
    if (size !== stat.size) throw new Error('读取期间画面文件已变化');
    return { stat, digest: hash.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Synchronous frame digest identities (strict): throws if any frame is missing,
 * escapes the store root, or changes while being read.
 */
export function computeFrameIdentitiesSync(
  store: MaterialStoreLike,
  images: string[]
): Array<[string, string]> {
  const identities: Array<[string, string]> = [];
  if (images.length === 0) return identities;
  const rootReal = fs.realpathSync(store.root);
  const realByImage = new Map<string, string>();
  for (const image of images) {
    realByImage.set(image, assertFrameInsideRoot(store, image, rootReal));
  }
  const digests = new Map<string, { stat: fs.BigIntStats; digest: string }>();
  for (const real of [...new Set(realByImage.values())].sort()) {
    digests.set(real, readFrameDigestSync(real, rootReal));
  }
  for (const image of images) {
    const real = realByImage.get(image)!;
    const entry = digests.get(real)!;
    if (!sameFrameStat(entry.stat, fs.statSync(real, { bigint: true }))) {
      throw new Error('读取期间画面文件已变化');
    }
    identities.push([image, entry.digest]);
  }
  return identities;
}

/**
 * Synchronous frame-bound draft material fingerprint. For unreadable/missing
 * frames it still produces a deterministic fingerprint (recording the failure
 * per image) so publish recovery never mistakes missing/corrupt frames for
 * unchanged material. Healthy files match `service.draftMaterialVersion`.
 */
export function computeFrameBoundMaterialVersionSync(
  store: MaterialStoreLike,
  tasks: TaskStoreLike,
  task: DistillTask
): string {
  const ledger = buildTaskMaterialLedger(store, tasks, task);
  let identities: Array<[string, string]>;
  try {
    identities = computeFrameIdentitiesSync(store, ledger.images);
  } catch {
    identities = ledger.images.map((image) => {
      try {
        const rootReal = fs.realpathSync(store.root);
        const real = assertFrameInsideRoot(store, image, rootReal);
        return [image, readFrameDigestSync(real, rootReal).digest] as [string, string];
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code ?? 'UNREADABLE';
        return [image, `unavailable:${code}`] as [string, string];
      }
    });
  }
  return (
    FRAME_BOUND_MATERIAL_PREFIX + hashVaultContent(JSON.stringify([ledger.version, identities]))
  );
}

/**
 * Independent source-material fingerprint for publish receipts when no live
 * service hook is available. Includes actual frame bytes (frames-v2) so an
 * in-place same-path frame replacement is treated as material updated while
 * regenerating a private draft on unchanged material keeps it unchanged.
 */
export function computeTaskMaterialVersion(
  store: Pick<StudyStore, 'listAllWithMeta' | 'root' | 'resolveAsset'> &
    Partial<Pick<StudyStore, 'getLessonNote'>>,
  tasks: TaskStoreLike,
  task: DistillTask
): string {
  const frameBound = computeFrameBoundMaterialVersionSync(store, tasks, task);
  return frameBound.slice(FRAME_BOUND_MATERIAL_PREFIX.length);
}
