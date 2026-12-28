import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { seedDemoPack } from '../../src/entities/vpm/demoPack';
import { startVpmDemoServer, type VpmDemoServerHandle } from '../../src/main/vpmDemoServer';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

let tmpRoot: string | null = null;
let handle: VpmDemoServerHandle | null = null;

afterEach(async () => {
  if (handle) {
    await handle.close();
    handle = null;
  }
  if (tmpRoot) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = null;
  }
});

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

describe('standalone VPM demo server', () => {
  it('serves health, RPC, native frame/artifact binaries, transcript.txt and review ZIP with token auth', async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-demo-server-'));
    const storeRoot = path.join(tmpRoot, 'store');
    const seeded = seedDemoPack({
      storeRoot,
      sampleDir: path.join(REPO_ROOT, 'tests', 'fixtures', 'vault-sample')
    });
    handle = await startVpmDemoServer({ storeRoot });
    const pack = seeded.packId;
    const authHeader = { authorization: `Bearer ${handle.token}` };

    const health = await fetch(`${handle.url}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, app: 'studydesk-demo', demo: true });

    const denied = await fetch(`${handle.url}/api/vpm/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'list_packs', params: {} })
    });
    expect(denied.status).toBe(401);

    const rpc = async <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {}
    ): Promise<T> => {
      const response = await fetch(`${handle!.url}/api/vpm/rpc`, {
        method: 'POST',
        headers: { ...authHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ method, params })
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { ok: boolean; result: T };
      expect(body.ok).toBe(true);
      return body.result;
    };

    const packs = await rpc<{
      packs: Array<{
        pack: string;
        demo: boolean;
        duration_s: number;
        state: string;
        counts: Record<string, number>;
        limitations: string[];
      }>;
    }>('list_packs');
    expect(packs.packs).toHaveLength(1);
    expect(packs.packs[0]).toMatchObject({
      pack,
      demo: true,
      duration_s: 36,
      state: 'partial',
      counts: { scenes: 3, segments: 13, previews: 3 }
    });
    expect(packs.packs[0].limitations[0]).toContain('演示素材');
    expect(packs.packs[0].limitations[0]).toContain('覆盖不完整');

    const manifest = await rpc<{
      demo: boolean;
      coverage: { transcript: { missing_ranges: number[][] } };
    }>('get_manifest', { pack });
    expect(manifest.demo).toBe(true);
    expect(manifest.coverage.transcript.missing_ranges).toEqual([[30, 36]]);

    const frame = await rpc<{
      meta: {
        pack: string;
        t: number;
        width: number;
        sampled_t: number;
        artifact: { sha256: string; url: string };
      };
      image: { dataBase64: string; mimeType: string };
    }>('get_frame_at', { pack, t: 3, resolution: 'low' });
    expect(frame.meta).toMatchObject({ pack, t: 3, width: 640, sampled_t: 3 });
    const frameBuffer = Buffer.from(frame.image.dataBase64, 'base64');
    expect(frame.image.mimeType).toBe('image/jpeg');
    expect(frameBuffer.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(sha256Hex(frameBuffer)).toBe(frame.meta.artifact.sha256);

    const artifactResponse = await fetch(frame.meta.artifact.url, { headers: authHeader });
    expect(artifactResponse.status).toBe(200);
    expect(artifactResponse.headers.get('content-type')).toBe('image/jpeg');
    const artifactBuffer = Buffer.from(await artifactResponse.arrayBuffer());
    expect(artifactBuffer.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(sha256Hex(artifactBuffer)).toBe(frame.meta.artifact.sha256);

    const transcript = await fetch(`${handle.url}/api/packs/${pack}/transcript.txt`, {
      headers: authHeader
    });
    expect(transcript.status).toBe(200);
    expect(await transcript.text()).toContain('[#0]');

    const exported = await fetch(`${handle.url}/api/packs/${pack}/export`, {
      method: 'POST',
      headers: authHeader
    });
    expect(exported.status).toBe(200);
    const descriptor = (await exported.json()) as { ok: boolean; id: string; missing: unknown[] };
    expect(descriptor.ok).toBe(true);
    expect(descriptor.missing).toEqual([]);
    const zip = await fetch(`${handle.url}/api/exports/${descriptor.id}`, { headers: authHeader });
    expect(zip.status).toBe(200);
    expect(zip.headers.get('content-type')).toBe('application/zip');
    const zipBuffer = Buffer.from(await zip.arrayBuffer());
    expect(zipBuffer.subarray(0, 4).toString('hex')).toBe('504b0304');
  });
});
