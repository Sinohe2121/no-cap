'use client';

import { useState, useRef } from 'react';
import { Upload, X, Check, AlertCircle, ChevronLeft, ChevronRight, UserPlus, RefreshCw } from 'lucide-react';
import { formatPeriodLabel } from '@/lib/periodLabel';

const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];

function parseCSV(text: string): Record<string, string>[] {
    const lines = text.trim().split('\n');
    if (lines.length < 2) return [];

    // RFC 4180-aware field splitter: handles quoted fields with commas inside
    function splitCSVLine(line: string): string[] {
        const fields: string[] = [];
        let current = '';
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (inQuotes) {
                if (ch === '"' && line[i + 1] === '"') { current += '"'; i++; }
                else if (ch === '"') { inQuotes = false; }
                else { current += ch; }
            } else {
                if (ch === '"') { inQuotes = true; }
                else if (ch === ',') { fields.push(current.trim()); current = ''; }
                else { current += ch; }
            }
        }
        fields.push(current.trim());
        return fields;
    }

    const headers = splitCSVLine(lines[0]).map(h => h.toLowerCase().replace(/['"]/g, ''));
    return lines.slice(1).filter(l => l.trim()).map(line => {
        const values = splitCSVLine(line);
        const row: Record<string, string> = {};
        headers.forEach((h, i) => { row[h] = (values[i] || '').replace(/^['"]|['"]$/g, ''); });
        return row;
    });
}

interface PayrollImportModalProps {
    onClose: () => void;
    /** Called after a successful (or attempted) import so the parent can refresh its data. */
    onImported: () => void;
}

/**
 * Three-step payroll CSV import flow: pick a pay period, upload the CSV,
 * review any developers not yet in the roster. Mount it conditionally —
 * state resets on each mount.
 */
export default function PayrollImportModal({ onClose, onImported }: PayrollImportModalProps) {
    const [importStep, setImportStep] = useState<1 | 2 | 3>(1);
    const [selectedPeriod, setSelectedPeriod] = useState<{ label: string; payDate: string } | null>(null);
    const [csvFile, setCsvFile] = useState<File | null>(null);
    const [importing, setImporting] = useState(false);
    const [importResult, setImportResult] = useState<{ imported: number; skipped: number; errors: string[] } | null>(null);
    const [jiraSync, setJiraSync] = useState<{ status: 'syncing' | 'done' | 'error'; message: string } | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);

    // Year + month picker state
    const [pickerYear, setPickerYear] = useState(new Date().getFullYear());
    const [pickerMonth, setPickerMonth] = useState<number | ''>('');

    // Unmatched developer state
    const [parsedRows, setParsedRows] = useState<{ name: string; email: string; grossSalary: string; sbcAmount: string }[]>([]);
    const [unmatchedDevs, setUnmatchedDevs] = useState<{ name: string; email: string }[]>([]);
    const [selectedUnmatched, setSelectedUnmatched] = useState<Set<string>>(new Set());
    const [creatingDevs, setCreatingDevs] = useState(false);

    const confirmPeriod = () => {
        if (pickerMonth === '') return;
        const monthIdx = Number(pickerMonth);
        const label = formatPeriodLabel(monthIdx + 1, pickerYear);
        const lastDay = new Date(pickerYear, monthIdx + 1, 0);
        const payDate = lastDay.toISOString().split('T')[0];
        setSelectedPeriod({ label, payDate });
        setImportStep(2);
    };

    const stripCurrency = (v: string) => (v || '').replace(/[\$,\s]/g, '');

    const normalizeCsvRows = (text: string) => {
        const parsed = parseCSV(text);
        return parsed.map(row => ({
            name: row['name'] || row['user name'] || row['username'] || row['developer'] || '',
            email: (row['email'] || row['work email'] || row['identifying email'] || row['user email'] || row['workemail'] || '').trim().toLowerCase(),
            grossSalary: stripCurrency(row['salary'] || row['gross salary'] || row['employee gross pay'] || row['amount'] || row['grosssalary'] || row['pay'] || '0'),
            sbcAmount: stripCurrency(row['sbc'] || row['stock based compensation'] || row['stock comp'] || row['sbc expense'] || '0'),
        }));
    };

    const handleCheckAndImport = async () => {
        if (!selectedPeriod || !csvFile) return;
        setImporting(true);
        try {
            const text = await csvFile.text();
            const rows = normalizeCsvRows(text);
            setParsedRows(rows);

            // Get all existing developer emails
            const devRes = await fetch('/api/developers');
            const devData = await devRes.json();
            const existingEmails = new Set<string>(
                (devData.developers || devData || []).map((d: any) => (d.email || '').toLowerCase())
            );

            // Find unmatched
            const seen = new Set<string>();
            const unmatched: { name: string; email: string }[] = [];
            for (const row of rows) {
                if (row.email && !existingEmails.has(row.email) && !seen.has(row.email)) {
                    unmatched.push({ name: row.name, email: row.email });
                    seen.add(row.email);
                }
            }

            if (unmatched.length > 0) {
                // Show Step 3 — let user choose which to add
                setUnmatchedDevs(unmatched);
                setSelectedUnmatched(new Set(unmatched.map(d => d.email))); // select all by default
                setImportStep(3);
                setImporting(false);
            } else {
                // No unmatched — go straight to import
                await doImport(rows);
            }
        } catch {
            setImportResult({ imported: 0, skipped: 0, errors: ['Import failed unexpectedly'] });
            setImporting(false);
        }
    };

    const handleCreateAndImport = async () => {
        setCreatingDevs(true);
        try {
            // Create selected unmatched developers
            if (selectedUnmatched.size > 0) {
                const devsToCreate = unmatchedDevs.filter(d => selectedUnmatched.has(d.email));
                await fetch('/api/developers/bulk-create', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ developers: devsToCreate }),
                });
            }
            // Now import payroll
            await doImport(parsedRows);
        } catch {
            setImportResult({ imported: 0, skipped: 0, errors: ['Failed to create developers'] });
        } finally {
            setCreatingDevs(false);
        }
    };

    const doImport = async (rows: { name: string; email: string; grossSalary: string; sbcAmount: string }[]) => {
        setImporting(true);
        try {
            const res = await fetch('/api/payroll-register/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    label: selectedPeriod!.label,
                    payDate: selectedPeriod!.payDate,
                    rows,
                }),
            });
            const result = await res.json();
            setImportResult({
                imported: result.imported ?? 0,
                skipped: result.skipped ?? 0,
                errors: result.errors ?? (result.error ? [result.error] : []),
            });
            onImported();
            if ((result.imported ?? 0) > 0) void syncJiraUserIds();
        } catch {
            setImportResult({ imported: 0, skipped: 0, errors: ['Import failed unexpectedly'] });
        } finally {
            setImporting(false);
        }
    };

    // Best-effort follow-up: the import can add developers to the roster, so
    // resolve Jira account IDs for anyone missing one. Never blocks or fails
    // the import itself; skips silently when Jira isn't configured.
    const syncJiraUserIds = async () => {
        setJiraSync({ status: 'syncing', message: 'Syncing Jira user IDs…' });
        try {
            const r = await fetch('/api/integrations/jira/sync-users', { method: 'POST' });
            const d = await r.json();
            if (d.error) {
                if (d.configRequired || /not configured/i.test(d.error)) { setJiraSync(null); return; }
                setJiraSync({ status: 'error', message: `Jira user ID sync failed: ${d.error}` });
            } else {
                setJiraSync({ status: 'done', message: `Matched ${d.matched} of ${d.total} developers to Jira accounts (${d.unmatched} unmatched)` });
            }
        } catch {
            setJiraSync({ status: 'error', message: 'Jira user ID sync failed' });
        }
    };

    const toggleUnmatched = (email: string) => {
        setSelectedUnmatched(prev => {
            const next = new Set(prev);
            if (next.has(email)) next.delete(email); else next.add(email);
            return next;
        });
    };

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center"
            style={{ background: 'rgba(0,0,0,0.35)', backdropFilter: 'blur(4px)' }}
            onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
        >
            <div className="glass-card w-full max-w-lg mx-4 p-6" style={{ boxShadow: '0 20px 60px rgba(0,0,0,0.15)' }}>
                <div className="flex items-center justify-between mb-6">
                    <h2 className="text-base font-bold" style={{ color: '#3F4450' }}>
                        {importResult ? 'Import Complete' : importStep === 1 ? 'Select Pay Period' : importStep === 3 ? 'New Developers Found' : 'Upload CSV'}
                    </h2>
                    <button onClick={onClose} className="btn-ghost" style={{ padding: '4px' }}>
                        <X className="w-4 h-4" />
                    </button>
                </div>

                {/* Result view */}
                {importResult ? (
                    <div>
                        <div className="flex items-center gap-3 mb-4 p-4 rounded-xl" style={{ background: importResult.imported > 0 ? '#EBF5EF' : '#FFF5F5' }}>
                            {importResult.imported > 0 ? (
                                <Check className="w-5 h-5" style={{ color: '#21944E' }} />
                            ) : (
                                <AlertCircle className="w-5 h-5" style={{ color: '#FA4338' }} />
                            )}
                            <div>
                                <p className="text-sm font-semibold" style={{ color: '#3F4450' }}>
                                    {importResult.imported} entries imported, {importResult.skipped} skipped
                                </p>
                            </div>
                        </div>
                        {importResult.errors.length > 0 && (
                            <div className="mb-4 space-y-1">
                                {importResult.errors.map((err, i) => (
                                    <p key={i} className="text-xs" style={{ color: '#FA4338' }}>{err}</p>
                                ))}
                            </div>
                        )}
                        {jiraSync && (
                            <div className="flex items-center gap-2 mb-4 p-3 rounded-lg" style={{
                                background: jiraSync.status === 'error' ? '#FFF5F5' : jiraSync.status === 'done' ? '#EBF5EF' : '#F6F6F9',
                            }}>
                                {jiraSync.status === 'syncing'
                                    ? <RefreshCw className="w-4 h-4 flex-shrink-0 animate-spin" style={{ color: '#717684' }} />
                                    : jiraSync.status === 'done'
                                        ? <Check className="w-4 h-4 flex-shrink-0" style={{ color: '#21944E' }} />
                                        : <AlertCircle className="w-4 h-4 flex-shrink-0" style={{ color: '#FA4338' }} />}
                                <span className="text-xs font-medium" style={{
                                    color: jiraSync.status === 'error' ? '#FA4338' : jiraSync.status === 'done' ? '#21944E' : '#717684',
                                }}>
                                    {jiraSync.message}
                                </span>
                            </div>
                        )}
                        <button onClick={onClose} className="btn-primary w-full">Done</button>
                    </div>
                ) : importStep === 1 ? (
                    /* Step 1: Select period — year chevrons + month dropdown */
                    <div>
                        <p className="text-sm mb-6" style={{ color: '#717684' }}>What pay period is this for?</p>

                        {/* Year Selector */}
                        <div className="flex items-center justify-center gap-4 mb-6">
                            <button
                                onClick={() => setPickerYear(y => y - 1)}
                                className="w-9 h-9 rounded-lg border flex items-center justify-center transition-all hover:bg-gray-50 active:scale-95"
                                style={{ borderColor: '#E2E4E9', color: '#3F4450' }}
                            >
                                <ChevronLeft className="w-4 h-4" />
                            </button>
                            <span className="text-lg font-bold tabular-nums" style={{ color: '#3F4450', minWidth: 60, textAlign: 'center' }}>
                                {pickerYear}
                            </span>
                            <button
                                onClick={() => setPickerYear(y => y + 1)}
                                className="w-9 h-9 rounded-lg border flex items-center justify-center transition-all hover:bg-gray-50 active:scale-95"
                                style={{ borderColor: '#E2E4E9', color: '#3F4450' }}
                            >
                                <ChevronRight className="w-4 h-4" />
                            </button>
                        </div>

                        {/* Month Dropdown */}
                        <select
                            value={pickerMonth}
                            onChange={(e) => setPickerMonth(e.target.value === '' ? '' : Number(e.target.value))}
                            className="form-input w-full mb-6 text-sm"
                            style={{ color: pickerMonth === '' ? '#A4A9B6' : '#3F4450' }}
                        >
                            <option value="">Select a month</option>
                            {MONTH_NAMES.map((m, i) => (
                                <option key={i} value={i}>{m}</option>
                            ))}
                        </select>

                        <button
                            onClick={confirmPeriod}
                            className="btn-primary w-full"
                            disabled={pickerMonth === ''}
                            style={{ opacity: pickerMonth !== '' ? 1 : 0.5 }}
                        >
                            Continue
                        </button>
                    </div>
                ) : importStep === 2 ? (
                    /* Step 2: Upload CSV */
                    <div>
                        <p className="text-sm mb-1" style={{ color: '#717684' }}>
                            Importing for: <strong style={{ color: '#4141A2' }}>{selectedPeriod?.label}</strong>
                        </p>
                        <p className="text-xs mb-4" style={{ color: '#A4A9B6' }}>
                            Upload a CSV with columns: <strong>name</strong>, <strong>work email</strong>, <strong>employee gross pay</strong>, <strong>sbc</strong>
                        </p>

                        <div
                            className="rounded-xl p-8 text-center border-2 border-dashed mb-6 transition-colors cursor-pointer"
                            style={{
                                borderColor: csvFile ? '#21944E' : '#E2E4E9',
                                background: csvFile ? '#EBF5EF' : '#F6F6F9',
                            }}
                            onClick={() => fileInputRef.current?.click()}
                        >
                            <input
                                ref={fileInputRef}
                                type="file"
                                accept=".csv"
                                className="hidden"
                                onChange={(e) => setCsvFile(e.target.files?.[0] || null)}
                            />
                            {csvFile ? (
                                <div>
                                    <Check className="w-6 h-6 mx-auto mb-2" style={{ color: '#21944E' }} />
                                    <p className="text-sm font-semibold" style={{ color: '#3F4450' }}>{csvFile.name}</p>
                                    <p className="text-xs" style={{ color: '#A4A9B6' }}>{(csvFile.size / 1024).toFixed(1)} KB</p>
                                </div>
                            ) : (
                                <div>
                                    <Upload className="w-6 h-6 mx-auto mb-2" style={{ color: '#A4A9B6' }} />
                                    <p className="text-sm font-medium" style={{ color: '#717684' }}>Click to select CSV file</p>
                                </div>
                            )}
                        </div>

                        <div className="flex items-center gap-3">
                            <button onClick={() => setImportStep(1)} className="btn-ghost flex-1">Back</button>
                            <button
                                onClick={handleCheckAndImport}
                                className="btn-primary flex-1"
                                disabled={!csvFile || importing}
                                style={{ opacity: csvFile && !importing ? 1 : 0.5 }}
                            >
                                {importing ? 'Checking…' : 'Import'}
                            </button>
                        </div>
                    </div>
                ) : importStep === 3 ? (
                    /* Step 3: Review unmatched developers */
                    <div>
                        <div className="flex items-center gap-2 mb-2 p-3 rounded-lg" style={{ background: '#FFF8E6' }}>
                            <UserPlus className="w-4 h-4 flex-shrink-0" style={{ color: '#B8860B' }} />
                            <p className="text-xs font-medium" style={{ color: '#8B6914' }}>
                                {unmatchedDevs.length} developer{unmatchedDevs.length > 1 ? 's' : ''} in the CSV {unmatchedDevs.length > 1 ? 'are' : 'is'} not in the roster yet.
                            </p>
                        </div>
                        <p className="text-xs mb-4" style={{ color: '#717684' }}>
                            Select which ones to add as new developers, then continue with the import.
                        </p>

                        {/* Select all / none */}
                        <div className="flex items-center justify-between mb-2">
                            <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold" style={{ color: '#3F4450' }}>
                                <input
                                    type="checkbox"
                                    checked={selectedUnmatched.size === unmatchedDevs.length}
                                    onChange={() => {
                                        if (selectedUnmatched.size === unmatchedDevs.length) {
                                            setSelectedUnmatched(new Set());
                                        } else {
                                            setSelectedUnmatched(new Set(unmatchedDevs.map(d => d.email)));
                                        }
                                    }}
                                />
                                Select All
                            </label>
                            <span className="text-[10px]" style={{ color: '#A4A9B6' }}>
                                {selectedUnmatched.size} of {unmatchedDevs.length} selected
                            </span>
                        </div>

                        <div className="max-h-[250px] overflow-y-auto border rounded-lg mb-6" style={{ borderColor: '#E2E4E9' }}>
                            {unmatchedDevs.map((dev) => (
                                <label
                                    key={dev.email}
                                    className="flex items-center gap-3 px-4 py-3 cursor-pointer transition-colors"
                                    style={{
                                        borderBottom: '1px solid #F0F1F3',
                                        background: selectedUnmatched.has(dev.email) ? '#F8F9FA' : 'transparent',
                                    }}
                                >
                                    <input
                                        type="checkbox"
                                        checked={selectedUnmatched.has(dev.email)}
                                        onChange={() => toggleUnmatched(dev.email)}
                                    />
                                    <div className="flex-1 min-w-0">
                                        <p className="text-sm font-medium truncate" style={{ color: '#3F4450' }}>{dev.name}</p>
                                        <p className="text-xs truncate" style={{ color: '#A4A9B6' }}>{dev.email}</p>
                                    </div>
                                </label>
                            ))}
                        </div>

                        <div className="flex items-center gap-3">
                            <button onClick={() => setImportStep(2)} className="btn-ghost flex-1">Back</button>
                            <button
                                onClick={handleCreateAndImport}
                                className="btn-primary flex-1"
                                disabled={creatingDevs || importing}
                                style={{ opacity: !creatingDevs && !importing ? 1 : 0.5 }}
                            >
                                {creatingDevs ? 'Creating…' : importing ? 'Importing…' : selectedUnmatched.size > 0 ? `Add ${selectedUnmatched.size} & Import` : 'Skip & Import'}
                            </button>
                        </div>
                    </div>
                ) : null}
            </div>
        </div>
    );
}
