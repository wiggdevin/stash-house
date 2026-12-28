"use client";
import { Button } from "@/ui";
import { Component, createContext, Fragment, useContext, useMemo, type ReactNode } from "react";

type RendererError = { source?: string; code?: string; message?: string };
const PanelFail = createContext<(why: string) => void>(() => {});
export function usePanelErrors(): (errors: readonly RendererError[]) => void {
  const fail = useContext(PanelFail);
  return useMemo(() => (errors) => { const e = errors.find((x) => x.source === "runtime" && x.code === "render-error"); if (e) fail(e.message ?? "render failed"); }, [fail]);
}

interface Props { children: ReactNode; library: string; resetKey: string; }
interface State { failed: boolean; attempt: number; }
export class PanelBoundary extends Component<Props, State> {
  state: State = { failed: false, attempt: 0 };
  static getDerivedStateFromError(): Partial<State> { return { failed: true }; }
  componentDidUpdate(prev: Props) { if (prev.resetKey !== this.props.resetKey && (this.state.failed || this.state.attempt)) this.setState({ failed: false, attempt: 0 }); }
  componentDidCatch(error: unknown) { console.error(`generated ${this.props.library} panel failed`, error); }
  private fail = (why: string) => { if (!this.state.failed) { console.error(`generated ${this.props.library} panel failed`, why); this.setState({ failed: true }); } };
  private retry = () => this.setState((s) => (s.attempt < 1 ? { failed: false, attempt: s.attempt + 1 } : s));
  render() {
    if (!this.state.failed) return <PanelFail.Provider value={this.fail}><Fragment key={this.state.attempt}>{this.props.children}</Fragment></PanelFail.Provider>;
    return (
      <div data-testid="agent-generated-block" data-library={this.props.library} data-failed="" role="status" className="text-xs text-muted-foreground">
        This panel could not be shown.
        {this.state.attempt < 1 && <> <Button size="sm" variant="quiet" onClick={this.retry}>Try again</Button></>}
      </div>
    );
  }
}
