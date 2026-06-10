/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/admin — ported from src/app/api/admin/route.ts. Manages the User
 * registry (now the app's allowlist + role source under Okta), the ACCESS_ROLES
 * permission matrix, and GlobalConfig. Password handling is dropped — auth is
 * Okta; a User row is purely an allowlist + role assignment keyed by email.
 */
import { client, listAll, findGlobalConfig } from "./_shared";

export const DEFAULT_ROLES = [
  {
    id: "ADMIN",
    name: "Super Administrator",
    isSystem: true,
    permissions: [
      "VIEW_DASHBOARD", "VIEW_REPORTS", "VIEW_ENGINEERING_HEALTH", "VIEW_TEAM_VIEW",
      "VIEW_PAYROLL_SUMMARY", "VIEW_PAYROLL_DETAIL", "VIEW_COST_ALLOCATION", "MANAGE_PAYROLL_IMPORTS",
      "VIEW_PROJECTS", "EDIT_PROJECTS", "VIEW_TICKETS",
      "VIEW_ACCOUNTING", "MANAGE_PERIODS",
      "VIEW_AUDIT", "MANAGE_SOC2",
      "MANAGE_INTEGRATIONS", "MANAGE_USERS", "EDIT_SYSTEM_CONFIG",
    ],
  },
  {
    id: "VIEWER",
    name: "View-Only Base",
    isSystem: true,
    permissions: [
      "VIEW_DASHBOARD", "VIEW_REPORTS", "VIEW_ENGINEERING_HEALTH", "VIEW_TEAM_VIEW",
      "VIEW_PAYROLL_SUMMARY", "VIEW_PROJECTS", "VIEW_TICKETS",
    ],
  },
];

async function upsertConfig(key: string, value: string, label: string): Promise<void> {
  const existing = await findGlobalConfig(key);
  if (existing) await client.models.GlobalConfig.update({ id: existing.id, value });
  else await client.models.GlobalConfig.create({ key, value, label });
}

async function loadRoles(): Promise<any[]> {
  const cfg = await findGlobalConfig("ACCESS_ROLES");
  if (cfg?.value) {
    try {
      return JSON.parse(cfg.value);
    } catch {
      /* fall through */
    }
  }
  return DEFAULT_ROLES;
}

/**
 * Default GlobalConfig rows — mirrors the source app's prisma/seed.ts (which
 * never ran against this database; data migration was deferred). The admin
 * Logic Matrix card only renders rows that EXIST, so on first load we create
 * any missing defaults. Idempotent: existing rows are never overwritten.
 * MEETING_TIME_RATE isn't in the original seed but is part of the Logic
 * Matrix card; seeded at the engine default (0) so it's editable in the UI.
 */
const SEED_CONFIGS = [
  // Seed value MUST match the engine's code default (0.25) — seeding 0.28 here
  // silently shifted every loaded-cost figure by 3 points the first time
  // anyone opened the Admin page.
  { key: "FRINGE_BENEFIT_RATE", value: "0.25", label: "Fringe Benefit Rate (multiplier on salary)" },
  { key: "DEFAULT_AMORTIZATION_LIFE", value: "36", label: "Default Amortization Life (months)" },
  { key: "CAPITALIZATION_THRESHOLD", value: "0", label: "Capitalization Threshold Override ($)" },
  { key: "ACCOUNTING_STANDARD", value: "ASC_350_40", label: "Active Accounting Standard" },
  { key: "BUG_SP_FALLBACK", value: "1", label: "Bug Story Point (Fallback)" },
  { key: "OTHER_SP_FALLBACK", value: "1", label: "Other Task Story Point (Fallback)" },
  { key: "MEETING_TIME_RATE", value: "0", label: "Meeting Time Rate (Disqualifier)" },
];

export async function getAdmin(): Promise<any> {
  let configs = await listAll(client.models.GlobalConfig);
  const [users, roles] = await Promise.all([
    listAll(client.models.User),
    loadRoles(),
  ]);
  const presentKeys = new Set(configs.map((c: any) => c.key));
  const missing = SEED_CONFIGS.filter((s) => !presentKeys.has(s.key));
  if (missing.length > 0) {
    const created = await Promise.all(
      missing.map(async (s) => (await client.models.GlobalConfig.create(s)).data),
    );
    configs = [...configs, ...created.filter(Boolean)];
  }
  configs.sort((a, b) => String(a.key).localeCompare(String(b.key)));
  users.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  return {
    configs: configs.map((c) => ({ id: c.id, key: c.key, value: c.value, label: c.label })),
    users: users.map((u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.createdAt })),
    roles,
  };
}

export async function putAdmin(body: any): Promise<any> {
  if (body.type === "config") {
    await upsertConfig(body.key, String(body.value), body.label || body.key);
  } else if (body.type === "roles_array") {
    await upsertConfig("ACCESS_ROLES", JSON.stringify(body.roles), "Dynamic Access Matrix Arrays");
  } else if (body.type === "user_role") {
    const roles = await loadRoles();
    if (!roles.find((r: { id: string }) => r.id === body.role)) throw new Error("Invalid role specified.");
    await client.models.User.update({ id: body.id, role: body.role });
  }
  return { success: true };
}

export async function postAdmin(body: any): Promise<any> {
  const { email, name, role } = body;
  const roles = await loadRoles();
  if (!roles.find((r: any) => r.id === role)) throw new Error("Invalid role specified.");
  const user = (
    await client.models.User.create({ email: String(email).toLowerCase().trim(), name, role })
  ).data;
  return { success: true, user };
}
