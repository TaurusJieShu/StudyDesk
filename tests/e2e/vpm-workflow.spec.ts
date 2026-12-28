import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import { launchApp, REPO_ROOT, waitForSnapshot } from './helpers';
import { McpStdioClient, type McpToolResult } from './mcpClient';
import { FIXTURE_DURATION_S, seedStoreFromSample } from './packSeed';

const EVIDENCE_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'vpm-workflow');
const FRAMES_DIR = path.join(EVIDENCE_DIR, 'frames');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'notes-mcp-server.mjs');

let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** Local zero-key macOS Vision OCR is available only when resources/ocr-macos is built + executable. */
function localOcrHelperReady(): boolean {
  if (process.platform !== 'darwin') return false;
  const helperPath = path.join(REPO_ROOT, 'resources', 'ocr-macos');
  try {
    if (!fs.statSync(helperPath).isFile()) return false;
    fs.accessSync(helperPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseResult(result: McpToolResult): Record<string, unknown> {
  if (result.isError) {
    throw new Error(`tool returned isError: ${result.content[0]?.text ?? JSON.stringify(result)}`);
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = result.content.find((item) => item.type === 'text')?.text;
  if (!text) throw new Error('tool result has no text content');
  return JSON.parse(text) as Record<string, unknown>;
}

function findSignatureBackwards(buffer: Buffer, signature: number): number {
  for (let index = buffer.length - 22; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === signature) return index;
  }
  return -1;
}

function listZipEntries(zip: Buffer): string[] {
  const eocd = findSignatureBackwards(zip, 0x06054b50);
  if (eocd < 0) throw new Error('ZIP EOCD not found');
  const total = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let index = 0; index < total; index += 1) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('bad central directory');
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    names.push(zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

function readZipEntry(zip: Buffer, wanted: string): Buffer {
  const eocd = findSignatureBackwards(zip, 0x06054b50);
  if (eocd < 0) throw new Error('ZIP EOCD not found');
  const total = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let index = 0; index < total; index += 1) {
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name === wanted) {
      const size = zip.readUInt32LE(offset + 24);
      const localOffset = zip.readUInt32LE(offset + 42);
      const localNameLength = zip.readUInt16LE(localOffset + 26);
      const localExtraLength = zip.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      return zip.subarray(dataStart, dataStart + size);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`ZIP entry not found: ${wanted}`);
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-vpm-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  seedStoreFromSample(userDataDir);
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.rmSync(FRAMES_DIR, { recursive: true, force: true });
  fs.mkdirSync(FRAMES_DIR, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('video-notes skill × StudyDesk VPM-compatible MCP', () => {
  test('list_packs → get_manifest → 全量分页 → 真图 → record_evidence → report_issue → review ZIP', async () => {
    const { app } = await launchApp({
      vaultDir,
      userDataDir,
      // Seeded cards live on 2026-12-24 (PACK_DAY); pin the app clock so the
      // spec does not depend on the wall-clock crossing the 05:00 rollover.
      env: { STUDYDESK_NOW: '2026-12-24T22:50:00+08:00' }
    });
    let client: McpStdioClient | null = null;
    try {
      const ready = await waitForSnapshot(
        app,
        (snap) => snap.cards.length === 3 && snap.diagnostics.receiver !== null,
        { timeoutMs: 20_000, label: 'app with seeded pack ready' }
      );
      const receiver = ready.diagnostics.receiver;
      if (!receiver) throw new Error('receiver missing');

      client = new McpStdioClient(MCP_SCRIPT, {
        STUDYDESK_API_URL: receiver.url,
        STUDYDESK_TOKEN: receiver.token
      });

      const init = await client.requestResult<Record<string, unknown>>('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'video-notes-skill-simulator', version: '0.3.0' }
      });
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'initialize.json'),
        `${JSON.stringify(init, null, 2)}\n`,
        'utf8'
      );
      expect(init.serverInfo).toMatchObject({ name: 'studydesk-notes' });
      expect(String(init.instructions)).toContain('不提供');
      expect(String(init.instructions)).toContain('prepare_video');
      expect(String(init.instructions)).toContain('get_transcript');

      const toolList = await client.requestResult<{
        tools: Array<{ name: string; description?: string }>;
      }>('tools/list', {});
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'tools.json'),
        `${JSON.stringify(toolList, null, 2)}\n`,
        'utf8'
      );
      const toolNames = toolList.tools.map((tool) => tool.name);
      for (const name of [
        'list_packs',
        'get_manifest',
        'list_scenes',
        'get_transcript',
        'get_frame_at',
        'get_frames',
        'get_frame_region',
        'ocr_frame',
        'record_evidence',
        'list_evidence',
        'report_issue',
        'list_issues',
        'update_issue',
        'export_review_bundle'
      ]) {
        expect(toolNames).toContain(name);
      }
      for (const unavailable of [
        'prepare_video',
        'prepare_videos',
        'get_job',
        'get_queue',
        'cancel_job',
        'list_jobs',
        'analyze_pages',
        'list_videos'
      ]) {
        expect(toolNames).not.toContain(unavailable);
      }

      // 1) list_packs
      const packsResult = await client.callTool('list_packs', {});
      const packs = parseResult(packsResult);
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'packs.json'),
        `${JSON.stringify(packs, null, 2)}\n`,
        'utf8'
      );
      const packList = packs.packs as Array<Record<string, unknown>>;
      expect(packList).toHaveLength(1);
      const pack = String(packList[0]!.pack);
      expect(pack).toMatch(/^[0-9a-f]{32}$/);

      // 2) get_manifest
      const manifest = parseResult(await client.callTool('get_manifest', { pack }));
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'manifest.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
        'utf8'
      );
      expect(manifest).toMatchObject({
        pack,
        duration_s: FIXTURE_DURATION_S,
        state: 'partial',
        counts: { scenes: 3, segments: 13, previews: 3 },
        asr: { source: 'local', ok: true, full_transcript: false }
      });
      const coverage = manifest.coverage as {
        frames: { mode: string; sampled_at: number[] };
        transcript: { covered_ranges: number[][]; missing_ranges: number[][] };
      };
      expect(coverage.frames).toMatchObject({ mode: 'sampled', sampled_at: [3, 14, 26] });
      expect(coverage.transcript.covered_ranges).toEqual([[0, 30]]);
      expect(coverage.transcript.missing_ranges).toEqual([[30, 36]]);
      expect((manifest.limitations as string[]).join('\n')).toContain('帧是采样');
      expect((manifest.limitations as string[]).join('\n')).toContain('音频是窗口');
      expect((manifest.limitations as string[]).join('\n')).toContain('未覆盖 0:30–0:36');

      // 3) list_scenes
      const scenes = parseResult(await client.callTool('list_scenes', { pack }));
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'scenes.json'),
        `${JSON.stringify(scenes, null, 2)}\n`,
        'utf8'
      );
      expect((scenes.scenes as Array<{ sampled_at: number }>).map((s) => s.sampled_at)).toEqual([
        3, 14, 26
      ]);
      expect(String(scenes.note)).toContain('不是语义章节');

      // 4) get_transcript: full pagination until next_offset=null
      const pages: Array<Record<string, unknown>> = [];
      const segments: Array<Record<string, unknown>> = [];
      const refs: Array<Record<string, unknown>> = [];
      let offset = 0;
      let total = 0;
      for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
        const page = parseResult(
          await client.callTool('get_transcript', { pack, offset, limit: 5 })
        );
        pages.push(page);
        const pageSegments = page.segments as Array<Record<string, unknown>>;
        const pageRefs = page.segment_refs as Array<Record<string, unknown>>;
        expect(pageSegments).toHaveLength(pageRefs.length);
        segments.push(...pageSegments);
        refs.push(...pageRefs);
        total = Number(page.total);
        for (const segment of pageSegments) expect(segment.timing).toBe('chunk');
        if (page.next_offset === null) break;
        if (typeof page.next_offset !== 'number' || page.next_offset <= offset) {
          throw new Error(`pagination did not advance: ${String(page.next_offset)}`);
        }
        offset = page.next_offset;
      }
      expect(pages).toHaveLength(3);
      expect(pages.map((page) => page.next_offset)).toEqual([5, 10, null]);
      expect(total).toBe(13);
      expect(segments).toHaveLength(13);
      expect(refs.map((ref) => ref.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      expect(pages[0]?.transcript_status).toBe('partial');
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'transcript-pages.json'),
        `${JSON.stringify({ pages, total, nextOffsets: [5, 10, null] }, null, 2)}\n`,
        'utf8'
      );
      const globalSegments = segments.map((segment, index) => ({
        ...segment,
        index: refs[index]!.index,
        id: refs[index]!.id
      }));
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'transcript-full.json'),
        `${JSON.stringify(
          {
            pack,
            transcript_status: 'partial',
            note: '已分页读完已捕获的 13 段（next_offset=null）；未捕获 0:30–0:36，不能当作全片转录。',
            segments: globalSegments,
            segment_refs: refs
          },
          null,
          2
        )}\n`,
        'utf8'
      );
      const indexAt = (startSecond: number): number => {
        const found = globalSegments.find(
          (segment) => Math.abs(Number(segment.start) - startSecond) < 0.01
        );
        if (!found) throw new Error(`no transcript segment at ${startSecond}s`);
        return Number(found.index);
      };

      // 5) get_frame_at: native image content must be in the MCP response
      const captureFrame = async (
        t: number,
        resolution: string,
        filename: string,
        saveRaw = false
      ): Promise<{
        meta: Record<string, unknown>;
        artifactId: string;
        sha256: string;
        bytes: number;
      }> => {
        const result = await client!.callTool('get_frame_at', { pack, t, resolution });
        if (saveRaw) {
          const raw = client!.getRawResponse(client!.getLastResponseId());
          fs.writeFileSync(
            path.join(EVIDENCE_DIR, 'sample-get_frame_at-full-response.json'),
            `${JSON.stringify(raw, null, 2)}\n`,
            'utf8'
          );
        }
        const meta = parseResult(result);
        const image = result.content.find((item) => item.type === 'image');
        if (!image?.data) throw new Error('get_frame_at did not return image content');
        expect(image.mimeType).toBe('image/jpeg');
        const buffer = Buffer.from(image.data, 'base64');
        expect(buffer.subarray(0, 2).toString('hex')).toBe('ffd8');
        expect(buffer.subarray(-2).toString('hex')).toBe('ffd9');
        const artifact = meta.artifact as Record<string, unknown>;
        expect(sha256Hex(buffer)).toBe(artifact.sha256);
        expect(artifact.kind).toBe('frame');
        fs.writeFileSync(path.join(FRAMES_DIR, filename), buffer);
        return {
          meta,
          artifactId: String(artifact.id),
          sha256: String(artifact.sha256),
          bytes: buffer.length
        };
      };
      const frame0 = await captureFrame(3, 'mid', 'scene-0.jpg');
      const frame1 = await captureFrame(14, 'mid', 'scene-1.jpg');
      const frame2 = await captureFrame(26, 'high', 'scene-2.jpg', true);
      expect(frame0.meta).toMatchObject({ pack, t: 3, width: 1280, sampled_t: 3 });
      expect(frame2.meta).toMatchObject({
        pack,
        t: 26,
        width: 1920,
        sampled_t: 26,
        upscaled: true
      });

      // 6) get_frames (batch) & get_frame_region
      const batchResult = await client.callTool('get_frames', {
        pack,
        times: [3, 14, 26],
        resolution: 'mid'
      });
      const batchMeta = parseResult(batchResult);
      expect(batchMeta.frames).toHaveLength(3);
      expect(batchMeta.errors).toEqual([]);
      const batchImages = batchResult.content.filter((item) => item.type === 'image');
      expect(batchImages).toHaveLength(3);
      batchImages.forEach((image, index) => {
        const buffer = Buffer.from(image.data ?? '', 'base64');
        expect(buffer.subarray(0, 2).toString('hex')).toBe('ffd8');
        fs.writeFileSync(path.join(FRAMES_DIR, `batch-${index}.jpg`), buffer);
      });

      const regionResult = await client.callTool('get_frame_region', {
        pack,
        t: 26,
        x: 0.01,
        y: 0.18,
        width: 0.47,
        height: 0.76,
        max_width: 800
      });
      const regionMeta = parseResult(regionResult);
      const regionImage = regionResult.content.find((item) => item.type === 'image');
      if (!regionImage?.data) throw new Error('get_frame_region did not return image content');
      expect(regionImage.mimeType).toBe('image/png');
      const regionBuffer = Buffer.from(regionImage.data, 'base64');
      expect(regionBuffer.subarray(0, 4).toString('hex')).toBe('89504e47');
      fs.writeFileSync(path.join(FRAMES_DIR, 'region-tree.png'), regionBuffer);
      expect((regionMeta.artifact as Record<string, unknown>).kind).toBe('region');
      expect(
        ((regionMeta.artifact as Record<string, unknown>).output_size as { width: number }).width
      ).toBeLessThanOrEqual(800);

      // 7) ocr_frame honesty: real local Vision OCR when resources/ocr-macos is built,
      // otherwise it must explicitly report unconfigured (never fake OCR output).
      const ocrConfigured = localOcrHelperReady();
      const ocr = parseResult(await client.callTool('ocr_frame', { pack, t: 26 }));
      if (ocrConfigured) {
        expect(ocr).toMatchObject({
          configured: true,
          provider: 'local',
          engine: 'macos-vision'
        });
        expect(typeof ocr.text).toBe('string');
        expect(Array.isArray(ocr.lines)).toBe(true);
      } else {
        expect(ocr).toMatchObject({ text: '', provider: 'none', configured: false });
      }

      // 8) record_evidence (global transcript_indices + real artifact IDs)
      const idx3 = indexAt(3);
      const idx5 = indexAt(5);
      const idx8 = indexAt(8);
      const idx13 = indexAt(13);
      const idx16 = indexAt(16);
      const idx20 = indexAt(20);
      const idx23 = indexAt(23);

      const evidence1 = parseResult(
        await client.callTool('record_evidence', {
          pack,
          claim:
            '中序遍历的次序是先左子树、再根节点、最后右子树；递归定义为 inorder(root.left) → visit(root) → inorder(root.right)。',
          start: 3,
          end: 14,
          assessment: 'visual_supported',
          artifact_ids: [frame0.artifactId, frame1.artifactId],
          transcript_indices: [idx3, idx5, idx8],
          reasoning:
            '逐帧查看：t=3 采样帧显示口诀「先左子树 → 再根节点 → 再右子树」，t=14 采样帧显示递归伪代码；转录 0:03–0:07 给出同一口诀，0:08–0:11 给出理由。',
          idempotency_key: 'vpm-workflow-rule'
        })
      );
      const evidence2 = parseResult(
        await client.callTool('record_evidence', {
          pack,
          claim: '视频给出的理由是：中序遍历要求按照从左到右的顺序访问每一个节点。',
          start: 8,
          end: 11,
          assessment: 'transcript_only',
          transcript_indices: [idx8],
          reasoning: '仅口述理由，采样画面没有写这个理由，不能把口述内容说成画面证据。',
          idempotency_key: 'vpm-workflow-reason'
        })
      );
      const conflictParams = {
        pack,
        claim:
          '旁白口语例子（左子树 B、D，右子树 C、E，结果 D、B、A、C、E）与 t=26 画面示例树（左子 B 带 D、E，右子 C 带右子 F，结果 D、B、E、A、C、F）不一致。',
        start: 13,
        end: 26,
        assessment: 'conflict',
        artifact_ids: [frame2.artifactId],
        transcript_indices: [idx13, idx16, idx20, idx23],
        reasoning:
          '逐行核对转录 0:13–0:23 与 t=26 画面：左子树成员和最终序列都不同；无法确认是旁白口误还是另一个例子，按画面记事实并把冲突留档。',
        idempotency_key: 'vpm-workflow-conflict'
      };
      const evidence3 = parseResult(await client.callTool('record_evidence', conflictParams));
      const duplicateEvidence = parseResult(
        await client.callTool('record_evidence', {
          ...conflictParams,
          idempotency_key: undefined
        })
      );
      expect(duplicateEvidence.duplicate).toBe(true);
      expect(duplicateEvidence.id).toBe(evidence3.id);
      const evidenceRecords = [evidence1, evidence2, evidence3];
      for (const record of evidenceRecords) {
        expect(String(record.id)).toMatch(/^ev_[0-9a-f]{24}$/);
        expect(record).toMatchObject({ kind: 'evidence', status: 'active', duplicate: false });
        const data = record.data as Record<string, unknown>;
        expect(data).toMatchObject({
          assessment_origin: 'agent_reported',
          references_verified: true
        });
      }
      expect((evidence1.data as Record<string, unknown>).assessment).toBe('visual_supported');
      expect((evidence2.data as Record<string, unknown>).assessment).toBe('transcript_only');
      expect((evidence3.data as Record<string, unknown>).assessment).toBe('conflict');
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'evidence.json'),
        `${JSON.stringify({ records: evidenceRecords, duplicateCheck: duplicateEvidence }, null, 2)}\n`,
        'utf8'
      );
      const evidenceList = parseResult(
        await client.callTool('list_evidence', { pack, offset: 0, limit: 50 })
      );
      expect(evidenceList.total).toBe(3);

      // 9) report_issue
      const issue1 = parseResult(
        await client.callTool('report_issue', {
          pack,
          start: 13,
          end: 26,
          category: 'transcript',
          summary:
            '旁白示例树与 0:26 画面示例树不一致（旁白 D、B、A、C、E vs 画面 D、B、E、A、C、F）',
          details:
            '转录 0:13–0:23：左子树包含 B 和 D，右子树包含 C 和 E，结果 D、B、A、C、E。t=26 画面：左子 B 带 D、E，右子 C 只有右子 F，中序 D→B→E→A→C→F。',
          attempted:
            '已逐张查看 t=3、t=14、t=26 三张采样帧，核对转录 0:13–0:23 与画面树结构，并调用 get_frame_region 裁切 t=26 树图复核。',
          unresolved_reason:
            '素材无法确认是旁白口误还是刻意举了另一棵树；没有更多帧或完整音频，保留 open。',
          evidence_ids: [String(evidence3.id)],
          artifact_ids: [frame2.artifactId],
          transcript_indices: [idx13, idx16, idx20, idx23],
          idempotency_key: 'vpm-workflow-issue-conflict'
        })
      );
      const issue2 = parseResult(
        await client.callTool('report_issue', {
          pack,
          start: 30,
          end: 36,
          category: 'missing_context',
          summary: '0:30–0:36 未捕获：只有最近 30 秒音频窗口，不能声称全片已读',
          details:
            'manifest.coverage.transcript.covered_ranges=[0,30]、missing_ranges=[30,36]；transcript_status=partial，最后一句停在 0:28「再访问当前节点」。',
          attempted:
            '已核对 get_manifest 的 coverage/limitations、get_transcript 全量分页（next_offset=null）与 get_frame_at 采样帧；素材中没有 30–36 秒音频或字幕。',
          unresolved_reason: '需要重新抓取完整 36 秒音频或提供字幕；本 pack 无法补齐，不猜测后文。',
          idempotency_key: 'vpm-workflow-issue-missing-tail'
        })
      );
      for (const issue of [issue1, issue2]) {
        expect(String(issue.id)).toMatch(/^iss_[0-9a-f]{24}$/);
        expect(issue).toMatchObject({ kind: 'issue', status: 'open', duplicate: false });
      }
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'issues.json'),
        `${JSON.stringify({ records: [issue1, issue2] }, null, 2)}\n`,
        'utf8'
      );
      const openIssues = parseResult(
        await client.callTool('list_issues', { pack, status: 'open', offset: 0, limit: 50 })
      );
      expect(openIssues.total).toBe(2);

      // 10) export_review_bundle + download ZIP with Bearer token
      const descriptor = parseResult(await client.callTool('export_review_bundle', { pack }));
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'review-bundle-descriptor.json'),
        `${JSON.stringify(descriptor, null, 2)}\n`,
        'utf8'
      );
      expect(descriptor.missing).toEqual([]);
      expect((descriptor.limitations as string[]).join('\n')).toContain('不包含原视频');
      const zipResponse = await fetch(String(descriptor.url), {
        headers: { authorization: `Bearer ${receiver.token}` }
      });
      expect(zipResponse.status).toBe(200);
      expect(zipResponse.headers.get('content-type')).toBe('application/zip');
      const zipBuffer = Buffer.from(await zipResponse.arrayBuffer());
      expect(zipBuffer.length).toBe(descriptor.size);
      expect(sha256Hex(zipBuffer)).toBe(descriptor.sha256);
      fs.writeFileSync(path.join(EVIDENCE_DIR, 'review-bundle.zip'), zipBuffer);
      const zipEntries = listZipEntries(zipBuffer);
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'review-bundle-entries.txt'),
        `${zipEntries.join('\n')}\n`,
        'utf8'
      );
      for (const expectedEntry of [
        'index.html',
        'manifest.json',
        'transcript.json',
        'transcript.txt',
        'scenes.json',
        'evidence.json',
        'issues.json',
        'checksums.json',
        `images/${frame0.artifactId}.jpg`,
        `images/${frame1.artifactId}.jpg`,
        `images/${frame2.artifactId}.jpg`
      ]) {
        expect(zipEntries).toContain(expectedEntry);
      }
      expect(zipEntries.some((entry) => /\.(mp4|webm|mov|mkv)$/i.test(entry))).toBe(false);
      const bundleManifest = JSON.parse(
        readZipEntry(zipBuffer, 'manifest.json').toString('utf8')
      ) as { missing: unknown[]; counts: Record<string, number>; pack: string };
      expect(bundleManifest.pack).toBe(pack);
      expect(bundleManifest.missing).toEqual([]);
      expect(bundleManifest.counts).toEqual({ evidence: 3, issues: 2, images: 3 });
      expect(readZipEntry(zipBuffer, 'transcript.txt').toString('utf8')).toContain('[#0]');
      expect(readZipEntry(zipBuffer, 'index.html').toString('utf8')).toContain(
        'StudyDesk review bundle'
      );

      // 11) prep-plane tools must not exist / must return clear error
      const unavailable = await client.callTool('prepare_video', { video: 'x.mp4' });
      expect(unavailable.isError).toBe(true);
      expect(unavailable.content[0]?.text).toContain('不提供');
      expect(unavailable.content[0]?.text).toContain('prepare_video');

      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'call-log.jsonl'),
        `${client
          .getLog()
          .map((entry) => JSON.stringify(entry))
          .join('\n')}\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(EVIDENCE_DIR, 'workflow-summary.json'),
        `${JSON.stringify(
          {
            workflow: [
              'initialize',
              'tools/list',
              'list_packs',
              'get_manifest',
              'list_scenes',
              'get_transcript(pages=3, next_offset=null)',
              'get_frame_at(x3, native image/jpeg content)',
              'get_frames(batch x3)',
              'get_frame_region(native image/png)',
              `ocr_frame(configured=${ocrConfigured})`,
              'record_evidence(x3 + duplicate check)',
              'list_evidence',
              'report_issue(x2)',
              'list_issues',
              'export_review_bundle + Bearer ZIP download'
            ],
            pack,
            duration_s: manifest.duration_s,
            counts: manifest.counts,
            transcript: {
              pages: pages.length,
              next_offsets: pages.map((page) => page.next_offset),
              total,
              status: 'partial',
              covered_ranges: coverage.transcript.covered_ranges,
              missing_ranges: coverage.transcript.missing_ranges
            },
            frames: [
              { t: 3, file: 'frames/scene-0.jpg', bytes: frame0.bytes, sha256: frame0.sha256 },
              { t: 14, file: 'frames/scene-1.jpg', bytes: frame1.bytes, sha256: frame1.sha256 },
              { t: 26, file: 'frames/scene-2.jpg', bytes: frame2.bytes, sha256: frame2.sha256 }
            ],
            region: {
              file: 'frames/region-tree.png',
              bytes: regionBuffer.length,
              artifact: regionMeta.artifact
            },
            evidence: evidenceRecords.map((record) => ({
              id: record.id,
              assessment: (record.data as Record<string, unknown>).assessment,
              claim: (record.data as Record<string, unknown>).claim
            })),
            issues: [issue1, issue2].map((issue) => ({
              id: issue.id,
              status: issue.status,
              category: (issue.data as Record<string, unknown>).category,
              summary: (issue.data as Record<string, unknown>).summary
            })),
            reviewBundle: {
              id: descriptor.id,
              filename: descriptor.filename,
              size: descriptor.size,
              sha256: descriptor.sha256,
              entries: zipEntries,
              missing: descriptor.missing
            },
            ocr,
            unavailableToolsCheck: {
              listedInTools: toolNames.filter((name) =>
                [
                  'prepare_video',
                  'prepare_videos',
                  'get_job',
                  'get_queue',
                  'cancel_job',
                  'list_jobs',
                  'analyze_pages',
                  'list_videos'
                ].includes(name)
              ),
              prepareVideoCall: unavailable.content[0]?.text
            },
            notes: [
              'Pack fixture was seeded from the real e2e capture assets in docs/evidence/vault-sample with the metadata the current app records on capture (duration 36s from course-fixture.mp4, 30s audio window starting at 0s, whisper-cli large-v3).',
              'Native image content was verified in the MCP response (JPEG FF D8/FF D9, sha256 matches artifact); full response sample is saved separately.',
              'The workflow uses the same call sequence required by video-notes SKILL.md; the human-readable three-column draft is in intermediate-draft.md.'
            ]
          },
          null,
          2
        )}\n`,
        'utf8'
      );
    } finally {
      client?.close();
      await app.close();
    }
  });
});
