import { FRAME_FEEDBACK_DEFAULT_MAX_MB, type FrameFeedbackMaxMb } from './frameFeedback';
import type { DistillContentPresetId } from './distillPolicy';
import type { LocalVideoHostingMode, SceneSensitivity, WebDistillDetectionMode } from './tasks';
import type { OptionalModuleId } from './modules';
import type { ShortcutOverrides } from './shortcutRegistry';

export type BrandLogoId = 'owl' | 'fox' | 'bear' | 'cat';

export type AsrMode = 'realtime' | 'offline';

export type AsrProvider = 'local-whisper' | 'macos-speech' | 'openai-api';

export const MIN_DISTILL_INTERVAL_SECONDS = 3;
export const MAX_DISTILL_INTERVAL_SECONDS = 120;
export const DEFAULT_DISTILL_INTERVAL_SECONDS = 10;

export function clampDistillIntervalSeconds(
  value: unknown,
  fallback = DEFAULT_DISTILL_INTERVAL_SECONDS
): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN;
  const base =
    Number.isFinite(parsed) && Number.isFinite(fallback)
      ? parsed
      : DEFAULT_DISTILL_INTERVAL_SECONDS;
  return Math.min(
    MAX_DISTILL_INTERVAL_SECONDS,
    Math.max(MIN_DISTILL_INTERVAL_SECONDS, Math.round(base))
  );
}

export function isValidDistillIntervalSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_DISTILL_INTERVAL_SECONDS &&
    value <= MAX_DISTILL_INTERVAL_SECONDS
  );
}

export interface OpenAiEndpointConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Optional explicit ASR language (e.g. `zh`, `en`). Omit or use `auto` to let the endpoint detect it. */
  language?: string;
}

export interface OpenAiEndpointPublic {
  enabled: boolean;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  model: string;
  language?: string;
}

export interface OpenAiEndpointUpdate {
  enabled?: boolean;
  baseUrl?: string;
  /** Omit to keep existing key; pass '' to clear; pass non-empty string to update. */
  apiKey?: string;
  model?: string;
  /** Explicit ASR language (e.g. `zh`, `en`); pass '' to clear and let the endpoint auto-detect. */
  language?: string;
  /** Explicit user consent when changing baseUrl origin without entering a new API key (N01 default false). */
  allowSavedKeyAcrossOrigin?: boolean;
}

export interface StudyDeskSettings {
  vaultDir: string | null;
  frameFeedbackEnabled: boolean;
  frameFeedbackMaxMb: FrameFeedbackMaxMb;
  asr: {
    mode: AsrMode;
    provider: AsrProvider;
    customTerms: string[];
    openai: OpenAiEndpointConfig;
  };
  distill: {
    contentProfile?: DistillContentPresetId;
    contentUseAdvanced?: boolean;
    defaultDetectionMode: WebDistillDetectionMode;
    defaultSensitivity: SceneSensitivity;
    defaultIntervalSeconds: number;
    captureAudio: boolean;
    autoStartOnPlay?: boolean;
    autoFinalizeOnLessonSwitch: boolean;
    localVideoHostingMode: LocalVideoHostingMode;
  };
  llm: OpenAiEndpointConfig;
  embedding: OpenAiEndpointConfig & {
    dimensions: number;
  };
  appearance: {
    brandLogo: BrandLogoId;
    defaultSplitOrientation: 'horizontal' | 'vertical';
  };
  plugins: {
    hiddenModules: OptionalModuleId[];
  };
  /** User shortcut overrides only (null = explicitly unassigned; absent = use registry default). */
  shortcuts: ShortcutOverrides;
}

export interface PublicStudyDeskSettings {
  vaultDir: string | null;
  frameFeedbackEnabled: boolean;
  frameFeedbackMaxMb: FrameFeedbackMaxMb;
  effectiveVaultDir: string;
  pendingVaultDir: string | null;
  asr: {
    mode: AsrMode;
    provider: AsrProvider;
    customTerms: string[];
    openai: OpenAiEndpointPublic;
  };
  distill: {
    contentProfile?: DistillContentPresetId;
    contentUseAdvanced?: boolean;
    defaultDetectionMode: WebDistillDetectionMode;
    defaultSensitivity: SceneSensitivity;
    defaultIntervalSeconds: number;
    captureAudio: boolean;
    autoStartOnPlay?: boolean;
    autoFinalizeOnLessonSwitch: boolean;
    localVideoHostingMode: LocalVideoHostingMode;
  };
  llm: OpenAiEndpointPublic;
  embedding: OpenAiEndpointPublic & {
    dimensions: number;
  };
  appearance: {
    brandLogo: BrandLogoId;
    defaultSplitOrientation: 'horizontal' | 'vertical';
  };
  plugins: {
    hiddenModules: OptionalModuleId[];
  };
  shortcuts: ShortcutOverrides;
  vaultPath: string;
  /** Path to user-editable YAML config file (default `~/.studydesk/config.yaml`). */
  configPath?: string;
  /** Chromium native `persist:course` partition directory (keeps login cookies safely across upgrades, never plaintext YAML). */
  courseSessionDir?: string;
  /** Non-fatal YAML/config parse warning when user hand-edited config contains syntax errors. */
  parseWarning?: string | null;
  /** Backup path created when a corrupted config file was preserved instead of overwritten. */
  backupPath?: string | null;
  /** Non-null when the last persistence attempt failed on disk. */
  persistError?: string | null;
}

export interface UpdateSettingsInput {
  vaultDir?: string | null;
  frameFeedbackEnabled?: boolean;
  frameFeedbackMaxMb?: FrameFeedbackMaxMb;
  /** Optional field snapshot from the caller's last read; concurrent changes on other fields merge cleanly. */
  expectedBase?: SettingsExpectedBase;
  asr?: {
    mode?: AsrMode;
    provider?: AsrProvider;
    customTerms?: string[];
    openai?: OpenAiEndpointUpdate;
  };
  distill?: {
    contentProfile?: DistillContentPresetId;
    contentUseAdvanced?: boolean;
    defaultDetectionMode?: WebDistillDetectionMode;
    defaultSensitivity?: SceneSensitivity;
    defaultIntervalSeconds?: number;
    captureAudio?: boolean;
    autoStartOnPlay?: boolean;
    autoFinalizeOnLessonSwitch?: boolean;
    localVideoHostingMode?: LocalVideoHostingMode;
  };
  llm?: OpenAiEndpointUpdate;
  embedding?: OpenAiEndpointUpdate & {
    dimensions?: number;
  };
  appearance?: {
    brandLogo?: BrandLogoId;
    defaultSplitOrientation?: 'horizontal' | 'vertical';
  };
  plugins?: {
    hiddenModules?: OptionalModuleId[];
  };
  shortcuts?: ShortcutOverrides;
}

export type SettingsExpectedBase = {
  vaultDir?: string | null;
  frameFeedbackEnabled?: boolean;
  frameFeedbackMaxMb?: FrameFeedbackMaxMb;
  asr?: Partial<Omit<NonNullable<UpdateSettingsInput['asr']>, 'openai'>> & {
    openai?: Partial<OpenAiEndpointUpdate>;
  };
  distill?: NonNullable<UpdateSettingsInput['distill']>;
  llm?: Partial<OpenAiEndpointUpdate>;
  embedding?: Partial<OpenAiEndpointUpdate & { dimensions?: number }>;
  appearance?: Partial<NonNullable<UpdateSettingsInput['appearance']>>;
  plugins?: {
    hiddenModules?: OptionalModuleId[];
  };
  shortcuts?: ShortcutOverrides;
};

export interface SettingsFieldConflict {
  path: string;
}

export interface SettingsSummary {
  asrMode: AsrMode;
  asrProvider: AsrProvider;
  contentProfile?: DistillContentPresetId;
  contentUseAdvanced?: boolean;
  defaultDetectionMode: WebDistillDetectionMode;
  defaultSensitivity: SceneSensitivity;
  defaultIntervalSeconds: number;
  captureAudio: boolean;
  autoStartOnPlay?: boolean;
  autoFinalizeOnLessonSwitch: boolean;
  /** Default hosting mode when submitting local videos to `<Vault>/media/videos/`. */
  localVideoHostingMode: LocalVideoHostingMode;
  brandLogo: BrandLogoId;
  defaultSplitOrientation: 'horizontal' | 'vertical';
  hiddenModules: OptionalModuleId[];
  shortcuts: ShortcutOverrides;
  hasOpenAiAsr: boolean;
  hasLlmConfigured: boolean;
  hasEmbeddingConfigured: boolean;
  kbChunkCount: number;
}

export type EndpointTestKind = 'asr' | 'llm' | 'embedding';

export interface EndpointTestDraft {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  dimensions?: number;
  /** Explicit user consent to send a previously saved API key to a different origin (N01 default false). */
  allowSavedKeyAcrossOrigin?: boolean;
}

export interface SettingsUpdateResult {
  ok: boolean;
  settings?: PublicStudyDeskSettings;
  persisted?: boolean;
  warning?: string;
  error?: string;
  conflicts?: SettingsFieldConflict[];
}

function publicEndpointBase(endpoint: OpenAiEndpointPublic): Partial<OpenAiEndpointUpdate> {
  return {
    enabled: endpoint.enabled,
    baseUrl: endpoint.baseUrl,
    model: endpoint.model,
    ...(endpoint.language !== undefined ? { language: endpoint.language } : {})
  };
}

/** Strips secret/derived-only fields so `expectedBase` never carries an API key over IPC. */
export function pickPublicSettingsExpectedBase(
  settings: PublicStudyDeskSettings
): SettingsExpectedBase {
  return {
    vaultDir: settings.vaultDir,
    frameFeedbackEnabled: settings.frameFeedbackEnabled,
    frameFeedbackMaxMb: settings.frameFeedbackMaxMb,
    asr: {
      mode: settings.asr.mode,
      provider: settings.asr.provider,
      customTerms: [...settings.asr.customTerms],
      openai: publicEndpointBase(settings.asr.openai)
    },
    distill: { ...settings.distill },
    llm: publicEndpointBase(settings.llm),
    embedding: {
      ...publicEndpointBase(settings.embedding),
      dimensions: settings.embedding.dimensions
    },
    appearance: { ...settings.appearance },
    plugins: { hiddenModules: [...settings.plugins.hiddenModules] },
    shortcuts: { ...settings.shortcuts }
  };
}

export function pickSettingsExpectedBase(settings: StudyDeskSettings): SettingsExpectedBase {
  return {
    vaultDir: settings.vaultDir,
    frameFeedbackEnabled: settings.frameFeedbackEnabled,
    frameFeedbackMaxMb: settings.frameFeedbackMaxMb,
    asr: {
      mode: settings.asr.mode,
      provider: settings.asr.provider,
      customTerms: [...settings.asr.customTerms],
      openai: {
        enabled: settings.asr.openai.enabled,
        baseUrl: settings.asr.openai.baseUrl,
        model: settings.asr.openai.model,
        ...(settings.asr.openai.language !== undefined
          ? { language: settings.asr.openai.language }
          : {})
      }
    },
    distill: { ...settings.distill },
    llm: {
      enabled: settings.llm.enabled,
      baseUrl: settings.llm.baseUrl,
      model: settings.llm.model,
      ...(settings.llm.language !== undefined ? { language: settings.llm.language } : {})
    },
    embedding: {
      enabled: settings.embedding.enabled,
      baseUrl: settings.embedding.baseUrl,
      model: settings.embedding.model,
      dimensions: settings.embedding.dimensions,
      ...(settings.embedding.language !== undefined
        ? { language: settings.embedding.language }
        : {})
    },
    appearance: { ...settings.appearance },
    plugins: { hiddenModules: [...settings.plugins.hiddenModules] },
    shortcuts: { ...settings.shortcuts }
  };
}

export interface TestEndpointResult {
  ok: boolean;
  kind: EndpointTestKind;
  latencyMs?: number;
  detail?: string;
  testedBaseUrl?: string;
  testedModel?: string;
  usedUnsavedDraft?: boolean;
  error?: string;
}

export const DEFAULT_STUDYDESK_SETTINGS: StudyDeskSettings = {
  vaultDir: null,
  frameFeedbackEnabled: false,
  frameFeedbackMaxMb: FRAME_FEEDBACK_DEFAULT_MAX_MB,
  asr: {
    mode: 'realtime',
    provider: 'local-whisper',
    customTerms: [],
    openai: {
      enabled: false,
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: 'whisper-1'
    }
  },
  distill: {
    contentProfile: 'slides',
    contentUseAdvanced: false,
    defaultDetectionMode: 'scene',
    defaultSensitivity: 'medium',
    defaultIntervalSeconds: DEFAULT_DISTILL_INTERVAL_SECONDS,
    captureAudio: true,
    autoStartOnPlay: false,
    autoFinalizeOnLessonSwitch: true,
    localVideoHostingMode: 'move'
  },
  llm: {
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini'
  },
  embedding: {
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'text-embedding-3-small',
    dimensions: 1536
  },
  appearance: {
    brandLogo: 'fox',
    defaultSplitOrientation: 'horizontal'
  },
  plugins: {
    hiddenModules: []
  },
  shortcuts: {}
};

export function maskApiKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}
