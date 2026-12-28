import {
  PRACTICE_V3_IPC,
  PRACTICE_V3_IPC_CHANNELS,
  PracticeV3ErrorCode,
  type PracticeV3AnalyticsFilter,
  type PracticeV3BlackboardQuery,
  type PracticeV3CorrectAttemptInput,
  type PracticeV3CreateIssueInput,
  type PracticeV3CreatePaperInput,
  type PracticeV3Envelope,
  type PracticeV3ImageUploadInput,
  type PracticeV3IssueFilter,
  type PracticeV3ListTagsFilter,
  type PracticeV3ManageBlackboardInput,
  type PracticeV3ManageReviewInput,
  type PracticeV3QuestionContextInput,
  type PracticeV3QuestionFilter,
  type PracticeV3RecordResultsInput,
  type PracticeV3SaveDraftInput,
  type PracticeV3SavePreferencesInput,
  type PracticeV3SaveQuestionsInput,
  type PracticeV3SaveStudySetInput,
  type PracticeV3SaveTagInput,
  type PracticeV3SubmitPaperInput,
  type PracticeV3UpdateIssueInput
} from '../../../shared/practiceV3Contract';
import { redactRouteSensitiveText } from '../../httpRouteSafety';
import { PracticeV3DomainError, errorMessage, isRecord, practiceV3ErrorInfo } from './domain';
import type { PracticeV3Service } from './service';

/**
 * Minimal handle surface shared by Electron `ipcMain` and the main-process
 * `trustedIpc` registrar (which adds role policy enforcement). Keeping this
 * structural avoids importing Electron or main-process code into the plugin.
 */
export interface PracticeV3IpcHandle {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
  removeHandler?(channel: string): void;
}

export interface PracticeV3IpcOptions {
  log?: (type: string, data?: object) => void;
}

interface ExtractedIdArgs {
  id: string;
  payload: unknown;
}

function extractIdArgs(args: unknown[], keys: readonly string[]): ExtractedIdArgs {
  const first = args[0];
  if (typeof first === 'string') {
    return { id: first, payload: args[1] };
  }
  if (isRecord(first)) {
    let id = '';
    for (const key of keys) {
      if (typeof first[key] === 'string') {
        id = first[key] as string;
        break;
      }
    }
    const nested = first.input ?? first.payload ?? first.draft;
    if (isRecord(nested)) {
      return { id, payload: nested };
    }
    return { id, payload: first };
  }
  return { id: '', payload: args[1] };
}

function optionalFilter<T>(value: unknown): T | undefined {
  if (isRecord(value)) {
    const nested = value.filter ?? value.query;
    if (isRecord(nested)) return nested as T;
  }
  return isRecord(value) ? (value as T) : undefined;
}

function internalError(): PracticeV3Envelope<never> {
  return {
    ok: false,
    error: {
      code: PracticeV3ErrorCode.INTERNAL_ERROR,
      message: 'internal error',
      retryable: false,
      status: 500
    }
  };
}

/**
 * Registers all frozen `practice-v3:*` channels on an injected registrar.
 * Handlers return `PracticeV3Envelope<T>` so domain errors survive Electron's
 * IPC serialization with stable codes and never leak stack traces.
 */
export function registerPracticeV3Ipc(
  registrar: PracticeV3IpcHandle,
  service: PracticeV3Service,
  options: PracticeV3IpcOptions = {}
): () => void {
  const registered: string[] = [];
  const register = (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown
  ): void => {
    registrar.removeHandler?.(channel);
    registrar.handle(channel, listener);
    registered.push(channel);
  };
  const wrap =
    <T>(channel: string, fn: (...args: unknown[]) => T) =>
    (event: unknown, ...args: unknown[]): PracticeV3Envelope<T> => {
      void event;
      try {
        return { ok: true, data: fn(...args) };
      } catch (error) {
        if (error instanceof PracticeV3DomainError) {
          return { ok: false, error: practiceV3ErrorInfo(error) };
        }
        try {
          options.log?.('practice-v3-ipc-error', {
            channel,
            message: redactRouteSensitiveText(errorMessage(error))
          });
        } catch {
          // logging must never alter the IPC response
        }
        return internalError();
      }
    };

  register(
    PRACTICE_V3_IPC.overview,
    wrap(PRACTICE_V3_IPC.overview, () => service.getOverview())
  );
  register(
    PRACTICE_V3_IPC.listQuestions,
    wrap(PRACTICE_V3_IPC.listQuestions, (filter) =>
      service.listQuestions(optionalFilter<PracticeV3QuestionFilter>(filter))
    )
  );
  register(
    PRACTICE_V3_IPC.saveQuestions,
    wrap(PRACTICE_V3_IPC.saveQuestions, (input) =>
      service.saveQuestions(input as PracticeV3SaveQuestionsInput)
    )
  );
  register(
    PRACTICE_V3_IPC.getQuestionContext,
    wrap(PRACTICE_V3_IPC.getQuestionContext, (input) =>
      service.getQuestionContext(input as PracticeV3QuestionContextInput)
    )
  );
  register(
    PRACTICE_V3_IPC.createPaper,
    wrap(PRACTICE_V3_IPC.createPaper, (input) =>
      service.createPaper(input as PracticeV3CreatePaperInput)
    )
  );
  register(
    PRACTICE_V3_IPC.getPaper,
    wrap(PRACTICE_V3_IPC.getPaper, (...args) => {
      const extracted = extractIdArgs(args, ['paperId', 'id']);
      const rawOptionSource = typeof args[0] === 'string' ? args[1] : args[0];
      const optionSource =
        isRecord(rawOptionSource) && isRecord(rawOptionSource.options)
          ? rawOptionSource.options
          : rawOptionSource;
      const options =
        isRecord(optionSource) && optionSource.includeAnswers !== undefined
          ? { includeAnswers: optionSource.includeAnswers as boolean }
          : undefined;
      return service.getPaper(extracted.id, options);
    })
  );
  register(
    PRACTICE_V3_IPC.saveDraft,
    wrap(PRACTICE_V3_IPC.saveDraft, (...args) => {
      const extracted = extractIdArgs(args, ['paperId', 'id']);
      return service.saveDraft(extracted.id, extracted.payload as PracticeV3SaveDraftInput);
    })
  );
  register(
    PRACTICE_V3_IPC.uploadAnswerImage,
    wrap(PRACTICE_V3_IPC.uploadAnswerImage, (input) =>
      service.uploadImage(input as PracticeV3ImageUploadInput)
    )
  );
  register(
    PRACTICE_V3_IPC.submitPaper,
    wrap(PRACTICE_V3_IPC.submitPaper, (...args) => {
      const extracted = extractIdArgs(args, ['paperId', 'id']);
      const payload =
        typeof args[0] === 'string'
          ? (args[1] as PracticeV3SubmitPaperInput | undefined)
          : (extracted.payload as PracticeV3SubmitPaperInput | undefined);
      return service.submitPaper(extracted.id, payload);
    })
  );
  register(
    PRACTICE_V3_IPC.recordResults,
    wrap(PRACTICE_V3_IPC.recordResults, (...args) => {
      const extracted = extractIdArgs(args, ['paperId', 'id']);
      return service.recordResults(extracted.id, extracted.payload as PracticeV3RecordResultsInput);
    })
  );
  register(
    PRACTICE_V3_IPC.correctAttempt,
    wrap(PRACTICE_V3_IPC.correctAttempt, (...args) => {
      const extracted = extractIdArgs(args, ['paperId', 'id']);
      return service.correctAttempt(
        extracted.id,
        extracted.payload as PracticeV3CorrectAttemptInput
      );
    })
  );
  register(
    PRACTICE_V3_IPC.listIssues,
    wrap(PRACTICE_V3_IPC.listIssues, (filter) =>
      service.listIssues(optionalFilter<PracticeV3IssueFilter>(filter))
    )
  );
  register(
    PRACTICE_V3_IPC.createIssue,
    wrap(PRACTICE_V3_IPC.createIssue, (input) =>
      service.createIssue(input as PracticeV3CreateIssueInput)
    )
  );
  register(
    PRACTICE_V3_IPC.updateIssue,
    wrap(PRACTICE_V3_IPC.updateIssue, (...args) => {
      const extracted = extractIdArgs(args, ['issueId', 'id']);
      return service.updateIssue(extracted.id, extracted.payload as PracticeV3UpdateIssueInput);
    })
  );
  register(
    PRACTICE_V3_IPC.getBlackboard,
    wrap(PRACTICE_V3_IPC.getBlackboard, (query) =>
      service.getBlackboard(optionalFilter<PracticeV3BlackboardQuery>(query))
    )
  );
  register(
    PRACTICE_V3_IPC.manageBlackboard,
    wrap(PRACTICE_V3_IPC.manageBlackboard, (input) =>
      service.manageBlackboard(input as PracticeV3ManageBlackboardInput)
    )
  );
  register(
    PRACTICE_V3_IPC.listTags,
    wrap(PRACTICE_V3_IPC.listTags, (filter) =>
      service.listTags(optionalFilter<PracticeV3ListTagsFilter>(filter))
    )
  );
  register(
    PRACTICE_V3_IPC.saveTag,
    wrap(PRACTICE_V3_IPC.saveTag, (input) => service.saveTag(input as PracticeV3SaveTagInput))
  );
  register(
    PRACTICE_V3_IPC.listStudySets,
    wrap(PRACTICE_V3_IPC.listStudySets, (filter) =>
      service.listStudySets(optionalFilter<{ includeArchived?: boolean }>(filter))
    )
  );
  register(
    PRACTICE_V3_IPC.saveStudySet,
    wrap(PRACTICE_V3_IPC.saveStudySet, (input) =>
      service.saveStudySet(input as PracticeV3SaveStudySetInput)
    )
  );
  register(
    PRACTICE_V3_IPC.manageReview,
    wrap(PRACTICE_V3_IPC.manageReview, (input) =>
      service.manageReview(input as PracticeV3ManageReviewInput)
    )
  );
  register(
    PRACTICE_V3_IPC.analytics,
    wrap(PRACTICE_V3_IPC.analytics, (filter) =>
      service.getAnalytics(optionalFilter<PracticeV3AnalyticsFilter>(filter))
    )
  );
  register(
    PRACTICE_V3_IPC.getPreferences,
    wrap(PRACTICE_V3_IPC.getPreferences, () => service.getPreferences())
  );
  register(
    PRACTICE_V3_IPC.savePreferences,
    wrap(PRACTICE_V3_IPC.savePreferences, (input) =>
      service.savePreferences(input as PracticeV3SavePreferencesInput)
    )
  );

  return () => {
    for (const channel of registered) {
      try {
        registrar.removeHandler?.(channel);
      } catch {
        // ignore disposer failures
      }
    }
  };
}

export function practiceV3IpcChannels(): readonly string[] {
  return PRACTICE_V3_IPC_CHANNELS;
}

export { PRACTICE_V3_IPC, PRACTICE_V3_IPC_CHANNELS };
