/**
 * Repo groups in the page (#112): the picker in the header that narrows every board tab to a group,
 * and the button on a repo page that puts the repo in groups or takes it out.
 */

import { Check, ChevronDown, Layers, Plus, Settings2 } from "lucide-react";
import { DropdownMenu, Popover } from "radix-ui";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { groupNameProblem, MAX_GROUP_NAME, ownerEntryFor, withMember } from "../../shared/groups.ts";
import type { RepoGroup } from "../../shared/types.ts";

const MENU =
  "z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-56 overflow-y-auto rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md";
const ITEM =
  "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 outline-none select-none data-highlighted:bg-muted";
/** The value of "every repo" among the groups, whose names are never empty. */
const ALL = "";

/**
 * The repo group the board shows, picked from a menu: every repo, or one of the user's groups,
 * each with how many repos of the board it holds. Opened by its shortcut too (`open`).
 */
export function GroupPicker({
  groups,
  current,
  counts,
  total,
  open,
  shortcut,
  onOpenChange,
  onPick,
  onEdit,
}: {
  groups: RepoGroup[];
  /** The group shown; null for every repo. */
  current: RepoGroup | null;
  /** Repos of the board in each group, by name. */
  counts: Record<string, number>;
  /** Repos on the board. */
  total: number;
  open: boolean;
  /** The key that opens the menu, as the user reads it, for its title. */
  shortcut: string;
  onOpenChange: (open: boolean) => void;
  onPick: (name: string | undefined) => void;
  /** Open the settings of the groups. */
  onEdit: () => void;
}) {
  const label = current?.name ?? "All repositories";
  return (
    <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <Button
          variant={current ? "secondary" : "ghost"}
          size="sm"
          className="min-h-11 max-w-full text-muted-foreground sm:min-h-9 sm:max-w-44 xl:max-w-48"
          aria-label={`Repository group: ${label}`}
          title={`Show one group of repositories${shortcut}`}
        >
          <Layers aria-hidden />
          {/* on phones the icon alone until a group is picked, so the header's buttons fit */}
          <span className={cn("truncate", !current && "sr-only sm:not-sr-only sm:truncate")}>{label}</span>
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="start" sideOffset={4} className={MENU}>
          <DropdownMenu.RadioGroup value={current?.name ?? ALL} onValueChange={(name) => onPick(name || undefined)}>
            <PickItem value={ALL} label="All repositories" count={total} />
            {groups.length > 0 && <DropdownMenu.Separator className="-mx-1 my-1 h-px bg-border" />}
            {groups.map((group) => (
              <PickItem key={group.name} value={group.name} label={group.name} count={counts[group.name] ?? 0} />
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="-mx-1 my-1 h-px bg-border" />
          <DropdownMenu.Item className={cn(ITEM, "text-muted-foreground")} onSelect={onEdit}>
            {groups.length === 0 ? <Plus className="size-4" /> : <Settings2 className="size-4" />}
            {groups.length === 0 ? "Create a group" : "Edit groups"}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function PickItem({ value, label, count }: { value: string; label: string; count: number }) {
  return (
    <DropdownMenu.RadioItem value={value} className={ITEM}>
      <span className="flex size-4 items-center justify-center">
        <DropdownMenu.ItemIndicator>
          <Check className="size-4" />
        </DropdownMenu.ItemIndicator>
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
    </DropdownMenu.RadioItem>
  );
}

/**
 * The groups of one repo, from its page: a box per group to put the repo in it or take it out, and
 * a name box that makes a new group holding it. A repo in a group through its owner ("owner/*")
 * stays there until the owner is taken out in the settings.
 */
export function RepoGroupsButton({
  repoKey,
  groups,
  onSave,
  onEdit,
}: {
  repoKey: string;
  groups: RepoGroup[];
  onSave: (groups: RepoGroup[]) => void;
  onEdit: () => void;
}) {
  const [name, setName] = useState("");
  const mine = groups.filter((group) => group.repos.includes(repoKey) || ownerEntryFor(group, repoKey));
  const label = mine.length === 0 ? "Add to a group" : `Groups: ${mine.map((group) => group.name).join(", ")}`;
  const problem = name.trim() ? groupNameProblem(groups, name) : null;
  const toggle = (group: RepoGroup, member: boolean) =>
    onSave(groups.map((other) => (other === group ? withMember(group, repoKey, member) : other)));
  return (
    <Popover.Root onOpenChange={() => setName("")}>
      <Popover.Trigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          title={label}
          className={cn(mine.length > 0 && "text-foreground")}
        >
          <Layers />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          className="z-50 w-64 space-y-2 rounded-lg border bg-popover p-2 text-sm text-popover-foreground shadow-md"
        >
          {groups.length > 0 && (
            <fieldset className="max-h-60 space-y-0.5 overflow-y-auto">
              <legend className="sr-only">Groups of this repository</legend>
              {groups.map((group) => {
                const owner = ownerEntryFor(group, repoKey);
                return (
                  <label
                    key={group.name}
                    className="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-muted/50 has-disabled:opacity-70"
                    title={owner ? `In this group as one of ${owner}; change that in the settings` : undefined}
                  >
                    <input
                      type="checkbox"
                      checked={group.repos.includes(repoKey) || owner !== null}
                      disabled={owner !== null}
                      onChange={(event) => toggle(group, event.target.checked)}
                    />
                    <span className="min-w-0 flex-1 truncate">{group.name}</span>
                    {owner && <span className="font-mono text-xs text-muted-foreground">{owner}</span>}
                  </label>
                );
              })}
            </fieldset>
          )}
          <form
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              if (!name.trim() || problem) return;
              onSave([...groups, { name: name.trim(), repos: [repoKey] }]);
              setName("");
            }}
          >
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="New group"
              aria-label="Name of a new group with this repository"
              aria-invalid={problem !== null || undefined}
              title={problem ?? undefined}
              maxLength={MAX_GROUP_NAME}
              className="h-7 text-xs"
            />
            <Button type="submit" size="sm" variant="outline" disabled={!name.trim() || problem !== null}>
              <Plus /> Add
            </Button>
          </form>
          {problem && <p className="text-xs text-bad">{problem}</p>}
          <Popover.Close asChild>
            <button
              type="button"
              onClick={onEdit}
              className="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground"
            >
              <Settings2 className="size-3.5" /> Edit groups
            </button>
          </Popover.Close>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
