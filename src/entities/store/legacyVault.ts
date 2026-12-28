import fs from 'node:fs';
import path from 'node:path';
import { parseCardMarkdown, type CardRecord } from '../card/model';
import type { StudyStore } from './studyStore';

export interface LegacyVaultReport {
  legacy: boolean;
  imported: number;
  skipped: number;
  days: string[];
  removed: string[];
  notesKept: number;
  errors: string[];
}

function rmrf(target: string): boolean {
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}

function countNotes(vaultRoot: string): number {
  const notesDir = path.join(vaultRoot, 'notes');
  if (!fs.existsSync(notesDir)) return 0;
  let count = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith('.md')) count += 1;
    }
  };
  walk(notesDir);
  return count;
}

/**
 * v0.1 wrote the capture ledger (cards/, assets/<day>/, audio/, <day>.md)
 * straight into the vault. The vault is only for finished notes now, so the
 * ledger is imported into the private StudyStore (SQLite + assets) and removed
 * from the vault. `notes/` is never touched.
 */
export function migrateLegacyVault(vaultRoot: string, store: StudyStore): LegacyVaultReport {
  const root = path.resolve(vaultRoot);
  const report: LegacyVaultReport = {
    legacy: false,
    imported: 0,
    skipped: 0,
    days: [],
    removed: [],
    notesKept: 0,
    errors: []
  };
  if (!fs.existsSync(root)) return report;

  const cardsDir = path.join(root, 'cards');
  const audioDir = path.join(root, 'audio');
  const assetsDir = path.join(root, 'assets');
  const hasCards = fs.existsSync(cardsDir);
  const hasAudio = fs.existsSync(audioDir);
  const dayDirs: string[] = [];
  if (hasCards) {
    for (const entry of fs.readdirSync(cardsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) dayDirs.push(entry.name);
    }
  }
  const legacyDayAssets: string[] = [];
  if (fs.existsSync(assetsDir)) {
    for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name)) {
        legacyDayAssets.push(entry.name);
      }
    }
  }
  const nightlyIndexes: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2}\.md$/.test(entry.name)) continue;
    try {
      const text = fs.readFileSync(path.join(root, entry.name), 'utf8');
      if (/^---\r?\n[\s\S]*?studydesk:\s*"?nightly"?/.test(text)) nightlyIndexes.push(entry.name);
    } catch {
      // unreadable index: leave it alone
    }
  }
  const legacy = hasCards || hasAudio || legacyDayAssets.length > 0 || nightlyIndexes.length > 0;
  report.legacy = legacy;
  if (!legacy) {
    report.notesKept = countNotes(root);
    return report;
  }

  for (const day of dayDirs) {
    const dayCardsDir = path.join(cardsDir, day);
    for (const entry of fs.readdirSync(dayCardsDir)) {
      if (!entry.endsWith('.md')) continue;
      const cardFile = path.join(dayCardsDir, entry);
      let card: CardRecord | null = null;
      try {
        card = parseCardMarkdown(fs.readFileSync(cardFile, 'utf8'));
      } catch (error) {
        report.errors.push(
          `${day}/${entry}: ${error instanceof Error ? error.message : String(error)}`
        );
        continue;
      }
      if (!card) {
        report.skipped += 1;
        continue;
      }
      if (store.readCard(day, card.id)) {
        report.skipped += 1;
        continue;
      }
      const cardDir = path.dirname(cardFile);
      const imageAbs = path.resolve(cardDir, card.image);
      const audioAbs = card.audio ? path.resolve(cardDir, card.audio) : null;
      if (!fs.existsSync(imageAbs)) {
        report.errors.push(`${day}/${card.id}: 图片缺失，跳过`);
        report.skipped += 1;
        continue;
      }
      try {
        const png = fs.readFileSync(imageAbs);
        store.saveCard({
          id: card.id,
          day: card.day || day,
          created: card.created,
          source: card.source === 'extension' ? 'extension' : 'webview',
          course: card.course,
          courseUrl: card.courseUrl,
          anchorSeconds: card.anchorSeconds,
          image: '',
          captions: card.captions,
          transcript: card.transcript,
          note: card.note,
          width: card.width,
          height: card.height,
          png
        });
        if (audioAbs && fs.existsSync(audioAbs)) {
          const ext = path.extname(audioAbs).replace('.', '') || 'wav';
          const audioRel = store.writeAudio(
            card.day || day,
            card.id,
            fs.readFileSync(audioAbs),
            ext
          );
          store.setAudioPath(card.day || day, card.id, audioRel);
        }
        report.imported += 1;
        if (!report.days.includes(day)) report.days.push(day);
      } catch (error) {
        report.errors.push(
          `${day}/${card.id}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  // Never delete the only copy of a card when an import failed.
  if (report.errors.length === 0) {
    if (rmrf(cardsDir)) report.removed.push('cards/');
    if (rmrf(audioDir)) report.removed.push('audio/');
    for (const day of legacyDayAssets) {
      if (rmrf(path.join(assetsDir, day))) report.removed.push(`assets/${day}/`);
    }
    try {
      if (fs.existsSync(assetsDir) && fs.readdirSync(assetsDir).length === 0) {
        fs.rmdirSync(assetsDir);
        report.removed.push('assets/');
      }
    } catch {
      // non-empty assets dir belongs to something else; leave it
    }
    for (const name of nightlyIndexes) {
      if (rmrf(path.join(root, name))) report.removed.push(name);
    }
  }
  report.notesKept = countNotes(root);
  return report;
}
