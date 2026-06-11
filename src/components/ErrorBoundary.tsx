'use client';

import React, { Component, ErrorInfo, ReactNode } from 'react';

interface Props {
    children: ReactNode;
    fallback?: ReactNode;
    /** When this value changes (e.g. route pathname), a caught error is cleared. */
    resetKey?: string;
}

interface State {
    hasError: boolean;
    error: Error | null;
    reloading: boolean;
}

const CHUNK_RELOAD_KEY = 'chunk-reload-at';

/**
 * A lazy route chunk can 404 after a deploy replaces the hashed asset files
 * a still-open tab references. Match the import-failure messages each engine
 * throws so we can recover with a reload instead of a dead page.
 */
function isChunkLoadError(error: Error | null): boolean {
    if (!error) return false;
    return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError/i.test(
        `${error.name ?? ''} ${error.message ?? ''}`,
    );
}

/**
 * B-L1: React error boundary to prevent unhandled component errors
 * from crashing entire pages.
 *
 * Also recovers from stale-deploy chunk loads: when a lazy import fails
 * because the tab predates the latest deploy, it reloads the page once
 * (sessionStorage-throttled so a genuinely broken asset can't reload-loop).
 *
 * Usage:
 *   <ErrorBoundary>
 *     <YourPage />
 *   </ErrorBoundary>
 */
export class ErrorBoundary extends Component<Props, State> {
    constructor(props: Props) {
        super(props);
        this.state = { hasError: false, error: null, reloading: false };
    }

    static getDerivedStateFromError(error: Error): Partial<State> {
        return { hasError: true, error };
    }

    componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
        console.error('ErrorBoundary caught:', error, errorInfo);
        if (isChunkLoadError(error) && this.tryReload()) {
            this.setState({ reloading: true });
        }
    }

    componentDidUpdate(prevProps: Props): void {
        if (this.props.resetKey !== prevProps.resetKey && this.state.hasError) {
            this.setState({ hasError: false, error: null, reloading: false });
        }
    }

    /** Reload at most once per 30s window. Returns false if throttled or storage is unavailable. */
    private tryReload(): boolean {
        try {
            const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? 0);
            if (Date.now() - last < 30_000) return false;
            sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
            window.location.reload();
            return true;
        } catch {
            return false;
        }
    }

    render(): ReactNode {
        if (this.state.reloading) {
            return <div style={{ padding: '2rem' }}>Loading…</div>;
        }

        if (this.state.hasError) {
            if (this.props.fallback) return this.props.fallback;

            const chunkError = isChunkLoadError(this.state.error);
            return (
                <div style={{
                    padding: '2rem',
                    textAlign: 'center',
                    color: 'var(--color-text-secondary, #666)',
                }}>
                    <h2 style={{ marginBottom: '0.5rem', color: 'var(--color-text-primary, #333)' }}>
                        {chunkError ? 'A new version of the app is available' : 'Something went wrong'}
                    </h2>
                    <p style={{ marginBottom: '1rem' }}>
                        {chunkError
                            ? 'Refresh the page to load the latest version.'
                            : 'An unexpected error occurred. Please try refreshing the page.'}
                    </p>
                    <button
                        onClick={() =>
                            chunkError
                                ? window.location.reload()
                                : this.setState({ hasError: false, error: null, reloading: false })
                        }
                        style={{
                            padding: '0.5rem 1rem',
                            borderRadius: '6px',
                            border: '1px solid var(--color-border, #ddd)',
                            background: 'var(--color-bg-primary, #fff)',
                            cursor: 'pointer',
                        }}
                    >
                        {chunkError ? 'Refresh' : 'Try Again'}
                    </button>
                </div>
            );
        }

        return this.props.children;
    }
}
