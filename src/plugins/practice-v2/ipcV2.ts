import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type {
  AppendQuestionNoteV2Input,
  ArchiveQuestionV2Input,
  CommitPrivateImageV2Input,
  CorrectAttemptV2Input,
  CreateQuestionV2Input,
  ExportSheetV2Input,
  FinishPaperV2Input,
  ListQuestionsV2Filter,
  PreviewSheetV2Input,
  ResolveEvidenceV2Input,
  SaveItemProgressV2Input,
  SetPrefsV2Input,
  SkipPaperItemV2Input,
  StagePrivateImageV2Input,
  StartSessionV2Input,
  SubmitAttemptV2Input,
  UpdateQuestionV2Input
} from '../../shared/practiceV2';
import {
  PRACTICE_V2_IPC,
  PRACTICE_V2_IPC_CHANNELS,
  type EvidenceNavigationReceiptV2,
  type OpenEvidenceV2Input,
  type RevealExportV2Input,
  type RevealExportV2Result
} from '../../shared/practiceV2';
import type { PracticeV2Service } from './serviceV2';

export type PracticeV2IpcInvoker = Pick<IpcMain, 'handle'> & {
  removeHandler?: (channel: string) => void;
};

export type PracticeV2IpcMain = PracticeV2IpcInvoker;

export type PracticeV2SenderCheck = (event: IpcMainInvokeEvent) => boolean;

export type PracticeV2EvidenceOpener = (
  input: OpenEvidenceV2Input
) => Promise<EvidenceNavigationReceiptV2>;

export type PracticeV2ExportRevealer = (
  input: RevealExportV2Input
) => Promise<RevealExportV2Result>;

export interface PracticeV2IpcOptions {
  isTrustedSender?: PracticeV2SenderCheck;
  openEvidence?: PracticeV2EvidenceOpener;
  revealExport?: PracticeV2ExportRevealer;
}

function trusted(options: PracticeV2IpcOptions, event: IpcMainInvokeEvent): boolean {
  if (!options.isTrustedSender) return false;
  try {
    return options.isTrustedSender(event) === true;
  } catch {
    return false;
  }
}

const UNTRUSTED_SENDER_RESULT = {
  ok: false as const,
  error: {
    code: 'INVALID_INPUT' as const,
    message: 'Untrusted Practice V2 IPC sender',
    retryable: false
  }
};

/**
 * Registers only the frozen `practice-v2:*` channels. Routes are deliberately
 * not mounted; every handler rejects callers that do not pass the trusted
 * workbench-frame hook supplied by the integration step.
 */
export function registerPracticeV2Ipc(
  ipcMain: PracticeV2IpcInvoker,
  service: PracticeV2Service,
  options: PracticeV2IpcOptions
): () => void {
  const registered: string[] = [];
  const register = (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  ): void => {
    ipcMain.removeHandler?.(channel);
    ipcMain.handle(channel, listener);
    registered.push(channel);
  };
  const guard =
    <Args extends unknown[]>(
      fn: (event: IpcMainInvokeEvent, ...args: Args) => unknown
    ): ((event: IpcMainInvokeEvent, ...args: Args) => unknown) =>
    (event, ...args) => {
      if (!trusted(options, event)) return UNTRUSTED_SENDER_RESULT;
      return fn(event, ...args);
    };

  register(
    PRACTICE_V2_IPC.dashboard,
    guard(() => service.getDashboardV2())
  );
  register(
    PRACTICE_V2_IPC.startSession,
    guard((_event, input) => service.startSessionV2(input as StartSessionV2Input))
  );
  register(
    PRACTICE_V2_IPC.getPaperProgress,
    guard((_event, paperId) => service.getPaperProgressV2(paperId as string))
  );
  register(
    PRACTICE_V2_IPC.getPaperReview,
    guard((_event, paperId) => service.getPaperReviewV2(paperId as string))
  );
  register(
    PRACTICE_V2_IPC.saveItemProgress,
    guard((_event, input) => service.saveItemProgressV2(input as SaveItemProgressV2Input))
  );
  register(
    PRACTICE_V2_IPC.skipItem,
    guard((_event, input) => service.skipItemV2(input as SkipPaperItemV2Input))
  );
  register(
    PRACTICE_V2_IPC.finishPaper,
    guard((_event, input) => service.finishPaperV2(input as FinishPaperV2Input))
  );
  register(
    PRACTICE_V2_IPC.submitAttempt,
    guard((_event, input) => service.submitAttemptV2(input as SubmitAttemptV2Input))
  );
  register(
    PRACTICE_V2_IPC.correctAttempt,
    guard((_event, input) => service.correctAttemptV2(input as CorrectAttemptV2Input))
  );
  register(
    PRACTICE_V2_IPC.listQuestions,
    guard((_event, filter) => service.listQuestionsV2(filter as ListQuestionsV2Filter | undefined))
  );
  register(
    PRACTICE_V2_IPC.getQuestionDetail,
    guard((_event, questionId) => service.getQuestionDetailV2(questionId as string))
  );
  register(
    PRACTICE_V2_IPC.createQuestion,
    guard((_event, input) => service.createQuestionV2(input as CreateQuestionV2Input))
  );
  register(
    PRACTICE_V2_IPC.updateQuestion,
    guard((_event, input) => service.updateQuestionV2(input as UpdateQuestionV2Input))
  );
  register(
    PRACTICE_V2_IPC.appendQuestionNote,
    guard((_event, input) => service.appendQuestionNoteV2(input as AppendQuestionNoteV2Input))
  );
  register(
    PRACTICE_V2_IPC.archiveQuestion,
    guard((_event, input) => service.archiveQuestionV2(input as ArchiveQuestionV2Input))
  );
  register(
    PRACTICE_V2_IPC.getPrefs,
    guard(() => service.getPrefsV2())
  );
  register(
    PRACTICE_V2_IPC.setPrefs,
    guard((_event, input) => service.setPrefsV2(input as SetPrefsV2Input))
  );
  register(
    PRACTICE_V2_IPC.resolveEvidence,
    guard((_event, input) => service.resolveEvidenceV2(input as ResolveEvidenceV2Input))
  );
  register(
    PRACTICE_V2_IPC.stagePrivateImage,
    guard((_event, input) => service.stagePrivateImageV2(input as StagePrivateImageV2Input))
  );
  register(
    PRACTICE_V2_IPC.commitPrivateImage,
    guard((_event, input) => service.commitPrivateImageV2(input as CommitPrivateImageV2Input))
  );
  register(
    PRACTICE_V2_IPC.previewSheet,
    guard((_event, input) => service.previewSheetV2(input as PreviewSheetV2Input))
  );
  register(
    PRACTICE_V2_IPC.exportSheet,
    guard((_event, input) => service.exportSheetV2(input as ExportSheetV2Input))
  );
  register(
    PRACTICE_V2_IPC.openEvidence,
    guard(async (_event, input) => {
      const record = input && typeof input === 'object' ? (input as OpenEvidenceV2Input) : null;
      if (!record) {
        return {
          requestId: '',
          questionId: '',
          status: 'blocked' as const,
          reason: 'invalid',
          message: '来源请求不完整',
          target: null,
          checkedAt: new Date().toISOString()
        };
      }
      if (!options.openEvidence) {
        return {
          requestId: record.requestId,
          questionId: record.questionId,
          status: 'blocked' as const,
          reason: 'NOT_READY',
          message: 'Practice V2 来源定位尚未就绪',
          target: null,
          checkedAt: new Date().toISOString()
        };
      }
      return options.openEvidence(record);
    })
  );
  register(
    PRACTICE_V2_IPC.revealExport,
    guard(async (_event, input) => {
      const record = input && typeof input === 'object' ? (input as RevealExportV2Input) : null;
      if (!record) {
        return { ok: false as const, blocked: true, error: '导出定位请求不完整' };
      }
      if (!options.revealExport) {
        return { ok: false as const, blocked: true, error: '导出定位尚未就绪' };
      }
      return options.revealExport(record);
    })
  );
  // `navigate` is an outbound main→renderer channel. Register it as a guarded
  // no-op so the handler registry remains exactly the frozen channel list and
  // renderer code can never invoke it as a side channel.
  register(
    PRACTICE_V2_IPC.navigate,
    guard(() => ({ ok: false, error: 'outbound-channel' }))
  );

  return () => {
    for (const channel of registered) ipcMain.removeHandler?.(channel);
  };
}

export function practiceV2IpcChannels(): readonly string[] {
  return PRACTICE_V2_IPC_CHANNELS;
}
