import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react';
import '../styles/button-stability.css';

export type StableActionButtonPhase = 'idle' | 'busy' | 'done' | 'failed';

export interface StableActionButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'disabled'
> {
  /** Resting label. Always reserved in the hidden sizing layer. */
  idleLabel: string;
  /** In-place busy label (loading / saving / testing / rotating …). */
  busyLabel?: string;
  /** In-place success label ("已保存" / "已复制" / "已引用"). */
  doneLabel?: string;
  /** In-place failure label. */
  failedLabel?: string;
  /** Extra labels that must also be kept inside the permanent sizing layer. */
  reserveLabels?: readonly string[];
  phase?: StableActionButtonPhase;
  /** Alias for `phase`, kept for older call sites. */
  state?: StableActionButtonPhase;
  /** Convenience booleans; take precedence over `phase` / `state`. */
  busy?: boolean;
  done?: boolean;
  disabled?: boolean;
  /** Leading glyph. Replaced by the spinner while busy, in the same fixed slot. */
  icon?: ReactNode;
  /** Static trailing content such as a shortcut <kbd>; mirrored into the sizer. */
  trailing?: ReactNode;
  /** Optional short detail (for example an FSRS interval preview). */
  detail?: string;
  /** Always reserve the detail slot width even while detail is empty. */
  detailSlot?: boolean;
  /** Render a small spinner inside a permanently reserved leading gutter while busy. */
  spinner?: boolean;
}

/**
 * Zero-jitter action button.
 *
 * Both the hidden sizing layer and the visible face are stacked in the same
 * CSS grid cell (`grid-area: 1 / 1`). The hidden layer always renders EVERY
 * label the button can ever show, so the browser resolves the maximum
 * intrinsic width/height once and the button never changes size when its
 * state switches between idle / busy / done / failed / disabled.
 */
export function StableActionButton({
  idleLabel,
  busyLabel,
  doneLabel,
  failedLabel,
  reserveLabels,
  phase = 'idle',
  state,
  busy = false,
  done = false,
  disabled = false,
  icon,
  trailing,
  detail,
  detailSlot = false,
  spinner = false,
  className,
  type = 'button',
  ...rest
}: StableActionButtonProps): ReactElement {
  const labels = Array.from(
    new Set(
      [
        idleLabel,
        busyLabel ?? idleLabel,
        doneLabel ?? idleLabel,
        failedLabel ?? idleLabel,
        ...(reserveLabels ?? [])
      ].filter((label): label is string => typeof label === 'string' && label.length > 0)
    )
  );

  const resolvedPhase = busy ? 'busy' : done ? 'done' : (phase ?? state ?? 'idle');
  const visibleLabel =
    resolvedPhase === 'busy'
      ? (busyLabel ?? idleLabel)
      : resolvedPhase === 'done'
        ? (doneLabel ?? idleLabel)
        : resolvedPhase === 'failed'
          ? (failedLabel ?? idleLabel)
          : idleLabel;
  const isBusy = resolvedPhase === 'busy';
  const hasDetailSlot = detailSlot || Boolean(detail);
  const classes = [
    'stable-action-button',
    spinner ? 'has-spinner' : '',
    isBusy ? 'is-busy' : '',
    className ?? ''
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type={type}
      className={classes}
      aria-busy={isBusy ? true : undefined}
      disabled={disabled || isBusy}
      data-phase={resolvedPhase}
      {...rest}
    >
      <span className="stable-action-button__sizer" aria-hidden="true" data-testid="sa-sizer">
        {labels.map((label) => (
          <span key={label} className="stable-action-button__sizer-label">
            {icon ? (
              <span className="stable-action-button__glyph" aria-hidden="true">
                {icon}
              </span>
            ) : null}
            <span>{label}</span>
            {trailing}
            {hasDetailSlot ? (
              <small className="stable-action-button__detail">{detail ?? ''}</small>
            ) : null}
          </span>
        ))}
      </span>
      <span className="stable-action-button__face" data-testid="sa-face">
        {icon && !isBusy ? (
          <span className="stable-action-button__glyph" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        {spinner && isBusy ? (
          <span className="stable-action-button__spinner" aria-hidden="true" />
        ) : null}
        <span className="stable-action-button__label">{visibleLabel}</span>
        {trailing}
        {hasDetailSlot ? (
          <small className="stable-action-button__detail">{detail ?? ''}</small>
        ) : null}
      </span>
    </button>
  );
}

export default StableActionButton;
