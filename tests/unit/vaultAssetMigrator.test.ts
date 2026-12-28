import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  applyOffsetReplacements,
  extractMarkdownReferences,
  planDirectoryMoveAudit,
  planMarkdownAssetMigration,
  probeVaultAssetTarget
} from '../../src/entities/notes/vaultAssetMigrator';
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
function withVault(files: Record<string, string | Buffer>, run: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const abs = path.join(root, relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
describe('asset migration', () => {
  it('ignores code, math, comments and escaped images', () => {
    const body =
      '```md\n![x](fake)\n```\n~~~md\n![x](fake)\n~~~\n> ```python\n> layers[0](x)\n> ```\n    ![x](fake)\n`![x](fake)` ``![x](fake)`` $![x](fake)$ $$\n![x](fake)\n$$\n<!-- ![x](fake) --> \\![x](fake)\n![a](pic.png "title") ![[photo.png|200]] [[note#heading]]';
    expect(extractMarkdownReferences(body).map((x) => x.kind)).toEqual([
      'image',
      'embed',
      'wikilink'
    ]);
  });
  it('does not treat PyTorch or LaTeX index-call syntax as markdown links', () => {
    const body = [
      '# 数据操作实现',
      '',
      '```python',
      'layers[0](x)',
      'tensors[i](j)',
      'X = torch.tensor([[1, 2], [3, 4]])',
      '```',
      '',
      '~~~python',
      'blocks[0](y)',
      '~~~',
      '',
      '行内 `x[0](y)` 与 ``a[i](j)``，公式 $X[0](x) + Y[i](j)$：',
      '$$',
      '\\mathbf{X}[i](j) = \\sum_k A[0](k)',
      '$$',
      '',
      '> ```python',
      '> quoted[i](j)',
      '> ```'
    ].join('\n');
    withVault({ 'notes/A/n.md': body }, (root) => {
      expect(
        planDirectoryMoveAudit({
          vaultRoot: root,
          sourceDirRelPath: 'notes/A',
          targetDirRelPath: 'notes/B/A'
        }).blockers
      ).toEqual([]);
    });
  });
  it('copies with collision hashes and preserves destination decorations', () => {
    const body = '![a](<pic%20x.png?x#y> "t") and ![b](pic%20x.png)';
    const plan = planMarkdownAssetMigration({
      body,
      sourceNoteRelPath: 'notes/a/n.md',
      targetNoteRelPath: 'notes/b/n.md',
      resolveExistingFile: (p) => (p === 'notes/a/pic x.png' ? png : null),
      existingTargetAssets: { 'notes/b/assets/pic x.png': Buffer.from('other') }
    });
    expect(plan.blockers).toEqual([]);
    expect(plan.assetsToCopy).toHaveLength(1);
    const output = applyOffsetReplacements(body, plan.replacements);
    expect(output).toMatch(/!\[a\]\(<assets\/pic%20x-[a-f0-9]{8}\.png\?x#y> "t"\)/);
  });
  it('skips missing images and literal link text when moving a single note', () => {
    const body = '![x][id]\n[id]: a.png\n[x][id]\n![y](missing.png)\n[x](literal)';
    const plan = planMarkdownAssetMigration({
      body,
      sourceNoteRelPath: 'n.md',
      targetNoteRelPath: 'b/n.md',
      resolveExistingFile: () => null,
      existingTargetAssets: {}
    });
    expect(plan.blockers).toEqual([]);
    expect(plan.assetsToCopy).toEqual([]);
    expect(plan.replacements).toEqual([]);
    expect(applyOffsetReplacements(body, plan.replacements)).toBe(body);
  });
  it('skips missing images but copies and rewrites existing ones', () => {
    const body =
      '![旧图](assets/missing.png)\n![真实](assets/real.png)\n`![代码](assets/code.png)`';
    const plan = planMarkdownAssetMigration({
      body,
      sourceNoteRelPath: 'notes/a/n.md',
      targetNoteRelPath: 'notes/b/n.md',
      resolveExistingFile: (p) => (p === 'notes/a/assets/real.png' ? png : null),
      existingTargetAssets: {}
    });
    expect(plan.blockers).toEqual([]);
    expect(plan.assetsToCopy).toEqual([
      { sourceRelPath: 'notes/a/assets/real.png', targetRelPath: 'notes/b/assets/real.png' }
    ]);
    expect(applyOffsetReplacements(body, plan.replacements)).toBe(
      '![旧图](assets/missing.png)\n![真实](assets/real.png)\n`![代码](assets/code.png)`'
    );
  });
  it('blocks existing reference images that share a definition with ordinary links', () => {
    const plan = planMarkdownAssetMigration({
      body: '![x][id]\n[id]: a.png\n[x][id]',
      sourceNoteRelPath: 'notes/a/n.md',
      targetNoteRelPath: 'notes/b/n.md',
      resolveExistingFile: (p) => (p === 'notes/a/a.png' ? png : null),
      existingTargetAssets: {}
    });
    expect(plan.blockers).toHaveLength(1);
    expect(plan.blockers[0]).toContain('n.md');
    expect(plan.blockers[0]).toContain('a.png');
    expect(plan.assetsToCopy).toEqual([]);
  });
  it('blocks symlink and non-image targets reported by the asset probe', () => {
    const symlink = planMarkdownAssetMigration({
      body: '![x](assets/link.png)',
      sourceNoteRelPath: 'notes/a/n.md',
      targetNoteRelPath: 'notes/b/n.md',
      resolveExistingFile: () => null,
      existingTargetAssets: {},
      probeExistingFile: () => ({ kind: 'unsafe', reason: '指向符号链接' })
    });
    expect(symlink.blockers).toEqual(['图片引用不安全：n.md 中的「assets/link.png」指向符号链接']);
    const forged = planMarkdownAssetMigration({
      body: '![x](assets/fake.png)',
      sourceNoteRelPath: 'notes/a/n.md',
      targetNoteRelPath: 'notes/b/n.md',
      resolveExistingFile: () => null,
      existingTargetAssets: {},
      probeExistingFile: () => ({ kind: 'present' })
    });
    expect(forged.blockers).toEqual([
      '图片引用不安全：n.md 中的「assets/fake.png」不是可验证的图片'
    ]);
  });
  it('rewrites a unique image definition', () => {
    const body = '![x][id]\n[id]: pic.png';
    const plan = planMarkdownAssetMigration({
      body,
      sourceNoteRelPath: 'notes/a/n.md',
      targetNoteRelPath: 'notes/b/n.md',
      resolveExistingFile: () => png,
      existingTargetAssets: {}
    });
    expect(plan.blockers).toEqual([]);
    expect(applyOffsetReplacements(body, plan.replacements)).toBe('![x][id]\n[id]: assets/pic.png');
  });
  it('blocks private, forged and oversized images', () => {
    for (const [ref, data] of [
      ['../../private/secret.md', png],
      ['fake.png', Buffer.from('secret')],
      ['large.png', Buffer.alloc(8 * 1024 * 1024 + 1)]
    ] as const) {
      const plan = planMarkdownAssetMigration({
        body: `![x](${ref})`,
        sourceNoteRelPath: 'notes/a/n.md',
        targetNoteRelPath: 'notes/b/n.md',
        resolveExistingFile: () => data,
        existingTargetAssets: {}
      });
      expect(plan.blockers.length).toBeGreaterThan(0);
      expect(plan.assetsToCopy).toHaveLength(0);
    }
  });
  it('blocks drifting external references but ignores missing ones during directory moves', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'));
    try {
      fs.mkdirSync(path.join(root, 'notes/A'), { recursive: true });
      fs.writeFileSync(path.join(root, 'notes/shared.png'), png);
      fs.writeFileSync(path.join(root, 'notes/A/n.md'), '![x](../shared.png)\n![y](missing.png)');
      const result = planDirectoryMoveAudit({
        vaultRoot: root,
        sourceDirRelPath: 'notes/A',
        targetDirRelPath: 'notes/B/A'
      });
      expect(result.blockers).toEqual([
        '跨目录引用失效：n.md 中的「../shared.png」指向目录外部，移动后会失效'
      ]);
      fs.rmSync(path.join(root, 'notes/shared.png'));
      expect(
        planDirectoryMoveAudit({
          vaultRoot: root,
          sourceDirRelPath: 'notes/A',
          targetDirRelPath: 'notes/B/A'
        }).blockers
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('ignores missing assets and literal bracket text in a directory move', () => {
    withVault(
      {
        'notes/未分类/数据操作实现/assets/保留.png': png,
        'notes/未分类/数据操作实现/数据操作实现-AI预整理.md': [
          '# 数据操作实现',
          '',
          '![旧图](assets/missing.png)',
          '![保留](assets/保留.png)',
          '参考 [x](y) 与 [[尚未创建的笔记]]。',
          '',
          '```python',
          'layers[0](x)',
          '```'
        ].join('\n')
      },
      (root) => {
        expect(
          planDirectoryMoveAudit({
            vaultRoot: root,
            sourceDirRelPath: 'notes/未分类/数据操作实现',
            targetDirRelPath: 'notes/深度学习/数据操作实现'
          }).blockers
        ).toEqual([]);
      }
    );
  });
  it('still detects real links after currency dollars or escaped math dollars', () => {
    withVault(
      {
        'notes/shared.png': png,
        'notes/A/n.md': [
          '花费 $5 阅读 [共享](../shared.png) 后再花 $10。',
          '$a = \\$5$ 后 ![图](../shared.png)'
        ].join('\n')
      },
      (root) => {
        const result = planDirectoryMoveAudit({
          vaultRoot: root,
          sourceDirRelPath: 'notes/A',
          targetDirRelPath: 'notes/B/A'
        });
        expect(result.blockers).toEqual([
          '跨目录引用失效：n.md 中的「../shared.png」指向目录外部，移动后会失效'
        ]);
      }
    );
  });
  it('allows angle-bracket destinations with spaces and images with bracketed alt text', () => {
    withVault(
      {
        'notes/A/assets/课程 表.png': png
      },
      (root) => {
        fs.writeFileSync(
          path.join(root, 'notes/A/n.md'),
          '[课程 表](<assets/课程 表.png>)\n![图[1]](assets/课程%20表.png)'
        );
        expect(
          planDirectoryMoveAudit({
            vaultRoot: root,
            sourceDirRelPath: 'notes/A',
            targetDirRelPath: 'notes/B/A'
          }).blockers
        ).toEqual([]);
      }
    );
  });
  it('blocks symlink, vault escape, non-regular and outside-notes targets with clear messages', () => {
    withVault(
      {
        'private/secret.md': 'secret',
        'notes/A/assets/dir/placeholder.txt': 'x',
        'notes/A/n.md': [
          '![sym](../link.png)',
          '![escape](../../../../etc/passwd)',
          '![dir](assets/dir)',
          '![private](../../private/secret.md)',
          '![missing](assets/never-existed.png)'
        ].join('\n')
      },
      (root) => {
        fs.symlinkSync(path.join(root, 'private/secret.md'), path.join(root, 'notes/link.png'));
        const { blockers } = planDirectoryMoveAudit({
          vaultRoot: root,
          sourceDirRelPath: 'notes/A',
          targetDirRelPath: 'notes/B/A'
        });
        expect(blockers).toEqual([
          '相对引用不安全：n.md 中的「../link.png」指向符号链接',
          '相对引用越界：n.md 中的「../../../../etc/passwd」指向 Vault 外部或路径不安全',
          '相对引用不安全：n.md 中的「assets/dir」不是普通文件',
          '相对引用越界：n.md 中的「../../private/secret.md」指向受管笔记外部'
        ]);
        expect(blockers.join('\n')).not.toContain('notes/A/n.md');
      }
    );
  });
  it('classifies asset targets as missing, present or unsafe', () => {
    withVault(
      {
        'notes/A/real.png': png,
        'notes/A/adir/placeholder.txt': 'x'
      },
      (root) => {
        fs.symlinkSync(path.join(root, 'notes/A/real.png'), path.join(root, 'notes/A/link.png'));
        const fifo = path.join(root, 'notes/A/pipe.png');
        let fifoReady = false;
        try {
          execFileSync('mkfifo', [fifo], { stdio: 'ignore' });
          fifoReady = true;
        } catch {
          fifoReady = false;
        }
        expect(probeVaultAssetTarget(root, 'notes/A/real.png')).toEqual({ kind: 'present' });
        expect(probeVaultAssetTarget(root, 'notes/A/missing.png')).toEqual({ kind: 'missing' });
        expect(probeVaultAssetTarget(root, 'notes/A/link.png')).toEqual({
          kind: 'unsafe',
          reason: '指向符号链接'
        });
        expect(probeVaultAssetTarget(root, 'notes/A/adir')).toEqual({
          kind: 'unsafe',
          reason: '不是普通文件'
        });
        if (fifoReady) {
          expect(probeVaultAssetTarget(root, 'notes/A/pipe.png')).toEqual({
            kind: 'unsafe',
            reason: '不是普通文件'
          });
        }
      }
    );
  });
  it('ignores literal bracket text and footnotes without reference definitions', () => {
    withVault(
      {
        'notes/未分类/课程A/课程安排-AI预整理.md': [
          '# 课程安排',
          '- [0:00] 开场',
          '- [1:00] 环境安装',
          '- [1:26] 学习路线',
          '- 待核实 [待证] [注1] [中字] [1] [仅转录]',
          '脚注引用[^1]',
          '',
          '[^1]: 脚注内容不是引用式链接定义'
        ].join('\n')
      },
      (root) => {
        expect(
          planDirectoryMoveAudit({
            vaultRoot: root,
            sourceDirRelPath: 'notes/未分类/课程A',
            targetDirRelPath: 'notes/深度学习/课程A'
          }).blockers
        ).toEqual([]);
      }
    );
  });
  it('ignores external and anchor reference definitions', () => {
    withVault(
      {
        'notes/A/n.md': [
          '[ref]: https://example.com/page',
          '[angle]: <https://example.com/a b>',
          '[mail]: mailto:study@example.com',
          '[anchor]: #section',
          '[proto]: //cdn.example.com/x.png',
          '',
          '见 [ref]、[angle]、[mail]、[anchor] 与 [proto]。'
        ].join('\n')
      },
      (root) => {
        expect(
          planDirectoryMoveAudit({
            vaultRoot: root,
            sourceDirRelPath: 'notes/A',
            targetDirRelPath: 'notes/B/C/A'
          }).blockers
        ).toEqual([]);
      }
    );
  });
  it('allows reference definitions whose local targets move with the directory', () => {
    withVault(
      {
        'notes/未分类/课程A/assets/x.png': png,
        'notes/未分类/课程A/sub/assets/y.png': png,
        'notes/未分类/课程A/笔记.md': [
          '![x][img]',
          '![y][nested]',
          '',
          '[img]: ./assets/x.png',
          '[nested]: assets/y.png'
        ].join('\n'),
        'notes/未分类/课程A/sub/子笔记.md': '![x][up]\n\n[up]: ../assets/x.png\n'
      },
      (root) => {
        expect(
          planDirectoryMoveAudit({
            vaultRoot: root,
            sourceDirRelPath: 'notes/未分类/课程A',
            targetDirRelPath: 'notes/深度学习/子目录/课程A'
          }).blockers
        ).toEqual([]);
      }
    );
  });
  it('blocks drifting reference-style links while ignoring timestamps and external definitions', () => {
    withVault(
      {
        'notes/shared.md': 'shared',
        'notes/A/n.md': [
          '[0:00] [1:26] [待证] [1]',
          '[ref]: https://example.com/page',
          '[x][id]',
          '',
          '[id]: ../shared.md'
        ].join('\n')
      },
      (root) => {
        const result = planDirectoryMoveAudit({
          vaultRoot: root,
          sourceDirRelPath: 'notes/A',
          targetDirRelPath: 'notes/B/A'
        });
        expect(result.blockers).toHaveLength(1);
        expect(result.blockers[0]).toBe(
          '跨目录引用失效：n.md 中的「../shared.md」指向目录外部，移动后会失效'
        );
      }
    );
  });
  it('blocks a parent-relative reference when the directory moves to another parent', () => {
    withVault(
      {
        'notes/未分类/sibling.md': 'sibling',
        'notes/未分类/课程A/笔记.md': '[sib]: ../sibling.md\n\n[sib]\n'
      },
      (root) => {
        const result = planDirectoryMoveAudit({
          vaultRoot: root,
          sourceDirRelPath: 'notes/未分类/课程A',
          targetDirRelPath: 'notes/深度学习/课程A'
        });
        expect(result.blockers).toHaveLength(1);
        expect(result.blockers[0]).toBe(
          '跨目录引用失效：笔记.md 中的「../sibling.md」指向目录外部，移动后会失效'
        );
      }
    );
  });
  it('allows moving an AI pre-organized note directory with timestamps and internal assets', () => {
    const folder = '01 课程安排 【动手学深度学习v2】-AI预整理';
    withVault(
      {
        [`notes/未分类/${folder}/assets/课程表.png`]: png,
        [`notes/未分类/${folder}/课程安排-AI预整理.md`]: [
          '# 课程安排',
          '- [0:00] 开场',
          '- [1:00] 环境安装',
          '- [1:26] 学习路线 [待证] [1]',
          '',
          '![课程表](assets/课程表.png)'
        ].join('\n')
      },
      (root) => {
        expect(
          planDirectoryMoveAudit({
            vaultRoot: root,
            sourceDirRelPath: `notes/未分类/${folder}`,
            targetDirRelPath: `notes/深度学习/${folder}`
          }).blockers
        ).toEqual([]);
      }
    );
  });
  it('applies replacements in reverse and rejects overlaps', () => {
    expect(
      applyOffsetReplacements('abcdef', [
        { start: 1, end: 2, text: 'XYZ' },
        { start: 4, end: 6, text: '!' }
      ])
    ).toBe('aXYZcd!');
    expect(() =>
      applyOffsetReplacements('abc', [
        { start: 0, end: 2, text: '' },
        { start: 1, end: 3, text: '' }
      ])
    ).toThrow();
  });
});
