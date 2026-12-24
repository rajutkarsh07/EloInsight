import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCw, LayoutDashboard } from 'lucide-react';

interface Props {
    children: ReactNode;
    /** When this value changes (e.g. the route), a caught error is cleared. */
    resetKey?: unknown;
}

interface State {
    error: Error | null;
}

/**
 * Catches render errors below it and shows a recovery screen instead of a
 * blank page. Used around the whole app and around each routed page, so a
 * crashing page keeps the sidebar usable.
 */
export class ErrorBoundary extends Component<Props, State> {
    state: State = { error: null };

    static getDerivedStateFromError(error: Error): State {
        return { error };
    }

    componentDidCatch(error: Error, info: ErrorInfo) {
        // Hook a monitoring service in here when one is added.
        console.error('Unhandled UI error:', error, info.componentStack);
    }

    componentDidUpdate(prevProps: Props) {
        if (this.state.error && !Object.is(prevProps.resetKey, this.props.resetKey)) {
            this.setState({ error: null });
        }
    }

    private reset = () => this.setState({ error: null });

    render() {
        const { error } = this.state;
        if (!error) return this.props.children;

        return (
            <div role="alert" className="min-h-[60vh] flex items-center justify-center p-6">
                <div className="w-full max-w-md bg-card border rounded-2xl p-8 text-center shadow-elevated">
                    <AlertTriangle className="mx-auto h-12 w-12 text-destructive mb-4" aria-hidden="true" />
                    <h2 className="text-2xl font-bold mb-2">Something went wrong</h2>
                    <p className="text-muted-foreground mb-6">
                        This page hit an unexpected error. You can try again or go back to the dashboard.
                    </p>
                    {import.meta.env.DEV && (
                        <pre className="text-left text-xs bg-muted/50 rounded-lg p-3 mb-6 overflow-auto max-h-40 whitespace-pre-wrap">
                            {error.message}
                        </pre>
                    )}
                    <div className="flex flex-col sm:flex-row gap-3 justify-center">
                        <button
                            type="button"
                            onClick={this.reset}
                            className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground font-medium hover:opacity-90"
                        >
                            <RotateCw size={16} aria-hidden="true" />
                            Try again
                        </button>
                        {/* Plain link with a full load: works even if the router itself failed. */}
                        <a
                            href="/dashboard"
                            className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg border font-medium hover:bg-accent"
                        >
                            <LayoutDashboard size={16} aria-hidden="true" />
                            Go to Dashboard
                        </a>
                    </div>
                </div>
            </div>
        );
    }
}

export default ErrorBoundary;
