import { FrameFeedbackSettings } from './FrameFeedbackSettings';
import { ShortcutSettingsPanel } from './settings/ShortcutSettingsPanel';
import { PaperSelect, SegmentedControl, SwitchOptionRow, ToggleSwitch } from './settings/PaperControls';
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_SECTIONS,
  filterSettingsSections,
  type SettingsSectionId,
  type SettingsSectionMeta
} from './settings/settingsNavigation';
import {
  BackArrowIcon,
  CloseIcon,
  DatabaseIcon as NavDatabaseIcon,
  KeyboardIcon as NavKeyboardIcon,
  LinkIcon as NavLinkIcon,
  PaletteIcon as NavPaletteIcon,
  PulseIcon as NavPulseIcon,
  SearchIcon as NavSearchIcon,
  SlidersIcon as NavSlidersIcon,
  SparklesIcon as NavSparklesIcon,
  WaveIcon as NavWaveIcon
} from './settings/settingsIcons';
import type { ShortcutOverrides } from '../../../shared/shortcutRegistry';
import { setShortcutOverrides } from '../features/shortcuts/effectiveShortcuts';
import { VaultDirectoryActions, pickVaultDirectory } from './VaultDirectoryActions';
import { updateHiddenModuleIntent } from '../features/studyDesk/useStudyDesk';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactElement
} from 'react';
import '../styles/settings-polish.css';
import type {
  AgentCheckResult,
  AgentInfo,
  AppState,
  EndpointTestDraft,
  EndpointTestKind,
  EnsureVideoGitignoreResult,
  KbReindexResult,
  KbStatus,
  PublicStudyDeskSettings,
  SettingsUpdateResult,
  TestEndpointResult,
  UpdateSettingsInput,
  ZoomAdjustRequest,
  ZoomAdjustResult
} from '../../../shared/ipc';
import type { KbSearchHit } from '../../../shared/kb';
import { OPTIONAL_HIDEABLE_MODULES, type OptionalModuleId } from '../../../shared/modules';
import {
  DEFAULT_DISTILL_INTERVAL_SECONDS,
  DEFAULT_DISTILL_MAX_FRAMES,
  DEFAULT_OPENAI_ASR_TIMEOUT_SECONDS,
  isValidDistillMaxFrames,
  isValidOpenAiAsrTimeoutSeconds,
  MAX_DISTILL_INTERVAL_SECONDS,
  MAX_DISTILL_MAX_FRAMES,
  MAX_OPENAI_ASR_TIMEOUT_SECONDS,
  MIN_DISTILL_INTERVAL_SECONDS,
  MIN_DISTILL_MAX_FRAMES,
  MIN_OPENAI_ASR_TIMEOUT_SECONDS,
  type BrandLogoId,
  type AsrMode,
  type AsrProvider
} from '../../../shared/settings';
import type {
  LocalVideoHostingMode,
  SceneSensitivity,
  WebDistillDetectionMode
} from '../../../shared/tasks';
import { mergeSettingsFields } from '../../../shared/settingsMerge';
import {
  desktopShortcutLabels,
  desktopSystemLabels,
  resolveDesktopPlatform
} from '../../../shared/shortcutLabels';
import { BRAND_LOGO_OPTIONS, BrandLogo } from '../ui/BrandLogo';
import { EndpointSettingsForm } from '../ui/EndpointSettingsForm';
import { StableActionButton } from '../ui/StableActionButton';
import { GlobeCookieIcon, RefreshIcon, ShieldCheckIcon } from '../ui/Icons';
import { useResizablePane } from '../ui/useResizablePane';

const SETTINGS_SIDEBAR_STORAGE_KEY = 'studydesk.settingsSidebarWidth';
const SETTINGS_SIDEBAR_DEFAULT_WIDTH = 220;
const SETTINGS_SIDEBAR_MIN_WIDTH = 180;
const SETTINGS_SIDEBAR_MAX_WIDTH = 320;

interface AiPolicyFormValues {
  defaultDetectionMode: WebDistillDetectionMode;
  defaultSensitivity: SceneSensitivity;
  defaultIntervalSeconds: string;
  defaultMaxFrames: string;
  captureAudio: boolean;
  autoStartOnPlay: boolean;
  autoFinalizeOnLessonSwitch: boolean;
  localVideoHostingMode: LocalVideoHostingMode;
}

interface LlmFormValues {
  enabled: boolean;
  baseUrl: string;
  model: string;
}

const DEFAULT_LLM_FORM: LlmFormValues = {
  enabled: false,
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini'
};

function llmFormFromSettings(loaded: PublicStudyDeskSettings): LlmFormValues {
  return {
    enabled: loaded.llm.enabled,
    baseUrl: loaded.llm.baseUrl || 'https://api.openai.com/v1',
    model: loaded.llm.model || 'gpt-4o-mini'
  };
}

const DEFAULT_AI_POLICY_FORM: AiPolicyFormValues = {
  defaultDetectionMode: 'scene',
  defaultSensitivity: 'medium',
  defaultIntervalSeconds: String(DEFAULT_DISTILL_INTERVAL_SECONDS),
  defaultMaxFrames: String(DEFAULT_DISTILL_MAX_FRAMES),
  captureAudio: true,
  autoStartOnPlay: false,
  autoFinalizeOnLessonSwitch: true,
  localVideoHostingMode: 'move'
};

const HIDEABLE_MODULE_COPY: Record<OptionalModuleId, { label: string; hint: string }> = {
  pdf: { label: '文档（PDF / PPT）', hint: 'PDF / PPT 阅读与摘录入口' },
  practice: { label: '错题复练', hint: '错题整理与复练入口' }
};

function aiPolicyFromSettings(loaded: PublicStudyDeskSettings): AiPolicyFormValues {
  return {
    defaultDetectionMode: loaded.distill.defaultDetectionMode,
    defaultSensitivity: loaded.distill.defaultSensitivity,
    defaultIntervalSeconds: String(loaded.distill.defaultIntervalSeconds),
    defaultMaxFrames: String(loaded.distill.defaultMaxFrames ?? DEFAULT_DISTILL_MAX_FRAMES),
    captureAudio: loaded.distill.captureAudio,
    autoStartOnPlay: Boolean(loaded.distill.autoStartOnPlay),
    autoFinalizeOnLessonSwitch: loaded.distill.autoFinalizeOnLessonSwitch,
    localVideoHostingMode: loaded.distill.localVideoHostingMode ?? 'move'
  };
}

/**
 * Normalize an HTTP(S) endpoint URL to its origin (`protocol//host`) for strict
 * credential-isolation checks (Astra Blocker N01 / P13).
 */
function normalizeEndpointOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function endpointTestFeedbackText(feedback: TestEndpointResult): string {
  return feedback.ok
    ? `连通正常（${feedback.latencyMs ?? 0}ms）${feedback.testedBaseUrl ? ` · ${feedback.testedBaseUrl}` : ''}${feedback.detail ? ` · ${feedback.detail}` : ''}${feedback.usedUnsavedDraft ? '（当前草稿）' : ''}`
    : (feedback.error ?? '连通性测试失败');
}

interface EndpointFooterActionsProps {
  testId: string;
  idleLabel: string;
  testing: boolean;
  disabled?: boolean;
  feedback?: TestEndpointResult;
  showTest?: boolean;
  onTest: () => void;
  children: ReactElement;
}

function EndpointFooterActions({
  testId,
  idleLabel,
  testing,
  disabled = false,
  feedback,
  showTest = true,
  onTest,
  children
}: EndpointFooterActionsProps): ReactElement {
  const feedbackText = showTest && feedback ? endpointTestFeedbackText(feedback) : '';
  return (
    <div className="settings-footer-bar settings-footer-bar--endpoint">
      <div className="settings-test-feedback-slot" aria-live="polite">
        {showTest && feedback ? (
          <span
            className={`test-feedback${feedback.ok ? ' is-ok' : ' is-err'}`}
            title={feedbackText}
          >
            {feedbackText}
          </span>
        ) : null}
      </div>
      <div className="settings-footer-actions">
        {showTest ? (
          <StableActionButton
            className="paper-button"
            idleLabel={idleLabel}
            busyLabel="测试中…"
            reserveLabels={['测试连接', '测试连通性', '测试中…']}
            phase={testing ? 'busy' : 'idle'}
            disabled={testing || disabled}
            spinner
            onClick={onTest}
            data-testid={testId}
          />
        ) : null}
        {children}
      </div>
    </div>
  );
}

interface SettingsModuleProps {
  state: AppState | null;
  onBack?: () => void;
  initialSection?: SettingsSectionId;
  uiZoomFactor?: number;
  onGetSettings: () => Promise<PublicStudyDeskSettings | null>;
  onUpdateSettings: (input: UpdateSettingsInput) => Promise<SettingsUpdateResult>;
  onTestEndpoint: (
    kind: EndpointTestKind,
    draft?: EndpointTestDraft
  ) => Promise<TestEndpointResult>;
  onGetAgentInfo: () => Promise<AgentInfo>;
  onCheckAgent: () => Promise<AgentCheckResult>;
  onGetPairingToken?: () => Promise<{
    ok: boolean;
    receiverUrl: string;
    token: string;
    maskedToken: string;
    configPath: string;
    rotatedAt?: string;
    error?: string;
  }>;
  onRotatePairingToken?: () => Promise<{
    ok: boolean;
    receiverUrl: string;
    token: string;
    maskedToken: string;
    configPath: string;
    rotatedAt?: string;
    error?: string;
  }>;
  onGetKbStatus: () => Promise<KbStatus | null>;
  onReindexKb: () => Promise<KbReindexResult | null>;
  onSearchKb: (
    query: string,
    limit?: number
  ) => Promise<{ ok: boolean; mode: 'embedding' | 'keyword'; hits: KbSearchHit[]; error?: string }>;
  onAdjustZoom: (request: ZoomAdjustRequest) => Promise<ZoomAdjustResult>;
  onCopyText: (text: string) => Promise<boolean>;
  onRevealPath: (targetPath: string) => void;
  onRevealChromeExtension: () => void;
  onEnsureVideoGitignore?: () => Promise<EnsureVideoGitignoreResult>;
  onToast: (tone: 'info' | 'success' | 'error', text: string) => void;
}

export interface McpToolSummary {
  total: number;
  optional: number;
  core: number;
}

/** Reads the self-check's live tools/list count instead of hardcoding a catalog size. */
export function parseMcpToolSummary(output: string | null | undefined): McpToolSummary | null {
  const text = typeof output === 'string' ? output : '';
  const match = /MCP 工具：(\d+)\s*个/.exec(text);
  if (!match) return null;
  const total = Number.parseInt(match[1] ?? '', 10);
  if (!Number.isFinite(total) || total < 0) return null;
  const optional =
    /\bmark_frame_feedback\b/.test(text) && /\bget_frame_feedback\b/.test(text) ? 2 : 0;
  return { total, optional, core: total - optional };
}

export function SettingsModule({
  state,
  onBack,
  initialSection = 'general',
  uiZoomFactor = 1,
  onGetSettings,
  onUpdateSettings,
  onTestEndpoint,
  onGetAgentInfo,
  onCheckAgent,
  onGetPairingToken,
  onRotatePairingToken,
  onGetKbStatus,
  onReindexKb,
  onSearchKb,
  onAdjustZoom,
  onCopyText,
  onRevealPath,
  onRevealChromeExtension,
  onEnsureVideoGitignore,
  onToast
}: SettingsModuleProps): ReactElement {
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);
  const [settingsQuery, setSettingsQuery] = useState('');
  const settingsSearchRef = useRef<HTMLInputElement>(null);
  const settingsShellRef = useRef<HTMLElement>(null);
  const settingsSidebar = useResizablePane({
    storageKey: SETTINGS_SIDEBAR_STORAGE_KEY,
    defaultWidth: SETTINGS_SIDEBAR_DEFAULT_WIDTH,
    minWidth: SETTINGS_SIDEBAR_MIN_WIDTH,
    maxWidth: SETTINGS_SIDEBAR_MAX_WIDTH,
    label: '调整设置导航栏宽度',
    cssVariable: '--settings-sidebar-width',
    targetRef: settingsShellRef
  });
  const [settings, setSettings] = useState<PublicStudyDeskSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [pickingVault, setPickingVault] = useState(false);
  const [pendingVault, setPendingVault] = useState<string | null>(null);
  const [shortcutOverrides, setShortcutOverridesState] = useState<ShortcutOverrides>(
    () => ({ ...(state?.settingsSummary?.shortcuts ?? {}) })
  );

  // ASR draft state
  const [asrMode, setAsrMode] = useState<AsrMode>('realtime');
  const [asrProvider, setAsrProvider] = useState<AsrProvider>('local-whisper');
  const [asrTermsRaw, setAsrTermsRaw] = useState('');
  const [asrBaseUrl, setAsrBaseUrl] = useState('https://api.openai.com/v1');
  const [asrApiKey, setAsrApiKey] = useState('');
  const [asrModel, setAsrModel] = useState('whisper-1');
  const [asrLanguage, setAsrLanguage] = useState('');
  const [asrRequestTimeout, setAsrRequestTimeout] = useState('');

  // Distill + LLM draft state
  const [aiPolicy, setAiPolicy] = useState<AiPolicyFormValues>(DEFAULT_AI_POLICY_FORM);
  const aiPolicyBaseRef = useRef<AiPolicyFormValues>(DEFAULT_AI_POLICY_FORM);
  const {
    defaultDetectionMode: detectMode,
    defaultSensitivity: sensitivity,
    defaultIntervalSeconds: defaultInterval,
    defaultMaxFrames,
    captureAudio,
    autoStartOnPlay,
    autoFinalizeOnLessonSwitch: autoFinalize,
    localVideoHostingMode
  } = aiPolicy;
  const [gitignoreBusy, setGitignoreBusy] = useState(false);
  const [llmEnabled, setLlmEnabled] = useState(false);
  const [llmBaseUrl, setLlmBaseUrl] = useState('https://api.openai.com/v1');
  const [llmApiKey, setLlmApiKey] = useState('');
  const [llmModel, setLlmModel] = useState('gpt-4o-mini');
  const llmFormBaseRef = useRef<LlmFormValues>(DEFAULT_LLM_FORM);

  // Embedding + KB state
  const [embEnabled, setEmbEnabled] = useState(false);
  const [embBaseUrl, setEmbBaseUrl] = useState('https://api.openai.com/v1');
  const [embApiKey, setEmbApiKey] = useState('');
  const [embModel, setEmbModel] = useState('text-embedding-3-small');
  const [embDims, setEmbDims] = useState(1536);
  const [kbStatus, setKbStatus] = useState<KbStatus | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const [reindexDone, setReindexDone] = useState(false);
  const [kbQuery, setKbQuery] = useState('');
  const [kbHits, setKbHits] = useState<KbSearchHit[]>([]);
  const [kbMode, setKbMode] = useState<'embedding' | 'keyword' | null>(null);
  const [searchingKb, setSearchingKb] = useState(false);

  // External connections (MCP + Chrome)
  const [agentInfo, setAgentInfo] = useState<AgentInfo | null>(null);
  const [pairingInfo, setPairingInfo] = useState<{
    receiverUrl: string;
    token: string;
    maskedToken: string;
    configPath: string;
    rotatedAt?: string;
  } | null>(null);
  const [showPairingToken, setShowPairingToken] = useState(false);
  const [confirmRotateToken, setConfirmRotateToken] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [agentCheck, setAgentCheck] = useState<AgentCheckResult | null>(null);
  const [checkingAgent, setCheckingAgent] = useState(false);
  const [showAdvancedDistill, setShowAdvancedDistill] = useState(false);
  const [showMcpConfig, setShowMcpConfig] = useState(false);
  const [showPluginHealth, setShowPluginHealth] = useState(false);
  const [saveDone, setSaveDone] = useState<Record<'asr' | 'ai' | 'kb', boolean>>({
    asr: false,
    ai: false,
    kb: false
  });

  // Per-endpoint test busy flags so testing ASR & LLM concurrently never clobbers state (Qwen4 P0-8).
  const [testingKinds, setTestingKinds] = useState<Record<EndpointTestKind, boolean>>({
    asr: false,
    llm: false,
    embedding: false
  });
  const [testFeedback, setTestFeedback] = useState<Record<string, TestEndpointResult>>({});

  // Appearance
  const [brandLogo, setBrandLogo] = useState<BrandLogoId>(
    state?.settingsSummary?.brandLogo ?? 'fox'
  );
  const [defaultSplit, setDefaultSplit] = useState<'horizontal' | 'vertical'>('horizontal');
  const [hiddenModules, setHiddenModules] = useState<OptionalModuleId[]>(
    state?.settingsSummary?.hiddenModules ?? []
  );

  const hiddenModulesRef = useRef(hiddenModules);
  const setHiddenModulesCurrent = (value: OptionalModuleId[]): void => {
    hiddenModulesRef.current = value;
    setHiddenModules(value);
  };

  // Per-endpoint key-bound origin refs so typing an unsaved key on Origin A and switching Base URL
  // to Origin B immediately clears the unsaved key instead of sending Origin A's key to Origin B (N01).
  const [asrKeyOrigin, setAsrKeyOrigin] = useState<string | null>(null);
  const [llmKeyOrigin, setLlmKeyOrigin] = useState<string | null>(null);
  const [embKeyOrigin, setEmbKeyOrigin] = useState<string | null>(null);

  // Per-section dirty flags so saving one tab NEVER wipes unsaved edits in another tab (P14).
  const [dirtySections, setDirtySections] = useState<{
    asr: boolean;
    ai: boolean;
    kb: boolean;
  }>({ asr: false, ai: false, kb: false });

  const markDirty = (section: 'asr' | 'ai' | 'kb', clearTest?: EndpointTestKind): void => {
    setDirtySections((prev) => (prev[section] ? prev : { ...prev, [section]: true }));
    if (clearTest) {
      setTestFeedback((prev) => {
        if (!prev[clearTest]) return prev;
        const next = { ...prev };
        delete next[clearTest];
        return next;
      });
    }
  };

  const flashCopied = (key: string): void => {
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1600);
  };

  const flashSaveDone = (section: 'asr' | 'ai' | 'kb'): void => {
    setSaveDone((prev) => ({ ...prev, [section]: true }));
    window.setTimeout(() => {
      setSaveDone((prev) => ({ ...prev, [section]: false }));
    }, 1600);
  };

  const hydrateFromSettings = useCallback(
    (loaded: PublicStudyDeskSettings, scope: 'all' | 'asr' | 'ai' | 'kb' | 'system' = 'all') => {
      setSettings(loaded);
      if (loaded.shortcuts) setShortcutOverridesState({ ...loaded.shortcuts });
      if (scope === 'all' || scope === 'asr') {
        setAsrMode(loaded.asr.mode);
        setAsrProvider(loaded.asr.provider);
        setAsrTermsRaw(loaded.asr.customTerms.join('，'));
        setAsrBaseUrl(loaded.asr.openai.baseUrl || 'https://api.openai.com/v1');
        setAsrModel(loaded.asr.openai.model || 'whisper-1');
        setAsrLanguage(loaded.asr.openai.language ?? '');
        setAsrRequestTimeout(
          loaded.asr.openai.requestTimeoutSeconds !== undefined
            ? String(loaded.asr.openai.requestTimeoutSeconds)
            : ''
        );
        setAsrApiKey('');
        setAsrKeyOrigin(null);
      }
      if (scope === 'all' || scope === 'ai') {
        const nextPolicy = aiPolicyFromSettings(loaded);
        aiPolicyBaseRef.current = nextPolicy;
        setAiPolicy(nextPolicy);
        setLlmEnabled(loaded.llm.enabled);
        setLlmBaseUrl(loaded.llm.baseUrl || 'https://api.openai.com/v1');
        setLlmModel(loaded.llm.model || 'gpt-4o-mini');
        llmFormBaseRef.current = llmFormFromSettings(loaded);
        setLlmApiKey('');
        setLlmKeyOrigin(null);
      }
      if (scope === 'all' || scope === 'kb') {
        setEmbEnabled(loaded.embedding.enabled);
        setEmbBaseUrl(loaded.embedding.baseUrl || 'https://api.openai.com/v1');
        setEmbModel(loaded.embedding.model || 'text-embedding-3-small');
        setEmbDims(loaded.embedding.dimensions || 1536);
        setEmbApiKey('');
        setEmbKeyOrigin(null);
      }
      if (scope === 'all' || scope === 'system') {
        setBrandLogo(loaded.appearance.brandLogo || 'fox');
        setDefaultSplit(loaded.appearance.defaultSplitOrientation || 'horizontal');
        setHiddenModulesCurrent(loaded.plugins?.hiddenModules ?? []);
      }
    },
    []
  );

  useEffect(() => {
    let alive = true;
    void onGetSettings().then((loaded) => {
      if (alive && loaded) hydrateFromSettings(loaded);
    });
    void onGetKbStatus().then((status) => {
      if (alive && status) setKbStatus(status);
    });
    void onGetAgentInfo().then((info) => {
      if (alive) setAgentInfo(info);
    });
    return () => {
      alive = false;
    };
  }, [onGetSettings, onGetKbStatus, onGetAgentInfo, hydrateFromSettings]);

  useEffect(() => {
    const next = state?.settingsSummary?.hiddenModules;
    if (next) setHiddenModulesCurrent(next);
  }, [state?.settingsSummary?.hiddenModules]);

  const applyPatch = async (
    patch: UpdateSettingsInput,
    okMsg: string,
    scope: 'all' | 'asr' | 'ai' | 'kb' | 'system' | 'preserve'
  ): Promise<boolean> => {
    setSaving(true);
    try {
      const res = await onUpdateSettings(patch);
      if (res.ok && res.settings) {
        if (scope === 'preserve') {
          setSettings(res.settings);
        } else {
          hydrateFromSettings(res.settings, scope);
          if (scope === 'asr' || scope === 'ai' || scope === 'kb') {
            setDirtySections((prev) => ({ ...prev, [scope]: false }));
          }
        }
        if (res.persisted === false || res.warning) {
          onToast('error', res.warning || '配置写盘失败，已保留原设置');
        } else {
          onToast('success', okMsg);
        }
        return true;
      } else {
        if (res.settings) setSettings(res.settings);
        onToast('error', res.error ?? '保存设置失败');
        return false;
      }
    } finally {
      setSaving(false);
    }
  };

  const hasUnboundDraftKey = (kind: EndpointTestKind): boolean => {
    const draftKey = kind === 'asr' ? asrApiKey : kind === 'llm' ? llmApiKey : embApiKey;
    if (!draftKey.trim()) return false;
    const draftUrl = kind === 'asr' ? asrBaseUrl : kind === 'llm' ? llmBaseUrl : embBaseUrl;
    const boundOrigin =
      kind === 'asr' ? asrKeyOrigin : kind === 'llm' ? llmKeyOrigin : embKeyOrigin;
    const currentOrigin = normalizeEndpointOrigin(draftUrl);
    return !boundOrigin || !currentOrigin || boundOrigin !== currentOrigin;
  };

  const originChangedNeedsKey = (kind: EndpointTestKind): boolean => {
    // Reject any unbound or mismatched unsaved API key draft (Astra B-1).
    if (hasUnboundDraftKey(kind)) return true;
    if (!settings) return false;
    const saved =
      kind === 'asr' ? settings.asr.openai : kind === 'llm' ? settings.llm : settings.embedding;
    if (!saved.hasApiKey) return false;
    const draftKey = kind === 'asr' ? asrApiKey : kind === 'llm' ? llmApiKey : embApiKey;
    if (draftKey.trim().length > 0) return false;
    const draftUrl = kind === 'asr' ? asrBaseUrl : kind === 'llm' ? llmBaseUrl : embBaseUrl;
    const savedOrigin = normalizeEndpointOrigin(saved.baseUrl);
    const draftOrigin = normalizeEndpointOrigin(draftUrl);
    return !draftOrigin || draftOrigin !== savedOrigin;
  };

  const asrOriginWarning = originChangedNeedsKey('asr');
  const llmOriginWarning = originChangedNeedsKey('llm');
  const embOriginWarning = originChangedNeedsKey('embedding');

  const handleSaveAsr = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (asrProvider === 'openai-api' && asrOriginWarning) {
      onToast(
        'error',
        'ASR 接口来源已变更，为防止旧 API Key 泄露给新服务，请重新输入新密钥或先清除旧密钥'
      );
      return;
    }
    const terms = asrTermsRaw
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const timeoutRaw = asrRequestTimeout.trim();
    let requestTimeoutSeconds: number | null = null;
    if (timeoutRaw) {
      const parsedTimeout = Number(timeoutRaw);
      if (!isValidOpenAiAsrTimeoutSeconds(parsedTimeout)) {
        onToast(
          'error',
          `OpenAI 兼容 ASR 单次请求超时必须是 ${MIN_OPENAI_ASR_TIMEOUT_SECONDS}–${MAX_OPENAI_ASR_TIMEOUT_SECONDS} 之间的整数秒（留空回默认 ${DEFAULT_OPENAI_ASR_TIMEOUT_SECONDS}s）`
        );
        return;
      }
      requestTimeoutSeconds = parsedTimeout;
    }
    const ok = await applyPatch(
      {
        asr: {
          mode: asrMode,
          provider: asrProvider,
          customTerms: terms,
          openai: {
            enabled: asrProvider === 'openai-api',
            baseUrl: asrBaseUrl.trim(),
            model: asrModel.trim() || 'whisper-1',
            language: asrLanguage.trim(),
            requestTimeoutSeconds,
            ...(asrApiKey.trim() ? { apiKey: asrApiKey.trim() } : {})
          }
        }
      },
      'ASR 与语音转写设置已保存',
      'asr'
    );
    if (ok) flashSaveDone('asr');
  };

  const handleSaveAi = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (llmOriginWarning) {
      onToast(
        'error',
        'AI 模型接口来源已变更，为防止旧 API Key 泄露给新服务，请重新输入新密钥或先清除旧密钥'
      );
      return;
    }
    setSaving(true);
    try {
      const fresh = await onGetSettings().catch(() => null);
      if (fresh) {
        setSettings((prev) => {
          void prev;
          return fresh;
        });
      }
      const freshPolicy = fresh ? aiPolicyFromSettings(fresh) : aiPolicyBaseRef.current;
      const mergedPolicy = mergeSettingsFields(aiPolicy, aiPolicyBaseRef.current, freshPolicy);
      const policyPatch: NonNullable<UpdateSettingsInput['distill']> = {};
      if (mergedPolicy.patch.defaultDetectionMode !== undefined) {
        policyPatch.defaultDetectionMode = mergedPolicy.patch.defaultDetectionMode;
      }
      if (mergedPolicy.patch.defaultSensitivity !== undefined) {
        policyPatch.defaultSensitivity = mergedPolicy.patch.defaultSensitivity;
      }
      if (mergedPolicy.patch.defaultIntervalSeconds !== undefined) {
        const parsedInterval = Number(mergedPolicy.patch.defaultIntervalSeconds);
        if (!Number.isFinite(parsedInterval)) {
          onToast('error', '固定间隔采样秒数必须是 3–120 之间的数字');
          return;
        }
        policyPatch.defaultIntervalSeconds = Math.min(
          MAX_DISTILL_INTERVAL_SECONDS,
          Math.max(MIN_DISTILL_INTERVAL_SECONDS, Math.round(parsedInterval))
        );
      }
      if (mergedPolicy.patch.defaultMaxFrames !== undefined) {
        const rawMaxFrames = mergedPolicy.patch.defaultMaxFrames.trim();
        const parsedMaxFrames = rawMaxFrames === '' ? 0 : Number(rawMaxFrames);
        if (!isValidDistillMaxFrames(parsedMaxFrames)) {
          onToast(
            'error',
            `默认最大帧数必须是 ${MIN_DISTILL_MAX_FRAMES}–${MAX_DISTILL_MAX_FRAMES} 之间的整数（0 = 不限）`
          );
          return;
        }
        policyPatch.defaultMaxFrames = parsedMaxFrames;
      }
      if (mergedPolicy.patch.captureAudio !== undefined) {
        policyPatch.captureAudio = mergedPolicy.patch.captureAudio;
      }
      if (mergedPolicy.patch.autoStartOnPlay !== undefined) {
        policyPatch.autoStartOnPlay = mergedPolicy.patch.autoStartOnPlay;
      }
      if (mergedPolicy.patch.autoFinalizeOnLessonSwitch !== undefined) {
        policyPatch.autoFinalizeOnLessonSwitch = mergedPolicy.patch.autoFinalizeOnLessonSwitch;
      }
      if (mergedPolicy.patch.localVideoHostingMode !== undefined) {
        policyPatch.localVideoHostingMode = mergedPolicy.patch.localVideoHostingMode;
      }

      const localLlmForm: LlmFormValues = {
        enabled: llmEnabled,
        baseUrl: llmBaseUrl.trim(),
        model: llmModel.trim() || 'gpt-4o-mini'
      };
      const freshLlmForm = fresh ? llmFormFromSettings(fresh) : llmFormBaseRef.current;
      const mergedLlm = mergeSettingsFields(localLlmForm, llmFormBaseRef.current, freshLlmForm);
      const llmPatch: NonNullable<UpdateSettingsInput['llm']> = { ...mergedLlm.patch };
      if (llmApiKey.trim()) llmPatch.apiKey = llmApiKey.trim();
      const llmConflictKeys = mergedLlm.conflicts.map(
        (key) => ({ enabled: 'LLM 启用开关', baseUrl: 'LLM Base URL', model: 'LLM 模型名称' })[key]
      );

      const patch: UpdateSettingsInput = {};
      if (Object.keys(policyPatch).length > 0) patch.distill = policyPatch;
      if (Object.keys(llmPatch).length > 0) patch.llm = llmPatch;
      if (Object.keys(patch).length === 0) {
        const nextPolicy =
          mergedPolicy.conflicts.length > 0 || llmConflictKeys.length > 0
            ? mergedPolicy.nextLocal
            : aiPolicy;
        aiPolicyBaseRef.current = fresh ? aiPolicyFromSettings(fresh) : nextPolicy;
        if (fresh) setAiPolicy(aiPolicyFromSettings(fresh));
        setDirtySections((prev) => ({ ...prev, ai: false }));
        if (fresh && llmConflictKeys.length > 0) {
          const nextLlm = llmFormFromSettings(fresh);
          setLlmEnabled(nextLlm.enabled);
          setLlmBaseUrl(nextLlm.baseUrl);
          setLlmModel(nextLlm.model);
          llmFormBaseRef.current = nextLlm;
        }
        if (mergedPolicy.conflicts.length > 0 || llmConflictKeys.length > 0) {
          onToast('info', '部分策略已被另一窗口更新，已填入最新值，未覆盖对方修改');
        } else {
          flashSaveDone('ai');
        }
        return;
      }

      const res = await onUpdateSettings(patch);
      if (!res.ok || !res.settings) {
        if (res.settings) setSettings(res.settings);
        onToast('error', res.error ?? res.warning ?? '保存设置失败');
        return;
      }
      setSettings(res.settings);
      const savedPolicy = aiPolicyFromSettings(res.settings);
      aiPolicyBaseRef.current = savedPolicy;
      setAiPolicy(savedPolicy);
      setLlmEnabled(res.settings.llm.enabled);
      setLlmBaseUrl(res.settings.llm.baseUrl || 'https://api.openai.com/v1');
      setLlmModel(res.settings.llm.model || 'gpt-4o-mini');
      llmFormBaseRef.current = llmFormFromSettings(res.settings);
      setLlmApiKey('');
      setLlmKeyOrigin(null);
      setDirtySections((prev) => ({ ...prev, ai: false }));
      if (mergedPolicy.conflicts.length > 0) {
        onToast(
          'info',
          `已保存其它修改；${[
            ...mergedPolicy.conflicts.map((key) =>
              String(key) === 'defaultIntervalSeconds'
                ? '固定间隔秒数'
                : String(key) === 'defaultSensitivity'
                  ? '画面变化灵敏度'
                  : String(key) === 'defaultDetectionMode'
                    ? '抓帧策略'
                    : String(key) === 'localVideoHostingMode'
                      ? '本地视频托管方式'
                      : String(key)
            ),
            ...llmConflictKeys
          ].join('、')} 已被另一窗口更新，采用最新值`
        );
      } else if (res.persisted === false || res.warning) {
        onToast('error', res.warning || '配置写盘失败，已保留原设置');
      } else {
        onToast('success', '后台蒸馏策略与 AI 模型设置已保存');
      }
      flashSaveDone('ai');
    } catch (saveError) {
      onToast('error', saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  };

  const handleEnsureVideoGitignore = async (): Promise<void> => {
    if (!onEnsureVideoGitignore || gitignoreBusy) return;
    setGitignoreBusy(true);
    try {
      const res = await onEnsureVideoGitignore();
      if (res.ok) {
        onToast(
          'success',
          res.alreadyIgnored
            ? 'Vault .gitignore 已包含 media/videos/ 排除规则'
            : '已写入 Vault .gitignore，托管大视频不再进入版本控制'
        );
      } else {
        onToast('error', res.error || '写入 Vault .gitignore 失败');
      }
    } catch (error) {
      onToast('error', error instanceof Error ? error.message : String(error));
    } finally {
      setGitignoreBusy(false);
    }
  };

  const handleSaveEmbedding = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (embOriginWarning) {
      onToast(
        'error',
        'Embedding 接口来源已变更，为防止旧 API Key 泄露给新服务，请重新输入新密钥或先清除旧密钥'
      );
      return;
    }
    const ok = await applyPatch(
      {
        embedding: {
          enabled: embEnabled,
          baseUrl: embBaseUrl.trim(),
          model: embModel.trim() || 'text-embedding-3-small',
          dimensions: embDims,
          ...(embApiKey.trim() ? { apiKey: embApiKey.trim() } : {})
        }
      },
      'Embedding 与知识库设置已保存',
      'kb'
    );
    if (ok) flashSaveDone('kb');
    const updatedStatus = await onGetKbStatus();
    if (updatedStatus) setKbStatus(updatedStatus);
  };

  const handleBaseUrlDraftChange = (kind: EndpointTestKind, nextUrl: string): void => {
    const nextOrigin = normalizeEndpointOrigin(nextUrl);
    // Invalidate ANY unsaved API key whenever the new origin is null OR differs from its bound origin (Astra B-1).
    if (kind === 'asr') {
      setAsrBaseUrl(nextUrl);
      if (asrApiKey.trim() && (!asrKeyOrigin || !nextOrigin || nextOrigin !== asrKeyOrigin)) {
        setAsrApiKey('');
        setAsrKeyOrigin(null);
        onToast('info', 'ASR 接口来源已变化，已自动清空未保存的 API Key 以防发给新地址');
      }
      markDirty('asr', 'asr');
    } else if (kind === 'llm') {
      setLlmBaseUrl(nextUrl);
      if (llmApiKey.trim() && (!llmKeyOrigin || !nextOrigin || nextOrigin !== llmKeyOrigin)) {
        setLlmApiKey('');
        setLlmKeyOrigin(null);
        onToast('info', 'AI 接口来源已变化，已自动清空未保存的 API Key 以防发给新地址');
      }
      markDirty('ai', 'llm');
    } else {
      setEmbBaseUrl(nextUrl);
      if (embApiKey.trim() && (!embKeyOrigin || !nextOrigin || nextOrigin !== embKeyOrigin)) {
        setEmbApiKey('');
        setEmbKeyOrigin(null);
        onToast('info', 'Embedding 接口来源已变化，已自动清空未保存的 API Key 以防发给新地址');
      }
      markDirty('kb', 'embedding');
    }
  };

  const handleApiKeyDraftChange = (kind: EndpointTestKind, nextKey: string): void => {
    const draftUrl = kind === 'asr' ? asrBaseUrl : kind === 'llm' ? llmBaseUrl : embBaseUrl;
    const validOrigin = normalizeEndpointOrigin(draftUrl);
    // Refuse binding a key to an empty/invalid URL so an unbound draft can never follow the user to Origin B (Astra B-1).
    const safeKey = validOrigin ? nextKey : '';
    const safeOrigin = validOrigin && safeKey.trim() ? validOrigin : null;
    if (kind === 'asr') {
      setAsrApiKey(safeKey);
      setAsrKeyOrigin(safeOrigin);
      markDirty('asr', 'asr');
    } else if (kind === 'llm') {
      setLlmApiKey(safeKey);
      setLlmKeyOrigin(safeOrigin);
      markDirty('ai', 'llm');
    } else {
      setEmbApiKey(safeKey);
      setEmbKeyOrigin(safeOrigin);
      markDirty('kb', 'embedding');
    }
  };

  const handleClearKey = async (kind: EndpointTestKind): Promise<void> => {
    // Preserve unsaved draft edits in the same section when clearing only the stored key (Qwen4 P0-8).
    if (kind === 'asr') {
      setAsrApiKey('');
      setAsrKeyOrigin(null);
      await applyPatch({ asr: { openai: { apiKey: '' } } }, '已清除 ASR API Key', 'preserve');
    } else if (kind === 'llm') {
      setLlmApiKey('');
      setLlmKeyOrigin(null);
      await applyPatch({ llm: { apiKey: '' } }, '已清除 AI 模型 API Key', 'preserve');
    } else {
      setEmbApiKey('');
      setEmbKeyOrigin(null);
      await applyPatch({ embedding: { apiKey: '' } }, '已清除 Embedding API Key', 'preserve');
    }
  };

  const handleTest = async (kind: EndpointTestKind): Promise<void> => {
    // Hard frontend guard complementing backend N01 isolation: never test a new origin with an old saved key.
    if (originChangedNeedsKey(kind)) {
      const msg =
        kind === 'asr'
          ? '接口地址来源已变更，为防止旧服务 API Key 泄露给新地址，请先输入新地址的 API Key（本地/局域网自建 ASR 可先点击「清除」旧密钥再免 Key 测试）。'
          : '接口地址来源已变更，为防止旧服务 API Key 泄露给新地址，请先输入新地址的 API Key 再测试连通性。';
      setTestFeedback((prev) => ({
        ...prev,
        [kind]: { ok: false, kind, error: msg, usedUnsavedDraft: true }
      }));
      onToast('error', msg);
      return;
    }
    setTestingKinds((prev) => ({ ...prev, [kind]: true }));
    // Test the current form draft (unsaved edits included) instead of silently probing stale config (P13).
    const draft: EndpointTestDraft =
      kind === 'asr'
        ? {
            baseUrl: asrBaseUrl.trim(),
            model: asrModel.trim() || 'whisper-1',
            ...(asrApiKey.trim() ? { apiKey: asrApiKey.trim() } : {})
          }
        : kind === 'llm'
          ? {
              baseUrl: llmBaseUrl.trim(),
              model: llmModel.trim() || 'gpt-4o-mini',
              ...(llmApiKey.trim() ? { apiKey: llmApiKey.trim() } : {})
            }
          : {
              baseUrl: embBaseUrl.trim(),
              model: embModel.trim() || 'text-embedding-3-small',
              dimensions: embDims,
              ...(embApiKey.trim() ? { apiKey: embApiKey.trim() } : {})
            };
    try {
      const res = await onTestEndpoint(kind, draft);
      setTestFeedback((prev) => ({ ...prev, [kind]: res }));
      if (res.ok) onToast('success', `${kind.toUpperCase()} 连通成功（${res.latencyMs ?? 0}ms）`);
      else onToast('error', res.error ?? '连通性测试失败');
    } finally {
      setTestingKinds((prev) => ({ ...prev, [kind]: false }));
    }
  };

  const handleReindex = async (): Promise<void> => {
    setReindexing(true);
    try {
      const res = await onReindexKb();
      if (res?.status) {
        setKbStatus(res.status);
        setReindexDone(true);
        window.setTimeout(() => setReindexDone(false), 1600);
      }
    } finally {
      setReindexing(false);
    }
  };

  const handleSearchKb = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!kbQuery.trim()) return;
    setSearchingKb(true);
    try {
      const res = await onSearchKb(kbQuery.trim(), 6);
      setKbHits(res.hits ?? []);
      setKbMode(res.mode);
      if (!res.ok && res.error) onToast('error', res.error);
    } finally {
      setSearchingKb(false);
    }
  };

  const handleRunAgentCheck = async (): Promise<void> => {
    setCheckingAgent(true);
    try {
      const res = await onCheckAgent();
      setAgentCheck(res);
    } finally {
      setCheckingAgent(false);
    }
  };

  useEffect(() => {
    if (!showAdvancedDistill && !showMcpConfig && !showPluginHealth && !confirmRotateToken) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setShowAdvancedDistill(false);
      setShowMcpConfig(false);
      setShowPluginHealth(false);
      setConfirmRotateToken(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showAdvancedDistill, showMcpConfig, showPluginHealth, confirmRotateToken]);

  useEffect(() => {
    if (activeSection !== 'connections' || !onGetPairingToken) return;
    let alive = true;
    setShowPairingToken(false);
    setConfirmRotateToken(false);
    void onGetPairingToken()
      .then((res) => {
        if (alive && res?.ok) {
          setPairingInfo({
            receiverUrl: res.receiverUrl,
            token: res.token,
            maskedToken: res.maskedToken,
            configPath: res.configPath,
            rotatedAt: res.rotatedAt
          });
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [activeSection, onGetPairingToken]);

  const handleCopyPairingToken = async (): Promise<void> => {
    let token = pairingInfo?.token ?? '';
    if (!token && onGetPairingToken) {
      const res = await onGetPairingToken();
      if (res?.ok) {
        token = res.token;
        setPairingInfo({
          receiverUrl: res.receiverUrl,
          token: res.token,
          maskedToken: res.maskedToken,
          configPath: res.configPath,
          rotatedAt: res.rotatedAt
        });
      }
    }
    if (!token) {
      onToast('error', '本机令牌尚未就绪，请稍后重试');
      return;
    }
    const ok = await onCopyText(token);
    if (ok) flashCopied('pairing-token');
    onToast(
      ok ? 'success' : 'error',
      ok ? '已复制 Chrome 扩展配对令牌，可直接粘贴到扩展弹窗' : '复制令牌失败'
    );
  };

  const handleRotatePairingToken = async (): Promise<void> => {
    if (!onRotatePairingToken || rotatingToken) return;
    setRotatingToken(true);
    try {
      const res = await onRotatePairingToken();
      if (res?.ok) {
        setPairingInfo({
          receiverUrl: res.receiverUrl,
          token: res.token,
          maskedToken: res.maskedToken,
          configPath: res.configPath,
          rotatedAt: res.rotatedAt
        });
        setShowPairingToken(false);
        setConfirmRotateToken(false);
        const copied = await onCopyText(res.token);
        onToast(
          'success',
          copied
            ? '已生成新配对令牌并生效（已复制到剪贴板，请更新 Chrome 扩展中的令牌）'
            : '已生成新配对令牌并即时生效，请复制到 Chrome 扩展中更新'
        );
      } else {
        onToast('error', res?.error || '重新生成配对令牌失败');
      }
    } finally {
      setRotatingToken(false);
    }
  };

  const handlePickLogo = async (logoId: BrandLogoId): Promise<void> => {
    setBrandLogo(logoId);
    await applyPatch({ appearance: { brandLogo: logoId } }, '品牌图标已切换', 'system');
  };

  const handleChangeSplit = async (orientation: 'horizontal' | 'vertical'): Promise<void> => {
    setDefaultSplit(orientation);
    try {
      window.localStorage.setItem('studydesk.splitMode', orientation);
    } catch {
      // ignore
    }
    await applyPatch(
      { appearance: { defaultSplitOrientation: orientation } },
      '默认分栏方向已保存',
      'system'
    );
  };

  const handleToggleHiddenModule = async (moduleId: OptionalModuleId): Promise<void> => {
    const previous = hiddenModulesRef.current;
    const hide = !previous.includes(moduleId);
    const next = hide ? [...previous, moduleId] : previous.filter((item) => item !== moduleId);
    setHiddenModulesCurrent(next);
    try {
      const res = await updateHiddenModuleIntent(
        moduleId,
        hide,
        previous,
        onGetSettings,
        onUpdateSettings
      );
      if (!res.ok) {
        const fresh = await onGetSettings();
        if (fresh) setHiddenModulesCurrent(fresh.plugins?.hiddenModules ?? []);
        onToast('error', res.error ?? '保存设置失败');
      } else {
        onToast(
          res.persisted === false || res.warning ? 'error' : 'success',
          res.warning || (hide ? '已从侧栏隐藏，可在设置中恢复' : '已恢复显示该模块')
        );
      }
    } catch {
      onToast('error', '保存设置失败');
    }
  };

  const handleSaveShortcutOverrides = useCallback(
    async (next: ShortcutOverrides): Promise<boolean> => {
      // Optimistic in-memory update so keycaps & live listeners respond immediately.
      setShortcutOverridesState(next);
      setShortcutOverrides(next);
      const res = await onUpdateSettings({ shortcuts: next });
      if (res.ok && res.settings) {
        const savedMap = { ...(res.settings.shortcuts ?? next) };
        setShortcutOverridesState(savedMap);
        setShortcutOverrides(savedMap);
        setSettings(res.settings);
        return true;
      }
      onToast('error', res.error ?? '快捷键保存失败，已保留原设置');
      if (res.settings?.shortcuts) {
        setShortcutOverridesState({ ...res.settings.shortcuts });
        setShortcutOverrides(res.settings.shortcuts);
      } else {
        const fresh = await onGetSettings();
        if (fresh?.shortcuts) {
          setShortcutOverridesState({ ...fresh.shortcuts });
          setShortcutOverrides(fresh.shortcuts);
        }
      }
      return false;
    },
    [onUpdateSettings, onGetSettings, onToast]
  );

  const plugins = state?.plugins ?? [];
  const bridge = state?.chromeBridge;
  const vaultPath = settings?.vaultPath || state?.vaultPath || '';
  const courseZoom = state?.browserNav.zoomFactor ?? 1;
  const platform = resolveDesktopPlatform();
  const shortcuts = desktopShortcutLabels(platform);
  const isMacDesktop = shortcuts.isMac;
  const platformName = shortcuts.isMac ? 'macOS' : shortcuts.isWindows ? 'Windows' : 'Linux';
  const appBundleLabel = isMacDesktop ? 'StudyDesk.app' : 'StudyDesk';

  const renderSectionIcon = (icon: SettingsSectionMeta['icon'], size = 15): ReactElement => {
    switch (icon) {
      case 'palette':
        return <NavPaletteIcon size={size} />;
      case 'keyboard':
        return <NavKeyboardIcon size={size} />;
      case 'database':
        return <NavDatabaseIcon size={size} />;
      case 'wave':
        return <NavWaveIcon size={size} />;
      case 'sparkles':
        return <NavSparklesIcon size={size} />;
      case 'link':
        return <NavLinkIcon size={size} />;
      case 'pulse':
        return <NavPulseIcon size={size} />;
      default:
        return <NavSlidersIcon size={size} />;
    }
  };

  const dirtyBySection: Record<SettingsSectionId, boolean> = {
    general: false,
    shortcuts: false,
    samples: false,
    asr: dirtySections.asr,
    ai: dirtySections.ai,
    kb: dirtySections.kb,
    connections: false,
    system: false
  };

  const searchResults = filterSettingsSections(settingsQuery);
  const isSearching = settingsQuery.trim().length > 0;
  const activeMeta =
    SETTINGS_SECTIONS.find((item) => item.id === activeSection) ?? SETTINGS_SECTIONS[0]!;
  const checkedMcpTools = parseMcpToolSummary(agentCheck?.output);

  return (
    <section
      ref={settingsShellRef}
      className="page-module settings-module settings-shell-module"
      aria-label="学习台设置中心"
      data-testid="settings-module"
      data-section={activeSection}
      style={{ '--settings-sidebar-width': `${settingsSidebar.width}px` } as CSSProperties}
    >
      <div className="settings-layout">
        <aside className="settings-sidebar" aria-label="设置导航">
          <div className="settings-sidebar-top">
            <button
              type="button"
              className="settings-back-btn"
              onClick={() => {
                if (onBack) onBack();
                else setActiveSection('general');
              }}
              data-testid="settings-back-button"
            >
              <BackArrowIcon size={15} />
              <span>返回应用</span>
            </button>
          </div>

          <div className="settings-nav-search-wrap">
            <NavSearchIcon size={14} className="settings-nav-search-icon" />
            <input
              ref={settingsSearchRef}
              type="text"
              className="settings-nav-search-input"
              placeholder="搜索设置…"
              aria-label="搜索设置"
              value={settingsQuery}
              onChange={(event) => setSettingsQuery(event.target.value)}
              data-testid="settings-search-input"
            />
            {settingsQuery ? (
              <button
                type="button"
                className="settings-nav-search-clear"
                aria-label="清空设置搜索"
                onClick={() => {
                  setSettingsQuery('');
                  settingsSearchRef.current?.focus();
                }}
              >
                <CloseIcon size={12} />
              </button>
            ) : null}
          </div>

          <nav className="settings-nav-tree" aria-label="设置分类导航">
            {isSearching ? (
              searchResults.length === 0 ? (
                <div className="settings-search-empty" data-testid="settings-search-empty">
                  <p>没有找到与「{settingsQuery.trim()}」相关的设置</p>
                  <button
                    type="button"
                    className="settings-search-reset-btn"
                    onClick={() => setSettingsQuery('')}
                  >
                    清除搜索
                  </button>
                </div>
              ) : (
                searchResults.map(({ section, matchedEntryTitles }) => (
                  <div className="settings-search-result-wrap" key={section.id}>
                    <button
                      type="button"
                      className={`settings-nav-item settings-search-result-item${activeSection === section.id ? ' is-active' : ''}`}
                      onClick={() => setActiveSection(section.id)}
                      data-testid={`settings-nav-${section.id}`}
                      aria-current={activeSection === section.id ? 'page' : undefined}
                    >
                      <span className="settings-nav-icon">{renderSectionIcon(section.icon)}</span>
                      <span className="settings-nav-item-text">
                        <span className="settings-nav-label">{section.label}</span>
                        <span className="settings-nav-group-hint">{section.groupLabel}</span>
                      </span>
                    </button>
                    {matchedEntryTitles.length > 0 ? (
                      <div className="settings-search-matched-entries">
                        {matchedEntryTitles.map((title) => (
                          <button
                            key={title}
                            type="button"
                            className="settings-search-entry-link"
                            onClick={() => setActiveSection(section.id)}
                          >
                            {title}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))
              )
            ) : (
              SETTINGS_NAV_GROUPS.map((group) => (
                <div className="settings-nav-group" key={group.id}>
                  <div className="settings-nav-group-title">{group.label}</div>
                  <div className="settings-nav-group-items" role="tablist" aria-label={group.label}>
                    {group.items.map((id) => {
                      const section = SETTINGS_SECTIONS.find((item) => item.id === id)!;
                      const active = activeSection === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          className={`settings-nav-item${active ? ' is-active' : ''}`}
                          onClick={() => setActiveSection(id)}
                          data-testid={id === 'asr' || id === 'ai' || id === 'kb' || id === 'connections' || id === 'system' ? `settings-tab-${id}` : `settings-nav-${id}`}
                        >
                          <span className="settings-nav-icon">{renderSectionIcon(section.icon)}</span>
                          <span className="settings-nav-label">{section.label}</span>
                          {dirtyBySection[id] ? (
                            <span className="tab-dirty-dot" title="有未保存改动" aria-label="未保存" />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </nav>

          <div className="settings-sidebar-footer">
            <span className="settings-sidebar-status-dot" aria-hidden="true" />
            <span>配置保存在本机 YAML</span>
          </div>
          <div
            className="pane-resize-handle settings-resize-handle"
            data-testid="settings-sidebar-resize-handle"
            {...settingsSidebar.handleProps}
          />
        </aside>

        <div className="settings-main-scroll" data-testid="settings-main-scroll">
          <div className="settings-scroll-top-mask" aria-hidden="true" />
          <div className="settings-canvas">
            <header className="settings-canvas-header">
              <div className="settings-breadcrumb" aria-label="当前位置">
                <span>设置</span>
                <span className="settings-breadcrumb-sep" aria-hidden="true">›</span>
                <span>{activeMeta.groupLabel}</span>
                <span className="settings-breadcrumb-sep" aria-hidden="true">›</span>
                <strong>{activeMeta.label}</strong>
              </div>
              <h1 className="settings-page-title">{activeMeta.label}</h1>
              <p className="settings-page-subtitle">{activeMeta.subtitle}</p>
            </header>

            {settings?.parseWarning || settings?.persistError || state?.configWarning ? (
              <div
                className="paper-card config-warning-card"
                role="alert"
                data-testid="settings-diagnostic-banner"
              >
                <strong>配置文件需要注意</strong>
                {settings?.parseWarning ? <p>{settings.parseWarning}</p> : null}
                {settings?.persistError ? <p>{settings.persistError}</p> : null}
                {state?.configWarning ? <p>{state.configWarning}</p> : null}
                {settings?.backupPath ? (
                  <button
                    type="button"
                    className="ghost-button compact"
                    onClick={() => onRevealPath(settings.backupPath!)}
                  >
                    {shortcuts.revealViewBackup}
                  </button>
                ) : null}
              </div>
            ) : null}

            {activeSection === 'shortcuts' ? (
              <ShortcutSettingsPanel
                overrides={shortcutOverrides}
                saving={saving}
                onSaveOverrides={handleSaveShortcutOverrides}
                platform={platform}
              />
            ) : null}

            {activeSection === 'general' ? (
              <div className="settings-stack" data-testid="settings-section-general">
                <section className="paper-card settings-section">
                  <div className="settings-card-head">
                    <span className="settings-card-icon">{renderSectionIcon('palette')}</span>
                    <div>
                      <h2 className="settings-h2">品牌动物图标</h2>
                      <p className="settings-hint">同步用于左侧导航与桌面应用标识，随时一键切换。</p>
                    </div>
                  </div>
                  <div className="logo-picker-grid">
                    {BRAND_LOGO_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`logo-option-card${brandLogo === opt.id ? ' is-selected' : ''}`}
                        onClick={() => void handlePickLogo(opt.id)}
                        data-testid={`logo-pick-${opt.id}`}
                      >
                        <BrandLogo variant={opt.id} size={38} />
                        <strong>{opt.name}</strong>
                        <span>{opt.tagline}</span>
                      </button>
                    ))}
                  </div>
                </section>

                <section className="paper-card settings-section">
                  <div className="settings-card-head">
                    <span className="settings-card-icon">{renderSectionIcon('palette')}</span>
                    <div>
                      <h2 className="settings-h2">显示与分栏</h2>
                      <p className="settings-hint">调整学习台默认排版方向、界面缩放与内嵌媒体页缩放。</p>
                    </div>
                  </div>
                  <div className="settings-row-item">
                    <div>
                      <strong>默认工作台分栏</strong>
                      <p className="settings-hint">
                        横屏 16:9 视频推荐「上下宽屏」，普通宽屏可用「左右分栏」（快捷键 {shortcuts.toggleSplit}）。
                      </p>
                    </div>
                    <SegmentedControl
                      ariaLabel="默认工作台分栏"
                      value={defaultSplit}
                      onChange={(next) => void handleChangeSplit(next)}
                      options={[
                        { value: 'horizontal', label: '左右分栏' },
                        { value: 'vertical', label: '上下宽屏' }
                      ]}
                    />
                  </div>

                  <div className="settings-row-item">
                    <div>
                      <strong>界面缩放</strong>
                      <p className="settings-hint">
                        点击百分比复位 100%；缩放提示会短暂浮现，悬停暂停、点击复位。
                      </p>
                    </div>
                    <div className="zoom-pill">
                      <button
                        type="button"
                        className="zoom-step-btn"
                        aria-label="缩小界面"
                        onClick={() => void onAdjustZoom({ target: 'ui', action: 'out' })}
                      >
                        −
                      </button>
                      <StableActionButton
                        className="zoom-reset-btn mono"
                        idleLabel={`${Math.round(uiZoomFactor * 100)}%`}
                        reserveLabels={['67%', '75%', '80%', '90%', '100%', '110%', '125%', '150%', '175%', '200%']}
                        onClick={() => void onAdjustZoom({ target: 'ui', action: 'reset' })}
                      />
                      <button
                        type="button"
                        className="zoom-step-btn"
                        aria-label="放大界面"
                        onClick={() => void onAdjustZoom({ target: 'ui', action: 'in' })}
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="settings-row-item">
                    <div>
                      <strong>媒体页缩放</strong>
                      <p className="settings-hint">仅缩放内嵌媒体页，不影响学习台外框排版。</p>
                    </div>
                    <div className="zoom-pill">
                      <button
                        type="button"
                        className="zoom-step-btn"
                        aria-label="缩小媒体页"
                        onClick={() => void onAdjustZoom({ target: 'course', action: 'out' })}
                      >
                        −
                      </button>
                      <StableActionButton
                        className="zoom-reset-btn mono"
                        idleLabel={`${Math.round(courseZoom * 100)}%`}
                        reserveLabels={['67%', '75%', '80%', '90%', '100%', '110%', '125%', '150%', '175%', '200%']}
                        onClick={() => void onAdjustZoom({ target: 'course', action: 'reset' })}
                      />
                      <button
                        type="button"
                        className="zoom-step-btn"
                        aria-label="放大媒体页"
                        onClick={() => void onAdjustZoom({ target: 'course', action: 'in' })}
                      >
                        +
                      </button>
                    </div>
                  </div>
                </section>

                <section className="paper-card settings-section" data-testid="optional-modules-section">
                  <div className="settings-card-head">
                    <span className="settings-card-icon"><NavSlidersIcon size={15} /></span>
                    <div>
                      <h2 className="settings-h2">可选模块显示</h2>
                      <p className="settings-hint">隐藏仅收起侧栏与快捷入口，不会删除已保存的本地数据。</p>
                    </div>
                  </div>
                  {OPTIONAL_HIDEABLE_MODULES.map((moduleId) => {
                    const copy = HIDEABLE_MODULE_COPY[moduleId];
                    const visible = !hiddenModules.includes(moduleId);
                    return (
                      <div className="settings-row-item" key={moduleId}>
                        <div>
                          <strong>{copy.label}</strong>
                          <p className="settings-hint">{copy.hint}</p>
                        </div>
                        <div className="settings-switch-row">
                          <span className="settings-hint">{visible ? '已显示' : '已隐藏'}</span>
                          <button
                            type="button"
                            role="switch"
                            className={`settings-switch${visible ? ' is-on' : ''}`}
                            aria-checked={visible}
                            aria-label={`${copy.label}显示开关`}
                            onClick={() => void handleToggleHiddenModule(moduleId)}
                            data-testid={`toggle-module-${moduleId}`}
                          />
                        </div>
                      </div>
                    );
                  })}
                </section>
              </div>
            ) : null}

            {activeSection === 'samples' ? (
              <div className="settings-stack" data-testid="settings-section-samples">
                {settings && typeof window !== 'undefined' && window.studydesk?.frameFeedback ? (
                  <FrameFeedbackSettings
                    bridge={window.studydesk.frameFeedback}
                    settings={settings}
                    saving={saving}
                    onSave={(patch) => applyPatch(patch, '样本库设置已保存', 'preserve')}
                    onToast={onToast}
                  />
                ) : (
                  <section className="paper-card settings-section" data-testid="frame-feedback-fallback">
                    <h2 className="settings-h2">本机有用帧样本库</h2>
                    <p className="settings-hint">
                      仅在桌面应用中读取本机样本库统计；所有样本完全离线保存，绝不上传网络或写入笔记库。
                    </p>
                    <div className="settings-row-item">
                      <div>
                        <strong>收集有用帧样本</strong>
                        <p className="settings-hint">用于后续训练个人关键帧筛选器</p>
                      </div>
                      <ToggleSwitch
                        checked={Boolean(settings?.frameFeedbackEnabled)}
                        onChange={(next) => void applyPatch({ frameFeedbackEnabled: next }, '样本库设置已保存', 'preserve')}
                        label="收集有用帧样本"
                        disabled={!settings}
                        testId="frame-feedback-enable-fallback"
                      />
                    </div>
                  </section>
                )}
              </div>
            ) : null}

            {activeSection === 'asr' ? (
              <form
                className="settings-stack settings-form-section"
                onSubmit={(e) => void handleSaveAsr(e)}
              >
          <section className="paper-card settings-section">
            <h2 className="settings-h2">转写模式</h2>
            <p className="settings-hint">
              蒸馏的本质是自动化纯净截帧 +
              同步音频对齐。你可以按机器负载选择边看边转写，或先静默录音后批量提交。
            </p>
            <div className="radio-card-grid">
              <button
                type="button"
                className={`radio-card${asrMode === 'realtime' ? ' is-selected' : ''}`}
                onClick={() => {
                  setAsrMode('realtime');
                  markDirty('asr');
                }}
                data-testid="asr-mode-realtime"
              >
                <strong>实时 ASR</strong>
                <span>后台蒸馏按 25 秒滚动切片即时转写，观看过程中即可随时查看文字覆盖。</span>
              </button>
              <button
                type="button"
                className={`radio-card${asrMode === 'offline' ? ' is-selected' : ''}`}
                onClick={() => {
                  setAsrMode('offline');
                  markDirty('asr');
                }}
                data-testid="asr-mode-offline"
              >
                <strong>离线提交 ASR</strong>
                <span>观看时只无感录存音频零转写负载，之后在「蒸馏池」一键批量转写。</span>
              </button>
            </div>
          </section>

          <section className="paper-card settings-section">
            <h2 className="settings-h2">ASR 引擎</h2>
            <div className="pill-tabs">
              {(
                [
                  ['local-whisper', '本机 whisper.cpp（推荐·零密钥）'],
                  [
                    'macos-speech',
                    isMacDesktop ? 'macOS 原生 Speech' : 'macOS 原生 Speech（仅 macOS 26+ 可用）'
                  ],
                  ['openai-api', 'OpenAI 兼容 API（NewAPI / Whisper）']
                ] as const
              )
                .filter(([id]) => isMacDesktop || id !== 'macos-speech')
                .map(([id, label]) => {
                  const unavailable = id === 'macos-speech' && !isMacDesktop;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`pill-tab${asrProvider === id ? ' is-active' : ''}`}
                      disabled={unavailable}
                      aria-disabled={unavailable}
                      title={
                        unavailable
                          ? '仅 macOS 26+ 可用；Windows 请使用本机 whisper.cpp 或 OpenAI 兼容 API'
                          : undefined
                      }
                      onClick={() => {
                        if (unavailable) return;
                        setAsrProvider(id);
                        markDirty('asr');
                      }}
                      data-testid={`asr-provider-${id}`}
                    >
                      {label}
                    </button>
                  );
                })}
            </div>

            {!isMacDesktop ? (
              <p className="settings-hint" data-testid="asr-macos-speech-unavailable">
                macOS 原生 Speech 仅 macOS 26+ 可用；{platformName} 请使用本机 whisper.cpp 或 OpenAI
                兼容 API。
              </p>
            ) : null}
            {isMacDesktop && asrProvider === 'macos-speech' ? (
              <p className="settings-hint" data-testid="asr-macos-speech-macos-hint">
                macOS 原生 Speech 需要 macOS 26+（SpeechAnalyzer）；更早版本会自动回退到本机
                whisper.cpp 或如实标记为不可用。
              </p>
            ) : null}
            {!isMacDesktop && asrProvider === 'macos-speech' ? (
              <div
                className="vault-conflict-box"
                role="alert"
                data-testid="asr-macos-speech-current-warning"
              >
                <strong>当前配置为「macOS 原生 Speech」，在{platformName} 上不可用。</strong>
                <span>
                  请切换为「本机 whisper.cpp（推荐·零密钥）」或「OpenAI 兼容 API」后保存设置。
                </span>
              </div>
            ) : null}
            {shortcuts.isWindows ? (
              <p className="settings-hint" data-testid="asr-windows-whisper-guidance">
                Windows 未内置 whisper.cpp：可用 winget / Scoop 安装 whisper.cpp，或将
                whisper-cli.exe 加入 PATH / 手动指定完整路径；也可以直接使用 OpenAI 兼容 API。
              </p>
            ) : null}

            {asrProvider === 'openai-api' ? (
              <div className="endpoint-box">
                <EndpointSettingsForm
                  kind="asr"
                  baseUrl={asrBaseUrl}
                  model={asrModel}
                  apiKey={asrApiKey}
                  modelPlaceholder="whisper-1"
                  hasSavedKey={Boolean(settings?.asr.openai.hasApiKey)}
                  savedKeyPreview={settings?.asr.openai.apiKeyPreview}
                  keyPlaceholderWhenSaved="留空保持已保存密钥，输入新密钥覆盖"
                  apiKeyDisabled={!normalizeEndpointOrigin(asrBaseUrl)}
                  originWarning={asrOriginWarning}
                  testing={testingKinds.asr}
                  feedback={testFeedback.asr}
                  requestTimeoutSeconds={asrRequestTimeout}
                  onChangeRequestTimeoutSeconds={(v) => {
                    setAsrRequestTimeout(v);
                    markDirty('asr', 'asr');
                  }}
                  showInlineTestBar={false}
                  onChangeBaseUrl={(v) => handleBaseUrlDraftChange('asr', v)}
                  onChangeModel={(v) => {
                    setAsrModel(v);
                    markDirty('asr', 'asr');
                  }}
                  onChangeApiKey={(v) => handleApiKeyDraftChange('asr', v)}
                  onClearKey={() => void handleClearKey('asr')}
                  onTest={() => void handleTest('asr')}
                />
                <label className="settings-field">
                  <span>识别语言（可选，留空或 auto 由服务端自动检测）</span>
                  <input
                    className="paper-input"
                    type="text"
                    value={asrLanguage}
                    onChange={(e) => {
                      setAsrLanguage(e.target.value);
                      markDirty('asr', 'asr');
                    }}
                    placeholder="例如 zh / en"
                    data-testid="asr-language"
                  />
                </label>
              </div>
            ) : null}
          </section>

          <section className="paper-card settings-section">
            <label className="settings-field">
              <span>专业术语提示词（可选，用逗号分隔，提升 Whisper 识别准确度）</span>
              <input
                className="paper-input"
                type="text"
                value={asrTermsRaw}
                onChange={(e) => {
                  setAsrTermsRaw(e.target.value);
                  markDirty('asr');
                }}
                placeholder="例如：专有名词、缩写或行业术语"
              />
            </label>
          </section>
                <div className="paper-card settings-footer-card">
          <EndpointFooterActions
            testId="endpoint-test-button-asr"
            idleLabel="测试连接"
            testing={testingKinds.asr}
            disabled={asrOriginWarning}
            feedback={asrProvider === 'openai-api' ? testFeedback.asr : undefined}
            showTest={asrProvider === 'openai-api'}
            onTest={() => void handleTest('asr')}
          >
            <StableActionButton
              className="paper-button primary"
              type="submit"
              idleLabel="保存 ASR 设置"
              busyLabel="保存中…"
              doneLabel="已保存"
              phase={saving ? 'busy' : saveDone.asr ? 'done' : 'idle'}
              disabled={saving}
              spinner
              data-testid="save-asr-settings"
            />
          </EndpointFooterActions>
                </div>
              </form>
            ) : null}

            {activeSection === 'ai' ? (
              <form
                className="settings-stack settings-form-section"
                onSubmit={(e) => void handleSaveAi(e)}
              >
          <section className="paper-card settings-section">
            <h2 className="settings-h2">后台自动蒸馏默认策略</h2>
            <p className="settings-hint">
              点击顶栏「后台蒸馏」时默认采用以下配置。后台抓帧与音频全程静默入池，绝不刷屏前台
              Markdown 笔记。
            </p>
            <div className="qoder-switch-list">
              <SwitchOptionRow
                checked={captureAudio}
                onChange={(next) => {
                  setAiPolicy((prev) => ({ ...prev, captureAudio: next }));
                  markDirty('ai');
                }}
                title="同步采集媒体音频"
                description="后台蒸馏时同步录制媒体声音并进入转写队列。"
                testId="setting-capture-audio"
              />
              <SwitchOptionRow
                checked={autoStartOnPlay}
                onChange={(next) => {
                  setAiPolicy((prev) => ({ ...prev, autoStartOnPlay: next }));
                  markDirty('ai');
                }}
                title="播放时自动开启后台蒸馏"
                description="打开媒体页并开始播放时自动启动（本次手动停止后不再自动重启）。"
                testId="setting-auto-start-on-play"
              />
              <SwitchOptionRow
                checked={autoFinalize}
                onChange={(next) => {
                  setAiPolicy((prev) => ({
                    ...prev,
                    autoFinalizeOnLessonSwitch: next
                  }));
                  markDirty('ai');
                }}
                title="切换来源时自动封口任务"
                description="切换到下一个视频或课程时自动安全封口上一段蒸馏任务，防止串来源。"
                testId="setting-auto-finalize-on-lesson-switch"
              />
            </div>
            <StableActionButton
              className="ghost-button compact settings-advanced-trigger"
              icon={
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  aria-hidden="true"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
              }
              idleLabel={`高级：画面抓帧算法与灵敏度（当前：${
                detectMode === 'scene'
                  ? '智能帧跳'
                  : detectMode === 'hybrid'
                    ? '混合模式'
                    : '固定间隔'
              } · ${sensitivity === 'low' ? '低' : sensitivity === 'high' ? '高' : '标准'}）`}
              onClick={() => setShowAdvancedDistill(true)}
              data-testid="open-advanced-distill"
            />
          </section>

          <section className="paper-card settings-section" data-testid="settings-local-video-hosting">
            <h2 className="settings-h2">本地视频托管方式</h2>
            <p className="settings-hint">
              提交本地视频时默认托管到 <code>&lt;Vault&gt;/media/videos/</code>。选择「移动到 Vault
              专用目录」会把原位置文件安全移入系统{desktopSystemLabels(platform).trash}，不会重复占用磁盘空间；「复制到
              Vault」则保留原文件。
            </p>
            <SegmentedControl
              ariaLabel="本地视频托管方式"
              value={localVideoHostingMode}
              onChange={(next) => {
                setAiPolicy((prev) => ({ ...prev, localVideoHostingMode: next }));
                markDirty('ai');
              }}
              options={[
                { value: 'move', label: '移动到 Vault（默认不占双份空间）' },
                { value: 'copy', label: '复制到 Vault（保留原文件）' }
              ]}
              testIdPrefix="setting-local-video-hosting"
            />
            <p className="settings-hint">
              目标目录：<code>&lt;Vault&gt;/media/videos/</code>。如果 Vault 使用 Git
              同步，可一键写入排除规则，避免大视频进入版本历史。
            </p>
            <StableActionButton
              className="ghost-button compact settings-gitignore-button"
              idleLabel="写入 .gitignore 排除大视频"
              busyLabel="写入中…"
              reserveLabels={['写入 .gitignore 排除大视频', '写入中…']}
              phase={gitignoreBusy ? 'busy' : 'idle'}
              disabled={!onEnsureVideoGitignore || gitignoreBusy}
              onClick={() => void handleEnsureVideoGitignore()}
              data-testid="ensure-video-gitignore"
            />
          </section>

          <section className="paper-card settings-section">
            <div className="settings-block-head">
              <h2 className="settings-h2">可选 OpenAI 兼容 AI 模型（预留自动化整理）</h2>
              <ToggleSwitch
                checked={llmEnabled}
                onChange={(next) => {
                  setLlmEnabled(next);
                  markDirty('ai');
                }}
                label="启用配置"
                testId="setting-llm-enabled"
              />
            </div>
            <p className="settings-hint">
              不配置也可完整使用本机 + 外部 Agent（MCP +
              video-notes）。开启后可供应用内预整理或自定义蒸馏能力复用。
            </p>
            <EndpointSettingsForm
              kind="llm"
              baseUrl={llmBaseUrl}
              model={llmModel}
              apiKey={llmApiKey}
              modelPlaceholder="gpt-4o-mini"
              hasSavedKey={Boolean(settings?.llm.hasApiKey)}
              savedKeyPreview={settings?.llm.apiKeyPreview}
              apiKeyDisabled={!normalizeEndpointOrigin(llmBaseUrl)}
              originWarning={llmOriginWarning}
              testing={testingKinds.llm}
              feedback={testFeedback.llm}
              showInlineTestBar={false}
              onChangeBaseUrl={(v) => handleBaseUrlDraftChange('llm', v)}
              onChangeModel={(v) => {
                setLlmModel(v);
                markDirty('ai', 'llm');
              }}
              onChangeApiKey={(v) => handleApiKeyDraftChange('llm', v)}
              onClearKey={() => void handleClearKey('llm')}
              onTest={() => void handleTest('llm')}
            />
          </section>
                <div className="paper-card settings-footer-card">
          <EndpointFooterActions
            testId="endpoint-test-button-llm"
            idleLabel="测试连接"
            testing={testingKinds.llm}
            disabled={llmOriginWarning}
            feedback={testFeedback.llm}
            onTest={() => void handleTest('llm')}
          >
            <StableActionButton
              className="paper-button primary"
              type="submit"
              idleLabel="保存蒸馏与 AI 设置"
              busyLabel="保存中…"
              doneLabel="已保存"
              phase={saving ? 'busy' : saveDone.ai ? 'done' : 'idle'}
              disabled={saving}
              spinner
              data-testid="save-ai-settings"
            />
          </EndpointFooterActions>
                </div>
              </form>
            ) : null}

            {activeSection === 'kb' ? (
              <div className="settings-stack" data-testid="settings-section-kb">

          <div className="paper-card settings-section">
            <div className="settings-block-head">
              <div>
                <h2 className="settings-h2">本地知识库状态（供 MCP 检索）</h2>
                <p className="settings-hint">
                  自动汇总 Vault 成品笔记、伴看笔记草稿与语音转写，外部 Agent 可通过 MCP 工具{' '}
                  <code>search_knowledge_base</code> 直接检索。
                </p>
              </div>
              <StableActionButton
                className="paper-button primary compact"
                idleLabel="立即重建索引"
                busyLabel="索引中…"
                doneLabel="已重建"
                reserveLabels={['立即重建索引', '重建索引', '索引中…', '已重建']}
                phase={reindexing ? 'busy' : reindexDone ? 'done' : 'idle'}
                disabled={reindexing}
                spinner
                icon={<RefreshIcon size={13} />}
                onClick={() => void handleReindex()}
                data-testid="btn-kb-reindex"
              />
            </div>

            {kbStatus?.dimensionMismatch ? (
              <div
                className="vault-conflict-box sa-floating-notice"
                role="alert"
                data-testid="kb-dim-mismatch"
              >
                向量端点、模型或维度已变更（当前索引维度 {kbStatus.embeddingDimensions ?? '未知'}
                ），请先点击「立即重建索引」再使用语义检索。
              </div>
            ) : null}

            <div className="summary-grid">
              <div className="stat-box">
                <span className="stat-label">索引分块</span>
                <strong className="stat-value is-brand">{kbStatus?.chunkCount ?? 0}</strong>
                <span className="stat-hint">已向量化 {kbStatus?.embeddedChunkCount ?? 0}</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">Vault 成品笔记</span>
                <strong className="stat-value">{kbStatus?.noteCount ?? 0}</strong>
                <span className="stat-hint">Obsidian Markdown</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">伴看笔记</span>
                <strong className="stat-value">{kbStatus?.lessonNoteCount ?? 0}</strong>
                <span className="stat-hint">按来源隔离笔记</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">语音转写</span>
                <strong className="stat-value">{kbStatus?.transcriptCount ?? 0}</strong>
                <span className="stat-hint">
                  {kbStatus?.ftsEnabled ? 'SQLite FTS5 + CJK 索引已启用' : '本地关键词回退检索'}
                </span>
              </div>
              <div className="stat-box">
                <span className="stat-label">文档摘录</span>
                <strong className="stat-value">{kbStatus?.pdfExcerptCount ?? 0}</strong>
                <span className="stat-hint">PDF / PPT 页码锚点</span>
              </div>
            </div>

            <form className="field-row" onSubmit={(e) => void handleSearchKb(e)}>
              <input
                className="paper-input"
                type="text"
                value={kbQuery}
                onChange={(e) => setKbQuery(e.target.value)}
                placeholder="测试检索知识库（与 MCP search_knowledge_base 同源）…"
                data-testid="kb-search-input"
              />
              <StableActionButton
                className="paper-button"
                type="submit"
                idleLabel="检索测试"
                busyLabel="检索中…"
                phase={searchingKb ? 'busy' : 'idle'}
                disabled={searchingKb}
                spinner
                data-testid="kb-search-submit"
              />
            </form>

            {kbMode ? (
              <div className="kb-results sa-floating-panel" data-testid="kb-results-panel">
                <div className="sa-floating-panel-head">
                  <div className="settings-hint">
                    检索模式：
                    {kbMode === 'embedding'
                      ? '向量语义 + FTS5 混合检索'
                      : kbStatus?.ftsEnabled
                        ? '本地 SQLite FTS5 全文检索'
                        : '本地关键词检索'}{' '}
                    · 命中 {kbHits.length} 条
                  </div>
                  <StableActionButton
                    className="ghost-button compact"
                    idleLabel="关闭"
                    onClick={() => {
                      setKbMode(null);
                      setKbHits([]);
                    }}
                  />
                </div>
                {kbHits.length === 0 ? (
                  <p className="settings-hint">暂无匹配内容，请先点击「立即重建索引」。</p>
                ) : (
                  <ul className="kb-hit-list">
                    {kbHits.map((hit) => (
                      <li key={hit.id} className="kb-hit-row">
                        <div className="kb-hit-head">
                          <strong>{hit.title}</strong>
                          <span className="mono">{hit.score.toFixed(2)}</span>
                        </div>
                        <p className="kb-hit-snippet">
                          {hit.snippet.replace(/^[\s\S]*?---\s+/, '').trim() || hit.snippet}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
          </div>

          <form
            className="paper-card settings-section"
            onSubmit={(e) => void handleSaveEmbedding(e)}
          >
            <div className="settings-block-head">
              <h2 className="settings-h2">OpenAI 兼容 Embedding 配置（可选）</h2>
              <ToggleSwitch
                checked={embEnabled}
                onChange={(next) => {
                  setEmbEnabled(next);
                  markDirty('kb');
                }}
                label="启用向量语义检索"
                testId="setting-embedding-enabled"
              />
            </div>
            <EndpointSettingsForm
              kind="embedding"
              baseUrl={embBaseUrl}
              model={embModel}
              apiKey={embApiKey}
              modelLabel="Embedding 模型"
              dimensions={embDims}
              hasSavedKey={Boolean(settings?.embedding.hasApiKey)}
              savedKeyPreview={settings?.embedding.apiKeyPreview}
              apiKeyDisabled={!normalizeEndpointOrigin(embBaseUrl)}
              originWarning={embOriginWarning}
              testing={testingKinds.embedding}
              feedback={testFeedback.embedding}
              showInlineTestBar={false}
              onChangeBaseUrl={(v) => handleBaseUrlDraftChange('embedding', v)}
              onChangeModel={(v) => {
                setEmbModel(v);
                markDirty('kb', 'embedding');
              }}
              onChangeDimensions={(d) => {
                setEmbDims(d);
                markDirty('kb', 'embedding');
              }}
              onChangeApiKey={(v) => handleApiKeyDraftChange('embedding', v)}
              onClearKey={() => void handleClearKey('embedding')}
              onTest={() => void handleTest('embedding')}
            />
            <EndpointFooterActions
              testId="endpoint-test-button-embedding-footer"
              idleLabel="测试连通性"
              testing={testingKinds.embedding}
              disabled={embOriginWarning}
              feedback={testFeedback.embedding}
              onTest={() => void handleTest('embedding')}
            >
              <StableActionButton
                className="paper-button primary"
                type="submit"
                idleLabel="保存 Embedding 设置"
                busyLabel="保存中…"
                doneLabel="已保存"
                phase={saving ? 'busy' : saveDone.kb ? 'done' : 'idle'}
                disabled={saving}
                spinner
                data-testid="save-embedding-settings"
              />
            </EndpointFooterActions>
          </form>
        
              </div>
            ) : null}

            {activeSection === 'connections' ? (
              <div className="settings-stack" data-testid="settings-section-connections">
          <section className="paper-card settings-section" data-testid="agent-permissions-section">
            <h2 className="settings-h2">Agent 操作权限</h2>
            <div className="settings-row-item">
              <div>
                <strong>Agent 可移除历史任务时间窗口</strong>
                <p className="settings-hint">
                  设为 0 表示不限制历史；已成稿笔记与外部视频原件始终受保护
                </p>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <input
                  className="paper-input mono"
                  type="number"
                  min={0}
                  max={8760}
                  step={1}
                  aria-label="Agent 可移除历史任务时间窗口（小时）"
                  style={{ width: 88, textAlign: 'right' }}
                  key={settings?.agent.mutableWindowHours ?? 1}
                  defaultValue={settings?.agent.mutableWindowHours ?? 1}
                  disabled={!settings}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur();
                  }}
                  onBlur={(event) => {
                    const value = event.currentTarget.value;
                    const hours = Number(value);
                    if (!value || !Number.isInteger(hours) || hours < 0 || hours > 8760) {
                      event.currentTarget.value = String(settings?.agent.mutableWindowHours ?? 1);
                      onToast('error', '请输入 0 到 8760 之间的整数');
                      return;
                    }
                    if (hours !== settings?.agent.mutableWindowHours)
                      void applyPatch(
                        { agent: { mutableWindowHours: hours } },
                        'Agent 权限已保存',
                        'preserve'
                      );
                  }}
                />
                <span className="settings-hint">小时</span>
              </div>
            </div>
            <div className="settings-row-item">
              <div>
                <strong>允许 Agent 整理笔记库目录</strong>
                <p className="settings-hint">允许 Agent 在笔记库中新建、移动或重命名目录与文件</p>
              </div>
              <ToggleSwitch
                checked={settings?.agent.vaultOrganizeEnabled ?? true}
                disabled={!settings}
                label="允许 Agent 整理笔记库目录"
                onChange={(next) =>
                  void applyPatch(
                    { agent: { vaultOrganizeEnabled: next } },
                    'Agent 权限已保存',
                    'preserve'
                  )
                }
              />
            </div>
          </section>

          <div className="paper-card settings-section">
            <div className="settings-block-head">
              <div>
                <h2 className="settings-h2">
                  {checkedMcpTools
                    ? `连接外部 Agent（本机 MCP · ${checkedMcpTools.core} 核心工具 · 当前实测 ${checkedMcpTools.total}）`
                    : '连接外部 Agent（本机 MCP · 核心工具与可选样本工具）'}
                </h2>
                <p className="settings-hint">
                  Codex / Claude / Cursor 通过本机 stdio MCP
                  读取待蒸馏包、缺口覆盖率、闪卡、伴看笔记与 FTS5 知识库，并把成品笔记写回
                  Vault（零令牌外露）。工具数量以「运行连接自检」的实测值为准；样本收集关闭时隐藏{' '}
                  <code>mark_frame_feedback</code> 与 <code>get_frame_feedback</code>。
                </p>
              </div>
              <StableActionButton
                className="paper-button primary compact"
                idleLabel="运行连接自检"
                busyLabel="自检中…"
                phase={checkingAgent ? 'busy' : 'idle'}
                disabled={checkingAgent}
                spinner
                onClick={() => void handleRunAgentCheck()}
                data-testid="agent-run-check"
              />
            </div>

            {agentCheck ? (
              <div
                className={`agent-check-box sa-floating-panel${agentCheck.ok ? ' is-ok' : ' is-err'}`}
                data-testid="agent-check-output"
              >
                <div className="sa-floating-panel-head">
                  <strong>{agentCheck.ok ? '连接自检通过' : '连接自检未通过'}</strong>
                  <StableActionButton
                    className="ghost-button compact"
                    idleLabel="关闭"
                    onClick={() => setAgentCheck(null)}
                  />
                </div>
                <pre className="agent-code mono">{agentCheck.output || agentCheck.error}</pre>
              </div>
            ) : null}

            {agentInfo ? (
              <>
                <div className="settings-inline-actions">
                  <span className="settings-hint mono">
                    本地服务：{agentInfo.receiverUrl ?? '未启动'} ·{' '}
                    {agentInfo.tokenConfigured ? '本机鉴权已就绪' : '待生成'}
                  </span>
                  <StableActionButton
                    className="paper-button compact"
                    idleLabel="复制 mcpServers 配置"
                    doneLabel="已复制"
                    phase={copiedKey === 'mcp-config' ? 'done' : 'idle'}
                    onClick={() =>
                      void onCopyText(agentInfo.configSnippet).then((ok) => {
                        if (ok) flashCopied('mcp-config');
                        onToast(ok ? 'success' : 'error', ok ? '已复制 MCP 配置片段' : '复制失败');
                      })
                    }
                    data-testid="agent-copy-config"
                  />
                  <StableActionButton
                    className="ghost-button compact"
                    idleLabel="复制演示模式配置"
                    doneLabel="已复制"
                    phase={copiedKey === 'mcp-demo-config' ? 'done' : 'idle'}
                    onClick={() =>
                      void onCopyText(agentInfo.demoConfigSnippet).then((ok) => {
                        if (ok) flashCopied('mcp-demo-config');
                        onToast(ok ? 'success' : 'error', ok ? '已复制演示配置' : '复制失败');
                      })
                    }
                  />
                  {agentInfo.docsAvailable ? (
                    <StableActionButton
                      className="ghost-button compact"
                      idleLabel="查看连接文档"
                      onClick={() => onRevealPath(agentInfo.docsPath)}
                    />
                  ) : null}
                  <StableActionButton
                    className="ghost-button compact"
                    idleLabel="查看 mcpServers 配置"
                    onClick={() => setShowMcpConfig(true)}
                    data-testid="agent-view-config"
                  />
                </div>
              </>
            ) : null}
          </div>

          <div className="paper-card settings-section">
            <div className="settings-block-head">
              <div>
                <h2 className="settings-h2">
                  <GlobeCookieIcon size={14} /> Chrome 扩展联动与 Cookie 复用
                </h2>
                <p className="settings-hint">
                  在日常已登录的 Chrome 里直接看 DRM
                  加密课并捕获，或一键把当前站点登录态同步到学习台内嵌浏览器（不读硬盘密码库、不弹钥匙串）。
                </p>
              </div>
              <StableActionButton
                className="paper-button compact"
                idleLabel="打开扩展目录（extension/）"
                onClick={onRevealChromeExtension}
                data-testid="btn-reveal-chrome-ext"
              />
            </div>
            <div className="settings-hint">
              已同步站点：
              {bridge && bridge.syncedDomains.length > 0
                ? bridge.syncedDomains.join('、')
                : '尚未从 Chrome 同步站点（在扩展弹窗点击「同步登录态」即可）'}
            </div>

            {onGetPairingToken ? (
              <div className="pairing-token-box" data-testid="chrome-pairing-token-card">
                <div className="pairing-token-head">
                  <div>
                    <strong>Chrome 扩展本地配对令牌</strong>
                    <p className="settings-hint">
                      仅用于本机 <code>{pairingInfo?.receiverUrl || 'http://127.0.0.1:47821'}</code>{' '}
                      扩展认证（配置文件权限 <code>0600</code>），外部
                      Agent（MCP）自动读取，无需手填。
                    </p>
                  </div>
                </div>
                <div className="pairing-token-row">
                  <code className="pairing-token-value mono" data-testid="pairing-token-display">
                    {pairingInfo
                      ? showPairingToken
                        ? pairingInfo.token
                        : pairingInfo.maskedToken
                      : '••••••••'}
                  </code>
                  <StableActionButton
                    className="paper-button primary compact"
                    idleLabel="一键复制令牌"
                    doneLabel="已复制"
                    phase={copiedKey === 'pairing-token' ? 'done' : 'idle'}
                    onClick={() => void handleCopyPairingToken()}
                    data-testid="btn-copy-pairing-token"
                  />
                  <StableActionButton
                    className="ghost-button compact"
                    idleLabel={showPairingToken ? '隐藏' : '显示'}
                    reserveLabels={['显示', '隐藏']}
                    onClick={() => setShowPairingToken((prev) => !prev)}
                    data-testid="btn-toggle-pairing-token"
                  />
                  {onRotatePairingToken ? (
                    <StableActionButton
                      className="paper-button compact"
                      idleLabel="重置令牌"
                      reserveLabels={['重置令牌', '重新生成令牌']}
                      onClick={() => setConfirmRotateToken(true)}
                      data-testid="btn-rotate-pairing-token"
                    />
                  ) : null}
                </div>
                {pairingInfo?.configPath ? (
                  <p className="settings-hint mono pairing-token-path">
                    规范存放路径：{pairingInfo.configPath}
                  </p>
                ) : null}
              </div>
            ) : null}

            <ol className="settings-steps">
              <li>
                Chrome 地址栏打开 <code>chrome://extensions</code>，右上角开启「开发者模式」。
              </li>
              <li>
                点击「加载已解压的扩展程序」，选择本项目的 <code>extension/</code> 文件夹。
              </li>
              <li>打开媒体页，点扩展图标即可同步登录态或直接录制抓帧。</li>
            </ol>
          </div>
        
              </div>
            ) : null}

            {activeSection === 'system' ? (
              <div className="settings-stack" data-testid="settings-section-system">
                <section className="paper-card settings-section" data-testid="local-ocr-capability">
                  <div className="settings-card-head">
                    <span className="settings-card-icon">{renderSectionIcon('pulse')}</span>
                    <div>
                      <h2 className="settings-h2">本地 OCR 能力状态</h2>
                    </div>
                  </div>
                  {isMacDesktop ? (
                    <p className="settings-hint">
                      macOS Vision：内置原生 OCR（随包提供 ocr-macos 助手，最低 macOS 14），可离线识别媒体画面文字；也可选配环境变量 <code>STUDYDESK_OCR_BIN</code> 覆盖。
                    </p>
                  ) : (
                    <p className="settings-hint">
                      {shortcuts.isWindows
                        ? 'Windows 首版暂未内置本机免密钥 OCR，视频/文档画面仍可由外部 Agent 直接看图核证；可通过环境变量 STUDYDESK_OCR_BIN 接入自定义 .exe OCR 工具。'
                        : 'Linux 暂未内置本机 OCR，可安装 tesseract 等外部工具并通过 STUDYDESK_OCR_BIN 接入，或交由 Agent 直接看图核证。'}
                    </p>
                  )}
                  <p className="settings-hint mono">
                    STUDYDESK_OCR_BIN = {isMacDesktop ? 'macOS Vision（ocr-macos）' : '未配置（Agent 直看原图）'}
                  </p>
                </section>

                <section className="paper-card settings-section">
                  <div className="settings-card-head">
                    <span className="settings-card-icon">{renderSectionIcon('database')}</span>
                    <div>
                      <h2 className="settings-h2">目录与配置文件</h2>
                      <p className="settings-hint">管理 Vault 成品笔记目录、升级保留的 YAML 配置与登录态分区。</p>
                    </div>
                  </div>
                  <div className="settings-row-item vault-directory-row">
                    <div>
                      <strong>Obsidian Vault 成品笔记目录</strong>
                      <p className="settings-hint mono">{vaultPath || '默认应用 Vault 目录'}</p>
                    </div>
                    <VaultDirectoryActions
                      pending={pendingVault || settings?.pendingVaultDir || null}
                      revealLabel={shortcuts.revealOpen}
                      onReveal={vaultPath ? () => onRevealPath(vaultPath) : undefined}
                      disabled={pickingVault}
                      onRestart={() => void window.studydesk?.relaunchApp?.()}
                      onPick={() => {
                        void (async () => {
                          if (!window.studydesk?.pickVaultDir) {
                            onToast('error', '无法选择目录');
                            return;
                          }
                          setPickingVault(true);
                          try {
                            await pickVaultDirectory(
                              () => window.studydesk.pickVaultDir!(),
                              (dir) => setPendingVault(dir === vaultPath ? null : dir),
                              (message) => onToast('error', message)
                            );
                            const fresh = await onGetSettings();
                            if (fresh) setSettings(fresh);
                          } finally {
                            setPickingVault(false);
                          }
                        })();
                      }}
                    />
                  </div>

                  {settings?.configPath ? (
                    <div className="settings-row-item">
                      <div>
                        <strong>用户配置文件（YAML · 升级保留）</strong>
                        <p className="settings-hint mono" data-testid="settings-config-path">{settings.configPath}</p>
                      </div>
                      <button
                        type="button"
                        className="paper-button compact"
                        onClick={() => onRevealPath(settings.configPath!)}
                      >
                        {shortcuts.revealShow}
                      </button>
                    </div>
                  ) : null}

                  {settings?.courseSessionDir ? (
                    <div className="settings-row-item">
                      <div>
                        <strong>媒体页登录态分区（Cookie 安全隔离）</strong>
                        <p className="settings-hint">
                          遵循安全规范，已登录站点的 Cookie 保留在 Chromium 原生隔离分区（重装/重打包 <code>{appBundleLabel}</code> 自动保留），不会明文写入 YAML 配置。
                        </p>
                        <p className="settings-hint mono">{settings.courseSessionDir}</p>
                      </div>
                      <button
                        type="button"
                        className="ghost-button compact"
                        onClick={() => onRevealPath(settings.courseSessionDir!)}
                      >
                        打开目录
                      </button>
                    </div>
                  ) : null}
                </section>

                <section className="paper-card settings-section">
                  <div className="settings-row-item">
                    <div>
                      <strong>微内核插件健康状态</strong>
                      <p className="settings-hint">
                        当前 {plugins.filter((p) => p.state === 'active').length}/{plugins.length} 个插件运行中，单个插件异常只降级自身。
                      </p>
                    </div>
                    <StableActionButton
                      className="paper-button compact"
                      idleLabel="查看诊断详情"
                      icon={<ShieldCheckIcon size={14} />}
                      onClick={() => setShowPluginHealth(true)}
                      data-testid="open-plugin-health"
                    />
                  </div>
                </section>

                <section className="paper-card settings-section" data-testid="settings-about-version">
                  <div className="settings-row-item">
                    <div>
                      <strong>应用版本</strong>
                      <p className="settings-hint mono" data-testid="settings-display-version">
                        StudyDesk {settings?.displayVersion ?? '0.7.11'}
                      </p>
                    </div>
                  </div>
                </section>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {showAdvancedDistill ? (
        <div
          className="sa-overlay-veil"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setShowAdvancedDistill(false);
          }}
        >
          <div
            className="sa-overlay-card"
            role="dialog"
            aria-modal="true"
            aria-label="高级画面抓帧算法与灵敏度"
            data-testid="advanced-distill-modal"
          >
            <div className="sa-overlay-head">
              <div>
                <h2 className="sa-overlay-title">高级：画面抓帧算法与灵敏度</h2>
                <p className="sa-overlay-subtitle">
                  这些设置决定后台蒸馏如何挑选纯净帧；改动后记得保存「蒸馏与 AI 设置」。
                </p>
              </div>
              <StableActionButton
                className="ghost-button compact"
                idleLabel="关闭"
                onClick={() => setShowAdvancedDistill(false)}
              />
            </div>
            <div className="sa-overlay-body">
              <div className="settings-field">
                <span>画面抓帧算法</span>
                <PaperSelect<WebDistillDetectionMode>
                  ariaLabel="画面抓帧算法"
                  value={detectMode}
                  onChange={(next) => {
                    setAiPolicy((prev) => ({
                      ...prev,
                      defaultDetectionMode: next
                    }));
                    markDirty('ai');
                  }}
                  options={[
                    { value: 'scene', label: '智能帧跳（推荐·翻页即抓）' },
                    { value: 'hybrid', label: '混合（帧跳 + 45s 保底）' },
                    { value: 'interval', label: `固定间隔（${defaultInterval}s）` }
                  ]}
                  testId="advanced-detect-mode"
                />
              </div>
              <div className="settings-field">
                <span>帧跳灵敏度</span>
                <PaperSelect<SceneSensitivity>
                  ariaLabel="帧跳灵敏度"
                  value={sensitivity}
                  onChange={(next) => {
                    setAiPolicy((prev) => ({
                      ...prev,
                      defaultSensitivity: next
                    }));
                    markDirty('ai');
                  }}
                  options={[
                    { value: 'low', label: '低（仅大换页）' },
                    { value: 'medium', label: '标准（平衡去重）' },
                    { value: 'high', label: '高（逐行/板书变化）' }
                  ]}
                  testId="advanced-sensitivity"
                />
              </div>
              <label className="settings-field">
                <span>固定间隔采样（秒）</span>
                <input
                  className="paper-input mono"
                  type="number"
                  min={MIN_DISTILL_INTERVAL_SECONDS}
                  max={MAX_DISTILL_INTERVAL_SECONDS}
                  step={1}
                  value={defaultInterval}
                  onChange={(e) => {
                    setAiPolicy((prev) => ({ ...prev, defaultIntervalSeconds: e.target.value }));
                    markDirty('ai');
                  }}
                  onBlur={() =>
                    setAiPolicy((prev) => {
                      const parsed = Number(prev.defaultIntervalSeconds);
                      if (!Number.isFinite(parsed)) return prev;
                      const next = String(
                        Math.min(
                          MAX_DISTILL_INTERVAL_SECONDS,
                          Math.max(MIN_DISTILL_INTERVAL_SECONDS, Math.round(parsed))
                        )
                      );
                      return next === prev.defaultIntervalSeconds
                        ? prev
                        : { ...prev, defaultIntervalSeconds: next };
                    })
                  }
                  data-testid="default-distill-interval"
                />
              </label>
              <label className="settings-field">
                <span>默认最大帧数（0 = 不限，仅靠视觉去重控量）</span>
                <input
                  className="paper-input mono"
                  type="number"
                  min={MIN_DISTILL_MAX_FRAMES}
                  max={MAX_DISTILL_MAX_FRAMES}
                  step={1}
                  value={defaultMaxFrames}
                  onChange={(e) => {
                    setAiPolicy((prev) => ({ ...prev, defaultMaxFrames: e.target.value }));
                    markDirty('ai');
                  }}
                  data-testid="default-distill-max-frames"
                />
              </label>
            </div>
            <div className="sa-overlay-actions">
              <StableActionButton
                className="paper-button primary compact"
                idleLabel="完成"
                onClick={() => setShowAdvancedDistill(false)}
              />
            </div>
          </div>
        </div>
      ) : null}

      {showMcpConfig && agentInfo ? (
        <div
          className="sa-overlay-veil"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setShowMcpConfig(false);
          }}
        >
          <div
            className="sa-overlay-card sa-overlay-card--wide"
            role="dialog"
            aria-modal="true"
            aria-label="MCP 客户端配置片段"
            data-testid="mcp-config-modal"
          >
            <div className="sa-overlay-head">
              <div>
                <h2 className="sa-overlay-title">mcpServers 配置片段</h2>
                <p className="sa-overlay-subtitle">
                  Codex / Claude / Cursor 可直接粘贴这段本机 stdio MCP 配置。
                </p>
              </div>
              <StableActionButton
                className="ghost-button compact"
                idleLabel="关闭"
                onClick={() => setShowMcpConfig(false)}
              />
            </div>
            <pre className="agent-code mono">{agentInfo.configSnippet}</pre>
            <div className="sa-overlay-actions">
              <StableActionButton
                className="paper-button compact"
                idleLabel="复制 mcpServers 配置"
                doneLabel="已复制"
                phase={copiedKey === 'mcp-config' ? 'done' : 'idle'}
                onClick={() =>
                  void onCopyText(agentInfo.configSnippet).then((ok) => {
                    if (ok) flashCopied('mcp-config');
                    onToast(ok ? 'success' : 'error', ok ? '已复制 MCP 配置片段' : '复制失败');
                  })
                }
              />
            </div>
          </div>
        </div>
      ) : null}

      {showPluginHealth ? (
        <div
          className="sa-overlay-veil"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setShowPluginHealth(false);
          }}
        >
          <div
            className="sa-overlay-card"
            role="dialog"
            aria-modal="true"
            aria-label="微内核插件健康状态"
            data-testid="plugin-health-modal"
          >
            <div className="sa-overlay-head">
              <div>
                <h2 className="sa-overlay-title">微内核插件健康状态</h2>
                <p className="sa-overlay-subtitle">
                  插件按能力隔离运行，单个插件异常只降级自身、不会导致桌面应用闪退。
                </p>
              </div>
              <StableActionButton
                className="ghost-button compact"
                idleLabel="关闭"
                onClick={() => setShowPluginHealth(false)}
              />
            </div>
            <ul className="plugin-status-list">
              {plugins.map((plugin) => (
                <li key={plugin.id} className={`plugin-row is-${plugin.state}`}>
                  <div>
                    <strong>{plugin.name}</strong>
                    <span className="mono plugin-id"> · {plugin.id}</span>
                  </div>
                  <span
                    className={`status-badge is-${plugin.state === 'active' ? 'distilled' : 'preparing'}`}
                  >
                    {plugin.state === 'active' ? '运行中' : plugin.state}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {confirmRotateToken && onRotatePairingToken ? (
        <div
          className="sa-overlay-veil"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setConfirmRotateToken(false);
          }}
        >
          <div
            className="sa-overlay-card sa-overlay-card--narrow"
            role="alertdialog"
            aria-modal="true"
            aria-label="确认重新生成配对令牌"
            data-testid="confirm-rotate-token-modal"
          >
            <div className="sa-overlay-head">
              <div>
                <h2 className="sa-overlay-title">重新生成配对令牌？</h2>
                <p className="sa-overlay-subtitle">
                  旧令牌会立即失效，Chrome 扩展需要更新为新令牌。此操作不会影响你已保存的数据。
                </p>
              </div>
            </div>
            <div className="sa-overlay-actions">
              <StableActionButton
                className="ghost-button compact"
                idleLabel="取消"
                onClick={() => setConfirmRotateToken(false)}
              />
              <StableActionButton
                className="paper-button danger compact"
                idleLabel="确认重置令牌"
                busyLabel="轮换中…"
                reserveLabels={['确认重置令牌', '确认重新生成', '轮换中…', '重置中…']}
                phase={rotatingToken ? 'busy' : 'idle'}
                spinner
                onClick={() => void handleRotatePairingToken()}
                data-testid="btn-confirm-rotate-token"
              />
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
