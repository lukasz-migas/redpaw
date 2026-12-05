/**
 * Settings, in four categories: where repos come from and which apps open them, keyboard
 * shortcuts, AI summaries, and the look of the page.
 */

import { FolderGit2, Keyboard, type LucideIcon, Palette, Plus, RotateCcw, Sparkles, X } from "lucide-react";
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { slugFromInput } from "../../shared/board.ts";
import {
  AI_PROVIDERS,
  type AiChoice,
  type AiProviderId,
  type AiStatus,
  CLAUDE_MODELS,
  type ClaudeModelId,
  type Config,
  DEFAULT_SHORTCUTS,
  EDITORS,
  type EditorId,
  MAX_INSTRUCTIONS,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
  TERMINALS,
  type TerminalId,
} from "../../shared/types.ts";
import { useAiStatus } from "../api.ts";
import { actionFor, comboOf, formatCombo } from "../shortcuts.ts";
import { FILE_LIST_WIDTH, FONT_SIZE, PAGE_WIDTH, setSize, setTheme, THEMES, useSize, useTheme } from "../theme.ts";
import { ErrorText, Field, SELECT, TEXTAREA } from "./form.tsx";

type ListKey = "roots" | "repos" | "remoteOnly" | "hidden";

const CATEGORIES = {
  general: { label: "General", icon: FolderGit2 },
  shortcuts: { label: "Shortcuts", icon: Keyboard },
  ai: { label: "AI", icon: Sparkles },
  appearance: { label: "Appearance", icon: Palette },
} as const satisfies Record<string, { label: string; icon: LucideIcon }>;
type Category = keyof typeof CATEGORIES;

/** Props every category gets. */
interface CategoryProps {
  config: Config;
  onSave: (config: Config) => void;
}

function Group({ title, help, children }: { title: string; help?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">{title}</h3>
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
      {children}
    </section>
  );
}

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
    <Group title={title} help={help}>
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
    </Group>
  );
}

/** A select over a fixed set of choices. */
function Choice<K extends string>({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: K;
  choices: Record<K, string>;
  onChange: (value: K) => void;
}) {
  return (
    <Field label={label}>
      <select className={SELECT} value={value} onChange={(event) => onChange(event.target.value as K)}>
        {(Object.entries(choices) as [K, string][]).map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Buttons for a few choices side by side, one of them pressed. */
function Segmented<K extends string>({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: K;
  choices: Record<K, string>;
  onChange: (value: K) => void;
}) {
  return (
    <fieldset aria-label={label} className="inline-flex min-w-0 gap-1 rounded-lg border p-0.5">
      {(Object.entries(choices) as [K, string][]).map(([id, name]) => (
        <Button
          key={id}
          size="sm"
          variant={id === value ? "secondary" : "ghost"}
          aria-pressed={id === value}
          onClick={() => onChange(id)}
        >
          {name}
        </Button>
      ))}
    </fieldset>
  );
}

function GeneralSettings({ config, onSave }: CategoryProps) {
  const add = (key: ListKey) => (value: string) => onSave({ ...config, [key]: [...new Set([...config[key], value])] });
  const remove = (key: ListKey) => (value: string) =>
    onSave({ ...config, [key]: config[key].filter((item) => item !== value) });
  return (
    <>
      <EditableList
        title="Folders to scan"
        help="Every git repository directly inside these folders is added. Paths are on the machine that runs the server; ~ is your home folder."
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
      <Group
        title="Open in"
        help="Apps the editor and terminal buttons of a worktree start, on the machine that runs the server."
      >
        <div className="grid grid-cols-2 gap-2">
          <Choice<EditorId>
            label="Editor"
            value={config.editor}
            choices={EDITORS}
            onChange={(editor) => onSave({ ...config, editor })}
          />
          <Choice<TerminalId>
            label="Terminal"
            value={config.terminal}
            choices={TERMINALS}
            onChange={(terminal) => onSave({ ...config, terminal })}
          />
        </div>
      </Group>
    </>
  );
}

/**
 * A button that, once clicked, takes the next key press as a new combo. Escape or leaving it
 * cancels. The key press stops here, so it does not also run the action it is bound to.
 */
function ComboRecorder({ label, onRecord }: { label: string; onRecord: (combo: string) => void }) {
  const [recording, setRecording] = useState(false);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      setRecording(false);
      return;
    }
    if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      setRecording(false); // keep the keyboard able to leave
      return;
    }
    const combo = comboOf(event.nativeEvent);
    if (!combo) return; // a modifier on its own: wait for the key
    setRecording(false);
    onRecord(combo);
  };
  return (
    <Button
      variant={recording ? "secondary" : "ghost"}
      size="xs"
      aria-label={recording ? `Press the keys for ${label}` : `Add a shortcut for ${label}`}
      data-recording={recording || undefined}
      onClick={() => setRecording(true)}
      onBlur={() => setRecording(false)}
      onKeyDown={onKeyDown}
    >
      {recording ? (
        "Press keys"
      ) : (
        <>
          <Plus /> Add
        </>
      )}
    </Button>
  );
}

function ShortcutSettings({ config, onSave }: CategoryProps) {
  const [error, setError] = useState<string | null>(null);
  const { shortcuts } = config;
  const save = (action: ShortcutAction, combos: string[]) =>
    onSave({ ...config, shortcuts: { ...shortcuts, [action]: combos } });
  const record = (action: ShortcutAction) => (combo: string) => {
    const owner = actionFor(shortcuts, combo);
    if (owner === action) return setError(null);
    if (owner) {
      setError(`${formatCombo(combo)} is already used by "${SHORTCUT_ACTIONS[owner]}". Remove it there first.`);
      return;
    }
    setError(null);
    save(action, [...shortcuts[action], combo]);
  };
  const isDefault = JSON.stringify(shortcuts) === JSON.stringify(DEFAULT_SHORTCUTS);
  return (
    <Group
      title="Keyboard shortcuts"
      help={
        <>
          Click Add and press the keys. A single key, such as <Kbd combo="c" />, works while you are not typing in a box
          and no dialog is open; a combo with <Kbd combo="mod" /> works everywhere.
        </>
      }
    >
      <ul className="divide-y rounded-lg border">
        {(Object.keys(SHORTCUT_ACTIONS) as ShortcutAction[]).map((action) => (
          <li key={action} className="flex flex-wrap items-center gap-2 py-1.5 pl-3 pr-1.5">
            <span className="min-w-0 flex-1 text-sm">{SHORTCUT_ACTIONS[action]}</span>
            {shortcuts[action].map((combo) => (
              <span key={combo} className="inline-flex items-center rounded-md border bg-muted/50 pl-1.5">
                <kbd className="font-sans text-xs">{formatCombo(combo)}</kbd>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remove ${formatCombo(combo)} from ${SHORTCUT_ACTIONS[action]}`}
                  onClick={() =>
                    save(
                      action,
                      shortcuts[action].filter((item) => item !== combo),
                    )
                  }
                >
                  <X />
                </Button>
              </span>
            ))}
            <ComboRecorder label={SHORTCUT_ACTIONS[action]} onRecord={record(action)} />
          </li>
        ))}
      </ul>
      <ErrorText error={error} />
      <Button
        variant="outline"
        size="sm"
        disabled={isDefault}
        onClick={() => {
          setError(null);
          onSave({ ...config, shortcuts: DEFAULT_SHORTCUTS });
        }}
      >
        <RotateCcw /> Restore defaults
      </Button>
    </Group>
  );
}

function Kbd({ combo }: { combo: string }) {
  return <kbd className="rounded border bg-muted/50 px-1 font-sans">{formatCombo(combo)}</kbd>;
}

/** A text box saved when it loses focus, so typing does not save on every key. */
function InstructionsField({
  label,
  placeholder,
  value,
  onSave,
}: {
  label: string;
  placeholder: string;
  value: string;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  // a change saved elsewhere (another browser) shows up here
  useEffect(() => setDraft(value), [value]);
  return (
    <Field label={label}>
      <textarea
        className={TEXTAREA}
        value={draft}
        maxLength={MAX_INSTRUCTIONS}
        placeholder={placeholder}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => draft.trim() !== value && onSave(draft)}
      />
    </Field>
  );
}

/** Provider and model for one AI feature. A model chosen earlier stays selectable while Ollama is not running. */
function ProviderPicker({
  choice,
  status,
  onChange,
}: {
  choice: AiChoice;
  status: AiStatus | undefined;
  onChange: (choice: AiChoice) => void;
}) {
  const models = [...new Set([...(status?.ollamaModels ?? []), choice.ollamaModel].filter(Boolean))];
  const missing =
    choice.provider === "claude" && status && !status.claude
      ? "The claude CLI was not found on this machine."
      : choice.provider === "ollama" && status && !status.ollama
        ? "Ollama is not running on this machine."
        : choice.provider === "ollama" && !choice.ollamaModel
          ? "Choose a model to turn this on."
          : null;
  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        <Choice<AiProviderId>
          label="Provider"
          value={choice.provider}
          choices={AI_PROVIDERS}
          onChange={(provider) => onChange({ ...choice, provider })}
        />
        {choice.provider === "claude" && (
          <Choice<ClaudeModelId>
            label="Model"
            value={choice.claudeModel}
            choices={CLAUDE_MODELS}
            onChange={(claudeModel) => onChange({ ...choice, claudeModel })}
          />
        )}
        {choice.provider === "ollama" && (
          <Field label="Model">
            <select
              className={SELECT}
              value={choice.ollamaModel}
              onChange={(event) => onChange({ ...choice, ollamaModel: event.target.value })}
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
    </>
  );
}

/**
 * Who writes summaries and commit messages, and what they are told besides the built-in
 * instructions. Each is off until chosen: it sends code to the provider.
 */
function AiSettings({ config, onSave, enabled }: CategoryProps & { enabled: boolean }) {
  const { data: status } = useAiStatus(enabled);
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Claude uses the claude CLI and its login, and sends what it is asked about to Anthropic. Ollama runs a model on
        this machine. Your instructions are added to the built-in ones, for example the language to answer in.
      </p>
      <Group
        title="Summaries"
        help="Of pull requests and failed runs, written when you ask for one. A summary written earlier stays until you write it again."
      >
        <ProviderPicker
          choice={config.summaryAi}
          status={status}
          onChange={(summaryAi) => onSave({ ...config, summaryAi })}
        />
        {config.summaryAi.provider !== "none" && (
          <div className="space-y-2 pt-1">
            <InstructionsField
              label="Your instructions for pull requests"
              placeholder="Point out changes to the public API."
              value={config.pullInstructions}
              onSave={(pullInstructions) => onSave({ ...config, pullInstructions })}
            />
            <InstructionsField
              label="Your instructions for failed runs"
              placeholder="Our flaky tests are marked @flaky; say when one of them failed."
              value={config.runInstructions}
              onSave={(runInstructions) => onSave({ ...config, runInstructions })}
            />
          </div>
        )}
      </Group>
      <Group
        title="Commit messages"
        help="A title and description for the files you are about to commit, written from their diff when you ask for one. A small, fast model is usually enough."
      >
        <ProviderPicker
          choice={config.commitAi}
          status={status}
          onChange={(commitAi) => onSave({ ...config, commitAi })}
        />
        {config.commitAi.provider !== "none" && (
          <div className="pt-1">
            <InstructionsField
              label="Your instructions"
              placeholder="Use Conventional Commits: start the title with feat:, fix: or chore:."
              value={config.commitInstructions}
              onSave={(commitInstructions) => onSave({ ...config, commitInstructions })}
            />
          </div>
        )}
      </Group>
    </>
  );
}

/** Theme, text size and widths. Kept in this browser, so a phone and a desktop can differ. */
function AppearanceSettings() {
  const theme = useTheme();
  const fontSize = useSize(FONT_SIZE);
  const pageWidth = useSize(PAGE_WIDTH);
  const fileListWidth = useSize(FILE_LIST_WIDTH);
  return (
    <>
      <Group title="Theme" help="System follows the light or dark setting of this device.">
        <Segmented label="Theme" value={theme} choices={THEMES} onChange={setTheme} />
      </Group>
      <Group title="Text size" help="Scales the whole page.">
        <Segmented
          label="Text size"
          value={fontSize}
          choices={FONT_SIZE.labels}
          onChange={(size) => setSize(FONT_SIZE, size)}
        />
      </Group>
      <Group
        title="Page width"
        help="How wide the board and its pages grow on a large screen. Full uses the whole window."
      >
        <Segmented
          label="Page width"
          value={pageWidth}
          choices={PAGE_WIDTH.labels}
          onChange={(size) => setSize(PAGE_WIDTH, size)}
        />
      </Group>
      <Group
        title="File list width"
        help="The list of changed files next to the diff of a worktree. It never takes more than half of the panel."
      >
        <Segmented
          label="File list width"
          value={fileListWidth}
          choices={FILE_LIST_WIDTH.labels}
          onChange={(size) => setSize(FILE_LIST_WIDTH, size)}
        />
      </Group>
      <p className="text-xs text-muted-foreground">These are kept in this browser only.</p>
    </>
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
  const [category, setCategory] = useState<Category>("general");
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="flex h-[min(42rem,90dvh)] flex-col gap-3 sm:max-w-3xl"
        // Escape while a shortcut is being recorded cancels the recording, not the dialog
        onEscapeKeyDown={(event) => {
          if (document.activeElement instanceof HTMLElement && document.activeElement.dataset.recording) {
            event.preventDefault();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>Changes apply straight away.</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 sm:flex-row sm:gap-5">
          <nav aria-label="Settings categories" className="-mx-1 shrink-0 overflow-x-auto px-1 sm:w-40">
            <ul className="flex gap-1 sm:flex-col">
              {(Object.entries(CATEGORIES) as [Category, (typeof CATEGORIES)[Category]][]).map(
                ([id, { label, icon: Icon }]) => (
                  <li key={id}>
                    <button
                      type="button"
                      aria-current={id === category ? "page" : undefined}
                      onClick={() => setCategory(id)}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm whitespace-nowrap outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                        id === category
                          ? "bg-muted font-medium text-foreground"
                          : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                      )}
                    >
                      <Icon className="size-4" />
                      {label}
                    </button>
                  </li>
                ),
              )}
            </ul>
          </nav>
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pr-1 pb-1">
            {category === "general" && <GeneralSettings config={config} onSave={onSave} />}
            {category === "shortcuts" && <ShortcutSettings config={config} onSave={onSave} />}
            {category === "ai" && <AiSettings config={config} onSave={onSave} enabled={open} />}
            {category === "appearance" && <AppearanceSettings />}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
