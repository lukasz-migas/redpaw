/**
 * The Groups category of the settings (#112): make, rename, order and delete repo groups, and choose
 * the repos of each, one by one or every repo of an owner.
 */

import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { RepoRow } from "../../shared/board.ts";
import {
  groupNameProblem,
  inGroup,
  isOwnerEntry,
  MAX_GROUP_NAME,
  ownerEntry,
  ownerEntryFor,
  replaceGroup,
  withMember,
} from "../../shared/groups.ts";
import type { Config, RepoGroup } from "../../shared/types.ts";
import { followGroup } from "../route.ts";

/** The Groups category of the settings: create, rename, order and delete groups and choose their repos. */
export function GroupSettings({
  config,
  onSave,
  rows,
}: {
  config: Config;
  onSave: (config: Config) => void;
  /** Every repo on the board, hidden ones included. */
  rows: RepoRow[];
}) {
  const groups = config.groups;
  const [selected, setSelected] = useState<string | null>(groups[0]?.name ?? null);
  const [name, setName] = useState("");
  const save = (next: RepoGroup[]) => onSave({ ...config, groups: next });
  const problem = name.trim() ? groupNameProblem(groups, name) : null;
  const group = groups.find((other) => other.name === selected) ?? null;
  const move = (index: number, by: -1 | 1) => {
    const next = [...groups];
    const [moved] = next.splice(index, 1);
    if (moved) next.splice(index + by, 0, moved);
    save(next);
  };
  return (
    <div className="space-y-5">
      <section className="space-y-1.5">
        <h3 className="text-sm font-medium">Groups</h3>
        <p className="text-xs text-muted-foreground">
          Name sets of repositories, such as a project or "work". Pick a group in the header to narrow every tab to its
          repositories, including fetch, pull and prune. A repository can be in several groups.
        </p>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim() || problem) return;
            save([...groups, { name: name.trim(), repos: [] }]);
            setSelected(name.trim());
            setName("");
          }}
        >
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Name of a new group"
            aria-label="Name of a new group"
            aria-invalid={problem !== null || undefined}
            maxLength={MAX_GROUP_NAME}
          />
          <Button type="submit" variant="outline" disabled={!name.trim() || problem !== null}>
            <Plus /> Create
          </Button>
        </form>
        {problem && <p className="text-xs text-bad">{problem}</p>}
        {groups.length > 0 && (
          <ul className="divide-y rounded-lg border">
            {groups.map((item, index) => (
              <li
                key={item.name}
                className={cn("flex items-center gap-1 py-1 pr-1 pl-3", item.name === selected && "bg-muted/60")}
              >
                <button
                  type="button"
                  aria-pressed={item.name === selected}
                  onClick={() => setSelected(item.name)}
                  className="flex min-w-0 flex-1 items-baseline gap-2 text-left text-sm"
                >
                  <span className="truncate">{item.name}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {rows.filter((row) => inGroup(item, row.key)).length}
                  </span>
                </button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Move ${item.name} up`}
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                >
                  <ArrowUp />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Move ${item.name} down`}
                  disabled={index === groups.length - 1}
                  onClick={() => move(index, 1)}
                >
                  <ArrowDown />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Delete the group ${item.name}`}
                  title="Delete the group (its repositories stay on the board)"
                  onClick={() => {
                    save(replaceGroup(groups, item.name, null));
                    followGroup(item.name, undefined);
                    if (selected === item.name) setSelected(groups.find((other) => other !== item)?.name ?? null);
                  }}
                >
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {group && (
        <GroupEditor
          key={group.name}
          group={group}
          groups={groups}
          rows={rows}
          onChange={(next) => {
            save(replaceGroup(groups, group.name, next));
            if (next.name !== group.name) {
              followGroup(group.name, next.name);
              setSelected(next.name);
            }
          }}
        />
      )}
    </div>
  );
}

/** The name and the repos of one group. */
function GroupEditor({
  group,
  groups,
  rows,
  onChange,
}: {
  group: RepoGroup;
  groups: RepoGroup[];
  rows: RepoRow[];
  onChange: (group: RepoGroup) => void;
}) {
  const [draft, setDraft] = useState(group.name);
  const [needle, setNeedle] = useState("");
  const [onlyMembers, setOnlyMembers] = useState(false);
  const nameId = useId();
  const problem = groupNameProblem(groups, draft, group.name);
  const rename = () => {
    if (problem) setDraft(group.name);
    else if (draft.trim() !== group.name) onChange({ ...group, name: draft.trim() });
  };
  // owners with a GitHub repo on the board, for "every repo of an owner"
  const owners = [...new Set(rows.flatMap((row) => (row.remote || row.local?.slug ? [row.owner] : [])))].sort((a, b) =>
    a.localeCompare(b),
  );
  const keys = new Set(rows.map((row) => row.key));
  // entries for repos that left the board, so they can be taken out
  const gone = group.repos.filter((entry) => !isOwnerEntry(entry) && !keys.has(entry));
  const text = needle.trim().toLowerCase();
  const listed = rows.filter(
    (row) =>
      (!onlyMembers || inGroup(group, row.key)) &&
      (!text || `${row.owner}/${row.name} ${row.local?.path ?? ""}`.toLowerCase().includes(text)),
  );
  const toggleOwner = (owner: string, on: boolean) => {
    const entry = ownerEntry(owner);
    const others = group.repos.filter((item) => item !== entry);
    onChange({ ...group, repos: on ? [...others, entry] : others });
  };
  const memberCount = rows.filter((row) => inGroup(group, row.key)).length;
  return (
    <section className="space-y-3 rounded-lg border p-3">
      <div className="space-y-1">
        <label htmlFor={nameId} className="block text-xs font-medium text-muted-foreground">
          Name
        </label>
        <Input
          id={nameId}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={rename}
          // while the name is changed, Escape undoes the typing; the settings dialog leaves it alone
          data-editing={draft !== group.name || undefined}
          onKeyDown={(event) => {
            if (event.key === "Enter") rename();
            if (event.key === "Escape") setDraft(group.name);
          }}
          aria-invalid={problem !== null || undefined}
          maxLength={MAX_GROUP_NAME}
        />
        {problem && <p className="text-xs text-bad">{problem}</p>}
      </div>
      {owners.length > 0 && (
        <fieldset className="space-y-1">
          <legend className="text-xs font-medium text-muted-foreground">Every repository of an owner</legend>
          <p className="text-xs text-muted-foreground">Repositories of the owner added to the board later join too.</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {owners.map((owner) => (
              <label key={owner} className="flex items-center gap-1.5 text-sm">
                <input
                  type="checkbox"
                  checked={group.repos.includes(ownerEntry(owner))}
                  onChange={(event) => toggleOwner(owner, event.target.checked)}
                />
                {owner}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <fieldset className="space-y-1.5">
        <legend className="text-xs font-medium text-muted-foreground">
          Repositories <span className="tabular-nums">{memberCount}</span>
        </legend>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Input
            value={needle}
            onChange={(event) => setNeedle(event.target.value)}
            placeholder="Filter repositories"
            aria-label="Filter repositories to add"
            className="max-w-64 pointer-coarse:h-11"
          />
          <Button
            type="button"
            variant="toggle"
            size="control"
            aria-pressed={onlyMembers}
            onClick={() => setOnlyMembers(!onlyMembers)}
          >
            Only in this group
          </Button>
        </div>
        <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border">
          {listed.map((row) => {
            const owner = ownerEntryFor(group, row.key);
            return (
              <li key={row.key}>
                <label
                  className="flex items-center gap-2 px-3 py-1 has-disabled:opacity-70"
                  title={owner ? `In this group as one of ${owner}` : undefined}
                >
                  <input
                    type="checkbox"
                    checked={group.repos.includes(row.key) || owner !== null}
                    disabled={owner !== null}
                    onChange={(event) => onChange(withMember(group, row.key, event.target.checked))}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">
                      {row.owner}/{row.name}
                    </span>
                    <span className="block truncate font-mono text-xs text-muted-foreground">
                      {owner ? `every repository of ${row.owner}` : (row.local?.path ?? "GitHub only")}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
          {gone.map((entry) => (
            <li key={entry}>
              <label className="flex items-center gap-2 px-3 py-1 text-muted-foreground">
                <input type="checkbox" checked onChange={() => onChange(withMember(group, entry, false))} />
                <span className="min-w-0 flex-1 truncate text-sm">{entry} (not on the board)</span>
              </label>
            </li>
          ))}
          {listed.length + gone.length === 0 && (
            <li className="px-3 py-2 text-xs text-muted-foreground">No repository matches</li>
          )}
        </ul>
      </fieldset>
    </section>
  );
}
