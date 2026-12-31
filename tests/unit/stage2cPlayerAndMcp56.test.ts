import * as jpeg from 'jpeg-js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNotesApi } from '../../src/entities/notes/notesApi';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { createReceiver, isVideoMcpRoutePath } from '../../src/main/receiver';
import { createStudyPlayerController } from '../../src/main/studyPlayerController';
import { executeManageVault, type ManageVaultService } from '../../src/main/vaultWorkspaceIpc';
import { seekAbsoluteScript } from '../../src/plugins/web-capture/index';
import type { WebOpCommand } from '../../src/shared/webOps';
import {
  CORE_MCP_TOOLS,
  EXPECTED_MCP_TOOLS
} from '../../scripts/mcp.mjs';
import {
  STUDYDESK_CORE_TOOL_NAMES,
  STUDYDESK_TOOL_NAMES
} from '../../scripts/mcp-guide.mjs';
import { createNoteTools, handleRequest } from '../../scripts/notes-mcp-server.mjs';
import {
  createVideoDistillMcpTools,
  validateControlStudyPlayerMcpArgs,
  validateControlVideoMcpArgs,
  validateManageVaultMcpArgs,
  validateRemoveTaskMcpArgs,
  validateStartVideoMcpArgs
} from '../../scripts/video-mcp-tools.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePng(width = 8, height = 8, rgb: [number, number, number] = [32, 160, 110], alpha = 200): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = rgb[0];
    png.data[i + 1] = rgb[1];
    png.data[i + 2] = rgb[2];
    png.data[i + 3] = alpha;
  }
  return PNG.sync.write(png);
}

function runSeekScript(options: {
  scriptOptions: Parameters<typeof seekAbsoluteScript>[0];
  initialTime?: number;
  duration?: number;
  paused?: boolean;
  readyState?: number;
  seeking?: boolean;
  seekable?: Array<[number, number]>;
  videoSrc?: string;
  pageUrl?: string;
  setTimeImpl?: (target: number, video: Record<string, unknown>, emit: (ev: string) => void) => void;
  rvfcMode?: 'fire' | 'timeout' | 'absent';
  swapVideoOnSeek?: boolean;
}) {
  const listeners = new Map<string, Set<() => void>>();
  const emit = (ev: string) => {
    for (const fn of [...(listeners.get(ev) ?? [])]) fn();
  };
  let curTime = options.initialTime ?? 0;
  let paused = options.paused ?? false;
  let seeking = options.seeking ?? false;
  let readyState = options.readyState ?? 4;
  let duration = options.duration ?? 120;
  let src = options.videoSrc ?? 'https://example.test/video-a.mp4';
  const seekableRanges = options.seekable ?? [[0, Number.isFinite(duration) ? duration : 0]];

  const video: Record<string, unknown> = {
    tagName: 'VIDEO',
    get currentSrc() {
      return src;
    },
    set currentSrc(v: string) {
      src = v;
    },
    src,
    get duration() {
      return duration;
    },
    set duration(v: number) {
      duration = v;
    },
    get paused() {
      return paused;
    },
    get ended() {
      return false;
    },
    get seeking() {
      return seeking;
    },
    set seeking(v: boolean) {
      seeking = v;
    },
    get readyState() {
      return readyState;
    },
    set readyState(v: number) {
      readyState = v;
    },
    videoWidth: 1280,
    videoHeight: 720,
    offsetParent: {},
    seekable: {
      length: seekableRanges.length,
      start: (i: number) => seekableRanges[i]?.[0] ?? 0,
      end: (i: number) => seekableRanges[i]?.[1] ?? 0
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    getAttribute: (name: string) => (name === 'src' ? src : null),
    hasAttribute: () => false,
    pause: () => {
      paused = true;
    },
    play: async () => {
      paused = false;
    },
    addEventListener: (ev: string, fn: () => void) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => {
      listeners.get(ev)?.delete(fn);
    }
  };
  Object.defineProperty(video, 'currentTime', {
    get: () => curTime,
    set: (next: number) => {
      if (options.setTimeImpl) {
        options.setTimeImpl(next, video, emit);
        return;
      }
      if (options.swapVideoOnSeek) {
        src = 'https://example.test/video-b.mp4';
      }
      seeking = true;
      setTimeout(() => {
        curTime = next;
        seeking = false;
        emit('seeked');
      }, 5);
    }
  });
  let rafCalls = 0;
  let rvfcCalls = 0;
  if (options.rvfcMode !== 'absent') {
    video.requestVideoFrameCallback = (cb: () => void) => {
      rvfcCalls += 1;
      if (options.rvfcMode === 'timeout') return 1;
      setTimeout(cb, 5);
      return 1;
    };
    video.cancelVideoFrameCallback = () => {};
  }

  const pageUrl = options.pageUrl ?? 'https://example.test/watch/video-a';
  const sandbox = {
    window: {
      innerWidth: 1280,
      innerHeight: 720,
      location: { href: pageUrl },
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        contentVisibility: 'visible',
        opacity: '1',
        overflowX: 'visible',
        overflowY: 'visible'
      })
    },
    document: {
      title: 'Lesson A',
      querySelectorAll: (sel: string) => (sel === 'video' ? [video] : []),
      querySelector: () => null
    },
    requestAnimationFrame: (cb: () => void) => {
      rafCalls += 1;
      setTimeout(cb, 5);
      return rafCalls;
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Date,
    Number,
    Math,
    String,
    Array,
    Object,
    Boolean,
    RegExp,
    JSON,
    Promise
  };
  const script = seekAbsoluteScript(options.scriptOptions);
  return vm
    .runInNewContext(script, sandbox)
    .then((result: Record<string, unknown>) => ({ result, rafCalls, rvfcCalls, video, setCurTime: (t: number) => { curTime = t; } }));
}

describe('seekAbsoluteScript (±0.15s precision)', () => {
  it('pauses, seeks to exact target within ±0.15s, and confirms frame via rVFC', async () => {
    const { result, rvfcCalls, rafCalls } = await runSeekScript({
      scriptOptions: { seconds: 42.5, pauseFirst: true, toleranceSeconds: 0.15 },
      initialTime: 10,
      duration: 120,
      paused: false,
      rvfcMode: 'fire'
    });
    expect(result.ok).toBe(true);
    expect(result.actualTime).toBeCloseTo(42.5, 3);
    expect(result.duration).toBe(120);
    expect(result.paused).toBe(true);
    expect(typeof result.mediaKey).toBe('string');
    expect((result.mediaKey as string).length).toBeGreaterThan(0);
    expect(rvfcCalls).toBe(1);
    expect(rafCalls).toBe(0);
  });

  it('falls back to double requestAnimationFrame when paused video rVFC times out', async () => {
    const { result, rvfcCalls, rafCalls } = await runSeekScript({
      scriptOptions: { seconds: 25, pauseFirst: true, rvfcTimeoutMs: 25 },
      initialTime: 0,
      duration: 100,
      paused: true,
      rvfcMode: 'timeout'
    });
    expect(result.ok).toBe(true);
    expect(result.actualTime).toBeCloseTo(25, 3);
    expect(rvfcCalls).toBe(1);
    expect(rafCalls).toBe(2);
  });

  it('rejects expectedMediaKey mismatch, mid-seek swap, out-of-range, unseekable, not-ready, and inaccurate drift', async () => {
    const mismatch = await runSeekScript({
      scriptOptions: { seconds: 10, expectedMediaKey: 'wrong-key' },
      duration: 100
    });
    expect(mismatch.result).toMatchObject({ ok: false, code: 'MEDIA_MISMATCH' });

    const swapped = await runSeekScript({
      scriptOptions: { seconds: 10, rvfcTimeoutMs: 20 },
      duration: 100,
      pageUrl: 'https://example.test/watch',
      swapVideoOnSeek: true
    });
    expect(swapped.result).toMatchObject({ ok: false, code: 'MEDIA_MISMATCH' });

    const outOfDur = await runSeekScript({
      scriptOptions: { seconds: 150 },
      duration: 120
    });
    expect(outOfDur.result).toMatchObject({ ok: false, code: 'OUT_OF_RANGE' });

    const outOfSeekable = await runSeekScript({
      scriptOptions: { seconds: 90 },
      duration: 120,
      seekable: [[0, 60]]
    });
    expect(outOfSeekable.result).toMatchObject({ ok: false, code: 'OUT_OF_RANGE' });

    const live = await runSeekScript({
      scriptOptions: { seconds: 10 },
      duration: Infinity,
      seekable: [],
      readyState: 3
    });
    expect(live.result).toMatchObject({ ok: false, code: 'NOT_SEEKABLE' });

    const notReady = await runSeekScript({
      scriptOptions: { seconds: 10 },
      duration: Infinity,
      seekable: [],
      readyState: 0
    });
    expect(notReady.result).toMatchObject({ ok: false, code: 'MEDIA_NOT_READY' });

    const drift = await runSeekScript({
      scriptOptions: { seconds: 50, toleranceSeconds: 0.15, timeoutMs: 120, rvfcTimeoutMs: 20 },
      duration: 120,
      setTimeImpl: (_target, video, emit) => {
        setTimeout(() => {
          video.seeking = false;
          emit('seeked');
        }, 5);
      }
    });
    expect(drift.result).toMatchObject({ ok: false, code: 'SEEK_TIMEOUT' });
  });
});

describe('createStudyPlayerController (6 actions + real JPEG transcode)', () => {
  it('supports open (with active-recording TASK_BUSY guard), seek, play, pause, update', async () => {
    const ops: WebOpCommand[] = [];
    const openedUrls: string[] = [];
    let active = false;
    const ctrl = createStudyPlayerController({
      openUrl: async (url) => {
        openedUrls.push(url);
      },
      execOp: async (cmd) => {
        ops.push(cmd);
        if (cmd.op === 'seek-absolute') {
          if (cmd.expectedMediaKey === 'stale-key') {
            return { ok: false, code: 'MEDIA_MISMATCH', error: 'mismatch', mediaKey: 'live-key' };
          }
          return { ok: true, actualTime: cmd.seconds, duration: 300, paused: true, mediaKey: 'live-key' };
        }
        if (cmd.op === 'ensure-playing') return { ok: true, paused: false };
        if (cmd.op === 'ensure-paused') return { ok: true, paused: true };
        return { ok: true };
      },
      captureVideoFrame: async () => ({ ok: false, error: 'unused' }),
      getActiveCapture: () => (active ? { active: true, taskId: 'task-active' } : null),
      readPlayback: async () => ({
        available: true,
        fresh: true,
        pageUrl: 'https://example.test/course?token=secret-value',
        currentTime: 30,
        duration: 300,
        paused: true,
        playbackRate: 1.5,
        outputMuted: true,
        mediaIdentity: { mediaKey: 'live-key', title: 'Lesson 1' }
      })
    });

    const badUrl = await ctrl.control({ action: 'open', url: 'file:///etc/passwd' });
    expect(badUrl.status).toBe(400);

    const openOk = await ctrl.control({
      action: 'open',
      url: 'https://example.test/course?token=secret-value',
      time_s: 30,
      playback_rate: 1.5
    });
    expect(openOk.status).toBe(200);
    expect(openOk.body).toMatchObject({
      ok: true,
      action: 'open',
      autoplay: false,
      output_muted: true,
      playback_rate: 1.5,
      actual_time_s: 30,
      paused: true
    });
    expect(String(openOk.body.url)).not.toContain('secret-value');
    expect(openedUrls).toEqual(['https://example.test/course?token=secret-value']);

    active = true;
    const busyOpen = await ctrl.control({
      action: 'open',
      url: 'https://example.test/other'
    });
    expect(busyOpen.status).toBe(409);
    expect(busyOpen.body).toMatchObject({ ok: false, code: 'TASK_BUSY', task_id: 'task-active' });
    active = false;

    const seekOk = await ctrl.control({ action: 'seek', time_s: 88.2 });
    expect(seekOk.status).toBe(200);
    expect(seekOk.body).toMatchObject({ ok: true, action: 'seek', actual_time_s: 88.2, paused: true });

    const seekMismatch = await ctrl.control({
      action: 'seek',
      time_s: 12,
      expected_media_key: 'stale-key'
    });
    expect(seekMismatch.status).toBe(409);
    expect(seekMismatch.body.code).toBe('MEDIA_MISMATCH');

    expect((await ctrl.control({ action: 'play' })).status).toBe(200);
    expect((await ctrl.control({ action: 'pause' })).status).toBe(200);
    expect((await ctrl.control({ action: 'update' })).status).toBe(400);
    expect((await ctrl.control({ action: 'update', playback_rate: 5 })).status).toBe(400);
    expect((await ctrl.control({ action: 'update', output_muted: false, playback_rate: 2 })).status).toBe(200);
  });

  it('captures side-effect-free real JPEG frames (never viewport fallback), validates identity, and appends supplemental cards', async () => {
    const pngBytes = makePng(16, 10, [10, 120, 200], 180);
    const appendedCalls: Array<Record<string, unknown>> = [];
    let captureResult: Awaited<ReturnType<Parameters<typeof createStudyPlayerController>[0]['captureVideoFrame']>> = {
      ok: true,
      buffer: pngBytes,
      mimeType: 'image/png',
      sourceKind: 'video-canvas',
      currentTime: 18.02,
      duration: 120,
      paused: true,
      mediaIdentity: { mediaKey: 'vid-1', title: 'Demo' }
    };
    let active = false;
    const ctrl = createStudyPlayerController({
      openUrl: async () => {},
      execOp: async (cmd) =>
        cmd.op === 'seek-absolute'
          ? { ok: true, actualTime: cmd.seconds, duration: 120, paused: true, mediaKey: 'vid-1' }
          : { ok: true },
      captureVideoFrame: async () => captureResult,
      getActiveCapture: () => (active ? { active: true, taskId: 'rec-1' } : null),
      readPlayback: async () => ({
        available: true,
        currentTime: 18.02,
        duration: 120,
        paused: true,
        mediaIdentity: { mediaKey: 'vid-1', title: 'Demo' }
      }),
      appendSupplementalFrame: async (input) => {
        appendedCalls.push(input as unknown as Record<string, unknown>);
        return {
          card_id: 'card-supp-1',
          task_id: input.taskId,
          pack_id: 'a'.repeat(32),
          frame_count: 7
        };
      }
    });

    // Happy path with seek + PNG->JPEG transcode + append
    const res = await ctrl.control({
      action: 'capture_frame',
      time_s: 18,
      append_to_task_id: 'task_123'
    });
    expect(res.status).toBe(200);
    expect(res.body.mime_type).toBe('image/jpeg');
    const outBuf = Buffer.from(res.body.data_base64 as string, 'base64');
    expect(outBuf[0]).toBe(0xff);
    expect(outBuf[1]).toBe(0xd8);
    expect(outBuf[2]).toBe(0xff);
    const decoded = jpeg.decode(outBuf, { useTArray: true });
    expect(decoded.width).toBe(16);
    expect(decoded.height).toBe(10);
    expect(res.body.appended).toEqual({
      card_id: 'card-supp-1',
      task_id: 'task_123',
      pack_id: 'a'.repeat(32),
      frame_count: 7
    });
    expect(appendedCalls).toHaveLength(1);

    // Active recording rejects seek+capture with TASK_BUSY
    active = true;
    const busyCapture = await ctrl.control({ action: 'capture_frame', time_s: 20 });
    expect(busyCapture.status).toBe(409);
    expect(busyCapture.body.code).toBe('TASK_BUSY');
    active = false;

    // Strictly forbid viewport fallback
    captureResult = { ...captureResult, sourceKind: 'viewport' };
    const viewport = await ctrl.control({ action: 'capture_frame' });
    expect(viewport.status).toBe(422);
    expect(viewport.body.code).toBe('VIEWPORT_FALLBACK_FORBIDDEN');

    // Reject switched media identity
    captureResult = {
      ok: true,
      buffer: pngBytes,
      sourceKind: 'video-canvas',
      currentTime: 18,
      mediaIdentity: { mediaKey: 'vid-OTHER' }
    };
    const swapped = await ctrl.control({ action: 'capture_frame' });
    expect(swapped.status).toBe(409);
    expect(swapped.body.code).toBe('MEDIA_MISMATCH');

    // Reject corrupted/empty image bytes
    captureResult = {
      ok: true,
      buffer: Buffer.from('not-an-image'),
      sourceKind: 'video-canvas',
      currentTime: 18,
      mediaIdentity: { mediaKey: 'vid-1' }
    };
    const invalidImg = await ctrl.control({ action: 'capture_frame' });
    expect(invalidImg.status).toBe(422);
    expect(invalidImg.body.code).toBe('INVALID_IMAGE');
  });
});

describe('VpmService.listScenes pagination', () => {
  it('stays backward compatible without pagination and slices preserving global index when paginated', () => {
    const root = makeTmp('sd-vpm-scenes-');
    const store = new StudyStore(root);
    store.init();
    const courseUrl = 'https://example.test/scenes-course';
    const png = makePng(8, 8, [80, 120, 160], 255);
    for (let i = 0; i < 5; i += 1) {
      store.saveCard({
        id: `scene-card-${i}`,
        day: '2026-12-31',
        created: `2026-12-31T10:0${i}:00.000Z`,
        course: 'Scenes Course',
        courseUrl,
        note: `scene ${i}`,
        anchorSeconds: i * 10,
        width: 8,
        height: 8,
        png
      });
    }
    const vpm = new VpmService({ store });
    const packs = vpm.listPackSummaries().packs;
    const packId = packs[0]!.pack;

    const full = vpm.listScenes(packId);
    expect(full.scenes).toHaveLength(5);
    expect(full.total).toBeUndefined();
    expect(full.next_offset).toBeUndefined();

    const page1 = vpm.listScenes(packId, { offset: 0, limit: 2 });
    expect(page1.scenes.map((s) => s.index)).toEqual([0, 1]);
    expect(page1.total).toBe(5);
    expect(page1.offset).toBe(0);
    expect(page1.limit).toBe(2);
    expect(page1.next_offset).toBe(2);

    const page2 = vpm.listScenes(packId, { offset: 2, limit: 2 });
    expect(page2.scenes.map((s) => s.index)).toEqual([2, 3]);
    expect(page2.next_offset).toBe(4);

    const page3 = vpm.listScenes(packId, { offset: 4, limit: 2 });
    expect(page3.scenes.map((s) => s.index)).toEqual([4]);
    expect(page3.next_offset).toBeNull();

    expect(() => vpm.listScenes(packId, { offset: 0, limit: 501 })).toThrow();
    expect(() => vpm.listScenes(packId, { offset: -1, limit: 2 })).toThrow();
    store.close();
  });
});

describe('executeManageVault shared adapter', () => {
  it('supports mkdir/move/rename under notes/ with cache refresh and blocks unsafe/non-notes operations', async () => {
    const vaultRoot = makeTmp('sd-manage-vault-');
    fs.mkdirSync(path.join(vaultRoot, 'notes', '数学', '微积分'), { recursive: true });
    fs.writeFileSync(path.join(vaultRoot, 'notes', '数学', '微积分', '第一讲.md'), '# L1\n');
    fs.writeFileSync(path.join(vaultRoot, 'notes', '数学', '微积分', 'extra.txt'), 'not md');
    const outsideDir = makeTmp('sd-vault-outside-');
    fs.writeFileSync(path.join(outsideDir, 'secret.md'), '# Secret\n');
    fs.symlinkSync(
      path.join(outsideDir, 'secret.md'),
      path.join(vaultRoot, 'notes', '数学', 'link.md')
    );

    const events: unknown[] = [];
    let refreshed = 0;
    const service: ManageVaultService = {
      createFolder: async ({ parentRelPath, name }) => {
        const relPath = `${parentRelPath}/${name}`;
        fs.mkdirSync(path.join(vaultRoot, relPath));
        return { ok: true, relPath };
      },
      preflightMove: async ({ sourceRelPath, targetParentRelPath, newName }) => {
        const targetRelPath = `${targetParentRelPath}/${newName ?? path.posix.basename(sourceRelPath)}`;
        const isDirectory = fs.statSync(path.join(vaultRoot, sourceRelPath)).isDirectory();
        return {
          ok: true,
          allowed: true,
          sourceRelPath,
          targetRelPath,
          isDirectory,
          assetsToCopyCount: 0,
          linksToRewriteCount: 0,
          warnings: [],
          blockers: []
        };
      },
      move: async ({ sourceRelPath, targetParentRelPath, newName }) => {
        const targetRelPath = `${targetParentRelPath}/${newName ?? path.posix.basename(sourceRelPath)}`;
        const isDirectory = fs.statSync(path.join(vaultRoot, sourceRelPath)).isDirectory();
        fs.renameSync(path.join(vaultRoot, sourceRelPath), path.join(vaultRoot, targetRelPath));
        return {
          ok: true,
          sourceRelPath,
          targetRelPath,
          isDirectory,
          migratedAssetsCount: 0,
          rewrittenLinksCount: 0
        };
      }
    };
    const hooks = {
      getVaultRoot: () => vaultRoot,
      refreshCache: () => {
        refreshed += 1;
      },
      onChanged: (event: unknown) => {
        events.push(event);
      }
    };

    const mk = await executeManageVault(
      service,
      { action: 'mkdir', parent_rel_path: 'notes/数学', name: '线性代数' },
      hooks
    );
    expect(mk.status).toBe(200);
    expect(mk.body).toEqual({ ok: true, action: 'mkdir', rel_path: 'notes/数学/线性代数' });

    const mv = await executeManageVault(
      service,
      {
        action: 'move',
        source_rel_path: 'notes/数学/微积分/第一讲.md',
        target_parent_rel_path: 'notes/数学/线性代数'
      },
      hooks
    );
    expect(mv.status).toBe(200);
    expect(mv.body.target_rel_path).toBe('notes/数学/线性代数/第一讲.md');

    const rn = await executeManageVault(
      service,
      {
        action: 'rename',
        source_rel_path: 'notes/数学/线性代数/第一讲.md',
        new_name: '矩阵.md'
      },
      hooks
    );
    expect(rn.status).toBe(200);
    expect(rn.body.target_rel_path).toBe('notes/数学/线性代数/矩阵.md');
    expect(refreshed).toBe(3);
    expect(events).toHaveLength(3);

    // Rejections
    expect((await executeManageVault(service, { action: 'delete', source_rel_path: 'notes/数学/线性代数/矩阵.md' }, hooks)).status).toBe(400);
    expect((await executeManageVault(service, { action: 'mkdir', parent_rel_path: 'outside', name: 'x' }, hooks)).status).toBe(400);
    expect((await executeManageVault(service, { action: 'mkdir', parent_rel_path: 'notes/../outside', name: 'x' }, hooks)).status).toBe(400);
    expect((await executeManageVault(service, { action: 'mkdir', parent_rel_path: 'notes/数学', name: 'assets' }, hooks)).status).toBe(400);
    expect((await executeManageVault(service, { action: 'mkdir', parent_rel_path: 'notes/数学', name: '线性代数' }, hooks)).status).toBe(409);
    expect((await executeManageVault(service, { action: 'rename', source_rel_path: 'notes', new_name: 'x' }, hooks)).status).toBe(400);
    expect((await executeManageVault(service, { action: 'rename', source_rel_path: 'notes/数学/微积分/extra.txt', new_name: 'extra2.txt' }, hooks)).status).toBe(400);
    expect((await executeManageVault(service, { action: 'rename', source_rel_path: 'notes/数学/link.md', new_name: 'stolen.md' }, hooks)).status).toBe(400);
    expect((await executeManageVault(service, { action: 'rename', source_rel_path: 'notes/数学/线性代数/矩阵.md', new_name: 'notmd.txt' }, hooks)).status).toBe(400);
  });
});

describe('receiver GET query forwarding, route precedence, and /api/notes/list?include_folders=true', () => {
  it('marks new POST routes as owned video MCP routes and lists managed folders (including empty dirs)', async () => {
    expect(isVideoMcpRoutePath('/api/player/control')).toBe(true);
    expect(isVideoMcpRoutePath('/api/tasks/t1/remove')).toBe(true);
    expect(isVideoMcpRoutePath('/api/notes/manage')).toBe(true);

    const root = makeTmp('sd-recv-s2c-');
    const store = new StudyStore(root);
    store.init();
    const vaultRoot = path.join(root, 'vault');
    const vault = new NotesVault(vaultRoot);
    fs.mkdirSync(path.join(vaultRoot, 'notes', '物理', '空章节'), { recursive: true });
    fs.mkdirSync(path.join(vaultRoot, 'notes', '物理', 'assets'), { recursive: true });
    fs.mkdirSync(path.join(vaultRoot, 'notes', '.hidden'), { recursive: true });
    const outside = makeTmp('sd-recv-outside-');
    fs.symlinkSync(outside, path.join(vaultRoot, 'notes', 'linked-dir'));
    const notes = createNotesApi({
      store,
      vaultRoot,
      defaultDay: () => '2026-12-31',
      exportRoot: path.join(root, 'exports'),
      apiBase: () => 'http://127.0.0.1:0'
    });
    const token = 'test-token-stage2c';
    const receiver = await createReceiver({
      token,
      port: 0,
      notes,
      notesVault: vault,
      videoMcp: {
        appVersion: '0.7.10',
        platform: 'darwin',
        probes: {
          ytDlp: () => ({ ok: false, path: null, reason: 'missing' }),
          ffmpeg: () => ({ ok: false, path: null, reason: 'missing' }),
          ffprobe: () => ({ ok: false, path: null, reason: 'missing' }),
          asr: () => ({ ok: false, provider: 'none', reason: 'missing' })
        },
        plugins: () => [],
        resolveCapabilities: () => ['start_video_distill'],
        store,
        notes,
        vault,
        taskStore: {
          listTasks: () => [],
          getTask: () => null,
          updateTask: () => null,
          deleteTask: () => false
        }
      } as never,
      onCapture: () => ({ cardId: 'unused', anchor: '0:00' })
    });
    try {
      const plainRes = await fetch(`${receiver.url}/api/notes/list`, {
        headers: { 'x-studydesk-token': token }
      });
      const plainBody = (await plainRes.json()) as Record<string, unknown>;
      expect(plainRes.status).toBe(200);
      expect(plainBody.ok).toBe(true);
      expect(Object.hasOwn(plainBody, 'folders')).toBe(false);

      const withFoldersRes = await fetch(`${receiver.url}/api/notes/list?include_folders=true`, {
        headers: { 'x-studydesk-token': token }
      });
      const withFoldersBody = (await withFoldersRes.json()) as { ok: boolean; folders: string[] };
      expect(withFoldersRes.status).toBe(200);
      expect(withFoldersBody.ok).toBe(true);
      expect(withFoldersBody.folders).toEqual(['notes/物理', 'notes/物理/空章节']);

      const badFlagRes = await fetch(`${receiver.url}/api/notes/list?include_folders=maybe`, {
        headers: { 'x-studydesk-token': token }
      });
      expect(badFlagRes.status).toBe(400);

      // New routes are mounted in videoMcpRoutes; unconfigured handlers return 503 (and manage_vault fails closed 403).
      for (const [route, expectedStatus, expectedCode] of [
        ['/api/player/control', 503, 'FEATURE_UNAVAILABLE'],
        ['/api/tasks/task1/remove', 503, 'FEATURE_UNAVAILABLE'],
        ['/api/notes/manage', 403, 'AGENT_VAULT_ORGANIZE_DISABLED']
      ] as const) {
        const res = await fetch(`${receiver.url}${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studydesk-token': token },
          body: JSON.stringify({})
        });
        const body = (await res.json()) as { ok: boolean; code: string };
        expect(res.status).toBe(expectedStatus);
        expect(body.code).toBe(expectedCode);
      }
    } finally {
      await receiver.close();
      store.close();
    }
  });
});

describe('56/58 MCP contract, GET query assembly, and native image/jpeg stripping', () => {
  it('keeps 56 core / 58 optional catalogs aligned across guide, launcher, and server', async () => {
    expect(STUDYDESK_CORE_TOOL_NAMES).toHaveLength(56);
    expect(STUDYDESK_TOOL_NAMES).toHaveLength(58);
    expect(CORE_MCP_TOOLS).toHaveLength(56);
    expect(EXPECTED_MCP_TOOLS).toHaveLength(58);

    const server = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'tok' });
    const list = (await handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, server)) as {
      result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> };
    };
    expect(list.result.tools).toHaveLength(56);
    const byName = new Map(list.result.tools.map((t) => [t.name, t]));
    expect(Object.keys(byName.get('list_notes')!.inputSchema.properties)).toContain('include_folders');
    expect(Object.keys(byName.get('list_scenes')!.inputSchema.properties)).toEqual(
      expect.arrayContaining(['pack', 'offset', 'limit'])
    );
  });

  it('builds GET queries and strips base64 into native image/jpeg blocks for get_task and control_study_player', async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    const sampleB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method: String(init?.method ?? 'GET'), body });
      if (url.includes('/api/app/status')) {
        return new Response(
          JSON.stringify({ ok: true, protocol: 'studydesk-receiver-v1', app_version: '0.7.10', capabilities: [] }),
          { status: 200 }
        );
      }
      if (url.includes('/api/tasks/task_1/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            task: { task_id: 'task_1', stage: 'awaiting_strategy' },
            preview: {
              frames: [
                { index: 0, time_s: 2, mime_type: 'image/jpeg', data_base64: sampleB64 },
                { index: 1, time_s: 8, mime_type: 'image/jpeg', data_base64: sampleB64 }
              ],
              transcript: 'hello preview',
              offset: 0,
              next_offset: null,
              total: 2
            }
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/api/player/control')) {
        return new Response(
          JSON.stringify({
            ok: true,
            action: 'capture_frame',
            mime_type: 'image/jpeg',
            data_base64: sampleB64,
            width: 16,
            height: 10,
            actual_time_s: 12.5
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const videoTools = createVideoDistillMcpTools({
      apiUrl: 'http://127.0.0.1:47821',
      token: 'tok',
      fetchImpl: fetchMock as unknown as typeof fetch,
      serverVersion: '0.7.10',
      serverBuild: null
    });

    await videoTools.callTool('get_app_status', { include_player: true });
    expect(requests.at(-1)?.url).toBe('http://127.0.0.1:47821/api/app/status?include_player=true');

    await videoTools.callTool('get_app_status', {});
    expect(requests.at(-1)?.url).toBe('http://127.0.0.1:47821/api/app/status');

    const taskRes = await videoTools.callTool('get_task', {
      task_id: 'task_1',
      include_preview: true,
      offset: 0,
      limit: 4
    });
    expect(requests.at(-1)?.url).toBe(
      'http://127.0.0.1:47821/api/tasks/task_1/status?include_preview=true&offset=0&limit=4'
    );
    expect(taskRes.content).toHaveLength(3);
    expect(taskRes.content[1]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: sampleB64 });
    expect(taskRes.content[2]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: sampleB64 });
    expect(taskRes.content[0]?.text).not.toContain(sampleB64);
    expect(JSON.stringify(taskRes.structuredContent)).not.toContain(sampleB64);

    const captureRes = await videoTools.callTool('control_study_player', {
      action: 'capture_frame',
      time_s: 12.5,
      append_to_task_id: 'task_1'
    });
    expect(requests.at(-1)?.url).toBe('http://127.0.0.1:47821/api/player/control');
    expect(captureRes.content).toHaveLength(2);
    expect(captureRes.content[1]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: sampleB64 });
    expect(captureRes.content[0]?.text).not.toContain(sampleB64);
    expect(JSON.stringify(captureRes.structuredContent)).not.toContain(sampleB64);

    await videoTools.callTool('remove_task', { task_id: 'task_1', delete_video: true });
    expect(requests.at(-1)).toEqual({
      url: 'http://127.0.0.1:47821/api/tasks/task_1/remove',
      method: 'POST',
      body: { delete_video: true }
    });

    await videoTools.callTool('manage_vault', {
      action: 'mkdir',
      parent_rel_path: 'notes',
      name: '新学科'
    });
    expect(requests.at(-1)).toEqual({
      url: 'http://127.0.0.1:47821/api/notes/manage',
      method: 'POST',
      body: { action: 'mkdir', parent_rel_path: 'notes', name: '新学科' }
    });

    // Notes MCP server list_notes(include_folders=true) query forwarding
    const notesRequests: string[] = [];
    const notesServer = createNoteTools({
      apiUrl: 'http://127.0.0.1:47821',
      token: 'tok',
      fetchImpl: (async (url: string) => {
        notesRequests.push(url);
        return new Response(JSON.stringify({ ok: true, notes: [], folders: [] }), { status: 200 });
      }) as unknown as typeof fetch
    });
    await notesServer.callTool('list_notes', { include_folders: true });
    expect(notesRequests.at(-1)).toBe('http://127.0.0.1:47821/api/notes/list?include_folders=true');
    await notesServer.callTool('list_notes', {});
    expect(notesRequests.at(-1)).toBe('http://127.0.0.1:47821/api/notes/list');
  });

  it('validates extended start/control/player/remove/manage arguments strictly', () => {
    expect(
      validateStartVideoMcpArgs({
        desk_item_id: 'desk-1',
        mode: 'local_video',
        pre_sample: true,
        max_frames: 0
      })
    ).toEqual({
      desk_item_id: 'desk-1',
      mode: 'local_video',
      pre_sample: true,
      max_frames: 0
    });
    expect(() =>
      validateStartVideoMcpArgs({ url: 'https://example.test/v', mode: 'local_video' })
    ).toThrow(/desk_item_id/);

    expect(
      validateControlVideoMcpArgs({
        action: 'continue_capture',
        task_id: 't1',
        strategy: { content_profile: 'slides', max_frames: 0 }
      })
    ).toEqual({
      action: 'continue_capture',
      task_id: 't1',
      strategy: { content_profile: 'slides', max_frames: 0 }
    });
    expect(() =>
      validateControlVideoMcpArgs({ action: 'pause', strategy: { max_frames: 10 } })
    ).toThrow(/strategy/);

    expect(
      validateControlStudyPlayerMcpArgs({
        action: 'open',
        url: 'https://example.test/lesson',
        time_s: 5,
        autoplay: false,
        output_muted: true,
        playback_rate: 1.25
      })
    ).toMatchObject({ action: 'open', time_s: 5, playback_rate: 1.25 });
    expect(() => validateControlStudyPlayerMcpArgs({ action: 'seek' })).toThrow(/time_s/);
    expect(() =>
      validateRemoveTaskMcpArgs({ task_id: '../bad', delete_video: false })
    ).toThrow();
    expect(() =>
      validateManageVaultMcpArgs({ action: 'delete', source_rel_path: 'notes/a.md' })
    ).toThrow();
    expect(() =>
      validateManageVaultMcpArgs({ action: 'move', source_rel_path: 'outside/a.md', target_parent_rel_path: 'notes' })
    ).toThrow();
  });
});
