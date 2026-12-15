/** Compare required manifest declarations on fetched branches with stable release tags. */

import { existsSync, readFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { buildRows, type RepoRow } from "../shared/board.ts";
import type { Snapshot } from "../shared/types.ts";
import {
  admitsRelease,
  compareDriftVersions,
  type DriftBoard,
  type DriftEcosystem,
  type DriftGroup,
  type DriftRepo,
  type DriftTarget,
  driftSuggestion,
  stableTagVersion,
} from "../shared/versionDrift.ts";
import { isRecord, writePrivate } from "./config.ts";
import { git } from "./git.ts";
import {
  defaultRef,
  driftReleaseTags,
  fileAt,
  MAX_MANIFEST_BYTES,
  type ManifestFile,
  manifestFile,
  normaliseName,
} from "./releases.ts";

const FILES = { python: "pyproject.toml", npm: "package.json" } as const;

interface DriftClone {
  row: RepoRow;
  path: string;
  branch: string;
  sha: string;
  manifests: Record<DriftEcosystem, ManifestFile | null>;
}

export interface SavedBump {
  id: string;
  target: DriftTarget;
  repos: { key: string; name: string; worktree?: string }[];
}

/** Read the persisted plan, if one exists. Progress is derived from the fetched manifests. */
export function loadBump(file: string | null): SavedBump | null {
  if (file === null) return null;
  try {
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      saved === null ||
      (isRecord(saved) &&
        typeof saved.id === "string" &&
        Array.isArray(saved.repos) &&
        saved.repos.length > 0 &&
        saved.repos.every(
          (repo: unknown) =>
            isRecord(repo) &&
            typeof repo.key === "string" &&
            typeof repo.name === "string" &&
            (repo.worktree === undefined || typeof repo.worktree === "string"),
        ) &&
        isRecord(saved.target) &&
        typeof saved.target.upstream === "string" &&
        typeof saved.target.package === "string" &&
        (saved.target.ecosystem === "python" || saved.target.ecosystem === "npm") &&
        typeof saved.target.tag === "string" &&
        typeof saved.target.version === "string")
    )
      return saved as SavedBump | null;
    throw new Error("Invalid bump run");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Save the selected repositories and target together before publishing a change to the run. */
export function saveBump(file: string | null, run: SavedBump | null): void {
  if (file) writePrivate(file, JSON.stringify(run));
}

const ecosystems = ["python", "npm"] as const;

async function readClone(row: RepoRow): Promise<DriftClone | null> {
  const path = row.local?.path;
  if (!path) return null;
  const { ref, branch } = await defaultRef(path, row.remote?.defaultBranch ?? null);
  if (!branch || ref === "HEAD") return null;
  const sha = await git(path, ["rev-parse", "--verify", ref])
    .then((out) => out.trim())
    .catch(() => null);
  if (!sha) return null;
  const [python, npm] = await Promise.all(ecosystems.map((ecosystem) => fileAt(path, sha, FILES[ecosystem])));
  return {
    row,
    path,
    branch,
    sha,
    manifests: { python: python ? manifestFile(python, "python") : null, npm: npm ? manifestFile(npm, "npm") : null },
  };
}

function measure(clone: DriftClone, target: DriftTarget): DriftRepo {
  const manifest = clone.manifests[target.ecosystem];
  const wanted = normaliseName(target.package, target.ecosystem);
  const declarations =
    manifest?.declarations.filter((declaration) => !declaration.optional && declaration.name === wanted) ?? [];
  const checked = declarations.map((declaration) => ({
    declaration,
    admits: !declaration.registry ? null : admitsRelease(declaration.spec, target.ecosystem, target.version),
  }));
  const requirements = checked.flatMap(({ declaration, admits }) =>
    admits !== false
      ? []
      : [
          {
            id: declaration.id,
            file: FILES[target.ecosystem],
            line: declaration.line,
            current: declaration.current,
            suggested: driftSuggestion(declaration.current, declaration.spec.trim(), target),
          },
        ],
  );
  const status = requirements.length
    ? "blocked"
    : !manifest || checked.some(({ admits }) => admits === null)
      ? "unknown"
      : "done";
  return { key: clone.row.key, name: clone.row.name, defaultBranch: clone.branch, requirements, status, lockFiles: [] };
}

async function measureSavedRepo(
  repo: SavedBump["repos"][number],
  clone: DriftClone | undefined,
  target: DriftTarget,
): Promise<DriftRepo> {
  if (!clone) return { ...repo, defaultBranch: null, requirements: [], lockFiles: [], status: "unknown" };
  const result = measure(clone, target);
  if (!clone.manifests[target.ecosystem]) {
    // Only a verified deletion counts when the manifest itself cannot be read.
    const entry = await git(clone.path, ["ls-tree", clone.sha, "--", FILES[target.ecosystem]]).catch(() => null);
    return entry === "" ? { ...result, status: "done" } : result;
  }

  const worktrees = clone.row.local?.worktrees ?? [];
  const worktree =
    worktrees.find(({ path }) => path === repo.worktree) ??
    worktrees.find(({ path }) => path === clone.path) ??
    worktrees[0];
  if (!worktree) return result;
  const resolved = { ...result, worktree: worktree.path };
  if (result.status !== "blocked") return resolved;

  const file = path.join(worktree.path, FILES[target.ecosystem]);
  const text = await lstat(file)
    .then((info) => (info.isFile() && info.size <= MAX_MANIFEST_BYTES ? readFile(file, "utf8") : null))
    .catch(() => null);
  const local = text ? manifestFile(text, target.ecosystem) : null;
  const lock = target.ecosystem === "python" ? "uv.lock" : "package-lock.json";
  return {
    ...resolved,
    requirements: result.requirements.map((requirement) => {
      const byId = local?.declarations.find(({ id }) => id === requirement.id);
      if (target.ecosystem === "npm" || byId?.current === requirement.current) {
        return { ...requirement, editorLine: byId?.line ?? null };
      }
      const root = requirement.id.slice(0, requirement.id.lastIndexOf(":") + 1);
      const candidates = local?.declarations.filter(({ id }) => id.slice(0, id.lastIndexOf(":") + 1) === root) ?? [];
      const sameText = candidates.find(({ current }) => current === requirement.current);
      const unique = candidates.length === 1 ? candidates[0] : undefined;
      return { ...requirement, editorLine: (sameText ?? unique)?.line ?? null };
    }),
    lockFiles: existsSync(path.join(worktree.path, lock)) ? [lock] : [],
  };
}

/** Build the drift groups and verify the saved run against the same fetched default branches. */
export async function versionDrift(snapshot: Snapshot, hidden: string[], run: SavedBump | null): Promise<DriftBoard> {
  const rows = buildRows(snapshot).filter((row) => row.local && !hidden.includes(row.key));
  const reads = await Promise.all(rows.map(readClone));
  const clones = reads.filter((clone): clone is DriftClone => clone !== null);
  const train = clones.filter(({ manifests }) => ecosystems.some((ecosystem) => manifests[ecosystem]?.name));
  const targets = await Promise.all(
    train.map(async (clone): Promise<DriftTarget[]> => {
      // When nobody requires any of these packages there is no tag to compare.
      const packages = ecosystems.flatMap((ecosystem) => {
        const name = clone.manifests[ecosystem]?.name;
        if (!name) return [];
        const wanted = normaliseName(name, ecosystem);
        return train.some(
          (downstream) =>
            downstream !== clone &&
            downstream.manifests[ecosystem]?.declarations.some(
              (declaration) => !declaration.optional && declaration.name === wanted,
            ),
        )
          ? [{ ecosystem, name }]
          : [];
      });
      if (!packages.length) return [];
      const tags = await driftReleaseTags(clone.path, clone.sha).catch(() => []);
      return packages.flatMap(({ ecosystem, name }) => {
        const latest = tags
          .flatMap(({ tag, matchesWorkflow }) => {
            const version = stableTagVersion(tag, ecosystem, name, matchesWorkflow);
            return version ? [{ tag, version }] : [];
          })
          .sort((a, b) => compareDriftVersions(b.version, a.version, ecosystem))[0];
        return latest ? [{ upstream: clone.row.key, package: name, ecosystem, ...latest }] : [];
      });
    }),
  );
  const groups = targets.flat().flatMap((target): DriftGroup[] => {
    const repos = train
      .filter((clone) => clone.row.key !== target.upstream)
      .map((clone) => measure(clone, target))
      .filter((repo) => repo.status === "blocked");
    return repos.length ? [{ ...target, repos }] : [];
  });
  return {
    groups,
    run: run && {
      id: run.id,
      target: run.target,
      repos: await Promise.all(
        run.repos.map((repo) =>
          measureSavedRepo(
            repo,
            clones.find(({ row }) => row.key === repo.key),
            run.target,
          ),
        ),
      ),
    },
  };
}
