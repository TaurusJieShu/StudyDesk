import fs from 'node:fs';
import path from 'node:path';
import { parseCardMarkdown } from '../card/model';
import { StudyStore } from '../store/studyStore';
import { buildPacks } from './pack';
import {
  buildSyntheticDemoSample,
  SYNTHETIC_DEMO_COURSE,
  SYNTHETIC_DEMO_DAY,
  SYNTHETIC_DEMO_DURATION_SECONDS,
  SYNTHETIC_DEMO_NOTICE,
  SYNTHETIC_DEMO_URL
} from './demoSample';

export const DEMO_PACK_NOTICE =
  '演示素材（非真实课程全片）：来自 tests/fixtures/vault-sample 的 3 张合成捕获 PNG + 30 秒音频 / 13 段转录；只有 3 个采样帧（0:03 / 0:14 / 0:26）与 0:00–0:30 音频窗口（课程时长 36s，缺口 0:30–0:36）。覆盖不完整，不可当作完整视频备料。';

export interface DemoPackResult {
  storeRoot: string;
  packId: string;
  cards: number;
  notice: string;
}

/**
 * Seed an isolated demo store from tests/fixtures/vault-sample. Never touches
 * the real StudyDesk user data directory.
 */
export function seedDemoPack(options: {
  storeRoot: string;
  /** Optional source-tree sample; when omitted/missing the built-in synthetic sample is used. */
  sampleDir?: string;
  durationSeconds?: number;
}): DemoPackResult {
  const storeRoot = path.resolve(options.storeRoot);
  const sampleDir = options.sampleDir ? path.resolve(options.sampleDir) : '';
  const cardsDir = sampleDir ? path.join(sampleDir, 'cards', '2026-12-24') : '';
  if (!cardsDir || !fs.existsSync(cardsDir)) {
    return seedSyntheticDemoPack(storeRoot, options.durationSeconds);
  }
  fs.rmSync(storeRoot, { recursive: true, force: true });
  const store = new StudyStore(storeRoot);
  store.init();
  try {
    const files = fs
      .readdirSync(cardsDir)
      .filter((name) => name.endsWith('.md'))
      .sort();
    for (const file of files) {
      const cardPath = path.join(cardsDir, file);
      const card = parseCardMarkdown(fs.readFileSync(cardPath, 'utf8'));
      if (!card) throw new Error(`无法解析演示卡片：${file}`);
      const cardDir = path.dirname(cardPath);
      const png = fs.readFileSync(path.resolve(cardDir, card.image));
      const hasTranscript = card.transcript.length > 0;
      store.saveCard({
        id: card.id,
        day: card.day,
        created: card.created,
        source: card.source,
        course: card.course,
        courseUrl: card.courseUrl,
        anchorSeconds: card.anchorSeconds,
        width: card.width,
        height: card.height,
        note: card.note,
        captions: card.captions,
        transcript: card.transcript,
        durationSeconds: options.durationSeconds ?? 36,
        transcriptSource: hasTranscript ? 'whisper-cli · ggml-large-v3-q5_0.bin' : null,
        png
      });
      if (card.audio) {
        const audioRel = store.writeAudio(
          card.day,
          card.id,
          fs.readFileSync(path.resolve(cardDir, card.audio)),
          'wav'
        );
        store.setTranscript(card.day, card.id, card.transcript, audioRel, {
          audioWindowStart: 0,
          audioDurationSeconds: 30,
          transcriptSource: 'whisper-cli · ggml-large-v3-q5_0.bin'
        });
      }
    }
    const pack = buildPacks(store.listAllWithMeta())[0];
    if (!pack) throw new Error('演示素材没有生成任何 pack');
    return {
      storeRoot,
      packId: pack.manifest.pack,
      cards: pack.cards.length,
      notice: DEMO_PACK_NOTICE
    };
  } finally {
    store.close();
  }
}

/**
 * M06: packaged apps must not depend on the source tree or
 * `npm run build`. The embedded synthetic sample is copied into the isolated
 * (user-writable) demo store on first run.
 */
export function seedSyntheticDemoPack(storeRoot: string, durationSeconds?: number): DemoPackResult {
  const resolvedStoreRoot = path.resolve(storeRoot);
  fs.rmSync(resolvedStoreRoot, { recursive: true, force: true });
  const store = new StudyStore(resolvedStoreRoot);
  store.init();
  try {
    const sample = buildSyntheticDemoSample();
    for (const card of sample) {
      store.saveCard({
        id: card.id,
        day: SYNTHETIC_DEMO_DAY,
        created: card.created,
        source: 'webview',
        course: SYNTHETIC_DEMO_COURSE,
        courseUrl: SYNTHETIC_DEMO_URL,
        anchorSeconds: card.anchorSeconds,
        width: 160,
        height: 90,
        note: card.note,
        durationSeconds: durationSeconds ?? SYNTHETIC_DEMO_DURATION_SECONDS,
        png: card.png
      });
      if (card.audio) {
        const audioRel = store.writeAudio(SYNTHETIC_DEMO_DAY, card.id, card.audio, 'wav');
        store.setTranscript(SYNTHETIC_DEMO_DAY, card.id, card.transcript, audioRel, {
          audioWindowStart: card.audioWindowStart,
          audioDurationSeconds: card.audioDurationSeconds,
          transcriptSource: 'synthetic-demo · 内置合成样本（非真实录音）'
        });
      }
    }
    const pack = buildPacks(store.listAllWithMeta())[0];
    if (!pack) throw new Error('内置合成演示样本没有生成任何 pack');
    return {
      storeRoot: resolvedStoreRoot,
      packId: pack.manifest.pack,
      cards: pack.cards.length,
      notice: SYNTHETIC_DEMO_NOTICE
    };
  } finally {
    store.close();
  }
}
