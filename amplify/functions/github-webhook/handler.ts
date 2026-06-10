/* eslint-disable @typescript-eslint/no-explicit-any */
import { getAmplifyDataClientConfig } from "@aws-amplify/backend/function/runtime";
import { env } from "$amplify/env/github-webhook";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../data/resource";
import { createHmac, timingSafeEqual } from "node:crypto";
import { classifyPr } from "../github-sync/sync";

const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

// Minimal Lambda function-URL event shape (avoids a @types/aws-lambda dep).
interface FnUrlEvent {
  body?: string | null;
  isBase64Encoded?: boolean;
  headers?: Record<string, string | undefined>;
}
interface FnUrlResult {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
}
const json = (statusCode: number, obj: unknown): FnUrlResult => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(obj),
});

/** Paginate a filtered list to completion. `limit: 1` + filter is broken on
 *  DynamoDB (limit caps rows scanned BEFORE the filter), which made these
 *  lookups miss existing rows and create duplicates on webhook redelivery. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function findFirst(model: any, filter: Record<string, unknown>): Promise<any | null> {
  let nextToken: string | null | undefined = undefined;
  do {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res: any = await model.list({ filter, nextToken, limit: 1000 });
    if (res?.data?.length) return res.data[0];
    nextToken = res?.nextToken;
  } while (nextToken);
  return null;
}

export const handler = async (event: FnUrlEvent): Promise<FnUrlResult> => {
  // ── Verify HMAC-SHA256 signature before processing (the URL has no auth) ──
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    console.error("GITHUB_WEBHOOK_SECRET is not set — rejecting webhook");
    return json(500, { error: "Webhook secret not configured" });
  }

  const headers = event.headers ?? {};
  const signature = headers["x-hub-signature-256"] ?? headers["X-Hub-Signature-256"];
  if (!signature) return json(401, { error: "Missing signature" });

  // Function URLs base64-encode non-text bodies — decode before HMAC + parse.
  const rawBody = event.body
    ? event.isBase64Encoded
      ? Buffer.from(event.body, "base64").toString("utf8")
      : event.body
    : "";

  const expectedSig = "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
  try {
    const sigBuf = Buffer.from(signature, "utf8");
    const expBuf = Buffer.from(expectedSig, "utf8");
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return json(401, { error: "Invalid signature" });
    }
  } catch {
    return json(401, { error: "Signature verification failed" });
  }

  // ── Parse verified payload ────────────────────────────────────────────
  try {
    const payload = JSON.parse(rawBody);
    const action = payload.action as string;
    const pr = payload.pull_request;
    const repository = payload.repository;

    if (!pr || action !== "closed") return json(200, { skipped: true });

    const repoOwner = repository.owner.login as string;
    const repoName = repository.name as string;
    const mergedAt = (pr.merged_at as string | null) ?? null;

    // GitHubRepo lookup (composite owner+name)
    const repo = await findFirst(client.models.GitHubRepo, {
      owner: { eq: repoOwner },
      name: { eq: repoName },
    });

    // Shared rule with github-sync — the two paths previously classified the
    // same PR in opposite ways and re-flipped each other's rows.
    let project: { isCapitalizable?: boolean | null } | null = null;
    let projectId: string | null = null;
    if (repo?.projectId) {
      project = (await client.models.Project.get({ id: repo.projectId })).data;
      projectId = project ? repo.projectId : null;
    }
    const classification = classifyPr(!!mergedAt, project);

    // Upsert by githubId (no native upsert in Amplify Data → list-then-write)
    const githubId = `${repoOwner}/${repoName}#${pr.number}`;
    const mergedIso = mergedAt ? new Date(mergedAt).toISOString() : null;
    const existing = await findFirst(client.models.GitHubEvent, { githubId: { eq: githubId } });

    if (existing) {
      await client.models.GitHubEvent.update({ id: existing.id, mergedAt: mergedIso, classification, projectId });
    } else {
      await client.models.GitHubEvent.create({
        eventType: "PR",
        githubId,
        repoOwner,
        repoName,
        title: pr.title,
        author: pr.user.login,
        url: pr.html_url,
        mergedAt: mergedIso,
        classification,
        projectId,
        repoId: repo?.id ?? null,
      });
    }

    return json(200, { received: true, classification });
  } catch (e) {
    console.error("GitHub webhook error:", e);
    return json(500, { error: "Webhook failed" });
  }
};
