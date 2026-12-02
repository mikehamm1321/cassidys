import { Component, type ErrorInfo, type ReactNode } from 'react';
import './error.css';

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** What this screen is, in staff words: "the order screen", "the kitchen screen". */
  screen: string;
  /** One line on what is safe, e.g. "The order you were taking is kept." */
  reassurance?: string | undefined;
  /** Who to turn to if it keeps happening. Staff screens say a manager; the website the shop. */
  help?: string | undefined;
  /** Told about the failure (to log it). Never shown to staff. */
  onError?: ((error: unknown, componentStack: string) => void) | undefined;
  /** Reload action; the page itself by default. Replaced in tests. */
  onReload?: (() => void) | undefined;
}

interface State {
  failed: boolean;
  /** Reloads asked for from this screen, to stop offering "Try again" forever. */
  retries: number;
}

/**
 * Catches a rendering failure anywhere below it. Without this React removes the whole page
 * and a terminal shows a blank white screen in the middle of a shift. Staff get a plain
 * message and two ways out: try the screen again (state is kept) or reload the page.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  override state: State = { failed: false, retries: 0 };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    try {
      this.props.onError?.(error, info.componentStack ?? '');
    } catch {
      // Reporting must never be the reason the fallback fails to show.
    }
  }

  private readonly retry = () => {
    this.setState((s) => ({ failed: false, retries: s.retries + 1 }));
  };

  private readonly reload = () => {
    if (this.props.onReload) this.props.onReload();
    else window.location.reload();
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const { screen, reassurance, help } = this.props;
    const canRetry = this.state.retries < 1;
    return (
      <div className="ui-crash" role="alert">
        <div className="ui-crash-card">
          <h1 className="ui-crash-title">Something went wrong on {screen}</h1>
          <p className="ui-crash-text">
            {reassurance ?? 'Nothing you saved is lost.'} Press Reload to start this screen again.{' '}
            {help ?? 'If it keeps happening, tell a manager.'}
          </p>
          <div className="ui-crash-actions">
            <button
              type="button"
              className="ui-crash-button ui-crash-primary"
              onClick={this.reload}
            >
              Reload
            </button>
            {canRetry && (
              <button type="button" className="ui-crash-button" onClick={this.retry}>
                Try again
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
