import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry, type EnumerableRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { createZip } from '../../src/entities/vpm/zip';
import { createPdfPptPlugin, type PdfPptPlugin } from '../../src/plugins/pdf-ppt';
import { parsePptxSlides } from '../../src/plugins/pdf-ppt/pptx';
import type { DocumentPageRender } from '../../src/shared/pdfPpt';

const DAY = '2026-12-24';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-pdf-ppt-unit-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface PdfFixture {
  root: string;
  vaultRoot: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  routes: PluginRouteRegistry;
  plugin: PdfPptPlugin;
}

function setupPdfFixture(name: string): PdfFixture {
  const root = path.join(tmpRoot, name);
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = {
    name: 'unit-stub',
    detail: 'unit-stub',
    transcribe: async () => ({ ok: true, segments: [], engine: 'unit-stub', detail: 'unit-stub' })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events: new EventBus(),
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
  const plugin = createPdfPptPlugin();
  plugin.init(ctx);
  return { root, vaultRoot, store, tasks, annotations, routes, plugin };
}

function closePdfFixture(fixture: PdfFixture): void {
  fixture.plugin.dispose();
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

function assetRelFromUrl(url: string): string {
  const parsed = new URL(url);
  return decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
}

function makeMinimalTwoPagePdf(): Buffer {
  const pageOne = 'BT /F1 20 Tf 72 720 Td (Page 1 Binary Tree Traversal) Tj ET';
  const pageTwo = 'BT /F1 20 Tf 72 720 Td (Page 2 Recursion and Stack) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>',
    `<< /Length ${Buffer.byteLength(pageOne, 'latin1')} >>\nstream\n${pageOne}\nendstream`,
    `<< /Length ${Buffer.byteLength(pageTwo, 'latin1')} >>\nstream\n${pageTwo}\nendstream`
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    pdf += `${String(offsets[index] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

function createTwoPagePdf(filePath: string): void {
  const script = [
    'import sys',
    'import fitz',
    'out_path = sys.argv[1]',
    'doc = fitz.open()',
    'texts = ["二叉树 中序遍历\\nBinary Tree Traversal in order", "第 2 页 递归遍历\\nRecursion and stack"]',
    'for text in texts:',
    '    page = doc.new_page(width=595, height=842)',
    '    page.insert_textbox(fitz.Rect(72, 72, 520, 360), text, fontsize=18, fontname="china-s")',
    'doc.save(out_path)',
    'doc.close()'
  ].join('\n');
  const result = spawnSync('python3', ['-c', script, filePath], {
    encoding: 'utf8',
    timeout: 20_000
  });
  if (result.error || result.status !== 0 || !fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, makeMinimalTwoPagePdf());
  }
  expect(fs.statSync(filePath).size).toBeGreaterThan(200);
}

function createMinimalPptx(filePath: string): void {
  const slideXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
    '  xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
    '  <p:cSld><p:spTree><p:sp><p:txBody>',
    '    <a:p><a:r><a:t>二叉树中序遍历 Binary Tree</a:t></a:r></a:p>',
    '    <a:p><a:r><a:t>左子树 → 根 → 右子树</a:t></a:r></a:p>',
    '  </p:txBody></p:sp></p:spTree></p:cSld>',
    '</p:sld>'
  ].join('\n');
  const zip = createZip([
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        'utf8'
      )
    },
    { name: 'ppt/slides/slide1.xml', data: Buffer.from(slideXml, 'utf8') }
  ]);
  fs.writeFileSync(filePath, zip);
}

async function startRouteServer(registry: EnumerableRouteRegistry): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const handled = await registry.match(req, res, url);
        if (!handled && !res.headersSent) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'not found' }));
        }
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function vaultFiles(vaultRoot: string): string[] {
  if (!fs.existsSync(vaultRoot)) return [];
  const files: string[] = [];
  const walk = (dir: string, relative: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), next);
      else files.push(next);
    }
  };
  walk(vaultRoot, '');
  return files.sort();
}

describe('pdf-ppt plugin', () => {
  it('imports and caches a real 2-page PDF, clamps bbox excerpts into the private store and promotes to distill', async () => {
    const fixture = setupPdfFixture('pdf-flow');
    try {
      const pdfPath = path.join(fixture.root, 'inorder.pdf');
      createTwoPagePdf(pdfPath);
      const imported = await fixture.plugin.service.importDocument({
        filePath: pdfPath,
        subject: '数据结构',
        title: '中序遍历讲义'
      });
      expect(imported.ok).toBe(true);
      const doc = imported.document;
      if (!doc) throw new Error('importDocument did not return a document');
      expect(doc.kind).toBe('pdf');
      expect(doc.pageCount).toBe(2);
      expect(doc.subject).toBe('数据结构');

      const firstRender = await fixture.plugin.service.renderPage(doc.id, 1);
      expect(firstRender.ok).toBe(true);
      expect(firstRender.page).toBe(1);
      expect(firstRender.pageCount).toBe(2);
      expect(firstRender.width).toBeGreaterThan(100);
      expect(firstRender.height).toBeGreaterThan(100);
      expect(firstRender.imageUrl.startsWith('studydesk-asset://vault/')).toBe(true);
      expect(firstRender.pageText).toContain('Binary Tree');
      expect(firstRender.pageText).toContain('中序遍历');
      const pageRel = assetRelFromUrl(firstRender.imageUrl);
      const pageAbs = fixture.store.resolveAsset(pageRel);
      expect(fs.existsSync(pageAbs)).toBe(true);
      const pagePng = PNG.sync.read(fs.readFileSync(pageAbs));
      expect({ width: pagePng.width, height: pagePng.height }).toEqual({
        width: firstRender.width,
        height: firstRender.height
      });

      const pageMtime = fs.statSync(pageAbs).mtimeMs;
      await new Promise((resolve) => setTimeout(resolve, 25));
      const cachedRender = await fixture.plugin.service.renderPage(doc.id, 1);
      expect(cachedRender.ok).toBe(true);
      expect(cachedRender.imageUrl).toBe(firstRender.imageUrl);
      expect(cachedRender.engine).toBe('cache');
      expect(fs.statSync(pageAbs).mtimeMs).toBe(pageMtime);

      const excerpt = await fixture.plugin.service.saveExcerpt({
        docId: doc.id,
        page: 1,
        bbox: { x: -0.1, y: -0.2, width: 1.5, height: 1.5 },
        note: '中序遍历摘录',
        quoteText: '二叉树 Binary Tree',
        tags: ['重点', '二叉树', '重点']
      });
      expect(excerpt.ok).toBe(true);
      const savedExcerpt = excerpt.excerpt;
      if (!savedExcerpt) throw new Error('saveExcerpt did not return an excerpt');
      expect(savedExcerpt.bbox).toEqual({ x: 0, y: 0, width: 1, height: 1 });
      expect(savedExcerpt.tags).toEqual(['重点', '二叉树']);
      expect(savedExcerpt.imageRelPath.startsWith(`assets/docs/${doc.id}/`)).toBe(true);
      expect(savedExcerpt.imageUrl.startsWith('studydesk-asset://vault/')).toBe(true);
      const excerptAbs = fixture.store.resolveAsset(savedExcerpt.imageRelPath);
      expect(fs.existsSync(excerptAbs)).toBe(true);
      const excerptPng = PNG.sync.read(fs.readFileSync(excerptAbs));
      expect(excerptPng.width).toBe(firstRender.width);
      expect(excerptPng.height).toBe(firstRender.height);
      expect(vaultFiles(fixture.vaultRoot)).toEqual([]);

      const promoted = await fixture.plugin.service.promoteToDistillTask(doc.id);
      expect(promoted.ok).toBe(true);
      expect(promoted.taskId).toBeTruthy();
      const task = fixture.tasks.getTask(promoted.taskId ?? '');
      expect(task).toMatchObject({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '中序遍历讲义 · 文档摘录',
        subject: '数据结构',
        frameCount: 1
      });
      const cards = fixture.store.listDay(DAY);
      expect(cards).toHaveLength(1);
      expect(cards[0]?.note).toContain('【文档摘录】《中序遍历讲义》· 第 1 页');
      expect(cards[0]?.note).toContain('中序遍历摘录');
      expect(cards[0]?.audio).toBeNull();
      expect(fs.existsSync(fixture.store.resolveAsset(cards[0]?.image ?? ''))).toBe(true);
      expect(vaultFiles(fixture.vaultRoot)).toEqual([]);
    } finally {
      closePdfFixture(fixture);
    }
  }, 60_000);

  it('parses a minimal PPTX ZIP and renders the pure-Node text fallback', async () => {
    const fixture = setupPdfFixture('pptx-flow');
    try {
      const pptxPath = path.join(fixture.root, 'binary-tree.pptx');
      createMinimalPptx(pptxPath);
      const slides = parsePptxSlides(pptxPath);
      expect(slides).toHaveLength(1);
      expect(slides[0]?.text).toContain('二叉树中序遍历');
      expect(slides[0]?.text).toContain('左子树 → 根 → 右子树');

      const imported = await fixture.plugin.service.importDocument({
        filePath: pptxPath,
        subject: '数据结构',
        title: '二叉树课件'
      });
      expect(imported.ok).toBe(true);
      const doc = imported.document;
      if (!doc) throw new Error('PPTX import did not return a document');
      expect(doc.kind).toBe('pptx');
      expect(doc.pageCount).toBe(1);

      const rendered: DocumentPageRender = await fixture.plugin.service.renderPage(doc.id, 1);
      expect(rendered.ok).toBe(true);
      expect(rendered.pageCount).toBe(1);
      expect(rendered.pageText).toContain('二叉树中序遍历');
      expect(rendered.pageText).toContain('Binary Tree');
      expect(rendered.imageUrl.length).toBeGreaterThan(0);
      expect(rendered.engine.length).toBeGreaterThan(0);
      expect(vaultFiles(fixture.vaultRoot)).toEqual([]);
    } finally {
      closePdfFixture(fixture);
    }
  }, 60_000);

  it('serves /api/pdf/* routes through PluginRouteRegistry', async () => {
    const fixture = setupPdfFixture('pdf-routes');
    const server = await startRouteServer(fixture.routes);
    try {
      const pdfPath = path.join(fixture.root, 'routes.pdf');
      createTwoPagePdf(pdfPath);
      const imported = await fixture.plugin.service.importDocument({
        filePath: pdfPath,
        subject: '数据结构',
        title: '路由测试 PDF'
      });
      const doc = imported.document;
      if (!doc) throw new Error('PDF import failed');

      const docsResponse = await fetch(`${server.url}/api/pdf/documents`);
      expect(docsResponse.status).toBe(200);
      const docsBody = (await docsResponse.json()) as {
        ok: boolean;
        documents: Array<{ id: string }>;
      };
      expect(docsBody.documents.map((item) => item.id)).toContain(doc.id);

      const pageResponse = await fetch(`${server.url}/api/pdf/documents/${doc.id}/page/1`);
      expect(pageResponse.status).toBe(200);
      const pageBody = (await pageResponse.json()) as DocumentPageRender;
      expect(pageBody.ok).toBe(true);
      expect(pageBody.pageText).toContain('Binary Tree');

      const excerptResponse = await fetch(`${server.url}/api/pdf/excerpts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          docId: doc.id,
          page: 1,
          bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.4 },
          note: 'HTTP 摘录',
          quoteText: 'Binary Tree'
        })
      });
      expect(excerptResponse.status).toBe(200);
      const excerptBody = (await excerptResponse.json()) as {
        ok: boolean;
        excerpt: { id: string };
      };
      expect(excerptBody.ok).toBe(true);

      const listExcerpts = await fetch(`${server.url}/api/pdf/excerpts?docId=${doc.id}`);
      expect(listExcerpts.status).toBe(200);
      const listBody = (await listExcerpts.json()) as {
        ok: boolean;
        excerpts: Array<{ id: string }>;
      };
      expect(listBody.excerpts.map((item) => item.id)).toContain(excerptBody.excerpt.id);

      const promoteResponse = await fetch(`${server.url}/api/pdf/documents/${doc.id}/promote`, {
        method: 'POST'
      });
      expect(promoteResponse.status).toBe(200);
      const promoteBody = (await promoteResponse.json()) as { ok: boolean; taskId: string };
      expect(promoteBody.ok).toBe(true);
      expect(fixture.tasks.getTask(promoteBody.taskId)?.status).toBe('ready_for_agent');
      expect(vaultFiles(fixture.vaultRoot)).toEqual([]);
    } finally {
      await server.close();
      closePdfFixture(fixture);
    }
  });
});
