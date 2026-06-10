'use client';

import { useEffect, useState } from 'react';
import { ShieldCheck, FileDown, CheckCircle2, XCircle, ChevronDown, ChevronRight } from 'lucide-react';

const fmt = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 }).format(n);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

interface Tieout { id: string; title: string; expected: number; actual: number; delta: number; pass: boolean; note: string }
interface Trail { ticketId: string; developerName: string; allocatedAmount: number; summary: string; issueType: string; storyPoints: number }
interface RegisterEntry { id: string; entryType: string; debitAccount: string; creditAccount: string; amount: number; description: string; createdBy: string | null; project: string | null; trailCount: number; trailSum: number; trails: Trail[] }
interface PackageData {
    meta: {
        periodLabel: string; month: number; year: number; status: string;
        generatedBy: string | null; generatedAt: string | null;
        reviewedBy: string | null; reviewedAt: string | null;
        lockedBy: string | null; lockedAt: string | null;
        packagedAt: string; controlDelta: number | null;
        totals: { capitalized: number; expensed: number; amortization: number; adjustment: number; fullyLoadedPayroll: number | null };
    };
    configSnapshot: Record<string, unknown> & { rules: { priority: number; issueType: string; projectStatus: string; projectCapitalizable: boolean | null; action: string }[] };
    tieouts: Tieout[];
    register: RegisterEntry[];
    bridge: { developer: string; capitalized: number; expensed: number; total: number }[];
    events: { action: string; actor: string; detail: string | null; at: string | null }[];
}

/** Render the whole package into ONE self-contained HTML document (inline
 *  styles, embedded data, zero external dependencies) — the artifact handed to
 *  external auditors who have no access to this app. */
function buildStandaloneHtml(d: PackageData): string {
    const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const who = (by: string | null, at: string | null) => by ? `${esc(by)} · ${at ? new Date(at).toLocaleString() : ''}` : '—';
    const rows = (cells: string[], tag = 'td') => `<tr>${cells.map((c) => `<${tag}>${c}</${tag}>`).join('')}</tr>`;
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Auditor Package — ${esc(d.meta.periodLabel)}</title>
<style>
body{font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#3F4450;margin:32px;max-width:1100px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 8px;border-bottom:2px solid #E2E4E9;padding-bottom:4px}
table{border-collapse:collapse;width:100%;font-size:12px;margin-top:6px}
th{background:#F6F6F9;text-align:left;padding:6px 8px;border-bottom:2px solid #E2E4E9;font-size:10px;letter-spacing:.05em;text-transform:uppercase;color:#717684}
td{padding:6px 8px;border-bottom:1px solid #EEE;vertical-align:top}
.r{text-align:right}.pass{color:#21944E;font-weight:700}.fail{color:#FA4338;font-weight:700}
.muted{color:#A4A9B6;font-size:11px}.badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:10px;font-weight:700;background:#F6F6F9}
.trail{background:#FAFAFC}
</style></head><body>
<h1>Auditor Package — ${esc(d.meta.periodLabel)}</h1>
<p class="muted">Status ${esc(d.meta.status)} · Generated ${who(d.meta.generatedBy, d.meta.generatedAt)} · Reviewed ${who(d.meta.reviewedBy, d.meta.reviewedAt)} · Locked ${who(d.meta.lockedBy, d.meta.lockedAt)} · Package created ${new Date(d.meta.packagedAt).toLocaleString()} (UTC source)</p>

<h2>Period Totals</h2>
<table><thead>${rows(['Capitalized', 'Expensed', 'Amortization', 'Overhead Adjustment', 'Fully Loaded Payroll'], 'th')}</thead>
<tbody>${rows([money(d.meta.totals.capitalized), money(d.meta.totals.expensed), money(d.meta.totals.amortization), money(d.meta.totals.adjustment), d.meta.totals.fullyLoadedPayroll != null ? money(d.meta.totals.fullyLoadedPayroll) : '—'])}</tbody></table>

<h2>Tie-Out Checks</h2>
<table><thead>${rows(['#', 'Check', 'Expected', 'Actual', 'Δ', 'Result'], 'th')}</thead><tbody>
${d.tieouts.map((t) => rows([esc(t.id), `${esc(t.title)}<br><span class="muted">${esc(t.note)}</span>`, `<span class="r">${money(t.expected)}</span>`, `<span class="r">${money(t.actual)}</span>`, `<span class="r">${money(t.delta)}</span>`, t.pass ? '<span class="pass">PASS</span>' : '<span class="fail">REVIEW</span>'])).join('')}
</tbody></table>

<h2>Active Configuration (snapshot at packaging)</h2>
<table><tbody>
${rows(['Accounting standard', esc((d.configSnapshot as any).accountingStandard)])}
${rows(['Fringe benefit rate', `${(((d.configSnapshot as any).fringeRate ?? 0) * 100).toFixed(1)}%`])}
${rows(['Meeting/overhead rate', `${(((d.configSnapshot as any).meetingRate ?? 0) * 100).toFixed(1)}%`])}
${rows(['Default amortization life', `${esc((d.configSnapshot as any).defaultAmortLife)} months`])}
${rows(['Capitalization threshold', money(((d.configSnapshot as any).capThreshold ?? 0) as number)])}
${rows(['Capitalizable statuses', esc(((d.configSnapshot as any).capitalizableStatuses ?? []).join(', '))])}
</tbody></table>
<table><thead>${rows(['Priority', 'Issue Type', 'Project Status', 'Capitalizable', 'Action'], 'th')}</thead><tbody>
${d.configSnapshot.rules.map((r) => rows([String(r.priority), esc(r.issueType), esc(r.projectStatus), r.projectCapitalizable === null ? 'Any' : r.projectCapitalizable ? 'Yes' : 'No', esc(r.action)])).join('')}
</tbody></table>

<h2>Close-Control Evidence Log</h2>
<table><thead>${rows(['When', 'Action', 'Actor', 'Detail'], 'th')}</thead><tbody>
${d.events.length ? d.events.map((e) => rows([e.at ? new Date(e.at).toLocaleString() : '—', esc(e.action), esc(e.actor), esc(e.detail ?? '')])).join('') : rows(['—', '—', '—', 'No control events recorded'])}
</tbody></table>

<h2>Journal-Entry Register (${d.register.length} entries) with Per-Ticket Audit Trails</h2>
<table><thead>${rows(['Type', 'Project', 'Debit', 'Credit', 'Amount', 'Trails', 'Trail Σ', 'Posted By'], 'th')}</thead><tbody>
${d.register.map((e) => rows([esc(e.entryType), esc(e.project ?? 'Period level'), esc(e.debitAccount), esc(e.creditAccount), `<span class="r">${money(e.amount)}</span>`, String(e.trailCount), `<span class="r">${money(e.trailSum)}</span>`, esc(e.createdBy ?? '—')])
    + (e.trails.length ? `<tr class="trail"><td colspan="8"><table><thead>${rows(['Ticket', 'Type', 'SP', 'Developer', 'Summary', 'Allocated'], 'th')}</thead><tbody>${e.trails.map((t) => rows([esc(t.ticketId), esc(t.issueType), String(t.storyPoints), esc(t.developerName), esc(t.summary), `<span class="r">${money(t.allocatedAmount)}</span>`])).join('')}</tbody></table></td></tr>` : '')).join('')}
</tbody></table>

<h2>Payroll → Capitalization / Expense Bridge (by developer, from posted trails)</h2>
<table><thead>${rows(['Developer', 'Capitalized', 'Expensed', 'Total Allocated'], 'th')}</thead><tbody>
${d.bridge.map((b) => rows([esc(b.developer), `<span class="r">${money(b.capitalized)}</span>`, `<span class="r">${money(b.expensed)}</span>`, `<span class="r">${money(b.total)}</span>`])).join('')}
</tbody></table>

<p class="muted">Generated by no-cap (capitalized software development accounting). All figures derive from posted journal entries and immutable audit trails — not from a recomputation.</p>
</body></html>`;
}

export default function AuditorPortalPage() {
    const [periods, setPeriods] = useState<{ id: string; month: number; year: number }[]>([]);
    const [sel, setSel] = useState<string>('');
    const [data, setData] = useState<PackageData | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [openEntries, setOpenEntries] = useState<Set<string>>(new Set());

    useEffect(() => {
        fetch('/api/accounting/periods')
            .then((r) => r.ok ? r.json() : [])
            .then((rows: { id: string; month: number; year: number }[]) => {
                const sorted = [...rows].sort((a, b) => b.year - a.year || b.month - a.month);
                setPeriods(sorted);
                if (sorted[0]) setSel(`${sorted[0].month}-${sorted[0].year}`);
            });
    }, []);

    useEffect(() => {
        if (!sel) return;
        const [m, y] = sel.split('-').map(Number);
        setLoading(true);
        setError(null);
        fetch(`/api/auditor/package?month=${m}&year=${y}`)
            .then(async (r) => { if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Failed to compile package'); return r.json(); })
            .then(setData)
            .catch((e) => { setData(null); setError(e.message); })
            .finally(() => setLoading(false));
    }, [sel]);

    const downloadHtml = () => {
        if (!data) return;
        const blob = new Blob([buildStandaloneHtml(data)], { type: 'text/html' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `auditor-package-${MONTHS[data.meta.month - 1]}-${data.meta.year}.html`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const toggleEntry = (id: string) => setOpenEntries((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });

    return (
        <div>
            <div className="flex items-start justify-between mb-6">
                <div>
                    <div className="flex items-center gap-2 mb-1">
                        <ShieldCheck className="w-5 h-5" style={{ color: '#4141A2' }} />
                        <h1 className="section-header" style={{ margin: 0 }}>Auditor Portal</h1>
                        <span className="badge text-[10px]" style={{ background: '#F0EAF8', color: '#4141A2' }}>Read-only</span>
                    </div>
                    <p className="section-subtext">Compiled from posted journal entries and immutable audit trails — tie-outs, drill-downs, control evidence</p>
                </div>
                <div className="flex items-center gap-2">
                    <select className="form-select" style={{ width: 170 }} value={sel} onChange={(e) => setSel(e.target.value)}>
                        {periods.map((p) => <option key={p.id} value={`${p.month}-${p.year}`}>{MONTHS[p.month - 1]} {p.year}</option>)}
                    </select>
                    <button onClick={downloadHtml} disabled={!data} className="btn-primary">
                        <FileDown className="w-4 h-4" /> Download Package (HTML)
                    </button>
                </div>
            </div>

            {loading && (
                <div className="flex items-center justify-center py-16">
                    <div className="w-8 h-8 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: '#4141A2', borderTopColor: 'transparent' }} />
                </div>
            )}
            {error && !loading && (
                <div className="glass-card p-8 text-center"><p className="text-sm" style={{ color: '#FA4338' }}>{error}</p></div>
            )}

            {data && !loading && (
                <div className="flex flex-col gap-6">
                    {/* Meta + control trail */}
                    <div className="glass-card p-5">
                        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs" style={{ color: '#717684' }}>
                            <span>Status <strong style={{ color: data.meta.status === 'CLOSED' ? '#21944E' : '#4141A2' }}>{data.meta.status}</strong></span>
                            <span>Generated: <strong style={{ color: '#3F4450' }}>{data.meta.generatedBy ?? '—'}</strong>{data.meta.generatedAt ? ` · ${new Date(data.meta.generatedAt).toLocaleString()}` : ''}</span>
                            <span>Reviewed: <strong style={{ color: '#3F4450' }}>{data.meta.reviewedBy ?? '—'}</strong>{data.meta.reviewedAt ? ` · ${new Date(data.meta.reviewedAt).toLocaleString()}` : ''}</span>
                            <span>Locked: <strong style={{ color: '#3F4450' }}>{data.meta.lockedBy ?? '—'}</strong>{data.meta.lockedAt ? ` · ${new Date(data.meta.lockedAt).toLocaleString()}` : ''}</span>
                        </div>
                        <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mt-4">
                            {[
                                ['Capitalized', data.meta.totals.capitalized, '#21944E'],
                                ['Expensed', data.meta.totals.expensed, '#FA4338'],
                                ['Amortization', data.meta.totals.amortization, '#4141A2'],
                                ['Overhead Adj.', data.meta.totals.adjustment, '#D3A236'],
                                ['Loaded Payroll', data.meta.totals.fullyLoadedPayroll ?? 0, '#3F4450'],
                            ].map(([label, val, color]) => (
                                <div key={label as string}>
                                    <p className="text-[10px] uppercase tracking-wider" style={{ color: '#A4A9B6' }}>{label}</p>
                                    <p className="text-base font-bold" style={{ color: color as string }}>{fmt(val as number)}</p>
                                </div>
                            ))}
                        </div>
                    </div>

                    {/* Tie-outs */}
                    <div className="glass-card p-5">
                        <p className="text-sm font-semibold mb-3" style={{ color: '#3F4450' }}>Tie-Out Checks</p>
                        {data.tieouts.map((t) => (
                            <div key={t.id} className="flex items-start gap-3 py-2" style={{ borderBottom: '1px solid #F0F0F4' }}>
                                {t.pass
                                    ? <CheckCircle2 className="w-4 h-4 flex-shrink-0 mt-0.5" style={{ color: '#21944E' }} />
                                    : <XCircle className="w-4 h-4 flex-shrink-0 mt-0.5" style={{ color: '#FA4338' }} />}
                                <div className="flex-1 min-w-0">
                                    <p className="text-xs font-medium" style={{ color: '#3F4450' }}>{t.id} · {t.title}</p>
                                    <p className="text-[11px]" style={{ color: '#A4A9B6' }}>{t.note}</p>
                                </div>
                                <div className="text-right text-xs flex-shrink-0" style={{ color: '#717684' }}>
                                    <p>Expected {fmt(t.expected)} · Actual {fmt(t.actual)}</p>
                                    <p style={{ color: t.pass ? '#21944E' : '#FA4338', fontWeight: 700 }}>{t.pass ? 'PASS' : `REVIEW (Δ ${fmt(t.delta)})`}</p>
                                </div>
                            </div>
                        ))}
                    </div>

                    {/* Register with drill-down */}
                    <div className="glass-card p-5">
                        <p className="text-sm font-semibold mb-3" style={{ color: '#3F4450' }}>Journal-Entry Register ({data.register.length})</p>
                        {data.register.map((e) => (
                            <div key={e.id} style={{ borderBottom: '1px solid #F0F0F4' }}>
                                <button className="w-full flex items-center gap-2 py-2 text-left" onClick={() => toggleEntry(e.id)}>
                                    {openEntries.has(e.id) ? <ChevronDown className="w-3.5 h-3.5" style={{ color: '#A4A9B6' }} /> : <ChevronRight className="w-3.5 h-3.5" style={{ color: '#A4A9B6' }} />}
                                    <span className="badge text-[10px]" style={{ background: '#F6F6F9', color: '#3F4450' }}>{e.entryType}</span>
                                    <span className="text-xs flex-1 truncate" style={{ color: '#3F4450' }}>{e.project ?? 'Period level'} — {e.description}</span>
                                    <span className="text-xs" style={{ color: '#A4A9B6' }}>{e.trailCount} trail{e.trailCount === 1 ? '' : 's'}</span>
                                    <span className="text-xs font-bold" style={{ color: '#3F4450' }}>{fmt(e.amount)}</span>
                                </button>
                                {openEntries.has(e.id) && (
                                    <div className="pb-3 pl-6">
                                        <p className="text-[11px] mb-1" style={{ color: '#717684' }}>Dr {e.debitAccount} / Cr {e.creditAccount}{e.createdBy ? ` · posted by ${e.createdBy}` : ''} · trails sum to {fmt(e.trailSum)}</p>
                                        {e.trails.length > 0 && (
                                            <table className="w-full text-xs">
                                                <thead><tr style={{ color: '#A4A9B6', textAlign: 'left' }}><th className="py-1">Ticket</th><th>Type</th><th>SP</th><th>Developer</th><th>Summary</th><th style={{ textAlign: 'right' }}>Allocated</th></tr></thead>
                                                <tbody>
                                                    {e.trails.map((t, i) => (
                                                        <tr key={i} style={{ borderTop: '1px solid #F6F6F9' }}>
                                                            <td className="py-1" style={{ color: '#4141A2', fontFamily: 'monospace' }}>{t.ticketId}</td>
                                                            <td style={{ color: '#717684' }}>{t.issueType}</td>
                                                            <td style={{ color: '#717684' }}>{t.storyPoints}</td>
                                                            <td style={{ color: '#3F4450' }}>{t.developerName}</td>
                                                            <td className="truncate" style={{ color: '#717684', maxWidth: 280 }}>{t.summary}</td>
                                                            <td style={{ textAlign: 'right', color: '#3F4450' }}>{fmt(t.allocatedAmount)}</td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        )}
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>

                    {/* Bridge */}
                    <div className="glass-card p-5">
                        <p className="text-sm font-semibold mb-3" style={{ color: '#3F4450' }}>Payroll → Capitalization / Expense Bridge</p>
                        <table className="w-full text-xs">
                            <thead><tr style={{ color: '#A4A9B6', textAlign: 'left' }}><th className="py-1">Developer</th><th style={{ textAlign: 'right' }}>Capitalized</th><th style={{ textAlign: 'right' }}>Expensed</th><th style={{ textAlign: 'right' }}>Total Allocated</th></tr></thead>
                            <tbody>
                                {data.bridge.map((b) => (
                                    <tr key={b.developer} style={{ borderTop: '1px solid #F6F6F9' }}>
                                        <td className="py-1.5" style={{ color: '#3F4450' }}>{b.developer}</td>
                                        <td style={{ textAlign: 'right', color: '#21944E' }}>{fmt(b.capitalized)}</td>
                                        <td style={{ textAlign: 'right', color: '#FA4338' }}>{fmt(b.expensed)}</td>
                                        <td style={{ textAlign: 'right', color: '#3F4450', fontWeight: 600 }}>{fmt(b.total)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}
        </div>
    );
}
