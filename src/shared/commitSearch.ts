/**
 * The commit search box: plain words search commit messages, and a few prefixes narrow the search
 * (`author:`, `path:`, `code:`, `since:`, `until:`). A lone sha jumps to that commit. Values with
 * spaces go in double quotes. The server turns the result into fixed `git log` flags.
 */

export interface CommitQuery {
  /** Words searched for in commit messages, joined by single spaces; empty for none. */
  text: string;
  author: string | null;
  /** Files or folders the commits must have touched. */
  paths: string[];
  /** Text a commit must have added or removed (`git log -S`). */
  code: string | null;
  /** A date git understands (`--since`), from `2026-11-01` or a short form like `2w`. */
  since: string | null;
  until: string | null;
  /** A commit sha or sha prefix to show on its own. */
  sha: string | null;
  /** Parts of the query that could not be read, to show next to the box. */
  problems: string[];
}

/** The ref that stands for every local and remote branch, instead of a branch name. */
export const ALL_BRANCHES = "--all";

const UNITS: Record<string, string> = { d: "days", w: "weeks", m: "months", y: "years" };
const TOKEN = /(\w+):"([^"]*)"|(\w+):(\S+)|"([^"]*)"|(\S+)/g;
const PREFIXES = new Set(["author", "path", "code", "since", "until"]);

/** A date for `--since` or `--until`, or null when it is not one of the accepted forms. */
export function searchDate(value: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  if (value === "today" || value === "yesterday") return value === "today" ? "midnight" : "yesterday midnight";
  const short = /^(\d{1,4})([dwmy])$/.exec(value);
  return short ? `${short[1]} ${UNITS[short[2] as string]} ago` : null;
}

/** Read the text of the search box. */
export function parseCommitQuery(input: string): CommitQuery {
  const query: CommitQuery = {
    text: "",
    author: null,
    paths: [],
    code: null,
    since: null,
    until: null,
    sha: null,
    problems: [],
  };
  const words: string[] = [];
  for (const match of input.matchAll(TOKEN)) {
    const prefix = (match[1] ?? match[3])?.toLowerCase();
    const value = match[2] ?? match[4] ?? "";
    if (prefix === undefined || !PREFIXES.has(prefix)) {
      const word = match[5] ?? match[6] ?? match[0];
      // a prefix still being typed ("author:") is nothing yet; an unknown one ("fix:parser") is text
      if (!PREFIXES.has(/^(\w+):$/.exec(word)?.[1]?.toLowerCase() ?? "")) words.push(word);
      continue;
    }
    if (!value) continue;
    if (prefix === "author") query.author = value;
    else if (prefix === "path") query.paths.push(value.replace(/^\.\//, ""));
    else if (prefix === "code") query.code = value;
    else {
      const date = searchDate(value);
      if (date) query[prefix as "since" | "until"] = date;
      else query.problems.push(`${prefix}:${value} is not a date (use 2026-11-01, 3d, 2w, 6m or 1y)`);
    }
  }
  const text = words.join(" ").trim();
  const onlyText = !query.author && query.paths.length === 0 && !query.code && !query.since && !query.until;
  if (onlyText && /^[0-9a-f]{7,40}$/i.test(text)) query.sha = text.toLowerCase();
  else query.text = text;
  return query;
}

/** True when the query asks for nothing, so the plain history is shown. */
export function isEmptyQuery(query: CommitQuery): boolean {
  return (
    !query.text &&
    !query.author &&
    query.paths.length === 0 &&
    !query.code &&
    !query.since &&
    !query.until &&
    !query.sha
  );
}
