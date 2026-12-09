/** Parts of the side panel of the issue and pull request pages: labels, people and links. */

import { Pencil } from "lucide-react";
import { type ReactNode, useContext, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { IssueLink, ShortcutAction } from "../../shared/types.ts";
import { useIssueOptions } from "../api.ts";
import { BoardSlugs } from "../boardSlugs.ts";
import { issueHref, pullHref } from "../route.ts";
import { useShortcut } from "../shortcuts.ts";
import { ErrorText, Toggles, toggled } from "./form.tsx";
import { Section } from "./Section.tsx";

/** A label as GitHub colours it: its name next to a dot of its colour. */
export function LabelBadge({ label }: { label: { name: string; color: string } }) {
  return (
    <Badge variant="outline">
      <span className="size-2 rounded-full" style={{ background: `#${label.color}` }} />
      {label.name}
    </Badge>
  );
}

/** A linked issue or pull request: its page in the app when its repo is on the board, else GitHub. */
export function LinkTo({ link, children }: { link: IssueLink; children?: ReactNode }) {
  const slugs = useContext(BoardSlugs);
  const inApp = slugs.has(link.slug.toLowerCase());
  const text = children ?? (
    <>
      {link.title} <span className="text-muted-foreground">{`${link.slug}#${link.number}`}</span>
    </>
  );
  if (!inApp) {
    return (
      <a href={link.url} target="_blank" rel="noreferrer" className="hover:underline">
        {text}
      </a>
    );
  }
  return (
    <a href={(link.kind === "pull" ? pullHref : issueHref)(link.slug, link.number)} className="hover:underline">
      {text}
    </a>
  );
}

/**
 * Labels or people in the side panel. Edit shows the repo's choices as toggles; the changes are
 * sent once, on Done.
 */
export function Picker({
  title,
  slug,
  kind,
  current,
  labels = [],
  exclude = [],
  allowed,
  shortcut = null,
  saving,
  save,
  display,
}: {
  title: string;
  /** The repo whose labels or assignable people are offered. */
  slug: string;
  kind: "labels" | "people";
  /** The names set now. */
  current: string[];
  /** The labels set now, for their colours. */
  labels?: { name: string; color: string }[];
  /** Names never offered, such as the author of a pull request as its reviewer. */
  exclude?: string[];
  allowed: boolean;
  /** A shortcut that starts editing, if the page has one. */
  shortcut?: ShortcutAction | null;
  saving: boolean;
  /** Send the changes; `done` runs once they are saved. */
  save: (add: string[], remove: string[], done: () => void) => void;
  /** What is shown while not editing; "None." when it is empty. */
  display: ReactNode;
}) {
  const [draft, setDraft] = useState<Set<string> | null>(null);
  const options = useIssueOptions(draft ? slug : null);
  useShortcut(shortcut, () => {
    if (allowed && !draft) setDraft(new Set(current));
  });

  const choices: { name: string; mark?: ReactNode }[] =
    kind === "labels"
      ? [...(options.data?.labels ?? []), ...labels].map((label) => ({
          name: label.name,
          mark: <span className="size-2 rounded-full" style={{ background: `#${label.color}` }} />,
        }))
      : [...(options.data?.assignees ?? []), ...current].map((name) => ({ name }));
  // the repo's list is capped, so what is set already is added to it to stay removable
  const unique = choices.filter(
    (choice, index) =>
      !exclude.includes(choice.name) && choices.findIndex((other) => other.name === choice.name) === index,
  );

  const done = () => {
    if (!draft) return;
    const add = [...draft].filter((name) => !current.includes(name));
    const remove = current.filter((name) => !draft.has(name));
    if (add.length + remove.length === 0) return setDraft(null);
    save(add, remove, () => setDraft(null));
  };

  return (
    <Section
      title={title}
      aside={
        allowed &&
        !draft && (
          <Button variant="ghost" size="xs" onClick={() => setDraft(new Set(current))}>
            <Pencil /> Edit
          </Button>
        )
      }
    >
      {draft ? (
        <div className="space-y-2">
          {options.isLoading && <p className="text-xs text-muted-foreground">Loading choices</p>}
          <Toggles
            label={title}
            options={unique}
            chosen={draft}
            onToggle={(name) => setDraft((old) => (old ? toggled(old, name) : old))}
          />
          <div className="flex gap-2">
            <Button size="xs" disabled={saving} onClick={done}>
              {saving ? "Saving" : "Done"}
            </Button>
            <Button variant="outline" size="xs" disabled={saving} onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
          <ErrorText error={options.error} />
        </div>
      ) : (
        display || <p className="text-sm text-muted-foreground">None.</p>
      )}
    </Section>
  );
}
