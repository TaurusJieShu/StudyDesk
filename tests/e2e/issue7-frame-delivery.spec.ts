import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { StudyStore } from '../../src/entities/store/studyStore';
import { TaskStore } from '../../src/core/taskStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { REPO_ROOT } from './helpers';
import { McpStdioClient, type McpToolResult } from './mcpClient';

const run = promisify(execFile);
const day = '2026-01-01';
const course = 'Synthetic image delivery';
const courseUrl = 'http://127.0.0.1:49151/synthetic';
const readyId = 'synthetic-ready';
const cancelledId = 'synthetic-cancelled';
const otherPack = 'f'.repeat(32);
const sha256 = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

type Artifact = { id: string; sha256: string; width: number; height: number; mime_type: string };

function syntheticPng(left: number[], right: number[]): Buffer {
  const image = new PNG({ width: 640, height: 360 });
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const at = (y * image.width + x) * 4;
      const color = x < image.width / 2 ? left : right;
      image.data.set(color, at);
      image.data[at + 3] = 255;
    }
  }
  return PNG.sync.write(image);
}

function largeSyntheticPng(): Buffer {
  const image = new PNG({ width: 1920, height: 1080 });
  let state = 42;
  for (let index = 0; index < image.data.length; index += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      state = Math.imul(state, 1664525) + 1013904223;
      image.data[index + channel] = state >>> 24;
    }
    image.data[index + 3] = 255;
  }
  return PNG.sync.write(image);
}

function fixture(root: string) {
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  try {
    const save = (id: string, t: number, left: number[], right: number[]) =>
      store.saveCard({
        id,
        day,
        created: `${day}T00:00:00.000Z`,
        source: 'webview',
        course,
        courseUrl,
        anchorSeconds: t,
        width: 640,
        height: 360,
        png: syntheticPng(left, right),
        durationSeconds: 24,
        note: '',
        captions: [],
        transcript: []
      });
    const redBlue = save('synthetic-red-blue', 3, [235, 35, 35], [35, 55, 235]);
    save('synthetic-green-yellow', 10, [35, 205, 65], [230, 205, 35]);
    store.saveCard({
      id: 'synthetic-noise',
      day,
      created: `${day}T00:00:00.000Z`,
      source: 'webview',
      course,
      courseUrl,
      anchorSeconds: 14,
      width: 1920,
      height: 1080,
      png: largeSyntheticPng(),
      durationSeconds: 24,
      note: '',
      captions: [],
      transcript: []
    });
    store.setTranscript(
      day,
      redBlue.card.id,
      [{ time: 1, text: 'The left panel is green.' }],
      null,
      {
        audioWindowStart: 2,
        audioDurationSeconds: 4,
        transcriptSource: 'local'
      }
    );
    const missing = save('synthetic-absent', 19, [255, 255, 255], [35, 35, 35]);
    fs.unlinkSync(missing.imagePath);
    return redBlue.imagePath;
  } finally {
    store.close();
  }
}

function seedTasks(userData: string, pack: string) {
  const tasks = new TaskStore(path.join(userData, 'store', 'studydesk.db'));
  tasks.init();
  try {
    tasks.createTask({
      id: readyId,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      packId: pack,
      title: course,
      day,
      course,
      sourceUrl: courseUrl
    });
    tasks.createTask({
      id: cancelledId,
      kind: 'web_distill',
      status: 'cancelled',
      packId: otherPack,
      title: 'Unrelated cancelled task'
    });
  } finally {
    tasks.close();
  }
}

async function awaitReceiver(userData: string, app: ChildProcess) {
  const config = path.join(userData, 'config.json');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && app.exitCode === null) {
    try {
      const { receiverUrl } = JSON.parse(fs.readFileSync(config, 'utf8')) as {
        receiverUrl: string;
      };
      const health = await fetch(`${receiverUrl}/api/health`, { signal: AbortSignal.timeout(500) });
      if (health.ok) return receiverUrl;
    } catch {
      // The app may still be opening its isolated store.
    }
    await delay(100);
  }
  throw new Error('Synthetic StudyDesk receiver did not start within 10 seconds');
}

function inspect(
  result: McpToolResult,
  artifacts: Artifact[],
  outputs: string[],
  evidence?: string
) {
  expect(result.isError).toBeUndefined();
  expect(result.content.map((block) => block.type)).toEqual([
    'text',
    ...outputs.map(() => 'image')
  ]);
  expect(JSON.parse(result.content[0]!.text!)).toEqual(result.structuredContent);
  return artifacts.map((artifact, index) => {
    const block = result.content[index + 1]!;
    expect(block.mimeType).toBe(artifact.mime_type);
    const bytes = Buffer.from(block.data!, 'base64');
    const image = block.mimeType === 'image/png' ? PNG.sync.read(bytes) : jpeg.decode(bytes);
    expect([image.width, image.height, sha256(bytes)]).toEqual([
      artifact.width,
      artifact.height,
      artifact.sha256
    ]);
    if (evidence) fs.writeFileSync(path.join(evidence, outputs[index]!), bytes);
    return image;
  });
}

test('delivers native frame bytes and can retrieve the same artifacts from metadata', async () => {
  test.setTimeout(40_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-issue7-e2e-'));
  const userData = path.join(root, 'userdata');
  const vaultDir = path.join(root, 'vault');
  const evidence = process.env.STUDYDESK_ISSUE7_EVIDENCE;
  if (evidence) fs.mkdirSync(evidence, { recursive: true });
  const originalSource = fixture(userData);
  const pack = packIdFor(day, course, courseUrl);
  seedTasks(userData, pack);
  let client: McpStdioClient | undefined;
  let app: ChildProcess | undefined;
  try {
    const env = { STUDYDESK_USER_DATA: userData, STUDYDESK_API_URL: '', STUDYDESK_TOKEN: '' };
    const packagedExecutable = process.env.STUDYDESK_PACKAGED_EXECUTABLE;
    const electron = packagedExecutable ?? (createRequire(__filename)('electron') as string);
    const launcher = packagedExecutable
      ? path.resolve(path.dirname(packagedExecutable), '../Resources/app/scripts/mcp.mjs')
      : path.join(REPO_ROOT, 'scripts', 'mcp.mjs');
    app = spawn(electron, packagedExecutable ? [] : [REPO_ROOT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...env,
        STUDYDESK_VAULT: vaultDir,
        STUDYDESK_E2E: '1',
        STUDYDESK_E2E_SILENT: '1',
        STUDYDESK_E2E_ALLOW_AUDIO: '0',
        STUDYDESK_RECEIVER_PORT: '0',
        STUDYDESK_COURSE_URL: courseUrl
      },
      stdio: 'ignore'
    });
    const receiverUrl = await awaitReceiver(userData, app);
    const symlink = path.join(root, 'studydesk-mcp.mjs');
    fs.symlinkSync(launcher, symlink);
    client = new McpStdioClient(symlink, env);
    await client.requestResult('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'synthetic-consumer', version: '1' }
    });
    const skillUri = 'studydesk://skills/video-notes/SKILL.md';
    const skills = await client.requestResult<{ contents: Array<{ text: string }> }>(
      'resources/read',
      { uri: skillUri }
    );
    expect(skills.contents[0]?.text).toBe(
      fs.readFileSync(
        path.resolve(path.dirname(launcher), '../resources/skills/video-notes/SKILL.md'),
        'utf8'
      )
    );
    expect(skills.contents[0]?.text).toContain('写回 StudyDesk 任务');
    const list = await client.callTool('list_packs');
    const { packs } = list.structuredContent as { packs: Array<{ pack: string }> };
    expect(packs.map((entry) => entry.pack)).toEqual([pack]);
    const manifest = (await client.callTool('get_manifest', { pack })).structuredContent;
    expect(manifest).toMatchObject({
      state: 'partial',
      coverage: {
        frames: { continuous: false },
        transcript: {
          covered_ranges: [[2, 6]],
          missing_ranges: [
            [0, 2],
            [6, 24]
          ]
        }
      }
    });
    const taskCoverage = await client.callTool('get_task_coverage', { task_id: readyId });
    expect(JSON.parse(taskCoverage.content[0]!.text!)).toMatchObject({
      coveredRanges: [[2, 6]],
      audioUncoveredRanges: [
        [0, 2],
        [6, 24]
      ],
      gaps: [{ startSeconds: 6, endSeconds: 24 }]
    });

    const frame = await client.callTool('get_frame_at', { pack, t: 4, resolution: 3840 });
    const meta = frame.structuredContent as { artifact: Artifact };
    expect(meta.artifact).toMatchObject({
      t: 4,
      sampled_t: 3,
      sampled_delta_s: 1,
      width: 3840,
      height: 2160,
      source_size: { width: 640, height: 360 },
      upscaled: true,
      mime_type: 'image/jpeg'
    });
    const [full] = inspect(frame, [meta.artifact], ['01-large-red-blue.jpg'], evidence);
    expect(full!.data[0]).toBeGreaterThan(200);

    const batch = await client.callTool('get_frames', {
      pack,
      times: [10, 19, 3],
      resolution: 'low'
    });
    const batchMeta = batch.structuredContent as { frames: Artifact[] };
    expect(batchMeta).toMatchObject({
      frames: [
        { t: 10, sampled_t: 10 },
        { t: 3, sampled_t: 3 }
      ],
      errors: [{ index: 1, t: 19 }],
      candidates: [
        { index: 0, t: 10 },
        { index: 2, t: 3 }
      ]
    });
    const [green, red] = inspect(
      batch,
      batchMeta.frames,
      ['02-green-yellow.jpg', '03-red-blue.jpg'],
      evidence
    );
    expect(green!.data[1]).toBeGreaterThan(170);
    expect(red!.data[0]).toBeGreaterThan(200);

    const region = await client.callTool('get_frame_region', {
      pack,
      t: 3,
      x: 0.5,
      y: 0,
      width: 0.5,
      height: 1,
      max_width: 1920
    });
    const regionMeta = region.structuredContent as { artifact: Artifact };
    expect(regionMeta.artifact).toMatchObject({
      t: 3,
      sampled_t: 3,
      width: 320,
      height: 360,
      upscaled: false,
      mime_type: 'image/png',
      pixel_box: { x: 320, y: 0, width: 320, height: 360 }
    });
    const [blue] = inspect(region, [regionMeta.artifact], ['04-blue-region.png'], evidence);
    expect([...blue!.data.subarray(0, 4)]).toEqual([35, 55, 235, 255]);

    const largeRegion = await client.callTool('get_frame_region', {
      pack,
      t: 14,
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      max_width: 1920
    });
    const largeRegionMeta = largeRegion.structuredContent as { artifact: Artifact };
    expect(largeRegionMeta.artifact).toMatchObject({
      t: 14,
      sampled_t: 14,
      width: 1920,
      height: 1080,
      mime_type: 'image/png'
    });
    expect(largeRegion.content[1]!.data!.length).toBeGreaterThan(4 * 1024 * 1024);
    inspect(largeRegion, [largeRegionMeta.artifact], ['05-large-noise.png'], evidence);

    const transcript = await client.callTool('get_transcript', { pack, offset: 0, limit: 1 });
    expect(transcript.structuredContent).toMatchObject({
      next_offset: null,
      segments: [{ start: 3, text: 'The left panel is green.' }]
    });
    const conflict = await client.callTool('record_evidence', {
      pack,
      assessment: 'conflict',
      claim: 'Color disagreement',
      start: 3,
      end: 4.1,
      transcript_indices: [0],
      artifact_ids: [meta.artifact.id],
      reasoning: 'The test transcript calls the left panel green. The sampled picture shows red.'
    });
    expect(conflict.structuredContent).toMatchObject({
      data: {
        assessment: 'conflict',
        references_verified: true,
        verification: { semantic_content_certified: false },
        artifacts_snapshot: [{ source_size: { width: 640, height: 360 }, upscaled: true }]
      }
    });
    const conflictId = (conflict.structuredContent as { id: string }).id;
    const issue = await client.callTool('report_issue', {
      pack,
      category: 'visual',
      start: 3,
      end: 4.1,
      summary: 'Unresolved synthetic color disagreement',
      evidence_ids: [conflictId],
      artifact_ids: [meta.artifact.id],
      transcript_indices: [0]
    });
    expect(issue.structuredContent).toMatchObject({ status: 'open' });

    for (const [tool, args, code] of [
      ['get_frame_at', { pack, t: 19 }, 'image_missing'],
      ['get_frames', { pack, times: [3, 24] }, 'invalid_params'],
      ['get_frame_region', { pack, t: 3, x: 0.9, y: 0, width: 0.5, height: 1 }, 'invalid_params']
    ] as const) {
      const error = await client.callTool(tool, args);
      expect(error.isError).toBe(true);
      expect(error.content.map((item) => item.type)).toEqual(['text']);
      expect(error.structuredContent).toMatchObject({ ok: false, code });
    }

    // Use only metadata kept by the consumer. No store image path goes to the launcher.
    for (const [index, artifact] of [
      meta.artifact,
      ...batchMeta.frames,
      regionMeta.artifact,
      largeRegionMeta.artifact
    ].entries()) {
      const args = [launcher, '--read-artifact', artifact.id, artifact.sha256];
      const unauthenticated = await fetch(`${receiverUrl}/api/artifacts/${artifact.id}`, {
        headers: { Connection: 'close' },
        signal: AbortSignal.timeout(5_000)
      });
      expect(unauthenticated.status).toBe(401);
      await unauthenticated.text();
      const { stdout } = await run(process.execPath, args, {
        env: { ...process.env, ...env },
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 10_000
      });
      expect(sha256(stdout)).toBe(artifact.sha256);
      if (evidence)
        fs.writeFileSync(
          path.join(
            evidence,
            `compat-${index + 1}.${artifact.mime_type === 'image/png' ? 'png' : 'jpg'}`
          ),
          stdout
        );
    }
    for (const args of [
      [meta.artifact.id],
      ['not-an-artifact', meta.artifact.sha256],
      [meta.artifact.id, 'invalid-sha256'],
      [meta.artifact.id, meta.artifact.sha256, 'extra']
    ]) {
      await expect(
        run(process.execPath, [launcher, '--read-artifact', ...args], {
          env: { ...process.env, ...env },
          encoding: 'buffer',
          timeout: 10_000
        })
      ).rejects.toMatchObject({ code: 1, stdout: Buffer.alloc(0) });
    }
    const wrongHash = run(
      process.execPath,
      [launcher, '--read-artifact', meta.artifact.id, '0'.repeat(64)],
      { env: { ...process.env, ...env }, encoding: 'buffer', timeout: 10_000 }
    );
    await expect(wrongHash).rejects.toMatchObject({ code: 1, stdout: Buffer.alloc(0) });
    const offMachine = run(
      process.execPath,
      [launcher, '--read-artifact', meta.artifact.id, meta.artifact.sha256],
      {
        env: { ...process.env, ...env, STUDYDESK_API_URL: 'http://192.0.2.1:9' },
        encoding: 'buffer',
        timeout: 10_000
      }
    );
    await expect(offMachine).rejects.toMatchObject({ code: 1, stdout: Buffer.alloc(0) });

    // Change only the isolated fixture. Previously issued references must not return replacement pixels.
    fs.writeFileSync(originalSource, syntheticPng([20, 210, 35], [190, 30, 190]));
    const old = run(
      process.execPath,
      [launcher, '--read-artifact', meta.artifact.id, meta.artifact.sha256],
      { env: { ...process.env, ...env }, encoding: 'buffer', timeout: 10_000 }
    );
    await expect(old).rejects.toMatchObject({
      code: 1,
      message: expect.stringContaining('HTTP 409'),
      stdout: Buffer.alloc(0)
    });
    const changed = await client.callTool('get_frame_at', { pack, t: 4, resolution: 3840 });
    const changedMeta = changed.structuredContent as { artifact: Artifact };
    expect(changedMeta.artifact.id).not.toEqual(meta.artifact.id);
    inspect(changed, [changedMeta.artifact], ['06-replacement.jpg'], evidence);

    const tasks = await client.callTool('list_distill_tasks', {
      taskId: readyId,
      packId: pack,
      status: 'ready_for_agent'
    });
    expect(JSON.parse(tasks.content[0]!.text!).tasks).toEqual([
      expect.objectContaining({ id: readyId, packId: pack, status: 'ready_for_agent' })
    ]);
    const mismatch = await client.callTool('list_distill_tasks', {
      taskId: cancelledId,
      packId: pack
    });
    expect(JSON.parse(mismatch.content[0]!.text!)).toMatchObject({ tasks: [] });
    const cancelled = await client.callTool('mark_task_distilled', {
      taskId: cancelledId,
      packId: otherPack
    });
    expect(cancelled.structuredContent).toMatchObject({ ok: false, status: 409 });
    const wrongPack = await client.callTool('mark_task_distilled', {
      taskId: readyId,
      packId: otherPack
    });
    expect(wrongPack.structuredContent).toMatchObject({ ok: false, status: 409 });

    const legacyNote = { subject: 'Synthetic', course, lesson: 'Protection check', kind: 'review' };
    const firstWrite = await client.callTool('write_note', {
      ...legacyNote,
      body: 'Original synthetic draft'
    });
    const written = JSON.parse(firstWrite.content[0]!.text!) as { ok: boolean; path: string };
    expect(written.ok).toBe(true);
    const oldNotePath = path.join(vaultDir, written.path);
    const oldNoteHash = sha256(fs.readFileSync(oldNotePath));
    const blockedWrite = await client.callTool('write_note', {
      ...legacyNote,
      body: 'Replacement synthetic draft'
    });
    expect(blockedWrite.isError).toBe(true);
    expect(sha256(fs.readFileSync(oldNotePath))).toBe(oldNoteHash);

    const noteInput = {
      subject: 'Synthetic',
      course,
      lesson: 'Bound note',
      taskId: readyId,
      body: 'The sampled frames contain separate color regions.'
    };
    const premature = await client.callTool('mark_task_distilled', {
      taskId: readyId,
      packId: pack
    });
    expect(premature.structuredContent).toMatchObject({
      ok: false,
      status: 409,
      error: expect.stringContaining('成功写回')
    });
    const mismatchedWrite = await client.callTool('write_note', {
      ...noteInput,
      packId: otherPack
    });
    expect(mismatchedWrite.structuredContent).toMatchObject({ ok: false, status: 409 });
    const cancelledWrite = await client.callTool('write_note', {
      ...noteInput,
      taskId: cancelledId,
      packId: otherPack
    });
    expect(cancelledWrite.isError).toBe(true);
    const savedNote = await client.callTool('write_note', { ...noteInput, packId: pack });
    expect(savedNote.isError).not.toBe(true);
    expect(JSON.parse(savedNote.content[0]!.text!)).toMatchObject({
      ok: true,
      path: `notes/Synthetic/${course}/Bound note.md`
    });
    const correct = await client.callTool('mark_task_distilled', { taskId: readyId, packId: pack });
    expect(JSON.parse(correct.content[0]!.text!)).toMatchObject({
      ok: true,
      task: { id: readyId, status: 'distilled' }
    });
    const retry = await client.callTool('mark_task_distilled', {
      taskId: readyId,
      packId: pack,
      note: 'retry does not overwrite progress'
    });
    expect(retry.content).toEqual(correct.content);
    const wrongPackAfterCompletion = await client.callTool('mark_task_distilled', {
      taskId: readyId,
      packId: otherPack
    });
    expect(wrongPackAfterCompletion.structuredContent).toMatchObject({ ok: false, status: 409 });
  } finally {
    if (evidence && client)
      fs.writeFileSync(path.join(evidence, 'stdio.json'), JSON.stringify(client.getLog(), null, 2));
    client?.close();
    if (app && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, 'exit');
      app.kill('SIGTERM');
      await Promise.race([exited, delay(2_000, undefined, { ref: false })]);
      if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL');
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
