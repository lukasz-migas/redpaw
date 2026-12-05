/** Where repos come from: scanned folders, individual clones, and GitHub repos without a clone. */

import { Plus, X } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  AI_PROVIDERS,
  type AiProviderId,
  type Config,
  EDITORS,
  type EditorId,
  TERMINALS,
  type TerminalId,
} from "../../shared/types.ts";
import { slugFromInput } from "../../shared/board.ts";
import { useAiStatus } from "../api.ts";
import { ErrorText, Field, SELECT } from "./form.tsx";

type ListKey = "roots" | "repos" | "remoteOnly" | "hidden";

function EditableList({
  title,
  help,
  placeholder,
  items,
  parse,
  invalid,
  onAdd,
  onRemove,
}: {
  title: string;
  help: string;
  placeholder?: string;
  items: string[];
  /** Turn what was typed into the value to add, or null when it is not valid. */
  parse?: (value: string) => string | null;
  /** Shown when `parse` refuses the input. */
  invalid?: string;
  onAdd?: (value: string) => void;
  onRemove: (value: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = draft.trim();
    if (!value) return;
    const parsed = parse ? parse(value) : value;
    if (parsed === null) {
      setError(invalid ?? "This value is not valid");
      return;
    }
    onAdd?.(parsed);
    setDraft("");
  };
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">{title}</h3>
      <p className="text-xs text-muted-foreground">{help}</p>
      {items.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {items.map((item) => (
            <li key={item} className="flex items-center gap-2 py-1 pl-3 pr-1">
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={item}>
                {item}
              </span>
              <Button variant="ghost" size="icon-xs" aria-label={`Remove ${item}`} onClick={() => onRemove(item)}>
                <X />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {onAdd && (
        <form onSubmit={submit} className="flex gap-2">
          <Input
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
            aria-invalid={error !== null}
            placeholder={placeholder}
            aria-label={title}
            className="font-mono text-xs"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
          <Button type="submit" variant="outline" disabled={!draft.trim()}>
            <Plus /> Add
          </Button>
        </form>
      )}
      <ErrorText error={error} />
    </section>
  );
}

/** Which provider writes AI summaries. Off until chosen: a summary sends code to the provider. */
function AiSettings({
  config,
  onSave,
  enabled,
}: {
  config: Config;
  onSave: (config: Config) => void;
  enabled: boolean;
}) {
  const { data: status } = useAiStatus(enabled);
  // a model that was chosen earlier stays selectable while Ollama is not running
  const models = [...new Set([...(status?.ollamaModels ?? []), config.ollamaModel].filter(Boolean))];
  const missing =
    config.ai === "claude" && status && !status.claude
      ? "The claude CLI was not found on this machine."
      : config.ai === "ollama" && status && !status.ollama
        ? "Ollama is not running on this machine."
        : config.ai === "ollama" && !config.ollamaModel
          ? "Choose a model to turn summaries on."
          : null;
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">AI summaries</h3>
      <p className="text-xs text-muted-foreground">
        Summaries of pull requests and failed runs, written when you ask for one. Claude uses the claude CLI and
        its login, and sends the diff or log to Anthropic. Ollama runs a model on this machine.
      </p>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Provider">
          <select
            className={SELECT}
            value={config.ai}
            onChange={(event) => onSave({ ...config, ai: event.target.value as AiProviderId })}
          >
            {Object.entries(AI_PROVIDERS).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        {config.ai === "ollama" && (
          <Field label="Model">
            <select
              className={SELECT}
              value={config.ollamaModel}
              onChange={(event) => onSave({ ...config, ollamaModel: event.target.value })}
            >
              <option value="">Choose a model</option>
              {models.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      {missing && <p className="text-xs text-amber-600 dark:text-amber-400">{missing}</p>}
    </section>
  );
}

export function SettingsDialog({
  open,
  config,
  onClose,
  onSave,
}: {
  open: boolean;
  config: Config;
  onClose: () => void;
  onSave: (config: Config) => void;
}) {
  const add = (key: ListKey) => (value: string) =>
    onSave({ ...config, [key]: [...new Set([...config[key], value])] });
  const remove = (key: ListKey) => (value: string) =>
    onSave({ ...config, [key]: config[key].filter((item) => item !== value) });

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>
            Choose which repositories appear on the board. Changes apply straight away.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-5">
          <EditableList
            title="Folders to scan"
            help="Every git repository directly inside these folders is added."
            placeholder="~/Documents/GitHub"
            items={config.roots}
            onAdd={add("roots")}
            onRemove={remove("roots")}
          />
          <EditableList
            title="Individual repositories"
            help="Paths of clones that live somewhere else."
            placeholder="~/work/some-repo"
            items={config.repos}
            onAdd={add("repos")}
            onRemove={remove("repos")}
          />
          <EditableList
            title="GitHub only"
            help="Repositories to track without a local clone, as owner/name or a GitHub address."
            placeholder="owner/name"
            items={config.remoteOnly}
            parse={slugFromInput}
            invalid="Enter owner/name, or paste the repository's GitHub address."
            onAdd={add("remoteOnly")}
            onRemove={remove("remoteOnly")}
          />
          {config.hidden.length > 0 && (
            <EditableList
              title="Hidden"
              help="Hidden repositories stay off the board and out of the attention lists. Remove one to show it again."
              items={config.hidden}
              onRemove={remove("hidden")}
            />
          )}
          <section className="space-y-1.5">
            <h3 className="text-sm font-medium">Open in</h3>
            <p className="text-xs text-muted-foreground">
              Apps the editor and terminal buttons of a worktree start, on the machine that runs the server.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Editor">
                <select
                  className={SELECT}
                  value={config.editor}
                  onChange={(event) => onSave({ ...config, editor: event.target.value as EditorId })}
                >
                  {Object.entries(EDITORS).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Terminal">
                <select
                  className={SELECT}
                  value={config.terminal}
                  onChange={(event) => onSave({ ...config, terminal: event.target.value as TerminalId })}
                >
                  {Object.entries(TERMINALS).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          </section>
          <AiSettings config={config} onSave={onSave} enabled={open} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
