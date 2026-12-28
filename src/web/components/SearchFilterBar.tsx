/**
 * The filter controls of the Issues and Pull requests browsers: the "mine" toggles, the Filters
 * popover with the repository, label, assignee and author filters, the chips of the filters that
 * are set, and the sort menu.
 */

import {
  ArrowDownUp,
  CalendarArrowDown,
  CalendarArrowUp,
  Check,
  ClockArrowDown,
  ClockArrowUp,
  FunnelX,
  type LucideIcon,
  MessageSquare,
  SlidersHorizontal,
  TagX,
  ThumbsUp,
  UserCheck,
  UserPen,
  UserX,
  X,
} from "lucide-react";
import { DropdownMenu, Popover } from "radix-ui";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { SEARCH_SORTS, type SearchFilters, type SearchSort, type Shortcuts } from "../../shared/types.ts";
import { shortcutHint } from "../shortcuts.ts";
import { SuggestBox } from "./SuggestBox.tsx";

/** The filters of a browser these controls show, apart from its text and state. */
export type FilterFields = Pick<
  SearchFilters<string>,
  "label" | "assignee" | "author" | "noLabel" | "noAssignee" | "sort"
>;

/** A change to the filters; `repo` is the chosen repository, "" for every one. */
export type FilterChange = Partial<FilterFields> & { repo?: string };

/** A filter of the Filters popover that is set, with the change that clears it. */
export interface ActiveFilter {
  key: "repo" | "label" | "noLabel" | "assignee" | "noAssignee" | "author";
  text: string;
  clear: FilterChange;
}

/**
 * The filters of the popover that are set, in its order. An assignee or author of `@me` is left out,
 * as "Assigned to me" and "Created by me" show it; `repo` is null when no repository is chosen or
 * the browser has only one.
 */
export function activeFilters(fields: FilterFields, repo: string | null): ActiveFilter[] {
  const active: ActiveFilter[] = [];
  if (repo) active.push({ key: "repo", text: `Repository: ${repo}`, clear: { repo: "" } });
  const label = fields.label.trim();
  if (label) active.push({ key: "label", text: `Label: ${label}`, clear: { label: "" } });
  if (fields.noLabel) active.push({ key: "noLabel", text: "No label", clear: { noLabel: false } });
  const assignee = fields.assignee.trim();
  if (assignee && assignee !== "@me") {
    active.push({ key: "assignee", text: `Assignee: ${assignee}`, clear: { assignee: "" } });
  }
  if (fields.noAssignee) active.push({ key: "noAssignee", text: "No assignee", clear: { noAssignee: false } });
  const author = fields.author.trim();
  if (author && author !== "@me") active.push({ key: "author", text: `Author: ${author}`, clear: { author: "" } });
  return active;
}

/** The one change that clears every filter of `active`. */
export function clearAll(active: ActiveFilter[]): FilterChange {
  return Object.assign({}, ...active.map((filter) => filter.clear));
}

const CHIP_ICON: Partial<Record<ActiveFilter["key"], LucideIcon>> = { noLabel: TagX, noAssignee: UserX };

// a touch screen gets 44px targets; a mouse keeps the compact row
export const TOUCH = "pointer-coarse:h-11";

/** Hides the text of a control, leaving its icon and tooltip, when the browser's toolbar lacks the room for it. */
export const TOOLBAR_TEXT = "@max-[66rem]/toolbar:sr-only";

/** "Assigned to me" and "Created by me", each a toggle of `@me` in its field, with its key in the tooltip. */
export function MineToggles({
  fields,
  shortcuts,
  onChange,
}: {
  fields: FilterFields;
  shortcuts?: Shortcuts;
  onChange: (change: FilterChange) => void;
}) {
  const toggles = [
    { field: "assignee", icon: UserCheck, label: "Assigned to me", action: "listAssigned" },
    { field: "author", icon: UserPen, label: "Created by me", action: "listCreated" },
  ] as const;
  return (
    <fieldset className="flex shrink-0 gap-1">
      <legend className="sr-only">Mine</legend>
      {toggles.map(({ field, icon: Icon, label, action }) => {
        const on = fields[field].trim() === "@me";
        return (
          <Button
            key={field}
            type="button"
            size="control"
            variant="toggle"
            aria-pressed={on}
            title={`${label}${shortcutHint(shortcuts?.[action] ?? [])}`}
            className="pointer-coarse:min-w-11"
            onClick={() => onChange({ [field]: on ? "" : "@me" })}
          >
            <Icon aria-hidden />
            <span className={TOOLBAR_TEXT}>{label}</span>
          </Button>
        );
      })}
    </fieldset>
  );
}

/** A filter of the popover: a text box with suggestions under a visible name. */
function Field({
  label,
  placeholder,
  value,
  options,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <SuggestBox
        label={label}
        placeholder={placeholder}
        text={value}
        options={options}
        onType={onChange}
        onPick={onChange}
        className="w-full"
      />
    </div>
  );
}

/** A check box of the popover for "no label" or "no assignee". */
function NoneBox({
  icon: Icon,
  label,
  checked,
  onChange,
}: {
  icon: LucideIcon;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Button type="button" variant="toggle" size="control" aria-pressed={checked} onClick={() => onChange(!checked)}>
      <Icon aria-hidden />
      {label}
    </Button>
  );
}

/**
 * An icon button that opens a popover of filters, at the start of a toolbar. `label` names both,
 * and a badge on the button's corner counts the filters set.
 */
export function FilterPopover({
  label,
  icon: Icon,
  count,
  className,
  children,
}: {
  label: string;
  icon: LucideIcon;
  count: number;
  /** Classes of the popover, such as its width and spacing. */
  className?: string;
  children: ReactNode;
}) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button type="button" variant="outline" size="icon" title={label} className="relative pointer-coarse:size-11">
          <Icon aria-hidden />
          <span className="sr-only">{label}</span>
          {count > 0 && (
            <span className="absolute -top-1.5 -right-1.5 rounded bg-primary px-1 text-[0.65rem] leading-4 text-primary-foreground tabular-nums">
              {count}
              <span className="sr-only"> set</span>
            </span>
          )}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          collisionPadding={16}
          aria-label={label}
          // Escape in a box whose suggestions are open closes only those; the box handles it
          onEscapeKeyDown={(event) => {
            if (event.target instanceof Element && event.target.getAttribute("aria-expanded") === "true") {
              event.preventDefault();
            }
          }}
          className={cn(
            "z-50 w-72 max-w-[calc(100vw-2rem)] rounded-lg border bg-popover text-sm text-popover-foreground shadow-md",
            className,
          )}
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * The Filters icon button and its popover: the repository (when `repoPicker` is given), label, assignee
 * and author, and the "no label" and "no assignee" boxes. The button counts the filters set.
 */
export function FiltersPopover({
  fields,
  active,
  repoPicker,
  suggest,
  onChange,
}: {
  fields: FilterFields;
  active: ActiveFilter[];
  /** The repository picker, left out on a repo page. */
  repoPicker?: ReactNode;
  /** Labels and logins to suggest. */
  suggest: { labels: string[]; people: string[] };
  onChange: (change: FilterChange) => void;
}) {
  // the popover also shows an assignee or author of @me, which `active` leaves to the "mine" toggles
  const clear: FilterChange = {
    ...clearAll(active),
    ...(fields.assignee.trim() && { assignee: "" }),
    ...(fields.author.trim() && { author: "" }),
  };
  return (
    <FilterPopover label="Filters" icon={SlidersHorizontal} count={active.length} className="space-y-3 p-3">
      {repoPicker && (
        <div className="space-y-1">
          <span className="text-xs font-medium text-muted-foreground">Repository</span>
          {repoPicker}
        </div>
      )}
      <Field
        label="Label"
        placeholder="Any label"
        value={fields.label}
        options={suggest.labels}
        onChange={(label) => onChange({ label })}
      />
      <NoneBox
        icon={TagX}
        label="No label"
        checked={fields.noLabel ?? false}
        onChange={(noLabel) => onChange({ noLabel })}
      />
      <Field
        label="Assignee"
        placeholder="Anyone, a login or @me"
        value={fields.assignee}
        options={suggest.people}
        onChange={(assignee) => onChange({ assignee })}
      />
      <NoneBox
        icon={UserX}
        label="No assignee"
        checked={fields.noAssignee ?? false}
        onChange={(noAssignee) => onChange({ noAssignee })}
      />
      <Field
        label="Author"
        placeholder="Anyone, a login or @me"
        value={fields.author}
        options={suggest.people}
        onChange={(author) => onChange({ author })}
      />
      <div className="flex justify-end border-t pt-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className={TOUCH}
          disabled={Object.keys(clear).length === 0}
          onClick={() => onChange(clear)}
        >
          <FunnelX aria-hidden />
          Clear filters
        </Button>
      </div>
    </FilterPopover>
  );
}

/** The filters of the popover that are set, each removable, and a way to clear them all; nothing when none is. */
export function FilterChips({
  active,
  onChange,
}: {
  active: ActiveFilter[];
  onChange: (change: FilterChange) => void;
}) {
  if (active.length === 0) return null;
  return (
    <ul aria-label="Filters set" className="flex flex-wrap items-center gap-1.5">
      {active.map(({ key, text, clear }) => {
        const Icon = CHIP_ICON[key];
        return (
          <li
            key={key}
            className="inline-flex h-6 items-center gap-1 rounded-md border bg-muted/40 pr-0.5 pl-2 text-xs pointer-coarse:h-11"
          >
            {Icon && <Icon aria-hidden className="size-3 text-muted-foreground" />}
            <span className="max-w-64 truncate">{text}</span>
            <button
              type="button"
              aria-label={`Remove ${text}`}
              title={`Remove ${text}`}
              onClick={() => onChange(clear)}
              className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-foreground active:bg-muted/70 pointer-coarse:size-11"
            >
              <X aria-hidden className="size-3" />
            </button>
          </li>
        );
      })}
      {active.length > 1 && (
        <li>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={`text-muted-foreground ${TOUCH}`}
            onClick={() => onChange(clearAll(active))}
          >
            Clear all
          </Button>
        </li>
      )}
    </ul>
  );
}

const SORT_LABEL: Record<SearchSort, string> = {
  updated: "Recently updated",
  "updated-asc": "Least recently updated",
  created: "Newest",
  "created-asc": "Oldest",
  comments: "Most commented",
  reactions: "Most reactions",
};

const SORT_ICON: Record<SearchSort, LucideIcon> = {
  updated: ClockArrowDown,
  "updated-asc": ClockArrowUp,
  created: CalendarArrowDown,
  "created-asc": CalendarArrowUp,
  comments: MessageSquare,
  reactions: ThumbsUp,
};

const MENU = "z-50 min-w-52 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none";
const ITEM =
  "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 outline-none select-none data-highlighted:bg-muted pointer-coarse:min-h-11";

/**
 * The order of a browser: a button with the order chosen written under "Sort", opening a menu of the
 * orders. In a narrow toolbar only the icon stays.
 */
export function SortMenu({ sort, onChange }: { sort: SearchSort; onChange: (sort: SearchSort) => void }) {
  const Current = SORT_ICON[sort];
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button
          type="button"
          variant="ghost"
          title={`Sort: ${SORT_LABEL[sort]}`}
          className={`h-8 gap-2 px-2 pointer-coarse:min-w-11 ${TOUCH}`}
        >
          <ArrowDownUp aria-hidden className="text-muted-foreground" />
          <span className={cn("flex flex-col items-start leading-tight", TOOLBAR_TEXT)}>
            <span className="text-[0.65rem] font-normal text-muted-foreground">Sort</span>
            <span className="flex items-center gap-1 text-xs">
              <Current aria-hidden className="size-3" />
              {SORT_LABEL[sort]}
            </span>
          </span>
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4} collisionPadding={16} className={MENU}>
          <DropdownMenu.RadioGroup value={sort} onValueChange={(value) => onChange(value as SearchSort)}>
            {SEARCH_SORTS.map((option) => {
              const Icon = SORT_ICON[option];
              return (
                <DropdownMenu.RadioItem key={option} value={option} className={ITEM}>
                  <Icon aria-hidden className="size-4 text-muted-foreground" />
                  <span className="flex-1">{SORT_LABEL[option]}</span>
                  <DropdownMenu.ItemIndicator>
                    <Check aria-hidden className="size-4" />
                  </DropdownMenu.ItemIndicator>
                </DropdownMenu.RadioItem>
              );
            })}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
