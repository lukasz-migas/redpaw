/**
 * "Hand to agent" (ADR 0027): a prompt built from a failed run, a failed test or an issue, which
 * the user can change, then a terminal opened in a worktree with Claude Code or Codex running on it.
 */

import { useMutation, useQuery } from "@tanstack/react-query";
import { Bot } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AGENT_TERMINAL_BLOCKERS,
  AGENTS,
  type AgentId,
  type HandoffKind,
  type HandoffTest,
  TERMINALS,
  type TerminalId,
} from "../../shared/types.ts";
import { post, useAiStatus, useConfig } from "../api.ts";
import { tracked } from "../toast.ts";
import { ErrorText, Field, SELECT, TEXTAREA } from "./form.tsx";

/** What the prompt is built from: a run, one failed test of a run, or an issue. */
export type HandoffSource =
  | { kind: Exclude<HandoffKind, "test">; slug: string; id: number }
  | { kind: "test"; slug: string; id: number; job: number | null; test: HandoffTest };

/** A worktree the agent can start in. */
export interface HandoffPlace {
  path: string;
  /** Null when HEAD is detached. */
  branch: string | null;
}

/**
 * The worktree to start in: one on an expected branch (the run's, or one linked to the issue),
 * else the main worktree, else the first. Null when there are none.
 */
export function pickPlace(
  places: HandoffPlace[],
  branches: string[],
  isMain: (path: string) => boolean,
): string | null {
  const onBranch = places.find((place) => place.branch !== null && branches.includes(place.branch));
  return (onBranch ?? places.find((place) => isMain(place.path)) ?? places[0])?.path ?? null;
}

/** The hand-off dialog: worktree, agent, terminal and the prompt to read and change, then Start. */
export function HandoffDialog({
  source,
  title,
  places,
  branches,
  mainPath = null,
  onClose,
}: {
  source: HandoffSource;
  title: string;
  places: HandoffPlace[];
  /** Branches the work belongs on; a worktree on another one gets a note. */
  branches: string[];
  /** Path of the repo's main worktree, chosen when none is on an expected branch. */
  mainPath?: string | null;
  onClose: () => void;
}) {
  const config = useConfig();
  const { data: status } = useAiStatus(true);
  const [chosen, setPath] = useState<string | null>(null);
  // a worktree removed while the dialog is open falls back to the pick, as the select shows it
  const path =
    chosen !== null && places.some((candidate) => candidate.path === chosen)
      ? chosen
      : pickPlace(places, branches, (candidate) => candidate === mainPath);
  const [agent, setAgent] = useState<AgentId | null>(null);
  const [terminal, setTerminal] = useState<TerminalId | null>(null);
  const [prompt, setPrompt] = useState<string | null>(null);
  const chosenAgent = agent ?? config?.agent ?? "claude";
  const chosenTerminal = terminal ?? config?.terminal ?? "terminal";

  const built = useQuery({
    queryKey: ["agent-prompt", source],
    queryFn: () => post<{ prompt: string }>("/api/agent/prompt", source),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: false,
  });
  // filled once; later edits are the user's
  useEffect(() => {
    if (built.data && prompt === null) setPrompt(built.data.prompt);
  }, [built.data, prompt]);

  const place = places.find((candidate) => candidate.path === path);
  const elsewhere = place && branches.length > 0 && (place.branch === null || !branches.includes(place.branch));
  const installed = (id: AgentId) => status === undefined || status[id];
  const blocker = AGENT_TERMINAL_BLOCKERS[chosenTerminal];

  const launch = useMutation({
    mutationFn: () =>
      tracked(
        () => post("/api/agent/launch", { path, agent: chosenAgent, terminal: chosenTerminal, prompt }),
        `Starting ${AGENTS[chosenAgent]}`,
        `Started ${AGENTS[chosenAgent]} in ${TERMINALS[chosenTerminal]}`,
      ),
    onSuccess: onClose,
  });

  const ready = path !== null && !!prompt?.trim() && installed(chosenAgent) && !blocker && !launch.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) launch.mutate();
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Opens a terminal in the worktree with the agent running on this prompt. The material comes from GitHub: read
            it before you start.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <Field label="Worktree">
            {places.length === 0 ? (
              <p className="text-sm text-muted-foreground">This repository has no clone on this machine.</p>
            ) : (
              <select className={SELECT} value={path ?? ""} onChange={(event) => setPath(event.target.value)}>
                {places.map((candidate) => (
                  <option key={candidate.path} value={candidate.path}>
                    {`${candidate.branch ?? "detached HEAD"} in ${candidate.path}`}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {elsewhere && (
            <p className="text-xs text-warn">
              This worktree is not on {branches.length === 1 ? branches[0] : "a branch linked to the issue"}.
            </p>
          )}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Field label="Agent">
              <select
                className={SELECT}
                value={chosenAgent}
                onChange={(event) => setAgent(event.target.value as AgentId)}
              >
                {(Object.entries(AGENTS) as [AgentId, string][]).map(([id, name]) => (
                  <option key={id} value={id} disabled={!installed(id)}>
                    {installed(id) ? name : `${name} (not found)`}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Terminal">
              <select
                className={SELECT}
                value={chosenTerminal}
                onChange={(event) => setTerminal(event.target.value as TerminalId)}
              >
                {(Object.entries(TERMINALS) as [TerminalId, string][]).map(([id, name]) => (
                  <option key={id} value={id} disabled={!!AGENT_TERMINAL_BLOCKERS[id]}>
                    {AGENT_TERMINAL_BLOCKERS[id] ? `${name} (${AGENT_TERMINAL_BLOCKERS[id]})` : name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {blocker && (
            <p className="text-xs text-warn">
              {TERMINALS[chosenTerminal]} {blocker}; pick another terminal.
            </p>
          )}
          <Field label="Prompt">
            {built.isLoading ? (
              <p className="text-sm text-muted-foreground">Building the prompt</p>
            ) : (
              <textarea
                className={`${TEXTAREA} min-h-64 font-mono text-xs`}
                value={prompt ?? ""}
                onChange={(event) => setPrompt(event.target.value)}
              />
            )}
          </Field>
          <ErrorText error={launch.error ?? built.error} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready}>
              <Bot />
              {launch.isPending ? "Starting" : `Start ${AGENTS[chosenAgent]}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
