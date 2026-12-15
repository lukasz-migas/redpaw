/**
 * A text box where typing "#" lists the repo's issues and pull requests, as on GitHub. Typing on
 * narrows the list by number or by title, fuzzily; Enter or Tab puts in the reference ("#12").
 */

import { CircleCheck, CircleDot, GitMerge, GitPullRequest, GitPullRequestClosed } from "lucide-react";
import {
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { matchMentions, mentionAt } from "../../shared/mentions.ts";
import type { Mention } from "../../shared/types.ts";
import { useMentions } from "../api.ts";

/** Width of the list, also used to keep it inside the box. */
const LIST_WIDTH = 320;
type TextBox = HTMLInputElement | HTMLTextAreaElement;
type ScopedMention = Mention & { repo: string };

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
 * A text field that offers "#" references to the issues and pull requests of `slug`. Use `slugs`
 * for a shared message so the chosen reference includes its repo. Use `inline` inside a scrolling
 * list to keep suggestions from being clipped at the bottom.
 */
export function MentionTextarea({
  slug = null,
  slugs,
  inline = false,
  singleLine = false,
  value,
  onChange,
  onKeyDown,
  onSelect,
  onBlur,
  ref,
  ...props
}: Omit<ComponentProps<"textarea">, "value" | "onChange" | "ref"> & {
  slug?: string | null;
  slugs?: readonly string[];
  inline?: boolean;
  singleLine?: boolean;
  value: string;
  onChange: (value: string) => void;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const box = useRef<TextBox | null>(null);
  const listId = useId();
  // the "#" being typed, with where the list shows
  const [typed, setTyped] = useState<{ start: number; end: number; query: string; top: number; left: number } | null>(
    null,
  );
  // the "#" whose list was closed with Escape stays closed until another "#" is typed
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const repos = slugs ?? (slug ? [slug] : []);
  const open = repos.length > 0 && typed !== null && typed.start !== dismissed;
  const queries = useMentions(repos, open);
  const matches = open
    ? matchMentions(
        repos.flatMap((repo, index) => queries[index]?.data?.map((mention) => ({ ...mention, repo })) ?? []),
        typed.query,
      )
    : [];
  const loading = queries.some((query) => query.isLoading);
  const error = queries.find((query) => query.error)?.error;
  const optionId = (mention: ScopedMention) => `${listId}-${mention.repo}-${mention.number}`;
  // Select the first result once per query. Later responses can reorder or remove it.
  if (active === null && matches[0]) setActive(optionId(matches[0]));
  const current = matches.findIndex((mention) => optionId(mention) === active);
  const activeId = matches[current] && optionId(matches[current]);

  useEffect(() => {
    if (inline && activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [inline, activeId]);

  const setBox = (node: HTMLTextAreaElement | null) => {
    box.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  };

  /** Read the "#" at the caret again, after typing or moving the caret. */
  const track = (target: TextBox) => {
    const caret = target.selectionStart;
    const found =
      repos.length > 0 && caret !== null && caret === target.selectionEnd ? mentionAt(target.value, caret) : null;
    if (!found || caret === null) {
      setTyped(null);
      setDismissed(null);
      return;
    }
    if (found.query !== typed?.query || found.start !== typed?.start) setActive(null);
    const point =
      !inline && target instanceof HTMLTextAreaElement
        ? caretPoint(target, found.start)
        : { top: target.offsetHeight, left: 0 };
    setTyped({ ...found, ...point });
  };

  const insert = (mention: ScopedMention) => {
    if (!typed) return;
    const after = value.slice(typed.end);
    const text = `${slugs ? mention.repo : ""}#${mention.number}${after ? "" : " "}`;
    const caret = typed.start + text.length;
    onChange(value.slice(0, typed.start) + text + after);
    setTyped(null);
    setDismissed(typed.start);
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

  const handleKeyDown = (event: ReactKeyboardEvent<TextBox>): boolean => {
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    // a modified key, such as Cmd+Enter to post, goes on to the page
    if (!open || matches.length === 0 || !plain || event.nativeEvent.isComposing) return false;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) {
      event.preventDefault();
      event.stopPropagation();
      const next =
        current === -1 ? (step > 0 ? 0 : matches.length - 1) : (current + step + matches.length) % matches.length;
      const mention = matches[next];
      if (mention) setActive(optionId(mention));
      return true;
    }
    const chosen = matches[current];
    if ((event.key === "Enter" || event.key === "Tab") && chosen) {
      event.preventDefault();
      event.stopPropagation();
      insert(chosen);
      return true;
    }
    return false;
  };
  const field = {
    value,
    role: repos.length ? "combobox" : undefined,
    "aria-autocomplete": repos.length ? ("list" as const) : undefined,
    "aria-expanded": repos.length ? open : undefined,
    "aria-controls": matches.length ? listId : undefined,
    "aria-activedescendant": activeId,
    onChange: (event: ChangeEvent<TextBox>) => {
      onChange(event.currentTarget.value);
      track(event.currentTarget);
    },
  };

  return (
    <div className={cn("relative", inline && "min-w-0 flex-1")}>
      {singleLine ? (
        <Input
          {...field}
          aria-label={props["aria-label"]}
          placeholder={props.placeholder}
          ref={(node) => {
            box.current = node;
          }}
          onSelect={(event) => track(event.currentTarget)}
          onBlur={() => setTyped(null)}
          onKeyDown={handleKeyDown}
        />
      ) : (
        <textarea
          {...props}
          {...field}
          ref={setBox}
          onSelect={(event) => {
            track(event.currentTarget);
            onSelect?.(event);
          }}
          onBlur={(event) => {
            setTyped(null);
            onBlur?.(event);
          }}
          onKeyDown={(event) => {
            if (!handleKeyDown(event)) onKeyDown?.(event);
          }}
        />
      )}
      {open && (
        <div
          className={cn(
            "rounded-lg border bg-popover p-1 text-popover-foreground shadow-md",
            inline ? "mt-1" : "absolute z-50",
          )}
          style={inline ? undefined : { top: typed.top, left: typed.left, width: LIST_WIDTH, maxWidth: "100%" }}
        >
          {loading && <p className="px-2 py-1 text-xs text-muted-foreground">Loading issues and pull requests</p>}
          {error && <p className="px-2 py-1 text-xs text-bad">{error.message}</p>}
          {!loading && !error && matches.length === 0 && (
            <p className="px-2 py-1 text-xs text-muted-foreground">No issue or pull request matches</p>
          )}
          {matches.length > 0 && (
            <div id={listId} role="listbox" aria-label="Issues and pull requests">
              {matches.map((mention, index) => (
                <div
                  key={optionId(mention)}
                  id={optionId(mention)}
                  role="option"
                  aria-selected={index === current}
                  tabIndex={-1}
                  // keeps the focus in the box, which would otherwise close the list before the click
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => insert(mention)}
                  onKeyDown={(event) => event.key === "Enter" && insert(mention)}
                  onMouseEnter={() => setActive(optionId(mention))}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs pointer-coarse:min-h-11",
                    index === current && "bg-muted ring-1 ring-foreground/50 ring-inset",
                  )}
                >
                  <MentionIcon mention={mention} />
                  <span className="shrink-0 tabular-nums text-muted-foreground">#{mention.number}</span>
                  <span className="min-w-0">
                    <span className="block truncate">{mention.title}</span>
                    {slugs && <span className="block truncate text-muted-foreground">{mention.repo}</span>}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
