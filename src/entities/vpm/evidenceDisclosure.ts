/**
 * StudyDesk v0.7.5 — "What I Actually Did" evidence disclosure & publish gate.
 *
 * Pure, self-contained bookkeeping for what an Agent actually read and saw:
 * - `EvidenceReadLogStore` records served transcript pages `[offset, offset + count)`
 *   keyed by `(pack, transcriptVersion, transcriptSha)`. Recording a page under a
 *   new transcript revision replaces the old revision's log, so a stale read log
 *   can never satisfy the publish gate.
 * - Frame access is tracked separately as `extracted`, `inspected` (real image
 *   fetches via `get_frame_at` / `get_frames` / `get_frame_region`) and
 *   `contact_sheet` (tile-only previews that never count as full-frame viewing).
 * - `evaluatePublishGate` only allows a `complete` verdict when the transcript
 *   is contiguously covered through `totalSegments` under the current revision
 *   and every visual claim cites an inspected frame.
 */

export type TranscriptReadRange = [number, number];
export type TranscriptReadStatus = 'full' | 'partial' | 'none';
export type PublishVerdict = 'complete' | 'partial';
export type ClaimFrameStatus = 'inspected' | 'contact_sheet_only' | 'extracted_only' | 'unseen';

export const DEFAULT_OCR_ADVISORY =
  'OCR 仅作辅助，公式、坐标、图示与选项字母仍须回原图核对；OCR 为空不代表画面无知识。';

export interface TranscriptRevision {
  transcriptVersion: string;
  transcriptSha: string;
}

export interface TranscriptReadLogEntry extends TranscriptRevision {
  pack: string;
  /** Merged, sorted, half-open ranges `[start, end)` served to the Agent. */
  ranges: TranscriptReadRange[];
}

export interface TranscriptReadInput extends TranscriptRevision {
  pack: string;
  offset: number;
  count: number;
}

export interface TranscriptCoverageSummary {
  transcriptRead: TranscriptReadStatus;
  readRatio: number;
  unreadRanges: TranscriptReadRange[];
  coveredSegments: number;
  totalSegments: number;
}

export interface FrameInspectionSummary {
  /** Card ids actually fetched with get_frame_at / get_frames / get_frame_region. */
  inspected: string[];
  /** Card ids seen only on tile/contact-sheet views. */
  contactSheet: string[];
  /** Card ids merely extracted into the pack or pipeline. */
  extracted: string[];
  /** Contact-sheet cards that were never inspected as a full frame. */
  contactSheetOnly: string[];
  /** Extracted cards that were neither inspected nor shown on a contact sheet. */
  extractedOnly: string[];
}

export interface DisclosureSummary {
  pack?: string;
  transcriptVersion?: string;
  transcriptSha?: string;
  totalSegments?: number;
  coveredSegments?: number;
  readRatio?: number;
  transcriptRead?: TranscriptReadStatus;
  unreadRanges?: readonly (readonly [number, number])[];
  totalFrames?: number;
  inspectedCardIds?: readonly string[];
  inspectedFrameCount?: number;
  contactSheetOnlyCardIds?: readonly string[];
  extractedOnlyCardIds?: readonly string[];
  visualClaimCardIds?: readonly string[];
  uninspectedClaimCardIds?: readonly string[];
  ocrUsed?: boolean;
  ocrAdvisory?: string;
  openIssues?: number;
  gaps?: readonly string[];
  blockingReasons?: readonly string[];
  verdict?: PublishVerdict;
}

export interface PublishGateInput extends TranscriptRevision {
  pack: string;
  totalSegments: number;
  /** Optional store used to derive the current read log and frame-access sets. */
  store?: EvidenceReadLogStore;
  /** Optional explicit read log; ignored when its pack/version/SHA is stale. */
  readLog?: TranscriptReadLogEntry | null;
  /** Optional raw half-open ranges under the current revision. */
  readRanges?: readonly (readonly [number, number])[];
  visualClaimCardIds?: readonly string[];
  inspectedCardIds?: readonly string[];
  extractedCardIds?: readonly string[];
  contactSheetCardIds?: readonly string[];
  totalFrames?: number;
  ocrUsed?: boolean;
  ocrAdvisory?: string;
  openIssues?: number;
  gaps?: readonly string[];
}

export interface PublishGateResult extends DisclosureSummary {
  verdict: PublishVerdict;
  canPublishComplete: boolean;
  transcriptRead: TranscriptReadStatus;
  readRatio: number;
  unreadRanges: TranscriptReadRange[];
  uninspectedClaimCardIds: string[];
  blockingReasons: string[];
  disclosureMarkdown: string;
  pack: string;
  totalSegments: number;
  coveredSegments: number;
  inspectedFrameCount: number;
}

interface FrameBucket {
  extracted: Set<string>;
  inspected: Set<string>;
  contactSheet: Set<string>;
}

function requirePack(pack: string): string {
  const normalized = typeof pack === 'string' ? pack.trim() : '';
  if (!normalized) throw new Error('pack 不能为空');
  return normalized;
}

function normalizeCardIds(cardIds: readonly string[] | Iterable<string> | undefined): string[] {
  if (!cardIds) return [];
  const ids = new Set<string>();
  for (const value of cardIds) {
    if (typeof value !== 'string') continue;
    const normalized = value.trim();
    if (normalized) ids.add(normalized);
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

function assertTotalSegments(value: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < 0
  ) {
    throw new RangeError('totalSegments 必须是非负整数');
  }
  return value;
}

function optionalNonNegativeInteger(value: number | undefined, field: string): number | null {
  if (value === undefined) return null;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${field} 必须是非负整数`);
  }
  return value;
}

function mergeRanges(
  ranges: readonly (readonly [number, number])[] | null | undefined,
  totalSegments?: number
): TranscriptReadRange[] {
  const normalized: TranscriptReadRange[] = [];
  for (const range of ranges ?? []) {
    if (!Array.isArray(range) || range.length < 2) continue;
    const rawStart = Number(range[0]);
    const rawEnd = Number(range[1]);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    let start = Math.max(0, Math.trunc(rawStart));
    let end = Math.max(0, Math.trunc(rawEnd));
    if (totalSegments !== undefined) {
      start = Math.min(start, totalSegments);
      end = Math.min(end, totalSegments);
    }
    if (end > start) normalized.push([start, end]);
  }
  normalized.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: TranscriptReadRange[] = [];
  for (const [start, end] of normalized) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function roundRatio(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  return Math.round(clamped * 10000) / 10000;
}

/**
 * Compute contiguous transcript coverage over `[0, totalSegments)`.
 * `totalSegments === 0` is an empty transcript and therefore `full`.
 */
export function summarizeTranscriptCoverage(
  ranges: readonly (readonly [number, number])[] | null | undefined,
  totalSegments: number
): TranscriptCoverageSummary {
  const total = assertTotalSegments(totalSegments);
  if (total === 0) {
    return {
      transcriptRead: 'full',
      readRatio: 1,
      unreadRanges: [],
      coveredSegments: 0,
      totalSegments: 0
    };
  }
  const merged = mergeRanges(ranges, total);
  let coveredSegments = 0;
  let cursor = 0;
  const unreadRanges: TranscriptReadRange[] = [];
  for (const [start, end] of merged) {
    if (start > cursor) unreadRanges.push([cursor, start]);
    coveredSegments += end - start;
    cursor = end;
  }
  if (cursor < total) unreadRanges.push([cursor, total]);
  const transcriptRead: TranscriptReadStatus =
    coveredSegments <= 0 ? 'none' : unreadRanges.length === 0 ? 'full' : 'partial';
  return {
    transcriptRead,
    readRatio: roundRatio(coveredSegments / total),
    unreadRanges,
    coveredSegments,
    totalSegments: total
  };
}

function cloneTranscriptLog(entry: TranscriptReadLogEntry): TranscriptReadLogEntry {
  return {
    ...entry,
    ranges: entry.ranges.map(([start, end]): TranscriptReadRange => [start, end])
  };
}

/**
 * In-memory evidence read log for the distillation publish gate. It is keyed by
 * pack and invalidated automatically when the transcript version or SHA changes.
 */
export class EvidenceReadLogStore {
  private readonly transcriptLogs = new Map<string, TranscriptReadLogEntry>();
  private readonly frameAccess = new Map<string, FrameBucket>();

  /**
   * Record one served transcript page `[offset, offset + count)`. Recording a
   * page under a new `transcriptVersion` or `transcriptSha` replaces the prior
   * revision's ranges for that pack.
   */
  recordTranscriptRead(input: TranscriptReadInput): TranscriptReadLogEntry {
    const pack = requirePack(input.pack);
    const rawOffset = Number.isFinite(input.offset) ? Math.trunc(input.offset) : 0;
    const rawCount = Number.isFinite(input.count) ? Math.trunc(input.count) : 0;
    const start = Math.max(0, rawOffset);
    const end = Math.max(start, rawOffset + Math.max(0, rawCount));
    const added: TranscriptReadRange[] = end > start ? [[start, end]] : [];
    const existing = this.transcriptLogs.get(pack);
    const sameRevision =
      existing !== undefined &&
      existing.transcriptVersion === input.transcriptVersion &&
      existing.transcriptSha === input.transcriptSha;
    const ranges = mergeRanges(existing && sameRevision ? [...existing.ranges, ...added] : added);
    const entry: TranscriptReadLogEntry = {
      pack,
      transcriptVersion: input.transcriptVersion,
      transcriptSha: input.transcriptSha,
      ranges
    };
    this.transcriptLogs.set(pack, entry);
    return cloneTranscriptLog(entry);
  }

  /**
   * Return the stored read log. When `current` is provided, a different
   * transcript version or SHA yields `null` — stale reads never count.
   */
  getTranscriptReadLog(pack: string, current?: TranscriptRevision): TranscriptReadLogEntry | null {
    const value = this.transcriptLogs.get(pack.trim());
    if (!value) return null;
    if (
      current &&
      (value.transcriptVersion !== current.transcriptVersion ||
        value.transcriptSha !== current.transcriptSha)
    ) {
      return null;
    }
    return cloneTranscriptLog(value);
  }

  transcriptReadRanges(pack: string, current?: TranscriptRevision): TranscriptReadRange[] {
    return this.getTranscriptReadLog(pack, current)?.ranges ?? [];
  }

  invalidateTranscript(pack: string): boolean {
    return this.transcriptLogs.delete(pack.trim());
  }

  /** Frames extracted into the pack; never evidence that the Agent looked at them. */
  recordExtractedFrames(pack: string, cardIds: readonly string[] | Iterable<string>): void {
    this.addFrames(pack, cardIds, 'extracted');
  }

  /** Frames actually fetched via get_frame_at / get_frames / get_frame_region. */
  recordInspectedFrames(pack: string, cardIds: readonly string[] | Iterable<string>): void {
    this.addFrames(pack, cardIds, 'inspected');
  }

  /** Frames shown only as tiles on a contact sheet; not full-frame inspection. */
  recordContactSheetFrames(pack: string, cardIds: readonly string[] | Iterable<string>): void {
    this.addFrames(pack, cardIds, 'contactSheet');
  }

  inspectedCardIds(pack: string): string[] {
    return this.frameInspectionSummary(pack).inspected;
  }

  contactSheetCardIds(pack: string): string[] {
    return this.frameInspectionSummary(pack).contactSheet;
  }

  extractedCardIds(pack: string): string[] {
    return this.frameInspectionSummary(pack).extracted;
  }

  frameInspectionSummary(pack: string): FrameInspectionSummary {
    const bucket = this.frameAccess.get(pack.trim());
    const inspected = bucket ? [...bucket.inspected].sort((a, b) => a.localeCompare(b)) : [];
    const contactSheet = bucket ? [...bucket.contactSheet].sort((a, b) => a.localeCompare(b)) : [];
    const extracted = bucket ? [...bucket.extracted].sort((a, b) => a.localeCompare(b)) : [];
    const inspectedSet = new Set(inspected);
    const contactSheetSet = new Set(contactSheet);
    return {
      inspected,
      contactSheet,
      extracted,
      contactSheetOnly: contactSheet.filter((id) => !inspectedSet.has(id)),
      extractedOnly: extracted.filter((id) => !inspectedSet.has(id) && !contactSheetSet.has(id))
    };
  }

  frameClaimStatus(pack: string, cardId: string): ClaimFrameStatus {
    const id = typeof cardId === 'string' ? cardId.trim() : '';
    if (!id) return 'unseen';
    const summary = this.frameInspectionSummary(pack);
    if (summary.inspected.includes(id)) return 'inspected';
    if (summary.contactSheet.includes(id)) return 'contact_sheet_only';
    if (summary.extracted.includes(id)) return 'extracted_only';
    return 'unseen';
  }

  invalidateFrames(pack: string): boolean {
    return this.frameAccess.delete(pack.trim());
  }

  clear(): void {
    this.transcriptLogs.clear();
    this.frameAccess.clear();
  }

  private addFrames(
    pack: string,
    cardIds: readonly string[] | Iterable<string>,
    kind: keyof FrameBucket
  ): void {
    const key = requirePack(pack);
    const ids = normalizeCardIds(cardIds);
    if (ids.length === 0) return;
    let bucket = this.frameAccess.get(key);
    if (!bucket) {
      bucket = { extracted: new Set(), inspected: new Set(), contactSheet: new Set() };
      this.frameAccess.set(key, bucket);
    }
    for (const id of ids) bucket[kind].add(id);
  }
}

function transcriptStatusLabel(status: TranscriptReadStatus | undefined): string {
  if (status === 'full') return '全文已读';
  if (status === 'partial') return '部分已读';
  if (status === 'none') return '尚未通读';
  return '状态未记录';
}

function formatHonestPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return '未知';
  const clamped = Math.max(0, Math.min(1, ratio));
  const tenths = Math.floor(clamped * 1000 + 1e-9) / 10;
  return `${Number.isInteger(tenths) ? tenths.toFixed(0) : tenths.toFixed(1)}%`;
}

function formatRangeList(ranges: readonly (readonly [number, number])[]): string {
  const merged = mergeRanges(ranges);
  if (merged.length === 0) return '无';
  return merged.map(([start, end]) => `[${start}, ${end})`).join('、');
}

/**
 * Render the honest Chinese "What I Actually Did" block directly from recorded
 * evidence stats. Missing stats are reported as unknown rather than guessed.
 */
export function renderDisclosureMarkdown(summary: DisclosureSummary): string {
  const lines: string[] = ['## 本次蒸馏核证说明（What I Actually Did）', ''];
  const pack = typeof summary.pack === 'string' ? summary.pack.trim() : '';
  if (pack) lines.push(`- 素材包：\`${pack}\``);

  const totalSegments =
    typeof summary.totalSegments === 'number' && Number.isFinite(summary.totalSegments)
      ? Math.max(0, Math.trunc(summary.totalSegments))
      : null;
  let coveredSegments =
    typeof summary.coveredSegments === 'number' && Number.isFinite(summary.coveredSegments)
      ? Math.max(
          0,
          Math.min(Math.trunc(summary.coveredSegments), totalSegments ?? Number.MAX_SAFE_INTEGER)
        )
      : null;
  const unreadRanges = mergeRanges(summary.unreadRanges, totalSegments ?? undefined);
  if (coveredSegments === null && totalSegments !== null) {
    if (summary.transcriptRead === 'full') {
      coveredSegments = totalSegments;
    } else if (summary.transcriptRead === 'none') {
      coveredSegments = 0;
    } else if (summary.unreadRanges !== undefined) {
      const unreadCount = unreadRanges.reduce((sum, [start, end]) => sum + (end - start), 0);
      coveredSegments = Math.max(0, totalSegments - unreadCount);
    }
  }
  if (totalSegments !== null) {
    if (totalSegments === 0) {
      lines.push('- 转录通读：0/0 段（空转录，无需通读）');
    } else if (coveredSegments !== null) {
      const status =
        summary.transcriptRead ??
        (coveredSegments >= totalSegments ? 'full' : coveredSegments > 0 ? 'partial' : 'none');
      const parts = [
        `已读 ${coveredSegments}/${totalSegments} 段（${formatHonestPercent(
          coveredSegments / totalSegments
        )}）`
      ];
      if (status === 'full' && unreadRanges.length === 0) {
        parts.push(`连续覆盖 [0, ${totalSegments})`);
      } else if (unreadRanges.length > 0) {
        parts.push(`未读区间 ${formatRangeList(unreadRanges)}`);
      }
      lines.push(`- 转录通读：${parts.join('；')}（${transcriptStatusLabel(status)}）`);
    } else {
      lines.push(
        `- 转录通读：${transcriptStatusLabel(summary.transcriptRead)}；总分段 ${totalSegments} 段，已读段数未记录`
      );
    }
  } else {
    lines.push(`- 转录通读：${transcriptStatusLabel(summary.transcriptRead)}；分段总数未记录`);
  }
  if (summary.transcriptVersion || summary.transcriptSha) {
    lines.push(
      `- 转录版次：\`${summary.transcriptVersion?.trim() || '未记录'}\` / SHA \`${
        summary.transcriptSha?.trim() || '未记录'
      }\``
    );
  }

  const inspectedIds =
    summary.inspectedCardIds !== undefined ? normalizeCardIds(summary.inspectedCardIds) : null;
  const inspectedCount =
    inspectedIds !== null
      ? inspectedIds.length
      : optionalNonNegativeInteger(summary.inspectedFrameCount, 'inspectedFrameCount');
  const totalFrames = optionalNonNegativeInteger(summary.totalFrames, 'totalFrames');
  if (inspectedCount !== null) {
    if (totalFrames !== null) {
      if (totalFrames === 0) {
        lines.push(
          `- 画面核证：共 0 张采样帧；实际查看 ${inspectedCount} 张${
            inspectedCount > 0 ? '（上报数据不一致，请核查）' : ''
          }`
        );
      } else if (inspectedCount > totalFrames) {
        lines.push(
          `- 画面核证：实际查看 ${inspectedCount} 张，但上报总采样帧仅 ${totalFrames} 张（数据不一致，不计算覆盖率）`
        );
      } else {
        lines.push(
          `- 画面核证：实际查看 ${inspectedCount}/${totalFrames} 张采样帧（${formatHonestPercent(
            inspectedCount / totalFrames
          )}；仅统计 get_frame_at / get_frames / get_frame_region 的真图查看）`
        );
      }
    } else {
      lines.push(
        `- 画面核证：实际查看 ${inspectedCount} 张采样帧（总采样帧数未提供，不估算覆盖率）`
      );
    }
  } else {
    lines.push('- 画面核证：未记录实际查看的采样帧数量');
  }
  const contactSheetOnly = normalizeCardIds(summary.contactSheetOnlyCardIds);
  const extractedOnly = normalizeCardIds(summary.extractedOnlyCardIds);
  const frameExtras: string[] = [];
  if (contactSheetOnly.length > 0) {
    frameExtras.push(`仅在 contact sheet 中预览 ${contactSheetOnly.length} 张（不计为完整看图）`);
  }
  if (extractedOnly.length > 0) {
    frameExtras.push(`仅提取未查看 ${extractedOnly.length} 张`);
  }
  if (frameExtras.length > 0) lines.push(`- 画面补充：${frameExtras.join('；')}`);

  const uninspectedClaims = normalizeCardIds(summary.uninspectedClaimCardIds);
  const claimIds =
    summary.visualClaimCardIds !== undefined ? normalizeCardIds(summary.visualClaimCardIds) : null;
  if (uninspectedClaims.length > 0) {
    lines.push(
      `- 视觉结论核证：${uninspectedClaims.length} 张引用帧未实际查看（${uninspectedClaims.join(
        '、'
      )}）`
    );
  } else if (claimIds !== null) {
    lines.push(
      claimIds.length === 0
        ? '- 视觉结论核证：草稿未引用视觉帧'
        : `- 视觉结论核证：${claimIds.length} 张引用帧均已实际查看（${claimIds.join('、')}）`
    );
  } else {
    lines.push('- 视觉结论核证：未提供引用帧记录');
  }

  const ocrAdvisory = summary.ocrAdvisory?.trim() || DEFAULT_OCR_ADVISORY;
  const ocrUsage =
    summary.ocrUsed === true
      ? '使用过 OCR 辅助（结果仍须回原图核对）'
      : summary.ocrUsed === false
        ? '未使用 OCR'
        : '未记录是否使用 OCR';
  lines.push(`- OCR 说明：${ocrUsage}；${ocrAdvisory}`);

  const gaps = (summary.gaps ?? []).map((gap) => gap.trim()).filter((gap) => gap.length > 0);
  const openIssues = optionalNonNegativeInteger(summary.openIssues, 'openIssues');
  if (openIssues === null && summary.gaps === undefined) {
    lines.push('- 未决问题/缺口：未记录（不臆测为 0）');
  } else if ((openIssues ?? 0) === 0 && gaps.length === 0) {
    lines.push('- 未决问题/缺口：无');
  } else {
    const parts: string[] = [];
    if (openIssues !== null) parts.push(`未决问题 ${openIssues} 条`);
    else if (gaps.length > 0) parts.push('未决问题数未记录');
    if (gaps.length > 0) parts.push(`已知缺口：${gaps.join('；')}`);
    lines.push(`- 未决问题/缺口：${parts.join('；')}`);
  }

  if (summary.verdict) {
    lines.push(
      summary.verdict === 'complete'
        ? '- 发布判定：complete（可发布完整版）'
        : '- 发布判定：partial（仅可如实标注为部分完成，不可宣称完整）'
    );
  }
  const reasons = (summary.blockingReasons ?? [])
    .map((reason) => reason.trim())
    .filter((reason) => reason.length > 0);
  if (reasons.length > 0) {
    lines.push(`- 未达标原因：${reasons.join('；')}`);
  }
  return lines.join('\n');
}

/**
 * Evaluate whether a draft may be published as a `complete` distillation.
 * The only path to `complete` is contiguous transcript coverage under the
 * current transcript revision plus inspected evidence for every visual claim.
 */
export function evaluatePublishGate(input: PublishGateInput): PublishGateResult {
  const pack = requirePack(input.pack);
  const totalSegments = assertTotalSegments(input.totalSegments);
  const revision: TranscriptRevision = {
    transcriptVersion: input.transcriptVersion,
    transcriptSha: input.transcriptSha
  };
  const readLog = input.readLog ?? null;
  const readLogMatches =
    readLog !== null &&
    readLog.pack === pack &&
    readLog.transcriptVersion === revision.transcriptVersion &&
    readLog.transcriptSha === revision.transcriptSha;
  let readRanges: readonly (readonly [number, number])[] = [];
  if (input.readRanges !== undefined) {
    readRanges = input.readRanges;
  } else if (readLogMatches) {
    readRanges = readLog.ranges;
  } else if (input.store) {
    readRanges = input.store.transcriptReadRanges(pack, revision);
  }
  const coverage = summarizeTranscriptCoverage(readRanges, totalSegments);

  const storeFrames = input.store?.frameInspectionSummary(pack);
  const inspected = normalizeCardIds([
    ...(input.inspectedCardIds ?? []),
    ...(storeFrames?.inspected ?? [])
  ]);
  const contactSheet = normalizeCardIds([
    ...(input.contactSheetCardIds ?? []),
    ...(storeFrames?.contactSheet ?? [])
  ]);
  const extracted = normalizeCardIds([
    ...(input.extractedCardIds ?? []),
    ...(storeFrames?.extracted ?? [])
  ]);
  const inspectedSet = new Set(inspected);
  const contactSheetSet = new Set(contactSheet);
  const extractedSet = new Set(extracted);
  const contactSheetOnly = contactSheet.filter((id) => !inspectedSet.has(id));
  const extractedOnly = extracted.filter((id) => !inspectedSet.has(id) && !contactSheetSet.has(id));

  const claimCardIds = normalizeCardIds(input.visualClaimCardIds);
  const uninspectedClaimCardIds = claimCardIds.filter((id) => !inspectedSet.has(id));
  const totalFrames = optionalNonNegativeInteger(input.totalFrames, 'totalFrames');
  const openIssues = optionalNonNegativeInteger(input.openIssues, 'openIssues');

  const blockingReasons: string[] = [];
  if (coverage.transcriptRead !== 'full') {
    if (coverage.transcriptRead === 'none') {
      blockingReasons.push(
        `转录尚未通读：0/${totalSegments} 段已读，未读区间 ${formatRangeList(
          coverage.unreadRanges
        )}`
      );
    } else {
      blockingReasons.push(
        `转录未完整通读：已读 ${coverage.coveredSegments}/${totalSegments} 段（${formatHonestPercent(
          coverage.coveredSegments / totalSegments
        )}），未读区间 ${formatRangeList(coverage.unreadRanges)}`
      );
    }
  }
  if (uninspectedClaimCardIds.length > 0) {
    const contactOnlyClaims = uninspectedClaimCardIds.filter((id) => contactSheetSet.has(id));
    const extractedOnlyClaims = uninspectedClaimCardIds.filter((id) => extractedOnly.includes(id));
    const unseenClaims = uninspectedClaimCardIds.filter(
      (id) => !contactSheetSet.has(id) && !extractedSet.has(id)
    );
    const details: string[] = [];
    if (contactOnlyClaims.length > 0) {
      details.push(`${contactOnlyClaims.join('、')} 仅在 contact sheet 中预览，不算完整帧查看`);
    }
    if (extractedOnlyClaims.length > 0) {
      details.push(
        `${extractedOnlyClaims.join('、')} 仅被提取，未通过 get_frame_at / get_frames / get_frame_region 查看`
      );
    }
    if (unseenClaims.length > 0) {
      details.push(`${unseenClaims.join('、')} 未见实际查看记录`);
    }
    blockingReasons.push(
      `视觉结论引用了未实际查看的帧：${uninspectedClaimCardIds.join('、')}${
        details.length > 0 ? `（${details.join('；')}）` : ''
      }`
    );
  }

  const canPublishComplete = blockingReasons.length === 0;
  const verdict: PublishVerdict = canPublishComplete ? 'complete' : 'partial';
  const summary: DisclosureSummary = {
    pack,
    transcriptVersion: revision.transcriptVersion,
    transcriptSha: revision.transcriptSha,
    totalSegments,
    coveredSegments: coverage.coveredSegments,
    readRatio: coverage.readRatio,
    transcriptRead: coverage.transcriptRead,
    unreadRanges: coverage.unreadRanges,
    totalFrames: totalFrames ?? undefined,
    inspectedCardIds: inspected,
    inspectedFrameCount: inspected.length,
    contactSheetOnlyCardIds: contactSheetOnly,
    extractedOnlyCardIds: extractedOnly,
    visualClaimCardIds: claimCardIds,
    uninspectedClaimCardIds,
    ocrUsed: input.ocrUsed,
    ocrAdvisory: input.ocrAdvisory?.trim() || DEFAULT_OCR_ADVISORY,
    openIssues: openIssues ?? undefined,
    gaps: input.gaps,
    blockingReasons,
    verdict
  };
  return {
    ...summary,
    verdict,
    canPublishComplete,
    transcriptRead: coverage.transcriptRead,
    readRatio: coverage.readRatio,
    unreadRanges: coverage.unreadRanges,
    uninspectedClaimCardIds,
    blockingReasons,
    disclosureMarkdown: renderDisclosureMarkdown(summary),
    pack,
    totalSegments,
    coveredSegments: coverage.coveredSegments,
    inspectedFrameCount: inspected.length
  };
}
