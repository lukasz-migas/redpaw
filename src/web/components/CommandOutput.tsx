/** Git output and a copyable prompt for diagnosing a failed command. */

import { Bot } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { ActionCommand, ActionEntry } from "../../shared/actions.ts";
import { gitFailurePrompt } from "../actionHistory.ts";
import { showToast } from "../toast.ts";
import { TEXTAREA } from "./form.tsx";

/** Show terminal output and offer a coding-agent prompt for a failed command. */
export function CommandOutput({
  entry,
  command,
  open,
  className,
}: {
  entry: Pick<ActionEntry, "repo" | "branch" | "path">;
  command: Pick<ActionCommand, "text" | "ok" | "output">;
  open?: boolean;
  className?: string;
}) {
  const [prompt, setPrompt] = useState<string | null>(null);
  const copy = async () => {
    const text = gitFailurePrompt(entry, command);
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        showToast("success", "Copied the prompt for a coding agent");
        return;
      }
    } catch {
      // Some browsers refuse clipboard access even when the API is present.
    }
    setPrompt(text);
  };
  return (
    <details open={open} className={className}>
      <summary className="cursor-pointer font-sans text-muted-foreground hover:text-foreground">Output</summary>
      <pre className="mt-1 max-h-64 overflow-y-auto rounded border bg-muted/40 p-2 whitespace-pre-wrap break-words">
        {command.output}
      </pre>
      {!command.ok && (
        <Button type="button" variant="outline" size="xs" className="mt-1 font-sans" onClick={copy}>
          <Bot /> Copy AI prompt
        </Button>
      )}
      {prompt && (
        <textarea
          className={`${TEXTAREA} mt-1 w-full p-2 font-mono text-xs`}
          aria-label="Prompt for a coding agent"
          readOnly
          value={prompt}
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
    </details>
  );
}
