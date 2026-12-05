/** Client for the local API: live snapshot over server-sent events, config, pin picker data. */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { Config, FileChange, IssueOptions, PullDetail, Snapshot, Workflow } from "../shared/types.ts";

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
  return body as T;
}

/** POST a JSON body to the local API. Rejects with the server's error message. */
export function post<T = unknown>(url: string, body: unknown): Promise<T> {
  return json<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Changed and untracked files of a worktree, for the commit dialog. Always read fresh. */
export function useChanges(path: string | null) {
  return useQuery({
    queryKey: ["changes", path],
    queryFn: () => json<FileChange[]>(`/api/git/changes?path=${encodeURIComponent(path ?? "")}`),
    enabled: path !== null,
    gcTime: 0,
  });
}

/** Labels and assignable people of a repo, fetched when the new-issue dialog selects it. */
export function useIssueOptions(slug: string | null) {
  return useQuery({
    queryKey: ["issue-options", slug],
    queryFn: () => json<IssueOptions>(`/api/issue-options?slug=${encodeURIComponent(slug ?? "")}`),
    enabled: slug !== null,
    staleTime: 300_000,
  });
}

/** One pull request in full. */
export function usePull(slug: string, number: number) {
  return useQuery({
    queryKey: ["pull", slug.toLowerCase(), number],
    queryFn: () => json<PullDetail>(`/api/pull?slug=${encodeURIComponent(slug)}&number=${number}`),
    staleTime: 30_000,
  });
}

/** The board snapshot, kept current by the server pushing patches. */
export function useSnapshot(): { snapshot: Snapshot | undefined; connected: boolean } {
  const client = useQueryClient();
  const [connected, setConnected] = useState(false);
  const { data } = useQuery({
    queryKey: ["snapshot"],
    queryFn: () => json<Snapshot>("/api/snapshot"),
    staleTime: Number.POSITIVE_INFINITY,
  });

  useEffect(() => {
    const events = new EventSource("/api/events");
    events.onopen = () => setConnected(true);
    events.onerror = () => setConnected(false); // the browser reconnects on its own
    events.addEventListener("snapshot", (event) => {
      client.setQueryData(["snapshot"], JSON.parse(event.data));
    });
    events.addEventListener("patch", (event) => {
      const patch = JSON.parse(event.data) as Partial<Snapshot>;
      client.setQueryData<Snapshot>(["snapshot"], (old) => (old ? { ...old, ...patch } : old));
    });
    return () => events.close();
  }, [client]);

  return { snapshot: data, connected };
}

export function useConfig(): Config | undefined {
  return useQuery({ queryKey: ["config"], queryFn: () => json<Config>("/api/config") }).data;
}

/** Save the whole config. The server answers with the normalised version. */
export function useSaveConfig(): (config: Config) => void {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (config: Config) =>
      json<Config>("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      }),
    onMutate: (config) => client.setQueryData(["config"], config),
    onSuccess: (config) => client.setQueryData(["config"], config),
    onError: () => client.invalidateQueries({ queryKey: ["config"] }),
  }).mutate;
}

export function useRefresh(): { refresh: () => void; refreshing: boolean } {
  const mutation = useMutation({ mutationFn: () => json("/api/refresh", { method: "POST" }) });
  return { refresh: () => mutation.mutate(), refreshing: mutation.isPending };
}

/** Workflows and branches of a repo, fetched when the pin picker selects it. */
export function useWorkflows(slug: string | null) {
  return useQuery({
    queryKey: ["workflows", slug],
    queryFn: () =>
      json<{ workflows: Workflow[]; branches: string[] }>(
        `/api/workflows?slug=${encodeURIComponent(slug ?? "")}`,
      ),
    enabled: slug !== null,
    staleTime: 60_000,
  });
}

/** Re-render on an interval so relative times stay current. */
export function useNow(everyMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** "5s", "12m", "3h", "4d" since the given ISO time. */
export function ago(iso: string | null | undefined, now: number): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 86_400 * 60) return `${Math.floor(seconds / 86_400)}d`;
  return `${Math.floor(seconds / (86_400 * 30))}mo`;
}
