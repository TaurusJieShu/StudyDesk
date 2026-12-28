import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createCardRecord,
  nightlyIndexMarkdown,
  relativeAudioPath,
  relativeImagePath,
  serializeCardMarkdown
} from '../../src/entities/card/model';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { exportMaterialPack, renderTranscriptMarkdown } from '../../src/entities/store/exportPack';
import { migrateLegacyVault } from '../../src/entities/store/legacyVault';
import { buildSessionMaterial, pngPixelSize } from '../../src/entities/store/sessionMaterial';
import { StudyStore } from '../../src/entities/store/studyStore';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const DAY = '2026-12-24';
const CARD_ID = '20261224-203045-a1b2';

let tmpRoot: string;
let store: StudyStore;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-store-'));
  store = new StudyStore(path.join(tmpRoot, 'userdata', 'store'));
  store.init();
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function saveCard(id = CARD_ID, overrides: Partial<Parameters<StudyStore['saveCard']>[0]> = {}) {
  return store.saveCard({
    id,
    day: DAY,
    created: '2026-12-24T20:30:45+08:00',
    course: '数据结构 · 第 12 讲',
    courseUrl: 'https://www.bilibili.com/video/BV1cmUUzLEoY/',
    anchorSeconds: 754,
    width: 640,
    height: 360,
    png: TINY_PNG,
    ...overrides
  });
}

describe('StudyStore (private material store)', () => {
  it('saves PNG + SQLite row outside the vault and reads the card back', () => {
    const saved = saveCard();
    expect(saved.card.image).toBe(`assets/${DAY}/${CARD_ID}.png`);
    expect(saved.card.source).toBe('webview');
    expect(saved.card.anchor).toBe('12:34');
    expect(saved.card.note).toBe('');
    expect(saved.writeMs).toBeLessThan(100);
    expect(fs.existsSync(saved.imagePath)).toBe(true);
    expect(fs.readFileSync(saved.imagePath).equals(TINY_PNG)).toBe(true);
    expect(saved.imagePath.startsWith(store.root)).toBe(true);

    const cards = store.listDay(DAY);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.id).toBe(CARD_ID);
    expect(cards[0]?.courseUrl).toBe('https://www.bilibili.com/video/BV1cmUUzLEoY/');
    expect(store.readCard(DAY, CARD_ID)?.anchorSeconds).toBe(754);
    expect(store.findCardDay(CARD_ID)).toBe(DAY);
    expect(store.findCardDay('missing')).toBeNull();
    expect(store.countAll()).toBe(1);
  });

  it('supports jpg captures without changing the card shape', () => {
    const saved = saveCard('20261224-203100-c3d4', { imageExtension: 'jpg', source: 'extension' });
    expect(saved.card.image).toBe(`assets/${DAY}/20261224-203100-c3d4.jpg`);
    expect(saved.card.source).toBe('extension');
  });

  it('updates the note in place under 100ms without snapshots or temp files', () => {
    saveCard(CARD_ID);
    saveCard('20261224-203100-c3d4');
    const before = fs.readdirSync(store.root).sort();
    const result = store.updateNote(DAY, CARD_ID, '中序遍历：左 → 根 → 右');
    expect(result.card.note).toBe('中序遍历：左 → 根 → 右');
    expect(result.writeMs).toBeLessThan(100);
    expect(fs.readdirSync(store.root).sort()).toEqual(before);
    expect(store.readCard(DAY, CARD_ID)?.note).toBe('中序遍历：左 → 根 → 右');
    expect(store.readCard(DAY, '20261224-203100-c3d4')?.note).toBe('');

    const leftovers = fs
      .readdirSync(path.join(store.root, 'assets', DAY))
      .filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('attaches transcript + audio and survives reopening the database', () => {
    saveCard();
    const audioRel = store.writeAudio(DAY, CARD_ID, Buffer.from('RIFF....'));
    expect(audioRel).toBe(`audio/${DAY}/${CARD_ID}.wav`);
    store.setTranscript(
      DAY,
      CARD_ID,
      [
        { time: 0, text: '同学们好,' },
        { time: 2, text: '今天讲二叉树。' }
      ],
      audioRel
    );
    store.close();
    const fresh = new StudyStore(store.root);
    fresh.init();
    try {
      const cards = fresh.listDay(DAY);
      expect(cards[0]?.transcript).toEqual([
        { time: 0, text: '同学们好,' },
        { time: 2, text: '今天讲二叉树。' }
      ]);
      expect(cards[0]?.audio).toBe(`audio/${DAY}/${CARD_ID}.wav`);
      expect(fs.existsSync(fresh.resolveAsset(audioRel))).toBe(true);
    } finally {
      fresh.close();
    }
  });

  it('keeps card writes well under the 100ms budget', () => {
    const samples: number[] = [];
    for (let index = 0; index < 8; index += 1) {
      const saved = saveCard(`20261224-2031${String(index).padStart(2, '0')}-a1b2`);
      samples.push(saved.writeMs);
    }
    samples.sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)] ?? 999;
    expect(median).toBeLessThan(100);
  });

  it('refuses to resolve paths outside the store root', () => {
    expect(() => store.resolveAsset('../../etc/passwd')).toThrow(/outside study store/);
    expect(() => store.resolveAsset('assets/../../../secret.md')).toThrow(/outside study store/);
  });
});

function writeLegacyVault(vaultRoot: string, options: { withImage?: boolean } = {}): void {
  const withImage = options.withImage ?? true;
  const card = createCardRecord({
    id: CARD_ID,
    day: DAY,
    created: '2026-12-24T20:30:45+08:00',
    source: 'webview',
    course: '数据结构 · 第 12 讲',
    courseUrl: 'https://www.bilibili.com/video/BV1cmUUzLEoY/',
    anchorSeconds: 754,
    image: relativeImagePath(DAY, CARD_ID),
    audio: relativeAudioPath(DAY, CARD_ID),
    width: 640,
    height: 360,
    note: '中序遍历：左 → 根 → 右',
    transcript: [
      { time: 0, text: '同学们好,' },
      { time: 3, text: '今天学习中序遍历。' }
    ],
    captions: ['[0:00] 同学们好']
  });
  const cardDir = path.join(vaultRoot, 'cards', DAY);
  fs.mkdirSync(cardDir, { recursive: true });
  fs.writeFileSync(path.join(cardDir, `${CARD_ID}.md`), serializeCardMarkdown(card));
  if (withImage) {
    const assetDir = path.join(vaultRoot, 'assets', DAY);
    fs.mkdirSync(assetDir, { recursive: true });
    fs.writeFileSync(path.join(assetDir, `${CARD_ID}.png`), TINY_PNG);
  }
  const audioDir = path.join(vaultRoot, 'audio', DAY);
  fs.mkdirSync(audioDir, { recursive: true });
  fs.writeFileSync(path.join(audioDir, `${CARD_ID}.wav`), Buffer.from('RIFF-legacy'));
  fs.writeFileSync(path.join(vaultRoot, `${DAY}.md`), nightlyIndexMarkdown(DAY, [card]));
  const noteDir = path.join(vaultRoot, 'notes', '数据结构', '数据结构（第 3 版）');
  fs.mkdirSync(noteDir, { recursive: true });
  fs.writeFileSync(
    path.join(noteDir, '12.2 二叉树的中序遍历-预习.md'),
    '---\nstudydesk: note\nkind: "预习"\n---\n\n# 已有成品笔记\n'
  );
}

describe('migrateLegacyVault', () => {
  it('imports the v0.1 ledger into StudyStore, removes it from the vault and keeps notes/', () => {
    const vaultRoot = path.join(tmpRoot, 'vault');
    writeLegacyVault(vaultRoot);

    const report = migrateLegacyVault(vaultRoot, store);
    expect(report.legacy).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.imported).toBe(1);
    expect(report.skipped).toBe(0);
    expect(report.days).toEqual([DAY]);
    expect(report.removed).toEqual(
      expect.arrayContaining(['cards/', 'audio/', `assets/${DAY}/`, `${DAY}.md`])
    );
    expect(report.notesKept).toBe(1);

    // vault now holds finished notes only
    expect(fs.existsSync(path.join(vaultRoot, 'cards'))).toBe(false);
    expect(fs.existsSync(path.join(vaultRoot, 'audio'))).toBe(false);
    expect(fs.existsSync(path.join(vaultRoot, 'assets'))).toBe(false);
    expect(fs.existsSync(path.join(vaultRoot, `${DAY}.md`))).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          vaultRoot,
          'notes',
          '数据结构',
          '数据结构（第 3 版）',
          '12.2 二叉树的中序遍历-预习.md'
        )
      )
    ).toBe(true);

    // private store has the card and its evidence
    const stored = store.readCard(DAY, CARD_ID);
    expect(stored).toMatchObject({
      id: CARD_ID,
      source: 'webview',
      note: '中序遍历：左 → 根 → 右',
      image: `assets/${DAY}/${CARD_ID}.png`,
      audio: `audio/${DAY}/${CARD_ID}.wav`,
      anchor: '12:34',
      captions: ['[0:00] 同学们好']
    });
    expect(stored?.transcript).toEqual([
      { time: 0, text: '同学们好,' },
      { time: 3, text: '今天学习中序遍历。' }
    ]);
    expect(fs.existsSync(store.resolveAsset(`assets/${DAY}/${CARD_ID}.png`))).toBe(true);
    expect(fs.readFileSync(store.resolveAsset(`audio/${DAY}/${CARD_ID}.wav`), 'utf8')).toBe(
      'RIFF-legacy'
    );

    const second = migrateLegacyVault(vaultRoot, store);
    expect(second.legacy).toBe(false);
    expect(second.imported).toBe(0);
    expect(second.notesKept).toBe(1);
  });

  it('keeps the legacy ledger intact when an import fails so nothing is lost', () => {
    const vaultRoot = path.join(tmpRoot, 'vault-broken');
    writeLegacyVault(vaultRoot, { withImage: false });
    const report = migrateLegacyVault(vaultRoot, store);
    expect(report.legacy).toBe(true);
    expect(report.imported).toBe(0);
    expect(report.errors).toHaveLength(1);
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(path.join(vaultRoot, 'cards', DAY, `${CARD_ID}.md`))).toBe(true);
    expect(fs.existsSync(path.join(vaultRoot, `${DAY}.md`))).toBe(true);
    expect(report.notesKept).toBe(1);
  });
});

describe('session material + export pack', () => {
  function seedStore(): { vaultRoot: string } {
    const vaultRoot = path.join(tmpRoot, 'vault-export');
    new NotesVault(vaultRoot).init();
    saveCard(CARD_ID, {
      course: '12.2 二叉树的中序遍历 · 数据结构（第 3 版）',
      note: '中序遍历：左 → 根 → 右',
      transcript: [
        { time: 3, text: '先遍历左子树,' },
        { time: 5, text: '再访问根节点。' }
      ],
      captions: ['[0:03] 先遍历左子树']
    });
    const audioRel = store.writeAudio(DAY, CARD_ID, Buffer.from('RIFF-audio'));
    store.setAudioPath(DAY, CARD_ID, audioRel);
    saveCard('20261224-203100-c3d4', {
      course: '12.2 二叉树的中序遍历 · 数据结构（第 3 版）',
      anchorSeconds: 26,
      note: '示例：D → B → E → A → C → F'
    });
    return { vaultRoot };
  }

  it('builds a typed session material with real pixel sizes and note targets', () => {
    const { vaultRoot } = seedStore();
    const material = buildSessionMaterial({
      store,
      vaultRoot,
      day: DAY,
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历'
    });
    expect(material.schema).toBe('studydesk-material-v1');
    expect(material.counts.cards).toBe(2);
    expect(material.noteTargets).toEqual({
      note: 'notes/数据结构/数据结构（第 3 版）/12.2 二叉树的中序遍历.md'
    });
    expect(material.cards[0]).toMatchObject({
      id: CARD_ID,
      source: 'webview',
      anchor: '12:34',
      anchorSeconds: 754,
      note: '中序遍历：左 → 根 → 右',
      audio: `audio/${DAY}/${CARD_ID}.wav`
    });
    expect(material.cards[0]?.image).toEqual({
      path: `assets/${DAY}/${CARD_ID}.png`,
      pixels: { width: 1, height: 1 },
      rect: { width: 640, height: 360 }
    });
    expect(material.cards[0]?.transcript).toHaveLength(2);
    expect(material.cards[0]?.captions).toEqual(['[0:03] 先遍历左子树']);
    expect(pngPixelSize(TINY_PNG)).toEqual({ width: 1, height: 1 });
  });

  it('exports session.json + transcript.md + prompt.md + screenshots and never writes into the vault', () => {
    const { vaultRoot } = seedStore();
    const exportRoot = path.join(tmpRoot, 'exports');
    const result = exportMaterialPack({
      store,
      vaultRoot,
      day: DAY,
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历',
      exportRoot,
      apiBase: 'http://127.0.0.1:47821'
    });
    expect(result.ok).toBe(true);
    expect(result.cardCount).toBe(2);
    const dir = result.dir!;
    expect(dir).toBe(path.join(exportRoot, `${DAY} 12.2 二叉树的中序遍历`));
    expect(fs.existsSync(path.join(dir, 'session.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'transcript.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'prompt.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'assets', DAY, `${CARD_ID}.png`))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'assets', DAY, `${CARD_ID}.png`)).equals(TINY_PNG)).toBe(
      true
    );

    const session = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')) as {
      schema: string;
      cards: Array<{ id: string; note: string }>;
    };
    expect(session.schema).toBe('studydesk-material-v1');
    expect(session.cards).toHaveLength(2);
    expect(session.cards[0]?.note).toBe('中序遍历：左 → 根 → 右');

    const transcript = fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8');
    expect(transcript).toContain('这是证据，不是成品笔记');
    expect(transcript).toContain('- [0:03] 先遍历左子树,');
    expect(transcript).toContain('先遍历左子树');

    const prompt = fs.readFileSync(path.join(dir, 'prompt.md'), 'utf8');
    expect(prompt).toContain('一篇可以直接学习的 Markdown');
    expect(prompt).toContain('notes/数据结构/数据结构（第 3 版）/12.2 二叉树的中序遍历.md');
    expect(prompt).toContain('studydesk://skills/video-notes/SKILL.md');
    expect(prompt).toContain('next_offset');
    expect(prompt).toContain('mark_task_distilled');
    expect(prompt).toContain(dir);
    expect(result.promptText).toBe(prompt.trimEnd());

    // vault has only the notes directory (no ledger, no pack)
    expect(fs.readdirSync(vaultRoot)).toEqual(['notes']);
    expect(fs.readdirSync(path.join(vaultRoot, 'notes'))).toEqual([]);
  });

  it('renders transcript markdown with sentence anchors and refuses empty days', () => {
    const { vaultRoot } = seedStore();
    const material = buildSessionMaterial({
      store,
      vaultRoot,
      day: DAY,
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历'
    });
    const md = renderTranscriptMarkdown(material);
    expect(md).toContain('## 素材 1 · 锚点 12:34（视频 754s）');
    expect(md).toContain('- [0:03] 先遍历左子树,');
    expect(md).toContain('- [0:05] 再访问根节点。');
    expect(md).toContain('ASR 错字不代表老师讲错');

    const empty = exportMaterialPack({
      store,
      vaultRoot,
      day: '2026-12-25',
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历',
      exportRoot: path.join(tmpRoot, 'exports'),
      apiBase: 'http://127.0.0.1:47821'
    });
    expect(empty.ok).toBe(false);
    expect(empty.error).toContain('还没有素材卡片');
  });
});
