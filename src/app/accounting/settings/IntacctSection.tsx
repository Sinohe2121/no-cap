'use client';

import { useEffect, useState } from 'react';
import { Landmark, Loader2, CheckCircle } from 'lucide-react';

/**
 * Sage Intacct GL export configuration: journal symbol, default location /
 * department dimensions, and the mapping from the close engine's internal
 * account names to Intacct account numbers. The per-period export (journal
 * entries page) refuses to produce a file while any used account is unmapped.
 */
export default function IntacctSection() {
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [journalSymbol, setJournalSymbol] = useState('GJ');
    const [locationId, setLocationId] = useState('');
    const [deptId, setDeptId] = useState('');
    const [accounts, setAccounts] = useState<string[]>([]);
    const [accountMap, setAccountMap] = useState<Record<string, string>>({});

    useEffect(() => {
        fetch('/api/integrations/intacct-config')
            .then((r) => r.json())
            .then((d) => {
                setJournalSymbol(d.journalSymbol || 'GJ');
                setLocationId(d.locationId || '');
                setDeptId(d.deptId || '');
                setAccounts(d.accounts || []);
                setAccountMap(d.accountMap || {});
            })
            .catch(() => {})
            .finally(() => setLoading(false));
    }, []);

    const save = async () => {
        setSaving(true);
        setSaved(false);
        try {
            const res = await fetch('/api/integrations/intacct-config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ journalSymbol, locationId, deptId, accountMap }),
            });
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                alert(`Failed to save: ${body?.error || res.statusText}`);
                return;
            }
            setSaved(true);
            setTimeout(() => setSaved(false), 2000);
        } finally {
            setSaving(false);
        }
    };

    const mappedCount = accounts.filter((a) => (accountMap[a] || '').trim()).length;

    return (
        <div className="glass-card p-6 mt-8">
            <div className="flex items-center justify-between mb-6">
                <div className="flex items-center gap-3">
                    <div className="w-12 h-12 rounded-xl flex items-center justify-center" style={{ background: '#EBF5EF' }}>
                        <Landmark className="w-6 h-6" style={{ color: '#21944E' }} />
                    </div>
                    <div>
                        <h2 className="text-sm font-black uppercase tracking-wider" style={{ color: '#3F4450' }}>Sage Intacct GL Export</h2>
                        <p className="text-xs" style={{ color: '#A4A9B6' }}>Map internal accounts to Intacct account numbers — the per-period export on Journal Entries uses this</p>
                    </div>
                </div>
                <button onClick={save} disabled={saving || loading} className="btn-primary">
                    {saved ? <><CheckCircle className="w-4 h-4" /> Saved</> : saving ? <><Loader2 className="w-4 h-4 animate-spin" /> Saving…</> : 'Save Mapping'}
                </button>
            </div>

            {loading ? (
                <div className="flex items-center justify-center py-8">
                    <Loader2 className="w-6 h-6 animate-spin" style={{ color: '#A4A9B6' }} />
                </div>
            ) : (
                <>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-5">
                        <div>
                            <label className="form-label">Journal Symbol</label>
                            <input className="form-input" placeholder="GJ" value={journalSymbol} onChange={(e) => setJournalSymbol(e.target.value)} />
                            <p className="text-[10px] mt-1" style={{ color: '#A4A9B6' }}>The Intacct journal these entries post to (e.g. GJ)</p>
                        </div>
                        <div>
                            <label className="form-label">Location ID <span className="font-normal" style={{ color: '#A4A9B6' }}>(optional)</span></label>
                            <input className="form-input" placeholder="100" value={locationId} onChange={(e) => setLocationId(e.target.value)} />
                        </div>
                        <div>
                            <label className="form-label">Department ID <span className="font-normal" style={{ color: '#A4A9B6' }}>(optional)</span></label>
                            <input className="form-input" placeholder="ENG" value={deptId} onChange={(e) => setDeptId(e.target.value)} />
                        </div>
                    </div>

                    <div className="rounded-xl p-3 mb-4" style={{ background: mappedCount === accounts.length ? '#EBF5EF' : '#FFF8EE', border: `1px solid ${mappedCount === accounts.length ? 'rgba(33,148,78,0.2)' : 'rgba(200,100,32,0.25)'}` }}>
                        <p className="text-xs" style={{ color: '#717684' }}>
                            <strong style={{ color: '#3F4450' }}>{mappedCount}/{accounts.length}</strong> accounts mapped. Export is blocked while any account used in a period&apos;s entries is unmapped.
                        </p>
                    </div>

                    <div className="rounded-xl border overflow-hidden" style={{ borderColor: '#E2E4E9' }}>
                        <table className="w-full text-xs">
                            <thead>
                                <tr style={{ background: '#F6F6F9', borderBottom: '2px solid #E2E4E9' }}>
                                    <th className="px-3 py-2.5 text-left" style={{ color: '#A4A9B6' }}>INTERNAL ACCOUNT</th>
                                    <th className="px-3 py-2.5 text-left" style={{ color: '#A4A9B6' }}>INTACCT ACCT_NO</th>
                                </tr>
                            </thead>
                            <tbody>
                                {accounts.map((name) => (
                                    <tr key={name} style={{ borderBottom: '1px solid #E2E4E9' }}>
                                        <td className="px-3 py-2.5" style={{ color: '#3F4450' }}>{name}</td>
                                        <td className="px-3 py-2">
                                            <input
                                                className="form-input"
                                                style={{ maxWidth: 200 }}
                                                placeholder="e.g. 1810"
                                                value={accountMap[name] || ''}
                                                onChange={(e) => setAccountMap((prev) => ({ ...prev, [name]: e.target.value }))}
                                            />
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </>
            )}
        </div>
    );
}
