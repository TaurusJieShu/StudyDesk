import { afterEach, describe, expect, it, vi } from 'vitest';
import * as codec from '../../src/entities/notes/frontmatterCodec';
import {
  patchFrontmatterBytes,
  type FrontmatterPatchOp
} from '../../src/entities/notes/frontmatterPatch';

function expectOk(original: Buffer, ops: FrontmatterPatchOp[]): Buffer {
  const result = patchFrontmatterBytes(original, ops);
  expect(result).toMatchObject({ ok: true });
  if (!result.ok) throw new Error(`Expected success, got: ${result.error}`);
  return result.buffer;
}

function expectUnsafe(original: Buffer, ops: FrontmatterPatchOp[]): string {
  const result = patchFrontmatterBytes(original, ops);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('Expected unsafe_yaml failure, got success');
  expect(result.code).toBe('unsafe_yaml');
  expect(result.error.length).toBeGreaterThan(0);
  return result.error;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('patchFrontmatterBytes: byte-fidelity & local spans', () => {
  it('returns the exact original buffer for empty operations even on read-only documents', () => {
    const buf = Buffer.from('---\ntags: |\n  a\n');
    expect(patchFrontmatterBytes(buf, [])).toEqual({ ok: true, buffer: buf, unchanged: true });
    expect(patchFrontmatterBytes(buf, [])['buffer']).toBe(buf);
  });

  it('preserves UTF-8 BOM, CRLF, key order, indentation, blank lines, and comments byte-for-byte', () => {
    const raw =
      '\ufeff---\r\n' +
      '# top comment 中文\r\n' +
      '\r\n' +
      'title:  旧标题   # keep trailing comment\r\n' +
      '\r\n' +
      'other: 42 # keep me\r\n' +
      'tags: [a, b]\r\n' +
      'alias: [x, y]\r\n' +
      '---\r\n' +
      'body --- with \r\nand emoji 🎉\r\n';
    const original = Buffer.from(raw, 'utf8');
    const next = expectOk(original, [
      { op: 'set_scalar', key: 'title', value: '新标题: #值 "quote"\nline2' },
      { op: 'set_list', key: 'tags', items: ['c', 'a b'] }
    ]);

    expect(next.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    const text = next.toString('utf8');
    expect(text).toBe(
      '\ufeff---\r\n' +
        '# top comment 中文\r\n' +
        '\r\n' +
        'title:  "新标题: #值 \\"quote\\"\\nline2"   # keep trailing comment\r\n' +
        '\r\n' +
        'other: 42 # keep me\r\n' +
        'tags: ["c", "a b"]\r\n' +
        'alias: [x, y]\r\n' +
        '---\r\n' +
        'body --- with \r\nand emoji 🎉\r\n'
    );
    expect(text.replace(/[^\n]/g, '').length).toBe(raw.split('\n').length - 1);
    expect(/\r(?!\n)/.test(text)).toBe(false);
  });

  it('applies multiple operations in reverse offset order without corrupting siblings', () => {
    const original = Buffer.from(
      '---\nfirst: 1\nsecond: [a, b]\nthird: three\nfourth:\n  - x\n  - y\n---\nbody\n'
    );
    const next = expectOk(original, [
      { op: 'delete_property', key: 'second' },
      { op: 'set_scalar', key: 'first', value: true },
      { op: 'set_list', key: 'fourth', items: ['z'] },
      { op: 'set_scalar', key: 'third', value: null },
      { op: 'add_property', key: 'added', valueType: 'string', value: 'ok' }
    ]);
    expect(next.toString('utf8')).toBe(
      '---\nfirst: true\nthird: null\nfourth:\n  - "z"\nadded: "ok"\n---\nbody\n'
    );
    expect(next.subarray(next.length - 5).toString('utf8')).toBe('body\n');
    expect(next.toString('utf8').endsWith('body\n')).toBe(true);
  });

  it('preserves spacing before trailing comments on empty and null-like values', () => {
    const original = Buffer.from('---\na: # tight\nb:   # spaced\nc:\n---\n');
    const next = expectOk(original, [
      { op: 'set_scalar', key: 'a', value: 'x' },
      { op: 'set_scalar', key: 'b', value: 'y' },
      { op: 'set_scalar', key: 'c', value: '' }
    ]);
    expect(next.toString('utf8')).toBe('---\na: "x" # tight\nb: "y" # spaced\nc: ""\n---\n');
    expectUnsafe(Buffer.from('---\na:#not-a-yaml-colon\n---\n'), [
      { op: 'set_scalar', key: 'a', value: 'x' }
    ]);
  });

  it('handles documents without trailing newline in frontmatter closing delimiter', () => {
    const original = Buffer.from('---\na: 1\n---');
    const next = expectOk(original, [{ op: 'set_scalar', key: 'a', value: 2 }]);
    expect(next.toString('utf8')).toBe('---\na: 2\n---');
  });

  it('appends add_property inside existing frontmatter and never mutates the input buffer', () => {
    const original = Buffer.from('---\na: 1\n---\nbody\n');
    const snapshot = Buffer.from(original);
    const next = expectOk(original, [
      { op: 'add_property', key: 'tags', valueType: 'list', value: ['x', 'y'] },
      { op: 'add_property', key: 'empty', valueType: 'string', value: '' }
    ]);
    expect(original.equals(snapshot)).toBe(true);
    expect(next.toString('utf8')).toBe('---\na: 1\ntags: ["x", "y"]\nempty: ""\n---\nbody\n');
  });
});

describe('patchFrontmatterBytes: zero-change byte equality', () => {
  it('keeps bytes identical when setting a semantically equal value (including quoted vs plain)', () => {
    const original = Buffer.from(
      '---\na: "same"\nb: 42\nc:\n  - one\n  - two\nd: [x, y]\n---\nbody'
    );
    for (const ops of [
      [{ op: 'set_scalar', key: 'a', value: 'same' }] as FrontmatterPatchOp[],
      [{ op: 'set_scalar', key: 'b', value: 42 }] as FrontmatterPatchOp[],
      [{ op: 'set_list', key: 'c', items: ['one', 'two'] }] as FrontmatterPatchOp[],
      [{ op: 'set_list', key: 'd', items: ['x', 'y'] }] as FrontmatterPatchOp[],
      [] as FrontmatterPatchOp[]
    ]) {
      const result = patchFrontmatterBytes(original, ops);
      expect(result).toEqual({ ok: true, buffer: original, unchanged: true });
    }
  });

  it('quotes numeric-looking strings that YAML 1.2 core schema treats as numbers (e.g. 0x10)', () => {
    const original = Buffer.from('---\nv: 0x10\n---\n');
    const out = expectOk(original, [{ op: 'set_scalar', key: 'v', value: '0x10' }]);
    expect(out.toString('utf8')).toBe('---\nv: "0x10"\n---\n');
  });
});

describe('patchFrontmatterBytes: system binding locks', () => {
  const lockedKeys = ['studydesk', 'distill_task_id', 'distill_pack_id'];

  for (const key of lockedKeys) {
    it(`locks ${key} against set_scalar, set_list, add_property, and delete_property`, () => {
      const buf = Buffer.from(`---\n${key}: secret\nother: 1\n---\nbody`);
      expectUnsafe(buf, [{ op: 'set_scalar', key, value: 'hack' }]);
      expectUnsafe(buf, [{ op: 'set_list', key, items: ['hack'] }]);
      expectUnsafe(buf, [{ op: 'delete_property', key }]);
      expectUnsafe(Buffer.from('---\nother: 1\n---\n'), [
        { op: 'add_property', key, valueType: 'string', value: 'x' }
      ]);
    });

    it(`prevents bypassing ${key} lock via case, quotes, or whitespace key tricks`, () => {
      const upper = key.toUpperCase();
      for (const keyVariant of [
        upper,
        key[0]!.toUpperCase() + key.slice(1),
        ` ${key}`,
        `${key} `
      ]) {
        expectUnsafe(Buffer.from('---\na: 1\n---\n'), [
          { op: 'add_property', key: keyVariant, valueType: 'string', value: 'x' }
        ]);
      }
      for (const rawKey of [
        `"${key}"`,
        `'${key}'`,
        upper,
        `"${key.replace(/[a-z]/g, (c) => '\\u00' + c.charCodeAt(0).toString(16).padStart(2, '0'))}"`,
        `${key[0]}\u200b${key.slice(1)}`
      ]) {
        const doc = Buffer.from(`---\n${rawKey}: locked-value\na: 1\n---\n`);
        if (rawKey.includes('\u200b')) {
          // Non-system confusable key must not bypass by matching op.key directly either,
          // and a normal set on `a` must keep the weird key intact or be rejected safely.
          const out = patchFrontmatterBytes(doc, [{ op: 'set_scalar', key: 'a', value: 2 }]);
          expect(out.ok || out.code === 'unsafe_yaml').toBe(true);
          continue;
        }
        expectUnsafe(doc, [{ op: 'set_scalar', key, value: 'x' }]);
        expectUnsafe(doc, [{ op: 'delete_property', key }]);
        expectUnsafe(doc, [{ op: 'set_scalar', key: key, value: 'x' }]);
        expectUnsafe(doc, [{ op: 'set_scalar', key: key.toUpperCase(), value: 'x' }]);
      }
    });
  }

  it('blocks duplicate or case-variant duplicates of system keys even when touching another key', () => {
    expectUnsafe(Buffer.from('---\nstudydesk: a\nStudydesk: b\nx: 1\n---\n'), [
      { op: 'set_scalar', key: 'x', value: 2 }
    ]);
  });

  it('locks double-quoted unicode-escape key spellings of system bindings', () => {
    const doc = Buffer.from('---\n"\\u0073tudydesk": locked\nother: 1\n---\n');
    expectUnsafe(doc, [{ op: 'set_scalar', key: 'studydesk', value: 'x' }]);
    expectUnsafe(doc, [{ op: 'delete_property', key: 'studydesk' }]);
    expectUnsafe(doc, [{ op: 'add_property', key: 'studydesk', valueType: 'string', value: 'x' }]);
    expect(
      expectOk(doc, [{ op: 'set_scalar', key: 'other', value: 2 }]).toString('utf8')
    ).toContain('"\\u0073tudydesk": locked');
  });

  it('protects type: course_moc in plain, quoted, and case-insensitive forms', () => {
    const variants = [
      'type: course_moc',
      'type: "course_moc"',
      "type: 'course_moc'",
      'type: Course_MOC',
      '"type": course_moc',
      "'type': 'course_moc'",
      'TYPE: course_moc'
    ];
    for (const line of variants) {
      const doc = Buffer.from(`---\n${line}\nother: 1\n---\n`);
      for (const target of ['type', 'Type']) {
        expectUnsafe(doc, [{ op: 'set_scalar', key: target, value: 'note' }]);
        expectUnsafe(doc, [{ op: 'delete_property', key: target }]);
        expectUnsafe(doc, [{ op: 'set_list', key: target, items: ['course_moc'] }]);
      }
      // Safe modification of an unrelated key remains allowed and keeps type byte-identical.
      const out = expectOk(doc, [{ op: 'set_scalar', key: 'other', value: 2 }]).toString('utf8');
      expect(out).toContain(line);
    }
  });

  it('blocks forging type: course_moc via set_scalar or add_property', () => {
    const note = Buffer.from('---\ntype: note\n---\n');
    expectUnsafe(note, [{ op: 'set_scalar', key: 'type', value: 'course_moc' }]);
    expectUnsafe(note, [{ op: 'set_scalar', key: 'Type', value: 'COURSE_MOC' }]);
    expectUnsafe(Buffer.from('---\na: 1\n---\n'), [
      { op: 'add_property', key: 'type', valueType: 'string', value: 'course_moc' }
    ]);
    expectUnsafe(Buffer.from('---\na: 1\n---\n'), [
      { op: 'add_property', key: 'Type', valueType: 'string', value: 'Course_Moc' }
    ]);
    expectUnsafe(Buffer.from('plain body\n'), [
      { op: 'add_property', key: 'type', valueType: 'string', value: 'course_moc' }
    ]);
    expectUnsafe(Buffer.from('---\ntype: note\n---\n'), [
      { op: 'set_list', key: 'type', items: ['course_moc'] }
    ]);
    expectUnsafe(Buffer.from('---\na: 1\n---\n'), [
      { op: 'add_property', key: 'type', valueType: 'list', value: ['course_moc'] }
    ]);
  });

  it('allows patching a non-binding type value (e.g. type: note) and never introduces bindings into headerless files', () => {
    const doc = Buffer.from('---\ntype: note\n---\n');
    expect(expectOk(doc, [{ op: 'set_scalar', key: 'type', value: 'book' }]).toString('utf8')).toBe(
      '---\ntype: "book"\n---\n'
    );
    for (const key of ['studydesk', 'DISTILL_TASK_ID', 'Distill_Pack_Id']) {
      expectUnsafe(Buffer.from('body\n'), [
        { op: 'add_property', key, valueType: 'string', value: 'x' }
      ]);
    }
  });
});

describe('patchFrontmatterBytes: unsafe YAML structures conservatively rejected', () => {
  const blockHeaders = ['|', '>', '|-', '>+', '|2-', '>2+', '|1', '>+2'];

  for (const header of blockHeaders) {
    it(`rejects patching block scalar ${header} on its own key`, () => {
      const doc = Buffer.from(`---\ntext: ${header}\n  # not a comment\n  a: b\n\nnext: 1\n---\n`);
      expectUnsafe(doc, [{ op: 'set_scalar', key: 'text', value: 'new' }]);
      expectUnsafe(doc, [{ op: 'set_list', key: 'text', items: ['a'] }]);
      expectUnsafe(doc, [{ op: 'delete_property', key: 'text' }]);
      expectUnsafe(doc, [{ op: 'add_property', key: 'text', valueType: 'string', value: 'new' }]);
    });

    it(`allows patching an unrelated simple key next to block scalar ${header}`, () => {
      const doc = Buffer.from(`---\ntext: ${header}\n  # not a comment\n  a: b\n\nnext: 1\n---\n`);
      const out = expectOk(doc, [{ op: 'set_scalar', key: 'next', value: 2 }]).toString('utf8');
      expect(out).toContain(`text: ${header}\n  # not a comment\n  a: b\n\n`);
    });
  }

  it('rejects complex flow lists with comments, nested arrays/objects, anchors, aliases, or tags', () => {
    const samples = [
      'tags: [a, b # inline comment\n]',
      'tags: [a, # item comment\n  b]',
      'tags: [[a, b], c]',
      'tags: [{a: 1}, b]',
      'tags: [&anchor a, b]',
      'tags: [*anchor, b]',
      'tags: [!!str a, b]',
      'tags: [a, b',
      'tags: [a b, c "unclosed]',
      'tags: ["unclosed]'
    ];
    for (const valueLine of samples) {
      const doc = Buffer.from(`---\n${valueLine}\nother: ok\n---\n`);
      expectUnsafe(doc, [{ op: 'set_list', key: 'tags', items: ['a'] }]);
      expectUnsafe(doc, [{ op: 'delete_property', key: 'tags' }]);
      expectUnsafe(doc, [{ op: 'set_scalar', key: 'tags', value: 'a' }]);
    }
  });

  it('rejects complex block lists (comments between items, nested objects, non-string items only when structural)', () => {
    const samples = [
      'tags:\n  - a\n  # comment between\n  - b',
      'tags:\n  # leading item comment\n  - a\n  - b',
      'tags:\n  - name: foo\n  - name: bar',
      'tags:\n- a\n- b',
      'tags:\n  - a\n\n  - b'
    ];
    for (const block of samples) {
      const doc = Buffer.from(`---\n${block}\nother: 1\n---\n`);
      expectUnsafe(doc, [{ op: 'set_list', key: 'tags', items: ['new'] }]);
      expectUnsafe(doc, [{ op: 'delete_property', key: 'tags' }]);
    }
  });

  it('supports replacing simple block lists with quoted special characters (no comments/anchors)', () => {
    const doc = Buffer.from('---\ntags:\n  - "a*b"\n  - &not-anchor\n---\n');
    expectUnsafe(doc, [{ op: 'set_list', key: 'tags', items: ['x'] }]);
    const okDoc = Buffer.from('---\ntags:\n  - "a*b"\n  - c\n---\n');
    expect(
      expectOk(okDoc, [{ op: 'set_list', key: 'tags', items: ['x', 'y'] }]).toString('utf8')
    ).toBe('---\ntags:\n  - "x"\n  - "y"\n---\n');
  });

  it('rejects anchors, aliases, merge keys, unknown tags, nested maps, multiline values, and document markers', () => {
    const docs = [
      { yaml: 'base: &base\n  k: v\n', key: 'base', global: true },
      { yaml: 'a: *base\n', key: 'a', global: true },
      { yaml: '<<: *base\n', key: '<<', global: true },
      { yaml: 'obj:\n  nested: 1\n  nested2: 2\n', key: 'obj', global: false },
      { yaml: 'a: hello\n  world\n', key: 'a', global: false },
      { yaml: 'a: !!str hello\n', key: 'a', global: true },
      { yaml: 'a: !custom value\n', key: 'a', global: true },
      { yaml: '<<: {a: 1}\n', key: '<<', global: true },
      { yaml: '%YAML 1.2\n---\na: 1\n', key: 'target', global: true },
      { yaml: '...\n', key: 'target', global: true },
      { yaml: 'a: {nested: 1}\n', key: 'a', global: false }
    ];
    for (const { yaml, key, global } of docs) {
      const doc = Buffer.from(`---\n${yaml}target: 1\n---\n`);
      if (key !== 'target') {
        for (const op of [
          { op: 'set_scalar', key, value: 'v' },
          { op: 'delete_property', key }
        ] as FrontmatterPatchOp[]) {
          expectUnsafe(doc, [op]);
        }
      }
      if (global) {
        expectUnsafe(doc, [{ op: 'set_scalar', key: 'target', value: 2 }]);
      } else {
        // An unrelated complex value elsewhere does not block safe patching of `target`.
        const out = expectOk(doc, [{ op: 'set_scalar', key: 'target', value: 2 }]).toString('utf8');
        expect(out).toContain('target: 2\n');
      }
    }
  });

  it('rejects duplicate exact keys, quoted-equivalent keys, and key-op duplicates on affected operations', () => {
    for (const header of ['x: 1\nx: 2', '"x": 1\nx: 2', '\'x\': 1\n"x": 2', '"\\u0078": 1\nx: 2']) {
      const doc = Buffer.from(`---\n${header}\n---\n`);
      expectUnsafe(doc, [{ op: 'set_scalar', key: 'x', value: 3 }]);
      expectUnsafe(doc, [{ op: 'delete_property', key: 'x' }]);
      expectUnsafe(doc, [{ op: 'add_property', key: 'x', valueType: 'string', value: '3' }]);
    }
    // Duplicate keys on an unrelated key still block add of new keys if scanner sees structural ambiguity;
    // here x is simply opaque/duplicate and only blocks touching x itself.
    const unrelated = Buffer.from('---\nx: 1\nx: 2\ny: 3\n---\n');
    const out = expectOk(unrelated, [{ op: 'set_scalar', key: 'y', value: 4 }]).toString('utf8');
    expect(out).toBe('---\nx: 1\nx: 2\ny: 4\n---\n');

    expectUnsafe(Buffer.from('---\nx: 1\n---\n'), [
      { op: 'set_scalar', key: 'x', value: 2 },
      { op: 'set_scalar', key: 'x', value: 3 }
    ]);
  });

  it('rejects invalid UTF-8, mixed EOL, lone CR, unclosed frontmatter, and horizontal-rule ambiguity', () => {
    expectUnsafe(Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0x0a, 0x2d, 0x2d, 0x2d, 0x0a]), [
      { op: 'add_property', key: 'a', valueType: 'string', value: 'b' }
    ]);
    expectUnsafe(Buffer.from('---\na: 1\r\nb: 2\n---\nbody\n'), [
      { op: 'set_scalar', key: 'a', value: 9 }
    ]);
    expectUnsafe(Buffer.from('---\ra: 1\r---\r'), [{ op: 'set_scalar', key: 'a', value: 9 }]);
    expectUnsafe(Buffer.from('---\na: 1\n'), [{ op: 'set_scalar', key: 'a', value: 9 }]);
    expectUnsafe(Buffer.from('a: 1\n---\nbody\n'), [{ op: 'set_scalar', key: 'a', value: 2 }]);
  });

  it('rejects set_list on scalar strings (tags: foo is NOT split into a list)', () => {
    const doc = Buffer.from('---\ntags: single-tag\n---\n');
    expectUnsafe(doc, [{ op: 'set_list', key: 'tags', items: ['single', 'tag'] }]);
  });

  it('rejects set_scalar on flow or block lists', () => {
    const doc = Buffer.from('---\na: [x, y]\nb:\n  - x\n---\n');
    expectUnsafe(doc, [{ op: 'set_scalar', key: 'a', value: 'x' }]);
    expectUnsafe(doc, [{ op: 'set_scalar', key: 'b', value: 'x' }]);
  });
});

describe('patchFrontmatterBytes: format & quoting rules', () => {
  it('distinguishes empty string, null, and deletion', () => {
    const doc = Buffer.from('---\ne: ""\nn: null\nd: delete-me\nkeep: yes\n---\n');
    const out = expectOk(doc, [
      { op: 'set_scalar', key: 'e', value: 'nonempty' },
      { op: 'set_scalar', key: 'n', value: null },
      { op: 'delete_property', key: 'd' }
    ]).toString('utf8');
    expect(out).toBe('---\ne: "nonempty"\nn: null\nkeep: yes\n---\n');

    const emptyStr = expectOk(Buffer.from('---\ne: null\n---\n'), [
      { op: 'set_scalar', key: 'e', value: '' }
    ]).toString('utf8');
    expect(emptyStr).toBe('---\ne: ""\n---\n');
  });

  it('escapes strings containing colon-space, #, quotes, leading special chars, or newlines safely', () => {
    const tricky = [
      '',
      ': leading colon',
      'a: b',
      'a:',
      'x # comment',
      '#tag',
      '"double" and \'single\'',
      '- dash start',
      '? question',
      '[bracket]',
      '{brace}',
      '&anchor',
      '*alias',
      '!bang',
      '|pipe',
      '>gt',
      '@at',
      '`tick`',
      '%percent',
      '123',
      'true',
      'null',
      '~',
      'line1\nline2\r\nline3\ttab',
      '中文/emoji🎉'
    ];
    for (const value of tricky) {
      const doc = Buffer.from('---\nkeep: before\nv: old # trailing\n---\nbody\n');
      const buf = expectOk(doc, [{ op: 'set_scalar', key: 'v', value }]);
      const parts = codec.splitDocument(buf);
      expect(parts.properties.find((p) => p.key === 'keep')?.displayValue).toBe('before');
      const next = expectOk(buf, [{ op: 'set_scalar', key: 'v', value: `${value}x` }]).toString(
        'utf8'
      );
      expect(next.endsWith(' # trailing\n---\nbody\n')).toBe(true);
      expect(next.startsWith('---\nkeep: before\nv: ')).toBe(true);
      // Re-parsing the written raw value in isolation must give the exact string.
      const line = next.split('\n').find((l) => l.startsWith('v: '))!;
      const parsed = codec.parseFrontmatterProperties(
        `v: ${line.slice(3, line.lastIndexOf(' # trailing'))}\n`
      )[0]!;
      expect(parsed.valueType).toBe('string');
      expect(parsed.displayValue).toBe(`${value}x`);
    }
  });

  it('encodes number, boolean, and null scalars without quotes and rejects non-finite numbers', () => {
    const doc = Buffer.from('---\nn: 1\nb: false\nz: x\n---\n');
    const out = expectOk(doc, [
      { op: 'set_scalar', key: 'n', value: -3.5 },
      { op: 'set_scalar', key: 'b', value: true },
      { op: 'set_scalar', key: 'z', value: null }
    ]).toString('utf8');
    expect(out).toBe('---\nn: -3.5\nb: true\nz: null\n---\n');
    expectUnsafe(doc, [{ op: 'set_scalar', key: 'n', value: Number.NaN }]);
    expectUnsafe(doc, [{ op: 'set_scalar', key: 'n', value: Number.POSITIVE_INFINITY }]);
  });

  it('maintains flow list style (preserving trailing comments) and block list indentation', () => {
    const doc = Buffer.from(
      '---\nflow: [old]  # flow comment\nblock:\n    - old\n    - two\n---\n'
    );
    const out = expectOk(doc, [
      { op: 'set_list', key: 'flow', items: ['a', 'b: c', '#d'] },
      { op: 'set_list', key: 'block', items: ['中文', 'x "q"'] }
    ]).toString('utf8');
    expect(out).toBe(
      '---\nflow: ["a", "b: c", "#d"]  # flow comment\nblock:\n    - "中文"\n    - "x \\"q\\""\n---\n'
    );
  });

  it('edits block lists in CRLF documents without mixing EOLs', () => {
    const doc = Buffer.from('---\r\ntags:\r\n  - old\r\nother: 1\r\n---\r\nbody\r\n');
    const out = expectOk(doc, [{ op: 'set_list', key: 'tags', items: ['new1', 'new2'] }]).toString(
      'utf8'
    );
    expect(out).toBe('---\r\ntags:\r\n  - "new1"\r\n  - "new2"\r\nother: 1\r\n---\r\nbody\r\n');
    expect(/\r(?!\n)|(^|[^\r])\n/.test(out)).toBe(false);
  });

  it('allows adding a property after a block scalar without touching the block scalar bytes', () => {
    const doc = Buffer.from('---\ntext: |-\n  # keep literal\n  a: b\n---\nbody\n');
    const out = expectOk(doc, [
      { op: 'add_property', key: 'added', valueType: 'string', value: 'yes' }
    ]).toString('utf8');
    expect(out).toBe('---\ntext: |-\n  # keep literal\n  a: b\nadded: "yes"\n---\nbody\n');
  });

  it('converts block list to [] cleanly when emptied while preserving header comment', () => {
    const doc = Buffer.from('---\ntags:  # my tags\n  - a\n  - b\nnext: 1\n---\n');
    const out = expectOk(doc, [{ op: 'set_list', key: 'tags', items: [] }]).toString('utf8');
    expect(out).toBe('---\ntags: [] # my tags\nnext: 1\n---\n');
    const props = codec.parseFrontmatterProperties('tags: []\n')[0]!;
    expect(props.items).toEqual([]);
  });

  it('supports quoted keys on read/patch where unambiguous', () => {
    const doc = Buffer.from('---\n"my_key": old\n\'other-key\': 1\n---\n');
    const out = expectOk(doc, [
      { op: 'set_scalar', key: 'my_key', value: 'new' },
      { op: 'set_scalar', key: 'other-key', value: 2 }
    ]).toString('utf8');
    expect(out).toBe('---\n"my_key": "new"\n\'other-key\': 2\n---\n');
  });

  it('deletes block list child lines and trailing blank handling correctly', () => {
    const doc = Buffer.from('---\ntags:\n  - a\n  - b\nkeep: 1\n---\nbody\n');
    const out = expectOk(doc, [{ op: 'delete_property', key: 'tags' }]).toString('utf8');
    expect(out).toBe('---\nkeep: 1\n---\nbody\n');
  });

  it('preserves sibling properties as parsed by splitDocument after edits', () => {
    const doc = Buffer.from(
      '---\ntitle: Hi # c\nnum: 12\nflag: true\nnul: null\nquoted: "a # b"\nflow: [x, y]\nblk:\n  - 1\n  - 2\n---\n'
    );
    const before = codec.splitDocument(doc).properties.filter((p) => p.key !== 'title');
    const out = expectOk(doc, [{ op: 'set_scalar', key: 'title', value: 'New' }]);
    const after = codec.splitDocument(out).properties.filter((p) => p.key !== 'title');
    expect(after).toEqual(before);
  });
});

describe('patchFrontmatterBytes: headerless document additions', () => {
  it('generates ---\\nkey: value\\n---\\n after BOM and preserves original body bytes', () => {
    const body = '# Heading\n\ntext with\nCRLF?\n'.replace(/\n/g, '\r\n');
    const doc = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')]);
    const out = expectOk(doc, [
      { op: 'add_property', key: 'title', valueType: 'string', value: '我的笔记' },
      { op: 'add_property', key: 'tags', valueType: 'list', value: ['a', 'b'] }
    ]);
    expect(out.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    expect(out.subarray(3).toString('utf8')).toBe(
      `---\r\ntitle: "我的笔记"\r\ntags: ["a", "b"]\r\n---\r\n${body}`
    );
    expect(codec.splitDocument(out).body).toBe(body.replace(/\r\n/g, '\n'));
  });

  it('supports LF headerless files with no trailing newline', () => {
    const doc = Buffer.from('plain body without newline');
    const out = expectOk(doc, [{ op: 'add_property', key: 'k', valueType: 'string', value: 'v' }]);
    expect(out.toString('utf8')).toBe('---\nk: "v"\n---\nplain body without newline');
  });

  it('refuses add_property when the document only looks like it has unclosed or ambiguous frontmatter', () => {
    expectUnsafe(Buffer.from('---\nnot closed\n'), [
      { op: 'add_property', key: 'title', valueType: 'string', value: 'x' }
    ]);
    expectUnsafe(Buffer.from('---\nnot yaml frontmatter at all\n---\nbody\n'), [
      { op: 'add_property', key: 'title', valueType: 'string', value: 'x' }
    ]);
  });

  it('supports empty frontmatter block and blank/comment preservation after delete', () => {
    const emptyBlock = expectOk(Buffer.from('---\n---\nbody\n'), [
      { op: 'add_property', key: 'tags', valueType: 'list', value: [] }
    ]);
    expect(emptyBlock.toString('utf8')).toBe('---\ntags: []\n---\nbody\n');

    const withComments = Buffer.from(
      '---\n# header comment\na: 1\n# comment before b\nb: [x, y] # comment on b\n# between b and c\nc: 3\n\n# bottom comment\n---\n'
    );
    const deleted = expectOk(withComments, [{ op: 'delete_property', key: 'b' }]).toString('utf8');
    expect(deleted).toBe(
      '---\n# header comment\na: 1\n# comment before b\n# between b and c\nc: 3\n\n# bottom comment\n---\n'
    );

    const flowComment = Buffer.from('---\ntags: [a, b] # keep flow comment\n---\n');
    expect(
      expectOk(flowComment, [{ op: 'set_list', key: 'tags', items: ['c'] }]).toString('utf8')
    ).toBe('---\ntags: ["c"] # keep flow comment\n---\n');
  });

  it('keeps a trailing blank line outside a block list when shrinking or editing items', () => {
    const doc = Buffer.from('---\ntags:\n  - a\n  - b\n\nnext: 1\n---\n');
    const out = expectOk(doc, [{ op: 'set_list', key: 'tags', items: ['only'] }]).toString('utf8');
    expect(out).toBe('---\ntags:\n  - "only"\n\nnext: 1\n---\n');
  });

  it('handles empty string items in flow and block lists and writes them quoted', () => {
    const flow = Buffer.from('---\ntags: ["", a]\n---\n');
    expect(
      expectOk(flow, [{ op: 'set_list', key: 'tags', items: ['', ''] }]).toString('utf8')
    ).toBe('---\ntags: ["", ""]\n---\n');
    const block = Buffer.from('---\ntags:\n  - ""\n  - a\n---\n');
    expect(
      expectOk(block, [{ op: 'set_list', key: 'tags', items: ['', 'x'] }]).toString('utf8')
    ).toBe('---\ntags:\n  - ""\n  - "x"\n---\n');
  });
});

describe('patchFrontmatterBytes: post-patch re-parse self-verification', () => {
  it('rejects when post-patch splitDocument reports a touched/unrelated property changed unexpectedly', () => {
    const original = Buffer.from('---\na: 1\nb: 2\n---\n');
    const realSplit = codec.splitDocument;
    let calls = 0;
    const spy = vi.spyOn(codec, 'splitDocument').mockImplementation((buf: Buffer) => {
      calls++;
      const parts = realSplit(buf);
      if (calls === 2) {
        return {
          ...parts,
          properties: parts.properties.map((p) =>
            p.key === 'b' ? { ...p, displayValue: 'CORRUPTED' } : p
          )
        };
      }
      return parts;
    });

    const result = patchFrontmatterBytes(original, [{ op: 'set_scalar', key: 'a', value: 9 }]);
    expect(spy).toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('unsafe_yaml');
      expect(result.error).toContain('untouched');
    }
  });

  it('rejects when post-patch bytes of an untouched key are altered even if parser output is mocked', () => {
    const original = Buffer.from('---\na: 1\nb: 2\n---\n');
    const realSplit = codec.splitDocument;
    let calls = 0;
    vi.spyOn(codec, 'splitDocument').mockImplementation((buf: Buffer) => {
      calls++;
      if (calls === 2) {
        const tampered = Buffer.from(buf.toString('utf8').replace('b: 2', 'b: 3'));
        return realSplit(tampered);
      }
      return realSplit(buf);
    });
    expectUnsafe(original, [{ op: 'set_scalar', key: 'a', value: 9 }]);
  });

  it('rejects when post-patch splitDocument reports body bytes were altered', () => {
    const original = Buffer.from('---\na: 1\n---\nbody\n');
    const realSplit = codec.splitDocument;
    let calls = 0;
    vi.spyOn(codec, 'splitDocument').mockImplementation((buf: Buffer) => {
      calls++;
      const parts = realSplit(buf);
      return calls === 2 ? { ...parts, body: 'tampered' } : parts;
    });
    expectUnsafe(original, [{ op: 'set_scalar', key: 'a', value: 9 }]);
  });

  it('rejects when post-patch splitDocument marks document read-only', () => {
    const original = Buffer.from('---\na: 1\n---\nbody\n');
    const realSplit = codec.splitDocument;
    let calls = 0;
    vi.spyOn(codec, 'splitDocument').mockImplementation((buf: Buffer) => {
      calls++;
      const parts = realSplit(buf);
      return calls === 2 ? { ...parts, readOnly: true, readOnlyReason: 'Injected failure' } : parts;
    });
    expectUnsafe(original, [{ op: 'set_scalar', key: 'a', value: 9 }]);
  });
});
