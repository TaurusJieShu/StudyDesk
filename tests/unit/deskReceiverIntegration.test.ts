import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { createReceiverDeskAdapter } from '../../src/entities/desk/receiverDeskAdapter';
import { resolveEffectiveVaultDir } from '../../src/entities/vault/resolveVaultPath';
import { createReceiver } from '../../src/main/receiver';

it('connects all six receiver routes to the service and retains the legacy vault', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-receiver-'));
  const legacy = path.join(home, 'StudyDeskVault');
  fs.mkdirSync(legacy);
  const db = new DatabaseSync(':memory:');
  const service = new StudyDeskHomeService({ db, vaultRoot: resolveEffectiveVaultDir({ homeDir: home }), backfillOnInit: false });
  service.init();
  const changed = vi.fn();
  const receiver = await createReceiver({ token: 'test', port: 0, onCapture: () => ({ cardId: 'x', anchor: '0' }), desk: createReceiverDeskAdapter(service, changed) });
  const send = async (route: string, input: object) => {
    const res = await fetch(`${receiver.url}/api/desk/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-studydesk-token': 'test' }, body: JSON.stringify(input) });
    expect(res.status).toBe(200);
    return await res.json() as any;
  };
  try {
    expect(resolveEffectiveVaultDir({ homeDir: home })).toBe(legacy);
    const project = await send('projects/upsert', { name: 'Course' });
    expect((await send('projects/list', {})).projects).toEqual(expect.arrayContaining([expect.objectContaining({ id: project.project.id })]));
    const added = await send('items/upsert', { items: [{ kind: 'todo', title: 'Read', project_id: project.project.id }] });
    const id = added.results[0].id;
    expect((await send('items/list', {})).items).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    expect((await send('items/reorder', { item_ids: [id] })).ok).toBe(true);
    expect((await send('items/update', { id, title: 'Read now' })).item.title).toBe('Read now');
    expect(changed).toHaveBeenCalledTimes(4);
  } finally {
    await receiver.close(); service.close(); db.close(); fs.rmSync(home, { recursive: true, force: true });
  }
});
