import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeDistillNote } from '../../entities/notes/distillNote';
import { discoverCourseAssets } from '../../entities/notes/noteAssets';
import { lintNoteDraft } from '../../entities/notes/noteLint';
import type {
  BeforeExclusiveNoteLink,
  NotesVault,
  NoteWriteResult
} from '../../entities/notes/notesVault';
import type { CardWithMeta, StudyStore } from '../../entities/store/studyStore';
import { formatClock } from '../../entities/vpm/pack';
import type { PackManifest } from '../../entities/vpm/types';
import type { StudyDeskSettings } from '../../shared/settings';
import type { AiDraftResult, DistillTask } from '../../shared/tasks';
import { hashVaultContent } from '../../entities/notes/notesVault';
import { isSameLessonUrl } from '../../shared/url';

export const AI_DRAFT_TIMEOUT_MS = 45_000;
const AI_DRAFT_PAGE_SIZE = 1000;
const AI_DRAFT_MAX_PAGES = 20;
const AI_DRAFT_MAX_CONTEXT_CHARS = 120_000;

export interface AiDraftVpmServiceLike {
  getManifest(pack?: unknown): PackManifest;
  listPacks?(): { packs: PackManifest[] };
  getTranscript(params: Record<string, unknown>): {
    segments?: Array<{ start?: number; end?: number; text?: string }>;
    next_offset?: number | null;
  };
}

export interface GenerateAiDraftInput {
  task: DistillTask;
  store: StudyStore;
  vpmService: AiDraftVpmServiceLike;
  notesVault: NotesVault;
  settings: StudyDeskSettings;
  onDraftSaved?: () => void | Promise<void>;
  /**
   * When provided (or when running inside `withPrivateDraftScope`), the draft
   * is written to this PRIVATE directory (`<storeRoot>/drafts/<taskId>.md`)
   * instead of the Vault. Publishing to the Vault requires an explicit
   * `publishAiDraftToVault` call from the user-facing confirm flow.
   */
  draftsDir?: string;
  /**
   * When true, resolves material strictly for `task.packId` and never falls back
   * to matching another pack by URL/course when `task.packId` is null.
   */
  strictPackBinding?: boolean;
  /** External ownership token recorded in the latest.json pointer (persisted after commit). */
  packIdOverride?: string | null;
  generationSeq?: number;
  /**
   * Defers advancing `<taskId>.latest.json` to the caller (used by service.ts so
   * it can re-verify taskId/packId/generationSeq AFTER LLM returns and BEFORE
   * advancing latest.json). The immutable snapshot is still written when private.
   */
  deferLatestPointer?: boolean;
}

interface PrivateDraftScope {
  draftsDir: string;
  deferLatestPointer?: boolean;
  packIdOverride?: string | null;
  generationSeq?: number;
}

const privateDraftScope = new AsyncLocalStorage<PrivateDraftScope>();

/** Runs `fn` so any nested `generateAiDraftForTask` writes to a private drafts dir. */
export function withPrivateDraftScope<T>(
  draftsDir: string,
  fn: () => Promise<T>,
  extras?: {
    deferLatestPointer?: boolean;
    packIdOverride?: string | null;
    generationSeq?: number;
  }
): Promise<T> {
  return privateDraftScope.run({ draftsDir, ...extras }, fn);
}

export function defaultDraftsDir(storeRoot: string): string {
  return path.join(storeRoot, 'drafts');
}

/** Deterministic private draft path: `<draftsDir>/<taskId>.md` (never inside the Vault). */
export function privateDraftFilePath(draftsDir: string, taskId: string): string {
  const safe = (taskId || 'task').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(draftsDir, `${safe}.md`);
}

/** SHA-256 over the normalized Markdown body (frontmatter excluded). */
export function draftHashForMarkdown(markdown: string): string {
  const body = stripDraftFrontmatter(markdown ?? '').trim();
  return crypto.createHash('sha256').update(body, 'utf8').digest('hex');
}

/** Immutable per-version snapshot path: `<draftsDir>/<taskId>-<hash12>.md`. */
export function privateDraftVersionPath(
  draftsDir: string,
  taskId: string,
  draftHash: string
): string {
  const safe = (taskId || 'task').replace(/[^a-zA-Z0-9._-]/g, '_');
  const hashPart = (draftHash || '').replace(/[^a-fA-F0-9]/g, '').slice(0, 12) || 'nohash';
  return path.join(draftsDir, `${safe}-${hashPart}.md`);
}

/** Latest-version pointer metadata: `<draftsDir>/<taskId>.latest.json`. */
export function privateDraftLatestMetaPath(draftsDir: string, taskId: string): string {
  const safe = (taskId || 'task').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(draftsDir, `${safe}.latest.json`);
}

export interface PrivateDraftPointer {
  version: 1;
  taskId: string;
  packId?: string | null;
  draftGenerationSeq?: number;
  materialVersion?: string;
  draftId?: string;
  draftHash: string;
  draftPath: string;
  model: string;
  createdAt: string;
}

export function readPrivateDraftPointer(
  draftsDir: string,
  taskId: string
): PrivateDraftPointer | null {
  try {
    const metaPath = privateDraftLatestMetaPath(draftsDir, taskId);
    if (!fs.existsSync(metaPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<PrivateDraftPointer>;
    if (parsed.version !== 1) return null;
    const draftHash = typeof parsed.draftHash === 'string' ? parsed.draftHash.trim() : '';
    const draftPath = typeof parsed.draftPath === 'string' ? parsed.draftPath.trim() : '';
    if (!draftHash || !draftPath) return null;
    const rawPackId = (parsed as { packId?: unknown }).packId;
    const rawSeq = (parsed as { draftGenerationSeq?: unknown }).draftGenerationSeq;
    return {
      version: 1,
      taskId: typeof parsed.taskId === 'string' ? parsed.taskId : taskId,
      ...(rawPackId === null || typeof rawPackId === 'string' ? { packId: rawPackId } : {}),
      ...(typeof rawSeq === 'number' && Number.isFinite(rawSeq) && rawSeq >= 0
        ? { draftGenerationSeq: rawSeq }
        : {}),
      ...(typeof parsed.materialVersion === 'string'
        ? { materialVersion: parsed.materialVersion }
        : {}),
      ...(typeof parsed.draftId === 'string' ? { draftId: parsed.draftId } : {}),
      draftHash,
      draftPath,
      model: typeof parsed.model === 'string' ? parsed.model : '',
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : ''
    };
  } catch {
    return null;
  }
}

export interface WritePrivateDraftVersionResult {
  draftHash: string;
  draftPath: string;
  latestMetaPath: string;
  createdAt: string;
  draftId?: string;
}

/**
 * Writes an immutable, content-addressed snapshot of the draft and advances
 * the latest-version pointer. Older snapshots are never overwritten (R5).
 */
export function writePrivateDraftVersion(input: {
  draftsDir: string;
  taskId: string;
  model: string;
  draftMarkdown: string;
  createdAt?: string;
  packId?: string | null;
  generationSeq?: number;
  materialVersion?: string;
  advanceLatest?: boolean;
}): WritePrivateDraftVersionResult {
  const body = stripDraftFrontmatter(input.draftMarkdown ?? '').trim();
  const draftHash = draftHashForMarkdown(body);
  const createdAt = input.createdAt ?? new Date().toISOString();
  fs.mkdirSync(input.draftsDir, { recursive: true });
  const markdown = composePrivateDraftMarkdown({
    taskId: input.taskId,
    model: input.model ?? '',
    generatedAt: createdAt,
    markdown: body,
    packId: input.packId,
    generationSeq: input.materialVersion ? input.generationSeq : undefined,
    materialVersion: input.materialVersion
  });
  const draftId = input.materialVersion ? hashVaultContent(markdown) : undefined;
  const draftPath = draftId
    ? boundDraftVersionPath(input.draftsDir, input.taskId, draftId)
    : privateDraftVersionPath(input.draftsDir, input.taskId, draftHash);
  if (
    !fs.existsSync(draftPath) ||
    (draftId && hashVaultContent(fs.readFileSync(draftPath)) !== draftId)
  ) {
    writePrivateDraftFileAtomically(draftPath, markdown);
  }
  const latestMetaPath = privateDraftLatestMetaPath(input.draftsDir, input.taskId);
  if (input.advanceLatest !== false) {
    writePrivateDraftLatestPointer({
      latestMetaPath,
      pointer: {
        version: 1,
        taskId: input.taskId,
        ...(input.packId !== undefined ? { packId: input.packId } : {}),
        ...(input.generationSeq !== undefined ? { draftGenerationSeq: input.generationSeq } : {}),
        ...(input.materialVersion ? { materialVersion: input.materialVersion, draftId } : {}),
        draftHash,
        draftPath,
        model: input.model ?? '',
        createdAt
      }
    });
  }
  return { draftHash, draftPath, latestMetaPath, createdAt, draftId };
}

/** Atomically writes `<taskId>.latest.json` via temp + fsync + rename. */
export function writePrivateDraftLatestPointer(input: {
  latestMetaPath: string;
  pointer: PrivateDraftPointer;
  isStillCurrent?: () => boolean;
}): void {
  if (input.isStillCurrent && !input.isStillCurrent()) {
    throw new Error('任务素材包或草稿代次已变化，未推进最新草稿指针');
  }
  writePrivateDraftFileAtomically(input.latestMetaPath, JSON.stringify(input.pointer, null, 2));
  if (input.isStillCurrent && !input.isStillCurrent()) {
    throw new Error('任务素材包或草稿代次在指针落盘后变化');
  }
}

export function boundDraftVersionPath(draftsDir: string, taskId: string, draftId: string): string {
  const safe = (taskId || 'task').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(draftsDir, `${safe}-${draftId}.md`);
}

function writePrivateDraftFileAtomically(destination: string, data: string): void {
  const dir = path.dirname(destination);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.${path.basename(destination)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, data, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, destination);
  } finally {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Best effort cleanup of an unpublished temp file.
    }
  }
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

export function composePrivateDraftMarkdown(input: {
  taskId: string;
  model: string;
  generatedAt: string;
  markdown: string;
  packId?: string | null;
  generationSeq?: number;
  materialVersion?: string;
}): string {
  const body = input.markdown.replace(/^\s*\n+/, '').trimEnd();
  return [
    '---',
    'studydesk: ai-draft',
    'organized_by: "ai-draft"',
    `task_id: ${yamlQuote(input.taskId)}`,
    ...(input.packId !== undefined ? [`pack_id: ${yamlQuote(input.packId ?? '')}`] : []),
    ...(input.materialVersion
      ? [
          `material_version: ${yamlQuote(input.materialVersion)}`,
          `draft_generation: ${input.generationSeq}`
        ]
      : []),
    `model: ${yamlQuote(input.model)}`,
    `generated_at: ${yamlQuote(input.generatedAt)}`,
    'status: "private-draft"',
    'published: false',
    '---',
    '',
    body,
    ''
  ].join('\n');
}

/** Strips the private draft frontmatter block, leaving the Markdown body only. */
export function stripDraftFrontmatter(markdown: string): string {
  return markdown
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '')
    .replace(/^\s*\n+/, '')
    .trimEnd();
}

interface TranscriptLine {
  start: number;
  text: string;
}

interface ManualNoteLine {
  time: number;
  text: string;
}

const SYSTEM_PROMPT = `你是 StudyDesk 的「AI 预整理」助手。根据已捕获的语音转写、笔记与素材说明，写一篇供用户核对的私有 Markdown 草稿。
用适合这段内容的结构讲清关键概念、条件、推导与实际例子。标题、列表、示例、公式、图表和回看位置按需使用。保留用户笔记里的要点。
素材是采样，转录可能有缺口；你只能使用输入实际提供的内容。遇到不确定、冲突与覆盖不足时，在影响到的知识旁标清 [待证] 或 [仅转录]，不要写成已核图或已证实。若需时间定位，请引用素材中实际给出的时刻。
只输出 Markdown 正文。`;

function chatCompletionsEndpoint(rawBaseUrl: string): string | null {
  const base = rawBaseUrl.trim().replace(/\/+$/, '');
  if (!base) return null;
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function redactSecret(text: string, secret: string): string {
  const key = secret.trim();
  return key ? text.split(key).join('[redacted]') : text;
}

function extractMessageContent(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  if (Array.isArray(record.choices) && record.choices.length > 0) {
    const first = record.choices[0];
    if (first && typeof first === 'object') {
      const choice = first as Record<string, unknown>;
      if (choice.message && typeof choice.message === 'object') {
        const content = (choice.message as Record<string, unknown>).content;
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
          return content
            .map((part) => {
              if (typeof part === 'string') return part;
              if (
                part &&
                typeof part === 'object' &&
                typeof (part as Record<string, unknown>).text === 'string'
              ) {
                return (part as Record<string, unknown>).text as string;
              }
              return '';
            })
            .join('');
        }
      }
      if (typeof choice.text === 'string') return choice.text;
    }
  }
  return typeof record.output_text === 'string' ? record.output_text : '';
}

function cleanDraftMarkdown(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
  if (/^```(?:markdown|md)?\s*\r?\n/i.test(text) && /\r?\n```\s*$/.test(text)) {
    text = text
      .replace(/^```(?:markdown|md)?\s*\r?\n/i, '')
      .replace(/\r?\n```\s*$/, '')
      .trim();
  }
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
}

function truncateContext(text: string, maxChars = AI_DRAFT_MAX_CONTEXT_CHARS): string {
  if (text.length <= maxChars) return text;
  const marker = '\n\n[素材过长，已截断；未包含部分请保留 [待证]]';
  return `${text.slice(0, Math.max(0, maxChars - marker.length)).trimEnd()}${marker}`;
}

function resolveManifest(
  task: DistillTask,
  vpmService: AiDraftVpmServiceLike,
  strictPackBinding = false
): PackManifest | null {
  try {
    if (task.packId) {
      const manifest = vpmService.getManifest(task.packId);
      // Never return a manifest for a different pack than requested.
      if (manifest && manifest.pack && manifest.pack !== task.packId) return null;
      return manifest ?? null;
    }
  } catch {
    if (strictPackBinding) return null;
    // Fall through to task-based matching.
  }
  if (strictPackBinding && !task.packId) return null;
  try {
    const packs = vpmService.listPacks?.().packs ?? [];
    const byUrl = packs.find(
      (pack) =>
        pack.capture.day === task.day &&
        Boolean(task.sourceUrl) &&
        isSameLessonUrl(pack.capture.course_url, task.sourceUrl)
    );
    if (byUrl) return byUrl;
    const byCourse = packs.find(
      (pack) =>
        pack.capture.day === task.day && Boolean(task.course) && pack.capture.course === task.course
    );
    if (byCourse) return byCourse;
    return packs.length === 1 ? (packs[0] ?? null) : null;
  } catch {
    return null;
  }
}

function collectTranscript(
  vpmService: AiDraftVpmServiceLike,
  packId: string
): { ok: true; lines: TranscriptLine[] } | { ok: false; error: string } {
  const lines: TranscriptLine[] = [];
  let offset = 0;
  try {
    for (let page = 0; page < AI_DRAFT_MAX_PAGES; page += 1) {
      const result = vpmService.getTranscript({
        pack: packId,
        offset,
        limit: AI_DRAFT_PAGE_SIZE
      });
      const segments = Array.isArray(result.segments) ? result.segments : [];
      for (const segment of segments) {
        const text = typeof segment.text === 'string' ? segment.text.trim() : '';
        if (!text) continue;
        lines.push({ start: Number(segment.start) || 0, text });
      }
      const next = result.next_offset;
      if (next === null || next === undefined || next <= offset) break;
      offset = next;
    }
  } catch (error) {
    return {
      ok: false,
      error: `读取任务转写失败：${error instanceof Error ? error.message : String(error)}`
    };
  }
  return { ok: true, lines };
}

function collectManualNotes(
  store: StudyStore,
  task: DistillTask,
  manifest: PackManifest | null,
  strictPack = false
): ManualNoteLine[] {
  let cards: CardWithMeta[];
  try {
    cards = store.listAllWithMeta();
  } catch {
    return [];
  }
  const byId = new Map(cards.map((card) => [card.id, card]));
  const packCards = manifest
    ? manifest.capture.card_ids
        .map((id) => byId.get(id))
        .filter((card): card is CardWithMeta => Boolean(card))
    : [];
  const scoped =
    packCards.length > 0
      ? packCards
      : strictPack
        ? task.packId
          ? cards.filter(
              (card) => (card as CardWithMeta & { packId?: string | null }).packId === task.packId
            )
          : []
        : cards.filter((card) => {
            if (card.day !== task.day) return false;
            if (task.sourceUrl && isSameLessonUrl(card.courseUrl, task.sourceUrl)) return true;
            return Boolean(task.course) && card.course === task.course;
          });
  return scoped
    .filter((card) => card.track !== 'distill')
    .map((card) => ({ time: card.anchorSeconds, text: card.note.trim() }))
    .filter((entry) => entry.text.length > 0)
    .sort((a, b) => a.time - b.time);
}

function buildUserPrompt(input: {
  task: DistillTask;
  manifest: PackManifest | null;
  foregroundNote: string;
  manualNotes: ManualNoteLine[];
  transcript: TranscriptLine[];
}): string {
  const { task, manifest, foregroundNote, manualNotes, transcript } = input;
  const sections: string[] = [];
  sections.push(
    [
      '# 任务信息',
      `- 标题：${task.title || '未命名任务'}`,
      `- 分类：${task.subject || '未填写'}`,
      `- 来源：${task.course || '未填写'}`,
      `- 标题：${task.lesson || '未填写'}`,
      `- 日期：${task.day || '未知'}`,
      `- 任务类型：${task.kind}`,
      task.coverageNote ? `- 覆盖说明：${task.coverageNote}` : ''
    ]
      .filter(Boolean)
      .join('\n')
  );
  if (manifest) {
    sections.push(
      `# Pack manifest（如实边界）\n${JSON.stringify(
        {
          pack: manifest.pack,
          video: manifest.video,
          video_url: manifest.video_url,
          duration_s: manifest.duration_s,
          state: manifest.state,
          state_reason: manifest.state_reason,
          counts: manifest.counts,
          asr: manifest.asr,
          coverage: manifest.coverage,
          limitations: manifest.limitations
        },
        null,
        2
      )}`
    );
  }
  sections.push(
    foregroundNote
      ? `# 用户笔记（foreground note，最高优先级）\n${foregroundNote}`
      : '# 用户笔记（foreground note）\n（无）'
  );
  if (manualNotes.length > 0) {
    sections.push(
      `# 手动卡片笔记\n${manualNotes
        .map((entry) => `- [${formatClock(entry.time)}] ${entry.text}`)
        .join('\n')}`
    );
  }
  sections.push(
    transcript.length > 0
      ? `# 已捕获转录（全部 ${transcript.length} 段）\n${transcript
          .map((line) => `[${formatClock(line.start)}] ${line.text}`)
          .join('\n')}`
      : '# 已捕获转录\n（无）'
  );
  return truncateContext(sections.join('\n\n'));
}

async function requestChatCompletion(
  config: { baseUrl: string; apiKey: string; model: string },
  userPrompt: string
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  const endpoint = chatCompletionsEndpoint(config.baseUrl);
  if (!endpoint) {
    return { ok: false, error: 'AI 模型 Base URL 必须是合法的 http/https 地址' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_DRAFT_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${config.apiKey.trim()}`
      },
      body: JSON.stringify({
        model: config.model.trim(),
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt }
        ],
        stream: false
      }),
      signal: controller.signal
    });
    const raw = await response.text();
    if (!response.ok) {
      const detail = redactSecret(raw, config.apiKey).replace(/\s+/g, ' ').trim().slice(0, 300);
      return {
        ok: false,
        error: `AI 模型请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`
      };
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'AI 模型返回的不是合法 JSON' };
    }
    const content = extractMessageContent(body);
    if (!content.trim()) return { ok: false, error: 'AI 模型返回了空内容' };
    return { ok: true, content };
  } catch (error) {
    const aborted =
      error instanceof Error &&
      (error.name === 'AbortError' || /abort|timed out/i.test(error.message));
    if (aborted) return { ok: false, error: 'AI 模型请求超时（45s）' };
    return {
      ok: false,
      error: `AI 模型请求失败：${redactSecret(
        error instanceof Error ? error.message : String(error),
        config.apiKey
      )}`
    };
  } finally {
    clearTimeout(timer);
  }
}

function isAiDraftFile(absPath: string): boolean {
  try {
    const content = fs.readFileSync(absPath, 'utf8');
    return /^organized_by:\s*"?ai-draft"?\s*$/m.test(content);
  } catch {
    return false;
  }
}

function writeAiDraftNote(
  notesVault: NotesVault,
  input: { subject: string; course: string; lesson: string; markdown: string }
): NoteWriteResult {
  const rawLesson = input.lesson.trim() || 'AI预整理';
  const suffixBase =
    rawLesson.length > 68 ? rawLesson.slice(0, 68).trimEnd() || 'AI预整理' : rawLesson;
  const candidates = [rawLesson, `${suffixBase}-AI预整理`];
  for (let index = 2; index <= 20; index += 1) {
    candidates.push(`${suffixBase}-AI预整理-${index}`);
  }
  for (const candidate of candidates) {
    const relPath = notesVault.noteRelPath(input.subject, input.course, candidate, 'other');
    const absPath = path.join(notesVault.root, ...relPath.split('/'));
    const exists = fs.existsSync(absPath);
    if (exists && !isAiDraftFile(absPath)) continue;
    const written = notesVault.writeNote({
      subject: input.subject,
      course: input.course,
      lesson: candidate,
      kind: 'other',
      body: input.markdown,
      organizedBy: 'ai-draft',
      sourceMaterial: 'StudyDesk AI 预整理草稿（基于已捕获素材，待人工核对）',
      overwrite: exists
    });
    if (written.ok) return written;
    if (!written.error?.startsWith('exists')) return written;
  }
  return { ok: false, error: '无法写入 AI 预整理草稿：目标路径均已被占用' };
}

export async function generateAiDraftForTask(input: GenerateAiDraftInput): Promise<AiDraftResult> {
  const { task, store, vpmService, notesVault, settings } = input;
  const taskId = task.id ?? '';
  const llm = settings.llm;
  if (!llm.enabled || !llm.baseUrl.trim() || !llm.apiKey.trim()) {
    return {
      ok: false,
      taskId,
      error:
        '未配置 OpenAI 兼容 AI 模型：请在「设置 → AI 模型与蒸馏」开启并填写，或继续通过外部 Agent MCP 整理'
    };
  }
  const model = llm.model.trim();
  if (!model) {
    return { ok: false, taskId, error: 'AI 模型名称不能为空，请在「设置 → AI 模型与蒸馏」填写' };
  }
  const strictPack = input.strictPackBinding === true;
  const manifest = resolveManifest(task, vpmService, strictPack);
  if (strictPack && task.packId && !manifest) {
    return {
      ok: false,
      taskId,
      error: `找不到任务绑定的素材包（${task.packId}），已拒绝跨素材包取材`
    };
  }
  if (strictPack && manifest?.pack && manifest.pack !== task.packId) {
    return { ok: false, taskId, error: '素材包内容与任务 packId 不匹配，已拒绝取材' };
  }
  let transcript: TranscriptLine[] = [];
  if (manifest) {
    const collected = collectTranscript(vpmService, manifest.pack);
    if (!collected.ok) return { ok: false, taskId, error: collected.error };
    transcript = collected.lines;
  }
  let fallbackNote = '';
  if (!manifest?.foreground_note?.markdown.trim()) {
    try {
      const lessonKey = manifest?.capture.course_url || task.sourceUrl;
      fallbackNote = lessonKey ? (store.getLessonNote(lessonKey)?.markdown ?? '') : '';
    } catch {
      fallbackNote = '';
    }
  }
  const foregroundNote = (manifest?.foreground_note?.markdown?.trim() || fallbackNote).trim();
  const manualNotes = collectManualNotes(store, task, manifest, strictPack);
  if (transcript.length === 0 && !foregroundNote) {
    return {
      ok: false,
      taskId,
      error: '该任务尚无可用转写或伴看笔记，请先完成转写或填写笔记'
    };
  }
  const userPrompt = buildUserPrompt({
    task,
    manifest,
    foregroundNote,
    manualNotes,
    transcript
  });
  const completion = await requestChatCompletion(
    { baseUrl: llm.baseUrl, apiKey: llm.apiKey, model },
    userPrompt
  );
  if (!completion.ok) return { ok: false, taskId, error: completion.error };
  const draftMarkdown = cleanDraftMarkdown(completion.content);
  if (!draftMarkdown) {
    return { ok: false, taskId, error: 'AI 模型返回了空内容' };
  }
  const privateDir = input.draftsDir ?? privateDraftScope.getStore()?.draftsDir;
  const scopeExtras = privateDraftScope.getStore();
  if (privateDir) {
    try {
      const deferLatest =
        input.deferLatestPointer === true || scopeExtras?.deferLatestPointer === true;
      const packId =
        input.packIdOverride !== undefined
          ? input.packIdOverride
          : scopeExtras?.packIdOverride !== undefined
            ? scopeExtras.packIdOverride
            : (task.packId ?? null);
      const generationSeq = input.generationSeq ?? scopeExtras?.generationSeq;
      const saved = deferLatest
        ? null
        : writePrivateDraftVersion({
            draftsDir: privateDir,
            taskId,
            model,
            draftMarkdown,
            ...(packId !== undefined ? { packId } : {}),
            ...(generationSeq !== undefined ? { generationSeq } : {})
          });
      try {
        await input.onDraftSaved?.();
      } catch {
        // Cache/KB refresh must never fail a saved draft.
      }
      return {
        ok: true,
        taskId,
        ...(saved ? { draftPath: saved.draftPath } : {}),
        draftHash: saved?.draftHash ?? draftHashForMarkdown(draftMarkdown),
        packId: packId ?? null,
        ...(generationSeq !== undefined ? { draftGenerationSeq: generationSeq } : {}),
        draftMarkdown,
        publishedToVault: false,
        requiresConfirm: true,
        model,
        chars: draftMarkdown.length
      };
    } catch (error) {
      return {
        ok: false,
        taskId,
        error: `写入私有 AI 草稿失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
  }
  const subject = (task.subject || '未分类').trim() || '未分类';
  const course = (task.course || manifest?.capture.course || '未命名课程').trim() || '未命名课程';
  const lesson = (task.lesson || task.title || '未命名讲次').trim() || '未命名讲次';
  const written = writeAiDraftNote(notesVault, {
    subject,
    course,
    lesson,
    markdown: draftMarkdown
  });
  if (!written.ok || !written.path) {
    return { ok: false, taskId, error: written.error ?? '写入 AI 预整理草稿失败' };
  }
  try {
    await input.onDraftSaved?.();
  } catch {
    // Cache/KB refresh must never fail a saved draft.
  }
  return {
    ok: true,
    taskId,
    relPath: written.path,
    absPath: path.join(notesVault.root, ...written.path.split('/')),
    model,
    chars: draftMarkdown.length
  };
}

export interface PrivateAiDraftReadResult {
  ok: boolean;
  taskId: string;
  draftPath?: string;
  draftHash?: string;
  draftMarkdown?: string;
  model?: string;
  chars?: number;
  error?: string;
}

function readPrivateDraftFile(
  draftPath: string,
  taskId: string,
  expectedDraftHash?: string
): PrivateAiDraftReadResult {
  const raw = fs.readFileSync(draftPath, 'utf8');
  const modelMatch = /^model:\s*"?(.*?)"?\s*$/m.exec(raw);
  const draftMarkdown = stripDraftFrontmatter(raw);
  // R5: always derive the version hash from the bytes actually on disk. Never
  // echo the pointer/expected hash back — an in-place edit (sync tool, manual
  // edit) must fail the comparison instead of being stamped as reviewed.
  const actualDraftHash = draftHashForMarkdown(draftMarkdown);
  const expected =
    typeof expectedDraftHash === 'string' ? expectedDraftHash.trim().toLowerCase() : '';
  if (expected && actualDraftHash !== expected) {
    return {
      ok: false,
      taskId,
      draftPath,
      draftHash: actualDraftHash,
      draftMarkdown,
      model: modelMatch?.[1],
      chars: draftMarkdown.length,
      error: 'AI 草稿快照内容与预览版本哈希不一致，可能已被外部修改，请重新预览后再确认发布'
    };
  }
  return {
    ok: true,
    taskId,
    draftPath,
    draftHash: actualDraftHash,
    draftMarkdown,
    model: modelMatch?.[1],
    chars: draftMarkdown.length
  };
}

/** Reads a bound snapshot only when its bytes, filename, body and metadata agree. */
export function readBoundPrivateDraft(
  draftsDir: string,
  pointer: PrivateDraftPointer
): string | null {
  const { draftId, materialVersion } = pointer;
  if (!draftId || !/^[a-f0-9]{64}$/.test(draftId) || !materialVersion) return null;
  const draftPath = boundDraftVersionPath(draftsDir, pointer.taskId, draftId);
  if (pointer.draftPath !== draftPath) return null;
  try {
    const bytes = fs.readFileSync(draftPath);
    if (hashVaultContent(bytes) !== draftId) return null;
    const raw = bytes.toString('utf8');
    const markdown = stripDraftFrontmatter(raw);
    if (!markdown || draftHashForMarkdown(markdown) !== pointer.draftHash) return null;
    const expected = composePrivateDraftMarkdown({
      taskId: pointer.taskId,
      packId: pointer.packId,
      generationSeq: pointer.draftGenerationSeq,
      materialVersion,
      model: pointer.model,
      generatedAt: pointer.createdAt,
      markdown
    });
    return raw === expected ? markdown : null;
  } catch {
    return null;
  }
}

/** Reads a specific immutable draft snapshot by its SHA-256 hash (R5). */
export function readPrivateAiDraftVersion(
  draftsDir: string,
  taskId: string,
  draftHash: string,
  expectedPackId?: string | null
): PrivateAiDraftReadResult {
  const id = (taskId ?? '').trim();
  const hash = (draftHash ?? '').trim().toLowerCase();
  if (!id) return { ok: false, taskId: '', error: '缺少任务 ID' };
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    return { ok: false, taskId: id, error: 'AI 草稿版本哈希不合法' };
  }
  const draftPath = privateDraftVersionPath(draftsDir, id, hash);
  try {
    if (!fs.existsSync(draftPath)) {
      return { ok: false, taskId: id, draftPath, error: '找不到该版本的 AI 草稿快照' };
    }
    const read = readPrivateDraftFile(draftPath, id, hash);
    if (read.ok && expectedPackId !== undefined) {
      // Verify frontmatter pack_id when present on newly written snapshots.
      try {
        const raw = fs.readFileSync(draftPath, 'utf8');
        const packLine = /^pack_id:\s*"?([^"\n]*)"?$/m.exec(raw);
        if (packLine) {
          const snapshotPack = (packLine[1] ?? '') || null;
          if (snapshotPack !== (expectedPackId ?? null)) {
            return {
              ...read,
              ok: false,
              error: 'AI 草稿快照绑定的素材包与当前任务不一致，请重新生成后再发布'
            };
          }
        }
      } catch {
        // readPrivateDraftFile already succeeded; frontmatter read race fails closed below.
      }
    }
    return read;
  } catch (error) {
    return {
      ok: false,
      taskId: id,
      draftPath,
      error: `读取私有 AI 草稿失败：${error instanceof Error ? error.message : String(error)}`
    };
  }
}

/**
 * Reads the latest private draft via `<draftsDir>/<taskId>.latest.json`
 * (falling back to legacy `<draftsDir>/<taskId>.md` for older drafts).
 */
export function readPrivateAiDraft(draftsDir: string, taskId: string): PrivateAiDraftReadResult {
  const id = (taskId ?? '').trim();
  if (!id) return { ok: false, taskId: '', error: '缺少任务 ID' };
  const pointer = readPrivateDraftPointer(draftsDir, id);
  if (pointer) {
    const candidates = [
      pointer.draftPath,
      privateDraftVersionPath(draftsDir, id, pointer.draftHash)
    ];
    for (const candidate of candidates) {
      try {
        if (!fs.existsSync(candidate)) continue;
        return readPrivateDraftFile(candidate, id, pointer.draftHash);
      } catch {
        // Try the next candidate / legacy path.
      }
    }
  }
  const draftPath = privateDraftFilePath(draftsDir, id);
  try {
    if (!fs.existsSync(draftPath)) {
      return {
        ok: false,
        taskId: id,
        draftPath: pointer?.draftPath ?? draftPath,
        error: '尚未生成 AI 预整理草稿'
      };
    }
    return readPrivateDraftFile(draftPath, id);
  } catch (error) {
    return {
      ok: false,
      taskId: id,
      draftPath,
      error: `读取私有 AI 草稿失败：${error instanceof Error ? error.message : String(error)}`
    };
  }
}

export interface PublishAiDraftToVaultInput {
  notesVault: NotesVault;
  task: Pick<DistillTask, 'id' | 'packId' | 'status' | 'subject' | 'course' | 'lesson' | 'title'>;
  draftMarkdown: string;
  model?: string;
  expectedPackId?: string | null;
}

/** Publishes the reviewed snapshot as this task's single finished note. */
export function publishAiDraftToVault(
  input: PublishAiDraftToVaultInput,
  beforeLink?: BeforeExclusiveNoteLink,
  afterLink?: BeforeExclusiveNoteLink
): AiDraftResult {
  const taskId = input.task.id;
  const body = stripDraftFrontmatter(input.draftMarkdown).trim();
  const subject = input.task.subject.trim() || '未分类';
  const course = input.task.course.trim() || '未命名课程';
  const lint = lintNoteDraft({
    kind: 'other',
    body,
    availableAssets: discoverCourseAssets(input.notesVault, subject, course)
  });
  if (!lint.ok) {
    return { ok: false, taskId, publishedToVault: false, error: lint.errors[0]!.message };
  }
  const written = writeDistillNote(
    input.notesVault,
    input.task,
    {
      subject,
      course,
      lesson: input.task.lesson.trim() || input.task.title.trim() || '未命名讲次',
      body,
      organizedBy: 'ai-draft',
      sourceMaterial: 'StudyDesk AI 预整理草稿（经用户确认发布）'
    },
    input.expectedPackId,
    beforeLink,
    afterLink
  );
  if (!written.ok || !written.path) {
    return {
      ok: false,
      taskId,
      conflict: written.conflict,
      existingRelPath: written.existingRelPath,
      publishedToVault: false,
      error: written.error ?? '写入 Vault 失败'
    };
  }
  let fileHash: string | undefined;
  try {
    fileHash = hashVaultContent(
      fs.readFileSync(
        written.path.startsWith('/')
          ? written.path
          : path.join(input.notesVault.root, ...written.path.split('/'))
      )
    );
  } catch {
    fileHash = undefined;
  }
  return {
    ok: true,
    taskId,
    relPath: written.path,
    absPath: path.join(input.notesVault.root, ...written.path.split('/')),
    publishedToVault: true,
    requiresConfirm: false,
    model: input.model,
    chars: body.length,
    ...(fileHash ? { fileHash } : {})
  };
}
