/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * GitHub integration endpoints. Data-only handlers (events list, repo mapping
 * CRUD, sync status) run client-side against Amplify Data; the actual PR sync
 * delegates to the github-sync Lambda (calls the GitHub API server-side).
 * Ported from src/app/api/integrations/github/*.
 */
import { client, listAll, findGlobalConfig } from "./_shared";

// Short-lived cache: pagination is client-side over the full table, so every
// page click used to re-download the entire GitHubEvent history.
let eventsCache: { at: number; rows: any[] } | null = null;
const EVENTS_CACHE_MS = 30_000;
async function allGitHubEvents(): Promise<any[]> {
  if (eventsCache && Date.now() - eventsCache.at < EVENTS_CACHE_MS) return eventsCache.rows;
  const rows = await listAll(client.models.GitHubEvent);
  eventsCache = { at: Date.now(), rows };
  return rows;
}

export async function githubEvents(query: URLSearchParams): Promise<any> {
  const classification = query.get("classification");
  const page = parseInt(query.get("page") || "1", 10);
  const perPage = 50;
  const all = await allGitHubEvents();
  const filtered = classification && classification !== "ALL" ? all.filter((e) => e.classification === classification) : all;
  filtered.sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime());
  const events = filtered.slice((page - 1) * perPage, page * perPage);
  const summaryMap = new Map<string, number>();
  for (const e of all) summaryMap.set(e.classification ?? "UNCLASSIFIED", (summaryMap.get(e.classification ?? "UNCLASSIFIED") ?? 0) + 1);
  const summary = Array.from(summaryMap.entries()).map(([classification, count]) => ({ classification, _count: { _all: count } }));
  return { events, total: filtered.length, page, perPage, summary };
}

export async function githubRepos(): Promise<any> {
  const [repos, projects] = await Promise.all([
    listAll(client.models.GitHubRepo),
    listAll(client.models.Project, { filter: { isCapitalizable: { eq: true } } }),
  ]);
  repos.sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime());
  return {
    repos,
    projects: projects.sort((a, b) => String(a.name).localeCompare(String(b.name))).map((p) => ({ id: p.id, name: p.name, epicKey: p.epicKey, status: p.status })),
  };
}

export async function addGithubRepo(body: any): Promise<any> {
  const owner = String(body.owner).trim();
  const name = String(body.name).trim();
  const existing = (await listAll(client.models.GitHubRepo)).find((r) => r.owner === owner && r.name === name);
  if (existing) return (await client.models.GitHubRepo.update({ id: existing.id, projectId: body.projectId || null, isActive: true })).data;
  return (await client.models.GitHubRepo.create({ owner, name, projectId: body.projectId || null, isActive: true })).data;
}

export async function deleteGithubRepo(body: any): Promise<any> {
  await client.models.GitHubRepo.delete({ id: body.id });
  return { ok: true };
}

export async function patchGithubRepo(body: any): Promise<any> {
  return (await client.models.GitHubRepo.update({ id: body.id, projectId: body.projectId || null })).data;
}

export async function githubSyncStatus(): Promise<any> {
  const [cfg, repos, events] = await Promise.all([
    findGlobalConfig("GITHUB_LAST_SYNC"),
    listAll(client.models.GitHubRepo),
    listAll(client.models.GitHubEvent),
  ]);
  return { lastSync: cfg?.value || null, repoCount: repos.filter((r) => r.isActive).length, eventCount: events.length };
}
