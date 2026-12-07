/**
 * An app started from Finder or a desktop launcher gets a minimal PATH, so `git`, `gh` and the AI
 * CLIs installed by Homebrew or a version manager are not found. Read PATH from the user's login
 * shell instead (ADR 0015).
 */

import { execFileSync } from "node:child_process";
import path from "node:path";

const MARK = "__REDPAW_PATH__";

/** PATH between the two marks, ignoring anything the shell's startup files printed around it. */
export function extractPath(output: string): string | null {
  const match = output.match(new RegExp(`${MARK}(.*)${MARK}`));
  return match?.[1] ? match[1] : null;
}

/** Entries of `first`, then those of `second` not already present; empty entries dropped. */
export function mergePaths(first: string, second: string, delimiter: string = path.delimiter): string {
  const entries = [...first.split(delimiter), ...second.split(delimiter)].filter((entry) => entry !== "");
  return [...new Set(entries)].join(delimiter);
}

/** PATH as `shell` sets it up for a login, or null if it printed none. Throws if the shell fails. */
export function loginShellPath(shell: string): string | null {
  // interactive as well as login: many people set PATH in .zshrc or .bashrc rather than a profile.
  // Braces matter: in "$PATH__REDPAW" the shell would read one long variable name.
  const output = execFileSync(shell, ["-ilc", `printf '%s' "${MARK}\${PATH}${MARK}"`], {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return extractPath(output);
}

/**
 * Put the login shell's PATH in front of this process's. Does nothing on Windows, where apps get the
 * user's PATH anyway, and keeps the current PATH if the shell fails or takes too long.
 */
export function adoptLoginShellPath(): void {
  if (process.platform === "win32") return;
  const shell = process.env.SHELL || "/bin/zsh";
  try {
    const login = loginShellPath(shell);
    if (login) process.env.PATH = mergePaths(login, process.env.PATH ?? "");
  } catch (error) {
    console.error(`Could not read PATH from ${shell}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
