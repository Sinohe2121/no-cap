'use client';

import { Fragment, useEffect, useState } from 'react';
import Link from 'next/link';
import { BookOpen, Calculator, FileDown, Search, X, DollarSign, TrendingDown, ClipboardList, ChevronDown, ChevronRight, Lock, Unlock, ArrowLeft, AlertTriangle, Hexagon, Square, Octagon, Triangle, Circle, Diamond, Loader2, CheckCircle2 } from 'lucide-react';
import { JiraTicketLink } from '@/components/JiraTicketPanel';

interface Period {
    id: string;
    month: number;
    year: number;
    status: string;
    totalCapitalized: number;
    totalExpensed: number;
    totalAmortization: number;
    // New fields from enhanced generation (only present after regeneration)
    totalFullyLoadedPayroll?: number;
    totalExpensedBugs?: number;
    totalExpensedTasks?: number;
    totalAdjustment?: number;
    controlDelta?: number;
    // Close-control trail
    generatedBy?: string | null;
    generatedAt?: string | null;
    reviewedBy?: string | null;
    reviewedAt?: string | null;
    lockedBy?: string | null;
    lockedAt?: string | null;
    journalEntryCount: number;
    journalEntries: JournalEntry[];
    entriesLoaded?: boolean;
    entriesLoading?: boolean;
    entriesError?: string;
}

interface JournalEntry {
    id: string;
    entryType: string;
    debitAccount: string;
    creditAccount: string;
    amount: number;
    description: string;
    project: { id: string; name: string } | null;
}

interface DevSummary {
    name: string;
    ticketCount: number;
    totalPoints: number;
    totalAmount: number;
}

interface AmortDetails {
    totalCostBasis: number;
    accumulatedCost: number;
    startingBalance: number;
    startingAmortization: number;
    usefulLifeMonths: number;
    monthlyRate: number;
    monthsElapsed: number;
    totalAmortization: number;
    netBookValue: number;
    launchDate: string;
}

interface AuditDetail {
    id: string;
    entryType: string;
    debitAccount: string;
    creditAccount: string;
    amount: number;
    description: string;
    project: { id: string; name: string; status: string } | null;
    period: { month: number; year: number };
    auditTrails: {
        id: string;
        developerName: string;
        ticketId: string;
        allocatedAmount: number;
        jiraTicket: { summary: string; issueType: string; storyPoints: number };
    }[];
    developerSummary?: DevSummary[];
    amortizationDetails?: AmortDetails;
}

interface PayrollAuditDev {
    name: string;
    capitalized: number;
    expensed: number;
    total: number;
    totalPayroll: number;
    delta: number;
}

interface PayrollAuditData {
    developers: PayrollAuditDev[];
    totals: Omit<PayrollAuditDev, 'name'>;
    month: number;
    year: number;
}

interface VarianceRow {
    projectName: string;
    entryType: string;
    oldAmount: number;
    newAmount: number;
    variance: number;
}

interface VarianceData {
    periodLabel: string;
    rows: VarianceRow[];
    oldTotals: { capitalized: number; expensed: number; amortization: number };
    newTotals: { capitalized: number; expensed: number; amortization: number };
}

function formatCurrency(amount: number) {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 }).format(amount);
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const entryTypeConfig: Record<string, { label: string; bg: string; color: string; icon: any }> = {
    CAPITALIZATION: { label: 'Capitalization',     bg: '#EBF5EF', color: '#21944E', icon: <Hexagon className="w-3.5 h-3.5" fill="currentColor" /> },
    EXPENSE:        { label: 'Expense',             bg: '#FFF5F5', color: '#FA4338', icon: <Square className="w-3.5 h-3.5" fill="currentColor" /> },
    EXPENSE_BUG:    { label: 'Expense — Bugs',      bg: '#FFF5F5', color: '#FA4338', icon: <Octagon className="w-3.5 h-3.5" fill="currentColor" /> },
    EXPENSE_TASK:   { label: 'Expense — Tasks',     bg: '#FFF8EE', color: '#C86420', icon: <Triangle className="w-3.5 h-3.5" fill="currentColor" /> },
    ADJUSTMENT:     { label: 'Overhead Adj.',       bg: '#F5F3FF', color: '#4141A2', icon: <Circle className="w-3.5 h-3.5" fill="currentColor" /> },
    AMORTIZATION:   { label: 'Amortization',        bg: '#F0EAF8', color: '#4141A2', icon: <Diamond className="w-3.5 h-3.5" fill="currentColor" /> },
};

export default function JournalEntriesPage() {
    const [periods, setPeriods] = useState<Period[]>([]);
    const [loading, setLoading] = useState(true);
    const [generating, setGenerating] = useState(false);
    const [genResult, setGenResult] = useState<string | null>(null);
    const [genMonth, setGenMonth] = useState(new Date().getMonth() + 1);
    const [genYear, setGenYear] = useState(new Date().getFullYear());
    const [auditDetail, setAuditDetail] = useState<AuditDetail | null>(null);
    const [showLegacy, setShowLegacy] = useState(false);
    const [legacyForm, setLegacyForm] = useState({ projectId: '', costBasis: '', accumAmort: '', goLiveDate: '', usefulLifeMonths: '36' });
    const [payrollAudit, setPayrollAudit] = useState<PayrollAuditData | null>(null);
    const [payrollAuditLoading, setPayrollAuditLoading] = useState(false);
    const [collapsedPeriods, setCollapsedPeriods] = useState<Set<string>>(new Set());
    const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
    const [lockingPeriodId, setLockingPeriodId] = useState<string | null>(null);
    const [showRegenConfirm, setShowRegenConfirm] = useState(false);
    const [varianceData, setVarianceData] = useState<VarianceData | null>(null);
    const [openChecklists, setOpenChecklists] = useState<Set<string>>(new Set());
    const [checklists, setChecklists] = useState<Record<string, any>>({});

    const hasJournalEntries = (period: Period) => period.journalEntryCount > 0 || period.journalEntries.length > 0;

    const loadPeriodEntries = async (periodId: string): Promise<JournalEntry[]> => {
        const existing = periods.find((p) => p.id === periodId);
        if (existing?.entriesLoaded) return existing.journalEntries;

        setPeriods((prev) => prev.map((p) => p.id === periodId
            ? { ...p, entriesLoading: true, entriesError: undefined }
            : p
        ));

        try {
            const res = await fetch(`/api/accounting/${periodId}/entries`);
            if (!res.ok) throw new Error('Failed to load entries');
            const entries: JournalEntry[] = await res.json();
            setPeriods((prev) => prev.map((p) => p.id === periodId
                ? {
                    ...p,
                    journalEntries: entries,
                    journalEntryCount: entries.length,
                    entriesLoaded: true,
                    entriesLoading: false,
                    entriesError: undefined,
                }
                : p
            ));
            return entries;
        } catch {
            setPeriods((prev) => prev.map((p) => p.id === periodId
                ? { ...p, entriesLoading: false, entriesError: 'Failed to load journal entries' }
                : p
            ));
            return [];
        }
    };

    const togglePeriod = (id: string) => {
        const isOpening = collapsedPeriods.has(id);
        setCollapsedPeriods((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
        if (isOpening) {
            const period = periods.find((p) => p.id === id);
            if (period && hasJournalEntries(period)) void loadPeriodEntries(id);
        }
    };

    const toggleGroup = (key: string) => {
        setExpandedGroups((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };

    const TYPE_ORDER = ['CAPITALIZATION', 'EXPENSE_BUG', 'EXPENSE_TASK', 'EXPENSE', 'ADJUSTMENT', 'AMORTIZATION'];

    // Review / Lock / Reopen via the periodControl mutation — the Lambda
    // captures the caller's identity, enforces maker-checker (reviewer must
    // differ from generator; lock requires a completed review), and appends
    // an immutable ControlEvent.
    const controlAction = async (period: Period, action: 'REVIEW' | 'LOCK' | 'REOPEN') => {
        setLockingPeriodId(period.id);
        try {
            const res = await fetch('/api/accounting/control', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, month: period.month, year: period.year }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                alert(data.error || `${action} failed — please retry.`);
                return;
            }
            loadPeriods();
            setChecklists((prev) => { const n = { ...prev }; delete n[period.id]; return n; });
        } finally {
            setLockingPeriodId(null);
        }
    };

    const loadChecklist = async (period: Period) => {
        const res = await fetch(`/api/accounting/checklist?month=${period.month}&year=${period.year}`);
        if (!res.ok) return;
        const data = await res.json();
        setChecklists((prev) => ({ ...prev, [period.id]: data }));
    };

    const toggleChecklist = (period: Period) => {
        setOpenChecklists((prev) => {
            const next = new Set(prev);
            if (next.has(period.id)) next.delete(period.id);
            else { next.add(period.id); if (!checklists[period.id]) loadChecklist(period); }
            return next;
        });
    };

    const downloadIntacct = async (month: number, year: number) => {
        const res = await fetch(`/api/accounting/intacct-export?month=${month}&year=${year}`);
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            alert(body.error || 'Intacct export failed — map the accounts in Admin → Accounting Standard first.');
            return;
        }
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = `intacct-gl-${MONTHS[month - 1]}-${year}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const downloadCsv = async (month: number, year: number) => {
        // The adapter only intercepts fetch — a navigation to /api/* 404s on the
        // static host, which is why the old window.location.href button was dead.
        const res = await fetch(`/api/accounting/export?month=${month}&year=${year}`);
        if (!res.ok) {
            alert('Export failed — generate journal entries for this period first.');
            return;
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `journal-entries-${MONTHS[month - 1]}-${year}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const loadPeriods = (collapseAll = false) => {
        fetch('/api/accounting')
            .then((res) => res.ok ? res.json() : [])
            .then((data: Period[]) => {
                setPeriods(data.map((period) => ({
                    ...period,
                    journalEntries: period.journalEntries ?? [],
                    entriesLoaded: period.entriesLoaded ?? false,
                })));
                if (collapseAll) {
                    setCollapsedPeriods(new Set(data.map((period) => period.id)));
                }
            })
            .finally(() => setLoading(false));
    };

    useEffect(() => { loadPeriods(true); }, []);

    const handleGenerateClick = () => {
        const existingPeriod = periods.find(p => p.month === genMonth && p.year === genYear);
        if (existingPeriod && hasJournalEntries(existingPeriod)) {
            setShowRegenConfirm(true);
        } else {
            generateEntries();
        }
    };

    const generateEntries = async () => {
        setShowRegenConfirm(false);
        setGenerating(true);
        setGenResult(null);
        try {
            // Snapshot old entries before regeneration.
            const existingPeriod = periods.find(p => p.month === genMonth && p.year === genYear);
            const oldEntries = existingPeriod && hasJournalEntries(existingPeriod)
                ? existingPeriod.entriesLoaded
                    ? existingPeriod.journalEntries
                    : await loadPeriodEntries(existingPeriod.id)
                : [];
            const wasRegen = oldEntries.length > 0;

            const res = await fetch('/api/accounting', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ month: genMonth, year: genYear }),
            });
            const data = await res.json();
            if (!res.ok) {
                setGenResult(data.message || data.error || 'Generation failed');
                return;
            }
            const ctrl = data.controlDelta !== undefined
                ? ` · Control Δ ${formatCurrency(data.controlDelta)}`
                : '';
            setGenResult(`✓ Generated: Cap ${formatCurrency(data.totalCapitalized)} · Bugs ${formatCurrency(data.totalExpensedBugs ?? 0)} · Tasks ${formatCurrency(data.totalExpensedTasks ?? 0)} · Adj ${formatCurrency(data.totalAdjustment ?? 0)} · Amort ${formatCurrency(data.totalAmortization)}${ctrl}`);
            // Attach control data back to the period in state
            setPeriods(prev => prev.map(p =>
                p.month === genMonth && p.year === genYear
                    ? { ...p,
                        totalFullyLoadedPayroll: data.totalFullyLoadedPayroll,
                        totalExpensedBugs: data.totalExpensedBugs,
                        totalExpensedTasks: data.totalExpensedTasks,
                        totalAdjustment: data.totalAdjustment,
                        controlDelta: data.controlDelta,
                      }
                    : p
            ));
            loadPeriods(true);

            // Build variance comparison for regenerations
            if (wasRegen && data.entries) {
                const periodLabel = `${MONTHS[genMonth - 1]} ${genYear}`;

                // Build lookup: "projectName|entryType" → amount
                const oldMap = new Map<string, number>();
                for (const e of oldEntries) {
                    const key = `${e.project?.name ?? 'Period Adjustment'}|${e.entryType}`;
                    oldMap.set(key, (oldMap.get(key) || 0) + e.amount);
                }

                const newMap = new Map<string, number>();
                for (const e of data.entries) {
                    const key = `${e.projectName}|${e.entryType}`;
                    newMap.set(key, (newMap.get(key) || 0) + e.amount);
                }

                // Merge all keys
                const allKeys = new Set([...Array.from(oldMap.keys()), ...Array.from(newMap.keys())]);
                const rows: VarianceRow[] = [];
                for (const key of Array.from(allKeys)) {
                    const [projectName, entryType] = key.split('|');
                    const oldAmt = oldMap.get(key) || 0;
                    const newAmt = newMap.get(key) || 0;
                    rows.push({
                        projectName,
                        entryType,
                        oldAmount: oldAmt,
                        newAmount: newAmt,
                        variance: newAmt - oldAmt,
                    });
                }

                // Sort by entry type then project
                rows.sort((a, b) => a.entryType.localeCompare(b.entryType) || a.projectName.localeCompare(b.projectName));

                const sumByType = (entries: { entryType: string; amount: number }[], type: string) =>
                    entries.filter(e => e.entryType === type).reduce((s, e) => s + e.amount, 0);

                setVarianceData({
                    periodLabel,
                    rows,
                    oldTotals: {
                        capitalized: sumByType(oldEntries, 'CAPITALIZATION'),
                        expensed: oldEntries.filter(e => ['EXPENSE', 'EXPENSE_BUG', 'EXPENSE_TASK'].includes(e.entryType)).reduce((s, e) => s + e.amount, 0),
                        amortization: sumByType(oldEntries, 'AMORTIZATION'),
                    },
                    newTotals: {
                        capitalized: data.totalCapitalized,
                        expensed: data.totalExpensed,
                        amortization: data.totalAmortization,
                    },
                });
            }
        } catch {
            setGenResult('✗ Generation failed');
        } finally {
            setGenerating(false);
        }
    };

    const showAudit = async (entryId: string) => {
        try {
            const res = await fetch(`/api/accounting/${entryId}`);
            if (!res.ok) return;
            const data = await res.json();
            if (data.error || !data.id) return;
            // Ensure auditTrails is always an array
            data.auditTrails = data.auditTrails || [];
            setAuditDetail(data);
        } catch {
            // silently ignore
        }
    };

    const showPayrollAudit = async (month: number, year: number) => {
        setPayrollAuditLoading(true);
        try {
            const res = await fetch(`/api/accounting/payroll-audit?month=${month}&year=${year}`);
            const data = await res.json();
            setPayrollAudit(data);
        } finally {
            setPayrollAuditLoading(false);
        }
    };

    const saveLegacy = async () => {
        if (!legacyForm.projectId) return;
        await fetch('/api/projects', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                id: legacyForm.projectId,
                startingBalance: parseFloat(legacyForm.costBasis) || 0,
                startingAmortization: parseFloat(legacyForm.accumAmort) || 0,
                launchDate: legacyForm.goLiveDate || null,
                amortizationMonths: parseInt(legacyForm.usefulLifeMonths) || 36,
            }),
        });
        setShowLegacy(false);
        setLegacyForm({ projectId: '', costBasis: '', accumAmort: '', goLiveDate: '', usefulLifeMonths: '36' });
    };

    if (loading) {
        return (
            <div className="flex items-center justify-center h-[60vh]">
                <div className="w-8 h-8 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: 'var(--envoy-red)', borderTopColor: 'transparent' }} />
            </div>
        );
    }

    const typeConf = auditDetail ? entryTypeConfig[auditDetail.entryType] || entryTypeConfig['EXPENSE'] : null;

    return (
        <div>
            {/* Breadcrumb + header */}
            <div className="flex items-center justify-between mb-8">
                <div>
                    <div className="flex items-center gap-2 mb-1">
                        <Link href="/accounting" className="text-xs font-medium hover:underline" style={{ color: '#A4A9B6', textDecoration: 'none' }}>
                            <ArrowLeft className="w-3.5 h-3.5 inline mr-1" />
                            Accounting &amp; Reporting
                        </Link>
                    </div>
                    <h1 className="section-header">Journal Entries</h1>
                    <p className="section-subtext">Journal entry generation and audit trail</p>
                </div>
                <button onClick={() => setShowLegacy(true)} className="btn-secondary">
                    <FileDown className="w-4 h-4" /> Legacy Opening Balances
                </button>
            </div>

            {/* Journal Entry Generator */}
            <div className="glass-card p-6 mb-8">
                <div className="flex items-center gap-3 mb-6">
                    <div className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ background: '#F0EAF8' }}>
                        <Calculator className="w-5 h-5" style={{ color: '#4141A2' }} />
                    </div>
                    <div>
                        <h2 className="text-sm font-semibold" style={{ color: '#3F4450' }}>Journal Entry Generator</h2>
                        <p className="text-xs" style={{ color: '#A4A9B6' }}>Calculate and generate entries for a period</p>
                    </div>
                </div>

                <div className="flex items-end gap-4">
                    <div>
                        <label className="form-label">Month</label>
                        <select value={genMonth} onChange={(e) => setGenMonth(+e.target.value)} className="form-select" style={{ width: 160 }}>
                            {MONTHS.map((m, i) => (
                                <option key={i} value={i + 1}>{m}</option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label className="form-label">Year</label>
                        <select value={genYear} onChange={(e) => setGenYear(+e.target.value)} className="form-select" style={{ width: 120 }}>
                            {Array.from({ length: new Date().getFullYear() - 2023 + 2 }, (_, i) => 2024 + i).map((y) => (
                                <option key={y} value={y}>{y}</option>
                            ))}
                        </select>
                    </div>
                    <button
                        onClick={handleGenerateClick}
                        disabled={generating || !!periods.find(p => p.month === genMonth && p.year === genYear && p.status === 'CLOSED')}
                        className="btn-primary"
                        title={periods.find(p => p.month === genMonth && p.year === genYear && p.status === 'CLOSED') ? 'Period is closed — reopen to generate entries' : undefined}
                    >
                        {generating ? <Calculator className="w-4 h-4 animate-spin" /> : <Calculator className="w-4 h-4" />}
                        {generating ? 'Calculating...' : 'Generate Entries'}
                    </button>
                </div>

                {genResult && (
                    <p className="mt-4 text-sm" style={{ color: '#21944E' }}>{genResult}</p>
                )}

                {/* Entry Guidance */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-6">
                    <div className="border rounded-xl p-4" style={{ background: '#EBF5EF', borderColor: 'rgba(33,148,78,0.2)' }}>
                        <div className="flex items-center gap-2 mb-2">
                            <Hexagon className="w-4 h-4" fill="currentColor" style={{ color: '#21944E' }} />
                            <span className="text-xs font-semibold uppercase" style={{ color: '#21944E' }}>Capitalization</span>
                        </div>
                        <div className="space-y-1.5 text-xs" style={{ color: '#717684' }}>
                            <p><span className="font-medium" style={{ color: '#3F4450' }}>DR:</span> WIP — Software Assets</p>
                            <p><span className="font-medium" style={{ color: '#3F4450' }}>CR:</span> R&D Salaries / Payroll Expense</p>
                        </div>
                    </div>
                    <div className="border rounded-xl p-4" style={{ background: '#FFF5F5', borderColor: 'rgba(250,67,56,0.2)' }}>
                        <div className="flex items-center gap-2 mb-2">
                            <Diamond className="w-4 h-4" fill="currentColor" style={{ color: '#FA4338' }} />
                            <span className="text-xs font-semibold uppercase" style={{ color: '#FA4338' }}>Amortization</span>
                        </div>
                        <div className="space-y-1.5 text-xs" style={{ color: '#717684' }}>
                            <p><span className="font-medium" style={{ color: '#3F4450' }}>DR:</span> Amortization Expense</p>
                            <p><span className="font-medium" style={{ color: '#3F4450' }}>CR:</span> Accumulated Amortization — Software</p>
                        </div>
                    </div>
                </div>
            </div>

            {/* Period History */}
            <div className="glass-card p-6">
                <h2 className="text-sm font-semibold mb-4 flex items-center gap-2" style={{ color: '#3F4450' }}>
                    <BookOpen className="w-4 h-4" style={{ color: '#A4A9B6' }} /> Accounting Periods
                </h2>

                <div className="space-y-4">
                    {periods.map((period) => (
                        <div key={period.id} className="rounded-xl p-4" style={{ background: '#F6F6F9' }}>
                            <div className="flex items-center justify-between" style={{ cursor: 'pointer' }}>
                                <div className="flex items-center gap-3" onClick={() => togglePeriod(period.id)}>
                                    {collapsedPeriods.has(period.id)
                                        ? <ChevronRight className="w-4 h-4" style={{ color: '#A4A9B6' }} />
                                        : <ChevronDown className="w-4 h-4" style={{ color: '#A4A9B6' }} />
                                    }
                                    <h3 className="text-sm font-semibold" style={{ color: '#3F4450' }}>
                                        {MONTHS[period.month - 1]} {period.year}
                                    </h3>
                                    <span className="text-xs" style={{ color: '#A4A9B6' }}>
                                        {period.journalEntryCount} {period.journalEntryCount === 1 ? 'entry' : 'entries'}
                                    </span>
                                    <span className="badge border" style={{
                                        borderColor: period.status === 'OPEN' ? '#4141A2' : '#A4A9B6',
                                        color: period.status === 'OPEN' ? '#4141A2' : '#717684',
                                    }}>
                                        {period.status}
                                    </span>
                                </div>
                                <div className="flex items-center gap-4 text-xs">
                                    <span className="font-semibold" style={{ color: '#21944E' }}>Cap: {formatCurrency(period.totalCapitalized)}</span>
                                    <span className="font-semibold" style={{ color: '#FA4338' }}>Exp: {formatCurrency(period.totalExpensed)}</span>
                                    <span className="font-semibold" style={{ color: '#4141A2' }}>Amort: {formatCurrency(period.totalAmortization)}</span>
                                    <button
                                        onClick={() => showPayrollAudit(period.month, period.year)}
                                        className="btn-ghost text-xs"
                                        disabled={payrollAuditLoading}
                                        style={{ marginLeft: 4 }}
                                    >
                                        <ClipboardList className="w-3.5 h-3.5" /> Payroll Audit
                                    </button>
                                    <button
                                        onClick={() => downloadCsv(period.month, period.year)}
                                        className="btn-ghost text-xs"
                                        style={{ marginLeft: 4 }}
                                    >
                                        <FileDown className="w-3.5 h-3.5" /> Download CSV
                                    </button>
                                    <button
                                        onClick={() => downloadIntacct(period.month, period.year)}
                                        className="btn-ghost text-xs"
                                        style={{ marginLeft: 4 }}
                                        title="Sage Intacct GL journal CSV (uses the account mapping in Admin → Accounting Standard)"
                                    >
                                        <FileDown className="w-3.5 h-3.5" /> Intacct CSV
                                    </button>
                                    <button
                                        onClick={() => toggleChecklist(period)}
                                        className="btn-ghost text-xs"
                                        style={{ marginLeft: 4 }}
                                        title="Close checklist & evidence log"
                                    >
                                        <ClipboardList className="w-3.5 h-3.5" /> Close Controls
                                    </button>
                                    {period.status === 'OPEN' && period.generatedAt && !period.reviewedAt && (
                                        <button
                                            onClick={() => controlAction(period, 'REVIEW')}
                                            disabled={lockingPeriodId === period.id}
                                            className="btn-ghost text-xs"
                                            style={{ marginLeft: 4, color: '#4141A2' }}
                                            title="Sign off on the generated entries (must be a different user than the generator)"
                                        >
                                            <CheckCircle2 className="w-3.5 h-3.5" /> Review
                                        </button>
                                    )}
                                    {period.status === 'OPEN' && (
                                        <button
                                            onClick={() => controlAction(period, 'LOCK')}
                                            disabled={lockingPeriodId === period.id || !period.reviewedAt}
                                            className="btn-ghost text-xs"
                                            style={{ marginLeft: 4, color: period.reviewedAt ? '#FA4338' : '#A4A9B6' }}
                                            title={period.reviewedAt ? 'Lock this period' : 'A second user must review the entries before locking'}
                                        >
                                            <Lock className="w-3.5 h-3.5" /> Lock
                                        </button>
                                    )}
                                    {period.status === 'CLOSED' && (
                                        <button
                                            onClick={() => controlAction(period, 'REOPEN')}
                                            disabled={lockingPeriodId === period.id}
                                            className="btn-ghost text-xs"
                                            style={{ marginLeft: 4, color: '#21944E' }}
                                            title="Reopen this period (clears the review — re-review required before re-locking)"
                                        >
                                            <Unlock className="w-3.5 h-3.5" /> Reopen
                                        </button>
                                    )}
                                </div>
                            </div>

                            {/* Close checklist + evidence log */}
                            {openChecklists.has(period.id) && (
                                <div className="rounded-xl p-4 mt-3 mb-1" style={{ background: '#F6F6F9', border: '1px solid #E2E4E9' }}>
                                    {!checklists[period.id] ? (
                                        <p className="text-xs" style={{ color: '#A4A9B6' }}>Loading checklist…</p>
                                    ) : (
                                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                                            <div>
                                                <p className="text-xs font-semibold mb-2" style={{ color: '#3F4450' }}>Close Checklist</p>
                                                {([
                                                    ['payrollImported', '1. Payroll imported'],
                                                    ['ticketsImported', '2. Jira tickets imported'],
                                                    ['unmatchedResolved', '3. Unmatched tickets resolved'],
                                                    ['entriesGenerated', '4. Journal entries generated'],
                                                    ['reviewed', '5. Reviewed (second user)'],
                                                    ['locked', '6. Period locked'],
                                                ] as const).map(([key, label]) => {
                                                    const step = checklists[period.id].steps[key];
                                                    return (
                                                        <div key={key} className="flex items-start gap-2 py-1">
                                                            {step.done
                                                                ? <CheckCircle2 className="w-4 h-4 flex-shrink-0" style={{ color: '#21944E' }} />
                                                                : <Circle className="w-4 h-4 flex-shrink-0" style={{ color: '#D3D5DB' }} />}
                                                            <div className="min-w-0">
                                                                <p className="text-xs font-medium" style={{ color: step.done ? '#3F4450' : '#717684' }}>{label}</p>
                                                                <p className="text-[10px]" style={{ color: '#A4A9B6' }}>
                                                                    {step.by ? `${step.by} · ${step.at ? new Date(step.at).toLocaleString() : ''}` : step.detail ?? (step.done ? 'Done' : 'Pending')}
                                                                </p>
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                            <div>
                                                <p className="text-xs font-semibold mb-2" style={{ color: '#3F4450' }}>Evidence Log</p>
                                                {checklists[period.id].events.length === 0 ? (
                                                    <p className="text-xs" style={{ color: '#A4A9B6' }}>No control events yet.</p>
                                                ) : (
                                                    <div className="max-h-44 overflow-y-auto pr-1">
                                                        {checklists[period.id].events.map((ev: any, i: number) => (
                                                            <div key={i} className="py-1" style={{ borderBottom: '1px solid #E2E4E9' }}>
                                                                <p className="text-xs" style={{ color: '#3F4450' }}>
                                                                    <span className="font-semibold">{ev.action}</span> · {ev.actor} · <span style={{ color: '#A4A9B6' }}>{ev.at ? new Date(ev.at).toLocaleString() : ''}</span>
                                                                </p>
                                                                {ev.detail && <p className="text-[10px]" style={{ color: '#717684' }}>{ev.detail}</p>}
                                                            </div>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* Control tie-out banner: only shown when control data is available */}
                            {!collapsedPeriods.has(period.id) && period.totalFullyLoadedPayroll !== undefined && (
                                <div
                                    className="rounded-xl p-3 mt-3 mb-1"
                                    style={{
                                        background: Math.abs(period.controlDelta ?? 0) < 1 ? '#EBF5EF' : '#FFF8EE',
                                        border: `1px solid ${Math.abs(period.controlDelta ?? 0) < 1 ? 'rgba(33,148,78,0.2)' : 'rgba(200,100,32,0.25)'}`,
                                    }}
                                >
                                    <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                                        <div className="flex items-center gap-1.5 font-semibold" style={{ color: '#3F4450' }}>
                                            🔗 Payroll Tie-Out Control
                                        </div>
                                        <div className="flex flex-wrap gap-4 text-xs" style={{ color: '#717684' }}>
                                            <span>Fully Loaded Payroll: <strong style={{ color: '#3F4450' }}>{formatCurrency(period.totalFullyLoadedPayroll ?? 0)}</strong></span>
                                            <span>Cap: <strong style={{ color: '#21944E' }}>{formatCurrency(period.totalCapitalized)}</strong></span>
                                            <span>Bugs: <strong style={{ color: '#FA4338' }}>{formatCurrency(period.totalExpensedBugs ?? 0)}</strong></span>
                                            <span>Tasks: <strong style={{ color: '#C86420' }}>{formatCurrency(period.totalExpensedTasks ?? 0)}</strong></span>
                                            <span>Overhead: <strong style={{ color: '#4141A2' }}>{formatCurrency(period.totalAdjustment ?? 0)}</strong></span>
                                            <span style={{
                                                fontWeight: 700,
                                                color: Math.abs(period.controlDelta ?? 0) < 1 ? '#21944E' : '#C86420',
                                            }}>
                                                {Math.abs(period.controlDelta ?? 0) < 1 ? '✓' : '⚠️'} Δ {formatCurrency(period.controlDelta ?? 0)}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                            )}

                            {!collapsedPeriods.has(period.id) && period.entriesLoading && (
                                <div className="flex items-center gap-2 mt-3 text-xs" style={{ color: '#717684' }}>
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    Loading journal entries...
                                </div>
                            )}

                            {!collapsedPeriods.has(period.id) && period.entriesError && (
                                <button onClick={() => loadPeriodEntries(period.id)} className="btn-ghost text-xs mt-3" style={{ color: '#FA4338' }}>
                                    Retry loading entries
                                </button>
                            )}

                            {!collapsedPeriods.has(period.id) && !period.entriesLoading && !period.entriesLoaded && !period.entriesError && period.journalEntryCount > 0 && (
                                <button onClick={() => loadPeriodEntries(period.id)} className="btn-ghost text-xs mt-3">
                                    Load journal entries
                                </button>
                            )}

                            {!collapsedPeriods.has(period.id) && period.entriesLoaded && period.journalEntries.length > 0 && (() => {
                                // Group entries by type, preserving the canonical accounting order
                                const groups = new Map<string, JournalEntry[]>();
                                for (const e of period.journalEntries) {
                                    if (!groups.has(e.entryType)) groups.set(e.entryType, []);
                                    groups.get(e.entryType)!.push(e);
                                }
                                const orderedTypes = [
                                    ...TYPE_ORDER.filter(t => groups.has(t)),
                                    ...Array.from(groups.keys()).filter(t => !TYPE_ORDER.includes(t)),
                                ];
                                return (
                                    <div className="rounded-lg overflow-hidden mt-3" style={{ background: '#FFFFFF' }}>
                                        <table className="data-table">
                                            <thead>
                                                <tr>
                                                    <th style={{ width: 32 }}></th>
                                                    <th>Type</th>
                                                    <th>Debit</th>
                                                    <th>Credit</th>
                                                    <th>Project</th>
                                                    <th className="text-right">Amount</th>
                                                    <th></th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {orderedTypes.map((type) => {
                                                    const entries = groups.get(type)!;
                                                    const groupKey = `${period.id}::${type}`;
                                                    const isExpanded = expandedGroups.has(groupKey);
                                                    const subtotal = entries.reduce((s, e) => s + e.amount, 0);
                                                    const conf = entryTypeConfig[type] || entryTypeConfig['EXPENSE'];
                                                    const debitAccts = Array.from(new Set(entries.map(e => e.debitAccount)));
                                                    const creditAccts = Array.from(new Set(entries.map(e => e.creditAccount)));
                                                    const debitLabel = debitAccts.length === 1 ? debitAccts[0] : `${debitAccts.length} accounts`;
                                                    const creditLabel = creditAccts.length === 1 ? creditAccts[0] : `${creditAccts.length} accounts`;
                                                    return (
                                                        <Fragment key={groupKey}>
                                                            <tr
                                                                onClick={() => toggleGroup(groupKey)}
                                                                style={{
                                                                    cursor: 'pointer',
                                                                    background: isExpanded ? '#F6F6F9' : '#FAFAFC',
                                                                    borderTop: '1px solid #E2E4E9',
                                                                }}
                                                            >
                                                                <td>
                                                                    {isExpanded
                                                                        ? <ChevronDown className="w-4 h-4" style={{ color: '#717684' }} />
                                                                        : <ChevronRight className="w-4 h-4" style={{ color: '#717684' }} />
                                                                    }
                                                                </td>
                                                                <td>
                                                                    <span className="badge flex items-center gap-1.5 w-fit" style={{ background: conf.bg, color: conf.color, fontSize: 11, fontWeight: 700 }}>
                                                                        {conf.icon}
                                                                        {conf.label}
                                                                    </span>
                                                                    <span className="text-[10px] ml-2" style={{ color: '#A4A9B6' }}>
                                                                        {entries.length} {entries.length === 1 ? 'entry' : 'entries'}
                                                                    </span>
                                                                </td>
                                                                <td className="text-xs" style={{ color: '#717684' }}>{debitLabel}</td>
                                                                <td className="text-xs" style={{ color: '#717684' }}>{creditLabel}</td>
                                                                <td></td>
                                                                <td className="text-right font-bold text-sm tabular-nums" style={{ color: conf.color }}>
                                                                    {formatCurrency(subtotal)}
                                                                </td>
                                                                <td></td>
                                                            </tr>
                                                            {isExpanded && entries.map((entry) => (
                                                                <tr key={entry.id} style={{ background: '#FFFFFF' }}>
                                                                    <td></td>
                                                                    <td style={{ color: '#A4A9B6', paddingLeft: 16 }}>↳</td>
                                                                    <td className="text-xs">{entry.debitAccount}</td>
                                                                    <td className="text-xs">{entry.creditAccount}</td>
                                                                    <td className="text-xs" style={{ color: '#717684' }}>{entry.project?.name ?? <em>Period Adj.</em>}</td>
                                                                    <td className="text-right font-semibold text-sm tabular-nums" style={{ color: '#3F4450' }}>{formatCurrency(entry.amount)}</td>
                                                                    <td>
                                                                        <button onClick={() => showAudit(entry.id)} className="btn-ghost text-xs">
                                                                            <Search className="w-3 h-3" /> Audit
                                                                        </button>
                                                                    </td>
                                                                </tr>
                                                            ))}
                                                        </Fragment>
                                                    );
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                );
                            })()}

                            {!collapsedPeriods.has(period.id) && !period.entriesLoading && period.journalEntryCount === 0 && (
                                <p className="text-xs italic mt-3" style={{ color: '#A4A9B6' }}>No journal entries generated for this period</p>
                            )}
                        </div>
                    ))}
                </div>
            </div>

            {/* ─── Audit Trail Modal ─── */}
            {auditDetail && typeConf && (
                <div className="modal-overlay" onClick={() => setAuditDetail(null)}>
                    <div className="modal-content" style={{ maxWidth: 720 }} onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-start justify-between mb-6">
                            <div>
                                <div className="flex items-center gap-3 mb-1">
                                                                        <div className="flex text-xl" style={{ color: typeConf.color }}>
                                        {typeConf.icon}
                                    </div>
                                    <h2 className="text-lg font-bold" style={{ color: '#3F4450' }}>Audit Trail</h2>
                                    <span className="badge flex items-center gap-1.5" style={{ background: typeConf.bg, color: typeConf.color, fontSize: 11 }}>
                                        {typeConf.label}
                                    </span>
                                </div>
                                <p className="text-xs" style={{ color: '#A4A9B6' }}>
                                    {auditDetail.project?.name ?? 'Period Adjustment'} — {MONTHS[(auditDetail.period?.month || 1) - 1]} {auditDetail.period?.year}
                                </p>
                            </div>
                            <button onClick={() => setAuditDetail(null)} style={{ color: '#A4A9B6' }} className="hover:opacity-70">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="rounded-xl p-4 mb-5" style={{ background: '#F6F6F9' }}>
                            <div className="grid grid-cols-3 gap-4 text-xs">
                                <div>
                                    <p className="font-semibold uppercase tracking-wider mb-1" style={{ color: '#A4A9B6', fontSize: 10 }}>Debit</p>
                                    <p className="font-medium" style={{ color: '#3F4450' }}>{auditDetail.debitAccount}</p>
                                </div>
                                <div>
                                    <p className="font-semibold uppercase tracking-wider mb-1" style={{ color: '#A4A9B6', fontSize: 10 }}>Credit</p>
                                    <p className="font-medium" style={{ color: '#3F4450' }}>{auditDetail.creditAccount}</p>
                                </div>
                                <div className="text-right">
                                    <p className="font-semibold uppercase tracking-wider mb-1" style={{ color: '#A4A9B6', fontSize: 10 }}>Amount</p>
                                    <p className="text-base font-bold" style={{ color: typeConf.color }}>{formatCurrency(auditDetail.amount)}</p>
                                </div>
                            </div>
                            {auditDetail.description && (
                                <p className="mt-3 text-xs italic" style={{ color: '#717684' }}>{auditDetail.description}</p>
                            )}
                        </div>

                        {auditDetail.amortizationDetails && (
                            <div className="mb-5">
                                <h3 className="text-xs font-semibold uppercase tracking-wider mb-3" style={{ color: '#A4A9B6' }}>Amortization Schedule</h3>
                                <div className="rounded-xl border overflow-hidden" style={{ borderColor: '#E2E4E9' }}>
                                    <table className="w-full text-xs">
                                        <tbody>
                                            {[
                                                ['Total Cost Basis', formatCurrency(auditDetail.amortizationDetails.totalCostBasis)],
                                                ['Accumulated Dev Cost', formatCurrency(auditDetail.amortizationDetails.accumulatedCost)],
                                                ['Starting Balance (Legacy)', formatCurrency(auditDetail.amortizationDetails.startingBalance)],
                                                ['Useful Life', `${auditDetail.amortizationDetails.usefulLifeMonths} months`],
                                                ['Monthly Amortization Rate', formatCurrency(auditDetail.amortizationDetails.monthlyRate)],
                                                ['Months Elapsed', `${auditDetail.amortizationDetails.monthsElapsed} / ${auditDetail.amortizationDetails.usefulLifeMonths}`],
                                                ['Accumulated Amortization', formatCurrency(auditDetail.amortizationDetails.totalAmortization)],
                                                ['Net Book Value', formatCurrency(auditDetail.amortizationDetails.netBookValue)],
                                                ['Launch Date', new Date(auditDetail.amortizationDetails.launchDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })],
                                            ].map(([label, value], i) => (
                                                <tr key={i} style={{ borderBottom: i < 8 ? '1px solid #E2E4E9' : 'none' }}>
                                                    <td className="px-4 py-2.5 font-medium" style={{ color: '#717684' }}>{label}</td>
                                                    <td className="px-4 py-2.5 text-right font-semibold tabular-nums" style={{ color: '#3F4450' }}>{value}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        )}

                        {auditDetail.developerSummary && auditDetail.developerSummary.length > 0 && (
                            <div className="mb-5">
                                <h3 className="text-xs font-semibold uppercase tracking-wider mb-3" style={{ color: '#A4A9B6' }}>Developer Cost Breakdown</h3>
                                <div className="rounded-lg overflow-hidden border" style={{ borderColor: '#E2E4E9' }}>
                                    <table className="w-full text-xs">
                                        <thead>
                                            <tr style={{ borderBottom: '1px solid #E2E4E9', background: '#F6F6F9' }}>
                                                <th className="px-4 py-2 text-left font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>DEVELOPER</th>
                                                <th className="px-4 py-2 text-right font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>TICKETS</th>
                                                <th className="px-4 py-2 text-right font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>POINTS</th>
                                                <th className="px-4 py-2 text-right font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>AMOUNT</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {auditDetail.developerSummary.map((dev, i) => (
                                                <tr key={i} style={{ borderBottom: '1px solid #E2E4E9' }}>
                                                    <td className="px-4 py-2.5 font-medium" style={{ color: '#3F4450' }}>{dev.name}</td>
                                                    <td className="px-4 py-2.5 text-right tabular-nums" style={{ color: '#717684' }}>{dev.ticketCount}</td>
                                                    <td className="px-4 py-2.5 text-right tabular-nums" style={{ color: '#717684' }}>{dev.totalPoints}</td>
                                                    <td className="px-4 py-2.5 text-right font-semibold tabular-nums" style={{ color: typeConf.color }}>{formatCurrency(dev.totalAmount)}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        )}

                        {auditDetail.auditTrails.length > 0 && (
                            <div>
                                <h3 className="text-xs font-semibold uppercase tracking-wider mb-3" style={{ color: '#A4A9B6' }}>Ticket-Level Detail</h3>
                                <div className="rounded-lg overflow-hidden border" style={{ borderColor: '#E2E4E9' }}>
                                    <table className="w-full text-xs">
                                        <thead>
                                            <tr style={{ borderBottom: '1px solid #E2E4E9', background: '#F6F6F9' }}>
                                                <th className="px-4 py-2 text-left font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>DEVELOPER</th>
                                                <th className="px-4 py-2 text-left font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>TICKET</th>
                                                <th className="px-4 py-2 text-left font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>SUMMARY</th>
                                                <th className="px-4 py-2 text-left font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>TYPE</th>
                                                <th className="px-4 py-2 text-right font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>PTS</th>
                                                <th className="px-4 py-2 text-right font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>AMOUNT</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {auditDetail.auditTrails.map((trail) => (
                                                <tr key={trail.id} style={{ borderBottom: '1px solid #E2E4E9' }}>
                                                    <td className="px-4 py-2.5" style={{ color: '#3F4450' }}>{trail.developerName}</td>
                                                    <td className="px-4 py-2.5"><JiraTicketLink ticketId={trail.ticketId} style={{ color: '#4141A2' }} /></td>
                                                    <td className="px-4 py-2.5 max-w-[180px] truncate" style={{ color: '#717684' }}>{trail.jiraTicket.summary}</td>
                                                    <td className="px-4 py-2.5">
                                                        <span className="badge" style={{
                                                            background: trail.jiraTicket.issueType === 'STORY' ? '#EBF5EF' : trail.jiraTicket.issueType === 'BUG' ? '#FFF5F5' : '#F6F6F9',
                                                            color: trail.jiraTicket.issueType === 'STORY' ? '#21944E' : trail.jiraTicket.issueType === 'BUG' ? '#FA4338' : '#717684',
                                                            fontSize: 10,
                                                        }}>
                                                            {trail.jiraTicket.issueType}
                                                        </span>
                                                    </td>
                                                    <td className="px-4 py-2.5 text-right tabular-nums" style={{ color: '#717684' }}>{trail.jiraTicket.storyPoints}</td>
                                                    <td className="px-4 py-2.5 text-right font-semibold tabular-nums" style={{ color: '#3F4450' }}>{formatCurrency(trail.allocatedAmount)}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        )}

                        {auditDetail.auditTrails.length === 0 && !auditDetail.amortizationDetails && (
                            <p className="text-sm py-4 text-center" style={{ color: '#A4A9B6' }}>No granular audit records for this entry</p>
                        )}
                    </div>
                </div>
            )}

            {/* Legacy Balance Modal */}
            {showLegacy && (
                <div className="modal-overlay" onClick={() => setShowLegacy(false)}>
                    <div className="modal-content" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-between mb-6">
                            <h2 className="text-lg font-bold" style={{ color: '#3F4450' }}>Legacy Opening Balances</h2>
                            <button onClick={() => setShowLegacy(false)} style={{ color: '#A4A9B6' }} className="hover:opacity-70">
                                <X className="w-5 h-5" />
                            </button>
                        </div>
                        <p className="text-xs mb-4" style={{ color: '#A4A9B6' }}>Input opening cost basis, accumulated amortization, and depreciation schedule for existing software assets.</p>

                        <div className="space-y-4">
                            <div>
                                <label className="form-label">Project ID</label>
                                <input
                                    value={legacyForm.projectId}
                                    onChange={(e) => setLegacyForm({ ...legacyForm, projectId: e.target.value })}
                                    placeholder="Select or enter project ID"
                                    className="form-input"
                                />
                            </div>
                            <div className="grid grid-cols-2 gap-4">
                                <div>
                                    <label className="form-label">Cost Basis ($)</label>
                                    <input type="number" value={legacyForm.costBasis} onChange={(e) => setLegacyForm({ ...legacyForm, costBasis: e.target.value })} placeholder="0.00" className="form-input" />
                                </div>
                                <div>
                                    <label className="form-label">Accumulated Amortization ($)</label>
                                    <input type="number" value={legacyForm.accumAmort} onChange={(e) => setLegacyForm({ ...legacyForm, accumAmort: e.target.value })} placeholder="0.00" className="form-input" />
                                </div>
                            </div>

                            <div style={{ borderTop: '1px solid #E2E4E9', paddingTop: 16 }}>
                                <p className="text-xs font-semibold mb-3" style={{ color: '#3F4450' }}>Depreciation Schedule</p>
                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="form-label">Go-Live Date (Depreciation Start)</label>
                                        <input type="date" value={legacyForm.goLiveDate} onChange={(e) => setLegacyForm({ ...legacyForm, goLiveDate: e.target.value })} className="form-input" />
                                    </div>
                                    <div>
                                        <label className="form-label">Useful Life (Months)</label>
                                        <input type="number" value={legacyForm.usefulLifeMonths} onChange={(e) => setLegacyForm({ ...legacyForm, usefulLifeMonths: e.target.value })} placeholder="36" className="form-input" />
                                    </div>
                                </div>
                                {legacyForm.goLiveDate && legacyForm.usefulLifeMonths && (() => {
                                    const start = new Date(legacyForm.goLiveDate);
                                    const months = parseInt(legacyForm.usefulLifeMonths) || 36;
                                    const end = new Date(start);
                                    end.setMonth(end.getMonth() + months);
                                    const costBasis = parseFloat(legacyForm.costBasis) || 0;
                                    const monthlyDepr = costBasis > 0 ? costBasis / months : 0;
                                    return (
                                        <div className="mt-3 p-3 rounded-lg" style={{ background: '#F6F6F9' }}>
                                            <div className="flex items-center gap-6">
                                                <span className="text-xs" style={{ color: '#A4A9B6' }}>End Date: <span className="font-semibold" style={{ color: '#3F4450' }}>{end.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</span></span>
                                                <span className="text-xs" style={{ color: '#A4A9B6' }}>Monthly Depreciation: <span className="font-semibold" style={{ color: '#21944E' }}>${monthlyDepr.toFixed(2)}</span></span>
                                                <span className="text-xs" style={{ color: '#A4A9B6' }}>Remaining Life: <span className="font-semibold" style={{ color: '#4141A2' }}>{months} mo</span></span>
                                            </div>
                                        </div>
                                    );
                                })()}
                            </div>

                            <button onClick={saveLegacy} className="btn-primary">Save Opening Balances</button>
                        </div>
                    </div>
                </div>
            )}

            {/* Regeneration Confirmation Modal */}
            {showRegenConfirm && (
                <div className="modal-overlay" onClick={() => setShowRegenConfirm(false)}>
                    <div className="modal-content" style={{ maxWidth: 480 }} onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-start gap-4 mb-5">
                            <div className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0" style={{ background: '#FFF5F5' }}>
                                <AlertTriangle className="w-5 h-5" style={{ color: '#FA4338' }} />
                            </div>
                            <div>
                                <h2 className="text-lg font-bold mb-1" style={{ color: '#3F4450' }}>Regenerate Journal Entries?</h2>
                                <p className="text-sm" style={{ color: '#717684' }}>
                                    <strong>{MONTHS[genMonth - 1]} {genYear}</strong> already has journal entries. Regenerating will:
                                </p>
                            </div>
                        </div>
                        <div className="rounded-xl p-4 mb-5 space-y-2" style={{ background: '#FFF5F5', border: '1px solid rgba(250,67,56,0.15)' }}>
                            <p className="text-xs font-medium" style={{ color: '#FA4338' }}>• Delete all existing entries for this period</p>
                            <p className="text-xs font-medium" style={{ color: '#FA4338' }}>• Reverse capitalized amounts on affected tickets</p>
                            <p className="text-xs font-medium" style={{ color: '#FA4338' }}>• Recalculate all costs and create new entries</p>
                        </div>
                        <div className="flex items-center gap-3 justify-end">
                            <button onClick={() => setShowRegenConfirm(false)} className="btn-secondary">Cancel</button>
                            <button onClick={generateEntries} className="btn-primary" style={{ background: '#FA4338' }}>Yes, Regenerate</button>
                        </div>
                    </div>
                </div>
            )}

            {/* Variance Comparison Modal */}
            {varianceData && (
                <div className="modal-overlay" onClick={() => setVarianceData(null)}>
                    <div className="modal-content" style={{ maxWidth: 920 }} onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-start justify-between mb-6">
                            <div>
                                <div className="flex items-center gap-3 mb-1">
                                    <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ background: '#F0EAF8' }}>
                                        <TrendingDown className="w-4 h-4" style={{ color: '#4141A2' }} />
                                    </div>
                                    <h2 className="text-lg font-bold" style={{ color: '#3F4450' }}>Regeneration Variance Report</h2>
                                </div>
                                <p className="text-xs" style={{ color: '#A4A9B6' }}>
                                    {varianceData.periodLabel} — Previous vs regenerated journal entries
                                </p>
                            </div>
                            <button onClick={() => setVarianceData(null)} style={{ color: '#A4A9B6' }} className="hover:opacity-70">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        {/* Summary Totals */}
                        <div className="grid grid-cols-3 gap-4 mb-5">
                            {[
                                {
                                    label: 'Capitalization',
                                    old: varianceData.oldTotals.capitalized,
                                    new_: varianceData.newTotals.capitalized,
                                    color: '#21944E',
                                    bg: '#EBF5EF',
                                },
                                {
                                    label: 'Expense',
                                    old: varianceData.oldTotals.expensed,
                                    new_: varianceData.newTotals.expensed,
                                    color: '#FA4338',
                                    bg: '#FFF5F5',
                                },
                                {
                                    label: 'Amortization',
                                    old: varianceData.oldTotals.amortization,
                                    new_: varianceData.newTotals.amortization,
                                    color: '#4141A2',
                                    bg: '#F0EAF8',
                                },
                            ].map((t) => {
                                const v = t.new_ - t.old;
                                return (
                                    <div key={t.label} className="rounded-xl p-3" style={{ background: t.bg }}>
                                        <p className="text-[10px] font-bold uppercase tracking-wider mb-2" style={{ color: t.color }}>{t.label}</p>
                                        <div className="grid grid-cols-3 gap-1 text-xs">
                                            <div>
                                                <span className="block text-[9px] uppercase tracking-wider mb-0.5" style={{ color: '#A4A9B6' }}>Before</span>
                                                <span className="font-semibold tabular-nums" style={{ color: '#717684' }}>{formatCurrency(t.old)}</span>
                                            </div>
                                            <div>
                                                <span className="block text-[9px] uppercase tracking-wider mb-0.5" style={{ color: '#A4A9B6' }}>After</span>
                                                <span className="font-bold tabular-nums" style={{ color: '#3F4450' }}>{formatCurrency(t.new_)}</span>
                                            </div>
                                            <div>
                                                <span className="block text-[9px] uppercase tracking-wider mb-0.5" style={{ color: '#A4A9B6' }}>Variance</span>
                                                <span className="font-bold tabular-nums" style={{ color: Math.abs(v) < 0.01 ? '#A4A9B6' : v > 0 ? '#FA4338' : '#21944E' }}>
                                                    {v > 0 ? '+' : ''}{formatCurrency(v)}
                                                </span>
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>

                        {/* Detail Table */}
                        <div className="rounded-xl border overflow-hidden" style={{ borderColor: '#E2E4E9', maxHeight: 400, overflowY: 'auto' }}>
                            <table className="w-full text-xs">
                                <thead>
                                    <tr style={{ background: '#F6F6F9', borderBottom: '2px solid #E2E4E9', position: 'sticky', top: 0 }}>
                                        <th className="px-4 py-2.5 text-left font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>PROJECT</th>
                                        <th className="px-4 py-2.5 text-left font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>TYPE</th>
                                        <th className="px-4 py-2.5 text-right font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>BEFORE</th>
                                        <th className="px-4 py-2.5 text-right font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>AFTER</th>
                                        <th className="px-4 py-2.5 text-right font-semibold" style={{ color: '#A4A9B6', fontSize: 10 }}>VARIANCE</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {varianceData.rows.map((row, i) => {
                                        const typeConf2 = entryTypeConfig[row.entryType] || entryTypeConfig['EXPENSE'];
                                        const hasVariance = Math.abs(row.variance) >= 0.01;
                                        return (
                                            <tr key={i} style={{
                                                borderBottom: '1px solid #E2E4E9',
                                                background: hasVariance ? 'rgba(245,166,35,0.03)' : 'transparent',
                                            }}>
                                                <td className="px-4 py-2.5 font-medium" style={{ color: '#3F4450' }}>{row.projectName}</td>
                                                <td className="px-4 py-2.5">
                                                    <span className="badge" style={{ background: typeConf2.bg, color: typeConf2.color, fontSize: 9 }}>
                                                        {typeConf2.label}
                                                    </span>
                                                </td>
                                                <td className="px-4 py-2.5 text-right tabular-nums" style={{ color: '#717684' }}>{formatCurrency(row.oldAmount)}</td>
                                                <td className="px-4 py-2.5 text-right font-semibold tabular-nums" style={{ color: '#3F4450' }}>{formatCurrency(row.newAmount)}</td>
                                                <td className="px-4 py-2.5 text-right font-bold tabular-nums" style={{
                                                    color: !hasVariance ? '#A4A9B6' : row.variance > 0 ? '#FA4338' : '#21944E',
                                                }}>
                                                    {hasVariance ? (row.variance > 0 ? '+' : '') : ''}{formatCurrency(row.variance)}
                                                    {!hasVariance && <span className="ml-1">—</span>}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>

                        <div className="flex items-center justify-between mt-4">
                            <p className="text-[10px]" style={{ color: '#A4A9B6' }}>
                                {varianceData.rows.filter(r => Math.abs(r.variance) >= 0.01).length} of {varianceData.rows.length} entries have variances
                            </p>
                            <button onClick={() => setVarianceData(null)} className="btn-primary">
                                Dismiss
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Payroll Audit Modal */}
            {payrollAudit && (
                <div className="modal-overlay" onClick={() => setPayrollAudit(null)}>
                    <div className="modal-content" style={{ maxWidth: 860 }} onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-start justify-between mb-6">
                            <div>
                                <div className="flex items-center gap-3 mb-1">
                                    <ClipboardList className="w-5 h-5" style={{ color: '#4141A2' }} />
                                    <h2 className="text-lg font-bold" style={{ color: '#3F4450' }}>Payroll Audit Ledger</h2>
                                </div>
                                <p className="text-xs" style={{ color: '#A4A9B6' }}>
                                    {MONTHS[(payrollAudit.month || 1) - 1]} {payrollAudit.year} — Capitalized vs Expensed salary breakdown by developer
                                </p>
                            </div>
                            <button onClick={() => setPayrollAudit(null)} style={{ color: '#A4A9B6' }} className="hover:opacity-70">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="rounded-xl border overflow-hidden" style={{ borderColor: '#E2E4E9' }}>
                            <table className="w-full text-sm">
                                <thead>
                                    <tr style={{ background: '#F6F6F9', borderBottom: '2px solid #E2E4E9' }}>
                                        <th className="px-4 py-3 text-left font-semibold" style={{ color: '#3F4450' }}>Name</th>
                                        <th className="px-4 py-3 text-right font-semibold" style={{ color: '#21944E' }}>Capitalized</th>
                                        <th className="px-4 py-3 text-right font-semibold" style={{ color: '#FA4338' }}>Expensed</th>
                                        <th className="px-4 py-3 text-right font-semibold" style={{ color: '#3F4450' }}>Total</th>
                                        <th className="px-4 py-3 text-right font-semibold" style={{ color: '#4141A2' }}>Total Payroll</th>
                                        <th className="px-4 py-3 text-right font-semibold" style={{ color: '#717684' }}>Delta</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {payrollAudit.developers.map((dev, i) => (
                                        <tr key={i} style={{ borderBottom: '1px solid #E2E4E9' }}
                                            onMouseEnter={(e) => (e.currentTarget.style.background = '#F6F6F9')}
                                            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}>
                                            <td className="px-4 py-3 font-medium" style={{ color: '#3F4450' }}>{dev.name}</td>
                                            <td className="px-4 py-3 text-right tabular-nums" style={{ color: '#21944E' }}>{formatCurrency(dev.capitalized)}</td>
                                            <td className="px-4 py-3 text-right tabular-nums" style={{ color: '#FA4338' }}>{formatCurrency(dev.expensed)}</td>
                                            <td className="px-4 py-3 text-right font-semibold tabular-nums" style={{ color: '#3F4450' }}>{formatCurrency(dev.total)}</td>
                                            <td className="px-4 py-3 text-right tabular-nums" style={{ color: '#4141A2' }}>{formatCurrency(dev.totalPayroll)}</td>
                                            <td className="px-4 py-3 text-right font-semibold tabular-nums" style={{ color: Math.abs(dev.delta) < 0.01 ? '#21944E' : '#FA4338' }}>{formatCurrency(dev.delta)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                                <tfoot>
                                    <tr style={{ borderTop: '2px solid #E2E4E9', background: '#F6F6F9' }}>
                                        <td className="px-4 py-3 font-bold" style={{ color: '#3F4450' }}>Total</td>
                                        <td className="px-4 py-3 text-right font-bold tabular-nums" style={{ color: '#21944E' }}>{formatCurrency(payrollAudit.totals.capitalized)}</td>
                                        <td className="px-4 py-3 text-right font-bold tabular-nums" style={{ color: '#FA4338' }}>{formatCurrency(payrollAudit.totals.expensed)}</td>
                                        <td className="px-4 py-3 text-right font-bold tabular-nums" style={{ color: '#3F4450' }}>{formatCurrency(payrollAudit.totals.total)}</td>
                                        <td className="px-4 py-3 text-right font-bold tabular-nums" style={{ color: '#4141A2' }}>{formatCurrency(payrollAudit.totals.totalPayroll)}</td>
                                        <td className="px-4 py-3 text-right font-bold tabular-nums" style={{ color: Math.abs(payrollAudit.totals.delta) < 0.01 ? '#21944E' : '#FA4338' }}>{formatCurrency(payrollAudit.totals.delta)}</td>
                                    </tr>
                                </tfoot>
                            </table>
                        </div>

                        <div className="mt-4 rounded-lg p-3" style={{ background: '#F6F6F9' }}>
                            <p className="text-xs" style={{ color: '#717684' }}>
                                <span className="font-semibold" style={{ color: '#3F4450' }}>Tie-out: </span>
                                Capitalized total should equal period Cap ({formatCurrency(payrollAudit.totals.capitalized)}),
                                Expensed total should equal period Exp ({formatCurrency(payrollAudit.totals.expensed)}).
                                Delta of {formatCurrency(payrollAudit.totals.delta)} indicates
                                {Math.abs(payrollAudit.totals.delta) < 0.01
                                    ? ' ✓ totals tie perfectly.'
                                    : ' ⚠ a variance exists — review allocation methodology.'}
                            </p>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
