import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  SHORTCUT_CAPTURE_MAX_MS,
  SHORTCUT_COMMANDS,
  SHORTCUT_SCOPES,
  applyShortcutOverride,
  buildShortcutRows,
  countShortcutStatuses,
  filterShortcutRows,
  formatShortcutKeycaps,
  isShortcutModified,
  isImeComposingKeyEvent,
  validateShortcutKeyEvent,
  type ShortcutCommandId,
  type ShortcutFilterStatus,
  type ShortcutOverrides,
  type ShortcutRowState
} from '../../../../shared/shortcutRegistry';
import { resolveDesktopPlatform } from '../../../../shared/shortcutLabels';
import {
  CloseIcon,
  KeyboardIcon,
  RefreshIcon,
  SearchIcon
} from './settingsIcons';
import { StableActionButton } from '../../ui/StableActionButton';

export interface ShortcutSettingsPanelProps {
  overrides: ShortcutOverrides;
  saving?: boolean;
  onSaveOverrides: (next: ShortcutOverrides) => Promise<boolean>;
  platform?: string;
  initialFilter?: ShortcutFilterStatus;
  initialOverrides?: ShortcutOverrides;
  captureTimeoutMs?: number;
}

const FILTER_ITEMS: ReadonlyArray<{
  id: ShortcutFilterStatus;
  label: string;
  dotClass: string;
}> = [
  { id: 'all', label: '全部', dotClass: 'is-all' },
  { id: 'modified', label: '已修改', dotClass: 'is-modified' },
  { id: 'unassigned', label: '未分配', dotClass: 'is-unassigned' },
  { id: 'conflict', label: '冲突', dotClass: 'is-conflict' }
];



export function ShortcutSettingsPanel({
  overrides,
  saving = false,
  onSaveOverrides,
  platform,
  initialFilter = 'all',
  initialOverrides,
  captureTimeoutMs = SHORTCUT_CAPTURE_MAX_MS
}: ShortcutSettingsPanelProps): ReactElement {
  const resolvedPlatform = platform ?? resolveDesktopPlatform();
  const [filter, setFilter] = useState<ShortcutFilterStatus>(initialFilter);
  const [query, setQuery] = useState('');
  const [recordingId, setRecordingId] = useState<ShortcutCommandId | null>(null);
  const [recordingHint, setRecordingHint] = useState<string | null>(null);
  const [localSaving, setLocalSaving] = useState(false);
  const [flashSaved, setFlashSaved] = useState<Record<string, boolean>>({});
  const flashTimersRef = useRef<Record<string, number>>({});
  const searchInputRef = useRef<HTMLInputElement>(null);
  const managerRef = useRef<HTMLDivElement>(null);
  const [compactLayout, setCompactLayout] = useState(false);
  const keycapButtonsRef = useRef<Partial<Record<ShortcutCommandId, HTMLButtonElement | null>>>({});
  const recordingIdRef = useRef<ShortcutCommandId | null>(null);
  recordingIdRef.current = recordingId;

  const baseOverrides = initialOverrides ?? overrides;
  const rows = useMemo(() => buildShortcutRows(baseOverrides), [baseOverrides]);
  const counts = useMemo(() => countShortcutStatuses(rows), [rows]);
  const filteredRows = useMemo(
    () => filterShortcutRows(rows, filter, query, resolvedPlatform),
    [rows, filter, query, resolvedPlatform]
  );

  const busy = saving || localSaving;

  // B09: measure available panel width (not viewport width, which includes settings sidebars).
  // When narrow, move the filter rail above the rows so titles never wrap into columns.
  useEffect(() => {
    const el = managerRef.current;
    if (!el || typeof window === 'undefined') return undefined;
    const check = (): void => {
      const width = el.getBoundingClientRect().width;
      if (width > 0) setCompactLayout(width < 640);
    };
    check();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(check);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  // Lock global shortcut dispatch while capturing a new binding.
  useEffect(() => {
    if (recordingId === null) return undefined;
    (window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture = true;
    void window.studydesk?.setShortcutCaptureActive?.(true);
    return () => {
      (window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture = false;
      void window.studydesk?.setShortcutCaptureActive?.(false);
    };
  }, [recordingId]);

  const cancelRecording = useCallback((restoreFocus: boolean): void => {
    const activeId = recordingIdRef.current;
    recordingIdRef.current = null;
    setRecordingId(null);
    setRecordingHint(null);
    if (restoreFocus && activeId) {
      keycapButtonsRef.current[activeId]?.focus();
    }
  }, []);
  const cancelRecordingRef = useRef(cancelRecording);
  cancelRecordingRef.current = cancelRecording;

  // Unified cancellation for window blur, visibility loss, local timeout and main-process cancel notice.
  useEffect(() => {
    if (!recordingId) return undefined;
    const onBlur = (): void => {
      cancelRecordingRef.current(true);
    };
    const onVisibilityChange = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        cancelRecordingRef.current(true);
      }
    };
    const onUiCommand = (command: unknown): void => {
      if (command === 'cancel-shortcut-capture') cancelRecordingRef.current(true);
    };
    const timer = window.setTimeout(() => {
      cancelRecordingRef.current(true);
    }, captureTimeoutMs);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pagehide', onBlur);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    const unsubUi = window.studydesk?.onUiCommand?.(onUiCommand);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pagehide', onBlur);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      unsubUi?.();
    };
  }, [recordingId, captureTimeoutMs]);

  const flashRowSaved = useCallback((commandId: string): void => {
    setFlashSaved((prev) => ({ ...prev, [commandId]: true }));
    const prevTimer = flashTimersRef.current[commandId];
    if (prevTimer) window.clearTimeout(prevTimer);
    flashTimersRef.current[commandId] = window.setTimeout(() => {
      setFlashSaved((prev) => {
        if (!prev[commandId]) return prev;
        const next = { ...prev };
        delete next[commandId];
        return next;
      });
      delete flashTimersRef.current[commandId];
    }, 1200);
  }, []);

  useEffect(() => {
    const timers = flashTimersRef.current;
    return () => {
      for (const timer of Object.values(timers)) window.clearTimeout(timer);
    };
  }, []);

  const commitOverrides = useCallback(
    async (next: ShortcutOverrides, changedIds: ShortcutCommandId[] = []): Promise<boolean> => {
      setLocalSaving(true);
      try {
        const ok = await onSaveOverrides(next);
        if (ok) for (const id of changedIds) flashRowSaved(id);
        return ok;
      } finally {
        setLocalSaving(false);
      }
    },
    [onSaveOverrides, flashRowSaved]
  );

  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (event.key === 'Escape' && !isImeComposingKeyEvent(event)) {
        cancelRecording(true);
        return;
      }
      if (isImeComposingKeyEvent(event)) return;
      if (['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn'].includes(event.key)) {
        return;
      }
      const validation = validateShortcutKeyEvent(recordingId, event, resolvedPlatform);
      if (!validation.ok) {
        // Unsupported keys explain why and stay in recording state; never persist them.
        setRecordingHint(validation.reason);
        return;
      }
      const next = applyShortcutOverride(baseOverrides, recordingId, validation.shortcut);
      recordingIdRef.current = null;
      setRecordingId(null);
      setRecordingHint(null);
      void commitOverrides(next, [recordingId]);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [recordingId, baseOverrides, commitOverrides, resolvedPlatform, cancelRecording]);

  // Cancel recording when clicking outside the keycap recorder or switching filters.
  useEffect(() => {
    if (!recordingId) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-recording="true"]')) return;
      cancelRecording(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [recordingId, cancelRecording]);

  const startRecording = (commandId: ShortcutCommandId): void => {
    if (busy) return;
    if (recordingId === commandId) {
      cancelRecording(true);
      return;
    }
    recordingIdRef.current = commandId;
    setRecordingHint(null);
    setRecordingId(commandId);
  };

  const clearCommand = (commandId: ShortcutCommandId): void => {
    if (busy) return;
    if (recordingId === commandId) {
      cancelRecording(false);
    }
    const next = applyShortcutOverride(baseOverrides, commandId, null);
    void commitOverrides(next, [commandId]);
  };

  const resetCommand = (commandId: ShortcutCommandId): void => {
    if (busy) return;
    if (recordingId === commandId) {
      cancelRecording(false);
    }
    const command = SHORTCUT_COMMANDS.find((item) => item.id === commandId);
    if (!command) return;
    const next = applyShortcutOverride(baseOverrides, commandId, command.defaultShortcut);
    void commitOverrides(next, [commandId]);
  };

  const resetAll = (): void => {
    if (busy || counts.modified === 0) return;
    void commitOverrides(
      {},
      rows.filter((row) => row.modified).map((row) => row.command.id)
    );
  };

  const commandLabel = useCallback((id: ShortcutCommandId): string => {
    return SHORTCUT_COMMANDS.find((item) => item.id === id)?.label ?? id;
  }, []);

  const renderRow = (row: ShortcutRowState): ReactElement => {
    const { command, effective, modified, conflictPeers } = row;
    const isRecording = recordingId === command.id;
    const hasConflict = conflictPeers.length > 0;
    const savedFlash = Boolean(flashSaved[command.id]);
    const caps = command.readOnly
      ? (command.displayTokens ?? ['A–F'])
      : formatShortcutKeycaps(effective, resolvedPlatform, '未分配');
    const canClear = !command.readOnly && effective !== null && !busy;
    const canReset = !command.readOnly && isShortcutModified(command.id, baseOverrides) && !busy;
    const conflictText = hasConflict
      ? `与「${conflictPeers.map((peerId) => commandLabel(peerId)).join('」「')}」等 ${conflictPeers.length + 1} 项绑定相同（${caps.join('')}）`
      : '';
    const secondaryText = isRecording && recordingHint
      ? recordingHint
      : hasConflict
        ? conflictText
        : command.description;

    return (
      <div
        key={command.id}
        className={`shortcut-command-row${hasConflict ? ' has-conflict' : ''}${isRecording ? ' is-recording' : ''}`}
        data-testid={`shortcut-row-${command.id}`}
        data-modified={modified ? 'true' : 'false'}
        data-conflict={hasConflict ? 'true' : 'false'}
      >
        <div className="shortcut-command-info">
          <div className="shortcut-command-title-line">
            <span className="shortcut-command-name">{command.label}</span>
            {command.readOnly ? (
              <span className="shortcut-readonly-badge">内置</span>
            ) : null}
          </div>
          {isRecording && recordingHint ? (
            <p className="shortcut-command-desc is-recording-hint" title={secondaryText}>
              {recordingHint}
            </p>
          ) : hasConflict ? (
            <p
              className="shortcut-conflict-text"
              data-testid={`shortcut-conflict-${command.id}`}
              title={secondaryText}
            >
              {conflictText}
            </p>
          ) : (
            <p className="shortcut-command-desc" title={secondaryText}>{command.description}</p>
          )}
        </div>

        <div className="shortcut-command-controls">
          <div className="shortcut-kbd-slot" data-recording={isRecording ? 'true' : 'false'}>
            <button
              type="button"
              className={`shortcut-kbd-button${isRecording ? ' is-recording' : ''}${hasConflict ? ' has-conflict' : ''}${command.readOnly ? ' is-readonly' : ''}`}
              disabled={command.readOnly || busy}
              ref={(node) => {
                keycapButtonsRef.current[command.id] = node;
              }}
              aria-label={
                command.readOnly
                  ? `${command.label}：${caps.join(' ')}（只读内置提示）`
                  : isRecording
                    ? `正在录制 ${command.label} 的新快捷键，按 Esc 取消`
                    : `修改快捷键：${command.label}（当前 ${caps.join('')}）`
              }
              onClick={() => startRecording(command.id)}
              data-testid={`shortcut-keycap-${command.id}`}
            >
              {isRecording ? (
                <span className="shortcut-recording-text">
                  <KeyboardIcon size={13} />
                  按下新快捷键…
                </span>
              ) : savedFlash ? (
                <span className="shortcut-saved-flash">✓ 已生效</span>
              ) : effective === null && !command.readOnly ? (
                <span className="shortcut-unassigned-text">{caps[0]}</span>
              ) : (
                <span className="shortcut-keycap-group">
                  {caps.map((cap, index) => {
                    const isGlyph = /[\u2318-\u2326\u21b5-\u21e7]/.test(cap);
                    return (
                      <kbd
                        key={`${cap}-${index}`}
                        className={`shortcut-keycap${isGlyph ? ' is-glyph' : ''}`}
                      >
                        {cap}
                      </kbd>
                    );
                  })}
                </span>
              )}
            </button>
          </div>

          <div className="shortcut-row-icon-actions">
            <button
              type="button"
              className="shortcut-mini-icon-btn"
              title={command.readOnly ? '内置热键不可清空' : canClear ? '清空为未分配' : '当前已是未分配'}
              aria-label={`清空快捷键：${command.label}`}
              disabled={!canClear}
              onClick={() => clearCommand(command.id)}
              data-testid={`shortcut-clear-${command.id}`}
            >
              <CloseIcon size={13} />
            </button>
            <button
              type="button"
              className="shortcut-mini-icon-btn"
              title={command.readOnly ? '内置热键不可重置' : modified ? '恢复默认' : '已是默认快捷键'}
              aria-label={`恢复默认快捷键：${command.label}`}
              disabled={!canReset}
              onClick={() => resetCommand(command.id)}
              data-testid={`shortcut-reset-${command.id}`}
            >
              <RefreshIcon size={13} />
            </button>
          </div>
        </div>
      </div>
    );
  };

  const visibleScopes = SHORTCUT_SCOPES.map((scope) => ({
    scope,
    items: filteredRows.filter((row) => row.command.scope === scope.id)
  })).filter((entry) => entry.items.length > 0);

  return (
    <div
      ref={managerRef}
      className={`shortcut-manager${compactLayout ? ' is-compact' : ''}`}
      data-testid="shortcut-manager"
    >
      <div className="shortcut-filter-rail-sticky">
        <div className="shortcut-filter-sticky-cap" aria-hidden="true" />
      <aside className="shortcut-filter-rail" aria-label="快捷键状态筛选">
        <div className="shortcut-search-wrap">
          <SearchIcon size={14} className="shortcut-search-icon" />
          <input
            ref={searchInputRef}
            type="text"
            className="shortcut-search-input"
            placeholder="搜索命令或按键"
            aria-label="搜索命令或按键"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            data-testid="shortcut-search-input"
          />
          <span className="shortcut-search-count" data-testid="shortcut-search-count">
            {filteredRows.length}/{counts.all}
          </span>
        </div>

        <div className="shortcut-status-list" role="group" aria-label="按状态筛选快捷键">
          {FILTER_ITEMS.map((item) => {
            const count = counts[item.id];
            const active = filter === item.id;
            const isConflictAlert = item.id === 'conflict' && count > 0;
            return (
              <button
                key={item.id}
                type="button"
                className={`shortcut-status-item${active ? ' is-active' : ''}${isConflictAlert ? ' is-conflict-alert' : ''}`}
                aria-pressed={active}
                onClick={() => {
                  setFilter(item.id);
                  if (recordingId) {
                    cancelRecording(false);
                  }
                }}
                data-testid={`shortcut-filter-${item.id}`}
              >
                <span className={`shortcut-status-dot ${item.dotClass}`} aria-hidden="true" />
                <span className="shortcut-status-label">{item.label}</span>
                <span className="shortcut-status-count" data-testid={`shortcut-count-${item.id}`}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="shortcut-filter-footer">
          <StableActionButton
            className="shortcut-reset-all-btn"
            idleLabel="重置全部默认"
            busyLabel="重置中…"
            reserveLabels={['重置全部默认', '重置中…']}
            phase={busy ? 'busy' : 'idle'}
            disabled={busy || counts.modified === 0}
            onClick={resetAll}
            data-testid="shortcut-reset-all"
          />
          <p className="shortcut-filter-tip">点击右侧键帽即可录制新组合键</p>
        </div>
      </aside>
      </div>

      <div className="shortcut-groups-scroll" data-testid="shortcut-groups">
        {visibleScopes.length === 0 ? (
          <div className="paper-card shortcut-empty-card" data-testid="shortcut-empty-state">
            <KeyboardIcon size={22} />
            <strong>没有匹配的快捷键命令</strong>
            <p>换个关键词试试，或切换到「全部」查看完整命令表。</p>
            <button
              type="button"
              className="paper-button compact"
              onClick={() => {
                setQuery('');
                setFilter('all');
              }}
            >
              清除筛选条件
            </button>
          </div>
        ) : (
          visibleScopes.map(({ scope, items }) => (
            <section
              key={scope.id}
              className="paper-card shortcut-scope-card"
              data-testid={`shortcut-scope-${scope.id}`}
              aria-label={scope.label}
            >
              <header className="shortcut-scope-head">
                <h3 className="shortcut-scope-title">{scope.label}</h3>
                <span className="shortcut-scope-subtitle">{scope.description}</span>
              </header>
              <div className="shortcut-scope-rows">{items.map(renderRow)}</div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
