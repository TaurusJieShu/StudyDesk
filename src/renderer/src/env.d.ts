import type { Rect } from '../../entities/card/geometry';
import type { SelectorApi, StudyDeskApi } from '../../shared/api';

declare global {
  interface Window {
    studydesk: StudyDeskApi;
    /** StudyDesk bridge global: desk (「研习案头」) + Practice V3. */
    studyDesk?: StudyDeskApi;
    selectorApi: SelectorApi;
    __studydeskPreview?: (rect: Rect) => boolean;
  }
}

export {};
