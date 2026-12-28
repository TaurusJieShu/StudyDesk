import { describe, expect, it, vi } from 'vitest';
import {
  registerVaultWorkspaceIpc,
  type VaultWorkspaceRegistrationDeps
} from '../../src/main/vaultWorkspaceIpc';
import { VAULT_WORKSPACE_IPC } from '../../src/shared/vaultWorkspace';
import {
  splitDocument,
  reassembleDocument,
  containsForgedSystemBinding,
  hasProtectedSystemBinding
} from '../../src/entities/notes/frontmatterCodec';
describe('frontmatter codec', () => {
  it('retains BOM, CRLF and frontmatter bytes', () => {
    const b = Buffer.from(
      '\ufeff---\r\ntags:\r\n  - 中文\r\ntext: |-\r\n  hello\r\n---\r\nbody\r\n'
    );
    const p = splitDocument(b);
    expect(p.hasBom).toBe(true);
    expect(p.eol).toBe('\r\n');
    expect(p.properties.map((x) => x.valueType)).toEqual(['list', 'block_scalar']);
    expect(p.properties[0]).toMatchObject({ key: 'tags', readonly: false });
    expect(p.properties[1]).toMatchObject({
      key: 'text',
      readonly: true,
      readonlyReason: 'Complex value'
    });
    expect(reassembleDocument(b, p.body).unchanged).toBe(true);
    expect(reassembleDocument(b, 'new\n').buffer.toString()).toContain('---\r\nnew\r\n');
  });
  it('distinguishes empty, missing and malformed frontmatter', () => {
    expect(splitDocument(Buffer.from('---\n---')).frontmatterRaw).toBe('');
    expect(splitDocument(Buffer.from('text\n---\n')).hasFrontmatter).toBe(false);
    expect(splitDocument(Buffer.from('---\nx: y')).readOnly).toBe(true);
    expect(splitDocument(Buffer.from([0xff])).readOnly).toBe(true);
    expect(splitDocument(Buffer.from('a\r\nb\n')).readOnly).toBe(true);
  });
  it('protects bindings and duplicate keys', () => {
    const p = splitDocument(
      Buffer.from('---\ntype: course_moc\ndistill_task_id: x\nx: 1\nx: 2\nfold: >+\n  y\n---\n')
    );
    expect(hasProtectedSystemBinding(p.frontmatterRaw)).toBe(true);
    expect(p.properties.find((x) => x.key === 'type')).toMatchObject({
      readonly: true,
      isSystemBinding: true
    });
    expect(p.properties.find((x) => x.key === 'distill_task_id')).toMatchObject({
      readonly: true,
      isSystemBinding: true
    });
    expect(p.properties.filter((x) => x.key === 'x')).toHaveLength(2);
    for (const duplicate of p.properties.filter((x) => x.key === 'x')) {
      expect(duplicate).toMatchObject({
        valueType: 'opaque',
        readonly: true,
        readonlyReason: 'Duplicate key'
      });
    }
    expect(p.properties.find((x) => x.key === 'fold')).toMatchObject({
      readonly: true,
      readonlyReason: 'Complex value'
    });
    expect(() => reassembleDocument(Buffer.from('body'), '---\nstudydesk: x\n---\n')).toThrow();
  });
  it('marks regular scalars and lists editable while protecting system, complex and duplicate keys', () => {
    const doc = splitDocument(
      Buffer.from(
        [
          '---',
          'kind: 预习',
          'subject: "数学"',
          'course: 数据结构',
          'lesson: 二叉树',
          'organized_by: agent',
          'organized_at: "2026-01-01"',
          'source_material: lecture',
          'tags:',
          '  - 树',
          '  - 图',
          'aliases: [树, 二叉树]',
          'custom_field: value',
          'type: note',
          'Studydesk: note',
          'DISTILL_TASK_ID: task-1',
          'distill_pack_id : pack-1',
          'TYPE: "Course_MOC"',
          'opaque_value: { nested: true }',
          'block_value: |',
          '  hello',
          'dup: one',
          'dup: two',
          '---',
          '# Body'
        ].join('\n')
      )
    );
    const byKey = (key: string) => doc.properties.filter((entry) => entry.key === key);
    for (const key of [
      'kind',
      'subject',
      'course',
      'lesson',
      'organized_by',
      'organized_at',
      'source_material',
      'tags',
      'aliases',
      'custom_field',
      'type'
    ]) {
      const entry = byKey(key)[0];
      expect(entry, key).toBeDefined();
      expect(entry?.readonly, key).toBe(false);
      expect(entry?.isSystemBinding, key).toBeUndefined();
    }
    for (const key of ['Studydesk', 'DISTILL_TASK_ID', 'distill_pack_id', 'TYPE']) {
      const entry = byKey(key)[0];
      expect(entry, key).toBeDefined();
      expect(entry?.readonly, key).toBe(true);
      expect(entry?.isSystemBinding, key).toBe(true);
    }
    expect(byKey('opaque_value')[0]).toMatchObject({
      valueType: 'opaque',
      readonly: true,
      readonlyReason: 'Complex value'
    });
    expect(byKey('block_value')[0]).toMatchObject({
      valueType: 'block_scalar',
      readonly: true,
      readonlyReason: 'Complex value'
    });
    expect(byKey('dup')).toHaveLength(2);
    for (const duplicate of byKey('dup')) {
      expect(duplicate).toMatchObject({
        valueType: 'opaque',
        readonly: true,
        readonlyReason: 'Duplicate key'
      });
    }
    expect(hasProtectedSystemBinding(doc.frontmatterRaw)).toBe(true);
  });
  it('does not treat ordinary notes as system-bound', () => {
    const ordinary = splitDocument(
      Buffer.from('---\nkind: 笔记\nsubject: 数学\ntype: note\ntype_list: [course_moc]\n---\nbody')
    );
    expect(ordinary.properties.every((entry) => !entry.readonly)).toBe(true);
    expect(hasProtectedSystemBinding(ordinary.frontmatterRaw)).toBe(false);
    const listType = splitDocument(Buffer.from('---\ntype: [course_moc]\n---\nbody'));
    expect(listType.properties[0]).toMatchObject({
      valueType: 'list',
      readonly: true,
      readonlyReason: 'Unsupported list value for type'
    });
    expect(hasProtectedSystemBinding(listType.frontmatterRaw)).toBe(false);
    const commented = splitDocument(Buffer.from('---\ntype: "Course_MOC" # protected\n---\nbody'));
    expect(commented.properties[0]).toMatchObject({
      readonly: true,
      isSystemBinding: true
    });
  });
});

it('preserves EOF delimiters and exposes raw body offsets and read-only state', () => {
  for (const eol of ['\n', '\r\n']) {
    const raw = Buffer.from(`\ufeff---${eol}# ![image](a.png)${eol}---`);
    const parts = splitDocument(raw);
    expect(parts.bodyStartOffset).toBe(raw.toString().length);
    expect(reassembleDocument(raw, 'new').buffer.toString()).toBe(`${raw.toString()}${eol}new`);
    expect(reassembleDocument(raw, '').unchanged).toBe(true);
  }
  const mixed = splitDocument(Buffer.from('---\r\nx: y\r\n---\nbody'));
  expect(mixed.hasMixedEol).toBe(true);
  expect(mixed.readOnly).toBe(true);
  expect(mixed.readOnlyReason).toBeTruthy();
  expect('---\r\nx: y\r\n---\nbody'.slice(mixed.bodyStartOffset)).toBe('body');
});
it('detects protected fields interpreted by the legacy parser', () => {
  expect(containsForgedSystemBinding('---\nstudydesk : note\n---\n')).toBe(true);
  expect(containsForgedSystemBinding('---\ntype : "course_moc"\n---')).toBe(true);
  expect(containsForgedSystemBinding('body\n---\nstudydesk: note\n---')).toBe(false);
});

it('enforces IPC window, frame, URL, UTF-8 size and creation binding checks', async () => {
  const handlers = new Map<
    string,
    (event: { sender: unknown; senderFrame: unknown }, ...args: unknown[]) => unknown
  >();
  const createNote = vi.fn(async () => ({ ok: true }));
  const saveDocument = vi.fn(async () => ({ ok: true }));
  const deps = {
    workspace: { createNote, saveDocument },
    isTrustedSender: () => true,
    isTrustedVaultWindow: (event: { sender: unknown }) => event.sender === sender,
    isTrustedPageUrl: (url: string) => url === 'app://trusted',
    onChanged: () => {}
  } as unknown as VaultWorkspaceRegistrationDeps;
  registerVaultWorkspaceIpc(
    {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
      }
    },
    deps
  );
  const frame = { url: 'app://trusted' };
  const sender = { mainFrame: frame };
  const call = handlers.get(VAULT_WORKSPACE_IPC.CreateNote)!;
  const args = { parentRelPath: 'notes', name: 'a', initialBody: 'a'.repeat(20000) };
  expect(await call({ sender, senderFrame: frame }, args)).toMatchObject({ ok: true });
  expect(await call({ sender: { mainFrame: frame }, senderFrame: frame }, args)).toMatchObject({
    ok: false
  });
  expect(await call({ sender, senderFrame: { url: 'app://trusted' } }, args)).toMatchObject({
    ok: false
  });
  frame.url = 'https://evil.test';
  expect(await call({ sender, senderFrame: frame }, args)).toMatchObject({ ok: false });
  frame.url = 'app://trusted';
  expect(
    await call(
      { sender, senderFrame: frame },
      { ...args, initialBody: '---\nstudydesk : note\n---' }
    )
  ).toMatchObject({ ok: false });
  expect(
    await call(
      { sender, senderFrame: frame },
      { ...args, initialBody: '界'.repeat(4 * 1024 * 1024) }
    )
  ).toMatchObject({ ok: false });
  const save = handlers.get(VAULT_WORKSPACE_IPC.SaveDocument)!;
  expect(
    await save(
      { sender, senderFrame: frame },
      { relPath: 'notes/a.md', expectedSha256: 'x', body: 'a'.repeat(20000) }
    )
  ).toMatchObject({ ok: true });
  expect(
    await save(
      { sender, senderFrame: frame },
      { relPath: 'notes/a.md', expectedSha256: 'x', body: '界'.repeat(4 * 1024 * 1024) }
    )
  ).toMatchObject({ ok: false });
  expect(createNote).toHaveBeenCalledTimes(1);
  expect(saveDocument).toHaveBeenCalledTimes(1);
});
