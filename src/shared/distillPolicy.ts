import type {
  LocalVideoHostingMode,
  SceneSensitivity,
  StartWebDistillInput,
  SubmitLocalVideoInput,
  WebDistillDetectionMode
} from './tasks';

export type DistillContentPresetId =
  'slides' | 'talking_head' | 'short_action' | 'code_demo' | 'long_lecture' | 'audio_only';

export interface DistillPresetParams {
  detectionMode: WebDistillDetectionMode | 'audio_only';
  sensitivity: SceneSensitivity;
  intervalSeconds: number;
  madThreshold: number;
  blockThreshold: number;
  dHashThreshold: number;
  blockMadThreshold: number;
  pipMaskEnabled: boolean;
  cooldownSeconds: number;
  maxHeartbeatSeconds: number | null;
  sceneThreshold: number;
  minGapSeconds: number;
  maxFrameWidth: number;
  /** Legacy/base cap kept for backward-compatible preset display. */
  maxFrames: number;
  /** Adaptive target spacing used to derive the runtime frame budget. */
  targetGapSeconds: number;
  minFrames: number;
  hardMaxFrames: number;
  /** Runtime budget computed from the observed video duration. */
  effectiveMaxFrames: number;
  /** Down-weight the central 2×2 macroblocks (lecturer face/body). */
  centerMaskEnabled: boolean;
  /** Down-weight the bottom 15–20% scrolling subtitle band. */
  subtitleMaskEnabled: boolean;
  weights: { visual: number; audio: number };
}

export const DISTILL_PRESETS: Record<DistillContentPresetId, DistillPresetParams> = {
  slides: {
    detectionMode: 'hybrid',
    sensitivity: 'medium',
    intervalSeconds: 1.5,
    madThreshold: 10.5,
    blockThreshold: 0.18,
    dHashThreshold: 10,
    blockMadThreshold: 14,
    pipMaskEnabled: true,
    cooldownSeconds: 2.5,
    maxHeartbeatSeconds: 45,
    sceneThreshold: 0.28,
    minGapSeconds: 2.5,
    maxFrameWidth: 1280,
    maxFrames: 150,
    targetGapSeconds: 8,
    minFrames: 20,
    hardMaxFrames: 240,
    effectiveMaxFrames: 150,
    centerMaskEnabled: false,
    subtitleMaskEnabled: true,
    weights: { visual: 50, audio: 50 }
  },
  talking_head: {
    detectionMode: 'scene',
    sensitivity: 'low',
    intervalSeconds: 3,
    madThreshold: 24,
    blockThreshold: 0.45,
    dHashThreshold: 18,
    blockMadThreshold: 18,
    pipMaskEnabled: false,
    cooldownSeconds: 15,
    maxHeartbeatSeconds: 45,
    sceneThreshold: 0.45,
    minGapSeconds: 20,
    maxFrameWidth: 960,
    maxFrames: 12,
    targetGapSeconds: 45,
    minFrames: 8,
    hardMaxFrames: 60,
    effectiveMaxFrames: 12,
    centerMaskEnabled: true,
    subtitleMaskEnabled: true,
    weights: { visual: 10, audio: 90 }
  },
  short_action: {
    detectionMode: 'hybrid',
    sensitivity: 'high',
    intervalSeconds: 1,
    madThreshold: 7.5,
    blockThreshold: 0.12,
    dHashThreshold: 8,
    blockMadThreshold: 12,
    pipMaskEnabled: false,
    cooldownSeconds: 1.2,
    maxHeartbeatSeconds: 12,
    sceneThreshold: 0.2,
    minGapSeconds: 1.5,
    maxFrameWidth: 1280,
    maxFrames: 60,
    targetGapSeconds: 12,
    minFrames: 15,
    hardMaxFrames: 180,
    effectiveMaxFrames: 60,
    centerMaskEnabled: true,
    subtitleMaskEnabled: true,
    weights: { visual: 70, audio: 30 }
  },
  code_demo: {
    detectionMode: 'hybrid',
    sensitivity: 'high',
    intervalSeconds: 1.5,
    madThreshold: 5,
    blockThreshold: 0.06,
    dHashThreshold: 6,
    blockMadThreshold: 9,
    pipMaskEnabled: false,
    cooldownSeconds: 3,
    maxHeartbeatSeconds: 25,
    sceneThreshold: 0.12,
    minGapSeconds: 3,
    maxFrameWidth: 1920,
    maxFrames: 180,
    targetGapSeconds: 6,
    minFrames: 20,
    hardMaxFrames: 300,
    effectiveMaxFrames: 180,
    centerMaskEnabled: false,
    subtitleMaskEnabled: false,
    weights: { visual: 65, audio: 35 }
  },
  long_lecture: {
    detectionMode: 'hybrid',
    sensitivity: 'low',
    intervalSeconds: 2.5,
    madThreshold: 16,
    blockThreshold: 0.3,
    dHashThreshold: 13,
    blockMadThreshold: 15,
    pipMaskEnabled: true,
    cooldownSeconds: 8,
    maxHeartbeatSeconds: 90,
    sceneThreshold: 0.35,
    minGapSeconds: 10,
    maxFrameWidth: 1280,
    maxFrames: 120,
    targetGapSeconds: 60,
    minFrames: 20,
    hardMaxFrames: 120,
    effectiveMaxFrames: 120,
    centerMaskEnabled: true,
    subtitleMaskEnabled: true,
    weights: { visual: 35, audio: 65 }
  },
  audio_only: {
    detectionMode: 'audio_only',
    sensitivity: 'medium',
    intervalSeconds: 1.5,
    madThreshold: 10.5,
    blockThreshold: 0.18,
    dHashThreshold: 10,
    blockMadThreshold: 14,
    pipMaskEnabled: false,
    cooldownSeconds: 2.5,
    maxHeartbeatSeconds: null,
    sceneThreshold: 0.3,
    minGapSeconds: 2.5,
    maxFrameWidth: 1280,
    maxFrames: 0,
    targetGapSeconds: 0,
    minFrames: 0,
    hardMaxFrames: 0,
    effectiveMaxFrames: 0,
    centerMaskEnabled: false,
    subtitleMaskEnabled: false,
    weights: { visual: 0, audio: 100 }
  }
};

export function isDistillContentPresetId(value: unknown): value is DistillContentPresetId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(DISTILL_PRESETS, value);
}

export const MAX_WEB_FRAMES = 300;

export type FramePolicy =
  | { kind: 'none' }
  | { kind: 'unlimited' }
  | { kind: 'bounded'; limit: number };

/**
 * Resolves the effective frame capture policy for a task/session:
 * - `audio_only` → `{ kind: 'none' }` (rejects positive `maxFrames`)
 * - explicit `maxFrames > 0` → `{ kind: 'bounded', limit: maxFrames }`
 * - omitted or `maxFrames === 0` → `{ kind: 'unlimited' }` (new default)
 */
export function resolveFramePolicy(input: {
  contentProfile?: DistillContentPresetId;
  maxFrames?: number | null;
}): FramePolicy {
  const rawMax = input.maxFrames;
  if (rawMax !== undefined && rawMax !== null) {
    if (typeof rawMax !== 'number' || !Number.isSafeInteger(rawMax) || rawMax < 0) {
      throw new Error('maxFrames 必须是非负安全整数（0 表示不限帧数）');
    }
  }
  if (input.contentProfile === 'audio_only') {
    if (typeof rawMax === 'number' && rawMax > 0) {
      throw new Error('audio_only 纯音频模式不支持正数 maxFrames');
    }
    return { kind: 'none' };
  }
  if (typeof rawMax === 'number' && rawMax > 0) {
    return { kind: 'bounded', limit: rawMax };
  }
  return { kind: 'unlimited' };
}

function clampNumber(min: number, value: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Runtime frame budget derived from the real observed duration:
 * `clamp(minFrames, ceil(duration / targetGapSeconds) + 1, hardMaxFrames)`.
 * Unknown durations use a conservative half of the legacy cap so the first
 * probe can measure the video without silently burning the hard budget.
 */
export function resolveEffectiveMaxFrames(
  profile: DistillContentPresetId | undefined,
  durationSeconds?: number | null
): number {
  if (!profile) return MAX_WEB_FRAMES;
  const preset = DISTILL_PRESETS[profile];
  if (profile === 'audio_only') return 0;
  const durationValid =
    typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0;
  if (!durationValid) {
    const conservative = Math.ceil(Math.max(0, preset.maxFrames) * 0.5);
    return clampNumber(preset.minFrames, conservative, preset.hardMaxFrames);
  }
  let targetGap = preset.targetGapSeconds;
  if (profile === 'short_action' && durationSeconds > 300) {
    targetGap = Math.max(targetGap, 12);
  }
  if (!(targetGap > 0)) return preset.hardMaxFrames;
  const byGap = Math.ceil(durationSeconds / targetGap) + 1;
  return Math.round(clampNumber(preset.minFrames, byGap, preset.hardMaxFrames));
}

export interface DynamicCooldownInput {
  presetCooldownSeconds?: number;
  cooldownSeconds?: number;
  remainingDurationSeconds?: number | null;
  durationSeconds?: number | null;
  anchorSeconds?: number | null;
  remainingBudgetFrames?: number | null;
  effectiveMaxFrames?: number | null;
  capturedFrames?: number | null;
}

/**
 * Keeps enough spacing to cover the remaining duration with the remaining
 * budget. The 0.85 factor deliberately aims slightly ahead of the exact pace;
 * the remaining budget shrinks as captures land, widening the final gaps so
 * the session still reaches the end instead of exhausting early.
 */
export function resolveDynamicCooldown(input: DynamicCooldownInput): number {
  const base = Math.max(0, Number(input.cooldownSeconds ?? input.presetCooldownSeconds ?? 0) || 0);
  let remainingDuration = input.remainingDurationSeconds;
  if (remainingDuration == null) {
    if (
      typeof input.durationSeconds === 'number' &&
      Number.isFinite(input.durationSeconds) &&
      input.durationSeconds > 0
    ) {
      const anchor =
        typeof input.anchorSeconds === 'number' && Number.isFinite(input.anchorSeconds)
          ? Math.max(0, input.anchorSeconds)
          : 0;
      remainingDuration = Math.max(0, input.durationSeconds - anchor);
    } else {
      remainingDuration = 0;
    }
  }
  let remainingBudget = input.remainingBudgetFrames;
  if (remainingBudget == null) {
    if (
      typeof input.effectiveMaxFrames === 'number' &&
      Number.isFinite(input.effectiveMaxFrames) &&
      input.effectiveMaxFrames > 0
    ) {
      remainingBudget = Math.max(
        1,
        input.effectiveMaxFrames - Math.max(0, input.capturedFrames ?? 0)
      );
    } else {
      remainingBudget = 1;
    }
  }
  if (
    typeof remainingDuration !== 'number' ||
    !Number.isFinite(remainingDuration) ||
    remainingDuration <= 0 ||
    typeof remainingBudget !== 'number' ||
    !Number.isFinite(remainingBudget) ||
    remainingBudget <= 0
  ) {
    return base;
  }
  return Math.max(base, (remainingDuration / remainingBudget) * 0.85);
}

export interface FrameBudgetAllowance {
  effectiveMaxFrames: number;
  reserveTailFrames: number;
  tailStartSeconds: number | null;
  inTail: boolean;
  allowanceFrames: number;
  remainingBudgetFrames: number;
  exhausted: boolean;
}

/**
 * Reserves roughly 15% of the adaptive budget for the last 20% of the video,
 * so high-motion openings cannot consume the entire allowance up front.
 */
export function resolveFrameBudgetAllowance(input: {
  effectiveMaxFrames: number;
  capturedFrames: number;
  durationSeconds?: number | null;
  anchorSeconds?: number | null;
}): FrameBudgetAllowance {
  const effective = Math.max(0, Math.floor(input.effectiveMaxFrames || 0));
  const captured = Math.max(0, Math.floor(input.capturedFrames || 0));
  const durationValid =
    typeof input.durationSeconds === 'number' &&
    Number.isFinite(input.durationSeconds) &&
    input.durationSeconds > 0;
  if (effective <= 0) {
    return {
      effectiveMaxFrames: 0,
      reserveTailFrames: 0,
      tailStartSeconds: null,
      inTail: false,
      allowanceFrames: 0,
      remainingBudgetFrames: 0,
      exhausted: true
    };
  }
  if (!durationValid) {
    return {
      effectiveMaxFrames: effective,
      reserveTailFrames: 0,
      tailStartSeconds: null,
      inTail: true,
      allowanceFrames: effective,
      remainingBudgetFrames: Math.max(0, effective - captured),
      exhausted: captured >= effective
    };
  }
  const duration = input.durationSeconds as number;
  const anchor =
    typeof input.anchorSeconds === 'number' && Number.isFinite(input.anchorSeconds)
      ? Math.max(0, input.anchorSeconds)
      : 0;
  const reserveTailFrames = Math.max(1, Math.ceil(effective * 0.15));
  const tailStartSeconds = duration * 0.8;
  const inTail = anchor >= tailStartSeconds;
  const allowanceFrames = inTail ? effective : Math.max(1, effective - reserveTailFrames);
  const remainingBudgetFrames = Math.max(0, allowanceFrames - captured);
  return {
    effectiveMaxFrames: effective,
    reserveTailFrames,
    tailStartSeconds,
    inTail,
    allowanceFrames,
    remainingBudgetFrames,
    exhausted: remainingBudgetFrames <= 0
  };
}

export function resolveSlidingWindowFrameLimit(
  effectiveMaxFrames: number,
  durationSeconds?: number | null
): number {
  if (!(effectiveMaxFrames > 0)) return 0;
  const duration =
    typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0
      ? durationSeconds
      : 0;
  return Math.max(2, Math.ceil((effectiveMaxFrames * 120) / Math.max(duration, 120)));
}

export function countFramesInSlidingWindow(
  capturedAnchors: readonly number[],
  nextAnchorSeconds: number,
  windowSeconds = 120
): number {
  const next = Number.isFinite(nextAnchorSeconds) ? Math.max(0, nextAnchorSeconds) : 0;
  const window = Math.max(1, windowSeconds);
  let count = 0;
  for (const anchor of capturedAnchors) {
    if (!Number.isFinite(anchor)) continue;
    if (anchor <= next + 0.001 && anchor >= next - window) count += 1;
  }
  return count;
}

export function resolveDistillPresetParams(
  profile?: DistillContentPresetId,
  overrides: Partial<DistillPresetParams> & { durationSeconds?: number | null } = {}
): DistillPresetParams {
  const base = profile ? DISTILL_PRESETS[profile] : DISTILL_PRESETS.slides;
  const { durationSeconds, ...values } = overrides;
  const maxFrames =
    profile === 'long_lecture' &&
    durationSeconds != null &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0
      ? Math.min(120, Math.max(40, Math.round((durationSeconds / 60) * 1.2)))
      : base.maxFrames;
  const effectiveMaxFrames =
    values.effectiveMaxFrames ?? resolveEffectiveMaxFrames(profile, durationSeconds);
  return {
    ...base,
    maxFrames,
    ...values,
    effectiveMaxFrames,
    weights: { ...base.weights, ...values.weights }
  };
}

const SCENE_SENSITIVITY_THRESHOLDS: Record<
  SceneSensitivity,
  Pick<DistillPresetParams, 'madThreshold' | 'blockThreshold' | 'dHashThreshold'>
> = {
  low: { madThreshold: 17, blockThreshold: 0.32, dHashThreshold: 14 },
  medium: { madThreshold: 10.5, blockThreshold: 0.18, dHashThreshold: 10 },
  high: { madThreshold: 6.5, blockThreshold: 0.1, dHashThreshold: 7 }
};

export const DEFAULT_PIPELINE_CONTENT_PROFILE: DistillContentPresetId = 'slides';

export interface PipelineQuickPreset {
  id: 'private' | 'transcribed_private' | 'vault';
  name: string;
  description: string;
  transcribe: boolean;
  writeVault: boolean;
}

export const PIPELINE_QUICK_PRESETS: ReadonlyArray<PipelineQuickPreset> = [
  {
    id: 'private',
    name: '仅生成私有初稿',
    description: '跳过转写，基于现有素材生成私有草稿，不写入 Vault',
    transcribe: false,
    writeVault: false
  },
  {
    id: 'transcribed_private',
    name: '转写 + 私有初稿',
    description: '先完成待转写音频，再生成私有草稿，不写入 Vault',
    transcribe: true,
    writeVault: false
  },
  {
    id: 'vault',
    name: '全自动写入 Vault',
    description: '先转写、生成初稿，再明确写入 Vault（每课一份，不覆盖）',
    transcribe: true,
    writeVault: true
  }
];

/**
 * Overlay explicit advanced choices on the selected preset. When the user has
 * not enabled advanced tuning, the preset owns every capture parameter.
 */
export function resolveEffectiveDistillParams(
  profile: DistillContentPresetId,
  options: {
    durationSeconds?: number | null;
    useAdvanced?: boolean;
  },
  advanced: {
    detectionMode?: WebDistillDetectionMode;
    sensitivity?: SceneSensitivity;
    intervalSeconds?: number;
  } = {}
): DistillPresetParams {
  const preset = resolveDistillPresetParams(profile, {
    durationSeconds: options.durationSeconds ?? null
  });
  if (options.useAdvanced !== true || profile === 'audio_only') return preset;
  const detectionMode = advanced.detectionMode ?? preset.detectionMode;
  const sensitivity = advanced.sensitivity ?? preset.sensitivity;
  return {
    ...preset,
    detectionMode,
    sensitivity,
    intervalSeconds:
      advanced.intervalSeconds !== undefined &&
      Number.isFinite(advanced.intervalSeconds) &&
      advanced.intervalSeconds > 0
        ? advanced.intervalSeconds
        : preset.intervalSeconds,
    ...SCENE_SENSITIVITY_THRESHOLDS[sensitivity]
  };
}

export function effectiveDistillDetectionMode(
  profile: DistillContentPresetId | undefined,
  useAdvanced: boolean | undefined,
  explicit: WebDistillDetectionMode | undefined
): WebDistillDetectionMode {
  if (profile && !useAdvanced) {
    const preset = resolveDistillPresetParams(profile);
    if (preset.detectionMode !== 'audio_only') return preset.detectionMode;
  }
  return explicit ?? 'scene';
}

/**
 * `captureAudio` respects explicit `false` for visual presets including
 * `talking_head`; only `audio_only` requires audio (conflicts should be
 * rejected at API entry points).
 */
export function effectiveCaptureAudio(
  profile: DistillContentPresetId | undefined,
  explicit: boolean | undefined
): boolean {
  if (profile === 'audio_only') return true;
  return explicit !== false;
}
export interface DistillStartDefaults {
  distill: {
    contentProfile?: DistillContentPresetId;
    contentUseAdvanced?: boolean;
    defaultDetectionMode: WebDistillDetectionMode;
    defaultSensitivity: SceneSensitivity;
    defaultIntervalSeconds: number;
    defaultMaxFrames?: number;
    captureAudio: boolean;
  };
  asr: {
    mode: 'realtime' | 'offline';
  };
}

/**
 * Merges caller input with settings defaults without letting a bare
 * `intervalSeconds` override cancel scene/hybrid detection. Explicit
 * `detectionMode` and `maxFrames` (including `0`) always win.
 */
export function mergeAutoCaptureStartInput(
  input: StartWebDistillInput,
  defaults: DistillStartDefaults
): StartWebDistillInput {
  if (input.mode !== 'auto_capture') return { ...input };
  const effectiveProfile = input.contentProfile ?? defaults.distill.contentProfile;
  const defaultMaxFrames =
    effectiveProfile === 'audio_only' ? 0 : (defaults.distill.defaultMaxFrames ?? 0);
  return {
    ...input,
    contentProfile: input.contentProfile ?? defaults.distill.contentProfile,
    contentUseAdvanced: input.contentUseAdvanced ?? defaults.distill.contentUseAdvanced,
    detectionMode: input.detectionMode ?? defaults.distill.defaultDetectionMode,
    sensitivity: input.sensitivity ?? defaults.distill.defaultSensitivity,
    intervalSeconds: input.intervalSeconds ?? defaults.distill.defaultIntervalSeconds,
    maxFrames: input.maxFrames ?? defaultMaxFrames,
    captureAudio: input.captureAudio ?? defaults.distill.captureAudio,
    asrMode: input.asrMode ?? defaults.asr.mode
  };
}

/**
 * Builds local-video submit params from current settings so desk and queue
 * entry points forward the exact same advanced strategy fields as URL jobs.
 */
export function buildLocalVideoSubmitInput(input: {
  filePath: string;
  title?: string;
  hostingMode?: LocalVideoHostingMode;
  asrMode: 'realtime' | 'offline';
  asrProvider?: 'local-whisper' | 'macos-speech' | 'openai-api';
  maxFrames?: number;
  distill: DistillStartDefaults['distill'];
}): SubmitLocalVideoInput {
  const resolvedMaxFrames =
    input.maxFrames !== undefined
      ? input.maxFrames
      : input.distill.defaultMaxFrames !== undefined
        ? input.distill.contentProfile === 'audio_only'
          ? 0
          : input.distill.defaultMaxFrames
        : undefined;
  return {
    filePath: input.filePath,
    ...(input.title !== undefined ? { title: input.title } : {}),
    contentProfile: input.distill.contentProfile,
    contentUseAdvanced: input.distill.contentUseAdvanced,
    frameMode: input.distill.defaultDetectionMode,
    detectionMode: input.distill.defaultDetectionMode,
    sensitivity: input.distill.defaultSensitivity,
    intervalSeconds: input.distill.defaultIntervalSeconds,
    ...(resolvedMaxFrames !== undefined ? { maxFrames: resolvedMaxFrames } : {}),
    ...(input.hostingMode !== undefined ? { hostingMode: input.hostingMode } : {}),
    asrMode: input.asrMode,
    ...(input.asrProvider !== undefined ? { asrProvider: input.asrProvider } : {})
  };
}

/**
 * Active auto-capture sessions obey the `autoFinalizeOnLessonSwitch` value
 * snapshotted when the session started; new sessions snapshot the latest setting.
 */
export function resolveLessonSwitchAutoFinalize(
  sessionSnapshot: boolean | undefined,
  currentSetting: boolean
): boolean {
  return typeof sessionSnapshot === 'boolean' ? sessionSnapshot : currentSetting;
}
