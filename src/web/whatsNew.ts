/**
 * What changed in the app, shown once per browser after an update (components/WhatsNewDialog.tsx).
 *
 * To announce something, add a release at the top of `WHATS_NEW` with today's date as its id, and
 * one item per change. A picture is optional: put the file in `public/whats-new/` and give its
 * path from the site root (`/whats-new/<file>.png`); `imageDark` is used instead on a dark page
 * when it is given. Any format a browser shows in <img> works: PNG or WebP for a still, an animated
 * GIF (or animated WebP, which is far smaller) to show a new feature in action. Pictures look best
 * at 16:10, about 1600x1000 for a still and 800x500 for an animation, which plays in a loop; what
 * does not fit is cut off at the bottom.
 */

export interface WhatsNewItem {
  title: string;
  text: string;
  /** Screenshot or animated GIF for a light page, or for both when `imageDark` is missing. */
  image?: string;
  /** Screenshot or animated GIF for a dark page. */
  imageDark?: string;
}

export interface WhatsNewRelease {
  /** The day it shipped, as YYYY-MM-DD; also what "seen" is remembered by. */
  id: string;
  items: WhatsNewItem[];
}

/** Newest first. */
export const WHATS_NEW: WhatsNewRelease[] = [
  {
    id: "2026-12-08",
    items: [
      {
        title: "Repo health at a glance",
        text: "The Repositories tab has a Health column: for each clone, read from its default branch as last fetched, whether it has a license, a README, a CI workflow and Dependabot or Renovate, whether its requires-python or Node engines floor matches the rest of the board, whether a library has a release workflow and a recent tag, and whether its actions are on the newest major used anywhere on the board. Hover the column for what needs a look, sort by it, or open a repo's Health tab (h) for every check with a link to GitHub. Turn checks off, set when a release counts as stale, or pin the Python and Node floors in Settings, Repositories.",
      },
      {
        title: "Merge dependency updates in a batch",
        text: "Dependency updates, a new board tab (u), lists the open Renovate and Dependabot pull requests of every repository on the board, grouped by package and version, such as hono 4.13.24: 7 repos, 6 green, 1 failing. Merge the green ones of a group in one confirmed batch: each is approved and merged with its repository's merge method, and one that moved, has conflicts or that branch protection blocks is left open and reported. Turn on auto-merge for the ones still running their checks. A failing one links to its run.",
      },
      {
        title: "Release by pushing a tag",
        text: "Most libraries release from CI when a version tag is pushed. The release train now reads each repo's workflows and, where CI makes the release, offers Push tag: a plain tag at the commit CI passed on, pushed after you confirm, so the release only appears once the workflow has tested and published it. Where no workflow releases on a tag, Draft release on GitHub is still the main button.",
      },
      {
        title: "See everything redpaw ran",
        text: "Action history, the clock button in the header (or Open the action history in the palette), lists every commit, push, pull, fetch, merge, comment, rerun and prune redpaw made, from this computer or a paired device, with the time, repository and branch, and whether it worked. Open an entry for the git commands and GitHub requests it ran and the full error. Search, or narrow it to a time, kind, repository or failed only. Pull all and the like show as one line. Entries are kept for 180 days.",
      },
      {
        title: "A summary of your activity",
        text: "My activity now opens with cards for the range you pick: commits (and how many are pushed), lines added and deleted in your commits, pull requests opened, merged and reviewed, and issues opened and closed. Below them, a plot of the same counts per day (per hour for a single day) and one per repo; hover a bar to see what it holds.",
      },
      {
        title: "See what runs in the background",
        text: "Push, pull, fetch, commit, switching branches, starting work on an issue, rerunning or cancelling a run, and the writes to pull requests and issues now show a small toast at the bottom right while they run and say how they ended; a failure stays until you close it. Fetch all, Pull all, Prune and Commit in several repos show a progress bar in the toast, so you can close their dialog with Run in background and keep working while they finish, and Fetch on the release train does too. Each toast takes the colour of how it ended: green done, amber when only some repositories failed, red failed. A line along the bottom of a toast that closes by itself shows the time it has left, and stands still while the pointer is on it. A failure offers View in history, which opens the action history on what failed.",
      },
      {
        title: "Needs attention is your inbox",
        text: "Needs attention now lists the open issues assigned to you, the pull requests waiting for your review and the open items that mention you, in every repository on the board, not only among the newest of each repository (the newest 100 of each kind). Each opens its page in the app and is marked seen; one that changed since you saw it has a dot and counts on the tab. Mark seen without opening, filter by reason, repository or Unseen only, and save a filter under a name for later triage.",
      },
      {
        title: "See what a rerun changed",
        text: "The run page of a rerun sets its failed tests against the attempt before: newly failing, still failing, passed on rerun, and not run or unknown, each linked to its job and step on GitHub. A test whose job was not run again, or whose log has no results, is never counted as passed.",
      },
      {
        title: "Retry commit in several repos from the step that failed",
        text: "Commit in several repos now shows each repository's commit (with its sha), push and pull request apart. When a push or a pull request fails after the commit landed, Retry goes on from that step: it checks the commit is still there, skips a push origin already has, and takes an open pull request of the branch instead of opening a second. Repositories that succeeded are left alone, and the board refreshes them all once the batch ends.",
      },
      {
        title: "Prune finished worktrees",
        text: "Prune, in a repository's header or in the board header for every repository, lists the branches whose work landed in the default branch, merged directly or through a pull request (squash merges included), with the worktree each is in, its last commit and its changes. The checked ones are removed with their worktree folders, with a progress bar while it runs; the branch on GitHub stays. A worktree with uncommitted or untracked files is never removed.",
      },
      {
        title: "Browse and search every pull request",
        text: "A new Pull requests tab on the board (press p) searches the pull requests of all repositories on the board, open, merged, closed or all, newest first, with the same filters as the Issues tab: repository, label, assignee, author, Assigned to me and Created by me. #12 finds pull request 12 of the repositories searched. Each opens its page in the app. Search all pull requests on a repository's Pull requests tab opens it for that repository.",
      },
      {
        title: "A cache that cleans up after itself",
        text: "Opened CI reports, GitHub responses and AI summaries are no longer kept forever: each kind is dropped after its own number of days, or when it grows too large. Settings > General shows how much the cache holds and has a Clear cache button, which keeps your settings and paired devices.",
      },
    ],
  },
  {
    id: "2026-12-07",
    items: [
      {
        title: "Start work from an issue",
        text: "Start work on an open issue's page makes a branch named after the issue from the freshly fetched default branch, in a new worktree next to the clone or in a worktree without uncommitted changes. It can link the branch to the issue on GitHub and open it in your editor. The issue page lists its linked branches, and a pull request from one starts with Closes #N.",
      },
      {
        title: "Browse and search every issue",
        text: "The Issues tab of the board now searches the issues of all repositories on the board, open or closed, newest first, not only those assigned to you. Filter by repository, label, assignee or author, or use Assigned to me and Created by me. The search box also takes GitHub search qualifiers (other than repo:, org:, user: and owner:), and #12 finds issue 12 of the repositories searched. Results come 50 at a time, with Load more for the next ones. Search all issues on a repository's Issues tab opens it for that repository. The number on the tab still counts the open issues assigned to you.",
      },
      {
        title: "Pick files from the keyboard",
        text: "In the changed files of a worktree, the arrow keys move between files and Space or Enter checks or unchecks them. Shift with the arrows or a click, Cmd/Ctrl with a click, or Cmd/Ctrl+A picks several files, which Space, Enter or any of their checkboxes then check or uncheck together.",
      },
      {
        title: "Link issues and pull requests with #",
        text: "Type # in a pull request description, a comment, an issue, release notes or a commit description to pick an issue or pull request of the repo. Keep typing to narrow the list by number or title; Enter or Tab puts in the reference.",
      },
      {
        title: "Switch and create branches",
        text: "Click a worktree's branch name on the repo page to switch to another branch or create a new one. Uncommitted changes come along, so work started on main can be committed to the branch it belongs on.",
      },
    ],
  },
  {
    id: "2026-12-06",
    items: [
      {
        title: "Commands in the search",
        text: 'Search (/ or Cmd+K) now runs commands too: type "pull redpaw", "push", "fetch", "failed run" or "open in" followed by a repo name, or the name of any shortcut action. The result shows at the bottom right.',
      },
      {
        title: "More from the keyboard",
        text: "The search remembers what you chose last. Cmd+Enter opens a result on GitHub and Shift+Enter copies its link. You can copy a repo's path or branch, check out a pull request, and give pull, push, fetch, open and the latest failed run of the repository shown their own keys in the settings.",
      },
      {
        title: "Lists from the keyboard",
        text: "Press j and k to move down and up the rows of a board tab or a repository tab, Enter to open the row and o to open it on GitHub. The keys can be changed in the settings.",
      },
      {
        title: "A welcome tour",
        text: 'A short tour of the board and what you can do from it. Open it again any time from the footer or by searching for "tour".',
      },
    ],
  },
];

const SEEN_KEY = "redpaw-whats-new";

/** Id of the newest release seen in this browser, or null when none was. */
export function whatsNewSeen(): string | null {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return WHATS_NEW[0]?.id ?? null; // storage blocked: never nag
  }
}

/** Remember that every release up to the newest one was seen. */
export function markWhatsNewSeen(releases: WhatsNewRelease[] = WHATS_NEW): void {
  const newest = releases[0]?.id;
  if (!newest) return;
  try {
    localStorage.setItem(SEEN_KEY, newest);
  } catch {
    // not remembered; shown again next time
  }
}

/**
 * The releases to show by themselves: those newer than the one seen. A browser that has not seen
 * any (it was in use before this list existed) gets only the newest, not the whole history.
 */
export function unseenReleases(releases: WhatsNewRelease[], seen: string | null): WhatsNewRelease[] {
  if (seen === null) return releases.slice(0, 1);
  return releases.filter((release) => release.id > seen);
}
