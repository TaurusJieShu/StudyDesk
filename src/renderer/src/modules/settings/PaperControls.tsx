import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement
} from 'react';
import { CheckIcon, ChevronDownIcon } from './settingsIcons';
import {
  bindFloatingDismissListeners,
  computeFloatingPlacement,
  focusElementSafely,
  getScrollClippingBounds,
  isCoveredByExternalModal,
  isImeKeyEvent,
  type FloatingPlacement
} from '../../ui/TaskMaterialDrawer';

export function ToggleSwitch({
  checked,
  onChange,
  label,
  disabled = false,
  testId
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  testId?: string;
}): ReactElement {
  return (
    <div className="qoder-switch-row">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        className={`qoder-switch${checked ? ' is-checked' : ''}`}
        onClick={() => onChange(!checked)}
        data-testid={testId}
      >
        <span className="qoder-switch-thumb" aria-hidden="true" />
      </button>
    </div>
  );
}

export function SwitchOptionRow({
  checked,
  onChange,
  title,
  description,
  disabled = false,
  testId
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  title: string;
  description?: string;
  disabled?: boolean;
  testId?: string;
}): ReactElement {
  return (
    <div className="qoder-option-row">
      <div className="qoder-option-copy">
        <strong>{title}</strong>
        {description ? <p>{description}</p> : null}
      </div>
      <ToggleSwitch
        checked={checked}
        onChange={onChange}
        label={title}
        disabled={disabled}
        testId={testId}
      />
    </div>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  testIdPrefix
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean; hint?: string }>;
  onChange: (value: T) => void;
  ariaLabel: string;
  testIdPrefix?: string;
}): ReactElement {
  return (
    <div className="qoder-segmented" role="radiogroup" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          disabled={option.disabled}
          title={option.hint}
          className={`qoder-segment${value === option.value ? ' is-active' : ''}`}
          onClick={() => {
            if (!option.disabled) onChange(option.value);
          }}
          data-testid={testIdPrefix ? `${testIdPrefix}-${option.value}` : undefined}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export interface PaperSelectOption<T extends string> {
  value: T;
  label: string;
}

export function nextPaperSelectIndex(current: number, delta: number, count: number): number {
  if (count <= 0) return -1;
  if (current < 0) return delta >= 0 ? 0 : count - 1;
  return (current + delta + count) % count;
}

/** Custom rounded paper dropdown — no native `<select>` styling, floats above layout without shifting siblings. */
export function PaperSelect<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  testId,
  label
}: {
  value: T;
  options: readonly PaperSelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  testId?: string;
  label?: string;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<FloatingPlacement | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const listboxId = useId();

  const selected = options.find((item) => item.value === value) ?? options[0];

  const computePlacement = useCallback((): FloatingPlacement | null => {
    const btn = triggerRef.current;
    if (!btn || typeof btn.getBoundingClientRect !== 'function') return null;
    const rect = btn.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height && !rect.top && !rect.bottom)) return null;
    return computeFloatingPlacement(rect, {
      preferredWidth: Math.max(rect.width, 180),
      minWidth: 180,
      estimatedHeight: Math.min(options.length * 34 + 12, 280),
      ...getScrollClippingBounds(btn)
    });
  }, [options.length]);

  const focusOptionAt = useCallback((index: number): void => {
    const menu = menuRef.current;
    if (!menu || typeof menu.querySelectorAll !== 'function') return;
    const nodes = menu.querySelectorAll<HTMLElement>('[role="option"]');
    const node =
      (typeof nodes.item === 'function' ? nodes.item(index) : undefined) ?? nodes[index] ?? null;
    if (!node) return;
    focusElementSafely(node);
    if (typeof node.scrollIntoView === 'function') {
      try {
        node.scrollIntoView({ block: 'nearest' });
      } catch {
        // Synthetic nodes in offline tests do not scroll.
      }
    }
  }, []);

  const openMenu = useCallback(
    (focusIndex?: number): void => {
      const initialIndex =
        focusIndex !== undefined && focusIndex >= 0 && focusIndex < options.length
          ? focusIndex
          : Math.max(
              0,
              options.findIndex((item) => item.value === value)
            );
      setPlacement(computePlacement());
      setActiveIndex(initialIndex);
      setOpen(true);
    },
    [computePlacement, options, value]
  );

  const closeMenu = useCallback((restoreFocus = false): void => {
    setOpen(false);
    if (restoreFocus) focusElementSafely(triggerRef.current);
  }, []);

  useEffect(() => {
    if (!open) return;
    const updatePlacement = (): void => {
      const next = computePlacement();
      if (next) setPlacement(next);
    };
    updatePlacement();
    focusOptionAt(activeIndexRef.current);
    const unbind = bindFloatingDismissListeners(
      window,
      document,
      rootRef.current,
      () => menuRef.current,
      {
        onDismiss: ({ restoreFocus }) => closeMenu(restoreFocus),
        closeOnScroll: true,
        isBlockedByTopLayer: () => isCoveredByExternalModal(rootRef.current, document)
      }
    );
    window.addEventListener('resize', updatePlacement);
    return () => {
      unbind();
      window.removeEventListener('resize', updatePlacement);
    };
  }, [open, computePlacement, closeMenu, focusOptionAt]);

  const chooseOption = useCallback(
    (index: number): void => {
      const option = options[index];
      if (option) onChange(option.value);
      closeMenu(true);
    },
    [closeMenu, onChange, options]
  );

  const handleListKeyDown = (event: ReactKeyboardEvent): void => {
    if (isImeKeyEvent(event)) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const next = nextPaperSelectIndex(
        activeIndex,
        event.key === 'ArrowDown' ? 1 : -1,
        options.length
      );
      setActiveIndex(next);
      focusOptionAt(next);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      const next = event.key === 'Home' ? 0 : options.length - 1;
      setActiveIndex(next);
      focusOptionAt(next);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      chooseOption(activeIndex);
    }
  };

  return (
    <div className="paper-select-root" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`paper-select-trigger${open ? ' is-open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-label={ariaLabel}
        onClick={() => {
          if (open) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={(event) => {
          if (isImeKeyEvent(event)) return;
          if (
            !open &&
            (event.key === 'ArrowDown' ||
              event.key === 'ArrowUp' ||
              event.key === 'Enter' ||
              event.key === ' ')
          ) {
            event.preventDefault();
            event.stopPropagation();
            openMenu();
          } else if (
            open &&
            (event.key === 'ArrowDown' ||
              event.key === 'ArrowUp' ||
              event.key === 'Home' ||
              event.key === 'End')
          ) {
            handleListKeyDown(event);
          }
        }}
        data-testid={testId}
      >
        <span>{selected?.label ?? ''}</span>
        <ChevronDownIcon size={14} className="paper-select-chevron" />
      </button>
      {open && placement ? (
        <div
          ref={menuRef}
          id={listboxId}
          style={{
            position: 'fixed',
            top: placement.top,
            bottom: placement.bottom,
            left: placement.left,
            width: placement.width,
            maxHeight: placement.maxHeight,
            overflowY: 'auto',
            zIndex: 1400
          }}
          data-placement={placement.placement}
          role="listbox"
          aria-label={label ?? ariaLabel}
          className="paper-select-menu"
          onKeyDown={handleListKeyDown}
          data-testid={testId ? `${testId}-menu` : undefined}
        >
          {options.map((option, index) => {
            const active = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={active}
                tabIndex={-1}
                className={`paper-select-option${active ? ' is-selected' : ''}${index === activeIndex ? ' is-active' : ''}`}
                onFocus={() => setActiveIndex(index)}
                onClick={() => {
                  onChange(option.value);
                  closeMenu(true);
                }}
                data-value={option.value}
              >
                <span>{option.label}</span>
                {active ? <CheckIcon size={13} /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
