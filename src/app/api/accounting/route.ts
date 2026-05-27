export const dynamic = "force-dynamic";
import { NextResponse, type NextRequest } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { handleApiError } from '@/lib/apiError';
import prisma from '@/lib/prisma';
import { calculatePeriodCosts, calculateTicketAmortization, calculateAmortization } from '@/lib/calculations';
import { invalidatePeriodCostsCache } from '@/lib/calculationsCache';
import { classifyTicket, loadClassificationRules, loadCapitalizableStatuses } from '@/lib/classification';
import { ACCOUNTS, PERIOD_STATUSES, ENTRY_TYPES, ISSUE_TYPES } from '@/lib/constants';
import { UpdatePeriodStatusSchema, GenerateEntriesSchema, formatZodError } from '@/lib/validations';
import { formatPeriodLabel } from '@/lib/periodLabel';
import { activeInPeriodWhere } from '@/lib/periodTickets';

// GET — return all accounting periods
export async function GET() {
    try {
        const [periods, journalTotals] = await Promise.all([
            prisma.accountingPeriod.findMany({
                orderBy: [{ year: 'desc' }, { month: 'desc' }],
                select: {
                    id: true,
                    month: true,
                    year: true,
                    status: true,
                    totalCapitalized: true,
                    totalExpensed: true,
                    totalAmortization: true,
                },
            }),
            prisma.journalEntry.groupBy({
                by: ['periodId', 'entryType'],
                _sum: { amount: true },
                _count: { id: true },
            }),
        ]);

        const totalsByPeriod = new Map<string, {
            totalCapitalized: number;
            totalExpensed: number;
            totalAmortization: number;
            journalEntryCount: number;
        }>();

        for (const row of journalTotals) {
            const totals = totalsByPeriod.get(row.periodId) ?? {
                totalCapitalized: 0,
                totalExpensed: 0,
                totalAmortization: 0,
                journalEntryCount: 0,
            };
            const amount = row._sum.amount ?? 0;
            totals.journalEntryCount += row._count.id ?? 0;
            if (row.entryType === 'CAPITALIZATION') {
                totals.totalCapitalized += amount;
            } else if (['EXPENSE', 'EXPENSE_BUG', 'EXPENSE_TASK'].includes(row.entryType)) {
                totals.totalExpensed += amount;
            } else if (row.entryType === 'AMORTIZATION') {
                totals.totalAmortization += amount;
            }
            totalsByPeriod.set(row.periodId, totals);
        }

        const periodsWithComputedTotals = periods.map(p => {
            const computed = totalsByPeriod.get(p.id) ?? {
                totalCapitalized: 0,
                totalExpensed: 0,
                totalAmortization: 0,
                journalEntryCount: 0,
            };
            return { ...p, ...computed, journalEntries: [], entriesLoaded: false };
        });
        return NextResponse.json(periodsWithComputedTotals);
    } catch (error) {
        return handleApiError(error, 'Failed to load accounting periods');
    }
}

// PATCH — update period status
export async function PATCH(request: Request) {
    try {
        const raw = await request.json();
        const parsed = UpdatePeriodStatusSchema.safeParse(raw);
        if (!parsed.success) {
            return NextResponse.json({ error: formatZodError(parsed.error) }, { status: 400 });
        }
        const { periodId, status } = parsed.data;

        const updated = await prisma.accountingPeriod.update({
            where: { id: periodId },
            data: { status },
        });
        return NextResponse.json(updated);
    } catch (error) {
        console.error('Period status update error:', error);
        return NextResponse.json({ error: 'Failed to update period status' }, { status: 500 });
    }
}

// POST — generate journal entries for a given period
export async function POST(request: Request) {
    try {
        const raw = await request.json();
        const parsed = GenerateEntriesSchema.safeParse(raw);
        if (!parsed.success) {
            return NextResponse.json({ error: formatZodError(parsed.error) }, { status: 400 });
        }
        const { month, year } = parsed.data;

        // Upsert accounting period
        let period = await prisma.accountingPeriod.findFirst({ where: { month, year } });

        if (period?.status === 'CLOSED') {
            return NextResponse.json({ error: 'Period is closed. Reopen it before generating entries.' }, { status: 409 });
        }

        // ── Period readiness gate ───────────────────────────────────────
        // The accounting calc is only valid when BOTH inputs exist for the
        // period: payroll (who got paid, how much) and Jira tickets (what they
        // worked on). Allocating payroll across stale or missing ticket data
        // would invent capitalization that can't be defended in audit, so the
        // generator refuses to run until both are present.
        const periodStart = new Date(year, month - 1, 1);
        const periodEnd = new Date(year, month, 0, 23, 59, 59);
        const [payrollCount, ticketCount] = await Promise.all([
            prisma.payrollImport.count({
                where: { payDate: { gte: periodStart, lte: periodEnd } },
            }),
            prisma.jiraTicket.count({
                // Are there any tickets ACTIVE in this period (i.e. imported
                // on or before, not resolved before it started)? If not, the
                // period import hasn't been run yet and we shouldn't post.
                where: activeInPeriodWhere(formatPeriodLabel(month, year)),
            }),
        ]);
        const missing: ('payroll' | 'tickets')[] = [];
        if (payrollCount === 0) missing.push('payroll');
        if (ticketCount === 0) missing.push('tickets');
        if (missing.length > 0) {
            const human = missing.length === 2 ? 'payroll and Jira tickets' : missing[0] === 'payroll' ? 'payroll' : 'Jira tickets';
            return NextResponse.json(
                {
                    error: 'period_not_ready',
                    missing,
                    message: `Period not ready — ${human} have not been imported for ${year}-${String(month).padStart(2, '0')}. Import them in the wizard's earlier steps before generating entries.`,
                },
                { status: 409 },
            );
        }

        if (!period) {
            period = await prisma.accountingPeriod.create({
                data: { month, year, status: 'OPEN' },
            });
        }

        // Delete existing journal entries for this period to recalculate
        // First reverse any accumulatedCost increments from previous generation
        const existingEntries = await prisma.journalEntry.findMany({
            where: { periodId: period.id, entryType: ENTRY_TYPES.CAPITALIZATION },
            select: { id: true, projectId: true, amount: true },
        });

        // Batch reverse project accumulatedCost (group by projectId first)
        const projectDecrements: Record<string, number> = {};
        for (const entry of existingEntries) {
            if (entry.projectId) {
                projectDecrements[entry.projectId] = (projectDecrements[entry.projectId] || 0) + entry.amount;
            }
        }
        await Promise.all(
            Object.entries(projectDecrements).map(([pid, amt]) =>
                prisma.project.update({ where: { id: pid }, data: { accumulatedCost: { decrement: amt } } })
            )
        );

        // ── CRITICAL: Batch reverse ticket-level allocatedAmount from previous generation ──
        const existingCapEntryIds = existingEntries.map(e => e.id);
        if (existingCapEntryIds.length > 0) {
            const existingAuditTrails = await prisma.auditTrail.findMany({
                where: { journalEntryId: { in: existingCapEntryIds } },
                select: { jiraTicketId: true, allocatedAmount: true },
            });

            // Aggregate amounts per ticket
            const ticketReversal: Record<string, number> = {};
            for (const at of existingAuditTrails) {
                ticketReversal[at.jiraTicketId] = (ticketReversal[at.jiraTicketId] || 0) + at.allocatedAmount;
            }

            // Batch fetch all tickets that need reversal — then run all updates in a single transaction
            const ticketIds = Object.keys(ticketReversal);
            if (ticketIds.length > 0) {
                const tickets = await prisma.jiraTicket.findMany({
                    where: { id: { in: ticketIds } },
                    select: { id: true, allocatedAmount: true },
                });

                // Single transaction = single DB connection, no pool exhaustion
                await prisma.$transaction(
                    tickets.map(ticket => {
                        const reverseAmt = ticketReversal[ticket.id] || 0;
                        const newAmount = Math.max(0, (ticket.allocatedAmount || 0) - reverseAmt);
                        return prisma.jiraTicket.update({
                            where: { id: ticket.id },
                            data: {
                                allocatedAmount: newAmount,
                                ...(newAmount <= 0 ? { firstCapitalizedDate: null } : {}),
                            },
                        });
                    })
                );
            }
        }

        await prisma.journalEntry.deleteMany({ where: { periodId: period.id } });

        // ─── STEP 1: Calculate developer-level costs ────────────────────
        // Uses explicit importPeriod ticket selection; no open-ticket rollforward.
        const costResults = await calculatePeriodCosts(month, year);

        let totalCapitalized = 0;
        let totalExpensedBugs = 0;
        let totalExpensedTasks = 0;
        let totalAdjustment = 0;
        let totalFullyLoadedPayroll = 0;

        // Aggregate costs by project, split by ticket type
        // projectCaps: capitalizable projects → CAPITALIZATION entries
        // projectBugExps: bug costs per project → EXPENSE_BUG entries
        // projectTaskExps: task/epic/subtask costs per project → EXPENSE_TASK entries
        const projectCaps: Record<string, number> = {};
        const projectBugExps: Record<string, number>  = {};
        const projectTaskExps: Record<string, number> = {};

        for (const result of costResults) {
            // Guard: skip if any key value is NaN (e.g. salary lookup failed)
            if (!isFinite(result.loadedCost) || !isFinite(result.netCost)) continue;

            totalCapitalized        += result.allocatedAmount;
            totalFullyLoadedPayroll += result.loadedCost;
            totalAdjustment         += result.meetingAdjustment;

            for (const proj of result.projectBreakdown) {
                if (proj.amount <= 0 || !isFinite(proj.amount)) continue;
                if (proj.isCapitalizable) {
                    projectCaps[proj.projectId] = (projectCaps[proj.projectId] || 0) + proj.amount;
                } else {
                    // Split non-cap amounts into bug vs task buckets
                    if (proj.bugAmount > 0 && isFinite(proj.bugAmount)) {
                        projectBugExps[proj.projectId]  = (projectBugExps[proj.projectId]  || 0) + proj.bugAmount;
                    }
                    if (proj.taskAmount > 0 && isFinite(proj.taskAmount)) {
                        projectTaskExps[proj.projectId] = (projectTaskExps[proj.projectId] || 0) + proj.taskAmount;
                    }
                    // Stories on non-capitalizable projects fall into taskAmount already
                    // because their isCapitalizable flag is false
                }
            }
        }

        // Batch-fetch all real projects (exclude the sentinel __UNALLOCATED__ key)
        const UNALLOCATED_KEY = '__UNALLOCATED__';
        const allProjectIds = Array.from(new Set([
            ...Object.keys(projectCaps).filter(id => id !== UNALLOCATED_KEY),
            ...Object.keys(projectBugExps).filter(id => id !== UNALLOCATED_KEY),
            ...Object.keys(projectTaskExps).filter(id => id !== UNALLOCATED_KEY),
        ]));

        const allProjects = await prisma.project.findMany({
            where: { id: { in: allProjectIds } },
        });
        const projectNameMap = new Map(allProjects.map((p) => [p.id, p.name]));
        const projectAmortMap = new Map(allProjects.map((p) => [p.id, p.amortizationMonths]));
        const projectMap     = new Map(allProjects.map((p) => [p.id, p]));

        // Load classification rules + status-eligibility set — single source of truth for capitalize vs expense
        const [rules, capitalizableStatuses] = await Promise.all([
            loadClassificationRules(),
            loadCapitalizableStatuses(),
        ]);

        // Pre-fetch tickets imported for this period for audit trails.
        const startDate = new Date(year, month - 1, 1);
        const endDate = new Date(year, month, 0, 23, 59, 59);
        const payrollImportsForPeriod = await prisma.payrollImport.findMany({
            where: { payDate: { gte: startDate, lte: endDate } },
            select: { label: true },
        });
        const periodLabel = payrollImportsForPeriod.length > 0
            ? payrollImportsForPeriod[0].label
            : formatPeriodLabel(month, year);
        // Active in period: imported on or before AND not resolved before
        // the period started. Carry-forwards from earlier periods stay in
        // scope until they actually close.
        const periodTickets = await prisma.jiraTicket.findMany({
            where: {
                projectId: { in: allProjectIds },
                ...activeInPeriodWhere(periodLabel),
            },
        });
        const ticketLookup = new Map<string, typeof periodTickets>();
        for (const ticket of periodTickets) {
            const key = `${ticket.projectId}::${ticket.assigneeId}`;
            const existing = ticketLookup.get(key) ?? [];
            existing.push(ticket);
            ticketLookup.set(key, existing);
        }

        // Load SP fallback values for Applied SP calculation
        const [bugSpRow, otherSpRow] = await Promise.all([
            prisma.globalConfig.findUnique({ where: { key: 'BUG_SP_FALLBACK' } }),
            prisma.globalConfig.findUnique({ where: { key: 'OTHER_SP_FALLBACK' } }),
        ]);
        const bugSpFallback   = parseFloat(bugSpRow?.value  ?? '1') || 1;
        const otherSpFallback = parseFloat(otherSpRow?.value ?? '1') || 1;

        /** Applied SP for a ticket: Jira value if > 0, else type-appropriate fallback */
        const appliedSP = (t: { storyPoints: number; issueType: string }) =>
            t.storyPoints > 0 ? t.storyPoints
            : t.issueType.toUpperCase() === 'BUG' ? bugSpFallback : otherSpFallback;


        // ─── STEP 2: Create capitalization entries + write to tickets ────
        // Collect ticket update data first — execute later sequentially, not in parallel
        const ticketUpdateData: {
            id: string;
            allocation: number;
            amortMonths: number;
            firstCapDate: Date | null;
        }[] = [];
        const projectAccIncrements: Record<string, number> = {};

        for (const [projectId, amount] of Object.entries(projectCaps)) {
            const entry = await prisma.journalEntry.create({
                data: {
                    entryType: ENTRY_TYPES.CAPITALIZATION,
                    debitAccount: ACCOUNTS.WIP_SOFTWARE,
                    creditAccount: ACCOUNTS.RD_SALARIES,
                    amount,
                    description: `Capitalize ${projectNameMap.get(projectId) ?? projectId} development costs`,
                    periodId: period.id,
                    projectId,
                },
            });

            const auditRows: {
                journalEntryId: string;
                jiraTicketId: string;
                developerName: string;
                ticketId: string;
                allocatedAmount: number;
            }[] = [];

            for (const result of costResults) {
                const proj = result.projectBreakdown.find(
                    (p) => p.projectId === projectId && p.isCapitalizable && p.amount > 0
                );
                if (!proj) continue;

                const tickets = ticketLookup.get(`${projectId}::${result.developerId}`) ?? [];
                const capProject = projectMap.get(projectId) ?? null;
                const capTickets = tickets.filter((t) => classifyTicket(rules, t, capProject, capitalizableStatuses) === 'CAPITALIZE');
                const localPoints = capTickets.reduce((s, t) => s + appliedSP(t), 0);

                for (const ticket of capTickets) {
                    const ticketAllocation = localPoints > 0
                        ? proj.amount * (appliedSP(ticket) / localPoints)
                        : 0;

                    auditRows.push({
                        journalEntryId: entry.id,
                        jiraTicketId: ticket.id,
                        developerName: result.developerName,
                        ticketId: ticket.ticketId,
                        allocatedAmount: ticketAllocation,
                    });

                    // Collect update data (don't execute yet)
                    ticketUpdateData.push({
                        id: ticket.id,
                        allocation: ticketAllocation,
                        amortMonths: projectAmortMap.get(projectId) ?? 36,
                        firstCapDate: ticket.firstCapitalizedDate ? null : startDate,
                    });
                }
            }

            if (auditRows.length > 0) {
                await prisma.auditTrail.createMany({ data: auditRows });
            }

            projectAccIncrements[projectId] = (projectAccIncrements[projectId] || 0) + amount;
        }

        // Execute ticket updates sequentially — one DB connection at a time
        for (const upd of ticketUpdateData) {
            await prisma.jiraTicket.update({
                where: { id: upd.id },
                data: {
                    allocatedAmount: { increment: upd.allocation },
                    amortizationMonths: upd.amortMonths,
                    ...(upd.firstCapDate ? { firstCapitalizedDate: upd.firstCapDate } : {}),
                },
            });
        }

        // Execute project accumulatedCost updates sequentially
        for (const [pid, amt] of Object.entries(projectAccIncrements)) {
            await prisma.project.update({ where: { id: pid }, data: { accumulatedCost: { increment: amt } } });
        }

        // ─── STEP 3: Create expense entries per project (split by type) ────
        // EXPENSE_BUG — bug tickets on any project
        for (const [projectId, amount] of Object.entries(projectBugExps)) {
            if (amount <= 0) continue;
            if (projectId === UNALLOCATED_KEY) continue; // bugs in unallocated bucket are rare; they fold into EXPENSE_TASK
            totalExpensedBugs += amount;
            const entry = await prisma.journalEntry.create({
                data: {
                    entryType: ENTRY_TYPES.EXPENSE_BUG,
                    debitAccount: ACCOUNTS.RD_EXPENSE_SOFTWARE,
                    creditAccount: ACCOUNTS.ACCRUED_PAYROLL,
                    amount,
                    description: `Bug/defect costs — ${projectNameMap.get(projectId) ?? projectId}`,
                    periodId: period.id,
                    projectId,
                },
            });

            const auditRows: {
                journalEntryId: string;
                jiraTicketId: string;
                developerName: string;
                ticketId: string;
                allocatedAmount: number;
            }[] = [];

            for (const result of costResults) {
                const proj = result.projectBreakdown.find(
                    (p) => p.projectId === projectId && !p.isCapitalizable && p.bugAmount > 0
                );
                if (!proj) continue;

                const tickets = ticketLookup.get(`${projectId}::${result.developerId}`) ?? [];
                const bugTickets = tickets.filter(t => t.issueType.toUpperCase() === 'BUG');
                const bugLocalPoints = bugTickets.reduce((s, t) => s + appliedSP(t), 0);

                for (const ticket of bugTickets) {
                    auditRows.push({
                        journalEntryId: entry.id,
                        jiraTicketId: ticket.id,
                        developerName: result.developerName,
                        ticketId: ticket.ticketId,
                        allocatedAmount: bugLocalPoints > 0
                            ? proj.bugAmount * (appliedSP(ticket) / bugLocalPoints)
                            : 0,
                    });
                }
            }

            if (auditRows.length > 0) {
                await prisma.auditTrail.createMany({ data: auditRows });
            }
        }

        // EXPENSE_TASK — task/epic/subtask tickets on non-capitalizable projects
        // Also includes the __UNALLOCATED__ bucket (devs with no tickets, or tickets with no project)
        for (const [projectId, amount] of Object.entries(projectTaskExps)) {
            if (amount <= 0) continue;
            const isUnallocated = projectId === UNALLOCATED_KEY;
            const realProjectId = isUnallocated ? null : projectId;
            totalExpensedTasks += amount;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const entry = await prisma.journalEntry.create({
                data: {
                    entryType: ENTRY_TYPES.EXPENSE_TASK,
                    debitAccount: ACCOUNTS.RD_EXPENSE_SOFTWARE,
                    creditAccount: ACCOUNTS.ACCRUED_PAYROLL,
                    amount,
                    description: isUnallocated
                        ? `Unallocated labor — developers with no ticket assignments`
                        : `Task/overhead costs — ${projectNameMap.get(projectId) ?? projectId}`,
                    periodId: period.id,
                    projectId: isUnallocated ? null : projectId,
                } as any,
            });

            if (!isUnallocated) {
                const auditRows: {
                    journalEntryId: string;
                    jiraTicketId: string;
                    developerName: string;
                    ticketId: string;
                    allocatedAmount: number;
                }[] = [];

                for (const result of costResults) {
                    const proj = result.projectBreakdown.find(
                        (p) => p.projectId === projectId && !p.isCapitalizable && p.taskAmount > 0
                    );
                    if (!proj) continue;

                    const tickets = ticketLookup.get(`${projectId}::${result.developerId}`) ?? [];
                    const taskTickets = tickets.filter(t => t.issueType.toUpperCase() !== 'BUG');
                    const taskLocalPoints = taskTickets.reduce((s, t) => s + appliedSP(t), 0);

                    for (const ticket of taskTickets) {
                        auditRows.push({
                            journalEntryId: entry.id,
                            jiraTicketId: ticket.id,
                            developerName: result.developerName,
                            ticketId: ticket.ticketId,
                            allocatedAmount: taskLocalPoints > 0
                                ? proj.taskAmount * (appliedSP(ticket) / taskLocalPoints)
                                : 0,
                        });
                    }
                }

                if (auditRows.length > 0) {
                    await prisma.auditTrail.createMany({ data: auditRows });
                }
            }
        }

        // ─── STEP 3b: ADJUSTMENT entry for meeting-time overhead ─────────
        // totalAdjustment = Σ(loadedCost × meetingTimeRate) across all developers
        // DR: Payroll Expense — Overhead / Meetings
        // CR: Accrued Payroll / Cash
        if (totalAdjustment > 0) {
            await prisma.journalEntry.create({
                data: {
                    entryType: ENTRY_TYPES.ADJUSTMENT,
                    debitAccount: ACCOUNTS.OVERHEAD_PAYROLL,
                    creditAccount: ACCOUNTS.ACCRUED_PAYROLL,
                    amount: totalAdjustment,
                    description: `Meeting-time / overhead adjustment — ${year}-${String(month).padStart(2, '0')}`,
                    periodId: period.id,
                    projectId: null,
                },
            });
        }


        // ─── STEP 4: Ticket-level amortization ────────────────────────
        // Find ALL tickets that:
        //   - Have capitalized costs (allocatedAmount > 0)
        //   - Were resolved BEFORE this period started (amortization has begun)
        // For each, compute the monthly amortization charge
        let totalAmortization = 0;

        const amortTicketsRaw = await prisma.jiraTicket.findMany({
            where: {
                allocatedAmount: { gt: 0 },
                resolutionDate: { lt: startDate }, // resolved before this period → amortizing
            },
            include: { project: true },
        });

        // Re-evaluate each capitalized ticket against the CURRENT classification
        // rules + status-eligibility set. If today's rules say a previously-
        // capitalized ticket should be expensed, skip it — don't continue
        // amortizing it as a software asset.
        // FOLLOW-UP: per the agreed option-(a) policy, an asset that was
        // capitalized under older rules should keep amortizing on its original
        // schedule. Implementing that correctly requires a dedicated
        // CapitalizedAsset table sourced from posted CAPITALIZATION journal
        // entries, so amortization derives from the ledger rather than from
        // live JiraTicket.allocatedAmount. Until that lands, this filter
        // preserves current behavior (and protects against phantom amortization
        // from `ticketCostPersist`'s unconditional allocatedAmount writes).
        const amortTickets = amortTicketsRaw.filter(t =>
            classifyTicket(rules, t, t.project, capitalizableStatuses) === 'CAPITALIZE'
        );

        // Aggregate monthly amortization by project, and track per-ticket details
        const projectAmortCharges: Record<string, {
            amount: number;
            projectName: string;
            ticketDetails: { ticketDbId: string; ticketId: string; monthlyAmort: number }[];
        }> = {};

        const asOfDate = new Date(year, month - 1, 15); // mid-month reference point
        for (const ticket of amortTickets) {
            const amort = calculateTicketAmortization(
                ticket.allocatedAmount,
                ticket.amortizationMonths,
                ticket.resolutionDate!,
                asOfDate,
            );

            // Use currentPeriodCharge — equals monthlyAmortization mid-schedule,
            // the residual on the final month, 0 before start / after schedule end.
            // Gating on `nbv > 0` would silently skip the terminal month entry.
            if (amort.currentPeriodCharge > 0) {
                const pid = ticket.projectId || 'unknown';
                if (!projectAmortCharges[pid]) {
                    projectAmortCharges[pid] = { amount: 0, projectName: ticket.project?.name || pid, ticketDetails: [] };
                }
                projectAmortCharges[pid].amount += amort.currentPeriodCharge;
                projectAmortCharges[pid].ticketDetails.push({
                    ticketDbId: ticket.id,
                    ticketId: ticket.ticketId,
                    monthlyAmort: amort.currentPeriodCharge,
                });
                totalAmortization += amort.currentPeriodCharge;
            }
        }

        // Create one amortization journal entry per project with ticket-level audit trail
        for (const [projectId, { amount, projectName, ticketDetails }] of Object.entries(projectAmortCharges)) {
            if (amount > 0) {
                const entry = await prisma.journalEntry.create({
                    data: {
                        entryType: ENTRY_TYPES.AMORTIZATION,
                        debitAccount: ACCOUNTS.AMORTIZATION_EXPENSE,
                        creditAccount: ACCOUNTS.ACCUMULATED_AMORT,
                        amount,
                        description: `Monthly amortization for ${projectName} (ticket-level)`,
                        periodId: period.id,
                        projectId,
                    },
                });

                // Create audit trail records for each ticket's amortization contribution
                if (ticketDetails.length > 0) {
                    await prisma.auditTrail.createMany({
                        data: ticketDetails.map((td) => ({
                            journalEntryId: entry.id,
                            jiraTicketId: td.ticketDbId,
                            developerName: 'Amortization',
                            ticketId: td.ticketId,
                            allocatedAmount: td.monthlyAmort,
                        })),
                    });
                }
            }
        }
        // ─── STEP 5: Legacy / project-level amortization ─────────────────
        // Projects with startingBalance (legacy assets) that amortize at the
        // project level rather than ticket level.
        const legacyProjects = await prisma.project.findMany({
            where: {
                startingBalance: { gt: 0 },
                launchDate: { not: null },
                amortizationMonths: { gt: 0 },
            },
        });

        for (const project of legacyProjects) {
            // Skip if this project already had ticket-level amort entries
            if (projectAmortCharges[project.id]) continue;

            const amort = calculateAmortization(
                project.accumulatedCost,
                project.startingBalance,
                project.startingAmortization,
                project.amortizationMonths,
                project.launchDate,
                asOfDate,
            );

            if (amort.currentPeriodCharge > 0) {
                totalAmortization += amort.currentPeriodCharge;

                await prisma.journalEntry.create({
                    data: {
                        entryType: ENTRY_TYPES.AMORTIZATION,
                        debitAccount: ACCOUNTS.AMORTIZATION_EXPENSE,
                        creditAccount: ACCOUNTS.ACCUMULATED_AMORT,
                        amount: amort.currentPeriodCharge,
                        description: `Monthly amortization for ${project.name} (legacy asset)`,
                        periodId: period.id,
                        projectId: project.id,
                    },
                });
            }
        }

        // Update period totals
        const totalExpensed = totalExpensedBugs + totalExpensedTasks;
        await prisma.accountingPeriod.update({
            where: { id: period.id },
            data: { totalCapitalized, totalExpensed, totalAmortization },
        });

        // Drop the cached calculation for this period so the next read picks
        // up the freshly written totals instead of the pre-generation snapshot.
        invalidatePeriodCostsCache(month, year);

        // Fetch the newly created entries for the variance comparison
        const newEntries = await prisma.journalEntry.findMany({
            where: { periodId: period.id },
            include: { project: { select: { id: true, name: true } } },
            orderBy: { entryType: 'asc' },
        });

        // Control delta: fully loaded payroll − (cap + exp_bug + exp_task + adjustment)
        // D&A excluded — it's a non-cash charge sourced from prior-period capitalizations
        const controlDelta = totalFullyLoadedPayroll - (totalCapitalized + totalExpensedBugs + totalExpensedTasks + totalAdjustment);

        return NextResponse.json({
            message: 'Journal entries generated',
            totalCapitalized,
            totalExpensed,
            totalExpensedBugs,
            totalExpensedTasks,
            totalAdjustment,
            totalAmortization,
            totalFullyLoadedPayroll,
            controlDelta,
            entries: newEntries.map(e => ({
                entryType: e.entryType,
                amount: e.amount,
                projectName: e.project?.name || (e.entryType === ENTRY_TYPES.ADJUSTMENT ? 'Period Adjustment' : 'Unknown'),
                projectId: e.projectId,
                description: e.description,
            })),
        });
    } catch (error) {
        return handleApiError(error, 'Failed to generate journal entries');
    }
}
