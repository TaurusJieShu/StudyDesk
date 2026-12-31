export type AnnotationColor = 'sage' | 'amber' | 'terracotta';

export type WebAnnotationKind = 'highlight' | 'note' | 'bookmark';

export interface WebAnnotation {
  id: string;
  day: string;
  url: string;
  course: string;
  kind: WebAnnotationKind;
  quote: string;
  comment: string;
  selector: string;
  color: AnnotationColor;
  anchorSeconds: number | null;
  createdAt: string;
}

export interface BrowserNavState {
  canGoBack: boolean;
  canGoForward: boolean;
  url: string;
  title: string;
  loading: boolean;
  playbackRate: number;
  cookieCount: number;
  cookieSource: 'persist' | 'chrome-synced';
  /** Embedded course webpage zoom factor (0.5 - 2.5, default 1). */
  zoomFactor?: number;
  /** Whether reversible video-player theater fit is active on the webpage. */
  theaterActive?: boolean;
  /** Whether course speaker output is muted (without interrupting background audio capture). */
  outputMuted?: boolean;
}

export type CaptureSourceKind = 'video-canvas' | 'video-rect' | 'viewport';

export interface WebAutoCaptureState {
  active: boolean;
  taskId: string | null;
  intervalSeconds: number;
  capturedFrames: number;
  startedAt: string | null;
  lastCaptureAt: string | null;
  mode: 'interval' | 'scene' | 'hybrid';
  sensitivity?: 'low' | 'medium' | 'high';
  captureAudio?: boolean;
  audioSeconds?: number;
  audioChunks?: number;
  transcribedSegments?: number;
  skippedDuplicates?: number;
  /** Empty/failed capture ticks (hidden/not-ready/probe error) in this session. */
  nullFrames?: number;
  seekForwards?: number;
  seekBackwards?: number;
  revisitSkips?: number;
  lastCaptureSource?: CaptureSourceKind;
  asrMode?: 'realtime' | 'offline';
  pendingAudioChunks?: number;
  failedAudioChunks?: number;
  frameLimitReached?: boolean;
  effectiveMaxFrames?: number;
  /** Item 284: visual pool size / capacity for the honest full-pool label. */
  poolSize?: number;
  /** Item 284: one-for-one automatic replacements committed so far. */
  replacedFrames?: number;
  /** True only when this session's frames go through the bounded pool. */
  poolActive?: boolean;
  observedDurationSeconds?: number | null;
  contentProfile?: string;
  mediaKey?: string | null;
  mediaTitle?: string | null;
  mediaAuthor?: string | null;
  singleVideoUrl?: string | null;
  pageUrl?: string | null;
  awaitingMediaOwner?: boolean;
  pendingMediaSwitchKey?: string | null;
  /** True while the session is suspended because the user switched to another lesson. */
  suspendedForLessonSwitch?: boolean;
  /** True while media identity conflict / ambiguous boundary quarantines audio accumulation (P1-02). */
  audioQuarantined?: boolean;
  /** Monotonic quarantine epoch incremented each time audio quarantine starts (P1-02). */
  audioQuarantineEpoch?: number;
  /** Strategy snapshot locked when this capture session started. */
  autoFinalizeOnLessonSwitch?: boolean;
}

export interface ChromeBridgeStatus {
  connected: boolean;
  lastSeenAt: string | null;
  syncedDomains: string[];
  extensionDir: string;
  extensionAvailable: boolean;
}

export interface CookieSyncItem {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict' | string;
  hostOnly?: boolean;
  partitionKey?: { topLevelSite?: string; hasCrossSiteAncestor?: boolean } | null;
}

export interface CookieSyncPayload {
  origin: string;
  url: string;
  cookies: CookieSyncItem[];
  source: 'chrome-extension';
}

export interface CookieSyncResult {
  ok: boolean;
  imported: number;
  skipped: number;
  domain: string;
  error?: string;
}

export type WebOpCommand =
  | { op: 'back' }
  | { op: 'forward' }
  | { op: 'reload' }
  | { op: 'toggle-play' }
  | { op: 'ensure-playing'; expectedMediaKey?: string }
  | { op: 'ensure-paused'; expectedMediaKey?: string }
  | { op: 'set-rate'; rate: number; expectedMediaKey?: string }
  | { op: 'step-rate'; delta: number }
  | { op: 'seek-delta'; deltaSeconds: number }
  | {
      op: 'seek-absolute';
      seconds: number;
      expectedMediaKey?: string;
      pauseFirst?: boolean;
      toleranceSeconds?: number;
    }
  | { op: 'set-output-muted'; muted: boolean }
  | { op: 'toggle-output-mute' }
  | { op: 'highlight-selection'; color?: AnnotationColor }
  | { op: 'annotate-selection'; comment: string; color?: AnnotationColor }
  | { op: 'extract-selection' }
  | { op: 'clear-highlights' }
  | { op: 'toggle-theater' }
  | { op: 'set-zoom'; factor: number }
  | { op: 'zoom-step'; delta: number }
  | { op: 'zoom-reset' };

export interface WebOpResult {
  ok: boolean;
  code?: string;
  message?: string;
  text?: string;
  annotation?: WebAnnotation;
  error?: string;
  actualTime?: number;
  duration?: number | null;
  paused?: boolean;
  mediaKey?: string | null;
}

export const EMPTY_BROWSER_NAV: BrowserNavState = {
  canGoBack: false,
  canGoForward: false,
  url: '',
  title: '',
  loading: false,
  playbackRate: 1,
  cookieCount: 0,
  cookieSource: 'persist',
  zoomFactor: 1,
  theaterActive: false,
  outputMuted: false
};

export const EMPTY_AUTO_CAPTURE: WebAutoCaptureState = {
  active: false,
  taskId: null,
  intervalSeconds: 10,
  capturedFrames: 0,
  startedAt: null,
  lastCaptureAt: null,
  mode: 'scene',
  sensitivity: 'medium',
  captureAudio: true,
  audioSeconds: 0,
  audioChunks: 0,
  transcribedSegments: 0,
  skippedDuplicates: 0,
  nullFrames: 0
};

export const EMPTY_CHROME_BRIDGE: ChromeBridgeStatus = {
  connected: false,
  lastSeenAt: null,
  syncedDomains: [],
  extensionDir: '',
  extensionAvailable: false
};
