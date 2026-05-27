export const dynamic = "force-dynamic";
import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import prisma from '@/lib/prisma';
import { CreateProjectSchema, UpdateProjectSchema, formatZodError } from '@/lib/validations';
import { invalidatePeriodCostsCache } from '@/lib/calculationsCache';
import { ENTRY_TYPES } from '@/lib/constants';

export async function GET() {
    try {
        // ── Fiscal-year window for YTD scoping ──
        // Periods are stored as (month, year) on AccountingPeriod. We derive a
        // [start, end] (month, year) range from the configured fiscal-year start
        // month, then test each posted JE's period against it.
        const fyConfig = await prisma.globalConfig.findUnique({ where: { key: 'FISCAL_YEAR_START_MONTH' } });
        const fyStartMonth = (() => {
            const raw = fyConfig ? parseInt(fyConfig.value, 10) : 1;
            return Number.isFinite(raw) ? Math.min(12, Math.max(1, raw)) : 1;
        })();
        const today = new Date();
        const todayMonth = today.getMonth() + 1;
        const todayYear = today.getFullYear();
        const fyStartYear = todayMonth >= fyStartMonth ? todayYear : todayYear - 1;
        const fyEndMonth = fyStartMonth === 1 ? 12 : fyStartMonth - 1;
        const fyEndYear = fyStartMonth === 1 ? fyStartYear : fyStartYear + 1;
        const fyStartIdx = fyStartYear * 12 + (fyStartMonth - 1);
        const fyEndIdx = fyEndYear * 12 + (fyEndMonth - 1);
        const inFiscalYear = (m: number, y: number) => {
            const idx = y * 12 + (m - 1);
            return idx >= fyStartIdx && idx <= fyEndIdx;
        };

        const trackedEntryTypes = [
            ENTRY_TYPES.CAPITALIZATION,
            ENTRY_TYPES.EXPENSE_BUG,
            ENTRY_TYPES.EXPENSE_TASK,
            ENTRY_TYPES.AMORTIZATION,
        ];

        const [projects, ticketStats, journalStats, periods] = await Promise.all([
            prisma.project.findMany({
                select: {
                    id: true,
                    name: true,
                    description: true,
                    epicKey: true,
                    status: true,
                    isCapitalizable: true,
                    isQRE: true,
                    amortizationMonths: true,
                    accumulatedCost: true,
                    startingBalance: true,
                    startingAmortization: true,
                    startDate: true,
                    launchDate: true,
                    overrideReason: true,
                    mgmtAuthorized: true,
                    probableToComplete: true,
                    parentProjectId: true,
                    legacyChildren: {
                        select: {
                            id: true, name: true, startingBalance: true,
                            startingAmortization: true, amortizationMonths: true,
                            launchDate: true, status: true,
                        },
                    },
                },
                orderBy: { createdAt: 'desc' },
            }),
            prisma.jiraTicket.groupBy({
                by: ['projectId', 'issueType'],
                where: { projectId: { not: null } },
                _count: { id: true },
                _sum: { storyPoints: true },
            }),
            prisma.journalEntry.groupBy({
                by: ['projectId', 'entryType', 'periodId'],
                where: {
                    projectId: { not: null },
                    entryType: { in: trackedEntryTypes },
                },
                _sum: { amount: true },
            }),
            prisma.accountingPeriod.findMany({
                select: { id: true, month: true, year: true },
            }),
        ]);

        const ticketStatsByProject = new Map<string, { ticketCount: number; storyPoints: number; bugCount: number }>();
        for (const row of ticketStats) {
            if (!row.projectId) continue;
            const current = ticketStatsByProject.get(row.projectId) ?? { ticketCount: 0, storyPoints: 0, bugCount: 0 };
            const count = row._count.id ?? 0;
            current.ticketCount += count;
            current.storyPoints += row._sum.storyPoints ?? 0;
            if ((row.issueType || '').toUpperCase() === 'BUG') {
                current.bugCount += count;
            }
            ticketStatsByProject.set(row.projectId, current);
        }

        const periodById = new Map(periods.map((p) => [p.id, p]));
        const journalStatsByProject = new Map<string, {
            ytdCapPosted: number;
            itdExpPosted: number;
            ytdExpPosted: number;
            itdAmortPosted: number;
        }>();

        for (const row of journalStats) {
            if (!row.projectId) continue;
            const current = journalStatsByProject.get(row.projectId) ?? {
                ytdCapPosted: 0,
                itdExpPosted: 0,
                ytdExpPosted: 0,
                itdAmortPosted: 0,
            };
            const amount = row._sum.amount ?? 0;
            const period = periodById.get(row.periodId);
            const inFY = period ? inFiscalYear(period.month, period.year) : false;

            if (row.entryType === ENTRY_TYPES.CAPITALIZATION) {
                if (inFY) current.ytdCapPosted += amount;
            } else if (row.entryType === ENTRY_TYPES.EXPENSE_BUG || row.entryType === ENTRY_TYPES.EXPENSE_TASK) {
                current.itdExpPosted += amount;
                if (inFY) current.ytdExpPosted += amount;
            } else if (row.entryType === ENTRY_TYPES.AMORTIZATION) {
                current.itdAmortPosted += amount;
            }
            journalStatsByProject.set(row.projectId, current);
        }

        const projectsWithStats = projects.map((p) => {
            const proj = p as Record<string, unknown>;

            // ── Roll up posted journal entries (the only source of truth) ──
            // CAP totals come from project.accumulatedCost (the DB column the
            // accounting POST writes during entry generation) so the projects
            // table can never disagree with the project detail page.
            // EXP/AMORT come from posted JEs the same way.
            const journalStats = journalStatsByProject.get(p.id) ?? {
                ytdCapPosted: 0,
                itdExpPosted: 0,
                ytdExpPosted: 0,
                itdAmortPosted: 0,
            };
            const ticketStats = ticketStatsByProject.get(p.id) ?? { ticketCount: 0, storyPoints: 0, bugCount: 0 };

            const allocatedAmount = p.accumulatedCost + p.startingBalance;
            const itdCost = p.accumulatedCost + journalStats.itdExpPosted + p.startingBalance;
            const ytdCost = journalStats.ytdCapPosted + journalStats.ytdExpPosted;
            const depreciation = journalStats.itdAmortPosted + p.startingAmortization;
            const netAssetValue = Math.max(0, allocatedAmount - depreciation);

            return {
                id: p.id,
                name: p.name,
                description: p.description,
                epicKey: p.epicKey,
                status: p.status,
                isCapitalizable: p.isCapitalizable,
                isQRE: (p as any).isQRE ?? false,
                amortizationMonths: p.amortizationMonths,
                totalCost: itdCost,
                accumulatedCost: ytdCost,
                ytdCost,
                itdCost,
                allocatedAmount,
                depreciation,
                netAssetValue,
                startingBalance: p.startingBalance,
                startingAmortization: p.startingAmortization,
                startDate: p.startDate,
                launchDate: p.launchDate,
                overrideReason: p.overrideReason,
                mgmtAuthorized: proj.mgmtAuthorized ?? false,
                probableToComplete: proj.probableToComplete ?? false,
                ticketCount: ticketStats.ticketCount,
                storyPoints: ticketStats.storyPoints,
                bugCount: ticketStats.bugCount,
                parentProjectId: (p as any).parentProjectId || null,
                legacyChildren: (p as any).legacyChildren || [],
            };
        });

        return NextResponse.json(projectsWithStats);

    } catch (error) {
        console.error('Projects API error:', error);
        return NextResponse.json({ error: 'Failed to load projects' }, { status: 500 });
    }
}

export async function POST(request: Request) {
    try {
        const auth = await requireAdmin(request);
        if (auth instanceof NextResponse) return auth;

        const raw = await request.json();
        const parsed = CreateProjectSchema.safeParse(raw);
        if (!parsed.success) {
            return NextResponse.json({ error: formatZodError(parsed.error) }, { status: 400 });
        }
        const { name, description, epicKey, status, isCapitalizable, amortizationMonths, startDate, launchDate, startingBalance, startingAmortization, amortizationSchedule, parentProjectId } = parsed.data;

        // Auto-generate epicKey for legacy projects if not provided
        const finalEpicKey = epicKey || `LEGACY-${Date.now().toString(36).toUpperCase().slice(-5)}`;

        const project = await prisma.project.create({
            data: {
                name,
                description: description || null,
                epicKey: finalEpicKey,
                status,
                isCapitalizable,
                amortizationMonths,
                startDate: startDate ? new Date(startDate) : null,
                launchDate: launchDate ? new Date(launchDate) : null,
                startingBalance,
                startingAmortization,
                ...(parentProjectId && { parentProjectId }),
            },
        });

        // If an amortization schedule was provided (legacy projects), persist overrides
        if (amortizationSchedule && amortizationSchedule.length > 0) {
            await prisma.amortizationOverride.createMany({
                data: amortizationSchedule.map((row) => ({
                    projectId: project.id,
                    month: row.month,
                    year: row.year,
                    charge: row.charge,
                })),
            });
        }

        return NextResponse.json(project);
    } catch (error) {
        console.error('Project create error:', error);
        return NextResponse.json({ error: 'Failed to create project' }, { status: 500 });
    }
}

export async function PUT(request: Request) {
    try {
        const auth = await requireAdmin(request);
        if (auth instanceof NextResponse) return auth;

        const raw = await request.json();
        const parsed = UpdateProjectSchema.safeParse(raw);
        if (!parsed.success) {
            return NextResponse.json({ error: formatZodError(parsed.error) }, { status: 400 });
        }
        const {
            id, name, description, status, isCapitalizable, overrideReason,
            startDate, startingBalance, startingAmortization, launchDate, amortizationMonths,
            mgmtAuthorized, probableToComplete, isQRE,
        } = parsed.data as any;

        const updated = await prisma.project.update({
            where: { id },
            data: {
                ...(name !== undefined && { name }),
                ...(description !== undefined && { description }),
                ...(status !== undefined && { status }),
                ...(isCapitalizable !== undefined && { isCapitalizable }),
                ...(overrideReason !== undefined && { overrideReason }),
                ...(startDate !== undefined && { startDate: startDate ? new Date(startDate) : null }),
                ...(startingBalance !== undefined && { startingBalance }),
                ...(startingAmortization !== undefined && { startingAmortization }),
                ...(launchDate !== undefined && { launchDate: launchDate ? new Date(launchDate) : null }),
                ...(amortizationMonths !== undefined && { amortizationMonths }),
                ...(mgmtAuthorized !== undefined && { mgmtAuthorized }),
                ...(probableToComplete !== undefined && { probableToComplete }),
                ...(isQRE !== undefined && { isQRE }),
            },
        });

        // Project status / capitalizable / amort window all flow into cost
        // calculations — clear the cache so changes show up on next read.
        invalidatePeriodCostsCache();

        return NextResponse.json(updated);
    } catch (error) {
        console.error('Project update error:', error);
        return NextResponse.json({ error: 'Failed to update project' }, { status: 500 });
    }
}
