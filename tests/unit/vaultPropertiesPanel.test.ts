import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { splitDocument } from '../../src/entities/notes/frontmatterCodec';
import {
  VaultPropertiesPanel,
  deduplicatePropertyItems,
  isReservedSystemPropertyKey,
  validateNewPropertyInput
} from '../../src/renderer/src/modules/vault/VaultPropertiesPanel';
import type { VaultPropertyEntry } from '../../src/shared/vaultWorkspace';

const properties: VaultPropertyEntry[] = [
  { key: 'subject', valueType: 'string', displayValue: '数学', readonly: false },
  { key: 'tags', valueType: 'list', displayValue: '甲', items: ['甲'], readonly: false },
  { key: 'custom', valueType: 'string', displayValue: '值', readonly: false },
  {
    key: 'studydesk',
    valueType: 'string',
    displayValue: 'note',
    readonly: false,
    isSystemBinding: true
  },
  { key: 'complex', valueType: 'opaque', displayValue: '…', readonly: false },
  {
    key: 'locked',
    valueType: 'string',
    displayValue: 'x',
    readonly: true,
    readonlyReason: '已锁定'
  }
];

const panelSource = fs.readFileSync(
  path.resolve(__dirname, '../../src/renderer/src/modules/vault/VaultPropertiesPanel.tsx'),
  'utf8'
);

describe('vault property editor', () => {
  it('starts collapsed as a compact summary without rendering rows or edit controls', () => {
    const html = renderToStaticMarkup(createElement(VaultPropertiesPanel, { properties }));
    expect(html).toContain('data-testid="vault-properties-panel"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('属性');
    expect(html).toContain('(6)');
    expect(html).not.toContain('数学');
    expect(html).not.toContain('vault-property-lock');
    expect(html).not.toContain('添加笔记属性');
    expect(html).not.toContain('🔒');
  });

  it('renders a read-only view with SVG lock icons only on protected rows', () => {
    const html = renderToStaticMarkup(
      createElement(VaultPropertiesPanel, { properties, initialOpen: true })
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('数学');
    expect(html).toContain('系统关联字段，只读保护');
    expect(html).toContain('已锁定');
    expect(html).not.toContain('添加笔记属性');
    expect(html).not.toContain('删除属性');
    expect(html).not.toContain('🔒');
    expect(html.match(/class="vault-property-lock"/g) ?? []).toHaveLength(3);
  });

  it('renders editable controls only for safe properties', () => {
    const html = renderToStaticMarkup(
      createElement(VaultPropertiesPanel, {
        properties,
        editable: true,
        initialOpen: true,
        onPatchProperties: () => {}
      })
    );
    expect(html).toContain('添加笔记属性');
    expect(html).toContain('aria-label="编辑 subject"');
    expect(html).toContain('aria-label="删除属性 custom"');
    expect(html).toContain('aria-label="移除 甲"');
    expect(html).toContain('aria-label="添加 tags 标签"');
    expect(html).not.toContain('删除属性 subject');
    expect(html).not.toContain('删除属性 studydesk');
    expect(html).not.toContain('删除属性 complex');
    expect(html).not.toContain('删除属性 locked');
    expect(html.match(/class="vault-property-lock"/g) ?? []).toHaveLength(3);
  });

  it('forces read-only without a callback or for a read-only document', () => {
    for (const props of [
      { editable: true },
      { editable: true, document: { readOnly: true }, onPatchProperties: () => {} }
    ]) {
      const html = renderToStaticMarkup(
        createElement(VaultPropertiesPanel, {
          properties,
          initialOpen: true,
          ...props
        })
      );
      expect(html).not.toContain('添加笔记属性');
    }
  });

  it('rejects reserved and invalid keys and control characters', () => {
    for (const key of ['studydesk', 'DISTILL_TASK_ID', 'distill_pack_id', ' type '])
      expect(isReservedSystemPropertyKey(key)).toBe(true);
    expect(isReservedSystemPropertyKey('subject')).toBe(false);
    expect(validateNewPropertyInput('type', '')).toBeTruthy();
    expect(validateNewPropertyInput('', '')).toBeTruthy();
    expect(validateNewPropertyInput('bad key', '')).toBeTruthy();
    expect(validateNewPropertyInput('custom', 'a\nb')).toBeTruthy();
    expect(validateNewPropertyInput('自定义.key-1', '')).toBeNull();
  });

  it('trims and deduplicates list items while preserving order', () => {
    expect(deduplicatePropertyItems([' a ', 'b', 'a', '', ' b ', 'A'])).toEqual(['a', 'b', 'A']);
  });

  it('keeps Chinese serialization values for the kind selector', () => {
    expect(panelSource).toContain('<option value="笔记">笔记</option>');
    expect(panelSource).toContain('<option value="预习">预习</option>');
    expect(panelSource).toContain('<option value="复习">复习</option>');
  });
});

describe('splitDocument → VaultPropertiesPanel integration', () => {
  const document = splitDocument(
    Buffer.from(
      [
        '---',
        'kind: 预习',
        'subject: 数学',
        'course: 数据结构',
        'lesson: 二叉树',
        'organized_by: agent',
        'tags:',
        '  - 树',
        '  - 图',
        'aliases: [树, 二叉树]',
        'custom: 自定义',
        'studydesk: note',
        'distill_task_id: task-1',
        'type: course_moc',
        'complex: { nested: true }',
        'dup: one',
        'dup: two',
        '---',
        '# 正文'
      ].join('\n')
    )
  );

  it('keeps real parsed regular fields editable and only locks real system/complex/duplicate rows', () => {
    const collapsed = renderToStaticMarkup(
      createElement(VaultPropertiesPanel, {
        properties: document.properties,
        editable: true,
        onPatchProperties: () => {}
      })
    );
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).not.toContain('数学');
    expect(collapsed).not.toContain('vault-property-lock');

    const expanded = renderToStaticMarkup(
      createElement(VaultPropertiesPanel, {
        properties: document.properties,
        editable: true,
        initialOpen: true,
        onPatchProperties: () => {}
      })
    );
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain('aria-label="编辑 kind"');
    expect(expanded).toContain('aria-label="编辑 subject"');
    expect(expanded).toContain('aria-label="编辑 course"');
    expect(expanded).toContain('aria-label="编辑 lesson"');
    expect(expanded).toContain('aria-label="编辑 organized_by"');
    expect(expanded).toContain('aria-label="编辑 custom"');
    expect(expanded).toContain('aria-label="添加 tags 标签"');
    expect(expanded).toContain('aria-label="移除 树"');
    expect(expanded).toContain('aria-label="添加 aliases 标签"');
    expect(expanded).not.toContain('🔒');
    expect(expanded).not.toContain('◇');
    expect(expanded).not.toContain('☷');

    const rows = [...expanded.matchAll(/<div class="vault-property">([\s\S]*?)<\/div>/g)].map(
      (match) => match[0]
    );
    const rowFor = (key: string): string | undefined =>
      rows.find(
        (row) =>
          row.includes('class="vault-property-key"') &&
          new RegExp(`>\\s*${key}\\s*</span>`).test(row)
      );

    for (const key of [
      'kind',
      'subject',
      'course',
      'lesson',
      'organized_by',
      'tags',
      'aliases',
      'custom'
    ]) {
      const row = rowFor(key);
      expect(row, key).toBeDefined();
      expect(row, key).not.toContain('vault-property-lock');
    }
    for (const key of ['studydesk', 'distill_task_id', 'type', 'complex', 'dup']) {
      const row = rowFor(key);
      expect(row, key).toBeDefined();
      expect(row, key).toContain('vault-property-lock');
    }
    expect(expanded.match(/class="vault-property-lock"/g) ?? []).toHaveLength(6);
  });
});
