import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { git, gitBytes, Pool, parseSlug, parseStatus, parseWorktreeList, readLocalRepos } from "../src/server/git.ts";

describe("parseSlug", () => {
  it.each([
    ["git@github.com:owner/repo.git", "owner/repo"],
    ["https://github.com/owner/repo", "owner/repo"],
    ["https://github.com/owner/repo.git", "owner/repo"],
    ["ssh://git@github.com/owner/my.repo.git", "owner/my.repo"],
    ["https://user@github.com/owner/repo/", "owner/repo"],
    ["https://user:ghp_secret@github.com/owner/repo.git", "owner/repo"],
    ["git://github.com/owner/repo.git", "owner/repo"],
    ["https://www.github.com/Owner/Repo", "Owner/Repo"],
    ["GIT@GITHUB.COM:owner/repo.git", "owner/repo"],
    ["git@gitlab.com:owner/repo.git", null],
    ["git@mygithub.com:owner/repo.git", null],
    ["https://evil.example/github.com/owner/repo", null],
    ["https://github.com.evil.example/owner/repo", null],
    ["https://evil.example/x@github.com/owner/repo", null],
    ["github-work:owner/repo.git", null],
    ["git@github-work:owner/repo.git", null],
    [null, null],
  ])("%s -> %s", (url, slug) => {
    expect(parseSlug(url)).toBe(slug);
  });
});

describe("parseStatus", () => {
  it("reads branch, upstream, counts", () => {
    const status = parseStatus(
      [
        "# branch.oid 1234567890abcdef",
        "# branch.head main",
        "# branch.upstream origin/main",
        "# branch.ab +2 -3",
        "1 .M N... 100644 100644 100644 aaa bbb src/a.ts",
        "2 R. N... 100644 100644 100644 aaa bbb R100 new.ts\told.ts",
        "u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.ts",
        "? notes.txt",
        "? scratch/",
      ].join("\n"),
    );
    expect(status).toEqual({
      branch: "main",
      head: "1234567",
      upstream: "origin/main",
      ahead: 2,
      behind: 3,
      changed: 2,
      untracked: 2,
      conflicted: 1,
    });
  });

  it("handles detached HEAD and a repo without commits", () => {
    expect(parseStatus("# branch.oid abcdef1234\n# branch.head (detached)").branch).toBeNull();
    expect(parseStatus("# branch.oid (initial)\n# branch.head main").head).toBeNull();
  });

  it("treats an upstream without ahead/behind as gone", () => {
    const status = parseStatus("# branch.oid abc\n# branch.head x\n# branch.upstream origin/x");
    expect(status.upstream).toBeNull();
  });
});

describe("parseWorktreeList", () => {
  it("lists worktrees with their branch and bare and prunable flags", () => {
    const output = [
      "worktree /repos/app\nHEAD abc\nbranch refs/heads/main",
      "worktree /wt/app-feature\nHEAD def\ndetached",
      "worktree /wt/gone\nHEAD def\nbranch refs/heads/old\nprunable gitdir file points to non-existent location",
      "worktree /repos/bare.git\nbare",
    ].join("\n\n");
    expect(parseWorktreeList(`${output}\n`)).toEqual([
      { path: "/repos/app", bare: false, prunable: false, branch: "main" },
      { path: "/wt/app-feature", bare: false, prunable: false, branch: null },
      { path: "/wt/gone", bare: false, prunable: true, branch: "old" },
      { path: "/repos/bare.git", bare: true, prunable: false, branch: null },
    ]);
  });
});

describe("readLocalRepos", () => {
  let root: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd, stdio: "pipe" },
    );

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
    // upstream.git <- app (clone, with an extra worktree) ; plain (no remote)
    git(root, "init", "--bare", "-b", "main", "upstream.git");
    git(root, "clone", "upstream.git", "app");
    const app = path.join(root, "app");
    writeFileSync(path.join(app, "a.txt"), "one\n");
    git(app, "add", ".");
    git(app, "commit", "-m", "first");
    git(app, "push", "-u", "origin", "HEAD:main");
    git(app, "remote", "set-url", "origin", "git@github.com:Owner/App.git");
    // main worktree: one unpushed commit, one modified file, two untracked files in a new directory
    writeFileSync(path.join(app, "a.txt"), "two\n");
    git(app, "commit", "-am", "second");
    writeFileSync(path.join(app, "a.txt"), "three\n");
    mkdirSync(path.join(app, "web", "frontend"), { recursive: true });
    writeFileSync(path.join(app, "web", "index.html"), "x\n");
    writeFileSync(path.join(app, "web", "frontend", "app.ts"), "y\n");
    // linked worktree outside the root, on a branch with no upstream and one commit of its own
    const linked = path.join(root, "elsewhere", "app-agent");
    git(app, "worktree", "add", "-b", "agent", linked, "origin/main");
    git(linked, "branch", "--unset-upstream");
    writeFileSync(path.join(linked, "b.txt"), "agent\n");
    git(linked, "add", ".");
    git(linked, "commit", "-m", "agent work");
    git(root, "init", "-b", "main", "plain");
    writeFileSync(path.join(root, "plain", "p.txt"), "p\n");
    git(path.join(root, "plain"), "add", ".");
    git(path.join(root, "plain"), "commit", "-m", "local only");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("finds clones under a root and reports every worktree", async () => {
    const repos = await readLocalRepos([root], []);
    expect(repos.map((repo) => repo.name)).toEqual(["app", "plain"]);

    const app = repos[0]!;
    expect(app.slug).toBe("Owner/App");
    expect(app.lastCommit?.subject).toBe("second");
    expect(app.worktrees).toHaveLength(2);
    const main = app.worktrees.find((worktree) => worktree.isMain)!;
    expect(main).toMatchObject({
      branch: "main",
      upstream: "origin/main",
      ahead: 1,
      behind: 0,
      changed: 1,
      untracked: 2,
    });
    const agent = app.worktrees.find((worktree) => !worktree.isMain)!;
    // no upstream: unpushed work is still counted against the remotes
    expect(agent).toMatchObject({ branch: "agent", upstream: null, ahead: 1, changed: 0, untracked: 0 });

    const plain = repos[1]!;
    expect(app.origin).toBe(true);
    expect(plain.origin).toBe(false);
    expect(plain.slug).toBeNull();
    // nowhere to push to, so nothing counts as unpushed
    expect(plain.worktrees[0]).toMatchObject({ ahead: 0, changed: 0 });
  });

  it("never reports the remote URL, which can carry credentials", async () => {
    const secret = path.join(root, "secret");
    git(root, "init", "-b", "main", "secret");
    git(secret, "remote", "add", "origin", "https://user:ghp_secret@github.com/Owner/Secret.git");
    const repo = (await readLocalRepos([], [secret]))[0]!;
    expect(repo).toMatchObject({ origin: true, slug: "Owner/Secret" });
    expect(JSON.stringify(repo)).not.toContain("ghp_secret");
    rmSync(secret, { recursive: true, force: true });
  });

  it("does not list a linked worktree as its own repo", async () => {
    const linked = path.join(root, "elsewhere", "app-agent");
    const repos = await readLocalRepos([], [linked, path.join(root, "app")]);
    expect(repos).toHaveLength(1);
    expect(repos[0]!.path).toBe(path.join(root, "app"));
  });

  it("leaves out excluded clones, also when reached through a linked worktree", async () => {
    const app = path.join(root, "app");
    const linked = path.join(root, "elsewhere", "app-agent");
    expect((await readLocalRepos([root], [], [app])).map((repo) => repo.name)).toEqual(["plain"]);
    expect(await readLocalRepos([], [linked], [app])).toEqual([]);
  });
});

describe("git failures", () => {
  let repo: string;

  beforeAll(() => {
    repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
    const run = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        {
          cwd: repo,
          stdio: "pipe",
        },
      );
    run("init", "-b", "main");
    run("config", "user.name", "t");
    run("config", "user.email", "t@example.com");
    writeFileSync(path.join(repo, "a.txt"), "x".repeat(100));
    run("add", ".");
    run("commit", "-m", "first");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("gives what git wrote to stdout when stderr is empty, without the arguments", async () => {
    const failure = await git(repo, ["commit", "-m", "a long secret message", "--", "a.txt"]).catch((error) => error);
    expect(failure.message).toMatch(/nothing to commit|no changes added/);
    expect(failure.message).not.toContain("secret");
  });

  it("says a command timed out, and after how long", async () => {
    // an editor that takes its time, and lets go of git's output so git alone can be stopped
    const env = { GIT_EDITOR: "sleep 2 >/dev/null 2>&1; :" };
    await expect(git(repo, ["commit", "--allow-empty"], { timeout: 200, env })).rejects.toThrow(
      "git commit timed out after 0.2 s",
    );
  });

  it("says when the output was larger than allowed", async () => {
    await expect(gitBytes(repo, ["cat-file", "blob", "HEAD:a.txt"], 10)).rejects.toThrow(
      "git cat-file wrote more output than redpaw reads",
    );
  });
});

describe("git writes in a process group", () => {
  let repo: string;
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("stops the hooks along with git when a write times out", async () => {
    repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
    const run = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    run("init", "-b", "main");
    const config: [string, string][] = [
      ["user.name", "t"],
      ["user.email", "t@example.com"],
      ["commit.gpgsign", "false"],
      ["core.hooksPath", ".git/hooks"], // a global hooksPath would skip the hook
    ];
    for (const [key, value] of config) run("config", key, value);
    const pidFile = path.join(repo, "hook.pid");
    const hook = path.join(repo, ".git", "hooks", "pre-commit");
    // a slow hook, like a first pre-commit run installing its environments
    writeFileSync(hook, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`, { mode: 0o755 });
    writeFileSync(path.join(repo, "a.txt"), "one\n");
    run("add", ".");

    const started = Date.now();
    await expect(git(repo, ["commit", "-m", "first"], { timeout: 500, group: true })).rejects.toThrow(
      "git commit timed out after 0.5 s",
    );
    expect(Date.now() - started).toBeLessThan(4_000);

    const sleeper = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(sleeper, 0);
        return true;
      } catch {
        return false;
      }
    };
    // an ended process can linger for a moment until it is reaped
    for (let tries = 0; alive() && tries < 40; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alive()).toBe(false);
  });
});

describe("git process pools", () => {
  let root: string;
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("runs local commands while network commands fill their own pool", { timeout: 20_000 }, async () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
    const run = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        {
          cwd,
          stdio: "pipe",
        },
      );
    run(root, "init", "-b", "main", "upstream");
    run(path.join(root, "upstream"), "commit", "--allow-empty", "-m", "first");
    run(root, "clone", "upstream", "app");
    const app = path.join(root, "app");
    // a slow remote, like one behind a VPN that is off
    run(app, "config", "remote.origin.uploadpack", "sleep 1; git-upload-pack");

    let fetched = 0;
    const fetches = Array.from({ length: 8 }, () => git(app, ["fetch", "origin"]).then(() => (fetched += 1)));
    await git(app, ["status", "--porcelain"]);
    expect(fetched).toBe(0);
    await Promise.all(fetches);
    expect(fetched).toBe(8);
  });
});

describe("git commands that talk to a remote", () => {
  let root: string;
  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("never wait on a prompt, and a timeout stops ssh too", { timeout: 10_000 }, async () => {
    const seen = path.join(root, "seen.txt");
    const ssh = path.join(root, "slow-ssh");
    // an ssh that notes what it was given, then waits like one asking for a passphrase
    writeFileSync(
      ssh,
      `#!/bin/sh\necho "$GIT_TERMINAL_PROMPT $GCM_INTERACTIVE $SSH_ASKPASS_REQUIRE [\${GIT_ASKPASS-unset}]" > "${seen}"\nsleep 30\n`,
      { mode: 0o755 },
    );
    const started = Date.now();
    await expect(
      git(root, ["ls-remote", "ssh://example.invalid/repo.git"], { timeout: 500, env: { GIT_SSH_COMMAND: ssh } }),
    ).rejects.toThrow("git ls-remote timed out after 0.5 s");
    // stopping git alone would leave ssh holding its output open for the whole 30 s
    expect(Date.now() - started).toBeLessThan(4_000);
    // an empty GIT_ASKPASS: no askpass program at all, not even an inherited SSH_ASKPASS
    expect(readFileSync(seen, "utf8").trim()).toBe("0 never never []");
  });

  describe("ssh's connect timeout", () => {
    const seen = () => readFileSync(path.join(root, "ssh-args.txt"), "utf8").trim();
    /** A fake `ssh` first on PATH that notes its arguments and fails like an unreachable host. */
    const env = () => {
      const bin = path.join(root, "bin");
      execFileSync("mkdir", ["-p", bin]);
      writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\necho "$@" > "${root}/ssh-args.txt"\nexit 255\n`, {
        mode: 0o755,
      });
      // the user's own global and system git config stay out of it
      return { PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    };
    beforeEach(() => {
      vi.stubEnv("GIT_SSH_COMMAND", undefined);
      vi.stubEnv("GIT_SSH", undefined);
    });
    afterEach(() => vi.unstubAllEnvs());

    it("is set when the user has not chosen an ssh command", async () => {
      await expect(git(root, ["ls-remote", "ssh://example.invalid/repo.git"], { env: env() })).rejects.toThrow();
      expect(seen()).toMatch(/^-o BatchMode=yes -o ConnectTimeout=10 /);
    });

    it("leaves a core.sshCommand alone", async () => {
      const clone = path.join(root, "clone");
      execFileSync("git", ["init", "-q", clone]);
      execFileSync("git", ["config", "core.sshCommand", "ssh -o Custom=yes"], { cwd: clone });
      await expect(git(clone, ["ls-remote", "ssh://example.invalid/repo.git"], { env: env() })).rejects.toThrow();
      expect(seen()).toMatch(/^-o Custom=yes /);
      expect(seen()).not.toContain("ConnectTimeout");
    });
  });
});

describe("Pool", () => {
  it("never runs more jobs than its size, also when one arrives as a slot is handed on", async () => {
    // the job arriving a few microtasks after a release would take the slot meant for the waiting one
    for (let ticks = 0; ticks < 10; ticks += 1) {
      const pool = new Pool(1);
      let active = 0;
      let most = 0;
      const job = (gate: Promise<void>) => async () => {
        active += 1;
        most = Math.max(most, active);
        await gate;
        active -= 1;
      };
      let open = () => {};
      let release = () => {};
      const first = pool.run(job(new Promise<void>((resolve) => (open = resolve))));
      const held = new Promise<void>((resolve) => (release = resolve));
      const waiting = pool.run(job(held));
      open();
      for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
      const late = pool.run(job(held));
      await new Promise((resolve) => setTimeout(resolve, 5));
      release();
      await Promise.all([first, waiting, late]);
      expect(most, `a job arriving ${ticks} microtasks after a release`).toBe(1);
    }
  });
});

describe("commits and pushes", () => {
  let root: string;
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();
  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-")));
    run(root, "init", "-q", "--bare", "-b", "main", "upstream.git");
    run(root, "clone", "-q", "upstream.git", "app");
    const app = path.join(root, "app");
    const config: [string, string][] = [
      ["user.name", "t"],
      ["user.email", "t@example.com"],
      ["commit.gpgsign", "false"],
      ["core.hooksPath", ".git/hooks"],
    ];
    for (const [key, value] of config) run(app, "config", key, value);
    run(app, "commit", "-q", "--allow-empty", "-m", "first");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("wait in a pool of their own, so slow pre-push hooks never hold up a fetch", { timeout: 20_000 }, async () => {
    const app = path.join(root, "app");
    const hook = path.join(app, ".git", "hooks", "pre-push");
    writeFileSync(hook, "#!/bin/sh\nsleep 1\n", { mode: 0o755 });
    try {
      let pushed = 0;
      const pushes = [1, 2, 3, 4].map((n) =>
        git(app, ["push", "-q", "origin", `HEAD:refs/heads/b${n}`]).then(() => (pushed += 1)),
      );
      await git(app, ["fetch", "-q", "origin"]);
      expect(pushed).toBe(0);
      await Promise.all(pushes);
    } finally {
      rmSync(hook);
    }
  });

  it("show the end of a long stdout when stderr is empty", async () => {
    const app = path.join(root, "app");
    for (let n = 0; n < 200; n += 1) writeFileSync(path.join(app, `untracked-file-with-a-long-name-${n}.txt`), "");
    const failure = await git(app, ["commit", "-m", "nothing staged"]).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message.length).toBeLessThan(2_100);
    expect((failure as Error).message).toMatch(/^\.\.\./);
    expect((failure as Error).message).toMatch(/untracked files present/);
  });

  it("stop a hook that ignores SIGTERM even once git has ended", { timeout: 20_000 }, async () => {
    const repo = realpathSync(mkdtempSync(path.join(root, "hooked-")));
    run(repo, "init", "-q", "-b", "main");
    run(repo, "config", "core.hooksPath", ".git/hooks");
    const pidFile = path.join(repo, "survivor.pid");
    // the hook leaves behind a process that ignores SIGTERM and lets go of git's output
    writeFileSync(
      path.join(repo, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\nsh -c 'trap "" TERM; sleep 30' </dev/null >/dev/null 2>&1 &\necho $! > "${pidFile}"\nsleep 30\n`,
      { mode: 0o755 },
    );
    const started = Date.now();
    await expect(
      git(repo, ["commit", "--allow-empty", "-m", "x"], {
        timeout: 500,
        group: true,
        env: {
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      }),
    ).rejects.toThrow("git commit timed out after 0.5 s");
    expect(Date.now() - started).toBeLessThan(4_000);
    const survivor = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(survivor, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true); // SIGTERM did not stop it
    // the SIGKILL goes out GROUP_KILL_GRACE_MS (5 s) after the SIGTERM
    for (let tries = 0; alive() && tries < 160; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alive()).toBe(false);
  });
});
