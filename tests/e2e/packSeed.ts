import fs from 'node:fs';
import path from 'node:path';
import { parseCardMarkdown } from '../../src/entities/card/model';
import { StudyStore } from '../../src/entities/store/studyStore';
import { REPO_ROOT } from './helpers';

export const PACK_DAY = '2026-12-24';
export const FIXTURE_DURATION_S = 36;
export const LEGACY_SAMPLE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'vault-sample');

/**
 * Seed a private StudyStore from the synthetic capture sample in
 * tests/fixtures/vault-sample, adding the metadata the current app records on
 * capture (duration 36s, 30s audio window, whisper-cli source).
 */
export function seedStoreFromSample(userDataDir: string): void {
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  try {
    const cardsDir = path.join(LEGACY_SAMPLE_DIR, 'cards', PACK_DAY);
    const files = fs
      .readdirSync(cardsDir)
      .filter((name) => name.endsWith('.md'))
      .sort();
    for (const file of files) {
      const cardPath = path.join(cardsDir, file);
      const card = parseCardMarkdown(fs.readFileSync(cardPath, 'utf8'));
      if (!card) throw new Error(`cannot parse legacy card: ${file}`);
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
        durationSeconds: FIXTURE_DURATION_S,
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
  } finally {
    store.close();
  }
}
