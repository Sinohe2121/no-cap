/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Prompt building + markdown→TipTap conversion for the memo generator.
 * Ported verbatim from src/app/api/memos/generate/route.ts (pure helpers, no
 * I/O), so generated memos are byte-for-byte equivalent to the old app.
 */

export const PROVIDER_DEFAULTS: Record<string, string> = {
  openai: "gpt-4o",
  anthropic: "claude-3-5-sonnet-20241022",
  gemini: "gemini-1.5-pro",
};

export const DEFAULT_SYSTEM_INSTRUCTIONS = `**Constraints:**
1. **Technical Framework:** For Capitalization memos, apply **ASC 350-40** (Internal-Use Software). For R&D memos, apply **ASC 730** and IRC §41.
2. **Phase Gate Logic:** For capitalization memos, explicitly evaluate each project against the three stages:
   - *Preliminary Project Stage* — expense all costs
   - *Application Development Stage* — capitalize per ASC 350-40-25-1
   - *Post-Implementation Stage* — expense maintenance, capitalize upgrades only
3. **Data Integrity:** Reproduce ALL dollar amounts, project names, developer names, and quantities from the live financial data exactly as provided. Do not alter, estimate, or round them.
4. **Tone:** Professional, objective, and audit-ready. No conversational filler or wrapper text like "Here is the memo:"
5. **Word Count:** 700–1,000 words. Expand Background & Accounting Policy with detailed GAAP analysis.

**Output Structure** (use exact headers — ## for H2, ### for H3):

## Purpose
State the objective for {{PERIOD_LABEL}} regarding {{MEMO_TYPE}}.

## Background & Accounting Policy
Detailed discussion of Internal-Use Software (ASC 350-40). Define **Capitalizable Costs**, **Service Contracts**, and **Upgrades/Enhancements**. Explain the threshold for capitalization.

### Significant Judgments and Estimates
Detail the key accounting judgments and estimates made this period — auditors look here for the most substantive analysis. Include judgments about stage classification, useful life, and any changes from prior periods.

## Development Phase Criteria
List criteria for capitalization under ASC 350-40-25. Reference where "Probable Future Economic Benefit" is established. Map each active project to its current stage.

## Period Activity — {{PERIOD_LABEL}}

### Project Summary *([View live data in app](/accounting/financial-reporting))*
[Insert Project Summary markdown table from live data — reproduce numbers exactly]

### Payroll Summary *([View live data in app](/accounting/financial-reporting))*
[Insert Payroll Summary markdown table from live data — reproduce numbers exactly]

### Developer/QRE Summary *([View live data in app](/rd-credit))*
[Insert Developer/QRE Summary markdown table from live data — reproduce numbers exactly]

## Amortization Method
Detail the **Straight-Line Method** and the **Useful Life** assumption (typically 3–5 years).

### Amortization Schedule *([View live data in app](/accounting/financial-reporting))*
[Insert Amortization Schedule markdown table from live data — reproduce numbers exactly]

## Management Representations
Include standard representations: (1) data is complete and accurate, (2) no significant changes to project scope since last period, (3) compliance with U.S. GAAP.

## Summary
Final conclusion on the total amount capitalized and/or expensed for {{PERIOD_LABEL}}.

---
**Signature:**
__________________________
Chief Financial Officer / Controller`;

export interface MemoData {
  projects: { name: string; status: string; allocatedAmount: number }[];
  payroll: { label: string; grossWages: number; fringeAmount: number; netCost: number }[];
  qre: { name: string; netAllocatedCost: number }[];
  amortization: { projectName: string; month: number; year: number; charge: number }[];
}

export function buildPrompt(
  memoType: string,
  year: number,
  month: number | null,
  data: MemoData,
  sampleDocText: string | null,
  customSystemPrompt: string | null,
): string {
  const periodLabel = month
    ? new Date(year, month - 1).toLocaleString("en-US", { month: "long", year: "numeric" })
    : `Fiscal Year ${year}`;

  const memoTypeDescriptions: Record<string, string> = {
    CAPITALIZATION:
      "a Capitalized Web Development Policy Memo under ASC 350-40. Document: (1) the company's policy for capitalizing internal-use software costs, (2) development phase criteria, (3) useful life and amortization method, (4) management authorization and probable completion per ASU 2025-06, and (5) a summary of capitalized projects for the period.",
    RD_METHODOLOGY:
      "an R&D Methodology Memo under IRC §41 and ASC 730. Document: (1) the definition of qualified research activities, (2) how developer time is allocated between qualifying vs. non-qualifying work, (3) the wage-based QRE calculation methodology, (4) fringe benefit treatment, and (5) QRE amounts and participating developers for the period.",
    ACCOUNTING_POLICY:
      "a General Accounting Policy Memo covering software cost accounting. Document: (1) the accounting standard applied (ASC 350-40 / IFRS IAS 38), (2) capitalization threshold and criteria, (3) amortization policy, (4) impairment assessment procedures, and (5) period-end balances.",
    CUSTOM:
      "a general-purpose accounting policy memo covering the period's key financial data, significant items, trends, and accounting judgments.",
  };

  // memoTypeDescriptions is retained for parity with the source app's prompt
  // catalogue; the live prompt embeds the structured data + instructions below.
  void memoTypeDescriptions;

  let dataSection = "";

  if (data.projects.length) {
    dataSection += `\n### Project Summary — ${periodLabel}\n`;
    dataSection += `| Project | Status | Capitalized ($) |\n|:--------|:-------|----------------:|\n`;
    for (const p of data.projects) {
      dataSection += `| ${p.name} | ${p.status} | ${p.allocatedAmount.toFixed(2)} |\n`;
    }
  }

  if (data.payroll.length) {
    dataSection += `\n### Payroll Summary — ${periodLabel}\n`;
    dataSection += `| Period | Gross Wages | Fringe | Net Dev Cost |\n|:-------|------------:|-------:|-------------:|\n`;
    for (const p of data.payroll) {
      dataSection += `| ${p.label} | $${p.grossWages.toFixed(2)} | $${p.fringeAmount.toFixed(2)} | $${p.netCost.toFixed(2)} |\n`;
    }
  }

  if (data.qre.length) {
    dataSection += `\n### Developer / QRE Summary — ${periodLabel}\n`;
    dataSection += `| Developer | Loaded Cost ($) |\n|:----------|----------------:|\n`;
    for (const q of data.qre) {
      dataSection += `| ${q.name} | $${q.netAllocatedCost.toFixed(2)} |\n`;
    }
  }

  if (data.amortization.length) {
    dataSection += `\n### Amortization Schedule — ${periodLabel}\n`;
    dataSection += `| Project | Month | Year | Charge |\n|:--------|------:|-----:|-------:|\n`;
    for (const a of data.amortization) {
      dataSection += `| ${a.projectName} | ${a.month} | ${a.year} | $${a.charge.toFixed(2)} |\n`;
    }
  }

  const sampleSection =
    sampleDocText && sampleDocText !== "[PDF could not be parsed]" && sampleDocText !== "[DOCX could not be parsed]"
      ? `\n\n---\n## REFERENCE DOCUMENT (Style + Content Guide)\nThe following document was provided as a reference. Use it in TWO ways:\n\n**1. Content guidance** — carry forward relevant policy language, accounting procedure descriptions, definitions, management representation language, and explanatory text. If the document describes a policy, methodology or judgment that still applies, adapt and incorporate that language into your draft. You are building on this prior work.\n\n**2. Formatting/style guidance** — mirror its section structure, tone, level of formality, and formatting conventions.\n\n**IMPORTANT**: The ONLY thing you must NOT carry forward is historical dollar amounts, dates, or project-specific numbers. Use ONLY the live financial data provided above for all figures.\n\n--- REFERENCE DOCUMENT BEGINS ---\n${sampleDocText.slice(0, 2500)}\n--- REFERENCE DOCUMENT ENDS ---`
      : "";

  const memoTypeLabel: Record<string, string> = {
    CAPITALIZATION: "Software Capitalization",
    RD_METHODOLOGY: "R&D Tax Credit",
    ACCOUNTING_POLICY: "Accounting Policy",
    CUSTOM: "General Accounting Policy",
  };
  const memoTypeDisplay = memoTypeLabel[memoType] ?? memoType.replace(/_/g, " ");

  const instructions = (customSystemPrompt ?? DEFAULT_SYSTEM_INSTRUCTIONS)
    .replace(/{{PERIOD_LABEL}}/g, periodLabel)
    .replace(/{{MEMO_TYPE}}/g, memoTypeDisplay);

  return `You are an expert Technical Accounting Manager specializing in U.S. GAAP, software capitalization under ASC 350-40, and R&D tax credits under IRC §41.

**Memo Type:** ${memoTypeDisplay}
**Reporting Period:** ${periodLabel}
${sampleSection}

## LIVE FINANCIAL DATA
The following data is from the application database for ${periodLabel}. Reproduce all values exactly — do not alter, estimate, or round any numbers:
${dataSection || "\n(No financial data found for this period — use [TBD] placeholders in all tables.)\n"}

${instructions}`;
}

// ─── Markdown → TipTap JSON (verbatim port) ─────────────────────────
export function markdownToTipTap(markdown: string): object {
  const lines = markdown.split("\n");
  const content: object[] = [];

  let inTable = false;
  let tableRows: string[][] = [];

  const flushTable = () => {
    if (!tableRows.length) return;
    const [headerRow, ...bodyRows] = tableRows;
    const tableNode: any = {
      type: "table",
      content: [
        {
          type: "tableRow",
          content: (headerRow ?? []).map((cell) => ({
            type: "tableHeader",
            attrs: { colspan: 1, rowspan: 1, colwidth: null },
            content: [{ type: "paragraph", content: parseLine(cell.trim()) }],
          })),
        },
        ...bodyRows.map((row) => ({
          type: "tableRow",
          content: row.map((cell) => ({
            type: "tableCell",
            attrs: { colspan: 1, rowspan: 1, colwidth: null },
            content: [{ type: "paragraph", content: parseLine(cell.trim()) }],
          })),
        })),
      ],
    };
    content.push(tableNode);
    tableRows = [];
    inTable = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      inTable = true;
      if (/^\|[\s\-:|]+\|$/.test(trimmed)) continue;
      const cells = trimmed.slice(1, -1).split("|");
      tableRows.push(cells);
      continue;
    }

    if (inTable) flushTable();
    if (!trimmed) continue;

    if (trimmed.startsWith("### ")) {
      content.push({ type: "heading", attrs: { level: 3 }, content: parseLine(trimmed.slice(4)) });
    } else if (trimmed.startsWith("## ")) {
      content.push({ type: "heading", attrs: { level: 2 }, content: parseLine(trimmed.slice(3)) });
    } else if (trimmed.startsWith("# ")) {
      content.push({ type: "heading", attrs: { level: 1 }, content: parseLine(trimmed.slice(2)) });
    } else if (trimmed.startsWith("---")) {
      content.push({ type: "horizontalRule" });
    } else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      content.push({
        type: "bulletList",
        content: [{ type: "listItem", content: [{ type: "paragraph", content: parseLine(trimmed.slice(2)) }] }],
      });
    } else {
      const nodes = parseLine(trimmed);
      if (nodes.length) content.push({ type: "paragraph", content: nodes });
    }
  }
  if (inTable) flushTable();

  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

function parseLine(text: string): object[] {
  if (!text) return [];
  const parts: object[] = [];
  const re = /\[([^\]]+)\]\(([^)]+)\)|\*\*(.+?)\*\*|\*(.+?)\*/g;
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      const raw = text.slice(last, m.index);
      if (raw) parts.push({ type: "text", text: raw });
    }
    if (m[1] !== undefined) {
      if (m[1]) parts.push({ type: "text", text: m[1], marks: [{ type: "link", attrs: { href: m[2], target: "_blank" } }] });
    } else if (m[3] !== undefined) {
      if (m[3]) parts.push({ type: "text", text: m[3], marks: [{ type: "bold" }] });
    } else if (m[4] !== undefined) {
      if (m[4]) parts.push({ type: "text", text: m[4], marks: [{ type: "italic" }] });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    const remaining = text.slice(last);
    if (remaining) parts.push({ type: "text", text: remaining });
  }
  if (!parts.length && text) parts.push({ type: "text", text });
  return parts;
}

export function sanitizeContent(node: any): any {
  if (!node || typeof node !== "object") return node;
  if (node.type === "text") {
    if (!node.text || node.text === "") return null;
    return node;
  }
  const sanitized = { ...node };
  if (Array.isArray(node.content)) {
    sanitized.content = node.content
      .map(sanitizeContent)
      .filter(Boolean)
      .filter((n: any) => n.type !== "text" || n.text);
  }
  return sanitized;
}
