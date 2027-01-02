import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { findRow, type RepoRow } from "../../shared/board.ts";
import type { Snapshot } from "../../shared/types.ts";
import { ago } from "../api.ts";
import { type DraftDestination, draftLabel, resolveDraft, unavailableDraft } from "../draftResume.ts";
import { discardDraft, draftText, listDrafts, reloadDraftForm, renameDraft, type SavedDraft } from "../drafts.ts";
import { errorMessage, showToast } from "../toast.ts";
import { TEXTAREA } from "./form.tsx";

/** The drafts saved in this browser, with a way back to each form or to recover its text. */
export function DraftsDialog({
  open,
  rows,
  snapshot,
  now,
  onClose,
  onResume,
}: {
  open: boolean;
  rows: RepoRow[];
  snapshot: Snapshot;
  now: number;
  onClose: () => void;
  onResume: (destination: DraftDestination, field: string) => void;
}) {
  const client = useQueryClient();
  const [drafts, setDrafts] = useState(listDrafts);
  const [checking, setChecking] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, { reason: string; retry: boolean }>>({});
  const [copyable, setCopyable] = useState<{ id: string; text: string } | null>(null);
  const pending = useRef<object | null>(null);
  const resumed = useRef(false);
  useEffect(() => {
    const refresh = () => setDrafts(listDrafts());
    window.addEventListener("storage", refresh);
    return () => {
      pending.current = null;
      window.removeEventListener("storage", refresh);
    };
  }, []);

  const resume = async (draft: SavedDraft) => {
    if (pending.current) return;
    const request = {};
    pending.current = request;
    setChecking(draft.id);
    const failed = (reason: string, retry: boolean) => setErrors((old) => ({ ...old, [draft.id]: { reason, retry } }));
    try {
      const destination = await resolveDraft(draft.target, rows, snapshot, client);
      if (pending.current !== request) return;
      if (typeof destination === "string") return failed(destination, false);
      const current = listDrafts();
      const found = current.find(({ id }) => id === draft.id);
      if (!found) return setDrafts(current);
      const slug = "slug" in found.target ? findRow(rows, found.target.slug)?.remote?.slug : undefined;
      const moved = slug ? renameDraft(found, slug) : found;
      if (!moved) {
        return failed("The repository was renamed, and this item already has a draft under the new name.", false);
      }
      const field = moved.fields[0];
      if (!field) return;
      reloadDraftForm(moved.id);
      resumed.current = true;
      onResume(destination, field);
    } catch (error) {
      if (pending.current === request) failed(`Could not open the original form. ${errorMessage(error)}`, true);
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setChecking(null);
      }
    }
  };

  const copy = async (draft: SavedDraft) => {
    const text = draftText(draft);
    if (text === null) return setDrafts(listDrafts());
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        showToast("success", "Copied draft text");
        return;
      }
    } catch {
      // A browser can offer the clipboard API and still deny clipboard access.
    }
    setCopyable({ id: draft.id, text });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        pending.current = null;
        onClose();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-lg"
        onCloseAutoFocus={(event) => {
          if (resumed.current) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Drafts</DialogTitle>
          <DialogDescription>Unsent text saved in this browser.</DialogDescription>
        </DialogHeader>
        {drafts.length === 0 ? (
          <p className="py-4 text-center text-muted-foreground">No saved drafts.</p>
        ) : (
          <ul className="min-h-0 divide-y overflow-y-auto rounded-lg border">
            {drafts.map((draft) => {
              const { type, where } = draftLabel(draft.target);
              const unavailable = unavailableDraft(draft.target, rows);
              const failed = errors[draft.id];
              const reason = unavailable ?? failed?.reason;
              const date = draft.savedAt === null ? null : new Date(draft.savedAt);
              return (
                <li key={draft.id} className="space-y-2 p-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="font-medium">{type}</span>
                    {date && Number.isFinite(date.getTime()) && (
                      <time
                        dateTime={date.toISOString()}
                        className="text-xs text-muted-foreground"
                        title={date.toLocaleString()}
                      >
                        Edited {ago(date.toISOString(), now)} ago
                      </time>
                    )}
                  </div>
                  <p className="text-xs break-words text-muted-foreground">{where}</p>
                  {reason && (
                    <p className="text-xs text-muted-foreground" role="status">
                      {reason}
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {!unavailable && (!failed || failed.retry) && (
                      <Button
                        size="xs"
                        disabled={checking !== null}
                        onClick={() => void resume(draft)}
                        aria-label={`Resume ${type.toLowerCase()} for ${where}`}
                      >
                        {checking === draft.id ? "Checking" : "Resume"}
                      </Button>
                    )}
                    {reason && (
                      <Button size="xs" variant="outline" onClick={() => void copy(draft)}>
                        Copy text
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={checking === draft.id}
                      aria-label={`Discard ${type.toLowerCase()} for ${where}`}
                      onClick={() => {
                        const current = listDrafts().find(({ id }) => id === draft.id);
                        if (current && !discardDraft(current)) showToast("error", "Could not discard the draft");
                        if (copyable?.id === draft.id) setCopyable(null);
                        setDrafts(listDrafts());
                      }}
                    >
                      Discard
                    </Button>
                  </div>
                  {copyable?.id === draft.id && (
                    <textarea
                      aria-label="Draft text"
                      className={TEXTAREA}
                      readOnly
                      value={copyable.text}
                      onFocus={(event) => event.currentTarget.select()}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
