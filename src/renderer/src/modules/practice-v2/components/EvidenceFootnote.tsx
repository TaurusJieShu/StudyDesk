import type { ReactElement } from 'react';
import type { EvidenceResolutionV2, EvidenceTargetV2 } from '../../../../../shared/practiceV2';
import {
  PracticeV2ArrowRightIcon,
  PracticeV2NoteIcon,
  PracticeV2PlayIcon,
  PracticeV2SourceIcon
} from './PracticeV2Icons';

export interface EvidenceFootnoteProps {
  resolution: EvidenceResolutionV2 | null;
  loading?: boolean;
  onOpenEvidence: () => void | Promise<unknown>;
  shortcut?: string;
  className?: string;
}

export interface EvidenceFootnotePresentation {
  label: string;
  detail: string | null;
  degraded: boolean;
  canOpen: boolean;
}

function targetForResolution(resolution: EvidenceResolutionV2 | null): EvidenceTargetV2 | null {
  if (!resolution) return null;
  return resolution.target;
}

function iconKind(target: EvidenceTargetV2 | null): 'video' | 'pdf' | 'note' | 'manual' | 'none' {
  if (!target) return 'none';
  if (target.kind === 'video_card') return 'video';
  if (target.kind === 'pdf_excerpt') return 'pdf';
  if (target.kind === 'vault_note') return 'note';
  return 'manual';
}

export function describeEvidenceFootnote(
  resolution: EvidenceResolutionV2 | null,
  loading = false
): EvidenceFootnotePresentation {
  if (loading) {
    return { label: '正在核对来源…', detail: null, degraded: false, canOpen: false };
  }
  if (!resolution) {
    return { label: '来源待核对', detail: null, degraded: true, canOpen: true };
  }
  switch (resolution.status) {
    case 'ready':
      return {
        label: resolution.displayLabel || '查看来源',
        detail: resolution.displayDetail || null,
        degraded: false,
        canOpen: true
      };
    case 'partial':
      return {
        label: resolution.displayLabel || '查看来源',
        detail: resolution.displayDetail || '仅定位到部分内容',
        degraded: true,
        canOpen: true
      };
    case 'missing':
      return {
        label: resolution.displayLabel || '原素材已移除',
        detail: resolution.displayDetail || '仅保留题面文字',
        degraded: true,
        canOpen: true
      };
    case 'changed':
      return {
        label: resolution.displayLabel || '来源已变化',
        detail: resolution.displayDetail || '点击重新核对',
        degraded: true,
        canOpen: true
      };
    case 'disabled':
    case 'invalid':
    case 'unknown':
      return {
        label: resolution.displayLabel || '来源暂不可用',
        detail: resolution.displayDetail || resolution.reason || '可在题库重新关联',
        degraded: true,
        canOpen: true
      };
    default:
      return {
        label: resolution.displayLabel || '来源待核对',
        detail: resolution.displayDetail || null,
        degraded: true,
        canOpen: true
      };
  }
}

/**
 * Quiet source footnote. The component never claims navigation succeeded:
 * it only invokes the supplied resolver/opener and reflects the latest
 * EvidenceResolutionV2 returned by the host.
 */
export function EvidenceFootnote({
  resolution,
  loading = false,
  onOpenEvidence,
  shortcut,
  className
}: EvidenceFootnoteProps): ReactElement {
  const presentation = describeEvidenceFootnote(resolution, loading);
  const kind = iconKind(targetForResolution(resolution));
  const classes = ['pv2-evidence', presentation.degraded ? 'is-degraded' : '', className ?? '']
    .filter(Boolean)
    .join(' ');
  const detail = presentation.detail;

  return (
    <div
      className={classes}
      data-testid="practice-v2-evidence-footnote"
      data-status={resolution?.status ?? (loading ? 'loading' : 'none')}
    >
      <button
        type="button"
        className="pv2-evidence__button"
        onClick={() => {
          if (presentation.canOpen) void onOpenEvidence();
        }}
        disabled={!presentation.canOpen}
        aria-label={`${presentation.label}${detail ? `，${detail}` : ''}`}
        title={`${presentation.label}${detail ? ` · ${detail}` : ''}`}
      >
        <span className="pv2-evidence__icon" aria-hidden="true">
          {kind === 'video' ? (
            <PracticeV2PlayIcon size={14} />
          ) : kind === 'note' ? (
            <PracticeV2NoteIcon size={14} />
          ) : (
            <PracticeV2SourceIcon size={14} />
          )}
        </span>
        <span className="pv2-evidence__label">{presentation.label}</span>
        {detail ? <span className="pv2-evidence__detail">{detail}</span> : null}
        {shortcut ? <kbd className="pv2-evidence__shortcut pv2-kbd">{shortcut}</kbd> : null}
        {presentation.canOpen && !presentation.degraded ? (
          <span className="pv2-evidence__arrow" aria-hidden="true">
            <PracticeV2ArrowRightIcon size={12} />
          </span>
        ) : null}
      </button>
    </div>
  );
}
