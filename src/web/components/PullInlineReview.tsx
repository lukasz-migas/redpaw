import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { PendingPullReview, PullDetail, PullReviewEvent, PullReviewLine, PullThread } from "../../shared/types.ts";
import { post, pullQuery } from "../api.ts";
import { ErrorText } from "./form.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";

export type InlineReviewTarget = { head: string; url: string } & (
  | { action: "add"; position: PullReviewLine; reviewId: string | null; text: string }
  | { action: "submit"; review: PendingPullReview }
  | { action: "reply" | "resolve" | "reopen"; thread: PullThread }
  | { action: "unsupported" }
);

const TITLE = {
  add: "Add a line comment",
  submit: "Submit pending review",
  reply: "Reply to thread",
  resolve: "Resolve thread",
  reopen: "Reopen thread",
  unsupported: "Inline review is unavailable here",
};

/** Review controls for a published thread, using GitHub's permissions. */
export function PullThreadActions({
  thread,
  head,
  fallback,
  onReview,
}: {
  thread: PullThread;
  head: string;
  fallback: string;
  onReview: (target: InlineReviewTarget) => void;
}) {
  if (thread.pending) return null;
  const target = { head, thread, url: thread.comments[0]?.url ?? fallback };
  const resolution = thread.isResolved ? "reopen" : "resolve";
  return (
    <div className="flex flex-wrap gap-1">
      {thread.canReply && (
        <Button size="xs" variant="outline" onClick={() => onReview({ ...target, action: "reply" })}>
          Reply
        </Button>
      )}
      {(thread.isResolved ? thread.canReopen : thread.canResolve) && (
        <Button size="xs" variant="outline" onClick={() => onReview({ ...target, action: resolution })}>
          {thread.isResolved ? "Reopen" : "Resolve"}
        </Button>
      )}
    </div>
  );
}

/** One review action, with the head and position captured when the editor was opened. */
export function PullInlineReview({
  pull,
  target,
  onClose,
}: {
  pull: PullDetail;
  target: InlineReviewTarget;
  onClose: () => void;
}) {
  const { action, head, url } = target;
  const [body, setBody] = useState(target.action === "submit" ? target.review.body : "");
  const [event, setEvent] = useState<PullReviewEvent | "">("");
  const [suggest, setSuggest] = useState(false);
  const [replacement, setReplacement] = useState(target.action === "add" ? target.text : "");
  const client = useQueryClient();
  const write = useMutation({
    mutationFn: async () => {
      const common = { slug: pull.slug, number: pull.number, head, action, body };
      if (target.action === "unsupported") return;
      const data =
        target.action === "add"
          ? { ...target.position, reviewId: target.reviewId, replacement: suggest ? replacement : undefined }
          : target.action === "submit"
            ? { reviewId: target.review.id, commentCount: target.review.commentCount, event }
            : { threadId: target.thread.id };
      await post("/api/pull/inline-review", { ...common, ...data });
    },
    onError: () => client.invalidateQueries({ queryKey: pullQuery(pull.slug, pull.number).queryKey }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: pullQuery(pull.slug, pull.number).queryKey });
      onClose();
    },
  });
  const pending = pull.pendingReview;
  const stale = head !== pull.headSha;
  const draftChanged =
    target.action === "add"
      ? target.reviewId !== (pending?.id ?? null) || Boolean(pending && pending.head !== head)
      : target.action === "submit" &&
        (target.review.id !== pending?.id ||
          pending.head !== head ||
          target.review.commentCount !== pending.commentCount ||
          target.review.body !== pending.body);
  const canSuggest = target.action === "add" && target.position.side === "RIGHT";
  const canWrite =
    !stale &&
    !draftChanged &&
    !write.isPending &&
    action !== "unsupported" &&
    (action !== "submit" || Boolean(event)) &&
    (action !== "reply" || Boolean(body.trim())) &&
    (action !== "add" || (suggest ? replacement !== target.text : Boolean(body.trim())));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !write.isPending) onClose();
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!write.isPending}>
        <DialogHeader>
          <DialogTitle>{TITLE[action]}</DialogTitle>
          <DialogDescription>
            {target.action === "add" && (
              <>
                {" "}
                {target.position.path}, {target.position.side === "RIGHT" ? "added" : "removed"} line{" "}
                {target.position.line}. This comment stays pending until you submit the review.{" "}
              </>
            )}
            {target.action === "submit" && (
              <>
                Submit the GitHub draft with {target.review.commentCount} pending{" "}
                {target.review.commentCount === 1 ? "comment" : "comments"}.{" "}
              </>
            )}
            {target.action === "unsupported" && <>Redpaw can comment on changed lines of the full PR diff. </>}
            <a href={url} target="_blank" rel="noreferrer">
              Open on GitHub
            </a>
          </DialogDescription>
        </DialogHeader>
        {action === "submit" && (
          <label className="grid gap-1">
            Review decision
            <select
              className="rounded-md border bg-background px-2 py-1.5"
              value={event}
              disabled={write.isPending}
              onChange={(e) => setEvent(e.currentTarget.value as PullReviewEvent | "")}
            >
              <option value="" disabled>
                Choose a decision
              </option>
              <option value="COMMENT">Comment</option>
              {!pull.viewerIsAuthor && <option value="APPROVE">Approve</option>}
              {!pull.viewerIsAuthor && <option value="REQUEST_CHANGES">Request changes</option>}
            </select>
          </label>
        )}
        {(action === "add" || action === "reply" || action === "submit") && (
          <MarkdownEditor
            label={action === "submit" ? "Review summary" : action === "reply" ? "Reply" : "Line comment"}
            value={body}
            onChange={setBody}
            disabled={write.isPending}
          />
        )}
        {canSuggest && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={suggest}
              disabled={write.isPending}
              onChange={(e) => setSuggest(e.currentTarget.checked)}
            />
            Suggest a replacement
          </label>
        )}
        {suggest && (
          <label className="grid gap-1">
            Replacement line
            <input
              className="rounded-md border bg-background px-2 py-1.5 font-mono"
              value={replacement}
              disabled={write.isPending}
              onChange={(e) => setReplacement(e.currentTarget.value)}
            />
          </label>
        )}
        <ErrorText
          error={
            write.error ??
            (stale
              ? "The pull request head changed. Review the latest changes first."
              : draftChanged
                ? "Your GitHub draft changed. Reopen this action from the latest pull request."
                : null)
          }
        />
        {action !== "unsupported" && (
          <DialogFooter>
            <Button variant="outline" disabled={write.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button disabled={!canWrite} onClick={() => write.mutate()}>
              {write.isPending ? "Saving…" : action === "add" ? "Add to pending review" : TITLE[action]}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
