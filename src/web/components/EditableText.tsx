/**
 * The title and the description of an issue or a pull request, each with an in-place editor when
 * the viewer may change it. Drafts are kept in the browser, and an edit names the text it replaces
 * so the server can refuse it when GitHub holds newer text (see editIssue).
 */

import { Pencil } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ShortcutAction } from "../../shared/types.ts";
import { isEditDraft, useDraft } from "../drafts.ts";
import { useShortcut } from "../shortcuts.ts";
import { Markdown } from "./Markdown.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { Section } from "./Section.tsx";

/** How one part of an issue or pull request is saved, and how that save is going. */
export interface TextEdit {
  /** Where the draft is kept in the browser. */
  draftKey: string;
  canEdit: boolean;
  /** What the reload button names after a failed save, such as "issue". */
  noun: string;
  saving: boolean;
  error: unknown;
  /** Save `value` over `was`, the text as it was when editing began; `done` runs once it is saved. */
  save: (value: string, was: string, done: () => void) => void;
  /** Read the issue or pull request again, to see what changed on GitHub. */
  reload: () => void;
}

/**
 * After a failed edit (its reason is in a toast): a reload shows what changed on GitHub while the
 * draft stays.
 */
function EditError({ edit }: { edit: TextEdit }) {
  if (!edit.error) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-bad">Not saved.</span>
      <Button variant="outline" size="xs" onClick={edit.reload}>
        Reload {edit.noun}
      </Button>
    </div>
  );
}

/** The title and number as the page heading, with an in-place editor when the viewer may change it. */
export function EditableTitle({ title, number, edit }: { title: string; number: number; edit: TextEdit }) {
  // the title as it was when editing began, so a change made on GitHub meanwhile is not overwritten
  const [draft, setDraft] = useDraft(edit.draftKey, isEditDraft);
  const save = () => {
    if (draft === null || !draft.text.trim()) return;
    if (draft.text.trim() === title) return setDraft(null);
    edit.save(draft.text, draft.was, () => setDraft(null));
  };
  if (draft === null) {
    return (
      <h1 className="flex items-start gap-2 text-2xl leading-tight font-semibold tracking-tight sm:text-3xl">
        <span className="min-w-0 flex-1 break-words">
          {title} <span className="font-normal text-muted-foreground">#{number}</span>
        </span>
        {edit.canEdit && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Edit title"
            onClick={() => setDraft({ text: title, was: title })}
          >
            <Pencil />
          </Button>
        )}
      </h1>
    );
  }
  return (
    <div className="space-y-1">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <Input
          data-draft-key={edit.draftKey}
          className="min-w-0 flex-1 basis-48"
          value={draft.text}
          onChange={(event) => setDraft({ ...draft, text: event.target.value })}
          onKeyDown={(event) => event.key === "Escape" && setDraft(null)}
          aria-label="Title"
          autoFocus
        />
        <Button type="submit" size="sm" disabled={edit.saving || !draft.text.trim()}>
          {edit.saving ? "Saving" : "Save"}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={edit.saving} onClick={() => setDraft(null)}>
          Cancel
        </Button>
      </form>
      <EditError edit={edit} />
    </div>
  );
}

/** The description as a section, with an in-place editor when the viewer may change it. */
export function EditableDescription({
  body,
  edit,
  shortcut = null,
  header,
  onStart,
}: {
  body: string;
  edit: TextEdit;
  /** A shortcut that starts editing, if the page has one. */
  shortcut?: ShortcutAction | null;
  /** Drawn in place of the "Description" heading, such as a control the page puts there. */
  header?: ReactNode;
  /** Called when editing starts, by its button or shortcut. */
  onStart?: () => void;
}) {
  const [draft, setDraft] = useDraft(edit.draftKey, isEditDraft);
  const start = () => {
    setDraft({ text: body, was: body });
    onStart?.();
  };
  useShortcut(shortcut, () => {
    if (!edit.canEdit) return;
    // with a draft already open, the shortcut brings it into view
    if (draft === null) start();
    else onStart?.();
  });
  const button = edit.canEdit && (
    // as high as the control in the header, small beside a heading
    <Button variant="ghost" size={header ? "control" : "xs"} onClick={start}>
      <Pencil /> Edit
    </Button>
  );
  if (draft === null) {
    return (
      <Section title="Description" header={header} aside={button}>
        {body.trim() ? (
          <Markdown text={body} className="rounded-lg border bg-card px-3 py-2" />
        ) : (
          <p className="text-sm text-muted-foreground">No description.</p>
        )}
      </Section>
    );
  }
  return (
    <Section title="Description" header={header}>
      <MarkdownEditor
        data-draft-key={edit.draftKey}
        label="Description"
        className="min-h-48"
        value={draft.text}
        onChange={(text) => setDraft({ ...draft, text })}
        onKeyDown={(event) => event.key === "Escape" && !edit.saving && setDraft(null)}
        readOnly={edit.saving}
        autoFocus
      />
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={edit.saving}
          onClick={() =>
            draft.text === draft.was ? setDraft(null) : edit.save(draft.text, draft.was, () => setDraft(null))
          }
        >
          {edit.saving ? "Saving" : "Save"}
        </Button>
        <Button variant="outline" size="sm" disabled={edit.saving} onClick={() => setDraft(null)}>
          Cancel
        </Button>
      </div>
      <EditError edit={edit} />
    </Section>
  );
}
