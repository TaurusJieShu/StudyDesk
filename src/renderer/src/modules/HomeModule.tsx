import type { ReactElement } from 'react';
import type { AppState } from '../../../shared/ipc';
import type { ModuleId, OptionalModuleId } from '../../../shared/modules';
import type { PluginHealth } from '../../../shared/plugin';
import { StudyDeskHomeView } from './desk-home/StudyDeskHomeView';
import type { HomeSessionState } from '../features/studyDesk/moduleSessionCache';
import '../styles/home-module.css';

interface HomeModuleProps {
  state: AppState | null;
  hiddenModules: readonly OptionalModuleId[];
  plugins: readonly PluginHealth[];
  onNavigate: (id: ModuleId) => void;
  onContinue: (url: string) => void;
  onOpenNote: (relPath: string) => void;
  onSearch: () => void;
  onOpenWeb: () => void;
  onOpenLocal: () => void;
  sessionCache?: { home?: HomeSessionState };
}

/** Honest due-card hint: review lives in the Vault, Home never opens the drawer directly. */
export function flashcardDueHint(dueCount: number): string {
  return `${dueCount} 张闪卡今日到期`;
}

/**
 * HomeModule now hosts the 「研习案头」 desk view. It keeps the historical
 * callback surface for the workbench shell and search/continuation shortcuts,
 * while all list, project, source and note actions flow through `desk:*` IPC.
 * Nothing here starts playback on mount.
 */
export function HomeModule({
  state,
  hiddenModules,
  plugins,
  onNavigate,
  onContinue,
  onOpenNote,
  onSearch,
  onOpenWeb,
  onOpenLocal,
  sessionCache
}: HomeModuleProps): ReactElement {
  return (
    <div className="home-module-host">
      <StudyDeskHomeView
        state={state}
        hiddenModules={hiddenModules}
        plugins={plugins}
        onNavigate={onNavigate}
        onSearch={onSearch}
        onContinue={onContinue}
        onOpenNote={onOpenNote}
        onOpenWeb={onOpenWeb}
        onOpenLocal={onOpenLocal}
        sessionCache={sessionCache}
      />
    </div>
  );
}
