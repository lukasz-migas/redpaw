/**
 * A text box where typing "#" lists the repo's issues and pull requests, as on GitHub. Typing on
 * narrows the list by number or by title, fuzzily; Enter or Tab puts in the reference ("#12").
 */

import { CircleCheck, CircleDot, GitMerge, GitPullRequest, GitPullRequestClosed } from "lucide-react";
import { type ComponentProps, type Ref, useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { matchMentions, mentionAt } from "../../shared/mentions.ts";
import type { Mention } from "../../shared/types.ts";
import { useMentions } from "../api.ts";

/** Width of the list, also used to keep it inside the box. */
const LIST_WIDTH = 320;

/** Styles that decide where text wraps, copied onto the measuring copy of the box. */
const LAYOUT = [
  "boxSizing",
  "width",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "letterSpacing",
  "lineHeight",
  "textTransform",
  "wordSpacing",
  "tabSize",
] as const;

/** Where the character at `index` sits inside the box, below its line, relative to the box's corner. */
function caretPoint(box: HTMLTextAreaElement, index: number): { top: number; left: number } {
  const style = getComputedStyle(box);
  const copy = document.createElement("div");
  for (const name of LAYOUT) copy.style[name] = style[name];
  Object.assign(copy.style, {
    position: "absolute",
    visibility: "hidden",
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
    top: "0",
    left: "-9999px",
  });
  copy.textContent = box.value.slice(0, index);
  const mark = document.createElement("span");
  mark.textContent = box.value.slice(index) || ".";
  copy.append(mark);
  document.body.append(copy);
  const line = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.4;
  const point = {
    top: box.offsetTop + mark.offsetTop - box.scrollTop + line,
    left: box.offsetLeft + Math.min(mark.offsetLeft - box.scrollLeft, Math.max(0, box.clientWidth - LIST_WIDTH)),
  };
  copy.remove();
  return point;
}

const ICON = {
  issue: { open: CircleDot, closed: CircleCheck, merged: CircleCheck },
  pull: { open: GitPullRequest, closed: GitPullRequestClosed, merged: GitMerge },
} as const;

const TONE = { open: "text-ok", closed: "text-muted-foreground", merged: "text-merged" } as const;

function MentionIcon({ mention }: { mention: Mention }) {
  const Icon = ICON[mention.kind][mention.state];
  return <Icon className={cn("size-3.5 shrink-0", TONE[mention.state])} aria-hidden />;
}

/**
 * A textarea that offers "#" references to the issues and pull requests of `slug`. Without a
 * slug it is a plain textarea. `onChange` gets the new text.
 */
export function MentionTextarea({
  slug,
  value,
  onChange,
  onKeyDown,
  onSelect,
  onBlur,
  ref,
  ...props
}: Omit<ComponentProps<"textarea">, "value" | "onChange" | "ref"> & {
  slug: string | null;
  value: string;
  onChange: (value: string) => void;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const box = useRef<HTMLTextAreaElement | null>(null);
  const listId = useId();
  // the "#" being typed, with where the list shows
  const [typed, setTyped] = useState<{ start: number; caret: number; query: string; top: number; left: number } | null>(
    null,
  );
  // the "#" whose list was closed with Escape stays closed until another "#" is typed
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const open = slug !== null && typed !== null && typed.start !== dismissed;
  const mentions = useMentions(slug, open);
  const matches = open && mentions.data ? matchMentions(mentions.data, typed.query) : [];
  // the list may have shrunk since a row was picked, as when it arrives while typing
  const current = Math.min(active, Math.max(0, matches.length - 1));

  const setBox = (node: HTMLTextAreaElement | null) => {
    box.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  };

  /** Read the "#" at the caret again, after typing or moving the caret. */
  const track = (target: HTMLTextAreaElement) => {
    const caret = target.selectionStart;
    const found = slug !== null && caret === target.selectionEnd ? mentionAt(target.value, caret) : null;
    if (!found) {
      setTyped(null);
      setDismissed(null);
      return;
    }
    if (found.query !== typed?.query || found.start !== typed?.start) setActive(0);
    setTyped({ ...found, caret, ...caretPoint(target, found.start) });
  };

  const insert = (mention: Mention) => {
    if (!typed) return;
    const after = value.slice(typed.caret);
    const text = `#${mention.number}${/^\s/.test(after) ? "" : " "}`;
    const caret = typed.start + text.length;
    onChange(value.slice(0, typed.start) + text + after);
    setTyped(null);
    requestAnimationFrame(() => box.current?.setSelectionRange(caret, caret));
  };

  // Escape closes the list and nothing else: a dialog around the box listens before React does
  const openAt = open ? typed.start : null;
  useEffect(() => {
    if (openAt === null) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.target !== box.current) return;
      event.stopPropagation();
      setDismissed(openAt);
    };
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, [openAt]);

  return (
    <div className="relative">
      <textarea
        {...props}
        ref={setBox}
        value={value}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={matches[current] ? `${listId}-${matches[current].number}` : undefined}
        onChange={(event) => {
          onChange(event.target.value);
          track(event.target);
        }}
        onSelect={(event) => {
          track(event.currentTarget);
          onSelect?.(event);
        }}
        onBlur={(event) => {
          setTyped(null);
          onBlur?.(event);
        }}
        onKeyDown={(event) => {
          const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
          // a modified key, such as Cmd+Enter to post, goes on to the page
          if (open && matches.length > 0 && plain && !event.nativeEvent.isComposing) {
            const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
            if (step) {
              event.preventDefault();
              event.stopPropagation();
              setActive((current + step + matches.length) % matches.length);
              return;
            }
            const chosen = matches[current];
            if ((event.key === "Enter" || event.key === "Tab") && chosen) {
              event.preventDefault();
              event.stopPropagation();
              insert(chosen);
              return;
            }
          }
          onKeyDown?.(event);
        }}
      />
      {open && (
        <div
          className="absolute z-50 rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
          style={{ top: typed.top, left: typed.left, width: LIST_WIDTH, maxWidth: "100%" }}
        >
          {mentions.isLoading && <p className="px-2 py-1 text-xs text-muted-foreground">Loading issues</p>}
          {mentions.error && <p className="px-2 py-1 text-xs text-bad">{mentions.error.message}</p>}
          {mentions.data && matches.length === 0 && (
            <p className="px-2 py-1 text-xs text-muted-foreground">No issue or pull request matches</p>
          )}
          {matches.length > 0 && (
            <div id={listId} role="listbox" aria-label="Issues and pull requests">
              {matches.map((mention, index) => (
                <div
                  key={mention.number}
                  id={`${listId}-${mention.number}`}
                  role="option"
                  aria-selected={index === current}
                  tabIndex={-1}
                  // keeps the focus in the box, which would otherwise close the list before the click
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => insert(mention)}
                  onKeyDown={(event) => event.key === "Enter" && insert(mention)}
                  onMouseEnter={() => setActive(index)}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs pointer-coarse:min-h-11",
                    index === current && "bg-muted ring-1 ring-foreground/50 ring-inset",
                  )}
                >
                  <MentionIcon mention={mention} />
                  <span className="shrink-0 tabular-nums text-muted-foreground">#{mention.number}</span>
                  <span className="truncate">{mention.title}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
