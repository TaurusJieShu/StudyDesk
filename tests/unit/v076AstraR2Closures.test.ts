import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React, { createElement, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-astra-r2-mock',
    setPath: noop,
    setName: noop,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => undefined),
    on: noop,
    quit: noop,
    exit: noop
  };
  class FakeBrowserWindow {}
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    WebContentsView: class {},
    dialog: {},
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { resetCardTranscribeFences } from '../../src/core/transcribeFence';
import { StudyStore } from '../../src/entities/store/studyStore';
import { deleteTaskFrame, inspectTaskMaterials } from '../../src/entities/store/taskInspector';
import {
  MAX_IPC_IMAGE_BYTES,
  handleCardInsertInlineImage,
  handleTasksAddFrame,
  parseInlineImageDataUrl,
  retryCardTranscribe
} from '../../src/main/main';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { buildOfflineAsrToast } from '../../src/renderer/src/features/studyDesk/useStudyDesk';
import {
  LiveMarkdownEditor,
  formatVisibleFigureCaption
} from '../../src/renderer/src/ui/LiveMarkdownEditor';
import { NotesPanel } from '../../src/renderer/src/ui/NotesPanel';
import { TaskMaterialDrawer } from '../../src/renderer/src/ui/TaskMaterialDrawer';
import type {
  AppState,
  CardDto,
  LessonNoteRecord,
  SaveLessonNoteInput
} from '../../src/shared/ipc';
import type { TaskFramePreview, TaskMaterialSnapshot } from '../../src/shared/taskInspector';
import { canonicalizeLessonUrl } from '../../src/shared/url';

const DAY = '2026-12-25';
const NEXT_DAY = '2026-12-26';
const COURSE_A = '线性代数 · 矩阵分解';
const LESSON_A_URL = 'https://www.bilibili.com/video/BV1astraR2A';
const LESSON_B_URL = 'https://www.bilibili.com/video/BV1astraR2B';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const TINY_PNG = Buffer.from(TINY_PNG_BASE64, 'base64');
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

let tmpRoot = '';
let sampleWebm = '';

function runFfmpeg(args: string[]): void {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
    timeout: 30_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(`ffmpeg fixture failed: ${result.error?.message ?? String(result.stderr)}`);
  }
}

function makeWav(seconds = 1, sampleRate = 16_000): Buffer {
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-astra-r2-'));
  sampleWebm = path.join(tmpRoot, 'sample.webm');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=0.6',
    '-c:a',
    'libopus',
    '-b:a',
    '24k',
    sampleWebm
  ]);
});

afterAll(() => {
  resetCardTranscribeFences();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface Fixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  ctx: PluginKernelContext;
  service: VideoDistillServiceImpl;
  provider: { value: 'local-whisper' | 'macos-speech' | 'openai-api' };
  setTranscriber: (next: TranscriberLike) => void;
  close: () => Promise<void>;
}

function makeFixture(
  name: string,
  initialProvider: 'local-whisper' | 'macos-speech' | 'openai-api' = 'local-whisper'
): Fixture {
  const root = path.join(tmpRoot, `${name}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const provider = { value: initialProvider };
  let activeTranscriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · ggml-r2.bin',
    transcribe: async () => ({
      ok: true,
      segments: [{ time: 0, text: '默认转写文本' }],
      engine: 'whisper-cli',
      detail: 'whisper-cli · ggml-r2.bin'
    })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    tasks,
    annotations,
    get transcriber() {
      return activeTranscriber;
    },
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  };
  const service = new VideoDistillServiceImpl({
    getDefaultAsrProvider: () => provider.value
  });
  service.setContext(ctx);
  return {
    root,
    store,
    tasks,
    annotations,
    events,
    routes,
    ctx,
    service,
    provider,
    setTranscriber: (next) => {
      activeTranscriber = next;
    },
    close: async () => {
      await service.dispose().catch(() => undefined);
      tasks.close();
      annotations.close();
      store.close();
    }
  };
}

function saveExtCard(
  store: StudyStore,
  id: string,
  overrides: Partial<Parameters<StudyStore['saveCard']>[0]> = {}
) {
  return store.saveCard({
    id,
    day: DAY,
    created: '2026-12-25T10:00:00.000+08:00',
    source: 'extension',
    track: 'distill',
    course: COURSE_A,
    courseUrl: LESSON_A_URL,
    anchorSeconds: 10,
    width: 64,
    height: 36,
    png: TINY_PNG,
    ...overrides
  });
}

// ---------------------------------------------------------------------------
// Minimal React 19 hook harness (for NotesPanel / TaskMaterialDrawer tests)
// ---------------------------------------------------------------------------

type HostNode = {
  kind: 'host';
  type: string;
  props: Record<string, unknown>;
  children: ExpandedNode[];
};
type PortalNode = {
  kind: 'portal';
  container: unknown;
  children: ExpandedNode[];
};
type ExpandedNode = HostNode | PortalNode | string;
type Slot = { deps?: unknown[]; cleanup?: () => void; value?: unknown };

interface Instance {
  fn: (props: Record<string, unknown>, ref?: unknown) => ReactElement | null;
  props: Record<string, unknown>;
  ref?: unknown;
  slots: Slot[];
  cursor: number;
  pending: Array<{ idx: number; create: () => unknown; deps?: unknown[] }>;
}

const REACT_INTERNALS = (
  React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
  }
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const FORWARD_REF_SYMBOL = Symbol.for('react.forward_ref');

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

function mountComponent<P>(Component: unknown, initialProps: P) {
  let currentProps = initialProps;
  let instancesByKey = new Map<string, Instance>();
  let nextInstances = new Map<string, Instance>();
  let cachedTree: ExpandedNode[] = [];
  let flushing = false;
  let needsPass = false;

  function makeInstance(
    fn: (props: Record<string, unknown>, ref?: unknown) => ReactElement | null,
    props: Record<string, unknown>,
    ref?: unknown
  ): Instance {
    return { fn, props, ref, slots: [], cursor: 0, pending: [] };
  }

  function runInstance(inst: Instance): ReactElement | null {
    const boxAt = (idx: number): Slot => {
      if (!inst.slots[idx]) inst.slots[idx] = {};
      return inst.slots[idx]!;
    };
    const requestUpdate = (): void => {
      needsPass = true;
      scheduleFlush();
    };
    const dispatcher = {
      useState(initial: unknown) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot)) {
          slot.value = typeof initial === 'function' ? (initial as () => unknown)() : initial;
        }
        const setter = (next: unknown): void => {
          const prevValue = slot.value;
          const resolved =
            typeof next === 'function' ? (next as (v: unknown) => unknown)(prevValue) : next;
          if (!Object.is(prevValue, resolved)) {
            slot.value = resolved;
            requestUpdate();
          }
        };
        return [slot.value, setter];
      },
      useReducer(
        reducer: (s: unknown, a: unknown) => unknown,
        arg: unknown,
        init?: (x: unknown) => unknown
      ) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot)) slot.value = init ? init(arg) : arg;
        const dispatch = (action: unknown): void => {
          slot.value = reducer(slot.value, action);
          requestUpdate();
        };
        return [slot.value, dispatch];
      },
      useRef(initial: unknown) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot)) slot.value = { current: initial };
        return slot.value;
      },
      useMemo(create: () => unknown, deps?: unknown[]) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot) || !depsEqual(slot.deps, deps)) {
          slot.value = create();
          slot.deps = deps;
        }
        return slot.value;
      },
      useCallback(cb: unknown, deps?: unknown[]) {
        return dispatcher.useMemo(() => cb, deps);
      },
      useEffect(create: () => unknown, deps?: unknown[]) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!depsEqual(slot.deps, deps)) {
          inst.pending.push({ idx, create, deps });
        }
      },
      useLayoutEffect(create: () => unknown, deps?: unknown[]) {
        dispatcher.useEffect(create, deps);
      },
      useImperativeHandle(refObj: unknown, create: () => unknown, deps?: unknown[]) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!depsEqual(slot.deps, deps)) {
          const handle = create();
          if (refObj && typeof refObj === 'object' && 'current' in refObj) {
            (refObj as { current: unknown }).current = handle;
          } else if (typeof refObj === 'function') {
            (refObj as (v: unknown) => void)(handle);
          }
          slot.deps = deps;
        }
      },
      useId: () => 'r2-test-id'
    };

    const prev = REACT_INTERNALS.H;
    REACT_INTERNALS.H = dispatcher;
    inst.cursor = 0;
    try {
      return inst.fn(inst.props, inst.ref);
    } finally {
      REACT_INTERNALS.H = prev;
    }
  }

  function expand(node: unknown, pathKey: string): ExpandedNode[] {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    if (Array.isArray(node)) {
      const out: ExpandedNode[] = [];
      node.forEach((child, idx) => {
        const childKey =
          isValidElement(child) && child.key !== null ? String(child.key) : String(idx);
        out.push(...expand(child, `${pathKey}.${childKey}`));
      });
      return out;
    }
    if (typeof node === 'object' && node !== null) {
      const maybePortal = node as {
        $$typeof?: symbol;
        containerInfo?: unknown;
        children?: unknown;
      };
      if (maybePortal.$$typeof === Symbol.for('react.portal')) {
        return [
          {
            kind: 'portal',
            container: maybePortal.containerInfo,
            children: expand(maybePortal.children, `${pathKey}.portal`)
          }
        ];
      }
    }
    if (!isValidElement(node)) return [];
    const elType = node.type;
    const rawProps = (node.props ?? {}) as Record<string, unknown>;
    const elKey = node.key !== null ? `k:${String(node.key)}` : 'k:_';
    const nextPath = `${pathKey}/${elKey}`;

    if (elType === React.Fragment) return expand(rawProps.children, `${nextPath}.frag`);
    if (typeof elType === 'string') {
      return [
        {
          kind: 'host',
          type: elType,
          props: rawProps,
          children: expand(rawProps.children, `${nextPath}.${elType}`)
        }
      ];
    }
    if (typeof elType === 'function') {
      const fn = elType as (p: Record<string, unknown>) => ReactElement | null;
      const key = `${nextPath}:${fn.name || 'fn'}`;
      let inst = instancesByKey.get(key);
      if (!inst || inst.fn !== fn) inst = makeInstance(fn, rawProps);
      else inst.props = rawProps;
      nextInstances.set(key, inst);
      return expand(runInstance(inst), key);
    }
    if (
      typeof elType === 'object' &&
      elType !== null &&
      (elType as { $$typeof?: symbol }).$$typeof === FORWARD_REF_SYMBOL
    ) {
      const renderFn = (
        elType as { render: (p: Record<string, unknown>, ref?: unknown) => ReactElement | null }
      ).render;
      const refProp = (node as unknown as { ref?: unknown }).ref ?? rawProps.ref;
      const key = `${nextPath}:fwd:${renderFn.name || 'fn'}`;
      let inst = instancesByKey.get(key);
      if (!inst || inst.fn !== renderFn) inst = makeInstance(renderFn, rawProps, refProp);
      else {
        inst.props = rawProps;
        inst.ref = refProp;
      }
      nextInstances.set(key, inst);
      return expand(runInstance(inst), key);
    }
    return [];
  }

  function renderAndCommit(): void {
    nextInstances = new Map();
    cachedTree = expand(
      createElement(
        Component as React.FC<Record<string, unknown>>,
        currentProps as Record<string, unknown>
      ),
      'root'
    );
    for (const [key, oldInst] of instancesByKey) {
      if (!nextInstances.has(key)) {
        for (const slot of oldInst.slots) {
          if (typeof slot.cleanup === 'function') slot.cleanup();
        }
      }
    }
    instancesByKey = nextInstances;
    // Run child effects before parent effects (matching React commit order).
    const ordered = Array.from(instancesByKey.values()).reverse();
    for (const inst of ordered) {
      const pending = inst.pending.splice(0, inst.pending.length);
      for (const eff of pending) {
        const slot = inst.slots[eff.idx]!;
        if (typeof slot.cleanup === 'function') slot.cleanup();
        slot.deps = eff.deps;
        const ret = eff.create();
        slot.cleanup = typeof ret === 'function' ? (ret as () => void) : undefined;
      }
    }
  }

  function scheduleFlush(): void {
    if (flushing) return;
    flushing = true;
    try {
      let guard = 0;
      do {
        needsPass = false;
        renderAndCommit();
        guard += 1;
      } while (needsPass && guard < 30);
    } finally {
      flushing = false;
    }
  }

  scheduleFlush();
  return {
    root: () => cachedTree,
    update: (nextProps: P) => {
      currentProps = nextProps;
      needsPass = true;
      scheduleFlush();
    },
    flush: () => {
      needsPass = true;
      scheduleFlush();
    },
    unmount: () => {
      for (const inst of instancesByKey.values()) {
        for (const slot of inst.slots) {
          if (typeof slot.cleanup === 'function') slot.cleanup();
        }
      }
      instancesByKey.clear();
    }
  };
}

function findAll(nodes: ExpandedNode[], pred: (n: HostNode) => boolean): HostNode[] {
  const out: HostNode[] = [];
  const walk = (list: ExpandedNode[]): void => {
    for (const node of list) {
      if (typeof node === 'string') continue;
      if (node.kind === 'portal') {
        walk(node.children);
        continue;
      }
      if (pred(node)) out.push(node);
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function findByTestId(nodes: ExpandedNode[], id: string): HostNode | undefined {
  return findAll(nodes, (n) => n.props['data-testid'] === id)[0];
}

async function flushPromises(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeAppState(courseUrl: string, title = '测试课程'): AppState {
  return {
    day: NEXT_DAY,
    selectedDay: NEXT_DAY,
    captureDay: NEXT_DAY,
    availableDays: [NEXT_DAY],
    course: { url: courseUrl, title },
    playback: { found: true, paused: false, currentTime: 25, duration: 600, playbackRate: 1 },
    audio: { grabbing: false, bufferedSeconds: 30, muted: false },
    annotations: [],
    notes: [],
    vaultRoot: '/tmp/vault',
    receiverUrl: 'http://127.0.0.1:47821',
    cardsCount: 0
  } as unknown as AppState;
}

function makeCardDto(id: string, overrides: Partial<CardDto> = {}): CardDto {
  return {
    id,
    day: NEXT_DAY,
    created: '2026-12-26T10:00:00Z',
    source: 'webview',
    track: 'manual',
    captureSource: 'manual-crop',
    course: '测试课程',
    courseUrl: LESSON_A_URL,
    anchor: '0:25',
    anchorSeconds: 25,
    imageUrl: TINY_PNG_DATA_URL,
    note: '',
    transcript: [],
    captions: [],
    ...overrides
  } as CardDto;
}

// ===========================================================================
// 1. B1: Unowned cross-session hard delete + ASR fail-branch ownership flip
// ===========================================================================
describe('Astra R2 B1: strict ownership isolation for unowned cross-session cards & ASR failure writes', () => {
  it('refuses deleteTaskFrame on unowned extension visual card belonging to unpromoted session B (preserving card, image & audio)', async () => {
    const f = makeFixture('b1-unowned-delete');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        sessionId: 'sess-A',
        status: 'ready_for_agent',
        title: '唯一旧任务 A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const audioRel = f.store.writeAudio(DAY, 'round_b_visual', makeWav(1), 'wav');
      const saved = saveExtCard(f.store, 'round_b_visual', {
        taskId: null,
        audio: audioRel,
        audioDurationSeconds: 1
      });
      fs.writeFileSync(
        `${f.store.resolveAsset(audioRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'round_b_visual',
          sessionId: 'sess-B',
          captureKind: 'web_distill',
          playbackRate: 1,
          rawDurationSeconds: 1,
          videoStartSeconds: 0,
          videoEndSeconds: 1,
          normalized: false
        }),
        'utf8'
      );

      // Even inspectTaskMaterials excludes cards with conflicting sidecar sessionId.
      const deps = { store: f.store, tasks: f.tasks };
      const snap = inspectTaskMaterials(deps, taskA.id);
      expect(snap?.frames.some((fr) => fr.cardId === 'round_b_visual')).toBe(false);

      // Direct deleteTaskFrame call MUST fail and preserve both card and files!
      const del = deleteTaskFrame(deps, taskA.id, 'round_b_visual');
      expect(del.ok).toBe(false);
      expect(f.store.readCard(DAY, 'round_b_visual')).not.toBeNull();
      expect(fs.existsSync(f.store.resolveAsset(saved.card.image))).toBe(true);
      expect(fs.existsSync(f.store.resolveAsset(audioRel))).toBe(true);

      // Also refuse unowned extension card with NO sidecar (ambiguous ownership).
      const unownedNoSidecar = saveExtCard(f.store, 'round_b_nosidecar', { taskId: null });
      const del2 = deleteTaskFrame(deps, taskA.id, 'round_b_nosidecar');
      expect(del2.ok).toBe(false);
      expect(f.store.readCard(DAY, 'round_b_nosidecar')).not.toBeNull();
      expect(fs.existsSync(f.store.resolveAsset(unownedNoSidecar.card.image))).toBe(true);
    } finally {
      await f.close();
    }
  });

  it('never writes failed status onto a card reassigned to a foreign task during transcribe(), and stops cleanly on DB read error', async () => {
    const f = makeFixture('b1-asr-flip');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Task A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const foreignTask = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Foreign Task',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const audioRel = f.store.writeAudio(DAY, 'flip_card', makeWav(1), 'wav');
      saveExtCard(f.store, 'flip_card', {
        taskId: taskA.id,
        audio: audioRel,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 1
      });
      f.tasks.recordAudioChunk({
        taskId: taskA.id,
        cardId: 'flip_card',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 'sess-A',
        audioRelPath: audioRel,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · flip',
        transcribe: async () => {
          // Mid-transcribe reassignment to foreign task, followed by failure!
          f.store.setCardTaskId(DAY, 'flip_card', foreignTask.id);
          return { ok: false, error: 'mid-flight error', engine: 'whisper-cli' };
        }
      });

      await f.service.runOfflineAsr(taskA.id);
      const liveCard = f.store.readCard(DAY, 'flip_card')!;
      expect(liveCard.taskId).toBe(foreignTask.id);
      expect(liveCard.transcriptStatus).not.toBe('failed');

      // Inspect + refreshTaskAudioStats must ignore the historical conflicting row on taskA.
      const snap = inspectTaskMaterials({ store: f.store, tasks: f.tasks }, taskA.id)!;
      expect(snap.pendingAudioChunks).toBe(0);
      expect(snap.failedAudioChunks).toBe(0);
      const refreshed = f.tasks.refreshTaskAudioStats(taskA.id);
      expect(refreshed?.audioChunkCount).toBe(0);

      // DB read error during runOfflineAsr must stop cleanly without falling back to stale snapshot.
      const taskErr = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Task Err',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const errAudio = f.store.writeAudio(DAY, 'err_card', makeWav(1), 'wav');
      saveExtCard(f.store, 'err_card', {
        taskId: taskErr.id,
        audio: errAudio,
        audioOnly: true,
        hasImage: false
      });
      f.tasks.recordAudioChunk({
        taskId: taskErr.id,
        cardId: 'err_card',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: errAudio,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      const spyTranscribe = vi.fn(async () => ({
        ok: true as const,
        segments: [{ time: 0, text: '不应执行' }],
        engine: 'whisper-cli'
      }));
      f.setTranscriber({ name: 'whisper-cli', detail: 'err', transcribe: spyTranscribe });
      const origRead = f.store.readCardWithMeta.bind(f.store);
      f.store.readCardWithMeta = (cid: string) => {
        if (cid === 'err_card') throw new Error('SQLITE_CORRUPT');
        return origRead(cid);
      };
      try {
        const errRes = await f.service.runOfflineAsr(taskErr.id);
        expect(errRes.ok).toBe(false);
        expect(spyTranscribe).toHaveBeenCalledTimes(0);
      } finally {
        f.store.readCardWithMeta = origRead;
      }
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 2. P0-1: No stealing post-creation manual audio or empty-array promote sweep
// ===========================================================================
describe('Astra R2 P0-1: no claiming post-task manual audio and no empty-array promote sweep', () => {
  it('never claims or transcribes a manual audioOnly card created 2s after sole old task A with no sidecar', async () => {
    const f = makeFixture('p0-1-no-grace');
    try {
      const taskA = f.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '唯一旧任务 A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const taskMs = Date.parse(taskA.createdAt);
      const laterIso = new Date(taskMs + 2_000).toISOString();
      const audioRel = f.store.writeAudio(DAY, 'manual_after_2s', makeWav(1), 'wav');
      saveExtCard(f.store, 'manual_after_2s', {
        track: 'manual',
        created: laterIso,
        taskId: null,
        audio: audioRel,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 1
      });

      const transcribeSpy = vi.fn(async () => ({
        ok: true as const,
        segments: [{ time: 0, text: '不应被调用' }],
        engine: 'whisper-cli'
      }));
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'spy',
        transcribe: transcribeSpy
      });

      expect(f.service.recoverHistoricalExtensionAudio(taskA.id)).toBe(0);
      const res = await f.service.runOfflineAsr(taskA.id);
      expect(res.ok).toBe(false);
      expect(transcribeSpy).toHaveBeenCalledTimes(0);
      expect(f.store.readCard(DAY, 'manual_after_2s')?.taskId).toBeNull();
    } finally {
      await f.close();
    }
  });

  it('rejects empty cardIds promote for new extension web_distill and never sweeps manual-b recording', async () => {
    const f = makeFixture('p0-1-empty-promote');
    try {
      const audioRel = f.store.writeAudio(DAY, 'manual_b_audio', makeWav(1), 'wav');
      saveExtCard(f.store, 'manual_b_audio', {
        track: 'manual',
        taskId: null,
        audio: audioRel,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 5
      });
      fs.writeFileSync(
        `${f.store.resolveAsset(audioRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'manual_b_audio',
          sessionId: 'manual-b',
          captureKind: 'manual',
          playbackRate: 1,
          rawDurationSeconds: 5,
          videoStartSeconds: 0,
          videoEndSeconds: 5,
          normalized: false
        }),
        'utf8'
      );

      const res = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-A',
        cardIds: [],
        audioCardIds: [],
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL
      });
      expect(res.ok).toBe(false);
      expect(f.tasks.listTasks()).toHaveLength(0);
      expect(f.store.readCard(DAY, 'manual_b_audio')?.taskId).toBeNull();
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 3. P1-1: Cross-day continuity cannot self-prove after old members are deleted
// ===========================================================================
describe('Astra R2 P1-1: cross-day card cannot self-prove when prior task members were deleted', () => {
  it('rejects 26th 23:00 unproven card when 25th 10:00 original card was deleted', async () => {
    const f = makeFixture('p1-1-self-anchor');
    try {
      saveExtCard(f.store, 'one', {
        day: DAY,
        created: '2026-12-25T10:00:00.000+08:00',
        taskId: null
      });
      const p1 = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-p11',
        cardIds: ['one'],
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL
      });
      expect(p1.ok).toBe(true);
      const taskId = p1.task!.id;

      // Delete original member directly from store.
      f.store.deleteCard(DAY, 'one');

      // Submit unproven card on 26th 23:00 (37 hours later, no sidecar sessionId).
      saveExtCard(f.store, 'two', {
        day: NEXT_DAY,
        created: '2026-12-26T23:00:00.000+08:00',
        taskId: null
      });
      const p2 = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-p11',
        cardIds: ['two'],
        day: NEXT_DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL
      });
      expect(p2.ok).toBe(false);
      expect(p2.rejectedCardIds).toContain('two');
      expect(f.tasks.getTask(taskId)?.cardIds).not.toContain('two');
      expect(f.store.readCard(NEXT_DAY, 'two')?.taskId).toBeNull();
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 4. P1-2: Variable-speed wallStartMs/wallEndMs rateSegments + pause + wall-clock stats
// ===========================================================================
describe('Astra R2 P1-2: unified wallStartMs rateSegments, pause mapping, WAV sidecar fallback & wall-clock stats', () => {
  it('maps 10s@2x + 20s@1.5x (wallStartMs schema) so t=20s -> relative 35s and refreshTaskAudioStats stays 30s', async () => {
    const f = makeFixture('p1-2-var-speed');
    try {
      const webmRel = f.store.writeAudio(DAY, 'var_card', fs.readFileSync(sampleWebm), 'webm');
      // Write sidecar in EXACT `main.ts:normalizeExtensionRateSegments` schema!
      fs.writeFileSync(
        `${f.store.resolveAsset(webmRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'var_card',
          sessionId: 'sess-var',
          captureKind: 'web_distill',
          playbackRate: 1.67,
          rawDurationSeconds: 30,
          videoStartSeconds: 10,
          videoEndSeconds: 60,
          normalized: false,
          rateSegments: [
            {
              wallStartMs: 1_000,
              wallEndMs: 11_000,
              videoStart: 10,
              videoEnd: 30,
              playbackRate: 2
            },
            {
              wallStartMs: 11_000,
              wallEndMs: 31_000,
              videoStart: 30,
              videoEnd: 60,
              playbackRate: 1.5
            }
          ]
        }),
        'utf8'
      );
      saveExtCard(f.store, 'var_card', {
        taskId: null,
        audio: webmRel,
        audioOnly: true,
        hasImage: false,
        anchorSeconds: 10,
        audioWindowStart: 10,
        audioDurationSeconds: 30
      });

      const promoted = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-var',
        cardIds: ['var_card'],
        audioCardIds: ['var_card'],
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL
      });
      expect(promoted.ok).toBe(true);
      const taskId = promoted.task!.id;
      expect(promoted.task!.audioRecordedSeconds).toBe(30);

      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · var',
        transcribe: async () => ({
          ok: true,
          segments: [
            { time: 5, text: '第一段 2x' },
            { time: 20, text: '第二段 1.5x' }
          ],
          engine: 'whisper-cli',
          detail: 'whisper-cli · var'
        })
      });

      const res = await f.service.runOfflineAsr(taskId);
      expect(res.ok).toBe(true);
      const card = f.store.readCard(DAY, 'var_card')!;
      // t=5s @ 2x -> abs 20 -> rel 10; t=20s = 10s@2x (20s) + 10s@1.5x (15s) -> abs 45 -> rel 35!
      expect(card.transcript.map((s) => s.time)).toEqual([10, 35]);

      // Real TaskStore.refreshTaskAudioStats MUST keep 30s wall-clock (NOT 50s video span!).
      const refreshed = f.tasks.refreshTaskAudioStats(taskId)!;
      expect(refreshed.audioRecordedSeconds).toBe(30);

      // Sibling .webm.meta.json fallback when card.audio is later switched to .wav!
      const wavRel = f.store.writeAudio(DAY, 'var_card', makeWav(1), 'wav');
      f.store.setTranscript(DAY, 'var_card', [], wavRel, {
        audioWindowStart: 10,
        audioDurationSeconds: 30
      });
      f.tasks.updateAudioChunk(f.tasks.listAudioChunks(taskId)[0]!.id, {
        status: 'pending',
        segments: [],
        audioRelPath: wavRel
      });
      const resAfterWav = await f.service.runOfflineAsr(taskId);
      expect(resAfterWav.ok).toBe(true);
      expect(f.store.readCard(DAY, 'var_card')!.transcript.map((s) => s.time)).toEqual([10, 35]);

      // Background-first order (card already transcribed before promote) also preserves 30s wall-clock!
      const bgFirstWebm = f.store.writeAudio(
        DAY,
        'var_bg_first',
        fs.readFileSync(sampleWebm),
        'webm'
      );
      fs.writeFileSync(
        `${f.store.resolveAsset(bgFirstWebm)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'var_bg_first',
          sessionId: 'sess-var-bg-first',
          captureKind: 'web_distill',
          playbackRate: 2,
          rawDurationSeconds: 30,
          videoStartSeconds: 10,
          videoEndSeconds: 70,
          normalized: false
        }),
        'utf8'
      );
      saveExtCard(f.store, 'var_bg_first', {
        taskId: null,
        audio: bgFirstWebm,
        audioOnly: true,
        hasImage: false,
        anchorSeconds: 10,
        audioWindowStart: 10,
        audioDurationSeconds: 30,
        transcript: [{ time: 20, text: '后台已完成转写' }],
        transcriptStatus: 'ok'
      });
      const bgPromoted = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-var-bg-first',
        cardIds: ['var_bg_first'],
        audioCardIds: ['var_bg_first'],
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL
      });
      expect(bgPromoted.ok).toBe(true);
      expect(bgPromoted.task!.audioRecordedSeconds).toBe(30);
      expect(f.tasks.refreshTaskAudioStats(bgPromoted.task!.id)?.audioRecordedSeconds).toBe(30);
    } finally {
      await f.close();
    }
  });

  it('honours paused rateSegment and preserves real playbackRate in recoverHistoricalExtensionAudio', async () => {
    const f = makeFixture('p1-2-pause-recover');
    try {
      const task = f.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '历史变速任务',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const wavRel = f.store.writeAudio(DAY, 'hist_2x', makeWav(1), 'wav');
      fs.writeFileSync(
        `${f.store.resolveAsset(wavRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          taskId: '',
          cardId: 'hist_2x',
          sessionId: '',
          captureKind: 'web_distill',
          playbackRate: 2,
          rawDurationSeconds: 20,
          videoStartSeconds: 5,
          videoEndSeconds: 35,
          normalized: false,
          rateSegments: [
            { wallStartMs: 0, wallEndMs: 10_000, videoStart: 5, videoEnd: 25, playbackRate: 2 },
            {
              wallStartMs: 10_000,
              wallEndMs: 15_000,
              videoStart: 25,
              videoEnd: 25,
              playbackRate: 1,
              paused: true
            },
            {
              wallStartMs: 15_000,
              wallEndMs: 20_000,
              videoStart: 25,
              videoEnd: 35,
              playbackRate: 2
            }
          ]
        }),
        'utf8'
      );
      saveExtCard(f.store, 'hist_2x', {
        taskId: null,
        created: '2026-12-25T08:00:00.000+08:00',
        audio: wavRel,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 5,
        audioDurationSeconds: 20
      });

      expect(f.service.recoverHistoricalExtensionAudio(task.id)).toBe(1);
      const chunk = f.tasks.listAudioChunks(task.id)[0]!;
      expect(chunk.playbackRate).toBe(2);
      expect(chunk.startSec).toBe(5);
      expect(chunk.endSec).toBe(35);

      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · pause',
        transcribe: async () => ({
          ok: true,
          segments: [
            { time: 12, text: '暂停中' },
            { time: 18, text: '恢复 2x' }
          ],
          engine: 'whisper-cli'
        })
      });
      const res = await f.service.runOfflineAsr(task.id);
      expect(res.ok).toBe(true);
      // t=12s in paused segment at video=25 -> rel 20; t=18s -> 25 + 3*2 = 31 -> rel 26
      expect(f.store.readCard(DAY, 'hist_2x')!.transcript.map((s) => s.time)).toEqual([20, 26]);
      expect(f.tasks.refreshTaskAudioStats(task.id)?.audioRecordedSeconds).toBe(20);
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 5. P1-3: Earlier batch cannot overwrite newer single-card retry + chunk sync
// ===========================================================================
describe('Astra R2 P1-3: batch generation pre-allocation fences newer single-card retry', () => {
  it('keeps newer retryCardTranscribe transcript on card 2 while batch is blocked on card 1 and syncs chunk status', async () => {
    const f = makeFixture('p1-3-batch-vs-retry');
    try {
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '双卡并发',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const wav1 = f.store.writeAudio(DAY, 'card_1', makeWav(1), 'wav');
      const wav2 = f.store.writeAudio(DAY, 'card_2', makeWav(1), 'wav');
      saveExtCard(f.store, 'card_1', {
        taskId: task.id,
        audio: wav1,
        audioOnly: true,
        hasImage: false
      });
      saveExtCard(f.store, 'card_2', {
        taskId: task.id,
        audio: wav2,
        audioOnly: true,
        hasImage: false
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'card_1',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: wav1,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'card_2',
        chunkIndex: 1,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: wav2,
        startSec: 1,
        endSec: 2,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      let releaseCard1!: () => void;
      const card1Entered = new Promise<void>((resolve) => {
        const card1Gate = new Promise<void>((resGate) => {
          releaseCard1 = resGate;
        });
        f.setTranscriber({
          name: 'whisper-cli',
          detail: 'batch',
          transcribe: async (wavPath) => {
            if (wavPath.includes('card_1')) {
              resolve();
              await card1Gate;
              return {
                ok: true,
                segments: [{ time: 0, text: 'older batch card 1' }],
                engine: 'whisper-cli'
              };
            }
            return {
              ok: true,
              segments: [{ time: 0, text: 'OLDER BATCH MUST NOT WIN' }],
              engine: 'whisper-cli'
            };
          }
        });
      });

      const batchPromise = f.service.runOfflineAsr(task.id);
      await card1Entered;

      // While batch is blocked on card 1, a newer single-card retry runs & completes on card 2!
      const retryRes = await retryCardTranscribe(
        {
          store: f.store,
          transcriber: {
            transcribe: async () => ({
              ok: true,
              segments: [{ time: 0, text: 'newer single-card retry' }]
            })
          },
          onTranscriptUpdated: (info) => {
            const rows = f.tasks.listAudioChunksByCardId(info.cardId);
            for (const row of rows) {
              f.tasks.updateAudioChunk(row.id, {
                status: info.status,
                segments: info.segments ?? [],
                error: info.error ?? null
              });
            }
          }
        },
        'card_2'
      );
      expect(retryRes.ok).toBe(true);

      releaseCard1();
      const batchRes = await batchPromise;
      expect(batchRes.ok).toBe(true);

      // Card 2 MUST keep the newer single-card retry text, and its chunk row MUST be ok!
      expect(f.store.readCard(DAY, 'card_2')!.transcript[0]!.text).toBe('newer single-card retry');
      const row2 = f.tasks.listAudioChunks(task.id).find((r) => r.cardId === 'card_2')!;
      expect(row2.status).toBe('ok');
      expect(row2.segments[0]!.text).toBe('newer single-card retry');

      // Reverse case: single-card batch preempted mid-flight on the SAME card does NOT claim 1 processed / 0 segments
      // and reconciles chunk status to ok with newer retry transcript!
      const taskSolo = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '单卡抢占',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const soloWav = f.store.writeAudio(DAY, 'solo_card', makeWav(1), 'wav');
      saveExtCard(f.store, 'solo_card', {
        taskId: taskSolo.id,
        audio: soloWav,
        audioOnly: true,
        hasImage: false
      });
      f.tasks.recordAudioChunk({
        taskId: taskSolo.id,
        cardId: 'solo_card',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: soloWav,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      let releaseSolo!: () => void;
      const soloEntered = new Promise<void>((resolve) => {
        const soloGate = new Promise<void>((resGate) => {
          releaseSolo = resGate;
        });
        f.setTranscriber({
          name: 'whisper-cli',
          detail: 'solo-batch',
          transcribe: async () => {
            resolve();
            await soloGate;
            return { ok: true, segments: [{ time: 0, text: 'STALE SOLO' }], engine: 'whisper-cli' };
          }
        });
      });
      const soloBatch = f.service.runOfflineAsr(taskSolo.id);
      await soloEntered;
      const soloRetry = await retryCardTranscribe(
        {
          store: f.store,
          transcriber: {
            transcribe: async () => ({
              ok: true,
              segments: [{ time: 0, text: 'FRESH SOLO RETRY' }]
            })
          }
        },
        'solo_card'
      );
      expect(soloRetry.ok).toBe(true);
      releaseSolo();
      const soloRes = await soloBatch;
      expect(soloRes.processedChunks).toBe(0);
      expect(soloRes.message).toContain('跳过');
      expect(f.store.readCard(DAY, 'solo_card')!.transcript[0]!.text).toBe('FRESH SOLO RETRY');
      expect(f.tasks.listAudioChunks(taskSolo.id)[0]!.status).toBe('ok');
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 6. P1-4: Report the failed local fallback without changing the provider lock
// ===========================================================================
describe('Astra R2 P1-4: failed fallback chunk records actual executed engine', () => {
  it('reports the executed engine while retaining the locked provider after a failed local fallback', async () => {
    const f = makeFixture('p1-4-failed-fallback', 'macos-speech');
    try {
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '回退失败',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY,
        asrProvider: 'macos-speech'
      });
      const wavRel = f.store.writeAudio(DAY, 'fb_fail', makeWav(1), 'wav');
      saveExtCard(f.store, 'fb_fail', {
        taskId: task.id,
        audio: wavRel,
        audioOnly: true,
        hasImage: false
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'fb_fail',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: wavRel,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'macos-speech',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · ggml-large',
        transcribe: async () => ({
          ok: false,
          error: 'whisper crashed',
          engine: 'whisper-cli',
          detail: 'whisper-cli · ggml-large'
        })
      });

      const res = await f.service.runOfflineAsr(task.id);
      expect(res.ok).toBe(false);
      expect(res.usedProvider).toBe('local-whisper');
      expect(res.usedProviderLabel).toContain('回退');
      expect(f.tasks.getTask(task.id)?.asrProvider).toBe('macos-speech');
      const failedRow = f.tasks.listAudioChunks(task.id)[0]!;
      expect(failedRow.status).toBe('failed');
      expect(failedRow.asrProvider).toBe('macos-speech');
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 7. P1-6: Reject 30-byte VP8X-only WebP (no image chunk) + pre-trim length cap
// ===========================================================================
describe('Astra R2 P1-6: reject empty VP8X-only WebP and cap raw string length before trim', () => {
  it('rejects 30-byte VP8X-only WebP with zero image chunks in both IPC handlers leaving zero files and zero rows', async () => {
    const f = makeFixture('p1-6-vp8x');
    try {
      // Exact 30-byte RIFF(size=22) WEBP VP8X(chunkSize=10, all zeros) — NO VP8/VP8L/ANMF chunk!
      const vp8xOnly = Buffer.alloc(30, 0);
      vp8xOnly.write('RIFF', 0, 'ascii');
      vp8xOnly.writeUInt32LE(22, 4);
      vp8xOnly.write('WEBP', 8, 'ascii');
      vp8xOnly.write('VP8X', 12, 'ascii');
      vp8xOnly.writeUInt32LE(10, 16);
      const dataUrl = `data:image/webp;base64,${vp8xOnly.toString('base64')}`;

      expect(parseInlineImageDataUrl(dataUrl).ok).toBe(false);

      const inlineRes = handleCardInsertInlineImage(
        { store: f.store, getDay: () => DAY },
        { dataUrl, courseUrl: LESSON_A_URL, courseTitle: COURSE_A, anchorSeconds: 5 }
      );
      expect(inlineRes.ok).toBe(false);

      const task = f.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: 'VP8X Task',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const addRes = handleTasksAddFrame(
        { store: f.store, tasks: f.tasks, getDay: () => DAY },
        { taskId: task.id, dataUrl, anchorSeconds: 5 }
      );
      expect(addRes.ok).toBe(false);
      expect(f.store.listAllWithMeta()).toHaveLength(0);
      const imgDir = path.join(f.store.root, 'images');
      const files = fs.existsSync(imgDir) ? fs.readdirSync(imgDir, { recursive: true }) : [];
      expect(files).toHaveLength(0);

      // Oversized whitespace-padded raw string rejected before trim.
      const padded =
        ' '.repeat(Math.ceil((MAX_IPC_IMAGE_BYTES * 4) / 3) + 2048) + TINY_PNG_DATA_URL;
      expect(parseInlineImageDataUrl(padded).ok).toBe(false);
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 8. P1-10 & P1-12: Cross-day frame+audio delete cleans chunks & legacy -asr.wav + .meta.json
// ===========================================================================
describe('Astra R2 P1-10 & P1-12: deleting cross-day audio-bearing frame cleans chunks and legacy WAV/sidecars', () => {
  it('deletes audio chunks, resets hasAudio/counts, and cleans 25th first-asr.wav + .meta.json when deleting 26th card', async () => {
    const f = makeFixture('p1-10-12-crossday-delete');
    try {
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '跨午夜任务',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const nextAudioRel = f.store.writeAudio(
        NEXT_DAY,
        'first',
        fs.readFileSync(sampleWebm),
        'webm'
      );
      const nextMetaAbs = `${f.store.resolveAsset(nextAudioRel)}.meta.json`;
      fs.writeFileSync(nextMetaAbs, JSON.stringify({ version: 1, cardId: 'first' }), 'utf8');

      // Pre-RC-2 legacy converted WAV placed under task.day (25th) + unrelated sibling to protect!
      const legacyWavDir = path.join(f.store.root, 'audio', DAY);
      fs.mkdirSync(legacyWavDir, { recursive: true });
      const legacyWavAbs = path.join(legacyWavDir, 'first-asr.wav');
      const legacyWavMetaAbs = `${legacyWavAbs}.meta.json`;
      const unrelatedWavAbs = path.join(legacyWavDir, 'other-asr.wav');
      fs.writeFileSync(legacyWavAbs, makeWav(1));
      fs.writeFileSync(legacyWavMetaAbs, JSON.stringify({ version: 1 }), 'utf8');
      fs.writeFileSync(unrelatedWavAbs, makeWav(1));

      saveExtCard(f.store, 'first', {
        day: NEXT_DAY,
        created: '2026-12-26T00:05:00.000+08:00',
        taskId: task.id,
        audio: nextAudioRel,
        audioDurationSeconds: 10
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'first',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: nextAudioRel,
        startSec: 0,
        endSec: 10,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      f.tasks.updateTask({
        id: task.id,
        cardIds: ['first'],
        audioCardIds: ['first'],
        audioChunkCount: 1,
        pendingAudioChunks: 1,
        hasAudio: true,
        audioRecordedSeconds: 10
      });

      const del = deleteTaskFrame({ store: f.store, tasks: f.tasks }, task.id, 'first');
      expect(del.ok).toBe(true);
      expect(f.store.readCard(NEXT_DAY, 'first')).toBeNull();
      expect(f.tasks.listAudioChunks(task.id)).toHaveLength(0);
      const updated = f.tasks.getTask(task.id)!;
      expect(updated.audioChunkCount).toBe(0);
      expect(updated.pendingAudioChunks).toBe(0);
      expect(updated.hasAudio).toBe(false);
      expect(fs.existsSync(nextMetaAbs)).toBe(false);
      expect(fs.existsSync(legacyWavAbs)).toBe(false);
      expect(fs.existsSync(legacyWavMetaAbs)).toBe(false);
      expect(fs.existsSync(unrelatedWavAbs)).toBe(true);
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 9. P2-2: Real service.runOfflineAsr partial failure -> buildOfflineAsrToast
// ===========================================================================
describe('Astra R2 P2-2: real service partial failure preserves single error summary into buildOfflineAsrToast', () => {
  it('returns error summary on partial failure and buildOfflineAsrToast shows boom once', async () => {
    const f = makeFixture('p2-2-partial-toast');
    try {
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '部分失败',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const w1 = f.store.writeAudio(DAY, 'p1', makeWav(1), 'wav');
      const w2 = f.store.writeAudio(DAY, 'p2', makeWav(1), 'wav');
      saveExtCard(f.store, 'p1', { taskId: task.id, audio: w1, audioOnly: true, hasImage: false });
      saveExtCard(f.store, 'p2', { taskId: task.id, audio: w2, audioOnly: true, hasImage: false });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'p1',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: w1,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'p2',
        chunkIndex: 1,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: w2,
        startSec: 1,
        endSec: 2,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · partial',
        transcribe: async (wavPath) => {
          if (path.basename(wavPath).includes('p2')) {
            return { ok: false, error: 'boom', engine: 'whisper-cli' };
          }
          return { ok: true, segments: [{ time: 0, text: '段一成功' }], engine: 'whisper-cli' };
        }
      });

      const res = await f.service.runOfflineAsr(task.id);
      expect(res.ok).toBe(true);
      expect(res.error).toContain('boom');
      expect(res.message).toContain('boom');
      const toast = buildOfflineAsrToast(res);
      expect(toast.tone).toBe('info');
      expect(toast.text).toContain('本机 Whisper');
      expect(toast.text).toContain('成功 1 段');
      expect(toast.text).toContain('失败 1 段');
      expect(toast.text.match(/boom/g)?.length).toBe(1);
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 10. UI closures: P0-3/P1-7 undo after load-merge + load error, P1-8 same-render
//     lesson switch + card arrival, P2-1 >300 frame & cap toast, P2-3 single time
// ===========================================================================
describe('Astra R2 UI closures: P0-3/P1-7, P1-8, P2-1, P2-3', () => {
  let prevWindow: unknown;
  let prevDocument: unknown;
  let prevLocalStorage: unknown;
  const storageMap = new Map<string, string>();

  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    prevDocument = (globalThis as Record<string, unknown>).document;
    prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    storageMap.clear();
    const ls = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      get length() {
        return storageMap.size;
      }
    };
    const fakeWin = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      localStorage: ls,
      studydesk: {}
    };
    (globalThis as Record<string, unknown>).window = fakeWin;
    (globalThis as Record<string, unknown>).localStorage = ls;
    (globalThis as Record<string, unknown>).document = {
      body: {},
      activeElement: null,
      querySelector: () => null
    };
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    (globalThis as Record<string, unknown>).localStorage = prevLocalStorage;
  });

  it('P0-3/P1-7 & P1-8: same-render switch A->B + card-b merges onto B DB note, and undo restores "# B 原有内容" (NEVER "")', async () => {
    let resolveB!: (rec: LessonNoteRecord | null) => void;
    const savedCalls: Array<[number | undefined, string]> = [];
    let currentRev = 3;

    const buildProps = (courseUrl: string, cards: CardDto[]) => ({
      state: makeAppState(courseUrl, courseUrl === LESSON_A_URL ? '课程 A' : '课程 B'),
      cardsState: { day: NEXT_DAY, cards, currentCardId: cards.at(-1)?.id ?? null },
      surfaceMode: 'docked' as const,
      focusRequest: null,
      onStartSelection: () => undefined,
      onRequestAudio: () => undefined,
      onDraft: () => undefined,
      onSaveNote: () => undefined,
      onDeleteCard: async () => ({ ok: true }),
      onSelectDay: async () => undefined,
      onOrganize: async () => ({ ok: false, error: '' }) as never,
      onClearDraft: () => undefined,
      onSetCurrent: () => undefined,
      onToggleExpanded: () => undefined,
      onSeek: () => undefined,
      onExportNotes: async () => ({ ok: true, dir: '' }) as never,
      onPromoteManual: async () => ({ ok: true }),
      onDeleteAnnotation: async () => true,
      onCopyText: async () => true,
      onRevealPath: () => undefined,
      onToast: () => undefined,
      onToggleFocus: () => undefined,
      onGetLessonNote: (url: string) => {
        if (url === LESSON_A_URL) {
          return Promise.resolve({
            lessonKey: canonicalizeLessonUrl(LESSON_A_URL),
            courseUrl: LESSON_A_URL,
            courseTitle: '课程 A',
            day: NEXT_DAY,
            markdown: '# A 原有内容',
            revision: 1,
            updatedAt: '2026-12-26T09:00:00Z'
          });
        }
        return new Promise<LessonNoteRecord | null>((resolve) => {
          resolveB = resolve;
        });
      },
      onSaveLessonNote: async (input: SaveLessonNoteInput) => {
        savedCalls.push([input.expectedRevision, input.markdown]);
        currentRev = (input.expectedRevision ?? 0) + 1;
        return {
          ok: true,
          note: {
            lessonKey: canonicalizeLessonUrl(input.courseUrl),
            courseUrl: input.courseUrl,
            courseTitle: input.courseTitle,
            day: NEXT_DAY,
            markdown: input.markdown,
            revision: currentRev,
            updatedAt: '2026-12-26T10:05:00Z'
          }
        };
      },
      onSaveLessonNoteToVault: async () => ({ ok: true })
    });

    const cardA = makeCardDto('card-a', { courseUrl: LESSON_A_URL });
    const cardB = makeCardDto('card-b', {
      courseUrl: LESSON_B_URL,
      anchor: '0:25',
      anchorSeconds: 25
    });

    const harness = mountComponent(NotesPanel, buildProps(LESSON_A_URL, [cardA]));
    try {
      await flushPromises();
      harness.flush();

      // P1-8: switch A->B AND deliver card-b in the EXACT SAME render while B is loading!
      harness.update(buildProps(LESSON_B_URL, [cardA, cardB]));
      await flushPromises();
      harness.flush();

      // Resolve B's existing DB note (rev 3) -> must merge and save ONCE at rev 3!
      resolveB({
        lessonKey: canonicalizeLessonUrl(LESSON_B_URL),
        courseUrl: LESSON_B_URL,
        courseTitle: '课程 B',
        day: NEXT_DAY,
        markdown: '# B 原有内容',
        revision: 3,
        updatedAt: '2026-12-26T10:00:00Z'
      });
      await flushPromises();
      harness.flush();

      expect(savedCalls).toEqual([[3, '# B 原有内容\n\n![0:25 截图](studydesk-card:card-b)']]);

      // P0-3 / P1-7: trigger Cmd+Z undo on editor -> MUST restore "# B 原有内容", NEVER ""!
      const editorDiv = findByTestId(harness.root(), 'live-md-editor')!;
      (editorDiv.props.onKeyDown as (e: unknown) => void)({
        defaultPrevented: false,
        nativeEvent: { isComposing: false },
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        key: 'z',
        preventDefault: () => undefined
      });
      harness.flush();
      await new Promise((r) => setTimeout(r, 750));
      await flushPromises();
      harness.flush();

      expect(savedCalls).toEqual([
        [3, '# B 原有内容\n\n![0:25 截图](studydesk-card:card-b)'],
        [4, '# B 原有内容']
      ]);
    } finally {
      harness.unmount();
    }
  });

  it('P0-3: onGetLessonNote DB error does NOT trigger blind revision-0 overwrite', async () => {
    const saves: SaveLessonNoteInput[] = [];
    const toasts: Array<[string, string]> = [];
    const harness = mountComponent(NotesPanel, {
      state: makeAppState(LESSON_B_URL, '课程 B'),
      cardsState: { day: NEXT_DAY, cards: [], currentCardId: null },
      surfaceMode: 'docked' as const,
      focusRequest: null,
      onStartSelection: () => undefined,
      onRequestAudio: () => undefined,
      onDraft: () => undefined,
      onSaveNote: () => undefined,
      onDeleteCard: async () => ({ ok: true }),
      onSelectDay: async () => undefined,
      onOrganize: async () => ({ ok: false, error: '' }) as never,
      onClearDraft: () => undefined,
      onSetCurrent: () => undefined,
      onToggleExpanded: () => undefined,
      onSeek: () => undefined,
      onExportNotes: async () => ({ ok: true, dir: '' }) as never,
      onPromoteManual: async () => ({ ok: true }),
      onDeleteAnnotation: async () => true,
      onCopyText: async () => true,
      onRevealPath: () => undefined,
      onToast: (tone: 'info' | 'success' | 'error', msg: string) => toasts.push([tone, msg]),
      onToggleFocus: () => undefined,
      onGetLessonNote: async () => {
        throw new Error('SQLITE_BUSY');
      },
      onSaveLessonNote: async (input: SaveLessonNoteInput) => {
        saves.push(input);
        return { ok: true };
      },
      onSaveLessonNoteToVault: async () => ({ ok: true })
    });
    try {
      await flushPromises();
      harness.flush();
      expect(toasts.some(([tone, msg]) => tone === 'error' && msg.includes('SQLITE_BUSY'))).toBe(
        true
      );

      // Click manual save button -> must refuse blind revision 0 save!
      const saveBtn = findByTestId(harness.root(), 'btn-save-md-note');
      if (saveBtn && typeof saveBtn.props.onClick === 'function') {
        (saveBtn.props.onClick as () => void)();
      }
      await new Promise((r) => setTimeout(r, 720));
      await flushPromises();
      expect(saves).toHaveLength(0);
    } finally {
      harness.unmount();
    }
  });

  it('P2-1: inspectTaskMaterials returns 301st frame by default and drawer notifies honestly if an explicit cap hides it', async () => {
    const f = makeFixture('p2-1-301');
    try {
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '301 帧任务',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const ids: string[] = [];
      for (let i = 1; i <= 301; i += 1) {
        const cid = `f_${String(i).padStart(3, '0')}`;
        ids.push(cid);
        saveExtCard(f.store, cid, { taskId: task.id, anchorSeconds: i * 3 });
      }
      f.tasks.updateTask({ id: task.id, cardIds: ids, frameCount: 301 });
      const snap = inspectTaskMaterials({ store: f.store, tasks: f.tasks }, task.id)!;
      expect(snap.totalFrames).toBe(301);
      expect(snap.frames).toHaveLength(301);
      expect(snap.frames.at(-1)?.cardId).toBe('f_301');
    } finally {
      await f.close();
    }

    // Drawer with capped snapshot (frames.length = 300, totalFrames grows 300 -> 301 without cardId in slice)
    const frames: TaskFramePreview[] = Array.from({ length: 300 }, (_, i) => ({
      cardId: `f-${i + 1}`,
      anchorSeconds: (i + 1) * 5,
      anchorLabel: '0:05',
      imageUrl: TINY_PNG_DATA_URL,
      imageRelPath: `f${i}.png`,
      sourceLabel: '后台自动截图',
      track: 'distill',
      note: '',
      createdAt: '2026-12-26T00:00:00Z',
      fileExists: true
    }));
    let total = 300;
    const toasts: Array<[string, string]> = [];
    const origFR = (globalThis as Record<string, unknown>).FileReader;
    class FakeFileReader {
      result = TINY_PNG_DATA_URL;
      onload: (() => void) | null = null;
      readAsDataURL(): void {
        this.onload?.();
      }
    }
    (globalThis as Record<string, unknown>).FileReader = FakeFileReader;
    try {
      const makeSnap = (): TaskMaterialSnapshot => ({
        ok: true,
        taskId: 't-cap',
        title: '上限提示',
        day: NEXT_DAY,
        sourceUrl: LESSON_A_URL,
        packId: 'b'.repeat(32),
        kind: 'web_distill',
        status: 'ready_for_agent',
        totalFrames: total,
        totalTranscripts: 0,
        pendingAudioChunks: 0,
        failedAudioChunks: 0,
        frames,
        transcripts: [],
        foregroundNote: null,
        summary: {
          headline: `${total} 张画面`,
          pills: [],
          frameCount: total,
          transcriptCount: 0,
          audioRecordedSeconds: 0,
          hasAudio: false,
          needsAsrAction: false
        }
      });
      const buildProps = () => ({
        open: true,
        loading: false,
        runningAsr: false,
        snapshot: makeSnap(),
        coverage: null,
        onClose: () => undefined,
        onToast: (tone: 'info' | 'success' | 'error', text: string) => toasts.push([tone, text]),
        onAddFrame: async () => {
          total = 301;
          return { ok: true, cardId: 'f-301-beyond-cap' };
        },
        onRefresh: async () => {
          harness.update(buildProps());
        }
      });
      const harness = mountComponent(TaskMaterialDrawer, buildProps());
      (findByTestId(harness.root(), 'open-add-frame')!.props.onClick as () => void)();
      const fileInput = findByTestId(harness.root(), 'add-frame-file-input')!;
      (fileInput.props.onChange as (e: unknown) => void)({
        target: { files: [{ type: 'image/png', size: 128, name: 'tail.png' }] }
      });
      const form = findAll(harness.root(), (n) => n.type === 'form')[0]!;
      await (form.props.onSubmit as (e: unknown) => Promise<void>)({
        preventDefault: () => undefined
      });
      await flushPromises();
      harness.flush();
      expect(toasts.some(([tone, msg]) => tone === 'info' && msg.includes('上限'))).toBe(true);
      harness.unmount();
    } finally {
      (globalThis as Record<string, unknown>).FileReader = origFR;
    }
  });

  it('P2-3: figcaption shows visible timestamp strictly ONCE while <img alt> preserves accessible label', () => {
    expect(formatVisibleFigureCaption('0:04 截图', '0:04')).toBe('截图');
    expect(formatVisibleFigureCaption('0:04 反向传播公式', '0:04')).toBe('反向传播公式');
    expect(formatVisibleFigureCaption('[0:04] 推导', '0:04')).toBe('推导');

    const card = makeCardDto('fig-r2', { anchor: '0:04', anchorSeconds: 4 });
    const html = renderToStaticMarkup(
      createElement(LiveMarkdownEditor, {
        value: '![0:04 截图](studydesk-card:fig-r2)',
        onChange: () => undefined,
        currentCourseUrl: LESSON_A_URL,
        cardsById: new Map([[card.id, card]]),
        onSeek: () => undefined
      })
    );
    // Accessible <img alt="0:04 截图"> preserved:
    expect(html).toContain('alt="0:04 截图"');
    // Visible text inside <figcaption> contains `0:04` STRICTLY ONCE!
    const captionMatch = /<figcaption[^>]*>([\s\S]*?)<\/figcaption>/.exec(html);
    expect(captionMatch).not.toBeNull();
    const visibleCaptionText = captionMatch![1]!.replace(/<[^>]+>/g, ' ');
    expect(visibleCaptionText.match(/0:04/g)?.length).toBe(1);
    expect(visibleCaptionText).toContain('截图');
    expect(visibleCaptionText).toContain('0:04 ↗');
  });
});
