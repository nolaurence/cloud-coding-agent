import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";

interface ErrorBoundaryProps {
  children: ReactNode;
  title?: string;
  description?: string;
  resetKey?: string | number | null;
  compact?: boolean;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const title = this.props.title ?? "界面渲染出错";
    const description =
      this.props.description ?? "该区域发生意外异常，可尝试重新加载此模块。";

    return (
      <div
        role="alert"
        className={`flex h-full min-h-[8rem] w-full flex-col items-center justify-center gap-3 text-center ${
          this.props.compact ? "p-4" : "p-6"
        }`}
      >
        <div className="flex size-10 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
          <AlertTriangle className="size-5" aria-hidden="true" />
        </div>
        <div className="max-w-md space-y-1">
          <h2 className="text-sm font-medium text-foreground">{title}</h2>
          <p className="text-xs leading-5 text-muted-foreground">{description}</p>
          {error.message && (
            <p className="mt-1 break-all rounded-md bg-muted px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
              {error.message}
            </p>
          )}
        </div>
        <Button type="button" variant="outline" size="sm" onClick={this.handleReset}>
          <RotateCw className="size-3.5" />
          重试
        </Button>
      </div>
    );
  }
}
