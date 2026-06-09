/* eslint-disable @typescript-eslint/no-explicit-any */
/** Flux-analysis prompt builder — verbatim port from the source route. */
export const PROVIDER_DEFAULTS: Record<string, string> = {
  openai: "gpt-4o",
  anthropic: "claude-3-5-sonnet-20241022",
  gemini: "gemini-1.5-pro",
};

export function buildFluxPrompt(labelA: string, labelB: string, periodA: any, periodB: any, userPrompt: string): string {
  const fmt = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);
  const pct = (a: number, b: number) => (a === 0 ? "(no prior period)" : `${(((b - a) / a) * 100).toFixed(1)}% ${b >= a ? "▲" : "▼"}`);
  const row = (label: string, a: number, b: number, fmtFn: (v: number) => string = (v) => String(v)) => `| ${label} | ${fmtFn(a)} | ${fmtFn(b)} | ${pct(a, b)} |`;
  const summaryTable = `
## Summary KPIs
| Metric | ${labelA} | ${labelB} | Change |
|:-------|----------:|----------:|-------:|
${row("Total Tickets Closed", periodA.totalTickets, periodB.totalTickets)}
${row("Total Story Points", periodA.totalSP, periodB.totalSP)}
${row("Feature Story Points", periodA.featureSP, periodB.featureSP)}
${row("Bug SP", periodA.bugSP, periodB.bugSP)}
${row("Bug Cost", periodA.bugCost, periodB.bugCost, fmt)}
${row("Task Cost", periodA.taskCost, periodB.taskCost, fmt)}
${row("Cap Ratio", periodA.capRatio, periodB.capRatio, (v) => `${v}%`)}
${row("Bug Ratio", periodA.bugRatio, periodB.bugRatio, (v) => `${v}%`)}
${row("Avg Cycle Time (days)", periodA.avgCycleTime, periodB.avgCycleTime)}
${row("Active Developers (tickets)", periodA.activeDevs, periodB.activeDevs)}
${row("Payroll Headcount", periodA.headcount, periodB.headcount)}
${row("Total Payroll Cost", periodA.totalPayroll, periodB.totalPayroll, fmt)}
${row("Capitalized (Journal Entry)", periodA.totalCapitalized, periodB.totalCapitalized, fmt)}
${row("Expensed (Journal Entry)", periodA.totalExpensed, periodB.totalExpensed, fmt)}
${row("Amortized", periodA.totalAmortized, periodB.totalAmortized, fmt)}
${row("Total Allocated", periodA.totalAllocated, periodB.totalAllocated, fmt)}
${row("Cost per Ticket", periodA.costPerTicket, periodB.costPerTicket, fmt)}
${row("Cost per SP", periodA.costPerSP, periodB.costPerSP, fmt)}
`;
  const projectTable = (label: string, pb: any[]) =>
    pb.length
      ? `\n## Capitalized Projects — ${label}\n| Project | Status | Cap SP | Cost |\n|:--------|:-------|-------:|-----:|\n` + pb.map((p: any) => `| ${p.name} | ${p.status} | ${p.capSP} | ${fmt(p.totalCost)} |`).join("\n")
      : `\n_(No capitalized project activity in ${label})_`;
  const topDevsSection = (label: string, devs: any[]) =>
    devs.length ? `\n## Top Developers by Ticket Volume — ${label}\n| Developer | Tickets |\n|:----------|--------:|\n` + devs.map((d) => `| ${d.name} | ${d.count} |`).join("\n") : "";
  const amortSection = (label: string, items: any[]) =>
    items.length ? `\n## Amortization Detail — ${label}\n| Project | Charge |\n|:--------|-------:|\n` + items.map((a) => `| ${a.projectName} | ${fmt(a.charge)} |`).join("\n") : "";
  const dataContext = [
    summaryTable,
    projectTable(labelA, periodA.projectBreakdown ?? []),
    projectTable(labelB, periodB.projectBreakdown ?? []),
    topDevsSection(labelA, periodA.topDevs ?? []),
    topDevsSection(labelB, periodB.topDevs ?? []),
    amortSection(labelA, periodA.amortByProject ?? []),
    amortSection(labelB, periodB.amortByProject ?? []),
  ].join("\n");
  return `${userPrompt}
---
## FINANCIAL DATA FOR FLUX ANALYSIS
Comparing **${labelA}** (Period A) vs **${labelB}** (Period B).
${dataContext}`;
}
