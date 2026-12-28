import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import {
  callTest,
  closeSourceEditor,
  launchApp,
  openSourceEditor,
  REPO_ROOT,
  startCourseServer,
  waitForSnapshot,
  windowVisibility
} from './helpers';
import { McpStdioClient, type McpToolResult } from './mcpClient';

const FIXTURE = path.join(REPO_ROOT, 'tests/fixtures/single-distill');
const DAY = '2026-12-24';
const CLOCK = '2026-12-24T22:50:00+08:00';
const lessons = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'material.json'), 'utf8')) as Array<{
  key: string;
  lesson: string;
  query: string;
  frames: number[];
  transcript: Array<{ time: number; text: string }>;
}>;

function result<T>(response: McpToolResult): T {
  const payload = JSON.parse(response.content[0]?.text ?? '{}') as T;
  expect(response.isError, JSON.stringify(payload)).not.toBe(true);
  return payload;
}

function startWorkspace(
  fixture: (typeof lessons)[number],
  sourceUrl = `http://127.0.0.1:9/issue-6-${fixture.key}`
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-issue6-'));
  const vaultDir = path.join(root, 'vault');
  const userDataDir = path.join(root, 'user-data');
  const course = '隔离验证课';
  const store = new StudyStore(path.join(userDataDir, 'store'));
  const tasks = new TaskStore(store.dbPath);
  store.init();
  const pack = packIdFor(DAY, course, sourceUrl);
  const task = tasks.createTask({
    kind: 'manual_notes',
    status: 'ready_for_agent',
    subject: '合成样例',
    course,
    title: fixture.lesson,
    lesson: fixture.lesson,
    packId: pack,
    day: DAY,
    sourceUrl,
    durationSeconds: 30,
    frameCount: fixture.frames.length,
    segmentCount: fixture.transcript.length
  });
  fixture.frames.forEach((t, i) => {
    store.saveCard({
      id: `20261224-22500${i}-0000000${i}`,
      day: DAY,
      created: `2026-12-24T22:50:0${i}+08:00`,
      course,
      courseUrl: sourceUrl,
      anchorSeconds: t,
      width: 820,
      height: 440,
      durationSeconds: 30,
      transcript: i === 0 ? fixture.transcript : [],
      transcriptSource: i === 0 ? 'captions' : null,
      transcriptTimeBase: 'course_absolute',
      png: fs.readFileSync(path.join(FIXTURE, `${fixture.key}-${t}.png`))
    });
  });
  tasks.close();
  store.close();
  return { root, vaultDir, userDataDir, task, pack };
}

for (const fixture of lessons) {
  test(`one free-form note per lesson · ${fixture.key}`, async () => {
    test.setTimeout(38_000);
    const combined = fixture.key === 'derivation';
    const courseServer = combined ? await startCourseServer({ muted: true }) : undefined;
    const { root, vaultDir, userDataDir, task, pack } = startWorkspace(fixture, courseServer?.url);
    const evidenceDir = process.env.STUDYDESK_EVIDENCE_DIR;
    try {
      const { app, page } = await launchApp({
        vaultDir,
        userDataDir,
        courseUrl: courseServer?.url,
        env: { STUDYDESK_NOW: CLOCK }
      });
      page.setDefaultTimeout(8_000);
      const client = new McpStdioClient(path.join(REPO_ROOT, 'scripts/mcp.mjs'), {
        STUDYDESK_USER_DATA: userDataDir
      });
      try {
        await waitForSnapshot(app, (snapshot) => snapshot.diagnostics.receiver !== null);
        const resources = await client.requestResult<{ resources: Array<{ uri: string }> }>(
          'resources/list',
          {}
        );
        for (const file of ['SKILL.md', 'references/tools.md', 'references/note-formats.md']) {
          const uri = `studydesk://skills/video-notes/${file}`;
          expect(resources.resources.some((entry) => entry.uri === uri)).toBe(true);
          const loaded = await client.requestResult<{ contents: Array<{ text: string }> }>(
            'resources/read',
            { uri }
          );
          const skill = loaded.contents[0]?.text;
          expect(skill).toBe(
            fs.readFileSync(path.join(REPO_ROOT, 'resources/skills/video-notes', file), 'utf8')
          );
          if (file === 'references/tools.md') {
            expect(skill).toContain('for (const c of result.content)');
            expect(skill).toContain('--read-artifact <artifact.id> <artifact.sha256>');
            expect(skill).toContain('只有退出成功才打开该临时图片');
          }
          console.log(
            `${fixture.key} resources/read ${uri} sha256=${createHash('sha256')
              .update(skill!)
              .digest('hex')}`
          );
        }
        const manifest = result<{ pack: string; state: string }>(
          await client.callTool('get_manifest', { pack })
        );
        expect(manifest.pack).toBe(pack);
        const exported = result<{ dir: string; promptText: string }>(
          await client.callTool('export_material_pack', {
            subject: task.subject,
            course: task.course,
            lesson: task.lesson,
            day: DAY,
            pack_id: pack
          })
        );
        expect(exported.promptText).toContain('studydesk://skills/video-notes/SKILL.md');
        expect(exported.promptText).toContain('写回成功后再调用 mark_task_distilled');
        const session = JSON.parse(
          fs.readFileSync(path.join(exported.dir, 'session.json'), 'utf8')
        );
        expect(session.noteTargets).toEqual({
          note: `notes/${task.subject}/${task.course}/${task.lesson}.md`
        });
        expect(new NotesVault(vaultDir).listNotes()).toHaveLength(0);
        let offset: number | null = 0;
        let cursor: string | undefined;
        const read: string[] = [];
        const pages: number[] = [];
        while (offset !== null) {
          const transcript = result<{
            segments: Array<{ text: string }>;
            segment_refs: Array<{ index: number }>;
            cursor: string;
            next_offset: number | null;
            stale_cursor: boolean;
          }>(await client.callTool('get_transcript', { pack, offset, limit: 2, cursor }));
          expect(transcript.stale_cursor).not.toBe(true);
          expect(transcript.segment_refs.map(({ index }) => index)).toEqual(
            transcript.segments.map((_, i) => offset! + i)
          );
          read.push(...transcript.segments.map(({ text }) => text));
          pages.push(offset);
          cursor = transcript.cursor;
          offset = transcript.next_offset;
        }
        expect(read).toEqual(fixture.transcript.map(({ text }) => text));
        expect(pages).toEqual([0, 2, 4]);

        const frames = await client.callTool('get_frames', {
          pack,
          times: fixture.frames,
          resolution: 'high'
        });
        const metadata = result<{ frames: Array<{ id: string; sampled_t: number }> }>(frames);
        const images = frames.content.filter((item) => item.type === 'image');
        expect(images.map((item) => item.mimeType)).toEqual(['image/jpeg', 'image/jpeg']);
        expect(metadata.frames.map((frame) => frame.sampled_t)).toEqual(fixture.frames);
        console.log(
          `${fixture.key} manifest=${manifest.state}; transcript offsets ${pages.join(',')} → null; native JPEG frames ${fixture.frames.join(',')}; export has one target`
        );
        if (evidenceDir) {
          fs.mkdirSync(evidenceDir, { recursive: true });
          images.forEach((item, i) =>
            fs.writeFileSync(
              path.join(evidenceDir, `${fixture.key}-actual-${fixture.frames[i]}.jpg`),
              Buffer.from(item.data!, 'base64')
            )
          );
          fs.writeFileSync(
            path.join(evidenceDir, `${fixture.key}-actual-transcript.json`),
            JSON.stringify({ pages, transcript: read }, null, 2) + '\n'
          );
        }

        const claim =
          fixture.key === 'concept'
            ? '按 A、B、C 顺序放入后，栈先取 C，队列先取 A。'
            : '宽度分别为 1 和 2，两段梯形面积相加得 13。';
        result(
          await client.callTool('record_evidence', {
            pack,
            claim,
            start: fixture.frames[1],
            assessment: 'visual_supported',
            artifact_ids: [metadata.frames[1]!.id],
            transcript_indices: [3],
            idempotency_key: `issue6-${fixture.key}-main`
          })
        );
        if (fixture.key === 'derivation') {
          result(
            await client.callTool('report_issue', {
              pack,
              start: 17,
              end: 29,
              category: 'visual',
              summary: '加练习的右端高度无法核对',
              details: '样本画面上数值被遮挡，转录听起来像 9。',
              transcript_indices: [4],
              artifact_ids: [metadata.frames[1]!.id]
            })
          );
        }

        const blocked = await client.callTool('mark_task_distilled', { taskId: task.id });
        expect(blocked.isError).toBe(true);
        let body = fs.readFileSync(path.join(FIXTURE, `${fixture.key}.md`), 'utf8');
        const lastLine = '综合回归验收末行。';
        if (combined) {
          const frame = result<{ link: string }>(
            await client.callTool('write_note_asset', {
              subject: task.subject,
              course: task.course,
              assetPath: 'trapezoid.jpg',
              base64: images[1]!.data
            })
          );
          body += [
            '',
            '回看 [0:17]，第二段宽度为 $3-1=2$。',
            '',
            '![梯形板书](' + frame.link + ')',
            '',
            ...Array.from(
              { length: 65 },
              (_, index) => '第 ' + (index + 1) + ' 段练习：使用各区间自己的宽度。\n'
            ),
            lastLine
          ].join('\n');
        }
        const input = {
          taskId: task.id,
          packId: pack,
          subject: task.subject,
          course: task.course,
          lesson: task.lesson,
          body
        };
        const saved = result<{ ok: boolean; path: string }>(
          await client.callTool('write_note', input)
        );
        expect(saved.path).toBe(`notes/${task.subject}/${task.course}/${task.lesson}.md`);
        const notePath = path.join(vaultDir, saved.path);
        const firstBytes = fs.readFileSync(notePath);
        expect(firstBytes.toString()).toContain(body.trim());

        const retry = result<{ path: string; reused: boolean }>(
          await client.callTool('write_note', input)
        );
        expect(retry).toMatchObject({ path: saved.path, reused: true });
        const conflict = await client.callTool('write_note', {
          ...input,
          lesson: '改名重试',
          body: '不同的正文。'
        });
        expect(conflict.structuredContent).toMatchObject({
          conflict: true,
          existingRelPath: saved.path
        });
        expect(fs.readFileSync(notePath)).toEqual(firstBytes);

        result(await client.callTool('mark_task_distilled', { taskId: task.id, packId: pack }));
        result(await client.callTool('mark_task_distilled', { packId: pack }));
        const state = await waitForSnapshot(
          app,
          (value) =>
            value.state.tasks.some(
              (entry) => entry.id === task.id && entry.status === 'distilled'
            ) && value.state.notes.some((entry) => entry.relPath === saved.path)
        );
        expect(state.state.notes).toHaveLength(1);
        const listed = result<{ notes: Array<{ relPath: string; kind: string }> }>(
          await client.callTool('list_notes')
        );
        expect(listed.notes).toHaveLength(1);
        expect(listed.notes[0]).toMatchObject({ relPath: saved.path, kind: 'other' });

        await expect
          .poll(
            async () => {
              const found = result<{ hits: Array<{ kind: string; sourcePath: string }> }>(
                await client.callTool('search_knowledge_base', { query: fixture.query, limit: 20 })
              );
              return found.hits.some(
                (hit) => hit.kind === 'vault_note' && hit.sourcePath.endsWith(saved.path)
              );
            },
            { timeout: 8_000 }
          )
          .toBe(true);
        await page.getByTestId('nav-vault').click();
        await page.getByTestId('vault-search-input').fill(fixture.query);
        const card = page.locator('.vault-note-card');
        await expect(card).toHaveCount(1);
        await card.click();
        const reader = page.getByTestId('vault-reader');
        await expect(reader).toContainText(fixture.query);
        if (combined) {
          expect((await windowVisibility(app)).every((win) => !win.visible)).toBe(true);
          await expect(reader.getByRole('table').getByRole('row')).toHaveCount(3);
          await expect(reader.getByRole('cell', { name: '10', exact: true })).toBeVisible();
          await expect(reader.locator('.katex')).toHaveCount(1);
          await expect(reader.getByRole('img', { name: '梯形板书' })).toHaveAttribute(
            'src',
            /^data:image\/jpeg/
          );
          await expect(reader.locator('.md-time-anchor')).toHaveText('0:17 ↗');
          if (process.platform === 'darwin') {
            await app.evaluate(() => {
              const cp = process.getBuiltinModule('node:child_process')!;
              const original = cp.execFile;
              cp.execFile = ((
                file: string,
                args: string[],
                options: { timeout: number },
                callback: (error: Error | null, stdout: string, stderr: string) => void
              ) => {
                if (file !== '/usr/bin/open') return original(file, args, options, callback);
                Object.assign(globalThis, { revealedNote: args });
                callback(null, '', '');
              }) as typeof cp.execFile;
            });
            await reader.getByTestId('vault-reader-reveal').click();
            await expect
              .poll(() => app.evaluate(() => Reflect.get(globalThis, 'revealedNote')))
              .toEqual(['-R', fs.realpathSync(notePath)]);
          }
          await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()[0]?.setContentSize(820, 560)
          );
          await page.evaluate(() => window.studydesk.adjustZoom?.({ target: 'ui', action: 1.35 }));
          const noteBody = reader.getByRole('region', { name: '笔记正文' });
          await noteBody.focus();
          await noteBody.press('End');
          await expect(noteBody.getByText(lastLine)).toBeInViewport();
          if (evidenceDir) {
            await page.screenshot({
              path: path.join(evidenceDir, 'combined-narrow-last-line.png')
            });
          }
        }
        console.log(
          `${fixture.key} saved one note; identical retry reused it; conflict preserved bytes; task completed; keyword found in MCP and Vault reader`
        );
        if (evidenceDir) {
          await page.screenshot({
            path: path.join(evidenceDir, `${fixture.key}-vault-reader.png`),
            animations: 'disabled',
            style: '.vault-path-meta { visibility: hidden !important }'
          });
        }
        if (courseServer) {
          await page.keyboard.press('Escape');
          await page.getByTestId('nav-workbench').click();
          const editor = await openSourceEditor(page);
          await editor.fill(body.replace(/!\[梯形板书\]\([^\n]+\)/, ''));
          await closeSourceEditor(page);
          const preview = page.locator('.live-md-blocks');
          await expect(preview.getByRole('table')).toContainText('平均高度');
          await callTest(app, 'seek', 3);
          await preview.getByRole('button', { name: '0:17 ↗' }).click();
          await waitForSnapshot(
            app,
            (snapshot) => Math.abs(snapshot.state.playback.currentTime - 17) < 1
          );
        }
      } finally {
        client.close();
        await app.close();
      }
    } finally {
      await courseServer?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('legacy pair remains readable and failed writes never complete a task', async () => {
  const { root, vaultDir, userDataDir, task } = startWorkspace(lessons[0]!);
  const vault = new NotesVault(vaultDir);
  const labels = { subject: task.subject, course: task.course, lesson: task.lesson };
  const previous = new Map<string, Buffer>();
  const asset = vault.writeNoteAsset({
    subject: task.subject,
    course: task.course,
    assetPath: 'legacy/diagram.png',
    buffer: fs.readFileSync(path.join(FIXTURE, 'concept-4.png'))
  });
  expect(asset.ok).toBe(true);
  const assetPath = path.join(vaultDir, asset.path!);
  previous.set(assetPath, fs.readFileSync(assetPath));
  for (const kind of ['preview', 'review'] as const) {
    const illustration =
      kind === 'review'
        ? `

![历史插图](${asset.link})`
        : '';
    const written = vault.writeNote({ ...labels, kind, body: `历史文稿 ${kind}${illustration}` });
    expect(written.ok).toBe(true);
    const notePath = path.join(vaultDir, written.path!);
    previous.set(notePath, fs.readFileSync(notePath));
  }
  const target = path.join(
    vaultDir,
    vault.noteRelPath(task.subject, task.course, task.lesson, 'other')
  );
  try {
    const { app, page } = await launchApp({ vaultDir, userDataDir, env: { STUDYDESK_NOW: CLOCK } });
    page.setDefaultTimeout(8_000);
    const client = new McpStdioClient(path.join(REPO_ROOT, 'scripts/mcp.mjs'), {
      STUDYDESK_USER_DATA: userDataDir
    });
    try {
      await waitForSnapshot(app, (snapshot) => snapshot.diagnostics.receiver !== null);
      const request = { ...labels, taskId: task.id };
      for (const body of ['  \n ', '---\ntitle: 只有元数据\n---\n', '<!-- 只有评论 -->']) {
        expect((await client.callTool('write_note', { ...request, body })).isError).toBe(true);
      }
      const missingAsset = await client.callTool('write_note', {
        ...request,
        body: '![需要核对的图](assets/absent.png)'
      });
      expect(missingAsset.structuredContent).toMatchObject({
        lint: { errors: [{ code: 'asset.missing' }] }
      });
      fs.mkdirSync(target);
      expect(
        (await client.callTool('write_note', { ...request, body: '一个真的写入失败。' })).isError
      ).toBe(true);
      expect((await client.callTool('mark_task_distilled', { taskId: task.id })).isError).toBe(
        true
      );
      await page.getByTestId('nav-tasks').click();
      await page.getByRole('button', { name: '标为已完成' }).click();
      await expect(
        page.getByText('请先为这个任务成功写回一篇非空的蒸馏笔记，再标为已完成')
      ).toBeVisible();
      await waitForSnapshot(app, (state) =>
        state.state.tasks.some(
          (entry) => entry.id === task.id && entry.status === 'ready_for_agent'
        )
      );
      for (const [notePath, bytes] of previous) expect(fs.readFileSync(notePath)).toEqual(bytes);
      await page.getByTestId('nav-vault').click();
      await expect(page.locator('.vault-note-card')).toHaveCount(2);
      await page.locator('.vault-note-card').filter({ hasText: '预习' }).click();
      await expect(page.getByTestId('vault-reader')).toContainText('历史文稿 preview');
      await page.keyboard.press('Escape');
      await page.locator('.vault-note-card').filter({ hasText: '复习' }).click();
      const legacyReader = page.getByTestId('vault-reader');
      await expect(legacyReader).toContainText('历史文稿 review');
      await expect(legacyReader.getByRole('img', { name: '历史插图' })).toBeVisible();
      fs.rmdirSync(target);
      result(await client.callTool('write_note', { ...request, body: '路径恢复后成功写入。' }));
      result(await client.callTool('mark_task_distilled', { taskId: task.id }));
      expect(vault.listNotes()).toHaveLength(3);
      for (const [notePath, bytes] of previous) expect(fs.readFileSync(notePath)).toEqual(bytes);
      console.log(
        'Legacy pair and referenced asset stayed byte-identical; empty, broken-link and filesystem writes were blocked; successful retry published one note.'
      );
    } finally {
      client.close();
      await app.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an existing private AI draft publishes once after desktop review', async () => {
  const { root, vaultDir, userDataDir, task } = startWorkspace(lessons[0]!);
  const draftsDir = path.join(userDataDir, 'store', 'drafts');
  const draftPath = path.join(draftsDir, `${task.id}.md`);
  const draft = '撤销操作优先撤销最近的一次动作。\n';
  const model = createServer((request, response) => {
    request.resume();
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: draft } }] }));
  });
  try {
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const address = model.address();
    if (!address || typeof address === 'string') throw new Error('fixture model failed to bind');
    fs.mkdirSync(draftsDir, { recursive: true });
    fs.writeFileSync(draftPath, draft);
    const tasks = new TaskStore(path.join(userDataDir, 'store', 'studydesk.db'));
    tasks.updateTask({
      id: task.id,
      aiDraftPath: draftPath,
      aiDraftModel: 'isolated-legacy-draft'
    });
    tasks.close();
    const { app, page } = await launchApp({ vaultDir, userDataDir, env: { STUDYDESK_NOW: CLOCK } });
    page.setDefaultTimeout(8_000);
    try {
      await page.getByTestId('nav-tasks').click();
      await page.getByTestId('btn-review-ai-draft').click();
      const reviewer = page.getByTestId('ai-draft-review-drawer');
      await expect(reviewer).toContainText(draft.trim());
      const vault = new NotesVault(vaultDir);
      expect(vault.listNotes()).toHaveLength(0);
      await expect(reviewer).toContainText('历史草稿仅供查阅');
      await expect(reviewer.getByTestId('btn-publish-ai-draft')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(reviewer).toBeHidden();
      const configured = await page.evaluate(
        (baseUrl) =>
          window.studydesk.updateSettings({
            llm: { enabled: true, baseUrl, apiKey: 'local-fixture', model: 'fixture-draft' }
          }),
        `http://127.0.0.1:${address.port}/v1`
      );
      expect(configured.ok).toBe(true);
      const confirmed = await page.evaluate((id) => window.studydesk.generateAiDraft(id), task.id);
      expect(confirmed.ok, confirmed.error).toBe(true);
      expect(confirmed.draftId).toBeTruthy();
      expect(confirmed.draftPath).not.toBe(draftPath);
      await page.getByTestId('btn-review-ai-draft').click();
      await expect(reviewer).toContainText(draft.trim());
      expect(vault.listNotes()).toHaveLength(0);
      await reviewer.getByTestId('btn-publish-ai-draft').click();
      await expect(reviewer).toBeHidden();
      await page.getByTestId('btn-review-ai-draft').click();
      await reviewer.getByTestId('btn-publish-ai-draft').click();
      await expect(reviewer).toBeHidden();
      const [note] = vault.listNotes();
      expect(vault.listNotes()).toHaveLength(1);
      expect(note?.relPath).toBe(`notes/${task.subject}/${task.course}/${task.lesson}.md`);
      expect(fs.readFileSync(path.join(vaultDir, note!.relPath), 'utf8')).toContain(draft.trim());
      expect(fs.readFileSync(draftPath, 'utf8')).toBe(draft);
      await page.getByRole('button', { name: '标为已完成' }).click();
      await waitForSnapshot(app, (state) =>
        state.state.tasks.some((entry) => entry.id === task.id && entry.status === 'distilled')
      );
      console.log(
        'Existing private AI draft survived review, identical publish retry and desktop completion.'
      );
    } finally {
      await app.close();
    }
  } finally {
    await new Promise<void>((resolve) => model.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
