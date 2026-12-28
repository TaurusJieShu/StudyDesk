import './lessonMetaCore.js';

const api = globalThis.StudyDeskLessonMeta;

if (!api) {
  throw new Error('lessonMeta core 未初始化');
}

export const MAX_LESSON_TITLE_LENGTH = api.MAX_LESSON_TITLE_LENGTH;
export const FALLBACK_LESSON_TITLE = api.FALLBACK_LESSON_TITLE;
export const normalizeWhitespace = api.normalizeWhitespace;
export const stripSiteSuffix = api.stripSiteSuffix;
export const cleanTitle = api.cleanTitle;
export const composeLessonTitle = api.composeLessonTitle;
export const extractLessonMeta = api.extractLessonMeta;

export default api;
