import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { TaskStore } from '../../src/core/taskStore';
import { createNotesApi } from '../../src/entities/notes/notesApi';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { VpmError } from '../../src/entities/vpm/vpmService';
import {
  createReceiver,
  decodeDataUrl,
  extensionForMime,
  normalizeCaptions,
  type DecodedCapture,
  type ReceiverHandle,
  type ReceiverNotesApi,
  type ReceiverVpmApi
} from '../../src/main/receiver';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

let active: ReceiverHandle | null = null;

afterEach(async () => {
  if (active) {
    await active.close();
    active = null;
  }
});

async function startReceiver(token = 'test-token', notes?: ReceiverNotesApi, vpm?: ReceiverVpmApi) {
  const captures: DecodedCapture[] = [];
  const receiver = await createReceiver({
    token,
    port: 0,
    notes,
    vpm,
    onCapture: (capture) => {
      captures.push(capture);
      return { cardId: `card-${captures.length}`, anchor: '0:05' };
    }
  });
  active = receiver;
  return { receiver, captures };
}

describe('receiver decoding helpers', () => {
  it('decodes data URLs and rejects plain strings', () => {
    const decoded = decodeDataUrl(PNG_DATA_URL);
    expect(decoded?.mime).toBe('image/png');
    expect(decoded?.buffer.length).toBeGreaterThan(50);
    expect(decodeDataUrl('capture-1.png')).toBeNull();
    expect(decodeDataUrl('')).toBeNull();
  });

  it('normalizes extension captions into readable strings', () => {
    expect(
      normalizeCaptions([
        { from: 0, to: 1.2, text: '同学们好' },
        { from: 65.4, to: 70, text: ' 递归 定义 ' },
        { from: 12, text: '没有 to 也可以' },
        '纯字符串字幕',
        null
      ])
    ).toEqual([
      '[0:00] 同学们好',
      '[1:05] 递归 定义',
      '[0:12] 没有 to 也可以',
      '[0:00] 纯字符串字幕'
    ]);
  });

  it('maps audio mimes to extensions', () => {
    expect(extensionForMime('audio/webm;codecs=opus')).toBe('webm');
    expect(extensionForMime('audio/wav')).toBe('wav');
    expect(extensionForMime('audio/mp4')).toBe('m4a');
    expect(extensionForMime('application/octet-stream')).toBe('webm');
  });
});

describe('receiver VPM contract routes', () => {
  it('serves /api/vpm/rpc, frame/artifact binaries, transcript.txt, export ZIP and supports Bearer auth', async () => {
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9]);
    const fakeZip = Buffer.from('PK\\x03\\x04 fake review zip', 'binary');
    const vpm: ReceiverVpmApi = {
      async rpc(method, params) {
        if (method === 'list_packs') return { packs: [{ pack: 'a'.repeat(32) }] };
        if (method === 'fail_not_found') throw new VpmError('pack 不存在', 404, 'pack_not_found');
        return { echo: { method, params } };
      },
      getPackFrameBinary(pack, t, width) {
        return { buffer: fakeJpeg, mimeType: 'image/jpeg', width: width ?? 1280, height: 32 };
      },
      artifactFile(id) {
        return { buffer: fakeJpeg, mimeType: 'image/jpeg', filename: `${id}.jpg` };
      },
      createReviewBundle(pack) {
        return {
          id: 'exp_test',
          pack,
          filename: 'bundle.zip',
          size: fakeZip.length,
          sha256: 'f'.repeat(64),
          url: 'http://127.0.0.1/api/exports/exp_test',
          missing: [],
          limitations: ['no video']
        };
      },
      exportZip(id) {
        return { buffer: fakeZip, filename: `${id}.zip` };
      },
      transcriptText(pack) {
        return `# ${pack}\n[#0] hello\n`;
      }
    };
    const { receiver } = await startReceiver('vpm-token', undefined, vpm);
    const bearer = { authorization: 'Bearer vpm-token' };
    try {
      const denied = await fetch(`${receiver.url}/api/vpm/rpc`, { method: 'POST', body: '{}' });
      expect(denied.status).toBe(401);

      const rpc = await fetch(`${receiver.url}/api/vpm/rpc`, {
        method: 'POST',
        headers: { ...bearer, 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'list_packs', params: {} })
      });
      expect(rpc.status).toBe(200);
      expect(await rpc.json()).toMatchObject({
        ok: true,
        result: { packs: [{ pack: 'a'.repeat(32) }] }
      });

      const rpcError = await fetch(`${receiver.url}/api/vpm/rpc`, {
        method: 'POST',
        headers: { ...bearer, 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'fail_not_found' })
      });
      expect(rpcError.status).toBe(404);
      expect(await rpcError.json()).toMatchObject({
        ok: false,
        error: 'pack 不存在',
        code: 'pack_not_found'
      });

      const artifact = await fetch(`${receiver.url}/api/artifacts/art_1`, { headers: bearer });
      expect(artifact.status).toBe(200);
      expect(artifact.headers.get('content-type')).toBe('image/jpeg');
      expect(Buffer.from(await artifact.arrayBuffer()).equals(fakeJpeg)).toBe(true);

      const frame = await fetch(
        `${receiver.url}/api/packs/${'a'.repeat(32)}/frame?t=12.5&width=640`,
        { headers: bearer }
      );
      expect(frame.status).toBe(200);
      expect(frame.headers.get('content-type')).toBe('image/jpeg');
      expect(frame.headers.get('x-studydesk-width')).toBe('640');
      expect(Buffer.from(await frame.arrayBuffer()).equals(fakeJpeg)).toBe(true);

      const badFrame = await fetch(`${receiver.url}/api/packs/${'a'.repeat(32)}/frame?t=-1`, {
        headers: bearer
      });
      expect(badFrame.status).toBe(400);

      const transcript = await fetch(`${receiver.url}/api/packs/${'a'.repeat(32)}/transcript.txt`, {
        headers: bearer
      });
      expect(transcript.status).toBe(200);
      expect(transcript.headers.get('content-type')).toContain('text/plain');
      expect(await transcript.text()).toContain('[#0] hello');

      const exported = await fetch(`${receiver.url}/api/packs/${'a'.repeat(32)}/export`, {
        method: 'POST',
        headers: bearer
      });
      expect(exported.status).toBe(200);
      expect(await exported.json()).toMatchObject({
        ok: true,
        id: 'exp_test',
        missing: []
      });

      const zip = await fetch(`${receiver.url}/api/exports/exp_test`, { headers: bearer });
      expect(zip.status).toBe(200);
      expect(zip.headers.get('content-type')).toBe('application/zip');
      expect(Buffer.from(await zip.arrayBuffer()).equals(fakeZip)).toBe(true);
    } finally {
      await active?.close();
      active = null;
    }
  });
});

describe('receiver HTTP contract', () => {
  it('accepts a capture JSON with image data URL + captions and enforces token/origin', async () => {
    const { receiver, captures } = await startReceiver();
    const url = `${receiver.url}/api/capture`;
    const body = {
      url: 'https://www.icourse163.org/course/ZJU-199001',
      title: '数据结构 · 第 12 讲',
      t: 42.5,
      rect: {
        css: { x: 10, y: 20, width: 400, height: 225 },
        output: { width: 800, height: 450 },
        dpr: 2,
        scaleX: 2,
        scaleY: 2,
        scaleMismatch: false,
        clippedByScreenshot: false
      },
      image: PNG_DATA_URL,
      captions: [{ from: 40, to: 44, text: '中序遍历' }],
      source: 'extension-offscreen-audio',
      transport: 'http-json'
    };

    const denied = await fetch(url, { method: 'POST', body: JSON.stringify(body) });
    expect(denied.status).toBe(401);

    const badOrigin = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-studydesk-token': receiver.token,
        origin: 'https://evil.example'
      },
      body: JSON.stringify(body)
    });
    expect(badOrigin.status).toBe(403);

    const ok = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-studydesk-token': receiver.token,
        origin: 'chrome-extension://abcdef'
      },
      body: JSON.stringify(body)
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, cardId: 'card-1', anchor: '0:05' });
    expect(captures).toHaveLength(1);
    expect(captures[0]?.transport).toBe('http-json');
    expect(captures[0]?.rawSource).toBe('extension-offscreen-audio');
    expect(captures[0]?.image?.buffer.length).toBeGreaterThan(50);
    expect(captures[0]?.audio).toBeNull();

    const missingImage = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studydesk-token': receiver.token },
      body: JSON.stringify({ ...body, image: undefined })
    });
    expect(missingImage.status).toBe(400);
  });

  it('accepts binary audio with metadata in x-studydesk-meta', async () => {
    const { receiver, captures } = await startReceiver();
    const meta = encodeURIComponent(
      JSON.stringify({
        url: 'https://www.bilibili.com/video/BV1cmUUzLEoY/',
        title: 'B 站课程',
        t: 12,
        image: PNG_DATA_URL,
        captions: [{ from: 11, text: '老师说' }],
        source: 'extension-binary'
      })
    );
    const audio = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const response = await fetch(`${receiver.url}/api/capture/binary?token=${receiver.token}`, {
      method: 'POST',
      headers: { 'content-type': 'audio/webm', 'x-studydesk-meta': meta },
      body: audio
    });
    expect(response.status).toBe(200);
    expect(captures[0]?.transport).toBe('http-binary');
    expect(captures[0]?.audio?.mime).toBe('audio/webm');
    expect(captures[0]?.audio?.buffer.equals(audio)).toBe(true);

    const health = await fetch(`${receiver.url}/api/health`);
    expect(await health.json()).toMatchObject({ ok: true, app: 'studydesk' });
  });
});

describe('receiver WebSocket contract', () => {
  it('streams metadata as JSON and audio as binary chunks, then saves', async () => {
    const { receiver, captures } = await startReceiver();
    const ws = new WebSocket(`ws://127.0.0.1:${receiver.port}/api/ws?token=${receiver.token}`, {
      origin: 'chrome-extension://abcdef'
    });

    const messages: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
        messages.push(parsed);
        if (parsed.type === 'ready') {
          ws.send(
            JSON.stringify({
              type: 'start',
              mimeType: 'audio/webm;codecs=opus',
              meta: {
                url: 'https://www.icourse163.org/course/ZJU-199001',
                title: 'MOOC 课程',
                t: 30,
                image: PNG_DATA_URL,
                captions: [{ from: 30, text: '二叉树的遍历' }],
                source: 'extension-ws'
              }
            })
          );
          ws.send(Buffer.from([1, 2, 3]));
          ws.send(Buffer.from([4, 5]));
          ws.send(JSON.stringify({ type: 'end', clientMs: 12 }));
        }
        if (parsed.type === 'saved') resolve();
      });
    });
    ws.close();

    expect(messages.map((message) => message.type)).toEqual(['ready', 'started', 'saved']);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.transport).toBe('websocket');
    expect(Array.from(captures[0]?.audio?.buffer ?? [])).toEqual([1, 2, 3, 4, 5]);
    expect(captures[0]?.payload.captions).toEqual([{ from: 30, text: '二叉树的遍历' }]);
  });

  it('rejects WebSocket upgrades without the token', async () => {
    const { receiver } = await startReceiver();
    const ws = new WebSocket(`ws://127.0.0.1:${receiver.port}/api/ws?token=wrong`);
    const failed = await new Promise<boolean>((resolve) => {
      ws.on('open', () => resolve(false));
      ws.on('error', () => resolve(true));
      ws.on('unexpected-response', () => resolve(true));
    });
    expect(failed).toBe(true);
  });
});

describe('receiver notes write-back contract', () => {
  it('validates a saved task note and keeps the verified pack in the fallback task route', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-receiver-completion-'));
    const vault = new NotesVault(path.join(root, 'vault'));
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const tasks = new TaskStore(store.dbPath);
    const packId = 'a'.repeat(32);
    const otherPack = 'b'.repeat(32);
    const day = '2026-12-26';
    const labels = { subject: 'Synthetic', course: 'Course', lesson: 'Lesson' };
    const task = tasks.createTask({
      ...labels,
      packId,
      day,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      title: labels.lesson
    });
    try {
      const notes = createNotesApi({
        store,
        vaultRoot: vault.root,
        defaultDay: () => day,
        exportRoot: path.join(root, 'export'),
        apiBase: () => 'http://127.0.0.1',
        getTask: (id) => tasks.getTask(id)
      });
      const token = 'fallback-test-token';
      active = await createReceiver({
        token,
        port: 0,
        tasks,
        notes,
        notesVault: vault,
        onCapture: () => ({ cardId: 'unused', anchor: '0:00' })
      });
      const url = `${active.url}/api/tasks/${task.id}`;
      const finish = (body: Record<string, unknown> = {}) =>
        fetch(url, {
          method: 'PATCH',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          signal: AbortSignal.timeout(5_000),
          body: JSON.stringify({ status: 'distilled', ...body })
        });
      const premature = await finish();
      expect(premature.status).toBe(409);
      expect(await premature.json()).toMatchObject({ error: expect.stringContaining('成功写回') });
      const image = {
        ...labels,
        assetPath: 'figure.png',
        buffer: Buffer.from(TINY_PNG_BASE64, 'base64')
      };
      const asset = vault.writeNoteAsset(image);
      expect(asset.ok).toBe(true);
      const write = notes.writeNote({
        ...labels,
        taskId: task.id,
        packId,
        body: `![图](${asset.link})`
      });
      expect(write.ok).toBe(true);
      fs.unlinkSync(path.join(vault.root, asset.path!));
      const missingAsset = await finish({ expectedPackId: packId });
      expect(missingAsset.status).toBe(409);
      expect(await missingAsset.json()).toMatchObject({
        error: expect.stringContaining('资源引用')
      });
      expect(vault.writeNoteAsset(image).ok).toBe(true);
      expect((await finish({ expectedPackId: otherPack })).status).toBe(409);
      expect(tasks.getTask(task.id)?.status).toBe('ready_for_agent');
      const good = await finish({
        expectedPackId: packId,
        packId: otherPack,
        progressLabel: 'Done'
      });
      expect(good.status).toBe(200);
      const completed = await good.json();
      expect(completed).toMatchObject({ task: { packId, status: 'distilled', progress: 100 } });
      const retry = await finish({ expectedPackId: packId, progressLabel: 'Changed' });
      expect(await retry.json()).toEqual(completed);
    } finally {
      await active?.close();
      active = null;
      tasks.close();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('guards /api/notes/* with token + origin and writes finished notes via NotesVault', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-receiver-notes-'));
    const vault = new NotesVault(path.join(tmpRoot, 'vault'));
    vault.init();
    const notes: ReceiverNotesApi = {
      getSession: (day) => ({
        ok: true,
        material: { schema: 'studydesk-material-v1', day: day ?? '2026-12-24', cards: [] }
      }),
      writeNote: (input) => vault.writeNote(input),
      writeAsset: (input) => vault.writeNoteAsset(input),
      listNotes: () => vault.listNotes(),
      exportPack: (input) => ({
        ok: true,
        dir: path.join(tmpRoot, 'exports', `${input.day ?? 'today'} ${input.lesson}`),
        files: ['session.json', 'transcript.md', 'prompt.md'],
        cardCount: 1
      })
    };
    const { receiver } = await startReceiver('notes-token', notes);
    const headers = {
      'content-type': 'application/json',
      'x-studydesk-token': receiver.token
    };
    try {
      const denied = await fetch(`${receiver.url}/api/notes/list`);
      expect(denied.status).toBe(401);

      const badOrigin = await fetch(`${receiver.url}/api/notes/list`, {
        headers: { ...headers, origin: 'https://evil.example' }
      });
      expect(badOrigin.status).toBe(403);

      const emptyList = await fetch(`${receiver.url}/api/notes/list`, { headers });
      expect(emptyList.status).toBe(200);
      expect(await emptyList.json()).toMatchObject({ ok: true, notes: [] });

      const session = await fetch(`${receiver.url}/api/notes/session?day=2026-12-24`, { headers });
      expect(session.status).toBe(200);
      expect(await session.json()).toMatchObject({
        ok: true,
        material: { schema: 'studydesk-material-v1', day: '2026-12-24' }
      });

      const invalid = await fetch(`${receiver.url}/api/notes/write`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ subject: '数据结构', kind: 'preview' })
      });
      expect(invalid.status).toBe(400);

      const writeBody = {
        subject: '数据结构',
        course: '数据结构（第 3 版）',
        lesson: '12.2 二叉树的中序遍历',
        kind: 'preview',
        body: '# 中序遍历 · 预习\n\n## 一页树\n\n内容',
        organizedBy: 'unit-test'
      };
      const written = await fetch(`${receiver.url}/api/notes/write`, {
        method: 'POST',
        headers,
        body: JSON.stringify(writeBody)
      });
      expect(written.status).toBe(200);
      const writeResult = (await written.json()) as { ok: boolean; path: string };
      expect(writeResult.ok).toBe(true);
      expect(writeResult.path).toBe(
        'notes/数据结构/数据结构（第 3 版）/12.2 二叉树的中序遍历-预习.md'
      );
      const raw = fs.readFileSync(path.join(vault.root, ...writeResult.path.split('/')), 'utf8');
      expect(raw).toContain('studydesk: note');
      expect(raw).toContain('organized_by: "unit-test"');
      expect(raw).toContain('## 一页树');

      const duplicate = await fetch(`${receiver.url}/api/notes/write`, {
        method: 'POST',
        headers,
        body: JSON.stringify(writeBody)
      });
      expect(duplicate.status).toBe(409);

      const asset = await fetch(`${receiver.url}/api/notes/asset`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          subject: '数据结构',
          course: '数据结构（第 3 版）',
          assetPath: '12.2 二叉树的中序遍历/遍历示例.png',
          base64: TINY_PNG_BASE64
        })
      });
      expect(asset.status).toBe(200);
      expect(await asset.json()).toMatchObject({
        ok: true,
        link: 'assets/12.2 二叉树的中序遍历/遍历示例.png'
      });

      const duplicateAsset = await fetch(`${receiver.url}/api/notes/asset`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          subject: '数据结构',
          course: '数据结构（第 3 版）',
          assetPath: '12.2 二叉树的中序遍历/遍历示例.png',
          base64: TINY_PNG_BASE64
        })
      });
      expect(duplicateAsset.status).toBe(409);

      const list = await fetch(`${receiver.url}/api/notes/list`, { headers });
      const listResult = (await list.json()) as {
        notes: Array<{ relPath: string; kind: string; title: string }>;
      };
      expect(listResult.notes).toHaveLength(1);
      expect(listResult.notes[0]).toMatchObject({
        kind: 'preview',
        title: '中序遍历 · 预习'
      });

      const exported = await fetch(`${receiver.url}/api/notes/export`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          subject: '数据结构',
          course: '数据结构（第 3 版）',
          lesson: '12.2 二叉树的中序遍历'
        })
      });
      expect(exported.status).toBe(200);
      expect(await exported.json()).toMatchObject({ ok: true, cardCount: 1 });
    } finally {
      await active?.close();
      active = null;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
