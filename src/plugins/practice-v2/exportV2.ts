import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AttemptTimelineEntryV2,
  EvidenceResolutionV2,
  ExportSheetPreviewModelV2,
  ExportSheetPreviewQuestionV2,
  ExportSheetPreviewV2,
  ExportSheetV2Input,
  ExportSheetV2Result,
  ExportSheetWarningV2,
  ExportSheetFormatV2,
  ExportSheetTemplateV2,
  ExportWhitespaceV2,
  PrivateImageAssetV2,
  QuestionRecord,
  RootCauseV2
} from '../../shared/practiceV2';
import {
  PracticeV2ErrorCode,
  ROOT_CAUSE_LABELS_V2,
  type PreviewSheetV2Input
} from '../../shared/practiceV2';
import {
  PracticeV2DomainError,
  assertKnownKeys,
  assertRecord,
  domainError,
  isRecord,
  sha256Hex
} from './validationV2';

export const PRACTICE_V2_EXPORT_LIMITS = {
  maxQuestions: 100,
  maxAssetBytes: 64 * 1024 * 1024,
  maxHtmlBytes: 80 * 1024 * 1024,
  maxPdfBytes: 64 * 1024 * 1024,
  maxTitleLength: 200
} as const;

const TEMPLATES: readonly ExportSheetTemplateV2[] = ['blank', 'split', 'review'];
const FORMATS: readonly ExportSheetFormatV2[] = ['markdown', 'pdf'];
const WHITESPACES: readonly ExportWhitespaceV2[] = ['compact', 'medium', 'generous'];
const EXPORT_ID_PATTERN = /^exp_[0-9a-f]{32}$/;

export interface ExportSheetQuestionSourceV2 {
  question: QuestionRecord;
  evidence: EvidenceResolutionV2;
  assets: PrivateImageAssetV2[];
  timeline: AttemptTimelineEntryV2[];
}

export interface ExportSheetSnapshotV2 {
  title: string;
  sourceKind: 'paper' | 'questions';
  createdAt: string;
  questions: ExportSheetQuestionSourceV2[];
}

export interface ExportSheetDepsV2 {
  userDataDir: string;
  readVerifiedAsset(relPath: string): Buffer;
  pdfPrinter?: PdfPrinterV2 | null;
}

export interface PdfPrinterV2 {
  printToPdf(html: string, outputPath: string): Promise<Buffer | void>;
}

export interface ExportSheetAssetV2 {
  fileName: string;
  bytes: Buffer;
  sha256: string;
  questionNumbers: number[];
}

export interface ExportSheetQuestionModelV2 {
  number: number;
  stem: string;
  type: QuestionRecord['type'];
  options: string[];
  answer: string | null;
  analysis: string | null;
  sourceFootnote: string | null;
  rootCauses: RootCauseV2[];
  imageFileNames: string[];
  imageDataUris: string[];
  answerImageFileNames: string[];
  answerImageDataUris: string[];
  attemptLines: string[];
  reflectionLines: string[];
}

export interface ExportSheetModelV2 {
  snapshotId: string;
  title: string;
  template: ExportSheetTemplateV2;
  format: ExportSheetFormatV2;
  whitespace: ExportWhitespaceV2;
  includeSourceFootnotes: boolean;
  includeRootCauses: boolean;
  includeReflections: boolean;
  createdAt: string;
  questions: ExportSheetQuestionModelV2[];
  assets: ExportSheetAssetV2[];
  warnings: ExportSheetWarningV2[];
}

export interface PreparedExportSheetV2 {
  model: ExportSheetModelV2;
  preview: ExportSheetPreviewV2;
  markdown: string;
  printHtml: string;
}

function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function stripControlCharacters(value: string): string {
  const normalized = value.replace(/\r\n?/g, '\n');
  let output = '';
  for (const char of normalized) {
    const code = char.charCodeAt(0);
    if ((code < 32 && code !== 9 && code !== 10) || code === 127) continue;
    output += char;
  }
  return output;
}

export function escapeMarkdownTextV2(value: string): string {
  const cleaned = stripControlCharacters(value);
  return cleaned
    .replace(/\\/g, '\\\\')
    .replace(/([`*_[\]<>#|~$()])/g, '\\$1')
    .replace(/:\/\//g, '\\:\\/\\/')
    .replace(/^(\s*)([-+!])(?=\s)/gm, '$1\\$2')
    .replace(/^(\s*)(\d+)([.)])(?=\s)/gm, '$1$2\\$3');
}

export function escapeHtmlV2(value: string): string {
  return stripControlCharacters(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function splitParagraphs(value: string): string[] {
  const cleaned = stripControlCharacters(value).trim();
  if (!cleaned) return [];
  return cleaned
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

function markdownParagraphs(value: string): string {
  return splitParagraphs(value)
    .map((paragraph) =>
      paragraph
        .split('\n')
        .map((line) => escapeMarkdownTextV2(line))
        .join('  \n')
    )
    .join('\n\n');
}

function htmlParagraphs(value: string): string {
  return splitParagraphs(value)
    .map((paragraph) => `<p>${escapeHtmlV2(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

function safeSourceFootnote(evidence: EvidenceResolutionV2): string | null {
  if (evidence.status === 'missing' || evidence.status === 'unknown') return null;
  const label = evidence.displayLabel.trim();
  const detail = evidence.displayDetail.trim();
  if (!label && !detail) return null;
  return [label, detail].filter(Boolean).join(' · ');
}

function formatSeconds(value: number): string {
  const total = Math.max(0, Math.floor(value));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(
    2,
    '0'
  )}`;
}

function attemptLines(timeline: AttemptTimelineEntryV2[]): string[] {
  const lines: string[] = [];
  for (const entry of timeline) {
    const attempt = entry.attempt;
    const original =
      attempt.isCorrect === null ? '未判分' : attempt.isCorrect ? '原判正确' : '原判错误';
    const effective =
      attempt.effectiveCorrect === null
        ? '未判分'
        : attempt.effectiveCorrect
          ? '当前正确'
          : '当前错误';
    const grade = entry.reflection ? `自评 ${entry.reflection.recallGrade}/4` : '无自评';
    lines.push(
      `${formatLocalDateTime(attempt.createdAt)} · ${original} · ${effective} · ${grade} · ${formatSeconds(
        attempt.activeSeconds
      )}`
    );
    if (entry.corrections.length > 0) {
      for (const correction of entry.corrections) {
        lines.push(
          `改判 ${formatLocalDateTime(correction.createdAt)} · ${
            correction.newCorrect ? '改为正确' : '改为错误'
          } · ${correction.reason}`
        );
      }
    }
  }
  return lines;
}

function reflectionLines(timeline: AttemptTimelineEntryV2[], includeRootCauses: boolean): string[] {
  const lines: string[] = [];
  for (const entry of timeline) {
    if (!entry.reflection) continue;
    if (includeRootCauses && entry.reflection.rootCauses.length > 0) {
      lines.push(
        `错因：${entry.reflection.rootCauses
          .map((cause) => ROOT_CAUSE_LABELS_V2[cause])
          .join('、')}`
      );
    }
    if (entry.reflection.reflectionNote.trim()) {
      lines.push(`复盘：${entry.reflection.reflectionNote.trim()}`);
    }
  }
  return lines;
}

function normalizeWhitespace(value: unknown): ExportWhitespaceV2 {
  if (value === undefined || value === null) return 'medium';
  if (typeof value !== 'string' || !WHITESPACES.includes(value as ExportWhitespaceV2)) {
    throw domainError(
      PracticeV2ErrorCode.INVALID_INPUT,
      'whitespace must be compact, medium or generous'
    );
  }
  return value as ExportWhitespaceV2;
}

function normalizeTemplate(value: unknown): ExportSheetTemplateV2 {
  if (typeof value !== 'string' || !TEMPLATES.includes(value as ExportSheetTemplateV2)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'template must be blank, split or review');
  }
  return value as ExportSheetTemplateV2;
}

function normalizeFormat(value: unknown, fallback: ExportSheetFormatV2): ExportSheetFormatV2 {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !FORMATS.includes(value as ExportSheetFormatV2)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'format must be markdown or pdf');
  }
  return value as ExportSheetFormatV2;
}

function normalizeTitle(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'title must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (trimmed.length > PRACTICE_V2_EXPORT_LIMITS.maxTitleLength) {
    throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, 'title is too long');
  }
  return trimmed;
}

function normalizeOptions(input: PreviewSheetV2Input | ExportSheetV2Input): {
  template: ExportSheetTemplateV2;
  format: ExportSheetFormatV2;
  whitespace: ExportWhitespaceV2;
  includeSourceFootnotes: boolean;
  includeRootCauses: boolean;
  includeReflections: boolean;
  title: string | null;
  expectedSnapshotId: string | null;
} {
  if (!isRecord(input)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'export input must be an object');
  }
  const template = normalizeTemplate(input.template);
  const fallbackFormat: ExportSheetFormatV2 = 'markdown';
  const format = normalizeFormat(input.format, fallbackFormat);
  const blank = template === 'blank';
  const includeSourceFootnotes = blank ? false : input.includeSourceFootnotes === true;
  const includeRootCauses = blank ? false : input.includeRootCauses === true;
  const includeReflections = blank ? false : input.includeReflections === true;
  if (
    !blank &&
    input.includeSourceFootnotes !== undefined &&
    typeof input.includeSourceFootnotes !== 'boolean'
  ) {
    throw domainError(
      PracticeV2ErrorCode.INVALID_INPUT,
      'includeSourceFootnotes must be a boolean'
    );
  }
  if (
    !blank &&
    input.includeRootCauses !== undefined &&
    typeof input.includeRootCauses !== 'boolean'
  ) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'includeRootCauses must be a boolean');
  }
  if (
    !blank &&
    input.includeReflections !== undefined &&
    typeof input.includeReflections !== 'boolean'
  ) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'includeReflections must be a boolean');
  }
  if (
    input.expectedSnapshotId !== undefined &&
    input.expectedSnapshotId !== null &&
    typeof input.expectedSnapshotId !== 'string'
  ) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'expectedSnapshotId must be a string');
  }
  return {
    template,
    format,
    whitespace: normalizeWhitespace(input.whitespace),
    includeSourceFootnotes,
    includeRootCauses,
    includeReflections,
    title:
      input.title === undefined || input.title === null ? null : normalizeTitle(input.title, ''),
    expectedSnapshotId: input.expectedSnapshotId ?? null
  };
}

function validateSnapshot(snapshot: ExportSheetSnapshotV2): void {
  if (!snapshot || typeof snapshot !== 'object') {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'export snapshot is missing');
  }
  if (!Array.isArray(snapshot.questions) || snapshot.questions.length === 0) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'export needs at least one question');
  }
  const seen = new Set<string>();
  if (snapshot.questions.length > PRACTICE_V2_EXPORT_LIMITS.maxQuestions) {
    throw domainError(
      PracticeV2ErrorCode.LIMIT_EXCEEDED,
      `one export batch may contain at most ${PRACTICE_V2_EXPORT_LIMITS.maxQuestions} questions`
    );
  }
  for (const entry of snapshot.questions) {
    if (!entry.question || typeof entry.question.stem !== 'string') {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'export snapshot question is invalid');
    }
    if (!entry.question.id || seen.has(entry.question.id)) {
      throw domainError(
        PracticeV2ErrorCode.INVALID_INPUT,
        'export snapshot contains a duplicate question'
      );
    }
    seen.add(entry.question.id);
    if (
      !Array.isArray(entry.question.options) ||
      !Array.isArray(entry.assets) ||
      !Array.isArray(entry.timeline)
    ) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'export snapshot question is invalid');
    }
  }
}

function snapshotIdentity(
  snapshot: ExportSheetSnapshotV2,
  options: ReturnType<typeof normalizeOptions>
): string {
  const payload = {
    title: options.title ?? snapshot.title,
    template: options.template,
    format: options.format,
    whitespace: options.whitespace,
    includeSourceFootnotes: options.includeSourceFootnotes,
    includeRootCauses: options.includeRootCauses,
    includeReflections: options.includeReflections,
    questions: snapshot.questions.map((entry) => ({
      id: entry.question.id,
      revision: entry.question.revision,
      stem: entry.question.stem,
      answer: options.template === 'blank' ? null : entry.question.answer,
      analysis: options.template === 'blank' ? null : entry.question.analysis,
      options: entry.question.options,
      imageRelPath: entry.question.imageRelPath,
      evidence:
        options.template === 'blank' || !options.includeSourceFootnotes
          ? null
          : {
              source: entry.evidence.source,
              evidenceRevision: entry.evidence.evidenceRevision,
              displayLabel: entry.evidence.displayLabel,
              displayDetail: entry.evidence.displayDetail,
              status: entry.evidence.status
            },
      assets: entry.assets.map((asset) => ({
        assetId: asset.assetId,
        sha256: asset.sha256,
        slot: asset.slot
      })),
      timeline: options.template === 'blank' ? [] : entry.timeline
    }))
  };
  return `snap_${sha256Hex(JSON.stringify(payload)).slice(0, 32)}`;
}

function chooseAssetsForEntry(
  entry: ExportSheetQuestionSourceV2,
  template: ExportSheetTemplateV2
): PrivateImageAssetV2[] {
  if (template === 'blank') {
    return entry.assets.filter((asset) => asset.slot === 'stem');
  }
  return [...entry.assets];
}

function buildQuestionModel(
  entry: ExportSheetQuestionSourceV2,
  number: number,
  template: ExportSheetTemplateV2,
  includeSourceFootnotes: boolean,
  includeRootCauses: boolean,
  includeReflections: boolean,
  assetsByRelPath: Map<string, ExportSheetAssetV2>,
  warnings: ExportSheetWarningV2[]
): ExportSheetQuestionModelV2 {
  const blank = template === 'blank';
  const promptImages: ExportSheetAssetV2[] = [];
  const answerImages: ExportSheetAssetV2[] = [];
  const usedRelPaths = new Set<string>();
  for (const asset of chooseAssetsForEntry(entry, template)) {
    if (usedRelPaths.has(asset.relPath)) continue;
    const prepared = assetsByRelPath.get(asset.relPath);
    if (!prepared) continue;
    usedRelPaths.add(asset.relPath);
    if (!prepared.questionNumbers.includes(number)) prepared.questionNumbers.push(number);
    if (asset.slot === 'stem') {
      promptImages.push(prepared);
    } else {
      answerImages.push(prepared);
    }
  }
  if (!entry.question.stem.trim() && promptImages.length === 0) {
    throw domainError(
      PracticeV2ErrorCode.QUESTION_UNAVAILABLE,
      `question ${number} has no renderable stem or image`
    );
  }
  if (!blank && entry.question.imageRelPath && promptImages.length === 0) {
    warnings.push({
      code: 'unverified_image',
      message: `第 ${number} 题引用了未验证的旧版图片，已从导出中省略。`,
      questionNumbers: [number]
    });
  }
  const rootCauses =
    !blank && includeRootCauses
      ? entry.timeline.flatMap((timeline) => timeline.reflection?.rootCauses ?? [])
      : [];
  return {
    number,
    stem: entry.question.stem,
    type: entry.question.type,
    options: [...entry.question.options],
    answer: blank ? null : entry.question.answer,
    analysis: blank ? null : entry.question.analysis,
    sourceFootnote: !blank && includeSourceFootnotes ? safeSourceFootnote(entry.evidence) : null,
    rootCauses: [...new Set(rootCauses)],
    imageFileNames: promptImages.map((asset) => asset.fileName),
    imageDataUris: promptImages.map(
      (asset) => `data:image/png;base64,${asset.bytes.toString('base64')}`
    ),
    answerImageFileNames: blank ? [] : answerImages.map((asset) => asset.fileName),
    answerImageDataUris: blank
      ? []
      : answerImages.map((asset) => `data:image/png;base64,${asset.bytes.toString('base64')}`),
    attemptLines: blank ? [] : attemptLines(entry.timeline),
    reflectionLines:
      blank || !includeReflections ? [] : reflectionLines(entry.timeline, includeRootCauses)
  };
}

function optionLabel(index: number): string {
  return String.fromCharCode(65 + (index % 26));
}

function markdownImage(fileName: string): string {
  return `![题图](./assets/${fileName})`;
}

function renderMarkdown(model: ExportSheetModelV2): string {
  const lines: string[] = [];
  lines.push(`# ${escapeMarkdownTextV2(model.title)}`);
  lines.push('');
  lines.push(
    `> 共 ${model.questions.length} 题 · ${formatLocalDateTime(model.createdAt)} · ${
      model.template === 'blank'
        ? '空白复练'
        : model.template === 'split'
          ? '题干与答案分页'
          : '完整复盘'
    }`
  );
  lines.push('');
  if (model.template === 'blank') {
    lines.push('先独立作答，本页不包含答案、解析、错因与暗示性来源脚注。');
    lines.push('');
  }
  if (model.template === 'split') {
    lines.push('## 题目');
    lines.push('');
  }
  for (const question of model.questions) {
    lines.push(`## ${question.number}. ${escapeMarkdownTextV2(question.stem)}`);
    lines.push('');
    const context = [question.type];
    lines.push(`_${context.join(' · ')}_`);
    if (question.sourceFootnote) {
      lines.push('');
      lines.push(`_来源：${escapeMarkdownTextV2(question.sourceFootnote)}_`);
    }
    if (question.imageFileNames.length > 0) {
      lines.push('');
      for (const fileName of question.imageFileNames) {
        lines.push(markdownImage(fileName));
        lines.push('');
      }
    }
    if (question.options.length > 0) {
      lines.push('');
      question.options.forEach((option, index) => {
        lines.push(`- ${optionLabel(index)}. ${escapeMarkdownTextV2(option)}`);
      });
    }
    lines.push('');
    if (question.type === 'essay') {
      const blanks = model.whitespace === 'generous' ? 4 : model.whitespace === 'compact' ? 1 : 2;
      for (let index = 0; index < blanks; index += 1) {
        lines.push('____________________________________________________________');
        lines.push('');
      }
    } else if (question.type === 'blank') {
      lines.push('**作答：** ______________________________');
    } else {
      lines.push('**作答：** ______');
    }
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  if (model.template === 'split') {
    lines.push('---');
    lines.push('');
    lines.push('## 答案与解析');
    lines.push('');
  }
  if (model.template !== 'blank') {
    for (const question of model.questions) {
      if (model.template === 'review') {
        lines.push(`## ${question.number}. ${escapeMarkdownTextV2(question.stem)}`);
        lines.push('');
      } else {
        lines.push(`### ${question.number}`);
        lines.push('');
      }
      if (question.answerImageFileNames.length > 0) {
        for (const fileName of question.answerImageFileNames) {
          lines.push(markdownImage(fileName));
          lines.push('');
        }
      }
      if (model.template === 'split') {
        lines.push(`**答案：** ${markdownParagraphs(question.answer ?? '') || '（未填写）'}`);
        lines.push('');
        lines.push(`**解析：** ${markdownParagraphs(question.analysis ?? '') || '（未填写解析）'}`);
      } else {
        const answer = question.answer ?? '';
        lines.push(`**答案：** ${markdownParagraphs(answer) || '（未填写）'}`);
        lines.push('');
        lines.push(`**解析：** ${markdownParagraphs(question.analysis ?? '') || '（未填写解析）'}`);
        if (question.rootCauses.length > 0) {
          lines.push('');
          lines.push(
            `**错因：** ${question.rootCauses
              .map((cause) => ROOT_CAUSE_LABELS_V2[cause])
              .join('、')}`
          );
        }
        if (question.attemptLines.length > 0) {
          lines.push('');
          lines.push('**作答历史：**');
          for (const line of question.attemptLines) {
            lines.push(`- ${escapeMarkdownTextV2(line)}`);
          }
        }
        if (question.reflectionLines.length > 0) {
          lines.push('');
          for (const line of question.reflectionLines) {
            lines.push(escapeMarkdownTextV2(line));
            lines.push('');
          }
        }
      }
      lines.push('');
      lines.push('---');
      lines.push('');
    }
  }
  if (model.warnings.length > 0) {
    lines.push('## 导出提示');
    lines.push('');
    for (const warning of model.warnings) {
      lines.push(`- ${escapeMarkdownTextV2(warning.message)}`);
    }
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function htmlOptions(question: ExportSheetQuestionModelV2): string {
  if (question.options.length === 0) return '';
  return `<ol class="options" type="A">${question.options
    .map((option) => `<li>${escapeHtmlV2(option)}</li>`)
    .join('')}</ol>`;
}

function htmlImages(question: ExportSheetQuestionModelV2, which: 'prompt' | 'answer'): string {
  const uris = which === 'prompt' ? question.imageDataUris : question.answerImageDataUris;
  return uris
    .map(
      (dataUri, index) =>
        `<figure><img src="${dataUri}" alt="第 ${question.number} 题图 ${index + 1}"></figure>`
    )
    .join('');
}

function htmlWriteSpace(whitespace: ExportWhitespaceV2): string {
  if (whitespace === 'compact') return '<div class="write-space compact"></div>';
  if (whitespace === 'generous') {
    return '<div class="write-space generous"></div><div class="write-space generous"></div>';
  }
  return '<div class="write-space"></div>';
}

function renderPrintHtml(model: ExportSheetModelV2): string {
  const title = escapeHtmlV2(model.title);
  const style = `
    @page { size: A4; margin: 16mm; }
    * { box-sizing: border-box; }
    body { margin: 0; color: #1f2933; font: 14px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif; background: #fff; }
    main { max-width: 178mm; margin: 0 auto; }
    h1 { font-size: 24px; line-height: 1.25; margin: 0 0 10px; }
    h2 { font-size: 17px; line-height: 1.35; margin: 0 0 10px; break-inside: avoid; }
    .meta { color: #667085; font-size: 12px; margin: 0 0 18px; }
    .question { break-inside: avoid; border-top: 1px solid #dfe3e8; padding: 18px 0; }
    .question:first-of-type { border-top: 0; }
    .stem { white-space: pre-wrap; overflow-wrap: anywhere; }
    .stem p { margin: 0 0 8px; }
    .source { color: #667085; font-size: 12px; margin-top: 7px; }
    .options { margin: 10px 0 0; padding-left: 24px; }
    .options li { margin: 4px 0; overflow-wrap: anywhere; }
    figure { margin: 12px 0; break-inside: avoid; }
    figure img { display: block; max-width: 100%; height: auto; max-height: 150mm; object-fit: contain; }
    .write-space { min-height: 28mm; border-bottom: 1px solid #cfd5dc; margin: 14px 0 18px; }
    .write-space.compact { min-height: 16mm; }
    .write-space.generous { min-height: 44mm; }
    .answer { margin: 14px 0 0; padding: 12px 14px; background: #f8fafc; border: 1px solid #e4e8ed; }
    .answer h3 { font-size: 13px; margin: 0 0 6px; }
    .answer p, .reflection p { margin: 0 0 8px; overflow-wrap: anywhere; }
    .reflection { margin-top: 12px; color: #475467; font-size: 12px; }
    .timeline { margin: 8px 0 0; padding-left: 20px; font-size: 12px; }
    .page-break { break-after: page; page-break-after: always; height: 0; }
    .warnings { margin-top: 20px; border-top: 1px solid #dfe3e8; padding-top: 14px; font-size: 12px; color: #667085; }
    @media print { body { print-color-adjust: exact; -webkit-print-color-adjust: exact; } .question { break-inside: avoid; page-break-inside: avoid; } }
  `;
  const lines: string[] = [];
  lines.push('<!doctype html>');
  lines.push('<html lang="zh-CN"><head><meta charset="utf-8">');
  lines.push(
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'\">"
  );
  lines.push('<meta name="viewport" content="width=device-width,initial-scale=1">');
  lines.push(`<title>${title}</title>`);
  lines.push(`<style>${style}</style>`);
  lines.push('</head><body><main>');
  lines.push(`<h1>${title}</h1>`);
  lines.push(
    `<p class="meta">共 ${model.questions.length} 题 · ${escapeHtmlV2(
      formatLocalDateTime(model.createdAt)
    )} · ${model.template === 'blank' ? '空白复练' : model.template === 'split' ? '题干与答案分页' : '完整复盘'}</p>`
  );
  const questionHtml = (
    question: ExportSheetQuestionModelV2,
    reveal: boolean,
    includeReviewDetail = true
  ): string => {
    const parts: string[] = [];
    parts.push('<section class="question">');
    parts.push(`<h2>${question.number}. ${escapeHtmlV2(question.stem)}</h2>`);
    parts.push(`<div class="stem">${htmlParagraphs(question.stem)}</div>`);
    const source = question.sourceFootnote;
    if (source) {
      parts.push(`<div class="source">来源：${escapeHtmlV2(source)}</div>`);
    }
    parts.push(htmlImages(question, 'prompt'));
    parts.push(htmlOptions(question));
    if (!reveal) {
      parts.push(htmlWriteSpace(model.whitespace));
    } else if (question.answer !== null) {
      parts.push('<div class="answer">');
      parts.push('<h3>答案</h3>');
      parts.push(htmlImages(question, 'answer'));
      parts.push(htmlParagraphs(question.answer) || '<p>（未填写）</p>');
      parts.push('<h3>解析</h3>');
      parts.push(htmlParagraphs(question.analysis ?? '') || '<p>（未填写解析）</p>');
      parts.push('</div>');
      if (includeReviewDetail && question.rootCauses.length > 0) {
        parts.push(
          `<div class="reflection"><p>错因：${escapeHtmlV2(
            question.rootCauses.map((cause) => ROOT_CAUSE_LABELS_V2[cause]).join('、')
          )}</p></div>`
        );
      }
      if (includeReviewDetail && question.attemptLines.length > 0) {
        parts.push('<div class="reflection"><p>作答历史</p><ul class="timeline">');
        for (const line of question.attemptLines) {
          parts.push(`<li>${escapeHtmlV2(line)}</li>`);
        }
        parts.push('</ul></div>');
      }
      if (includeReviewDetail && question.reflectionLines.length > 0) {
        parts.push('<div class="reflection">');
        for (const line of question.reflectionLines) {
          parts.push(`<p>${escapeHtmlV2(line)}</p>`);
        }
        parts.push('</div>');
      }
    }
    parts.push('</section>');
    return parts.join('');
  };

  const reveal = model.template !== 'blank';
  if (model.template === 'split') {
    for (const question of model.questions) {
      lines.push(questionHtml(question, false));
      lines.push(htmlWriteSpace(model.whitespace));
    }
    lines.push('<div class="page-break"></div>');
    for (const question of model.questions) {
      lines.push(questionHtml(question, true, false));
    }
  } else {
    for (const question of model.questions) {
      lines.push(questionHtml(question, reveal));
    }
  }
  if (model.warnings.length > 0) {
    lines.push('<section class="warnings"><strong>导出提示</strong><ul>');
    for (const warning of model.warnings) {
      lines.push(`<li>${escapeHtmlV2(warning.message)}</li>`);
    }
    lines.push('</ul></section>');
  }
  lines.push('</main></body></html>');
  return lines.join('\n');
}

function buildPreviewQuestion(question: ExportSheetQuestionModelV2): ExportSheetPreviewQuestionV2 {
  return {
    number: question.number,
    type: question.type,
    stem: question.stem,
    options: [...question.options],
    answer: question.answer,
    analysis: question.analysis,
    sourceFootnote: question.sourceFootnote,
    rootCauses: [...question.rootCauses],
    attemptLines: [...question.attemptLines],
    reflectionLines: [...question.reflectionLines],
    promptImageCount: question.imageFileNames.length,
    answerImageCount: question.answerImageFileNames.length
  };
}

function buildPreviewModel(model: ExportSheetModelV2): ExportSheetPreviewModelV2 {
  return {
    title: model.title,
    template: model.template,
    whitespace: model.whitespace,
    includeSourceFootnotes: model.includeSourceFootnotes,
    includeRootCauses: model.includeRootCauses,
    includeReflections: model.includeReflections,
    createdAt: model.createdAt,
    questions: model.questions.map(buildPreviewQuestion)
  };
}

function validateExportSourceShape(input: unknown): {
  source: { kind: 'paper'; paperId: string } | { kind: 'questions'; questionIds: string[] };
} {
  if (!isRecord(input)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'export input must be an object');
  }
  const rawSource = input.source;
  if (!isRecord(rawSource)) {
    throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'source must be an object');
  }
  if (rawSource.kind === 'paper') {
    assertKnownKeys(rawSource, ['kind', 'paperId'], 'source');
    if (typeof rawSource.paperId !== 'string' || !rawSource.paperId.trim()) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'source.paperId is required');
    }
    return { source: { kind: 'paper', paperId: rawSource.paperId.trim() } };
  }
  if (rawSource.kind === 'questions') {
    assertKnownKeys(rawSource, ['kind', 'questionIds'], 'source');
    if (!Array.isArray(rawSource.questionIds)) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'source.questionIds must be an array');
    }
    if (rawSource.questionIds.length === 0) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'source.questionIds must not be empty');
    }
    if (rawSource.questionIds.length > PRACTICE_V2_EXPORT_LIMITS.maxQuestions) {
      throw domainError(
        PracticeV2ErrorCode.LIMIT_EXCEEDED,
        `one export batch may contain at most ${PRACTICE_V2_EXPORT_LIMITS.maxQuestions} questions`
      );
    }
    const flat: string[] = [];
    const seen = new Set<string>();
    for (const item of rawSource.questionIds) {
      if (typeof item !== 'string' || !item.trim()) {
        throw domainError(
          PracticeV2ErrorCode.INVALID_INPUT,
          'source.questionIds must contain non-empty strings'
        );
      }
      const id = item.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      flat.push(id);
    }
    if (flat.length === 0) {
      throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'source.questionIds must not be empty');
    }
    return { source: { kind: 'questions', questionIds: flat } };
  }
  throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'source.kind must be paper or questions');
}

export function validateExportSheetSourceInput(input: unknown): {
  source: { kind: 'paper'; paperId: string } | { kind: 'questions'; questionIds: string[] };
  options: ReturnType<typeof normalizeOptions>;
} {
  const record = assertRecord(input, 'export');
  const allowedKeys = [
    'source',
    'template',
    'format',
    'whitespace',
    'includeSourceFootnotes',
    'includeRootCauses',
    'includeReflections',
    'expectedSnapshotId',
    'title'
  ];
  assertKnownKeys(record, allowedKeys, 'export');
  const shape = validateExportSourceShape(input);
  const options = normalizeOptions(input as PreviewSheetV2Input);
  return { source: shape.source, options };
}

export class PracticeV2Exporter {
  private readonly canonicalUserDataDir: string;
  private readonly deps: ExportSheetDepsV2;

  constructor(deps: ExportSheetDepsV2) {
    this.deps = deps;
    this.canonicalUserDataDir = fs.realpathSync(path.resolve(deps.userDataDir));
  }

  private lstatSafe(targetPath: string): fs.Stats | null {
    try {
      return fs.lstatSync(targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private ensurePrivateDir(segments: readonly string[]): string {
    let current = this.canonicalUserDataDir;
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..' || segment.includes('/')) {
        throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'unsafe export path segment');
      }
      current = path.join(current, segment);
      if (!current.startsWith(`${this.canonicalUserDataDir}${path.sep}`)) {
        throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'export path escaped userData');
      }
      let stat = this.lstatSafe(current);
      if (!stat) {
        try {
          fs.mkdirSync(current, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        stat = this.lstatSafe(current);
      }
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        throw domainError(
          PracticeV2ErrorCode.INVALID_INPUT,
          'export directory contains a symbolic link or non-directory'
        );
      }
      if (fs.realpathSync(current) !== current) {
        throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'unsafe export directory');
      }
    }
    return current;
  }

  private exportsRoot(): string {
    return this.ensurePrivateDir(['exports', 'practice-v2']);
  }

  private static writeFile0600(filePath: string, data: Buffer | string): void {
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const fd = fs.openSync(
      filePath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
      0o600
    );
    try {
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(filePath, 0o600);
  }

  private static removeTree(targetPath: string): void {
    try {
      const stat = fs.lstatSync(targetPath);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(targetPath);
        return;
      }
      fs.rmSync(targetPath, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }

  prepare(
    input: PreviewSheetV2Input | ExportSheetV2Input,
    snapshot: ExportSheetSnapshotV2
  ): PreparedExportSheetV2 {
    validateSnapshot(snapshot);
    const options = normalizeOptions(input);
    const warnings: ExportSheetWarningV2[] = [];
    const bySha = new Map<string, ExportSheetAssetV2>();
    const byRelPath = new Map<string, ExportSheetAssetV2>();
    let assetCount = 0;
    let totalAssetBytes = 0;

    const missingByRelPath = new Map<string, number[]>();
    for (const [entryIndex, entry] of snapshot.questions.entries()) {
      for (const asset of chooseAssetsForEntry(entry, options.template)) {
        if (byRelPath.has(asset.relPath) || missingByRelPath.has(asset.relPath)) continue;
        let bytes: Buffer;
        try {
          bytes = this.deps.readVerifiedAsset(asset.relPath);
        } catch (error) {
          const isMissing =
            error instanceof PracticeV2DomainError &&
            error.code === PracticeV2ErrorCode.UNSAFE_ASSET &&
            error.details?.reason === 'missing-asset';
          if (!isMissing) throw error;
          const numbers = missingByRelPath.get(asset.relPath) ?? [];
          numbers.push(entryIndex + 1);
          missingByRelPath.set(asset.relPath, numbers);
          continue;
        }
        if (bytes.length > 64 * 1024 * 1024) {
          throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, 'single asset is too large');
        }
        const digest = sha256Hex(bytes);
        if (digest !== asset.sha256) {
          throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'verified image checksum changed', {
            assetId: asset.assetId
          });
        }
        let prepared = bySha.get(digest);
        if (!prepared) {
          assetCount += 1;
          totalAssetBytes += bytes.length;
          if (totalAssetBytes > PRACTICE_V2_EXPORT_LIMITS.maxAssetBytes) {
            throw domainError(
              PracticeV2ErrorCode.LIMIT_EXCEEDED,
              'total export image size exceeds the limit'
            );
          }
          const fileName = `image-${String(assetCount).padStart(3, '0')}.png`;
          prepared = { fileName, bytes, sha256: digest, questionNumbers: [] };
          bySha.set(digest, prepared);
        }
        byRelPath.set(asset.relPath, prepared);
      }
      const uniqueRels = new Set(entry.assets.map((asset) => asset.relPath));
      let knownBytes = 0;
      for (const relPath of uniqueRels) {
        knownBytes += byRelPath.get(relPath)?.bytes.length ?? 0;
      }
      if (knownBytes > PRACTICE_V2_EXPORT_LIMITS.maxAssetBytes) {
        throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, 'export assets exceed the limit');
      }
    }
    for (const numbers of missingByRelPath.values()) {
      const uniqueNumbers = [...new Set(numbers)].sort((a, b) => a - b);
      warnings.push({
        code: 'missing_image',
        message: `第 ${uniqueNumbers.join('、')} 题的已验证图片不可读，已从导出中省略。`,
        questionNumbers: uniqueNumbers
      });
    }

    const questions: ExportSheetQuestionModelV2[] = snapshot.questions.map((entry, index) =>
      buildQuestionModel(
        entry,
        index + 1,
        options.template,
        options.includeSourceFootnotes,
        options.includeRootCauses,
        options.includeReflections,
        byRelPath,
        warnings
      )
    );
    const assets = [...bySha.values()];
    const snapshotId = snapshotIdentity(snapshot, options);
    if (options.expectedSnapshotId && options.expectedSnapshotId !== snapshotId) {
      throw domainError(
        PracticeV2ErrorCode.STALE_VERSION,
        'export snapshot has changed; refresh the preview'
      );
    }
    const model: ExportSheetModelV2 = {
      snapshotId,
      title: normalizeTitle(options.title, snapshot.title),
      template: options.template,
      format: options.format,
      whitespace: options.whitespace,
      includeSourceFootnotes: options.includeSourceFootnotes,
      includeRootCauses: options.includeRootCauses,
      includeReflections: options.includeReflections,
      createdAt: snapshot.createdAt,
      questions,
      assets,
      warnings
    };
    const markdown = renderMarkdown(model);
    const printHtml = renderPrintHtml(model);
    if (Buffer.byteLength(printHtml, 'utf8') > PRACTICE_V2_EXPORT_LIMITS.maxHtmlBytes) {
      throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, 'print HTML is too large');
    }
    const preview: ExportSheetPreviewV2 = {
      snapshotId,
      template: model.template,
      title: model.title,
      questionCount: model.questions.length,
      assetCount: model.assets.length,
      totalAssetBytes: model.assets.reduce((sum, asset) => sum + asset.bytes.length, 0),
      markdown,
      printHtml,
      warnings: model.warnings,
      previewModel: buildPreviewModel(model)
    };
    return { model, preview, markdown, printHtml };
  }

  async write(
    prepared: PreparedExportSheetV2
  ): Promise<Omit<ExportSheetV2Result, keyof ExportSheetPreviewV2 | 'snapshotId'>> {
    const root = this.exportsRoot();
    const exportId = `exp_${randomBytes(16).toString('hex')}`;
    const stagingDir = path.join(root, `.staging_${exportId}`);
    const finalDir = path.join(root, exportId);
    fs.mkdirSync(stagingDir, { mode: 0o700 });
    try {
      const assetsDir = path.join(stagingDir, 'assets');
      if (prepared.model.assets.length > 0) {
        fs.mkdirSync(assetsDir, { mode: 0o700 });
      }
      for (const asset of prepared.model.assets) {
        const copied = Buffer.from(asset.bytes);
        if (copied.length !== asset.bytes.length || sha256Hex(copied) !== asset.sha256) {
          throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'asset changed before export write');
        }
        PracticeV2Exporter.writeFile0600(path.join(assetsDir, asset.fileName), copied);
      }
      const markdownBytes = Buffer.from(prepared.markdown, 'utf8');
      const htmlBytes = Buffer.from(prepared.printHtml, 'utf8');
      if (
        markdownBytes.length > PRACTICE_V2_EXPORT_LIMITS.maxHtmlBytes ||
        htmlBytes.length > PRACTICE_V2_EXPORT_LIMITS.maxHtmlBytes
      ) {
        throw domainError(PracticeV2ErrorCode.LIMIT_EXCEEDED, 'export document is too large');
      }
      const markdownPath = path.join(stagingDir, 'sheet.md');
      const htmlPath = path.join(stagingDir, 'sheet.html');
      PracticeV2Exporter.writeFile0600(markdownPath, markdownBytes);
      PracticeV2Exporter.writeFile0600(htmlPath, htmlBytes);

      let pdfPath: string | null = null;
      if (prepared.model.format === 'pdf') {
        if (!this.deps.pdfPrinter) {
          throw domainError(
            PracticeV2ErrorCode.NOT_READY,
            'PDF printer is not configured; export Markdown instead'
          );
        }
        const candidate = path.join(stagingDir, 'sheet.pdf');
        const result = await this.deps.pdfPrinter.printToPdf(prepared.printHtml, candidate);
        const bytes = result && Buffer.isBuffer(result) ? result : null;
        if (bytes) {
          const existing = this.lstatSafe(candidate);
          if (existing) {
            if (existing.isSymbolicLink() || !existing.isFile()) {
              throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'unsafe PDF output path');
            }
            fs.unlinkSync(candidate);
          }
          PracticeV2Exporter.writeFile0600(candidate, bytes);
        }
        const stat = this.lstatSafe(candidate);
        if (
          !stat ||
          stat.isSymbolicLink() ||
          !stat.isFile() ||
          stat.size === 0 ||
          stat.size > PRACTICE_V2_EXPORT_LIMITS.maxPdfBytes
        ) {
          throw domainError(
            PracticeV2ErrorCode.NOT_READY,
            'PDF printer did not produce a valid file'
          );
        }
        const header = Buffer.alloc(5);
        const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
        const fd = fs.openSync(candidate, fs.constants.O_RDONLY | noFollow);
        try {
          fs.readSync(fd, header, 0, 5, 0);
        } finally {
          fs.closeSync(fd);
        }
        if (header.toString('ascii') !== '%PDF-') {
          throw domainError(PracticeV2ErrorCode.NOT_READY, 'PDF output is invalid');
        }
        pdfPath = path.join(finalDir, 'sheet.pdf');
      }

      if (this.lstatSafe(finalDir)) {
        throw domainError(PracticeV2ErrorCode.CONFLICT, 'export target already exists');
      }
      for (const entry of fs.readdirSync(stagingDir, { withFileTypes: true })) {
        const entryPath = path.join(stagingDir, entry.name);
        const stat = this.lstatSafe(entryPath);
        if (!stat || stat.isSymbolicLink()) {
          throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'unsafe export staging entry');
        }
        if (entry.isDirectory()) {
          if (entry.name !== 'assets') {
            throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'unexpected export directory');
          }
          for (const assetEntry of fs.readdirSync(entryPath, { withFileTypes: true })) {
            const assetPath = path.join(entryPath, assetEntry.name);
            const assetStat = this.lstatSafe(assetPath);
            if (
              !assetEntry.isFile() ||
              !assetStat ||
              assetStat.isSymbolicLink() ||
              assetStat.nlink !== 1 ||
              !/^image-\d{3}\.png$/.test(assetEntry.name)
            ) {
              throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'unsafe export asset');
            }
          }
        } else if (!['sheet.md', 'sheet.html', 'sheet.pdf'].includes(entry.name)) {
          throw domainError(PracticeV2ErrorCode.UNSAFE_ASSET, 'unexpected export file');
        }
      }
      const stagingStat = this.lstatSafe(stagingDir);
      if (!stagingStat || stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
        throw domainError(PracticeV2ErrorCode.INVALID_INPUT, 'unsafe export staging directory');
      }
      fs.renameSync(stagingDir, finalDir);
      const files = ['sheet.md', 'sheet.html'];
      if (pdfPath) files.push('sheet.pdf');
      if (prepared.model.assets.length > 0) {
        files.push('assets/');
      }
      return {
        exportId,
        format: prepared.model.format,
        directoryPath: finalDir,
        markdownPath: path.join(finalDir, 'sheet.md'),
        htmlPath: path.join(finalDir, 'sheet.html'),
        pdfPath,
        files
      };
    } catch (error) {
      PracticeV2Exporter.removeTree(stagingDir);
      throw error;
    }
  }
}

export function validateExportIdV2(exportId: string): boolean {
  return EXPORT_ID_PATTERN.test(exportId);
}
