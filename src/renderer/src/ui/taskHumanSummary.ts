import {
  buildUnifiedTaskSummary,
  type TaskSummaryStatOverrides,
  type UnifiedTaskSummary
} from '../../../shared/taskSummary';
import type { DistillTask } from '../../../shared/tasks';

/**
 * Strips raw platform suffixes and developer telemetry labels so Distill Queue
 * task titles read cleanly like course lecture titles.
 */
export function cleanTaskDisplayTitle(rawTitle: string): string {
  return (
    rawTitle
      .replace(/\s*·\s*Web\s*自动截图蒸馏$/i, '')
      .replace(/[_-]\s*哔哩哔哩[_-]bilibili/gi, '')
      .replace(/\s*-\s*bilibili$/i, '')
      .replace(/\s+/g, ' ')
      .trim() || rawTitle
  );
}

/**
 * Queue-row summary adapter. Delegates to the single shared
 * `buildUnifiedTaskSummary` implementation so queue cards, material details and
 * the inspector snapshot always speak with one vocabulary and structure.
 */
export function buildQuickTaskSummary(
  task: DistillTask,
  stats?: TaskSummaryStatOverrides
): UnifiedTaskSummary {
  return stats ? buildUnifiedTaskSummary({ task, stats }) : buildUnifiedTaskSummary(task);
}
