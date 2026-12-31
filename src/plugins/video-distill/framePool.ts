/**
 * Bounded, coverage-aware priority pool for automatically captured frames.
 *
 * This module is intentionally pure/in-memory: the caller owns storage and
 * transactions. `evaluate` never mutates the pool; after its capture
 * transaction succeeds, the caller commits the exact decision it received.
 */

export interface FrameFeatures {
  /** Non-subtitle-region change, clamped to 0..1. */
  change: number;
  /** Persistently new edges relative to the last retained baseline, 0..1. */
  gain: number;
  /** Non-subtitle-region structure density, 0..1. */
  edges: number;
  /** Gradient clarity, 0..1. */
  clarity: number;
}

export type FrameScorer = (features: Readonly<FrameFeatures>) => number;

const UNIT_EPSILON = 1e-12;

/** Clamp any value to 0..1; NaN and non-finite values become 0. */
export function clampUnit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function normalizeFrameFeatures(
  features: Partial<FrameFeatures> | null | undefined
): FrameFeatures {
  return {
    change: clampUnit(features?.change),
    gain: clampUnit(features?.gain),
    edges: clampUnit(features?.edges),
    clarity: clampUnit(features?.clarity)
  };
}

export const defaultFrameScorer: FrameScorer = ({ change, gain, edges, clarity }) => {
  const safeChange = clampUnit(change);
  const safeGain = clampUnit(gain);
  const safeEdges = clampUnit(edges);
  const safeClarity = clampUnit(clarity);
  return ((2 * safeGain + safeChange + safeEdges) / 4) * ((1 + safeClarity) / 2);
};

export interface AutoFrameMeta {
  v: 1;
  anchorMs: number;
  score: number;
  features: FrameFeatures;
  isStart?: boolean;
}

/**
 * Compact persisted metadata (~120 bytes). It deliberately contains no luma,
 * pixels, base64, hashes, or object URLs.
 */
export function serializeAutoFrameMeta(meta: AutoFrameMeta): string {
  const normalized: AutoFrameMeta = {
    v: 1,
    anchorMs:
      typeof meta.anchorMs === 'number' && Number.isFinite(meta.anchorMs)
        ? Math.max(0, meta.anchorMs)
        : 0,
    score: clampUnit(meta.score),
    features: normalizeFrameFeatures(meta.features),
    ...(meta.isStart === true ? { isStart: true } : {})
  };
  return JSON.stringify(normalized);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteFeature(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Parse persisted metadata tolerantly; malformed JSON/shape returns null. */
export function parseAutoFrameMeta(raw: unknown): AutoFrameMeta | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  if (value.v !== 1) return null;
  const anchorMs = finiteFeature(value.anchorMs);
  const score = finiteFeature(value.score);
  const features = value.features;
  if (anchorMs === null || anchorMs < 0 || score === null || !isRecord(features)) return null;
  const change = finiteFeature(features.change);
  const gain = finiteFeature(features.gain);
  const edges = finiteFeature(features.edges);
  const clarity = finiteFeature(features.clarity);
  if (change === null || gain === null || edges === null || clarity === null) return null;
  const parsed: AutoFrameMeta = {
    v: 1,
    anchorMs,
    score: clampUnit(score),
    features: normalizeFrameFeatures({ change, gain, edges, clarity })
  };
  if (value.isStart === true) parsed.isStart = true;
  return parsed;
}

export interface FramePoolEntry {
  cardId: string;
  anchorMs: number;
  features: FrameFeatures;
  /** Optional fixed Q. When absent the configured scorer computes it. */
  score?: number;
  /** First/manual/backfill/audio/evidence/referenced entries are never victims. */
  locked?: boolean;
  isStart?: boolean;
  /** Explicit protection signals; any true value makes this entry locked. */
  archived?: boolean;
  audioOnly?: boolean;
  hasImage?: boolean;
  hasAudio?: boolean;
  hasTranscript?: boolean;
  hasCaptions?: boolean;
  hasReferences?: boolean;
  manuallyEdited?: boolean;
  /** True when the user explicitly marked this frame (any value locks it). */
  userFrameValue?: 'useful' | 'unnecessary' | null;
  captureSource?: string | null;
  operationId?: string | null;
}

export type FramePoolCandidate = FramePoolEntry;

export interface BoundedFramePoolOptions {
  capacity: number;
  durationMs?: number | null;
  targetGapSeconds?: number;
  scorer?: FrameScorer;
}

export interface FramePoolEntrySnapshot extends FramePoolEntry {
  score: number;
  scoreIsFixed: boolean;
  bucket: number;
}

export interface FramePoolStats {
  size: number;
  capacity: number;
  coveredBuckets: number;
  totalBuckets: number;
  replaceableCount: number;
}

export type FramePoolSkipReason =
  | 'zero_capacity'
  | 'invalid_candidate'
  | 'duplicate_card'
  | 'capacity_reserved'
  | 'all_locked'
  | 'no_redundant_victim';

export type FramePoolEvaluation =
  | { action: 'add' }
  | { action: 'replace'; victimCardId: string; victimBucket: number }
  | { action: 'skip'; reason: FramePoolSkipReason };

export interface RebuildFrameCard {
  cardId?: string;
  id?: string;
  anchorMs?: number | null;
  anchorSeconds?: number | null;
  autoFrameMeta?: AutoFrameMeta | string | null;
  auto_frame_meta?: AutoFrameMeta | string | null;
  locked?: boolean;
  isStart?: boolean;
  /** Evidence/note/audio/reference state checked by the caller's guards. */
  hasReferences?: boolean;
  archived?: boolean;
  audioOnly?: boolean;
  hasImage?: boolean;
  hasAudio?: boolean;
  hasTranscript?: boolean;
  hasCaptions?: boolean;
  manuallyEdited?: boolean;
  userFrameValue?: 'useful' | 'unnecessary' | null;
  captureSource?: string | null;
  operationId?: string | null;
}

export interface RebuildFramePoolOptions {
  capacity?: number;
  durationMs?: number | null;
  targetGapSeconds?: number;
  scorer?: FrameScorer;
}

interface StoredFrame extends FramePoolEntry {
  features: FrameFeatures;
  score: number;
  scoreIsFixed: boolean;
  locked: boolean;
  isStart: boolean;
}

interface EvaluatedNode {
  entry: StoredFrame;
  value: number;
  deltaMs: number;
}

interface BucketGeometry {
  totalBuckets: number;
  gapMs: number;
  bucketFor(anchorMs: number): number;
}

const DEFAULT_TARGET_GAP_SECONDS = 60;
const HYSTERESIS = 1 / 16;

function compareCardId(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sat(value: number): number {
  return clampUnit(value);
}

/**
 * Canonical hard-protection rule for a visual card. Only `web-auto-sample` or
 * `local-auto-sample` cards with a real image, no audio/transcript/captions,
 * no references, and no edited/archived/operation state are eligible for
 * automatic eviction.
 */
export function isFramePoolEntryLocked(
  entry: Pick<
    FramePoolEntry,
    | 'locked'
    | 'isStart'
    | 'archived'
    | 'audioOnly'
    | 'hasImage'
    | 'hasAudio'
    | 'hasTranscript'
    | 'hasCaptions'
    | 'hasReferences'
    | 'manuallyEdited'
    | 'userFrameValue'
    | 'captureSource'
    | 'operationId'
  >
): boolean {
  if (entry.locked === true || entry.isStart === true) return true;
  if (entry.archived === true || entry.audioOnly === true || entry.hasAudio === true) return true;
  if (entry.hasTranscript === true || entry.hasCaptions === true || entry.hasReferences === true) {
    return true;
  }
  if (entry.manuallyEdited === true) return true;
  if (entry.userFrameValue !== null && entry.userFrameValue !== undefined) return true;
  if (entry.operationId !== null && entry.operationId !== undefined && entry.operationId !== '') {
    return true;
  }
  if (entry.hasImage === false) return true;
  return entry.captureSource !== 'web-auto-sample' && entry.captureSource !== 'local-auto-sample';
}

export class BoundedFramePool {
  private readonly entries = new Map<string, StoredFrame>();
  private capacityValue: number;
  private durationMsValue: number | null;
  private targetGapSecondsValue: number;
  private scorerValue: FrameScorer;

  constructor(options: BoundedFramePoolOptions) {
    this.capacityValue = normalizeCapacity(options.capacity);
    this.durationMsValue = normalizeDuration(options.durationMs);
    this.targetGapSecondsValue = normalizeTargetGap(options.targetGapSeconds);
    this.scorerValue = options.scorer ?? defaultFrameScorer;
  }

  get capacity(): number {
    return this.capacityValue;
  }

  get durationMs(): number | null {
    return this.durationMsValue;
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Pure admission decision. The returned victim is the sole deterministic
   * replacement target; no internal state changes here.
   */
  evaluate(candidate: FramePoolCandidate): FramePoolEvaluation {
    const normalized = this.normalizeCandidate(candidate);
    if (!normalized) return { action: 'skip', reason: 'invalid_candidate' };
    if (this.capacityValue <= 0) return { action: 'skip', reason: 'zero_capacity' };
    if (this.entries.has(normalized.cardId)) {
      return { action: 'skip', reason: 'duplicate_card' };
    }
    if (this.entries.size >= this.capacityValue) {
      return this.pickVictim(normalized);
    }

    const geometry = this.geometry(normalized.anchorMs);
    const bucket = geometry.bucketFor(normalized.anchorMs);
    let covered = 0;
    for (const entry of this.entries.values()) {
      if (geometry.bucketFor(entry.anchorMs) === bucket) {
        covered = 1;
        break;
      }
    }
    const coveredAfter = this.coveredBucketCount(geometry) + (covered === 0 ? 1 : 0);
    const nextSize = this.entries.size + 1;
    if (nextSize <= this.capacityValue - (geometry.totalBuckets - coveredAfter)) {
      return { action: 'add' };
    }
    return this.pickVictim(normalized);
  }

  /** Commit only after the caller's capture transaction has succeeded. */
  commitAdd(entry: FramePoolCandidate): boolean {
    const evaluation = this.evaluate(entry);
    if (evaluation.action !== 'add') return false;
    const normalized = this.normalizeCandidate(entry);
    if (!normalized) return false;
    this.entries.set(normalized.cardId, normalized);
    return true;
  }

  /** Commit a previously evaluated one-for-one replacement. */
  commitReplace(victimCardId: string, entry: FramePoolCandidate): boolean {
    const victim = this.entries.get(victimCardId);
    if (!victim || victim.locked) return false;
    const evaluation = this.evaluate(entry);
    if (evaluation.action !== 'replace' || evaluation.victimCardId !== victimCardId) {
      return false;
    }
    const normalized = this.normalizeCandidate(entry);
    if (!normalized) return false;
    this.entries.delete(victimCardId);
    this.entries.set(normalized.cardId, normalized);
    return true;
  }

  removeById(cardId: string): boolean {
    return this.entries.delete(cardId);
  }

  lockById(cardId: string): boolean {
    const entry = this.entries.get(cardId);
    if (!entry) return false;
    entry.locked = true;
    return true;
  }

  /**
   * Raise/lower K without deleting history. A shrink can leave size > K; it
   * simply blocks growth until replacement restores the bound.
   */
  updateCapacity(newCapacity: number): void {
    this.capacityValue = normalizeCapacity(newCapacity);
  }

  /** Update the dynamic budget K and the independently observed duration. */
  updateOptions(options: {
    capacity?: number;
    durationMs?: number | null;
    targetGapSeconds?: number;
  }): void {
    if (options.capacity !== undefined) this.updateCapacity(options.capacity);
    if (options.durationMs !== undefined) this.updateDuration(options.durationMs);
    if (options.targetGapSeconds !== undefined) {
      this.targetGapSecondsValue = normalizeTargetGap(options.targetGapSeconds);
    }
  }

  /** True when no free slot remains (replacements are still allowed). */
  get isFull(): boolean {
    return this.capacityValue > 0 && this.entries.size >= this.capacityValue;
  }

  /** Apply a newly reliable duration once; invalid input leaves geometry intact. */
  updateDuration(durationMs: number | null | undefined): boolean {
    if (durationMs === null || durationMs === undefined) {
      this.durationMsValue = null;
      return true;
    }
    const normalized = normalizeDuration(durationMs);
    if (normalized === null) return false;
    this.durationMsValue = normalized;
    return true;
  }

  /**
   * Rebuild from persisted cards. A missing/unparseable `auto_frame_meta`
   * becomes a conservative locked placeholder, never a candidate for eviction.
   */
  rebuildFromCards(
    cards: ReadonlyArray<RebuildFrameCard>,
    options: RebuildFramePoolOptions = {}
  ): void {
    if (options.capacity !== undefined) this.capacityValue = normalizeCapacity(options.capacity);
    if (options.durationMs !== undefined) {
      this.durationMsValue = normalizeDuration(options.durationMs);
    }
    if (options.targetGapSeconds !== undefined) {
      this.targetGapSecondsValue = normalizeTargetGap(options.targetGapSeconds);
    }
    if (options.scorer !== undefined) this.scorerValue = options.scorer;

    this.entries.clear();
    for (const card of cards) {
      const cardId = typeof card.cardId === 'string' ? card.cardId : card.id;
      if (typeof cardId !== 'string' || !cardId) continue;
      if (this.entries.has(cardId)) continue;

      const rawMeta = card.autoFrameMeta ?? card.auto_frame_meta ?? null;
      const meta = parseAutoFrameMeta(rawMeta);
      const fallbackAnchorMs =
        typeof card.anchorMs === 'number' && Number.isFinite(card.anchorMs)
          ? Math.max(0, card.anchorMs)
          : typeof card.anchorSeconds === 'number' && Number.isFinite(card.anchorSeconds)
            ? Math.max(0, card.anchorSeconds * 1000)
            : 0;
      const anchorMs = meta ? meta.anchorMs : fallbackAnchorMs;
      const isStart = meta?.isStart === true || card.isStart === true;
      const locked = meta === null || isStart || isFramePoolEntryLocked({ ...card, isStart });
      const entry: StoredFrame = {
        cardId,
        anchorMs: this.normalizeAnchor(anchorMs),
        features: meta?.features ?? normalizeFrameFeatures(null),
        score: meta?.score ?? 0,
        scoreIsFixed: meta !== null,
        locked,
        isStart
      };
      this.entries.set(cardId, entry);
    }
  }

  getStats(): FramePoolStats {
    const geometry = this.geometry();
    const counts = new Map<number, number>();
    let replaceableCount = 0;
    for (const entry of this.entries.values()) {
      const bucket = geometry.bucketFor(entry.anchorMs);
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
    for (const entry of this.entries.values()) {
      if (entry.locked) continue;
      const bucket = geometry.bucketFor(entry.anchorMs);
      if ((counts.get(bucket) ?? 0) >= 2) replaceableCount += 1;
    }
    return {
      size: this.entries.size,
      capacity: this.capacityValue,
      coveredBuckets: counts.size,
      totalBuckets: geometry.totalBuckets,
      replaceableCount
    };
  }

  /** Stable sorted snapshots for diagnostics/tests and recovery integration. */
  getEntries(): FramePoolEntrySnapshot[] {
    const geometry = this.geometry();
    return [...this.entries.values()]
      .sort((left, right) => {
        const byAnchor = left.anchorMs - right.anchorMs;
        return byAnchor !== 0 ? byAnchor : compareCardId(left.cardId, right.cardId);
      })
      .map((entry) => ({
        cardId: entry.cardId,
        anchorMs: entry.anchorMs,
        features: { ...entry.features },
        score: entry.score,
        ...(entry.locked ? { locked: true } : {}),
        ...(entry.isStart ? { isStart: true } : {}),
        scoreIsFixed: entry.scoreIsFixed,
        bucket: geometry.bucketFor(entry.anchorMs)
      }));
  }

  private normalizeCandidate(candidate: FramePoolCandidate | null | undefined): StoredFrame | null {
    if (!candidate || typeof candidate.cardId !== 'string' || candidate.cardId.length === 0) {
      return null;
    }
    if (typeof candidate.anchorMs !== 'number' || !Number.isFinite(candidate.anchorMs)) return null;
    const features = normalizeFrameFeatures(candidate.features);
    const fixedScore =
      typeof candidate.score === 'number' && Number.isFinite(candidate.score)
        ? clampUnit(candidate.score)
        : null;
    const scoreIsFixed = fixedScore !== null;
    const score = fixedScore ?? clampUnit(this.scorerValue(features));
    return {
      cardId: candidate.cardId,
      anchorMs: this.normalizeAnchor(candidate.anchorMs),
      features,
      score,
      scoreIsFixed,
      locked: isFramePoolEntryLocked(candidate),
      isStart: candidate.isStart === true
    };
  }

  private normalizeAnchor(anchorMs: number): number {
    const nonNegative = Math.max(0, anchorMs);
    if (this.durationMsValue !== null) {
      return Math.min(nonNegative, this.durationMsValue);
    }
    return nonNegative;
  }

  private geometry(extraMaxAnchorMs = 0): BucketGeometry {
    const totalBuckets = Math.max(1, Math.floor(this.capacityValue / 2));
    const durationMs = this.durationMsValue;
    if (durationMs !== null && this.capacityValue <= 0) {
      return { totalBuckets, gapMs: 1, bucketFor: () => 0 };
    }
    if (durationMs !== null && this.capacityValue > 0) {
      const gapMs = durationMs / this.capacityValue;
      const lastStartMs = Math.max(0, durationMs - gapMs);
      if (totalBuckets <= 1) {
        return {
          totalBuckets,
          gapMs,
          bucketFor: () => 0
        };
      }
      const widthMs = lastStartMs / (totalBuckets - 1);
      return {
        totalBuckets,
        gapMs,
        bucketFor: (anchorMs: number) => {
          if (anchorMs >= lastStartMs) return totalBuckets - 1;
          if (!(widthMs > 0)) return 0;
          return Math.max(0, Math.min(totalBuckets - 2, Math.floor(anchorMs / widthMs)));
        }
      };
    }

    const gapMs = this.targetGapSecondsValue * 1000;
    let maxObservedMs = Math.max(0, extraMaxAnchorMs);
    for (const entry of this.entries.values()) {
      maxObservedMs = Math.max(maxObservedMs, entry.anchorMs);
    }
    let widthMs = 2 * gapMs;
    while (totalBuckets > 0 && maxObservedMs >= totalBuckets * widthMs) {
      widthMs *= 2;
    }
    return {
      totalBuckets,
      gapMs,
      bucketFor: (anchorMs: number) =>
        Math.max(0, Math.min(totalBuckets - 1, Math.floor(anchorMs / widthMs)))
    };
  }

  private coveredBucketCount(geometry: BucketGeometry): number {
    const covered = new Set<number>();
    for (const entry of this.entries.values()) {
      covered.add(geometry.bucketFor(entry.anchorMs));
    }
    return covered.size;
  }

  private pickVictim(candidate: StoredFrame): FramePoolEvaluation {
    const geometry = this.geometry(candidate.anchorMs);
    const candidateBucket = geometry.bucketFor(candidate.anchorMs);
    const counts = new Map<number, number>();
    for (const entry of this.entries.values()) {
      const bucket = geometry.bucketFor(entry.anchorMs);
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }

    const nodes = this.evaluateNodes(candidate, geometry);
    const candidateNode = nodes.find((node) => node.entry.cardId === candidate.cardId);
    if (!candidateNode) return { action: 'skip', reason: 'invalid_candidate' };
    const unlocked = [...this.entries.values()].some((entry) => !entry.locked);
    const candidateCreatesBucket = (counts.get(candidateBucket) ?? 0) === 0;
    const eligible: EvaluatedNode[] = [];
    for (const node of nodes) {
      if (node.entry.cardId === candidate.cardId || node.entry.locked) continue;
      const victimBucket = geometry.bucketFor(node.entry.anchorMs);
      const bucketCount = counts.get(victimBucket) ?? 0;
      if (victimBucket === candidateBucket) {
        if (bucketCount < 2) continue;
      } else if (bucketCount < 2) {
        continue;
      }
      if (candidateCreatesBucket) {
        eligible.push(node);
        continue;
      }
      if (
        candidate.score + UNIT_EPSILON >= node.entry.score + HYSTERESIS &&
        candidateNode.value > node.value
      ) {
        eligible.push(node);
      }
    }

    if (!unlocked) return { action: 'skip', reason: 'all_locked' };
    if (eligible.length === 0) {
      return {
        action: 'skip',
        reason:
          this.entries.size >= this.capacityValue ? 'no_redundant_victim' : 'capacity_reserved'
      };
    }
    eligible.sort(compareVictims);
    const victim = eligible[0]!;
    return {
      action: 'replace',
      victimCardId: victim.entry.cardId,
      victimBucket: geometry.bucketFor(victim.entry.anchorMs)
    };
  }

  private evaluateNodes(candidate: StoredFrame, geometry: BucketGeometry): EvaluatedNode[] {
    const entries = [...this.entries.values(), candidate].sort((left, right) => {
      const byAnchor = left.anchorMs - right.anchorMs;
      return byAnchor !== 0 ? byAnchor : compareCardId(left.cardId, right.cardId);
    });
    return entries.map((entry, index) => {
      const left = index > 0 ? entries[index - 1] : undefined;
      const right = index + 1 < entries.length ? entries[index + 1] : undefined;
      const leftGap = left ? entry.anchorMs - left.anchorMs : Number.POSITIVE_INFINITY;
      const rightGap = right ? right.anchorMs - entry.anchorMs : Number.POSITIVE_INFINITY;
      const deltaMs = Math.min(leftGap, rightGap);
      const timeScore = sat(deltaMs / geometry.gapMs);
      return {
        entry,
        value: (3 * entry.score + timeScore) / 4,
        deltaMs
      };
    });
  }
}

function compareVictims(left: EvaluatedNode, right: EvaluatedNode): number {
  if (left.value !== right.value) return left.value - right.value;
  if (left.deltaMs !== right.deltaMs) return left.deltaMs - right.deltaMs;
  if (left.entry.anchorMs !== right.entry.anchorMs) {
    return right.entry.anchorMs - left.entry.anchorMs;
  }
  return compareCardId(left.entry.cardId, right.entry.cardId);
}

function normalizeCapacity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function normalizeDuration(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function normalizeTargetGap(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TARGET_GAP_SECONDS;
  }
  return value;
}
