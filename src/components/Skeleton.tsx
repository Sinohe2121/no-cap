/**
 * Loading skeletons. Heavy pages used to hold a full-page spinner until every
 * fetch resolved; painting the page's structure immediately reads as "already
 * loading" instead of "blank", which is most of perceived latency.
 */

export function Skeleton({ className = '' }: { className?: string }) {
    return (
        <div
            className={`animate-pulse rounded-xl ${className}`}
            style={{ background: 'var(--bg-surface-2, #F4F4F6)' }}
        />
    );
}

/** Generic hub-page shape: title line, KPI strip, two chart panels. */
export function PageSkeleton({ kpis = 4 }: { kpis?: number }) {
    return (
        <div className="pb-12" aria-busy="true" aria-label="Loading">
            <Skeleton className="h-7 w-64 mb-3" />
            <Skeleton className="h-4 w-96 mb-8" />
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
                {Array.from({ length: kpis }).map((_, i) => (
                    <Skeleton key={i} className="h-28" />
                ))}
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <Skeleton className="h-80" />
                <Skeleton className="h-80" />
            </div>
        </div>
    );
}
