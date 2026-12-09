"use client";
/**
 * 3z W9: Stash's own error boundary around one generated panel. A panel that throws while rendering shows "This panel
 * could not be shown" in its place; the rest of the chat keeps working. Try again draws it once more, once; after a
 * second failure only the message stays. A new `resetKey` (the panel source) clears a failure and starts again; while
 * nothing failed, a new key changes nothing, so a streaming panel is not remounted on each chunk.
 * The fallback is plain markup that cannot throw. A vendor element that throws is caught by the vendor's own boundary,
 * which draws nothing (or its last good children) and reports a "render-error" to `Renderer.onError`; every library's
 * Renderer passes `usePanelErrors()` there, which fails this boundary the same way (3z W9 follow-up).
 */
import { Component, createContext, Fragment, useContext, useMemo, type ReactNode } from "react";

type RendererError = { source?: string; code?: string; message?: string };
/** Fails the nearest PanelBoundary. Outside one (tests, a bare library render) it does nothing. */
const PanelFail = createContext<(why: string) => void>(() => {});

/**
 * The `onError` for a vendor `<Renderer>`: an element that failed to render fails the panel. Parser and query errors
 * (a program still streaming, a tool that failed) are not render failures and are left to the panel.
 */
export function usePanelErrors(): (errors: readonly RendererError[]) => void {
  const fail = useContext(PanelFail);
  return useMemo(
    () => (errors) => {
      const e = errors.find((x) => x.source === "runtime" && x.code === "render-error");
      if (e) fail(e.message ?? "render failed");
    },
    [fail],
  );
}

interface Props {
  children: ReactNode;
  library: string;
  resetKey: string;
}
interface State {
  failed: boolean;
  attempt: number;
}

export class PanelBoundary extends Component<Props, State> {
  state: State = { failed: false, attempt: 0 };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  componentDidUpdate(prev: Props) {
    if (prev.resetKey !== this.props.resetKey && (this.state.failed || this.state.attempt)) this.setState({ failed: false, attempt: 0 });
  }

  componentDidCatch(error: unknown) {
    console.error(`generated ${this.props.library} panel failed`, error);
  }

  private fail = (why: string) => {
    if (this.state.failed) return;
    console.error(`generated ${this.props.library} panel failed`, why);
    this.setState({ failed: true });
  };

  private retry = () => this.setState((s) => (s.attempt < 1 ? { failed: false, attempt: s.attempt + 1 } : s));

  render() {
    if (!this.state.failed)
      return (
        <PanelFail.Provider value={this.fail}>
          <Fragment key={this.state.attempt}>{this.props.children}</Fragment>
        </PanelFail.Provider>
      );
    return (
      <div data-testid="agent-generated-block" data-library={this.props.library} data-failed="" role="status" className="text-xs text-muted-foreground">
        This panel could not be shown.
        {this.state.attempt < 1 ? (
          <>
            {" "}
            <button type="button" className="underline max-sm:min-h-11" onClick={this.retry}>
              Try again
            </button>
          </>
        ) : null}
      </div>
    );
  }
}
