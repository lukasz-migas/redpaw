/**
 * The versions of a package on PyPI or npm, for the registry step of a release run (ADR 0021).
 * The only reads outside GitHub: no token, and nothing about the user is sent.
 */

import type { ReleasePackage } from "../shared/types.ts";
import { normaliseName } from "./releases.ts";

const TIMEOUT_MS = 20_000;

/** The versions of a package on its public registry, or null when the registry does not have it. */
export type VersionLookup = (ecosystem: ReleasePackage["ecosystem"], name: string) => Promise<string[] | null>;

/**
 * Read from PyPI's simple index as JSON (PEP 691 and 700, which list every version) or npm's
 * abbreviated package document, by the name as written (npm still has some old names with capitals).
 * A 404 means the registry does not have the package, yet or at all; any other failure throws.
 */
export const publishedVersions: VersionLookup = async (ecosystem, name) => {
  const url =
    ecosystem === "python"
      ? `https://pypi.org/simple/${normaliseName(name, "python")}/`
      : `https://registry.npmjs.org/${name.replace("/", "%2f")}`;
  const accept = ecosystem === "python" ? "application/vnd.pypi.simple.v1+json" : "application/vnd.npm.install-v1+json";
  const response = await fetch(url, {
    headers: { Accept: accept, "User-Agent": "redpaw" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status} ${response.statusText}`);
  const body = (await response.json()) as { versions?: unknown };
  if (ecosystem === "python") return Array.isArray(body.versions) ? body.versions.map(String) : [];
  return body.versions && typeof body.versions === "object" ? Object.keys(body.versions) : [];
};
