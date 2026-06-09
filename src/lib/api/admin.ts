/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * /api/admin — ported from src/app/api/admin/route.ts. Manages the User
 * registry (now the app's allowlist + role source under Okta), the ACCESS_ROLES
 * permission matrix, and GlobalConfig. Password handling is dropped — auth is
 * Okta; a User row is purely an allowlist + role assignment keyed by email.
 */
import { client, listAll } from "./_shared";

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
  const existing = (await client.models.GlobalConfig.list({ filter: { key: { eq: key } }, limit: 1 })).data?.[0];
  if (existing) await client.models.GlobalConfig.update({ id: existing.id, value });
  else await client.models.GlobalConfig.create({ key, value, label });
}

async function loadRoles(): Promise<any[]> {
  const cfg = (await client.models.GlobalConfig.list({ filter: { key: { eq: "ACCESS_ROLES" } }, limit: 1 })).data?.[0];
  if (cfg?.value) {
    try {
      return JSON.parse(cfg.value);
    } catch {
      /* fall through */
    }
  }
  return DEFAULT_ROLES;
}

export async function getAdmin(): Promise<any> {
  const [configs, users, roles] = await Promise.all([
    listAll(client.models.GlobalConfig),
    listAll(client.models.User),
    loadRoles(),
  ]);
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
