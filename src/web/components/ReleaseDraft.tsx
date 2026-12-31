/** The published or saved release for a selected tag, and the settings for its expected assets. */

import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { GitHubRelease, ReleaseLinkState } from "../../shared/releases.ts";
import { useSaveReleaseAssets } from "../api.ts";
import { useDraft } from "../drafts.ts";
import { ErrorText, Field, RestoredDraft, TEXTAREA } from "./form.tsx";
import { Markdown, MarkdownRepo } from "./Markdown.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";

type ReleaseEdit = { notes: string; previous: string; sha: string };

function isReleaseEdit(value: unknown): value is ReleaseEdit {
  const edit = value as Partial<ReleaseEdit> | null;
  return [edit?.notes, edit?.previous, edit?.sha].every((field) => typeof field === "string");
}

/** A link to the saved release or draft on GitHub. */
export function GitHubReleaseLink({
  release,
  includeTag = false,
  onOpen,
}: {
  release: ReleaseLinkState;
  includeTag?: boolean;
  onOpen?: () => void;
}) {
  return (
    <a
      href={release.url}
      target="_blank"
      rel="noreferrer"
      onClick={onOpen}
      className="inline-flex items-center gap-1 underline"
    >
      {release.draft
        ? includeTag
          ? "Draft"
          : "Open draft on GitHub"
        : includeTag
          ? "Published"
          : "Open release on GitHub"}
      {includeTag && <span className="font-mono">{release.tag}</span>}
      <ExternalLink className="size-3" />
    </a>
  );
}

/** Show the effective target commit of a release or the target assessed for a new draft. */
export function ReleaseTarget({ slug, sha }: { slug: string; sha: string | null }) {
  return (
    <p className="text-xs text-muted-foreground">
      Target commit{" "}
      {sha ? (
        <a
          href={`https://github.com/${slug}/commit/${sha}`}
          title={sha}
          target="_blank"
          rel="noreferrer"
          className="font-mono underline"
        >
          {sha.slice(0, 12)}
        </a>
      ) : (
        "unknown"
      )}
    </p>
  );
}

/** Notes and asset status of a GitHub release. Only a writable draft gets an editor. */
export function SavedRelease({
  release,
  slug,
  expected,
  prepared,
  editable,
  saving,
  onOpen,
  onSave,
}: {
  release: GitHubRelease;
  slug: string;
  expected: string[];
  prepared: string | null;
  editable: boolean;
  saving: boolean;
  onOpen: () => void;
  onSave: (notes: string, previous: string, sha: string, done: () => void) => void;
}) {
  const [edit, setEdit, restored] = useDraft(`release-edit:${slug.toLowerCase()}:${release.id}:notes`, isReleaseEdit);
  const outdated = edit !== null && (edit.previous !== release.notes || edit.sha !== release.sha);
  const missing = expected.filter((name) => !release.assets.includes(name));
  const change = (notes: string) => {
    if (release.sha) setEdit(edit ? { ...edit, notes } : { notes, previous: release.notes, sha: release.sha });
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span>{release.draft ? "Draft on GitHub" : "Published on GitHub"}</span>
        <GitHubReleaseLink release={release} onOpen={onOpen} />
      </div>
      <ReleaseTarget slug={slug} sha={release.sha} />
      <p className="break-words text-xs text-muted-foreground">
        {release.assets.length ? `Attached assets: ${release.assets.join(", ")}` : "No attached assets"}
      </p>
      {expected.length > 0 && (
        <p className={missing.length ? "break-words text-xs text-bad" : "text-xs text-muted-foreground"}>
          {missing.length ? `Missing assets: ${missing.join(", ")}` : "All expected assets are attached"}
        </p>
      )}
      <MarkdownRepo value={slug}>
        {editable ? (
          <>
            <RestoredDraft restored={restored} onDiscard={() => setEdit(null)} />
            <MarkdownEditor
              label="Release notes"
              className="min-h-40 font-mono text-xs"
              value={edit?.notes ?? release.notes}
              onChange={change}
              readOnly={saving}
              images={false}
            />
            {outdated && <p className="text-xs text-bad">The saved notes or target changed on GitHub.</p>}
            <div className="flex flex-wrap gap-2">
              <Button
                size="control"
                disabled={!edit || edit.notes === release.notes || saving || outdated}
                onClick={() => edit && onSave(edit.notes, edit.previous, edit.sha, () => setEdit(null))}
              >
                {saving ? "Saving" : "Save draft notes"}
              </Button>
              {edit && !restored && (outdated || edit.notes !== release.notes) && (
                <Button size="control" variant="outline" disabled={saving} onClick={() => setEdit(null)}>
                  Discard local edits
                </Button>
              )}
              {!edit && prepared !== null && prepared !== release.notes && (
                <Button size="control" variant="outline" onClick={() => change(prepared)}>
                  Use prepared notes
                </Button>
              )}
            </div>
          </>
        ) : release.notes ? (
          <Markdown text={release.notes} className="rounded-lg border px-3 py-2" />
        ) : null}
      </MarkdownRepo>
    </div>
  );
}

/** Edit the optional asset filename list for this repository. */
export function ExpectedReleaseAssets({ slug, names }: { slug: string; names: string[] }) {
  const save = useSaveReleaseAssets(slug);
  return (
    <details className="text-xs">
      <summary className="cursor-pointer text-muted-foreground">Expected asset filenames</summary>
      <form
        className="mt-2 space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          const value = new FormData(event.currentTarget).get("names");
          if (typeof value === "string") save.mutate(value.split(/\r?\n/));
        }}
      >
        <Field label="One filename per line">
          <textarea
            key={JSON.stringify(names)}
            name="names"
            className={TEXTAREA}
            defaultValue={names.join("\n")}
            readOnly={save.isPending}
            onInput={() => save.isSuccess && save.reset()}
          />
        </Field>
        <ErrorText error={save.error} />
        <Button size="xs" variant="outline" type="submit" disabled={save.isPending}>
          {save.isPending ? "Saving" : "Save expected filenames"}
        </Button>
        {save.isSuccess && (
          <span className="ml-2 text-muted-foreground" role="status">
            Saved
          </span>
        )}
      </form>
    </details>
  );
}
