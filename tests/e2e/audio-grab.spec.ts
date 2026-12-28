import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import {
  callTest,
  launchApp,
  listFiles,
  pressSelectionHotkey,
  readStoredCards,
  REPO_ROOT,
  showCardsTab,
  snapshot,
  startCourseServer,
  storeFile,
  vaultLedgerLeftovers,
  waitForSnapshot,
  windowVisibility,
  type CourseServer,
  type TestSnapshot
} from './helpers';

let courseServer: CourseServer;
let tmpRoot: string;

beforeAll(async () => {
  courseServer = await startCourseServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-audio-'));
});

afterAll(async () => {
  await courseServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function evidenceRoot(): string {
  return process.env.STUDYDESK_EVIDENCE_DIR
    ? path.resolve(REPO_ROOT, process.env.STUDYDESK_EVIDENCE_DIR)
    : path.join(tmpRoot, 'evidence');
}

function volumedetect(wavPath: string): {
  text: string;
  maxVolume: number;
  meanVolume: number | null;
} {
  const result = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-nostats', '-i', wavPath, '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
    { encoding: 'utf8', timeout: 30_000 }
  );
  const text = `${result.stderr ?? ''}`;
  const maxMatch = /max_volume:\s*(-?[\d.]+) dB/.exec(text);
  const meanMatch = /mean_volume:\s*(-?[\d.]+) dB/.exec(text);
  return {
    text,
    maxVolume: maxMatch ? Number(maxMatch[1]) : Number.NaN,
    meanVolume: meanMatch ? Number(meanMatch[1]) : null
  };
}

async function grabAudioInApp(options: { label: string; env?: Record<string, string> }): Promise<{
  snap: TestSnapshot;
  day: string;
  cardId: string;
  audioRel: string;
  wavPath: string;
  volume: ReturnType<typeof volumedetect>;
}> {
  const vaultDir = path.join(tmpRoot, `vault-${options.label}`);
  const userDataDir = path.join(tmpRoot, `userdata-${options.label}`);
  const { app, page } = await launchApp({
    vaultDir,
    userDataDir,
    courseUrl: courseServer.url,
    env: options.env
  });
  try {
    await waitForSnapshot(
      app,
      (snap) => snap.state.playback.found && snap.state.playback.currentTime > 0.5,
      { timeoutMs: 25_000, label: 'course playing' }
    );
    const listening = await waitForSnapshot(
      app,
      (snap) => snap.state.audio.listening && snap.state.audio.ringSeconds >= 30.5,
      { timeoutMs: 60_000, intervalMs: 500, label: 'audio ring buffer filled' }
    );
    expect(listening.diagnostics.displayMediaCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of listening.diagnostics.displayMediaCalls) {
      expect(call.enableLocalEcho).toBe(false);
      expect(call.audioRequested).toBe(true);
    }
    expect(listening.state.echoEnabled).toBe(false);
    expect(listening.state.outputMuted).toBe(true);

    // 落一张卡作为「当前卡」
    await pressSelectionHotkey(app);
    await callTest(app, 'dragSelection', { x: 140, y: 100, width: 520, height: 292 });
    await showCardsTab(page);
    const withCard = await waitForSnapshot(app, (snap) => snap.cards.length === 1, {
      label: 'card created'
    });
    const cardId = withCard.cards[0]?.id ?? '';
    const day = withCard.state.day;
    expect(cardId).toBeTruthy();
    expect(withCard.diagnostics.courseMuted).toBe(false);

    // 36s 循环：在 ~30s 处按 A，最近 30s 窗口从片头「同学们好」开始
    await waitForSnapshot(
      app,
      (snap) => snap.state.playback.currentTime >= 29.6 && snap.state.playback.currentTime < 31.6,
      { timeoutMs: 40_000, intervalMs: 100, label: 'window aligned near 30s' }
    );
    await callTest(app, 'pressCourseKey', 'a');
    await page
      .getByTestId('transcript-pending')
      .waitFor({ state: 'visible', timeout: 5000 })
      .catch(() => undefined);
    const done = await waitForSnapshot(
      app,
      (snap) => snap.diagnostics.lastAudioGrab !== null && snap.state.audio.grabbing === false,
      { timeoutMs: 60_000, intervalMs: 200, label: 'audio grab finished' }
    );
    // v0.7 keeps every successful capture under a unique versioned name
    // (`<cardId>-v<stamp>-<random>.wav`) so a later grab never overwrites it.
    const audioRel = done.cards.find((card) => card.id === cardId)?.audio ?? '';
    if (!audioRel) throw new Error('grabbed card has no audio path in snapshot');
    const wavPath = storeFile(userDataDir, audioRel);
    return { snap: done, day, cardId, audioRel, wavPath, volume: volumedetect(wavPath) };
  } finally {
    await app.close();
  }
}

describe('A 抓最近 30 秒音频', () => {
  test('默认跨平台基线（whisper-cli）：非静音、播放不中断、按停顿/标点分行、折叠与整理层', async () => {
    const vaultDir = path.join(tmpRoot, 'vault-whisper');
    const userDataDir = path.join(tmpRoot, 'userdata-whisper');
    const { app, page } = await launchApp({ vaultDir, userDataDir, courseUrl: courseServer.url });
    try {
      await waitForSnapshot(
        app,
        (snap) => snap.state.playback.found && snap.state.playback.currentTime > 0.5,
        { timeoutMs: 25_000, label: 'course playing' }
      );
      // Silent E2E: window stays hidden, speaker output muted, and toggling mute
      // never produces sound because the video is paused for the toggle probe.
      const silentStart = await snapshot(app);
      expect(silentStart.state.outputMuted).toBe(true);
      expect(silentStart.state.echoEnabled).toBe(false);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
      await page.evaluate(() => window.studydesk.runWebOp({ op: 'toggle-play' }));
      await waitForSnapshot(app, (snap) => snap.state.playback.paused === true, {
        label: 'paused before mute toggle'
      });
      // Wait for the live display-media listener before probing mute, then let each
      // mute restart its media acquire so the last displayMedia call settles.
      await waitForSnapshot(app, (snap) => snap.state.audio.listening, {
        timeoutMs: 20_000,
        label: 'audio listening before mute probe'
      });
      const muteButton = page.getByTestId('btn-output-mute');
      await expect(muteButton).toHaveAttribute('aria-pressed', 'true');
      await muteButton.click();
      await waitForSnapshot(app, (snap) => snap.state.outputMuted === false, {
        label: 'output unmuted while paused'
      });
      await expect(muteButton).toHaveAttribute('aria-pressed', 'false');
      await waitForSnapshot(
        app,
        (snap) => {
          const calls = snap.diagnostics.displayMediaCalls;
          return (
            snap.state.audio.listening &&
            calls.length > 0 &&
            calls[calls.length - 1]?.enableLocalEcho === true
          );
        },
        { timeoutMs: 15_000, label: 'unmuted display-media re-acquire settled' }
      );
      await muteButton.click();
      await waitForSnapshot(app, (snap) => snap.state.outputMuted === true, {
        label: 'output muted again'
      });
      await expect(muteButton).toHaveAttribute('aria-pressed', 'true');
      await waitForSnapshot(
        app,
        (snap) => {
          const calls = snap.diagnostics.displayMediaCalls;
          return (
            snap.state.audio.listening &&
            calls.length > 0 &&
            calls[calls.length - 1]?.enableLocalEcho === false
          );
        },
        { timeoutMs: 15_000, label: 'muted display-media re-acquire settled' }
      );
      await page.evaluate(() => window.studydesk.runWebOp({ op: 'toggle-play' }));
      await waitForSnapshot(app, (snap) => snap.state.playback.paused === false, {
        label: 'resumed after mute toggle'
      });
      const listening = await waitForSnapshot(
        app,
        (snap) => snap.state.audio.listening && snap.state.audio.ringSeconds >= 30.5,
        { timeoutMs: 60_000, intervalMs: 500, label: 'audio ring buffer filled' }
      );
      // 默认必须是跨平台 whisper 基线，不是 macOS Speech
      expect(listening.state.audio.transcriber).toBe('whisper-cli');
      expect(listening.state.audio.transcriberDetail).toContain('ggml-large-v3-q5_0.bin');
      const mediaCalls = listening.diagnostics.displayMediaCalls;
      expect(mediaCalls.length).toBeGreaterThanOrEqual(1);
      // The muted state must be the active one after the deliberate pause/toggle probe.
      expect(mediaCalls[mediaCalls.length - 1]?.enableLocalEcho).toBe(false);
      expect(listening.state.outputMuted).toBe(true);

      await pressSelectionHotkey(app);
      await callTest(app, 'dragSelection', { x: 140, y: 100, width: 520, height: 292 });
      await showCardsTab(page);
      const withCard = await waitForSnapshot(app, (snap) => snap.cards.length === 1, {
        label: 'card created'
      });
      const cardId = withCard.cards[0]?.id ?? '';
      const day = withCard.state.day;
      expect(cardId).toBeTruthy();
      expect(withCard.diagnostics.courseMuted).toBe(false);

      // 36s 循环：在 ~30s 处按 A，最近 30s 窗口从片头「同学们好」开始
      await waitForSnapshot(
        app,
        (snap) => snap.state.playback.currentTime >= 29.6 && snap.state.playback.currentTime < 31.6,
        { timeoutMs: 40_000, intervalMs: 100, label: 'window aligned near 30s' }
      );
      await callTest(app, 'pressCourseKey', 'a');
      await expect(page.getByTestId('transcript-pending')).toBeVisible({ timeout: 5000 });
      const done = await waitForSnapshot(
        app,
        (snap) => snap.diagnostics.lastAudioGrab !== null && snap.state.audio.grabbing === false,
        { timeoutMs: 60_000, intervalMs: 200, label: 'audio grab finished' }
      );
      const grab = done.diagnostics.lastAudioGrab;
      if (!grab) throw new Error('missing lastAudioGrab');

      const audioRel = done.cards.find((card) => card.id === cardId)?.audio ?? '';
      if (!audioRel) throw new Error('grabbed card has no audio path in snapshot');
      expect(audioRel).toContain(`${cardId}-v`);
      expect(audioRel.endsWith('.wav')).toBe(true);
      const wavPath = storeFile(userDataDir, audioRel);
      const volume = volumedetect(wavPath);
      const duration = grab.playbackAfter.duration ?? 36;
      const delta =
        (grab.playbackAfter.currentTime - grab.playbackBefore.currentTime + duration) % duration;

      // 先把音频证据落盘（即使后续断言失败也保留可复查的 wav 与 summary）
      const audioDir = path.join(evidenceRoot(), 'audio');
      fs.mkdirSync(audioDir, { recursive: true });
      fs.copyFileSync(wavPath, path.join(audioDir, 'whisper-grab-30s.wav'));
      fs.writeFileSync(path.join(audioDir, 'whisper-volumedetect.txt'), volume.text, 'utf8');
      fs.writeFileSync(
        path.join(audioDir, 'whisper-baseline-summary.json'),
        `${JSON.stringify(
          {
            engine: grab.transcriber,
            detail: grab.transcriberDetail,
            cardId,
            storePath: done.diagnostics.storePath,
            wavFile: 'whisper-grab-30s.wav',
            wavBytes: grab.wavBytes,
            durationSeconds: grab.durationSeconds,
            sampleRate: grab.sampleRate,
            maxVolumeDb: volume.maxVolume,
            meanVolumeDb: volume.meanVolume,
            digitalSilence: volume.maxVolume <= -90,
            usable: volume.maxVolume > -45,
            transcriptionMs: grab.transcriptionMs,
            elapsedMs: grab.elapsedMs,
            echoEnabled: grab.echoEnabled,
            courseMutedAfter: grab.courseMutedAfter,
            playbackBefore: grab.playbackBefore,
            playbackAfter: grab.playbackAfter,
            playbackDeltaSeconds: Math.round(delta * 1000) / 1000,
            rawUnitCount: grab.rawUnitCount,
            segments: grab.segments,
            transcript: grab.transcript,
            displayMediaCalls: done.diagnostics.displayMediaCalls,
            vaultLedgerLeftovers: vaultLedgerLeftovers(vaultDir)
          },
          null,
          2
        )}\n`,
        'utf8'
      );

      // 基本事实
      expect(grab.cardId).toBe(cardId);
      expect(grab.error).toBeNull();
      expect(grab.echoEnabled).toBe(false);
      expect(grab.courseMutedAfter).toBe(false);
      expect(grab.transcriber).toBe('whisper-cli');
      expect(grab.transcriberDetail).toContain('ggml-large-v3-q5_0.bin');
      expect(grab.durationSeconds).toBeGreaterThanOrEqual(29);
      expect(grab.durationSeconds).toBeLessThanOrEqual(30.05);
      expect(grab.wavBytes).toBeGreaterThan(900_000);
      expect(grab.transcriptionMs).toBeLessThan(60_000);
      expect(volume.maxVolume).toBeGreaterThan(-45);

      // 播放没有中断：抓取前后都在播放，时间继续前进
      expect(grab.playbackBefore.found).toBe(true);
      expect(grab.playbackAfter.found).toBe(true);
      expect(grab.playbackBefore.paused).toBe(false);
      expect(grab.playbackAfter.paused).toBe(false);
      expect(delta).toBeGreaterThan(0.2);

      // 按句分行：每句一行、行首带时间；原文来自 ASR，不做术语替换（术语兜底在整理层）
      expect(grab.segments.length).toBeGreaterThanOrEqual(6);
      // v0.7.1 R4/M14: continuous single-window recordings persist
      // window-relative seconds (`transcriptTimeBase: 'window_relative'`); the
      // window anchor lives in `audioWindowStart` (≈0–3s, allowing for the
      // cached playback probe lag when A is pressed) and exporters add it once.
      // So the first sentence is near 0 instead of pre-offset by the anchor.
      const grabWindowStart = grab.audioWindowStart ?? 0;
      expect(grabWindowStart).toBeGreaterThanOrEqual(0);
      expect(grabWindowStart).toBeLessThanOrEqual(3);
      expect(grab.segments[0]?.time ?? -1).toBeGreaterThanOrEqual(0);
      expect(grab.segments[0]?.time ?? 999).toBeLessThanOrEqual(3);
      expect(grab.segments[grab.segments.length - 1]?.time ?? 0).toBeLessThanOrEqual(30.5);
      for (let index = 0; index < grab.segments.length; index += 1) {
        const segment = grab.segments[index];
        expect(segment?.text.length ?? 0).toBeGreaterThan(0);
        expect(segment?.text.length ?? 999).toBeLessThanOrEqual(80);
        if (index > 0) {
          expect(segment?.time ?? 0).toBeGreaterThanOrEqual(grab.segments[index - 1]?.time ?? 0);
        }
      }
      expect(grab.rawUnitCount).toBeGreaterThan(grab.segments.length);
      expect(grab.transcript.length).toBeGreaterThanOrEqual(60);
      expect(grab.transcript).toMatch(/中序/);
      // 根节点在各次运行中稳定正确；「遍历/递归」可能仍被听成同音字，由整理层确定性兜底
      expect(grab.transcript).toMatch(/根节点/);

      const card = done.cards[0];
      expect(card?.transcript).toEqual(grab.segments);
      expect(card?.audio).toBe(audioRel);
      expect(fs.existsSync(wavPath)).toBe(true);
      const stored = readStoredCards(userDataDir, day);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.transcript).toEqual(grab.segments);
      expect(stored[0]?.audio).toBe(audioRel);
      expect(stored[0]?.audioDurationSeconds ?? 0).toBeGreaterThanOrEqual(29);
      expect(stored[0]?.audioDurationSeconds ?? 99).toBeLessThanOrEqual(30.05);
      expect(stored[0]?.audioWindowStart ?? 99).toBeGreaterThanOrEqual(0);
      expect(stored[0]?.audioWindowStart ?? 99).toBeLessThanOrEqual(3);
      expect(stored[0]?.transcriptSource ?? '').toContain('whisper-cli');
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
      expect(listFiles(vaultDir)).toEqual(['notes/']);

      // UI：默认折叠 2 行；点「展开」显示全部句子 + 整理（机器）层；E 快捷键收起
      const evidence = page.getByTestId('transcript');
      await expect(evidence).toBeVisible();
      await expect(evidence).toHaveAttribute('data-expanded', 'false');
      const collapsedHeight =
        (await page.getByTestId('transcript-text').boundingBox())?.height ?? 0;
      expect(collapsedHeight).toBeGreaterThan(10);
      expect(collapsedHeight).toBeLessThanOrEqual(44);
      await expect(page.getByTestId('organize-panel')).toHaveCount(0);
      await expect(page.getByTestId('transcript-toggle')).toContainText(
        `${grab.segments.length} 句`
      );

      await page.getByTestId('transcript-toggle').click();
      await expect(evidence).toHaveAttribute('data-expanded', 'true');
      const expandedHeight = (await page.getByTestId('transcript-text').boundingBox())?.height ?? 0;
      expect(expandedHeight).toBeGreaterThan(collapsedHeight);
      await expect(page.getByTestId('organize-panel')).toBeVisible();
      // 整理层（确定性）：术语正确 + 句末标点 + 明确标注机器/无密钥
      await expect(page.getByTestId('organize-text')).toContainText('遍历');
      await expect(page.getByTestId('organize-text')).toContainText('递归');
      await expect(page.getByTestId('organize-text')).toContainText('子树');
      await expect(page.getByTestId('organize-text')).toContainText('根节点');
      await expect(page.getByTestId('organize-text')).toContainText('。');
      await expect(page.getByTestId('organize-panel')).toContainText(
        '不调用任何云端或需要密钥的服务'
      );
      // 证据层不改写原文：原文有同音错字时，整理层必须展示 [待证] 纠错；原文全对时无纠错 chip
      const rawHasMisheard =
        /便利|变例|辨例|便立|子数|指数|地规|地龟|地归|比规|跟节点|中续|柚子数|二叉数/.test(
          grab.transcript
        );
      if (rawHasMisheard) {
        await expect(page.getByTestId('organize-corrections')).toContainText('[待证]');
      } else {
        await expect(page.getByTestId('organize-corrections')).toHaveCount(0);
      }

      // E 快捷键收起
      await page.getByTestId('transcript-toggle').focus();
      await page.keyboard.press('e');
      await expect(evidence).toHaveAttribute('data-expanded', 'false');
    } finally {
      await app.close();
    }
  });

  test('可选加速开关（STUDYDESK_TRANSCRIBER=macos-speech）同样走完 A → 转写 → 附卡', async () => {
    const { isMacSpeechHelperAvailable } = await import('../../src/main/transcriber');
    const nativeAvailable = isMacSpeechHelperAvailable(
      path.join(REPO_ROOT, 'resources', 'transcribe-macos')
    );
    const result = await grabAudioInApp({
      label: 'macos-speech',
      env: { STUDYDESK_TRANSCRIBER: 'macos-speech' }
    });
    const grab = result.snap.diagnostics.lastAudioGrab;
    if (!grab) throw new Error('missing lastAudioGrab');
    if (!nativeAvailable && grab.transcriber === 'unavailable') {
      expect(grab.error).toMatch(/macOS Speech.*(?:Darwin|助手)/);
      expect(grab.segments).toEqual([]);
      expect(result.snap.cards[0]?.audio).toBe(result.audioRel);
      return;
    }

    const audioDir = path.join(evidenceRoot(), 'audio');
    fs.mkdirSync(audioDir, { recursive: true });
    fs.copyFileSync(result.wavPath, path.join(audioDir, 'macos-speech-grab-30s.wav'));
    fs.writeFileSync(
      path.join(audioDir, 'macos-speech-summary.json'),
      `${JSON.stringify(
        {
          engine: grab.transcriber,
          detail: grab.transcriberDetail,
          cardId: result.cardId,
          storePath: result.snap.diagnostics.storePath,
          wavFile: 'macos-speech-grab-30s.wav',
          wavBytes: grab.wavBytes,
          durationSeconds: grab.durationSeconds,
          transcriptionMs: grab.transcriptionMs,
          elapsedMs: grab.elapsedMs,
          maxVolumeDb: result.volume.maxVolume,
          meanVolumeDb: result.volume.meanVolume,
          rawUnitCount: grab.rawUnitCount,
          segments: grab.segments,
          transcript: grab.transcript,
          echoEnabled: grab.echoEnabled,
          courseMutedAfter: grab.courseMutedAfter
        },
        null,
        2
      )}\n`,
      'utf8'
    );

    expect(grab.error).toBeNull();
    expect(grab.transcriber).toBe(nativeAvailable ? 'macos-speech' : 'whisper-cli');
    expect(grab.echoEnabled).toBe(false);
    expect(grab.courseMutedAfter).toBe(false);
    expect(grab.segments.length).toBeGreaterThanOrEqual(1);
    expect(grab.transcript.length).toBeGreaterThanOrEqual(40);
    expect(result.volume.maxVolume).toBeGreaterThan(-45);
    expect(result.snap.cards[0]?.transcript).toEqual(grab.segments);
  });
});
