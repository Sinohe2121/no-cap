'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
    BarChart2, TrendingUp, Calendar, DollarSign, Target,
    ChevronDown, ChevronUp, ChevronRight, Download, Edit2, Check, X,
} from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell, ComposedChart, Line, LineChart } from 'recharts';
import { usePeriod } from '@/context/PeriodContext';
import { CHART_SEMANTIC } from '@/lib/chartColors';
import AssetDrawer from '@/components/reports/AssetDrawer';

// ─── Types ─────────────────────────────────────────────────────────────────

interface PortfolioAsset {
    id: string;
    name: string;
    epicKey: string;
    status: string;
    costBasis: number;
    accumulatedAmortization: number;
    netBookValue: number;
    monthlyAmortizationRate: number;
    usefulLifeMonths: number;
    monthsElapsed: number;
    monthsRemaining: number | null;
    launchDate: string | null;
    portfolioShare: number;
    fullyAmortized: boolean;
    mgmtAuthorized: boolean;
    probableToComplete: boolean;
    ticketCount: number;
    capThisPeriod: number;
}

interface AmortRow {
    month: number;
    year: number;
    label: string;
    amortizationExpense: number;
    accumulatedAmortization: number;
    netBookValue: number;
    isProjected: boolean;
}

interface AmortSchedule {
    projectId: string;
    projectName: string;
    epicKey: string;
    status: string;
    ticketCount: number;
    costBasis: number;
    usefulLifeMonths: number;
    launchDate: string | null;
    monthlyRate: number;
    rows: AmortRow[];
}

interface ForecastMonth {
    month: number;
    year: number;
    label: string;
    totalCap: number;
    totalExpense: number;
    totalRD: number;
}

interface BudgetRow {
    projectId: string;
    projectName: string;
    epicKey: string;
    projectStatus: string;
    budgetPerMonth: number | null;
    ytdBudget: number | null;
    ytdActual: number;
    variance: number | null;
    variancePct: number | null;
    budgetStatus: 'UNDER' | 'ON_TRACK' | 'OVER' | 'NO_BUDGET';
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function fmt(n: number) {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);
}

function pct(n: number) {
    return `${(n * 100).toFixed(1)}%`;
}

function statusBadge(s: string) {
    const map: Record<string, { bg: string; color: string; label: string }> = {
        UNDER: { bg: '#EEF2FF', color: '#4141A2', label: 'Under' },
        ON_TRACK: { bg: '#EBF5EF', color: '#21944E', label: 'On Track' },
        OVER: { bg: '#FFF5F5', color: '#FA4338', label: 'Over Budget' },
        NO_BUDGET: { bg: '#F6F6F9', color: '#A4A9B6', label: 'No Budget Set' },
    };
    return map[s] || map.NO_BUDGET;
}

function projectStatusBadge(s: string) {
    const map: Record<string, string> = { DEV: '#4141A2', LIVE: '#21944E', PLANNING: '#D3A236', RETIRED: '#A4A9B6' };
    return map[s] || '#A4A9B6';
}

// Sum multiple per-project schedules into one combined view. Rows align by
// (year, month); accumulated amort and NBV are recomputed from the summed
// monthly expense so the running totals tie back to the combined cost basis.
function aggregateSchedules(schedules: AmortSchedule[]): AmortSchedule | undefined {
    if (schedules.length === 0) return undefined;
    if (schedules.length === 1) return schedules[0];

    const costBasis = schedules.reduce((s, x) => s + x.costBasis, 0);
    const monthlyRate = schedules.reduce((s, x) => s + x.monthlyRate, 0);
    const ticketCount = schedules.reduce((s, x) => s + x.ticketCount, 0);
    const usefulLifeMonths = Math.max(...schedules.map((x) => x.usefulLifeMonths));

    const byKey = new Map<string, { month: number; year: number; label: string; expense: number; isProjected: boolean }>();
    for (const sched of schedules) {
        for (const row of sched.rows) {
            const key = `${row.year}-${row.month}`;
            const existing = byKey.get(key);
            if (existing) {
                existing.expense += row.amortizationExpense;
            } else {
                byKey.set(key, {
                    month: row.month,
                    year: row.year,
                    label: row.label,
                    expense: row.amortizationExpense,
                    isProjected: row.isProjected,
                });
            }
        }
    }

    const sorted = [...byKey.values()].sort((a, b) => a.year - b.year || a.month - b.month);
    // Seed with each project's starting (legacy) amortization — first-row
    // accumulated minus first-row expense recovers it. Starting from 0 made
    // the All-Projects view disagree with the per-project views beside it.
    let accumulated = schedules.reduce(
        (s, x) => s + Math.max(0, (x.rows[0]?.accumulatedAmortization ?? 0) - (x.rows[0]?.amortizationExpense ?? 0)),
        0,
    );
    const rows: AmortRow[] = sorted.map((r) => {
        accumulated += r.expense;
        return {
            month: r.month,
            year: r.year,
            label: r.label,
            amortizationExpense: r.expense,
            accumulatedAmortization: accumulated,
            netBookValue: Math.max(0, costBasis - accumulated),
            isProjected: r.isProjected,
        };
    });

    return {
        projectId: 'all',
        projectName: 'All Projects',
        epicKey: '',
        status: '',
        ticketCount,
        costBasis,
        usefulLifeMonths,
        launchDate: null,
        monthlyRate,
        rows,
    };
}

function downloadCsv(rows: AmortRow[], projectName: string) {
    const header = ['Month', 'Year', 'Amortization Expense', 'Accumulated Amortization', 'Net Book Value', 'Projected?'];
    const lines = rows.map((r) => [
        r.month, r.year, r.amortizationExpense.toFixed(2),
        r.accumulatedAmortization.toFixed(2), r.netBookValue.toFixed(2),
        r.isProjected ? 'Yes' : 'No',
    ].join(','));
    const csv = [header.join(','), ...lines].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `amortization-${projectName.replace(/\s+/g, '-')}.csv`;
    a.click();
}

// ─── Tab: Portfolio View ────────────────────────────────────────────────────

function PortfolioTab({ apiParams }: { apiParams: string }) {
    const [data, setData] = useState<{ summary: { totalAssets: number; totalCostBasis: number; totalNBV: number; totalAccumAmort: number; monthlyAmortBurn: number; averageUsefulLife: number }; assets: PortfolioAsset[] } | null>(null);
    const [loading, setLoading] = useState(true);
    // Selected asset → opens the right-side drawer with full project detail.
    // Replaces the previous inline expand-row pattern.
    const [drawerAsset, setDrawerAsset] = useState<PortfolioAsset | null>(null);

    useEffect(() => {
        setLoading(true);
        fetch(`/api/reports/portfolio?${apiParams}`).then((r) => r.ok ? r.json() : null).then(setData).finally(() => setLoading(false));
    }, [apiParams]);

    if (loading) return <Spinner />;
    if (!data || data.assets.length === 0) return <Empty icon={<DollarSign className="w-10 h-10" style={{ color: '#D3D5DB' }} />} text="No capitalizable projects found" />;

    return (
        <div>
            {/* KPI strip — divided cells, Variation A pattern */}
            <div className="kpi-strip mb-6">
                {[
                    { label: 'Total Cost Basis', val: fmt(data.summary.totalCostBasis), color: 'var(--fg-1)' },
                    { label: 'Net Book Value', val: fmt(data.summary.totalNBV), color: 'var(--envoy-cilantro)' },
                    { label: 'Accumulated Amort.', val: fmt(data.summary.totalAccumAmort), color: 'var(--fg-1)' },
                    { label: 'Monthly Amort. Burn', val: fmt(data.summary.monthlyAmortBurn), color: 'var(--envoy-red)' },
                    { label: 'Avg. Useful Life', val: `${data.summary.averageUsefulLife} mo`, color: 'var(--fg-1)' },
                ].map((c) => (
                    <div key={c.label} className="kpi-cell">
                        <p className="eyebrow">{c.label}</p>
                        <p style={{ fontSize: 22, fontWeight: 800, letterSpacing: '-0.02em', color: c.color, fontVariantNumeric: 'tabular-nums', marginTop: 2 }}>
                            {c.val}
                        </p>
                    </div>
                ))}
            </div>

            {/* Asset table */}
            <div className="glass-card overflow-hidden">
                <table className="data-table">
                    <thead>
                        <tr>
                            <th>Asset</th>
                            <th>Phase</th>
                            <th style={{ textAlign: 'right' }}>Cost Basis</th>
                            <th style={{ textAlign: 'right' }}>Accum. Amort.</th>
                            <th style={{ textAlign: 'right' }}>Net Book Value</th>
                            <th>Progress</th>
                            <th>Remaining</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody>
                        {data.assets.map((asset) => {
                            const pctAmort = asset.costBasis > 0
                                ? Math.min(asset.accumulatedAmortization / asset.costBasis, 1)
                                : 0;
                            return (
                                <tr
                                    key={asset.id}
                                    style={{ cursor: 'pointer' }}
                                    onClick={() => setDrawerAsset(asset)}
                                >
                                        <td>
                                            <div>
                                                <p className="text-sm font-semibold" style={{ color: '#3F4450' }}>{asset.name}</p>
                                                <p className="text-[10px] font-mono" style={{ color: '#A4A9B6' }}>{asset.epicKey}</p>
                                            </div>
                                        </td>
                                        <td>
                                            <span className="badge text-xs font-semibold" style={{ background: `${projectStatusBadge(asset.status)}20`, color: projectStatusBadge(asset.status) }}>
                                                {asset.status}
                                            </span>
                                        </td>
                                        <td className="text-right"><span className="text-sm font-semibold" style={{ color: '#3F4450' }}>{fmt(asset.costBasis)}</span></td>
                                        <td className="text-right"><span className="text-sm" style={{ color: '#4141A2' }}>{fmt(asset.accumulatedAmortization)}</span></td>
                                        <td className="text-right"><span className="text-sm font-bold" style={{ color: '#21944E' }}>{fmt(asset.netBookValue)}</span></td>
                                        <td>
                                            <div className="w-28">
                                                <div className="h-1.5 rounded-full" style={{ background: '#E2E4E9' }}>
                                                    <div
                                                        className="h-1.5 rounded-full transition-all"
                                                        style={{ width: `${Math.round(pctAmort * 100)}%`, background: pctAmort >= 1 ? '#A4A9B6' : '#4141A2' }}
                                                    />
                                                </div>
                                                <p className="text-[10px] mt-0.5" style={{ color: '#A4A9B6' }}>{Math.round(pctAmort * 100)}% amortized</p>
                                            </div>
                                        </td>
                                        <td>
                                            <span className="text-xs" style={{ color: asset.fullyAmortized ? '#A4A9B6' : '#3F4450' }}>
                                                {asset.fullyAmortized
                                                    ? 'Fully amortized'
                                                    : asset.monthsRemaining !== null
                                                        ? `${asset.monthsRemaining} mo`
                                                        : asset.accumulatedAmortization > 0
                                                            ? 'Amortizing'
                                                            : 'Pre-launch'}
                                            </span>
                                        </td>
                                        <td>
                                            <ChevronRight className="w-4 h-4" style={{ color: '#A4A9B6' }} />
                                        </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>

            <AssetDrawer asset={drawerAsset} onClose={() => setDrawerAsset(null)} />
        </div>
    );
}

// ─── Tab: Amortization Schedule ─────────────────────────────────────────────

function AmortScheduleTab() {
    const [schedules, setSchedules] = useState<AmortSchedule[]>([]);
    const [selProject, setSelProject] = useState<string>('all');
    const [loading, setLoading] = useState(true);
    const [showAll, setShowAll] = useState(false);

    useEffect(() => {
        fetch('/api/reports/amortization-schedule').then((r) => r.ok ? r.json() : { schedules: [] }).then((d) => {
            setSchedules(d.schedules || []);
        }).finally(() => setLoading(false));
    }, []);

    if (loading) return <Spinner />;

    const visible = selProject === 'all' ? schedules : schedules.filter((s) => s.projectId === selProject);
    const selectedSchedule = aggregateSchedules(visible);

    // Build chart data: annual totals
    const annualChart: Record<number, number> = {};
    if (selectedSchedule) {
        for (const row of selectedSchedule.rows) {
            annualChart[row.year] = (annualChart[row.year] || 0) + row.amortizationExpense;
        }
    }
    const chartData = Object.entries(annualChart).map(([year, amount]) => ({ year, amount }));
    const tableRows = selectedSchedule
        ? (showAll ? selectedSchedule.rows : selectedSchedule.rows.slice(0, 24))
        : [];

    if (schedules.length === 0) return <Empty icon={<Calendar className="w-10 h-10" style={{ color: '#D3D5DB' }} />} text="No capitalized assets to amortize" sub="Tickets are capitalized when they're resolved on a capitalizable project (status DEV or LIVE). Once that happens, their amortization schedule will appear here." />;

    return (
        <div>
            <div className="flex flex-wrap items-center gap-4 mb-6">
                <div className="flex items-center gap-2">
                    <label className="form-label mb-0">Project</label>
                    <select value={selProject} onChange={(e) => setSelProject(e.target.value)} className="form-select" style={{ minWidth: 220 }}>
                        <option value="all">All Projects</option>
                        {schedules.map((s) => <option key={s.projectId} value={s.projectId}>{s.projectName}</option>)}
                    </select>
                </div>
                {selectedSchedule && (
                    <button onClick={() => downloadCsv(selectedSchedule.rows, selectedSchedule.projectName)} className="btn-ghost">
                        <Download className="w-4 h-4" /> Export CSV
                    </button>
                )}
            </div>

            {selectedSchedule && (
                <>
                    {/* Summary */}
                    <div className="grid grid-cols-3 gap-4 mb-6">
                        <div className="glass-card p-4">
                            <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>Total Cost Basis</p>
                            <p className="text-lg font-bold" style={{ color: '#3F4450' }}>{fmt(selectedSchedule.costBasis)}</p>
                        </div>
                        <div className="glass-card p-4">
                            <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>Monthly Rate</p>
                            <p className="text-lg font-bold" style={{ color: '#4141A2' }}>{fmt(selectedSchedule.monthlyRate)}</p>
                        </div>
                        <div className="glass-card p-4">
                            <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>Useful Life</p>
                            <p className="text-lg font-bold" style={{ color: '#3F4450' }}>{selectedSchedule.usefulLifeMonths} months</p>
                            {selectedSchedule.ticketCount > 0 && (
                                <p className="text-xs mt-1" style={{ color: '#A4A9B6' }}>
                                    {selectedSchedule.ticketCount} capitalized {selectedSchedule.ticketCount === 1 ? 'ticket' : 'tickets'}
                                </p>
                            )}
                        </div>
                    </div>

                    {/* Annual bar chart */}
                    {chartData.length > 0 && (
                        <div className="glass-card p-5 mb-6">
                            <p className="text-sm font-semibold mb-4" style={{ color: '#3F4450' }}>Annual Amortization Expense</p>
                            <ResponsiveContainer width="100%" height={180}>
                                <BarChart data={chartData} barSize={32}>
                                    <XAxis dataKey="year" tick={{ fontSize: 11, fill: '#A4A9B6' }} axisLine={false} tickLine={false} />
                                    <YAxis tickFormatter={(v) => `$${(v / 1000).toLocaleString()}k`} tick={{ fontSize: 11, fill: '#A4A9B6' }} axisLine={false} tickLine={false} />
                                    <Tooltip formatter={(v: number | undefined) => v !== undefined ? fmt(v) : '—'} cursor={{ fill: 'rgba(65,65,162,0.05)' }} />
                                    <Bar dataKey="amount" radius={[4, 4, 0, 0]}>
                                        {chartData.map((_, i) => <Cell key={i} fill="#4141A2" fillOpacity={0.8} />)}
                                    </Bar>
                                </BarChart>
                            </ResponsiveContainer>
                        </div>
                    )}

                    {/* Table */}
                    <div className="glass-card overflow-hidden">
                        <table className="data-table">
                            <thead>
                                <tr>
                                    <th>Period</th>
                                    <th style={{ textAlign: 'right' }}>Amort. Expense</th>
                                    <th style={{ textAlign: 'right' }}>Accum. Amort.</th>
                                    <th style={{ textAlign: 'right' }}>Net Book Value</th>
                                    <th>Type</th>
                                </tr>
                            </thead>
                            <tbody>
                                {tableRows.map((row, i) => (
                                    <tr key={i} style={{ opacity: row.isProjected ? 0.7 : 1 }}>
                                        <td><span className="text-sm font-medium" style={{ color: '#3F4450' }}>{row.label}</span></td>
                                        <td className="text-right"><span className="text-sm" style={{ color: '#4141A2' }}>{fmt(row.amortizationExpense)}</span></td>
                                        <td className="text-right"><span className="text-sm" style={{ color: '#717684' }}>{fmt(row.accumulatedAmortization)}</span></td>
                                        <td className="text-right"><span className="text-sm font-semibold" style={{ color: '#21944E' }}>{fmt(row.netBookValue)}</span></td>
                                        <td>
                                            <span className="badge text-[10px]" style={{ background: row.isProjected ? '#FFFBEB' : '#EBF5EF', color: row.isProjected ? '#F5A623' : '#21944E' }}>
                                                {row.isProjected ? 'Projected' : 'Actual'}
                                            </span>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    {selectedSchedule.rows.length > 24 && (
                        <button onClick={() => setShowAll(!showAll)} className="btn-ghost mt-3 text-xs">
                            {showAll ? 'Show less' : `Show all ${selectedSchedule.rows.length} months`}
                        </button>
                    )}
                </>
            )}
        </div>
    );
}

// ─── Tab: Forecast Mode ─────────────────────────────────────────────────────

interface AmortForecastData {
    startNbv: number;
    runoff: { label: string; booked: number; legacy: number; wip: number; total: number; nbv: number }[];
    trend: { label: string; capitalized: number; expensed: number; capRate: number }[];
}

function ForecastTab({ apiParams }: { apiParams: string }) {
    const [data, setData] = useState<{
        summary: { totalForecastCap: number; totalForecastRD: number; avgCapRate: number; basedOnPeriods: number };
        actuals: { label: string; totalCap: number; totalExpense: number; totalRD: number; isActual: boolean }[];
        forecast: ForecastMonth[];
    } | null>(null);
    const [amort, setAmort] = useState<AmortForecastData | null>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        setLoading(true);
        Promise.all([
            fetch(`/api/reports/forecast?${apiParams}`).then((r) => r.ok ? r.json() : null),
            fetch('/api/reports/amort-forecast').then((r) => r.ok ? r.json() : null),
        ]).then(([f, a]) => { setData(f); setAmort(a); }).finally(() => setLoading(false));
    }, [apiParams]);

    if (loading) return <Spinner />;
    if (!data) return <Empty icon={<TrendingUp className="w-10 h-10" style={{ color: '#D3D5DB' }} />} text="Not enough historical data to generate forecast" />;

    const chartData = [
        ...data.actuals.map((a) => ({ label: a.label, cap: a.totalCap, expense: a.totalExpense, type: 'actual' })),
        ...data.forecast.map((f) => ({ label: f.label, cap: f.totalCap, expense: f.totalExpense, type: 'forecast' })),
    ];

    return (
        <div>
            {/* Summary */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-8">
                <div className="glass-card p-4">
                    <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>6-Month Forecast Cap</p>
                    <p className="text-lg font-bold" style={{ color: '#21944E' }}>{fmt(data.summary.totalForecastCap)}</p>
                </div>
                <div className="glass-card p-4">
                    <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>6-Month Forecast R&D</p>
                    <p className="text-lg font-bold" style={{ color: '#3F4450' }}>{fmt(data.summary.totalForecastRD)}</p>
                </div>
                <div className="glass-card p-4">
                    <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>Projected Cap Rate</p>
                    <p className="text-lg font-bold" style={{ color: '#4141A2' }}>{pct(data.summary.avgCapRate)}</p>
                </div>
                <div className="glass-card p-4">
                    <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>Based On</p>
                    <p className="text-lg font-bold" style={{ color: '#3F4450' }}>{data.summary.basedOnPeriods} periods</p>
                </div>
            </div>

            {/* Stacked bar chart: actuals + forecast */}
            <div className="glass-card p-5 mb-6">
                <div className="flex items-center justify-between mb-4">
                    <p className="text-sm font-semibold" style={{ color: '#3F4450' }}>R&D Cost Outlook — Actuals vs. Forecast</p>
                    <div className="flex items-center gap-4 text-xs" style={{ color: '#A4A9B6' }}>
                        <span className="flex items-center gap-1"><span className="w-3 h-3 rounded" style={{ background: CHART_SEMANTIC.capitalized, display: 'inline-block' }} /> Capitalized</span>
                        <span className="flex items-center gap-1"><span className="w-3 h-3 rounded" style={{ background: CHART_SEMANTIC.expensed, display: 'inline-block' }} /> Expensed</span>
                        <span className="flex items-center gap-1"><span className="w-3 h-3 rounded border border-dashed" style={{ borderColor: '#A4A9B6', display: 'inline-block' }} /> Forecast</span>
                    </div>
                </div>
                <ResponsiveContainer width="100%" height={240}>
                    <BarChart data={chartData} barSize={24} barGap={2}>
                        <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#A4A9B6' }} axisLine={false} tickLine={false} />
                        <YAxis tickFormatter={(v) => `$${(v / 1000).toLocaleString()}k`} tick={{ fontSize: 11, fill: '#A4A9B6' }} axisLine={false} tickLine={false} />
                        <Tooltip formatter={(v: number | undefined) => v !== undefined ? fmt(v) : '—'} cursor={{ fill: 'rgba(65,65,162,0.04)' }} />
                        <Bar dataKey="cap" name="Capitalized" stackId="a" radius={[0, 0, 0, 0]}>
                            {chartData.map((row, i) => (
                                <Cell key={i} fill={CHART_SEMANTIC.capitalized} fillOpacity={row.type === 'forecast' ? 0.4 : 0.85} />
                            ))}
                        </Bar>
                        <Bar dataKey="expense" name="Expensed" stackId="a" radius={[4, 4, 0, 0]}>
                            {chartData.map((row, i) => (
                                <Cell key={i} fill={CHART_SEMANTIC.expensed} fillOpacity={row.type === 'forecast' ? 0.4 : 0.85} />
                            ))}
                        </Bar>
                    </BarChart>
                </ResponsiveContainer>
            </div>

            {/* Amortization runoff waterfall: booked + legacy + WIP layers, NBV line */}
            {amort && amort.runoff.some((r) => r.total > 0) && (
                <div className="glass-card p-5 mb-6">
                    <div className="flex items-center justify-between mb-4">
                        <div>
                            <p className="text-sm font-semibold" style={{ color: '#3F4450' }}>Amortization Runoff — Next 12 Months</p>
                            <p className="text-xs" style={{ color: '#A4A9B6' }}>Projected from booked assets · open WIP assumed to start amortizing next month · starting NBV {fmt(amort.startNbv)}</p>
                        </div>
                        <div className="flex items-center gap-4 text-xs" style={{ color: '#A4A9B6' }}>
                            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded" style={{ background: '#4141A2', display: 'inline-block' }} /> Booked</span>
                            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded" style={{ background: '#8B8BD6', display: 'inline-block' }} /> Legacy</span>
                            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded" style={{ background: '#D3A236', display: 'inline-block' }} /> WIP (proj.)</span>
                            <span className="flex items-center gap-1"><span className="w-3 h-0.5" style={{ background: '#21944E', display: 'inline-block' }} /> NBV</span>
                        </div>
                    </div>
                    <ResponsiveContainer width="100%" height={240}>
                        <ComposedChart data={amort.runoff} barSize={22}>
                            <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#A4A9B6' }} axisLine={false} tickLine={false} />
                            <YAxis yAxisId="charge" tickFormatter={(v) => `$${(v / 1000).toLocaleString()}k`} tick={{ fontSize: 11, fill: '#A4A9B6' }} axisLine={false} tickLine={false} />
                            <YAxis yAxisId="nbv" orientation="right" tickFormatter={(v) => `$${(v / 1000).toLocaleString()}k`} tick={{ fontSize: 11, fill: '#21944E' }} axisLine={false} tickLine={false} />
                            <Tooltip formatter={(v: number | undefined) => v !== undefined ? fmt(v) : '—'} cursor={{ fill: 'rgba(65,65,162,0.04)' }} />
                            <Bar yAxisId="charge" dataKey="booked" name="Booked" stackId="a" fill="#4141A2" fillOpacity={0.85} />
                            <Bar yAxisId="charge" dataKey="legacy" name="Legacy" stackId="a" fill="#8B8BD6" fillOpacity={0.85} />
                            <Bar yAxisId="charge" dataKey="wip" name="WIP (projected)" stackId="a" fill="#D3A236" fillOpacity={0.6} radius={[4, 4, 0, 0]} />
                            <Line yAxisId="nbv" type="monotone" dataKey="nbv" name="Net Book Value" stroke="#21944E" strokeWidth={2} dot={false} />
                        </ComposedChart>
                    </ResponsiveContainer>
                </div>
            )}

            {/* Cap-rate trend from posted period rollups */}
            {amort && amort.trend.length > 1 && (
                <div className="glass-card p-5 mb-6">
                    <div className="flex items-center justify-between mb-4">
                        <p className="text-sm font-semibold" style={{ color: '#3F4450' }}>Capitalization Rate Trend</p>
                        <p className="text-xs" style={{ color: '#A4A9B6' }}>Capitalized ÷ (capitalized + expensed) per posted period</p>
                    </div>
                    <ResponsiveContainer width="100%" height={180}>
                        <LineChart data={amort.trend}>
                            <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#A4A9B6' }} axisLine={false} tickLine={false} />
                            <YAxis domain={[0, 1]} tickFormatter={(v) => `${Math.round(v * 100)}%`} tick={{ fontSize: 11, fill: '#A4A9B6' }} axisLine={false} tickLine={false} />
                            <Tooltip formatter={(v: number | undefined) => v !== undefined ? `${(v * 100).toFixed(1)}%` : '—'} />
                            <Line type="monotone" dataKey="capRate" name="Cap Rate" stroke="#4141A2" strokeWidth={2} dot={{ r: 3 }} />
                        </LineChart>
                    </ResponsiveContainer>
                </div>
            )}

            {/* Forecast table */}
            <div className="glass-card overflow-hidden">
                <table className="data-table">
                    <thead>
                        <tr>
                            <th>Period</th>
                            <th style={{ textAlign: 'right' }}>Projected Cap</th>
                            <th style={{ textAlign: 'right' }}>Projected Expense</th>
                            <th style={{ textAlign: 'right' }}>Total R&D</th>
                            <th style={{ textAlign: 'right' }}>Cap Rate</th>
                        </tr>
                    </thead>
                    <tbody>
                        {data.forecast.map((f, i) => {
                            const capRate = f.totalRD > 0 ? f.totalCap / f.totalRD : 0;
                            return (
                                <tr key={i}>
                                    <td>
                                        <span className="text-sm font-medium" style={{ color: '#3F4450' }}>{f.label}</span>
                                        <span className="badge text-[10px] ml-2" style={{ background: '#FFFBEB', color: '#D3A236' }}>Projected</span>
                                    </td>
                                    <td className="text-right"><span className="text-sm font-semibold" style={{ color: '#21944E' }}>{fmt(f.totalCap)}</span></td>
                                    <td className="text-right"><span className="text-sm" style={{ color: '#FA4338' }}>{fmt(f.totalExpense)}</span></td>
                                    <td className="text-right"><span className="text-sm font-bold" style={{ color: '#3F4450' }}>{fmt(f.totalRD)}</span></td>
                                    <td className="text-right"><span className="text-sm" style={{ color: '#4141A2' }}>{pct(capRate)}</span></td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

// ─── Tab: Budget vs. Actuals ────────────────────────────────────────────────

function BudgetTab({ apiParams }: { apiParams: string }) {
    const [data, setData] = useState<{
        summary: { year: number; monthsElapsed: number; totalYtdActual: number; totalYtdBudget: number | null; totalVariance: number | null; projectsOverBudget: number; projectsWithNoBudget: number };
        rows: BudgetRow[];
    } | null>(null);
    const [loading, setLoading] = useState(true);
    const [editing, setEditing] = useState<string | null>(null);
    const [editValue, setEditValue] = useState('');
    const [saving, setSaving] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const res = await fetch(`/api/reports/budget-vs-actuals?${apiParams}`);
            setData(await res.json());
        } finally { setLoading(false); }
    }, [apiParams]);

    useEffect(() => { load(); }, [load]);

    const saveBudget = async (projectId: string) => {
        setSaving(true);
        try {
            await fetch('/api/reports/budget-vs-actuals', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ projectId, budgetTarget: editValue === '' ? null : parseFloat(editValue) }),
            });
            setEditing(null);
            load();
        } finally { setSaving(false); }
    };

    if (loading) return <Spinner />;
    if (!data) return <Empty icon={<Target className="w-10 h-10" style={{ color: '#D3D5DB' }} />} text="No data available" />;

    return (
        <div>
            {/* YTD summary */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-8">
                <div className="glass-card p-4">
                    <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>YTD Actual Capitalized</p>
                    <p className="text-lg font-bold" style={{ color: '#3F4450' }}>{fmt(data.summary.totalYtdActual)}</p>
                </div>
                <div className="glass-card p-4">
                    <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>YTD Budget</p>
                    <p className="text-lg font-bold" style={{ color: '#3F4450' }}>
                        {data.summary.totalYtdBudget !== null ? fmt(data.summary.totalYtdBudget) : '—'}
                    </p>
                </div>
                <div className="glass-card p-4">
                    <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>YTD Variance</p>
                    <p className="text-lg font-bold" style={{
                        color: data.summary.totalVariance !== null
                            ? data.summary.totalVariance > 0 ? '#FA4338' : '#21944E'
                            : '#A4A9B6'
                    }}>
                        {data.summary.totalVariance !== null
                            ? `${data.summary.totalVariance >= 0 ? '+' : ''}${fmt(data.summary.totalVariance)}`
                            : '—'}
                    </p>
                </div>
                <div className="glass-card p-4">
                    <p className="text-xs mb-1" style={{ color: '#A4A9B6' }}>Over Budget</p>
                    <p className="text-lg font-bold" style={{ color: data.summary.projectsOverBudget > 0 ? '#FA4338' : '#21944E' }}>
                        {data.summary.projectsOverBudget} project{data.summary.projectsOverBudget !== 1 ? 's' : ''}
                    </p>
                </div>
            </div>

            {data.summary.projectsWithNoBudget > 0 && (
                <div className="rounded-xl p-3 mb-6 flex items-center gap-3" style={{ background: '#FFFBEB', border: '1px solid rgba(211,162,54,0.2)' }}>
                    <Target className="w-4 h-4 flex-shrink-0" style={{ color: '#D3A236' }} />
                    <p className="text-xs" style={{ color: '#717684' }}>
                        {data.summary.projectsWithNoBudget} project{data.summary.projectsWithNoBudget !== 1 ? 's have' : ' has'} no budget set.
                        Click the <strong>edit</strong> icon on any row to set a monthly budget target.
                    </p>
                </div>
            )}

            <div className="glass-card overflow-hidden">
                <table className="data-table">
                    <thead>
                        <tr>
                            <th>Project</th>
                            <th>Phase</th>
                            <th style={{ textAlign: 'right' }}>Monthly Budget</th>
                            <th style={{ textAlign: 'right' }}>YTD Budget</th>
                            <th style={{ textAlign: 'right' }}>YTD Actual</th>
                            <th style={{ textAlign: 'right' }}>Variance</th>
                            <th>Status</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody>
                        {data.rows.map((row) => {
                            const badge = statusBadge(row.budgetStatus);
                            const isEditing = editing === row.projectId;
                            return (
                                <tr key={row.projectId}>
                                    <td>
                                        <div>
                                            <p className="text-sm font-semibold" style={{ color: '#3F4450' }}>{row.projectName}</p>
                                            <p className="text-[10px] font-mono" style={{ color: '#A4A9B6' }}>{row.epicKey}</p>
                                        </div>
                                    </td>
                                    <td>
                                        <span className="badge text-xs" style={{ background: `${projectStatusBadge(row.projectStatus)}20`, color: projectStatusBadge(row.projectStatus) }}>
                                            {row.projectStatus}
                                        </span>
                                    </td>
                                    <td className="text-right">
                                        {isEditing ? (
                                            <div className="flex items-center justify-end gap-1">
                                                <span className="text-xs" style={{ color: '#A4A9B6' }}>$</span>
                                                <input
                                                    type="number"
                                                    value={editValue}
                                                    onChange={(e) => setEditValue(e.target.value)}
                                                    className="form-input text-right text-xs"
                                                    style={{ width: 90, padding: '3px 6px' }}
                                                    placeholder="0"
                                                    autoFocus
                                                />
                                            </div>
                                        ) : (
                                            <span className="text-sm" style={{ color: '#3F4450' }}>
                                                {row.budgetPerMonth !== null ? fmt(row.budgetPerMonth) : <span style={{ color: '#A4A9B6' }}>—</span>}
                                            </span>
                                        )}
                                    </td>
                                    <td className="text-right">
                                        <span className="text-sm" style={{ color: '#717684' }}>
                                            {row.ytdBudget !== null ? fmt(row.ytdBudget) : <span style={{ color: '#A4A9B6' }}>—</span>}
                                        </span>
                                    </td>
                                    <td className="text-right">
                                        <span className="text-sm font-semibold" style={{ color: '#3F4450' }}>{fmt(row.ytdActual)}</span>
                                    </td>
                                    <td className="text-right">
                                        {row.variance !== null ? (
                                            <span className="text-sm font-semibold" style={{ color: row.variance > 0 ? '#FA4338' : '#21944E' }}>
                                                {row.variance >= 0 ? '+' : ''}{fmt(row.variance)}
                                                {row.variancePct !== null && (
                                                    <span className="text-[10px] font-normal ml-1">({pct(Math.abs(row.variancePct))})</span>
                                                )}
                                            </span>
                                        ) : <span style={{ color: '#A4A9B6' }}>—</span>}
                                    </td>
                                    <td>
                                        <span className="badge" style={{ background: badge.bg, color: badge.color }}>{badge.label}</span>
                                    </td>
                                    <td>
                                        {isEditing ? (
                                            <div className="flex items-center gap-1">
                                                <button
                                                    onClick={() => saveBudget(row.projectId)}
                                                    disabled={saving}
                                                    className="btn-ghost text-xs"
                                                    style={{ color: '#21944E', padding: '3px 6px' }}
                                                >
                                                    <Check className="w-3.5 h-3.5" />
                                                </button>
                                                <button
                                                    onClick={() => setEditing(null)}
                                                    className="btn-ghost text-xs"
                                                    style={{ color: '#A4A9B6', padding: '3px 6px' }}
                                                >
                                                    <X className="w-3.5 h-3.5" />
                                                </button>
                                            </div>
                                        ) : (
                                            <button
                                                onClick={() => { setEditing(row.projectId); setEditValue(row.budgetPerMonth?.toString() || ''); }}
                                                className="btn-ghost text-xs"
                                            >
                                                <Edit2 className="w-3.5 h-3.5" />
                                            </button>
                                        )}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

// ─── Shared Micro-components ────────────────────────────────────────────────

function Spinner() {
    return (
        <div className="flex items-center justify-center py-16">
            <div className="w-7 h-7 border-2 rounded-full animate-spin" style={{ borderColor: '#4141A2', borderTopColor: 'transparent' }} />
        </div>
    );
}

function Empty({ icon, text, sub }: { icon: React.ReactNode; text: string; sub?: string }) {
    return (
        <div className="glass-card flex flex-col items-center justify-center py-16 text-center">
            {icon}
            <p className="text-sm font-medium mt-3" style={{ color: '#717684' }}>{text}</p>
            {sub && <p className="text-xs mt-1" style={{ color: '#A4A9B6' }}>{sub}</p>}
        </div>
    );
}

// ─── Main Page ─────────────────────────────────────────────────────────────

const TABS = [
    { id: 'portfolio', label: 'Portfolio View', icon: DollarSign },
    { id: 'amort', label: 'Amortization Schedule', icon: Calendar },
    { id: 'forecast', label: 'Forecast', icon: TrendingUp },
    { id: 'budget', label: 'Budget vs. Actuals', icon: Target },
];

export default function ReportsPage() {
    const [activeTab, setActiveTab] = useState('portfolio');
    const { apiParams } = usePeriod();

    return (
        <div>
            {/* Header — eyebrow + h1 + description per Variation A title pattern */}
            <div className="mb-6">
                <p className="eyebrow" style={{ color: 'var(--envoy-red)', letterSpacing: '0.1em', marginBottom: 4 }}>
                    Reports & Planning
                </p>
                <h1 style={{ fontSize: 28, fontWeight: 800, letterSpacing: '-0.02em', color: 'var(--fg-1)' }}>
                    Capitalized R&D portfolio
                </h1>
                <p style={{ fontSize: 14, color: 'var(--fg-2)', marginTop: 6, maxWidth: 640 }}>
                    Cost basis, amortization, and forward-looking schedule for every internal-use software asset under ASC 350-40.
                </p>
            </div>

            {/* Underline tabs — Variation A pattern */}
            <div className="tab-row mb-6">
                {TABS.map((tab) => {
                    const isActive = activeTab === tab.id;
                    return (
                        <button
                            key={tab.id}
                            onClick={() => setActiveTab(tab.id)}
                            className={`tab${isActive ? ' active' : ''}`}
                        >
                            <tab.icon className="w-4 h-4" />
                            {tab.label}
                        </button>
                    );
                })}
            </div>

            {/* Tab content */}
            {activeTab === 'portfolio' && <PortfolioTab apiParams={apiParams} />}
            {activeTab === 'amort' && <AmortScheduleTab />}
            {activeTab === 'forecast' && <ForecastTab apiParams={apiParams} />}
            {activeTab === 'budget' && <BudgetTab apiParams={apiParams} />}
        </div>
    );
}
