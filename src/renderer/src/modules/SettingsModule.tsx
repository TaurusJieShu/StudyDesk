import { updateHiddenModuleIntent } from '../features/studyDesk/useStudyDesk';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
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
  MAX_DISTILL_INTERVAL_SECONDS,
  MIN_DISTILL_INTERVAL_SECONDS,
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
  noteShortcutLabels,
  resolveDesktopPlatform
} from '../../../shared/shortcutLabels';
import { BRAND_LOGO_OPTIONS, BrandLogo } from '../ui/BrandLogo';
import { EndpointSettingsForm } from '../ui/EndpointSettingsForm';
import { StableActionButton } from '../ui/StableActionButton';
import {
  AgentIcon,
  BookVaultIcon,
  DatabaseIcon,
  GlobeCookieIcon,
  RefreshIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SparklesIcon,
  WaveIcon
} from '../ui/Icons';

type SettingsTab = 'asr' | 'ai' | 'kb' | 'connections' | 'system';

interface AiPolicyFormValues {
  defaultDetectionMode: WebDistillDetectionMode;
  defaultSensitivity: SceneSensitivity;
  defaultIntervalSeconds: string;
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
  uiZoomFactor: number;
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

export function SettingsModule({
  state,
  uiZoomFactor,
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
  const [tab, setTab] = useState<SettingsTab>('asr');
  const [settings, setSettings] = useState<PublicStudyDeskSettings | null>(null);
  const [saving, setSaving] = useState(false);

  // ASR draft state
  const [asrMode, setAsrMode] = useState<AsrMode>('realtime');
  const [asrProvider, setAsrProvider] = useState<AsrProvider>('local-whisper');
  const [asrTermsRaw, setAsrTermsRaw] = useState('');
  const [asrBaseUrl, setAsrBaseUrl] = useState('https://api.openai.com/v1');
  const [asrApiKey, setAsrApiKey] = useState('');
  const [asrModel, setAsrModel] = useState('whisper-1');
  const [asrLanguage, setAsrLanguage] = useState('');

  // Distill + LLM draft state
  const [aiPolicy, setAiPolicy] = useState<AiPolicyFormValues>(DEFAULT_AI_POLICY_FORM);
  const aiPolicyBaseRef = useRef<AiPolicyFormValues>(DEFAULT_AI_POLICY_FORM);
  const {
    defaultDetectionMode: detectMode,
    defaultSensitivity: sensitivity,
    defaultIntervalSeconds: defaultInterval,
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
      if (scope === 'all' || scope === 'asr') {
        setAsrMode(loaded.asr.mode);
        setAsrProvider(loaded.asr.provider);
        setAsrTermsRaw(loaded.asr.customTerms.join('，'));
        setAsrBaseUrl(loaded.asr.openai.baseUrl || 'https://api.openai.com/v1');
        setAsrModel(loaded.asr.openai.model || 'whisper-1');
        setAsrLanguage(loaded.asr.openai.language ?? '');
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
    if (tab !== 'connections' || !onGetPairingToken) return;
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
  }, [tab, onGetPairingToken]);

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

  const plugins = state?.plugins ?? [];
  const bridge = state?.chromeBridge;
  const vaultPath = settings?.vaultPath || state?.vaultPath || '';
  const courseZoom = state?.browserNav.zoomFactor ?? 1;
  const platform = resolveDesktopPlatform();
  const shortcuts = desktopShortcutLabels(platform);
  const noteShortcutHint = noteShortcutLabels();
  const isMacDesktop = shortcuts.isMac;
  const platformName = shortcuts.isMac ? 'macOS' : shortcuts.isWindows ? 'Windows' : 'Linux';
  const appBundleLabel = isMacDesktop ? 'StudyDesk.app' : 'StudyDesk';

  return (
    <section
      className="page-module settings-module"
      aria-label="学习台设置中心"
      data-testid="settings-module"
    >
      <header className="page-header">
        <div>
          <h1 className="page-title">设置</h1>
          <p className="page-subtitle">
            配置项统一收纳在这里，学习主界面保持干净。所有 API
            密钥仅存于本机私有目录，默认零内置密钥。
          </p>
        </div>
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

      <div className="settings-tabs" role="tablist" aria-label="设置分类">
        {(
          [
            ['asr', 'ASR 与转写', <WaveIcon key="i" size={13} />, dirtySections.asr],
            ['ai', 'AI 模型与蒸馏', <SparklesIcon key="i" size={13} />, dirtySections.ai],
            ['kb', '知识库与 Embedding', <DatabaseIcon key="i" size={13} />, dirtySections.kb],
            ['connections', '外部连接（MCP / Chrome）', <AgentIcon key="i" size={13} />, false],
            ['system', '外观与系统', <SettingsIcon key="i" size={13} />, false]
          ] as const
        ).map(([id, label, icon, isDirty]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`pill-tab${tab === id ? ' is-active' : ''}`}
            onClick={() => setTab(id)}
            data-testid={`settings-tab-${id}`}
          >
            {icon}
            {label}
            {isDirty ? (
              <span className="tab-dirty-dot" title="有未保存改动" aria-label="未保存" />
            ) : null}
          </button>
        ))}
      </div>

      {/* TAB 1: ASR */}
      {tab === 'asr' ? (
        <form
          className="paper-card has-top-rule settings-section"
          onSubmit={(e) => void handleSaveAsr(e)}
        >
          <div className="settings-block">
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
                <span>观看时只无感录存音频零转写负载，之后在「待蒸馏」一键批量转写。</span>
              </button>
            </div>
          </div>

          <div className="settings-block">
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
          </div>

          <div className="settings-block">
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
          </div>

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
        </form>
      ) : null}

      {/* TAB 2: AI & DISTILL */}
      {tab === 'ai' ? (
        <form
          className="paper-card has-top-rule settings-section"
          onSubmit={(e) => void handleSaveAi(e)}
        >
          <div className="settings-block">
            <h2 className="settings-h2">后台自动蒸馏默认策略</h2>
            <p className="settings-hint">
              点击顶栏「后台蒸馏」时默认采用以下配置。后台抓帧与音频全程静默入池，绝不刷屏前台
              Markdown 笔记。
            </p>
            <div className="settings-checks">
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={captureAudio}
                  onChange={(e) => {
                    setAiPolicy((prev) => ({ ...prev, captureAudio: e.target.checked }));
                    markDirty('ai');
                  }}
                  data-testid="setting-capture-audio"
                />
                后台蒸馏默认同步采集媒体音频
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={autoStartOnPlay}
                  onChange={(e) => {
                    setAiPolicy((prev) => ({ ...prev, autoStartOnPlay: e.target.checked }));
                    markDirty('ai');
                  }}
                  data-testid="setting-auto-start-on-play"
                />
                打开媒体页并开始播放时默认自动开启后台蒸馏（本次手动停止后不再自动重启）
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={autoFinalize}
                  onChange={(e) => {
                    setAiPolicy((prev) => ({
                      ...prev,
                      autoFinalizeOnLessonSwitch: e.target.checked
                    }));
                    markDirty('ai');
                  }}
                  data-testid="setting-auto-finalize-on-lesson-switch"
                />
                切换到下一个来源时自动安全封口上一段后台蒸馏任务（防串来源）
              </label>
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
          </div>

          <div className="settings-block" data-testid="settings-local-video-hosting">
            <h2 className="settings-h2">本地视频托管方式</h2>
            <p className="settings-hint">
              提交本地视频时默认托管到 <code>&lt;Vault&gt;/media/videos/</code>。选择「移动到 Vault
              专用目录」会把原位置文件安全移入系统废纸篓，不会重复占用磁盘空间；「复制到
              Vault」则保留原文件。
            </p>
            <div className="settings-checks" role="radiogroup" aria-label="本地视频托管方式">
              <label className="checkbox-label">
                <input
                  type="radio"
                  name="local-video-hosting-mode"
                  checked={localVideoHostingMode === 'move'}
                  onChange={() => {
                    setAiPolicy((prev) => ({ ...prev, localVideoHostingMode: 'move' }));
                    markDirty('ai');
                  }}
                  data-testid="setting-local-video-hosting-move"
                />
                移动到 Vault 专用目录（默认，不重复占空间）
              </label>
              <label className="checkbox-label">
                <input
                  type="radio"
                  name="local-video-hosting-mode"
                  checked={localVideoHostingMode === 'copy'}
                  onChange={() => {
                    setAiPolicy((prev) => ({ ...prev, localVideoHostingMode: 'copy' }));
                    markDirty('ai');
                  }}
                  data-testid="setting-local-video-hosting-copy"
                />
                复制到 Vault（保留原文件）
              </label>
            </div>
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
          </div>

          <div className="settings-block">
            <div className="settings-block-head">
              <h2 className="settings-h2">可选 OpenAI 兼容 AI 模型（预留自动化整理）</h2>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={llmEnabled}
                  onChange={(e) => {
                    setLlmEnabled(e.target.checked);
                    markDirty('ai');
                  }}
                />
                启用配置
              </label>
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
          </div>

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
        </form>
      ) : null}

      {/* TAB 3: KB & EMBEDDING */}
      {tab === 'kb' ? (
        <div className="settings-stack">
          <div className="paper-card has-top-rule settings-section">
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
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={embEnabled}
                  onChange={(e) => {
                    setEmbEnabled(e.target.checked);
                    markDirty('kb');
                  }}
                />
                启用向量语义检索
              </label>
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

      {/* TAB 4: CONNECTIONS (MCP + CHROME) */}
      {tab === 'connections' ? (
        <div className="settings-stack">
          <div className="paper-card has-top-rule settings-section">
            <div className="settings-block-head">
              <div>
                <h2 className="settings-h2">连接外部 Agent（本机 MCP · 40 工具）</h2>
                <p className="settings-hint">
                  Codex / Claude / Cursor 通过本机 stdio MCP
                  读取待蒸馏包、缺口覆盖率、闪卡、伴看笔记与 FTS5 知识库，并把成品笔记写回
                  Vault（零令牌外露）。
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

      {/* TAB 5: APPEARANCE & SYSTEM */}
      {tab === 'system' ? (
        <div className="settings-stack">
          <div className="paper-card has-top-rule settings-section">
            <h2 className="settings-h2">品牌动物图标（同步用于侧栏与未来桌面 App）</h2>
            <div className="logo-picker-grid">
              {BRAND_LOGO_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`logo-option-card${brandLogo === opt.id ? ' is-selected' : ''}`}
                  onClick={() => void handlePickLogo(opt.id)}
                  data-testid={`logo-pick-${opt.id}`}
                >
                  <BrandLogo variant={opt.id} size={42} />
                  <strong>{opt.name}</strong>
                  <span>{opt.tagline}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="paper-card settings-section" data-testid="optional-modules-section">
            <h2 className="settings-h2">可选模块显示</h2>
            <p className="settings-hint">隐藏仅收起侧栏与快捷入口，不会删除已保存的本地数据。</p>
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
                      className="settings-switch"
                      aria-checked={visible}
                      aria-label={`${copy.label}显示开关`}
                      onClick={() => void handleToggleHiddenModule(moduleId)}
                      data-testid={`toggle-module-${moduleId}`}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <div className="paper-card settings-section" data-testid="local-ocr-capability">
            <h2 className="settings-h2">本地 OCR 能力状态</h2>
            {isMacDesktop ? (
              <p className="settings-hint">
                macOS Vision：内置原生 OCR（随包提供 ocr-macos 助手，最低 macOS
                14），可离线识别媒体画面文字；也可选配环境变量 <code>STUDYDESK_OCR_BIN</code> 覆盖。
              </p>
            ) : (
              <p className="settings-hint">
                {shortcuts.isWindows
                  ? 'Windows 首版暂未内置本机免密钥 OCR，视频/文档画面仍可由外部 Agent 直接看图核证；可通过环境变量 STUDYDESK_OCR_BIN 接入自定义 .exe OCR 工具。'
                  : 'Linux 暂未内置本机 OCR，可安装 tesseract 等外部工具并通过 STUDYDESK_OCR_BIN 接入，或交由 Agent 直接看图核证。'}
              </p>
            )}
            <p className="settings-hint mono">
              STUDYDESK_OCR_BIN ={' '}
              {isMacDesktop ? 'macOS Vision（ocr-macos）' : '未配置（Agent 直看原图）'}
            </p>
          </div>

          <div className="paper-card settings-section">
            <h2 className="settings-h2">界面显示、缩放与 Vault 目录</h2>
            <div className="settings-row-item">
              <div>
                <strong>默认工作台分栏</strong>
                <p className="settings-hint">
                  横屏 16:9 视频推荐「上下宽屏」，普通宽屏可用「左右分栏」（快捷键{' '}
                  {shortcuts.toggleSplit}）。
                </p>
              </div>
              <div className="pill-tabs">
                <button
                  type="button"
                  className={`pill-tab${defaultSplit === 'horizontal' ? ' is-active' : ''}`}
                  onClick={() => void handleChangeSplit('horizontal')}
                >
                  左右分栏
                </button>
                <button
                  type="button"
                  className={`pill-tab${defaultSplit === 'vertical' ? ' is-active' : ''}`}
                  onClick={() => void handleChangeSplit('vertical')}
                >
                  上下宽屏
                </button>
              </div>
            </div>

            <div className="settings-row-item">
              <div>
                <strong>
                  界面缩放（{noteShortcutHint.mod}+ / {noteShortcutHint.mod}- /{' '}
                  {noteShortcutHint.mod}0）
                </strong>
                <p className="settings-hint">
                  缩放变更后右上角会短暂浮现提示（1.5 秒自动淡出，悬停暂停，点击恢复 100%）。
                </p>
              </div>
              <div className="zoom-pill">
                <button
                  type="button"
                  className="zoom-step-btn"
                  onClick={() => void onAdjustZoom({ target: 'ui', action: 'out' })}
                >
                  −
                </button>
                <StableActionButton
                  className="zoom-reset-btn mono"
                  idleLabel={`${Math.round(uiZoomFactor * 100)}%`}
                  reserveLabels={[
                    '67%',
                    '75%',
                    '80%',
                    '90%',
                    '100%',
                    '110%',
                    '125%',
                    '150%',
                    '175%',
                    '200%'
                  ]}
                  onClick={() => void onAdjustZoom({ target: 'ui', action: 'reset' })}
                />
                <button
                  type="button"
                  className="zoom-step-btn"
                  onClick={() => void onAdjustZoom({ target: 'ui', action: 'in' })}
                >
                  +
                </button>
              </div>
            </div>

            <div className="settings-row-item">
              <div>
                <strong>
                  媒体页缩放（{shortcuts.courseZoomIn} / {shortcuts.courseZoomOut} /{' '}
                  {shortcuts.courseZoomReset}）
                </strong>
                <p className="settings-hint">仅缩放内嵌媒体页，不影响学习台外框排版。</p>
              </div>
              <div className="zoom-pill">
                <button
                  type="button"
                  className="zoom-step-btn"
                  onClick={() => void onAdjustZoom({ target: 'course', action: 'out' })}
                >
                  −
                </button>
                <StableActionButton
                  className="zoom-reset-btn mono"
                  idleLabel={`${Math.round(courseZoom * 100)}%`}
                  reserveLabels={[
                    '67%',
                    '75%',
                    '80%',
                    '90%',
                    '100%',
                    '110%',
                    '125%',
                    '150%',
                    '175%',
                    '200%'
                  ]}
                  onClick={() => void onAdjustZoom({ target: 'course', action: 'reset' })}
                />
                <button
                  type="button"
                  className="zoom-step-btn"
                  onClick={() => void onAdjustZoom({ target: 'course', action: 'in' })}
                >
                  +
                </button>
              </div>
            </div>

            <div className="settings-row-item">
              <div>
                <strong>Obsidian Vault 成品笔记目录</strong>
                <p className="settings-hint mono">{vaultPath || '默认应用 Vault 目录'}</p>
              </div>
              {vaultPath ? (
                <button
                  type="button"
                  className="paper-button compact"
                  onClick={() => onRevealPath(vaultPath)}
                >
                  <BookVaultIcon size={13} />
                  {shortcuts.revealOpen}
                </button>
              ) : null}
            </div>

            {settings?.configPath ? (
              <div className="settings-row-item">
                <div>
                  <strong>用户配置文件（YAML · 升级保留）</strong>
                  <p className="settings-hint mono" data-testid="settings-config-path">
                    {settings.configPath}
                  </p>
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
                    遵循安全规范，已登录站点的 Cookie 保留在 Chromium 原生隔离分区（重装/重打包{' '}
                    <code>{appBundleLabel}</code> 自动保留），不会明文写入 YAML 配置。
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
          </div>

          <div className="paper-card settings-section">
            <StableActionButton
              className="ghost-button compact"
              idleLabel={`诊断：微内核插件健康状态（${
                plugins.filter((p) => p.state === 'active').length
              }/${plugins.length} 运行中）`}
              icon={<ShieldCheckIcon size={14} />}
              onClick={() => setShowPluginHealth(true)}
              data-testid="open-plugin-health"
            />
          </div>
        </div>
      ) : null}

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
              <label className="settings-field">
                <span>画面抓帧算法</span>
                <select
                  className="paper-select"
                  value={detectMode}
                  onChange={(e) => {
                    setAiPolicy((prev) => ({
                      ...prev,
                      defaultDetectionMode: e.target.value as WebDistillDetectionMode
                    }));
                    markDirty('ai');
                  }}
                >
                  <option value="scene">智能帧跳（推荐·翻页即抓）</option>
                  <option value="hybrid">混合（帧跳 + 45s 保底）</option>
                  <option value="interval">固定间隔（{defaultInterval}s）</option>
                </select>
              </label>
              <label className="settings-field">
                <span>帧跳灵敏度</span>
                <select
                  className="paper-select"
                  value={sensitivity}
                  onChange={(e) => {
                    setAiPolicy((prev) => ({
                      ...prev,
                      defaultSensitivity: e.target.value as SceneSensitivity
                    }));
                    markDirty('ai');
                  }}
                >
                  <option value="low">低（仅大换页）</option>
                  <option value="medium">标准（平衡去重）</option>
                  <option value="high">高（PPT 逐行/板书变化）</option>
                </select>
              </label>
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
