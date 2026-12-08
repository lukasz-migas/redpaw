/** The empty board on first run: folders of clones found in common places, and which tools are set up. */

import { type ReactElement, useState } from "react";
import { Button } from "@/components/ui/button";
import type { AiStatus, SetupTools } from "../../shared/types.ts";
import { APP_NAME } from "../../shared/types.ts";
import { useSetupFolders, useSetupTools } from "../api.ts";
import { type Tone, ToneIcon } from "./status.tsx";

interface Check {
  label: string;
  tone: Tone;
  /** Short state for the icon, read out by screen readers. */
  state: string;
  text: string;
}

/** One line per tool: git and gh are required, the AI CLIs optional. */
export function setupChecks(tools: SetupTools): Check[] {
  const gh: Check = !tools.gh
    ? {
        label: "GitHub CLI",
        tone: "bad",
        state: "Not found",
        text: "Install it from cli.github.com, then run gh auth login.",
      }
    : !tools.ghLoggedIn
      ? { label: "GitHub CLI", tone: "bad", state: "Not logged in", text: "Found, not logged in. Run gh auth login." }
      : { label: "GitHub CLI", tone: "ok", state: "Found", text: "Found and logged in." };
  const ai = aiFound(tools.ai);
  return [
    tools.git
      ? { label: "git", tone: "ok", state: "Found", text: "Found." }
      : { label: "git", tone: "bad", state: "Not found", text: "Install git to see your clones." },
    gh,
    ai.length > 0
      ? { label: "AI CLIs", tone: "ok", state: "Found", text: `${ai.join(", ")}. Turn summaries on in the settings.` }
      : { label: "AI CLIs", tone: "off", state: "None found", text: "None found. Optional: AI summaries stay off." },
  ];
}

const AI_NAMES: [keyof Omit<AiStatus, "ollamaModels">, string][] = [
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["copilot", "Copilot"],
  ["ollama", "Ollama"],
];

function aiFound(ai: AiStatus): string[] {
  return AI_NAMES.filter(([key]) => ai[key]).map(([, name]) => name);
}

/**
 * Shown while no repositories are set up. Lists the folders of clones found in common places, all
 * ticked, and adds the ticked ones in one click; below, whether git, gh and the AI CLIs are set up.
 * Folders and tools are read on the server's machine, which a paired device is not.
 */
export function SetupPanel({
  local,
  readOnly,
  onAddFolders,
  onChoose,
}: {
  /** The browser runs on the server's machine. */
  local: boolean;
  /** The server refuses changes from this browser, so nothing can be added from here. */
  readOnly: boolean;
  /** Add these folders as folders of clones. */
  onAddFolders: (paths: string[]) => void;
  /** Open the settings to pick repositories by hand. */
  onChoose: () => void;
}): ReactElement {
  const { data: found, error } = useSetupFolders(true);
  const tools = useSetupTools(true);
  // folders left out by the user; everything else found is ticked
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const folders = found ?? [];
  const ticked = folders.filter((folder) => !unticked.has(folder.path)).map((folder) => folder.path);

  const toggle = (path: string) =>
    setUnticked((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  return (
    <section className="mx-auto max-w-lg space-y-5 rounded-lg border bg-card p-6">
      <div className="space-y-1 text-center">
        <h2 className="font-medium">Add your repositories</h2>
        <p className="text-sm text-muted-foreground">
          Point {APP_NAME} at a folder of clones, or add repositories one by one.
        </p>
      </div>

      {error ? (
        <p className="text-sm text-muted-foreground">Could not look for folders of clones.</p>
      ) : !found ? (
        <p className="text-sm text-muted-foreground">Looking for your clones...</p>
      ) : folders.length === 0 ? (
        <p className="text-sm text-muted-foreground">No folder of clones found in the usual places.</p>
      ) : (
        <fieldset className="space-y-1">
          <legend className="mb-1 text-sm font-medium">
            {local ? "Found on this computer" : `Found on the computer running ${APP_NAME}`}
          </legend>
          {folders.map((folder) => (
            <label key={folder.path} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={!unticked.has(folder.path)}
                disabled={readOnly}
                onChange={() => toggle(folder.path)}
              />
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={folder.path}>
                {folder.path}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {folder.repos} {folder.repos === 1 ? "repo" : "repos"}
              </span>
            </label>
          ))}
        </fieldset>
      )}

      {readOnly ? (
        <p className="text-center text-sm text-muted-foreground">
          Add repositories on the computer running {APP_NAME}, or connect through Tailscale.
        </p>
      ) : (
        <div className="flex flex-wrap justify-center gap-2">
          {folders.length > 0 && (
            <Button disabled={ticked.length === 0} onClick={() => onAddFolders(ticked)}>
              Add {ticked.length === 1 ? "this folder" : `${ticked.length} folders`}
            </Button>
          )}
          <Button variant={folders.length > 0 ? "outline" : "default"} onClick={onChoose}>
            Choose repositories
          </Button>
        </div>
      )}

      {tools.data && (
        <div className="space-y-2 border-t pt-4">
          <ul className="space-y-1.5" aria-label="Setup">
            {setupChecks(tools.data).map((check) => (
              <li key={check.label} className="flex items-start gap-2 text-sm">
                <ToneIcon tone={check.tone} label={check.state} className="mt-0.5" />
                <span className="font-medium">{check.label}</span>
                <span className="text-muted-foreground">{check.text}</span>
              </li>
            ))}
          </ul>
          <div className="text-center">
            <Button variant="ghost" size="sm" disabled={tools.isFetching} onClick={() => void tools.refetch()}>
              {tools.isFetching ? "Checking..." : "Check again"}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
