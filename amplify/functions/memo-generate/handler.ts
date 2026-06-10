/* eslint-disable @typescript-eslint/no-explicit-any */
import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/memo-generate";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";

const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

import { callLlm } from "../shared/llm";
import {
  PROVIDER_DEFAULTS,
  buildPrompt,
  markdownToTipTap,
  sanitizeContent,
  type MemoData,
} from "./prompt";

async function listAll(model: any, options: Record<string, any> = {}): Promise<any[]> {
  const out: any[] = [];
  let nextToken: string | null | undefined = undefined;
  do {
    const res: any = await model.list({ ...options, nextToken, limit: 1000 });
    if (res?.data) out.push(...res.data);
    nextToken = res?.nextToken;
  } while (nextToken);
  return out;
}

export const handler: Schema["generatePolicyMemo"]["functionHandler"] = async (event) => {
  const { memoType, year, month, title, category } = event.arguments;
  if (!memoType || !year) throw new Error("memoType and year are required");
  const monthVal: number | null = month ?? null;

  // LLM config (provider/model/system-prompt from Data; API key from APP_SECRETS env)
  const cfg = (await client.models.LlmConfig.list({ limit: 1 })).data?.[0];
  if (!cfg) throw new Error("No LLM provider configured. Go to Admin → AI Configuration.");
  const provider = cfg.provider;
  const model = cfg.model || PROVIDER_DEFAULTS[provider] || "gpt-4o";

  // ── Gather period data (ports the Prisma includes via fetch + in-memory join)
  const allProjects = await listAll(client.models.Project);
  const allTickets = await listAll(client.models.JiraTicket);
  const allEntries = await listAll(client.models.PayrollEntry);
  const developers = await listAll(client.models.Developer, { filter: { isActive: { eq: true } } });
  const allImports = await listAll(client.models.PayrollImport);
  const allAmort = await listAll(client.models.AmortizationOverride);

  const projName = new Map<string, string>(allProjects.map((p) => [p.id, p.name]));
  const allocByProject = new Map<string, number>();
  for (const t of allTickets) {
    if (!t.projectId) continue;
    allocByProject.set(t.projectId, (allocByProject.get(t.projectId) ?? 0) + (t.allocatedAmount ?? 0));
  }
  const projectData = allProjects
    .filter((p) => p.isCapitalizable)
    .map((p) => ({ name: p.name, status: p.status, allocatedAmount: allocByProject.get(p.id) ?? 0 }))
    .filter((p) => p.allocatedAmount > 0);

  const periodImports = allImports
    .filter((i) => i.year === year)
    .sort((a, b) => new Date(a.payDate).getTime() - new Date(b.payDate).getTime());
  const entriesByImport = new Map<string, any[]>();
  for (const e of allEntries) {
    const arr = entriesByImport.get(e.payrollImportId) ?? [];
    arr.push(e);
    entriesByImport.set(e.payrollImportId, arr);
  }
  const devName = new Map<string, string>(developers.map((d) => [d.id, d.name]));

  const payrollData = periodImports.map((pi) => {
    const entries = entriesByImport.get(pi.id) ?? [];
    const gross = entries.reduce((s, e) => s + e.grossSalary, 0);
    const fringe = gross * (pi.fringeBenefitRate ?? 0);
    return { label: pi.label, grossWages: gross, fringeAmount: fringe, netCost: gross + fringe };
  });

  const devCostMap: Record<string, { name: string; netAllocatedCost: number }> = {};
  for (const pi of periodImports) {
    for (const e of entriesByImport.get(pi.id) ?? []) {
      if (!devCostMap[e.developerId]) {
        devCostMap[e.developerId] = { name: devName.get(e.developerId) ?? "Unknown", netAllocatedCost: 0 };
      }
      devCostMap[e.developerId].netAllocatedCost += e.grossSalary * (1 + (pi.fringeBenefitRate ?? 0));
    }
  }
  const qreData = Object.values(devCostMap).filter((d) => d.netAllocatedCost > 0);

  const amortData = allAmort
    .filter((a) => a.year === year && (monthVal ? a.month === monthVal : true))
    .map((a) => ({ projectName: projName.get(a.projectId) ?? "Unknown", month: a.month, year: a.year, charge: a.charge }));

  const data: MemoData = { projects: projectData, payroll: payrollData, qre: qreData, amortization: amortData };
  const prompt = buildPrompt(memoType, year, monthVal, data, null, cfg.customSystemPrompt ?? null);

  const markdown = await callLlm(provider, model, prompt);
  if (!markdown || markdown.trim().length < 50) {
    throw new Error("The LLM returned an empty or unusable response. Try a different provider or a smaller prompt.");
  }

  const tiptapContent = sanitizeContent(markdownToTipTap(markdown));
  const memoCategory = category || memoType;
  const memoTitle =
    title ||
    `${memoType.replace(/_/g, " ")} — ${
      monthVal
        ? new Date(year, monthVal - 1).toLocaleString("en-US", { month: "long", year: "numeric" })
        : `FY ${year}`
    }`;

  const created = await client.models.PolicyMemo.create({
    title: memoTitle,
    category: memoCategory,
    year,
    // a.json() field — AWSJSON must be written as a JSON string.
    content: JSON.stringify(tiptapContent),
  });

  return created.data as any;
};
