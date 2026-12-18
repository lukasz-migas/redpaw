import { ChildProcess, execFile, spawn } from "node:child_process";
import { accessSync, constants, globSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAtLine, openFileManager, openIn } from "../src/server/gitActions.ts";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, accessSync: vi.fn(), globSync: vi.fn(), statSync: vi.fn(fs.statSync) };
});

const platform = process.platform;
const unref = vi.fn();

function child(error?: Error): ChildProcess {
  const process = Object.assign(new ChildProcess(), { unref });
  queueMicrotask(() => (error ? process.emit("error", error) : process.emit("spawn")));
  return process;
}

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("opening the file manager", () => {
  it("uses the system Explorer instead of an executable in the worktree", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    vi.mocked(spawn).mockImplementation(() => child());
    const dir = String.raw`D:\worktree`;
    await openFileManager(dir);
    expect(spawn).toHaveBeenCalledWith(String.raw`C:\Windows\explorer.exe`, [dir], expect.any(Object));
  });

  it("reports a Linux file manager launcher failure", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.stubEnv("PATH", "/usr/bin");
    vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
    vi.mocked(accessSync).mockImplementation(() => undefined);
    vi.mocked(execFile).mockImplementation((_command, _args, _options, callback) => {
      callback?.(Object.assign(new Error("No handler"), { cmd: "xdg-open" }), "", "No handler");
      return child();
    });
    vi.mocked(spawn).mockImplementation(() => child());
    await expect(openFileManager("/worktree")).rejects.toThrow("No handler");
  });

  it.each([
    ["darwin", "open"],
    ["win32", String.raw`C:\Windows\explorer.exe`],
    ["linux", "/usr/bin/xdg-open"],
  ])("opens the worktree on %s", async (system, command) => {
    Object.defineProperty(process, "platform", { value: system });
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    vi.stubEnv("PATH", "/usr/bin");
    vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
    vi.mocked(accessSync).mockImplementation(() => undefined);
    const dir = "/worktrees/test & build";
    vi.mocked(execFile).mockImplementation((_command, _args, _options, callback) => {
      callback?.(null, "", "");
      return child();
    });
    vi.mocked(spawn).mockImplementation(() => child());
    await openFileManager(dir);
    if (system !== "win32") {
      expect(execFile).toHaveBeenCalledWith(command, [dir], expect.any(Object), expect.any(Function));
    } else {
      expect(spawn).toHaveBeenCalledWith(command, [dir], { cwd: dir, detached: true, stdio: "ignore" });
    }
  });
});

describe("opening apps on Windows", () => {
  const dir = String.raw`D:\Worktrees\test & build; %TEMP%`;
  const local = String.raw`C:\Users\test\AppData\Local`;
  const terminal = `${local}\\Microsoft\\WindowsApps\\wt.exe`;

  function installed(exe?: string): void {
    vi.mocked(accessSync).mockImplementation((file) => {
      if (file !== exe) throw new Error("Missing executable");
    });
  }

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.stubEnv("PATH", "");
    vi.stubEnv("LOCALAPPDATA", local);
    vi.stubEnv("ProgramFiles", String.raw`C:\Program Files`);
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    installed();
    vi.mocked(globSync).mockReturnValue([]);
    vi.mocked(spawn).mockImplementation(() => child());
  });

  it("opens Windows Terminal in the worktree without parsing the path as arguments", async () => {
    installed(terminal);
    await openIn(dir, "terminal");
    expect(spawn).toHaveBeenCalledWith(terminal, ["new-tab", "--startingDirectory", "."], {
      cwd: dir,
      detached: true,
      stdio: "ignore",
    });
    expect(unref).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "opens Windows PowerShell if Windows Terminal cannot launch (%s alias present)",
    async (hasAlias) => {
      installed(hasAlias ? terminal : undefined);
      vi.mocked(spawn).mockImplementation(() => child(new Error("unavailable")));
      vi.mocked(execFile).mockImplementation((_command, _args, _options, callback) => {
        callback?.(null, "", "");
        return child();
      });
      await openIn(dir, "terminal");
      expect(execFile).toHaveBeenCalledWith(
        String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
        expect.arrayContaining([
          "-NoProfile",
          "-Command",
          expect.stringContaining("-WorkingDirectory (Get-Location).ProviderPath"),
        ]),
        expect.objectContaining({ cwd: dir, windowsHide: true }),
        expect.any(Function),
      );
    },
  );

  it.each([
    ["vscode", "Microsoft VS Code\\Code.exe"],
    ["cursor", "Cursor\\Cursor.exe"],
    ["zed", "Zed\\bin\\zed.exe"],
  ] as const)("opens a worktree in %s from a default user installation", async (app, install) => {
    const exe = `${local}\\Programs\\${install}`;
    installed(exe);
    await openIn(dir, app);
    expect(spawn).toHaveBeenCalledWith(exe, [dir], expect.objectContaining({ cwd: dir }));
  });

  it("finds VS Code next to its PATH bin directory and passes the file and line together", async () => {
    const install = String.raw`D:\Editors\Microsoft VS Code`;
    const exe = `${install}\\Code.exe`;
    vi.stubEnv("PATH", `.;;"${install}\\bin"`);
    installed(exe);
    const worktree = path.resolve("worktree");
    const file = "test & build.ts";
    await openAtLine(worktree, file, 12, "vscode");
    expect(spawn).toHaveBeenCalledWith(
      exe,
      ["--goto", `${path.join(worktree, file)}:12`],
      expect.objectContaining({ cwd: worktree }),
    );
  });

  it("uses PyCharm's native line option from a Toolbox installation", async () => {
    const install = String.raw`PyCharm\bin\pycharm64.exe`;
    vi.mocked(globSync).mockReturnValue([install]);
    const worktree = path.resolve("worktree");
    await openAtLine(worktree, "app.py", 5, "pycharm");
    expect(spawn).toHaveBeenCalledWith(
      `${local}\\Programs\\${install}`,
      ["--line", "5", path.join(worktree, "app.py")],
      expect.objectContaining({ cwd: worktree }),
    );
  });

  it("opens Warp in the worktree when it is selected", async () => {
    const exe = String.raw`C:\Program Files\Warp\warp.exe`;
    installed(exe);
    await openIn(dir, "warp");
    expect(spawn).toHaveBeenCalledWith(
      exe,
      ["warp://action/new_tab?path=D%3A%5CWorktrees%5Ctest%20%26%20build%3B%20%25TEMP%25"],
      expect.objectContaining({ cwd: dir }),
    );
  });

  it("reports an editor missing from PATH and the default locations", async () => {
    await expect(openIn(dir, "cursor")).rejects.toThrow("Could not find Cursor");
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("opening apps on Linux", () => {
  const dir = path.resolve("worktree & build; $HOME");
  const bin = path.resolve("usr/bin");
  const fileStats = statSync(new URL(import.meta.url));

  function installed(...files: string[]): void {
    vi.mocked(statSync).mockImplementation((file) => (files.includes(String(file)) ? fileStats : undefined));
    vi.mocked(accessSync).mockImplementation(() => undefined);
  }

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.stubEnv("PATH", [bin, ".", "bin", ""].join(path.delimiter));
    vi.mocked(spawn).mockImplementation(() => child());
    installed();
  });

  it.each([true, false])("uses the desktop terminal when configured (%s)", async (configured) => {
    const xdg = path.join(bin, "xdg-terminal-exec");
    const fallback = path.join(bin, "x-terminal-emulator");
    installed(xdg, fallback);
    vi.mocked(execFile).mockImplementation((_command, _args, _options, callback) => {
      const error = configured ? null : Object.assign(new Error("No terminal desktop entry"), { cmd: xdg });
      callback?.(error, "", "");
      return child();
    });
    await openIn(dir, "terminal");
    expect(execFile).toHaveBeenCalledWith(xdg, ["--print-id"], expect.any(Object), expect.any(Function));
    expect(spawn).toHaveBeenCalledWith(configured ? xdg : fallback, configured ? [`--dir=${dir}`] : [], {
      cwd: dir,
      detached: true,
      stdio: "ignore",
    });
  });

  it.each([
    ["ptyxis", ["--new-window", `--working-directory=${dir}`]],
    ["konsole", ["--workdir", dir]],
  ] as const)("opens %s in the worktree without a desktop terminal launcher", async (name, args) => {
    const executable = path.join(bin, name);
    installed(executable);
    await openIn(dir, "terminal");
    expect(spawn).toHaveBeenCalledWith(executable, args, expect.objectContaining({ cwd: dir }));
  });

  it.each([
    ["ghostty", "ghostty", ["--gtk-single-instance=false", `--working-directory=${dir}`]],
    ["warp", "warp-terminal", []],
  ] as const)("honors the %s choice even when a default terminal is installed", async (app, name, args) => {
    const executable = path.join(bin, name);
    installed(executable, path.join(bin, "x-terminal-emulator"), path.join(bin, "warp"));
    await openIn(dir, app);
    expect(spawn).toHaveBeenCalledWith(executable, args, expect.objectContaining({ cwd: dir }));
  });

  it("finds a user-local editor launcher outside PATH", async () => {
    const zed = path.join(os.homedir(), ".local", "bin", "zed");
    installed(zed);
    await openIn(dir, "zed");
    expect(accessSync).toHaveBeenCalledWith(zed, constants.X_OK);
    expect(spawn).toHaveBeenCalledWith(zed, [dir], expect.objectContaining({ cwd: dir }));
  });

  it.each([path.join(bin, "pycharm.sh"), path.join("/snap/bin", "pycharm-professional")])(
    "opens a file at a line using the PyCharm launcher %s",
    async (executable) => {
      installed(executable);
      const file = "test & build.py";
      await openAtLine(dir, file, 5, "pycharm");
      expect(spawn).toHaveBeenCalledWith(
        executable,
        ["--line", "5", path.join(dir, file)],
        expect.objectContaining({ cwd: dir }),
      );
    },
  );

  it("reports missing apps and ignores PATH entries that are relative to the worktree", async () => {
    installed("cursor", path.join("bin", "cursor"));
    await expect(openIn(dir, "cursor")).rejects.toThrow("Could not find Cursor");
    await expect(openIn(dir, "terminal")).rejects.toThrow("Could not find a Linux terminal");
    expect(spawn).not.toHaveBeenCalled();
  });
});
