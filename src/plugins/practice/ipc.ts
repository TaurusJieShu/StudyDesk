import type { IpcMain } from 'electron';
import type {
  CorrectAttemptInput,
  CreateQuestionInput,
  GeneratePaperInput,
  QuestionFilter,
  SubmitAttemptInput,
  UpdateQuestionInput
} from '../../shared/practice';
import type { PracticeService } from './service';

export type PracticeIpcMain = Pick<IpcMain, 'handle'> & {
  removeHandler?: (channel: string) => void;
};

/** Optional controlled registrar (e.g. `trustedIpc`) that enforces caller policy. */
export interface PracticeIpcRegistrar extends PracticeIpcMain {
  readonly isTrustedIpcRegistrar?: true;
}

export const PRACTICE_IPC_CHANNELS = [
  'practice:summary',
  'practice:list-questions',
  'practice:create-question',
  'practice:update-question',
  'practice:delete-question',
  'practice:generate-paper',
  'practice:list-papers',
  'practice:get-paper',
  'practice:submit-attempt',
  'practice:correct-attempt',
  'practice:list-attempts',
  'practice:complete-paper',
  'practice:export-paper'
] as const;

/**
 * One-line Electron main-process wiring: every channel matches the frozen
 * `window.studydesk.practice.*` bridge in `src/preload/app.ts`.
 * Returns a disposer that removes the handlers again.
 */
export function registerPracticeIpc(
  ipcMain: PracticeIpcMain,
  service: PracticeService,
  registrar?: PracticeIpcRegistrar
): () => void {
  const target = registrar ?? ipcMain;
  const channels: string[] = [];
  const register = (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown
  ): void => {
    target.removeHandler?.(channel);
    target.handle(channel, listener as Parameters<IpcMain['handle']>[1]);
    channels.push(channel);
  };

  register('practice:summary', () => service.getSummary());
  register('practice:list-questions', (_event, filter) =>
    service.listQuestions(filter as QuestionFilter | undefined)
  );
  register('practice:create-question', (_event, input) =>
    service.createQuestion(input as CreateQuestionInput)
  );
  register('practice:update-question', (_event, input) =>
    service.updateQuestion(input as UpdateQuestionInput)
  );
  register('practice:delete-question', (_event, id) => service.deleteQuestion(String(id ?? '')));
  register('practice:generate-paper', (_event, input) =>
    service.generatePaper(input as GeneratePaperInput)
  );
  register('practice:list-papers', () => service.listPapers());
  register('practice:get-paper', (_event, paperId) => service.getPaper(String(paperId ?? '')));
  register('practice:submit-attempt', (_event, input) =>
    service.submitAttempt(input as SubmitAttemptInput)
  );
  register('practice:correct-attempt', (_event, input) =>
    service.correctAttempt(input as CorrectAttemptInput)
  );
  register('practice:list-attempts', (_event, questionId) =>
    service.listAttempts(String(questionId ?? ''))
  );
  register('practice:complete-paper', (_event, paperId) =>
    service.completePaper(String(paperId ?? ''))
  );
  register('practice:export-paper', (_event, paperId) =>
    service.exportPaperMarkdown(String(paperId ?? ''))
  );

  return () => {
    for (const channel of channels) target.removeHandler?.(channel);
  };
}
