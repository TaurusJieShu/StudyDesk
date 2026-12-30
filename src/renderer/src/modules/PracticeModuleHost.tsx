import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactElement,
  type ReactNode
} from 'react';
import type { ModuleSurfaceMode } from '../../../shared/modules';
import { PRACTICE_V2_UI_VERSION_STORAGE_KEY } from '../../../shared/practiceV2';
import { createPracticeV2Client } from './practice-v2/data/practiceV2Client';
import type { PracticeV2Client } from './practice-v2/ports';
import type {
  PracticeV2ModuleProps,
  PracticeV2ViewComponents,
  PracticeV2ViewSlots
} from './practice-v2/PracticeV2Module';
import { PracticeModule } from './PracticeModule';
import { PracticeV3Root, type PracticeV3FlushHandle } from './practice-v3/PracticeV3Root';
import '../styles/practice-v2.css';

export type PracticeHostUiVersion = 'v3' | 'v2' | 'legacy';

export interface PracticeModuleHostProps {
  client?: PracticeV2Client;
  surfaceMode: ModuleSurfaceMode;
  uiVersion?: PracticeHostUiVersion;
  onToast: (tone: 'info' | 'success' | 'error', text: string) => void;
  onRevealPath: (targetPath: string) => void;
  onDetachWindow?: () => void;
  onRegisterFlush?: (handle: PracticeV3FlushHandle | null) => void;
  components?: PracticeV2ViewComponents;
  slots?: PracticeV2ViewSlots;
  onOpenEvidence?: PracticeV2ModuleProps['onOpenEvidence'];
  onNavigateEvidence?: PracticeV2ModuleProps['onNavigateEvidence'];
  renderV2?: (props: PracticeV2ModuleProps) => ReactElement;
}

interface HostErrorBoundaryProps {
  onRetry: () => void;
  children: ReactNode;
}

interface HostErrorBoundaryState {
  error: Error | null;
}

class PracticeHostErrorBoundary extends Component<HostErrorBoundaryProps, HostErrorBoundaryState> {
  override state: HostErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): HostErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    void _error;
    void _info;
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <section className="practice-host__error" role="alert" data-testid="practice-host-v2-error">
        <div>
          <strong>错题模块暂时异常</strong>
          <p>{this.state.error.message || '渲染时发生意外错误；原版对照不受影响。'}</p>
        </div>
        <div className="practice-host__error-actions">
          <button
            className="practice-v2__btn practice-v2__btn--small"
            type="button"
            onClick={() => this.setState({ error: null })}
            data-testid="practice-host-v2-retry"
          >
            重新载入新版
          </button>
          <button
            className="practice-v2__btn practice-v2__btn--small"
            type="button"
            onClick={this.props.onRetry}
            data-testid="practice-host-v2-legacy-fallback"
          >
            返回原版
          </button>
        </div>
      </section>
    );
  }
}

function readStoredUiVersion(v2Injected: boolean): PracticeHostUiVersion {
  if (typeof window === 'undefined') return v2Injected ? 'v2' : 'v3';
  try {
    return resolvePracticeHostUiVersion(
      window.localStorage.getItem(PRACTICE_V2_UI_VERSION_STORAGE_KEY),
      undefined,
      v2Injected
    );
  } catch {
    return v2Injected ? 'v2' : 'v3';
  }
}

function writeStoredUiVersion(version: PracticeHostUiVersion): void {
  if (typeof window === 'undefined') return;
  try {
    if (version === 'v3') {
      window.localStorage.removeItem(PRACTICE_V2_UI_VERSION_STORAGE_KEY);
    } else {
      window.localStorage.setItem(PRACTICE_V2_UI_VERSION_STORAGE_KEY, version);
    }
  } catch {}
}

export function resolvePracticeHostUiVersion(
  stored: string | null,
  override?: PracticeHostUiVersion,
  v2Injected = false
): PracticeHostUiVersion {
  if (override) return override;
  if (stored === 'legacy') return 'legacy';
  // Existing V2 preferences migrate to V3 by default; an explicitly injected
  // V2 harness keeps its V2 default so comparison tests stay deterministic.
  return v2Injected ? 'v2' : 'v3';
}

function PracticeV2ModuleHostLazy(props: PracticeV2ModuleProps): ReactElement {
  const [Loaded, setLoaded] = useState<null | {
    Component: (input: PracticeV2ModuleProps) => ReactElement;
  }>(null);
  useEffect(() => {
    let active = true;
    void import('./practice-v2/PracticeV2Module').then((module) => {
      if (!active) return;
      setLoaded({ Component: module.PracticeV2Module });
    });
    return () => {
      active = false;
    };
  }, []);
  if (!Loaded) {
    return (
      <section className="practice-host__loading" role="status">
        正在载入新版错题模块…
      </section>
    );
  }
  return <Loaded.Component {...props} />;
}

function PracticeV2Renderer({
  render,
  props
}: {
  render: (input: PracticeV2ModuleProps) => ReactElement;
  props: PracticeV2ModuleProps;
}): ReactElement {
  return render(props);
}

export function PracticeModuleHost({
  client,
  surfaceMode,
  uiVersion,
  onToast,
  onRevealPath,
  onDetachWindow,
  onRegisterFlush,
  components,
  slots,
  onOpenEvidence,
  onNavigateEvidence,
  renderV2
}: PracticeModuleHostProps): ReactElement {
  useEffect(() => {
    const flushPendingNewPaper = (): void => {
      let pending = false;
      try {
        pending = window.sessionStorage.getItem('studydesk.practice.pendingNewPaper') === '1';
      } catch {
        pending = false;
      }
      if (!pending) return;
      try {
        window.sessionStorage.removeItem('studydesk.practice.pendingNewPaper');
      } catch {
        // ignore
      }
      window.dispatchEvent(
        new CustomEvent('studydesk:practice-new-paper-intent')
      );
    };
    flushPendingNewPaper();
    window.addEventListener('studydesk:flush-pending-paper', flushPendingNewPaper);
    return () => window.removeEventListener('studydesk:flush-pending-paper', flushPendingNewPaper);
  }, []);

  const v2Injected = Boolean(client || renderV2 || components || slots);
  const resolvedClient = useMemo<PracticeV2Client | undefined>(() => {
    if (client) return client;
    if (typeof window === 'undefined') return undefined;
    const bridge = window.studydesk?.practiceV2;
    if (!bridge) return undefined;
    try {
      return createPracticeV2Client(bridge);
    } catch {
      return undefined;
    }
  }, [client]);
  // V3 is the default. A stored 'legacy' preference stays legacy, while a
  // stored V2 preference migrates to V3; legacy remains one click away.
  const [version, setVersion] = useState<PracticeHostUiVersion>(
    () => uiVersion ?? readStoredUiVersion(v2Injected)
  );
  const [pendingVersion, setPendingVersion] = useState<'v2' | 'v3' | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pendingVersion || typeof document === 'undefined') return;
    confirmRef.current?.focus?.();
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPendingVersion(null);
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [pendingVersion]);

  const switchVersion = useCallback(
    (next: PracticeHostUiVersion): void => {
      if (next === version) {
        setPendingVersion(null);
        return;
      }
      if (version === 'legacy' && next !== 'legacy') {
        setPendingVersion(next === 'v2' ? 'v2' : 'v3');
        return;
      }
      writeStoredUiVersion(next);
      setVersion(next);
    },
    [version]
  );

  const confirmPendingSwitch = useCallback((): void => {
    const next = pendingVersion ?? 'v3';
    writeStoredUiVersion(next);
    setPendingVersion(null);
    setVersion(next);
  }, [pendingVersion]);

  const fallbackToLegacy = useCallback((): void => {
    setPendingVersion(null);
    setVersion('legacy');
  }, []);

  let content: ReactNode;
  if (version === 'legacy') {
    content = (
      <PracticeModule
        surfaceMode={surfaceMode}
        onToast={onToast}
        onRevealPath={onRevealPath}
        {...(surfaceMode === 'focused' && onDetachWindow ? { onDetachWindow } : {})}
      />
    );
  } else if (version === 'v3') {
    content = (
      <PracticeV3Root
        onToast={onToast}
        onSwitchLegacy={() => switchVersion('legacy')}
        onRegisterFlush={onRegisterFlush}
      />
    );
  } else if (!resolvedClient) {
    content = (
      <section
        className="practice-host__unavailable"
        role="alert"
        data-testid="practice-host-v2-unavailable"
      >
        <div>
          <strong>新版错题模块尚未就绪</strong>
          <p>可继续使用原版对照，已提交的题目与作答不会受影响。</p>
        </div>
        <button
          className="practice-v2__btn"
          type="button"
          onClick={fallbackToLegacy}
          data-testid="practice-host-v2-legacy-fallback"
        >
          返回原版
        </button>
      </section>
    );
  } else {
    const v2Props: PracticeV2ModuleProps = {
      client: resolvedClient,
      surfaceMode,
      onToast,
      onRevealPath,
      ...(onDetachWindow ? { onDetachWindow } : {}),
      ...(components ? { components } : {}),
      ...(slots ? { slots } : {}),
      ...(onOpenEvidence ? { onOpenEvidence } : {}),
      ...(onNavigateEvidence ? { onNavigateEvidence } : {})
    };
    content = renderV2 ? (
      <PracticeV2Renderer render={renderV2} props={v2Props} />
    ) : (
      <PracticeV2ModuleHostLazy {...v2Props} />
    );
  }

  const showHostSwitch = version !== 'v3';

  return (
    <div
      className="practice-host practice-host__root"
      data-version={version}
      data-testid="practice-host"
      data-surface-mode={surfaceMode}
    >
      {showHostSwitch ? (
        <div className="practice-host__switch-wrap">
          <div
            className="practice-host__switch"
            role="group"
            aria-label="错题界面版本"
            data-testid="practice-host-switch"
          >
            {v2Injected ? (
              <button
                className="practice-host__switch-btn"
                type="button"
                aria-pressed={version === 'v2'}
                onClick={() => switchVersion('v2')}
                data-testid="practice-host-v2"
              >
                新版 V2
              </button>
            ) : (
              <button
                className="practice-host__switch-btn"
                type="button"
                aria-pressed={false}
                onClick={() => switchVersion('v3')}
                data-testid="practice-host-v3"
              >
                极速版
              </button>
            )}
            <button
              className="practice-host__switch-btn"
              type="button"
              aria-pressed={version === 'legacy'}
              onClick={() => switchVersion('legacy')}
              data-testid="practice-host-legacy"
            >
              原版对照
            </button>
          </div>
          {pendingVersion ? (
            <div
              ref={confirmRef}
              className="practice-host__confirm"
              role="alertdialog"
              aria-modal="false"
              aria-label={`从原版切换到${pendingVersion === 'v2' ? '新版 V2' : '极速版'}`}
              tabIndex={-1}
              data-testid="practice-host-confirm"
            >
              <span>切换会清除本页未提交内容</span>
              <button
                className="practice-v2__btn practice-v2__btn--small practice-v2__btn--primary"
                type="button"
                onClick={confirmPendingSwitch}
                data-testid="practice-host-confirm-switch"
              >
                仍要切换新版
              </button>
              <button
                className="practice-v2__btn practice-v2__btn--small"
                type="button"
                onClick={() => setPendingVersion(null)}
                data-testid="practice-host-confirm-cancel"
              >
                留在原版对照
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="practice-host__content">
        {version === 'legacy' ? (
          content
        ) : (
          <PracticeHostErrorBoundary onRetry={fallbackToLegacy}>
            {content}
          </PracticeHostErrorBoundary>
        )}
      </div>
    </div>
  );
}
