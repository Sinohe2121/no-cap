'use client';

import { useEffect, useState, useRef, useCallback } from 'react';
import Link from 'next/link';
import { ArrowLeft, FileSpreadsheet, Upload } from 'lucide-react';
import PayrollImportModal from '@/components/import/PayrollImportModal';

interface Developer {
    id: string;
    name: string;
    email: string;
    role: string;
}

interface PayrollImportRef {
    id: string;
    label: string;
    payDate: string;
    year: number;
}

interface RegisterData {
    developers: Developer[];
    payrollImports: PayrollImportRef[];
    salaryMap: Record<string, Record<string, number>>;
    importTotals: Record<string, number>;
    devTotals: Record<string, number>;
    grandTotal: number;
    yearLabel: string;
}

function formatCurrency(amount: number) {
    if (amount === 0) return '';
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0 }).format(amount);
}

function formatCurrencyAlways(amount: number) {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0 }).format(amount);
}

const roleMap: Record<string, string> = {
    ENG: 'Engineering',
    PRODUCT: 'Product',
    DESIGN: 'Design',
    QA: 'QA',
};

// Frozen-pane geometry: Name + Team stay pinned while month columns scroll.
const NAME_COL_WIDTH = 200;
const TEAM_COL_WIDTH = 140;
const frozenEdge = { boxShadow: 'inset -1px 0 0 #E2E4E9' };

export default function PayrollRegisterPage() {

    const [data, setData] = useState<RegisterData | null>(null);
    const [loading, setLoading] = useState(true);
    const [showImport, setShowImport] = useState(false);

    const loadData = useCallback(() => {
        setLoading(true);
        fetch('/api/payroll-register')
            .then((res) => res.ok ? res.json() : null)
            .then(setData)
            .finally(() => setLoading(false));
    }, []);

    useEffect(() => { loadData(); }, [loadData]);

    // Months render oldest → newest; start scrolled to the latest month.
    const tableScrollRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const el = tableScrollRef.current;
        if (el) el.scrollLeft = el.scrollWidth;
    }, [data]);

    if (loading) {
        return (
            <div className="flex items-center justify-center h-[60vh]">
                <div className="w-8 h-8 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: 'var(--envoy-red)', borderTopColor: 'transparent' }} />
            </div>
        );
    }

    if (!data || data.payrollImports.length === 0) {
        return (
            <div>
                <div className="mb-4">
                    <Link href="/developers" className="inline-flex items-center gap-1.5 text-xs font-semibold hover:underline transition-all hover:-translate-x-0.5" style={{ color: '#4141A2' }}>
                        <ArrowLeft className="w-3.5 h-3.5" /> Back to FTE & Payroll
                    </Link>
                </div>
                <div className="glass-card p-12 text-center">
                    <FileSpreadsheet className="w-12 h-12 mx-auto mb-4" style={{ color: '#A4A9B6' }} />
                    <h2 className="text-lg font-semibold mb-2" style={{ color: '#3F4450' }}>No Payroll Data</h2>
                    <p className="text-sm mb-6" style={{ color: '#A4A9B6' }}>Import your first payroll period to populate the register.</p>
                    <button onClick={() => setShowImport(true)} className="btn-primary">
                        <Upload className="w-4 h-4" /> Import Payroll Period
                    </button>
                </div>

                {showImport && <PayrollImportModal onClose={() => setShowImport(false)} onImported={loadData} />}
            </div>
        );
    }

    const { developers, payrollImports, salaryMap, importTotals, devTotals, grandTotal, yearLabel } = data;

    return (
        <div>
            <div className="mb-4">
                <Link href="/developers" className="inline-flex items-center gap-1.5 text-xs font-semibold hover:underline transition-all hover:-translate-x-0.5" style={{ color: '#4141A2' }}>
                    <ArrowLeft className="w-3.5 h-3.5" /> Back to FTE & Payroll
                </Link>
            </div>

            <div className="flex items-center justify-between mb-8">
                <div>
                    <h1 className="section-header">Payroll Register</h1>
                    <p className="section-subtext">Total cost (salary + fringe + SBC) by pay period across all developers</p>
                </div>
                <div className="flex items-center gap-3">
                    <div className="flex items-center gap-2 text-xs" style={{ color: '#A4A9B6' }}>
                        <FileSpreadsheet className="w-4 h-4" />
                        <span>{payrollImports.length} pay periods · {developers.length} developers</span>
                    </div>
                    <button onClick={() => setShowImport(true)} className="btn-primary text-xs">
                        <Upload className="w-4 h-4" /> Import Payroll Period
                    </button>
                </div>
            </div>

            <div className="glass-card overflow-x-auto" ref={tableScrollRef}>
                <table className="w-full border-collapse text-sm" style={{ minWidth: 800 }}>
                    <thead>
                        {/* Pay date header row */}
                        <tr style={{ borderBottom: '1px solid #E2E4E9' }}>
                            <th className="sticky left-0 z-10 px-4 py-3 text-left" style={{ background: '#FFFFFF', minWidth: NAME_COL_WIDTH, width: NAME_COL_WIDTH }}></th>
                            <th className="sticky z-10 px-3 py-3 text-left" style={{ left: NAME_COL_WIDTH, background: '#FFFFFF', minWidth: TEAM_COL_WIDTH, width: TEAM_COL_WIDTH, ...frozenEdge }}></th>
                            {payrollImports.map((imp) => (
                                <th
                                    key={imp.id}
                                    className="px-4 py-3 text-right whitespace-nowrap"
                                    style={{ minWidth: 100 }}
                                >
                                    <Link
                                        href={`/developers/payroll-register/${imp.id}`}
                                        className="font-semibold transition-colors hover:underline"
                                        style={{ color: '#4141A2', fontSize: 12 }}
                                    >
                                        {imp.label}
                                    </Link>
                                </th>
                            ))}
                            <th className="px-4 py-3 text-right font-bold whitespace-nowrap" style={{ color: '#3F4450', fontSize: 12, minWidth: 110 }}>
                                {yearLabel}
                            </th>
                        </tr>
                        {/* Column labels */}
                        <tr style={{ borderBottom: '2px solid #E2E4E9' }}>
                            <th className="sticky left-0 z-10 px-4 py-2 text-left text-[10px] font-semibold uppercase tracking-wider" style={{ color: '#A4A9B6', background: '#FFFFFF' }}>Name</th>
                            <th className="sticky z-10 px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-wider" style={{ left: NAME_COL_WIDTH, color: '#A4A9B6', background: '#FFFFFF', ...frozenEdge }}>Team</th>
                            {payrollImports.map((imp) => (
                                <th key={imp.id} className="px-4 py-2" />
                            ))}
                            <th className="px-4 py-2" />
                        </tr>
                    </thead>
                    <tbody>
                        {developers.map((dev) => (
                            <tr key={dev.id} className="transition-colors" style={{ borderBottom: '1px solid #E2E4E9', background: '#FFFFFF' }}
                                onMouseEnter={(e) => (e.currentTarget.style.background = '#F6F6F9')}
                                onMouseLeave={(e) => (e.currentTarget.style.background = '#FFFFFF')}
                            >
                                <td className="sticky left-0 z-10 px-4 py-3 font-medium whitespace-nowrap" style={{ color: '#3F4450', background: 'inherit' }}>
                                    {dev.name}
                                </td>
                                <td className="sticky z-10 px-3 py-3 whitespace-nowrap" style={{ left: NAME_COL_WIDTH, color: '#717684', background: 'inherit', ...frozenEdge }}>
                                    {roleMap[dev.role] || dev.role}
                                </td>
                                {payrollImports.map((imp) => {
                                    const val = salaryMap[dev.id]?.[imp.id] || 0;
                                    return (
                                        <td key={imp.id} className="px-4 py-3 text-right tabular-nums" style={{ color: val > 0 ? '#3F4450' : '#A4A9B6' }}>
                                            {formatCurrency(val)}
                                        </td>
                                    );
                                })}
                                <td className="px-4 py-3 text-right font-semibold tabular-nums" style={{ color: '#3F4450' }}>
                                    {formatCurrencyAlways(devTotals[dev.id] || 0)}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                    <tfoot>
                        <tr style={{ borderTop: '2px solid #E2E4E9' }}>
                            <td className="sticky left-0 z-10 px-4 py-3 font-bold" style={{ color: '#3F4450', background: '#FFFFFF' }}>Total</td>
                            <td className="sticky z-10" style={{ left: NAME_COL_WIDTH, background: '#FFFFFF', ...frozenEdge }}></td>
                            {payrollImports.map((imp) => (
                                <td key={imp.id} className="px-4 py-3 text-right font-bold tabular-nums" style={{ color: '#3F4450' }}>
                                    {formatCurrencyAlways(importTotals[imp.id] || 0)}
                                </td>
                            ))}
                            <td className="px-4 py-3 text-right font-bold tabular-nums" style={{ color: '#FA4338' }}>
                                {formatCurrencyAlways(grandTotal)}
                            </td>
                        </tr>
                    </tfoot>
                </table>
            </div>

            {showImport && <PayrollImportModal onClose={() => setShowImport(false)} onImported={loadData} />}
        </div>
    );
}
