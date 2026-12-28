import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  PaperProgressV2,
  PracticeV2Result,
  SubmitAttemptV2Input,
  SubmitAttemptV2Result
} from '../../src/shared/practiceV2';
import {
  PRACTICE_V2_IPC,
  PRACTICE_V2_IPC_CHANNELS,
  type OpenEvidenceV2Input,
  type RevealExportV2Input,
  PRACTICE_V2_ERROR_RETRYABLE,
  PRACTICE_V2_UI_VERSION_STORAGE_KEY,
  PracticeV2ErrorCode,
  normalizePracticeV2UiVersion,
  recoverPracticeV2Error
} from '../../src/shared/practiceV2';
import { createPracticeV2FixtureClient } from '../../src/renderer/src/modules/practice-v2/fixtures';
import {
  isPracticeV2ShortcutAllowed,
  resolvePracticeV2TopLayer
} from '../../src/renderer/src/modules/practice-v2/ports';
import { PracticeService } from '../../src/plugins/practice/service';
import {
  replayScheduleFromAttempts,
  updateScheduleAfterAttempt
} from '../../src/plugins/practice/scheduler';
import { PracticeV2AssetStore } from '../../src/plugins/practice-v2/assetsV2';
import {
  PracticeV2Exporter,
  type ExportSheetSnapshotV2,
  type PdfPrinterV2
} from '../../src/plugins/practice-v2/exportV2';
import { PracticeV2Service } from '../../src/plugins/practice-v2/serviceV2';
import {
  registerPracticeV2Ipc,
  type PracticeV2IpcInvoker
} from '../../src/plugins/practice-v2/ipcV2';
import { examCutoffIsoForDate } from '../../src/plugins/practice-v2/validationV2';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-practice-v2-unit-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface Fixture {
  root: string;
  userDataDir: string;
  dbPath: string;
  service: PracticeV2Service;
  base: PracticeService;
  setNow: (date: Date) => void;
  close: () => void;
}

function setupFixture(name: string, initialNow: Date, pdfPrinter?: PdfPrinterV2 | null): Fixture {
  const root = path.join(tmpRoot, name);
  const userDataDir = path.join(root, 'userdata');
  const dbPath = path.join(userDataDir, 'store', 'studydesk.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  let clock = new Date(initialNow);
  const base = new PracticeService({
    dbPath,
    userDataDir,
    now: () => new Date(clock)
  });
  const service = new PracticeV2Service({
    dbPath,
    userDataDir,
    baseService: base,
    pdfPrinter: pdfPrinter ?? null,
    now: () => new Date(clock)
  });
  return {
    root,
    userDataDir,
    dbPath,
    service,
    base,
    setNow: (date) => {
      clock = new Date(date);
    },
    close: () => {
      service.close();
      base.close();
    }
  };
}

function unwrap<T>(result: PracticeV2Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
}

function expectFailure(result: PracticeV2Result<unknown>, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.code).toBe(code);
}

async function createQuestion(
  service: PracticeV2Service,
  overrides: Partial<{
    subject: string;
    stem: string;
    answer: string;
    type: 'single' | 'multi' | 'blank' | 'essay';
    initialRootCause:
      'concept_confusion' | 'approach_blocked' | 'misread' | 'calculation' | 'memory_fade' | null;
  }> = {}
): Promise<string> {
  const result = await service.createQuestionV2({
    subject: overrides.subject ?? '概率论',
    module: '随机变量',
    chapter: '条件概率',
    topic: '贝叶斯',
    type: overrides.type ?? 'single',
    stem: overrides.stem ?? '条件概率下的后验概率公式是什么？',
    options: ['全概率公式', '贝叶斯公式'],
    answer: overrides.answer ?? 'B',
    analysis: '由条件概率定义与全概率公式可得。',
    initialRootCause: overrides.initialRootCause ?? 'concept_confusion'
  });
  return unwrap(result).question.id;
}

async function startPaper(
  service: PracticeV2Service,
  questionIds: string[],
  options: Partial<{
    examDate: string | null;
    hesitateThresholdSeconds: 0 | 30 | 45 | 60 | 90;
  }> = {}
): Promise<PaperProgressV2> {
  return unwrap(
    await service.startSessionV2({
      mode: 'custom',
      questionIds,
      examDate: options.examDate ?? null,
      hesitateThresholdSeconds: options.hesitateThresholdSeconds
    })
  );
}

function submitInput(
  paper: PaperProgressV2,
  questionId: string,
  requestId: string,
  overrides: Partial<{
    expectedVersion: number;
    userAnswer: string;
    activeMs: number;
    recallGrade: 1 | 2 | 3 | 4;
    manualHesitant: boolean;
    userDismissedHesitation: boolean;
    processTags: Array<'guessed' | 'no_idea' | 'revisit'>;
    rootCauses: Array<
      'concept_confusion' | 'approach_blocked' | 'misread' | 'calculation' | 'memory_fade'
    >;
    scratchpadText: string;
    reflectionNote: string;
  }> = {}
) {
  const item = paper.items.find((entry) => entry.questionId === questionId);
  if (!item) throw new Error('paper item missing');
  return {
    requestId,
    paperId: paper.paper.id,
    questionId,
    expectedVersion: overrides.expectedVersion ?? item.version,
    userAnswer: overrides.userAnswer ?? 'B',
    activeMs: overrides.activeMs ?? 5000,
    recallGrade: overrides.recallGrade ?? 3,
    manualHesitant: overrides.manualHesitant ?? false,
    userDismissedHesitation: overrides.userDismissedHesitation ?? false,
    processTags: overrides.processTags ?? [],
    rootCauses: overrides.rootCauses ?? ['concept_confusion'],
    scratchpadText: overrides.scratchpadText ?? '',
    reflectionNote: overrides.reflectionNote ?? ''
  };
}

function makePng(width: number, height: number, rgba?: [number, number, number, number]): Buffer {
  const png = new PNG({ width, height });
  const color = rgba ?? [32, 96, 160, 255];
  for (let offset = 0; offset < png.data.length; offset += 4) {
    png.data[offset] = color[0];
    png.data[offset + 1] = color[1];
    png.data[offset + 2] = color[2];
    png.data[offset + 3] = color[3];
  }
  return PNG.sync.write(png);
}

function makeJpeg(width: number, height: number, comment: string): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) {
    data[offset] = 24;
    data[offset + 1] = 144;
    data[offset + 2] = 96;
    data[offset + 3] = 255;
  }
  return Buffer.from(jpeg.encode({ data, width, height, comments: [comment] }, 80).data);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    const lookup = CRC_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = lookup ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function injectPngTextChunk(png: Buffer, key: string, text: string): Buffer {
  const type = Buffer.from('tEXt', 'ascii');
  const data = Buffer.from(`${key}\u0000${text}`, 'latin1');
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  type.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([type, data])), 8 + data.length);
  const ihdrEnd = 8 + 12 + 13;
  return Buffer.concat([png.subarray(0, ihdrEnd), chunk, png.subarray(ihdrEnd)]);
}

function pngHeaderWithDimensions(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function createTrigger(fixture: Fixture, name: string, sql: string): void {
  fixture.base.runWriteSync((ctx) => {
    ctx.db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    ctx.db.exec(sql);
  });
}

function dropTrigger(fixture: Fixture, name: string): void {
  fixture.base.runWriteSync((ctx) => {
    ctx.db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  });
}

describe('Practice V2 backend foundation', () => {
  it('freezes shared channels, retryability, fixtures and shortcut/layer guards', async () => {
    expect(new Set(PRACTICE_V2_IPC_CHANNELS).size).toBe(PRACTICE_V2_IPC_CHANNELS.length);
    expect(PRACTICE_V2_IPC_CHANNELS.every((channel) => channel.startsWith('practice-v2:'))).toBe(
      true
    );
    expect(Object.keys(PRACTICE_V2_ERROR_RETRYABLE).sort()).toEqual(
      Object.values(PracticeV2ErrorCode).sort()
    );
    expect(PRACTICE_V2_ERROR_RETRYABLE.STALE_VERSION).toBe(true);
    expect(PRACTICE_V2_ERROR_RETRYABLE.ALREADY_ANSWERED).toBe(false);
    expect(PRACTICE_V2_ERROR_RETRYABLE.UNSAFE_ASSET).toBe(false);
    expect(recoverPracticeV2Error(PracticeV2ErrorCode.STALE_VERSION)[0]?.action).toBe('reload');
    expect(recoverPracticeV2Error(PracticeV2ErrorCode.QUESTION_UNAVAILABLE)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'reselect' }),
        expect.objectContaining({ action: 'finish' })
      ])
    );
    expect(recoverPracticeV2Error(PracticeV2ErrorCode.UNSAFE_ASSET)).toEqual([
      expect.objectContaining({ action: 'reenter' })
    ]);
    expect(
      recoverPracticeV2Error(PracticeV2ErrorCode.STALE_VERSION).map((item) => item.action)
    ).toEqual(['reload', 'retry']);
    expect(recoverPracticeV2Error(PracticeV2ErrorCode.PAPER_COMPLETED)).toHaveLength(2);
    expect(PRACTICE_V2_UI_VERSION_STORAGE_KEY).toBe('studydesk.practice.uiVersion');
    expect(normalizePracticeV2UiVersion(undefined)).toBe('v2');
    expect(normalizePracticeV2UiVersion('legacy')).toBe('legacy');
    expect(normalizePracticeV2UiVersion('anything-else')).toBe('v2');

    const client = createPracticeV2FixtureClient();
    const dashboard = unwrap(await client.getDashboardV2());
    expect(dashboard.daily.suggestedQuestionIds).toHaveLength(dashboard.daily.suggestedCount);
    const baseContext = {
      scope: 'focus-prompt' as const,
      editableTarget: false,
      imeComposing: false,
      repeat: false,
      modifierPressed: false,
      nativeControlTarget: false,
      shortcutsSuspended: false
    };
    expect(isPracticeV2ShortcutAllowed('confirm-answer', baseContext)).toBe(true);
    expect(
      isPracticeV2ShortcutAllowed('confirm-answer', {
        ...baseContext,
        imeComposing: true
      })
    ).toBe(false);
    expect(
      isPracticeV2ShortcutAllowed('confirm-answer', {
        ...baseContext,
        repeat: true
      })
    ).toBe(false);
    expect(
      isPracticeV2ShortcutAllowed('confirm-answer', {
        ...baseContext,
        nativeControlTarget: true
      })
    ).toBe(false);
    expect(
      isPracticeV2ShortcutAllowed('confirm-answer', {
        ...baseContext,
        editableTarget: true
      })
    ).toBe(false);
    expect(
      resolvePracticeV2TopLayer({
        route: { name: 'focus', paperId: 'paper_fixture_active' },
        overlay: 'capture',
        confirm: null,
        drawerOpen: true
      })
    ).toBe('overlay');
    expect(
      resolvePracticeV2TopLayer({
        route: { name: 'library' },
        overlay: 'none',
        confirm: 'switch-legacy',
        drawerOpen: true
      })
    ).toBe('confirm');
  });

  it('starts a V2 paper and returns progress with explicit item states', async () => {
    const fixture = setupFixture('basic-progress', new Date('2026-12-28T10:00:00+08:00'));
    try {
      const questionId = await createQuestion(fixture.service);
      const progress = await startPaper(fixture.service, [questionId], {
        examDate: '2027-01-09',
        hesitateThresholdSeconds: 0
      });
      expect(progress.paper.questionIds).toEqual([questionId]);
      expect(progress.items).toHaveLength(1);
      expect(progress.items[0]).toMatchObject({
        status: 'pending',
        attemptId: null,
        version: 1
      });
      expect(progress.meta).toMatchObject({
        examDate: '2027-01-09',
        thresholdSeconds: 0,
        sessionMode: 'custom'
      });
      expect(progress.meta.examCutoffIso).toBe(
        examCutoffIsoForDate('2027-01-09', new Date(2026, 11, 28, 10, 0, 0))
      );
      expect(progress.isLegacy).toBe(false);
      expect(fixture.service.getPracticeV2Capabilities()).toEqual({
        ready: true,
        ipcOnly: true,
        httpRoutesMounted: false,
        aiDiagnosis: false,
        autoEvidenceLookup: false,
        pdfPrinting: false,
        mainProcessDrive: true,
        supportsOffline: true,
        supportsAiDiagnosis: false,
        supportedSessionModes: [
          'daily',
          'hesitant',
          'root_cause',
          'unpracticed',
          'custom',
          'single'
        ]
      });
      const originalStem = progress.items[0]?.question.stem;
      const edited = await fixture.base.updateQuestion({
        id: questionId,
        stem: '后来修改的题干'
      });
      expect(edited.ok).toBe(true);
      const reloaded = unwrap(await fixture.service.getPaperProgressV2(progress.paper.id));
      expect(reloaded.items[0]?.question.stem).toBe(originalStem);
      expect(reloaded.items[0]?.question.stem).not.toBe('后来修改的题干');
    } finally {
      fixture.close();
    }
  });

  it('rejects async callbacks inside the synchronous transaction and rolls back cleanly', async () => {
    const fixture = setupFixture('async-tx-rollback', new Date('2026-12-28T10:00:00+08:00'));
    try {
      const questionId = await createQuestion(fixture.service);
      expect(() =>
        fixture.base.runWriteSync(async () => {
          return questionId;
        })
      ).toThrow(/must be synchronous/);
      const dashboard = unwrap(await fixture.service.getDashboardV2());
      expect(dashboard.daily.unpracticed).toBe(1);
    } finally {
      fixture.close();
    }
  });

  it('is idempotent for requestId replay, survives restart, and rejects conflicting reuse', async () => {
    const fixture = setupFixture('idempotency', new Date('2026-12-28T10:00:00+08:00'));
    let paperId = '';
    let questionId = '';
    try {
      questionId = await createQuestion(fixture.service);
      const paper = await startPaper(fixture.service, [questionId]);
      paperId = paper.paper.id;
      const input = submitInput(paper, questionId, 'req_submit_001', {
        recallGrade: 3,
        activeMs: 44000
      });
      const invalidExtra = await fixture.service.submitAttemptV2({
        ...input,
        isCorrect: true,
        examDate: '2099-01-01'
      } as SubmitAttemptV2Input);
      expectFailure(invalidExtra, PracticeV2ErrorCode.INVALID_INPUT);
      const first = unwrap(await fixture.service.submitAttemptV2(input));
      const replay = unwrap(await fixture.service.submitAttemptV2(input));
      expect(replay.attemptId).toBe(first.attemptId);
      expect(replay.reflection.attemptId).toBe(first.attemptId);
      expect((await fixture.base.listAttempts(questionId)).attempts).toHaveLength(1);
      const conflict = await fixture.service.submitAttemptV2({
        ...input,
        userAnswer: 'A'
      });
      expectFailure(conflict, PracticeV2ErrorCode.CONFLICT);

      const second = await fixture.service.submitAttemptV2({
        ...input,
        requestId: 'req_submit_002'
      });
      expectFailure(second, PracticeV2ErrorCode.PAPER_COMPLETED);
    } finally {
      fixture.close();
    }

    const reopenBase = new PracticeService({
      dbPath: fixture.dbPath,
      userDataDir: fixture.userDataDir,
      now: () => new Date('2026-12-28T11:00:00+08:00')
    });
    const reopenService = new PracticeV2Service({
      dbPath: fixture.dbPath,
      userDataDir: fixture.userDataDir,
      baseService: reopenBase,
      now: () => new Date('2026-12-28T11:00:00+08:00')
    });
    try {
      const replayAfterRestart = unwrap(
        await reopenService.submitAttemptV2({
          requestId: 'req_submit_001',
          paperId,
          questionId,
          expectedVersion: 1,
          userAnswer: 'B',
          activeMs: 44000,
          recallGrade: 3,
          manualHesitant: false,
          userDismissedHesitation: false,
          processTags: [],
          rootCauses: ['concept_confusion'],
          scratchpadText: '',
          reflectionNote: ''
        })
      );
      expect(replayAfterRestart.attemptId).toBeTruthy();
      const attempts = (await reopenBase.listAttempts(questionId)).attempts;
      expect(attempts).toHaveLength(1);
    } finally {
      reopenService.close();
      reopenBase.close();
    }
  });

  it('allows only one attempt per paper/question when two callers race', async () => {
    const fixedNow = new Date('2026-12-28T10:00:00+08:00');
    const fixture = setupFixture('concurrent-submit', fixedNow);
    const base2 = new PracticeService({
      dbPath: fixture.dbPath,
      userDataDir: fixture.userDataDir,
      now: () => new Date(fixedNow)
    });
    const service2 = new PracticeV2Service({
      dbPath: fixture.dbPath,
      userDataDir: fixture.userDataDir,
      baseService: base2,
      now: () => new Date(fixedNow)
    });
    try {
      const firstQuestion = await createQuestion(fixture.service, { stem: '竞争题 A' });
      const secondQuestion = await createQuestion(fixture.service, { stem: '竞争题 B' });
      const paper = await startPaper(fixture.service, [firstQuestion, secondQuestion]);
      const inputA = submitInput(paper, firstQuestion, 'race-request-a');
      const inputB = submitInput(paper, firstQuestion, 'race-request-b');
      const [resultA, resultB] = await Promise.all([
        fixture.service.submitAttemptV2(inputA),
        service2.submitAttemptV2(inputB)
      ]);
      expect([resultA.ok, resultB.ok].filter(Boolean)).toHaveLength(1);
      const failed = resultA.ok ? resultB : resultA;
      expect(failed.ok).toBe(false);
      if (!failed.ok) {
        expect(failed.error.code).toBe(PracticeV2ErrorCode.ALREADY_ANSWERED);
      }
      const winningInput = resultA.ok ? inputA : inputB;
      const winningService = resultA.ok ? fixture.service : service2;
      const replay = unwrap(await winningService.submitAttemptV2(winningInput));
      expect(replay.attemptId).toBeTruthy();

      const attempts = (await fixture.base.listAttempts(firstQuestion)).attempts;
      expect(attempts).toHaveLength(1);
      const counts = fixture.base.runReadSync((ctx) => ({
        reflections: Number(
          (
            ctx.db
              .prepare('SELECT COUNT(*) AS count FROM practice_v2_attempt_reflections')
              .get() as { count: number }
          ).count
        ),
        idempotency: Number(
          (
            ctx.db.prepare('SELECT COUNT(*) AS count FROM practice_v2_idempotency').get() as {
              count: number;
            }
          ).count
        )
      }));
      expect(counts).toEqual({ reflections: 1, idempotency: 1 });
    } finally {
      service2.close();
      fixture.close();
    }
  });

  it('honors threshold boundaries, dismissal, manual hesitation, guessed, and grade 2', async () => {
    const fixture = setupFixture('thresholds', new Date('2026-12-28T10:00:00+08:00'));
    try {
      const ids: string[] = [];
      for (let index = 0; index < 6; index += 1) {
        ids.push(await createQuestion(fixture.service, { stem: `阈值边界题 ${index + 1}` }));
      }
      const paper = await startPaper(fixture.service, ids, { hesitateThresholdSeconds: 45 });
      const [id1, id2, id3, id4, id5, id6] = ids as [
        string,
        string,
        string,
        string,
        string,
        string
      ];

      const below = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paper, id1, 'r-below', { activeMs: 44900, recallGrade: 3 })
        )
      );
      expect(below.autoHesitated).toBe(false);
      expect(below.effectiveHesitant).toBe(false);

      const at = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paper, id2, 'r-at', { activeMs: 45000, recallGrade: 3 })
        )
      );
      expect(at.autoHesitated).toBe(true);
      expect(at.effectiveHesitant).toBe(true);
      expect(at.confidence).toBe('hesitant');
      expect(at.processTags).toContain('auto_hesitated');

      const dismissed = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paper, id3, 'r-dismissed', {
            activeMs: 60000,
            recallGrade: 3,
            userDismissedHesitation: true
          })
        )
      );
      expect(dismissed.autoHesitated).toBe(true);
      expect(dismissed.userDismissedHesitation).toBe(true);
      expect(dismissed.effectiveHesitant).toBe(false);
      expect(dismissed.confidence).toBe('sure');

      const manual = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paper, id4, 'r-manual', {
            activeMs: 1000,
            recallGrade: 4,
            manualHesitant: true
          })
        )
      );
      expect(manual.autoHesitated).toBe(false);
      expect(manual.effectiveHesitant).toBe(true);
      expect(manual.confidence).toBe('hesitant');

      const guessed = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paper, id5, 'r-guessed', {
            activeMs: 1000,
            recallGrade: 3,
            processTags: ['guessed']
          })
        )
      );
      expect(guessed.effectiveHesitant).toBe(true);
      expect(guessed.confidence).toBe('guessed');
      expect(guessed.reflection.rootCauses).toEqual(['concept_confusion']);

      const gradeTwo = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paper, id6, 'r-grade2', {
            activeMs: 1000,
            recallGrade: 2,
            rootCauses: []
          })
        )
      );
      expect(gradeTwo.originalCorrect).toBe(false);
      expect(gradeTwo.effectiveCorrect).toBe(false);
      expect(gradeTwo.effectiveHesitant).toBe(true);
      expect(gradeTwo.confidence).toBe('hesitant');
      const gradeTwoQuestion = (await fixture.base.listQuestions()).find(
        (question) => question.id === id6
      );
      expect(gradeTwoQuestion).toMatchObject({
        box: 0,
        wrongCount: 1,
        intervalDays: 1
      });
      expect(gradeTwoQuestion?.easeFactor).toBeCloseTo(2.3, 5);
    } finally {
      fixture.close();
    }
  });

  it('turns threshold=0 auto-hesitation fully off while retaining manual flags', async () => {
    const fixture = setupFixture('threshold-zero', new Date('2026-12-28T10:00:00+08:00'));
    try {
      const questionId = await createQuestion(fixture.service);
      const paper = await startPaper(fixture.service, [questionId], {
        hesitateThresholdSeconds: 0
      });
      const result = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paper, questionId, 'r-zero', {
            activeMs: 3_600_000,
            recallGrade: 4
          })
        )
      );
      expect(result.autoHesitated).toBe(false);
      expect(result.effectiveHesitant).toBe(false);
      expect(result.processTags).not.toContain('auto_hesitated');
    } finally {
      fixture.close();
    }
  });

  it('maps four recall grades honestly while preserving original grade distribution in review', async () => {
    const fixture = setupFixture('grade-mapping', new Date(2026, 11, 28, 10, 0, 0));
    try {
      const ids: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        ids.push(await createQuestion(fixture.service, { stem: `自评档位题 ${index + 1}` }));
      }
      const paper = await startPaper(fixture.service, ids);
      const [q1, q2, q3, q4] = ids as [string, string, string, string];
      const results: SubmitAttemptV2Result[] = [];
      for (const [questionId, grade] of [
        [q1, 1],
        [q2, 2],
        [q3, 3],
        [q4, 4]
      ] as const) {
        results.push(
          unwrap(
            await fixture.service.submitAttemptV2(
              submitInput(paper, questionId, `grade-${grade}`, {
                recallGrade: grade,
                activeMs: 1000,
                rootCauses: []
              })
            )
          )
        );
      }
      expect(results.map((result) => result.originalCorrect)).toEqual([false, false, true, true]);
      expect(results.map((result) => result.effectiveHesitant)).toEqual([
        false,
        true,
        false,
        false
      ]);
      expect(results[3]?.completed).toBe(true);
      const review = unwrap(await fixture.service.getPaperReviewV2(paper.paper.id));
      expect(review).toMatchObject({
        answeredCount: 4,
        correctCount: 2,
        wrongCount: 2,
        hesitantCount: 1,
        gradeDistribution: { 1: 1, 2: 1, 3: 1, 4: 1 },
        completed: true
      });
      expect(review.retryQuestionIds).toEqual([q1, q2]);
    } finally {
      fixture.close();
    }
  });

  it('builds daily, hesitant, root-cause, unpracticed and single sessions from shared eligibility rules', async () => {
    const fixture = setupFixture('session-modes', new Date(2026, 11, 28, 10, 0, 0));
    try {
      const initial = await createQuestion(fixture.service, {
        stem: '初始错因未练题',
        initialRootCause: 'concept_confusion'
      });
      const wrong = await createQuestion(fixture.service, {
        stem: '已到期错题',
        initialRootCause: 'approach_blocked'
      });
      const hesitant = await createQuestion(fixture.service, {
        stem: '近期犹豫题',
        initialRootCause: 'memory_fade'
      });

      const wrongSession = unwrap(
        await fixture.service.startSessionV2({ mode: 'single', questionId: wrong })
      );
      expect(wrongSession.meta.sessionMode).toBe('single');
      unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(wrongSession, wrong, 'mode-wrong', {
            recallGrade: 1,
            activeMs: 1000,
            rootCauses: ['approach_blocked']
          })
        )
      );
      const hesitantSession = unwrap(
        await fixture.service.startSessionV2({ mode: 'single', questionId: hesitant })
      );
      unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(hesitantSession, hesitant, 'mode-hesitant', {
            recallGrade: 2,
            activeMs: 1000,
            rootCauses: ['memory_fade']
          })
        )
      );

      fixture.setNow(new Date(2026, 11, 30, 10, 0, 0));
      const dashboard = unwrap(await fixture.service.getDashboardV2());
      expect(dashboard.daily).toMatchObject({
        due: 2,
        recentHesitant: 1,
        unpracticed: 1,
        suggestedCount: 3
      });
      expect(new Set(dashboard.daily.suggestedQuestionIds)).toEqual(
        new Set([initial, wrong, hesitant])
      );
      expect(dashboard.weakPoints.rootCauses.concept_confusion).toBe(1);
      expect(dashboard.weakPoints.rootCauses.approach_blocked).toBeGreaterThanOrEqual(1);
      expect(dashboard.weakPoints.rootCauses.memory_fade).toBeGreaterThanOrEqual(1);

      const daily = unwrap(await fixture.service.startSessionV2({ mode: 'daily', batch: 10 }));
      expect(new Set(daily.paper.questionIds)).toEqual(new Set([initial, wrong, hesitant]));
      expect(daily.meta.sessionMode).toBe('daily');

      const allDue = unwrap(
        await fixture.service.startSessionV2({ mode: 'daily', batch: 'allDue' })
      );
      expect(new Set(allDue.paper.questionIds)).toEqual(new Set([wrong, hesitant]));

      const hesitantOnly = unwrap(await fixture.service.startSessionV2({ mode: 'hesitant' }));
      expect(hesitantOnly.paper.questionIds).toEqual([hesitant]);

      const approachOnly = unwrap(
        await fixture.service.startSessionV2({
          mode: 'root_cause',
          rootCause: 'approach_blocked'
        })
      );
      expect(approachOnly.paper.questionIds).toEqual([wrong]);

      const conceptOnly = unwrap(
        await fixture.service.startSessionV2({
          mode: 'root_cause',
          rootCause: 'concept_confusion'
        })
      );
      expect(conceptOnly.paper.questionIds).toEqual([initial]);

      const unpracticed = unwrap(await fixture.service.startSessionV2({ mode: 'unpracticed' }));
      expect(unpracticed.paper.questionIds).not.toContain(wrong);
      expect(unpracticed.paper.questionIds).not.toContain(hesitant);

      const single = unwrap(
        await fixture.service.startSessionV2({ mode: 'single', questionId: initial })
      );
      expect(single.paper.questionIds).toEqual([initial]);
    } finally {
      fixture.close();
    }
  });

  it('persists draft progress with optimistic versions, skip cursors and confirmed early finish', async () => {
    const fixture = setupFixture('progress-skip-finish', new Date(2026, 11, 28, 10, 0, 0));
    try {
      const first = await createQuestion(fixture.service, { stem: '进度题 A' });
      const second = await createQuestion(fixture.service, { stem: '进度题 B' });
      const paper = await startPaper(fixture.service, [first, second]);
      const saved = unwrap(
        await fixture.service.saveItemProgressV2({
          paperId: paper.paper.id,
          questionId: first,
          expectedVersion: 1,
          draftAnswer: '半成品',
          draftScratchpad: '草稿',
          draftStage: 'revealed',
          elapsedMs: 12_000,
          currentIndex: 0
        })
      );
      expect(saved).toMatchObject({
        item: {
          draftAnswer: '半成品',
          draftScratchpad: '草稿',
          draftStage: 'revealed',
          elapsedMs: 12_000,
          version: 2
        },
        paperVersion: 2
      });
      expectFailure(
        await fixture.service.saveItemProgressV2({
          paperId: paper.paper.id,
          questionId: first,
          expectedVersion: 1,
          draftAnswer: '旧窗口覆盖'
        }),
        PracticeV2ErrorCode.STALE_VERSION
      );
      const lowerElapsed = unwrap(
        await fixture.service.saveItemProgressV2({
          paperId: paper.paper.id,
          questionId: first,
          expectedVersion: 2,
          elapsedMs: 5_000
        })
      );
      expect(lowerElapsed.item.elapsedMs).toBe(12_000);
      expect(lowerElapsed.paperVersion).toBe(3);
      expectFailure(
        await fixture.service.saveItemProgressV2({
          paperId: paper.paper.id,
          questionId: first,
          expectedVersion: 3,
          currentIndex: 9
        }),
        PracticeV2ErrorCode.INVALID_INPUT
      );
      const skipped = unwrap(
        await fixture.service.skipItemV2({
          paperId: paper.paper.id,
          questionId: second,
          expectedVersion: 1
        })
      );
      expect(skipped).toMatchObject({
        item: { status: 'skipped', version: 2 },
        currentIndex: 0,
        paperVersion: 4
      });
      const afterSkip = unwrap(await fixture.service.getPaperProgressV2(paper.paper.id));
      expect(afterSkip).toMatchObject({
        pendingCount: 1,
        skippedCount: 1,
        nextQuestionId: first,
        completed: false
      });
      const finished = unwrap(
        await fixture.service.finishPaperV2({
          paperId: paper.paper.id,
          expectedVersion: 4
        })
      );
      expect(finished.completed).toBe(true);
      expect(finished.paper.status).toBe('completed');
      expect(finished.meta.statusDetail).toBe('finished');
      expect(finished.pendingCount).toBe(0);
      expect(finished.skippedCount).toBe(2);
      expect(finished.nextQuestionId).toBeNull();
      expectFailure(
        await fixture.service.submitAttemptV2(submitInput(finished, first, 'after-finish-submit')),
        PracticeV2ErrorCode.PAPER_COMPLETED
      );
      expectFailure(
        await fixture.service.saveItemProgressV2({
          paperId: paper.paper.id,
          questionId: first,
          expectedVersion: 3,
          draftAnswer: '完成后覆盖'
        }),
        PracticeV2ErrorCode.PAPER_COMPLETED
      );
    } finally {
      fixture.close();
    }
  });

  it('preserves append-only notes and V2-only archive filtering', async () => {
    const fixture = setupFixture('notes-archive', new Date('2026-12-28T10:00:00+08:00'));
    try {
      const first = await createQuestion(fixture.service, { stem: '归档筛选题 A' });
      const second = await createQuestion(fixture.service, { stem: '归档筛选题 B' });
      const note1 = unwrap(
        await fixture.service.appendQuestionNoteV2({
          questionId: first,
          note: '第一次复盘',
          requestId: 'note-1'
        })
      );
      const note1Replay = unwrap(
        await fixture.service.appendQuestionNoteV2({
          questionId: first,
          note: '第一次复盘',
          requestId: 'note-1'
        })
      );
      expect(note1Replay.id).toBe(note1.id);
      const note2 = unwrap(
        await fixture.service.appendQuestionNoteV2({
          questionId: first,
          note: '第二次复盘'
        })
      );
      expect(note2.id).not.toBe(note1.id);
      const detail = unwrap(await fixture.service.getQuestionDetailV2(first));
      expect(detail.notes.map((note) => note.note)).toEqual(['第一次复盘', '第二次复盘']);

      unwrap(await fixture.service.archiveQuestionV2({ questionId: first, archived: true }));
      const active = unwrap(await fixture.service.listQuestionsV2());
      expect(active.items.map((item) => item.question.id)).toEqual([second]);
      const archived = unwrap(await fixture.service.listQuestionsV2({ archiveStatus: 'archived' }));
      expect(archived.items.map((item) => item.question.id)).toEqual([first]);
      const all = unwrap(await fixture.service.listQuestionsV2({ archiveStatus: 'all' }));
      expect(all.total).toBe(2);
      unwrap(
        await fixture.service.appendQuestionNoteV2({
          questionId: first,
          note: '归档后追加'
        })
      );
      const legacy = await fixture.base.listQuestions();
      expect(legacy.map((item) => item.id).sort()).toEqual([first, second].sort());
    } finally {
      fixture.close();
    }
  });

  it('applies V2 archive semantics before sorting, invalidates custom selections, and enforces append-only notes', async () => {
    const fixture = setupFixture('archive-sort-notes', new Date(2026, 11, 28, 10, 0, 0));
    try {
      const first = await createQuestion(fixture.service, {
        stem: '排序题 A',
        initialRootCause: 'concept_confusion'
      });
      fixture.setNow(new Date(2026, 11, 28, 10, 1, 0));
      const second = await createQuestion(fixture.service, {
        stem: '排序题 B',
        initialRootCause: 'memory_fade'
      });
      fixture.setNow(new Date(2026, 11, 28, 10, 2, 0));
      const third = await createQuestion(fixture.service, {
        stem: '排序题 C',
        initialRootCause: 'misread'
      });
      fixture.setNow(new Date(2026, 11, 28, 10, 3, 0));
      const paper = await startPaper(fixture.service, [first, third]);
      const wrong = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paper, first, 'archive-wrong', {
            recallGrade: 1,
            activeMs: 1000,
            rootCauses: ['concept_confusion']
          })
        )
      );

      const note = unwrap(
        await fixture.service.appendQuestionNoteV2({
          questionId: first,
          attemptId: wrong.attemptId,
          note: '首次复盘'
        })
      );
      expect(() =>
        fixture.base.runWriteSync((ctx) => {
          ctx.db
            .prepare('UPDATE practice_v2_question_notes SET note = ? WHERE id = ?')
            .run('被覆盖', note.id);
        })
      ).toThrow(/append-only/);
      expect(() =>
        fixture.base.runWriteSync((ctx) => {
          ctx.db.prepare('DELETE FROM practice_v2_question_notes WHERE id = ?').run(note.id);
        })
      ).toThrow(/append-only/);
      const notes = unwrap(await fixture.service.getQuestionDetailV2(first)).notes;
      expect(notes).toHaveLength(1);
      expect(notes[0]?.note).toBe('首次复盘');

      const archivedThird = unwrap(
        await fixture.service.archiveQuestionV2({ questionId: third, archived: true })
      );
      expect(archivedThird.updatedPaperItems).toBe(1);
      let progress = unwrap(await fixture.service.getPaperProgressV2(paper.paper.id));
      expect(progress.items.find((item) => item.questionId === third)?.status).toBe('unavailable');
      const restoredThird = unwrap(
        await fixture.service.archiveQuestionV2({ questionId: third, archived: false })
      );
      expect(restoredThird.updatedPaperItems).toBe(1);
      progress = unwrap(await fixture.service.getPaperProgressV2(paper.paper.id));
      expect(progress.items.find((item) => item.questionId === third)?.status).toBe('pending');

      unwrap(await fixture.service.archiveQuestionV2({ questionId: second, archived: true }));
      const activeRecent = unwrap(await fixture.service.listQuestionsV2({ sort: 'recent_added' }));
      expect(activeRecent.items.map((item) => item.question.id)).toEqual([third, first]);
      const allRecent = unwrap(
        await fixture.service.listQuestionsV2({
          archiveStatus: 'all',
          sort: 'recent_added'
        })
      );
      expect(allRecent.items.map((item) => item.question.id)).toEqual([third, second, first]);
      const mostWrong = unwrap(await fixture.service.listQuestionsV2({ sort: 'most_wrong' }));
      expect(mostWrong.items.map((item) => item.question.id)).toEqual([first, third]);
      expect(mostWrong.items[0]).toMatchObject({
        hesitantCount: 0,
        evidenceKind: null
      });
      const archived = unwrap(await fixture.service.listQuestionsV2({ archiveStatus: 'archived' }));
      expect(archived.items.map((item) => item.question.id)).toEqual([second]);
      const rootFiltered = unwrap(
        await fixture.service.listQuestionsV2({
          archiveStatus: 'all',
          rootCause: 'memory_fade'
        })
      );
      expect(rootFiltered.items.map((item) => item.question.id)).toEqual([second]);

      const paperCount = (await fixture.base.listPapers()).length;
      const invalidCustom = await fixture.service.startSessionV2({
        mode: 'custom',
        questionIds: [first, second]
      });
      expectFailure(invalidCustom, PracticeV2ErrorCode.QUESTION_UNAVAILABLE);
      if (!invalidCustom.ok) {
        expect(invalidCustom.error.details?.questionIds).toEqual([second]);
      }
      expect((await fixture.base.listPapers()).length).toBe(paperCount);

      unwrap(await fixture.service.archiveQuestionV2({ questionId: second, archived: false }));
      const custom = unwrap(
        await fixture.service.startSessionV2({
          mode: 'custom',
          questionIds: [first, second, first]
        })
      );
      expect(custom.paper.questionIds).toEqual([first, second]);
      expect(custom.paper.frozenQuestions.map((question) => question.id)).toEqual([first, second]);
      const legacyVisible = await fixture.base.listQuestions();
      expect(legacyVisible.map((question) => question.id)).toEqual(
        expect.arrayContaining([first, second, third])
      );
    } finally {
      fixture.close();
    }
  });

  it('snapshots prefs per paper and evolves evidence with sanitized URLs, removal semantics and source revisions', async () => {
    const fixture = setupFixture('prefs-evidence', new Date(2026, 11, 28, 10, 0, 0));
    try {
      expect(unwrap(await fixture.service.getPrefsV2())).toEqual({
        hesitateThresholdSeconds: 45,
        defaultBatchSize: 10
      });
      expect(
        unwrap(
          await fixture.service.setPrefsV2({
            hesitateThresholdSeconds: 0,
            defaultBatchSize: 'allDue'
          })
        )
      ).toEqual({ hesitateThresholdSeconds: 0, defaultBatchSize: 'allDue' });

      const created = unwrap(
        await fixture.service.createQuestionV2({
          subject: '概率论',
          type: 'single',
          stem: '证据与偏好测试题',
          options: ['A', 'B'],
          answer: 'B',
          evidence: {
            kind: 'video_card',
            refId: 'video-1',
            label: '课程片段',
            url: 'https://example.com/watch?id=7&token=secret#section',
            seconds: 65
          }
        })
      );
      const questionId = created.question.id;
      expect(created.meta.evidenceRevision).toBe(1);
      const resolved = unwrap(await fixture.service.resolveEvidenceV2({ questionId }));
      expect(resolved).toMatchObject({
        source: 'v2',
        status: 'ready',
        evidenceRevision: 1,
        displayLabel: '课程片段',
        displayDetail: '01:05'
      });
      expect(resolved.safeUrl).toBe('https://example.com/watch?id=7');
      expect(resolved.safeUrl).not.toContain('token');
      expect(resolved.safeUrl).not.toContain('secret');

      const paperZero = await startPaper(fixture.service, [questionId]);
      expect(paperZero.meta.thresholdSeconds).toBe(0);
      unwrap(
        await fixture.service.setPrefsV2({
          hesitateThresholdSeconds: 60,
          defaultBatchSize: 15
        })
      );
      const paperSixty = await startPaper(fixture.service, [questionId]);
      expect(paperSixty.meta.thresholdSeconds).toBe(60);
      expect(
        unwrap(await fixture.service.getPaperProgressV2(paperZero.paper.id)).meta.thresholdSeconds
      ).toBe(0);
      const prefRows = fixture.base.runReadSync(
        (ctx) =>
          ctx.db
            .prepare('SELECT key, value_json FROM practice_v2_prefs ORDER BY key')
            .all() as Array<Record<string, unknown>>
      );
      expect(prefRows).toEqual([
        { key: 'defaultBatchSize', value_json: '15' },
        { key: 'hesitateThresholdSeconds', value_json: '60' }
      ]);

      const updated = unwrap(
        await fixture.service.updateQuestionV2({
          id: questionId,
          expectedRevision: created.question.revision,
          evidence: {
            kind: 'vault_note',
            relPath: 'notes/private/secret.md',
            heading: '条件概率',
            label: '证据笔记'
          }
        })
      );
      expect(updated.question.revision).toBe(2);
      expect(updated.meta.evidenceRevision).toBe(2);
      const detail = unwrap(await fixture.service.getQuestionDetailV2(questionId));
      expect(detail.revisions).toHaveLength(2);
      expect(detail.revisions[1]?.changedFields).toContain('sourceAnchor');
      const paperChanged = unwrap(
        await fixture.service.resolveEvidenceV2({
          questionId,
          paperId: paperZero.paper.id
        })
      );
      expect(paperChanged.status).toBe('changed');
      expect(paperChanged.target).toMatchObject({
        kind: 'vault_note',
        relPath: 'notes/private/secret.md'
      });

      const removed = unwrap(
        await fixture.service.updateQuestionV2({
          id: questionId,
          expectedRevision: updated.question.revision,
          evidence: null
        })
      );
      expect(removed.question.revision).toBe(3);
      expect(removed.meta).toMatchObject({
        evidence: null,
        evidenceRevision: 3
      });
      const missing = unwrap(await fixture.service.resolveEvidenceV2({ questionId }));
      expect(missing).toMatchObject({
        source: 'v2',
        status: 'missing',
        reason: 'removed',
        displayLabel: '来源已移除',
        evidenceRevision: 3
      });
      const invalidEvidence = await fixture.service.updateQuestionV2({
        id: questionId,
        expectedRevision: removed.question.revision,
        evidence: { kind: 'vault_note', relPath: '../escape.md' }
      });
      expectFailure(invalidEvidence, PracticeV2ErrorCode.INVALID_INPUT);
      expect(
        unwrap(await fixture.service.getQuestionDetailV2(questionId)).meta.evidenceRevision
      ).toBe(3);

      const legacyCreated = await fixture.base.createQuestion({
        subject: '概率论',
        type: 'blank',
        stem: '旧版锚点题',
        answer: '答案',
        sourceAnchor: {
          kind: 'video_card',
          refId: 'legacy-video',
          label: '旧视频',
          url: 'https://example.com/watch?lesson=3&token=legacy',
          seconds: 0
        }
      });
      if (!legacyCreated.ok || !legacyCreated.question) {
        throw new Error(legacyCreated.error ?? 'legacy question creation failed');
      }
      const legacyEvidence = unwrap(
        await fixture.service.resolveEvidenceV2({
          questionId: legacyCreated.question.id
        })
      );
      expect(legacyEvidence).toMatchObject({
        source: 'legacy',
        status: 'ready',
        displayLabel: '旧视频',
        displayDetail: '00:00'
      });
      expect(legacyEvidence.safeUrl).toBe('https://example.com/watch?lesson=3');

      expectFailure(
        await fixture.service.setPrefsV2({ hesitateThresholdSeconds: 44 as 45 }),
        PracticeV2ErrorCode.INVALID_INPUT
      );
    } finally {
      fixture.close();
    }
  });

  it('rolls back composite V2 writes when a later sidecar step fails', async () => {
    const fixture = setupFixture('rollback', new Date('2026-12-28T10:00:00+08:00'));
    try {
      const questionId = await createQuestion(fixture.service);
      const paper = await startPaper(fixture.service, [questionId]);
      const before = fs.statSync(fixture.dbPath).size;
      expect(() =>
        fixture.base.runWriteSync((ctx) => {
          ctx.db
            .prepare(
              `INSERT INTO practice_v2_attempt_reflections (
                attempt_id, question_id, paper_id, recall_grade, created_at, updated_at
              ) VALUES ('att_rollback', ?, ?, 3, ?, ?)`
            )
            .run(questionId, paper.paper.id, new Date().toISOString(), new Date().toISOString());
          throw new Error('inject-after-reflection');
        })
      ).toThrow('inject-after-reflection');
      expect(fs.statSync(fixture.dbPath).size).toBe(before);
      const row = fixture.base.runReadSync((ctx) =>
        ctx.db.prepare('SELECT COUNT(*) AS c FROM practice_v2_attempt_reflections').get()
      ) as { c: number };
      expect(row.c).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it('rolls back paper, attempt, reflection and completion failures with zero dirty rows after reopen', async () => {
    const baseNow = new Date('2026-12-28T10:00:00+08:00');
    const scenarios: Array<{
      stage: 'paper' | 'attempt' | 'reflection' | 'complete';
      trigger: string;
      action: 'start' | 'submit';
    }> = [
      {
        stage: 'paper',
        action: 'start',
        trigger: `CREATE TRIGGER fail_stage AFTER INSERT ON practice_v2_paper_meta
          BEGIN SELECT RAISE(ABORT, 'injected-after-paper'); END;`
      },
      {
        stage: 'attempt',
        action: 'submit',
        trigger: `CREATE TRIGGER fail_stage BEFORE INSERT ON practice_v2_attempt_reflections
          BEGIN SELECT RAISE(ABORT, 'injected-after-attempt'); END;`
      },
      {
        stage: 'reflection',
        action: 'submit',
        trigger: `CREATE TRIGGER fail_stage BEFORE UPDATE ON practice_v2_paper_items
          BEGIN SELECT RAISE(ABORT, 'injected-after-reflection'); END;`
      },
      {
        stage: 'complete',
        action: 'submit',
        trigger: `CREATE TRIGGER fail_stage BEFORE UPDATE OF status ON practice_papers
          WHEN NEW.status = 'completed'
          BEGIN SELECT RAISE(ABORT, 'injected-before-complete'); END;`
      }
    ];

    for (const scenario of scenarios) {
      const fixture = setupFixture(`rollback-${scenario.stage}`, baseNow);
      const questionId = await createQuestion(fixture.service, {
        stem: `故障注入题 ${scenario.stage}`
      });
      if (scenario.action === 'start') {
        createTrigger(fixture, 'fail_stage', scenario.trigger);
        const failed = await fixture.service.startSessionV2({
          mode: 'custom',
          questionIds: [questionId]
        });
        expectFailure(failed, PracticeV2ErrorCode.CONFLICT);
      } else {
        const paper = await startPaper(fixture.service, [questionId]);
        createTrigger(fixture, 'fail_stage', scenario.trigger);
        const failed = await fixture.service.submitAttemptV2(
          submitInput(paper, questionId, `rollback-${scenario.stage}`)
        );
        expectFailure(failed, PracticeV2ErrorCode.CONFLICT);
      }
      dropTrigger(fixture, 'fail_stage');
      fixture.close();

      const probe = new PracticeService({
        dbPath: fixture.dbPath,
        userDataDir: fixture.userDataDir
      });
      try {
        const state = probe.runReadSync((ctx) => {
          const count = (table: string): number => {
            const row = ctx.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
              count: number;
            };
            return Number(row.count);
          };
          const question = ctx.db
            .prepare(
              `SELECT attempt_count, wrong_count, box, ease_factor FROM practice_questions WHERE id = ?`
            )
            .get(questionId) as Record<string, unknown>;
          const paper = ctx.db.prepare('SELECT status FROM practice_papers').get() as
            Record<string, unknown> | undefined;
          const meta = ctx.db
            .prepare('SELECT status_detail, version FROM practice_v2_paper_meta')
            .get() as Record<string, unknown> | undefined;
          const item = ctx.db
            .prepare('SELECT status, version FROM practice_v2_paper_items')
            .get() as Record<string, unknown> | undefined;
          return {
            papers: count('practice_papers'),
            metas: count('practice_v2_paper_meta'),
            items: count('practice_v2_paper_items'),
            attempts: count('practice_attempts'),
            reflections: count('practice_v2_attempt_reflections'),
            idempotency: count('practice_v2_idempotency'),
            question,
            paper,
            meta,
            item
          };
        });
        expect(state.question).toMatchObject({
          attempt_count: 0,
          wrong_count: 0,
          box: 0,
          ease_factor: 2.5
        });
        expect(state.attempts).toBe(0);
        expect(state.reflections).toBe(0);
        expect(state.idempotency).toBe(0);
        if (scenario.stage === 'paper') {
          expect(state.papers).toBe(0);
          expect(state.metas).toBe(0);
          expect(state.items).toBe(0);
        } else {
          expect(state.papers).toBe(1);
          expect(state.metas).toBe(1);
          expect(state.items).toBe(1);
          expect(state.paper?.status).toBe('active');
          expect(state.meta).toMatchObject({ status_detail: 'in_progress', version: 1 });
          expect(state.item).toMatchObject({ status: 'pending', version: 1 });
        }
      } finally {
        probe.close();
      }
    }
  });

  it('replays repeated corrections across differing exam cutoffs and legacy attempts after restart', async () => {
    const fixture = setupFixture('exam-replay', new Date(2026, 11, 21, 9, 0, 0));
    const questionId = await createQuestion(fixture.service);
    let attemptA = '';
    let attemptB = '';
    let legacyAttemptId = '';
    try {
      const paperA = await startPaper(fixture.service, [questionId], {
        examDate: '2027-02-15'
      });
      attemptA = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paperA, questionId, 'exam-replay-1', {
            recallGrade: 3,
            activeMs: 1000
          })
        )
      ).attemptId;
      const blockedCompleted = await fixture.base.submitAttempt({
        questionId,
        paperId: paperA.paper.id,
        userAnswer: 'B',
        isCorrect: true,
        activeSeconds: 1
      });
      expect(blockedCompleted.ok).toBe(false);
      expect(blockedCompleted.error).toMatch(/Practice V2/);
      const blockedComplete = await fixture.base.completePaper(paperA.paper.id);
      expect(blockedComplete.ok).toBe(false);
      expect(blockedComplete.error).toMatch(/Practice V2/);

      fixture.setNow(new Date(2026, 11, 23, 9, 0, 0));
      const legacyPaperResult = await fixture.base.generatePaper({
        title: '旧版试验卷',
        intensity: 'light',
        count: 1
      });
      if (!legacyPaperResult.ok || !legacyPaperResult.paper) {
        throw new Error(legacyPaperResult.error ?? 'legacy paper missing');
      }
      const legacyPaper = legacyPaperResult.paper;
      const legacySubmit = await fixture.base.submitAttempt({
        questionId,
        paperId: legacyPaper.id,
        userAnswer: 'B',
        isCorrect: true,
        activeSeconds: 1,
        confidence: 'sure'
      });
      expect(legacySubmit.ok).toBe(true);
      legacyAttemptId = legacySubmit.attempt?.id ?? '';
      expect(legacyAttemptId).toBeTruthy();
      const legacyProgress = unwrap(await fixture.service.getPaperProgressV2(legacyPaper.id));
      expect(legacyProgress.isLegacy).toBe(true);
      expect(legacyProgress.items[0]).toMatchObject({
        status: 'answered',
        attemptId: legacyAttemptId
      });

      fixture.setNow(new Date(2026, 11, 31, 9, 0, 0));
      const paperB = await startPaper(fixture.service, [questionId], {
        examDate: '2027-01-02'
      });
      const blockedActive = await fixture.base.submitAttempt({
        questionId,
        paperId: paperB.paper.id,
        userAnswer: 'B',
        isCorrect: true,
        activeSeconds: 1
      });
      expect(blockedActive.ok).toBe(false);
      expect(blockedActive.error).toMatch(/Practice V2/);
      const secondSubmit = unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paperB, questionId, 'exam-replay-2', {
            recallGrade: 3,
            activeMs: 1000
          })
        )
      );
      attemptB = secondSubmit.attemptId;
      expect(secondSubmit.reflection.examCutoffIso).toBe(
        examCutoffIsoForDate('2027-01-02', new Date(2026, 11, 31, 9, 0, 0))
      );

      const review = unwrap(await fixture.service.getPaperReviewV2(paperB.paper.id));
      expect(review).toMatchObject({
        answeredCount: 1,
        correctCount: 1,
        wrongCount: 0,
        totalElapsedMs: 1000,
        completed: true
      });
      expect(review.gradeDistribution[3]).toBe(1);

      const examDates = (): Map<string, string | null> =>
        fixture.base.runReadSync((ctx) => {
          const rows = ctx.db
            .prepare(
              'SELECT attempt_id, exam_cutoff_iso FROM practice_v2_attempt_reflections WHERE question_id = ?'
            )
            .all(questionId) as Array<Record<string, unknown>>;
          return new Map(
            rows.map((row) => [String(row.attempt_id), row.exam_cutoff_iso as string | null])
          );
        });
      const assertMatchesReplay = async (now: Date): Promise<void> => {
        const attempts = (await fixture.base.listAttempts(questionId)).attempts;
        const dates = examDates();
        const replay = replayScheduleFromAttempts(
          attempts.map((attempt) => ({
            ...attempt,
            examDate: dates.get(attempt.id) ?? null
          })),
          now
        );
        const question = (await fixture.base.listQuestions()).find(
          (entry) => entry.id === questionId
        );
        if (!question) throw new Error('question missing');
        expect(question).toMatchObject({
          attemptCount: replay.attemptCount,
          wrongCount: replay.wrongCount,
          box: replay.box,
          easeFactor: replay.easeFactor,
          intervalDays: replay.intervalDays,
          nextReviewAt: replay.nextReviewAt,
          lastAttemptAt: replay.lastAttemptAt,
          bucket: replay.bucket
        });
        const raw = fixture.base.runReadSync(
          (ctx) =>
            ctx.db
              .prepare(
                `SELECT consecutive_wrong, priority, hesitant_count, last_correct, last_hesitant
                 FROM practice_questions WHERE id = ?`
              )
              .get(questionId) as Record<string, unknown>
        );
        expect(raw).toMatchObject({
          consecutive_wrong: replay.consecutiveWrong,
          priority: replay.priority,
          hesitant_count: replay.hesitantCount
        });
        expect(Number(raw.last_correct)).toBe(replay.lastCorrect ? 1 : 0);
        expect(Number(raw.last_hesitant)).toBe(replay.lastHesitant ? 1 : 0);
      };

      const correctionTime = new Date(2026, 11, 31, 12, 0, 0);
      fixture.setNow(correctionTime);
      unwrap(
        await fixture.service.correctAttemptV2({
          attemptId: attemptA,
          newCorrect: false,
          reason: '首次答案不充分'
        })
      );
      const sameReview = unwrap(await fixture.service.getPaperReviewV2(paperA.paper.id));
      const sameTimeline = sameReview.items[0]?.timeline.find(
        (entry) => entry.attempt.id === attemptA
      );
      expect(sameTimeline?.attempt.isCorrect).toBe(true);
      expect(sameTimeline?.attempt.effectiveCorrect).toBe(false);
      expect(sameTimeline?.reflection?.recallGrade).toBe(3);
      expect(sameTimeline?.reflection?.effectiveHesitant).toBe(false);
      expect(sameTimeline?.corrections).toHaveLength(1);
      expect(sameTimeline?.corrections[0]?.newCorrect).toBe(false);
      await assertMatchesReplay(correctionTime);
      let current = (await fixture.base.listQuestions()).find((entry) => entry.id === questionId);
      expect(current).toMatchObject({
        box: 2,
        intervalDays: 1,
        wrongCount: 1
      });
      expect(current?.easeFactor).toBeCloseTo(2.3, 5);

      unwrap(
        await fixture.service.correctAttemptV2({
          attemptId: attemptA,
          newCorrect: true,
          reason: '恢复首次判分'
        })
      );
      await assertMatchesReplay(correctionTime);
      current = (await fixture.base.listQuestions()).find((entry) => entry.id === questionId);
      expect(current).toMatchObject({
        box: 3,
        intervalDays: 1,
        wrongCount: 0
      });
      expect(current?.easeFactor).toBeCloseTo(2.5, 5);

      unwrap(
        await fixture.service.correctAttemptV2({
          attemptId: attemptB,
          newCorrect: false,
          reason: '末次答案改判错误'
        })
      );
      await assertMatchesReplay(correctionTime);
      current = (await fixture.base.listQuestions()).find((entry) => entry.id === questionId);
      expect(current).toMatchObject({
        box: 0,
        intervalDays: 1,
        wrongCount: 1
      });

      const dates = examDates();
      expect(dates.get(attemptA)).toBe(
        examCutoffIsoForDate('2027-02-15', new Date(2026, 11, 21, 9, 0, 0))
      );
      expect(dates.get(attemptB)).toBe(
        examCutoffIsoForDate('2027-01-02', new Date(2026, 11, 31, 9, 0, 0))
      );
      expect(dates.has(legacyAttemptId)).toBe(false);
    } finally {
      fixture.close();
    }

    const reopenNow = new Date(2027, 0, 1, 9, 30, 0);
    const base2 = new PracticeService({
      dbPath: fixture.dbPath,
      userDataDir: fixture.userDataDir,
      now: () => new Date(reopenNow)
    });
    const service2 = new PracticeV2Service({
      dbPath: fixture.dbPath,
      userDataDir: fixture.userDataDir,
      baseService: base2,
      now: () => new Date(reopenNow)
    });
    try {
      const legacyCorrection = await base2.correctAttempt({
        attemptId: attemptB,
        newCorrect: true,
        reason: '重启后通过旧入口修正'
      });
      expect(legacyCorrection.ok).toBe(true);
      expect(legacyCorrection.correction?.newCorrect).toBe(true);

      const attempts = (await base2.listAttempts(questionId)).attempts;
      const dates = base2.runReadSync((ctx) => {
        const rows = ctx.db
          .prepare(
            'SELECT attempt_id, exam_cutoff_iso FROM practice_v2_attempt_reflections WHERE question_id = ?'
          )
          .all(questionId) as Array<Record<string, unknown>>;
        return new Map(
          rows.map((row) => [String(row.attempt_id), row.exam_cutoff_iso as string | null])
        );
      });
      const replay = replayScheduleFromAttempts(
        attempts.map((attempt) => ({
          ...attempt,
          examDate: dates.get(attempt.id) ?? null
        })),
        reopenNow
      );
      const question = (await base2.listQuestions()).find((entry) => entry.id === questionId);
      expect(question).toMatchObject({
        box: replay.box,
        easeFactor: replay.easeFactor,
        intervalDays: replay.intervalDays,
        nextReviewAt: replay.nextReviewAt,
        attemptCount: 3,
        wrongCount: 0,
        bucket: replay.bucket
      });
      expect(question).toMatchObject({
        box: 3,
        intervalDays: 1,
        wrongCount: 0
      });
      const rawBefore = base2.runReadSync(
        (ctx) =>
          ctx.db
            .prepare(
              `SELECT box, ease_factor, interval_days, next_review_at, consecutive_wrong,
                      priority, hesitant_count, last_correct, last_hesitant, wrong_count,
                      attempt_count, bucket
               FROM practice_questions WHERE id = ?`
            )
            .get(questionId) as Record<string, unknown>
      );
      const legacySecondCorrection = await base2.correctAttempt({
        attemptId: attemptA,
        newCorrect: false,
        reason: '重启后二次改判'
      });
      expect(legacySecondCorrection.ok).toBe(true);
      const rawAfter = base2.runReadSync(
        (ctx) =>
          ctx.db
            .prepare(
              `SELECT box, ease_factor, interval_days, next_review_at, consecutive_wrong,
                      priority, hesitant_count, last_correct, last_hesitant, wrong_count,
                      attempt_count, bucket
               FROM practice_questions WHERE id = ?`
            )
            .get(questionId) as Record<string, unknown>
      );
      expect(rawAfter).toMatchObject({
        box: 2,
        wrong_count: 1,
        attempt_count: 3
      });
      expect(rawAfter.ease_factor).toBeCloseTo(2.3, 5);
      expect(rawAfter.interval_days).toBe(1);
      expect(rawAfter).not.toEqual(rawBefore);
      expect(legacySecondCorrection.correction?.previousCorrect).toBe(true);
    } finally {
      service2.close();
      base2.close();
    }
  });

  it('schedules a box=2/ease=2.5 review to one day when the exam is two calendar days away', () => {
    const now = new Date(2026, 11, 28, 10, 0, 0);
    const outcome = updateScheduleAfterAttempt(
      {
        box: 2,
        easeFactor: 2.5,
        intervalDays: 3,
        consecutiveWrong: 0,
        lastCorrect: true,
        lastHesitant: false
      },
      { isCorrect: true, hesitant: false },
      now,
      { examDate: '2026-12-30' }
    );
    expect(outcome.box).toBe(3);
    expect(outcome.intervalDays).toBe(1);
  });

  it('stages and commits only real PNG/JPEG images and rejects spoofing', async () => {
    const fixture = setupFixture('assets', new Date('2026-12-28T10:00:00+08:00'));
    try {
      const questionId = await createQuestion(fixture.service);
      const png = makePng(32, 18);
      const pngWithMetadata = injectPngTextChunk(png, 'Comment', 'SECRET_PNG_METADATA_9f');
      expect(pngWithMetadata.includes(Buffer.from('SECRET_PNG_METADATA_9f'))).toBe(true);
      const staged = unwrap(
        await fixture.service.stagePrivateImageV2({
          imageBase64: pngWithMetadata.toString('base64'),
          mimeType: 'image/png'
        })
      );
      expect(staged.mimeType).toBe('image/png');
      expect(staged.sourceMimeType).toBe('image/png');
      const committed = unwrap(
        await fixture.service.commitPrivateImageV2({
          uploadId: staged.uploadId,
          questionId,
          slot: 'stem'
        })
      );
      expect(committed.relPath).toMatch(/^assets\/practice-v2\/asset_[0-9a-f]{32}\.png$/);
      const absolute = path.join(fixture.userDataDir, 'store', committed.relPath);
      expect(fs.existsSync(absolute)).toBe(true);
      const written = fs.readFileSync(absolute);
      expect(written.includes(Buffer.from('SECRET_PNG_METADATA_9f'))).toBe(false);
      const pngBytes = PNG.sync.read(written);
      expect(pngBytes.width).toBe(32);
      expect(pngBytes.height).toBe(18);

      const jpegSource = makeJpeg(24, 16, 'SECRET_JPEG_COMMENT_7c');
      expect(jpegSource.includes(Buffer.from('SECRET_JPEG_COMMENT_7c'))).toBe(true);
      const stagedJpeg = unwrap(
        await fixture.service.stagePrivateImageV2({
          imageBase64: jpegSource.toString('base64'),
          mimeType: 'image/jpeg'
        })
      );
      expect(stagedJpeg).toMatchObject({
        mimeType: 'image/png',
        sourceMimeType: 'image/jpeg',
        width: 24,
        height: 16
      });
      const committedJpeg = unwrap(
        await fixture.service.commitPrivateImageV2({
          uploadId: stagedJpeg.uploadId,
          questionId,
          slot: 'analysis'
        })
      );
      const jpegAsPng = fs.readFileSync(
        path.join(fixture.userDataDir, 'store', committedJpeg.relPath)
      );
      expect(jpegAsPng.includes(Buffer.from('SECRET_JPEG_COMMENT_7c'))).toBe(false);
      const decodedJpegAsPng = PNG.sync.read(jpegAsPng);
      expect(decodedJpegAsPng.width).toBe(24);
      expect(decodedJpegAsPng.height).toBe(16);

      const spoof = await fixture.service.stagePrivateImageV2({
        imageBase64: Buffer.from('not-an-image').toString('base64'),
        mimeType: 'image/png'
      });
      expectFailure(spoof, PracticeV2ErrorCode.UNSAFE_ASSET);

      const mismatch = await fixture.service.stagePrivateImageV2({
        imageBase64: png.toString('base64'),
        mimeType: 'image/jpeg'
      });
      expectFailure(mismatch, PracticeV2ErrorCode.UNSAFE_ASSET);

      for (const [width, height] of [
        [8193, 1],
        [5000, 4000]
      ] as const) {
        const oversized = await fixture.service.stagePrivateImageV2({
          imageBase64: pngHeaderWithDimensions(width, height).toString('base64'),
          mimeType: 'image/png'
        });
        expectFailure(oversized, PracticeV2ErrorCode.LIMIT_EXCEEDED);
      }

      const hugeBase64 = Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64');
      const huge = await fixture.service.stagePrivateImageV2({
        imageBase64: hugeBase64,
        mimeType: 'image/png'
      });
      expectFailure(huge, PracticeV2ErrorCode.LIMIT_EXCEEDED);

      const symlinkedUserData = path.join(fixture.root, 'symlinked-userdata');
      const assetRoot = path.join(symlinkedUserData, 'store', 'assets', 'practice-v2');
      fs.mkdirSync(assetRoot, { recursive: true });
      const outside = path.join(fixture.root, 'outside-assets');
      fs.mkdirSync(outside, { recursive: true });
      fs.symlinkSync(outside, path.join(assetRoot, '.staging'), 'dir');
      const symlinkStore = new PracticeV2AssetStore(symlinkedUserData);
      let symlinkError: unknown = null;
      try {
        symlinkStore.stagePrivateImage(
          { imageBase64: png.toString('base64'), mimeType: 'image/png' },
          new Date('2026-12-28T10:00:00+08:00')
        );
      } catch (error) {
        symlinkError = error;
      }
      expect((symlinkError as { code?: string } | null)?.code).toBe(
        PracticeV2ErrorCode.UNSAFE_ASSET
      );
      expect(fs.readdirSync(outside)).toEqual([]);

      const leafUserData = path.join(fixture.root, 'leaf-symlink-userdata');
      const leafRoot = path.join(leafUserData, 'store', 'assets', 'practice-v2');
      fs.mkdirSync(leafRoot, { recursive: true });
      const outsideFile = path.join(fixture.root, 'outside-image.png');
      fs.writeFileSync(outsideFile, png);
      const leafAssetId = `asset_${'a'.repeat(32)}`;
      fs.symlinkSync(outsideFile, path.join(leafRoot, `${leafAssetId}.png`), 'file');
      const leafStore = new PracticeV2AssetStore(leafUserData);
      let leafError: unknown = null;
      try {
        leafStore.readPublishedAsset(`assets/practice-v2/${leafAssetId}.png`);
      } catch (error) {
        leafError = error;
      }
      expect((leafError as { code?: string } | null)?.code).toBe(PracticeV2ErrorCode.UNSAFE_ASSET);
    } finally {
      fixture.close();
    }
  });

  it('removes a newly published asset when the database binding fails', async () => {
    const fixture = setupFixture('asset-rollback', new Date(2026, 11, 28, 10, 0, 0));
    try {
      const questionId = await createQuestion(fixture.service);
      const staged = unwrap(
        await fixture.service.stagePrivateImageV2({
          imageBase64: makePng(8, 8).toString('base64'),
          mimeType: 'image/png'
        })
      );
      createTrigger(
        fixture,
        'fail_asset_insert',
        `CREATE TRIGGER fail_asset_insert BEFORE INSERT ON practice_v2_assets
         BEGIN SELECT RAISE(ABORT, 'injected-asset-bind'); END;`
      );
      const failed = await fixture.service.commitPrivateImageV2({
        uploadId: staged.uploadId,
        questionId,
        slot: 'stem'
      });
      expect(failed.ok).toBe(false);
      dropTrigger(fixture, 'fail_asset_insert');
      const assetRoot = path.join(fixture.userDataDir, 'store', 'assets', 'practice-v2');
      const published = fs
        .readdirSync(assetRoot)
        .filter((name) => /^asset_[0-9a-f]{32}\.png$/.test(name));
      expect(published).toEqual([]);
      const count = fixture.base.runReadSync((ctx) => {
        const row = ctx.db.prepare('SELECT COUNT(*) AS count FROM practice_v2_assets').get() as {
          count: number;
        };
        return Number(row.count);
      });
      expect(count).toBe(0);
      const question = (await fixture.base.listQuestions()).find(
        (entry) => entry.id === questionId
      );
      expect(question?.imageRelPath).toBeNull();
    } finally {
      fixture.close();
    }
  });

  it('exports stripped blank, split and review packages with verified images and clean failure cleanup', async () => {
    const fixture = setupFixture('export', new Date(2026, 11, 28, 10, 0, 0));
    try {
      const answerSentinel = 'AnswerSentinelA81f';
      const analysisSentinel = 'AnalysisSentinelB72c';
      const reflectionSentinel = 'ReflectionSentinelC63d';
      const scratchSentinel = 'ScratchSentinelD54e';
      const created = unwrap(
        await fixture.service.createQuestionV2({
          subject: '概率论',
          type: 'essay',
          stem: '请写出贝叶斯公式 <script>alert(1)</script> [外链](https://evil.example/x) ![[secret]]',
          answer: answerSentinel,
          analysis: analysisSentinel,
          initialRootCause: 'concept_confusion',
          evidence: {
            kind: 'vault_note',
            relPath: 'notes/private/secret.md',
            heading: '条件概率',
            label: '证据笔记'
          }
        })
      );
      const questionId = created.question.id;
      const sourcePng = makePng(20, 12);
      const staged = unwrap(
        await fixture.service.stagePrivateImageV2({
          imageBase64: sourcePng.toString('base64'),
          mimeType: 'image/png'
        })
      );
      const committed = unwrap(
        await fixture.service.commitPrivateImageV2({
          uploadId: staged.uploadId,
          questionId,
          slot: 'stem'
        })
      );
      const paper = await startPaper(fixture.service, [questionId]);

      const blankPreview = unwrap(
        await fixture.service.previewSheetV2({
          source: { kind: 'paper', paperId: paper.paper.id },
          template: 'blank',
          format: 'markdown',
          includeSourceFootnotes: true,
          includeRootCauses: true,
          includeReflections: true
        })
      );
      expect(blankPreview.markdown).toContain('请写出贝叶斯公式');
      expect(blankPreview.markdown).toContain('![题图](./assets/image-001.png)');
      expect(blankPreview.markdown).not.toContain(answerSentinel);
      expect(blankPreview.markdown).not.toContain(analysisSentinel);
      expect(blankPreview.markdown).not.toContain('证据笔记');
      expect(blankPreview.markdown).not.toContain('notes/private');
      expect(blankPreview.markdown).not.toContain('![[secret]]');
      expect(blankPreview.markdown).not.toContain('<script>');
      expect(blankPreview.markdown).not.toContain('](https');
      expect(blankPreview.markdown).not.toContain('**错因：**');
      expect(blankPreview.markdown).not.toContain('**来源：**');
      expect(blankPreview.printHtml).not.toContain(answerSentinel);
      expect(blankPreview.printHtml).not.toContain(analysisSentinel);
      expect(blankPreview.printHtml).not.toContain('证据笔记');
      expect(blankPreview.printHtml).not.toContain('<script>');
      expect(blankPreview.printHtml).not.toContain('<a ');
      expect(blankPreview.printHtml).not.toContain('src="http');
      expect(blankPreview.printHtml).toContain('data:image/png;base64,');
      expect(blankPreview.printHtml).toContain("default-src 'none'");
      expect(blankPreview.previewModel).toMatchObject({
        title: blankPreview.title,
        template: 'blank',
        whitespace: 'medium',
        includeSourceFootnotes: false,
        includeRootCauses: false,
        includeReflections: false
      });
      expect(blankPreview.previewModel.questions).toHaveLength(1);
      expect(blankPreview.previewModel.questions[0]).toMatchObject({
        number: 1,
        answer: null,
        analysis: null,
        sourceFootnote: null,
        rootCauses: [],
        attemptLines: [],
        reflectionLines: [],
        promptImageCount: 1,
        answerImageCount: 0
      });
      expect(blankPreview.previewModel.questions[0]?.stem).toContain('请写出贝叶斯公式');
      const serializedBlankPreviewModel = JSON.stringify(blankPreview.previewModel);
      for (const sentinel of [
        answerSentinel,
        analysisSentinel,
        reflectionSentinel,
        scratchSentinel,
        'notes/private',
        '证据笔记'
      ]) {
        expect(serializedBlankPreviewModel).not.toContain(sentinel);
      }

      const exported = unwrap(
        await fixture.service.exportSheetV2({
          source: { kind: 'paper', paperId: paper.paper.id },
          template: 'blank',
          format: 'markdown',
          includeSourceFootnotes: true,
          includeRootCauses: true,
          includeReflections: true,
          expectedSnapshotId: blankPreview.snapshotId
        })
      );
      const exportRoot = path.resolve(
        fs.realpathSync(fixture.userDataDir),
        'exports',
        'practice-v2'
      );
      expect(path.resolve(exported.directoryPath).startsWith(`${exportRoot}${path.sep}`)).toBe(
        true
      );
      const markdownPath = exported.markdownPath;
      const htmlPath = exported.htmlPath;
      if (!markdownPath || !htmlPath) throw new Error('export paths missing');
      const markdown = fs.readFileSync(markdownPath, 'utf8');
      const html = fs.readFileSync(htmlPath, 'utf8');
      for (const sentinel of [
        answerSentinel,
        analysisSentinel,
        reflectionSentinel,
        scratchSentinel,
        'notes/private',
        '证据笔记'
      ]) {
        expect(markdown).not.toContain(sentinel);
        expect(html).not.toContain(sentinel);
      }
      expect(markdown).toContain('![题图](./assets/image-001.png)');
      expect(html).toContain('data:image/png;base64,');
      expect(html).toContain("default-src 'none'");
      expect(markdown).not.toContain(fixture.userDataDir);
      expect(html).not.toContain(fixture.userDataDir);
      const copiedAssetPath = path.join(exported.directoryPath, 'assets', 'image-001.png');
      const copied = PNG.sync.read(fs.readFileSync(copiedAssetPath));
      expect(copied.width).toBe(20);
      expect(copied.height).toBe(12);

      const movedDir = path.join(fixture.root, 'moved-export');
      fs.renameSync(exported.directoryPath, movedDir);
      const movedMarkdown = fs.readFileSync(path.join(movedDir, 'sheet.md'), 'utf8');
      const imageRef = /!\[题图\]\(\.\/assets\/([^)]+)\)/.exec(movedMarkdown);
      expect(imageRef?.[1]).toBe('image-001.png');
      if (!imageRef?.[1]) throw new Error('relative image reference missing');
      const movedPng = PNG.sync.read(fs.readFileSync(path.join(movedDir, 'assets', imageRef[1])));
      expect(movedPng.width).toBe(20);
      const movedHtml = fs.readFileSync(path.join(movedDir, 'sheet.html'), 'utf8');
      expect(movedHtml).toContain('data:image/png;base64,');
      expect(movedHtml).not.toContain(movedDir);

      unwrap(
        await fixture.service.submitAttemptV2(
          submitInput(paper, questionId, 'export-attempt', {
            recallGrade: 3,
            activeMs: 45_000,
            rootCauses: ['concept_confusion'],
            scratchpadText: scratchSentinel,
            reflectionNote: reflectionSentinel
          })
        )
      );
      const split = unwrap(
        await fixture.service.previewSheetV2({
          source: { kind: 'questions', questionIds: [questionId] },
          template: 'split',
          format: 'markdown',
          includeSourceFootnotes: true
        })
      );
      expect(split.markdown).toContain('## 答案与解析');
      expect(split.markdown).toContain(answerSentinel);
      expect(split.markdown).toContain(analysisSentinel);
      expect(split.markdown).not.toContain(reflectionSentinel);
      expect(split.markdown).not.toContain(scratchSentinel);
      expect(split.printHtml).toContain('<div class="page-break"></div>');
      expect(split.printHtml).not.toContain(reflectionSentinel);
      expect(split.previewModel.template).toBe('split');
      expect(split.previewModel.questions[0]).toMatchObject({
        answer: answerSentinel,
        analysis: analysisSentinel,
        rootCauses: [],
        reflectionLines: []
      });
      expect(split.previewModel.questions[0]?.attemptLines.length).toBeGreaterThan(0);
      expect(JSON.stringify(split.previewModel)).not.toContain(reflectionSentinel);
      expect(JSON.stringify(split.previewModel)).not.toContain(scratchSentinel);
      expect(split.previewModel.questions[0]?.sourceFootnote).toContain('证据笔记');
      expect(split.previewModel.questions[0]?.sourceFootnote).not.toContain('notes/private');

      const review = unwrap(
        await fixture.service.previewSheetV2({
          source: { kind: 'paper', paperId: paper.paper.id },
          template: 'review',
          format: 'markdown',
          includeSourceFootnotes: true,
          includeRootCauses: true,
          includeReflections: true
        })
      );
      expect(review.markdown).toContain(answerSentinel);
      expect(review.markdown).toContain(analysisSentinel);
      expect(review.markdown).toContain(reflectionSentinel);
      expect(review.markdown).toContain('概念混淆');
      expect(review.markdown).toContain('证据笔记');
      expect(review.markdown).not.toContain('notes/private');
      expect(review.markdown).not.toContain(scratchSentinel);
      expect(review.printHtml).not.toContain('<script>');
      expect(review.printHtml).not.toContain('<a ');
      expect(review.printHtml).not.toContain('src="http');
      expect(review.previewModel.template).toBe('review');
      expect(review.previewModel.questions[0]).toMatchObject({
        answer: answerSentinel,
        analysis: analysisSentinel,
        rootCauses: ['concept_confusion']
      });
      expect(review.previewModel.questions[0]?.attemptLines.length).toBeGreaterThan(0);
      expect(review.previewModel.questions[0]?.reflectionLines.join('\n')).toContain(
        reflectionSentinel
      );
      expect(review.previewModel.questions[0]?.sourceFootnote).toContain('证据笔记');
      const serializedReviewPreviewModel = JSON.stringify(review.previewModel);
      expect(serializedReviewPreviewModel).not.toContain(scratchSentinel);
      expect(serializedReviewPreviewModel).not.toContain('notes/private');

      const detail = unwrap(await fixture.service.getQuestionDetailV2(questionId));
      const assetStore = new PracticeV2AssetStore(fixture.userDataDir);
      const exporter = new PracticeV2Exporter({
        userDataDir: fixture.userDataDir,
        readVerifiedAsset: (relPath) => assetStore.readPublishedAsset(relPath)
      });
      const snapshot: ExportSheetSnapshotV2 = {
        title: '空白模型校验',
        sourceKind: 'questions',
        createdAt: '2026-12-28T02:00:00.000Z',
        questions: [
          {
            question: detail.question,
            evidence: detail.evidence,
            assets: [committed],
            timeline: detail.timeline
          }
        ]
      };
      const prepared = exporter.prepare(
        {
          source: { kind: 'questions', questionIds: [questionId] },
          template: 'blank',
          format: 'markdown'
        },
        snapshot
      );
      const questionModel = prepared.model.questions[0];
      expect(questionModel).toMatchObject({
        answer: null,
        analysis: null,
        sourceFootnote: null,
        rootCauses: [],
        attemptLines: [],
        reflectionLines: []
      });
      const serializedModel = JSON.stringify(prepared.model);
      for (const sentinel of [
        answerSentinel,
        analysisSentinel,
        reflectionSentinel,
        scratchSentinel,
        'notes/private',
        '证据笔记'
      ]) {
        expect(serializedModel).not.toContain(sentinel);
      }

      expectFailure(
        await fixture.service.previewSheetV2({
          source: {
            kind: 'questions',
            questionIds: Array.from({ length: 101 }, (_, index) => `q_${index}`)
          },
          template: 'blank',
          format: 'markdown'
        }),
        PracticeV2ErrorCode.LIMIT_EXCEEDED
      );
      expectFailure(
        await fixture.service.previewSheetV2({
          source: { kind: 'paper', paperId: paper.paper.id },
          template: 'blank',
          extra: true
        } as unknown as Parameters<PracticeV2Service['previewSheetV2']>[0]),
        PracticeV2ErrorCode.INVALID_INPUT
      );
    } finally {
      fixture.close();
    }

    const failingPdf = setupFixture('export-pdf-failure', new Date(2026, 11, 28, 10, 0, 0), {
      printToPdf: async () => {
        throw new Error('printer exploded');
      }
    });
    try {
      const questionId = await createQuestion(failingPdf.service);
      const paper = await startPaper(failingPdf.service, [questionId]);
      const failed = await failingPdf.service.exportSheetV2({
        source: { kind: 'paper', paperId: paper.paper.id },
        template: 'split',
        format: 'pdf'
      });
      expect(failed.ok).toBe(false);
      const exportRoot = path.join(failingPdf.userDataDir, 'exports', 'practice-v2');
      expect(fs.existsSync(exportRoot)).toBe(true);
      expect(fs.readdirSync(exportRoot)).toEqual([]);
    } finally {
      failingPdf.close();
    }

    const pdfFixture = setupFixture('export-pdf-success', new Date(2026, 11, 28, 10, 0, 0), {
      printToPdf: async () => Buffer.from('%PDF-1.4\n%fixture\n')
    });
    try {
      const questionId = await createQuestion(pdfFixture.service);
      const paper = await startPaper(pdfFixture.service, [questionId]);
      const result = unwrap(
        await pdfFixture.service.exportSheetV2({
          source: { kind: 'paper', paperId: paper.paper.id },
          template: 'blank',
          format: 'pdf'
        })
      );
      if (!result.pdfPath) throw new Error('pdf path missing');
      expect(fs.readFileSync(result.pdfPath).subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(fs.existsSync(result.htmlPath ?? '')).toBe(true);
    } finally {
      pdfFixture.close();
    }
  });

  it('registers exactly the Practice V2 IPC channels and rejects untrusted senders', async () => {
    const fixture = setupFixture('ipc', new Date('2026-12-28T10:00:00+08:00'));
    try {
      const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
      const fakeIpc: PracticeV2IpcInvoker = {
        handle(channel, listener) {
          handlers.set(
            channel,
            listener as unknown as (event: unknown, ...args: unknown[]) => unknown
          );
        },
        removeHandler(channel) {
          handlers.delete(channel);
        }
      };
      const openEvidenceCalls: OpenEvidenceV2Input[] = [];
      const revealCalls: RevealExportV2Input[] = [];
      const dispose = registerPracticeV2Ipc(fakeIpc, fixture.service, {
        isTrustedSender: (event) => (event as unknown as { trusted?: boolean }).trusted === true,
        openEvidence: async (input) => {
          openEvidenceCalls.push(input);
          return {
            requestId: input.requestId,
            questionId: input.questionId,
            status: 'located',
            reason: null,
            message: 'opened',
            target: null,
            checkedAt: new Date().toISOString()
          };
        },
        revealExport: async (input) => {
          revealCalls.push(input);
          return { ok: false, blocked: true, error: 'silent' };
        }
      });
      expect([...handlers.keys()].sort()).toEqual([...PRACTICE_V2_IPC_CHANNELS].sort());
      const untrusted = handlers.get(PRACTICE_V2_IPC.dashboard)?.({ trusted: false });
      expect(untrusted).toMatchObject({
        ok: false,
        error: { code: PracticeV2ErrorCode.INVALID_INPUT }
      });
      const trusted = await handlers.get(PRACTICE_V2_IPC.getPrefs)?.({ trusted: true });
      expect(trusted).toMatchObject({ ok: true });
      const evidenceReceipt = await handlers.get(PRACTICE_V2_IPC.openEvidence)?.(
        { trusted: true },
        { requestId: 'req-open-1', questionId: 'q-open-1' }
      );
      expect(evidenceReceipt).toMatchObject({ status: 'located' });
      expect(openEvidenceCalls).toEqual([{ requestId: 'req-open-1', questionId: 'q-open-1' }]);
      const reveal = await handlers.get(PRACTICE_V2_IPC.revealExport)?.(
        { trusted: true },
        { exportId: 'exp_0123456789abcdef0123456789abcdef' }
      );
      expect(reveal).toMatchObject({ ok: false, blocked: true });
      expect(revealCalls).toHaveLength(1);
      const navigateProbe = await handlers.get(PRACTICE_V2_IPC.navigate)?.({ trusted: true });
      expect(navigateProbe).toMatchObject({ ok: false, error: 'outbound-channel' });
      dispose();
      expect(handlers.size).toBe(0);
    } finally {
      fixture.close();
    }
  });
});
