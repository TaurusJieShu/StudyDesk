import { Component, type ReactNode } from 'react';

interface ModuleErrorBoundaryProps {
  moduleName: string;
  children: ReactNode;
}

interface ModuleErrorBoundaryState {
  error: Error | null;
}

/**
 * Per-module UI crash isolation: if a panel throws during rendering, only that
 * module degrades with a clean recovery action; the shell and other modules
 * stay alive.
 */
export class ModuleErrorBoundary extends Component<
  ModuleErrorBoundaryProps,
  ModuleErrorBoundaryState
> {
  override state: ModuleErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ModuleErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(): void {
    // Error is rendered cleanly inside the isolated module card.
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <section className="module-fallback" role="alert">
          <h3>「{this.props.moduleName}」模块暂时异常</h3>
          <p>{this.state.error.message || '渲染时发生意外错误，内核与其他模块不受影响。'}</p>
          <button
            className="paper-button"
            type="button"
            onClick={() => this.setState({ error: null })}
          >
            重新加载该模块
          </button>
        </section>
      );
    }
    return this.props.children;
  }
}
