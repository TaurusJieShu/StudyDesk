import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PracticeV3Service } from '../../src/plugins/practice/v3/service';
import {
  PRACTICE_V3_DRAFT_CONFLICT_MESSAGE,
  saveAndSubmitPracticeV3Paper
} from '../../src/renderer/src/modules/practice-v3/PracticeV3Root';
import type { PracticeV3Client } from '../../src/renderer/src/modules/practice-v3/client';
import { VaultPublishLock } from '../../src/entities/notes/vaultPublishLock';
import { assertNoPrivatePackageArtifacts as assertNoMacPrivateArtifacts } from '../../scripts/package-mac.mjs';
import {
  assertNoPrivatePayloadArtifacts,
  resolveNpmInvocation,
  runNpmSync
} from '../../scripts/package-win.mjs';

const tempRoots: string[] = [];

function tempRoot(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function writeFile(dir: string, rel: string, content = 'x'): void {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function packageHitPath(rel: string): string {
  const parts = rel.split('/');
  const index = parts.findIndex(
    (part) => part === 'frame-feedback' || /^StudyDesk-frames-.+/i.test(part)
  );
  return index >= 0 ? parts.slice(0, index + 1).join('/') : rel;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('v0.7.9 practice V3 stale draft conflict', () => {
  it('keeps the local old snapshot, never retries with a fresh version, and gives refresh copy', async () => {
    const root = tempRoot('sd-practice-conflict-');
    const service = new PracticeV3Service({
      dbPath: path.join(root, 'store', 'studydesk.db'),
      userDataDir: root,
      now: () => new Date('2026-12-29T08:00:00.000Z')
    });
    try {
      const saved = service.saveQuestions({
        questions: [
          {
            subject: '数学',
            module: '线代',
            chapter: '矩阵',
            topic: '特征值',
            type: 'single',
            stem: '冲突专项唯一题干',
            options: ['甲', '乙'],
            answer: 'A'
          }
        ]
      });
      const questionId = String(saved.items[0]?.id);
      const question = service.getQuestion(questionId);
      expect(question.stem).toBe('冲突专项唯一题干');
      const paper = service.createPaper({
        source: 'custom',
        questionIds: [questionId],
        title: '跨窗冲突卷'
      });
      service.saveDraft(paper.paper.id, {
        expectedDraftVersion: paper.paper.draftVersion,
        items: [{ questionId, userAnswer: 'B' }]
      });

      const saveDraft = vi.fn(
        async (paperId: string, input: { expectedDraftVersion?: number }) => ({
          ok: false as const,
          error: {
            code: 'DRAFT_VERSION_CONFLICT' as const,
            message: 'draft version conflict',
            retryable: true,
            status: 409
          },
          paperId,
          expectedDraftVersion: input.expectedDraftVersion
        })
      );
      const submitPaper = vi.fn(async () => {
        throw new Error('submitPaper must not run after a draft conflict');
      });
      const getPaper = vi.fn();
      const client = { saveDraft, submitPaper } as unknown as Pick<
        PracticeV3Client,
        'saveDraft' | 'submitPaper'
      >;
      const result = await saveAndSubmitPracticeV3Paper(
        client,
        paper.paper.id,
        paper.paper.draftVersion,
        [{ questionId, userAnswer: 'A', tagIds: ['tag_builtin_review'] }]
      );

      expect(result).toMatchObject({
        ok: false,
        conflict: true,
        code: 'DRAFT_VERSION_CONFLICT',
        message: PRACTICE_V3_DRAFT_CONFLICT_MESSAGE
      });
      expect(saveDraft).toHaveBeenCalledTimes(1);
      expect(saveDraft.mock.calls[0]?.[1].expectedDraftVersion).toBe(paper.paper.draftVersion);
      expect(submitPaper).not.toHaveBeenCalled();
      expect(getPaper).not.toHaveBeenCalled();
      const unchanged = service.getPaper(paper.paper.id);
      expect(unchanged.paper.draftVersion).toBe(paper.paper.draftVersion + 1);
      expect(unchanged.items[0]?.userAnswer).toBe('B');
      expect(unchanged.paper.judged).toBe(false);
    } finally {
      service.close();
    }
  });

  it('surfaces a submit-time version conflict without a second save or submit', async () => {
    const saveDraft = vi.fn(async () => ({
      ok: true as const,
      data: { paperId: 'paper', draftVersion: 4 }
    }));
    const submitPaper = vi.fn(async () => ({
      ok: false as const,
      error: {
        code: 'DRAFT_VERSION_CONFLICT' as const,
        message: 'draft version conflict',
        retryable: true,
        status: 409
      }
    }));
    const client = { saveDraft, submitPaper } as unknown as Pick<
      PracticeV3Client,
      'saveDraft' | 'submitPaper'
    >;
    const result = await saveAndSubmitPracticeV3Paper(client, 'paper', 3, []);
    expect(result).toMatchObject({
      ok: false,
      conflict: true,
      message: PRACTICE_V3_DRAFT_CONFLICT_MESSAGE
    });
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(submitPaper).toHaveBeenCalledTimes(1);
  });
});

describe('v0.7.9 packaging private sample and config rejection', () => {
  it.each([
    'resources/StudyDesk-frames-demo/images/frame.png',
    'extension/StudyDesk-frames-demo/samples.jsonl',
    'resources/frame-feedback/images/private.png',
    'extension/frame-feedback/dataset.jsonl',
    'resources/store/studydesk.sqlite',
    'resources/store/studydesk.sqlite-wal',
    'extension/state/studydesk.sqlite-shm',
    'resources/config.yaml',
    'extension/config.yaml'
  ])('macOS staging rejects %s', (rel) => {
    const root = tempRoot('sd-mac-private-');
    writeFile(root, 'resources/start.html');
    writeFile(root, rel);
    expect(() => assertNoMacPrivateArtifacts(root, 'fixture')).toThrow(/拒绝打包/);
    expect(() => assertNoMacPrivateArtifacts(root, 'fixture')).toThrow(packageHitPath(rel));
  });

  it.each([
    'resources/app/StudyDesk-frames-demo/images/frame.png',
    'resources/app/extension/StudyDesk-frames-demo/samples.jsonl',
    'resources/app/resources/frame-feedback/images/private.png',
    'resources/app/extension/frame-feedback/dataset.jsonl',
    'resources/app/resources/store/studydesk.sqlite',
    'resources/app/resources/store/studydesk.sqlite-wal',
    'resources/app/extension/state/studydesk.sqlite-shm',
    'resources/app/resources/config.yaml',
    'resources/app/extension/config.yaml'
  ])('Windows portable staging rejects %s', (rel) => {
    const root = tempRoot('sd-win-private-');
    writeFile(root, rel);
    expect(() => assertNoPrivatePayloadArtifacts(root, 'fixture')).toThrow(/拒绝打包/);
    expect(() => assertNoPrivatePayloadArtifacts(root, 'fixture')).toThrow(packageHitPath(rel));
  });

  it('still rejects sample directories inside node_modules because they are never legitimate', () => {
    const mac = tempRoot('sd-mac-modules-sample-');
    const win = tempRoot('sd-win-modules-sample-');
    writeFile(mac, 'resources/node_modules/frame-feedback/x.png');
    writeFile(win, 'resources/app/node_modules/StudyDesk-frames-x/x.png');
    expect(() => assertNoMacPrivateArtifacts(mac)).toThrow(/frame-feedback/);
    expect(() => assertNoPrivatePayloadArtifacts(win)).toThrow(/StudyDesk-frames-x/);
  });

  it('does not reject legitimate node_modules indexes or normal config-named source files', () => {
    const mac = tempRoot('sd-mac-clean-');
    const win = tempRoot('sd-win-clean-');
    for (const rel of [
      'resources/start.html',
      'resources/skills/video-notes/SKILL.md',
      'node_modules/ws/lib/websocket.js',
      'extension/manifest.json'
    ]) {
      writeFile(mac, rel);
    }
    for (const rel of [
      'resources/app/node_modules/ws/lib/websocket.js',
      'resources/app/node_modules/pkg/config.yaml',
      'resources/app/dist/main/main.js',
      'resources/app/scripts/config.yaml.example',
      'resources/app/extension/manifest.json'
    ]) {
      writeFile(win, rel);
    }
    expect(() => assertNoMacPrivateArtifacts(mac)).not.toThrow();
    expect(() => assertNoPrivatePayloadArtifacts(win)).not.toThrow();
  });
});

describe('v0.7.9 Windows Node 24 npm invocation', () => {
  it('uses process.execPath + npm_execpath inside npm scripts', () => {
    const npmExecPath = path.join(tempRoot('sd-npm-'), 'npm-cli.js');
    fs.writeFileSync(npmExecPath, '');
    vi.stubEnv('npm_execpath', npmExecPath);
    expect(
      resolveNpmInvocation(['run', 'build:main'], {
        platform: 'win32',
        npmExecPath,
        exists: (candidate) => fs.existsSync(candidate)
      })
    ).toEqual({
      command: process.execPath,
      args: [npmExecPath, 'run', 'build:main']
    });
  });

  it('uses a fixed cmd.exe line on Windows outside npm and rejects arbitrary args', () => {
    expect(
      resolveNpmInvocation(['run', 'build:renderer'], {
        platform: 'win32',
        npmExecPath: '',
        exists: () => false
      })
    ).toEqual({
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', 'npm run build:renderer']
    });
    expect(
      resolveNpmInvocation(['run', 'build:renderer'], {
        platform: 'darwin',
        npmExecPath: '',
        exists: () => false
      })
    ).toEqual({ command: 'npm', args: ['run', 'build:renderer'] });
    const source = fs.readFileSync('scripts/package-win.mjs', 'utf8');
    expect(source).toContain('process.env.npm_execpath');
    expect(source).toContain('process.execPath');
    expect(source).toContain("['/d', '/s', '/c'");
    expect(source).not.toContain('spawnSync(npmCommand()');
    expect(() => runNpmSync(['run', 'evil; rm -rf /'])).toThrow(/unexpected npm arguments/);
  });
});

describe('v0.7.9 Windows WCO titlebar clearance', () => {
  it('uses dynamic titlebar-area width and height with a 144px fallback', () => {
    const css = fs.readFileSync('src/renderer/src/styles/app.css', 'utf8');
    expect(css).toMatch(
      /:root\[data-platform='win32'\] \.topbar,[\s\S]*?padding-right:\s*max\(144px, calc\(100vw - env\(titlebar-area-width, calc\(100vw - 144px\)\)\)\)/
    );
    expect(css).toContain('env(titlebar-area-height, var(--topbar-height))');
    expect(css).toContain('height: max(');
    expect(css).toMatch(
      /:root:not\(\[data-platform='win32'\]\):not\(\[data-platform='linux'\]\) \.detached-titlebar\s*\{\s*padding-left: 82px;/
    );
  });
});

describe('v0.7.9 Vault publish lock live-run authority', () => {
  it('releases a fresh residual intent when hasActiveRun explicitly returns false', () => {
    const root = tempRoot('sd-vault-lock-');
    const now = Date.parse('2026-12-29T08:00:00.000Z');
    writeFile(
      root,
      'drafts/publish-intents/task.json',
      JSON.stringify({
        version: 1,
        taskId: 'task',
        relPath: 'notes/a.md',
        draftHash: 'a'.repeat(64),
        createdAt: new Date(now - 10_000).toISOString(),
        updatedAt: new Date(now - 10_000).toISOString()
      })
    );
    const lock = new VaultPublishLock({
      draftsDir: path.join(root, 'drafts'),
      getTaskStatus: () => 'queued',
      hasActiveRun: () => false,
      now: () => now
    });
    expect(lock.inspectPathProtection('notes/a.md')).toEqual({ locked: false, state: 'none' });
    expect(fs.existsSync(path.join(root, 'drafts', 'publish-intents', 'task.json'))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'drafts', 'publish-intents-archive'))).toHaveLength(1);
  });

  it('still blocks queued/preparing TTL fallback without a live probe', () => {
    const root = tempRoot('sd-vault-lock-fallback-');
    const now = Date.parse('2026-12-29T08:00:00.000Z');
    writeFile(
      root,
      'drafts/publish-intents/task.json',
      JSON.stringify({
        version: 1,
        taskId: 'task',
        relPath: 'notes/a.md',
        draftHash: 'a'.repeat(64),
        updatedAt: new Date(now - 10_000).toISOString()
      })
    );
    const lock = new VaultPublishLock({
      draftsDir: path.join(root, 'drafts'),
      getTaskStatus: () => 'preparing',
      now: () => now
    });
    expect(lock.inspectPathProtection('notes/a.md')).toMatchObject({
      locked: true,
      state: 'active_intent',
      reason: '后台正在写入该笔记，请稍候片刻再操作'
    });
  });

  it('keeps a genuine active publish lease blocked even with the same intent', () => {
    const root = tempRoot('sd-vault-lock-active-');
    const now = Date.parse('2026-12-29T08:00:00.000Z');
    writeFile(
      root,
      'drafts/publish-intents/task.json',
      JSON.stringify({
        version: 1,
        taskId: 'task',
        relPath: 'notes/a.md',
        draftHash: 'a'.repeat(64),
        updatedAt: new Date(now - 10_000).toISOString()
      })
    );
    const lock = new VaultPublishLock({
      draftsDir: path.join(root, 'drafts'),
      getTaskStatus: () => 'queued',
      hasActiveRun: () => true,
      now: () => now
    });
    expect(lock.inspectPathProtection('notes/a.md')).toMatchObject({
      locked: true,
      state: 'active_intent',
      canClearStaleLock: false
    });
    expect(() => lock.clearStalePublishLock('notes/a.md')).toThrow(/后台正在写入/);
  });
});

describe('v0.7.9 release guardrails', () => {
  it('pins package.json to the current release version', () => {
    expect(JSON.parse(fs.readFileSync('package.json', 'utf8')).version).toBe('0.7.11');
  });

  it('does not reintroduce automatic conflict-resend code', () => {
    const root = fs.readFileSync('src/renderer/src/modules/practice-v3/PracticeV3Root.tsx', 'utf8');
    expect(root).not.toContain('fresh.data.paper.draftVersion');
    expect(root).toContain('PRACTICE_V3_DRAFT_CONFLICT_MESSAGE');
    expect(root).toContain('刷新试卷');
  });
});
