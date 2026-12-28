import fs from 'node:fs';
import { NotesVault } from '../notes/notesVault';
import type { TranscriptSegment } from '../transcript/segment';
import type { CardRecord } from '../card/model';
import type { CardWithMeta, StudyStore } from './studyStore';
import { canonicalizeLessonUrl, isSameLessonUrl } from '../../shared/url';
import { mapCardTranscriptTimes, resolveCardPackId } from '../vpm/pack';

export interface MaterialCard {
  id: string;
  created: string;
  source: 'webview' | 'extension';
  anchor: string;
  anchorSeconds: number;
  note: string;
  course: string;
  courseUrl: string;
  /** Video-timeline seconds when the window start is known (captions are already absolute). */
  transcript: TranscriptSegment[];
  captions: string[];
  /** Audio-window start on the lesson timeline; null when legacy data did not record it. */
  audioWindowStart: number | null;
  audioWindowStartKnown: boolean;
  audioDurationSeconds: number | null;
  timebase: string;
  timebaseEstimated: boolean;
  image: {
    /** Path relative to the material pack root. */
    path: string;
    pixels: { width: number; height: number } | null;
    rect: { width: number; height: number };
  };
  audio: string | null;
}

export interface MaterialLessonSummary {
  course: string;
  courseUrl: string;
  packId: string;
  cardCount: number;
  cardIds: string[];
}

export interface MaterialScope {
  kind: 'all_day' | 'course' | 'pack';
  courseUrl: string | null;
  packId: string | null;
}

export interface SessionMaterial {
  schema: 'studydesk-material-v1';
  day: string;
  subject: string;
  course: string;
  lesson: string;
  exportedAt: string;
  noteTargets: { note: string };
  vault: { root: string; notesDir: string };
  counts: { cards: number };
  cards: MaterialCard[];
  /** All distinct lessons captured on this day (used for explicit export scoping, M12). */
  dayLessons: MaterialLessonSummary[];
  scope: MaterialScope;
  /** User's foreground Markdown note for this lesson, when one exists. */
  foregroundNote?: string;
}

export function pngPixelSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  if (buffer.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** Groups one learning day's cards into distinct lessons (course + canonical URL). */
export function groupDayLessons(
  store: StudyStore,
  day: string,
  options: { resolveTaskPackId?: (taskId: string) => string | null | undefined } = {}
): MaterialLessonSummary[] {
  const groups = new Map<string, MaterialLessonSummary>();
  for (const card of store.listDay(day)) {
    const canonicalUrl = card.courseUrl.trim()
      ? canonicalizeLessonUrl(card.courseUrl)
      : card.courseUrl;
    const packId = resolveCardPackId({ ...card, courseUrl: canonicalUrl }, options);
    const existing = groups.get(packId);
    if (existing) {
      existing.cardCount += 1;
      existing.cardIds.push(card.id);
    } else {
      groups.set(packId, {
        course: card.course,
        courseUrl: canonicalUrl,
        packId,
        cardCount: 1,
        cardIds: [card.id]
      });
    }
  }
  return Array.from(groups.values()).sort(
    (a, b) =>
      a.course.localeCompare(b.course) ||
      a.courseUrl.localeCompare(b.courseUrl) ||
      a.packId.localeCompare(b.packId)
  );
}

function cardWithMetaFor(store: StudyStore, card: CardRecord): CardWithMeta {
  const meta =
    typeof store.readCardWithMeta === 'function' ? store.readCardWithMeta(card.id) : null;
  if (meta) return { ...card, ...meta };
  return {
    ...card,
    durationSeconds: null,
    audioWindowStart: null,
    audioDurationSeconds: null,
    transcriptSource: null
  };
}

export function buildSessionMaterial(input: {
  store: StudyStore;
  vaultRoot: string;
  day: string;
  subject: string;
  course: string;
  lesson: string;
  /** Optional lesson URL filter: only include cards from this canonical lesson. */
  courseUrl?: string;
  /** Optional explicit VPM pack ID filter (M12). */
  packId?: string;
  /** Optional taskId → authoritative packId resolver for task-level packs. */
  resolveTaskPackId?: (taskId: string) => string | null | undefined;
  /** Optional scope label recorded in session.json (M12). */
  scope?: MaterialScope;
  now?: Date;
}): SessionMaterial {
  const notes = new NotesVault(input.vaultRoot);
  const courseUrl = input.courseUrl?.trim() ?? '';
  const packIdFilter = input.packId?.trim() ?? '';
  const packOptions = input.resolveTaskPackId ? { resolveTaskPackId: input.resolveTaskPackId } : {};
  const dayLessons = groupDayLessons(input.store, input.day, packOptions);
  const cards = input.store.listDay(input.day).filter((card) => {
    if (packIdFilter) {
      return resolveCardPackId(card, packOptions) === packIdFilter;
    }
    return !courseUrl || isSameLessonUrl(card.courseUrl, courseUrl);
  });
  const lessonNote =
    courseUrl && typeof input.store.getLessonNote === 'function'
      ? input.store.getLessonNote(courseUrl)
      : null;
  const materialCards: MaterialCard[] = cards.map((card) => {
    let pixels: { width: number; height: number } | null = null;
    try {
      pixels = pngPixelSize(fs.readFileSync(input.store.resolveAsset(card.image)));
    } catch {
      pixels = null;
    }
    const timeline = mapCardTranscriptTimes(cardWithMetaFor(input.store, card));
    const transcript: TranscriptSegment[] = timeline.segments.map((segment) => ({
      time: segment.time,
      text: segment.text,
      ...(segment.timeEstimated ? { timeEstimated: true } : {})
    }));
    return {
      id: card.id,
      created: card.created,
      source: card.source,
      anchor: card.anchor,
      anchorSeconds: card.anchorSeconds,
      note: card.note,
      course: card.course,
      courseUrl: card.courseUrl,
      transcript,
      captions: card.captions,
      audioWindowStart: timeline.audioWindowStart,
      audioWindowStartKnown: timeline.audioWindowStartKnown,
      audioDurationSeconds: timeline.audioDurationSeconds,
      timebase: timeline.timebase,
      timebaseEstimated: timeline.timebaseEstimated,
      image: {
        path: card.image,
        pixels,
        rect: { width: card.width, height: card.height }
      },
      audio: card.audio
    };
  });
  const noteTargets = { note: '' };
  try {
    if (input.subject.trim() && input.course.trim() && input.lesson.trim()) {
      noteTargets.note = notes.noteRelPath(input.subject, input.course, input.lesson, 'other');
    }
  } catch {
    // Invalid labels have no suggested target.
  }
  const resolvedScope: MaterialScope =
    input.scope ??
    (packIdFilter
      ? { kind: 'pack', courseUrl: courseUrl || null, packId: packIdFilter }
      : courseUrl
        ? { kind: 'course', courseUrl, packId: null }
        : { kind: 'all_day', courseUrl: null, packId: null });
  const material: SessionMaterial = {
    schema: 'studydesk-material-v1',
    day: input.day,
    subject: input.subject,
    course: input.course,
    lesson: input.lesson,
    exportedAt: (input.now ?? new Date()).toISOString(),
    noteTargets,
    vault: { root: notes.root, notesDir: notes.notesDir },
    counts: { cards: materialCards.length },
    cards: materialCards,
    dayLessons,
    scope: resolvedScope
  };
  if (lessonNote && lessonNote.markdown.trim().length > 0) {
    material.foregroundNote = lessonNote.markdown;
  }
  return material;
}
