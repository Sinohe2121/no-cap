/* eslint-disable @typescript-eslint/no-explicit-any */
/** GitHub PR sync — ported from src/app/api/integrations/github/sync POST. */
const GITHUB_API_VERSION = "2022-11-28";
const PER_PAGE = 100;

interface GitHubPR { number: number; title: string; user: { login: string }; merged_at: string | null; html_url: string }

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

async function fetchAllClosedPRs(owner: string, name: string, token: string): Promise<GitHubPR[]> {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": GITHUB_API_VERSION };
  const all: GitHubPR[] = [];
  let page = 1, hasMore = true;
  while (hasMore) {
    const url = `https://api.github.com/repos/${owner}/${name}/pulls?state=closed&per_page=${PER_PAGE}&sort=updated&direction=desc&page=${page}`;
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`GitHub API ${res.status}: ${res.statusText}`);
    const prs = (await res.json()) as GitHubPR[];
    all.push(...prs);
    hasMore = prs.length === PER_PAGE;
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
  const capProjectIds = new Set((await listAll(m.Project, { filter: { isCapitalizable: { eq: true } } })).map((p: any) => p.id));
  const existingEvents = await listAll(m.GitHubEvent);
  const eventByGithubId = new Map(existingEvents.map((e: any) => [e.githubId, e]));

  let totalSynced = 0;
  const errors: string[] = [];
  for (const repo of repos) {
    try {
      const prs = await fetchAllClosedPRs(repo.owner, repo.name, token);
      for (const pr of prs) {
        const effectiveProjectId = repo.projectId && capProjectIds.has(repo.projectId) ? repo.projectId : null;
        const classification = pr.merged_at ? (effectiveProjectId ? "CAPITALIZE" : "UNCLASSIFIED") : "EXPENSE";
        const githubId = `${repo.owner}/${repo.name}#${pr.number}`;
        const mergedAt = pr.merged_at ? new Date(pr.merged_at).toISOString() : null;
        const existing = eventByGithubId.get(githubId);
        if (existing) await m.GitHubEvent.update({ id: existing.id, mergedAt, classification, projectId: effectiveProjectId });
        else await m.GitHubEvent.create({ eventType: "PR", githubId, repoOwner: repo.owner, repoName: repo.name, title: pr.title, author: pr.user.login, url: pr.html_url, mergedAt, classification, projectId: effectiveProjectId, repoId: repo.id });
        totalSynced++;
      }
    } catch (repoErr) {
      errors.push(`${repo.owner}/${repo.name}: sync failed`);
    }
  }
  // update GITHUB_LAST_SYNC (paginated filtered read — limit:1 + filter misses rows)
  const cfg = (await listAll(m.GlobalConfig, { filter: { key: { eq: "GITHUB_LAST_SYNC" } } }))[0];
  const nowIso = new Date().toISOString();
  if (cfg) await m.GlobalConfig.update({ id: cfg.id, value: nowIso });
  else await m.GlobalConfig.create({ key: "GITHUB_LAST_SYNC", value: nowIso, label: "GitHub Last Sync" });

  return { synced: totalSynced, repos: repos.length, errors: errors.length ? errors : undefined };
}
