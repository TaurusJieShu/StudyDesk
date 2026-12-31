import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExportAssetBudgetError,
  prepareMarkdownExport,
  preparePdfExport
} from '../../src/entities/notes/noteExportAssets';
import { exportVaultDocument } from '../../src/main/noteExport';
import { decodePrintImageWarning } from '../../src/main/notePdfPrinter';
import {
  OpenAiApiTranscriber,
  resetOpenAiResponseFormatCache,
  shouldFallbackOpenAiResponseFormat
} from '../../src/main/transcriber';
import { registerVaultWorkspaceIpc } from '../../src/main/vaultWorkspaceIpc';
import { MEDIA_IDENTITY_FN } from '../../src/plugins/web-capture';
import { computeNativeViewSafeArea } from '../../src/renderer/src/features/studyDesk/nativeViewSafeArea';
import { encodePrintImageWarning, waitForPrintReadiness } from '../../src/renderer/src/notePrint';
import { ToastStack, selectCompactToast, type ToastItem } from '../../src/renderer/src/ui/ToastStack';
import { EXPORT_ASSETS_MAX_BYTES, EXPORT_ASSETS_MAX_COUNT } from '../../src/shared/assetBudgets';
import { normalizeMediaIdentity } from '../../src/shared/mediaIdentity';
import { VAULT_WORKSPACE_IPC } from '../../src/shared/vaultWorkspace';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM helper script has no TypeScript declarations.
import { computeBuildInfo, computeSourceTreeDigest } from '../../scripts/build-info.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM helper script has no TypeScript declarations.
import { validateWindowsReleaseWorkflow } from '../../scripts/release-lib.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM helper script has no TypeScript declarations.
import { decorateAppStatus } from '../../scripts/video-mcp-tools.mjs';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TRUNCATED_PNG = VALID_PNG.subarray(0, 16);

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetOpenAiResponseFormatCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

class DomNode {
  tagName: string;
  className = '';
  id = '';
  attrs: Record<string, string> = {};
  textContent = '';
  children: DomNode[] = [];
  parentElement: DomNode | null = null;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };

  constructor(
    tagName: string,
    opts?: {
      className?: string;
      id?: string;
      attrs?: Record<string, string>;
      textContent?: string;
      rect?: Rect;
    }
  ) {
    this.tagName = tagName.toUpperCase();
    if (opts?.className) this.className = opts.className;
    if (opts?.id) this.id = opts.id;
    if (opts?.attrs) this.attrs = { ...opts.attrs };
    if (opts?.textContent) this.textContent = opts.textContent;
    const r = opts?.rect ?? { left: 0, top: 0, width: 0, height: 0 };
    this.rect = {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      right: r.left + r.width,
      bottom: r.top + r.height
    };
  }

  append(child: DomNode): DomNode {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || null;
    if (name === 'id') return this.id || null;
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  querySelectorAll(selector: string): DomNode[] {
    const parts = selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const out: DomNode[] = [];
    const visit = (node: DomNode) => {
      for (const child of node.children) {
        if (parts.some((part) => matchesSimpleSelector(child, part)) && !out.includes(child)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): DomNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: DomNode, selector: string): boolean {
  const match = /^([a-zA-Z0-9*]+)?(.*)$/.exec(selector.trim());
  if (!match) return false;
  const tag = match[1] ?? '';
  const attrs = match[2] ?? '';
  if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
  if (!attrs) return Boolean(tag);
  const re = /\[([^\]=*~^|]+)(?:(\*?=)"([^"]*)")?\]/g;
  let found = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrs))) {
    found = true;
    const actual = el.getAttribute(m[1]!.trim());
    if (actual === null) return false;
    if (m[2] === '=' && actual !== m[3]) return false;
    if (m[2] === '*=' && !actual.includes(m[3] ?? '')) return false;
  }
  return found;
}

class DomDoc extends DomNode {
  title: string;
  body: DomNode;
  documentElement: DomNode;
  constructor(title = '') {
    super('#document');
    this.title = title;
    this.documentElement = this.append(new DomNode('HTML'));
    this.body = this.documentElement.append(new DomNode('BODY'));
  }
}

function runIdentityProbe(doc: DomDoc, href: string, video: DomNode | null) {
  const win = { location: { href }, innerWidth: 1440, innerHeight: 900 };
  const fn = new Function(
    'document',
    'window',
    `${MEDIA_IDENTITY_FN}; return __sdMediaIdentity;`
  )(doc, win) as (v: DomNode | null) => Record<string, unknown>;
  return fn(video);
}

function makeWavFile(filePath: string, durationSeconds: number): string {
  const sampleRate = 16_000;
  const bytesPerSample = 2;
  const dataBytes = Math.round(durationSeconds * sampleRate * bytesPerSample);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * bytesPerSample, 28);
  header.writeUInt16LE(bytesPerSample, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  fs.writeFileSync(filePath, Buffer.concat([header, Buffer.alloc(dataBytes)]));
  return filePath;
}

describe('P1-09: export refuses overwriting source note (direct path & parent symlink alias)', () => {
  it('blocks direct overwrite, extension-completed overwrite, and parent symlink alias with zero byte changes', async () => {
    const vaultRoot = makeTmpDir('sd-p109-vault-');
    const notesDir = path.join(vaultRoot, 'notes');
    fs.mkdirSync(path.join(notesDir, 'assets'), { recursive: true });
    const notePath = path.join(notesDir, 'lesson.md');
    const originalContent =
      '---\nstudydesk: true\ndistill_task_id: task_keep\ntitle: 源笔记\n---\n\n# 源笔记\n\n![图](assets/pic.png)\n';
    fs.writeFileSync(notePath, originalContent, 'utf8');
    fs.writeFileSync(path.join(notesDir, 'assets', 'pic.png'), VALID_PNG);
    const originalBytes = fs.readFileSync(notePath);

    // 1. Direct path overwrite via Markdown export.
    const directRes = await exportVaultDocument(
      { relPath: 'notes/lesson.md', format: 'markdown', targetPath: notePath },
      { getVaultRoot: () => vaultRoot, silent: true }
    );
    expect(directRes.ok).toBe(false);
    if (!directRes.ok) {
      expect(directRes.code).toBe('invalid_path');
      expect(directRes.error).toContain('源笔记');
    }
    expect(fs.readFileSync(notePath).equals(originalBytes)).toBe(true);
    expect(fs.existsSync(path.join(notesDir, 'lesson.assets'))).toBe(false);

    // 2. Parent directory symlink alias pointing back to notesDir, without extension.
    const aliasParent = makeTmpDir('sd-p109-alias-');
    const symlinkNotes = path.join(aliasParent, 'notes-link');
    fs.symlinkSync(notesDir, symlinkNotes, 'dir');
    const confirmSpy = vi.fn(async () => true);
    const aliasRes = await exportVaultDocument(
      { relPath: 'notes/lesson.md', format: 'markdown' },
      {
        getVaultRoot: () => vaultRoot,
        silent: false,
        showSaveDialog: async () => ({
          canceled: false,
          filePath: path.join(symlinkNotes, 'lesson')
        }),
        confirmOverwrite: confirmSpy
      }
    );
    expect(aliasRes.ok).toBe(false);
    if (!aliasRes.ok) {
      expect(aliasRes.code).toBe('invalid_path');
      expect(aliasRes.error).toContain('源笔记');
    }
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(notePath).equals(originalBytes)).toBe(true);
    expect(fs.existsSync(path.join(notesDir, 'lesson.assets'))).toBe(false);

    // 3. Direct symlink file pointing to source note (PDF format as well).
    const fileLinkPath = path.join(aliasParent, 'alias.pdf');
    fs.symlinkSync(notePath, fileLinkPath);
    const pdfRes = await exportVaultDocument(
      { relPath: 'notes/lesson.md', format: 'pdf', targetPath: fileLinkPath },
      {
        getVaultRoot: () => vaultRoot,
        silent: true,
        printPdf: async () => Buffer.from('%PDF-1.4\n')
      }
    );
    expect(pdfRes.ok).toBe(false);
    if (!pdfRes.ok) {
      expect(pdfRes.code).toBe('invalid_path');
    }
    expect(fs.readFileSync(notePath).equals(originalBytes)).toBe(true);
  });

  it('asks confirmation when appending extension changes target to an existing non-source file', async () => {
    const vaultRoot = makeTmpDir('sd-p109-confirm-vault-');
    const outDir = makeTmpDir('sd-p109-confirm-out-');
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'src.md'), '# 导出源\n\n正文。\n', 'utf8');
    const existingTarget = path.join(outDir, 'existing.md');
    fs.writeFileSync(existingTarget, '保留原内容', 'utf8');

    const confirmSpy = vi.fn(async () => false);
    const res = await exportVaultDocument(
      { relPath: 'notes/src.md', format: 'markdown' },
      {
        getVaultRoot: () => vaultRoot,
        silent: false,
        showSaveDialog: async () => ({
          canceled: false,
          filePath: path.join(outDir, 'existing')
        }),
        confirmOverwrite: confirmSpy
      }
    );
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ ok: true, canceled: true });
    expect(fs.readFileSync(existingTarget, 'utf8')).toBe('保留原内容');
  });

  it('strips renderer-supplied targetPath in registerVaultWorkspaceIpc outside silent mode', async () => {
    const vaultRoot = makeTmpDir('sd-p109-ipc-vault-');
    const outDir = makeTmpDir('sd-p109-ipc-out-');
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'n.md'), '# IPC Note\n', 'utf8');

    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    registerVaultWorkspaceIpc(
      {
        handle: (channel, listener) => {
          handlers.set(channel, listener);
        }
      },
      {
        getVaultRoot: () => vaultRoot,
        workspace: {} as never,
        isTrustedSender: () => true,
        onChanged: () => undefined
      }
    );
    const exportHandler = handlers.get(VAULT_WORKSPACE_IPC.ExportDocument)!;
    const prevSilent = process.env.STUDYDESK_E2E_SILENT;
    delete process.env.STUDYDESK_E2E_SILENT;
    try {
      const targetPath = path.join(outDir, 'should-not-write.md');
      const res = (await exportHandler(
        { sender: {}, senderFrame: {} },
        { relPath: 'notes/n.md', format: 'markdown', targetPath }
      )) as { ok: boolean };
      expect(res.ok).toBe(false);
      expect(fs.existsSync(targetPath)).toBe(false);
    } finally {
      if (prevSilent !== undefined) process.env.STUDYDESK_E2E_SILENT = prevSilent;
    }
  });
});

describe('P1-10: export assets dir rejects symlink / non-empty dir and leaves external dir untouched', () => {
  it('refuses pre-existing symlink assets dir pointing to an external directory with zero writes outside', async () => {
    const vaultRoot = makeTmpDir('sd-p110-vault-');
    const outDir = makeTmpDir('sd-p110-out-');
    const externalDir = makeTmpDir('sd-p110-ext-');
    fs.mkdirSync(path.join(vaultRoot, 'notes', 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultRoot, 'notes', 'deck.md'),
      '# 含图\n\n![图](assets/pic.png)\n',
      'utf8'
    );
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'assets', 'pic.png'), VALID_PNG);
    fs.symlinkSync(externalDir, path.join(outDir, 'deck.assets'), 'dir');

    const res = await exportVaultDocument(
      { relPath: 'notes/deck.md', format: 'markdown', targetPath: path.join(outDir, 'deck.md') },
      { getVaultRoot: () => vaultRoot, silent: true }
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('invalid_path');
      expect(res.error).toContain('符号链接');
    }
    expect(fs.readdirSync(externalDir)).toEqual([]);
    expect(fs.existsSync(path.join(outDir, 'deck.md'))).toBe(false);
  });

  it('refuses overwriting an existing non-empty real assets directory', async () => {
    const vaultRoot = makeTmpDir('sd-p110-nonempty-vault-');
    const outDir = makeTmpDir('sd-p110-nonempty-out-');
    fs.mkdirSync(path.join(vaultRoot, 'notes', 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultRoot, 'notes', 'deck.md'),
      '# 含图\n\n![图](assets/pic.png)\n',
      'utf8'
    );
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'assets', 'pic.png'), VALID_PNG);
    const existingAssets = path.join(outDir, 'deck.assets');
    fs.mkdirSync(existingAssets, { recursive: true });
    fs.writeFileSync(path.join(existingAssets, 'keep.txt'), 'do-not-clobber', 'utf8');

    const res = await exportVaultDocument(
      { relPath: 'notes/deck.md', format: 'markdown', targetPath: path.join(outDir, 'deck.md') },
      { getVaultRoot: () => vaultRoot, silent: true }
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('invalid_path');
      expect(res.error).toContain('非空');
    }
    expect(fs.readdirSync(existingAssets)).toEqual(['keep.txt']);
    expect(fs.existsSync(path.join(outDir, 'deck.md'))).toBe(false);
  });

  it('commits cleanly via exclusive temp directory when target assets dir is absent or empty', async () => {
    const vaultRoot = makeTmpDir('sd-p110-ok-vault-');
    const outDir = makeTmpDir('sd-p110-ok-out-');
    fs.mkdirSync(path.join(vaultRoot, 'notes', 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultRoot, 'notes', 'deck.md'),
      '# 含图\n\n![图](assets/pic.png)\n',
      'utf8'
    );
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'assets', 'pic.png'), VALID_PNG);
    fs.mkdirSync(path.join(outDir, 'deck.assets'), { recursive: true });

    const res = await exportVaultDocument(
      { relPath: 'notes/deck.md', format: 'markdown', targetPath: path.join(outDir, 'deck.md') },
      { getVaultRoot: () => vaultRoot, silent: true }
    );
    expect(res.ok).toBe(true);
    if (res.ok && !res.canceled) {
      expect(res.assetCount).toBe(1);
      expect(fs.readdirSync(res.assetsDir!).length).toBe(1);
      expect(
        fs.readdirSync(outDir).some((name) => name.startsWith('.tmp-export-assets-'))
      ).toBe(false);
    }
  });
});

describe('P2-07: OpenAI ASR stops immediately on structured language error without downgrading', () => {
  it('returns false for exact JSON error.param=language and detail[].loc=[body,language], and sends only 1 POST', async () => {
    const exactLanguagePayload = JSON.stringify({
      error: { message: "Unsupported value: 'xx'", param: 'language' }
    });
    expect(shouldFallbackOpenAiResponseFormat(400, exactLanguagePayload, 'verbose_json')).toBe(
      false
    );
    expect(
      shouldFallbackOpenAiResponseFormat(
        422,
        JSON.stringify({
          detail: [{ loc: ['body', 'language'], msg: "Unsupported value: 'xx'" }]
        }),
        'verbose_json'
      )
    ).toBe(false);
    expect(
      shouldFallbackOpenAiResponseFormat(
        400,
        JSON.stringify({ error: { message: "Unsupported value: 'foo'", param: 'model' } }),
        'verbose_json'
      )
    ).toBe(false);
    expect(
      shouldFallbackOpenAiResponseFormat(
        400,
        JSON.stringify({
          error: { message: "Unsupported value: 'verbose_json'", param: 'response_format' }
        }),
        'verbose_json'
      )
    ).toBe(true);
    expect(
      shouldFallbackOpenAiResponseFormat(
        422,
        JSON.stringify({ detail: [{ loc: ['body', 'response_format'], msg: 'unsupported' }] }),
        'verbose_json'
      )
    ).toBe(true);

    const tmp = makeTmpDir('sd-p207-');
    const wavPath = makeWavFile(path.join(tmp, 'sample.wav'), 1);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(exactLanguagePayload, {
        status: 400,
        headers: { 'content-type': 'application/json' }
      })
    );
    const transcriber = new OpenAiApiTranscriber(() => ({
      enabled: true,
      baseUrl: 'http://127.0.0.1:28123/v1',
      apiKey: 'sk-test-only',
      model: 'whisper-1',
      language: 'xx'
    }));
    const result = await transcriber.transcribe(wavPath);
    expect(result.ok).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    if (!result.ok) {
      expect(result.attempts).toHaveLength(1);
      expect(result.attempts?.[0]?.format).toBe('verbose_json');
    }
  });
});

describe('P2-08: deterministic no-git source tree digest, workflow public channel, and incomplete build_match=null', () => {
  it('distinguishes different Git-less source trees of the same version and stays reproducible across dirs', () => {
    const treeA1 = makeTmpDir('sd-p208-a1-');
    const treeA2 = makeTmpDir('sd-p208-a2-');
    const treeB = makeTmpDir('sd-p208-b-');

    for (const dir of [treeA1, treeA2, treeB]) {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.7.10' }));
    }
    fs.writeFileSync(path.join(treeA1, 'src', 'main.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(treeA2, 'src', 'main.ts'), 'export const v = 1;\n');
    // Ignored runtime artifacts must not perturb digest.
    fs.mkdirSync(path.join(treeA2, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(treeA2, 'dist', 'build-info.json'), '{"ignored":true}');
    fs.writeFileSync(path.join(treeB, 'src', 'main.ts'), 'export const v = 2;\n');

    const digestA1 = computeSourceTreeDigest(treeA1);
    const digestA2 = computeSourceTreeDigest(treeA2);
    const digestB = computeSourceTreeDigest(treeB);
    expect(digestA1).toMatch(/^[0-9a-f]{8}$/);
    expect(digestA1).toBe(digestA2);
    expect(digestB).not.toBe(digestA1);

    const buildA1 = computeBuildInfo({ repoRoot: treeA1, env: {}, channel: 'public' });
    const buildA2 = computeBuildInfo({ repoRoot: treeA2, env: {}, channel: 'public' });
    const buildB = computeBuildInfo({ repoRoot: treeB, env: {}, channel: 'public' });
    expect(buildA1.gitCommit).toBe(digestA1);
    expect(buildA1.buildId).toBe(buildA2.buildId);
    expect(buildB.buildId).not.toBe(buildA1.buildId);
    expect(buildA1.buildId).not.toContain('unknown');

    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, '.github', 'workflows', 'build-windows.yml'),
      'utf8'
    );
    expect(workflow).toContain("STUDYDESK_BUILD_CHANNEL: 'public'");
    expect(validateWindowsReleaseWorkflow(workflow)).toEqual([]);
  });

  it('returns build_match=null when either fingerprint is incomplete (unknown commit or .unknown buildId)', () => {
    const unknownBuild = computeBuildInfo({
      repoRoot: makeTmpDir('sd-p208-empty-'),
      env: {},
      version: '0.7.10',
      channel: 'public',
      buildNumber: 1
    });
    expect(unknownBuild.gitCommit).toBe('unknown');
    expect(unknownBuild.buildId).toBe('0.7.10+public.1.unknown');

    const knownBuild = computeBuildInfo({
      version: '0.7.10',
      channel: 'public',
      buildNumber: 1,
      gitCommit: '1234abcd'
    });
    const basePayload = {
      ok: true,
      app_version: '0.7.10',
      protocol: 'studydesk-receiver-v1',
      video_api: 1,
      capabilities: []
    };

    expect(
      decorateAppStatus({ ...basePayload, build: unknownBuild }, '0.7.10', unknownBuild).build_match
    ).toBeNull();
    expect(
      decorateAppStatus({ ...basePayload, build: unknownBuild }, '0.7.10', knownBuild).build_match
    ).toBeNull();
    expect(
      decorateAppStatus({ ...basePayload, build: knownBuild }, '0.7.10', unknownBuild).build_match
    ).toBeNull();
    expect(
      decorateAppStatus({ ...basePayload, build: knownBuild }, '0.7.10', knownBuild).build_match
    ).toBe(true);
  });
});

describe('P2-09: Douyin SPA parent-card foreign ID marks identityConflict and blocks stale document.title', () => {
  const DETAIL_URL = 'https://www.douyin.com/video/7723875293237204451';

  it('detects conflict when video itself has no ID but nearest unique owning parent card holds foreign data-e2e-vid', () => {
    const doc = new DomDoc('上一条视频标题 - 抖音');
    const staleCard = doc.body.append(
      new DomNode('DIV', {
        className: 'player-card',
        attrs: { 'data-e2e-vid': '1111111111111111111' }
      })
    );
    const video = staleCard.append(
      new DomNode('VIDEO', { rect: { left: 60, top: 80, width: 840, height: 480 } })
    );
    staleCard.append(
      new DomNode('DIV', {
        attrs: { 'data-e2e': 'video-desc' },
        textContent: '上一条视频标题',
        rect: { left: 60, top: 580, width: 720, height: 40 }
      })
    );

    const raw = runIdentityProbe(doc, DETAIL_URL, video);
    expect(raw.observedDomVideoId).toBe('1111111111111111111');
    expect(raw.identityConflict).toBe(true);
    expect(raw.titleVerified).toBe(false);
    expect(raw.title).toBe('');
    expect(raw.titleSource).toBe('conflict');
    expect(normalizeMediaIdentity(raw)).toMatchObject({
      observedDomVideoId: '1111111111111111111',
      identityConflict: true,
      titleVerified: false,
      title: null
    });
  });

  it('still ignores recommendation sidebar IDs inside a wide layout wrapper', () => {
    const doc = new DomDoc('新视频真实标题 - 抖音');
    const pageShell = doc.body.append(new DomNode('DIV', { className: 'page-shell' }));
    const recAside = pageShell.append(new DomNode('ASIDE', { className: 'recommend-list' }));
    recAside.append(
      new DomNode('DIV', {
        attrs: { 'data-e2e-vid': '9999999999999999999' },
        textContent: '推荐视频'
      })
    );
    const mainWrap = pageShell.append(new DomNode('DIV', { className: 'main-wrap' }));
    const video = mainWrap.append(
      new DomNode('VIDEO', { rect: { left: 40, top: 80, width: 860, height: 480 } })
    );

    const raw = runIdentityProbe(doc, DETAIL_URL, video);
    expect(raw.observedDomVideoId).toBeUndefined();
    expect(raw.identityConflict).toBe(false);
    expect(raw.title).toBe('新视频真实标题');
    expect(raw.titleVerified).toBe(true);
  });
});

describe('P2-10: compact topbar ToastStack renders strictly 1 toast with error priority', () => {
  it('renders only 1 error-priority toast in compact topbar mode while keeping multi-toast non-compact mode', () => {
    const safeArea = computeNativeViewSafeArea({
      nativeViewVisible: true,
      activeModule: 'video',
      splitMode: 'horizontal',
      courseRect: { left: 6, top: 86, right: 1434, bottom: 894, width: 1428, height: 808 },
      notesPaneRect: null,
      sidebarRect: null,
      viewport: { width: 1440, height: 900 },
      topbarHeight: 44
    });
    expect(safeArea.toast.anchor).toBe('topbar');
    expect(safeArea.toast.compact).toBe(true);
    expect(safeArea.toast.maxHeight).toBe(34);

    const toasts: ToastItem[] = [
      { id: 1, tone: 'success', text: '保存成功' },
      { id: 2, tone: 'info', text: '后台处理中' },
      { id: 3, tone: 'error', text: '导出失败：权限不足' }
    ];
    expect(selectCompactToast(toasts)?.id).toBe(3);

    const compactHtml = renderToStaticMarkup(
      createElement(ToastStack, { toasts, safePlacement: safeArea.toast })
    );
    expect(compactHtml.match(/data-testid="toast"/g) ?? []).toHaveLength(1);
    expect(compactHtml).toContain('导出失败：权限不足');
    expect(compactHtml).not.toContain('保存成功');
    expect(compactHtml).not.toContain('后台处理中');

    const regularHtml = renderToStaticMarkup(createElement(ToastStack, { toasts }));
    expect(regularHtml.match(/data-testid="toast"/g) ?? []).toHaveLength(3);
  });
});

describe('P2-11: export caches normalized source refs and enforces total asset budgets', () => {
  it('reads, sniffs, and hashes an image referenced 50 times (including URL-encoded variants) only once', () => {
    const refs = Array.from({ length: 50 }, (_, idx) => {
      if (idx % 3 === 0) return `![图${idx}](assets/slide%20one.png)`;
      if (idx % 3 === 1) return `![图${idx}](./assets/slide one.png)`;
      return `![图${idx}](assets/slide%20one.png)`;
    }).join('\n');
    const resolveVaultImage = vi.fn(() => ({ bytes: VALID_PNG }));

    const out = prepareMarkdownExport({
      source: `# 重复引用\n\n${refs}\n`,
      noteRelPath: 'notes/c1/lesson.md',
      outputFileStem: 'lesson',
      resolveVaultImage
    });
    expect(resolveVaultImage).toHaveBeenCalledTimes(1);
    expect(out.assets).toHaveLength(1);
    expect(out.warnings).toEqual([]);
  });

  it('rejects export before writing any files when total asset bytes or asset count exceeds budget', async () => {
    expect(EXPORT_ASSETS_MAX_BYTES).toBe(256 * 1024 * 1024);
    expect(EXPORT_ASSETS_MAX_COUNT).toBe(200);

    const vaultRoot = makeTmpDir('sd-p211-vault-');
    const outDir = makeTmpDir('sd-p211-out-');
    fs.mkdirSync(path.join(vaultRoot, 'notes', 'assets'), { recursive: true });
    const imgA = Buffer.concat([VALID_PNG, Buffer.from([1, 2, 3, 4])]);
    const imgB = Buffer.concat([VALID_PNG, Buffer.from([5, 6, 7, 8])]);
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'assets', 'a.png'), imgA);
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'assets', 'b.png'), imgB);
    fs.writeFileSync(
      path.join(vaultRoot, 'notes', 'heavy.md'),
      '# 大图\n\n![a](assets/a.png)\n![b](assets/b.png)\n',
      'utf8'
    );

    // Total bytes budget exceeded.
    const resBytes = await exportVaultDocument(
      { relPath: 'notes/heavy.md', format: 'markdown', targetPath: path.join(outDir, 'heavy.md') },
      {
        getVaultRoot: () => vaultRoot,
        silent: true,
        maxTotalAssetBytes: imgA.byteLength + 1
      }
    );
    expect(resBytes.ok).toBe(false);
    if (!resBytes.ok) {
      expect(resBytes.error).toContain('总大小超出上限');
    }
    expect(fs.existsSync(path.join(outDir, 'heavy.md'))).toBe(false);
    expect(fs.existsSync(path.join(outDir, 'heavy.assets'))).toBe(false);

    // Asset count budget exceeded.
    expect(() =>
      preparePdfExport({
        source: '![a](assets/a.png)\n![b](assets/b.png)\n',
        noteRelPath: 'notes/heavy.md',
        outputFileStem: 'heavy',
        maxAssetCount: 1,
        resolveVaultImage: (rel) =>
          rel.endsWith('a.png') ? { bytes: imgA } : rel.endsWith('b.png') ? { bytes: imgB } : null
      })
    ).toThrow(ExportAssetBudgetError);
  });

  it('releases single-image Buffers after writing Markdown output', async () => {
    const vaultRoot = makeTmpDir('sd-p211-release-vault-');
    const outDir = makeTmpDir('sd-p211-release-out-');
    fs.mkdirSync(path.join(vaultRoot, 'notes', 'assets'), { recursive: true });
    const imgBytes = Buffer.concat([VALID_PNG, Buffer.alloc(64, 7)]);
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'assets', 'pic.png'), imgBytes);
    fs.writeFileSync(
      path.join(vaultRoot, 'notes', 'rel.md'),
      '# 释放测试\n\n![p](assets/pic.png)\n',
      'utf8'
    );
    const res = await exportVaultDocument(
      { relPath: 'notes/rel.md', format: 'markdown', targetPath: path.join(outDir, 'rel.md') },
      { getVaultRoot: () => vaultRoot, silent: true }
    );
    expect(res.ok).toBe(true);
    if (res.ok && !res.canceled) {
      expect(res.assetCount).toBe(1);
      const writtenAsset = fs.readdirSync(res.assetsDir!)[0]!;
      expect(fs.readFileSync(path.join(res.assetsDir!, writtenAsset)).equals(imgBytes)).toBe(true);
    }
  });
});

describe('P2-12: truncated PNG / image decode failure propagates warnings instead of silent success', () => {
  it('reports failed asset keys from waitForPrintReadiness and decodes them into PDF export warning', async () => {
    // Confirm truncated PNG passes header sniff (the exact reason the renderer must report decode failure).
    const prepared = preparePdfExport({
      source: '# 损坏图\n\n![bad](assets/truncated.png)\n![ok](assets/ok.png)\n',
      noteRelPath: 'notes/broken.md',
      outputFileStem: 'broken',
      resolveVaultImage: (rel) =>
        rel.endsWith('truncated.png')
          ? { bytes: TRUNCATED_PNG }
          : rel.endsWith('ok.png')
            ? { bytes: VALID_PNG }
            : null
    });
    expect(prepared.assets).toHaveLength(2);
    const brokenKey = prepared.assets[0]!.key;
    const okKey = prepared.assets[1]!.key;

    const brokenImg = {
      src: `studydesk-asset://vault-file/${brokenKey}`,
      alt: 'bad',
      complete: true,
      naturalWidth: 0,
      getAttribute: (name: string) =>
        name === 'src' ? `studydesk-asset://vault-file/${brokenKey}` : null,
      addEventListener: vi.fn(),
      decode: vi.fn(async () => {
        throw new Error('EncodingError: image decode failed');
      })
    } as unknown as HTMLImageElement;

    const decodeRejectImg = {
      src: `studydesk-asset://vault-file/export-assets/fig-999-bad.png`,
      alt: 'decode-reject',
      complete: true,
      naturalWidth: 100,
      getAttribute: (name: string) =>
        name === 'src' ? `studydesk-asset://vault-file/export-assets/fig-999-bad.png` : null,
      addEventListener: vi.fn(),
      decode: vi.fn(async () => {
        throw new Error('Invalid image');
      })
    } as unknown as HTMLImageElement;

    const okImg = {
      src: `studydesk-asset://vault-file/${okKey}`,
      alt: 'ok',
      complete: true,
      naturalWidth: 1,
      getAttribute: (name: string) =>
        name === 'src' ? `studydesk-asset://vault-file/${okKey}` : null,
      addEventListener: vi.fn(),
      decode: vi.fn(async () => undefined)
    } as unknown as HTMLImageElement;

    const readiness = await waitForPrintReadiness(
      {
        images: [brokenImg, decodeRejectImg, okImg] as unknown as HTMLCollectionOf<HTMLImageElement>,
        fonts: { ready: Promise.resolve() } as unknown as FontFaceSet
      },
      { requestAnimationFrame: (cb) => { cb(0); return 0; } }
    );
    expect(readiness.failedAssetKeys).toEqual([brokenKey, 'export-assets/fig-999-bad.png']);

    const encoded = encodePrintImageWarning([brokenKey]);
    const decoded = decodePrintImageWarning(encoded);
    expect(decoded.failedAssetKeys).toEqual([brokenKey]);
    expect(decoded.warnings[0]).toContain(brokenKey);

    // End-to-end exportVaultDocument propagates print warnings and excludes failed assets from assetCount.
    const vaultRoot = makeTmpDir('sd-p212-vault-');
    const outDir = makeTmpDir('sd-p212-out-');
    fs.mkdirSync(path.join(vaultRoot, 'notes', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'assets', 'truncated.png'), TRUNCATED_PNG);
    fs.writeFileSync(path.join(vaultRoot, 'notes', 'assets', 'ok.png'), VALID_PNG);
    fs.writeFileSync(
      path.join(vaultRoot, 'notes', 'broken.md'),
      '# 损坏图\n\n![bad](assets/truncated.png)\n![ok](assets/ok.png)\n',
      'utf8'
    );
    const pdfRes = await exportVaultDocument(
      { relPath: 'notes/broken.md', format: 'pdf', targetPath: path.join(outDir, 'broken.pdf') },
      {
        getVaultRoot: () => vaultRoot,
        silent: true,
        printPdf: async (input) => {
          input.onFailedAssets?.(decoded.failedAssetKeys);
          input.onWarnings?.(decoded.warnings);
          return Buffer.from('%PDF-1.4\n');
        }
      }
    );
    expect(pdfRes.ok).toBe(true);
    if (pdfRes.ok && !pdfRes.canceled) {
      expect(pdfRes.assetCount).toBe(1);
      expect(pdfRes.warning).toContain(brokenKey);
      expect(pdfRes.warning).toContain('解码失败');
    }
  });
});
