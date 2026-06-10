/* eslint-disable @typescript-eslint/no-explicit-any */
/** GitHub PR sync — ported from src/app/api/integrations/github/sync POST. */
const GITHUB_API_VERSION = "2022-11-28";
const PER_PAGE = 100;

interface GitHubPR { number: number; title: string; user: { login: string }; merged_at: string | null; html_url: string; updated_at?: string }

/**
 * ONE classification rule for closed PRs, shared by this sync and the webhook
 * (the two previously contradicted each other and re-flipped each other's rows):
 *  - not merged            → EXPENSE (abandoned work is never an asset)
 *  - merged, cap project   → CAPITALIZE
 *  - merged, non-cap proj  → EXPENSE
 *  - merged, unmapped repo → UNCLASSIFIED (needs a human to map the repo)
 */
export function classifyPr(merged: boolean, project: { isCapitalizable?: boolean | null } | null): string {
  if (!merged) return "EXPENSE";
  if (!project) return "UNCLASSIFIED";
  return project.isCapitalizable ? "CAPITALIZE" : "EXPENSE";
}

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

async function fetchAllClosedPRs(owner: string, name: string, token: string, since: string | null): Promise<GitHubPR[]> {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": GITHUB_API_VERSION };
  const all: GitHubPR[] = [];
  let page = 1, hasMore = true;
  while (hasMore) {
    const url = `https://api.github.com/repos/${owner}/${name}/pulls?state=closed&per_page=${PER_PAGE}&sort=updated&direction=desc&page=${page}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`GitHub API ${res.status}: ${res.statusText}`);
    const prs = (await res.json()) as GitHubPR[];
    // High-water mark: results are sorted by updated desc, so once a page dips
    // below the last sync we have everything that changed. Without this every
    // run re-fetched the repo's ENTIRE closed-PR history.
    for (const pr of prs) {
      if (since && pr.updated_at && pr.updated_at < since) { hasMore = false; break; }
      all.push(pr);
    }
    if (prs.length < PER_PAGE) hasMore = false;
    page++;
  }
  return all;
}

export async function githubSync(client: any): Promise<any> {
  const m = client.models;
  const token = process.env.GITHUB_TOKEN;
  if (!token || token.startsWith("placeholder")) return { error: "GITHUB_TOKEN not set (configure it in APP_SECRETS)." };

  const repos = (await listAll(m.GitHubRepo)).filter((r: any) => r.isActive);
  if (repos.length === 0) return { synced: 0, message: "No repos connected" };
  const projectById = new Map((await listAll(m.Project)).map((p: any) => [p.id, p]));
  const existingEvents = await listAll(m.GitHubEvent);
  const eventByGithubId = new Map(existingEvents.map((e: any) => [e.githubId, e]));
  const lastSync = (await listAll(m.GlobalConfig, { filter: { key: { eq: "GITHUB_LAST_SYNC" } } }))[0]?.value ?? null;

  let totalSynced = 0;
  const errors: string[] = [];
  for (const repo of repos) {
    try {
      const prs = await fetchAllClosedPRs(repo.owner, repo.name, token, lastSync);
      for (const pr of prs) {
        const project = repo.projectId ? projectById.get(repo.projectId) ?? null : null;
        const classification = classifyPr(!!pr.merged_at, project);
        const effectiveProjectId = project ? repo.projectId : null;
        const githubId = `${repo.owner}/${repo.name}#${pr.number}`;
        const mergedAt = pr.merged_at ? new Date(pr.merged_at).toISOString() : null;
        const existing = eventByGithubId.get(githubId);
        if (existing) await m.GitHubEvent.update({ id: existing.id, mergedAt, classification, projectId: effectiveProjectId });
        else await m.GitHubEvent.create({ eventType: "PR", githubId, repoOwner: repo.owner, repoName: repo.name, title: pr.title, author: pr.user.login, url: pr.html_url, mergedAt, classification, projectId: effectiveProjectId, repoId: repo.id });
        totalSynced++;
      }
    } catch (repoErr) {
      errors.push(`${repo.owner}/${repo.name}: ${repoErr instanceof Error ? repoErr.message : "sync failed"}`);
    }
  }
  // update GITHUB_LAST_SYNC (paginated filtered read — limit:1 + filter misses rows)
  const cfg = (await listAll(m.GlobalConfig, { filter: { key: { eq: "GITHUB_LAST_SYNC" } } }))[0];
  const nowIso = new Date().toISOString();
  if (cfg) await m.GlobalConfig.update({ id: cfg.id, value: nowIso });
  else await m.GlobalConfig.create({ key: "GITHUB_LAST_SYNC", value: nowIso, label: "GitHub Last Sync" });

  return { synced: totalSynced, repos: repos.length, errors: errors.length ? errors : undefined };
}
