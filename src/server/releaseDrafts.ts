/** GitHub releases used by the release train. Draft writes only create a draft or edit its body. */

import type { ReleaseDraftStatus, ReleaseLinkState } from "../shared/releases.ts";
import { GitHubError, graphql, type Json, restGet, restSend } from "./github.ts";

function releaseLink(raw: Json): ReleaseLinkState {
  return { id: raw.id, tag: raw.tag_name, draft: raw.draft, url: raw.html_url };
}

/** Recent releases for the cards and the tag picker. Exact lookups also find older drafts. */
export async function recentReleases(slug: string): Promise<ReleaseLinkState[]> {
  const releases: Json[] = await restGet(null, `/repos/${slug}/releases?per_page=100`);
  return releases.map(releaseLink);
}

async function optionalGet(path: string): Promise<Json> {
  try {
    return await restGet(null, path);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
}

const DRAFT_QUERY = `query ReleaseDraft($owner: String!, $name: String!, $tag: String!) {
  repository(owner: $owner, name: $name) { release(tagName: $tag) { databaseId } }
}`;

async function releaseByTag(slug: string, tag: string): Promise<Json> {
  const path = `/repos/${slug}/releases`;
  const published = await optionalGet(`${path}/tags/${encodeURIComponent(tag)}`);
  if (published) return published;
  // GitHub's REST lookup by tag only finds published releases. GitHub CLI also uses GraphQL
  // to find the database ID for a pending tag, then uses REST to read the draft by ID.
  const [owner, name] = slug.split("/");
  const result = await graphql(DRAFT_QUERY, { owner, name, tag });
  if (!result.data.repository || result.errors?.length) {
    throw new Error(result.errors?.[0]?.message ?? `GitHub could not read releases for ${slug}`);
  }
  const id = result.data.repository.release?.databaseId;
  return typeof id === "number" ? optionalGet(`${path}/${id}`) : null;
}

async function tagCommit(slug: string, tag: string): Promise<string | null> {
  const ref = `tags/${tag}`;
  const value = await optionalGet(`/repos/${slug}/git/ref/${encodeURIComponent(ref)}`);
  if (!value) return null;
  let object = value.object;
  while (object?.type === "tag") {
    object = (await restGet(null, `/repos/${slug}/git/tags/${object.sha}`)).object;
  }
  if (object?.type !== "commit" || typeof object.sha !== "string") {
    throw new Error(`GitHub tag ${tag} does not point to a commit`);
  }
  return object.sha;
}

/** Read GitHub's current default-branch commit. */
export async function releaseHead(slug: string): Promise<string | null> {
  const [owner, name] = slug.split("/");
  const result = await graphql(
    `query ReleaseHead($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { defaultBranchRef { target { oid } } }
    }`,
    { owner, name },
  );
  if (!result.data.repository || result.errors?.length) {
    throw new Error(result.errors?.[0]?.message ?? `GitHub could not read the default branch of ${slug}`);
  }
  return result.data.repository.defaultBranchRef?.target?.oid ?? null;
}

/** Read a release by exact tag, preferring the commit of the Git tag to target_commitish. */
export async function releaseDraftStatus(slug: string, tag: string): Promise<ReleaseDraftStatus> {
  const [raw, tagSha] = await Promise.all([releaseByTag(slug, tag), tagCommit(slug, tag)]);
  if (!raw || raw.tag_name !== tag) return { release: null, tagSha };
  const target: string = raw.target_commitish ?? "";
  let sha = tagSha;
  if (!sha && target) {
    sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(target)
      ? target
      : ((await optionalGet(`/repos/${slug}/commits/${encodeURIComponent(target)}`))?.sha ?? null);
  }
  const assets: Json[] = raw.assets ?? [];
  return {
    tagSha,
    release: {
      ...releaseLink(raw),
      notes: raw.body ?? "",
      sha,
      assets: assets.flatMap((asset) => (asset.state === "uploaded" ? [asset.name] : [])),
    },
  };
}

/** Create an unpublished GitHub release pinned to the assessed commit. */
export async function createReleaseDraft(slug: string, tag: string, sha: string, notes: string): Promise<void> {
  await restSend("POST", `/repos/${slug}/releases`, {
    tag_name: tag,
    target_commitish: sha,
    name: tag,
    body: notes,
    draft: true,
  });
}

/** Save a draft's notes without sending any fields that control publication or the tag. */
export async function editReleaseDraft(slug: string, id: number, notes: string): Promise<void> {
  const updated = await restSend("PATCH", `/repos/${slug}/releases/${id}`, { body: notes });
  if (updated?.draft === false) throw new Error("The release was published while GitHub saved the notes");
}
