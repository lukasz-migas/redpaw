/**
 * What changed in the app, shown once per browser after an update (components/WhatsNewDialog.tsx).
 *
 * Add one release per shipped update, newest first. Use the date as its ID and append a sequence
 * for another release that day, for example 2026-12-08.2. Add one item per change.
 * A picture is optional: put the file in `public/whats-new/` and give its
 * path from the site root (`/whats-new/<file>.png`); `imageDark` is used instead on a dark page
 * when it is given. Any format a browser shows in <img> works: PNG or WebP for a still, an animated
 * GIF (or animated WebP, which is far smaller) to show a new feature in action. For a longer clip,
 * give `video` (MP4 or WebM, a few seconds, no sound), which plays muted in a loop; `image` is then
 * its poster. Pictures and videos look best at 16:10, about 1600x1000 for a still and 1280x800 for
 * a video; what does not fit is cut off at the bottom.
 */

export interface WhatsNewItem {
  title: string;
  text: string;
  /** Pull request numbers for the project website's changelog. */
  pullRequests?: readonly number[];
  /** Screenshot or animated GIF for a light page, or for both when `imageDark` is missing. */
  image?: string;
  /** Screenshot or animated GIF for a dark page. */
  imageDark?: string;
  /** Short muted clip (MP4 or WebM) for a light page, or for both when `videoDark` is missing. */
  video?: string;
  /** Short muted clip for a dark page. */
  videoDark?: string;
}

export interface WhatsNewRelease {
  /** YYYY-MM-DD for the first release of the day, then YYYY-MM-DD.2, YYYY-MM-DD.3, etc. */
  id: string;
  items: WhatsNewItem[];
}

/** Newest first. */
export const WHATS_NEW: WhatsNewRelease[] = [
  {
    id: "2027-01-01",
    items: [
      {
        title: "Work through Needs attention from the top",
        image: "/whats-new/next-up-light.webp",
        imageDark: "/whats-new/next-up-dark.webp",
        pullRequests: [234],
        text: "Needs attention opens on Next up, one ranked list of failing default branches, reviews, pull requests to fix or merge, mentions and assigned issues, each with its next action. Mark an item done (d) to hide it until it changes, or snooze it (z) until a time you pick. Paired devices share the marks.",
      },
      {
        title: "Review pull requests line by line",
        pullRequests: [271],
        text: "Select a changed line number in Files changed to add a pending comment or suggest a replacement, then submit everything with your review decision. Reply to, resolve and reopen review threads too. Where a diff does not support this, redpaw links to GitHub.",
      },
      {
        title: "Find CI failures and rerun one job",
        pullRequests: [268],
        text: "CI failures, a view of Needs attention, lists failing checks on default branches, your pull requests and pinned workflows. Each opens at the failed job when there is one. On a run page, Rerun job reruns only that job after you confirm.",
      },
      {
        title: "Pull requests and health checks grouped by what to do",
        pullRequests: [155, 270],
        text: "PR queue, in Needs attention, groups your pull requests and review requests by next step, such as Fix CI, Update branch or Ready to merge. Health queue groups health findings across repositories by check, including repositories without a clone. Python and Node checks now run only on projects of that kind.",
      },
      {
        title: "Run a workflow with inputs",
        pullRequests: [270],
        text: "Run workflow starts a GitHub Actions workflow on a branch or tag, with a form for its inputs. Find it in a repository's Actions tab, on a pinned workflow or in the search.",
      },
      {
        title: "Create a worktree from any branch or pull request",
        pullRequests: [270],
        text: "New worktree on a repository page checks out a local branch, or creates one from a branch or tag, in a folder next to the clone. On a pull request, use Check out in new worktree.",
      },
      {
        title: "Revert or backport a merged pull request",
        pullRequests: [267],
        text: "A merged pull request with a local clone offers Revert pull request and Backport commits. Preview the change, then apply it in a new worktree. A clean result opens the pull request form; a conflict lists the files and opens your editor or terminal.",
      },
      {
        title: "Change a base branch and stack pull requests",
        pullRequests: [253, 257],
        text: "Change the base branch of an open pull request from its page; any auto-merge is stopped first. When the base is another open pull request's branch, you can stack the two on GitHub. Lists show the position in the stack, the page shows all of it, and redpaw merges a stack from the bottom up.",
      },
      {
        title: "Merge several pull requests together",
        pullRequests: [243],
        text: "Select open pull requests in a list and choose Merge. redpaw reads them again, shows which are ready and why others are left out, then merges the green ones after you confirm. Only Renovate and Dependabot pull requests are approved for you.",
      },
      {
        title: "Rerun checks and update branches before merging",
        pullRequests: [173, 175, 205, 273],
        text: "Your open pull requests show Update PR branch when they are behind their base and have no conflicts. When checks have failed, the auto-merge dialog can rerun the failed GitHub Actions workflows first.",
      },
      {
        title: "A clearer pull request page",
        pullRequests: [206, 219, 220, 244],
        text: "Conversation, Files changed and Checks are now tabs, with commits shown in the conversation. Expand the unchanged lines around a change, and return to the file you were reading when you come back to a pull request.",
      },
      {
        title: "Review and merge from the keyboard",
        pullRequests: [239, 244],
        text: "On a pull request, 1, 2 and 3 switch tabs, v marks a file viewed, c goes to the next unresolved thread, a approves and m merges, both after asking. Shift+J and Shift+K step through the list you came from. In lists, 1 to 4 filter by state. Change any of them in Settings, Shortcuts.",
      },
      {
        title: "Know which branches will conflict",
        pullRequests: [226, 234],
        text: "Needs attention, pull request pages and worktree rows warn when open pull requests or worktree branches would conflict with each other, and name the files. This compares committed work and needs Git 2.38 or newer. A worktree with conflicts lists the files, with buttons for your editor, terminal and a prompt for a coding agent.",
      },
      {
        title: "Recover a stash",
        pullRequests: [269],
        text: "Open a stash under Forgotten work to see its files and diffs, then apply it to a clean worktree of the same clone. The stash is kept.",
      },
      {
        title: "Commit, push and open a pull request at once",
        pullRequests: [153, 177, 209, 218],
        text: "The menu beside Commit and push can also open a pull request with the commit's title and description. redpaw suggests a title when you change one to three files, # finds issues and pull requests in the dialog for several commits, and new files in untracked folders are listed one by one.",
      },
      {
        title: "See why a commit or push failed",
        pullRequests: [203],
        text: "Action history keeps the output of commit and push hooks. Open a failed entry to read it or copy a prompt for a coding agent. A failed commit or push also offers Open in terminal.",
      },
      {
        title: "Repository insights",
        pullRequests: [231, 233, 237],
        text: "The Insights tab of a repository (s) charts commits, changed lines, pull requests, issues and comments, compared with the period before. It also shows how fast pull requests merge, the files that change most and who did what. Lock files, generated files and bots are left out unless you include them. Select a number to see the list behind it.",
      },
      {
        title: "New commits appear without fetching",
        pullRequests: [199, 208, 221, 234],
        text: "While a page is open, redpaw fetches each clone every 5 minutes and alerts you to new commits to pull. Change the interval or turn it off in Settings, General. Commits and branch switches made outside redpaw show within about a second, and a repository that is behind has a Pull button on its row.",
      },
      {
        title: "More alerts, and a dot on the browser tab",
        pullRequests: [179, 252],
        text: "The bell now covers issues assigned to you and mentions in issues, each with its own switch. The browser tab shows a dot when an alert arrives or GitHub activity changes the board while you are away.",
      },
      {
        title: "Save release drafts on GitHub",
        pullRequests: [266],
        text: "The Release train can create a GitHub release draft and save changes to its notes, for repositories whose workflow does not create the release itself. It also shows attached files, and flags missing ones if you list the filenames you expect. You publish on GitHub.",
      },
      {
        title: "Find packages held back by a version range",
        pullRequests: [164],
        text: "Version drift, on the Release train, lists Python and npm requirements that exclude the latest stable release of another package on your board. Bump everywhere keeps a checklist of the repositories to update until each default branch accepts it.",
      },
      {
        title: "Hand a failure or an issue to a coding agent",
        pullRequests: [158],
        text: "Hand to agent opens Claude Code or Codex in a terminal, in a worktree, with a prompt you can edit first. It works for failed runs, failed tests and issues on macOS and Linux. Turn it on in Settings, AI.",
      },
      {
        title: "Follow bulk runs and retry rate-limited merges",
        pullRequests: [178, 196],
        text: "Operations, in the repository actions menu, shows bulk runs in progress and the last 24 hours of actions, even after a reload. Merges, branch updates and auto-merges that hit a GitHub rate limit are queued there, checked again and sent once the limit resets.",
      },
      {
        title: "All your unsent drafts in one place",
        pullRequests: [248],
        text: "Drafts, in the repository actions menu, lists unsent text saved in this browser. Resume a draft in its form, copy it or discard it.",
      },
      {
        title: "Prune more of what is finished",
        pullRequests: [254, 258, 272],
        text: "Prune, on a repository page, can now delete branches on GitHub whose latest commit was merged into the default branch through a pull request. Pruning worktrees also works when they contain submodules, and keeps any with unsaved or unpushed work in a submodule.",
      },
      {
        title: "A graph of the commit history",
        pullRequests: [213],
        text: "The Commits tab of a repository draws branches and merges beside the list. Graph turns it off.",
      },
      {
        title: "A new layout for the board",
        pullRequests: [204, 206, 225, 251],
        text: "Board views are in a sidebar you can collapse, or in a bar at the bottom on a phone. Fetch, pull, prune, Operations and Action history share one menu in the header, and toolbars stay on one row in narrow windows. Uncommitted or unpushed is now called Changes.",
      },
      {
        title: "Activity for the past 24 hours, 7 days or 30 days",
        pullRequests: [230],
        text: "My activity uses these periods in place of today, yesterday and this or last week. You can still pick dates.",
      },
      {
        title: "More editors and terminals",
        pullRequests: [197, 223],
        text: "Open a worktree in an editor or terminal on Windows and Linux as well as macOS, or open its folder in the file manager.",
      },
    ],
  },
  {
    id: "2026-12-11",
    items: [
      {
        title: "Group repositories",
        pullRequests: [134],
        text: "Create repository groups in Settings and pick one in the header to narrow the board and its bulk actions. A repository can belong to more than one group.",
      },
      {
        title: "Triage issues together",
        pullRequests: [138, 142],
        text: "Select issues on the board or a repository page to comment, close, reopen, change labels or change assignees together. Issue and pull request browsers also have filters and sorting, including issues without a label or assignee.",
      },
      {
        title: "Review pull requests by file and commit",
        pullRequests: [136, 147],
        text: "Browse a pull request's commits and files, mark files viewed, hide whitespace changes, and filter to unresolved review threads. See changes since your last review when that commit is still available.",
      },
      {
        title: "Merge when checks pass",
        pullRequests: [145, 147],
        text: "Turn on the option to offer auto-merge when checks pass in Settings. GitHub handles eligible requests; otherwise redpaw watches while a board page is open. A new push or a conflict stops a queued merge.",
      },
      {
        title: "Clean up after merging",
        pullRequests: [146, 154],
        text: "Choose whether a merge deletes its branch on GitHub. Settings also offer to update the local default branch and prune the merged branch after a merge, subject to safety checks.",
      },
      {
        title: "Commit across worktrees",
        pullRequests: [149, 151],
        text: "Choose files and messages for worktrees in the multi-commit dialog. When AI is enabled, ask it to draft individual messages from the selected files; the dialog respects the visible repository group.",
      },
      {
        title: "See your pull requests and default branches",
        pullRequests: [140, 145],
        text: "See the age and suggested next steps for your open pull requests. The board also shows idle default branches and can check for updates and fast-forward them.",
      },
      {
        title: "AI calls in action history",
        pullRequests: [143],
        text: "Action history records AI requests and their failures or refusals alongside other actions.",
      },
      {
        title: "Find partial issue and pull request matches",
        pullRequests: [152],
        text: "Search issue and pull request lists locally as you type, before the GitHub search completes.",
      },
    ],
  },
  {
    id: "2026-12-09",
    items: [
      {
        title: "Unsent text is kept",
        text: "Commit messages, pull request comments, the New pull request and New issue dialogs, the message for committing in several repos, and edited release notes now stay as you left them when you switch tabs, follow a link or reload, AI-written text included, as issue comments already did. They are kept in this browser until sent. A form that brings back an earlier draft says how old it is, with Discard to start over. A commit message is dropped once its worktree has nothing left to commit, a pull request draft once the branch has a pull request, and any draft left untouched for 30 days.",
      },
    ],
  },
  {
    id: "2026-12-08.2",
    items: [
      {
        title: "Repo health at a glance",
        pullRequests: [117],
        text: "The Repositories tab has a Health column: for each clone, read from its default branch as last fetched, whether it has a license, a README, a CI workflow and Dependabot or Renovate, whether its requires-python or Node engines floor matches the rest of the board, whether a library has a release workflow and a recent tag, and whether its actions are on the newest major used anywhere on the board. Hover the column for what needs a look, sort by it, or open a repo's Health tab (h) for every check with a link to GitHub. Turn checks off, set when a release counts as stale, or pin the Python and Node floors in Settings, Health.",
      },
      {
        title: "Merge dependency updates in a batch",
        pullRequests: [114],
        text: "Dependency updates, a new board tab (u), lists the open Renovate and Dependabot pull requests of every repository on the board, grouped by package and version, such as hono 4.13.24: 7 repos, 6 green, 1 failing. Merge the green ones of a group in one confirmed batch: each is approved and merged with its repository's merge method, and one that moved, has conflicts or that branch protection blocks is left open and reported. Turn on auto-merge for the ones still running their checks. A failing one links to its run.",
      },
    ],
  },
  {
    id: "2026-12-08",
    items: [
      {
        title: "Push a release tag",
        pullRequests: [82],
        text: "The release train checks each repo for a workflow that publishes on a version tag. If it finds one, Push tag lets you confirm a lightweight tag at the commit redpaw assessed. The workflow then handles the release. For manual releases, choose Draft release on GitHub.",
      },
      {
        title: "Action history",
        pullRequests: [78],
        text: "Action history, the clock button in the header (or Open the action history in the palette), lists every commit, push, pull, fetch, merge, comment, rerun and prune redpaw made, from this computer or a paired device, with the time, repository and branch, and whether it worked. Open an entry for the git commands and GitHub requests it ran and the full error. Search, or narrow it to a time, kind, repository or failed only. Pull all and the like show as one line. Entries are kept for 180 days.",
      },
      {
        title: "Activity totals by time and repo",
        image: "/whats-new/activity-light.webp",
        imageDark: "/whats-new/activity-dark.webp",
        pullRequests: [77],
        text: "My activity now opens with cards for the range you pick: commits (and how many are pushed), lines added and deleted in your commits, pull requests opened, merged and reviewed, and issues opened and closed. Below them, a plot of the same counts per day (per hour for a single day) and one per repo; hover a bar to see what it holds.",
      },
      {
        title: "See what runs in the background",
        pullRequests: [74, 79],
        text: "Push, pull, fetch, commit, switching branches, starting work on an issue, rerunning or cancelling a run, and the writes to pull requests and issues now show a small toast at the bottom right while they run and say how they ended; a failure stays until you close it. Fetch all, Pull all, Prune and Commit in several repos show a progress bar in the toast, so you can close their dialog with Run in background and keep working while they finish, and Fetch on the release train does too. Each toast takes the colour of how it ended: green done, amber when only some repositories failed, red failed. A line along the bottom of a toast that closes by itself shows the time it has left, and stands still while the pointer is on it. A failure offers View in history, which opens the action history on what failed.",
      },
      {
        title: "Needs attention is your inbox",
        pullRequests: [66],
        text: "Needs attention now lists the open issues assigned to you, the pull requests waiting for your review and the open items that mention you, in every repository on the board, not only among the newest of each repository (the newest 100 of each kind). Each opens its page in the app and is marked seen; one that changed since you saw it has a dot and counts on the tab. Mark seen without opening, filter by reason, repository or Unseen only, and save a filter under a name for later triage.",
      },
      {
        title: "Compare test failures across reruns",
        image: "/whats-new/ci-light.webp",
        imageDark: "/whats-new/ci-dark.webp",
        pullRequests: [67],
        text: "The run page of a rerun sets its failed tests against the attempt before: newly failing, still failing, passed on rerun, and not run or unknown, each linked to its job and step on GitHub. A test whose job was not run again, or whose log has no results, is never counted as passed.",
      },
      {
        title: "Retry a batch from the failed step",
        pullRequests: [65],
        text: "Commit in several repos now shows each repository's commit (with its sha), push and pull request apart. When a push or a pull request fails after the commit landed, Retry goes on from that step: it checks the commit is still there, skips a push origin already has, and takes an open pull request of the branch instead of opening a second. Repositories that succeeded are left alone, and the board refreshes them all once the batch ends.",
      },
      {
        title: "Prune finished worktrees",
        pullRequests: [64],
        text: "Prune, in a repository's header or in the board header for every repository, lists the branches whose work landed in the default branch, merged directly or through a pull request (squash merges included), with the worktree each is in, its last commit and its changes. The checked ones are removed with their worktree folders, with a progress bar while it runs; the branch on GitHub stays. A worktree with uncommitted or untracked files is never removed.",
      },
      {
        title: "Browse and search every pull request",
        pullRequests: [59],
        text: "A new Pull requests tab on the board (press p) searches the pull requests of all repositories on the board, open, merged, closed or all, newest first, with the same filters as the Issues tab: repository, label, assignee, author, Assigned to me and Created by me. #12 finds pull request 12 of the repositories searched. Each opens its page in the app. Search all pull requests on a repository's Pull requests tab opens it for that repository.",
      },
      {
        title: "Cache limits and cleanup",
        pullRequests: [68],
        text: "redpaw drops cached CI reports, GitHub responses and AI summaries when they reach their age or size limit. Settings > Maintenance shows how much the cache holds. Clear cache removes cached data and keeps your settings and paired devices.",
      },
    ],
  },
  {
    id: "2026-12-07",
    items: [
      {
        title: "Start work from an issue",
        pullRequests: [50],
        text: "Start work on an open issue's page makes a branch named after the issue from the freshly fetched default branch, in a new worktree next to the clone or in a worktree without uncommitted changes. It can link the branch to the issue on GitHub and open it in your editor. The issue page lists its linked branches, and a pull request from one starts with Closes #N.",
      },
      {
        title: "Browse and search every issue",
        pullRequests: [51],
        text: "The Issues tab of the board now searches the issues of all repositories on the board, open or closed, newest first, not only those assigned to you. Filter by repository, label, assignee or author, or use Assigned to me and Created by me. The search box also takes GitHub search qualifiers (other than repo:, org:, user: and owner:), and #12 finds issue 12 of the repositories searched. Results come 50 at a time, with Load more for the next ones. Search all issues on a repository's Issues tab opens it for that repository. The number on the tab still counts the open issues assigned to you.",
      },
      {
        title: "Pick files from the keyboard",
        pullRequests: [34],
        text: "In the changed files of a worktree, the arrow keys move between files and Space or Enter checks or unchecks them. Shift with the arrows or a click, Cmd/Ctrl with a click, or Cmd/Ctrl+A picks several files, which Space, Enter or any of their checkboxes then check or uncheck together.",
      },
      {
        title: "Link issues and pull requests with #",
        pullRequests: [33],
        text: "Type # in a pull request description, a comment, an issue, release notes or a commit description to pick an issue or pull request of the repo. Keep typing to narrow the list by number or title; Enter or Tab puts in the reference.",
      },
      {
        title: "Switch and create branches",
        pullRequests: [32],
        text: "Click a worktree's branch name on the repo page to switch to another branch or create a new one. Uncommitted changes come along, so work started on main can be committed to the branch it belongs on.",
      },
    ],
  },
  {
    id: "2026-12-06",
    items: [
      {
        title: "Commands in the search",
        video: "/whats-new/commands-search.mp4",
        pullRequests: [14],
        text: 'Search (/ or Cmd+K) now runs commands too: type "pull redpaw", "push", "fetch", "failed run" or "open in" followed by a repo name, or the name of any shortcut action. The result shows at the bottom right.',
      },
      {
        title: "More from the keyboard",
        pullRequests: [14],
        text: "The search remembers what you chose last. Cmd+Enter opens a result on GitHub and Shift+Enter copies its link. You can copy a repo's path or branch, check out a pull request, and give pull, push, fetch, open and the latest failed run of the repository shown their own keys in the settings.",
      },
      {
        title: "Lists from the keyboard",
        pullRequests: [14],
        text: "Press j and k to move down and up the rows of a board tab or a repository tab, Enter to open the row and o to open it on GitHub. The keys can be changed in the settings.",
      },
      {
        title: "A welcome tour",
        pullRequests: [10],
        text: 'A short tour of the board and what you can do from it. Open it again any time from the footer or by searching for "tour".',
      },
    ],
  },
];

const SEEN_KEY = "redpaw-whats-new";

/** Calendar date of a release, without its sequence for that day. */
export function releaseDay(id: string): string {
  return id.split(".", 1)[0] ?? id;
}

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
  const [seenDay, seenSequence = "1"] = seen.split(".");
  return releases.filter(({ id }) => {
    const [day, sequence = "1"] = id.split(".");
    return day === seenDay ? Number(sequence) > Number(seenSequence) : id > seen;
  });
}
