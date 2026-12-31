import type { TaskFramePreview } from '../../../shared/taskInspector';

export type FrameMarkVisualState = 'none' | 'useful' | 'duplicate' | 'unnecessary';
export type FrameMarkSource = 'none' | 'human' | 'agent';

export const FRAME_MARK_REASON_LABELS: Readonly<Record<string, string>> = {
  duplicate: '重复',
  talking_head: '纯口播',
  subtitle_only: '仅字幕',
  blurry: '模糊',
  off_topic: '无关',
  key_content: '关键内容',
  other: '其他'
};

export interface ResolvedDuplicateTarget {
  cardId: string;
  globalIndex: number;
  frameNumber: number;
  anchorLabel: string;
}

export interface FrameMarkLightboxInfo {
  hasMark: boolean;
  primaryText: string;
  primaryTone: Exclude<FrameMarkVisualState, 'none'>;
  duplicateTarget: ResolvedDuplicateTarget | null;
  secondaryPrefix: string | null;
  secondaryDuplicateTarget: ResolvedDuplicateTarget | null;
  unresolvedDuplicate: boolean;
}

export interface FrameMarkDisplay {
  effectiveValue: 'useful' | 'unnecessary' | null;
  visualState: FrameMarkVisualState;
  source: FrameMarkSource;
  badgeText: string | null;
  duplicateHintText: string | null;
  duplicateTarget: ResolvedDuplicateTarget | null;
  reasonLabel: string | null;
  cardClassName: string;
  badgeClassName: string;
  tooltip: string | null;
  lightbox: FrameMarkLightboxInfo;
}

export interface FilteredGalleryFrame<T extends TaskFramePreview = TaskFramePreview> {
  frame: T;
  globalIndex: number;
  frameNumber: number;
  mark: FrameMarkDisplay;
}

export interface GalleryWasteFilterResult<T extends TaskFramePreview = TaskFramePreview> {
  allItems: FilteredGalleryFrame<T>[];
  visibleItems: FilteredGalleryFrame<T>[];
  hiddenCount: number;
  wasteCount: number;
  isHiding: boolean;
}

/** Map a backend reason code to its concise Chinese display label. */
export function formatFrameMarkReason(reason: string | null | undefined): string | null {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  return FRAME_MARK_REASON_LABELS[trimmed] ?? trimmed;
}

/** Build a cardId -> original global 0-based index & 1-based `#N` lookup map. */
export function buildFrameIndexMap(
  frames: ReadonlyArray<Pick<TaskFramePreview, 'cardId' | 'anchorLabel'>>
): Map<string, ResolvedDuplicateTarget> {
  const map = new Map<string, ResolvedDuplicateTarget>();
  frames.forEach((frame, index) => {
    if (!frame.cardId) return;
    map.set(frame.cardId, {
      cardId: frame.cardId,
      globalIndex: index,
      frameNumber: index + 1,
      anchorLabel: frame.anchorLabel?.trim() || ''
    });
  });
  return map;
}

function formatDuplicateRef(target: ResolvedDuplicateTarget): string {
  return target.anchorLabel
    ? `同 #${target.frameNumber} · ${target.anchorLabel}`
    : `同 #${target.frameNumber}`;
}

function formatAgentSummary(
  value: 'useful' | 'unnecessary',
  reasonLabel: string | null,
  isDuplicate: boolean
): string {
  if (value === 'useful') {
    return reasonLabel ? `有用 · ${reasonLabel}` : '有用';
  }
  if (isDuplicate) {
    return '重复';
  }
  if (reasonLabel) return reasonLabel;
  return '废帧';
}

function aiUnnecessaryBadge(reason: string | null | undefined): string {
  switch ((reason ?? '').trim()) {
    case 'talking_head':
      return 'AI·纯口播';
    case 'subtitle_only':
      return 'AI·仅字幕';
    case 'blurry':
      return 'AI·模糊';
    case 'off_topic':
      return 'AI·无关';
    default:
      return 'AI·废';
  }
}

/**
 * Resolve visual state, badge text, tooltip, and lightbox details for a frame.
 * Priority rule: human `userFrameValue` always overrides `agentFrameValue`.
 */
export function resolveFrameMarkDisplay(
  frame: Pick<
    TaskFramePreview,
    'userFrameValue' | 'agentFrameValue' | 'agentReason' | 'agentDuplicateOf'
  >,
  frameIndexMap: ReadonlyMap<string, ResolvedDuplicateTarget>
): FrameMarkDisplay {
  const humanValue = frame.userFrameValue ?? null;
  const agentValue = frame.agentFrameValue ?? null;
  const reasonCode = typeof frame.agentReason === 'string' ? frame.agentReason.trim() : '';
  const reasonLabel = formatFrameMarkReason(reasonCode);
  const duplicateOfId =
    typeof frame.agentDuplicateOf === 'string' ? frame.agentDuplicateOf.trim() : '';
  const duplicateTarget = duplicateOfId ? (frameIndexMap.get(duplicateOfId) ?? null) : null;
  const agentIsDuplicate =
    agentValue === 'unnecessary' && (Boolean(duplicateOfId) || reasonCode === 'duplicate');

  const agentPastSummary = agentValue
    ? formatAgentSummary(agentValue, reasonLabel, agentIsDuplicate)
    : null;

  if (humanValue) {
    const isUseful = humanValue === 'useful';
    const visualState: FrameMarkVisualState = isUseful ? 'useful' : 'unnecessary';
    const baseTooltip = isUseful ? '人工标记为有用' : '人工标记为废帧';
    const secondarySuffix = agentPastSummary
      ? `（AI 曾标：${agentPastSummary}${
          agentIsDuplicate && duplicateTarget ? ` · ${formatDuplicateRef(duplicateTarget)}` : ''
        }）`
      : '';
    return {
      effectiveValue: humanValue,
      visualState,
      source: 'human',
      badgeText: isUseful ? '有用' : '废',
      duplicateHintText: null,
      duplicateTarget: null,
      reasonLabel,
      cardClassName: isUseful ? 'is-useful is-human-mark' : 'is-unnecessary is-human-mark',
      badgeClassName: isUseful ? 'frame-mark-label useful is-human' : 'frame-mark-label unnecessary is-human',
      tooltip: `${baseTooltip}${secondarySuffix}`,
      lightbox: {
        hasMark: true,
        primaryText: isUseful ? '人工：有用' : '人工：废帧',
        primaryTone: visualState,
        duplicateTarget: null,
        secondaryPrefix: agentPastSummary ? `AI 曾标：${agentPastSummary}` : null,
        secondaryDuplicateTarget: agentIsDuplicate ? duplicateTarget : null,
        unresolvedDuplicate: false
      }
    };
  }

  if (agentValue === 'useful') {
    const tooltip = reasonLabel
      ? `AI 标记为有用 · 原因：${reasonLabel}`
      : 'AI 标记为有用';
    return {
      effectiveValue: 'useful',
      visualState: 'useful',
      source: 'agent',
      badgeText: 'AI·有用',
      duplicateHintText: null,
      duplicateTarget: null,
      reasonLabel,
      cardClassName: 'is-useful is-agent-mark',
      badgeClassName: 'frame-mark-label useful is-agent',
      tooltip,
      lightbox: {
        hasMark: true,
        primaryText: reasonLabel ? `AI 标记：有用 · 原因：${reasonLabel}` : 'AI 标记：有用',
        primaryTone: 'useful',
        duplicateTarget: null,
        secondaryPrefix: null,
        secondaryDuplicateTarget: null,
        unresolvedDuplicate: false
      }
    };
  }

  if (agentValue === 'unnecessary') {
    if (agentIsDuplicate) {
      const dupText = duplicateTarget ? `同 #${duplicateTarget.frameNumber}` : null;
      const tooltip = duplicateTarget
        ? `AI 标记为废帧 · 原因：重复（${formatDuplicateRef(duplicateTarget)}）`
        : 'AI 标记为废帧 · 原因：重复';
      return {
        effectiveValue: 'unnecessary',
        visualState: 'duplicate',
        source: 'agent',
        badgeText: 'AI·重复',
        duplicateHintText: dupText,
        duplicateTarget,
        reasonLabel: '重复',
        cardClassName: 'is-duplicate is-agent-mark',
        badgeClassName: 'frame-mark-label unnecessary is-agent is-duplicate',
        tooltip,
        lightbox: {
          hasMark: true,
          primaryText: 'AI 标记：重复',
          primaryTone: 'duplicate',
          duplicateTarget,
          secondaryPrefix: null,
          secondaryDuplicateTarget: null,
          unresolvedDuplicate: Boolean(duplicateOfId) && !duplicateTarget
        }
      };
    }

    const label = aiUnnecessaryBadge(reasonCode);
    const tooltip = reasonLabel
      ? `AI 标记为废帧 · 原因：${reasonLabel}`
      : 'AI 标记为废帧';
    return {
      effectiveValue: 'unnecessary',
      visualState: 'unnecessary',
      source: 'agent',
      badgeText: label,
      duplicateHintText: null,
      duplicateTarget: null,
      reasonLabel,
      cardClassName: 'is-unnecessary is-agent-mark',
      badgeClassName: 'frame-mark-label unnecessary is-agent',
      tooltip,
      lightbox: {
        hasMark: true,
        primaryText: reasonLabel ? `AI 标记：废帧 · 原因：${reasonLabel}` : 'AI 标记：废帧',
        primaryTone: 'unnecessary',
        duplicateTarget: null,
        secondaryPrefix: null,
        secondaryDuplicateTarget: null,
        unresolvedDuplicate: false
      }
    };
  }

  return {
    effectiveValue: null,
    visualState: 'none',
    source: 'none',
    badgeText: null,
    duplicateHintText: null,
    duplicateTarget: null,
    reasonLabel: null,
    cardClassName: '',
    badgeClassName: '',
    tooltip: null,
    lightbox: {
      hasMark: false,
      primaryText: '',
      primaryTone: 'useful',
      duplicateTarget: null,
      secondaryPrefix: null,
      secondaryDuplicateTarget: null,
      unresolvedDuplicate: false
    }
  };
}

export function isEffectiveWasteMark(mark: Pick<FrameMarkDisplay, 'visualState'>): boolean {
  return mark.visualState === 'unnecessary' || mark.visualState === 'duplicate';
}

/**
 * Filter gallery frames strictly for frontend viewing without mutating original
 * frames, global `#N` indices, MCP packs, or anchors.
 */
export function buildFilteredGalleryFrames<T extends TaskFramePreview>(
  frames: readonly T[],
  hideWaste: boolean
): GalleryWasteFilterResult<T> {
  const indexMap = buildFrameIndexMap(frames);
  const allItems: FilteredGalleryFrame<T>[] = frames.map((frame, globalIndex) => ({
    frame,
    globalIndex,
    frameNumber: globalIndex + 1,
    mark: resolveFrameMarkDisplay(frame, indexMap)
  }));
  const wasteCount = allItems.filter((item) => isEffectiveWasteMark(item.mark)).length;
  const isHiding = hideWaste && wasteCount > 0;
  const visibleItems = isHiding
    ? allItems.filter((item) => !isEffectiveWasteMark(item.mark))
    : allItems;
  const hiddenCount = isHiding ? allItems.length - visibleItems.length : 0;
  return {
    allItems,
    visibleItems,
    hiddenCount,
    wasteCount,
    isHiding
  };
}

/** Remove hidden/missing card IDs from the active selection so batch actions never hit invisible cards. */
export function pruneSelectionToVisible(
  selectedCardIds: ReadonlySet<string>,
  visibleCardIds: ReadonlySet<string>
): Set<string> {
  let changed = false;
  const next = new Set<string>();
  for (const id of selectedCardIds) {
    if (visibleCardIds.has(id)) next.add(id);
    else changed = true;
  }
  return changed ? next : new Set(selectedCardIds);
}

/** Format gallery range label with optional hidden-waste count suffix. */
export function formatGalleryRangeLabel(baseRangeLabel: string, hiddenCount: number): string {
  if (hiddenCount <= 0) return baseRangeLabel;
  return `${baseRangeLabel} · 已隐藏 ${hiddenCount} 张废帧`;
}

export interface LightboxTarget {
  cardId: string;
  fallbackIndex: number;
}

export type FrameMarkMenuState = { kind: 'batch' } | { kind: 'single'; cardId: string } | null;

export interface ResolvedLightboxState<T extends TaskFramePreview = TaskFramePreview> {
  activeItem: FilteredGalleryFrame<T> | null;
  activeIndex: number | null;
  targetMissing: boolean;
  shouldCloseSingleMarkMenu: boolean;
  nextTarget: LightboxTarget | null;
}

/**
 * Resolve the lightbox view by locked `cardId` rather than transient array index.
 * Predecessor changes keep the target locked to its frame while updating index/page;
 * if the target frame itself disappears, callers close any open single-frame mark menu
 * and smoothly land on an adjacent remaining visible frame (or close if empty).
 */
export function resolveLightboxState<T extends TaskFramePreview>(
  target: LightboxTarget | null,
  visibleItems: readonly FilteredGalleryFrame<T>[],
  markMenu: FrameMarkMenuState
): ResolvedLightboxState<T> {
  if (!target) {
    return {
      activeItem: null,
      activeIndex: null,
      targetMissing: false,
      shouldCloseSingleMarkMenu: markMenu?.kind === 'single',
      nextTarget: null
    };
  }
  if (visibleItems.length === 0) {
    return {
      activeItem: null,
      activeIndex: null,
      targetMissing: true,
      shouldCloseSingleMarkMenu: markMenu?.kind === 'single',
      nextTarget: null
    };
  }
  const foundIdx = visibleItems.findIndex((item) => item.frame.cardId === target.cardId);
  if (foundIdx >= 0) {
    return {
      activeItem: visibleItems[foundIdx]!,
      activeIndex: foundIdx,
      targetMissing: false,
      shouldCloseSingleMarkMenu: markMenu?.kind === 'single' && markMenu.cardId !== target.cardId,
      nextTarget:
        foundIdx === target.fallbackIndex
          ? target
          : { cardId: target.cardId, fallbackIndex: foundIdx }
    };
  }
  const fallbackIdx = Math.min(Math.max(0, target.fallbackIndex), visibleItems.length - 1);
  const fallbackItem = visibleItems[fallbackIdx]!;
  return {
    activeItem: fallbackItem,
    activeIndex: fallbackIdx,
    targetMissing: true,
    shouldCloseSingleMarkMenu: markMenu?.kind === 'single',
    nextTarget: { cardId: fallbackItem.frame.cardId, fallbackIndex: fallbackIdx }
  };
}

/** Return the locked cardId only when the single-frame mark menu matches the active frame. */
export function resolveSingleMarkSubmitTarget(
  markMenu: FrameMarkMenuState,
  activeLightboxCardId: string | null
): string | null {
  if (markMenu?.kind !== 'single') return null;
  if (!activeLightboxCardId || markMenu.cardId !== activeLightboxCardId) return null;
  return markMenu.cardId;
}

/** Pure transition helper reconciling lightbox target, single mark menu, and page start. */
export function reconcileLightboxTransition<T extends TaskFramePreview>(input: {
  target: LightboxTarget | null;
  markMenu: FrameMarkMenuState;
  visibleItems: readonly FilteredGalleryFrame<T>[];
  windowSize: number;
}): {
  target: LightboxTarget | null;
  markMenu: FrameMarkMenuState;
  activeItem: FilteredGalleryFrame<T> | null;
  activeIndex: number | null;
  windowStart: number | null;
  targetMissing: boolean;
} {
  const resolved = resolveLightboxState(input.target, input.visibleItems, input.markMenu);
  const safeSize = Math.max(1, Math.floor(input.windowSize));
  const windowStart =
    resolved.activeIndex !== null ? Math.floor(resolved.activeIndex / safeSize) * safeSize : null;
  return {
    target: resolved.nextTarget,
    markMenu: resolved.shouldCloseSingleMarkMenu ? null : input.markMenu,
    activeItem: resolved.activeItem,
    activeIndex: resolved.activeIndex,
    windowStart,
    targetMissing: resolved.targetMissing
  };
}

export interface FrameMarkOverrideEntry {
  value: 'useful' | 'unnecessary' | null;
  writtenSeq: number;
}

let globalFrameMarkOpSeq = 0;

/** Monotonic sequence shared between snapshot fetch starts and local frame mark writes. */
export function nextFrameMarkOpSeq(): number {
  globalFrameMarkOpSeq += 1;
  return globalFrameMarkOpSeq;
}

/**
 * Record local mark overrides tagged with their write completion sequence.
 * Accepts all submitted entries (not only `result.changed`) so repeating the
 * same value after a cross-window update still converges cleanly.
 */
export function recordFrameMarkOverrides(
  previous: Readonly<Record<string, FrameMarkOverrideEntry>>,
  entries: ReadonlyArray<{ cardId: string; value: 'useful' | 'unnecessary' | null }>,
  writtenSeq: number
): Record<string, FrameMarkOverrideEntry> {
  if (entries.length === 0) return previous as Record<string, FrameMarkOverrideEntry>;
  const next: Record<string, FrameMarkOverrideEntry> = { ...previous };
  for (const entry of entries) {
    next[entry.cardId] = { value: entry.value, writtenSeq };
  }
  return next;
}

/**
 * Reclaim overrides written before the latest landed snapshot began reading.
 * Overrides written while that snapshot was in flight remain active to prevent flicker.
 */
export function reconcileMarkOverrides(
  overrides: Readonly<Record<string, FrameMarkOverrideEntry>>,
  snapshotFetchSeq: number | undefined
): Record<string, FrameMarkOverrideEntry> {
  if (typeof snapshotFetchSeq !== 'number') {
    return overrides as Record<string, FrameMarkOverrideEntry>;
  }
  let pruned = false;
  const next: Record<string, FrameMarkOverrideEntry> = {};
  for (const [cardId, entry] of Object.entries(overrides)) {
    if (entry.writtenSeq <= snapshotFetchSeq) {
      pruned = true;
    } else {
      next[cardId] = entry;
    }
  }
  return pruned ? next : (overrides as Record<string, FrameMarkOverrideEntry>);
}

/**
 * Resolve effective `userFrameValue` on read so stale local overrides yield
 * immediately on the same render a newer snapshot lands.
 */
export function resolveEffectiveUserFrameValue(
  cardId: string,
  snapshotValue: 'useful' | 'unnecessary' | null | undefined,
  overrides: Readonly<Record<string, FrameMarkOverrideEntry>>,
  snapshotFetchSeq: number | undefined
): 'useful' | 'unnecessary' | undefined {
  const entry = Object.prototype.hasOwnProperty.call(overrides, cardId)
    ? overrides[cardId]
    : undefined;
  if (!entry) return snapshotValue ?? undefined;
  if (typeof snapshotFetchSeq === 'number' && entry.writtenSeq <= snapshotFetchSeq) {
    return snapshotValue ?? undefined;
  }
  return entry.value ?? undefined;
}
